import { createRequire } from "node:module";
import { MessageChannel } from "node:worker_threads";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  type VaultCaptureLeaseStatus,
  type VaultCaptureRequest,
  type VaultCaptureResponse,
} from "@mnevie/brain-ports/ipc";
import type {
  ConnectorAppConfig,
  NormalizedIncomingEvent,
} from "@mnevie/connector-core";
import type {
  ConnectorActionResult,
  ConnectorDirection,
  PlatformKind,
} from "@mnevie/connector-core/ui";
import type {
  BrainAuthorityMode,
  JobQueueMode,
  LegacyCloudMigrationSnapshotInput,
} from "@mnevie/brain-ports";
import type { AppGrantRecord, LocalMcpToolName } from "@mnevie/brain-context";
import type {
  AddDestinationInput,
  AppUiState,
  BrainPauseMode,
  BrainRuntimeUiStatus,
  BrokerConnectionStatus,
  EmailDailyQuotaStatus,
  LeaseMachineState,
  MemoryExplorerBrowseInput,
  MemoryExplorerMutateInput,
  MemoryExplorerProvenanceInput,
  MemoryExplorerSearchInput,
  ShadowParityDiagnosticsView,
  VaultAccountDeletionInput,
  VaultBackupExportInput,
  VaultBackupInspectInput,
  VaultBackupRestoreInput,
  VaultCollisionChoice,
  VaultDeviceSwitchEvaluateInput,
  VaultLifecycleUiState,
  VaultOpenExportInput,
  VaultSignInEvaluateInput,
  VaultSignOutInput,
  CloudBackupDownloadInput,
  CloudBackupRestoreInput,
  CloudBackupRotatePasswordInput,
  CloudBackupRunInput,
  CloudBackupScheduleInput,
} from "../ui/ipc-types.js";
import type { SystemResourceSample } from "./system-resource-monitor.js";

const require = createRequire(import.meta.url);

export {
  BoundedCaptureRelay,
  DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_BYTES,
  DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_REQUESTS,
  DEFAULT_CAPTURE_RELAY_REQUEST_TIMEOUT_MS,
  DEFAULT_WORKER_ENV_ALLOWLIST,
  buildAllowlistedWorkerEnv,
  createNodeChildProcessTransport,
  nextWorkerGeneration,
  type BoundedCaptureRelayOptions,
  type BoundedCaptureRelayStats,
  type BuildAllowlistedWorkerEnvOptions,
  type NodeChildProcessTransport,
  type NodeChildProcessTransportOptions,
} from "./node-child-transport.js";

export interface RawMessagePortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
  removeListener?(event: string, listener: (...args: never[]) => void): unknown;
  start?(): void;
  close?(): void;
}

export interface MessagePortLike {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  start(): void;
  close(): void;
}

export interface ParentPortLike {
  postMessage(message: unknown): void;
  on(
    event: "message",
    listener: (event: { data: unknown; ports?: unknown[] }) => void,
  ): unknown;
  off?(
    event: "message",
    listener: (event: { data: unknown; ports?: unknown[] }) => void,
  ): unknown;
  removeListener?(
    event: "message",
    listener: (event: { data: unknown; ports?: unknown[] }) => void,
  ): unknown;
}

export interface WorkerProcessTransport {
  readonly pid?: number;
  postMessage(message: unknown, transferPorts?: readonly unknown[]): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onExit(listener: (code: number) => void): () => void;
  kill(): boolean;
}

interface ElectronUtilityProcessLike {
  pid?: number;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  postMessage(message: unknown, transfer?: unknown[]): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(): boolean;
}

interface ElectronRuntimeApis {
  utilityProcess?: {
    fork(
      modulePath: string,
      args?: string[],
      options?: {
        serviceName?: string;
        stdio?: "inherit" | "ignore" | "pipe" | Array<"inherit" | "ignore" | "pipe">;
        env?: Record<string, string | undefined>;
      },
    ): ElectronUtilityProcessLike;
  };
  MessageChannelMain?: new () => {
    port1: RawMessagePortLike;
    port2: RawMessagePortLike;
  };
}

export function getElectronMainApisOrNull(): ElectronRuntimeApis | null {
  try {
    const mod = require("electron") as ElectronRuntimeApis;
    if (mod && typeof mod === "object" && mod.utilityProcess && mod.MessageChannelMain) {
      return mod;
    }
    return null;
  } catch {
    return null;
  }
}

