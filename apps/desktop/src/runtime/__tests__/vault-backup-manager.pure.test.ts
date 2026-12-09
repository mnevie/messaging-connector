import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enforceSnapshotRetention,
  restoreEncryptedSnapshotFile,
  VaultBackupManager,
  type VaultBackupSqliteAdapter,
} from "../vault-backup-manager.js";

describe("VaultBackupManager (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-backup-pure-"));
    tempDirs.push(dir);
    return dir;
  }

  it("enforces bounded snapshot retention and restores snapshot files atomically removing stale WAL/SHM", () => {
    const dir = makeTempDir();
    const snapDir = path.join(dir, "snapshots");
    fs.mkdirSync(snapDir, { recursive: true });

    const files = ["snap_1.sqlite", "snap_2.sqlite", "snap_3.sqlite", "snap_4.sqlite", "snap_5.sqlite"];
    files.forEach((f, idx) => {
      const p = path.join(snapDir, f);
      fs.writeFileSync(p, `snapshot-${idx}`, "utf8");
      const ts = new Date(1_700_000_000_000 + idx * 1000);
      fs.utimesSync(p, ts, ts);
    });

    const pruned = enforceSnapshotRetention({ snapshotDir: snapDir, maxRetained: 3 });
    expect(pruned).toBe(2);
    expect(fs.readdirSync(snapDir).sort()).toEqual(["snap_3.sqlite", "snap_4.sqlite", "snap_5.sqlite"]);

    const dbPath = path.join(dir, "vault.sqlite");
    fs.writeFileSync(dbPath, "corrupted-post-migration-db", "utf8");
    fs.writeFileSync(`${dbPath}-wal`, "stale-wal", "utf8");
    fs.writeFileSync(`${dbPath}-shm`, "stale-shm", "utf8");

    restoreEncryptedSnapshotFile({
      snapshotPath: path.join(snapDir, "snap_5.sqlite"),
      dbPath,
    });
    expect(fs.readFileSync(dbPath, "utf8")).toBe("snapshot-4");
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it("creates pre-migration snapshot before forward migration and restores it if migration fails (mocked SQLite)", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "vault.sqlite");
    const snapDir = path.join(dir, "snapshots");
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(dbPath, "v1-encrypted-bytes", "utf8");
    const snapPath = path.join(snapDir, "snap_v1.sqlite");

    let openCount = 0;
    const fakeAdapter = {
      schemaVersion: 1,
      openStorage: (opts: { targetSchemaVersion?: number }) => {
        openCount += 1;
        if (opts.targetSchemaVersion === 2) {
          fs.copyFileSync(dbPath, snapPath);
          fs.writeFileSync(dbPath, "partially-corrupted-v2-bytes", "utf8");
          throw new Error("migration_v2_failed");
        }
        return {
          getSchemaVersion: async () => 1,
          createPreMigrationSnapshot: async () => {
            throw new Error("unused");
          },
          listSnapshots: async () => [],
          getInboxKeyPair: async () => ({ privateKeyPem: null, publicKeyPem: null }),
          exportArchive: async () => {
            throw new Error("unused");
          },
          exportArchiveDescriptor: async () => {
            throw new Error("unused");
          },
          getProcessingCheckpoint: async () => null,
          close: () => {},
        };
      },
      readArchiveFile: () => {
        throw new Error("unused");
      },
      restoreArchive: async () => {
        throw new Error("unused");
      },
    } as unknown as VaultBackupSqliteAdapter;

    const mgr = new VaultBackupManager({
      sqliteAdapter: fakeAdapter,
    });

    const result = await mgr.openWithPreMigrationSnapshot({
      dbPath,
      encryptionKeyHexOrBuffer: "00".repeat(32),
      snapshotDir: snapDir,
      targetSchemaVersion: 2,
    });

    expect(openCount).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.restoredFromSnapshot).toBe(true);
    expect(result.errorMessage).toContain("migration_v2_failed");
    expect(fs.readFileSync(dbPath, "utf8")).toBe("v1-encrypted-bytes");
  });

  it("inspects backup with point-in-time warning, enforces overwrite confirmation, and triggers inbox replay + writerGeneration bump on restore", async () => {
    const dir = makeTempDir();
    const archivePath = path.join(dir, "backup.mnevie-vault");
    const dbPath = path.join(dir, "vault.sqlite");

    const fakeAdapter = {
      schemaVersion: 1,
      openStorage: () => {
        throw new Error("unused");
      },
      readArchiveFile: () => ({
        descriptor: {
          archiveFormatVersion: 1,
          schemaVersion: 1,
          vaultId: "vault_restored_1",
          cipher: "chacha20",
          includesInboxPrivateKey: true,
          evidenceCount: 25,
          createdAt: "2026-12-08T10:00:00.000Z",
        },
        vaultMeta: {
          queueMode: "active",
          nextIngestionSeq: 25,
          inboxPrivateKeyPem: "mock-priv",
          inboxPublicKeyPem: "mock-pub",
          createdAt: "2026-12-08T09:00:00.000Z",
          updatedAt: "2026-12-08T10:00:00.000Z",
        },
        processingCheckpoints: [
          {
            sourceAccountId: "organizer",
            channelId: "pending_inbox",
            lastProcessedSeq: 88,
            writerGeneration: 3,
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
        ],
      }),
      restoreArchive: async () => ({
        getSchemaVersion: async () => 1,
        createPreMigrationSnapshot: async () => {
          throw new Error("unused");
        },
        listSnapshots: async () => [],
        exportArchive: async () => {
          throw new Error("unused");
        },
        exportArchiveDescriptor: async () => ({
          archiveFormatVersion: 1,
          schemaVersion: 1,
          vaultId: "vault_restored_1",
          cipher: "chacha20",
          includesInboxPrivateKey: true as const,
          evidenceCount: 25,
          createdAt: "2026-12-08T10:00:00.000Z",
        }),
        getInboxKeyPair: async () => ({
          privateKeyPem: "mock-priv",
          publicKeyPem: "mock-pub",
        }),
        getProcessingCheckpoint: async () => ({
          lastProcessedSeq: 88,
        }),
        close: () => {},
      }),
    } as unknown as VaultBackupSqliteAdapter;

    const mgr = new VaultBackupManager({ sqliteAdapter: fakeAdapter });

    const inspection = await mgr.inspectBackup({ archivePath, password: "pw" });
    expect(inspection.vaultId).toBe("vault_restored_1");
    expect(inspection.hasInboxPrivateKeyPem).toBe(true);
    expect(inspection.lastOrganizerEventSeq).toBe(88);
    expect(inspection.pointInTimeWarning).toContain("Point-in-time restore warning");
    expect(inspection.pointInTimeWarning).toContain("30-day Pending Inbox");

    await expect(
      mgr.restoreBackup({
        archivePath,
        password: "pw",
        dbPath,
        encryptionKeyHexOrBuffer: "11".repeat(32),
        confirmPointInTimeOverwrite: false,
      }),
    ).rejects.toThrow(/confirmPointInTimeOverwrite=true/);

    const replaySpy = vi.fn();
    const bumpSpy = vi.fn().mockResolvedValue(9);

    const restored = await mgr.restoreBackup({
      archivePath,
      password: "pw",
      dbPath,
      encryptionKeyHexOrBuffer: "11".repeat(32),
      confirmPointInTimeOverwrite: true,
      signedIn: true,
      onReplayPendingInbox: replaySpy,
      onBumpWriterGeneration: bumpSpy,
    });

    expect(restored.ok).toBe(true);
    expect(restored.hasInboxPrivateKeyPem).toBe(true);
    expect(restored.replayTriggered).toBe(true);
    expect(restored.bumpedWriterGeneration).toBe(9);
    expect(replaySpy).toHaveBeenCalledWith(88);
    expect(bumpSpy).toHaveBeenCalledWith("vault_restored_1");
  });
});
