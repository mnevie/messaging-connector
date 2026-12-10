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

export interface BrainWorkerOpenExportResult extends OpenExportResult {
  verifiedFileCount: number;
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
    return {
      ...result,
      verifiedFileCount: verification.verifiedFileCount,
    };
  } finally {
    storage.close();
  }
}
