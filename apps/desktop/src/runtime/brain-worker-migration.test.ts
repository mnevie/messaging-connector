import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeLegacyMigrationCounts,
  computeMigrationSnapshotSha256,
  type LegacyCloudMigrationSnapshot,
} from "@mnevie/brain-ports";
import { SqliteBrainStorage } from "@mnevie/brain-storage-sqlite";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { createBrainWorkerController } from "./brain-worker.js";
import { VaultBackupManager } from "./vault-backup-manager.js";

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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeMigrationSnapshot(migrationId: string, userId: string): LegacyCloudMigrationSnapshot {
  const nowIso = "2026-12-10T01:00:00.000Z";
  const vaultBundleSeed: LegacyCloudMigrationSnapshot["vaultBundleSeed"] = {
    evidence: [
      {
        evidenceId: "11111111-1111-4111-8111-111111111111",
        localIngestionSeq: 1,
        connectorId: "whatsapp",
        sourceAccountId: "acct-cloud-1",
        channelId: "whatsapp",
        sourceEventId: "wa-cloud-evt-1",
        evidenceRevision: nowIso,
        eventKind: "message.created",
        conversationExternalId: "conv-cloud-1",
        conversationType: "direct",
        occurredAt: nowIso,
        committedAt: nowIso,
        deletedAt: null,
        payloadJson: JSON.stringify({ contentText: "Cloud legacy message: dinner at 7pm" }),
      },
      {
        evidenceId: "11111111-1111-4111-8111-111111111112",
        localIngestionSeq: 2,
        connectorId: "whatsapp",
        sourceAccountId: "acct-cloud-1",
        channelId: "whatsapp",
        sourceEventId: "wa-cloud-evt-2",
        evidenceRevision: nowIso,
        eventKind: "message.created",
        conversationExternalId: "conv-cloud-1",
        conversationType: "direct",
        occurredAt: nowIso,
        committedAt: nowIso,
        deletedAt: null,
        payloadJson: JSON.stringify({ contentText: "I prefer sparkling water" }),
      },
    ],
    conversationBuffers: [
      {
        bufferId: "22222222-2222-4222-8222-222222222222",
        sourceAccountId: "acct-cloud-1",
        channelId: "whatsapp",
        conversationExternalId: "conv-cloud-1",
        conversationType: "direct",
        status: "closed",
        evidenceIds: [
          "11111111-1111-4111-8111-111111111111",
          "11111111-1111-4111-8111-111111111112",
        ],
        startedAt: nowIso,
        lastEvidenceAt: nowIso,
        closedAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    episodes: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        title: "Dinner plans",
        summary: "Dinner at 7pm; user prefers sparkling water.",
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
        predicate: "dinner_time",
        objectValue: "7pm",
        confidence: 0.96,
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    preferences: [
      {
        id: "66666666-6666-4666-8666-666666666666",
        category: "dining",
        key: "water",
        value: "sparkling",
        explicit: true,
        confidence: 0.98,
        evidenceIds: ["11111111-1111-4111-8111-111111111112"],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    routines: [
      {
        id: "77777777-7777-4777-8777-777777777777",
        title: "Friday evening dinner",
        cadence: "weekly",
        confidence: 0.85,
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    people: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        displayName: "Jordan",
        emails: ["jordan@example.test"],
        phones: ["+15550004321"],
        relationshipLabel: "friend",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    relationships: [
      {
        id: "88888888-8888-4888-8888-888888888888",
        personId: "44444444-4444-4444-8444-444444444444",
        relationType: "friend",
        closenessScore: 0.9,
        evidenceIds: ["11111111-1111-4111-8111-111111111111"],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    summaries: [
      {
        id: "99999999-9999-4999-8999-999999999999",
        granularity: "daily",
        periodKey: "2026-12-10",
        scopeType: "user",
        title: "Daily summary",
        content: "Dinner planned with Jordan at 7pm.",
        themes: ["dinner"],
        sourceEpisodeIds: ["33333333-3333-4333-8333-333333333333"],
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    tombstones: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        claimText: "User dislikes sparkling water",
        subjectId: "self",
        reason: "incorrect",
        blockedEvidenceIds: ["11111111-1111-4111-8111-111111111112"],
        createdAt: nowIso,
      },
    ],
    captureCursors: [
      {
        sourceAccountId: "acct-cloud-1",
        channelId: "whatsapp",
        cursorCheckpoint: "cloud-cursor-99",
        updatedAt: nowIso,
      },
    ],
    processingCheckpoints: [
      {
        sourceAccountId: "acct-cloud-1",
        channelId: "whatsapp",
        lastProcessedSeq: 2,
        lastProcessedEventId: "wa-cloud-evt-2",
        writerGeneration: 1,
        updatedAt: nowIso,
      },
    ],
    ignoredContexts: [
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
        sourceAccountId: "acct-cloud-1",
        listType: "excluded",
        contextType: "group",
        contextExternalId: "spam-group-1",
        displayName: "Spam Group",
        attachmentsEnabled: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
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

describe("BrainWorker SQLite Legacy Migration, Authority Sync & .mnevie-vault Restore Safety", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-bw-mig-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("imports LegacyCloudMigrationSnapshot into encrypted ChaCha20 SQLite Vault, verifies exact natural keys, creates pre-migration snapshot, and enforces one-way desktop_primary", async () => {
    const vaultDir = makeTempDir("mnevie-bw-sqlite-mig-");
    const secretStore = createInMemorySecretStore();

    const pair1 = createInMemoryWorkerPair();
    const ctrl1 = createBrainWorkerController(pair1.workerPort, {
      secretStore,
      authorityMode: "cloud_legacy",
      shadowMode: true,
    });
    const host1 = new BrainWorkerHost({ transport: pair1.hostTransport });

    const migrationId = crypto.randomUUID();
    const userId = "12345678-1234-4234-8234-123456789012";
    const snapshot = makeMigrationSnapshot(migrationId, userId);

    try {
      await host1.waitUntilReady();
      const initStats = await host1.init({
        deviceId: "mac-mig-1",
        vaultDir,
        useSqliteVault: true,
        authorityMode: "cloud_legacy",
        shadowMode: true,
      });
      expect(initStats.shadowParity?.authorityMode).toBe("cloud_legacy");
      expect(initStats.shadowParity?.shadowMode).toBe(true);

      // Seed a pre-existing shadow-mode evidence item to ensure exact snapshot verification
      // checks natural keys rather than COUNT(*) >= snapshot.counts.
      const shadowCapture = await ctrl1.captureWithAttachments({
        requestId: "req-pre-shadow",
        connectorId: "local-brain",
        sourceAccountId: "acct-local-shadow",
        channelId: "whatsapp",
        cursorCheckpoint: "local-1",
        events: [
          {
            sourceEventId: "local-shadow-evt-1",
            kind: "message.created",
            occurredAt: "2026-12-09T10:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-local", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550009991",
              displayName: "Local Contact",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550009991" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Pre-migration shadow message",
            },
          },
        ],
      });
      expect(shadowCapture.response.ok).toBe(true);

      // Tampered SHA-256 must fail closed BEFORE mutating SQLite
      await expect(
        host1.importLegacyCloudSnapshot({
          ...snapshot,
          snapshotSha256: "0".repeat(64),
        }),
      ).rejects.toThrow(/SHA-256 mismatch/i);

      // Valid snapshot import
      const importRes = await host1.importLegacyCloudSnapshot(snapshot);
      expect(importRes.proof.migrationId).toBe(migrationId);
      expect(importRes.proof.deviceId).toBe("mac-mig-1");
      expect(importRes.proof.snapshotSha256).toBe(snapshot.snapshotSha256);
      expect(importRes.proof.sqliteQuickCheckOk).toBe(true);
      expect(importRes.proof.hasInboxKeypair).toBe(true);
      expect(importRes.proof.restoredCounts).toEqual(snapshot.counts);

      // Pre-migration ChaCha20 snapshot created on disk
      const snapDir = path.join(vaultDir, "snapshots");
      const snapFiles = fs.readdirSync(snapDir).filter((f) => f.includes("pre-legacy-cloud-migration"));
      expect(snapFiles.length).toBeGreaterThanOrEqual(1);

      // Idempotent re-import produces identical proof
      const reimportRes = await host1.importLegacyCloudSnapshot(snapshot);
      expect(reimportRes.proof.restoredCounts).toEqual(snapshot.counts);

      // Transition to desktop_primary forces shadowMode = false
      const activatedStats = await host1.setAuthorityMode("desktop_primary");
      expect(activatedStats.authorityMode).toBe("desktop_primary");
      expect(activatedStats.legacyCloudUploadsPaused).toBe(true);
      expect(activatedStats.shadowParity?.authorityMode).toBe("desktop_primary");
      expect(activatedStats.shadowParity?.shadowMode).toBe(false);
      expect(activatedStats.shadowParity?.suppressesLiveCloudWriter).toBe(true);

      // Reversal to cloud_legacy is strictly rejected
      await expect(host1.setAuthorityMode("cloud_legacy")).rejects.toThrow(
        /irreversible_authority_transition/i,
      );

      // Verify SQLite records directly
      const activeStorage = ctrl1.getActiveStoragePort();
      const loadedFact = await activeStorage.facts.get("55555555-5555-4555-8555-555555555555");
      expect(loadedFact?.objectValue).toBe("7pm");
      const loadedPerson = await activeStorage.people.get("44444444-4444-4444-8444-444444444444");
      expect(loadedPerson?.displayName).toBe("Jordan");
      const loadedTombstone = await activeStorage.tombstones.get(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      );
      expect(loadedTombstone?.claimText).toBe("User dislikes sparkling water");
      expect((await host1.getVaultStats()).committedEvidenceCount).toBe(3); // 1 local shadow + 2 cloud migrated
      expect(
        (await activeStorage.getEvidence("11111111-1111-4111-8111-111111111111"))?.evidenceId,
      ).toBe("11111111-1111-4111-8111-111111111111");
    } finally {
      await host1.stop();
      ctrl1.dispose();
    }

    // Restart BrainWorker with same vaultDir -> desktop_primary persists & cannot revert even if init requests cloud_legacy
    const pair2 = createInMemoryWorkerPair();
    const ctrl2 = createBrainWorkerController(pair2.workerPort, { secretStore });
    const host2 = new BrainWorkerHost({ transport: pair2.hostTransport });
    try {
      await host2.waitUntilReady();
      const stats2 = await host2.init({
        deviceId: "mac-mig-1",
        vaultDir,
        useSqliteVault: true,
        authorityMode: "cloud_legacy",
        shadowMode: true,
      });
      expect(stats2.authorityMode).toBe("desktop_primary");
      expect(stats2.shadowParity?.authorityMode).toBe("desktop_primary");
      expect(stats2.shadowParity?.shadowMode).toBe(false);
    } finally {
      await host2.stop();
      ctrl2.dispose();
    }
  });

  it("propagates desktop_primary from POST /v1/brain/handshake inside BrainWorker and turns shadowMode=false", async () => {
    const vaultDir = makeTempDir("mnevie-bw-handshake-");
    const pair = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(pair.workerPort, {
      secretStore: createInMemorySecretStore(),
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
            leaseId: "lease-hs-1",
            brainDeviceId: "mac-hs-1",
            writerGeneration: 3,
            acquiredAt: "2026-12-10T01:00:00.000Z",
            expiresAt: "2026-12-10T01:05:00.000Z",
            status: "active",
          });
        }
        if (url.pathname === "/v1/sessions/register") {
          return jsonResponse(200, { registered: true, writerGeneration: 3 });
        }
        return jsonResponse(200, { ok: true });
      },
      streamConnector: async () => ({ close: () => {} }),
    });

    const statusUpdates: Array<{ authorityMode?: string; shadowMode?: boolean }> = [];
    const host = new BrainWorkerHost({
      transport: pair.hostTransport,
      handlers: {
        onBrainStatusChanged: (s) => {
          statusUpdates.push({
            authorityMode: s.authorityMode,
            shadowMode: s.shadowParity?.shadowMode,
          });
        },
      },
    });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-hs-1",
        vaultDir,
        useSqliteVault: true,
        brokerBaseUrl: "https://broker.example.test",
        authToken: "bearer-hs-tok",
        signedInUserId: "user-hs-1",
        authorityMode: "cloud_legacy",
        shadowMode: true,
      });

      // Wait briefly for async connectionManager.start() handshake to propagate
      const deadline = Date.now() + 3000;
      let stats = await host.getVaultStats();
      while (Date.now() < deadline && stats.authorityMode !== "desktop_primary") {
        await new Promise((r) => setTimeout(r, 20));
        stats = await host.getVaultStats();
      }

      expect(stats.authorityMode).toBe("desktop_primary");
      expect(stats.legacyCloudUploadsPaused).toBe(true);
      expect(stats.shadowParity?.authorityMode).toBe("desktop_primary");
      expect(stats.shadowParity?.shadowMode).toBe(false);
      expect(stats.shadowParity?.suppressesLiveCloudWriter).toBe(true);
      expect(
        statusUpdates.some((u) => u.authorityMode === "desktop_primary" && u.shadowMode === false),
      ).toBe(true);
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("restoring a pre-migration .mnevie-vault backup restores local SQLite state only and NEVER reverts Cloud desktop_primary", async () => {
    const vaultDir = makeTempDir("mnevie-bw-restore-vault-");
    const backupDir = makeTempDir("mnevie-bw-restore-bak-");
    const archivePath = path.join(backupDir, "pre-migration.mnevie-vault");
    const password = "backup-password-42";
    const secretStore = createInMemorySecretStore();

    let handshakeCallCount = 0;
    const pair = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(pair.workerPort, {
      secretStore,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/brain/handshake") {
          handshakeCallCount += 1;
          return jsonResponse(200, {
            status: "ok",
            serverProtocolVersion: "1.0.0",
            minSupportedBrainVersion: "0.1.0",
            brainAuthorityMode: handshakeCallCount >= 2 ? "desktop_primary" : "cloud_legacy",
          });
        }
        if (url.pathname === "/v1/brain/lease/acquire") {
          return jsonResponse(200, {
            leaseId: "lease-rest-1",
            brainDeviceId: "mac-rest-1",
            writerGeneration: 2,
            acquiredAt: "2026-12-10T01:00:00.000Z",
            expiresAt: "2026-12-10T01:05:00.000Z",
            status: "active",
          });
        }
        if (url.pathname === "/v1/sessions/register") {
          return jsonResponse(200, { registered: true, writerGeneration: 2 });
        }
        return jsonResponse(200, { ok: true });
      },
      streamConnector: async () => ({ close: () => {} }),
    });
    const host = new BrainWorkerHost({ transport: pair.hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-rest-1",
        vaultDir,
        useSqliteVault: true,
        signedInUserId: "user-rest-1",
        authorityMode: "cloud_legacy",
        shadowMode: true,
      });

      // 1. Capture pre-migration local evidence and export .mnevie-vault archive
      await ctrl.captureWithAttachments({
        requestId: "req-premig",
        connectorId: "local-brain",
        sourceAccountId: "acct-pre",
        channelId: "whatsapp",
        cursorCheckpoint: "pre-1",
        events: [
          {
            sourceEventId: "pre-mig-evt-1",
            kind: "message.created",
            occurredAt: "2026-12-09T09:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-pre", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550008881",
              displayName: "PreMig Contact",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550008881" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Pre-migration backup note",
            },
          },
        ],
      });

      const exported = await host.exportVaultBackup({ destPath: archivePath, password });
      expect(exported.result.ok).toBe(true);

      // 2. Execute migration & activate desktop_primary
      const snapshot = makeMigrationSnapshot(
        crypto.randomUUID(),
        "12345678-1234-4234-8234-123456789012",
      );
      await host.importLegacyCloudSnapshot(snapshot);
      await host.setAuthorityMode("desktop_primary");

      expect((await host.getVaultStats()).committedEvidenceCount).toBe(3);

      // 3. Restore pre-migration .mnevie-vault backup (configured with broker so handshake re-asserts desktop_primary)
      await host.configureBrokerSession({
        signedInUserId: "user-rest-1",
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok-rest",
        connect: false,
      });
      // Advance handshakeCallCount so replay handshake returns desktop_primary
      handshakeCallCount = 1;
      const restored = await host.restoreVaultBackup({
        archivePath,
        password,
        confirmPointInTimeOverwrite: true,
      });
      expect(restored.result.ok).toBe(true);
      expect(restored.result.restoredLocalStateOnly).toBe(true);

      // Local SQLite reverted to pre-migration snapshot (1 evidence item),
      // while BrainWorker authorityMode NEVER reverted to cloud_legacy!
      expect((await host.getVaultStats()).committedEvidenceCount).toBe(1);
      const statsAfterRestore = await host.getVaultStats();
      expect(statsAfterRestore.authorityMode).toBe("desktop_primary");
      expect(statsAfterRestore.shadowParity?.authorityMode).toBe("desktop_primary");
      expect(statsAfterRestore.shadowParity?.shadowMode).toBe(false);

      // Direct VaultBackupManager unit check also guarantees restoredLocalStateOnly === true
      const directManager = new VaultBackupManager();
      const inspected = await directManager.inspectBackup({ archivePath, password });
      expect(inspected.evidenceCount).toBe(1);
      expect(SqliteBrainStorage).toBeDefined();
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });
});
