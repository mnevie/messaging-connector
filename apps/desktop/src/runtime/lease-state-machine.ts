import fs from "node:fs";
import path from "node:path";
import type { VaultCaptureLeaseStatus } from "@mnevie/brain-ports/ipc";
import type {
  BrainPauseMode,
  LeaseMachineState,
} from "../ui/ipc-types.js";

export const LEASE_MACHINE_STATES = [
  "accountless_local",
  "online_lease_held",
  "offline_lease_unverified",
  "confirmed_another_holder",
  "paused_by_user",
  "forced_update_required",
] as const;

export type { BrainPauseMode, LeaseMachineState };

export const BRAIN_PAUSE_MODES = [
  "active",
  "paused_processing",
  "paused_all",
] as const;

export interface ForcedUpdateDetails {
  minSupportedVersion: string;
  minVersionExplicit?: boolean;
  detectedAtBrainVersion?: string;
  reason: string;
  upgradeUrl?: string;
  detectedAtIso: string;
}

const SEMVER_CORE_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isValidBrainSemver(version: string | undefined | null): version is string {
  return typeof version === "string" && SEMVER_CORE_REGEX.test(version.trim());
}

export interface PersistedLeaseState {
  version: 1;
  deviceId: string;
  signedInUserId: string | null;
  writerGeneration: number;
  leaseId: string | null;
  leaseExpiresAtIso: string | null;
  lastKnownLeaseState: "none" | "held" | "confirmed_another_holder";
  holderDeviceId: string | null;
  holderDeviceLabel: string | null;
  pauseMode: BrainPauseMode;
  forcedUpdate: ForcedUpdateDetails | null;
  lastProcessedAtIso: string | null;
}

export interface LeaseCapabilities {
  canCapture: boolean;
  canProcess: boolean;
  canEditCloud: boolean;
  canSubmitProposals: boolean;
  canRead: boolean;
}

export interface LeaseStateSnapshot {
  state: LeaseMachineState;
  deviceId: string;
  signedInUserId: string | null;
  writerGeneration: number;
  leaseId: string | null;
  leaseExpiresAtIso: string | null;
  lastKnownLeaseState: "none" | "held" | "confirmed_another_holder";
  holderDeviceId: string | null;
  holderDeviceLabel: string | null;
  pauseMode: BrainPauseMode;
  lowDiskSpace: boolean;
  forcedUpdate: ForcedUpdateDetails | null;
  lastProcessedAtIso: string | null;
  capabilities: LeaseCapabilities;
  vaultCaptureLeaseStatus: VaultCaptureLeaseStatus;
}

export function compareBrainVersions(a: string, b: string): number {
  const parse = (raw: string): [number, number, number] => {
    const core = raw.split(/[-+]/)[0] ?? "0.0.0";
    const parts = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) {
      return pa[i]! - pb[i]!;
    }
  }
  return 0;
}

function isPauseMode(value: unknown): value is BrainPauseMode {
  return value === "active" || value === "paused_processing" || value === "paused_all";
}

function isKnownLeaseState(
  value: unknown,
): value is "none" | "held" | "confirmed_another_holder" {
  return value === "none" || value === "held" || value === "confirmed_another_holder";
}

