import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
  computeLegacyMigrationCounts,
  computeMigrationSnapshotSha256,
  type LegacyCloudMigrationSnapshot,
  type RestoreVerificationProof,
} from "@mnevie/brain-ports";
import type {
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { BrainConnectionManager } from "./brain-connection-manager.js";
import { BrainMigrationController } from "./brain-migration-controller.js";
import { createBrainWorkerController } from "./brain-worker.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { startDesktopHostService } from "./desktop-host-service.js";
import { LeaseStateMachine } from "./lease-state-machine.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function buildTestSnapshot(migrationId: string, userId: string): LegacyCloudMigrationSnapshot {
  const nowIso = "2026-12-10T01:00:00.000Z";
  const vaultBundleSeed: LegacyCloudMigrationSnapshot["vaultBundleSeed"] = {
    evidence: [
      {
        evidenceId: "11111111-1111-4111-8111-111111111111",
        localIngestionSeq: 1,
        connectorId: "whatsapp",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        sourceEventId: "wa-msg-1",
        evidenceRevision: nowIso,
        eventKind: "message.created",
        conversationExternalId: "conv-1",
        conversationType: "direct",
        occurredAt: nowIso,
        committedAt: nowIso,
        deletedAt: null,
        payloadJson: JSON.stringify({ contentText: "Meet Alice for coffee Friday" }),
      },
    ],
    conversationBuffers: [
      {
        bufferId: "22222222-2222-4222-8222-222222222222",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        conversationExternalId: "conv-1",
        conversationType: "direct",
        status: "closed",
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        startedAt: nowIso,
        lastEvidenceAt: nowIso,
        closedAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    episodes: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        title: "Coffee chat",
        summary: "Scheduled coffee with Alice on Friday.",
        occurredAt: nowIso,
        participantIds: ["44444444-4444-4444-8444-444444444444"],
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    facts: [
      {
        id: "55555555-5555-4555-8555-555555555555",
        subjectId: "44444444-4444-4444-8444-444444444444",
        predicate: "favorite_drink",
        objectValue: "oat latte",
        confidence: 0.95,
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    preferences: [],
    routines: [],
    people: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        displayName: "Alice",
        emails: ["alice@example.test"],
        phones: ["+15550001234"],
        relationshipLabel: "friend",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    relationships: [],
    summaries: [],
    tombstones: [],
    captureCursors: [],
    processingCheckpoints: [],
    ignoredContexts: [],
  };
  const counts = computeLegacyMigrationCounts(vaultBundleSeed);
  const snapshotSha256 = computeMigrationSnapshotSha256({ counts, vaultBundleSeed });
  return {
    snapshotVersion: 1,
    migrationId,
    userId,
    exportedAt: nowIso,
    watermarkAt: nowIso,
    snapshotSha256,
    counts,
    vaultBundleSeed,
  };
}

function makeStubIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: `Incoming ${id}`,
      subtitle: "Stub incoming",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<IncomingConnectorInstance> {
      return {
        async start() {},
        async stop() {},
        getSnapshot: () => ({
          status: "connected",
          statusLabel: "Connected",
          uiView: { overviewCard: { metrics: [] }, sections: [] },
        }),
        onStateChanged: () => () => {},
        onEvents: () => () => {},
        async invokeAction() {
          return { ok: true };
        },
      };
    },
  };
}

function makeStubMnevieOutgoingPlugin(
  onAction: (actionId: string, payload?: Record<string, unknown>) => void,
): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "mnevie",
      direction: "outgoing",
      displayName: "Mnevie Cloud",
      subtitle: "Stub cloud sink",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<OutgoingConnectorInstance> {
      let paused = false;
      const listeners = new Set<(s: ConnectorSnapshot) => void>();
      const snap = (): ConnectorSnapshot => ({
        status: paused ? "paused" : "connected",
        statusLabel: paused ? "Paused" : "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      return {
        async start() {},
        async stop() {},
        async ingest() {},
        getSnapshot: snap,
        onStateChanged(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async getCloudAuthContext() {
          return { authBaseUrl: "https://cloud.example.test", accessToken: "tok-123" };
        },
        async invokeAction(actionId, payload) {
          onAction(actionId, payload);
          if (actionId === "pause") {
            paused = true;
            for (const l of listeners) l(snap());
            return { ok: true };
          }
          if (actionId === "resume") {
            return { ok: false, errorCode: "irreversible_authority_transition" };
          }
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function makeStubLocalBrainOutgoingPlugin(
  onSync: (payload?: Record<string, unknown>) => void,
): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "local-brain",
      direction: "outgoing",
      displayName: "Local Brain",
      subtitle: "Stub local brain",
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
        async invokeAction(actionId, payload) {
          if (actionId === "sync_runtime_status") {
            onSync(payload);
            return { ok: true };
          }
          return { ok: true };
        },
      };
    },
  };
}

describe("BrainMigrationController & R3 / Authority Sync (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-mig-ctrl-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("executes 5-step one-way migration, keeps legacyDataState=retained, enforces post-activation irreversibility, and gates explicit-approval purge", async () => {
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const migrationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const snapshot = buildTestSnapshot(migrationId, userId);

    let cloudAuthority: "cloud_legacy" | "desktop_primary" = "cloud_legacy";
    let cloudStatus = "not_started";
    let cloudLegacyState: "retained" | "purged" = "retained";
    const apiCalls: Array<{ path: string; body?: unknown }> = [];
    const activatedEvents: string[] = [];

    const controller = new BrainMigrationController({
      resolveCloudAuth: async () => ({
        authBaseUrl: "https://cloud.example.test",
        accessToken: "bearer-mig-token",
      }),
      getTargetDeviceId: () => "mac-1",
      getTargetVaultId: () => "vault-1",
      importSnapshotInBrainWorker: async ({ snapshot: s }) =>
        ({
          migrationId: s.migrationId,
          deviceId: "mac-1",
          vaultId: "vault-1",
          inboxPublicKey: "pk-test-pem",
          snapshotSha256: s.snapshotSha256,
          restoredCounts: s.counts,
          sqliteQuickCheckOk: true,
          hasInboxKeypair: true,
          verifiedAt: "2026-12-10T01:05:00.000Z",
        }) satisfies RestoreVerificationProof,
      onAuthorityModeActivated: ({ brainAuthorityMode }) => {
        activatedEvents.push(brainAuthorityMode);
      },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiCalls.push({ path: url.pathname, body });

        const makeStatusDto = () => ({
          migrationId: cloudStatus === "not_started" ? null : migrationId,
          status: cloudStatus,
          brainAuthorityMode: cloudAuthority,
          legacyDataState: cloudLegacyState,
          targetDeviceId: "mac-1",
          targetVaultId: "vault-1",
          snapshotSha256: cloudStatus === "exported" || cloudStatus === "activated" ? snapshot.snapshotSha256 : null,
          snapshotCounts: cloudStatus === "exported" || cloudStatus === "activated" ? snapshot.counts : null,
          verifiedCounts: cloudStatus === "activated" ? snapshot.counts : null,
          exportWatermarkAt: null,
          pausedAt: null,
          exportedAt: null,
          verifiedAt: null,
          activatedAt: cloudStatus === "activated" ? "2026-12-10T01:06:00.000Z" : null,
          abortedAt: null,
          legacyPurgedAt: cloudLegacyState === "purged" ? "2026-12-10T01:10:00.000Z" : null,
          lastErrorCode: null,
        });

        switch (url.pathname) {
          case "/api/mobile/brain/migration/status":
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/availability":
            return jsonResponse(200, {
              userId,
              timeZone: "America/Los_Angeles",
              activeHoursWindow: { startHourLocal: 8, endHourLocal: 22 },
              windowDays: 7,
              activeHourSamples: 100,
              activeHourOnlineSamples: 92,
              activeHourOnlinePercent: 92.0,
              totalSamples: 140,
              totalOnlineSamples: 110,
              missedRemoteMemoryRequests: 3,
              missedByReason: {
                desktop_offline: 2,
                remote_gateway_pending: 1,
                desktop_timeout: 0,
              },
              desktopOnlineNow: true,
              lastConnectedAt: "2026-12-10T01:05:00.000Z",
              brainAuthorityMode: cloudAuthority,
            });
          case "/api/mobile/brain/migration/start":
            cloudStatus = "paused";
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/migration/export":
            cloudStatus = "exported";
            return jsonResponse(200, snapshot);
          case "/api/mobile/brain/migration/activate":
            cloudStatus = "activated";
            cloudAuthority = "desktop_primary";
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/migration/abort":
            return jsonResponse(409, {
              error: "irreversible_authority_transition",
              message: "Cannot abort after activation.",
            });
          case "/api/mobile/brain/migration/purge-legacy":
            cloudLegacyState = "purged";
            return jsonResponse(200, {
              ok: true,
              legacyDataState: "purged",
              purgedAt: "2026-12-10T01:10:00.000Z",
              summary: { evidence: 1, episodes: 1, facts: 1 },
            });
          default:
            return jsonResponse(404, { error: "not_found" });
        }
      },
    });

    const initial = await controller.getState();
    expect(initial.ok).toBe(true);
    expect(initial.data.migration?.status).toBe("not_started");
    expect(initial.data.availability?.activeHourOnlinePercent).toBe(92);

    // Execute 5-step migration
    const migRes = await controller.runMigration();
    expect(migRes.ok).toBe(true);
    expect(migRes.data.inProgress).toBe(false);
    expect(migRes.data.currentStep).toBe("idle");
    expect(migRes.data.migration?.status).toBe("activated");
    expect(migRes.data.migration?.brainAuthorityMode).toBe("desktop_primary");
    expect(migRes.data.migration?.legacyDataState).toBe("retained");
    expect(activatedEvents).toEqual(["desktop_primary"]);

    // Verify no auto-deletion occurred during migration
    expect(apiCalls.some((c) => c.path.includes("purge-legacy"))).toBe(false);

    // Post-activation abort is strictly rejected without calling Cloud or reverting
    const abortRes = await controller.abortMigration({ reason: "too_late" });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.errorCode).toBe("irreversible_authority_transition");
    expect(abortRes.data.migration?.brainAuthorityMode).toBe("desktop_primary");

    // Wrong confirmation phrase or unchecked box fails closed locally
    const badPurge1 = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: false,
      confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
    });
    expect(badPurge1.ok).toBe(false);
    expect(badPurge1.errorCode).toBe("confirmation_required");

    const badPurge2 = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: true,
      confirmationPhrase: "DELETE",
    });
    expect(badPurge2.ok).toBe(false);
    expect(badPurge2.errorCode).toBe("confirmation_required");

    // Explicit approval with exact phrase succeeds
    const goodPurge = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: true,
      confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
    });
    expect(goodPurge.ok).toBe(true);
    expect(goodPurge.data.inProgress).toBe(false);
    expect(goodPurge.data.currentStep).toBe("idle");
    expect(goodPurge.data.migration?.legacyDataState).toBe("purged");
    expect(goodPurge.payload?.summary).toEqual({ evidence: 1, episodes: 1, facts: 1 });
  });

  it("leaves cloud_legacy authoritative on interrupted pre-activation failure and supports clean retry or abort", async () => {
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const migrationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const snapshot = buildTestSnapshot(migrationId, userId);

    const cloudAuthority: "cloud_legacy" | "desktop_primary" = "cloud_legacy";
    let cloudStatus = "not_started";
    let activateCalls = 0;

    const controller = new BrainMigrationController({
      resolveCloudAuth: async () => ({
        authBaseUrl: "https://cloud.example.test",
        accessToken: "bearer-mig-token",
      }),
      getTargetDeviceId: () => "mac-1",
      getTargetVaultId: () => "vault-1",
      importSnapshotInBrainWorker: async () => {
        throw Object.assign(new Error("SQLite quick_check failed"), {
          code: "vault_integrity_error",
        });
      },
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const makeStatusDto = () => ({
          migrationId: cloudStatus === "not_started" ? null : migrationId,
          status: cloudStatus,
          brainAuthorityMode: cloudAuthority,
          legacyDataState: "retained",
          targetDeviceId: "mac-1",
          targetVaultId: "vault-1",
          snapshotSha256: null,
          snapshotCounts: null,
          verifiedCounts: null,
          exportWatermarkAt: null,
          pausedAt: null,
          exportedAt: null,
          verifiedAt: null,
          activatedAt: null,
          abortedAt: null,
          legacyPurgedAt: null,
          lastErrorCode: null,
        });
        switch (url.pathname) {
          case "/api/mobile/brain/migration/status":
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/migration/start":
            cloudStatus = "paused";
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/migration/export":
            cloudStatus = "exported";
            return jsonResponse(200, snapshot);
          case "/api/mobile/brain/migration/activate":
            activateCalls += 1;
            return jsonResponse(200, makeStatusDto());
          case "/api/mobile/brain/migration/abort":
            cloudStatus = "aborted";
            return jsonResponse(200, makeStatusDto());
          default:
            return jsonResponse(404, {});
        }
      },
    });

    const failedRun = await controller.runMigration();
    expect(failedRun.ok).toBe(false);
    expect(failedRun.errorCode).toBe("vault_integrity_error");
    expect(activateCalls).toBe(0);
    expect(failedRun.data.migration?.brainAuthorityMode).toBe("cloud_legacy");
    expect(failedRun.data.migration?.status).toBe("exported");

    // Purge must be rejected while still cloud_legacy
    const prematurePurge = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: true,
      confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
    });
    expect(prematurePurge.ok).toBe(false);
    expect(prematurePurge.errorCode).toBe("migration_required");

    // Pre-activation abort succeeds and unpauses Cloud legacy writer
    const abortRes = await controller.abortMigration({ reason: "retry_later" });
    expect(abortRes.ok).toBe(true);
    expect(abortRes.data.migration?.status).toBe("aborted");
    expect(abortRes.data.migration?.brainAuthorityMode).toBe("cloud_legacy");
  });

  it("propagates brainAuthorityMode from POST /v1/brain/handshake and enforces one-way desktop_primary in BrainConnectionManager", async () => {
    const observedModes: string[] = [];
    const leaseStateMachine = new LeaseStateMachine({ deviceId: "mac-1" });
    leaseStateMachine.onSignedIn({ userId: "user-1" });

    let handshakeMode: "cloud_legacy" | "desktop_primary" = "desktop_primary";

    const manager = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        deviceId: "mac-1",
        brainVersion: "0.1.1",
        sessionHeartbeatMs: 0,
        leaseHeartbeatMs: 0,
      },
      {
        leaseStateMachine,
        onAuthorityModeChanged: (mode) => observedModes.push(mode),
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/brain/handshake") {
            return jsonResponse(200, {
              status: "ok",
              serverProtocolVersion: "1.0.0",
              minSupportedBrainVersion: "0.1.0",
              brainAuthorityMode: handshakeMode,
            });
          }
          if (url.pathname === "/v1/brain/lease/acquire") {
            return jsonResponse(200, {
              leaseId: "lease-1",
              brainDeviceId: "mac-1",
              writerGeneration: 1,
              acquiredAt: "2026-12-10T00:00:00.000Z",
              expiresAt: "2026-12-10T00:01:00.000Z",
              status: "active",
            });
          }
          if (url.pathname === "/v1/sessions/register") {
            return jsonResponse(200, { registered: true, writerGeneration: 1 });
          }
          return jsonResponse(200, { ok: true });
        },
        streamConnector: async () => ({ close: () => {} }),
      },
    );

    await manager.start();
    expect(manager.getStatus().brainAuthorityMode).toBe("desktop_primary");
    expect(observedModes).toEqual(["desktop_primary"]);

    // Even if an anomalous response or local call attempts to set cloud_legacy, one-way latch prevents downgrade
    handshakeMode = "cloud_legacy";
    expect(manager.applyAuthorityMode("cloud_legacy")).toBe("desktop_primary");
    expect(manager.getStatus().brainAuthorityMode).toBe("desktop_primary");
    await manager.disconnect({ releaseLease: false });
    manager.dispose();
  });

  it("disables outgoing-mnevie routes & pauses legacy Cloud uploads cleanly when DesktopHostService transitions to desktop_primary", async () => {
    const dir = makeTempDir("mnevie-host-mig-");
    const mnevieActions: Array<{ actionId: string; payload?: Record<string, unknown> }> = [];
    const localBrainSyncs: Array<Record<string, unknown> | undefined> = [];
    const setAuthCalls: string[] = [];

    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const migrationId = crypto.randomUUID();
    const snapshot = buildTestSnapshot(migrationId, userId);

    const service = await startDesktopHostService({
      userDataDir: dir,
      connectorsConfig: {
        incoming: [
          { id: "whatsapp", package: "@mnevie/stub-wa", enabled: true, config: {} },
        ],
        outgoing: [
          { id: "mnevie", package: "@mnevie/stub-mnevie", enabled: true, config: {} },
          { id: "local-brain", package: "@mnevie/stub-lb", enabled: true, config: {} },
        ],
        routes: [
          { incomingId: "whatsapp", outgoingId: "mnevie", enabled: true },
          { incomingId: "whatsapp", outgoingId: "local-brain", enabled: true },
        ],
      },
      pluginOverrides: {
        "@mnevie/stub-wa": makeStubIncomingPlugin("whatsapp"),
        "@mnevie/stub-mnevie": makeStubMnevieOutgoingPlugin((actionId, payload) =>
          mnevieActions.push({ actionId, payload }),
        ),
        "@mnevie/stub-lb": makeStubLocalBrainOutgoingPlugin((payload) =>
          localBrainSyncs.push(payload),
        ),
      },
      brainMigrationBridge: {
        getDeviceId: () => "mac-host-1",
        getVaultId: () => "vault-host-1",
        importSnapshot: async (s) => ({
          migrationId: s.migrationId,
          deviceId: "mac-host-1",
          vaultId: "vault-host-1",
          inboxPublicKey: "pk-host-1",
          snapshotSha256: s.snapshotSha256,
          restoredCounts: s.counts,
          sqliteQuickCheckOk: true,
          hasInboxKeypair: true,
          verifiedAt: "2026-12-10T01:05:00.000Z",
        }),
        setAuthorityMode: async (mode) => {
          setAuthCalls.push(mode);
        },
      },
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/mobile/brain/migration/start") {
          return jsonResponse(200, {
            migrationId,
            status: "paused",
            brainAuthorityMode: "cloud_legacy",
            legacyDataState: "retained",
            targetDeviceId: "mac-host-1",
            targetVaultId: "vault-host-1",
            snapshotSha256: null,
            snapshotCounts: null,
            verifiedCounts: null,
            exportWatermarkAt: null,
            pausedAt: null,
            exportedAt: null,
            verifiedAt: null,
            activatedAt: null,
            abortedAt: null,
            legacyPurgedAt: null,
            lastErrorCode: null,
          });
        }
        if (url.pathname === "/api/mobile/brain/migration/export") {
          return jsonResponse(200, snapshot);
        }
        if (url.pathname === "/api/mobile/brain/migration/activate") {
          return jsonResponse(200, {
            migrationId,
            status: "activated",
            brainAuthorityMode: "desktop_primary",
            legacyDataState: "retained",
            targetDeviceId: "mac-host-1",
            targetVaultId: "vault-host-1",
            snapshotSha256: snapshot.snapshotSha256,
            snapshotCounts: snapshot.counts,
            verifiedCounts: snapshot.counts,
            exportWatermarkAt: null,
            pausedAt: null,
            exportedAt: null,
            verifiedAt: null,
            activatedAt: "2026-12-10T01:06:00.000Z",
            abortedAt: null,
            legacyPurgedAt: null,
            lastErrorCode: null,
          });
        }
        if (url.pathname === "/api/mobile/brain/availability") {
          return jsonResponse(200, {
            userId,
            timeZone: "UTC",
            activeHoursWindow: { startHourLocal: 8, endHourLocal: 22 },
            windowDays: 7,
            activeHourSamples: 10,
            activeHourOnlineSamples: 10,
            activeHourOnlinePercent: 100,
            totalSamples: 10,
            totalOnlineSamples: 10,
            missedRemoteMemoryRequests: 0,
            missedByReason: {
              desktop_offline: 0,
              remote_gateway_pending: 0,
              desktop_timeout: 0,
            },
            desktopOnlineNow: true,
            lastConnectedAt: "2026-12-10T01:06:00.000Z",
            brainAuthorityMode: "desktop_primary",
          });
        }
        return jsonResponse(404, {});
      },
    });

    try {
      const before = service.getUiState();
      expect(before.routes.find((r) => r.outgoingId === "mnevie")?.enabled).toBe(true);
      expect(before.routes.find((r) => r.outgoingId === "local-brain")?.enabled).toBe(true);

      const migRes = await service.brainMigration.startMigration();
      expect(migRes.ok).toBe(true);
      expect(setAuthCalls).toEqual(["desktop_primary"]);

      const after = service.getUiState();
      expect(after.brainStatus?.authorityMode).toBe("desktop_primary");
      expect(after.brainStatus?.legacyCloudUploadsPaused).toBe(true);
      expect(after.routes.find((r) => r.outgoingId === "mnevie")?.enabled).toBe(false);
      expect(after.routes.find((r) => r.outgoingId === "local-brain")?.enabled).toBe(true);
      expect(
        mnevieActions.some(
          (a) => a.actionId === "pause" && a.payload?.["reason"] === "desktop_primary",
        ),
      ).toBe(true);
      expect(
        localBrainSyncs.some(
          (s) => s?.["authorityMode"] === "desktop_primary" && s?.["shadowMode"] === false,
        ),
      ).toBe(true);

      // Re-enabling the legacy mnevie upload route is blocked once desktop_primary is active
      const attemptedReenable = await service.routes.setEnabled("whatsapp", "mnevie", true);
      expect(attemptedReenable.routes.find((r) => r.outgoingId === "mnevie")?.enabled).toBe(false);
    } finally {
      await service.stop();
    }
  });

  it("disables mnevie routes and pauses/locks outgoing-mnevie BEFORE outgoingInstance.start() when booting with persisted desktop_primary authority", async () => {
    const dir = makeTempDir("mnevie-host-dp-boot-");
    fs.writeFileSync(
      path.join(dir, "brain-authority-state.json"),
      JSON.stringify({
        authorityMode: "desktop_primary",
        updatedAt: "2026-12-10T02:00:00.000Z",
      }),
      "utf8",
    );

    const lifecycleOrder: string[] = [];
    let observedDesktopPrimaryLockedConfig = false;
    let spooledUploadCountOnStart = 0;

    const spooledStartupGuardMneviePlugin: OutgoingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "mnevie",
        direction: "outgoing",
        displayName: "Mnevie Cloud",
        subtitle: "Stub cloud sink",
        platforms: ["macos", "windows", "linux"],
        capabilities: {},
        configSchema: { type: "object" },
      },
      async create(ctx): Promise<OutgoingConnectorInstance> {
        observedDesktopPrimaryLockedConfig =
          (ctx.config as Record<string, unknown>)?.["desktopPrimaryLocked"] === true;
        let paused = false;
        let desktopPrimaryLocked = observedDesktopPrimaryLockedConfig;
        return {
          async start() {
            lifecycleOrder.push("mnevie:start");
            if (!paused && !desktopPrimaryLocked) {
              // Simulate a drainer flush of spooled connector.db events firing during start()
              spooledUploadCountOnStart += 1;
            }
          },
          async stop() {},
          async ingest() {},
          getSnapshot: () => ({
            status: paused ? "paused" : "connected",
            statusLabel: paused ? "Paused" : "Connected",
            uiView: { overviewCard: { metrics: [] }, sections: [] },
          }),
          onStateChanged: () => () => {},
          async getCloudAuthContext() {
            return { authBaseUrl: "https://cloud.example.test", accessToken: "tok-boot" };
          },
          async invokeAction(actionId, payload) {
            if (actionId === "pause") {
              paused = true;
              if (payload?.["reason"] === "desktop_primary") {
                desktopPrimaryLocked = true;
              }
              lifecycleOrder.push(`mnevie:pause:${String(payload?.["reason"] ?? "")}`);
              return { ok: true };
            }
            if (actionId === "resume") {
              return { ok: false, errorCode: "irreversible_authority_transition" };
            }
            return { ok: false, errorCode: "unknown_action" };
          },
        };
      },
    };

    const service = await startDesktopHostService({
      userDataDir: dir,
      connectorsConfig: {
        incoming: [
          { id: "whatsapp", package: "@mnevie/stub-wa", enabled: true, config: {} },
        ],
        outgoing: [
          { id: "mnevie", package: "@mnevie/stub-mnevie", enabled: true, config: {} },
          { id: "local-brain", package: "@mnevie/stub-lb", enabled: true, config: {} },
        ],
        routes: [
          { incomingId: "whatsapp", outgoingId: "mnevie", enabled: true },
          { incomingId: "whatsapp", outgoingId: "local-brain", enabled: true },
        ],
      },
      pluginOverrides: {
        "@mnevie/stub-wa": makeStubIncomingPlugin("whatsapp"),
        "@mnevie/stub-mnevie": spooledStartupGuardMneviePlugin,
        "@mnevie/stub-lb": makeStubLocalBrainOutgoingPlugin(() => {}),
      },
    });

    try {
      expect(observedDesktopPrimaryLockedConfig).toBe(true);
      expect(spooledUploadCountOnStart).toBe(0);
      expect(lifecycleOrder[0]).toBe("mnevie:pause:desktop_primary");
      const firstPauseIdx = lifecycleOrder.indexOf("mnevie:pause:desktop_primary");
      const startIdx = lifecycleOrder.indexOf("mnevie:start");
      expect(firstPauseIdx).toBeGreaterThanOrEqual(0);
      expect(startIdx).toBeGreaterThan(firstPauseIdx);

      const uiState = service.getUiState();
      expect(uiState.brainStatus?.authorityMode).toBe("desktop_primary");
      expect(uiState.brainStatus?.legacyCloudUploadsPaused).toBe(true);
      expect(uiState.routes.find((r) => r.outgoingId === "mnevie")?.enabled).toBe(false);
      expect(uiState.routes.find((r) => r.outgoingId === "local-brain")?.enabled).toBe(true);
    } finally {
      await service.stop();
    }
  });

  it("MNE-699: resets inProgress and currentStep to idle before returning UI state on 401 and error/success paths", async () => {
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let failAbort = true;
    let failPurge = true;

    const controller = new BrainMigrationController({
      resolveCloudAuth: async () => ({
        authBaseUrl: "https://cloud.example.test",
        accessToken: "bearer-mig-token",
      }),
      getTargetDeviceId: () => "mac-1",
      getTargetVaultId: () => "vault-1",
      importSnapshotInBrainWorker: async () => {
        throw new Error("should not be called");
      },
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/mobile/brain/migration/start") {
          return jsonResponse(401, { error: "unauthorized" });
        }
        if (url.pathname === "/api/mobile/brain/migration/status") {
          return jsonResponse(200, {
            migrationId: "mig-1",
            status: "paused",
            brainAuthorityMode: "cloud_legacy",
            legacyDataState: "retained",
            targetDeviceId: "mac-1",
            targetVaultId: "vault-1",
            snapshotSha256: null,
            snapshotCounts: null,
            verifiedCounts: null,
            exportWatermarkAt: null,
            pausedAt: "2026-12-10T01:00:00.000Z",
            exportedAt: null,
            verifiedAt: null,
            activatedAt: null,
            abortedAt: null,
            legacyPurgedAt: null,
            lastErrorCode: null,
          });
        }
        if (url.pathname === "/api/mobile/brain/migration/abort") {
          if (failAbort) {
            return jsonResponse(500, { error: "internal_error", message: "abort failed" });
          }
          return jsonResponse(200, {
            migrationId: "mig-1",
            status: "aborted",
            brainAuthorityMode: "cloud_legacy",
            legacyDataState: "retained",
            targetDeviceId: "mac-1",
            targetVaultId: "vault-1",
            snapshotSha256: null,
            snapshotCounts: null,
            verifiedCounts: null,
            exportWatermarkAt: null,
            pausedAt: "2026-12-10T01:00:00.000Z",
            exportedAt: null,
            verifiedAt: null,
            activatedAt: null,
            abortedAt: "2026-12-10T01:02:00.000Z",
            legacyPurgedAt: null,
            lastErrorCode: null,
          });
        }
        if (url.pathname === "/api/mobile/brain/migration/purge-legacy") {
          if (failPurge) {
            return jsonResponse(500, { error: "internal_error", message: "purge failed" });
          }
          return jsonResponse(200, {
            ok: true,
            legacyDataState: "purged",
            purgedAt: "2026-12-10T01:10:00.000Z",
            summary: { evidence: 0 },
          });
        }
        return jsonResponse(404, { error: "not_found" });
      },
    });

    const startErr = await controller.runMigration();
    expect(startErr.ok).toBe(false);
    expect(startErr.errorCode).toBe("unauthorized");
    expect(startErr.data.inProgress).toBe(false);
    expect(startErr.data.currentStep).toBe("idle");

    const abortErr = await controller.abortMigration({ reason: "test_err" });
    expect(abortErr.ok).toBe(false);
    expect(abortErr.data.inProgress).toBe(false);
    expect(abortErr.data.currentStep).toBe("idle");

    failAbort = false;
    const abortOk = await controller.abortMigration({ reason: "test_ok" });
    expect(abortOk.ok).toBe(true);
    expect(abortOk.data.inProgress).toBe(false);
    expect(abortOk.data.currentStep).toBe("idle");

    await controller.onCloudAuthorityObserved("desktop_primary");
    const purgeErr = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: true,
      confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
    });
    expect(purgeErr.ok).toBe(false);
    expect(purgeErr.data.inProgress).toBe(false);
    expect(purgeErr.data.currentStep).toBe("idle");

    failPurge = false;
    const purgeOk = await controller.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData: true,
      confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
    });
    expect(purgeOk.ok).toBe(true);
    expect(purgeOk.data.inProgress).toBe(false);
    expect(purgeOk.data.currentStep).toBe("idle");
    void userId;
  });

  it("MNE-703: binds an accountless Vault to snapshot.userId during importLegacyCloudSnapshot", async () => {
    const dir = makeTempDir();
    const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const migrationId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const snapshot = buildTestSnapshot(migrationId, userId);

    const hostMessageListeners = new Set<(msg: unknown) => void>();
    const hostExitListeners = new Set<(code: number) => void>();
    const workerMessageListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();

    const hostTransport = {
      postMessage(message: unknown) {
        queueMicrotask(() => {
          for (const listener of workerMessageListeners) {
            listener({ data: message });
          }
        });
      },
      onMessage(listener: (msg: unknown) => void) {
        hostMessageListeners.add(listener);
        return () => {
          hostMessageListeners.delete(listener);
        };
      },
      onExit(listener: (code: number) => void) {
        hostExitListeners.add(listener);
        return () => {
          hostExitListeners.delete(listener);
        };
      },
      kill() {
        for (const listener of hostExitListeners) {
          listener(0);
        }
        return true;
      },
    };

    const workerPort = {
      postMessage(message: unknown) {
        queueMicrotask(() => {
          for (const listener of hostMessageListeners) {
            listener(message);
          }
        });
      },
      on(event: string, listener: (ev: { data: unknown; ports?: unknown[] }) => void) {
        if (event === "message") {
          workerMessageListeners.add(listener);
        }
      },
    };

    const memSecrets = new Map<string, string>();
    const memSecretStore = {
      getSecret: async (k: string) => memSecrets.get(k) ?? null,
      setSecret: async (k: string, v: string) => {
        memSecrets.set(k, v);
      },
      deleteSecret: async (k: string) => {
        memSecrets.delete(k);
      },
      hasSecret: async (k: string) => memSecrets.has(k),
      clearAll: async () => {
        memSecrets.clear();
      },
    };
    const host = new BrainWorkerHost({
      transport: hostTransport,
      secretStore: memSecretStore,
    });

    const ctrl = createBrainWorkerController(workerPort, {
      secretStore: memSecretStore,
      importLegacyCloudSnapshot: async ({ snapshot: snap, deviceId, vaultId }) => ({
        migrationId: snap.migrationId,
        deviceId,
        vaultId,
        inboxPublicKey: "pk-test",
        snapshotSha256: snap.snapshotSha256,
        restoredCounts: snap.counts,
        sqliteQuickCheckOk: true,
        hasInboxKeypair: true,
        verifiedAt: new Date().toISOString(),
      }),
    });
    await host.waitUntilReady();
    await host.init({
      deviceId: "mac-test-1",
      vaultDir: dir,
      useSqliteVault: false,
      signedInUserId: null,
      authorityMode: "cloud_legacy",
      shadowMode: true,
    });

    try {
      const before = await host.getVaultLifecycleState();
      expect(before.boundUserId).toBeNull();

      const res = await host.importLegacyCloudSnapshot(snapshot);
      expect(res.lifecycle.boundUserId).toBe(userId);
      expect(res.lifecycle.vaultLocked).toBe(false);
    } finally {
      await host.stop(500);
      ctrl.dispose();
    }
  });
});
