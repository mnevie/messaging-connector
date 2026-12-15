import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type {
  BrainAuthorityMode,
  LegacyCloudMigrationSnapshotInput,
  RestoreVerificationProof,
} from "@mnevie/brain-ports";
import type { VaultCaptureLeaseStatus } from "@mnevie/brain-ports/ipc";
import type {
  AppGrantRecord,
  LocalMcpCallToolResult,
  LocalMcpToolName,
} from "@mnevie/brain-context";
import type { SecretStore } from "@mnevie/connector-kit/platform";
import type {
  BrainPauseMode,
  DesktopEvalParticipationUiState,
  EmailDailyQuotaStatus,
  MemoryExplorerBrowseInput,
  MemoryExplorerBrowseResult,
  MemoryExplorerMutateInput,
  MemoryExplorerMutateResult,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
  MemoryExplorerSearchInput,
  MemoryExplorerSearchResult,
  MemoryExplorerWriteAuthority,
  VaultAccountDeletionInput,
  VaultBackupExportInput,
  VaultBackupInspectInput,
  VaultBackupInspectionView,
  VaultBackupRestoreInput,
  VaultCollisionChoice,
  VaultDeviceSwitchEvaluateInput,
  VaultLifecycleUiState,
  VaultOpenExportInput,
  VaultOpenExportResultView,
  VaultSignInEvaluateInput,
  VaultSignOutInput,
  CloudBackupDownloadInput,
  CloudBackupListResultView,
  CloudBackupRestoreInput,
  CloudBackupRotatePasswordInput,
  CloudBackupRunInput,
  CloudBackupScheduleInput,
  CloudBackupScheduleView,
} from "../ui/ipc-types.js";
import type { ConfirmDeviceSwitchResult } from "./device-switch-controller.js";
import type { AccountDeletionResult, SignOutResult } from "./sign-out-lifecycle.js";
import type { SystemResourceSample } from "./system-resource-monitor.js";
import type { VaultBackupExportResult, VaultBackupRestoreResult } from "./vault-backup-manager.js";
import type {
  ResolveVaultCollisionResult,
  VaultBindingEvaluationResult,
} from "./vault-binding-manager.js";
import {
  createElectronUtilityProcessTransport,
  createNodeChildProcessTransport,
  isBrainToMainMessage,
  type BrainInitConfig,
  type BrainVaultStatsSnapshot,
  type MainToBrainMessage,
  type NodeChildProcessTransport,
  type NodeChildProcessTransportOptions,
  type RawMessagePortLike,
  type VaultCapturePortRequestMessage,
  type VaultCapturePortResponseMessage,
  type WorkerProcessTransport,
} from "./brain-ipc-protocol.js";

export interface CreateElectronBrainWorkerTransportOptions {
  workerModulePath?: string;
  serviceName?: string;
  env?: Record<string, string | undefined>;
}

export function createElectronBrainWorkerTransport(
  options: CreateElectronBrainWorkerTransportOptions = {},
): WorkerProcessTransport {
  const workerModulePath =
    options.workerModulePath ?? fileURLToPath(new URL("./brain-worker.js", import.meta.url));
  return createElectronUtilityProcessTransport({
    workerModulePath,
    serviceName: options.serviceName ?? "mnevie-desktop-brain",
    env: options.env,
  });
}

export interface CreateNodeBrainWorkerTransportOptions
  extends NodeChildProcessTransportOptions {
  workerModulePath?: string;
}

export function createNodeBrainWorkerTransport(
  options: CreateNodeBrainWorkerTransportOptions = {},
): NodeChildProcessTransport {
  const { workerModulePath, ...transportOptions } = options;
  const resolvedPath =
    workerModulePath ?? fileURLToPath(new URL("./brain-worker.js", import.meta.url));
  return createNodeChildProcessTransport(resolvedPath, transportOptions);
}

