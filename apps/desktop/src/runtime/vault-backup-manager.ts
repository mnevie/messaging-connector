import fs from "node:fs";
import path from "node:path";
import type { VaultArchiveDescriptor, VaultSnapshotDescriptor } from "@mnevie/brain-ports";

export type BrainStorageSqliteModule = typeof import("@mnevie/brain-storage-sqlite");

export interface VaultBackupInspection {
  archivePath: string;
  vaultId: string;
  schemaVersion: number;
  archiveFormatVersion: number;
  evidenceCount: number;
  includesInboxPrivateKey: boolean;
  hasInboxPrivateKeyPem: boolean;
  hasInboxPublicKeyPem: boolean;
  lastOrganizerEventSeq: number;
  createdAt: string;
  pointInTimeWarning: string;
}

export interface VaultBackupExportResult {
  ok: true;
  filePath: string;
  byteSize: number;
  descriptor: VaultArchiveDescriptor;
  hasInboxPrivateKeyPem: boolean;
  lastOrganizerEventSeq: number;
}

export interface VaultBackupRestoreResult {
  ok: true;
  descriptor: VaultArchiveDescriptor;
  hasInboxPrivateKeyPem: boolean;
  hasInboxPublicKeyPem: boolean;
  inboxPublicKeyPem: string | null;
  lastOrganizerEventSeq: number;
  replayTriggered: boolean;
  bumpedWriterGeneration: number | null;
  preRestoreSnapshotPath: string | null;
  /** Always true: restoring a .mnevie-vault archive affects local SQLite state only and never reverts Cloud authorityMode. */
  restoredLocalStateOnly: true;
}

export interface PreMigrationRunResult {
  ok: boolean;
  previousSchemaVersion: number;
  currentSchemaVersion: number;
  snapshotCreated: VaultSnapshotDescriptor | null;
  snapshotPath: string | null;
  prunedSnapshotCount: number;
  restoredFromSnapshot: boolean;
  errorMessage?: string;
}

export interface VaultBackupSqliteAdapter {
  schemaVersion: number;
  openStorage(
    options: import("@mnevie/brain-storage-sqlite").OpenEncryptedVaultOptions,
  ): Promise<VaultStorageAdapterHandle> | VaultStorageAdapterHandle;
  readArchiveFile(
    archivePath: string,
    password: string,
  ): import("@mnevie/brain-storage-sqlite").VaultArchiveBundle;
  restoreArchive(params: {
    password: string;
    archivePath: string;
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    snapshotDir?: string;
    now?: () => number;
  }): Promise<VaultStorageAdapterHandle>;
}

export interface VaultStorageAdapterHandle {
  getSchemaVersion(): Promise<number>;
  createPreMigrationSnapshot(label: string): Promise<VaultSnapshotDescriptor>;
  listSnapshots(): Promise<Array<VaultSnapshotDescriptor & { filePath: string }>>;
  getInboxKeyPair(): Promise<{ privateKeyPem: string | null; publicKeyPem: string | null }>;
  exportArchive(
    password: string,
    destPath: string,
  ): Promise<{ descriptor: VaultArchiveDescriptor; byteSize: number }>;
  exportArchiveDescriptor(): Promise<VaultArchiveDescriptor>;
  getProcessingCheckpoint(
    sourceAccountId: string,
    channelId: string,
  ): Promise<{ lastProcessedSeq: number } | null>;
  close(): void;
}

export interface VaultBackupManagerDeps {
  sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
  sqliteAdapter?: VaultBackupSqliteAdapter;
  maxRetainedSnapshots?: number;
  now?: () => number;
}

const DEFAULT_MAX_RETAINED_SNAPSHOTS = 3;

export async function loadBrainStorageSqlite(): Promise<BrainStorageSqliteModule> {
  return await import("@mnevie/brain-storage-sqlite");
}

function buildPointInTimeWarning(createdAtIso: string, evidenceCount: number): string {
  return (
    `Point-in-time restore warning: This .mnevie-vault archive was created at ${createdAtIso} ` +
    `(${evidenceCount} evidence items). Restoring replaces the current local Vault on this Mac. ` +
    `Messages captured after ${createdAtIso} that have aged past the 30-day Pending Inbox window ` +
    `cannot be recovered from the cloud and must be re-synced from local messaging connectors.`
  );
}