export function createElectronUtilityProcessTransport(options: {
  workerModulePath: string;
  serviceName: string;
  env?: Record<string, string | undefined>;
}): WorkerProcessTransport {
  const electronMod = getElectronMainApisOrNull();
  if (!electronMod?.utilityProcess) {
    throw new Error("Electron utilityProcess API is unavailable outside an Electron runtime.");
  }
  const child = electronMod.utilityProcess.fork(options.workerModulePath, [], {
    serviceName: options.serviceName,
    stdio: "pipe",
    ...(options.env ? { env: options.env } : {}),
  });
  child.stdout?.on("data", (chunk: string | Uint8Array) => {
    process.stdout.write(chunk);
  });
  child.stderr?.on("data", (chunk: string | Uint8Array) => {
    process.stderr.write(chunk);
  });

  return {
    get pid() {
      return child.pid;
    },
    postMessage(message: unknown, transferPorts?: readonly unknown[]): void {
      if (transferPorts && transferPorts.length > 0) {
        child.postMessage(message, [...transferPorts]);
      } else {
        child.postMessage(message);
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      child.on("message", listener);
      return () => {
        if (typeof child.off === "function") {
          child.off("message", listener as (...args: unknown[]) => void);
        } else if (typeof child.removeListener === "function") {
          child.removeListener("message", listener as (...args: unknown[]) => void);
        }
      };
    },
    onExit(listener: (code: number) => void): () => void {
      child.on("exit", listener);
      return () => {
        if (typeof child.off === "function") {
          child.off("exit", listener as (...args: unknown[]) => void);
        } else if (typeof child.removeListener === "function") {
          child.removeListener("exit", listener as (...args: unknown[]) => void);
        }
      };
    },
    kill(): boolean {
      return child.kill();
    },
  };
}

export function wrapRawMessagePort(raw: RawMessagePortLike): MessagePortLike {
  return {
    postMessage(message: unknown): void {
      raw.postMessage(message);
    },
    onMessage(listener: (message: unknown) => void): () => void {
      const handler = (ev: unknown) => {
        const payload =
          ev &&
          typeof ev === "object" &&
          "data" in ev &&
          ("ports" in ev || !("channel" in ev && "type" in ev))
            ? (ev as { data: unknown }).data
            : ev;
        listener(payload);
      };
      raw.on("message", handler);
      raw.start?.();
      return () => {
        if (typeof raw.off === "function") {
          raw.off("message", handler as (...args: never[]) => void);
        } else if (typeof raw.removeListener === "function") {
          raw.removeListener("message", handler as (...args: never[]) => void);
        }
      };
    },
    onClose(listener: () => void): () => void {
      raw.on("close", listener);
      return () => {
        if (typeof raw.off === "function") {
          raw.off("close", listener as (...args: never[]) => void);
        } else if (typeof raw.removeListener === "function") {
          raw.removeListener("close", listener as (...args: never[]) => void);
        }
      };
    },
    start(): void {
      raw.start?.();
    },
    close(): void {
      raw.close?.();
    },
  };
}

export function createElectronMessageChannelPair(): {
  rawPort1: RawMessagePortLike;
  rawPort2: RawMessagePortLike;
} {
  const electronMod = getElectronMainApisOrNull();
  if (!electronMod?.MessageChannelMain) {
    throw new Error("Electron MessageChannelMain API is unavailable outside an Electron runtime.");
  }
  const ch = new electronMod.MessageChannelMain();
  return { rawPort1: ch.port1, rawPort2: ch.port2 };
}

export function createNodeMessageChannelPair(): {
  rawPort1: RawMessagePortLike;
  rawPort2: RawMessagePortLike;
  port1: MessagePortLike;
  port2: MessagePortLike;
} {
  const ch = new MessageChannel();
  const rawPort1 = ch.port1 as unknown as RawMessagePortLike;
  const rawPort2 = ch.port2 as unknown as RawMessagePortLike;
  return {
    rawPort1,
    rawPort2,
    port1: wrapRawMessagePort(rawPort1),
    port2: wrapRawMessagePort(rawPort2),
  };
}

// ============================================================================
// Direct Brain <-> Connector Vault Capture Port Protocol
// ============================================================================

export interface VaultCapturePortRequestMessage {
  channel: typeof VAULT_CAPTURE_IPC_CHANNEL;
  type: "vault_capture_request";
  requestId: string;
  payload: VaultCaptureRequest;
}

export interface VaultCapturePortResponseMessage {
  channel: typeof VAULT_CAPTURE_IPC_CHANNEL;
  type: "vault_capture_response";
  requestId: string;
  response?: VaultCaptureResponse;
  error?: {
    code: string;
    message: string;
  };
}

export type VaultCapturePortMessage =
  | VaultCapturePortRequestMessage
  | VaultCapturePortResponseMessage;

export function isVaultCapturePortRequest(raw: unknown): raw is VaultCapturePortRequestMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return (
    r["channel"] === VAULT_CAPTURE_IPC_CHANNEL &&
    r["type"] === "vault_capture_request" &&
    typeof r["requestId"] === "string" &&
    typeof r["payload"] === "object" &&
    r["payload"] !== null
  );
}

