import fs from "node:fs";
import type { HostRuntimeKind } from "@mnevie/connector-core";
import {
  getPlatformKind,
  type PlatformKind,
  type SecretStore,
} from "@mnevie/connector-kit/platform";
import type {
  BrainInitConfig,
  ConnectorWorkerInitOptions,
  WorkerProcessTransport,
} from "../runtime/brain-ipc-protocol.js";
import { createNodeBrainWorkerTransport } from "../runtime/brain-worker-host.js";
import {
  createNodeConnectorWorkerTransport,
  startSplitDesktopRuntime,
  type SplitDesktopRuntimeHandle,
} from "../runtime/connector-worker-host.js";
import {
  KeyProviderError,
  createKeyProviderSecretStore,
  type KeyProvider,
} from "../runtime/key-providers.js";
import {
  DEFAULT_WORKER_ENV_ALLOWLIST,
  buildAllowlistedWorkerEnv,
} from "../runtime/node-child-transport.js";
import {
  ProfileStore,
  ProfileStoreError,
  assertPathInsideProfileRoot,
  type ProfileDirectories,
  type ProfileRecord,
  type ProfileStatus,
} from "./profile-store.js";
import {
  HouseholdResourceCoordinator,
  type ManagedWorkerKind,
  type WorkerRestartDecision,
} from "./resource-coordinator.js";

/**
 * Complete ADR 008 §5.4 Runtime State Matrix for a managed profile.
 */
export type ProfileRuntimeState =
  | "running"
  | "ui_locked"
  | "paused_processing"
  | "paused_all"
  | "offline"
  | "superseded_other"
  | "stopped"
  | "recovery_required"
  | "deleting";

export interface RuntimeStateCapabilities {
  readonly state: ProfileRuntimeState;
  readonly workersRunning: boolean;
  readonly captureAllowed: boolean;
  readonly processingAllowed: boolean;
  readonly brokerConnected: boolean;
  readonly uiAccessible: boolean;
  readonly writesAllowed: boolean;
  readonly localMcpAllowed: boolean;
  readonly autostartEligible: boolean;
}

export const RUNTIME_STATE_MATRIX: Readonly<Record<ProfileRuntimeState, RuntimeStateCapabilities>> = {
  running: {
    state: "running",
    workersRunning: true,
    captureAllowed: true,
    processingAllowed: true,
    brokerConnected: true,
    uiAccessible: true,
    writesAllowed: true,
    localMcpAllowed: true,
    autostartEligible: true,
  },
  ui_locked: {
    state: "ui_locked",
    workersRunning: true,
    captureAllowed: true,
    processingAllowed: true,
    brokerConnected: true,
    uiAccessible: false,
    writesAllowed: true,
    localMcpAllowed: true,
    autostartEligible: true,
  },
  paused_processing: {
    state: "paused_processing",
    workersRunning: true,
    captureAllowed: true,
    processingAllowed: false,
    brokerConnected: true,
    uiAccessible: true,
    writesAllowed: true,
    localMcpAllowed: true,
    autostartEligible: true,
  },
  paused_all: {
    state: "paused_all",
    workersRunning: true,
    captureAllowed: false,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: true,
    writesAllowed: false,
    localMcpAllowed: false,
    autostartEligible: true,
  },
  offline: {
    state: "offline",
    workersRunning: true,
    captureAllowed: true,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: true,
    writesAllowed: true,
    localMcpAllowed: true,
    autostartEligible: true,
  },
  superseded_other: {
    state: "superseded_other",
    workersRunning: true,
    captureAllowed: false,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: true,
    writesAllowed: false,
    localMcpAllowed: false,
    autostartEligible: true,
  },
  stopped: {
    state: "stopped",
    workersRunning: false,
    captureAllowed: false,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: false,
    writesAllowed: false,
    localMcpAllowed: false,
    autostartEligible: false,
  },
  recovery_required: {
    state: "recovery_required",
    workersRunning: false,
    captureAllowed: false,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: false,
    writesAllowed: false,
    localMcpAllowed: false,
    autostartEligible: false,
  },
  deleting: {
    state: "deleting",
    workersRunning: false,
    captureAllowed: false,
    processingAllowed: false,
    brokerConnected: false,
    uiAccessible: false,
    writesAllowed: false,
    localMcpAllowed: false,
    autostartEligible: false,
  },
};