export interface BrainWorkerHostHandlers {
  onTunnelVaultCaptureResponse?: (message: VaultCapturePortResponseMessage) => void;
  onBrainStatusChanged?: (stats: BrainVaultStatsSnapshot) => void;
  onAuthRejected?: (event: { status: 401 | 403; code: string }) => void;
  onError?: (errorCode: string, message?: string) => void;
  onExit?: (code: number) => void;
}

export interface BrainWorkerHostOptions {
  transport: WorkerProcessTransport;
  handlers?: BrainWorkerHostHandlers;
  secretStore?: SecretStore;
  deleteCloudAccount?: (params: { confirmationPhrase: string }) => Promise<void>;
  rpcTimeoutMs?: number;
  initTimeoutMs?: number;
}

const DEFAULT_BRAIN_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_BRAIN_INIT_TIMEOUT_MS = 90_000;

export class BrainWorkerHost {
  private readonly transport: WorkerProcessTransport;
  private readonly handlers: BrainWorkerHostHandlers;
  private readonly secretStore?: SecretStore;
  private readonly deleteCloudAccountHandler?: (params: {
    confirmationPhrase: string;
  }) => Promise<void>;
  private readonly rpcTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly pendingRpcs = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readyPromise: Promise<{ pid: number }>;
  private resolveReady!: (value: { pid: number }) => void;
  private rejectReady!: (err: Error) => void;
  private isReady = false;
  private exited = false;
  private disposed = false;
  private workerPid: number | undefined;
  private latestStats: BrainVaultStatsSnapshot | null = null;
  private readonly statusListeners = new Set<(stats: BrainVaultStatsSnapshot) => void>();
  private readonly exitListeners = new Set<(code: number) => void>();
  private readonly unsubMessage: () => void;
  private readonly unsubExit: () => void;

  constructor(options: BrainWorkerHostOptions) {
    this.transport = options.transport;
    this.handlers = options.handlers ?? {};
    this.secretStore = options.secretStore;
    this.deleteCloudAccountHandler = options.deleteCloudAccount;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_BRAIN_RPC_TIMEOUT_MS;
    this.initTimeoutMs =
      options.initTimeoutMs ?? options.rpcTimeoutMs ?? DEFAULT_BRAIN_INIT_TIMEOUT_MS;
    this.workerPid = options.transport.pid;

    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => {});

