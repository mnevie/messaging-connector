import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeMode } from "@mnevie/connector-core";
import { AuditLog } from "./audit-log.js";

export const MAX_FAMILY_PROFILES = 10;
export const MAX_SINGLE_USER_PROFILES = 1;
export const DEFAULT_RESERVATION_TTL_MS = 15 * 60 * 1000;

export type SetupState = "unclaimed" | "claimed";
export type ProfileRole = "admin" | "member";
export type ProfileStatus =
  | "active"
  | "stopped"
  | "paused_processing"
  | "paused_all"
  | "recovery_required"
  | "deleting";

export interface LanConfig {
  enabled: boolean;
  applianceId?: string | null;
  directHostname?: string | null;
  trustedOrigin?: string | null;
  updatedAt?: string;
}

export interface ProfileRecord {
  profileId: string;
  deviceId: string;
  displayName: string;
  avatarId: string;
  role: ProfileRole;
  autoStart: boolean;
  boundUserId: string | null;
  status: ProfileStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ProfilesRegistryDocument {
  schemaVersion: 1;
  installationId: string;
  setupState: SetupState;
  mode: RuntimeMode;
  lanConfig: LanConfig;
  profiles: ProfileRecord[];
}

export interface ProfileSlotReservation {
  reservationId: string;
  profileId: string;
  role: ProfileRole;
  reservedAtMs: number;
  expiresAtMs: number;
  reason?: string;
}

export interface ProfileDeletionMarker {
  schemaVersion: 1;
  profileId: string;
  deviceId: string;
  displayName: string;
  boundUserIdHash: string | null;
  startedAtIso: string;
  completedAtIso: string | null;
  actorProfileId: string;
  finalBackupOutcome: "succeeded" | "failed" | "not_configured" | "pending";
  erasureCompleted: boolean;
}

export class ProfileStoreError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "ProfileStoreError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.chain;
    let releaseNext!: () => void;
    this.chain = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      releaseNext();
    }
  }
}

export function writeFileAtomicSync0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore secondary close error.
      }
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function isSubpath(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateSafeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(trimmed)) {
    throw new ProfileStoreError(
      "invalid_identifier",
      `Invalid ${label}: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.`,
      400,
    );
  }
  return trimmed;
}

/**
 * Verifies that `candidatePath` is strictly contained within `rootDir` AND that
 * no existing component or symlink along the path escapes `rootDir`.
 */
export function assertPathInsideRoot(candidatePath: string, rootDir: string, label = "root"): string {
  if (candidatePath.includes("\0")) {
    throw new ProfileStoreError("path_traversal_rejected", `Null byte forbidden in path inside ${label}.`, 400);
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(resolvedRoot, candidatePath);

  if (!isSubpath(resolvedCandidate, resolvedRoot)) {
    throw new ProfileStoreError(
      "path_escape_rejected",
      `Path escapes allowed ${label} boundary.`,
      403,
    );
  }

  const canonicalRoot = fs.existsSync(resolvedRoot)
    ? fs.realpathSync(resolvedRoot)
    : resolvedRoot;

  // Walk every path segment from resolvedRoot down to resolvedCandidate so
  // symlinks (even broken symlinks or symlinks pointing outside root) are caught.
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = resolvedRoot;

  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) {
      // Check lstat as well in case it's a dangling symlink!
      try {
        const dangling = fs.lstatSync(cursor);
        if (dangling.isSymbolicLink()) {
          throw new ProfileStoreError(
            "symlink_escape_rejected",
            `Symbolic link forbidden inside ${label} boundary.`,
            403,
          );
        }
      } catch (err) {
        if (err instanceof ProfileStoreError) throw err;
        // Path segment genuinely does not exist yet; remaining segments are virtual.
        break;
      }
    } else {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        throw new ProfileStoreError(
          "symlink_escape_rejected",
          `Symbolic link forbidden inside ${label} boundary.`,
          403,
        );
      }
      const canonicalCursor = fs.realpathSync(cursor);
      if (!isSubpath(canonicalCursor, canonicalRoot)) {
        throw new ProfileStoreError(
          "symlink_escape_rejected",
          `Resolved path escapes ${label} boundary via symlink.`,
          403,
        );
      }
    }
  }

  return resolvedCandidate;
}

