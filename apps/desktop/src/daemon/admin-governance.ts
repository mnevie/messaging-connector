import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AuditLog } from "./audit-log.js";
import {
  ApplianceIdentityKeyStore,
  CloudApplianceDnsClient,
} from "./appliance-tls.js";
import { ProfileRuntimeManager } from "./profile-runtime-manager.js";
import {
  AsyncMutex,
  ProfileStore,
  hashBoundUserId,
  writeFileAtomicSync0600,
  type ProfileDeletionMarker,
  type ProfileRecord,
  type ProfileRole,
} from "./profile-store.js";
import {
  DaemonSessionManager,
  SessionAuthError,
  UiCloudAuthCoordinator,
  computeOperationDigest,
  type VerifiedUiProofResult,
} from "./session-manager.js";

export class AdminGovernanceError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 403) {
    super(message);
    this.name = "AdminGovernanceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ============================================================================
// §4.3 Role Matrix Enforcement
// ============================================================================

export type AdminHostAction =
  | "view_host_health"
  | "view_coarse_profile_state"
  | "view_backup_outcome"
  | "stop_profile_runtime"
  | "restart_profile_runtime"
  | "invite_member"
  | "manage_lan_config"
  | "manage_updates"
  | "transfer_admin"
  | "remove_profile";

export type PrivateMemberAction =
  | "read_memories"
  | "read_messages"
  | "read_contacts"
  | "manage_connectors"
  | "manage_ai_grants"
  | "export_vault"
  | "restore_vault"
  | "read_private_diagnostics"
  | "run_manual_backup";

export type ProfileAction = AdminHostAction | PrivateMemberAction;

const ADMIN_HOST_ACTIONS = new Set<string>([
  "view_host_health",
  "view_coarse_profile_state",
  "view_backup_outcome",
  "stop_profile_runtime",
  "restart_profile_runtime",
  "invite_member",
  "manage_lan_config",
  "manage_updates",
  "transfer_admin",
  "remove_profile",
]);

const PRIVATE_MEMBER_ACTIONS = new Set<string>([
  "read_memories",
  "read_messages",
  "read_contacts",
  "manage_connectors",
  "manage_ai_grants",
  "export_vault",
  "restore_vault",
  "read_private_diagnostics",
  "run_manual_backup",
]);

export interface AuthorizationCheckResult {
  allowed: boolean;
  code: string;
  reason: string;
}

/**
 * Server-side enforcement of ADR 008 §4.3 Role Matrix:
 * - A Box Admin can NEVER access another member's private memories, messages,
 *   contacts, connectors, AI grants, vault exports/restores, or private diagnostics.
 * - A Box Admin CAN inspect aggregate host health, coarse profile state, backup
 *   outcomes, stop/restart runtimes, invite members, manage LAN/updates, transfer
 *   admin role, or remove profiles.
 * - A member can ONLY perform private actions on their own profile.
 */
export function authorizeProfileAction(params: {
  actorProfile: Pick<ProfileRecord, "profileId" | "role" | "status">;
  action: ProfileAction;
  targetProfileId?: string;
}): AuthorizationCheckResult {
  const { actorProfile, action, targetProfileId } = params;

  if (actorProfile.status === "deleting") {
    return {
      allowed: false,
      code: "actor_profile_deleting",
      reason: "Profile undergoing deletion cannot execute actions.",
    };
  }

  if (PRIVATE_MEMBER_ACTIONS.has(action)) {
    const resolvedTarget = targetProfileId ?? actorProfile.profileId;
    if (resolvedTarget !== actorProfile.profileId) {
      return {
        allowed: false,
        code:
          actorProfile.role === "admin"
            ? "admin_private_access_forbidden"
            : "cross_profile_access_forbidden",
        reason: `Actor "${actorProfile.profileId}" (role=${actorProfile.role}) is strictly forbidden from executing private action "${action}" on profile "${resolvedTarget}".`,
      };
    }
    return { allowed: true, code: "allowed_self_private", reason: "Owner accessing own private profile." };
  }

  if (ADMIN_HOST_ACTIONS.has(action)) {
    if (actorProfile.role !== "admin") {
      return {
        allowed: false,
        code: "admin_role_required",
        reason: `Action "${action}" requires Box Admin role.`,
      };
    }
    return { allowed: true, code: "allowed_admin_host", reason: "Box Admin authorized for host/governance action." };
  }

  return {
    allowed: false,
    code: "unknown_action_denied",
    reason: `Unknown action "${String(action)}" denied by default.`,
  };
}

export function assertProfileActionAuthorized(params: {
  actorProfile: Pick<ProfileRecord, "profileId" | "role" | "status">;
  action: ProfileAction;
  targetProfileId?: string;
}): void {
  const res = authorizeProfileAction(params);
  if (!res.allowed) {
    throw new AdminGovernanceError(res.code, res.reason, 403);
  }
}

// ============================================================================
// Local Console-Only Capability Brand (NEVER wired to HTTP/WS/MCP/Shell RPC!)
// ============================================================================

const LOCAL_CONSOLE_CAPABILITY_SYMBOL = Symbol("mnevie.local_console_capability");

export interface LocalConsoleCapability {
  readonly [LOCAL_CONSOLE_CAPABILITY_SYMBOL]: true;
  readonly baseDir: string;
  readonly acquiredAtIso: string;
  readonly operatorPid: number;
}

/**
 * Acquires a local console-only capability by verifying direct host filesystem
 * access to `<baseDir>`. Must ONLY be invoked from local CLI commands and NEVER
 * exposed over HTTP, WebSocket, MCP, or shell RPC handlers!
 */
export function acquireLocalConsoleCapability(baseDir: string): LocalConsoleCapability {
  const resolved = path.resolve(baseDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new AdminGovernanceError(
      "console_base_dir_inaccessible",
      `Local console succession requires direct host filesystem access to "${resolved}".`,
      403,
    );
  }
  fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
  return Object.freeze({
    [LOCAL_CONSOLE_CAPABILITY_SYMBOL]: true as const,
    baseDir: resolved,
    acquiredAtIso: new Date().toISOString(),
    operatorPid: process.pid,
  });
}

function assertLocalConsoleCapability(
  capability: unknown,
  expectedBaseDir: string,
): LocalConsoleCapability {
  if (
    !capability ||
    typeof capability !== "object" ||
    !(LOCAL_CONSOLE_CAPABILITY_SYMBOL in capability) ||
    (capability as LocalConsoleCapability)[LOCAL_CONSOLE_CAPABILITY_SYMBOL] !== true
  ) {
    throw new AdminGovernanceError(
      "local_console_only",
      "Last-admin succession is strictly restricted to the local host console CLI and cannot be invoked remotely.",
      403,
    );
  }
  const cap = capability as LocalConsoleCapability;
  if (path.resolve(cap.baseDir) !== path.resolve(expectedBaseDir)) {
    throw new AdminGovernanceError(
      "console_capability_mismatch",
      "Local console capability does not match this installation directory.",
      403,
    );
  }
  return cap;
}

// ============================================================================
// Invitations, Succession, Removal Notices & Governance Manager
// ============================================================================

export const DEFAULT_INVITATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface PersistedInvitationRecord {
  invitationId: string;
  tokenSha256: string;
  role: ProfileRole;
  createdByProfileId: string;
  createdAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
  revokedAtMs: number | null;
  redeemedProfileId: string | null;
}

export interface IssuedInvitation {
  invitationId: string;
  inviteToken: string;
  role: ProfileRole;
  expiresAtIso: string;
}

export interface PendingAdminTransferRecord {
  transferId: string;
  fromAdminProfileId: string;
  toMemberProfileId: string;
  acceptanceTokenSha256: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface SignedRemovalNoticePayload {
  schemaVersion: 1;
  eventId: string;
  installationId: string;
  applianceId: string | null;
  profileId: string;
  deviceId: string;
  boundUserIdHash: string | null;
  removedAtIso: string;
  finalBackupOutcome: "succeeded" | "failed" | "not_configured";
  signatureB64Url: string | null;
}

export interface PersistedRemovalNoticeQueueItem {
  payload: SignedRemovalNoticePayload;
  queuedAtIso: string;
  attempts: number;
  lastError: string | null;
  deliveredAtIso: string | null;
}

export interface ImmediateProfileRemovalResult {
  profileId: string;
  removed: true;
  finalBackupOutcome: "succeeded" | "failed" | "not_configured";
  deletionMarker: ProfileDeletionMarker;
  removalNotice: SignedRemovalNoticePayload;
  removalNoticeDelivered: boolean;
  slotReleasedImmediately: true;
}

export interface AdminGovernanceManagerOptions {
  profileStore: ProfileStore;
  runtimeManager: ProfileRuntimeManager;
  sessionManager: DaemonSessionManager;
  cloudAuth: UiCloudAuthCoordinator;
  auditLog?: AuditLog;
  keyStore?: ApplianceIdentityKeyStore;
  dnsClient?: Pick<CloudApplianceDnsClient, "sendRemovalNotice">;
  revokeProfileAiGrants?: (profileId: string) => Promise<void> | void;
  managedBackupConfigured?: (profileId: string) => Promise<boolean> | boolean;
  runManagedBackupForProfile?: (
    profileId: string,
  ) => Promise<"succeeded" | "failed" | "not_configured">;
  invitationTtlMs?: number;
  now?: () => number;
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
 * Enforces Box Admin governance (ADR 008 Phase 3, MNE-871):
 * - §4.3 Role Matrix isolation
 * - Single-use expiring invitations with atomic 10-slot reservation
 * - Last-admin protection & two-step role transfer (step-up + recipient acceptance)
 * - Local console-only last-admin succession (never over HTTP/WS/MCP)
 * - Immediate Admin Profile Removal (D11) with final backup, immediate key/file
 *   erasure, immediate 10-profile slot release, signed removal-notice queue &
 *   startup crash-resumption before autostart.
 */
export class AdminGovernanceManager {
  readonly profileStore: ProfileStore;
  readonly runtimeManager: ProfileRuntimeManager;
  readonly sessionManager: DaemonSessionManager;
  readonly cloudAuth: UiCloudAuthCoordinator;
  readonly auditLog: AuditLog;
  readonly invitationsPath: string;
  readonly removalNoticesDir: string;

