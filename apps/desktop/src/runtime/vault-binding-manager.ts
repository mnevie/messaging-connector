import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type VaultCollisionKind =
  | "accountless_with_existing_cloud_vault"
  | "bound_to_different_account";

export type VaultCollisionResolution =
  | "archive_and_create_new"
  | "merge_into_account"
  | "switch_to_cloud_device"
  | "cancel";

export interface ArchivedVaultProfile {
  archiveId: string;
  vaultId: string;
  previousBoundUserId: string | null;
  previousBoundUserLabel: string | null;
  archivedPath: string;
  archivedAtIso: string;
  reason: "account_collision" | "device_switch" | "manual_archive";
}

export interface VaultBindingRecord {
  version: 1;
  vaultId: string;
  boundUserId: string | null;
  boundUserLabel: string | null;
  writerGeneration: number;
  cloudActiveVaultId: string | null;
  lastOrganizerEventSeq: number;
  pendingMergeUpload: boolean;
  vaultLocked: boolean;
  signedOutLocked: boolean;
  archivedProfiles: ArchivedVaultProfile[];
  updatedAtIso: string;
}

export interface SignInBindingEvaluationInput {
  userId: string;
  userLabel?: string | null;
  cloudActiveVaultId: string | null;
  cloudWriterGeneration?: number;
}

export interface VaultCollisionPrompt {
  collisionKind: VaultCollisionKind;
  localVaultId: string;
  localBoundUserId: string | null;
  localBoundUserLabel: string | null;
  cloudActiveVaultId: string | null;
  signingInUserId: string;
  signingInUserLabel: string | null;
  allowedChoices: readonly VaultCollisionResolution[];
  message: string;
}

export type VaultBindingEvaluationResult =
  | {
      status: "bound";
      action: "already_bound" | "claimed_accountless";
      record: VaultBindingRecord;
    }
  | {
      status: "collision";
      collision: VaultCollisionPrompt;
      record: VaultBindingRecord;
    };

export interface ResolveVaultCollisionResult {
  resolved: boolean;
  cancelled: boolean;
  choice: VaultCollisionResolution;
  record: VaultBindingRecord;
  archivedProfile: ArchivedVaultProfile | null;
}

export interface VaultBindingStoreAdapter {
  load(): VaultBindingRecord | null;
  save(record: VaultBindingRecord): void;
}

export interface VaultBindingManagerDeps {
  bindingFilePath?: string;
  store?: VaultBindingStoreAdapter;
  initialVaultId?: string;
  now?: () => number;
  archiveLocalVaultFiles?: (params: {
    vaultId: string;
    archiveId: string;
    reason: ArchivedVaultProfile["reason"];
  }) => Promise<string> | string;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function createFileVaultBindingStore(filePath: string): VaultBindingStoreAdapter {
  return {
    load(): VaultBindingRecord | null {
      if (!fs.existsSync(filePath)) {
        return null;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return null;
      }
      const rec = raw as Partial<VaultBindingRecord>;
      if (typeof rec.vaultId !== "string" || rec.vaultId.trim().length === 0) {
        return null;
      }
      return {
        version: 1,
        vaultId: rec.vaultId,
        boundUserId: typeof rec.boundUserId === "string" ? rec.boundUserId : null,
        boundUserLabel: typeof rec.boundUserLabel === "string" ? rec.boundUserLabel : null,
        writerGeneration:
          typeof rec.writerGeneration === "number" && Number.isInteger(rec.writerGeneration) && rec.writerGeneration >= 1
            ? rec.writerGeneration
            : 1,
        cloudActiveVaultId:
          typeof rec.cloudActiveVaultId === "string" ? rec.cloudActiveVaultId : null,
        lastOrganizerEventSeq:
          typeof rec.lastOrganizerEventSeq === "number" &&
          Number.isInteger(rec.lastOrganizerEventSeq) &&
          rec.lastOrganizerEventSeq >= 0
            ? rec.lastOrganizerEventSeq
            : 0,
        pendingMergeUpload: Boolean(rec.pendingMergeUpload),
        vaultLocked: Boolean(rec.vaultLocked),
        signedOutLocked: Boolean(rec.signedOutLocked),
        archivedProfiles: Array.isArray(rec.archivedProfiles)
          ? (rec.archivedProfiles as ArchivedVaultProfile[])
          : [],
        updatedAtIso:
          typeof rec.updatedAtIso === "string" ? rec.updatedAtIso : new Date().toISOString(),
      };
    },
    save(record: VaultBindingRecord): void {
      writeJsonAtomic(filePath, record);
    },
  };
}

export function createInMemoryVaultBindingStore(
  initial: VaultBindingRecord | null = null,
): VaultBindingStoreAdapter {
  let current = initial ? structuredClone(initial) : null;
  return {
    load: () => (current ? structuredClone(current) : null),
    save: (record) => {
      current = structuredClone(record);
    },
  };
}

export class VaultBindingManager {
  private readonly store: VaultBindingStoreAdapter;
  private readonly now: () => number;
  private readonly archiveLocalVaultFiles?: VaultBindingManagerDeps["archiveLocalVaultFiles"];
  private record: VaultBindingRecord;
  private pendingCollision: VaultCollisionPrompt | null = null;

