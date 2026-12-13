import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { SqliteBrainStorage, verifyOpenVaultBundle } from "@mnevie/brain-storage-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { createBrainWorkerController } from "./brain-worker.js";
import {
  VaultCloudBackupManager,
  type BackupWatermarkReportApiResult,
  type CloudBackupClient,
  type CreateCloudBackupPayload,
} from "./vault-backup-manager-cloud.js";
import type {
  CloudBackupHealthView,
  CloudBackupVersionView,
} from "../ui/ipc-types.js";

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

class InMemoryCloudBackupClient implements CloudBackupClient {
  readonly backups: Array<{
    descriptor: CloudBackupVersionView;
    referencedSha256s: string[];
    manifestCiphertextB64: string;
    manifestNonce: string;
    manifestSalt: string;
    snapshotCiphertextB64: string;
  }> = [];
  readonly objectsBySha = new Map<string, { contentSha256: string; byteLength: number; ciphertextB64: string }>();
  readonly watermarkReports: Array<{
    vaultId: string;
    backupWatermarkSeq: number;
    backupVerifiedAt: string;
    backupSha256: string;
    deviceId?: string;
  }> = [];

  private computeHealth(): CloudBackupHealthView {
    const active = this.backups.filter((b) => b.descriptor.status !== "deleted");
    const verified = active
      .filter((b) => b.descriptor.status === "verified")
      .sort((a, b) => b.descriptor.sequenceNumber - a.descriptor.sequenceNumber);
    const latest = verified[0] ?? active[active.length - 1];
    return {
      healthStatus: verified.length > 0 ? "healthy" : "missing",
      lastVerifiedAt: verified[0]?.descriptor.verifiedAt ?? null,
      latestSequenceNumber: latest?.descriptor.sequenceNumber ?? 0,
      latestBackupWatermarkSeq: verified[0]?.descriptor.backupWatermarkSeq ?? 0,
      totalStoredBytes: active.reduce((sum, b) => sum + b.descriptor.totalVaultBytes, 0),
      versionCount: active.length,
      lastBackupId: latest?.descriptor.backupId ?? null,
    };
  }

  async listBackups() {
    return {
      backups: this.backups
        .filter((b) => b.descriptor.status !== "deleted")
        .map((b) => b.descriptor)
        .sort((a, b) => b.sequenceNumber - a.sequenceNumber),
      health: this.computeHealth(),
      knownObjectSha256s: [...this.objectsBySha.keys()],
    };
  }

  async createBackup(payload: CreateCloudBackupPayload) {
    let uploadedBlobCount = 0;
    const deduplicatedSha256s: string[] = [];

    for (const att of payload.attachments) {
      const sha = att.contentSha256.toLowerCase();
      if (!this.objectsBySha.has(sha)) {
        this.objectsBySha.set(sha, {
          contentSha256: sha,
          byteLength: att.byteLength,
          ciphertextB64: att.ciphertextB64,
        });
        uploadedBlobCount += 1;
      }
    }

    for (const ref of payload.referencedSha256s) {
      const sha = ref.toLowerCase();
      if (this.objectsBySha.has(sha) && !payload.attachments.some((a) => a.contentSha256.toLowerCase() === sha)) {
        deduplicatedSha256s.push(sha);
      }
    }

    const id = crypto.randomUUID();
    const descriptor: CloudBackupVersionView = {
      backupId: id,
      vaultId: payload.vaultId,
      deviceId: payload.deviceId,
      parentBackupId: payload.parentBackupId,
      sequenceNumber: payload.sequenceNumber,
      isIncremental: payload.isIncremental,
      status: "uploading",
      backupWatermarkSeq: payload.backupWatermarkSeq,
      payloadSha256: payload.snapshotSha256,
      payloadByteLength: payload.snapshotByteLength,
      totalVaultBytes: payload.totalVaultBytes,
      evidenceCount: payload.evidenceCount,
      attachmentCount: payload.attachmentCount,
      createdAt: "2026-12-10T01:00:00.000Z",
      verifiedAt: null,
    };
    this.backups.push({
      descriptor,
      referencedSha256s: payload.referencedSha256s,
      manifestCiphertextB64: payload.manifestCiphertextB64,
      manifestNonce: payload.manifestNonce,
      manifestSalt: payload.manifestSalt,
      snapshotCiphertextB64: payload.snapshotCiphertextB64,
    });
    return {
      backup: descriptor,
      uploadedBlobCount,
      deduplicatedSha256s,
      missingSha256s: [],
    };
  }

