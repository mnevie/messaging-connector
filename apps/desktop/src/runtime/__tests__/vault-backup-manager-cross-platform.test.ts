import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ForgetWithSuppressionService } from "@mnevie/brain-memory";
import {
  ARCHIVE_MAGIC,
  LocalUserCorrectionPolicyChecker,
  SqliteBrainStorage,
  SqliteSearchIndex,
} from "@mnevie/brain-storage-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { VaultBackupManager } from "../vault-backup-manager.js";
import {
  WindowsDpapiSecretStore,
  createPlatformSecretStore,
  type WindowsStorageBackendLike,
} from "../windows-dpapi-store.js";

function createMockOsStorageBackend(prefix: string): WindowsStorageBackendLike {
  const key = crypto.randomBytes(32);
  const headerBuf = Buffer.from(prefix, "utf8");
  return {
    isAsyncEncryptionAvailable: async () => true,
    ...(prefix === "DPAPI1" ? { getSelectedStorageBackend: () => "dpapi" } : {}),
    async encryptStringAsync(plainText: string): Promise<Buffer> {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([headerBuf, iv, tag, body]);
    },
    async decryptStringAsync(encrypted: Buffer): Promise<{
      shouldReEncrypt: boolean;
      result: string;
    }> {
      const len = headerBuf.byteLength;
      if (!encrypted.subarray(0, len).equals(headerBuf)) {
        throw new Error(`Invalid secret envelope header (expected ${prefix})`);
      }
      const iv = encrypted.subarray(len, len + 12);
      const tag = encrypted.subarray(len + 12, len + 28);
      const body = encrypted.subarray(len + 28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const result = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      return { shouldReEncrypt: false, result };
    },
  };
}

function sealPendingInboxEnvelope(
  publicKeyPem: string,
  plaintext: string,
): {
  wrappedDekB64: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
} {
  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrappedDek = crypto.publicEncrypt({ key: publicKeyPem, oaepHash: "sha256" }, dek);
  return {
    wrappedDekB64: wrappedDek.toString("base64"),
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
  };
}

function unsealPendingInboxEnvelope(
  privateKeyPem: string,
  envelope: ReturnType<typeof sealPendingInboxEnvelope>,
): string {
  const dek = crypto.privateDecrypt(
    { key: privateKeyPem, oaepHash: "sha256" },
    Buffer.from(envelope.wrappedDekB64, "base64"),
  );
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    dek,
    Buffer.from(envelope.ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tagB64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextB64, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/**
 * Platform-neutral attachment filename sanitizer ensuring Windows drive/backslash/reserved
 * characters and macOS/POSIX separators never traverse directories during materialization.
 */
function sanitizePlatformAttachmentFileName(rawName: string | null | undefined): string {
  const raw = (rawName ?? "attachment.bin").trim();
  const segments = raw.split(/[/\\]+/).filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");
  const base = segments.at(-1) ?? "attachment.bin";
  const withoutControl = Array.from(base, (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join("");
  const cleaned = withoutControl.replace(/[<>:"/\\|?*]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : "attachment.bin";
}

async function seedFullVaultState(params: {
  dbPath: string;
  dekHex: string;
  vaultId: string;
  attachmentBytes: Buffer;
  attachmentFileName: string;
  attachmentMimeType: string;
  pendingInboxSeq: number;
  forgetReason: "incorrect" | "no_longer_true" | "forgotten";
  suppressedClaimText: string;
}): Promise<{
  publicKeyPem: string;
  privateKeyPem: string;
  attachmentSha256: string;
}> {
  const nowIso = "2026-12-09T18:00:00.000Z";
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const attachmentSha256 = crypto.createHash("sha256").update(params.attachmentBytes).digest("hex");

  const storage = SqliteBrainStorage.open({
    dbPath: params.dbPath,
    encryptionKeyHexOrBuffer: params.dekHex,
    vaultId: params.vaultId,
  });
  const searchIndex = new SqliteSearchIndex({ db: storage.db });

  try {
    await storage.setInboxKeyPair({
      privateKeyPem: privateKey,
      publicKeyPem: publicKey,
    });
    await storage.advanceProcessingCheckpoint({
      sourceAccountId: "organizer",
      channelId: "pending_inbox",
      lastProcessedSeq: params.pendingInboxSeq,
      lastProcessedEventId: `inbox_evt_${params.pendingInboxSeq}`,
      writerGeneration: 3,
    });
    const batchRes = await storage.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_cross_1",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_cross_1",
      events: [
        {
          sourceEventId: "evt_cross_1",
          kind: "message.created",
          occurredAt: nowIso,
          mode: "live",
          conversation: { externalId: "conv_cross_1", type: "direct", title: "Jordan" },
          direction: "inbound",
          sender: {
            externalId: "+15550000222",
            displayName: "Jordan",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550000222" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Flight departs at 08:30 and hotel check-in is 15:00.",
          },
        },
      ],
    });
    const evidenceId = batchRes.committedEvidenceIds[0]!;

    await storage.saveEvidenceAttachment({
      attachmentId: "att_cross_1",
      evidenceId,
      fileName: params.attachmentFileName,
      mimeType: params.attachmentMimeType,
      data: params.attachmentBytes,
      createdAt: nowIso,
    });

    await storage.people.upsert({
      id: "person_jordan",
      displayName: "Jordan Lee",
      emails: ["jordan@example.test"],
      phones: ["+15550000222"],
      relationshipLabel: "colleague",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.relationships.upsert({
      id: "rel_jordan",
      personId: "person_jordan",
      relationType: "colleague",
      closenessScore: 0.85,
      evidenceIds: [evidenceId],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.episodes.upsert({
      id: "ep_cross_1",
      title: "Trip logistics",
      summary: "Flight departs at 08:30 and hotel check-in is 15:00.",
      occurredAt: nowIso,
      participantIds: ["person_jordan"],
      evidenceIds: [evidenceId],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.facts.upsert({
      id: "fact_kept_1",
      subjectId: "user",
      predicate: "airline_preference",
      objectValue: "window seat",
      confidence: 0.94,
      evidenceIds: [evidenceId],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.facts.upsert({
      id: "fact_suppressed_1",
      subjectId: "user",
      predicate: "home_city",
      objectValue: params.suppressedClaimText,
      confidence: 0.91,
      evidenceIds: [evidenceId],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.preferences.upsert({
      id: "pref_cross_1",
      category: "travel",
      key: "seat",
      value: "window",
      explicit: true,
      confidence: 0.96,
      evidenceIds: [evidenceId],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.routines.upsert({
      id: "routine_cross_1",
      title: "Morning espresso",
      cadence: "daily 07:30",
      confidence: 0.9,
      evidenceIds: [evidenceId],
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.summaries.upsert({
      id: "sum_cross_1",
      granularity: "daily",
      periodKey: "2026-12-09",
      scopeType: "user",
      title: "Travel prep",
      content: "Coordinated flight departure and hotel check-in with Jordan.",
      sourceEpisodeIds: ["ep_cross_1"],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Forget fact_suppressed_1 -> persists encrypted VaultTombstone and purges derived row.
    const forgetService = new ForgetWithSuppressionService({
      storage,
      searchIndex,
    });
    await forgetService.forgetMemory({
      targetKind: "fact",
      targetId: "fact_suppressed_1",
      claimText: params.suppressedClaimText,
      subjectId: "user",
      reason: params.forgetReason,
    });
  } finally {
    storage.close();
  }

  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    attachmentSha256,
  };
}

describe("Bidirectional macOS <-> Windows encrypted .mnevie-vault restore E2E", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-cross-platform-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("Path A (macOS -> Windows): restores attachments, memory history, tombstones, checkpoints, and inbox private key into Windows DPAPI vault", async () => {
    const macDir = makeTempDir("mnevie-src-macos-");
    const winDir = makeTempDir("mnevie-dst-win-");
    const backupDir = makeTempDir("mnevie-archive-mac2win-");

    const macStore = createPlatformSecretStore({
      secretsDir: path.join(macDir, "secrets"),
      platform: "darwin",
      backend: createMockOsStorageBackend("KEYCH1"),
    });
    const winStore = createPlatformSecretStore({
      secretsDir: path.join(winDir, "secrets"),
      platform: "win32",
      backend: createMockOsStorageBackend("DPAPI1"),
    });
    expect(winStore).toBeInstanceOf(WindowsDpapiSecretStore);

    const macDekHex = crypto.randomBytes(32).toString("hex");
    const winDekHex = crypto.randomBytes(32).toString("hex");
    await macStore.setSecret("vault_dek_v1", macDekHex);
    await winStore.setSecret("vault_dek_v1", winDekHex);

    const macDbPath = path.join(macDir, "vault.sqlite");
    const winDbPath = path.join(winDir, "vault.sqlite");
    const archivePath = path.join(backupDir, "mac-to-win.mnevie-vault");
    const password = "cross-platform-passphrase-2026!";

    const binaryPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      crypto.randomBytes(256),
    ]);
    const seeded = await seedFullVaultState({
      dbPath: macDbPath,
      dekHex: macDekHex,
      vaultId: "vault_macos_origin_1",
      attachmentBytes: binaryPng,
      attachmentFileName: "Receipts/2026/hotel:folio?.png",
      attachmentMimeType: "image/png",
      pendingInboxSeq: 77,
      forgetReason: "incorrect",
      suppressedClaimText: "User lives in Boston",
    });

    await macStore.setSecret(
      "vault_inbox_keys_v1",
      JSON.stringify({
        privateKeyPem: seeded.privateKeyPem,
        publicKeyPem: seeded.publicKeyPem,
      }),
    );

    const pendingPlaintext = JSON.stringify({
      kind: "memory_correction",
      factId: "fact_kept_1",
      note: "Seat preference updated to aisle",
      seq: 78,
    });
    const sealedInbox = sealPendingInboxEnvelope(seeded.publicKeyPem, pendingPlaintext);

    const backupMgr = new VaultBackupManager();
    const exported = await backupMgr.exportBackup({
      dbPath: macDbPath,
      encryptionKeyHexOrBuffer: macDekHex,
      destPath: archivePath,
      password,
    });
    expect(exported.ok).toBe(true);
    expect(exported.hasInboxPrivateKeyPem).toBe(true);
    expect(exported.lastOrganizerEventSeq).toBe(77);
    expect(fs.readFileSync(archivePath).subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC)).toBe(
      true,
    );

    const inspected = await backupMgr.inspectBackup({ archivePath, password });
    expect(inspected.vaultId).toBe("vault_macos_origin_1");
    expect(inspected.hasInboxPrivateKeyPem).toBe(true);
    expect(inspected.hasInboxPublicKeyPem).toBe(true);
    expect(inspected.lastOrganizerEventSeq).toBe(77);

    let replayedAfterSeq: number | null = null;
    const restored = await backupMgr.restoreBackup({
      archivePath,
      password,
      dbPath: winDbPath,
      encryptionKeyHexOrBuffer: (await winStore.getSecret("vault_dek_v1"))!,
      confirmPointInTimeOverwrite: true,
      signedIn: true,
      onReplayPendingInbox: async (seq) => {
        replayedAfterSeq = seq;
      },
      onBumpWriterGeneration: async () => 4,
    });
    expect(restored.ok).toBe(true);
    expect(restored.hasInboxPrivateKeyPem).toBe(true);
    expect(restored.hasInboxPublicKeyPem).toBe(true);
    expect(restored.replayTriggered).toBe(true);
    expect(replayedAfterSeq).toBe(77);
    expect(restored.bumpedWriterGeneration).toBe(4);

    // Persist restored inbox keys into Windows DPAPI store & verify round-trip.
    const winVault = SqliteBrainStorage.open({
      dbPath: winDbPath,
      encryptionKeyHexOrBuffer: (await winStore.getSecret("vault_dek_v1"))!,
    });
    try {
      const restoredKeys = await winVault.getInboxKeyPair();
      expect(restoredKeys.privateKeyPem).toBe(seeded.privateKeyPem);
      expect(restoredKeys.publicKeyPem).toBe(seeded.publicKeyPem);
      await winStore.setSecret("vault_inbox_keys_v1", JSON.stringify(restoredKeys));
      const dpapiInboxJson = await winStore.getSecret("vault_inbox_keys_v1");
      const dpapiInboxKeys = JSON.parse(dpapiInboxJson!) as {
        privateKeyPem: string;
        publicKeyPem: string;
      };

      // Decrypt sealed PendingInbox item using Windows DPAPI-stored private key.
      const unsealed = unsealPendingInboxEnvelope(dpapiInboxKeys.privateKeyPem, sealedInbox);
      expect(JSON.parse(unsealed)).toEqual(JSON.parse(pendingPlaintext));

      // Verify binary attachment sha256 parity + platform-neutral filename sanitization.
      const att = await winVault.getEvidenceAttachment("att_cross_1");
      expect(att).not.toBeNull();
      expect(att!.sha256).toBe(seeded.attachmentSha256);
      expect(att!.data.equals(binaryPng)).toBe(true);
      const safeFileName = sanitizePlatformAttachmentFileName(att!.fileName);
      expect(safeFileName).toBe("hotel_folio_.png");
      expect(safeFileName).not.toMatch(/[<>:"/\\|?*]/);

      // Verify all memory history & checkpoints survived intact.
      expect((await winVault.episodes.list()).map((e) => e.id)).toEqual(["ep_cross_1"]);
      expect((await winVault.facts.list()).map((f) => f.id)).toEqual(["fact_kept_1"]);
      expect((await winVault.preferences.list()).map((p) => p.id)).toEqual(["pref_cross_1"]);
      expect((await winVault.routines.list()).map((r) => r.id)).toEqual(["routine_cross_1"]);
      const restoredSummaries = await winVault.summaries.list();
      expect(restoredSummaries.map((s) => s.id)).toContain("sum_cross_1");
      expect(restoredSummaries.every((s) => !s.content.includes("User lives in Boston"))).toBe(true);
      expect((await winVault.people.list()).map((p) => p.id)).toEqual(["person_jordan"]);
      expect((await winVault.relationships.list()).map((r) => r.id)).toEqual(["rel_jordan"]);

      const cp = await winVault.getProcessingCheckpoint("organizer", "pending_inbox");
      expect(cp?.lastProcessedSeq).toBe(77);
      expect(cp?.writerGeneration).toBe(3);

      // Verify tombstones and UserCorrectionPolicyChecker suppression are preserved.
      const tombstones = await winVault.tombstones.list();
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0]?.reason).toBe("incorrect");
      const policyChecker = new LocalUserCorrectionPolicyChecker(winVault.tombstones);
      const policyCheck = await policyChecker.checkClaim({
        claimText: "User lives in Boston",
        subjectId: "user",
      });
      expect(policyCheck.allowed).toBe(false);
      expect(policyCheck.matchedTombstoneIds).toContain(tombstones[0]!.id);
    } finally {
      winVault.close();
    }
  });

  it("Path B (Windows -> macOS): restores attachments, Windows-path sanitization, memory history, tombstones, checkpoints, and inbox private key into macOS Keychain vault", async () => {
    const winDir = makeTempDir("mnevie-src-win-");
    const macDir = makeTempDir("mnevie-dst-macos-");
    const backupDir = makeTempDir("mnevie-archive-win2mac-");

    const winStore = createPlatformSecretStore({
      secretsDir: path.join(winDir, "secrets"),
      platform: "win32",
      backend: createMockOsStorageBackend("DPAPI1"),
    });
    const macStore = createPlatformSecretStore({
      secretsDir: path.join(macDir, "secrets"),
      platform: "darwin",
      backend: createMockOsStorageBackend("KEYCH1"),
    });

    const winDekHex = crypto.randomBytes(32).toString("hex");
    const macDekHex = crypto.randomBytes(32).toString("hex");
    await winStore.setSecret("vault_dek_v1", winDekHex);
    await macStore.setSecret("vault_dek_v1", macDekHex);

    const winDbPath = path.join(winDir, "vault.sqlite");
    const macDbPath = path.join(macDir, "vault.sqlite");
    const archivePath = path.join(backupDir, "win-to-mac.mnevie-vault");
    const password = "windows-to-mac-passphrase-2026!";

    const binaryPdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n", "utf8"),
      crypto.randomBytes(512),
    ]);
    const seeded = await seedFullVaultState({
      dbPath: winDbPath,
      dekHex: winDekHex,
      vaultId: "vault_windows_origin_1",
      attachmentBytes: binaryPdf,
      attachmentFileName: "C:\\Users\\Jordan\\Documents\\gate:pass*1.pdf",
      attachmentMimeType: "application/pdf",
      pendingInboxSeq: 128,
      forgetReason: "no_longer_true",
      suppressedClaimText: "User works at OldCorp",
    });

    await winStore.setSecret(
      "vault_inbox_keys_v1",
      JSON.stringify({
        privateKeyPem: seeded.privateKeyPem,
        publicKeyPem: seeded.publicKeyPem,
      }),
    );

    const pendingPlaintext = JSON.stringify({
      kind: "ai_capture",
      note: "Follow up on Q1 architecture review",
      seq: 129,
    });
    const sealedInbox = sealPendingInboxEnvelope(seeded.publicKeyPem, pendingPlaintext);

    const backupMgr = new VaultBackupManager();
    const exported = await backupMgr.exportBackup({
      dbPath: winDbPath,
      encryptionKeyHexOrBuffer: (await winStore.getSecret("vault_dek_v1"))!,
      destPath: archivePath,
      password,
    });
    expect(exported.ok).toBe(true);
    expect(exported.hasInboxPrivateKeyPem).toBe(true);
    expect(exported.lastOrganizerEventSeq).toBe(128);

    let replayedAfterSeq: number | null = null;
    const restored = await backupMgr.restoreBackup({
      archivePath,
      password,
      dbPath: macDbPath,
      encryptionKeyHexOrBuffer: (await macStore.getSecret("vault_dek_v1"))!,
      confirmPointInTimeOverwrite: true,
      signedIn: true,
      onReplayPendingInbox: async (seq) => {
        replayedAfterSeq = seq;
      },
      onBumpWriterGeneration: async () => 6,
    });
    expect(restored.ok).toBe(true);
    expect(restored.hasInboxPrivateKeyPem).toBe(true);
    expect(restored.replayTriggered).toBe(true);
    expect(replayedAfterSeq).toBe(128);
    expect(restored.bumpedWriterGeneration).toBe(6);

    const macVault = SqliteBrainStorage.open({
      dbPath: macDbPath,
      encryptionKeyHexOrBuffer: (await macStore.getSecret("vault_dek_v1"))!,
    });
    try {
      const restoredKeys = await macVault.getInboxKeyPair();
      expect(restoredKeys.privateKeyPem).toBe(seeded.privateKeyPem);
      expect(restoredKeys.publicKeyPem).toBe(seeded.publicKeyPem);
      await macStore.setSecret("vault_inbox_keys_v1", JSON.stringify(restoredKeys));

      const unsealed = unsealPendingInboxEnvelope(restoredKeys.privateKeyPem!, sealedInbox);
      expect(JSON.parse(unsealed)).toEqual(JSON.parse(pendingPlaintext));

      const att = await macVault.getEvidenceAttachment("att_cross_1");
      expect(att).not.toBeNull();
      expect(att!.sha256).toBe(seeded.attachmentSha256);
      expect(att!.data.equals(binaryPdf)).toBe(true);
      const safeFileName = sanitizePlatformAttachmentFileName(att!.fileName);
      expect(safeFileName).toBe("gate_pass_1.pdf");
      expect(safeFileName).not.toContain("\\");
      expect(safeFileName).not.toContain(":");

      expect((await macVault.episodes.list()).map((e) => e.id)).toEqual(["ep_cross_1"]);
      expect((await macVault.facts.list()).map((f) => f.id)).toEqual(["fact_kept_1"]);
      expect((await macVault.preferences.list()).map((p) => p.id)).toEqual(["pref_cross_1"]);
      expect((await macVault.routines.list()).map((r) => r.id)).toEqual(["routine_cross_1"]);
      const restoredSummaries = await macVault.summaries.list();
      expect(restoredSummaries.map((s) => s.id)).toContain("sum_cross_1");
      expect(restoredSummaries.every((s) => !s.content.includes("User works at OldCorp"))).toBe(true);

      const cp = await macVault.getProcessingCheckpoint("organizer", "pending_inbox");
      expect(cp?.lastProcessedSeq).toBe(128);

      const tombstones = await macVault.tombstones.list();
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0]?.reason).toBe("no_longer_true");
      const policyChecker = new LocalUserCorrectionPolicyChecker(macVault.tombstones);
      const policyCheck = await policyChecker.checkClaim({
        claimText: "User works at OldCorp",
        subjectId: "user",
      });
      expect(policyCheck.allowed).toBe(false);
    } finally {
      macVault.close();
    }
  });
});
