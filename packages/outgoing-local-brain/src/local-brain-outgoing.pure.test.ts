import {
  VAULT_CAPTURE_IPC_CHANNEL,
  type VaultCaptureRequest,
} from "@mnevie/brain-ports/ipc";
import { createInMemoryBrainPortsBundle } from "@mnevie/brain-ports/stubs";
import { ConnectorRouter, PluginLoader } from "@mnevie/connector-core";
import {
  assertValidConnectorSnapshot,
  createSyntheticNormalizedIncomingEvent,
  createTestPluginContext,
  runOutgoingPluginConformance,
} from "@mnevie/connector-core/testing";
import { SanitizedDiagnosticsSnapshotSchema } from "@mnevie/connector-kit/diagnostics";
import { getPlatformInfo } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import localBrainOutgoingPlugin, {
  LocalBrainOutgoingInstance,
  OutgoingLocalBrainConfigSchema,
  type LocalBrainOutgoingConfig,
} from "./index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {});
  }
});

describe("@mnevie/outgoing-local-brain plugin", () => {
  it("passes runOutgoingPluginConformance and PluginLoader verification", async () => {
    await runOutgoingPluginConformance({
      plugin: localBrainOutgoingPlugin,
      sampleAction: { actionId: "drain_now" },
    });

    const brainBundle = createInMemoryBrainPortsBundle();
    await runOutgoingPluginConformance({
      plugin: localBrainOutgoingPlugin,
      config: {
        sendVaultCaptureRequest: async (_ch, req) => await brainBundle.vaultCapture.handleCapture(req),
      },
      sampleAction: { actionId: "drain_now" },
    });

    const loader = new PluginLoader({
      importer: async (pkg) => {
        if (pkg === "@mnevie/outgoing-local-brain") {
          return { default: localBrainOutgoingPlugin };
        }
        throw new Error(`Unexpected import: ${pkg}`);
      },
    });
    const loaded = await loader.loadPlugin(
      {
        id: "local-brain",
        package: "@mnevie/outgoing-local-brain",
        enabled: true,
        config: {},
      },
      "outgoing",
      getPlatformInfo().kind,
    );
    expect(loaded.manifest.id).toBe("local-brain");
    expect(loaded.manifest.direction).toBe("outgoing");
    expect(loaded.manifest.platforms).toEqual(["macos", "windows", "linux"]);
  });

  it("submits VaultCaptureRequest over VAULT_CAPTURE_IPC_CHANNEL and continues capture offline/unleased", async () => {
    const brainBundle = createInMemoryBrainPortsBundle();
    const seenChannels: string[] = [];
    const seenRequests: VaultCaptureRequest[] = [];

    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        batchSize: 2,
        sendVaultCaptureRequest: async (channel, request) => {
          seenChannels.push(channel);
          seenRequests.push(request);
          return await brainBundle.vaultCapture.handleCapture(request);
        },
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());

    await instance.registerSource({
      id: "apple-messages",
      displayName: "Apple Messages",
      kind: "imessage",
    });
    await instance.start();

    const evt1 = createSyntheticNormalizedIncomingEvent("apple-messages", {
      sourceEventId: "am-offline-1",
      text: "Offline private note 1",
    });
    const evt2 = createSyntheticNormalizedIncomingEvent("apple-messages", {
      sourceEventId: "am-offline-2",
      text: "Offline private note 2",
    });
    const evt3 = createSyntheticNormalizedIncomingEvent("apple-messages", {
      sourceEventId: "am-offline-3",
      text: "Offline private note 3",
    });

    await instance.ingest("apple-messages", [evt1, evt2, evt3]);

    expect(seenChannels).toEqual([VAULT_CAPTURE_IPC_CHANNEL, VAULT_CAPTURE_IPC_CHANNEL]);
    expect(seenRequests.map((r) => r.events.length)).toEqual([2, 1]);
    expect(instance.getLeaseStatus()).toBe("unleased");
    const stats = instance.getSourceStats("apple-messages")!;
    expect(stats.committedCount).toBe(3);
    expect(stats.pendingCount).toBe(0);
    expect(stats.cursorCheckpoint).toContain("seq:3:am-offline-3");

    const snap = assertValidConnectorSnapshot(instance.getSnapshot());
    expect(snap.status).toBe("connected");
    expect(snap.queuedEvents).toBe(0);

    // Re-ingesting duplicate event deduplicates in Vault without error.
    await instance.ingest("apple-messages", [evt1]);
    expect(instance.getSourceStats("apple-messages")!.deduplicatedCount).toBe(1);

    const diag = await instance.exportDiagnostics();
    SanitizedDiagnosticsSnapshotSchema.parse(diag);
    expect(JSON.stringify(diag)).not.toContain("Offline private note");
  });

  it("halts capture with takeover_displaced when leaseStatus is superseded_other", async () => {
    const brainBundle = createInMemoryBrainPortsBundle({ deviceId: "device-a" });
    await brainBundle.organizer.acquireLease({
      brainDeviceId: "device-b",
    });

    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        observedLeaseGeneration: 1,
        sendVaultCaptureRequest: async (_channel, request) =>
          await brainBundle.vaultCapture.handleCapture(request),
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());
    await instance.registerSource({
      id: "whatsapp",
      displayName: "WhatsApp",
      kind: "whatsapp",
    });
    await instance.start();

    await instance.ingest("whatsapp", [
      createSyntheticNormalizedIncomingEvent("whatsapp", { sourceEventId: "wa-sup-1" }),
    ]);

    const snap = assertValidConnectorSnapshot(instance.getSnapshot());
    expect(snap.status).toBe("takeover_displaced");
    expect(instance.getLeaseStatus()).toBe("superseded_other");
    expect(instance.getSourceStats("whatsapp")!.committedCount).toBe(0);
    expect(instance.getSourceStats("whatsapp")!.cursorCheckpoint).toBeNull();

    // Subsequent ingest must remain halted and never touch Vault.
    let calledAfterHalt = false;
    instance.setCaptureTransport(async () => {
      calledAfterHalt = true;
      throw new Error("should_not_be_called_while_displaced");
    });
    await instance.ingest("whatsapp", [
      createSyntheticNormalizedIncomingEvent("whatsapp", { sourceEventId: "wa-sup-2" }),
    ]);
    expect(calledAfterHalt).toBe(false);
    const drainBlocked = await instance.invokeAction("drain_now");
    expect(drainBlocked.ok).toBe(false);
    expect(drainBlocked.errorCode).toBe("takeover_displaced");
  });

  it("preserves cursor and retries cleanly after vault_locked or transport failures", async () => {
    const brainBundle = createInMemoryBrainPortsBundle();
    let failTransport = true;

    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        sendVaultCaptureRequest: async (_channel, request) => {
          if (failTransport) {
            throw new Error("vault_capture_port_unavailable");
          }
          return await brainBundle.vaultCapture.handleCapture(request);
        },
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());
    await instance.registerSource({
      id: "google-messages",
      displayName: "Google Messages",
      kind: "google-messages",
    });
    await instance.start();

    await instance.ingest("google-messages", [
      createSyntheticNormalizedIncomingEvent("google-messages", { sourceEventId: "gm-retry-1" }),
    ]);

    expect(instance.getSnapshot().status).toBe("reconnecting");
    expect(instance.getSnapshot().queuedEvents).toBe(1);
    expect(instance.getSourceStats("google-messages")!.cursorCheckpoint).toBeNull();

    // Recover transport, then test vault_locked rejection, then unlock and drain.
    failTransport = false;
    brainBundle.vaultCapture.setVaultLocked(true);
    const lockedRes = await instance.invokeAction("drain_now");
    expect(lockedRes.ok).toBe(true);
    expect(instance.getSnapshot().status).toBe("paused");
    expect(instance.getSnapshot().queuedEvents).toBe(1);
    expect(instance.getSourceStats("google-messages")!.cursorCheckpoint).toBeNull();

    brainBundle.vaultCapture.setVaultLocked(false);
    const recoveredRes = await instance.invokeAction("drain_now");
    expect(recoveredRes.ok).toBe(true);
    expect(recoveredRes.data).toEqual({ committed: 1, deduplicated: 0, pending: 0 });
    expect(instance.getSnapshot().status).toBe("connected");
    expect(instance.getSourceStats("google-messages")!.cursorCheckpoint).toContain("seq:1:gm-retry-1");
  });

  it("fans out concurrently alongside a peer outgoing destination via ConnectorRouter", async () => {
    const brainBundle = createInMemoryBrainPortsBundle();
    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        sendVaultCaptureRequest: async (_ch, req) => await brainBundle.vaultCapture.handleCapture(req),
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const localBrain = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    await localBrain.registerSource({
      id: "whatsapp",
      displayName: "WhatsApp",
      kind: "whatsapp",
    });
    await localBrain.start();
    cleanups.push(() => localBrain.stop());

    const cloudDelivered: string[] = [];
    const mockCloudOutgoing = {
      async start() {},
      async stop() {},
      async ingest(_sourceId: string, events: readonly { event: { sourceEventId: string } }[]) {
        for (const item of events) {
          cloudDelivered.push(item.event.sourceEventId);
        }
      },
      getSnapshot: () => ({
        status: "connected" as const,
        statusLabel: "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      }),
      onStateChanged: () => () => {},
      invokeAction: async () => ({ ok: false, errorCode: "unknown_action" }),
    };

    const router = new ConnectorRouter();
    router.registerOutgoing("local-brain", localBrain);
    router.registerOutgoing("mnevie", mockCloudOutgoing);
    router.configureRoutes([
      { incomingId: "whatsapp", outgoingId: "local-brain", enabled: true },
      { incomingId: "whatsapp", outgoingId: "mnevie", enabled: true },
    ]);

    router.dispatch("whatsapp", [
      createSyntheticNormalizedIncomingEvent("whatsapp", { sourceEventId: "dual-evt-1" }),
      createSyntheticNormalizedIncomingEvent("whatsapp", { sourceEventId: "dual-evt-2" }),
    ]);

    await router.flushAndStop(2_000);

    expect(cloudDelivered).toEqual(["dual-evt-1", "dual-evt-2"]);
    expect(localBrain.getSourceStats("whatsapp")!.committedCount).toBe(2);
    expect(await brainBundle.storage.getCaptureCursor("local-default", "whatsapp")).toContain(
      "seq:2:dual-evt-2",
    );
  });

  it("chunks >100-event ingests into <=100-event VaultCaptureRequest batches and deduplicates by Evidence ID + revision", async () => {
    const brainBundle = createInMemoryBrainPortsBundle();
    const batchLengths: number[] = [];

    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        batchSize: 250,
        sendVaultCaptureRequest: async (_ch, req) => {
          batchLengths.push(req.events.length);
          return await brainBundle.vaultCapture.handleCapture(req);
        },
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());
    await instance.registerSource({
      id: "whatsapp",
      displayName: "WhatsApp",
      kind: "whatsapp",
    });
    await instance.start();

    const events = Array.from({ length: 205 }, (_, idx) =>
      createSyntheticNormalizedIncomingEvent("whatsapp", {
        sourceEventId: `chunk-evt-${idx + 1}`,
      }),
    );
    await instance.ingest("whatsapp", events);

    expect(batchLengths).toEqual([100, 100, 5]);
    expect(brainBundle.storage.getEvidenceCount()).toBe(205);
    expect(instance.getSourceStats("whatsapp")!.committedCount).toBe(205);

    const editedRev2 = {
      sourceId: "whatsapp",
      receivedAtIso: "2026-12-08T12:05:00.000Z",
      event: {
        sourceEventId: "chunk-evt-1",
        targetSourceEventId: "chunk-evt-1",
        kind: "message.edited" as const,
        occurredAt: "2026-12-08T12:05:00.000Z",
        editedAt: "2026-12-08T12:05:00.000Z",
        mode: "live" as const,
        revision: 2,
        conversation: {
          externalId: "conv-chunk-1",
          type: "direct" as const,
        },
        message: {
          transport: "whatsapp" as const,
          contentType: "text" as const,
          text: "Edited rev 2",
        },
      },
    };
    await instance.ingest("whatsapp", [editedRev2, editedRev2]);
    expect(brainBundle.storage.getEvidenceCount()).toBe(206);
    expect(instance.getSourceStats("whatsapp")!.deduplicatedCount).toBe(1);
  });

  it("isolates a malformed IngestEvent without dropping valid sibling events in the same batch", async () => {
    const brainBundle = createInMemoryBrainPortsBundle();
    const errors: unknown[] = [];
    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        batchSize: 50,
        sendVaultCaptureRequest: async (_ch, req) =>
          await brainBundle.vaultCapture.handleCapture(req),
      },
    });
    ctxHandle.context.onError = (err) => {
      errors.push(err);
    };
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());
    await instance.registerSource({
      id: "whatsapp",
      displayName: "WhatsApp",
      kind: "whatsapp",
    });
    await instance.start();

    const valid1 = createSyntheticNormalizedIncomingEvent("whatsapp", {
      sourceEventId: "mixed-valid-1",
    });
    const malformed = createSyntheticNormalizedIncomingEvent("whatsapp", {
      sourceEventId: "",
    });
    const valid2 = createSyntheticNormalizedIncomingEvent("whatsapp", {
      sourceEventId: "mixed-valid-2",
    });

    await instance.ingest("whatsapp", [valid1, malformed, valid2]);

    expect(errors.length).toBeGreaterThan(0);
    expect(brainBundle.storage.getEvidenceCount()).toBe(2);
    const stats = instance.getSourceStats("whatsapp")!;
    expect(stats.committedCount).toBe(2);
    expect(stats.pendingCount).toBe(0);
    expect(stats.cursorCheckpoint).toContain("mixed-valid-2");
  });

  it("enforces explicit shadowMode/shadowParityEnabled defaults, status snapshots, and never suppresses outgoing-mnevie", async () => {
    const parsedDefault = OutgoingLocalBrainConfigSchema.parse({});
    expect(parsedDefault.shadowMode).toBe(true);
    expect(parsedDefault.shadowParityEnabled).toBe(true);
    expect(parsedDefault.authorityMode).toBe("cloud_legacy");

    const brainBundle = createInMemoryBrainPortsBundle();
    const ctxHandle = createTestPluginContext<LocalBrainOutgoingConfig>({
      connectorId: "local-brain",
      config: {
        shadowMode: true,
        shadowParityEnabled: true,
        authorityMode: "cloud_legacy",
        sendVaultCaptureRequest: async (_ch, req) =>
          await brainBundle.vaultCapture.handleCapture(req),
      },
    });
    cleanups.push(() => ctxHandle.cleanup());

    const instance = await LocalBrainOutgoingInstance.create(ctxHandle.context);
    cleanups.push(() => instance.stop());
    await instance.start();

    const parity = instance.getShadowParityStatus();
    expect(parity).toEqual({
      shadowMode: true,
      shadowParityEnabled: true,
      authorityMode: "cloud_legacy",
      liveCloudWriter: "outgoing-mnevie",
      suppressesLiveCloudWriter: false,
    });

    const snap = assertValidConnectorSnapshot(instance.getSnapshot());
    const modeMetric = snap.uiView.overviewCard.metrics.find((m) => m.label === "Mode");
    expect(modeMetric?.value).toBe("Shadow (cloud_legacy)");

    const sectionMetrics = snap.uiView.sections.find((s) => s.id === "vault-capture")?.blocks[0];
    expect(sectionMetrics?.type).toBe("metrics");
    if (sectionMetrics?.type === "metrics") {
      expect(sectionMetrics.items).toContainEqual({ label: "Shadow Mode", value: "Enabled" });
      expect(sectionMetrics.items).toContainEqual({ label: "Shadow Parity", value: "Enabled" });
      expect(sectionMetrics.items).toContainEqual({
        label: "Authority Mode",
        value: "cloud_legacy",
      });
    }

    const syncRes = await instance.invokeAction("sync_runtime_status", {
      shadowMode: false,
      shadowParityEnabled: false,
      authorityMode: "desktop_primary",
    });
    expect(syncRes.ok).toBe(true);
    expect(instance.getShadowParityStatus()).toEqual({
      shadowMode: false,
      shadowParityEnabled: false,
      authorityMode: "desktop_primary",
      liveCloudWriter: "outgoing-mnevie",
      suppressesLiveCloudWriter: false,
    });

    const diag = await instance.exportDiagnostics();
    SanitizedDiagnosticsSnapshotSchema.parse(diag);
  });
});