function removeWalAndShm(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  }
}

export function restoreEncryptedSnapshotFile(params: {
  snapshotPath: string;
  dbPath: string;
}): void {
  if (!fs.existsSync(params.snapshotPath)) {
    throw new Error(`Pre-migration snapshot missing at ${params.snapshotPath}`);
  }
  fs.mkdirSync(path.dirname(params.dbPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${params.dbPath}.restore-tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(params.snapshotPath, tmpPath);
    fs.chmodSync(tmpPath, 0o600);
    removeWalAndShm(params.dbPath);
    fs.renameSync(tmpPath, params.dbPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function enforceSnapshotRetention(params: {
  snapshotDir: string;
  maxRetained: number;
  protectedFilePath?: string | null;
}): number {
  const maxRetained = Math.max(1, params.maxRetained);
  if (!fs.existsSync(params.snapshotDir)) {
    return 0;
  }
  const entries = fs
    .readdirSync(params.snapshotDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".sqlite"))
    .map((e) => {
      const fullPath = path.join(params.snapshotDir, e.name);
      const stat = fs.statSync(fullPath);
      return { fullPath, mtimeMs: stat.mtimeMs, name: e.name };
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  const excessTarget = Math.max(0, entries.length - maxRetained);
  let pruned = 0;
  for (const entry of entries) {
    if (pruned >= excessTarget) {
      break;
    }
    if (params.protectedFilePath && entry.fullPath === params.protectedFilePath) {
      continue;
    }
    fs.rmSync(entry.fullPath, { force: true });
    pruned += 1;
  }
  return pruned;
}

/**
 * Pure-TS module surface for automatic pre-migration encrypted SQLite snapshots
 * and password-only cross-platform `.mnevie-vault` backup/restore.
 *
 * `@mnevie/brain-storage-sqlite` (and `better-sqlite3-multiple-ciphers`) is loaded
 * strictly via lazy dynamic `import()` inside async SQLite operations so Windows
 * pure-TS tests never touch native SQLite addons.
 */
export class VaultBackupManager {
  private readonly loadSqlite: () => Promise<BrainStorageSqliteModule>;
  private readonly sqliteAdapterOverride?: VaultBackupSqliteAdapter;
  private readonly maxRetainedSnapshots: number;
  private readonly now: () => number;

  constructor(deps: VaultBackupManagerDeps = {}) {
    this.loadSqlite = deps.sqliteLoader ?? loadBrainStorageSqlite;
    this.sqliteAdapterOverride = deps.sqliteAdapter;
    this.maxRetainedSnapshots = deps.maxRetainedSnapshots ?? DEFAULT_MAX_RETAINED_SNAPSHOTS;
    this.now = deps.now ?? (() => Date.now());
  }

  private async getAdapter(): Promise<VaultBackupSqliteAdapter> {
    if (this.sqliteAdapterOverride) {
      return this.sqliteAdapterOverride;
    }
    const mod = await this.loadSqlite();
    return {
      schemaVersion: mod.SCHEMA_VERSION,
      openStorage: (opts) => mod.SqliteBrainStorage.open(opts),
      readArchiveFile: (archivePath, password) => mod.readVaultArchiveFile(archivePath, password),
      restoreArchive: (params) => mod.SqliteBrainStorage.restoreArchive(params),
    };
  }

  /**
   * Creates an automatic ChaCha20-encrypted pre-migration snapshot before any forward
   * schema migration runs, enforces bounded snapshot retention, and restores the
   * pre-migration snapshot cleanly if migration fails.
   */
  async openWithPreMigrationSnapshot(params: {
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    vaultId?: string;
    snapshotDir?: string;
    targetSchemaVersion: number;
    migrations?: readonly import("@mnevie/brain-storage-sqlite").VaultSchemaMigration[];
  }): Promise<PreMigrationRunResult> {
    const adapter = await this.getAdapter();
    const resolvedSnapshotDir =
      params.snapshotDir ?? path.join(path.dirname(params.dbPath), "snapshots");

    const beforeSnapshotFiles = new Set(
      fs.existsSync(resolvedSnapshotDir)
        ? fs.readdirSync(resolvedSnapshotDir).filter((f) => f.endsWith(".sqlite"))
        : [],
    );

    const findNewSnapshotFile = (): string | null => {
      if (!fs.existsSync(resolvedSnapshotDir)) {
        return null;
      }
      const created = fs
        .readdirSync(resolvedSnapshotDir)
        .filter((f) => f.endsWith(".sqlite") && !beforeSnapshotFiles.has(f))
        .map((f) => {
          const full = path.join(resolvedSnapshotDir, f);
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      return created[0]?.full ?? null;
    };

    try {
      const storage = await adapter.openStorage({
        dbPath: params.dbPath,
        encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
        vaultId: params.vaultId,
        snapshotDir: resolvedSnapshotDir,
        targetSchemaVersion: params.targetSchemaVersion,
        migrations: params.migrations,
        now: this.now,
      });

      let currentSchemaVersion = params.targetSchemaVersion;
      let snapshotCreated: VaultSnapshotDescriptor | null = null;
      let snapshotPath: string | null = null;
      try {
        currentSchemaVersion = await storage.getSchemaVersion();
        const snapshots = await storage.listSnapshots();
        const newSnapPath = findNewSnapshotFile();
        if (newSnapPath) {
          snapshotPath = newSnapPath;
          snapshotCreated = snapshots.find((s) => s.filePath === newSnapPath) ?? snapshots.at(-1) ?? null;
        }
      } finally {
        storage.close();
      }

      const prunedSnapshotCount = enforceSnapshotRetention({
        snapshotDir: resolvedSnapshotDir,
        maxRetained: this.maxRetainedSnapshots,
        protectedFilePath: snapshotPath,
      });

      const previousSchemaVersion = snapshotCreated?.schemaVersion ?? currentSchemaVersion;
      return {
        ok: true,
        previousSchemaVersion,
        currentSchemaVersion,
        snapshotCreated,
        snapshotPath,
        prunedSnapshotCount,
        restoredFromSnapshot: false,
      };
    } catch (err) {
      const preSnapshotPath = findNewSnapshotFile();
      let restored = false;
      if (preSnapshotPath && fs.existsSync(preSnapshotPath)) {
        restoreEncryptedSnapshotFile({
          snapshotPath: preSnapshotPath,
          dbPath: params.dbPath,
        });
        restored = true;
      }
      return {
        ok: false,
        previousSchemaVersion: adapter.schemaVersion,
        currentSchemaVersion: adapter.schemaVersion,
        snapshotCreated: null,
        snapshotPath: preSnapshotPath,
        prunedSnapshotCount: 0,
        restoredFromSnapshot: restored,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async exportBackup(params: {
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    destPath: string;
    password: string;
    vaultId?: string;
    snapshotDir?: string;
  }): Promise<VaultBackupExportResult> {
    if (!params.password || params.password.length === 0) {
      throw new Error("Backup password must be non-empty.");
    }
    const adapter = await this.getAdapter();
    const storage = await adapter.openStorage({
      dbPath: params.dbPath,
      encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
      vaultId: params.vaultId,
      snapshotDir: params.snapshotDir,
      now: this.now,
    });
    try {
      const keys = await storage.getInboxKeyPair();
      const { descriptor, byteSize } = await storage.exportArchive(params.password, params.destPath);
      const cp = await storage.getProcessingCheckpoint("organizer", "pending_inbox");
      return {
        ok: true,
        filePath: params.destPath,
        byteSize,
        descriptor,
        hasInboxPrivateKeyPem: Boolean(keys.privateKeyPem),
        lastOrganizerEventSeq: cp?.lastProcessedSeq ?? 0,
      };
    } finally {
      storage.close();
    }
  }

  async inspectBackup(params: {
    archivePath: string;
    password: string;
  }): Promise<VaultBackupInspection> {
    if (!params.password || params.password.length === 0) {
      throw new Error("Backup password must be non-empty.");
    }
    const adapter = await this.getAdapter();
    const bundle = adapter.readArchiveFile(params.archivePath, params.password);
    const organizerCp = bundle.processingCheckpoints.find(
      (cp) => cp.sourceAccountId === "organizer" && cp.channelId === "pending_inbox",
    );
    return {
      archivePath: params.archivePath,
      vaultId: bundle.descriptor.vaultId,
      schemaVersion: bundle.descriptor.schemaVersion,
      archiveFormatVersion: bundle.descriptor.archiveFormatVersion,
      evidenceCount: bundle.descriptor.evidenceCount,
      includesInboxPrivateKey: bundle.descriptor.includesInboxPrivateKey,
      hasInboxPrivateKeyPem: Boolean(bundle.vaultMeta.inboxPrivateKeyPem),
      hasInboxPublicKeyPem: Boolean(bundle.vaultMeta.inboxPublicKeyPem),
      lastOrganizerEventSeq: organizerCp?.lastProcessedSeq ?? 0,
      createdAt: bundle.descriptor.createdAt,
      pointInTimeWarning: buildPointInTimeWarning(
        bundle.descriptor.createdAt,
        bundle.descriptor.evidenceCount,
      ),
    };
  }

  async restoreBackup(params: {
    archivePath: string;
    password: string;
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    snapshotDir?: string;
    confirmPointInTimeOverwrite: boolean;
    signedIn?: boolean;
    onReplayPendingInbox?: (afterSeq: number) => Promise<void> | void;
    onBumpWriterGeneration?: (vaultId: string) => Promise<number> | number;
  }): Promise<VaultBackupRestoreResult> {
    if (!params.password || params.password.length === 0) {
      throw new Error("Restore password must be non-empty.");
    }
    if (!params.confirmPointInTimeOverwrite) {
      throw new Error(
        "Point-in-time restore requires explicit confirmPointInTimeOverwrite=true.",
      );
    }

    const adapter = await this.getAdapter();
    const resolvedSnapshotDir =
      params.snapshotDir ?? path.join(path.dirname(params.dbPath), "snapshots");

    // Take an encrypted safety snapshot of any existing vault before overwriting.
    let preRestoreSnapshotPath: string | null = null;
    if (fs.existsSync(params.dbPath)) {
      try {
        const existing = await adapter.openStorage({
          dbPath: params.dbPath,
          encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
          snapshotDir: resolvedSnapshotDir,
          now: this.now,
        });
        try {
          const snap = await existing.createPreMigrationSnapshot("pre-archive-restore");
          const listed = await existing.listSnapshots();
          preRestoreSnapshotPath =
            listed.find((s) => s.snapshotId === snap.snapshotId)?.filePath ?? null;
        } finally {
          existing.close();
        }
      } catch {
        // Existing DB might be missing/corrupted/different-key during recovery restore on a new Mac.
      }
    }

    const restored = await adapter.restoreArchive({
      password: params.password,
      archivePath: params.archivePath,
      dbPath: params.dbPath,
      encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
      snapshotDir: resolvedSnapshotDir,
      now: this.now,
    });

    try {
      const descriptor = await restored.exportArchiveDescriptor();
      const keys = await restored.getInboxKeyPair();
      const organizerCp = await restored.getProcessingCheckpoint("organizer", "pending_inbox");
      const lastOrganizerEventSeq = organizerCp?.lastProcessedSeq ?? 0;

      let replayTriggered = false;
      let bumpedWriterGeneration: number | null = null;

      if (params.signedIn) {
        if (params.onBumpWriterGeneration) {
          bumpedWriterGeneration = await params.onBumpWriterGeneration(descriptor.vaultId);
        }
        if (params.onReplayPendingInbox) {
          await params.onReplayPendingInbox(lastOrganizerEventSeq);
          replayTriggered = true;
        }
      }

      enforceSnapshotRetention({
        snapshotDir: resolvedSnapshotDir,
        maxRetained: this.maxRetainedSnapshots,
        protectedFilePath: preRestoreSnapshotPath,
      });

      return {
        ok: true,
        descriptor,
        hasInboxPrivateKeyPem: Boolean(keys.privateKeyPem),
        hasInboxPublicKeyPem: Boolean(keys.publicKeyPem),
        inboxPublicKeyPem: keys.publicKeyPem,
        lastOrganizerEventSeq,
        replayTriggered,
        bumpedWriterGeneration,
        preRestoreSnapshotPath,
        restoredLocalStateOnly: true,
      };
    } finally {
      restored.close();
    }
  }
}
