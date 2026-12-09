import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARCHIVE_MAGIC,
  SqliteBrainStorage,
} from "@mnevie/brain-storage-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { createBrainWorkerController } from "./brain-worker.js";
import { VaultBackupManager } from "./vault-backup-manager.js";

function sealPendingInboxEnvelope(publicKeyPem: string, plaintext: string): {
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
  const wrappedDek = crypto.publicEncrypt(
    { key: publicKeyPem, oaepHash: "sha256" },
    dek,
  );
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

describe("VaultBackupManager & BrainWorker encrypted SQLite integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-vault-sqlite-int-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("restores .mnevie-vault onto a brand-new Mac and unlocks pending encrypted inbox payloads using restored inbox_private_key_pem", async () => {
    const oldMacDir = makeTempDir("mnevie-old-mac-");
    const newMacDir = makeTempDir("mnevie-new-mac-");
    const backupDir = makeTempDir("mnevie-backup-");

    const oldMacDek = crypto.randomBytes(32);
    const newMacDek = crypto.randomBytes(32); // Completely different local Vault DEK on new Mac!
    const oldDbPath = path.join(oldMacDir, "vault.sqlite");
    const newDbPath = path.join(newMacDir, "vault.sqlite");
    const archivePath = path.join(backupDir, "portable-backup.mnevie-vault");
    const backupPassword = "correct-horse-battery-staple-99";

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    // 1. Seed Old Mac ChaCha20 SQLite Vault with inbox keypair, evidence, and pending_inbox checkpoint.
    const oldVault = SqliteBrainStorage.open({
      dbPath: oldDbPath,
      encryptionKeyHexOrBuffer: oldMacDek,
      vaultId: "vault_old_mac_1",
    });
    await oldVault.setInboxKeyPair({
      privateKeyPem: privateKey,
      publicKeyPem: publicKey,
    });
    await oldVault.advanceProcessingCheckpoint({
      sourceAccountId: "organizer",
      channelId: "pending_inbox",
      lastProcessedSeq: 42,
      lastProcessedEventId: "inbox_item_42",
      writerGeneration: 4,
    });
    await oldVault.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_wa",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_wa_10",
      events: [
        {
          sourceEventId: "wa_msg_1",
          kind: "message.created",
          occurredAt: "2026-12-08T11:00:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Alex" },
          direction: "inbound",
          sender: {
            externalId: "+15550000111",
            displayName: "Alex",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550000111" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Lunch at noon tomorrow?",
          },
        },
      ],
    });
    oldVault.close();

    // 2. Cloud Pending Inbox seals an offline item to Old Mac's inboxPublicKeyPem.
    const pendingPayloadPlaintext = JSON.stringify({
      kind: "ai_capture",
      note: "Remember flight confirmation UA-402 departs 08:15",
      organizerEventSeq: 43,
    });
    const sealedEnvelope = sealPendingInboxEnvelope(publicKey, pendingPayloadPlaintext);

    // 3. Export password-only .mnevie-vault archive (no OS keychain or login needed).
    const backupMgr = new VaultBackupManager();
    const exported = await backupMgr.exportBackup({
      dbPath: oldDbPath,
      encryptionKeyHexOrBuffer: oldMacDek,
      destPath: archivePath,
      password: backupPassword,
    });
    expect(exported.ok).toBe(true);
    expect(exported.hasInboxPrivateKeyPem).toBe(true);
    expect(exported.lastOrganizerEventSeq).toBe(42);

    const rawArchiveBytes = fs.readFileSync(archivePath);
    expect(rawArchiveBytes.subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC)).toBe(true);
    expect(rawArchiveBytes.toString("utf8")).not.toContain("Lunch at noon tomorrow?");

    // 4. Inspect on brand-new Mac before restoring.
    const inspected = await backupMgr.inspectBackup({
      archivePath,
      password: backupPassword,
    });
    expect(inspected.vaultId).toBe("vault_old_mac_1");
    expect(inspected.hasInboxPrivateKeyPem).toBe(true);
    expect(inspected.lastOrganizerEventSeq).toBe(42);
    expect(inspected.pointInTimeWarning).toContain("Point-in-time restore warning");

    // 5. Restore onto New Mac with New Mac's own local DEK, triggering replay & writerGeneration bump.
    let replayedAfterSeq: number | null = null;
    const restored = await backupMgr.restoreBackup({
      archivePath,
      password: backupPassword,
      dbPath: newDbPath,
      encryptionKeyHexOrBuffer: newMacDek,
      confirmPointInTimeOverwrite: true,
      signedIn: true,
      onReplayPendingInbox: async (seq) => {
        replayedAfterSeq = seq;
      },
      onBumpWriterGeneration: async () => 5,
    });
    expect(restored.ok).toBe(true);
    expect(restored.hasInboxPrivateKeyPem).toBe(true);
    expect(restored.replayTriggered).toBe(true);
    expect(replayedAfterSeq).toBe(42);
    expect(restored.bumpedWriterGeneration).toBe(5);

    // 6. Open New Mac Vault and verify restored inbox_private_key_pem decrypts pending encrypted inbox payload!
    const newVault = SqliteBrainStorage.open({
      dbPath: newDbPath,
      encryptionKeyHexOrBuffer: newMacDek,
    });
    try {
      const restoredKeys = await newVault.getInboxKeyPair();
      expect(restoredKeys.privateKeyPem).toBe(privateKey);
      expect(restoredKeys.publicKeyPem).toBe(publicKey);
      expect(newVault.getEvidenceCount()).toBe(1);

      const decryptedPending = unsealPendingInboxEnvelope(
        restoredKeys.privateKeyPem!,
        sealedEnvelope,
      );
      expect(JSON.parse(decryptedPending)).toEqual({
        kind: "ai_capture",
        note: "Remember flight confirmation UA-402 departs 08:15",
        organizerEventSeq: 43,
      });
    } finally {
      newVault.close();
    }
  });

  it("creates real ChaCha20 pre-migration snapshots and rolls back cleanly on failed migration", async () => {
    const dir = makeTempDir("mnevie-premig-sqlite-");
    const dbPath = path.join(dir, "vault.sqlite");
    const snapDir = path.join(dir, "snapshots");
    const dek = crypto.randomBytes(32);
    const mgr = new VaultBackupManager({ maxRetainedSnapshots: 2 });

    // Seed v1 vault
    const initial = await mgr.openWithPreMigrationSnapshot({
      dbPath,
      encryptionKeyHexOrBuffer: dek,
      vaultId: "vault_premig_1",
      snapshotDir: snapDir,
      targetSchemaVersion: 1,
    });
    expect(initial.ok).toBe(true);
    expect(initial.currentSchemaVersion).toBe(1);

    // Forward migration v1 -> v2 succeeds and writes snapshot
    const v2 = await mgr.openWithPreMigrationSnapshot({
      dbPath,
      encryptionKeyHexOrBuffer: dek,
      snapshotDir: snapDir,
      targetSchemaVersion: 2,
      migrations: [
        {
          toVersion: 2,
          description: "Add test_table_v2",
          up: (db) => {
            db.exec("CREATE TABLE test_table_v2 (id TEXT PRIMARY KEY)");
          },
        },
      ],
    });
    expect(v2.ok).toBe(true);
    expect(v2.previousSchemaVersion).toBe(1);
    expect(v2.currentSchemaVersion).toBe(2);
    expect(v2.snapshotCreated).not.toBeNull();
    expect(fs.existsSync(v2.snapshotPath!)).toBe(true);

    // Failed forward migration v2 -> v3 restores v2 pre-migration snapshot intact
    const failedV3 = await mgr.openWithPreMigrationSnapshot({
      dbPath,
      encryptionKeyHexOrBuffer: dek,
      snapshotDir: snapDir,
      targetSchemaVersion: 3,
      migrations: [
        {
          toVersion: 3,
          description: "Failing v3 migration",
          up: (db) => {
            db.exec("CREATE TABLE should_roll_back (id TEXT PRIMARY KEY)");
            throw new Error("simulated_migration_crash");
          },
        },
      ],
    });
    expect(failedV3.ok).toBe(false);
    expect(failedV3.restoredFromSnapshot).toBe(true);

    const verified = SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: dek,
      targetSchemaVersion: 2,
    });
    try {
      expect(await verified.getSchemaVersion()).toBe(2);
      const hasV2 = verified.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='test_table_v2'")
        .get();
      const hasV3 = verified.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='should_roll_back'")
        .get();
      expect(Boolean(hasV2)).toBe(true);
      expect(Boolean(hasV3)).toBe(false);
    } finally {
      verified.close();
    }
  });

  it("supports end-to-end BrainWorkerHost IPC lifecycle (SQLite init, binding collision, backup/restore, device switch, sign-out)", async () => {
    const vaultDir = makeTempDir("mnevie-bw-vault-");
    const backupDir = makeTempDir("mnevie-bw-backup-");
    const archivePath = path.join(backupDir, "bw-backup.mnevie-vault");

    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort);
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      const stats = await host.init({
        deviceId: "mac-1",
        vaultDir,
        useSqliteVault: true,
      });
      expect(stats.hasVaultDek).toBe(true);
      expect("vaultDek" in stats).toBe(false);
      expect(stats.lifecycle?.hasInboxKeypair).toBe(true);

      // Export & inspect backup through BrainWorkerHost IPC
      const exp = await host.exportVaultBackup({
        destPath: archivePath,
        password: "ipc-backup-password",
      });
      expect(exp.result.ok).toBe(true);
      expect(exp.result.hasInboxPrivateKeyPem).toBe(true);

      const inspected = await host.inspectVaultBackup({
        archivePath,
        password: "ipc-backup-password",
      });
      expect(inspected.vaultId).toBe(stats.vaultId);

      // Sign in as Alice -> bind 1:1
      const bindAlice = await host.evaluateSignInBinding({
        userId: "alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: null,
      });
      expect(bindAlice.evaluation.status).toBe("bound");

      // Sign out cleanly keeping encrypted vault
      const signOutRes = await host.executeSignOut({
        localVaultDisposition: "lock_and_keep",
      });
      expect(signOutRes.result.cloudAccountDeleted).toBe(false);
      expect(signOutRes.lifecycle.vaultLocked).toBe(true);

      // Bob tries to sign in -> Case C collision detected, vault remains locked
      const bindBob = await host.evaluateSignInBinding({
        userId: "bob",
        userLabel: "bob@example.test",
        cloudActiveVaultId: null,
      });
      expect(bindBob.evaluation.status).toBe("collision");
      expect(bindBob.lifecycle.pendingCollision?.collisionKind).toBe("bound_to_different_account");

      // Resolve by archiving Alice's profile & starting fresh Vault for Bob
      const resolved = await host.resolveVaultCollision("archive_and_create_new");
      expect(resolved.result.resolved).toBe(true);
      expect(resolved.lifecycle.boundUserId).toBe("bob");
      expect(resolved.lifecycle.archivedProfilesCount).toBe(1);

      // Evaluate & confirm second-device switch
      const evalSwitch = await host.evaluateDeviceSwitch({
        leaseStatus: "superseded_other",
        cloudActiveVaultId: resolved.lifecycle.vaultId,
        cloudWriterGeneration: 7,
        currentHolderDeviceLabel: "Mac mini",
        strandedOfflineEvidenceCount: 3,
      });
      expect(evalSwitch.lifecycle.deviceSwitch.readOnlyMode).toBe(true);

      const confirmedSwitch = await host.confirmDeviceSwitch(true);
      expect(confirmedSwitch.result.switched).toBe(true);
      expect(confirmedSwitch.lifecycle.deviceSwitch.readOnlyMode).toBe(false);
      expect(confirmedSwitch.lifecycle.writerGeneration).toBeGreaterThanOrEqual(8);

      // Restore backup onto Bob's session
      const restored = await host.restoreVaultBackup({
        archivePath,
        password: "ipc-backup-password",
        confirmPointInTimeOverwrite: true,
      });
      expect(restored.result.ok).toBe(true);
      expect(restored.result.hasInboxPrivateKeyPem).toBe(true);
      expect(restored.lifecycle.vaultId).toBe(stats.vaultId);

      // Account deletion fails closed when no real cloud deletion handler is attached
      await expect(
        host.executeAccountDeletion({
          confirmAccountDeletion: true,
          confirmationPhrase: "DELETE",
        }),
      ).rejects.toThrow(/cloud_account_deletion_unavailable/);
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("wipes SecretStore DEK, SQLite files, and archived-vaults only when real deleteCloudAccount succeeds", async () => {
    const vaultDir = makeTempDir("mnevie-del-vault-");
    let cloudDeleted = false;
    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      deleteCloudAccount: async () => {
        cloudDeleted = true;
      },
    });
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({ deviceId: "mac-del", vaultDir, useSqliteVault: true });
      await host.evaluateSignInBinding({
        userId: "alice",
        cloudActiveVaultId: null,
      });
      await host.evaluateSignInBinding({
        userId: "bob",
        cloudActiveVaultId: null,
      });
      await host.resolveVaultCollision("archive_and_create_new");

      expect(fs.existsSync(path.join(vaultDir, "vault.sqlite"))).toBe(true);
      expect(fs.existsSync(path.join(vaultDir, "archived-vaults"))).toBe(true);

      const delRes = await host.executeAccountDeletion({
        confirmAccountDeletion: true,
        confirmationPhrase: "DELETE",
      });
      expect(cloudDeleted).toBe(true);
      expect(delRes.result.cloudAccountDeleted).toBe(true);
      expect(delRes.result.secretKeysCleared).toBe(true);
      expect(delRes.lifecycle.hasVaultDek).toBe(false);
      expect(delRes.lifecycle.archivedProfilesCount).toBe(0);
      expect(fs.existsSync(path.join(vaultDir, "vault.sqlite"))).toBe(false);
      expect(fs.existsSync(path.join(vaultDir, "archived-vaults"))).toBe(false);
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });
});