  constructor(deps: VaultBindingManagerDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.archiveLocalVaultFiles = deps.archiveLocalVaultFiles;
    this.store = deps.bindingFilePath
      ? createFileVaultBindingStore(deps.bindingFilePath)
      : (deps.store ?? createInMemoryVaultBindingStore());

    const existing = this.store.load();
    if (existing) {
      this.record = existing;
    } else {
      this.record = {
        version: 1,
        vaultId: deps.initialVaultId?.trim() || `vault_${crypto.randomUUID()}`,
        boundUserId: null,
        boundUserLabel: null,
        writerGeneration: 1,
        cloudActiveVaultId: null,
        lastOrganizerEventSeq: 0,
        pendingMergeUpload: false,
        vaultLocked: false,
        signedOutLocked: false,
        archivedProfiles: [],
        updatedAtIso: new Date(this.now()).toISOString(),
      };
      this.store.save(this.record);
    }
  }

  private persist(): void {
    this.record.updatedAtIso = new Date(this.now()).toISOString();
    this.store.save(this.record);
  }

  getRecord(): VaultBindingRecord {
    return structuredClone(this.record);
  }

  getPendingCollision(): VaultCollisionPrompt | null {
    return this.pendingCollision ? structuredClone(this.pendingCollision) : null;
  }

  /**
   * Checks whether an actor session (`userId`, or `null` for accountless) is allowed
   * to read/write the currently active local Vault. Never allows Account B to open
   * Account A's bound Vault silently.
   */
  canAccessCurrentVault(sessionUserId: string | null): boolean {
    if (this.pendingCollision !== null) {
      return false;
    }
    if (this.record.boundUserId === null) {
      return true;
    }
    return sessionUserId !== null && sessionUserId === this.record.boundUserId;
  }

