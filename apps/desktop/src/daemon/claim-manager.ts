import crypto from "node:crypto";
import type { RuntimeMode } from "@mnevie/connector-core";
import { AuditLog } from "./audit-log.js";
import {
  AsyncMutex,
  ProfileStore,
  type ProfileRecord,
} from "./profile-store.js";

export const DEFAULT_LAN_SETUP_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_LOCAL_LAUNCH_CREDENTIAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_LAN_SETUP_CODE_ATTEMPTS = 5;

export type ClaimPath = "lan_setup_code" | "local_loopback_ssh";

export interface IssuedLanSetupCode {
  code: string;
  issuedAtIso: string;
  expiresAtIso: string;
  maxAttempts: number;
}

export interface IssuedLocalLaunchCredential {
  credential: string;
  issuedAtIso: string;
  expiresAtIso: string;
}

export interface ClaimInstallationInput {
  path: ClaimPath;
  credential: string;
  origin?: string;
  expectedOrigin?: string;
  adminDisplayName: string;
  adminAvatarId?: string;
  boundUserId: string;
  mode?: RuntimeMode;
  applianceId?: string;
  directHostname?: string;
}

export interface ClaimInstallationResult {
  installationId: string;
  path: ClaimPath;
  mode: RuntimeMode;
  lanEnabled: boolean;
  adminProfile: ProfileRecord;
  claimedAtIso: string;
}

export class ClaimError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "ClaimError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ApplianceClaimManagerOptions {
  profileStore: ProfileStore;
  auditLog?: AuditLog;
  setupCodeTtlMs?: number;
  localCredentialTtlMs?: number;
  maxSetupCodeAttempts?: number;
  onSetupListenerStateChanged?: (open: boolean, reason: string) => void;
  now?: () => number;
}

interface ActiveLanSetupCodeRecord {
  codeHash: string;
  issuedAtMs: number;
  expiresAtMs: number;
  attemptsUsed: number;
  maxAttempts: number;
  consumed: boolean;
}

interface ActiveLocalCredentialRecord {
  credentialHash: string;
  issuedAtMs: number;
  expiresAtMs: number;
  consumed: boolean;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

/**
 * Generates a high-entropy (128-bit) Crockford-like human-enterable setup code
 * formatted in 4-character groups (never logged or placed in URLs/discovery).
 */
function generateHighEntropySetupCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(26);
  let raw = "";
  for (const byte of bytes) {
    raw += alphabet[byte & 31]!;
  }
  return raw.match(/.{1,4}/g)?.join("-") ?? raw;
}

function normalizeSetupCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Redacts any setup code or local claim credential from log strings or URLs.
 */
