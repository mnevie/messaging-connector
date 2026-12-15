import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SecretStore } from "@mnevie/connector-kit/platform";
import {
  createKeyProviderSecretStore,
  type KeyProvider,
} from "../runtime/key-providers.js";
import { probeFreeDiskBytes } from "../runtime/system-resource-monitor.js";
import { AuditLog } from "./audit-log.js";
import {
  ProfileStore,
  assertPathInsideRoot,
  writeFileAtomicSync0600,
  type ProfileRecord,
  type ProfilesRegistryDocument,
} from "./profile-store.js";

export type LegacyMigrationStep =
  | "detect"
  | "disk_space_check"
  | "snapshot"
  | "stage"
  | "rewrap_secrets"
  | "verify"
  | "publish";

export const LEGACY_MIGRATION_STEPS: readonly LegacyMigrationStep[] = [
  "detect",
  "disk_space_check",
  "snapshot",
  "stage",
  "rewrap_secrets",
  "verify",
  "publish",
] as const;

export const LEGACY_ROOT_ITEMS = [
  "vault",
  "connectors.user.json",
  "ai-permissions",
  "incoming",
  "outgoing",
] as const;

export type LegacyRootItemName = (typeof LEGACY_ROOT_ITEMS)[number];

export interface LegacyFileManifestEntry {
  relPath: string;
  size: number;
  sha256: string;
}

export interface LegacyMigrationJournal {
  schemaVersion: 1;
  migrationId: string;
  installationId: string;
  targetProfileId: string;
  deviceId: string;
  status: "in_progress" | "committed" | "rolled_back";
  currentStep: LegacyMigrationStep;
  completedSteps: LegacyMigrationStep[];
  detectedItems: LegacyRootItemName[];
  rollbackSnapshotDir: string;
  stagingDir: string;
  rewrappedSecretKeys: string[];
  fileManifest: LegacyFileManifestEntry[];
  startedAtIso: string;
  updatedAtIso: string;
  completedAtIso?: string;
  lastError?: string;
}

export class LegacyMigrationError extends Error {
  readonly code: string;
  readonly step: LegacyMigrationStep;

  constructor(code: string, step: LegacyMigrationStep, message: string) {
    super(message);
    this.name = "LegacyMigrationError";
    this.code = code;
    this.step = step;
  }
}

export interface LegacyMigrationVerificationContext {
  baseDir: string;
  stagingDir: string;
  targetProfileId: string;
  fileManifest: readonly LegacyFileManifestEntry[];
  rewrappedSecretKeys: readonly string[];
  newSecretStore: SecretStore;
}