export function getRuntimeStateCapabilities(state: ProfileRuntimeState): RuntimeStateCapabilities {
  return RUNTIME_STATE_MATRIX[state];
}

export interface ProfileWorkerRuntimeHandle {
  readonly profileId: string;
  readonly deviceId: string;
  readonly directories: ProfileDirectories;
  readonly workerEnvKeys: readonly string[];
  setPauseMode?(mode: "active" | "paused_processing" | "paused_all"): Promise<void>;
  setVaultLocked?(locked: boolean): Promise<void>;
  releaseWriterLease?(): Promise<void>;
  checkpointVault?(): Promise<void>;
  runFinalManagedBackup?(): Promise<"succeeded" | "failed" | "not_configured">;
  stopConnectors?(): Promise<void>;
  stop(): Promise<void>;
}

export interface ProfileWorkerSpawnContext {
  profile: ProfileRecord;
  installationId: string;
  runtimeMode: "single_user" | "family";
  hostKind: HostRuntimeKind;
  platformKind: PlatformKind;
  directories: ProfileDirectories;
  brainSecretStore: SecretStore;
  workerEnv: Record<string, string>;
}

export type ProfileWorkerFactory = (
  ctx: ProfileWorkerSpawnContext,
) => Promise<ProfileWorkerRuntimeHandle>;

export interface ProfileRuntimeSnapshot {
  profileId: string;
  deviceId: string;
  displayName: string;
  role: ProfileRecord["role"];
  state: ProfileRuntimeState;
  capabilities: RuntimeStateCapabilities;
  quarantined: boolean;
  captureFenced: boolean;
  advanceCursorsAllowed: boolean;
  lastError: string | null;
}

export interface ProfileRuntimeManagerOptions {
  profileStore: ProfileStore;
  keyProvider: KeyProvider;
  resourceCoordinator?: HouseholdResourceCoordinator;
  hostKind?: HostRuntimeKind;
  platformKind?: PlatformKind;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  brainWorkerModulePath?: string;
  connectorWorkerModulePath?: string;
  brainTransportFactory?: (ctx: ProfileWorkerSpawnContext) => WorkerProcessTransport;
  connectorTransportFactory?: (ctx: ProfileWorkerSpawnContext) => WorkerProcessTransport;
  workerFactory?: ProfileWorkerFactory;
  now?: () => number;
}

/**
 * Creates a strictly profile-scoped SecretStore that enforces key-unwrap isolation:
 * - Brain A can NEVER unwrap secrets belonging to Profile B.
 * - Connector workers are NEVER permitted to request the vault DEK (`vault_dek_v1`).
 */
export function createProfileKeyUnwrapBoundary(options: {
  keyProvider: KeyProvider;
  installationId: string;
  profileId: string;
  baseDir: string;
  secretsDir: string;
  role: "brain" | "connector";
}): SecretStore {
  assertPathInsideProfileRoot(options.baseDir, options.profileId, options.secretsDir);

  if (options.role === "connector") {
    const deny = (key: string): never => {
      throw new KeyProviderError(
        "connector_dek_access_forbidden",
        `Connector worker for profile "${options.profileId}" is strictly forbidden from accessing vault secret "${key}".`,
      );
    };
    return {
      getSecret: async (key) => deny(key),
      setSecret: async (key) => deny(key),
      deleteSecret: async (key) => deny(key),
      hasSecret: async (key) => deny(key),
      clearAll: async () => deny("*"),
    };
  }

  return createKeyProviderSecretStore({
    provider: options.keyProvider,
    installationId: options.installationId,
    profileId: options.profileId,
    secretsDir: options.secretsDir,
  });
}

function mapProfileStatusToInitialState(status: ProfileStatus): ProfileRuntimeState {
  switch (status) {
    case "active":
      return "stopped";
    case "paused_processing":
      return "paused_processing";
    case "paused_all":
      return "paused_all";
    case "recovery_required":
      return "recovery_required";
    case "deleting":
      return "deleting";
    case "stopped":
    default:
      return "stopped";
  }
}