export function redactClaimSecrets(
  text: string,
  knownSecrets: readonly (string | null | undefined)[] = [],
): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      out = out.split(trimmed).join("[REDACTED_CLAIM_SECRET]");
    }
    const normalized = normalizeSetupCode(trimmed);
    if (normalized.length >= 6 && normalized !== trimmed) {
      out = out.split(normalized).join("[REDACTED_CLAIM_SECRET]");
    }
  }
  out = out.replace(/([?&](?:setup_code|setupCode|claim_token|launch_secret)=)[^&#\s]+/gi, "$1[REDACTED]");
  return out;
}

/**
 * Exclusive atomic installation claim coordinator supporting:
 * 1. Verified LAN setup code (high-entropy, single-use, 10m TTL, max 5 attempts)
 * 2. Local loopback / SSH launch credential (single-use, LAN remains OFF)
 *
 * Guarantees race exclusivity (LAN vs SSH racing commits at most one),
 * blocks claiming over pre-existing unmanaged/legacy data, and closes the
 * setup listener automatically on expiry or successful claim (ADR 008, MNE-868).
 */
export class ApplianceClaimManager {
  readonly profileStore: ProfileStore;
  readonly auditLog: AuditLog;

  private readonly setupCodeTtlMs: number;
  private readonly localCredentialTtlMs: number;
  private readonly maxSetupCodeAttempts: number;
  private readonly onSetupListenerStateChanged?: (open: boolean, reason: string) => void;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();

  private activeLanCode: ActiveLanSetupCodeRecord | null = null;
  private activeLocalCredential: ActiveLocalCredentialRecord | null = null;
  private setupListenerOpen = false;
  private claimCommitted = false;

  constructor(options: ApplianceClaimManagerOptions) {
    this.profileStore = options.profileStore;
    this.auditLog = options.auditLog ?? options.profileStore.auditLog;
    this.setupCodeTtlMs = Math.max(1_000, options.setupCodeTtlMs ?? DEFAULT_LAN_SETUP_CODE_TTL_MS);
    this.localCredentialTtlMs = Math.max(
      1_000,
      options.localCredentialTtlMs ?? DEFAULT_LOCAL_LAUNCH_CREDENTIAL_TTL_MS,
    );
    this.maxSetupCodeAttempts = Math.max(
      1,
      options.maxSetupCodeAttempts ?? MAX_LAN_SETUP_CODE_ATTEMPTS,
    );
    this.onSetupListenerStateChanged = options.onSetupListenerStateChanged;
    this.now = options.now ?? (() => Date.now());
  }

  private assertCanAcceptClaim(): void {
    const reg = this.profileStore.loadRegistry();
    if (this.claimCommitted || reg.setupState === "claimed" || reg.profiles.length > 0) {
      throw new ClaimError(
        "installation_already_claimed",
        "This installation has already been claimed.",
        409,
      );
    }
    if (!this.profileStore.hasRegistryFile() && this.profileStore.hasExistingUnmanagedData()) {
      throw new ClaimError(
        "migration_or_recovery_required",
        "Existing local vault or connector data was detected without a claimed registry; enter legacy migration or recovery instead of clean claim.",
        409,
      );
    }
    if (this.profileStore.hasRegistryFile() && reg.profiles.length === 0 && this.profileStore.hasExistingUnmanagedData()) {
      throw new ClaimError(
        "migration_or_recovery_required",
        "Registry is empty while existing profile/legacy data is present on disk; enter recovery instead of clean claim.",
        409,
      );
    }
  }

  private setSetupListenerOpen(open: boolean, reason: string): void {
    if (this.setupListenerOpen !== open) {
      this.setupListenerOpen = open;
      this.onSetupListenerStateChanged?.(open, reason);
    }
  }

  isSetupListenerOpen(): boolean {
    if (this.setupListenerOpen && this.activeLanCode && this.now() >= this.activeLanCode.expiresAtMs) {
      this.activeLanCode = null;
      this.setSetupListenerOpen(false, "setup_code_expired");
    }
    return this.setupListenerOpen;
  }

  /**
   * Issues a fresh high-entropy LAN setup code (10-minute TTL, max 5 attempts),
   * immediately invalidating any prior setup code.
   */
  async issueLanSetupCode(): Promise<IssuedLanSetupCode> {
    return await this.mutex.runExclusive(() => {
      this.assertCanAcceptClaim();

      if (this.activeLanCode && !this.activeLanCode.consumed) {
        this.auditLog.append({
          actorProfileId: "system",
          action: "appliance.setup_code_revoked",
          outcome: "success",
          metadata: { reason: "reissued" },
        });
      }

      const code = generateHighEntropySetupCode();
      const nowMs = this.now();
      const expiresAtMs = nowMs + this.setupCodeTtlMs;
      this.activeLanCode = {
        codeHash: sha256Hex(normalizeSetupCode(code)),
        issuedAtMs: nowMs,
        expiresAtMs,
        attemptsUsed: 0,
        maxAttempts: this.maxSetupCodeAttempts,
        consumed: false,
      };
      this.setSetupListenerOpen(true, "setup_code_issued");

      this.auditLog.append({
        actorProfileId: "system",
        action: "appliance.setup_code_issued",
        outcome: "success",
        metadata: {
          ttlSec: Math.round(this.setupCodeTtlMs / 1000),
          maxAttempts: this.maxSetupCodeAttempts,
        },
      });

      return {
        code,
        issuedAtIso: new Date(nowMs).toISOString(),
        expiresAtIso: new Date(expiresAtMs).toISOString(),
        maxAttempts: this.maxSetupCodeAttempts,
      };
    });
  }

  /**
   * Issues a short-lived single-use local loopback / SSH launch credential over
   * a trusted local CLI or pipe. Does NOT enable LAN access.
   */
  async issueLocalLaunchCredential(): Promise<IssuedLocalLaunchCredential> {
    return await this.mutex.runExclusive(() => {
      this.assertCanAcceptClaim();

      const credential = crypto.randomBytes(32).toString("base64url");
      const nowMs = this.now();
      const expiresAtMs = nowMs + this.localCredentialTtlMs;
      this.activeLocalCredential = {
        credentialHash: sha256Hex(credential),
        issuedAtMs: nowMs,
        expiresAtMs,
        consumed: false,
      };

      return {
        credential,
        issuedAtIso: new Date(nowMs).toISOString(),
        expiresAtIso: new Date(expiresAtMs).toISOString(),
      };
    });
  }

  /**
   * Atomically attempts to claim the installation via either LAN setup code or
   * local loopback/SSH launch credential. Serialized under mutex so concurrent
   * LAN + SSH claims admit at most one winner.
   */
  async claimInstallation(input: ClaimInstallationInput): Promise<ClaimInstallationResult> {
    return await this.mutex.runExclusive(async () => {
      try {
        this.assertCanAcceptClaim();
      } catch (err) {
        this.auditLog.append({
          actorProfileId: "unclaimed",
          action: "appliance.claim_rejected",
          outcome: "denied",
          metadata: {
            path: input.path,
            reason: err instanceof ClaimError ? err.code : "precondition_failed",
          },
        });
        throw err;
      }

      if (input.expectedOrigin && input.origin) {
        let normalizedActual: string;
        let normalizedExpected: string;
        try {
          normalizedActual = new URL(input.origin).origin;
          normalizedExpected = new URL(input.expectedOrigin).origin;
        } catch {
          throw new ClaimError("invalid_origin", "Claim request Origin header is malformed.", 403);
        }
        if (normalizedActual !== normalizedExpected) {
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "origin_mismatch" },
          });
          throw new ClaimError(
            "origin_mismatch",
            "Claim request origin does not match expected installation origin.",
            403,
          );
        }
      } else if (input.expectedOrigin && !input.origin) {
        throw new ClaimError("missing_origin", "Claim request must include Origin header.", 403);
      }

      const nowMs = this.now();

      if (input.path === "lan_setup_code") {
        const record = this.activeLanCode;
        if (!record || record.consumed) {
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "setup_code_not_active" },
          });
          throw new ClaimError(
            "setup_code_invalid",
            "No active LAN setup code is available (or it was already consumed).",
            401,
          );
        }
        if (nowMs >= record.expiresAtMs) {
          this.activeLanCode = null;
          this.setSetupListenerOpen(false, "setup_code_expired");
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "setup_code_expired" },
          });
          throw new ClaimError(
            "setup_code_expired",
            "LAN setup code has expired; issue a new code from the appliance console.",
            401,
          );
        }
        if (record.attemptsUsed >= record.maxAttempts) {
          this.activeLanCode = null;
          this.setSetupListenerOpen(false, "setup_code_attempts_exhausted");
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "setup_code_attempts_exhausted" },
          });
          throw new ClaimError(
            "setup_code_attempts_exhausted",
            "Maximum LAN setup code attempts exceeded; issue a new code.",
            429,
          );
        }

        const candidateHash = sha256Hex(normalizeSetupCode(input.credential));
        if (!timingSafeHexEqual(candidateHash, record.codeHash)) {
          record.attemptsUsed += 1;
          if (record.attemptsUsed >= record.maxAttempts) {
            this.activeLanCode = null;
            this.setSetupListenerOpen(false, "setup_code_attempts_exhausted");
          }
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: {
              path: input.path,
              reason: "setup_code_mismatch",
              attemptsUsed: record.attemptsUsed,
              maxAttempts: record.maxAttempts,
            },
          });
          throw new ClaimError("setup_code_invalid", "Invalid LAN setup code.", 401);
        }

        record.consumed = true;
        this.activeLanCode = null;
      } else {
        const record = this.activeLocalCredential;
        if (!record || record.consumed) {
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "launch_credential_not_active" },
          });
          throw new ClaimError(
            "launch_credential_invalid",
            "Local launch credential is missing or already consumed.",
            401,
          );
        }
        if (nowMs >= record.expiresAtMs) {
          this.activeLocalCredential = null;
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "launch_credential_expired" },
          });
          throw new ClaimError(
            "launch_credential_expired",
            "Local launch credential has expired.",
            401,
          );
        }
        const candidateHash = sha256Hex(input.credential.trim());
        if (!timingSafeHexEqual(candidateHash, record.credentialHash)) {
          this.auditLog.append({
            actorProfileId: "unclaimed",
            action: "appliance.claim_rejected",
            outcome: "denied",
            metadata: { path: input.path, reason: "launch_credential_mismatch" },
          });
          throw new ClaimError("launch_credential_invalid", "Invalid local launch credential.", 401);
        }
        record.consumed = true;
        this.activeLocalCredential = null;
      }

      if (!input.boundUserId || !input.boundUserId.trim()) {
        throw new ClaimError(
          "bound_user_required",
          "Admin profile must be bound to a canonical Mnevie account during claim.",
          400,
        );
      }

      const mode: RuntimeMode = input.mode ?? "single_user";
      const lanEnabled = input.path === "lan_setup_code";
      const nowIso = new Date(nowMs).toISOString();

      await this.profileStore.setMode(mode, "system");
      await this.profileStore.updateLanConfig(
        {
          enabled: lanEnabled,
          ...(input.applianceId ? { applianceId: input.applianceId } : {}),
          ...(input.directHostname ? { directHostname: input.directHostname } : {}),
        },
        "system",
      );

      const adminProfile = await this.profileStore.createProfile({
        displayName: input.adminDisplayName.trim() || "Admin",
        avatarId: input.adminAvatarId ?? "admin",
        role: "admin",
        autoStart: true,
        boundUserId: input.boundUserId.trim(),
        status: "active",
        actorProfileId: "system",
      });

      this.claimCommitted = true;
      this.activeLanCode = null;
      this.activeLocalCredential = null;
      this.setSetupListenerOpen(false, "installation_claimed");

      const reg = this.profileStore.loadRegistry();
      this.auditLog.append({
        actorProfileId: adminProfile.profileId,
        targetProfileId: adminProfile.profileId,
        action: "appliance.claimed",
        outcome: "success",
        metadata: {
          path: input.path,
          mode,
          lanEnabled,
        },
      });

      return {
        installationId: reg.installationId,
        path: input.path,
        mode,
        lanEnabled,
        adminProfile,
        claimedAtIso: nowIso,
      };
    });
  }
}