  async verifyBackup(backupId: string, snapshotSha256?: string) {
    const rec = this.backups.find((b) => b.descriptor.backupId === backupId);
    if (!rec) throw new Error("Backup not found");
    if (snapshotSha256 && rec.descriptor.payloadSha256 !== snapshotSha256) {
      throw new Error("Snapshot sha256 mismatch");
    }
    rec.descriptor.status = "verified";
    rec.descriptor.verifiedAt = "2026-12-10T01:00:05.000Z";
    return {
      ok: true as const,
      backup: rec.descriptor,
      health: this.computeHealth(),
    };
  }

  async downloadBackup(backupId: string) {
    const rec = this.backups.find((b) => b.descriptor.backupId === backupId);
    if (!rec) throw new Error("Backup not found");
    const attachments = rec.referencedSha256s
      .map((sha) => this.objectsBySha.get(sha.toLowerCase()))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return {
      backup: rec.descriptor,
      manifestCiphertextB64: rec.manifestCiphertextB64,
      manifestNonce: rec.manifestNonce,
      manifestSalt: rec.manifestSalt,
      snapshotCiphertextB64: rec.snapshotCiphertextB64,
      snapshotSha256: rec.descriptor.payloadSha256,
      attachments,
    };
  }

  async deleteBackup(backupId: string) {
    const rec = this.backups.find((b) => b.descriptor.backupId === backupId);
    if (!rec) throw new Error("Backup not found");
    rec.descriptor.status = "deleted";
    return {
      ok: true as const,
      backupId,
      deletedSnapshotBlob: true,
      deletedAttachmentBlobCount: 0,
      retainedSharedBlobCount: rec.referencedSha256s.length,
    };
  }