  evaluateSignIn(input: SignInBindingEvaluationInput): VaultBindingEvaluationResult {
    const userId = input.userId.trim();
    if (!userId) {
      throw new Error("evaluateSignIn requires a non-empty userId");
    }
    const userLabel = input.userLabel?.trim() || null;
    const cloudActiveVaultId = input.cloudActiveVaultId?.trim() || null;

    // Case D: Local Vault is already bound 1:1 to this exact user.
    if (this.record.boundUserId === userId) {
      this.pendingCollision = null;
      this.record.cloudActiveVaultId = cloudActiveVaultId ?? this.record.cloudActiveVaultId;
      if (userLabel) {
        this.record.boundUserLabel = userLabel;
      }
      if (
        typeof input.cloudWriterGeneration === "number" &&
        input.cloudWriterGeneration > this.record.writerGeneration
      ) {
        this.record.writerGeneration = input.cloudWriterGeneration;
      }
      this.record.vaultLocked = false;
      this.record.signedOutLocked = false;
      this.persist();
      return {
        status: "bound",
        action: "already_bound",
        record: this.getRecord(),
      };
    }

    // Case C: Local Vault is already bound 1:1 to a DIFFERENT Mnevie account.
    if (this.record.boundUserId !== null && this.record.boundUserId !== userId) {
      const collision: VaultCollisionPrompt = {
        collisionKind: "bound_to_different_account",
        localVaultId: this.record.vaultId,
        localBoundUserId: this.record.boundUserId,
        localBoundUserLabel: this.record.boundUserLabel,
        cloudActiveVaultId,
        signingInUserId: userId,
        signingInUserLabel: userLabel,
        allowedChoices: ["archive_and_create_new", "cancel"],
        message:
          `This local Vault (${this.record.vaultId}) is bound to another Mnevie account` +
          `${this.record.boundUserLabel ? ` (${this.record.boundUserLabel})` : ""}. ` +
          `Archive it to a separate profile to start a fresh Vault for this account, or cancel sign-in.`,
      };
      this.pendingCollision = collision;
      this.record.vaultLocked = true;
      this.persist();
      return {
        status: "collision",
        collision: structuredClone(collision),
        record: this.getRecord(),
      };
    }

    // Case B: Local Vault is accountless, but the signing-in account already has another active cloud Vault.
    if (cloudActiveVaultId !== null && cloudActiveVaultId !== this.record.vaultId) {
      const collision: VaultCollisionPrompt = {
        collisionKind: "accountless_with_existing_cloud_vault",
        localVaultId: this.record.vaultId,
        localBoundUserId: null,
        localBoundUserLabel: null,
        cloudActiveVaultId,
        signingInUserId: userId,
        signingInUserLabel: userLabel,
        allowedChoices: [
          "merge_into_account",
          "archive_and_create_new",
          "switch_to_cloud_device",
          "cancel",
        ],
        message:
          `This Mac has an unbound local Vault (${this.record.vaultId}), while your Mnevie account ` +
          `already has an active Cloud Vault (${cloudActiveVaultId}). Choose whether to merge local data ` +
          `into your account, archive it and start a fresh Vault, switch to your existing Cloud Vault, or cancel.`,
      };
      this.pendingCollision = collision;
      this.record.vaultLocked = true;
      this.persist();
      return {
        status: "collision",
        collision: structuredClone(collision),
        record: this.getRecord(),
      };
    }

    // Case A: Accountless local Vault and no conflicting cloud Vault -> bind 1:1 cleanly.
    this.pendingCollision = null;
    this.record.boundUserId = userId;
    this.record.boundUserLabel = userLabel;
    this.record.cloudActiveVaultId = cloudActiveVaultId ?? this.record.vaultId;
    if (
      typeof input.cloudWriterGeneration === "number" &&
      input.cloudWriterGeneration >= 1
    ) {
      this.record.writerGeneration = Math.max(
        this.record.writerGeneration,
        input.cloudWriterGeneration,
      );
    }
    this.record.vaultLocked = false;
    this.record.signedOutLocked = false;
    this.persist();
    return {
      status: "bound",
      action: "claimed_accountless",
      record: this.getRecord(),
    };
  }