export function assertPathInsideProfileRoot(
  baseDir: string,
  profileId: string,
  candidatePath: string,
): string {
  const safeId = validateSafeSegment(profileId, "profileId");
  const profilesRoot = path.join(path.resolve(baseDir), "profiles");
  const profileRoot = path.join(profilesRoot, safeId);
  assertPathInsideRoot(profileRoot, profilesRoot, "profiles root");
  return assertPathInsideRoot(candidatePath, profileRoot, `profile "${safeId}" root`);
}

export interface ProfileStoreOptions {
  baseDir: string;
  installationId?: string;
  defaultMode?: RuntimeMode;
  auditLog?: AuditLog;
  reservationTtlMs?: number;
  now?: () => number;
}

export interface CreateOrCommitProfileInput {
  displayName: string;
  avatarId?: string;
  role?: ProfileRole;
  autoStart?: boolean;
  boundUserId: string | null;
  status?: ProfileStatus;
  deviceId?: string;
  profileId?: string;
  actorProfileId?: string;
}

export interface UpdateProfileInput {
  displayName?: string;
  avatarId?: string;
  role?: ProfileRole;
  autoStart?: boolean;
  boundUserId?: string | null;
  status?: ProfileStatus;
}

export interface ProfileDirectories {
  profileRoot: string;
  vaultDir: string;
  connectorDir: string;
  secretsDir: string;
  aiPermissionsDir: string;
  incomingDir: string;
  outgoingDir: string;
  tempExportsDir: string;
  organizerPartitionDir: string;
}

export function hashBoundUserId(boundUserId: string | null | undefined): string | null {
  if (!boundUserId || !boundUserId.trim()) {
    return null;
  }
  return crypto.createHash("sha256").update(boundUserId.trim(), "utf8").digest("hex");
}

function createOpaqueProfileId(): string {
  return `prof_${crypto.randomBytes(12).toString("hex")}`;
}

export class ProfileStore {
  readonly baseDir: string;
  readonly registryPath: string;
  readonly profilesRootDir: string;
  readonly deletionsDir: string;
  readonly auditLog: AuditLog;

  private readonly defaultInstallationId: string;
  private readonly defaultMode: RuntimeMode;
  private readonly reservationTtlMs: number;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();
  private readonly reservations = new Map<string, ProfileSlotReservation>();