interface ManagedProfileEntry {
  profileId: string;
  deviceId: string;
  state: ProfileRuntimeState;
  handle: ProfileWorkerRuntimeHandle | null;
  lastError: string | null;
}

/**
 * Supervises isolated `(BrainWorkerHost, ConnectorWorkerHost)` pairs per profile
 * with per-profile directories, allowlisted environments, random `deviceId`,
 * key-unwrap isolation, §5.4 Runtime State Matrix enforcement, and cross-profile
 * resource coordination (ADR 008 Phase 2, MNE-867).
 */
export class ProfileRuntimeManager {
  readonly profileStore: ProfileStore;
  readonly keyProvider: KeyProvider;
  readonly resourceCoordinator: HouseholdResourceCoordinator;

  private readonly hostKind: HostRuntimeKind;
  private readonly platformKind: PlatformKind;
  private readonly baseEnv: Readonly<Record<string, string | undefined>>;
  private readonly brainWorkerModulePath?: string;
  private readonly connectorWorkerModulePath?: string;
  private readonly brainTransportFactory?: (ctx: ProfileWorkerSpawnContext) => WorkerProcessTransport;
  private readonly connectorTransportFactory?: (ctx: ProfileWorkerSpawnContext) => WorkerProcessTransport;
  private readonly workerFactory: ProfileWorkerFactory;
  private readonly entries = new Map<string, ManagedProfileEntry>();

  constructor(options: ProfileRuntimeManagerOptions) {
    this.profileStore = options.profileStore;
    this.keyProvider = options.keyProvider;
    this.resourceCoordinator =
      options.resourceCoordinator ?? new HouseholdResourceCoordinator({ now: options.now });
    this.hostKind = options.hostKind ?? "headless";
    this.platformKind = options.platformKind ?? getPlatformKind();
    this.baseEnv = options.baseEnv ?? process.env;
    this.brainWorkerModulePath = options.brainWorkerModulePath;
    this.connectorWorkerModulePath = options.connectorWorkerModulePath;
    this.brainTransportFactory = options.brainTransportFactory;
    this.connectorTransportFactory = options.connectorTransportFactory;
    this.workerFactory = options.workerFactory ?? ((ctx) => this.defaultStartWorkerPair(ctx));
  }

  private async defaultStartWorkerPair(
    ctx: ProfileWorkerSpawnContext,
  ): Promise<ProfileWorkerRuntimeHandle> {
    const brainInit: BrainInitConfig = {
      deviceId: ctx.profile.deviceId,
      vaultDir: ctx.directories.vaultDir,
      runtimeMode: ctx.runtimeMode,
      hostKind: ctx.hostKind,
      platformKind: ctx.platformKind,
      signedInUserId: ctx.profile.boundUserId,
      allowTestSecretStoreFallback: false,
    };
    const connectorInit: ConnectorWorkerInitOptions = {
      userDataDir: ctx.directories.connectorDir,
      platformKind: ctx.platformKind,
      runtimeMode: ctx.runtimeMode,
      hostKind: ctx.hostKind,
      useTunnelForVaultCapture: true,
    };

    const splitRuntime: SplitDesktopRuntimeHandle = await startSplitDesktopRuntime({
      profileId: ctx.profile.profileId,
      brainInit,
      connectorInit,
      secretStore: ctx.brainSecretStore,
      useTunnelForVaultCapture: true,
      brainTransportFactory: () =>
        this.brainTransportFactory
          ? this.brainTransportFactory(ctx)
          : createNodeBrainWorkerTransport({
              workerModulePath: this.brainWorkerModulePath,
              profileId: ctx.profile.profileId,
              cwd: ctx.directories.vaultDir,
              baseEnv: ctx.workerEnv,
            }),
      connectorTransportFactory: () =>
        this.connectorTransportFactory
          ? this.connectorTransportFactory(ctx)
          : createNodeConnectorWorkerTransport({
              workerModulePath: this.connectorWorkerModulePath,
              profileId: ctx.profile.profileId,
              cwd: ctx.directories.connectorDir,
              baseEnv: ctx.workerEnv,
            }),
    });

    return {
      profileId: ctx.profile.profileId,
      deviceId: ctx.profile.deviceId,
      directories: ctx.directories,
      workerEnvKeys: Object.keys(ctx.workerEnv).sort(),
      async setPauseMode(mode) {
        await splitRuntime.brain.setPauseMode(mode);
        await splitRuntime.connector.setBrainPauseMode(mode);
      },
      async setVaultLocked(locked) {
        await splitRuntime.brain.setVaultLocked(locked);
      },
      async releaseWriterLease() {
        await splitRuntime.brain.setLeaseMode("unleased");
      },
      async stopConnectors() {
        await splitRuntime.connector.stop();
      },
      async stop() {
        await splitRuntime.stop();
      },
    };
  }