  private readonly keyStore?: ApplianceIdentityKeyStore;
  private readonly dnsClient?: Pick<CloudApplianceDnsClient, "sendRemovalNotice">;
  private readonly revokeProfileAiGrants?: (profileId: string) => Promise<void> | void;
  private readonly managedBackupConfigured?: (profileId: string) => Promise<boolean> | boolean;
  private readonly runManagedBackupForProfile?: (
    profileId: string,
  ) => Promise<"succeeded" | "failed" | "not_configured">;
  private readonly invitationTtlMs: number;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();

  private readonly pendingTransfers = new Map<string, PendingAdminTransferRecord>();
  private readonly suspendedAdminsForSuccession = new Set<string>();

  constructor(options: AdminGovernanceManagerOptions) {
    this.profileStore = options.profileStore;
    this.runtimeManager = options.runtimeManager;
    this.sessionManager = options.sessionManager;
    this.cloudAuth = options.cloudAuth;
    this.auditLog = options.auditLog ?? options.profileStore.auditLog;
    this.invitationsPath = path.join(this.profileStore.baseDir, "state", "invitations.json");
    this.removalNoticesDir = path.join(this.profileStore.baseDir, "state", "removal-notices");
    this.keyStore = options.keyStore;
    this.dnsClient = options.dnsClient;
    this.revokeProfileAiGrants = options.revokeProfileAiGrants;
    this.managedBackupConfigured = options.managedBackupConfigured;
    this.runManagedBackupForProfile = options.runManagedBackupForProfile;
    this.invitationTtlMs = Math.max(1_000, options.invitationTtlMs ?? DEFAULT_INVITATION_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  private loadInvitations(): PersistedInvitationRecord[] {
    if (!fs.existsSync(this.invitationsPath)) {
      return [];
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.invitationsPath, "utf8")) as {
        invitations?: PersistedInvitationRecord[];
      };
      return Array.isArray(parsed.invitations) ? parsed.invitations.map((i) => ({ ...i })) : [];
    } catch {
      return [];
    }
  }