export function isVaultCapturePortResponse(raw: unknown): raw is VaultCapturePortResponseMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return (
    r["channel"] === VAULT_CAPTURE_IPC_CHANNEL &&
    r["type"] === "vault_capture_response" &&
    typeof r["requestId"] === "string"
  );
}

// ============================================================================
// Main <-> Brain UtilityProcess Protocol
// ============================================================================

export interface BrainInitConfig {
  deviceId?: string;
  vaultDir?: string;
  vaultId?: string;
  brainVersion?: string;
  protocolVersion?: string;
  brokerBaseUrl?: string;
  dashboardBaseUrl?: string;
  authToken?: string;
  signedInUserId?: string | null;
  persistStatePath?: string;
  minCaptureDiskBytes?: number;
  initialOnBattery?: boolean;
  upgradeUrl?: string;
  useSqliteVault?: boolean;
  shadowMode?: boolean;
  shadowParityEnabled?: boolean;
  authorityMode?: "cloud_legacy" | "desktop_primary";
  runtimeMode?: "single_user" | "family";
  hostKind?: "desktop" | "headless";
  platformKind?: PlatformKind;
  allowTestSecretStoreFallback?: boolean;
}

export interface BrainVaultStatsSnapshot {
  initialized: boolean;
  vaultId: string;
  hasVaultDek: boolean;
  vaultLocked: boolean;
  leaseMode: VaultCaptureLeaseStatus;
  writerGeneration: number;
  committedEvidenceCount: number;
  captureCursors: Record<string, string>;
  connectionStatus: BrokerConnectionStatus;
  reconnectAttempt: number;
  leaseState: LeaseMachineState;
  holderDeviceLabel: string | null;
  pauseMode: BrainPauseMode;
  effectiveQueueMode: JobQueueMode;
  authorityMode?: BrainAuthorityMode;
  legacyCloudUploadsPaused?: boolean;
  lowDiskSpace: boolean;
  freeDiskBytes: number | null;
  schedulerThrottled: boolean;
  onBattery: boolean;
  systemWarningMessage: string | null;
  forcedUpdate: {
    minSupportedVersion: string;
    reason: string;
    upgradeUrl?: string;
  } | null;
  lastProcessedAtIso: string | null;
  liveQueued: number;
  backfillQueued: number;
  emailQuota: EmailDailyQuotaStatus | null;
  shadowParity?: ShadowParityDiagnosticsView;
  ocrAvailable?: boolean;
  ocrUnavailableReason?: string | null;
  lifecycle?: VaultLifecycleUiState;
}

export function toBrainRuntimeUiStatus(stats: BrainVaultStatsSnapshot): BrainRuntimeUiStatus {
  return {
    connectionStatus: stats.connectionStatus,
    reconnectAttempt: stats.reconnectAttempt,
    leaseState: stats.leaseState,
    holderDeviceLabel: stats.holderDeviceLabel,
    pauseMode: stats.pauseMode,
    ...(stats.authorityMode ? { authorityMode: stats.authorityMode } : {}),
    ...(stats.legacyCloudUploadsPaused !== undefined
      ? { legacyCloudUploadsPaused: stats.legacyCloudUploadsPaused }
      : {}),
    lowDiskSpace: stats.lowDiskSpace,
    freeDiskBytes: stats.freeDiskBytes,
    schedulerThrottled: stats.schedulerThrottled,
    onBattery: stats.onBattery,
    systemWarningMessage: stats.systemWarningMessage,
    forcedUpdate: stats.forcedUpdate ? { ...stats.forcedUpdate } : null,
    lastProcessedAtIso: stats.lastProcessedAtIso,
    liveQueued: stats.liveQueued,
    backfillQueued: stats.backfillQueued,
    emailQuota: stats.emailQuota ? { ...stats.emailQuota } : null,
    ...(stats.shadowParity ? { shadowParity: { ...stats.shadowParity } } : {}),
    ...(stats.ocrAvailable !== undefined ? { ocrAvailable: stats.ocrAvailable } : {}),
    ...(stats.ocrUnavailableReason !== undefined
      ? { ocrUnavailableReason: stats.ocrUnavailableReason }
      : {}),
  };
}

