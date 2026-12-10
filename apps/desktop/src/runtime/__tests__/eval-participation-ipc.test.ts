import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectorAppConfig } from "@mnevie/connector-core";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { ReplayArtifact } from "@mnevie/brain-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import { registerControlWindowIpcHandlers, type IpcMainLike } from "../../ui/control-window.js";
import type { EvalParticipationActionResult } from "../../ui/ipc-types.js";
import type { ParentPortLike, WorkerProcessTransport } from "../brain-ipc-protocol.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { startDesktopHostService } from "../desktop-host-service.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-eval-ipc-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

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

function makeArtifact(id: string): ReplayArtifact {
  return {
    artifactId: id,
    runId: `run-${id}`,
    traceId: `trace-${id}`,
    userId: "user-alice",
    circleId: null,
    engine: "brain-actions",
    engineRelease: "0.1.3",
    modelConfig: { provider: "vertex", model: "gemini-2.5-flash" },
    promptFingerprint: "a".repeat(64),
    toolManifestVersion: "1.0.0",
    sourceEvidence: {
      sourceRevisionId: "rev-1",
      sourceType: "direct_chat",
      channel: "whatsapp",
      rawTextHash: "b".repeat(64),
      scrubbedText: "Schedule lunch tomorrow",
      metadata: { channelProfile: "direct_chat" },
    },
    initialInputs: {
      systemPromptHash: "c".repeat(64),
      instructions: "inst",
      userPromptScrubbed: "Schedule lunch tomorrow",
    },
    lookupSnapshots: [],
    modelVisibleSequence: [],
    attemptedCommands: [],
    orderedReads: [],
    componentCaptures: [],
    dependencyChecksums: {},
    status: "succeeded",
    createdAt: "2026-12-10T10:00:00.000Z",
    expiresAt: "2026-12-17T10:00:00.000Z",
  };
}