  private saveInvitations(invitations: PersistedInvitationRecord[]): void {
    writeFileAtomicSync0600(
      this.invitationsPath,
      `${JSON.stringify({ schemaVersion: 1, invitations }, null, 2)}\n`,
    );
  }

  private requireProfile(profileId: string): ProfileRecord {
    const profile = this.profileStore.getProfile(profileId);
    if (!profile) {
      throw new AdminGovernanceError("profile_not_found", `Profile "${profileId}" not found.`, 404);
    }
    return profile;
  }

  private countActiveAdmins(): number {
    return this.profileStore
      .listProfiles()
      .filter((p) => p.role === "admin" && p.status !== "deleting").length;
  }

  // --------------------------------------------------------------------------
  // Coarse Admin Overview (Strictly Content-Free per §4.3)
  // --------------------------------------------------------------------------

  getCoarseProfileStatesForAdmin(actorProfileId: string): Array<{
    profileId: string;
    displayName: string;
    avatarId: string;
    role: ProfileRole;
    status: ProfileRecord["status"];
    runtimeState: string;
    quarantined: boolean;
  }> {
    const actor = this.requireProfile(actorProfileId);
    assertProfileActionAuthorized({ actorProfile: actor, action: "view_coarse_profile_state" });
    const snapshots = new Map(
      this.runtimeManager.listSnapshots().map((s) => [s.profileId, s]),
    );
    return this.profileStore.listProfiles().map((p) => ({
      profileId: p.profileId,
      displayName: p.displayName,
      avatarId: p.avatarId,
      role: p.role,
      status: p.status,
      runtimeState: snapshots.get(p.profileId)?.state ?? "stopped",
      quarantined: snapshots.get(p.profileId)?.quarantined ?? false,
    }));
  }

  // --------------------------------------------------------------------------
  // Invitations (Single-Use, Expiring, Atomic 10-Slot Reservation)
  // --------------------------------------------------------------------------

  private async verifyStepUpForOperation(params: {
    stepUpProofToken?: string;
    verifiedStepUpProof?: VerifiedUiProofResult;
    expectedBoundUserId?: string;
    expectedTargetProfileId?: string;
    expectedOperationDigest: string;
  }): Promise<void> {
    if (params.stepUpProofToken) {
      await this.cloudAuth.verifyAndConsumeSignedProof({
        proofToken: params.stepUpProofToken,
        expectedPurpose: "ui_step_up",
        expectedBoundUserId: params.expectedBoundUserId,
        expectedTargetProfileId: params.expectedTargetProfileId,
        expectedOperationDigest: params.expectedOperationDigest,
      });
      return;
    }
    const verified = params.verifiedStepUpProof;
    if (!verified) {
      throw new SessionAuthError(
        "step_up_required",
        "Fresh Mnevie Cloud step-up authentication proof is required for this operation.",
        401,
      );
    }
    if (verified.purpose !== "ui_step_up") {
      throw new SessionAuthError(
        "proof_purpose_mismatch",
        `Verified proof purpose "${verified.purpose}" cannot be used for "ui_step_up".`,
        403,
      );
    }
    if (Date.parse(verified.expiresAtIso) <= this.now()) {
      throw new SessionAuthError("proof_expired", "Step-up proof has expired.", 401);
    }
    if (params.expectedBoundUserId && verified.canonicalUserId !== params.expectedBoundUserId) {
      throw new SessionAuthError(
        "proof_user_mismatch",
        "Authenticated Mnevie account does not match actor profile.",
        403,
      );
    }
    if (
      params.expectedTargetProfileId &&
      verified.targetProfileId !== params.expectedTargetProfileId
    ) {
      throw new SessionAuthError(
        "proof_target_profile_mismatch",
        "Step-up proof is not bound to the exact target profile.",
        403,
      );
    }
    if (verified.operationDigest !== params.expectedOperationDigest) {
      throw new SessionAuthError(
        "proof_operation_mismatch",
        "Step-up proof operation digest does not match the requested operation.",
        403,
      );
    }
  }

