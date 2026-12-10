import type Database from "better-sqlite3-multiple-ciphers";
import type { OpenExportResult } from "@mnevie/brain-ports";
import type { BrainStorageSqliteModule } from "./vault-backup-manager.js";

export interface BrainWorkerOpenExportParams {
  dbPath: string;
  encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
  vaultId: string;
  snapshotDir?: string;
  outputDir: string;
  includeAttachments?: boolean;
  now?: string;
  sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
}

export interface OpenExportV4Counts {
  knowledgeEntries: number;
  memoryOrganizerLinks: number;
  memoryRevisions: number;
  compactionCheckpoints: number;
}

export interface BrainWorkerOpenExportResult extends OpenExportResult {
  verifiedFileCount: number;
  v4Counts: OpenExportV4Counts;
}

function readSqliteTableCount(db: Database.Database, tableName: string): number {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  if (!exists) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`).get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt ?? 0);
}

export async function exportOpenVaultFromWorker(
  params: BrainWorkerOpenExportParams,
): Promise<BrainWorkerOpenExportResult> {
  const mod = await (params.sqliteLoader
    ? params.sqliteLoader()
    : import("@mnevie/brain-storage-sqlite"));

  const storage = mod.SqliteBrainStorage.open({
    dbPath: params.dbPath,
    encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
    vaultId: params.vaultId,
    snapshotDir: params.snapshotDir,
  });

  try {
    const result = mod.exportOpenVaultBundle(storage, {
      outputDir: params.outputDir,
      includeAttachments: params.includeAttachments,
      ...(params.now !== undefined ? { now: params.now } : {}),
    });
    const verification = mod.verifyOpenVaultBundle(params.outputDir);
    const rawCounts = result.manifest.counts as Record<string, unknown>;
    const v4Counts: OpenExportV4Counts = {
      knowledgeEntries:
        typeof rawCounts["knowledgeEntries"] === "number"
          ? rawCounts["knowledgeEntries"]
          : readSqliteTableCount(storage.db, "knowledge_entries"),
      memoryOrganizerLinks:
        typeof rawCounts["memoryOrganizerLinks"] === "number"
          ? rawCounts["memoryOrganizerLinks"]
          : readSqliteTableCount(storage.db, "memory_organizer_links"),
      memoryRevisions:
        typeof rawCounts["memoryRevisions"] === "number"
          ? rawCounts["memoryRevisions"]
          : readSqliteTableCount(storage.db, "memory_revisions"),
      compactionCheckpoints:
        typeof rawCounts["compactionCheckpoints"] === "number"
          ? rawCounts["compactionCheckpoints"]
          : readSqliteTableCount(storage.db, "compaction_checkpoints"),
    };
    return {
      ...result,
      verifiedFileCount: verification.verifiedFileCount,
      v4Counts,
    };
  } finally {
    storage.close();
  }
}
