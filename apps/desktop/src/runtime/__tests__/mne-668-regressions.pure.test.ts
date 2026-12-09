import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrainConnectionManager } from "../brain-connection-manager.js";
import {
  createNodeMessageChannelPair,
  type ParentPortLike,
  type WorkerProcessTransport,
} from "../brain-ipc-protocol.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createConnectorWorkerController } from "../connector-worker.js";
import { startSplitDesktopRuntime } from "../connector-worker-host.js";
import { startDesktopHostService } from "../desktop-host-service.js";
import { LeaseStateMachine } from "../lease-state-machine.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createTransportPair() {
  const hostMessageListeners = new Set<(msg: unknown) => void>();
  const hostExitListeners = new Set<(code: number) => void>();
  const workerMessageListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let crashed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (crashed) return;
      queueMicrotask(() => {
        if (!crashed) {
          for (const listener of Array.from(hostMessageListeners)) listener(message);
        }
      });
    },
    on(_event, listener) {
      workerMessageListeners.add(listener);
    },
    off(_event, listener) {
      workerMessageListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: 42_000,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (crashed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (!crashed) {
          for (const listener of Array.from(workerMessageListeners)) {
            listener({ data: message, ports });
          }
        }
      });
    },
    onMessage(listener) {
      hostMessageListeners.add(listener);
      return () => hostMessageListeners.delete(listener);
    },
    onExit(listener) {
      hostExitListeners.add(listener);
      return () => hostExitListeners.delete(listener);
    },
    kill() {
      if (!crashed) {
        crashed = true;
        for (const listener of Array.from(hostExitListeners)) listener(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

function createControllableIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: "Controllable Incoming",
      subtitle: "Pure test incoming",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<IncomingConnectorInstance> {
      let status: ConnectorSnapshot["status"] = "connected";
      const listeners = new Set<(s: ConnectorSnapshot) => void>();
      const snap = (): ConnectorSnapshot => ({
        status,
        statusLabel: status === "paused" ? "Paused" : "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      const emit = () => {
        const s = snap();
        for (const fn of listeners) fn(s);
      };
      return {
        async start() {},
        async stop() {},
        getSnapshot: snap,
        onStateChanged(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onEvents: () => () => {},
        async invokeAction(actionId) {
          if (actionId === "pause") {
            status = "paused";
            emit();
            return { ok: true };
          }
          if (actionId === "resume") {
            status = "connected";
            emit();
            return { ok: true };
          }
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function createNoopOutgoingCloudPlugin(): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "mnevie",
      direction: "outgoing",
      displayName: "Mnevie Cloud",
      subtitle: "Pure stub",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<OutgoingConnectorInstance> {
      return {
        async start() {},
        async stop() {},
        async ingest() {},
        getSnapshot: () => ({
          status: "connected",
          statusLabel: "Connected",
          uiView: { overviewCard: { metrics: [] }, sections: [] },
        }),
        onStateChanged: () => () => {},
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

describe("MNE-668 regression probes (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("does not overwrite forced_update_required or offline status when GET /v1/sessions/stream returns HTTP 426 or 503", async () => {
    const sm426 = new LeaseStateMachine({ deviceId: "mac-1" });
    sm426.onSignedIn({ userId: "user-1" });

    const manager426 = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        deviceId: "mac-1",
        brainVersion: "0.1.0",
        sessionHeartbeatMs: 50,
        leaseHeartbeatMs: 50,
      },
      {
        leaseStateMachine: sm426,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/brain/handshake") {
            return jsonResponse(200, {
              status: "ok",
              serverProtocolVersion: "1.0.0",
              minSupportedBrainVersion: "0.1.0",
              brainAuthorityMode: "desktop_primary",
            });
          }
          if (url.pathname === "/v1/brain/lease/acquire") {
            return jsonResponse(200, {
              leaseId: "lease-1",
              brainDeviceId: "mac-1",
              writerGeneration: 1,
              acquiredAt: "2026-12-09T00:00:00.000Z",
              expiresAt: "2026-12-09T00:01:00.000Z",
              status: "active",
            });
          }
          if (url.pathname === "/v1/sessions/register") {
            return jsonResponse(200, { registered: true, writerGeneration: 1 });
          }
          if (url.pathname === "/v1/sessions/stream") {
            return jsonResponse(426, {
              status: "upgrade_required",
              httpStatus: 426,
              code: "brain_upgrade_required",
              minSupportedBrainVersion: "0.3.0",
              killSwitchReason: "Stream protocol upgraded",
            });
          }
          return jsonResponse(500, {});
        },
      },
    );

    try {
      await manager426.start();
      expect(sm426.getSnapshot().state).toBe("forced_update_required");
      expect(manager426.getStatus().status).toBe("forced_update_required");
    } finally {
      manager426.dispose();
    }

    const sm503 = new LeaseStateMachine({ deviceId: "mac-2" });
    sm503.onSignedIn({ userId: "user-1" });
    let streamCalls = 0;

    const manager503 = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        deviceId: "mac-2",
        brainVersion: "0.1.0",
        reconnectBaseDelayMs: 25,
        reconnectMaxDelayMs: 50,
        sessionHeartbeatMs: 50,
        leaseHeartbeatMs: 50,
      },
      {
        leaseStateMachine: sm503,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/brain/handshake") {
            return jsonResponse(200, {
              status: "ok",
              serverProtocolVersion: "1.0.0",
              minSupportedBrainVersion: "0.1.0",
              brainAuthorityMode: "desktop_primary",
            });
          }
          if (url.pathname === "/v1/brain/lease/acquire") {
            return jsonResponse(200, {
              leaseId: "lease-1",
              brainDeviceId: "mac-2",
              writerGeneration: 1,
              acquiredAt: "2026-12-09T00:00:00.000Z",
              expiresAt: "2026-12-09T00:01:00.000Z",
              status: "active",
            });
          }
          if (url.pathname === "/v1/sessions/register") {
            return jsonResponse(200, { registered: true, writerGeneration: 1 });
          }
          if (url.pathname === "/v1/sessions/stream") {
            streamCalls += 1;
            return jsonResponse(503, { error: "temporarily_unavailable" });
          }
          return jsonResponse(500, {});
        },
      },
    );

    try {
      await manager503.start();
      expect(manager503.getStatus().status).toBe("offline");
      await new Promise((r) => setTimeout(r, 100));
      expect(streamCalls).toBeGreaterThanOrEqual(2);
    } finally {
      manager503.dispose();
    }
  });

  it("keeps forced_update_required locked across restarts on the same binary version even when 426 lacks minSupportedBrainVersion", async () => {
    const dir = makeTempDir("mnevie-426-persist-");
    const persistPath = path.join(dir, "brain-runtime-state.json");

    const sm1 = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    const manager = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        deviceId: "mac-1",
        brainVersion: "0.1.1",
      },
      {
        leaseStateMachine: sm1,
        fetchImpl: async () =>
          jsonResponse(426, {
            error: "upgrade_required",
            message: "Protocol version 1.0.0 is no longer supported",
          }),
      },
    );

    await manager.start();
    expect(sm1.getSnapshot().state).toBe("forced_update_required");
    manager.dispose();

    const sm2 = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    expect(sm2.getSnapshot().state).toBe("forced_update_required");
    expect(sm2.getSnapshot().capabilities.canCapture).toBe(false);
    expect(sm2.getSnapshot().capabilities.canProcess).toBe(false);
  });

  it("resumes local-brain outgoing capture after lease takeover following confirmed_another_holder", async () => {
    const userDataDir = makeTempDir("mnevie-takeover-ui-");
    const vaultDir = makeTempDir("mnevie-takeover-vault-");
    const channels: Array<ReturnType<typeof createNodeMessageChannelPair>> = [];
    const pureConfig: ConnectorAppConfig = {
      incoming: [
        { id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} },
      ],
      outgoing: [
        { id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} },
        { id: "local-brain", package: "@mnevie/outgoing-local-brain", enabled: true, config: {} },
      ],
      routes: [
        { incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true },
        { incomingId: "synthetic-in", outgoingId: "local-brain", enabled: true },
      ],
    };

    const rt = await startSplitDesktopRuntime({
      brainInit: { deviceId: "mac-takeover-1", vaultDir },
      connectorInit: { userDataDir, connectorsConfig: pureConfig, enableTestDispatch: true },
      brainTransportFactory: () => {
        const pair = createTransportPair();
        createBrainWorkerController(pair.workerPort);
        return pair.hostTransport;
      },
      connectorTransportFactory: () => {
        const pair = createTransportPair();
        createConnectorWorkerController(pair.workerPort, {
          hostServiceStarter: (opts) =>
            startDesktopHostService({
              ...opts,
              pluginOverrides: {
                "@mnevie/synthetic-in": createControllableIncomingPlugin("synthetic-in"),
                "@mnevie/synthetic-mnevie": createNoopOutgoingCloudPlugin(),
              },
            }),
        });
        return pair.hostTransport;
      },
      channelPairFactory: () => {
        const ch = createNodeMessageChannelPair();
        channels.push(ch);
        return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
      },
    });

    try {
      await rt.brain.setLeaseMode("superseded_other", 5);
      await new Promise((r) => setTimeout(r, 50));
      let ui = await rt.connector.getUiState();
      expect(
        ui.outgoing.find((o) => o.manifest.id === "local-brain")?.snapshot?.status,
      ).toBe("takeover_displaced");

      await rt.brain.setLeaseMode("active_self", 6);
      await new Promise((r) => setTimeout(r, 80));
      ui = await rt.connector.getUiState();
      expect(
        ui.outgoing.find((o) => o.manifest.id === "local-brain")?.snapshot?.status,
      ).toBe("connected");
    } finally {
      for (const ch of channels) {
        ch.port1.close();
        ch.port2.close();
      }
      await rt.stop();
    }
  });

  it("sends session ttlMs > sessionHeartbeatMs, reconnects on transient 409 session_superseded, and routes 403 registration_not_authorized to onAuthRejected", async () => {
    vi.useFakeTimers();
    try {
      const observedSessionTtls: number[] = [];
      let streamQueryTtl: string | null = null;
      const authRejections: Array<{ status: number; code: string }> = [];
      let leaseHeartbeatMode: "ok" | "auth_403" = "ok";

      const sm = new LeaseStateMachine({ deviceId: "mac-ttl-1" });
      sm.onSignedIn({ userId: "user-1" });

      const manager = new BrainConnectionManager(
        {
          brokerBaseUrl: "https://broker.example.test",
          authToken: "tok",
          deviceId: "mac-ttl-1",
          brainVersion: "0.1.1",
          sessionHeartbeatMs: 60_000,
          leaseHeartbeatMs: 20_000,
          leaseTtlMs: 60_000,
          reconnectBaseDelayMs: 500,
          reconnectMaxDelayMs: 2_000,
        },
        {
          leaseStateMachine: sm,
          onAuthRejected: (status, code) => authRejections.push({ status, code }),
          fetchImpl: async (input, init) => {
            const url = new URL(String(input));
            const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
            if (url.pathname === "/v1/brain/handshake") {
              return jsonResponse(200, {
                status: "ok",
                serverProtocolVersion: "1.0.0",
                minSupportedBrainVersion: "0.1.0",
                brainAuthorityMode: "desktop_primary",
              });
            }
            if (url.pathname === "/v1/brain/lease/acquire") {
              return jsonResponse(200, {
                leaseId: "lease-1",
                brainDeviceId: "mac-ttl-1",
                writerGeneration: 2,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:01:00.000Z",
                status: "active",
              });
            }
            if (url.pathname === "/v1/sessions/register") {
              observedSessionTtls.push(Number(body["ttlMs"]));
              return jsonResponse(200, { registered: true, writerGeneration: 2 });
            }
            if (url.pathname === "/v1/sessions/heartbeat") {
              observedSessionTtls.push(Number(body["ttlMs"]));
              return jsonResponse(409, {
                error: "session_superseded",
                message: "Session connection was superseded or expired",
              });
            }
            if (url.pathname === "/v1/brain/lease/heartbeat") {
              if (leaseHeartbeatMode === "auth_403") {
                return jsonResponse(403, {
                  error: "registration_not_authorized",
                  message: "Account access revoked",
                });
              }
              return jsonResponse(200, {
                leaseId: "lease-1",
                brainDeviceId: "mac-ttl-1",
                writerGeneration: 2,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:02:00.000Z",
                status: "active",
              });
            }
            return jsonResponse(404, {});
          },
          streamConnector: async ({ url }) => {
            streamQueryTtl = new URL(url).searchParams.get("ttlMs");
            return { close: () => {} };
          },
        },
      );

      await manager.start();
      expect(observedSessionTtls[0]).toBe(120_000);
      expect(observedSessionTtls[0]).toBeGreaterThan(60_000);
      expect(streamQueryTtl).toBe("120000");

      // Transient 409 session_superseded schedules reconnect instead of confirmed_another_holder lockout
      expect(await manager.sendSessionHeartbeat()).toBe(false);
      expect(observedSessionTtls[1]).toBe(120_000);
      expect(sm.getSnapshot().state).toBe("offline_lease_unverified");
      expect(manager.getStatus().status).toBe("offline");

      // Advance past reconnect delay -> recovers back to online_lease_held
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manager.getStatus().status).toBe("connected");
      expect(sm.getSnapshot().state).toBe("online_lease_held");

      // 403 registration_not_authorized on lease heartbeat triggers onAuthRejected instead of confirmed_another_holder
      leaseHeartbeatMode = "auth_403";
      expect(await manager.sendLeaseHeartbeat()).toBe(false);
      expect(authRejections).toEqual([{ status: 403, code: "registration_not_authorized" }]);
      expect(sm.getSnapshot().state).not.toBe("confirmed_another_holder");
      expect(manager.getStatus().status).toBe("disconnected");

      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("initializes BrainWorker once in main.ts and restores persisted confirmed_another_holder on single init", async () => {
    const mainSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../main.ts"),
      "utf8",
    );
    const interactiveSection = mainSource.slice(
      mainSource.indexOf("async function startInteractiveDesktopConnector"),
    );
    const initCallMatches = interactiveSection.match(/brainHost\.init\(/g) ?? [];
    expect(initCallMatches).toHaveLength(1);
    expect(interactiveSection).toContain("createElectronAppPaths");

    const vaultDir = makeTempDir("mnevie-single-init-vault-");
    const smSeed = new LeaseStateMachine({
      deviceId: "mac-single-init",
      persistPath: path.join(vaultDir, "brain-runtime-state.json"),
    });
    smSeed.onSignedIn({ userId: "user-1" });
    smSeed.onAnotherHolderConfirmed({
      holderDeviceId: "other-mac",
      holderDeviceLabel: "Other Mac",
      writerGeneration: 15,
    });

    const pair = createTransportPair();
    const host = new BrainWorkerHost({ transport: pair.hostTransport });
    createBrainWorkerController(pair.workerPort);
    try {
      await host.waitUntilReady();
      const stats = await host.init({ deviceId: "mac-single-init", vaultDir });
      expect(stats.leaseState).toBe("confirmed_another_holder");
      expect(stats.holderDeviceLabel).toBe("Other Mac");
      expect(stats.writerGeneration).toBe(15);
    } finally {
      await host.stop();
    }
  });
});