  async resolveCollision(choice: VaultCollisionResolution): Promise<ResolveVaultCollisionResult> {
    const activeCollision = this.pendingCollision;
    if (!activeCollision) {
      throw new Error("No pending Vault binding collision to resolve.");
    }
    if (!activeCollision.allowedChoices.includes(choice)) {
      throw new Error(
        `Resolution choice "${choice}" is not permitted for collision "${activeCollision.collisionKind}".`,
      );
    }

    if (choice === "cancel") {
      this.pendingCollision = null;
      if (this.record.boundUserId === null && !this.record.signedOutLocked) {
        this.record.vaultLocked = false;
      }
      this.persist();
      return {
        resolved: false,
        cancelled: true,
        choice,
        record: this.getRecord(),
        archivedProfile: null,
      };
    }

    if (choice === "merge_into_account") {
      this.record.boundUserId = activeCollision.signingInUserId;
      this.record.boundUserLabel = activeCollision.signingInUserLabel;
      this.record.cloudActiveVaultId = this.record.vaultId;
      this.record.pendingMergeUpload = true;
      this.record.writerGeneration += 1;
      this.record.vaultLocked = false;
      this.record.signedOutLocked = false;
      this.pendingCollision = null;
      this.persist();
      return {
        resolved: true,
        cancelled: false,
        choice,
        record: this.getRecord(),
        archivedProfile: null,
      };
    }

    // Both "archive_and_create_new" and "switch_to_cloud_device" preserve the previous local Vault
    // into an archived profile slot (never silently overwriting or deleting un-uploaded data).
    const archiveId = `arch_${this.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const archiveReason: ArchivedVaultProfile["reason"] =
      choice === "switch_to_cloud_device" ? "device_switch" : "account_collision";
    const archivedPath = this.archiveLocalVaultFiles
      ? await this.archiveLocalVaultFiles({
          vaultId: this.record.vaultId,
          archiveId,
          reason: archiveReason,
        })
      : `archived-vaults/${this.record.vaultId}/${archiveId}`;

    const archivedProfile: ArchivedVaultProfile = {
      archiveId,
      vaultId: this.record.vaultId,
      previousBoundUserId: this.record.boundUserId,
      previousBoundUserLabel: this.record.boundUserLabel,
      archivedPath,
      archivedAtIso: new Date(this.now()).toISOString(),
      reason: archiveReason,
    };

    const nextVaultId =
      choice === "switch_to_cloud_device" && activeCollision.cloudActiveVaultId
        ? activeCollision.cloudActiveVaultId
        : `vault_${crypto.randomUUID()}`;

    this.record.archivedProfiles = [...this.record.archivedProfiles, archivedProfile];
    this.record.vaultId = nextVaultId;
    this.record.boundUserId = activeCollision.signingInUserId;
    this.record.boundUserLabel = activeCollision.signingInUserLabel;
    this.record.cloudActiveVaultId =
      choice === "switch_to_cloud_device" ? activeCollision.cloudActiveVaultId : nextVaultId;
    this.record.writerGeneration = 1;
    this.record.lastOrganizerEventSeq = 0;
    this.record.pendingMergeUpload = false;
    this.record.vaultLocked = false;
    this.record.signedOutLocked = false;
    this.pendingCollision = null;
    this.persist();

    return {
      resolved: true,
      cancelled: false,
      choice,
      record: this.getRecord(),
      archivedProfile,
    };
  }

  setWriterGeneration(nextGeneration: number): VaultBindingRecord {
    if (!Number.isInteger(nextGeneration) || nextGeneration < 1) {
      throw new Error(`Invalid writerGeneration: ${nextGeneration}`);
    }
    this.record.writerGeneration = nextGeneration;
    this.persist();
    return this.getRecord();
  }

  setLastOrganizerEventSeq(seq: number): VaultBindingRecord {
    if (!Number.isInteger(seq) || seq < 0) {
      throw new Error(`Invalid lastOrganizerEventSeq: ${seq}`);
    }
    this.record.lastOrganizerEventSeq = seq;
    this.persist();
    return this.getRecord();
  }

  adoptRestoredVault(params: {
    vaultId: string;
    lastOrganizerEventSeq?: number;
    writerGeneration?: number;
  }): VaultBindingRecord {
    this.record.vaultId = params.vaultId;
    if (typeof params.lastOrganizerEventSeq === "number") {
      this.record.lastOrganizerEventSeq = params.lastOrganizerEventSeq;
    }
    if (typeof params.writerGeneration === "number") {
      this.record.writerGeneration = params.writerGeneration;
    }
    this.persist();
    return this.getRecord();
  }

  setLockState(next: { vaultLocked: boolean; signedOutLocked?: boolean }): VaultBindingRecord {
    this.record.vaultLocked = next.vaultLocked;
    if (typeof next.signedOutLocked === "boolean") {
      this.record.signedOutLocked = next.signedOutLocked;
    }
    this.persist();
    return this.getRecord();
  }

  resetForLocalWipe(options: { lockAfterWipe?: boolean; clearArchives?: boolean } = {}): VaultBindingRecord {
    const lockAfterWipe = options.lockAfterWipe ?? true;
    this.pendingCollision = null;
    this.record = {
      version: 1,
      vaultId: `vault_${crypto.randomUUID()}`,
      boundUserId: null,
      boundUserLabel: null,
      writerGeneration: 1,
      cloudActiveVaultId: null,
      lastOrganizerEventSeq: 0,
      pendingMergeUpload: false,
      vaultLocked: lockAfterWipe,
      signedOutLocked: lockAfterWipe,
      archivedProfiles: options.clearArchives ? [] : this.record.archivedProfiles,
      updatedAtIso: new Date(this.now()).toISOString(),
    };
    this.persist();
    return this.getRecord();
  }
}