export type MainToBrainMessage =
  | { type: "ping"; requestId: string }
  | { type: "init"; requestId: string; config: BrainInitConfig }
  | { type: "attach_vault_capture_port"; requestId: string }
  | { type: "get_vault_stats"; requestId: string }
  | { type: "get_vault_lifecycle_state"; requestId: string }
  | { type: "set_vault_locked"; requestId: string; locked: boolean }
  | {
      type: "set_lease_mode";
      requestId: string;
      mode: VaultCaptureLeaseStatus;
      writerGeneration?: number;
    }
  | { type: "set_pause_mode"; requestId: string; pauseMode: BrainPauseMode }
  | {
      type: "update_system_resources";
      requestId: string;
      sample: Partial<SystemResourceSample> | null;
    }
  | {
      type: "configure_broker_session";
      requestId: string;
      signedInUserId?: string | null;
      brokerBaseUrl?: string | null;
      dashboardBaseUrl?: string | null;
      authToken?: string | null;
      connect?: boolean;
      takeover?: boolean;
      releaseLease?: boolean;
    }
  | {
      type: "set_email_quota_status";
      requestId: string;
      quota: EmailDailyQuotaStatus | null;
    }
  | {
      type: "record_processed_event";
      requestId: string;
      processedAtIso?: string;
      liveQueued?: number;
      backfillQueued?: number;
    }
  | { type: "evaluate_sign_in_binding"; requestId: string; input: VaultSignInEvaluateInput }
  | { type: "resolve_vault_collision"; requestId: string; choice: VaultCollisionChoice }
  | { type: "execute_sign_out"; requestId: string; input: VaultSignOutInput }
  | { type: "execute_account_deletion"; requestId: string; input: VaultAccountDeletionInput }
  | { type: "evaluate_device_switch"; requestId: string; input: VaultDeviceSwitchEvaluateInput }
  | {
      type: "confirm_device_switch";
      requestId: string;
      confirmStrandedEvidenceWarning: boolean;
      newWriterGeneration?: number;
    }
  | { type: "acknowledge_read_only_mode"; requestId: string }
  | { type: "export_vault_backup"; requestId: string; input: VaultBackupExportInput }
  | { type: "inspect_vault_backup"; requestId: string; input: VaultBackupInspectInput }
  | { type: "restore_vault_backup"; requestId: string; input: VaultBackupRestoreInput }
  | { type: "export_open_vault"; requestId: string; input: VaultOpenExportInput }
  | {
      type: "list_cloud_backups";
      requestId: string;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "run_cloud_backup";
      requestId: string;
      input: CloudBackupRunInput;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "rotate_cloud_backup_password";
      requestId: string;
      input: CloudBackupRotatePasswordInput;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "restore_cloud_backup";
      requestId: string;
      input: CloudBackupRestoreInput;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "download_cloud_backup";
      requestId: string;
      input: CloudBackupDownloadInput;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "delete_cloud_backup";
      requestId: string;
      backupId: string;
      dashboardBaseUrl?: string;
      authToken?: string;
    }
  | {
      type: "configure_cloud_backup_schedule";
      requestId: string;
      input: CloudBackupScheduleInput;
    }
  | {
      type: "import_legacy_cloud_snapshot";
      requestId: string;
      snapshot: LegacyCloudMigrationSnapshotInput;
      verifiedAt?: string;
    }
  | {
      type: "set_authority_mode";
      requestId: string;
      authorityMode: BrainAuthorityMode;
      shadowMode?: boolean;
    }
  | {
      type: "sync_local_app_grants";
      requestId: string;
      grants: AppGrantRecord[];
    }
  | {
      type: "local_mcp_list_tools";
      requestId: string;
      clientId: string;
      grantSnapshot?: AppGrantRecord;
    }
  | {
      type: "local_mcp_call_tool";
      requestId: string;
      toolName: LocalMcpToolName;
      args: unknown;
      clientId: string;
      grantSnapshot?: AppGrantRecord;
    }
  | { type: "tunnel_vault_capture_request"; requestId: string; message: VaultCapturePortRequestMessage }
  | { type: "secret_store_response"; requestId: string; value?: string | null; error?: string }
  | { type: "delete_cloud_account_response"; requestId: string; ok: boolean; error?: string }
  | { type: "memory_explorer_get_authority"; requestId: string }
  | { type: "memory_explorer_browse"; requestId: string; input: MemoryExplorerBrowseInput }
  | { type: "memory_explorer_search"; requestId: string; input: MemoryExplorerSearchInput }
  | { type: "memory_explorer_get_provenance"; requestId: string; input: MemoryExplorerProvenanceInput }
  | { type: "memory_explorer_mutate"; requestId: string; input: MemoryExplorerMutateInput }
  | { type: "eval_participation_get_state"; requestId: string; syncFromCloud?: boolean }
  | { type: "eval_participation_set_enabled"; requestId: string; enabled: boolean }
  | { type: "stop"; requestId: string };