  async createInvitation(params: {
    actorProfileId: string;
    stepUpProofToken?: string;
    verifiedStepUpProof?: VerifiedUiProofResult;
    role?: ProfileRole;
    ttlMs?: number;
  }): Promise<IssuedInvitation> {
    const actor = this.requireProfile(params.actorProfileId);
    assertProfileActionAuthorized({ actorProfile: actor, action: "invite_member" });

    const role: ProfileRole = params.role ?? "member";
    const operationDigest = computeOperationDigest("invite_member", { role });
    await this.verifyStepUpForOperation({
      stepUpProofToken: params.stepUpProofToken,
      verifiedStepUpProof: params.verifiedStepUpProof,
      expectedBoundUserId: actor.boundUserId ?? undefined,
      expectedOperationDigest: operationDigest,
    });

    return await this.mutex.runExclusive(() => {
      const reg = this.profileStore.loadRegistry();
      if (reg.mode !== "family") {
        throw new AdminGovernanceError(
          "family_mode_required",
          "Invitations are only available in family mode.",
          409,
        );
      }

      const inviteToken = `mnevie_inv_${crypto.randomBytes(24).toString("base64url")}`;
      const nowMs = this.now();
      const ttl = Math.max(1_000, params.ttlMs ?? this.invitationTtlMs);
      const record: PersistedInvitationRecord = {
        invitationId: crypto.randomUUID(),
        tokenSha256: sha256Hex(inviteToken),
        role,
        createdByProfileId: actor.profileId,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + ttl,
        consumedAtMs: null,
        revokedAtMs: null,
        redeemedProfileId: null,
      };
      const all = this.loadInvitations();
      all.push(record);
      this.saveInvitations(all);

      this.auditLog.append({
        actorProfileId: actor.profileId,
        action: "profile.invitation_created",
        outcome: "success",
        metadata: { role, invitationId: record.invitationId },
      });

      return {
        invitationId: record.invitationId,
        inviteToken,
        role,
        expiresAtIso: new Date(record.expiresAtMs).toISOString(),
      };
    });
  }

  async redeemInvitation(params: {
    inviteToken: string;
    displayName: string;
    avatarId?: string;
    boundUserId: string;
    /** Optional async hook executed while the slot reservation is held (e.g., cloud enrollment). */
    onSlotReservedBeforeCommit?: (profileId: string) => Promise<void> | void;
  }): Promise<ProfileRecord> {
    // Step 1: validate invitation & atomically claim it + reserve 1 of 10 slots under mutex.
    const { invitationId, role, reservation } = await this.mutex.runExclusive(async () => {
      const nowMs = this.now();
      const all = this.loadInvitations();
      const hash = sha256Hex(params.inviteToken.trim());
      const inv = all.find((i) => timingSafeHexEqual(i.tokenSha256, hash));
      if (!inv) {
        throw new AdminGovernanceError("invitation_invalid", "Invalid invitation token.", 401);
      }
      if (inv.revokedAtMs !== null) {
        throw new AdminGovernanceError("invitation_revoked", "Invitation has been revoked.", 401);
      }
      if (inv.consumedAtMs !== null) {
        throw new AdminGovernanceError("invitation_already_used", "Invitation has already been redeemed.", 409);
      }
      if (nowMs >= inv.expiresAtMs) {
        throw new AdminGovernanceError("invitation_expired", "Invitation has expired.", 401);
      }

      const slot = await this.profileStore.reserveProfileSlot({
        role: inv.role,
        reason: `invitation:${inv.invitationId}`,
      });

      inv.consumedAtMs = nowMs;
      this.saveInvitations(all);
      return { invitationId: inv.invitationId, role: inv.role, reservation: slot };
    });

    try {
      await params.onSlotReservedBeforeCommit?.(reservation.profileId);
      const created = await this.profileStore.commitProfileReservation(reservation.reservationId, {
        profileId: reservation.profileId,
        displayName: params.displayName,
        avatarId: params.avatarId,
        role,
        boundUserId: params.boundUserId,
        actorProfileId: reservation.profileId,
      });

      await this.mutex.runExclusive(() => {
        const all = this.loadInvitations();
        const inv = all.find((i) => i.invitationId === invitationId);
        if (inv) {
          inv.redeemedProfileId = created.profileId;
          this.saveInvitations(all);
        }
      });

      this.auditLog.append({
        actorProfileId: created.profileId,
        targetProfileId: created.profileId,
        action: "profile.invitation_redeemed",
        outcome: "success",
        metadata: { invitationId, role: created.role },
      });

      return created;
    } catch (err) {
      await this.profileStore.releaseProfileReservation(reservation.reservationId);
      throw err;
    }
  }

