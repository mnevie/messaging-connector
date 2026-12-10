import {
  LegacyCloudMigrationSnapshotSchema,
  RestoreVerificationProofSchema,
  type LegacyCloudMigrationSnapshotInput,
  type LegacyMigrationCounts,
  type RestoreVerificationProof,
} from "@mnevie/brain-ports";
import type { BrainStorageSqliteModule } from "./vault-backup-manager.js";

export interface BrainWorkerImportLegacySnapshotParams {
  dbPath: string;
  encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
  vaultId: string;
  deviceId: string;
  snapshotDir?: string;
  snapshot: LegacyCloudMigrationSnapshotInput;
  snapshotLabel?: string;
  verifiedAt?: string;
  now?: () => number;
  sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
}

export interface BrainWorkerImportLegacySnapshotResult {
  proof: RestoreVerificationProof;
  inboxKeyPair: {
    privateKeyPem: string | null;
    publicKeyPem: string | null;
  };
  preMigrationSnapshotCount: number;
}

export async function importAndVerifyLegacyCloudSnapshot(
  params: BrainWorkerImportLegacySnapshotParams,
): Promise<BrainWorkerImportLegacySnapshotResult> {
  const snapshot = LegacyCloudMigrationSnapshotSchema.parse(params.snapshot);
  const mod = await (params.sqliteLoader
    ? params.sqliteLoader()
    : import("@mnevie/brain-storage-sqlite"));

  const storage = mod.SqliteBrainStorage.open({
    dbPath: params.dbPath,
    encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
    vaultId: params.vaultId,
    snapshotDir: params.snapshotDir,
    now: params.now,
  });

  try {
    const rawProof = await storage.importLegacyCloudSnapshot(snapshot, {
      deviceId: params.deviceId,
      snapshotLabel: params.snapshotLabel ?? "pre-legacy-cloud-migration",
      ...(params.verifiedAt ? { verifiedAt: params.verifiedAt } : {}),
    });

    const proof = RestoreVerificationProofSchema.parse(rawProof);
    if (proof.migrationId !== snapshot.migrationId) {
      throw new Error(
        `Restore proof migrationId mismatch: expected ${snapshot.migrationId}, got ${proof.migrationId}`,
      );
    }
    if (proof.deviceId !== params.deviceId) {
      throw new Error(
        `Restore proof deviceId mismatch: expected ${params.deviceId}, got ${proof.deviceId}`,
      );
    }
    if (proof.snapshotSha256 !== snapshot.snapshotSha256) {
      throw new Error(
        `Restore proof snapshotSha256 mismatch: expected ${snapshot.snapshotSha256}, got ${proof.snapshotSha256}`,
      );
    }
    for (const key of Object.keys(snapshot.counts) as Array<keyof LegacyMigrationCounts>) {
      if (proof.restoredCounts[key] !== snapshot.counts[key]) {
        throw new Error(
          `Restore proof count mismatch for '${key}': expected ${snapshot.counts[key]}, got ${proof.restoredCounts[key]}`,
        );
      }
    }

    const inboxKeyPair = await storage.getInboxKeyPair();
    if (!inboxKeyPair.privateKeyPem || !inboxKeyPair.publicKeyPem) {
      throw new Error("Vault inbox keypair is missing after legacy snapshot import.");
    }
    const snapshots = await storage.listSnapshots();

    return {
      proof,
      inboxKeyPair,
      preMigrationSnapshotCount: snapshots.length,
    };
  } finally {
    storage.close();
  }
}