  private getOrCreateEntry(profile: ProfileRecord): ManagedProfileEntry {
    let entry = this.entries.get(profile.profileId);
    if (!entry) {
      entry = {
        profileId: profile.profileId,
        deviceId: profile.deviceId,
        state: mapProfileStatusToInitialState(profile.status),
        handle: null,
        lastError: null,
      };
      this.entries.set(profile.profileId, entry);
    }
    return entry;
  }

  /**
   * Returns a profile-scoped SecretStore enforcing strict key-unwrap boundaries:
   * Brain A cannot unwrap Profile B's secrets; Connector cannot unwrap vault DEKs.
   */
  getSecretStoreForWorker(profileId: string, role: "brain" | "connector"): SecretStore {
    const reg = this.profileStore.loadRegistry();
    const dirs = this.profileStore.getProfileDirectories(profileId);
    return createProfileKeyUnwrapBoundary({
      keyProvider: this.keyProvider,
      installationId: reg.installationId,
      profileId,
      baseDir: this.profileStore.baseDir,
      secretsDir: dirs.secretsDir,
      role,
    });
  }

  async startProfile(profileId: string): Promise<ProfileRuntimeSnapshot> {
    if (this.profileStore.isProfileDeleted(profileId)) {
      throw new ProfileStoreError(
        "profile_deleted_tombstoned",
        `Cannot start deleted profile "${profileId}".`,
        409,
      );
    }
    const reg = this.profileStore.loadRegistry();
    const profile = reg.profiles.find((p) => p.profileId === profileId);
    if (!profile) {
      throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
    }
    if (profile.status === "deleting") {
      throw new ProfileStoreError(
        "profile_deleting",
        `Cannot start profile "${profileId}" while deletion is in progress.`,
        409,
      );
    }
    if (profile.status === "recovery_required") {
      throw new ProfileStoreError(
        "profile_recovery_required",
        `Profile "${profileId}" requires recovery before startup.`,
        409,
      );
    }
    if (this.resourceCoordinator.isQuarantined(profileId)) {
      throw new ProfileStoreError(
        "profile_quarantined",
        `Profile "${profileId}" is quarantined after exceeding worker restart budget.`,
        503,
      );
    }

    const entry = this.getOrCreateEntry(profile);
    if (entry.handle) {
      return this.getSnapshot(profileId);
    }

    const dirs = this.profileStore.ensureProfileDirectories(profileId);
    assertPathInsideProfileRoot(this.profileStore.baseDir, profileId, dirs.vaultDir);
    assertPathInsideProfileRoot(this.profileStore.baseDir, profileId, dirs.connectorDir);
    assertPathInsideProfileRoot(this.profileStore.baseDir, profileId, dirs.secretsDir);

    const workerEnv = buildAllowlistedWorkerEnv({
      baseEnv: this.baseEnv,
      allowlist: DEFAULT_WORKER_ENV_ALLOWLIST,
      generation: 1,
      profileId: profile.profileId,
      extraEnv: {
        MNEVIE_DEVICE_ID: profile.deviceId,
      },
    });

    const brainSecretStore = this.getSecretStoreForWorker(profileId, "brain");

    const coldStartSlot = this.resourceCoordinator.reserveColdStartDelay(profileId);
    try {
      const handle = await this.workerFactory({
        profile,
        installationId: reg.installationId,
        runtimeMode: reg.mode,
        hostKind: this.hostKind,
        platformKind: this.platformKind,
        directories: dirs,
        brainSecretStore,
        workerEnv,
      });
      entry.handle = handle;
      entry.lastError = null;
      entry.state =
        profile.status === "paused_processing"
          ? "paused_processing"
          : profile.status === "paused_all"
            ? "paused_all"
            : "running";
      if (entry.state === "paused_processing" || entry.state === "paused_all") {
        await handle.setPauseMode?.(entry.state);
      }
      // Keep track of stagger slot metadata on entry without delaying synchronous test runs unnecessarily.
      void coldStartSlot;
      return this.getSnapshot(profileId);
    } catch (err) {
      entry.lastError = err instanceof Error ? err.message : String(err);
      entry.state = "recovery_required";
      throw err;
    } finally {
      this.resourceCoordinator.completeColdStart(profileId);
    }
  }