  // --------------------------------------------------------------------------
  // Last-Admin Protection & Two-Step Role Transfer
  // --------------------------------------------------------------------------

  async demoteAdmin(params: {
    actorProfileId: string;
    targetProfileId: string;
    stepUpProofToken: string;
  }): Promise<ProfileRecord> {
    const actor = this.requireProfile(params.actorProfileId);
    assertProfileActionAuthorized({
      actorProfile: actor,
      action: "transfer_admin",
      targetProfileId: params.targetProfileId,
    });
    const target = this.requireProfile(params.targetProfileId);
    if (target.role === "admin" && this.countActiveAdmins() <= 1) {
      throw new AdminGovernanceError(
        "last_admin_protected",
        "Cannot demote the last Box Admin on this installation.",
        409,
      );
    }

    const opDigest = computeOperationDigest("demote_admin", {
      targetProfileId: params.targetProfileId,
    });
    await this.cloudAuth.verifyAndConsumeSignedProof({
      proofToken: params.stepUpProofToken,
      expectedPurpose: "ui_step_up",
      expectedBoundUserId: actor.boundUserId ?? undefined,
      expectedTargetProfileId: params.targetProfileId,
      expectedOperationDigest: opDigest,
    });

    return await this.profileStore.updateProfile(
      params.targetProfileId,
      { role: "member" },
      actor.profileId,
    );
  }

  async initiateAdminRoleTransfer(params: {
    actorProfileId: string;
    targetMemberProfileId: string;
    stepUpProofToken?: string;
    verifiedStepUpProof?: VerifiedUiProofResult;
    ttlMs?: number;
  }): Promise<{ transferId: string; acceptanceToken: string; expiresAtIso: string }> {
    const actor = this.requireProfile(params.actorProfileId);
    assertProfileActionAuthorized({
      actorProfile: actor,
      action: "transfer_admin",
      targetProfileId: params.targetMemberProfileId,
    });
    const target = this.requireProfile(params.targetMemberProfileId);
    if (target.profileId === actor.profileId) {
      throw new AdminGovernanceError(
        "invalid_transfer_target",
        "Cannot transfer Box Admin role to yourself.",
        400,
      );
    }
    if (!target.boundUserId) {
      throw new AdminGovernanceError(
        "target_not_cloud_bound",
        "Recipient must be bound to a canonical Mnevie account before accepting Box Admin role.",
        409,
      );
    }

    const opDigest = computeOperationDigest("transfer_admin", {
      targetProfileId: target.profileId,
    });
    await this.verifyStepUpForOperation({
      stepUpProofToken: params.stepUpProofToken,
      verifiedStepUpProof: params.verifiedStepUpProof,
      expectedBoundUserId: actor.boundUserId ?? undefined,
      expectedTargetProfileId: target.profileId,
      expectedOperationDigest: opDigest,
    });

    const acceptanceToken = crypto.randomBytes(24).toString("base64url");
    const nowMs = this.now();
    const ttl = Math.max(1_000, params.ttlMs ?? 15 * 60 * 1000);
    const transfer: PendingAdminTransferRecord = {
      transferId: crypto.randomUUID(),
      fromAdminProfileId: actor.profileId,
      toMemberProfileId: target.profileId,
      acceptanceTokenSha256: sha256Hex(acceptanceToken),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttl,
    };
    this.pendingTransfers.set(transfer.transferId, transfer);

    return {
      transferId: transfer.transferId,
      acceptanceToken,
      expiresAtIso: new Date(transfer.expiresAtMs).toISOString(),
    };
  }

  async acceptAdminRoleTransfer(params: {
    transferId: string;
    recipientProfileId: string;
    acceptanceToken: string;
    demotePreviousAdmin?: boolean;
  }): Promise<{ newAdmin: ProfileRecord; previousAdmin: ProfileRecord }> {
    return await this.mutex.runExclusive(async () => {
      const pending = this.pendingTransfers.get(params.transferId);
      if (!pending) {
        throw new AdminGovernanceError(
          "transfer_not_found",
          "Admin role transfer request not found or already completed.",
          404,
        );
      }
      if (this.now() >= pending.expiresAtMs) {
        this.pendingTransfers.delete(params.transferId);
        throw new AdminGovernanceError(
          "transfer_expired",
          "Admin role transfer request has expired.",
          401,
        );
      }
      if (pending.toMemberProfileId !== params.recipientProfileId) {
        throw new AdminGovernanceError(
          "transfer_recipient_mismatch",
          "Only the designated recipient profile may accept this Box Admin role transfer.",
          403,
        );
      }
      if (!timingSafeHexEqual(sha256Hex(params.acceptanceToken.trim()), pending.acceptanceTokenSha256)) {
        throw new AdminGovernanceError(
          "transfer_acceptance_invalid",
          "Invalid admin role transfer acceptance token.",
          401,
        );
      }

      const newAdmin = await this.profileStore.updateProfile(
        pending.toMemberProfileId,
        { role: "admin" },
        pending.toMemberProfileId,
      );
      let previousAdmin = this.requireProfile(pending.fromAdminProfileId);
      if (params.demotePreviousAdmin) {
        previousAdmin = await this.profileStore.updateProfile(
          pending.fromAdminProfileId,
          { role: "member" },
          pending.toMemberProfileId,
        );
      }

      this.pendingTransfers.delete(params.transferId);
      this.auditLog.append({
        actorProfileId: pending.fromAdminProfileId,
        targetProfileId: newAdmin.profileId,
        action: "profile.admin_transferred",
        outcome: "success",
        metadata: { demotedPreviousAdmin: Boolean(params.demotePreviousAdmin) },
      });

      return { newAdmin, previousAdmin };
    });
  }