export function loadPersistedLeaseState(filePath: string): PersistedLeaseState | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw["version"] !== 1) {
      return null;
    }
    const deviceId =
      typeof raw["deviceId"] === "string" && raw["deviceId"].trim().length > 0
        ? raw["deviceId"].trim()
        : "desktop-device-1";
    const signedInUserId =
      typeof raw["signedInUserId"] === "string" && raw["signedInUserId"].trim().length > 0
        ? raw["signedInUserId"].trim()
        : null;
    const writerGeneration =
      typeof raw["writerGeneration"] === "number" &&
      Number.isInteger(raw["writerGeneration"]) &&
      raw["writerGeneration"] >= 0
        ? raw["writerGeneration"]
        : 0;
    const leaseId =
      typeof raw["leaseId"] === "string" && raw["leaseId"].trim().length > 0
        ? raw["leaseId"].trim()
        : null;
    const leaseExpiresAtIso =
      typeof raw["leaseExpiresAtIso"] === "string" && raw["leaseExpiresAtIso"].trim().length > 0
        ? raw["leaseExpiresAtIso"].trim()
        : null;
    const lastKnownLeaseState = isKnownLeaseState(raw["lastKnownLeaseState"])
      ? raw["lastKnownLeaseState"]
      : "none";
    const holderDeviceId =
      typeof raw["holderDeviceId"] === "string" && raw["holderDeviceId"].trim().length > 0
        ? raw["holderDeviceId"].trim()
        : null;
    const holderDeviceLabel =
      typeof raw["holderDeviceLabel"] === "string" && raw["holderDeviceLabel"].trim().length > 0
        ? raw["holderDeviceLabel"].trim()
        : null;
    const pauseMode = isPauseMode(raw["pauseMode"]) ? raw["pauseMode"] : "active";
    const lastProcessedAtIso =
      typeof raw["lastProcessedAtIso"] === "string" && raw["lastProcessedAtIso"].trim().length > 0
        ? raw["lastProcessedAtIso"].trim()
        : null;

    let forcedUpdate: ForcedUpdateDetails | null = null;
    if (raw["forcedUpdate"] && typeof raw["forcedUpdate"] === "object") {
      const fu = raw["forcedUpdate"] as Record<string, unknown>;
      if (
        typeof fu["minSupportedVersion"] === "string" &&
        typeof fu["reason"] === "string"
      ) {
        forcedUpdate = {
          minSupportedVersion: fu["minSupportedVersion"],
          ...(typeof fu["minVersionExplicit"] === "boolean"
            ? { minVersionExplicit: fu["minVersionExplicit"] }
            : {}),
          ...(typeof fu["detectedAtBrainVersion"] === "string"
            ? { detectedAtBrainVersion: fu["detectedAtBrainVersion"] }
            : {}),
          reason: fu["reason"],
          ...(typeof fu["upgradeUrl"] === "string" ? { upgradeUrl: fu["upgradeUrl"] } : {}),
          detectedAtIso:
            typeof fu["detectedAtIso"] === "string"
              ? fu["detectedAtIso"]
              : new Date().toISOString(),
        };
      }
    }

    return {
      version: 1,
      deviceId,
      signedInUserId,
      writerGeneration,
      leaseId,
      leaseExpiresAtIso,
      lastKnownLeaseState,
      holderDeviceId,
      holderDeviceLabel,
      pauseMode,
      forcedUpdate,
      lastProcessedAtIso,
    };
  } catch {
    return null;
  }
}