export interface LegacyMigrationOptions {
  baseDir: string;
  installationId?: string;
  defaultProfileId?: string;
  displayName?: string;
  boundUserId?: string | null;
  legacySecretStore?: SecretStore;
  legacySecretKeys?: readonly string[];
  newKeyProvider: KeyProvider;
  auditLog?: AuditLog;
  probeFreeDisk?: (targetDir: string) => number;
  minDiskSafetyMarginBytes?: number;
  verifyIntegrity?: (
    ctx: LegacyMigrationVerificationContext,
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
  /**
   * Optional deterministic fault-injection hook called before executing each
   * migration step (after journal checkpoint is persisted). Useful for testing
   * crash recovery at every boundary.
   */
  onBeforeStep?: (step: LegacyMigrationStep, journal: LegacyMigrationJournal) => void;
  /**
   * Optional hook invoked right after each step completes (before moving on).
   */
  onAfterStep?: (step: LegacyMigrationStep, journal: LegacyMigrationJournal) => void;
  now?: () => number;
}

export interface LegacyMigrationResult {
  status: "migrated" | "no_legacy_data" | "already_migrated" | "rolled_back";
  profileId?: string;
  profile?: ProfileRecord;
  journalPath: string;
  detectedItems: LegacyRootItemName[];
  rewrappedSecretKeys: string[];
  verifiedFileCount: number;
}

const DEFAULT_LEGACY_SECRET_KEYS = [
  "vault_dek_v1",
  "ai_permissions_enc_key_v1",
  "mnevie_oauth_credentials",
  "mnevie_personal_token",
] as const;

function getJournalPath(baseDir: string): string {
  return path.join(path.resolve(baseDir), "migration", "journal.json");
}

function readJournal(baseDir: string): LegacyMigrationJournal | null {
  const journalPath = getJournalPath(baseDir);
  if (!fs.existsSync(journalPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(journalPath, "utf8")) as LegacyMigrationJournal;
}

function writeJournal(baseDir: string, journal: LegacyMigrationJournal): void {
  const journalPath = getJournalPath(baseDir);
  writeFileAtomicSync0600(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
}

function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function collectTreeManifest(rootDir: string, relPrefix: string): LegacyFileManifestEntry[] {
  const entries: LegacyFileManifestEntry[] = [];
  if (!fs.existsSync(rootDir)) {
    return entries;
  }
  const lstat = fs.lstatSync(rootDir);
  if (lstat.isSymbolicLink()) {
    throw new LegacyMigrationError(
      "legacy_symlink_rejected",
      "stage",
      `Refusing to migrate symbolic link at "${relPrefix}".`,
    );
  }
  if (lstat.isFile()) {
    entries.push({
      relPath: relPrefix,
      size: lstat.size,
      sha256: hashFileSha256(rootDir),
    });
    return entries;
  }
  if (lstat.isDirectory()) {
    for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
      const childPath = path.join(rootDir, dirent.name);
      const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isSymbolicLink()) {
        throw new LegacyMigrationError(
          "legacy_symlink_rejected",
          "stage",
          `Refusing to migrate symbolic link at "${childRel}".`,
        );
      }
      if (dirent.isDirectory()) {
        entries.push(...collectTreeManifest(childPath, childRel));
      } else if (dirent.isFile()) {
        const stat = fs.statSync(childPath);
        entries.push({
          relPath: childRel,
          size: stat.size,
          sha256: hashFileSha256(childPath),
        });
      }
    }
  }
  return entries;
}

function copyPathSecurely(src: string, dst: string): void {
  const lstat = fs.lstatSync(src);
  if (lstat.isSymbolicLink()) {
    throw new LegacyMigrationError(
      "legacy_symlink_rejected",
      "stage",
      `Symbolic link forbidden during legacy migration: "${src}".`,
    );
  }
  if (lstat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
    for (const dirent of fs.readdirSync(src, { withFileTypes: true })) {
      copyPathSecurely(path.join(src, dirent.name), path.join(dst, dirent.name));
    }
    return;
  }
  if (lstat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o600);
  }
}

export function detectLegacyItems(baseDir: string): LegacyRootItemName[] {
  const resolved = path.resolve(baseDir);
  const found: LegacyRootItemName[] = [];
  for (const item of LEGACY_ROOT_ITEMS) {
    const candidate = path.join(resolved, item);
    if (!fs.existsSync(candidate)) continue;
    const stat = fs.lstatSync(candidate);
    if (stat.isFile() || (stat.isDirectory() && fs.readdirSync(candidate).length > 0)) {
      found.push(item);
    }
  }
  return found;
}

function computeTotalBytes(manifest: readonly LegacyFileManifestEntry[]): number {
  return manifest.reduce((acc, entry) => acc + entry.size, 0);
}

function verifyStagedFilesAgainstManifest(
  stagingDir: string,
  manifest: readonly LegacyFileManifestEntry[],
): void {
  for (const entry of manifest) {
    const stagedPath = assertPathInsideRoot(
      path.join(stagingDir, ...entry.relPath.split("/")),
      stagingDir,
      "migration staging directory",
    );
    if (!fs.existsSync(stagedPath)) {
      throw new LegacyMigrationError(
        "staged_file_missing",
        "verify",
        `Staged migration file missing: "${entry.relPath}".`,
      );
    }
    const stat = fs.statSync(stagedPath);
    if (!stat.isFile() || stat.size !== entry.size) {
      throw new LegacyMigrationError(
        "staged_file_size_mismatch",
        "verify",
        `Staged migration file size mismatch for "${entry.relPath}" (expected ${entry.size}, got ${stat.size}).`,
      );
    }
    const actualHash = hashFileSha256(stagedPath);
    if (actualHash !== entry.sha256) {
      throw new LegacyMigrationError(
        "staged_file_hash_mismatch",
        "verify",
        `Staged migration file SHA-256 mismatch for "${entry.relPath}".`,
      );
    }
  }
}