describe("MNE-693 Electron evalParticipation IPC & lifecycle integration", () => {
  it("bridges mc:eval-participation:{get-state,set-enabled} via DesktopHostService -> BrainWorkerHost -> EvalConsentStore with sign-in sync and sign-out/lock/account-switch abort", async () => {
    const vaultDir = makeTempDir();
    const userDataDir = makeTempDir();
    const cloudEnabledByUser: Record<string, boolean> = {
      "user-alice": false,
      "user-bob": true,
    };
    let activeCloudUserId: string | null = null;
    const cloudRequests: Array<{ method: string; url: string; body?: unknown }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      cloudRequests.push({ method, url, body });

      if (url.endsWith("/api/mobile/evaluation/participation")) {
        const uid = activeCloudUserId ?? "unknown";
        if (method === "GET") {
          const enabled = cloudEnabledByUser[uid] ?? false;
          return new Response(
            JSON.stringify({
              participation: {
                participationEnabled: enabled,
                helpImproveMnevieEnabled: enabled,
                status: enabled ? "opted_in" : "opted_out",
                policyVersion: "2026-12-10.v1",
                cohortAllowed: true,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "PATCH") {
          const nextEnabled = Boolean(body?.["enabled"]);
          cloudEnabledByUser[uid] = nextEnabled;
          return new Response(
            JSON.stringify({
              participation: {
                participationEnabled: nextEnabled,
                helpImproveMnevieEnabled: nextEnabled,
                status: nextEnabled ? "opted_in" : "revoked",
                policyVersion: "2026-12-10.v1",
                cohortAllowed: true,
              },
              revokedCascadeSummary: { bundlesPurged: nextEnabled ? 0 : 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      secretStore: createInMemorySecretStore(),
      fetchImpl,
      clearOAuthTokens: () => {
        activeCloudUserId = null;
      },
    });
    const brainHost = new BrainWorkerHost({ transport: hostTransport });

    const ipcHandlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>();
    const ipc: IpcMainLike = {
      handle: (ch, fn) => ipcHandlers.set(ch, fn),
      removeHandler: (ch) => ipcHandlers.delete(ch),
    };
    const pureConfig: ConnectorAppConfig = { incoming: [], outgoing: [], routes: [] };

    const hostSvc = await startDesktopHostService({
      userDataDir,
      connectorsConfig: pureConfig,
      evalParticipationBridge: {
        getState: () => brainHost.evalParticipationGetState(),
        setEnabled: (enabled) => brainHost.evalParticipationSetEnabled(enabled),
      },
    });
    const disposeIpc = registerControlWindowIpcHandlers(hostSvc, ipc);

    try {
      await brainHost.waitUntilReady();
      const stats = await brainHost.init({
        deviceId: "mac-ipc-eval-1",
        vaultDir,
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "bearer-eval-1",
        authorityMode: "desktop_primary",
      });

      const getStateIpc = ipcHandlers.get("mc:eval-participation:get-state")!;
      const setEnabledIpc = ipcHandlers.get("mc:eval-participation:set-enabled")!;
      expect(getStateIpc).toBeTypeOf("function");
      expect(setEnabledIpc).toBeTypeOf("function");

      // 1. Accountless defaults strictly OFF and rejects opt-in
      const accGet = (await getStateIpc(null)) as EvalParticipationActionResult;
      expect(accGet.ok).toBe(true);
      expect(accGet.data).toMatchObject({
        accountMode: "accountless",
        explicitUserChoice: null,
        inheritedDefault: false,
        effectiveOptIn: false,
        blockedReason: "accountless_mode_forbidden",
      });

      const accSet = (await setEnabledIpc(null, true)) as EvalParticipationActionResult;
      expect(accSet.ok).toBe(false);
      expect(accSet.reason).toBe("accountless_mode_forbidden");
      expect(accSet.data?.effectiveOptIn).toBe(false);

      // Invalid IPC argument type is rejected cleanly
      await expect(Promise.resolve().then(() => setEnabledIpc(null, "true"))).rejects.toThrow(
        TypeError,
      );

      // 2. Sign in Alice -> automatically syncs Cloud state (starts OFF)
      activeCloudUserId = "user-alice";
      await brainHost.evaluateSignInBinding({
        userId: "user-alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: stats.vaultId,
      });
      // Give the async post-sign-in syncFromCloud a tick to settle
      await new Promise((r) => setTimeout(r, 20));
      expect(
        cloudRequests.some(
          (c) => c.method === "GET" && c.url.endsWith("/api/mobile/evaluation/participation"),
        ),
      ).toBe(true);

      const aliceInitial = (await getStateIpc(null)) as EvalParticipationActionResult;
      expect(aliceInitial.ok).toBe(true);
      expect(aliceInitial.data).toMatchObject({
        accountMode: "signed_in",
        userId: "user-alice",
        effectiveOptIn: false,
        inheritedDefault: false,
      });

      // 3. Toggle opt-in ON via Electron IPC -> persists encrypted + PATCHes Cloud
      const aliceOptIn = (await setEnabledIpc(null, true)) as EvalParticipationActionResult;
      expect(aliceOptIn.ok).toBe(true);
      expect(aliceOptIn.data).toMatchObject({
        accountMode: "signed_in",
        explicitUserChoice: true,
        effectiveOptIn: true,
        blockedReason: null,
      });
      expect(cloudRequests.at(-1)).toMatchObject({
        method: "PATCH",
        body: { enabled: true, surface: "desktop" },
      });

      // 4. Queued upload aborts immediately when vault locks OR user signs out
      const store = ctrl.getEvalConsentStore();
      const uploadedIds: string[] = [];
      let releaseFirst!: () => void;
      const blocker = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const firstUpload = store.enqueueUpload(makeArtifact("ipc-art-1"), async (p) => {
        uploadedIds.push(p.artifactId);
        await blocker;
      });
      const secondUpload = store.enqueueUpload(makeArtifact("ipc-art-2"), async (p) => {
        uploadedIds.push(p.artifactId);
      });

      await brainHost.setVaultLocked(true);
      releaseFirst();
      const [u1, u2] = await Promise.all([firstUpload, secondUpload]);
      expect(u1.uploaded).toBe(true);
      expect(u2.uploaded).toBe(false);
      expect(uploadedIds).toEqual(["ipc-art-1"]);

      await brainHost.setVaultLocked(false);

      // Queue another upload and verify executeSignOut aborts queued uploads and forces accountless OFF
      let releaseSignOutFirst!: () => void;
      const blocker2 = new Promise<void>((r) => {
        releaseSignOutFirst = r;
      });
      const s1 = store.enqueueUpload(makeArtifact("ipc-art-3"), async (p) => {
        uploadedIds.push(p.artifactId);
        await blocker2;
      });
      const s2 = store.enqueueUpload(makeArtifact("ipc-art-4"), async (p) => {
        uploadedIds.push(p.artifactId);
      });

      await brainHost.executeSignOut({ localVaultDisposition: "lock_and_keep" });
      releaseSignOutFirst();
      const [su1, su2] = await Promise.all([s1, s2]);
      expect(su1.uploaded).toBe(true);
      expect(su2.uploaded).toBe(false);
      expect(uploadedIds).toEqual(["ipc-art-1", "ipc-art-3"]);

      const afterSignOut = (await getStateIpc(null)) as EvalParticipationActionResult;
      expect(afterSignOut.ok).toBe(true);
      expect(afterSignOut.data).toMatchObject({
        accountMode: "accountless",
        effectiveOptIn: false,
        blockedReason: "accountless_mode_forbidden",
      });

      // 5. Switching to Bob (separate vault via collision resolution) syncs Bob's Cloud state cleanly
      activeCloudUserId = "user-bob";
      const bobEval = await brainHost.evaluateSignInBinding({
        userId: "user-bob",
        userLabel: "bob@example.test",
        cloudActiveVaultId: null,
      });
      expect(bobEval.evaluation.status).toBe("collision");
      await brainHost.resolveVaultCollision("archive_and_create_new");
      await new Promise((r) => setTimeout(r, 20));

      const bobState = (await getStateIpc(null)) as EvalParticipationActionResult;
      expect(bobState.ok).toBe(true);
      expect(bobState.data).toMatchObject({
        accountMode: "signed_in",
        userId: "user-bob",
        effectiveOptIn: true,
      });
    } finally {
      disposeIpc();
      await hostSvc.stop();
      await brainHost.stop();
      ctrl.dispose();
    }
  });
});
