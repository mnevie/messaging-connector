import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { startSplitDesktopRuntime } from "./connector-worker-host.js";

const RUNTIME_DIST_DIR = fileURLToPath(new URL("../../dist/runtime/", import.meta.url));

function createForkedChildTransport(scriptName: string): {
  transport: WorkerProcessTransport;
  child: ChildProcess;
} {
  const scriptPath = path.join(RUNTIME_DIST_DIR, scriptName);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Built worker script missing at ${scriptPath}. Run pnpm run build first.`);
  }
  const child = fork(scriptPath, [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      MNEVIE_WORKER_CHILD_IPC: "1",
    },
  });

  const transport: WorkerProcessTransport = {
    get pid() {
      return child.pid;
    },
    postMessage(message: unknown) {
      if (child.connected) {
        child.send(message as Parameters<ChildProcess["send"]>[0]);
      }
    },
    onMessage(listener: (message: unknown) => void) {
      child.on("message", listener);
      return () => {
        child.off("message", listener);
      };
    },
    onExit(listener: (code: number) => void) {
      const handler = (code: number | null) => {
        listener(code ?? 1);
      };
      child.on("exit", handler);
      return () => {
        child.off("exit", handler);
      };
    },
    kill() {
      return child.kill("SIGKILL");
    },
  };

  return { transport, child };
}

function makeSubprocessTestEvent(sourceEventId: string): NormalizedIncomingEvent {
  const nowIso = "2026-12-08T12:30:00.000Z";
  return {
    sourceId: "whatsapp",
    receivedAtIso: nowIso,
    event: {
      sourceEventId,
      kind: "message.created",
      occurredAt: nowIso,
      mode: "live",
      conversation: { externalId: "os-iso-conv-1", type: "direct", title: "OS Iso Contact" },
      direction: "inbound",
      sender: {
        externalId: "+15550000777",
        displayName: "OS Iso Contact",
        isSelf: false,
        identifiers: [{ type: "phone_e164", value: "+15550000777" }],
      },
      message: {
        transport: "whatsapp",
        contentType: "text",
        text: `OS crash isolation event ${sourceEventId}`,
      },
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Split Brain & Connector OS subprocess SIGKILL crash isolation", () => {
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    while (children.length > 0) {
      const proc = children.pop()!;
      if (proc.exitCode === null && !proc.killed) {
        proc.kill("SIGKILL");
      }
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-os-iso-"));
    tempDirs.push(dir);
    return dir;
  }

  it("isolates real OS SIGKILL crashes between Brain and Connector processes with packaged connectors.config.json", async () => {
    const userDataDir = makeTempDir();

    const runtime = await startSplitDesktopRuntime({
      useTunnelForVaultCapture: true,
      brainInit: { deviceId: "os-desktop-1" },
      connectorInit: {
        userDataDir,
        enableTestDispatch: true,
        pluginConfigOverrides: {
          "apple-messages": { autoStartSync: false, watchChatDb: false },
          whatsapp: { autoStartWorker: false },
          "google-messages": { autoStartWorker: false, autoConnect: false },
        },
      },
      brainTransportFactory: () => {
        const { transport, child } = createForkedChildTransport("brain-worker.js");
        children.push(child);
        return transport;
      },
      connectorTransportFactory: () => {
        const { transport, child } = createForkedChildTransport("connector-worker.js");
        children.push(child);
        return transport;
      },
    });

    try {
      const brainPid1 = runtime.brain.pid!;
      const connectorPid1 = runtime.connector.pid!;
      expect(brainPid1).toBeGreaterThan(0);
      expect(connectorPid1).toBeGreaterThan(0);
      expect(brainPid1).not.toBe(connectorPid1);

      // Dual-destination delivery to both mnevie (spooled) and local-brain (Brain Vault)
      await runtime.connector.dispatchTestEvents("whatsapp", [
        makeSubprocessTestEvent("os-evt-1"),
      ]);
      await waitFor(async () => {
        const stats = await runtime.brain.getVaultStats();
        const ui = await runtime.connector.getUiState();
        const mnevieSlot = ui.outgoing.find((s) => s.manifest.id === "mnevie");
        return stats.committedEvidenceCount === 1 && (mnevieSlot?.snapshot?.queuedEvents ?? 0) === 1;
      });

      // 1. SIGKILL Connector OS process -> Brain OS process stays alive & uncorrupted
      const connectorExit = new Promise<number>((resolve) => {
        runtime.connector.onExit((code) => resolve(code));
      });
      process.kill(connectorPid1, "SIGKILL");
      await connectorExit;

      expect(runtime.connector.isAlive()).toBe(false);
      expect(runtime.brain.isAlive()).toBe(true);
      expect(runtime.brain.pid).toBe(brainPid1);
      expect(await runtime.brain.ping()).toBe(true);
      expect((await runtime.brain.getVaultStats()).committedEvidenceCount).toBe(1);

      // Respawn Connector OS process and verify capture continues to intact Brain OS process
      await runtime.respawnConnector();
      const connectorPid2 = runtime.connector.pid!;
      expect(connectorPid2).not.toBe(connectorPid1);

      await runtime.connector.dispatchTestEvents("whatsapp", [
        makeSubprocessTestEvent("os-evt-2"),
      ]);
      await waitFor(async () => (await runtime.brain.getVaultStats()).committedEvidenceCount === 2);

      // 2. SIGKILL Brain OS process -> Connector OS process stays alive, gets bounded transport error, preserves cursor
      const brainExit = new Promise<number>((resolve) => {
        runtime.brain.onExit((code) => resolve(code));
      });
      process.kill(brainPid1, "SIGKILL");
      await brainExit;

      expect(runtime.brain.isAlive()).toBe(false);
      expect(runtime.connector.isAlive()).toBe(true);
      expect(runtime.connector.pid).toBe(connectorPid2);
      expect(await runtime.connector.ping()).toBe(true);

      await runtime.connector.dispatchTestEvents("whatsapp", [
        makeSubprocessTestEvent("os-evt-while-brain-killed"),
      ]);
      await waitFor(async () => {
        const ui = await runtime.connector.getUiState();
        const lb = ui.outgoing.find((s) => s.manifest.id === "local-brain");
        return lb?.snapshot?.status === "reconnecting" && (lb?.snapshot?.queuedEvents ?? 0) === 1;
      });

      // Respawn Brain OS process and drain pending event cleanly
      await runtime.respawnBrain();
      const drainRes = await runtime.connector.invokeAction("outgoing", "local-brain", "drain_now");
      expect(drainRes.ok).toBe(true);
      await waitFor(async () => (await runtime.brain.getVaultStats()).committedEvidenceCount === 1);
      const finalUi = await runtime.connector.getUiState();
      const finalLb = finalUi.outgoing.find((s) => s.manifest.id === "local-brain");
      expect(finalLb?.snapshot?.status).toBe("connected");
      expect(finalLb?.snapshot?.queuedEvents).toBe(0);
    } finally {
      await runtime.stop();
    }
  }, 30_000);
});