export type BrainToMainMessage =
  | { type: "ready"; pid: number }
  | { type: "pong"; requestId: string }
  | { type: "rpc_result"; requestId: string; data?: unknown }
  | { type: "rpc_error"; requestId: string; errorCode: string; message: string }
  | { type: "brain_status_changed"; stats: BrainVaultStatsSnapshot }
  | { type: "tunnel_vault_capture_response"; message: VaultCapturePortResponseMessage }
  | {
      type: "secret_store_request";
      requestId: string;
      op: "get" | "set" | "delete";
      key: string;
      value?: string;
    }
  | { type: "delete_cloud_account_request"; requestId: string; confirmationPhrase: string }
  | { type: "auth_rejected"; status: 401 | 403; code: string }
  | { type: "error"; errorCode: string; message?: string };

export function isMainToBrainMessage(raw: unknown): raw is MainToBrainMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return typeof r["type"] === "string";
}

export function isBrainToMainMessage(raw: unknown): raw is BrainToMainMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return typeof r["type"] === "string";
}

// ============================================================================
// Main <-> Connector UtilityProcess Protocol
// ============================================================================

export interface ConnectorWorkerInitOptions {
  appName?: string;
  appVersion?: string;
  userDataDir?: string;
  platformKind?: PlatformKind;
  runtimeMode?: "single_user" | "family";
  hostKind?: "desktop" | "headless";
  connectorsConfig?: ConnectorAppConfig;
  connectorsConfigPath?: string;
  pluginConfigOverrides?: Record<string, Record<string, unknown>>;
  shutdownTimeoutMs?: number;
  enableTestDispatch?: boolean;
  useTunnelForVaultCapture?: boolean;
}

export type MainToConnectorMessage =
  | { type: "ping"; requestId: string }
  | { type: "init"; requestId: string; options: ConnectorWorkerInitOptions }
  | { type: "attach_vault_capture_port"; requestId: string }
  | { type: "get_ui_state"; requestId: string }
  | {
      type: "invoke_action";
      requestId: string;
      direction: ConnectorDirection;
      connectorId: string;
      actionId: string;
      payload?: Record<string, unknown>;
    }
  | { type: "filters_set_mode"; requestId: string; connectorId: string; mode: "opt_out" | "opt_in" }
  | {
      type: "filters_toggle_excluded";
      requestId: string;
      connectorId: string;
      externalId: string;
      excluded: boolean;
    }
  | {
      type: "filters_toggle_attachments";
      requestId: string;
      connectorId: string;
      externalId: string;
      enabled: boolean;
    }
  | { type: "filters_refresh_chats"; requestId: string; connectorId: string }
  | {
      type: "routes_set_enabled";
      requestId: string;
      incomingId: string;
      outgoingId: string;
      enabled: boolean;
    }
  | { type: "destinations_list_catalog"; requestId: string }
  | { type: "destinations_add"; requestId: string; input: AddDestinationInput }
  | { type: "export_diagnostics"; requestId: string; scope?: string }
  | {
      type: "dispatch_test_events";
      requestId: string;
      incomingId: string;
      events: readonly NormalizedIncomingEvent[];
    }
  | {
      type: "tunnel_vault_capture_response";
      message: VaultCapturePortResponseMessage;
      disconnected?: boolean;
    }
  | {
      type: "set_brain_status";
      requestId: string;
      brainStatus: BrainRuntimeUiStatus;
    }
  | {
      type: "set_brain_pause_mode";
      requestId: string;
      pauseMode: BrainPauseMode;
    }
  | { type: "stop"; requestId: string };

export type ConnectorToMainMessage =
  | { type: "ready"; pid: number }
  | { type: "pong"; requestId: string }
  | { type: "rpc_result"; requestId: string; data?: unknown }
  | { type: "rpc_error"; requestId: string; errorCode: string; message: string }
  | { type: "ui_state"; state: AppUiState }
  | { type: "brain_pause_mode_requested"; pauseMode: BrainPauseMode }
  | { type: "tunnel_vault_capture_request"; message: VaultCapturePortRequestMessage }
  | { type: "error"; errorCode: string; message?: string };

export type ConnectorActionResultWire = ConnectorActionResult;

export function isMainToConnectorMessage(raw: unknown): raw is MainToConnectorMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return typeof r["type"] === "string";
}

export function isConnectorToMainMessage(raw: unknown): raw is ConnectorToMainMessage {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return typeof r["type"] === "string";
}
