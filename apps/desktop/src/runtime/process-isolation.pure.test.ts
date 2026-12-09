import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  NormalizedIncomingEvent,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { afterEach, describe, expect, it } from "vitest";
import {
  createNodeMessageChannelPair,
  type ParentPortLike,
  type WorkerProcessTransport,
} from "./brain-ipc-protocol.js";
import { createBrainWorkerController } from "./brain-worker.js";
import { createConnectorWorkerController } from "./connector-worker.js";
import { startSplitDesktopRuntime } from "./connector-worker-host.js";
import { startDesktopHostService } from "./desktop-host-service.js";

function createInMemoryWorkerTransportPair(): {
  hostTransport: WorkerProcessTransport;
  workerPort: ParentPortLike;
  simulateCrash: (code?: number) => void;
} {
  const hostMessageListeners = new Set<(msg: unknown) => void>();
  const hostExitListeners = new Set<(code: number) => void>();
  const workerMessageListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let crashed = false;
  let exitCodeSent = false;

  const emitExit = (code: number) => {
    if (exitCodeSent) return;
    exitCodeSent = true;
    for (const listener of Array.from(hostExitListeners)) {
      listener(code);
    }
  };

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (crashed) return;
      queueMicrotask(() => {
        if (crashed) return;
        for (const listener of Array.from(hostMessageListeners)) {
          listener(message);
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
    pid: Math.floor(10_000 + Math.random() * 50_000),
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (crashed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (crashed) return;
        for (const listener of Array.from(workerMessageListeners)) {
          listener({ data: message, ports });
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
        emitExit(0);
      }
      return true;
    },
  };

  return {
    hostTransport,
    workerPort,
    simulateCrash: (code = 137) => {
      crashed = true;
      emitExit(code);
    },
  };
}

function makePureSyntheticEvent(sourceId: string, sourceEventId: string): NormalizedIncomingEvent {
  const nowIso = "2026-12-08T12:00:00.000Z";
  return {
    sourceId,
    receivedAtIso: nowIso,
    event: {
      sourceEventId,
      kind: "message.created",
      occurredAt: nowIso,
      mode: "live",
      conversation: { externalId: "iso-conv-1", type: "direct", title: "Isolation Contact" },
      direction: "inbound",
      sender: {
        externalId: "+15550000888",
        displayName: "Isolation Contact",
        isSelf: false,
        identifiers: [{ type: "phone_e164", value: "+15550000888" }],
      },
      message: {
        transport: "sms",
        contentType: "text",
        text: `Pure isolation message ${sourceEventId}`,
      },
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createSyntheticIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: "Synthetic SMS",
      subtitle: "Pure test source",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<IncomingConnectorInstance> {
      const snap: ConnectorSnapshot = {
        status: "connected",
        statusLabel: "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      };
      return {
        async start() {},
        async stop() {},
        getSnapshot: () => snap,
        onStateChanged: () => () => {},
        onEvents: () => () => {},
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function createSyntheticCloudStubPlugin(deliveredIds: string[]): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "mnevie",
      direction: "outgoing",
      displayName: "Mnevie Cloud Stub",
      subtitle: "Pure test sink",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<OutgoingConnectorInstance> {
      const listeners = new Set<(snap: ConnectorSnapshot) => void>();
      const snap = (): ConnectorSnapshot => ({
        status: "connected",
        statusLabel: "Connected",
        queuedEvents: deliveredIds.length,
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      return {
        async start() {},
        async stop() {},
        async ingest(_sourceId, events) {
          for (const item of events) {
            deliveredIds.push(item.event.sourceEventId);
          }
          const current = snap();
          for (const listener of listeners) listener(current);
        },
        getSnapshot: snap,
        onStateChanged(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

describe("Split Brain & Connector process isolation (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-pure-iso-"));
    tempDirs.push(dir);
    return dir;
  }

  it("isolates Vault DEK in Brain, routes dual-destination via MessageChannel, and survives both Connector and Brain crashes", async () => {
    const userDataDir = makeTempDir();
    const cloudDelivered: string[] = [];
    const pureConfig: ConnectorAppConfig = {
      incoming: [
        { id: "synthetic-sms", package: "@mnevie/synthetic-sms", enabled: true, config: {} },
      ],
      outgoing: [
        { id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} },
        { id: "local-brain", package: "@mnevie/outgoing-local-brain", enabled: true, config: {} },
      ],
      routes: [
        { incomingId: "synthetic-sms", outgoingId: "mnevie", enabled: true },
        { incomingId: "synthetic-sms", outgoingId: "local-brain", enabled: true },
      ],
    };

    const brainPairs: Array<ReturnType<typeof createInMemoryWorkerTransportPair>> = [];
    const connectorPairs: Array<ReturnType<typeof createInMemoryWorkerTransportPair>> = [];
    const activeChannels: Array<ReturnType<typeof createNodeMessageChannelPair>> = [];

    const spawnBrainPair = () => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createBrainWorkerController(pair.workerPort);
      const origCrash = pair.simulateCrash;
      pair.simulateCrash = (code = 137) => {
        ctrl.dispose();
        origCrash(code);
      };
      brainPairs.push(pair);
      return pair.hostTransport;
    };

    const spawnConnectorPair = () => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createConnectorWorkerController(pair.workerPort, {
        hostServiceStarter: (opts) =>
          startDesktopHostService({
            ...opts,
            pluginOverrides: {
              "@mnevie/synthetic-sms": createSyntheticIncomingPlugin("synthetic-sms"),
              "@mnevie/synthetic-mnevie": createSyntheticCloudStubPlugin(cloudDelivered),
            },
          }),
      });
      const origCrash = pair.simulateCrash;
      pair.simulateCrash = (code = 137) => {
        ctrl.dispose();
        origCrash(code);
      };
      connectorPairs.push(pair);
      return pair.hostTransport;
    };

    const runtime = await startSplitDesktopRuntime({
      brainInit: { deviceId: "pure-desktop-1" },
      connectorInit: {
        userDataDir,
        connectorsConfig: pureConfig,
        enableTestDispatch: true,
      },
      brainTransportFactory: spawnBrainPair,
      connectorTransportFactory: spawnConnectorPair,
      channelPairFactory: () => {
        const ch = createNodeMessageChannelPair();
        activeChannels.push(ch);
        return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
      },
    });

    try {
      const stats0 = await runtime.brain.getVaultStats();
      expect(stats0.hasVaultDek).toBe(true);
      expect("vaultDek" in stats0).toBe(false);

      // 1. Dual-destination dispatch through ConnectorRouter -> mnevie + local-brain -> MessagePort -> Brain
      await runtime.connector.dispatchTestEvents("synthetic-sms", [
        makePureSyntheticEvent("synthetic-sms", "pure-evt-1"),
      ]);
      await waitFor(async () => {
        const stats = await runtime.brain.getVaultStats();
        return stats.committedEvidenceCount === 1 && cloudDelivered.length === 1;
      });
      expect(cloudDelivered).toEqual(["pure-evt-1"]);

      // 2. Connector crash does NOT crash Brain or corrupt committed Vault state
      const brainBeforeConnCrash = runtime.brain;
      connectorPairs[0]!.simulateCrash(137);
      activeChannels[0]!.port2.close();

      expect(runtime.connector.isAlive()).toBe(false);
      expect(brainBeforeConnCrash.isAlive()).toBe(true);
      expect(await brainBeforeConnCrash.ping()).toBe(true);
      expect((await brainBeforeConnCrash.getVaultStats()).committedEvidenceCount).toBe(1);

      // Respawn Connector and verify capture resumes to the SAME intact Brain
      await runtime.respawnConnector();
      await runtime.connector.dispatchTestEvents("synthetic-sms", [
        makePureSyntheticEvent("synthetic-sms", "pure-evt-2"),
      ]);
      await waitFor(async () => (await runtime.brain.getVaultStats()).committedEvidenceCount === 2);

      // 3. Brain crash does NOT crash Connector; local-brain receives bounded error and retains cursor/events
      const connectorBeforeBrainCrash = runtime.connector;
      brainPairs[0]!.simulateCrash(137);
      activeChannels[1]!.port1.close();

      expect(runtime.brain.isAlive()).toBe(false);
      expect(connectorBeforeBrainCrash.isAlive()).toBe(true);
      expect(await connectorBeforeBrainCrash.ping()).toBe(true);

      await connectorBeforeBrainCrash.dispatchTestEvents("synthetic-sms", [
        makePureSyntheticEvent("synthetic-sms", "pure-evt-while-brain-down"),
      ]);
      await waitFor(async () => {
        const ui = await connectorBeforeBrainCrash.getUiState();
        const lb = ui.outgoing.find((s) => s.manifest.id === "local-brain");
        return lb?.snapshot?.status === "reconnecting" && (lb?.snapshot?.queuedEvents ?? 0) === 1;
      });

      // Respawn Brain -> fresh MessageChannel -> pending event drains automatically
      await runtime.respawnBrain();
      await waitFor(async () => {
        const stats = await runtime.brain.getVaultStats();
        const ui = await runtime.connector.getUiState();
        const lb = ui.outgoing.find((s) => s.manifest.id === "local-brain");
        return stats.committedEvidenceCount === 1 && (lb?.snapshot?.queuedEvents ?? 0) === 0;
      });
      expect((await runtime.connector.getUiState()).outgoing.find((s) => s.manifest.id === "local-brain")?.snapshot?.status).toBe("connected");
    } finally {
      for (const ch of activeChannels) {
        ch.port1.close();
        ch.port2.close();
      }
      await runtime.stop();
    }
  });

  it("forwards rpcTimeoutMs and initTimeoutMs to BrainWorkerHost and ConnectorWorkerHost", async () => {
    const userDataDir = makeTempDir();
    const slowConfig: ConnectorAppConfig = {
      incoming: [],
      outgoing: [{ id: "local-brain", package: "@mnevie/outgoing-local-brain", enabled: true, config: {} }],
      routes: [],
    };
    const channels: Array<ReturnType<typeof createNodeMessageChannelPair>> = [];

    const createSlowInitConnectorTransport = (initDelayMs: number) => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createConnectorWorkerController(pair.workerPort, {
        hostServiceStarter: async (opts) => {
          await new Promise((resolve) => setTimeout(resolve, initDelayMs));
          return await startDesktopHostService(opts);
        },
      });
      const origKill = pair.hostTransport.kill.bind(pair.hostTransport);
      pair.hostTransport.kill = () => {
        ctrl.dispose();
        return origKill();
      };
      return pair.hostTransport;
    };

    const createFastBrainTransport = () => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createBrainWorkerController(pair.workerPort);
      const origKill = pair.hostTransport.kill.bind(pair.hostTransport);
      pair.hostTransport.kill = () => {
        ctrl.dispose();
        return origKill();
      };
      return pair.hostTransport;
    };

    // 1. Short rpcTimeoutMs without separate initTimeoutMs rejects slow init cleanly.
    await expect(
      startSplitDesktopRuntime({
        rpcTimeoutMs: 40,
        connectorInit: { userDataDir, connectorsConfig: slowConfig },
        brainTransportFactory: createFastBrainTransport,
        connectorTransportFactory: () => createSlowInitConnectorTransport(150),
        channelPairFactory: () => {
          const ch = createNodeMessageChannelPair();
          channels.push(ch);
          return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
        },
      }),
    ).rejects.toMatchObject({ code: "connector_worker_rpc_timeout" });

    // 2. Generous initTimeoutMs allows slow cold plugin init while keeping rpcTimeoutMs intact.
    const runtime = await startSplitDesktopRuntime({
      rpcTimeoutMs: 2_000,
      initTimeoutMs: 2_000,
      connectorInit: { userDataDir, connectorsConfig: slowConfig },
      brainTransportFactory: createFastBrainTransport,
      connectorTransportFactory: () => createSlowInitConnectorTransport(150),
      channelPairFactory: () => {
        const ch = createNodeMessageChannelPair();
        channels.push(ch);
        return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
      },
    });
    try {
      expect(await runtime.brain.ping()).toBe(true);
      expect(await runtime.connector.ping()).toBe(true);
    } finally {
      for (const ch of channels) {
        ch.port1.close();
        ch.port2.close();
      }
      await runtime.stop();
    }
  });

  it("disposes failed worker hosts without leaking when spawnConnector or bridgeChannel fails", async () => {
    const userDataDir = makeTempDir();
    const slowConfig: ConnectorAppConfig = {
      incoming: [],
      outgoing: [{ id: "local-brain", package: "@mnevie/outgoing-local-brain", enabled: true, config: {} }],
      routes: [],
    };
    const channels: Array<ReturnType<typeof createNodeMessageChannelPair>> = [];

    let brainKilled = false;
    let connectorKilled = false;

    const createTrackedBrainTransport = () => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createBrainWorkerController(pair.workerPort);
      const origKill = pair.hostTransport.kill.bind(pair.hostTransport);
      pair.hostTransport.kill = () => {
        brainKilled = true;
        ctrl.dispose();
        return origKill();
      };
      return pair.hostTransport;
    };

    const createTrackedSlowConnectorTransport = (initDelayMs: number) => {
      const pair = createInMemoryWorkerTransportPair();
      const ctrl = createConnectorWorkerController(pair.workerPort, {
        hostServiceStarter: async (opts) => {
          await new Promise((resolve) => setTimeout(resolve, initDelayMs));
          return await startDesktopHostService(opts);
        },
      });
      const origKill = pair.hostTransport.kill.bind(pair.hostTransport);
      pair.hostTransport.kill = () => {
        connectorKilled = true;
        ctrl.dispose();
        return origKill();
      };
      return pair.hostTransport;
    };

    await expect(
      startSplitDesktopRuntime({
        rpcTimeoutMs: 40,
        connectorInit: { userDataDir, connectorsConfig: slowConfig },
        brainTransportFactory: createTrackedBrainTransport,
        connectorTransportFactory: () => createTrackedSlowConnectorTransport(150),
        channelPairFactory: () => {
          const ch = createNodeMessageChannelPair();
          channels.push(ch);
          return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
        },
      }),
    ).rejects.toMatchObject({ code: "connector_worker_rpc_timeout" });

    try {
      expect(brainKilled).toBe(true);
      expect(connectorKilled).toBe(true);
    } finally {
      for (const ch of channels) {
        ch.port1.close();
        ch.port2.close();
      }
    }
  });
});
