import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentPortLike, WorkerProcessTransport } from "../brain-ipc-protocol.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { enforceSnapshotRetention } from "../vault-backup-manager.js";

function createInMemoryWorkerPair(): {
  hostTransport: WorkerProcessTransport;
  workerPort: ParentPortLike;
} {
  const hostListeners = new Set<(msg: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let closed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of hostListeners) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (closed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of workerListeners) l({ data: message, ports });
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      if (!closed) {
        closed = true;
        for (const l of exitListeners) l(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

describe("MNE-669 adversarial regressions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-669-reg-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("reopens an existing encrypted SQLite vault across BrainWorker restarts without losing the Vault DEK", async () => {
    const vaultDir = makeTempDir("mnevie-dek-restart-");

    const pair1 = createInMemoryWorkerPair();
    const ctrl1 = createBrainWorkerController(pair1.workerPort);
    const host1 = new BrainWorkerHost({ transport: pair1.hostTransport });
    try {
      await host1.waitUntilReady();
      const stats1 = await host1.init({
        deviceId: "mac-1",
        vaultDir,
        useSqliteVault: true,
      });
      expect(stats1.hasVaultDek).toBe(true);
      await host1.evaluateSignInBinding({
        userId: "alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: null,
      });
    } finally {
      await host1.stop();
      ctrl1.dispose();
    }

    // Restart BrainWorker on the same vaultDir (new worker process memory)
    const pair2 = createInMemoryWorkerPair();
    const ctrl2 = createBrainWorkerController(pair2.workerPort);
    const host2 = new BrainWorkerHost({ transport: pair2.hostTransport });
    try {
      await host2.waitUntilReady();
      const stats2 = await host2.init({
        deviceId: "mac-1",
        vaultDir,
        useSqliteVault: true,
      });
      expect(stats2.initialized).toBe(true);
      expect(stats2.hasVaultDek).toBe(true);
      expect(stats2.lifecycle?.boundUserId).toBe("alice");
    } finally {
      await host2.stop();
      ctrl2.dispose();
    }
  });

  it("preserves shared-Mac lock_and_keep signed-out lock state across BrainWorker restarts", async () => {
    const vaultDir = makeTempDir("mnevie-lock-restart-");

    const pair1 = createInMemoryWorkerPair();
    const ctrl1 = createBrainWorkerController(pair1.workerPort);
    const host1 = new BrainWorkerHost({ transport: pair1.hostTransport });
    try {
      await host1.waitUntilReady();
      await host1.init({ deviceId: "mac-1", vaultDir });
      await host1.evaluateSignInBinding({
        userId: "alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: null,
      });
      const signOutRes = await host1.executeSignOut({
        localVaultDisposition: "lock_and_keep",
      });
      expect(signOutRes.lifecycle.vaultLocked).toBe(true);
      expect(signOutRes.lifecycle.signedOutLocked).toBe(true);
    } finally {
      await host1.stop();
      ctrl1.dispose();
    }

    // Restart BrainWorker on the locked vaultDir before any user signs back in
    const pair2 = createInMemoryWorkerPair();
    const ctrl2 = createBrainWorkerController(pair2.workerPort);
    const host2 = new BrainWorkerHost({ transport: pair2.hostTransport });
    try {
      await host2.waitUntilReady();
      const stats2 = await host2.init({ deviceId: "mac-1", vaultDir });
      expect(stats2.vaultLocked).toBe(true);
      expect(stats2.lifecycle?.signedOutLocked).toBe(true);
    } finally {
      await host2.stop();
      ctrl2.dispose();
    }
  });

  it("enforceSnapshotRetention skips protectedFilePath without aborting pruning of older unprotected snapshots", () => {
    const dir = makeTempDir("mnevie-ret-edge-");
    const snapDir = path.join(dir, "snapshots");
    fs.mkdirSync(snapDir, { recursive: true });

    for (let i = 0; i < 4; i += 1) {
      const p = path.join(snapDir, `s${i}.sqlite`);
      fs.writeFileSync(p, `snap-${i}`, "utf8");
      const ts = new Date(1_700_000_000_000 + i * 1000);
      fs.utimesSync(p, ts, ts);
    }

    const protectedPath = path.join(snapDir, "s0.sqlite");
    const pruned = enforceSnapshotRetention({
      snapshotDir: snapDir,
      maxRetained: 2,
      protectedFilePath: protectedPath,
    });

    expect(pruned).toBe(2);
    expect(fs.readdirSync(snapDir).sort()).toEqual(["s0.sqlite", "s3.sqlite"]);
  });
});