  // --------------------------------------------------------------------------
  // Local Console-Only Last-Admin Succession (NEVER over HTTP/WS/MCP/Shell RPC)
  // --------------------------------------------------------------------------

  async consoleRecoverLastAdmin(params: {
    consoleCapability: LocalConsoleCapability;
    oldAdminProfileId: string;
    replacementProfileId: string;
  }): Promise<{ suspendedOldAdmin: ProfileRecord; pendingReplacement: ProfileRecord }> {
    assertLocalConsoleCapability(params.consoleCapability, this.profileStore.baseDir);

    return await this.mutex.runExclusive(async () => {
      const oldAdmin = this.requireProfile(params.oldAdminProfileId);
      const replacement = this.requireProfile(params.replacementProfileId);
      if (oldAdmin.role !== "admin") {
        throw new AdminGovernanceError(
          "target_not_admin",
          `Profile "${oldAdmin.profileId}" is not currently a Box Admin.`,
          400,
        );
      }
      if (oldAdmin.profileId === replacement.profileId) {
        throw new AdminGovernanceError(
          "invalid_succession_target",
          "Replacement admin must be a distinct profile.",
          400,
        );
      }

      // Suspend old admin immediately & invalidate all stale sessions.
      this.sessionManager.lockProfile(oldAdmin.profileId);
      this.sessionManager.lockProfile(replacement.profileId);
      await this.runtimeManager.stopProfile(oldAdmin.profileId, "local_console").catch(() => {});
      const suspendedOldAdmin = await this.profileStore.updateProfile(
        oldAdmin.profileId,
        { status: "stopped", autoStart: false },
        "local_console",
      );
      this.suspendedAdminsForSuccession.add(oldAdmin.profileId);

      // If replacement already has cloud binding, complete promotion; otherwise wait for cloud binding.
      let pendingReplacement = replacement;
      if (replacement.boundUserId) {
        pendingReplacement = await this.profileStore.updateProfile(
          replacement.profileId,
          { role: "admin" },
          "local_console",
        );
        await this.profileStore.updateProfile(
          oldAdmin.profileId,
          { role: "member" },
          "local_console",
        );
        this.suspendedAdminsForSuccession.delete(oldAdmin.profileId);
      }

      this.auditLog.append({
        actorProfileId: "local_console",
        targetProfileId: replacement.profileId,
        action: "profile.last_admin_console_recovered",
        outcome: "success",
        metadata: {
          oldAdminProfileId: oldAdmin.profileId,
          awaitingCloudBinding: !replacement.boundUserId,
        },
      });

      return { suspendedOldAdmin, pendingReplacement };
    });
  }

  async completeConsoleSuccessionCloudBinding(params: {
    oldAdminProfileId: string;
    replacementProfileId: string;
    boundUserId: string;
  }): Promise<{ newAdmin: ProfileRecord; formerAdmin: ProfileRecord }> {
    return await this.mutex.runExclusive(async () => {
      if (!this.suspendedAdminsForSuccession.has(params.oldAdminProfileId)) {
        throw new AdminGovernanceError(
          "no_pending_console_succession",
          "No pending local-console succession exists for that admin profile.",
          409,
        );
      }
      const bound = await this.profileStore.updateProfile(
        params.replacementProfileId,
        { boundUserId: params.boundUserId, role: "admin" },
        "local_console",
      );
      const former = await this.profileStore.updateProfile(
        params.oldAdminProfileId,
        { role: "member" },
        "local_console",
      );
      this.suspendedAdminsForSuccession.delete(params.oldAdminProfileId);
      this.sessionManager.lockProfile(params.oldAdminProfileId);
      return { newAdmin: bound, formerAdmin: former };
    });
  }

  isAdminSuspendedForSuccession(profileId: string): boolean {
    return this.suspendedAdminsForSuccession.has(profileId);
  }

  // --------------------------------------------------------------------------
  // Immediate Admin Profile Removal (ADR 008 D11)
  // --------------------------------------------------------------------------