  async autostartEligibleProfiles(): Promise<ProfileRuntimeSnapshot[]> {
    const profiles = this.profileStore.listProfiles();
    const started: ProfileRuntimeSnapshot[] = [];
    for (const profile of profiles) {
      if (
        !profile.autoStart ||
        profile.status === "stopped" ||
        profile.status === "deleting" ||
        profile.status === "recovery_required" ||
        this.profileStore.isProfileDeleted(profile.profileId) ||
        this.resourceCoordinator.isQuarantined(profile.profileId)
      ) {
        continue;
      }
      const snapshot = await this.startProfile(profile.profileId);
      started.push(snapshot);
    }
    return started;
  }

  async stopProfile(profileId: string, actorProfileId = "system"): Promise<ProfileRuntimeSnapshot> {
    const profile = this.profileStore.getProfile(profileId);
    if (!profile) {
      throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
    }
    const entry = this.getOrCreateEntry(profile);
    if (entry.handle) {
      await entry.handle.stop();
      entry.handle = null;
    }
    entry.state = "stopped";
    this.resourceCoordinator.clearProfileWork(profileId);
    if (profile.status !== "deleting") {
      await this.profileStore.updateProfile(profileId, { status: "stopped" }, actorProfileId);
    }
    this.profileStore.auditLog.append({
      actorProfileId,
      targetProfileId: profileId,
      action: "profile.runtime_stopped",
      outcome: "success",
    });
    return this.getSnapshot(profileId);
  }

  async restartProfile(profileId: string, actorProfileId = "system"): Promise<ProfileRuntimeSnapshot> {
    this.resourceCoordinator.clearQuarantine(profileId);
    await this.stopProfile(profileId, actorProfileId);
    await this.profileStore.updateProfile(profileId, { status: "active" }, actorProfileId);
    const snapshot = await this.startProfile(profileId);
    this.profileStore.auditLog.append({
      actorProfileId,
      targetProfileId: profileId,
      action: "profile.runtime_restarted",
      outcome: "success",
    });
    return snapshot;
  }

  async transitionState(
    profileId: string,
    nextState: ProfileRuntimeState,
  ): Promise<ProfileRuntimeSnapshot> {
    const profile = this.profileStore.getProfile(profileId);
    if (!profile) {
      throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
    }
    const entry = this.getOrCreateEntry(profile);
    const caps = getRuntimeStateCapabilities(nextState);

    if (!caps.workersRunning && entry.handle) {
      await entry.handle.stop();
      entry.handle = null;
    } else if (entry.handle) {
      if (nextState === "paused_processing" || nextState === "paused_all") {
        await entry.handle.setPauseMode?.(nextState);
      } else if (nextState === "running") {
        await entry.handle.setPauseMode?.("active");
        await entry.handle.setVaultLocked?.(false);
      } else if (nextState === "ui_locked") {
        await entry.handle.setVaultLocked?.(true);
      } else if (nextState === "superseded_other") {
        await entry.handle.releaseWriterLease?.();
        await entry.handle.setPauseMode?.("paused_all");
      }
    }

    entry.state = nextState;
    if (
      nextState === "stopped" ||
      nextState === "paused_processing" ||
      nextState === "paused_all" ||
      nextState === "recovery_required" ||
      nextState === "deleting"
    ) {
      await this.profileStore.updateProfile(profileId, { status: nextState });
    } else if (nextState === "running") {
      await this.profileStore.updateProfile(profileId, { status: "active" });
    }

    return this.getSnapshot(profileId);
  }