export function savePersistedLeaseStateAtomic(
  filePath: string,
  state: PersistedLeaseState,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export interface LeaseStateMachineOptions {
  deviceId: string;
  currentBrainVersion?: string;
  persisted?: PersistedLeaseState | null;
  persistPath?: string;
  now?: () => number;
}

export class LeaseStateMachine {
  private readonly now: () => number;
  private readonly persistPath?: string;
  private readonly listeners = new Set<(snapshot: LeaseStateSnapshot) => void>();

  private deviceId: string;
  private signedInUserId: string | null = null;
  private writerGeneration = 0;
  private leaseId: string | null = null;
  private leaseExpiresAtIso: string | null = null;
  private lastKnownLeaseState: "none" | "held" | "confirmed_another_holder" = "none";
  private holderDeviceId: string | null = null;
  private holderDeviceLabel: string | null = null;
  private pauseMode: BrainPauseMode = "active";
  private lowDiskSpace = false;
  private forcedUpdate: ForcedUpdateDetails | null = null;
  private lastProcessedAtIso: string | null = null;
  private leaseVerifiedOnline = false;

  constructor(options: LeaseStateMachineOptions) {
    this.now = options.now ?? (() => Date.now());
    this.persistPath = options.persistPath;

    const loaded =
      options.persisted !== undefined
        ? options.persisted
        : this.persistPath
          ? loadPersistedLeaseState(this.persistPath)
          : null;

    this.deviceId = loaded?.deviceId || options.deviceId || "desktop-device-1";
    if (loaded) {
      this.signedInUserId = loaded.signedInUserId;
      this.writerGeneration = loaded.writerGeneration;
      this.leaseId = loaded.leaseId;
      this.leaseExpiresAtIso = loaded.leaseExpiresAtIso;
      this.lastKnownLeaseState = loaded.lastKnownLeaseState;
      this.holderDeviceId = loaded.holderDeviceId;
      this.holderDeviceLabel = loaded.holderDeviceLabel;
      this.pauseMode = loaded.pauseMode;
      this.forcedUpdate = loaded.forcedUpdate;
      this.lastProcessedAtIso = loaded.lastProcessedAtIso;
    }

    // Never assume online lease verification across process restarts.
    this.leaseVerifiedOnline = false;

    if (options.currentBrainVersion && this.forcedUpdate) {
      const fu = this.forcedUpdate;
      const upgradedBeyondDetected =
        !fu.detectedAtBrainVersion ||
        compareBrainVersions(options.currentBrainVersion, fu.detectedAtBrainVersion) > 0;
      const meetsExplicitMin =
        fu.minVersionExplicit !== false &&
        isValidBrainSemver(fu.minSupportedVersion) &&
        compareBrainVersions(options.currentBrainVersion, fu.minSupportedVersion) >= 0;

      if (
        (fu.minVersionExplicit === false && upgradedBeyondDetected) ||
        (fu.minVersionExplicit !== false && meetsExplicitMin && upgradedBeyondDetected)
      ) {
        this.forcedUpdate = null;
        this.persist();
      }
    }
  }

  onChange(listener: (snapshot: LeaseStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of Array.from(this.listeners)) {
      listener(snap);
    }
  }

  toPersisted(): PersistedLeaseState {
    return {
      version: 1,
      deviceId: this.deviceId,
      signedInUserId: this.signedInUserId,
      writerGeneration: this.writerGeneration,
      leaseId: this.leaseId,
      leaseExpiresAtIso: this.leaseExpiresAtIso,
      lastKnownLeaseState: this.lastKnownLeaseState,
      holderDeviceId: this.holderDeviceId,
      holderDeviceLabel: this.holderDeviceLabel,
      pauseMode: this.pauseMode,
      forcedUpdate: this.forcedUpdate ? { ...this.forcedUpdate } : null,
      lastProcessedAtIso: this.lastProcessedAtIso,
    };
  }

  private persist(): void {
    if (!this.persistPath) {
      return;
    }
    savePersistedLeaseStateAtomic(this.persistPath, this.toPersisted());
  }

  getSnapshot(): LeaseStateSnapshot {
    let state: LeaseMachineState;
    if (this.forcedUpdate !== null) {
      state = "forced_update_required";
    } else if (this.lastKnownLeaseState === "confirmed_another_holder") {
      state = "confirmed_another_holder";
    } else if (this.lowDiskSpace || this.pauseMode !== "active") {
      state = "paused_by_user";
    } else if (!this.signedInUserId) {
      state = "accountless_local";
    } else if (this.leaseVerifiedOnline) {
      state = "online_lease_held";
    } else {
      state = "offline_lease_unverified";
    }

    let capabilities: LeaseCapabilities;
    switch (state) {
      case "forced_update_required":
      case "confirmed_another_holder":
        capabilities = {
          canCapture: false,
          canProcess: false,
          canEditCloud: false,
          canSubmitProposals: false,
          canRead: true,
        };
        break;

      case "paused_by_user": {
        const canCapture = !this.lowDiskSpace && this.pauseMode === "paused_processing";
        capabilities = {
          canCapture,
          canProcess: false,
          canEditCloud: false,
          canSubmitProposals: false,
          canRead: true,
        };
        break;
      }

      case "accountless_local":
        capabilities = {
          canCapture: true,
          canProcess: true,
          canEditCloud: false,
          canSubmitProposals: false,
          canRead: true,
        };
        break;

      case "online_lease_held":
        capabilities = {
          canCapture: true,
          canProcess: true,
          canEditCloud: true,
          canSubmitProposals: true,
          canRead: true,
        };
        break;

      case "offline_lease_unverified":
        capabilities = {
          canCapture: true,
          canProcess: false,
          canEditCloud: false,
          canSubmitProposals: false,
          canRead: true,
        };
        break;
    }

    const vaultCaptureLeaseStatus: VaultCaptureLeaseStatus =
      this.lastKnownLeaseState === "confirmed_another_holder"
        ? "superseded_other"
        : state === "online_lease_held"
          ? "active_self"
          : "unleased";

    return {
      state,
      deviceId: this.deviceId,
      signedInUserId: this.signedInUserId,
      writerGeneration: this.writerGeneration,
      leaseId: this.leaseId,
      leaseExpiresAtIso: this.leaseExpiresAtIso,
      lastKnownLeaseState: this.lastKnownLeaseState,
      holderDeviceId: this.holderDeviceId,
      holderDeviceLabel: this.holderDeviceLabel,
      pauseMode: this.pauseMode,
      lowDiskSpace: this.lowDiskSpace,
      forcedUpdate: this.forcedUpdate ? { ...this.forcedUpdate } : null,
      lastProcessedAtIso: this.lastProcessedAtIso,
      capabilities,
      vaultCaptureLeaseStatus,
    };
  }

  setDeviceId(deviceId: string): LeaseStateSnapshot {
    const trimmed = deviceId.trim();
    if (trimmed && trimmed !== this.deviceId) {
      this.deviceId = trimmed;
      this.persist();
      this.emit();
    }
    return this.getSnapshot();
  }

  onSignedIn(input: { userId: string }): LeaseStateSnapshot {
    const userId = input.userId.trim();
    if (!userId) {
      throw new Error("signedIn userId must be non-empty");
    }
    if (this.signedInUserId !== userId) {
      this.signedInUserId = userId;
      this.leaseVerifiedOnline = false;
      this.leaseId = null;
      this.leaseExpiresAtIso = null;
      this.lastKnownLeaseState = "none";
      this.holderDeviceId = null;
      this.holderDeviceLabel = null;
      this.persist();
      this.emit();
    }
    return this.getSnapshot();
  }

  onSignedOut(): LeaseStateSnapshot {
    this.signedInUserId = null;
    this.leaseVerifiedOnline = false;
    this.leaseId = null;
    this.leaseExpiresAtIso = null;
    this.lastKnownLeaseState = "none";
    this.holderDeviceId = null;
    this.holderDeviceLabel = null;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  onLeaseAcquired(input: {
    leaseId: string;
    writerGeneration: number;
    expiresAtIso: string;
  }): LeaseStateSnapshot {
    this.leaseId = input.leaseId;
    this.writerGeneration = Math.max(this.writerGeneration, input.writerGeneration);
    this.leaseExpiresAtIso = input.expiresAtIso;
    this.lastKnownLeaseState = "held";
    this.holderDeviceId = null;
    this.holderDeviceLabel = null;
    this.leaseVerifiedOnline = true;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  onLeaseHeartbeatOk(input: {
    leaseId: string;
    writerGeneration: number;
    expiresAtIso: string;
  }): LeaseStateSnapshot {
    if (this.lastKnownLeaseState === "confirmed_another_holder") {
      return this.getSnapshot();
    }
    this.leaseId = input.leaseId;
    this.writerGeneration = Math.max(this.writerGeneration, input.writerGeneration);
    this.leaseExpiresAtIso = input.expiresAtIso;
    this.lastKnownLeaseState = "held";
    this.leaseVerifiedOnline = true;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  onLeaseReleased(): LeaseStateSnapshot {
    this.leaseVerifiedOnline = false;
    this.leaseId = null;
    this.leaseExpiresAtIso = null;
    if (this.lastKnownLeaseState !== "confirmed_another_holder") {
      this.lastKnownLeaseState = "none";
    }
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  onBrokerOffline(): LeaseStateSnapshot {
    // Outages NEVER clear confirmed_another_holder or pause states!
    if (this.leaseVerifiedOnline) {
      this.leaseVerifiedOnline = false;
      this.persist();
      this.emit();
    }
    return this.getSnapshot();
  }

  onAnotherHolderConfirmed(input: {
    holderDeviceId?: string | null;
    holderDeviceLabel?: string | null;
    writerGeneration?: number;
  }): LeaseStateSnapshot {
    this.lastKnownLeaseState = "confirmed_another_holder";
    this.leaseVerifiedOnline = false;
    this.leaseId = null;
    this.leaseExpiresAtIso = null;
    if (input.writerGeneration !== undefined) {
      this.writerGeneration = Math.max(this.writerGeneration, input.writerGeneration);
    }
    this.holderDeviceId = input.holderDeviceId?.trim() || "another-device";
    this.holderDeviceLabel =
      input.holderDeviceLabel?.trim() || this.holderDeviceId;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  onTakeoverConfirmed(input: {
    leaseId: string;
    writerGeneration: number;
    expiresAtIso: string;
  }): LeaseStateSnapshot {
    return this.onLeaseAcquired(input);
  }

  onForcedUpdateRequired(input: {
    minSupportedVersion?: string | null;
    detectedAtBrainVersion?: string;
    reason: string;
    upgradeUrl?: string;
  }): LeaseStateSnapshot {
    const explicitMin = isValidBrainSemver(input.minSupportedVersion)
      ? input.minSupportedVersion.trim()
      : null;
    this.forcedUpdate = {
      minSupportedVersion: explicitMin ?? "newer version",
      minVersionExplicit: explicitMin !== null,
      ...(input.detectedAtBrainVersion
        ? { detectedAtBrainVersion: input.detectedAtBrainVersion }
        : {}),
      reason: input.reason,
      ...(input.upgradeUrl ? { upgradeUrl: input.upgradeUrl } : {}),
      detectedAtIso: new Date(this.now()).toISOString(),
    };
    this.leaseVerifiedOnline = false;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }

  clearForcedUpdate(): LeaseStateSnapshot {
    if (this.forcedUpdate !== null) {
      this.forcedUpdate = null;
      this.persist();
      this.emit();
    }
    return this.getSnapshot();
  }

  setPauseMode(mode: BrainPauseMode): LeaseStateSnapshot {
    if (this.pauseMode !== mode) {
      this.pauseMode = mode;
      this.persist();
      this.emit();
    }
    return this.getSnapshot();
  }

  setLowDiskSpace(lowDiskSpace: boolean): LeaseStateSnapshot {
    if (this.lowDiskSpace !== lowDiskSpace) {
      this.lowDiskSpace = lowDiskSpace;
      this.emit();
    }
    return this.getSnapshot();
  }

  recordProcessedAt(iso: string): LeaseStateSnapshot {
    this.lastProcessedAtIso = iso;
    this.persist();
    this.emit();
    return this.getSnapshot();
  }
}