  async reportBackupWatermark(input: {
    vaultId: string;
    backupWatermarkSeq: number;
    backupVerifiedAt: string;
    backupSha256: string;
    deviceId?: string;
  }): Promise<BackupWatermarkReportApiResult> {
    this.watermarkReports.push(input);
    return {
      accepted: true,
      purgedCount: input.backupWatermarkSeq > 0 ? 1 : 0,
      backupWatermarkSeq: input.backupWatermarkSeq,
      highestAckedSeq: input.backupWatermarkSeq,
    };
  }
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("MNE-689 Open Export & Managed Incremental Encrypted Cloud Backups (Desktop)", () => {
  it("exports verified Open Standard bundle via BrainWorkerHost and Vault", async () => {
    const vaultDir = makeTempDir("mnevie-open-exp-vault-");
    const exportDir = path.join(makeTempDir("mnevie-open-exp-out-"), "bundle");
    const pair = createInMemoryWorkerPair();
    const controller = createBrainWorkerController(pair.workerPort);
    const host = new BrainWorkerHost({
      transport: pair.hostTransport,
    });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-open-export",
        useSqliteVault: true,
        vaultDir,
      });

      const res = await host.exportOpenVault({
        outputDir: exportDir,
        includeAttachments: true,
      });

      expect(res.result.ok).toBe(true);
      expect(res.result.verifiedFileCount).toBeGreaterThanOrEqual(8);
      expect(fs.existsSync(path.join(exportDir, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, "SCHEMA.md"))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, "calendar.ics"))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, "contacts.vcf"))).toBe(true);
      const check = verifyOpenVaultBundle(exportDir);
      expect(check.ok).toBe(true);
    } finally {
      host.dispose();
      controller.dispose();
    }
  });

  it("uploads deduplicated incremental cloud backups, reports verified backup-watermark, rotates password without re-uploading blobs, downloads, and restores", async () => {
    const srcDir = makeTempDir("mnevie-cloud-src-");
    const restoreDir = makeTempDir("mnevie-cloud-restore-");
    const srcDbPath = path.join(srcDir, "vault.sqlite");
    const restoreDbPath = path.join(restoreDir, "vault.sqlite");
    const srcDek = crypto.randomBytes(32);
    const restoreDek = crypto.randomBytes(32);
    const cachePath = path.join(srcDir, "cloud-backup-manifest-cache.json");

    // Seed local SQLite Vault with evidence, encrypted attachment, person, fact, tombstone, and inbox checkpoint
    const storage = SqliteBrainStorage.open({
      dbPath: srcDbPath,
      encryptionKeyHexOrBuffer: srcDek,
      vaultId: "vault-cloud-1",
    });
    const attBytes = Buffer.from("receipt-image-binary-bytes-v1");
    const { privateKey: testInboxPrivateKeyPem, publicKey: testInboxPublicKeyPem } =
      crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
    await storage.setInboxKeyPair({
      privateKeyPem: testInboxPrivateKeyPem,
      publicKeyPem: testInboxPublicKeyPem,
    });
    await storage.advanceProcessingCheckpoint({
      sourceAccountId: "organizer",
      channelId: "pending_inbox",
      lastProcessedSeq: 42,
      lastProcessedEventId: "inbox_item_42",
      writerGeneration: 4,
    });
    const batch1 = await storage.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_wa",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_wa_1",
      events: [
        {
          sourceEventId: "wa_msg_1",
          kind: "message.created",
          occurredAt: "2026-12-10T00:05:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Alex" },
          direction: "inbound",
          sender: {
            externalId: "+15550101",
            displayName: "Alex",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550101" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Here is the receipt PDF from Alex.",
          },
        },
      ],
    });
    await storage.saveEvidenceAttachment({
      attachmentId: "att-1",
      evidenceId: batch1.committedEvidenceIds[0]!,
      fileName: "receipt.png",
      mimeType: "image/png",
      data: attBytes,
      createdAt: "2026-12-10T00:05:00.000Z",
    });
    await storage.people.upsert({
      id: "person-alex",
      displayName: "Alex Rivera",
      emails: ["alex@example.com"],
      phones: ["+15550101"],
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    await storage.tombstones.upsert({
      id: "tomb-1",
      claimText: "Old home address",
      subjectId: "person-alex",
      reason: "incorrect",
      blockedEvidenceIds: [batch1.committedEvidenceIds[0]!],
      createdAt: "2026-12-10T00:06:00.000Z",
    });
    storage.close();

    const cloudClient = new InMemoryCloudBackupClient();
    const mgr = new VaultCloudBackupManager();

    // 1. Initial upload: uploads 1 attachment blob, verifies, and reports watermark=42
    const v1 = await mgr.runCloudBackup({
      dbPath: srcDbPath,
      encryptionKeyHexOrBuffer: srcDek,
      vaultId: "vault-cloud-1",
      deviceId: "mac-primary",
      password: "initial-strong-password-1",
      cloudClient,
      manifestCachePath: cachePath,
    });
    expect(v1.backup.sequenceNumber).toBe(1);
    expect(v1.uploadedBlobCount).toBe(1);
    expect(v1.deduplicatedCount).toBe(0);
    expect(v1.backupWatermarkSeq).toBe(42);
    expect(cloudClient.watermarkReports).toHaveLength(1);
    expect(cloudClient.watermarkReports[0]).toMatchObject({
      vaultId: "vault-cloud-1",
      backupWatermarkSeq: 42,
      deviceId: "mac-primary",
    });

    // 2. Append second evidence + advance checkpoint, upload incremental v2 -> deduplicates attSha!
    const storage2 = SqliteBrainStorage.open({
      dbPath: srcDbPath,
      encryptionKeyHexOrBuffer: srcDek,
      vaultId: "vault-cloud-1",
    });
    await storage2.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_wa",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_wa_2",
      events: [
        {
          sourceEventId: "wa_msg_2",
          kind: "message.created",
          occurredAt: "2026-12-10T00:20:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Alex" },
          direction: "inbound",
          sender: {
            externalId: "+15550101",
            displayName: "Alex",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550101" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Follow up message after v1 backup.",
          },
        },
      ],
    });
    await storage2.advanceProcessingCheckpoint({
      sourceAccountId: "organizer",
      channelId: "pending_inbox",
      lastProcessedSeq: 57,
      lastProcessedEventId: "inbox_item_57",
      writerGeneration: 4,
    });
    storage2.close();

    const v2 = await mgr.runCloudBackup({
      dbPath: srcDbPath,
      encryptionKeyHexOrBuffer: srcDek,
      vaultId: "vault-cloud-1",
      deviceId: "mac-primary",
      password: "initial-strong-password-1",
      cloudClient,
      manifestCachePath: cachePath,
    });
    expect(v2.backup.sequenceNumber).toBe(2);
    expect(v2.backup.isIncremental).toBe(true);
    expect(v2.uploadedBlobCount).toBe(0);
    expect(v2.deduplicatedCount).toBe(1);
    expect(v2.backupWatermarkSeq).toBe(57);
    expect(cloudClient.watermarkReports).toHaveLength(2);
    expect(cloudClient.watermarkReports[1]?.backupWatermarkSeq).toBe(57);

    // 3. Rotate password with ZERO blob re-upload
    const v3 = await mgr.rotateCloudBackupPassword({
      vaultId: "vault-cloud-1",
      deviceId: "mac-primary",
      oldPassword: "initial-strong-password-1",
      newPassword: "rotated-strong-password-2",
      cloudClient,
      manifestCachePath: cachePath,
    });
    expect(v3.backup.sequenceNumber).toBe(3);
    expect(v3.reuploadedBlobCount).toBe(0);
    expect(v3.referencedBlobCount).toBe(1);
    expect(cloudClient.objectsBySha.size).toBe(1);

    // 4. Download portable backup file before cancel
    const dlPath = path.join(restoreDir, "downloaded-v3.json");
    const dlRes = await mgr.downloadCloudBackupToFile({
      backupId: v3.backup.backupId,
      destPath: dlPath,
      cloudClient,
    });
    expect(dlRes.ok).toBe(true);
    expect(fs.existsSync(dlPath)).toBe(true);

    // 5. Restore into fresh encrypted Vault on a brand-new machine (using new DEK & rotated password)
    let replayedAfterSeq: number | null = null;
    const restored = await mgr.restoreCloudBackup({
      backupId: v3.backup.backupId,
      password: "rotated-strong-password-2",
      confirmPointInTimeOverwrite: true,
      dbPath: restoreDbPath,
      encryptionKeyHexOrBuffer: restoreDek,
      cloudClient,
      signedIn: true,
      onReplayPendingInbox: (seq) => {
        replayedAfterSeq = seq;
      },
      onBumpWriterGeneration: () => 9,
    });
    expect(restored.ok).toBe(true);
    expect(restored.replayTriggered).toBe(true);
    expect(replayedAfterSeq).toBe(57);
    expect(restored.bumpedWriterGeneration).toBe(9);
    expect(restored.verification.evidenceCount).toBe(2);
    expect(restored.verification.attachmentCount).toBe(1);
    expect(restored.verification.tombstoneCount).toBe(1);
    expect(restored.verification.hasInboxPrivateKeyPem).toBe(true);

    // Verify schedule toggle cleanly cleans up timer
    const sched = mgr.configureSchedule({ enabled: true, intervalMs: 60_000 });
    expect(sched.enabled).toBe(true);
    expect(sched.nextScheduledRunAt).not.toBeNull();
    const off = mgr.configureSchedule({ enabled: false });
    expect(off.enabled).toBe(false);
    mgr.dispose();
  });

  it("persists auto-backup schedule + encrypted password across restarts, executes real scheduled backups, syncs on rotation, and clears on forget/wipe (MNE-810)", async () => {
    const vaultDir = makeTempDir("mnevie-auto-backup-vault-");
    const secretStore = createInMemorySecretStore();
    const cloudClient = new InMemoryCloudBackupClient();

    const pair1 = createInMemoryWorkerPair();
    const ctrl1 = createBrainWorkerController(pair1.workerPort, {
      secretStore,
      cloudBackupClient: cloudClient,
      cloudBackupCatchUpDelayMs: 100,
    });
    const host1 = new BrainWorkerHost({
      transport: pair1.hostTransport,
      secretStore,
    });

    try {
      await host1.waitUntilReady();
      await host1.init({
        deviceId: "mac-auto-backup",
        useSqliteVault: true,
        vaultDir,
        authorityMode: "desktop_primary",
        signedInUserId: "user-auto-backup-1",
      });
      await host1.evaluateSignInBinding({
        userId: "user-auto-backup-1",
        userLabel: "user@example.com",
        cloudActiveVaultId: null,
      });

      // Enabling without password must fail closed
      await expect(
        host1.configureCloudBackupSchedule({ enabled: true, intervalMs: 150 }),
      ).rejects.toThrow(/encryption password/i);

      // Enabling with password stores secret encrypted and schedules real backup ticks
      const sched = await host1.configureCloudBackupSchedule({
        enabled: true,
        intervalMs: 150,
        password: "auto-backup-password-v1",
      });
      expect(sched.enabled).toBe(true);
      expect(sched.hasStoredPassword).toBe(true);
      expect(await secretStore.getSecret("vault_cloud_backup_password_v1")).toBe(
        "auto-backup-password-v1",
      );

      // Persisted schedule file must NEVER contain the password
      const scheduleFilePath = path.join(vaultDir, "cloud-backup-schedule.json");
      expect(fs.existsSync(scheduleFilePath)).toBe(true);
      const rawScheduleFile = fs.readFileSync(scheduleFilePath, "utf8");
      expect(rawScheduleFile).not.toContain("auto-backup-password-v1");
      expect(JSON.parse(rawScheduleFile)).toMatchObject({
        version: 1,
        enabled: true,
        intervalMs: 150,
      });

      // Wait for at least one real scheduled backup to execute
      const deadline1 = Date.now() + 5_000;
      while (cloudClient.backups.length < 1 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(cloudClient.backups.length).toBeGreaterThanOrEqual(1);
      expect(cloudClient.backups[0]?.descriptor.status).toBe("verified");
      expect(cloudClient.watermarkReports.length).toBeGreaterThanOrEqual(1);

      // Rotating backup password updates the stored auto-backup password automatically
      await host1.rotateCloudBackupPassword({
        oldPassword: "auto-backup-password-v1",
        newPassword: "auto-backup-password-v2",
      });
      expect(await secretStore.getSecret("vault_cloud_backup_password_v1")).toBe(
        "auto-backup-password-v2",
      );

      // Pause & re-enable with overdue nextScheduledRunAt on disk to test restart catch-up
      await host1.configureCloudBackupSchedule({ enabled: true, intervalMs: 60_000 });
      const persisted = JSON.parse(fs.readFileSync(scheduleFilePath, "utf8")) as Record<
        string,
        unknown
      >;
      persisted["nextScheduledRunAt"] = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(scheduleFilePath, JSON.stringify(persisted, null, 2), "utf8");
    } finally {
      host1.dispose();
      ctrl1.dispose();
    }

    const backupsBeforeRestart = cloudClient.backups.length;

    // Restart worker against the same vaultDir & secretStore
    const pair2 = createInMemoryWorkerPair();
    const ctrl2 = createBrainWorkerController(pair2.workerPort, {
      secretStore,
      cloudBackupClient: cloudClient,
      cloudBackupCatchUpDelayMs: 100,
    });
    const host2 = new BrainWorkerHost({
      transport: pair2.hostTransport,
      secretStore,
    });

    try {
      await host2.waitUntilReady();
      await host2.init({
        deviceId: "mac-auto-backup",
        useSqliteVault: true,
        vaultDir,
        authorityMode: "desktop_primary",
        signedInUserId: "user-auto-backup-1",
      });

      const lifecycle = await host2.getVaultLifecycleState();
      expect(lifecycle.cloudBackupSchedule?.enabled).toBe(true);
      expect(lifecycle.cloudBackupSchedule?.hasStoredPassword).toBe(true);

      // Overdue catch-up backup must fire automatically after restart using the rotated password
      const deadline2 = Date.now() + 5_000;
      while (cloudClient.backups.length <= backupsBeforeRestart && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(cloudClient.backups.length).toBeGreaterThan(backupsBeforeRestart);

      // Clearing stored password removes secret and disables schedule
      const cleared = await host2.configureCloudBackupSchedule({
        enabled: false,
        clearStoredPassword: true,
      });
      expect(cleared.enabled).toBe(false);
      expect(cleared.hasStoredPassword).toBe(false);
      expect(await secretStore.getSecret("vault_cloud_backup_password_v1")).toBeNull();
    } finally {
      host2.dispose();
      ctrl2.dispose();
    }
  });
});