  async removeProfileImmediately(params: {
    actorProfileId: string;
    targetProfileId: string;
    stepUpProofToken?: string;
    verifiedStepUpProof?: VerifiedUiProofResult;
    typedProfileNameConfirmation: string;
    /** Optional crash injection hook for verifying startup crash-recovery resumption. */
    onAfterMarkerCommitted?: () => void;
  }): Promise<ImmediateProfileRemovalResult> {
    const actor = this.requireProfile(params.actorProfileId);
    assertProfileActionAuthorized({
      actorProfile: actor,
      action: "remove_profile",
      targetProfileId: params.targetProfileId,
    });

    const target = this.requireProfile(params.targetProfileId);

    // 1. Last-admin protection
    if (target.role === "admin" && this.countActiveAdmins() <= 1) {
      throw new AdminGovernanceError(
        "last_admin_protected",
        "Cannot remove the last Box Admin on this installation.",
        409,
      );
    }

    // 2. Typed exact display name confirmation
    if (params.typedProfileNameConfirmation.trim() !== target.displayName.trim()) {
      throw new AdminGovernanceError(
        "confirmation_name_mismatch",
        `Typed confirmation must exactly match profile name "${target.displayName}".`,
        400,
      );
    }

    // 3. Fresh step-up proof strictly bound to exact targetProfileId + operationDigest
    const operationDigest = computeOperationDigest("remove_profile", {
      targetProfileId: target.profileId,
      displayName: target.displayName,
    });
    await this.verifyStepUpForOperation({
      stepUpProofToken: params.stepUpProofToken,
      verifiedStepUpProof: params.verifiedStepUpProof,
      expectedBoundUserId: actor.boundUserId ?? undefined,
      expectedTargetProfileId: target.profileId,
      expectedOperationDigest: operationDigest,
    });

    this.auditLog.append({
      actorProfileId: actor.profileId,
      targetProfileId: target.profileId,
      action: "profile.removal_started",
      outcome: "success",
    });

    // 4. Commit durable deletion marker FIRST (status="deleting") so mid-flight crash finishes erasure on boot.
    await this.profileStore.markProfileDeleting(target.profileId, actor.profileId);

    return await this.executeProfileErasureAndNotify({
      target,
      actorProfileId: actor.profileId,
      onAfterMarkerCommitted: params.onAfterMarkerCommitted,
    });
  }

  private async executeProfileErasureAndNotify(params: {
    target: Pick<ProfileRecord, "profileId" | "deviceId" | "displayName" | "boundUserId">;
    actorProfileId: string;
    onAfterMarkerCommitted?: () => void;
  }): Promise<ImmediateProfileRemovalResult> {
    const { target, actorProfileId } = params;

    // Step 2 (D11): Fence profile — revoke sessions & AI grants, block capture/processing,
    // stop connectors, release writer lease, checkpoint SQLite cleanly through owning Brain.
    this.sessionManager.lockProfile(target.profileId);
    this.sessionManager.forgetProfileFromAllBrowsers(target.profileId);
    await this.revokeProfileAiGrants?.(target.profileId);

    const handle = this.runtimeManager.getWorkerHandle(target.profileId);
    if (handle) {
      await handle.setPauseMode?.("paused_all").catch(() => {});
      await handle.stopConnectors?.().catch(() => {});
      await handle.releaseWriterLease?.().catch(() => {});
      await handle.checkpointVault?.().catch(() => {});
    }

    // Step 3 (D11): If managed cloud backup is configured, run one final managed backup
    // BEFORE stopping Brain & erasing keys, recording ONLY the coarse outcome for the admin.
    let finalBackupOutcome: "succeeded" | "failed" | "not_configured" = "not_configured";
    try {
      const configured = this.managedBackupConfigured
        ? await this.managedBackupConfigured(target.profileId)
        : Boolean(this.runManagedBackupForProfile || handle?.runFinalManagedBackup);
      if (configured) {
        if (this.runManagedBackupForProfile) {
          finalBackupOutcome = await this.runManagedBackupForProfile(target.profileId);
        } else if (handle?.runFinalManagedBackup) {
          finalBackupOutcome = await handle.runFinalManagedBackup();
        }
      }
    } catch {
      finalBackupOutcome = "failed";
    }

    params.onAfterMarkerCommitted?.();

    // Step 4 (D11): Stop Brain, immediately erase local keys, profile files, temp exports,
    // and Organizer partition, and immediately free the slot in the 10-profile limit!
    if (handle) {
      await handle.stop().catch(() => {});
    }
    this.runtimeManager.eraseProfileLocalFiles(target.profileId);

    const deletionMarker = await this.profileStore.finalizeProfileDeletion(
      target.profileId,
      finalBackupOutcome,
    );

    // Step 5 (D11): Queue minimal signed removal notice OUTSIDE erased profile (zero credentials)
    // and deliver immediately or keep queued for retry on reconnect.
    const notice = await this.createAndQueueRemovalNotice({
      profileId: target.profileId,
      deviceId: target.deviceId,
      boundUserId: target.boundUserId,
      finalBackupOutcome,
    });
    const delivered = await this.tryDeliverRemovalNotice(notice.eventId);

    this.auditLog.append({
      actorProfileId,
      targetProfileId: target.profileId,
      action: "profile.removed",
      outcome: "success",
      metadata: {
        finalBackupOutcome,
        removalNoticeDelivered: delivered,
      },
    });

    return {
      profileId: target.profileId,
      removed: true,
      finalBackupOutcome,
      deletionMarker,
      removalNotice: notice,
      removalNoticeDelivered: delivered,
      slotReleasedImmediately: true,
    };
  }