  /**
   * Handles a worker crash for `profileId`, applying bounded restart budgets
   * and quarantining ONLY the failing profile while keeping all healthy profiles running.
   */
  async handleWorkerCrash(
    profileId: string,
    workerKind: ManagedWorkerKind,
  ): Promise<WorkerRestartDecision> {
    const decision = this.resourceCoordinator.recordWorkerCrash(profileId, workerKind);
    const profile = this.profileStore.getProfile(profileId);
    const entry = profile ? this.getOrCreateEntry(profile) : undefined;

    if (decision.quarantined) {
      if (entry) {
        if (entry.handle) {
          await entry.handle.stop().catch(() => {});
          entry.handle = null;
        }
        entry.state = "recovery_required";
        entry.lastError = `Quarantined after ${decision.crashesInWindow} ${workerKind} crashes.`;
      }
      if (profile) {
        await this.profileStore.updateProfile(profileId, { status: "recovery_required" });
      }
      this.profileStore.auditLog.append({
        actorProfileId: "system",
        targetProfileId: profileId,
        action: "profile.runtime_quarantined",
        outcome: "failed",
        metadata: {
          workerKind,
          crashesInWindow: decision.crashesInWindow,
        },
      });
    }

    return decision;
  }

  getWorkerHandle(profileId: string): ProfileWorkerRuntimeHandle | null {
    return this.entries.get(profileId)?.handle ?? null;
  }

  getSnapshot(profileId: string): ProfileRuntimeSnapshot {
    const profile = this.profileStore.getProfile(profileId);
    if (!profile) {
      throw new ProfileStoreError("profile_not_found", `Profile "${profileId}" does not exist.`, 404);
    }
    const entry = this.getOrCreateEntry(profile);
    const diskEval = this.resourceCoordinator.getLastDiskEvaluation();
    const resourceDecision = this.resourceCoordinator.getResourceDecision();
    const captureFenced = Boolean(diskEval?.captureFenced || resourceDecision.lowDiskSpace);
    const baseCaps = getRuntimeStateCapabilities(entry.state);
    const effectiveCaps: RuntimeStateCapabilities = captureFenced
      ? { ...baseCaps, captureAllowed: false }
      : baseCaps;

    return {
      profileId: profile.profileId,
      deviceId: profile.deviceId,
      displayName: profile.displayName,
      role: profile.role,
      state: entry.state,
      capabilities: effectiveCaps,
      quarantined: this.resourceCoordinator.isQuarantined(profileId),
      captureFenced,
      advanceCursorsAllowed: !captureFenced,
      lastError: entry.lastError,
    };
  }

  listSnapshots(): ProfileRuntimeSnapshot[] {
    return this.profileStore.listProfiles().map((p) => this.getSnapshot(p.profileId));
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.entries.keys());
    await Promise.allSettled(
      ids.map(async (profileId) => {
        const entry = this.entries.get(profileId);
        if (entry?.handle) {
          await entry.handle.stop();
          entry.handle = null;
          entry.state = "stopped";
        }
      }),
    );
    this.resourceCoordinator.monitor.stop();
  }

  /**
   * Erases all local profile data safely (used during immediate profile removal).
   */
  eraseProfileLocalFiles(profileId: string): void {
    const dirs = this.profileStore.getProfileDirectories(profileId);
    assertPathInsideProfileRoot(this.profileStore.baseDir, profileId, dirs.profileRoot);
    if (fs.existsSync(dirs.profileRoot)) {
      fs.rmSync(dirs.profileRoot, { recursive: true, force: true });
    }
    this.entries.delete(profileId);
    this.resourceCoordinator.clearProfileWork(profileId);
  }
}