  constructor(options: ProfileStoreOptions) {
    this.baseDir = path.resolve(options.baseDir);
    this.registryPath = path.join(this.baseDir, "profiles.json");
    this.profilesRootDir = path.join(this.baseDir, "profiles");
    this.deletionsDir = path.join(this.baseDir, "state", "deletions");
    this.defaultInstallationId = options.installationId ?? crypto.randomUUID();
    this.defaultMode = options.defaultMode ?? "single_user";
    this.reservationTtlMs = Math.max(1_000, options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.auditLog = options.auditLog ?? new AuditLog({ baseDir: this.baseDir, now: this.now });
  }

  hasRegistryFile(): boolean {
    return fs.existsSync(this.registryPath);
  }

  /**
   * Detects pre-existing profile or legacy single-user data on disk even if
   * `profiles.json` is missing or empty, so startup routes to migration/recovery
   * instead of exposing an unclaimed setup flow over existing user data.
   */
  hasExistingUnmanagedData(): boolean {
    const legacyPaths = [
      path.join(this.baseDir, "vault"),
      path.join(this.baseDir, "connectors.user.json"),
      path.join(this.baseDir, "ai-permissions"),
      path.join(this.baseDir, "incoming"),
      path.join(this.baseDir, "outgoing"),
    ];
    for (const candidate of legacyPaths) {
      if (fs.existsSync(candidate)) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.isFile() && stat.size > 0) return true;
          if (stat.isDirectory() && fs.readdirSync(candidate).length > 0) return true;
        } catch {
          return true;
        }
      }
    }

    if (fs.existsSync(this.profilesRootDir)) {
      const entries = fs.readdirSync(this.profilesRootDir);
      if (entries.some((name) => !name.startsWith("."))) {
        return true;
      }
    }

    const migrationJournal = path.join(this.baseDir, "migration", "journal.json");
    if (fs.existsSync(migrationJournal)) {
      return true;
    }

    return false;
  }

  getMaxProfilesForMode(mode: RuntimeMode): number {
    return mode === "family" ? MAX_FAMILY_PROFILES : MAX_SINGLE_USER_PROFILES;
  }

  loadRegistry(): ProfilesRegistryDocument {
    if (!fs.existsSync(this.registryPath)) {
      return {
        schemaVersion: 1,
        installationId: this.defaultInstallationId,
        setupState: "unclaimed",
        mode: this.defaultMode,
        lanConfig: {
          enabled: false,
          applianceId: null,
          directHostname: null,
          trustedOrigin: null,
        },
        profiles: [],
      };
    }

    const raw = fs.readFileSync(this.registryPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ProfilesRegistryDocument>;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.profiles)) {
      throw new ProfileStoreError(
        "corrupt_profiles_registry",
        `Invalid profiles.json schema at ${this.registryPath}.`,
        500,
      );
    }

    return {
      schemaVersion: 1,
      installationId:
        typeof parsed.installationId === "string" && parsed.installationId.trim()
          ? parsed.installationId
          : this.defaultInstallationId,
      setupState: parsed.setupState === "claimed" ? "claimed" : "unclaimed",
      mode: parsed.mode === "family" ? "family" : "single_user",
      lanConfig: {
        enabled: Boolean(parsed.lanConfig?.enabled),
        applianceId: parsed.lanConfig?.applianceId ?? null,
        directHostname: parsed.lanConfig?.directHostname ?? null,
        trustedOrigin: parsed.lanConfig?.trustedOrigin ?? null,
        ...(parsed.lanConfig?.updatedAt ? { updatedAt: parsed.lanConfig.updatedAt } : {}),
      },
      profiles: parsed.profiles.map((p) => ({ ...p })),
    };
  }

  private saveRegistryUnlocked(doc: ProfilesRegistryDocument): void {
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    writeFileAtomicSync0600(this.registryPath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  private pruneExpiredReservationsUnlocked(): void {
    const nowMs = this.now();
    for (const [id, reservation] of this.reservations) {
      if (reservation.expiresAtMs <= nowMs) {
        this.reservations.delete(id);
      }
    }
  }

  getActiveReservationCount(): number {
    this.pruneExpiredReservationsUnlocked();
    return this.reservations.size;
  }

  getProfileDirectories(profileId: string): ProfileDirectories {
    const safeId = validateSafeSegment(profileId, "profileId");
    const profileRoot = assertPathInsideRoot(
      path.join(this.profilesRootDir, safeId),
      this.profilesRootDir,
      "profiles root",
    );
    return {
      profileRoot,
      vaultDir: assertPathInsideRoot(path.join(profileRoot, "vault"), profileRoot, "profile root"),
      connectorDir: assertPathInsideRoot(path.join(profileRoot, "connector"), profileRoot, "profile root"),
      secretsDir: assertPathInsideRoot(path.join(profileRoot, "secrets"), profileRoot, "profile root"),
      aiPermissionsDir: assertPathInsideRoot(
        path.join(profileRoot, "ai-permissions"),
        profileRoot,
        "profile root",
      ),
      incomingDir: assertPathInsideRoot(path.join(profileRoot, "incoming"), profileRoot, "profile root"),
      outgoingDir: assertPathInsideRoot(path.join(profileRoot, "outgoing"), profileRoot, "profile root"),
      tempExportsDir: assertPathInsideRoot(
        path.join(profileRoot, "tmp-exports"),
        profileRoot,
        "profile root",
      ),
      organizerPartitionDir: assertPathInsideRoot(
        path.join(profileRoot, "organizer-partition"),
        profileRoot,
        "profile root",
      ),
    };
  }

  ensureProfileDirectories(profileId: string): ProfileDirectories {
    fs.mkdirSync(this.profilesRootDir, { recursive: true, mode: 0o700 });
    const dirs = this.getProfileDirectories(profileId);
    for (const dir of Object.values(dirs)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return dirs;
  }

  /**
   * Atomically reserves one profile slot under the in-process mutex BEFORE any
   * cloud connector enrollment begins. Enforces the 10-profile ceiling in family
   * mode (1-profile ceiling in single-user mode) including active reservations.
   */
  async reserveProfileSlot(options: {
    role?: ProfileRole;
    ttlMs?: number;
    reason?: string;
    actorProfileId?: string;
  } = {}): Promise<ProfileSlotReservation> {
    return await this.mutex.runExclusive(() => {
      this.pruneExpiredReservationsUnlocked();
      const doc = this.loadRegistry();
      const ceiling = this.getMaxProfilesForMode(doc.mode);
      const occupied = doc.profiles.length + this.reservations.size;

      if (occupied >= ceiling) {
        this.auditLog.append({
          actorProfileId: options.actorProfileId ?? "system",
          action: "profile.slot_reserved",
          outcome: "denied",
          metadata: {
            mode: doc.mode,
            activeProfiles: doc.profiles.length,
            activeReservations: this.reservations.size,
            ceiling,
          },
        });
        throw new ProfileStoreError(
          "profile_limit_reached",
          `Profile limit (${ceiling}) reached for mode "${doc.mode}" (${doc.profiles.length} active, ${this.reservations.size} reserved).`,
          409,
        );
      }

      const nowMs = this.now();
      const ttl = Math.max(1_000, options.ttlMs ?? this.reservationTtlMs);
      const reservation: ProfileSlotReservation = {
        reservationId: crypto.randomUUID(),
        profileId: createOpaqueProfileId(),
        role: options.role ?? "member",
        reservedAtMs: nowMs,
        expiresAtMs: nowMs + ttl,
        reason: options.reason,
      };
      this.reservations.set(reservation.reservationId, reservation);
      this.auditLog.append({
        actorProfileId: options.actorProfileId ?? "system",
        targetProfileId: reservation.profileId,
        action: "profile.slot_reserved",
        outcome: "success",
        metadata: {
          mode: doc.mode,
          role: reservation.role,
          occupiedAfter: occupied + 1,
          ceiling,
        },
      });
      return { ...reservation };
    });
  }

  async releaseProfileReservation(reservationId: string): Promise<boolean> {
    return await this.mutex.runExclusive(() => {
      return this.reservations.delete(reservationId);
    });
  }

  /**
   * Commits a previously acquired slot reservation into `profiles.json`.
   * Rejects expired/unknown reservations, duplicate `boundUserId`, or deleted IDs.
   */
  async commitProfileReservation(
    reservationId: string,
    input: CreateOrCommitProfileInput,
  ): Promise<ProfileRecord> {
    return await this.mutex.runExclusive(() => {
      this.pruneExpiredReservationsUnlocked();
      const reservation = this.reservations.get(reservationId);
      if (!reservation) {
        throw new ProfileStoreError(
          "reservation_not_found_or_expired",
          `Profile slot reservation "${reservationId}" does not exist or has expired.`,
          409,
        );
      }

      const doc = this.loadRegistry();
      const ceiling = this.getMaxProfilesForMode(doc.mode);
      if (doc.profiles.length >= ceiling) {
        this.reservations.delete(reservationId);
        throw new ProfileStoreError(
          "profile_limit_reached",
          `Profile limit (${ceiling}) reached for mode "${doc.mode}".`,
          409,
        );
      }

      const profileId = validateSafeSegment(input.profileId ?? reservation.profileId, "profileId");
      if (this.isProfileDeleted(profileId)) {
        throw new ProfileStoreError(
          "profile_deleted_tombstoned",
          `Profile "${profileId}" has a durable deletion marker and cannot be resurrected.`,
          409,
        );
      }
      if (doc.profiles.some((p) => p.profileId === profileId)) {
        throw new ProfileStoreError(
          "duplicate_profile_id",
          `Profile "${profileId}" already exists.`,
          409,
        );
      }

      const normalizedBoundUser = input.boundUserId?.trim() || null;
      if (normalizedBoundUser) {
        const duplicateUser = doc.profiles.find((p) => p.boundUserId === normalizedBoundUser);
        if (duplicateUser) {
          throw new ProfileStoreError(
            "bound_user_already_exists",
            "This Mnevie account already has a profile on this installation.",
            409,
          );
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const record: ProfileRecord = {
        profileId,
        deviceId: input.deviceId?.trim() || crypto.randomUUID(),
        displayName: input.displayName.trim() || "Member",
        avatarId: input.avatarId?.trim() || "default",
        role: input.role ?? reservation.role,
        autoStart: input.autoStart ?? true,
        boundUserId: normalizedBoundUser,
        status: input.status ?? "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.ensureProfileDirectories(record.profileId);
      doc.profiles.push(record);
      doc.setupState = "claimed";
      this.saveRegistryUnlocked(doc);
      this.reservations.delete(reservationId);

      this.auditLog.append({
        actorProfileId: input.actorProfileId ?? record.profileId,
        targetProfileId: record.profileId,
        action: "profile.created",
        outcome: "success",
        metadata: {
          role: record.role,
          mode: doc.mode,
          totalProfiles: doc.profiles.length,
        },
      });
      return { ...record };
    });
  }

  /**
   * Convenience atomic reserve+commit for direct profile creation (e.g., initial
   * claim or legacy migration).
   */
  async createProfile(input: CreateOrCommitProfileInput): Promise<ProfileRecord> {
    const reservation = await this.reserveProfileSlot({
      role: input.role ?? "member",
      actorProfileId: input.actorProfileId,
    });
    try {
      return await this.commitProfileReservation(reservation.reservationId, input);
    } catch (err) {
      await this.releaseProfileReservation(reservation.reservationId);
      throw err;
    }
  }

  getProfile(profileId: string): ProfileRecord | null {
    const doc = this.loadRegistry();
    const found = doc.profiles.find((p) => p.profileId === profileId);
    return found ? { ...found } : null;
  }

  getProfileByBoundUserId(boundUserId: string): ProfileRecord | null {
    const normalized = boundUserId.trim();
    if (!normalized) return null;
    const doc = this.loadRegistry();
    const found = doc.profiles.find((p) => p.boundUserId === normalized);
    return found ? { ...found } : null;
  }

  listProfiles(): ProfileRecord[] {
    return this.loadRegistry().profiles.map((p) => ({ ...p }));
  }

  /**
   * Validates that `candidateUserId` is permitted to unlock/bind `profileId`.
   * Rejects cross-account rebinding or unlocking another member's profile.
   */
  assertCanonicalUserBinding(profileId: string, candidateUserId: string): ProfileRecord {
    const profile = this.getProfile(profileId);
    if (!profile) {
      throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
    }
    const normalized = candidateUserId.trim();
    if (!normalized) {
      throw new ProfileStoreError("invalid_user_binding", "Canonical userId is required.", 400);
    }
    if (profile.boundUserId && profile.boundUserId !== normalized) {
      throw new ProfileStoreError(
        "bound_user_mismatch",
        `Profile "${profileId}" is bound to a different Mnevie account and cannot be rebound or unlocked by another account.`,
        403,
      );
    }
    return profile;
  }

  async updateProfile(
    profileId: string,
    patch: UpdateProfileInput,
    actorProfileId = "system",
  ): Promise<ProfileRecord> {
    return await this.mutex.runExclusive(() => {
      const doc = this.loadRegistry();
      const index = doc.profiles.findIndex((p) => p.profileId === profileId);
      if (index === -1) {
        throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
      }
      const existing = doc.profiles[index]!;

      if (patch.boundUserId !== undefined) {
        const nextUser = patch.boundUserId?.trim() || null;
        if (existing.boundUserId && nextUser !== existing.boundUserId) {
          throw new ProfileStoreError(
            "bound_user_immutable",
            `Profile "${profileId}" is already bound to a canonical Mnevie account and cannot be rebound.`,
            403,
          );
        }
        if (nextUser) {
          const duplicate = doc.profiles.find(
            (p) => p.profileId !== profileId && p.boundUserId === nextUser,
          );
          if (duplicate) {
            throw new ProfileStoreError(
              "bound_user_already_exists",
              "This Mnevie account is already bound to another profile on this installation.",
              409,
            );
          }
        }
      }

      const updated: ProfileRecord = {
        ...existing,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() } : {}),
        ...(patch.avatarId !== undefined ? { avatarId: patch.avatarId.trim() } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.autoStart !== undefined ? { autoStart: patch.autoStart } : {}),
        ...(patch.boundUserId !== undefined
          ? { boundUserId: patch.boundUserId?.trim() || null }
          : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updatedAt: new Date(this.now()).toISOString(),
      };
      doc.profiles[index] = updated;
      this.saveRegistryUnlocked(doc);

      if (patch.role !== undefined && patch.role !== existing.role) {
        this.auditLog.append({
          actorProfileId,
          targetProfileId: profileId,
          action: "profile.role_changed",
          outcome: "success",
          metadata: { fromRole: existing.role, toRole: patch.role },
        });
      }
      return { ...updated };
    });
  }

  async setMode(mode: RuntimeMode, actorProfileId = "system"): Promise<ProfilesRegistryDocument> {
    return await this.mutex.runExclusive(() => {
      this.pruneExpiredReservationsUnlocked();
      const doc = this.loadRegistry();
      const targetCeiling = this.getMaxProfilesForMode(mode);
      if (doc.profiles.length + this.reservations.size > targetCeiling) {
        throw new ProfileStoreError(
          "mode_profile_count_conflict",
          `Cannot switch to mode "${mode}" while ${doc.profiles.length} profiles are present (limit ${targetCeiling}).`,
          409,
        );
      }
      doc.mode = mode;
      this.saveRegistryUnlocked(doc);
      this.auditLog.append({
        actorProfileId,
        action: "appliance.lan_config_updated",
        outcome: "success",
        metadata: { mode },
      });
      return structuredClone(doc);
    });
  }

  async updateLanConfig(
    patch: Partial<LanConfig>,
    actorProfileId = "system",
  ): Promise<ProfilesRegistryDocument> {
    return await this.mutex.runExclusive(() => {
      const doc = this.loadRegistry();
      doc.lanConfig = {
        ...doc.lanConfig,
        ...patch,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.saveRegistryUnlocked(doc);
      this.auditLog.append({
        actorProfileId,
        action: "appliance.lan_config_updated",
        outcome: "success",
        metadata: {
          lanEnabled: doc.lanConfig.enabled,
          hasTrustedOrigin: Boolean(doc.lanConfig.trustedOrigin),
          hasDirectHostname: Boolean(doc.lanConfig.directHostname),
        },
      });
      return structuredClone(doc);
    });
  }

  async publishRegistry(doc: ProfilesRegistryDocument): Promise<ProfilesRegistryDocument> {
    return await this.mutex.runExclusive(() => {
      this.saveRegistryUnlocked(doc);
      return structuredClone(doc);
    });
  }

  // --------------------------------------------------------------------------
  // Durable Deletion Markers (`state/deletions/<profileId>.json`)
  // --------------------------------------------------------------------------

  private deletionMarkerPath(profileId: string): string {
    const safeId = validateSafeSegment(profileId, "profileId");
    fs.mkdirSync(this.deletionsDir, { recursive: true, mode: 0o700 });
    return assertPathInsideRoot(
      path.join(this.deletionsDir, `${safeId}.json`),
      this.deletionsDir,
      "deletions directory",
    );
  }

  writeDeletionMarker(marker: ProfileDeletionMarker): string {
    const markerPath = this.deletionMarkerPath(marker.profileId);
    writeFileAtomicSync0600(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
    return markerPath;
  }

  getDeletionMarker(profileId: string): ProfileDeletionMarker | null {
    const safeId = validateSafeSegment(profileId, "profileId");
    const markerPath = path.join(this.deletionsDir, `${safeId}.json`);
    if (!fs.existsSync(markerPath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(markerPath, "utf8")) as ProfileDeletionMarker;
  }

  isProfileDeleted(profileId: string): boolean {
    return this.getDeletionMarker(profileId) !== null;
  }

  listDeletionMarkers(): ProfileDeletionMarker[] {
    if (!fs.existsSync(this.deletionsDir)) {
      return [];
    }
    const markers: ProfileDeletionMarker[] = [];
    for (const entry of fs.readdirSync(this.deletionsDir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.deletionsDir, entry), "utf8"),
        ) as ProfileDeletionMarker;
        if (parsed.schemaVersion === 1 && typeof parsed.profileId === "string") {
          markers.push(parsed);
        }
      } catch {
        // Ignore corrupt non-marker files.
      }
    }
    return markers;
  }

  /**
   * Marks a profile as `deleting` and persists a durable deletion marker BEFORE
   * erasure begins so a mid-flight crash finishes cleanup on restart.
   */
  async markProfileDeleting(
    profileId: string,
    actorProfileId: string,
  ): Promise<{ profile: ProfileRecord; marker: ProfileDeletionMarker }> {
    return await this.mutex.runExclusive(() => {
      const doc = this.loadRegistry();
      const index = doc.profiles.findIndex((p) => p.profileId === profileId);
      if (index === -1) {
        throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
      }
      const existing = doc.profiles[index]!;
      const nowIso = new Date(this.now()).toISOString();
      const updated: ProfileRecord = {
        ...existing,
        status: "deleting",
        autoStart: false,
        updatedAt: nowIso,
      };
      doc.profiles[index] = updated;
      this.saveRegistryUnlocked(doc);

      const marker: ProfileDeletionMarker = {
        schemaVersion: 1,
        profileId: existing.profileId,
        deviceId: existing.deviceId,
        displayName: existing.displayName,
        boundUserIdHash: hashBoundUserId(existing.boundUserId),
        startedAtIso: nowIso,
        completedAtIso: null,
        actorProfileId,
        finalBackupOutcome: "pending",
        erasureCompleted: false,
      };
      this.writeDeletionMarker(marker);
      return { profile: { ...updated }, marker };
    });
  }

  /**
   * Commits profile deletion: updates the durable deletion marker as completed
   * and IMMEDIATELY removes the profile from `profiles.json`, freeing its slot
   * in the 10-profile ceiling!
   */
  async finalizeProfileDeletion(
    profileId: string,
    finalBackupOutcome: "succeeded" | "failed" | "not_configured",
  ): Promise<ProfileDeletionMarker> {
    return await this.mutex.runExclusive(() => {
      const existingMarker = this.getDeletionMarker(profileId);
      const doc = this.loadRegistry();
      const existingProfile = doc.profiles.find((p) => p.profileId === profileId);
      const nowIso = new Date(this.now()).toISOString();

      const completedMarker: ProfileDeletionMarker = existingMarker
        ? {
            ...existingMarker,
            finalBackupOutcome,
            erasureCompleted: true,
            completedAtIso: nowIso,
          }
        : {
            schemaVersion: 1,
            profileId,
            deviceId: existingProfile?.deviceId ?? "unknown",
            displayName: existingProfile?.displayName ?? "Removed Profile",
            boundUserIdHash: hashBoundUserId(existingProfile?.boundUserId),
            startedAtIso: nowIso,
            completedAtIso: nowIso,
            actorProfileId: "system",
            finalBackupOutcome,
            erasureCompleted: true,
          };

      this.writeDeletionMarker(completedMarker);

      const remaining = doc.profiles.filter((p) => p.profileId !== profileId);
      if (remaining.length !== doc.profiles.length) {
        doc.profiles = remaining;
        this.saveRegistryUnlocked(doc);
      }

      return completedMarker;
    });
  }
}