  /**
   * Startup crash-recovery pass: MUST run BEFORE `autostartEligibleProfiles()`!
   * Finishes erasure and slot release for any profile left in `deleting` state or
   * with an incomplete durable deletion marker.
   */
  async resumeInterruptedProfileDeletions(): Promise<string[]> {
    const completedIds: string[] = [];
    const profiles = this.profileStore.listProfiles();
    const markers = this.profileStore.listDeletionMarkers();

    const pendingIds = new Set<string>();
    for (const p of profiles) {
      if (p.status === "deleting") {
        pendingIds.add(p.profileId);
      }
    }
    for (const m of markers) {
      if (!m.erasureCompleted || profiles.some((p) => p.profileId === m.profileId)) {
        pendingIds.add(m.profileId);
      }
    }

    for (const profileId of pendingIds) {
      const profile = this.profileStore.getProfile(profileId);
      const marker = this.profileStore.getDeletionMarker(profileId);
      const target = {
        profileId,
        deviceId: profile?.deviceId ?? marker?.deviceId ?? "unknown",
        displayName: profile?.displayName ?? marker?.displayName ?? "Removed Profile",
        boundUserId: profile?.boundUserId ?? null,
      };
      await this.executeProfileErasureAndNotify({
        target,
        actorProfileId: marker?.actorProfileId ?? "system",
      });
      completedIds.push(profileId);
    }

    return completedIds;
  }

  // --------------------------------------------------------------------------
  // Minimal Signed Removal Notice Queue (`<baseDir>/state/removal-notices/`)
  // --------------------------------------------------------------------------

  private removalNoticePath(eventId: string): string {
    return path.join(this.removalNoticesDir, `${eventId}.json`);
  }

  private async createAndQueueRemovalNotice(params: {
    profileId: string;
    deviceId: string;
    boundUserId: string | null;
    finalBackupOutcome: "succeeded" | "failed" | "not_configured";
  }): Promise<SignedRemovalNoticePayload> {
    const reg = this.profileStore.loadRegistry();
    const eventId = crypto.randomUUID();
    const removedAtIso = new Date(this.now()).toISOString();

    const unsignedPayload = {
      schemaVersion: 1 as const,
      eventId,
      installationId: reg.installationId,
      applianceId: reg.lanConfig.applianceId ?? null,
      profileId: params.profileId,
      deviceId: params.deviceId,
      boundUserIdHash: hashBoundUserId(params.boundUserId),
      removedAtIso,
      finalBackupOutcome: params.finalBackupOutcome,
    };

    let signatureB64Url: string | null = null;
    if (this.keyStore) {
      await this.keyStore.ensureInstallationKeypair();
      signatureB64Url = await this.keyStore.signBytes(
        Buffer.from(JSON.stringify(unsignedPayload), "utf8"),
      );
    }

    const payload: SignedRemovalNoticePayload = {
      ...unsignedPayload,
      signatureB64Url,
    };

    const queueItem: PersistedRemovalNoticeQueueItem = {
      payload,
      queuedAtIso: removedAtIso,
      attempts: 0,
      lastError: null,
      deliveredAtIso: null,
    };

    fs.mkdirSync(this.removalNoticesDir, { recursive: true, mode: 0o700 });
    writeFileAtomicSync0600(
      this.removalNoticePath(eventId),
      `${JSON.stringify(queueItem, null, 2)}\n`,
    );
    return payload;
  }

  async tryDeliverRemovalNotice(eventId: string): Promise<boolean> {
    const noticePath = this.removalNoticePath(eventId);
    if (!fs.existsSync(noticePath)) {
      return false;
    }
    const item = JSON.parse(
      fs.readFileSync(noticePath, "utf8"),
    ) as PersistedRemovalNoticeQueueItem;
    if (item.deliveredAtIso) {
      return true;
    }

    const applianceId = item.payload.applianceId;
    if (!this.dnsClient || !applianceId) {
      return false;
    }

    item.attempts += 1;
    try {
      await this.dnsClient.sendRemovalNotice(
        applianceId,
        item.payload as unknown as Record<string, unknown>,
      );
      item.deliveredAtIso = new Date(this.now()).toISOString();
      item.lastError = null;
      writeFileAtomicSync0600(noticePath, `${JSON.stringify(item, null, 2)}\n`);
      return true;
    } catch (err) {
      item.lastError = err instanceof Error ? err.message : String(err);
      writeFileAtomicSync0600(noticePath, `${JSON.stringify(item, null, 2)}\n`);
      return false;
    }
  }

  listPendingRemovalNotices(): PersistedRemovalNoticeQueueItem[] {
    if (!fs.existsSync(this.removalNoticesDir)) {
      return [];
    }
    const out: PersistedRemovalNoticeQueueItem[] = [];
    for (const entry of fs.readdirSync(this.removalNoticesDir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.removalNoticesDir, entry), "utf8"),
        ) as PersistedRemovalNoticeQueueItem;
        if (!parsed.deliveredAtIso) {
          out.push(parsed);
        }
      } catch {
        // Ignore corrupt files.
      }
    }
    return out;
  }

  async flushPendingRemovalNotices(): Promise<{ attempted: number; delivered: number }> {
    const pending = this.listPendingRemovalNotices();
    let delivered = 0;
    for (const item of pending) {
      const ok = await this.tryDeliverRemovalNotice(item.payload.eventId);
      if (ok) {
        delivered += 1;
      }
    }
    return { attempted: pending.length, delivered };
  }
}