    this.unsubMessage = this.transport.onMessage((raw) => {
      this.handleWorkerMessage(raw);
    });
    this.unsubExit = this.transport.onExit((code) => {
      this.exited = true;
      this.rejectAllPending(new Error(`Brain worker exited with code ${code}`));
      this.handlers.onExit?.(code);
      for (const listener of Array.from(this.exitListeners)) {
        listener(code);
      }
    });
  }

  get pid(): number | undefined {
    return this.workerPid ?? this.transport.pid;
  }

  isAlive(): boolean {
    return !this.exited && !this.disposed;
  }

  onStatusChanged(listener: (stats: BrainVaultStatsSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getLatestStats(): BrainVaultStatsSnapshot | null {
    return this.latestStats;
  }

  onExit(listener: (code: number) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  private rejectAllPending(err: Error): void {
    if (!this.isReady) {
      this.isReady = true;
      this.rejectReady(err);
    }
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private callRpc<T>(
    buildMessage: (requestId: string) => MainToBrainMessage,
    transferPorts?: readonly unknown[],
    timeoutMsOverride?: number,
  ): Promise<T> {
    if (this.disposed || this.exited) {
      return Promise.reject(new Error("BrainWorkerHost is unavailable."));
    }
    const requestId = randomUUID();
    const timeoutMs = timeoutMsOverride ?? this.rpcTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(
          Object.assign(new Error(`Brain worker RPC timed out (${requestId})`), {
            code: "brain_worker_rpc_timeout",
          }),
        );
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.transport.postMessage(buildMessage(requestId), transferPorts);
    });
  }

  private handleWorkerMessage(raw: unknown): void {
    if (!isBrainToMainMessage(raw)) {
      return;
    }
    switch (raw.type) {
      case "ready": {
        this.workerPid = raw.pid;
        if (!this.isReady) {
          this.isReady = true;
          this.resolveReady({ pid: raw.pid });
        }
        return;
      }
      case "pong": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve({ ok: true });
        return;
      }
      case "rpc_result": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve(raw.data);
        return;
      }
      case "rpc_error": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.reject(
          Object.assign(new Error(`${raw.errorCode}: ${raw.message}`), {
            code: raw.errorCode,
          }),
        );
        return;
      }
      case "brain_status_changed": {
        this.latestStats = raw.stats;
        this.handlers.onBrainStatusChanged?.(raw.stats);
        for (const listener of Array.from(this.statusListeners)) {
          listener(raw.stats);
        }
        return;
      }
      case "tunnel_vault_capture_response": {
        this.handlers.onTunnelVaultCaptureResponse?.(raw.message);
        return;
      }
      case "secret_store_request": {
        void (async () => {
          try {
            if (!this.secretStore) {
              this.transport.postMessage({
                type: "secret_store_response",
                requestId: raw.requestId,
                error: "secret_store_unconfigured",
              } satisfies MainToBrainMessage);
              return;
            }
            if (raw.op === "get") {
              const value = await this.secretStore.getSecret(raw.key);
              this.transport.postMessage({
                type: "secret_store_response",
                requestId: raw.requestId,
                value,
              } satisfies MainToBrainMessage);
            } else if (raw.op === "set") {
              await this.secretStore.setSecret(raw.key, raw.value ?? "");
              this.transport.postMessage({
                type: "secret_store_response",
                requestId: raw.requestId,
                value: null,
              } satisfies MainToBrainMessage);
            } else {
              await this.secretStore.deleteSecret(raw.key);
              this.transport.postMessage({
                type: "secret_store_response",
                requestId: raw.requestId,
                value: null,
              } satisfies MainToBrainMessage);
            }
          } catch (err) {
            if (!this.disposed && !this.exited) {
              this.transport.postMessage({
                type: "secret_store_response",
                requestId: raw.requestId,
                error: err instanceof Error ? err.message : String(err),
              } satisfies MainToBrainMessage);
            }
          }
        })();
        return;
      }
      case "delete_cloud_account_request": {
        void (async () => {
          try {
            if (!this.deleteCloudAccountHandler) {
              this.transport.postMessage({
                type: "delete_cloud_account_response",
                requestId: raw.requestId,
                ok: false,
                error: "cloud_account_deletion_unavailable",
              } satisfies MainToBrainMessage);
              return;
            }
            await this.deleteCloudAccountHandler({ confirmationPhrase: raw.confirmationPhrase });
            this.transport.postMessage({
              type: "delete_cloud_account_response",
              requestId: raw.requestId,
              ok: true,
            } satisfies MainToBrainMessage);
          } catch (err) {
            if (!this.disposed && !this.exited) {
              this.transport.postMessage({
                type: "delete_cloud_account_response",
                requestId: raw.requestId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              } satisfies MainToBrainMessage);
            }
          }
        })();
        return;
      }
      case "auth_rejected": {
        this.handlers.onAuthRejected?.({ status: raw.status, code: raw.code });
        return;
      }
      case "error": {
        this.handlers.onError?.(raw.errorCode, raw.message);
        return;
      }
    }
  }

  async waitUntilReady(timeoutMs = this.initTimeoutMs): Promise<{ pid: number }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for Brain worker ready")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async ping(): Promise<boolean> {
    await this.callRpc<{ ok: true }>((requestId) => ({ type: "ping", requestId }));
    return true;
  }

  async init(config: BrainInitConfig = {}): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>(
      (requestId) => ({
        type: "init",
        requestId,
        config,
      }),
      undefined,
      this.initTimeoutMs,
    );
    this.latestStats = stats;
    return stats;
  }

  async attachVaultCapturePort(port1: RawMessagePortLike): Promise<void> {
    await this.callRpc<{ attached: boolean }>(
      (requestId) => ({ type: "attach_vault_capture_port", requestId }),
      [port1],
    );
  }

  async getVaultStats(): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "get_vault_stats",
      requestId,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setVaultLocked(locked: boolean): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_vault_locked",
      requestId,
      locked,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setLeaseMode(
    mode: VaultCaptureLeaseStatus,
    writerGeneration?: number,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_lease_mode",
      requestId,
      mode,
      ...(writerGeneration !== undefined ? { writerGeneration } : {}),
    }));
    this.latestStats = stats;
    return stats;
  }

  async setPauseMode(pauseMode: BrainPauseMode): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_pause_mode",
      requestId,
      pauseMode,
    }));
    this.latestStats = stats;
    return stats;
  }

  async updateSystemResources(
    sample: Partial<SystemResourceSample> | null,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "update_system_resources",
      requestId,
      sample,
    }));
    this.latestStats = stats;
    return stats;
  }

  async configureBrokerSession(input: {
    signedInUserId?: string | null;
    brokerBaseUrl?: string | null;
    dashboardBaseUrl?: string | null;
    authToken?: string | null;
    connect?: boolean;
    takeover?: boolean;
    releaseLease?: boolean;
  }): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "configure_broker_session",
      requestId,
      ...input,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setEmailQuotaStatus(
    quota: EmailDailyQuotaStatus | null,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_email_quota_status",
      requestId,
      quota,
    }));
    this.latestStats = stats;
    return stats;
  }

  async recordProcessedEvent(input: {
    processedAtIso?: string;
    liveQueued?: number;
    backfillQueued?: number;
  } = {}): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "record_processed_event",
      requestId,
      ...input,
    }));
    this.latestStats = stats;
    return stats;
  }

  async getVaultLifecycleState(): Promise<VaultLifecycleUiState> {
    return await this.callRpc<VaultLifecycleUiState>((requestId) => ({
      type: "get_vault_lifecycle_state",
      requestId,
    }));
  }

  async evaluateSignInBinding(
    input: VaultSignInEvaluateInput,
  ): Promise<{ evaluation: VaultBindingEvaluationResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "evaluate_sign_in_binding",
      requestId,
      input,
    }));
  }

  async resolveVaultCollision(
    choice: VaultCollisionChoice,
  ): Promise<{ result: ResolveVaultCollisionResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "resolve_vault_collision",
      requestId,
      choice,
    }));
  }

  async executeSignOut(
    input: VaultSignOutInput,
  ): Promise<{ result: SignOutResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "execute_sign_out",
      requestId,
      input,
    }));
  }

  async executeAccountDeletion(
    input: VaultAccountDeletionInput,
  ): Promise<{ result: AccountDeletionResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "execute_account_deletion",
      requestId,
      input,
    }));
  }

  async evaluateDeviceSwitch(
    input: VaultDeviceSwitchEvaluateInput,
  ): Promise<{ lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "evaluate_device_switch",
      requestId,
      input,
    }));
  }

  async confirmDeviceSwitch(
    confirmStrandedEvidenceWarning: boolean,
    newWriterGeneration?: number,
  ): Promise<{ result: ConfirmDeviceSwitchResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "confirm_device_switch",
      requestId,
      confirmStrandedEvidenceWarning,
      ...(newWriterGeneration !== undefined ? { newWriterGeneration } : {}),
    }));
  }

  async acknowledgeReadOnlyMode(): Promise<{ lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "acknowledge_read_only_mode",
      requestId,
    }));
  }

  async exportVaultBackup(
    input: VaultBackupExportInput,
  ): Promise<{ result: VaultBackupExportResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "export_vault_backup",
      requestId,
      input,
    }));
  }

  async inspectVaultBackup(
    input: VaultBackupInspectInput,
  ): Promise<VaultBackupInspectionView> {
    return await this.callRpc((requestId) => ({
      type: "inspect_vault_backup",
      requestId,
      input,
    }));
  }

  async restoreVaultBackup(
    input: VaultBackupRestoreInput,
  ): Promise<{ result: VaultBackupRestoreResult; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "restore_vault_backup",
      requestId,
      input,
    }));
  }

  async exportOpenVault(
    input: VaultOpenExportInput,
  ): Promise<{ result: VaultOpenExportResultView; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc(
      (requestId) => ({
        type: "export_open_vault",
        requestId,
        input,
      }),
      undefined,
      this.initTimeoutMs,
    );
  }

  async listCloudBackups(auth?: {
    dashboardBaseUrl?: string;
    authToken?: string;
  }): Promise<CloudBackupListResultView> {
    return await this.callRpc((requestId) => ({
      type: "list_cloud_backups",
      requestId,
      ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
      ...(auth?.authToken ? { authToken: auth.authToken } : {}),
    }));
  }

  async runCloudBackup(
    input: CloudBackupRunInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ result: unknown; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc(
      (requestId) => ({
        type: "run_cloud_backup",
        requestId,
        input,
        ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
        ...(auth?.authToken ? { authToken: auth.authToken } : {}),
      }),
      undefined,
      this.initTimeoutMs,
    );
  }

  async rotateCloudBackupPassword(
    input: CloudBackupRotatePasswordInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ result: unknown; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc(
      (requestId) => ({
        type: "rotate_cloud_backup_password",
        requestId,
        input,
        ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
        ...(auth?.authToken ? { authToken: auth.authToken } : {}),
      }),
      undefined,
      this.initTimeoutMs,
    );
  }

  async restoreCloudBackup(
    input: CloudBackupRestoreInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ result: unknown; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc(
      (requestId) => ({
        type: "restore_cloud_backup",
        requestId,
        input,
        ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
        ...(auth?.authToken ? { authToken: auth.authToken } : {}),
      }),
      undefined,
      this.initTimeoutMs,
    );
  }

  async downloadCloudBackup(
    input: CloudBackupDownloadInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ result: unknown; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc(
      (requestId) => ({
        type: "download_cloud_backup",
        requestId,
        input,
        ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
        ...(auth?.authToken ? { authToken: auth.authToken } : {}),
      }),
      undefined,
      this.initTimeoutMs,
    );
  }

  async deleteCloudBackup(
    backupId: string,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ result: unknown; lifecycle: VaultLifecycleUiState }> {
    return await this.callRpc((requestId) => ({
      type: "delete_cloud_backup",
      requestId,
      backupId,
      ...(auth?.dashboardBaseUrl ? { dashboardBaseUrl: auth.dashboardBaseUrl } : {}),
      ...(auth?.authToken ? { authToken: auth.authToken } : {}),
    }));
  }

  async configureCloudBackupSchedule(
    input: CloudBackupScheduleInput,
  ): Promise<CloudBackupScheduleView> {
    return await this.callRpc((requestId) => ({
      type: "configure_cloud_backup_schedule",
      requestId,
      input,
    }));
  }

  async importLegacyCloudSnapshot(
    snapshot: LegacyCloudMigrationSnapshotInput,
    options: { verifiedAt?: string } = {},
  ): Promise<{
    proof: RestoreVerificationProof;
    stats: BrainVaultStatsSnapshot;
    lifecycle: VaultLifecycleUiState;
  }> {
    const out = await this.callRpc<{
      proof: RestoreVerificationProof;
      stats: BrainVaultStatsSnapshot;
      lifecycle: VaultLifecycleUiState;
    }>(
      (requestId) => ({
        type: "import_legacy_cloud_snapshot",
        requestId,
        snapshot,
        ...(options.verifiedAt ? { verifiedAt: options.verifiedAt } : {}),
      }),
      undefined,
      this.initTimeoutMs,
    );
    this.latestStats = out.stats;
    return out;
  }

  async setAuthorityMode(
    authorityMode: BrainAuthorityMode,
    options: { shadowMode?: boolean } = {},
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_authority_mode",
      requestId,
      authorityMode,
      ...(options.shadowMode !== undefined ? { shadowMode: options.shadowMode } : {}),
    }));
    this.latestStats = stats;
    return stats;
  }

  async memoryExplorerGetAuthority(): Promise<MemoryExplorerWriteAuthority> {
    return await this.callRpc<MemoryExplorerWriteAuthority>((requestId) => ({
      type: "memory_explorer_get_authority",
      requestId,
    }));
  }

  async memoryExplorerBrowse(
    input: MemoryExplorerBrowseInput,
  ): Promise<MemoryExplorerBrowseResult> {
    return await this.callRpc<MemoryExplorerBrowseResult>((requestId) => ({
      type: "memory_explorer_browse",
      requestId,
      input,
    }));
  }

  async memoryExplorerSearch(
    input: MemoryExplorerSearchInput,
  ): Promise<MemoryExplorerSearchResult> {
    return await this.callRpc<MemoryExplorerSearchResult>((requestId) => ({
      type: "memory_explorer_search",
      requestId,
      input,
    }));
  }

  async memoryExplorerGetProvenance(
    input: MemoryExplorerProvenanceInput,
  ): Promise<MemoryExplorerProvenanceResult> {
    return await this.callRpc<MemoryExplorerProvenanceResult>((requestId) => ({
      type: "memory_explorer_get_provenance",
      requestId,
      input,
    }));
  }

  async memoryExplorerMutate(
    input: MemoryExplorerMutateInput,
  ): Promise<MemoryExplorerMutateResult> {
    return await this.callRpc<MemoryExplorerMutateResult>((requestId) => ({
      type: "memory_explorer_mutate",
      requestId,
      input,
    }));
  }

  async evalParticipationGetState(options?: {
    syncFromCloud?: boolean;
  }): Promise<DesktopEvalParticipationUiState> {
    return await this.callRpc<DesktopEvalParticipationUiState>((requestId) => ({
      type: "eval_participation_get_state",
      requestId,
      ...(options?.syncFromCloud !== undefined ? { syncFromCloud: options.syncFromCloud } : {}),
    }));
  }

  async evalParticipationSetEnabled(enabled: boolean): Promise<{
    ok: boolean;
    reason?: "accountless_mode_forbidden" | "cloud_sync_failed";
    snapshot: DesktopEvalParticipationUiState;
  }> {
    return await this.callRpc<{
      ok: boolean;
      reason?: "accountless_mode_forbidden" | "cloud_sync_failed";
      snapshot: DesktopEvalParticipationUiState;
    }>((requestId) => ({
      type: "eval_participation_set_enabled",
      requestId,
      enabled,
    }));
  }

  async syncLocalAppGrants(grants: readonly AppGrantRecord[]): Promise<void> {
    await this.callRpc<{ synced: number }>((requestId) => ({
      type: "sync_local_app_grants",
      requestId,
      grants: grants.map((g) => structuredClone(g)),
    }));
  }

  async localMcpListTools(params: {
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<Array<{ name: LocalMcpToolName }>> {
    return await this.callRpc<Array<{ name: LocalMcpToolName }>>((requestId) => ({
      type: "local_mcp_list_tools",
      requestId,
      clientId: params.clientId,
      ...(params.grantSnapshot ? { grantSnapshot: params.grantSnapshot } : {}),
    }));
  }

  async localMcpCallTool(params: {
    toolName: LocalMcpToolName;
    args: unknown;
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<LocalMcpCallToolResult> {
    return await this.callRpc<LocalMcpCallToolResult>((requestId) => ({
      type: "local_mcp_call_tool",
      requestId,
      toolName: params.toolName,
      args: params.args,
      clientId: params.clientId,
      ...(params.grantSnapshot ? { grantSnapshot: params.grantSnapshot } : {}),
    }));
  }

  forwardTunnelCaptureRequest(message: VaultCapturePortRequestMessage): void {
    if (this.disposed || this.exited) {
      return;
    }
    this.transport.postMessage({
      type: "tunnel_vault_capture_request",
      requestId: message.requestId,
      message,
    } satisfies MainToBrainMessage);
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    if (!this.exited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.callRpc<{ stopped: boolean }>(
            (requestId) => ({ type: "stop", requestId }),
            undefined,
            timeoutMs,
          ).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubMessage();
    this.unsubExit();
    this.rejectAllPending(new Error("BrainWorkerHost disposed"));
    this.transport.kill();
  }
}