function extractLegacyBindingUserId(baseDir: string): string | null {
  const bindingCandidates = [
    path.join(baseDir, "vault", "binding.json"),
    path.join(baseDir, "vault", "vault-binding.json"),
  ];
  for (const candidate of bindingCandidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as Record<string, unknown>;
      const userId = parsed["boundUserId"] ?? parsed["userId"] ?? parsed["ownerUserId"];
      if (typeof userId === "string" && userId.trim().length > 0) {
        return userId.trim();
      }
    } catch {
      // Ignore unparseable binding metadata.
    }
  }
  return null;
}

/**
 * Executes a crash-safe, journaled single-user legacy migration into
 * `<baseDir>/profiles/<defaultProfileId>/` and atomically publishes
 * `profiles.json` in `single_user` mode with LAN OFF.
 */
export async function runLegacySingleUserMigration(
  options: LegacyMigrationOptions,
): Promise<LegacyMigrationResult> {
  const baseDir = path.resolve(options.baseDir);
  const nowFn = options.now ?? (() => Date.now());
  const journalPath = getJournalPath(baseDir);
  const profileStore = new ProfileStore({
    baseDir,
    installationId: options.installationId,
    defaultMode: "single_user",
    auditLog: options.auditLog,
    now: nowFn,
  });
  const auditLog = profileStore.auditLog;

  const existingJournal = readJournal(baseDir);
  if (existingJournal?.status === "committed" && profileStore.hasRegistryFile()) {
    const existingProfile = profileStore.getProfile(existingJournal.targetProfileId) ?? undefined;
    return {
      status: "already_migrated",
      profileId: existingJournal.targetProfileId,
      profile: existingProfile,
      journalPath,
      detectedItems: existingJournal.detectedItems,
      rewrappedSecretKeys: existingJournal.rewrappedSecretKeys,
      verifiedFileCount: existingJournal.fileManifest.length,
    };
  }

  // Resume an in-progress journal if present, otherwise initialize a new one.
  let journal: LegacyMigrationJournal;
  if (existingJournal && existingJournal.status === "in_progress") {
    journal = structuredClone(existingJournal);
  } else {
    if (profileStore.hasRegistryFile()) {
      const reg = profileStore.loadRegistry();
      if (reg.profiles.length > 0) {
        return {
          status: "already_migrated",
          profileId: reg.profiles[0]?.profileId,
          profile: reg.profiles[0],
          journalPath,
          detectedItems: [],
          rewrappedSecretKeys: [],
          verifiedFileCount: 0,
        };
      }
    }

    const detected = detectLegacyItems(baseDir);
    if (detected.length === 0) {
      return {
        status: "no_legacy_data",
        journalPath,
        detectedItems: [],
        rewrappedSecretKeys: [],
        verifiedFileCount: 0,
      };
    }

    const migrationId = crypto.randomUUID().slice(0, 12);
    const targetProfileId = options.defaultProfileId?.trim() || "default";
    const installationId = options.installationId?.trim() || profileStore.loadRegistry().installationId;
    const nowIso = new Date(nowFn()).toISOString();

    journal = {
      schemaVersion: 1,
      migrationId,
      installationId,
      targetProfileId,
      deviceId: crypto.randomUUID(),
      status: "in_progress",
      currentStep: "detect",
      completedSteps: [],
      detectedItems: detected,
      rollbackSnapshotDir: path.join(baseDir, "migration", `rollback-${migrationId}`),
      stagingDir: path.join(baseDir, "profiles", `.staging-${targetProfileId}-${migrationId}`),
      rewrappedSecretKeys: [],
      fileManifest: [],
      startedAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    writeJournal(baseDir, journal);
    auditLog.append({
      actorProfileId: "system",
      targetProfileId: journal.targetProfileId,
      action: "migration.started",
      outcome: "success",
      metadata: { itemCount: detected.length },
    });
  }

  const secretKeys = options.legacySecretKeys ?? DEFAULT_LEGACY_SECRET_KEYS;
  const markStepDone = (step: LegacyMigrationStep): void => {
    if (!journal.completedSteps.includes(step)) {
      journal.completedSteps.push(step);
    }
    journal.updatedAtIso = new Date(nowFn()).toISOString();
    writeJournal(baseDir, journal);
    options.onAfterStep?.(step, structuredClone(journal));
  };

  const runStep = async (step: LegacyMigrationStep, fn: () => Promise<void> | void): Promise<void> => {
    if (journal.completedSteps.includes(step)) {
      return;
    }
    journal.currentStep = step;
    journal.updatedAtIso = new Date(nowFn()).toISOString();
    writeJournal(baseDir, journal);
    options.onBeforeStep?.(step, structuredClone(journal));
    await fn();
    markStepDone(step);
  };

  // Step 1: detect & build deterministic file manifest from legacy root
  await runStep("detect", () => {
    const manifest: LegacyFileManifestEntry[] = [];
    for (const item of journal.detectedItems) {
      const fullPath = path.join(baseDir, item);
      if (fs.existsSync(fullPath)) {
        manifest.push(...collectTreeManifest(fullPath, item));
      }
    }
    if (manifest.length === 0) {
      throw new LegacyMigrationError(
        "legacy_manifest_empty",
        "detect",
        "Detected legacy paths contained no migratable files.",
      );
    }
    journal.fileManifest = manifest;
  });

  // Step 2: check free disk space (needs room for rollback snapshot + staged copy + margin)
  await runStep("disk_space_check", () => {
    const totalBytes = computeTotalBytes(journal.fileManifest);
    const safetyMargin = options.minDiskSafetyMarginBytes ?? 64 * 1024 * 1024;
    const requiredBytes = totalBytes * 2 + safetyMargin;
    const freeBytes = (options.probeFreeDisk ?? probeFreeDiskBytes)(baseDir);
    if (freeBytes < requiredBytes) {
      throw new LegacyMigrationError(
        "insufficient_disk_space",
        "disk_space_check",
        `Insufficient free disk space for safe legacy migration: free=${freeBytes} bytes, required=${requiredBytes} bytes.`,
      );
    }
  });

  // Step 3: create protected rollback snapshot before copying/rewrapping
  await runStep("snapshot", () => {
    fs.mkdirSync(journal.rollbackSnapshotDir, { recursive: true, mode: 0o700 });
    for (const item of journal.detectedItems) {
      const src = path.join(baseDir, item);
      if (fs.existsSync(src)) {
        copyPathSecurely(src, path.join(journal.rollbackSnapshotDir, item));
      }
    }
  });

  // Step 4: stage into new profile directory on same filesystem
  await runStep("stage", () => {
    fs.mkdirSync(path.join(baseDir, "profiles"), { recursive: true, mode: 0o700 });
    if (fs.existsSync(journal.stagingDir)) {
      fs.rmSync(journal.stagingDir, { recursive: true, force: true });
    }
    fs.mkdirSync(journal.stagingDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(journal.stagingDir, "secrets"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(journal.stagingDir, "connector"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(journal.stagingDir, "tmp-exports"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(journal.stagingDir, "organizer-partition"), {
      recursive: true,
      mode: 0o700,
    });

    for (const item of journal.detectedItems) {
      const src = path.join(baseDir, item);
      if (fs.existsSync(src)) {
        copyPathSecurely(src, path.join(journal.stagingDir, item));
      }
    }
  });

  const stagedSecretsDir = path.join(journal.stagingDir, "secrets");
  const newSecretStore = createKeyProviderSecretStore({
    provider: options.newKeyProvider,
    installationId: journal.installationId,
    profileId: journal.targetProfileId,
    secretsDir: stagedSecretsDir,
  });

  // Step 5: rewrap secrets under the new KeyProvider while legacy store is still readable
  await runStep("rewrap_secrets", async () => {
    const providerAvailable = await options.newKeyProvider.isAvailable();
    if (!providerAvailable) {
      throw new LegacyMigrationError(
        "key_provider_unavailable",
        "rewrap_secrets",
        `Target KeyProvider "${options.newKeyProvider.kind}" is unavailable during migration.`,
      );
    }
    const rewrapped: string[] = [];
    if (options.legacySecretStore) {
      for (const key of secretKeys) {
        const secretVal = await options.legacySecretStore.getSecret(key);
        if (secretVal !== null) {
          await newSecretStore.setSecret(key, secretVal);
          rewrapped.push(key);
        }
      }
    }
    journal.rewrappedSecretKeys = rewrapped;
  });

  // Step 6: verify decryption, file counts, SHA-256 integrity, binding & checkpoints
  await runStep("verify", async () => {
    verifyStagedFilesAgainstManifest(journal.stagingDir, journal.fileManifest);

    if (options.legacySecretStore) {
      for (const key of journal.rewrappedSecretKeys) {
        const expected = await options.legacySecretStore.getSecret(key);
        const unwrapped = await newSecretStore.getSecret(key);
        if (expected === null || unwrapped === null || unwrapped !== expected) {
          throw new LegacyMigrationError(
            "secret_verification_failed",
            "verify",
            `Rewrapped secret "${key}" failed decryption parity check.`,
          );
        }
      }
    }

    if (options.verifyIntegrity) {
      const check = await options.verifyIntegrity({
        baseDir,
        stagingDir: journal.stagingDir,
        targetProfileId: journal.targetProfileId,
        fileManifest: journal.fileManifest,
        rewrappedSecretKeys: journal.rewrappedSecretKeys,
        newSecretStore,
      });
      if (!check.ok) {
        throw new LegacyMigrationError(
          "integrity_verification_failed",
          "verify",
          check.reason ?? "Custom migration integrity verification failed.",
        );
      }
    }
  });

  // Step 7: atomic publish into `<baseDir>/profiles/<targetProfileId>` + `profiles.json`
  let publishedProfile: ProfileRecord | undefined;
  await runStep("publish", async () => {
    const targetProfileDir = assertPathInsideRoot(
      path.join(baseDir, "profiles", journal.targetProfileId),
      path.join(baseDir, "profiles"),
      "profiles root",
    );

    if (fs.existsSync(journal.stagingDir)) {
      if (fs.existsSync(targetProfileDir)) {
        // Recover from a partial publish where staging wasn't yet renamed or target was empty.
        fs.rmSync(targetProfileDir, { recursive: true, force: true });
      }
      fs.renameSync(journal.stagingDir, targetProfileDir);
    } else if (!fs.existsSync(targetProfileDir)) {
      throw new LegacyMigrationError(
        "staging_dir_missing_on_publish",
        "publish",
        "Neither staging directory nor target profile directory exists during publish.",
      );
    }

    const nowIso = new Date(nowFn()).toISOString();
    const resolvedBoundUserId =
      options.boundUserId !== undefined
        ? options.boundUserId
        : extractLegacyBindingUserId(baseDir);

    const record: ProfileRecord = {
      profileId: journal.targetProfileId,
      deviceId: journal.deviceId,
      displayName: options.displayName?.trim() || "Primary Profile",
      avatarId: "default",
      role: "admin",
      autoStart: true,
      boundUserId: resolvedBoundUserId,
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const registryDoc: ProfilesRegistryDocument = {
      schemaVersion: 1,
      installationId: journal.installationId,
      setupState: "claimed",
      mode: "single_user",
      lanConfig: {
        // Critical ADR 008 invariant: migrated single-user data is NEVER exposed to LAN claim!
        enabled: false,
        applianceId: null,
        directHostname: null,
        trustedOrigin: null,
        updatedAt: nowIso,
      },
      profiles: [record],
    };

    await profileStore.publishRegistry(registryDoc);
    publishedProfile = record;

    journal.status = "committed";
    journal.completedAtIso = nowIso;
    journal.updatedAtIso = nowIso;
    writeJournal(baseDir, journal);
  });

  auditLog.append({
    actorProfileId: "system",
    targetProfileId: journal.targetProfileId,
    action: "migration.committed",
    outcome: "success",
    metadata: {
      verifiedFileCount: journal.fileManifest.length,
      rewrappedSecretCount: journal.rewrappedSecretKeys.length,
      lanEnabled: false,
    },
  });

  return {
    status: "migrated",
    profileId: journal.targetProfileId,
    profile: publishedProfile ?? profileStore.getProfile(journal.targetProfileId) ?? undefined,
    journalPath,
    detectedItems: journal.detectedItems,
    rewrappedSecretKeys: journal.rewrappedSecretKeys,
    verifiedFileCount: journal.fileManifest.length,
  };
}

/**
 * Deterministic crash recovery for interrupted legacy migrations.
 *
 * - If `strategy === "resume"` (default): resumes cleanly from the journal checkpoint
 *   and finishes atomic publication without data loss.
 * - If `strategy === "rollback"`: removes incomplete staging/target state, restores
 *   any missing legacy files from the protected rollback snapshot, and marks the
 *   journal `rolled_back` (never losing legacy data and never exposing an empty
 *   registry for clean LAN claim).
 */
export async function resumeOrRollbackLegacyMigration(
  options: LegacyMigrationOptions & { strategy?: "resume" | "rollback" },
): Promise<LegacyMigrationResult> {
  const baseDir = path.resolve(options.baseDir);
  const nowFn = options.now ?? (() => Date.now());
  const journalPath = getJournalPath(baseDir);
  const journal = readJournal(baseDir);

  if (!journal) {
    return await runLegacySingleUserMigration(options);
  }

  if (journal.status === "committed") {
    const store = new ProfileStore({ baseDir, now: nowFn });
    return {
      status: "already_migrated",
      profileId: journal.targetProfileId,
      profile: store.getProfile(journal.targetProfileId) ?? undefined,
      journalPath,
      detectedItems: journal.detectedItems,
      rewrappedSecretKeys: journal.rewrappedSecretKeys,
      verifiedFileCount: journal.fileManifest.length,
    };
  }

  const strategy = options.strategy ?? "resume";
  if (strategy === "rollback") {
    const auditLog = options.auditLog ?? new AuditLog({ baseDir, now: nowFn });

    // Restore any legacy item from rollback snapshot if needed.
    if (fs.existsSync(journal.rollbackSnapshotDir)) {
      for (const item of journal.detectedItems) {
        const legacyDst = path.join(baseDir, item);
        const snapSrc = path.join(journal.rollbackSnapshotDir, item);
        if (!fs.existsSync(legacyDst) && fs.existsSync(snapSrc)) {
          copyPathSecurely(snapSrc, legacyDst);
        }
      }
    }

    // Remove staging dir and any un-published target profile dir.
    if (fs.existsSync(journal.stagingDir)) {
      fs.rmSync(journal.stagingDir, { recursive: true, force: true });
    }
    const targetDir = path.join(baseDir, "profiles", journal.targetProfileId);
    const registryPath = path.join(baseDir, "profiles.json");
    if (!fs.existsSync(registryPath) && fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }

    const nowIso = new Date(nowFn()).toISOString();
    journal.status = "rolled_back";
    journal.completedAtIso = nowIso;
    journal.updatedAtIso = nowIso;
    writeJournal(baseDir, journal);

    auditLog.append({
      actorProfileId: "system",
      targetProfileId: journal.targetProfileId,
      action: "migration.rolled_back",
      outcome: "success",
      metadata: { rolledBackAtStep: journal.currentStep },
    });

    return {
      status: "rolled_back",
      profileId: journal.targetProfileId,
      journalPath,
      detectedItems: journal.detectedItems,
      rewrappedSecretKeys: [],
      verifiedFileCount: 0,
    };
  }

  // Resume cleanly from journal checkpoint.
  return await runLegacySingleUserMigration(options);
}
