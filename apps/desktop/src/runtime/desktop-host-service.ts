import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConnectorAppConfigOverrideSchema,
  ConnectorRouter,
  PluginLoader,
  RouteConfigEntrySchema,
  deepMergeRecords,
  isSecretConfigSchemaProperty,
  mergeConnectorConfigs,
  parseConnectorAppConfig,
  stripSecretConfigFields,
  validateAndSplitDestinationConfig,
  type ConnectorAppConfig,
  type ConnectorAppConfigOverride,
  type ConnectorPluginContext,
  type ConnectorPluginLogger,
  type HostRuntimeKind,
  type IncomingConnectorInstance,
  type LoadedIncomingPluginDescriptor,
  type LoadedOutgoingPluginDescriptor,
  type NormalizedIncomingEvent,
  type OutgoingConnectorInstance,
  type RouteConfigEntry,
  type RuntimeMode,
} from "@mnevie/connector-core";
import type {
  ConnectorActionResult,
  ConnectorDirection,
  ConnectorStatus,
} from "@mnevie/connector-core/ui";
import {
  sanitizeErrorCode,
  type SanitizedDiagnosticsSnapshot,
} from "@mnevie/connector-kit/diagnostics";
import {
  ElectronAutoUpdaterAdapter,
  createDirectoryAppPaths,
  createElectronPlatformAdapters,
  createInMemorySecretStore,
  ensureAppDirectories,
  getPlatformInfo,
  getPlatformKind,
  isElectronRuntime,
  whenElectronReady,
  type AppPaths,
  type ElectronUpdaterLike,
  type PlatformAdapters,
  type PlatformKind,
  type SecretStore,
  type TrayMenuItem,
  type UpdaterAdapter,
  type UpdaterStatusEvent,
} from "@mnevie/connector-kit/platform";
import { createPlatformSecretStore } from "./windows-dpapi-store.js";
import { ExternalAssistantManager } from "./external-assistant-manager.js";
import {
  createConnectorShell,
  type ConnectorShell,
  type ConnectorShellStatus,
} from "@mnevie/connector-kit/shell";
import type {
  BrainAuthorityMode,
  LegacyCloudMigrationSnapshot,
  RestoreVerificationProof,
} from "@mnevie/brain-ports";
import type { AppGrantRecord } from "@mnevie/brain-context";
import type {
  AddDestinationInput,
  AddDestinationResult,
  AiPermissionsActionResult,
  AiPermissionsGrantLocalInput,
  AiPermissionsToggleLocalInput,
  AiPermissionsUiState,
  AppUiState,
  BrainLegacyDataPurgeInput,
  BrainMigrationActionResult,
  BrainPauseMode,
  BrainRuntimeUiStatus,
  CloudAiAppView,
  ConnectorSlotState,
  DesktopAppCapability,
  DesktopDiagnosticsScope,
  DesktopEvalParticipationUiState,
  DesktopNavView,
  DestinationCatalogItem,
  EmailForwardingActionResult,
  EmailForwardingEnableInput,
  EmailForwardingQuarantineSummary,
  EmailForwardingSummary,
  EmailForwardingUiState,
  EmailForwardingUpdateInput,
  EvalParticipationActionResult,
  ExportDesktopDiagnosticsResult,
  ExternalAssistantsUiState,
  IssuedLocalAppTokenView,
  LocalAiAppGrantView,
  LocalMcpEndpointUiInfo,
  MemoryExplorerActionResult,
  MemoryExplorerBrowseInput,
  MemoryExplorerBrowseResult,
  MemoryExplorerMutateInput,
  MemoryExplorerMutateResult,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
  MemoryExplorerSearchInput,
  MemoryExplorerSearchResult,
  MemoryExplorerWriteAuthority,
  ShadowParityDiagnosticsView,
  VaultAccountDeletionInput,
  VaultBackupExportInput,
  VaultBackupInspectInput,
  VaultBackupInspectionView,
  VaultBackupRestoreInput,
  VaultCollisionChoice,
  VaultDeviceSwitchEvaluateInput,
  VaultLifecycleActionResult,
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
import {
  AiPermissionsStore,
  createAiPermissionsStore,
  type LocalAppTokenMetadata,
} from "./ai-permissions-store.js";
import {
  DEFAULT_LOCAL_MCP_HOST,
  DEFAULT_LOCAL_MCP_PORT,
  startDesktopLocalMcpServer,
  type DesktopLocalMcpServerHandle,
  type LocalMcpToolDelegate,
} from "./local-mcp-server.js";
import { BrainMigrationController } from "./brain-migration-controller.js";
import { DeviceSwitchController } from "./device-switch-controller.js";
import { SignOutLifecycleController } from "./sign-out-lifecycle.js";
import { migrateLegacyChannelStorage } from "./storage-migration.js";
import { DESKTOP_CONNECTOR_VERSION } from "./app-version.js";
import { VaultBindingManager } from "./vault-binding-manager.js";

export const DESKTOP_CONNECTOR_APP_NAME = "Mnevie Brain" as const;
export const DESKTOP_CONNECTOR_APP_ID = "com.mnevie.messaging-connector" as const;
export { DESKTOP_CONNECTOR_VERSION };
export const DEFAULT_DESKTOP_UPDATE_FEED_URL =
  "https://github.com/mnevie/messaging-connector/releases/latest/download" as const;
export const DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS = 15_000;
export const DEFAULT_AUTO_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1_000;
export const DEFAULT_MAC_UPDATE_STAGING_TIMEOUT_MS = 120_000;
export const DESTINATION_CONFIG_SECRET_PREFIX = "config:" as const;

export function getDestinationConfigSecretKey(fieldName: string): string {
  return `${DESTINATION_CONFIG_SECRET_PREFIX}${fieldName}`;
}

export function normalizeDesktopErrorCode(err: unknown): string {
  if (
    err instanceof TypeError &&
    /fetch failed|network|failed to fetch|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket|ECONNRESET/i.test(
      err.message,
    )
  ) {
    return "network_error";
  }
  return sanitizeErrorCode(err);
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface VaultLifecycleBridge {
  getState(): Promise<VaultLifecycleUiState>;
  evaluateSignIn(input: VaultSignInEvaluateInput): Promise<{ lifecycle: VaultLifecycleUiState }>;
  resolveCollision(choice: VaultCollisionChoice): Promise<{ lifecycle: VaultLifecycleUiState }>;
  signOut(input: VaultSignOutInput): Promise<{ lifecycle: VaultLifecycleUiState }>;
  deleteAccount(input: VaultAccountDeletionInput): Promise<{ lifecycle: VaultLifecycleUiState }>;
  evaluateDeviceSwitch(input: VaultDeviceSwitchEvaluateInput): Promise<{ lifecycle: VaultLifecycleUiState }>;
  confirmDeviceSwitch(confirmStrandedEvidenceWarning: boolean): Promise<{ lifecycle: VaultLifecycleUiState }>;
  acknowledgeReadOnlyMode(): Promise<{ lifecycle: VaultLifecycleUiState }>;
  exportBackup(input: VaultBackupExportInput): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  inspectBackup(input: VaultBackupInspectInput): Promise<VaultBackupInspectionView>;
  restoreBackup(input: VaultBackupRestoreInput): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  exportOpenBundle?(
    input: VaultOpenExportInput,
  ): Promise<{ result: VaultOpenExportResultView; lifecycle: VaultLifecycleUiState }>;
  listCloudBackups?(auth?: {
    dashboardBaseUrl?: string;
    authToken?: string;
  }): Promise<CloudBackupListResultView>;
  runCloudBackup?(
    input: CloudBackupRunInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  rotateCloudBackupPassword?(
    input: CloudBackupRotatePasswordInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  restoreCloudBackup?(
    input: CloudBackupRestoreInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  downloadCloudBackup?(
    input: CloudBackupDownloadInput,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  deleteCloudBackup?(
    backupId: string,
    auth?: { dashboardBaseUrl?: string; authToken?: string },
  ): Promise<{ lifecycle: VaultLifecycleUiState; data?: unknown }>;
  configureCloudBackupSchedule?(input: CloudBackupScheduleInput): Promise<CloudBackupScheduleView>;
  importLegacyCloudSnapshot?: (snapshot: LegacyCloudMigrationSnapshot) => Promise<RestoreVerificationProof>;
  setAuthorityMode?: (mode: BrainAuthorityMode) => Promise<void>;
  pickOpenExportDir?: () => Promise<string | null>;
  pickCloudBackupDownloadPath?: (defaultFilename?: string) => Promise<string | null>;
  pickBackupSavePath?: () => Promise<string | null>;
  pickBackupOpenPath?: () => Promise<string | null>;
}

export interface BrainMigrationHostBridge {
  importSnapshot(snapshot: LegacyCloudMigrationSnapshot): Promise<RestoreVerificationProof>;
  setAuthorityMode(mode: BrainAuthorityMode): Promise<void>;
  getDeviceId?: () => string;
  getVaultId?: () => Promise<string> | string;
}

export interface MemoryExplorerHostBridge {
  getAuthority(): Promise<MemoryExplorerWriteAuthority>;
  browse(input: MemoryExplorerBrowseInput): Promise<MemoryExplorerBrowseResult>;
  search(input: MemoryExplorerSearchInput): Promise<MemoryExplorerSearchResult>;
  getProvenance(input: MemoryExplorerProvenanceInput): Promise<MemoryExplorerProvenanceResult>;
  mutate(input: MemoryExplorerMutateInput): Promise<MemoryExplorerMutateResult>;
}

export interface EvalParticipationHostBridge {
  getState(): Promise<DesktopEvalParticipationUiState>;
  setEnabled(enabled: boolean): Promise<{
    ok: boolean;
    reason?: "accountless_mode_forbidden" | "cloud_sync_failed";
    snapshot: DesktopEvalParticipationUiState;
  }>;
}

export interface DesktopHostServiceOptions {
  appName?: string;
  appId?: string;
  appVersion?: string;
  userDataDir?: string;
  platformKind?: PlatformKind;
  runtimeMode?: RuntimeMode;
  hostKind?: HostRuntimeKind;
  trayIconPath?: string;
  updateFeedUrl?: string;
  expectedUpdatePublishers?: readonly string[];
  expectedUpdateTeamIds?: readonly string[];
  autoUpdate?: {
    enabled?: boolean;
    initialDelayMs?: number;
    intervalMs?: number;
  };
  adapters?: PlatformAdapters;
  connectorsConfig?: ConnectorAppConfig;
  connectorsConfigPath?: string;
  pluginOverrides?: Record<string, unknown>;
  pluginConfigOverrides?: Record<string, Record<string, unknown>>;
  secretStoreFactory?: (
    direction: ConnectorDirection,
    connectorId: string,
    paths: AppPaths,
  ) => SecretStore;
  onOpenControlWindow?: (view?: DesktopNavView) => Promise<void> | void;
  onBeforeQuitForUpdate?: () => Promise<void> | void;
  onPauseModeRequested?: (mode: BrainPauseMode) => Promise<void> | void;
  onError?: (err: unknown) => void;
  shutdownTimeoutMs?: number;
  enableTestDispatch?: boolean;
  vaultLifecycleBridge?: VaultLifecycleBridge;
  brainMigrationBridge?: BrainMigrationHostBridge;
  memoryExplorerBridge?: MemoryExplorerHostBridge;
  evalParticipationBridge?: EvalParticipationHostBridge;
  initialAuthorityMode?: BrainAuthorityMode;
  deleteCloudAccount?: (params: { confirmationPhrase: string }) => Promise<void>;
  fetchImpl?: typeof fetch;
  cloudAuthResolver?: () => Promise<{ authBaseUrl: string; accessToken: string } | null>;
  aiPermissionsStore?: AiPermissionsStore;
  localMcpDelegate?: LocalMcpToolDelegate;
  localMcpPort?: number | null;
  onLocalAppGrantsChanged?: (grants: readonly AppGrantRecord[]) => Promise<void> | void;
  onTelemetryError?: (event: {
    connectorId: string;
    action: string;
    errorCode: string;
  }) => void;
  onLocalMcpToolInvoked?: (event: {
    toolName: string;
    clientId: string;
    outcome: "ok" | "denied" | "error";
    durationMs: number;
    errorCode?: string;
  }) => void;
  now?: () => number;
}

export interface DesktopHostServiceHandle {
  readonly acquired: boolean;
  readonly shell: ConnectorShell | null;
  readonly adapters: PlatformAdapters | null;
  getUiState(): AppUiState;
  getCloudAuthContext?: (
    options?: { forceRefresh?: boolean },
  ) => Promise<{ authBaseUrl: string; accessToken: string } | null>;
  onStateChanged(listener: (state: AppUiState) => void): () => void;
  setWindowOpener(opener: (view?: DesktopNavView) => Promise<void> | void): void;
  invokeAction(
    direction: ConnectorDirection,
    connectorId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult>;
  filters: {
    setMode(connectorId: string, mode: "opt_out" | "opt_in"): Promise<AppUiState>;
    toggleExcluded(
      connectorId: string,
      externalId: string,
      excluded: boolean,
    ): Promise<AppUiState>;
    toggleAttachments(
      connectorId: string,
      externalId: string,
      enabled: boolean,
    ): Promise<AppUiState>;
    refreshChats(connectorId: string): Promise<AppUiState>;
  };
  routes: {
    setEnabled(incomingId: string, outgoingId: string, enabled: boolean): Promise<AppUiState>;
  };
  destinations: {
    listCatalog(): Promise<readonly DestinationCatalogItem[]>;
    addDestination(input: AddDestinationInput): Promise<AddDestinationResult>;
  };
  brain: {
    getStatus(): BrainRuntimeUiStatus;
    setPauseMode(mode: BrainPauseMode): Promise<AppUiState>;
    applyStatus(
      status: BrainRuntimeUiStatus,
      lifecycle?: VaultLifecycleUiState,
    ): Promise<AppUiState>;
  };
  checkForUpdates(): Promise<AppUiState>;
  downloadAndInstallUpdate(): Promise<AppUiState>;
  quitAndInstallUpdate(): Promise<void>;
  dismissLastError(): Promise<AppUiState>;
  exportDiagnostics(scope?: DesktopDiagnosticsScope): Promise<ExportDesktopDiagnosticsResult>;
  vaultLifecycle: {
    evaluateSignIn(input: VaultSignInEvaluateInput): Promise<VaultLifecycleActionResult>;
    resolveCollision(choice: VaultCollisionChoice): Promise<VaultLifecycleActionResult>;
    signOut(input: VaultSignOutInput): Promise<VaultLifecycleActionResult>;
    deleteAccount(input: VaultAccountDeletionInput): Promise<VaultLifecycleActionResult>;
    evaluateDeviceSwitch(input: VaultDeviceSwitchEvaluateInput): Promise<VaultLifecycleActionResult>;
    confirmDeviceSwitch(confirmStrandedEvidenceWarning: boolean): Promise<VaultLifecycleActionResult>;
    acknowledgeReadOnlyMode(): Promise<VaultLifecycleActionResult>;
    exportBackup(input: VaultBackupExportInput): Promise<VaultLifecycleActionResult>;
    inspectBackup(input: VaultBackupInspectInput): Promise<VaultLifecycleActionResult<VaultBackupInspectionView>>;
    restoreBackup(input: VaultBackupRestoreInput): Promise<VaultLifecycleActionResult>;
    exportOpenBundle(
      input: VaultOpenExportInput,
    ): Promise<VaultLifecycleActionResult<VaultOpenExportResultView>>;
    pickOpenExportDir(): Promise<string | null>;
    listCloudBackups(): Promise<VaultLifecycleActionResult<CloudBackupListResultView>>;
    runCloudBackup(input: CloudBackupRunInput): Promise<VaultLifecycleActionResult>;
    rotateCloudBackupPassword(
      input: CloudBackupRotatePasswordInput,
    ): Promise<VaultLifecycleActionResult>;
    restoreCloudBackup(input: CloudBackupRestoreInput): Promise<VaultLifecycleActionResult>;
    downloadCloudBackup(input: CloudBackupDownloadInput): Promise<VaultLifecycleActionResult>;
    deleteCloudBackup(backupId: string): Promise<VaultLifecycleActionResult>;
    configureCloudBackupSchedule(
      input: CloudBackupScheduleInput,
    ): Promise<VaultLifecycleActionResult<CloudBackupScheduleView>>;
    pickCloudBackupDownloadPath(defaultFilename?: string): Promise<string | null>;
    pickBackupSavePath(): Promise<string | null>;
    pickBackupOpenPath(): Promise<string | null>;
  };
  emailForwarding: {
    getState(): Promise<EmailForwardingActionResult>;
    enable(input: EmailForwardingEnableInput): Promise<EmailForwardingActionResult>;
    rotate(): Promise<EmailForwardingActionResult>;
    update(input: EmailForwardingUpdateInput): Promise<EmailForwardingActionResult>;
  };
  aiPermissions: {
    getState(): Promise<AiPermissionsActionResult>;
    grantLocalApp(input: AiPermissionsGrantLocalInput): Promise<AiPermissionsActionResult>;
    toggleLocalCapability(input: AiPermissionsToggleLocalInput): Promise<AiPermissionsActionResult>;
    rotateLocalAppToken(clientId: string): Promise<AiPermissionsActionResult>;
    revokeLocalApp(clientId: string): Promise<AiPermissionsActionResult>;
    revokeCloudApp(clientId: string): Promise<AiPermissionsActionResult>;
  };
  externalAssistants: {
    getState(): Promise<ExternalAssistantsUiState>;
    discover(): Promise<ExternalAssistantsUiState>;
    setApproval(input: {
      provider: "chatgpt" | "claude" | "gemini";
      approved?: boolean;
      canFeedQa?: boolean;
      canTaskDelegation?: boolean;
    }): Promise<ExternalAssistantsUiState>;
  };
  getLocalMcpEndpoint(): LocalMcpEndpointUiInfo;
  brainMigration: {
    getState(): Promise<BrainMigrationActionResult>;
    startMigration(input?: { resumeIfPaused?: boolean }): Promise<BrainMigrationActionResult>;
    abortMigration(input?: { reason?: string }): Promise<BrainMigrationActionResult>;
    purgeLegacyCloudData(input: BrainLegacyDataPurgeInput): Promise<BrainMigrationActionResult>;
    refreshAvailability(): Promise<BrainMigrationActionResult>;
  };
  memoryExplorer: {
    getAuthority(): Promise<MemoryExplorerActionResult<MemoryExplorerWriteAuthority>>;
    browse(
      input: MemoryExplorerBrowseInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerBrowseResult>>;
    search(
      input: MemoryExplorerSearchInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerSearchResult>>;
    getProvenance(
      input: MemoryExplorerProvenanceInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerProvenanceResult>>;
    mutate(
      input: MemoryExplorerMutateInput,
    ): Promise<MemoryExplorerActionResult<MemoryExplorerMutateResult>>;
  };
  evalParticipation: {
    getState(): Promise<EvalParticipationActionResult>;
    setEnabled(enabled: boolean): Promise<EvalParticipationActionResult>;
  };
  dispatchTestEvents?: (incomingId: string, events: readonly NormalizedIncomingEvent[]) => void;
  stop(): Promise<void>;
}

function resolveDefaultTrayIconPath(): string | undefined {
  const fileName = getPlatformKind() === "macos" ? "trayTemplate.png" : "tray.png";
  const candidates = [
    fileURLToPath(new URL(`../assets/${fileName}`, import.meta.url)),
    fileURLToPath(new URL(`../../assets/${fileName}`, import.meta.url)),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

export function resolveConnectorsConfigPath(): string {
  const candidates = [
    fileURLToPath(new URL("../connectors.config.json", import.meta.url)),
    fileURLToPath(new URL("../../connectors.config.json", import.meta.url)),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `Unable to locate connectors.config.json (probed: ${candidates.join(", ")})`,
    );
  }
  return found;
}

function resolveUpdateFeedUrl(explicit?: string): string {
  const raw =
    explicit ?? (process.env.MNEVIE_UPDATE_FEED_URL?.trim() || DEFAULT_DESKTOP_UPDATE_FEED_URL);
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:") {
    throw new Error(`Update feed URL must use https: (got ${parsed.protocol}).`);
  }
  return parsed.toString();
}

function createNoopUpdater(): UpdaterAdapter {
  return {
    checkForUpdates: async () => null,
    downloadAndInstall: async () => {},
    quitAndInstall: () => {},
    onStatus: () => () => {},
  };
}

function createFallbackNonElectronAdapters(
  userDataDir: string,
  platformKind: PlatformKind,
): PlatformAdapters {
  const paths = createDirectoryAppPaths(userDataDir);
  const info = {
    ...getPlatformInfo(),
    platform: platformKind,
    kind: platformKind,
  };
  return {
    info,
    paths,
    secretStore: createInMemorySecretStore(),
    tray: {
      setTooltip: () => {},
      setTitle: () => {},
      setContextMenu: () => {},
      onActivate: () => {},
      getBounds: () => null,
      destroy: () => {},
    },
    loginItem: {
      isLoginItemEnabled: async () => false,
      setLoginItemEnabled: async () => {},
    },
    notifications: {
      isSupported: () => false,
      show: () => {},
    },
    permissions: {
      getSettingsUrl: () => null,
      openSettings: async () => false,
    },
    updater: createNoopUpdater(),
    openExternalUrl: async () => {},
    acquireSingleInstanceLock: () => ({
      acquired: true,
      release: () => {},
    }),
  };
}

export type QuitPhase = "running" | "cleaning_up" | "ready_to_quit";

export interface QuitLifecycleController {
  getPhase(): QuitPhase;
  isPendingUpdateInstall(): boolean;
  prepareForUpdateInstall(): Promise<void>;
  handleBeforeQuit(event: { preventDefault(): void }): void;
  markQuit(): void;
  cleanup(): Promise<void>;
}

export function createQuitLifecycleController(options: {
  performCleanup: () => Promise<void>;
  appQuit: () => void;
  appExit: (code: number) => void;
  cleanupTimeoutMs?: number;
  normalQuitWatchdogMs?: number;
}): QuitLifecycleController {
  let phase: QuitPhase = "running";
  let pendingUpdateInstall = false;
  let cleanupPromise: Promise<void> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  const cleanupTimeoutMs = Math.max(1_000, options.cleanupTimeoutMs ?? 8_000);
  const watchdogMs = options.normalQuitWatchdogMs ?? 2_000;

  const clearWatchdog = (): void => {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const runCleanup = (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    phase = "cleaning_up";
    cleanupPromise = withBoundedTimeout(
      (async () => {
        await options.performCleanup();
      })(),
      cleanupTimeoutMs,
    )
      .catch(() => {})
      .finally(() => {
        phase = "ready_to_quit";
      });
    return cleanupPromise;
  };

  return {
    getPhase: () => phase,
    isPendingUpdateInstall: () => pendingUpdateInstall,
    prepareForUpdateInstall: async () => {
      pendingUpdateInstall = true;
      clearWatchdog();
      await runCleanup();
    },
    handleBeforeQuit: (event) => {
      if (phase === "ready_to_quit") {
        return;
      }
      event.preventDefault();
      if (phase === "cleaning_up") {
        return;
      }
      void runCleanup().finally(() => {
        options.appQuit();
        if (!pendingUpdateInstall && watchdogMs > 0) {
          clearWatchdog();
          watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            options.appExit(0);
          }, watchdogMs);
          if (typeof (watchdogTimer as { unref?: () => void }).unref === "function") {
            (watchdogTimer as { unref: () => void }).unref();
          }
        }
      });
    },
    markQuit: clearWatchdog,
    cleanup: runCleanup,
  };
}

interface NativeMacUpdaterLike {
  on(event: "update-downloaded" | "error", listener: (...args: unknown[]) => void): unknown;
  removeListener?(
    event: "update-downloaded" | "error",
    listener: (...args: unknown[]) => void,
  ): unknown;
  off?(event: "update-downloaded" | "error", listener: (...args: unknown[]) => void): unknown;
  checkForUpdates?(): void;
}

export interface MacUpdaterLike extends ElectronUpdaterLike {
  squirrelDownloadedUpdate: boolean;
  autoInstallOnAppQuit?: boolean;
  nativeUpdater: NativeMacUpdaterLike;
}

export interface WrappedElectronUpdater extends ElectronUpdaterLike {
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): Promise<void>;
  getInFlightQuitAndInstall(): Promise<void> | null;
}

export interface DesktopAutoUpdaterAdapter extends ElectronAutoUpdaterAdapter {
  downloadUpdate(): Promise<void>;
}

type StageCapableUpdaterAdapter = UpdaterAdapter & {
  downloadUpdate?: () => Promise<void>;
};

function isMacUpdaterLike(updater: ElectronUpdaterLike): updater is MacUpdaterLike {
  const candidate = updater as unknown as Record<string, unknown>;
  return (
    "squirrelDownloadedUpdate" in candidate &&
    typeof candidate["nativeUpdater"] === "object" &&
    candidate["nativeUpdater"] !== null &&
    typeof (candidate["nativeUpdater"] as { on?: unknown }).on === "function"
  );
}

function detachUpdaterListener(
  emitter: NativeMacUpdaterLike,
  event: "update-downloaded" | "error",
  listener: (...args: unknown[]) => void,
): void {
  if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  } else if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  }
}

function waitForMacSquirrelUpdateDownloaded(
  updater: MacUpdaterLike,
  timeoutMs: number,
): Promise<void> {
  if (updater.squirrelDownloadedUpdate === true) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      detachUpdaterListener(updater.nativeUpdater, "update-downloaded", onDownloaded);
      detachUpdaterListener(updater.nativeUpdater, "error", onError);
    };

    const onDownloaded = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err ?? "macOS update error")));
    };

    updater.nativeUpdater.on("update-downloaded", onDownloaded);
    updater.nativeUpdater.on("error", onError);

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Timed out waiting for macOS update extraction to complete."));
    }, Math.max(1, timeoutMs));
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }

    if (updater.autoInstallOnAppQuit === false) {
      try {
        updater.nativeUpdater.checkForUpdates?.();
      } catch (err) {
        onError(err);
      }
    }
  });
}

export function wrapUpdaterWithBeforeQuitHook<T extends ElectronUpdaterLike>(
  updater: T,
  onBeforeQuitForUpdate?: () => Promise<void> | void,
  onInstallError?: (err: unknown) => void,
  options?: {
    macDownloadTimeoutMs?: number;
    shouldSuppressQuitAndInstall?: () => boolean;
  },
): T & WrappedElectronUpdater {
  const origQuitAndInstall = updater.quitAndInstall.bind(updater);
  let inFlightPromise: Promise<void> | null = null;
  let inFlightToken: symbol | null = null;
  const macDownloadTimeoutMs = options?.macDownloadTimeoutMs ?? 30_000;

  const wrappedQuitAndInstall = (
    isSilent?: boolean,
    isForceRunAfter?: boolean,
  ): Promise<void> => {
    if (options?.shouldSuppressQuitAndInstall?.()) {
      return Promise.resolve();
    }
    if (inFlightPromise) {
      return inFlightPromise;
    }
    const token = Symbol("quitAndInstall");
    inFlightToken = token;
    const run = (async () => {
      try {
        if (isMacUpdaterLike(updater) && updater.squirrelDownloadedUpdate !== true) {
          await waitForMacSquirrelUpdateDownloaded(updater, macDownloadTimeoutMs);
        }
        await onBeforeQuitForUpdate?.();
        await Promise.resolve(origQuitAndInstall(isSilent, isForceRunAfter));
      } catch (err) {
        onInstallError?.(err);
        throw err;
      } finally {
        if (inFlightToken === token) {
          inFlightToken = null;
          inFlightPromise = null;
        }
      }
    })();
    inFlightPromise = run;
    return run;
  };

  return new Proxy(updater, {
    get(target, prop) {
      if (prop === "quitAndInstall") {
        return wrappedQuitAndInstall;
      }
      if (prop === "getInFlightQuitAndInstall") {
        return () => inFlightPromise;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  }) as T & WrappedElectronUpdater;
}

export async function loadElectronAutoUpdater(
  importer: () => Promise<unknown> = () => import("electron-updater"),
): Promise<ElectronUpdaterLike> {
  const mod = (await importer()) as {
    autoUpdater?: ElectronUpdaterLike;
    default?: { autoUpdater?: ElectronUpdaterLike };
  };
  const updater = mod.autoUpdater ?? mod.default?.autoUpdater;
  if (!updater) {
    throw new Error("electron-updater module did not expose autoUpdater.");
  }
  return updater;
}

export function createDesktopAutoUpdaterAdapter(options: {
  currentVersion: string;
  feedUrl?: string;
  expectedPublishers?: readonly string[];
  expectedTeamIds?: readonly string[];
  updaterLoader?: () => Promise<ElectronUpdaterLike>;
  onBeforeQuitForUpdate?: () => Promise<void> | void;
  onInstallError?: (err: unknown) => void;
  macDownloadTimeoutMs?: number;
}): DesktopAutoUpdaterAdapter {
  const feedUrl = resolveUpdateFeedUrl(options.feedUrl);
  const baseLoader = options.updaterLoader ?? loadElectronAutoUpdater;
  let rawUpdaterRef: ElectronUpdaterLike | null = null;
  let wrappedUpdater: (ElectronUpdaterLike & WrappedElectronUpdater) | null = null;
  let stagingDownloadInProgress = false;
  let inFlightStagePromise: Promise<void> | null = null;
  let updateStaged = false;
  let latestAvailableVersion: string | undefined;
  let stagedVersion: string | undefined;
  const downstreamListeners = new Set<(event: UpdaterStatusEvent) => void>();

  const emitDownstream = (event: UpdaterStatusEvent): void => {
    for (const listener of downstreamListeners) {
      listener(event);
    }
  };

  const adapter = new ElectronAutoUpdaterAdapter({
    currentVersion: options.currentVersion,
    feedUrl,
    expectedPublishers: options.expectedPublishers,
    expectedTeamIds: options.expectedTeamIds,
    updaterLoader: async () => {
      const rawUpdater = await baseLoader();
      rawUpdaterRef = rawUpdater;
      wrappedUpdater = wrapUpdaterWithBeforeQuitHook(
        rawUpdater,
        options.onBeforeQuitForUpdate,
        options.onInstallError,
        {
          macDownloadTimeoutMs: options.macDownloadTimeoutMs,
          shouldSuppressQuitAndInstall: () => stagingDownloadInProgress,
        },
      );
      return wrappedUpdater;
    },
  }) as DesktopAutoUpdaterAdapter;

  const origOnStatus = adapter.onStatus.bind(adapter);
  origOnStatus((evt) => {
    if (evt.state === "available" && evt.version) {
      latestAvailableVersion = evt.version;
    } else if (
      (evt.state === "not_available" || evt.state === "rejected") &&
      !updateStaged
    ) {
      latestAvailableVersion = undefined;
    }

    if (stagingDownloadInProgress && evt.state === "downloaded") {
      // Defer emitting "downloaded" until macOS Squirrel.Mac staging completes too.
      return;
    }

    const enrichedVersion =
      evt.version ??
      (evt.state === "downloading" || evt.state === "downloaded"
        ? (stagedVersion ?? latestAvailableVersion)
        : undefined);
    emitDownstream(
      enrichedVersion && !evt.version ? { ...evt, version: enrichedVersion } : evt,
    );
  });

  adapter.onStatus = (listener: (event: UpdaterStatusEvent) => void): (() => void) => {
    downstreamListeners.add(listener);
    return () => {
      downstreamListeners.delete(listener);
    };
  };

  const origCheckForUpdates = adapter.checkForUpdates.bind(adapter);
  adapter.checkForUpdates = async () => {
    if (updateStaged) {
      return { trusted: true, reason: "verified" };
    }
    return await origCheckForUpdates();
  };

  const origDownloadAndInstall = adapter.downloadAndInstall.bind(adapter);
  const origQuitAndInstall = adapter.quitAndInstall.bind(adapter);

  const downloadUpdate = (): Promise<void> => {
    if (updateStaged) {
      return Promise.resolve();
    }
    if (inFlightStagePromise) {
      return inFlightStagePromise;
    }
    const run = (async () => {
      stagingDownloadInProgress = true;
      try {
        await origDownloadAndInstall();
        if (
          rawUpdaterRef &&
          isMacUpdaterLike(rawUpdaterRef) &&
          rawUpdaterRef.squirrelDownloadedUpdate !== true
        ) {
          await waitForMacSquirrelUpdateDownloaded(
            rawUpdaterRef,
            options.macDownloadTimeoutMs ?? DEFAULT_MAC_UPDATE_STAGING_TIMEOUT_MS,
          );
        }
        updateStaged = true;
        stagedVersion = latestAvailableVersion;
        emitDownstream({
          state: "downloaded",
          ...(stagedVersion ? { version: stagedVersion } : {}),
        });
      } finally {
        stagingDownloadInProgress = false;
        inFlightStagePromise = null;
      }
    })();
    inFlightStagePromise = run;
    return run;
  };

  adapter.downloadUpdate = downloadUpdate;

  adapter.downloadAndInstall = async () => {
    if (updateStaged) {
      await adapter.quitAndInstall();
      return;
    }
    if (inFlightStagePromise) {
      await inFlightStagePromise;
      await adapter.quitAndInstall();
      return;
    }
    await origDownloadAndInstall();
    const pending = wrappedUpdater?.getInFlightQuitAndInstall();
    if (pending) {
      await pending;
    }
  };

  adapter.quitAndInstall = (() => {
    origQuitAndInstall();
    return wrappedUpdater?.getInFlightQuitAndInstall() ?? Promise.resolve();
  }) as unknown as ElectronAutoUpdaterAdapter["quitAndInstall"];

  return adapter;
}

function mapConnectorStatusToShellStatus(status: ConnectorStatus): ConnectorShellStatus {
  switch (status) {
    case "connected":
    case "reconnecting":
    case "requires_reconnect":
    case "paused":
    case "disconnected":
    case "update_required":
    case "takeover_displaced":
      return status;
    case "connecting":
      return "reconnecting";
    case "unavailable":
    default:
      return "disconnected";
  }
}

function computeAggregateShellStatus(statuses: readonly ConnectorStatus[]): ConnectorShellStatus {
  const mapped = statuses.map(mapConnectorStatusToShellStatus);
  if (mapped.includes("update_required")) return "update_required";
  if (mapped.includes("requires_reconnect")) return "requires_reconnect";
  if (mapped.includes("takeover_displaced")) return "takeover_displaced";
  if (mapped.includes("connected")) return "connected";
  if (mapped.includes("reconnecting")) return "reconnecting";
  if (mapped.includes("paused")) return "paused";
  return "disconnected";
}

function createPluginLogger(
  connectorId: string,
  onError?: (err: unknown) => void,
): ConnectorPluginLogger {
  return {
    info(code, meta) {
      if (meta && Object.keys(meta).length > 0) {
        console.info(`[${connectorId}] ${code}`, meta);
      } else {
        console.info(`[${connectorId}] ${code}`);
      }
    },
    warn(code, meta) {
      if (meta && Object.keys(meta).length > 0) {
        console.warn(`[${connectorId}] ${code}`, meta);
      } else {
        console.warn(`[${connectorId}] ${code}`);
      }
    },
    error(code, err) {
      console.error(`[${connectorId}] ${code}: ${sanitizeErrorCode(err)}`);
      if (err !== undefined) {
        onError?.(err);
      }
    },
  };
}

async function withBoundedTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<void> {
  const bounded = Math.max(0, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve();
        }, bounded);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function loadMergedConnectorConfig(
  baseDir: string,
  options: DesktopHostServiceOptions,
): ConnectorAppConfig {
  let baseConfig: ConnectorAppConfig;
  if (options.connectorsConfig) {
    baseConfig = parseConnectorAppConfig(options.connectorsConfig);
  } else {
    const configPath = options.connectorsConfigPath ?? resolveConnectorsConfigPath();
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    baseConfig = parseConnectorAppConfig(raw);
  }

  const userConfigPath = path.join(baseDir, "connectors.user.json");
  if (!fs.existsSync(userConfigPath)) {
    return baseConfig;
  }

  const userOverrides = JSON.parse(fs.readFileSync(userConfigPath, "utf8")) as unknown;
  return mergeConnectorConfigs(baseConfig, userOverrides);
}

function loadPersistedRoutes(
  routesFilePath: string,
  onError?: (err: unknown) => void,
): RouteConfigEntry[] {
  if (!fs.existsSync(routesFilePath)) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(routesFilePath, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("Invalid routes.json: expected object");
    }
    const record = raw as Record<string, unknown>;
    if (record["version"] !== 1 || !Array.isArray(record["routes"])) {
      throw new Error("Invalid routes.json: expected version 1 and routes array");
    }
    const deduped = new Map<string, RouteConfigEntry>();
    for (const item of record["routes"]) {
      const parsed = RouteConfigEntrySchema.parse(item);
      deduped.set(`${parsed.incomingId}=>${parsed.outgoingId}`, parsed);
    }
    return Array.from(deduped.values());
  } catch (err) {
    console.warn(`[routes] routes_override_load_failed: ${sanitizeErrorCode(err)}`);
    onError?.(err);
    return [];
  }
}

function loadUserConfigOverrides(userConfigPath: string): ConnectorAppConfigOverride {
  if (!fs.existsSync(userConfigPath)) {
    return {};
  }
  const raw = JSON.parse(fs.readFileSync(userConfigPath, "utf8")) as unknown;
  return ConnectorAppConfigOverrideSchema.parse(raw);
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function saveUserConfigOverrides(
  userConfigPath: string,
  overrides: ConnectorAppConfigOverride,
): void {
  const parsed = ConnectorAppConfigOverrideSchema.parse(overrides);
  writeFileAtomic(userConfigPath, `${JSON.stringify(parsed, null, 2)}\n`);
}

function savePersistedRoutes(
  routesFilePath: string,
  routes: readonly RouteConfigEntry[],
): void {
  const deduped = new Map<string, RouteConfigEntry>();
  for (const item of routes) {
    const parsed = RouteConfigEntrySchema.parse(item);
    deduped.set(`${parsed.incomingId}=>${parsed.outgoingId}`, parsed);
  }
  const payload = {
    version: 1 as const,
    routes: Array.from(deduped.values()),
  };
  writeFileAtomic(routesFilePath, `${JSON.stringify(payload, null, 2)}\n`);
}

interface PersistedPauseState {
  pauseMode: BrainPauseMode;
  autoPausedIncomingIds: string[];
}

function loadPersistedPauseState(filePath: string): PersistedPauseState {
  if (!fs.existsSync(filePath)) {
    return { pauseMode: "active", autoPausedIncomingIds: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const mode = raw?.["pauseMode"];
    const pauseMode: BrainPauseMode =
      mode === "paused_processing" || mode === "paused_all" || mode === "active"
        ? mode
        : "active";
    const rawIds = Array.isArray(raw?.["autoPausedIncomingIds"])
      ? raw["autoPausedIncomingIds"]
      : [];
    const autoPausedIncomingIds = rawIds.filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    );
    return { pauseMode, autoPausedIncomingIds };
  } catch {
    return { pauseMode: "active", autoPausedIncomingIds: [] };
  }
}

function savePersistedPauseState(
  filePath: string,
  pauseMode: BrainPauseMode,
  autoPausedIncomingIds: Iterable<string>,
): void {
  const uniqueIds = Array.from(new Set(autoPausedIncomingIds));
  writeFileAtomic(
    filePath,
    `${JSON.stringify({ version: 1, pauseMode, autoPausedIncomingIds: uniqueIds }, null, 2)}\n`,
  );
}

function loadPersistedHostAuthorityMode(filePath: string): BrainAuthorityMode {
  if (!fs.existsSync(filePath)) {
    return "cloud_legacy";
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return raw?.["authorityMode"] === "desktop_primary" ? "desktop_primary" : "cloud_legacy";
  } catch {
    return "cloud_legacy";
  }
}

function savePersistedHostAuthorityMode(filePath: string, authorityMode: BrainAuthorityMode): void {
  writeFileAtomic(filePath, `${JSON.stringify({ version: 1, authorityMode }, null, 2)}\n`);
}

function createDefaultBrainStatus(
  pauseMode: BrainPauseMode,
  authorityMode: BrainAuthorityMode = "cloud_legacy",
): BrainRuntimeUiStatus {
  return {
    connectionStatus: "disconnected",
    reconnectAttempt: 0,
    leaseState: pauseMode === "active" ? "accountless_local" : "paused_by_user",
    holderDeviceLabel: null,
    pauseMode,
    authorityMode,
    legacyCloudUploadsPaused: authorityMode === "desktop_primary",
    lowDiskSpace: false,
    freeDiskBytes: null,
    schedulerThrottled: false,
    onBattery: false,
    systemWarningMessage: null,
    forcedUpdate: null,
    lastProcessedAtIso: null,
    liveQueued: 0,
    backfillQueued: 0,
    emailQuota: null,
  };
}

export async function startDesktopHostService(
  options: DesktopHostServiceOptions = {},
): Promise<DesktopHostServiceHandle> {
  const appName = options.appName ?? DESKTOP_CONNECTOR_APP_NAME;
  const appVersion = options.appVersion ?? DESKTOP_CONNECTOR_VERSION;
  const platformKind = options.platformKind ?? getPlatformKind();
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  const inElectron = isElectronRuntime();
  if (inElectron && !options.adapters) {
    await whenElectronReady();
  }

  let onUpdaterInstallErrorRef: ((err: unknown) => void) | null = null;
  let adapters: PlatformAdapters;
  if (options.adapters) {
    adapters = options.adapters;
  } else if (inElectron) {
    const feedUrl = resolveUpdateFeedUrl(options.updateFeedUrl);
    const baseAdapters = createElectronPlatformAdapters({
      appSubdir: "messaging-connector",
      userDataDir: options.userDataDir,
      clientVersion: appVersion,
      trayIconPath: options.trayIconPath ?? resolveDefaultTrayIconPath(),
      trayTooltip: appName,
      updateFeedUrl: feedUrl,
      expectedUpdatePublishers: options.expectedUpdatePublishers,
      expectedUpdateTeamIds: options.expectedUpdateTeamIds,
    });
    const desktopUpdater = createDesktopAutoUpdaterAdapter({
      currentVersion: appVersion,
      feedUrl,
      expectedPublishers: options.expectedUpdatePublishers,
      expectedTeamIds: options.expectedUpdateTeamIds,
      onBeforeQuitForUpdate: options.onBeforeQuitForUpdate,
      onInstallError: (err) => {
        onUpdaterInstallErrorRef?.(err);
      },
    });
    adapters =
      platformKind === "windows"
        ? {
            ...baseAdapters,
            updater: desktopUpdater,
            secretStore: createPlatformSecretStore({
              secretsDir: baseAdapters.paths.secretsDir,
              platform: platformKind,
            }),
          }
        : {
            ...baseAdapters,
            updater: desktopUpdater,
          };
  } else {
    adapters = createFallbackNonElectronAdapters(
      options.userDataDir ?? path.join(process.cwd(), ".data", "messaging-connector"),
      platformKind,
    );
  }

  const baseDir = options.userDataDir ?? adapters.paths.baseDir;
  const hostPaths = ensureAppDirectories(createDirectoryAppPaths(baseDir));

  const stateListeners = new Set<(state: AppUiState) => void>();
  let updaterStatus: UpdaterStatusEvent = { state: "idle" };
  let lastError: string | null = null;
  let lastErrorSource: string | null = null;
  let windowOpener = options.onOpenControlWindow;
  let shell: ConnectorShell | null = null;
  let stopped = false;

  const pauseStateFilePath = path.join(hostPaths.baseDir, "brain-pause-state.json");
  const authorityStateFilePath = path.join(hostPaths.baseDir, "brain-authority-state.json");
  let currentAuthorityMode: BrainAuthorityMode =
    options.initialAuthorityMode === "desktop_primary" ||
    loadPersistedHostAuthorityMode(authorityStateFilePath) === "desktop_primary"
      ? "desktop_primary"
      : "cloud_legacy";
  if (currentAuthorityMode === "desktop_primary") {
    savePersistedHostAuthorityMode(authorityStateFilePath, "desktop_primary");
  }
  const initialPauseState = loadPersistedPauseState(pauseStateFilePath);
  let brainStatus: BrainRuntimeUiStatus = createDefaultBrainStatus(
    initialPauseState.pauseMode,
    currentAuthorityMode,
  );
  const autoPausedIncomingIds = new Set<string>(initialPauseState.autoPausedIncomingIds);
  let pauseSyncChain: Promise<void> = Promise.resolve();

  const fallbackBindingManager = new VaultBindingManager({
    bindingFilePath: path.join(hostPaths.baseDir, "vault", "vault-binding.json"),
  });
  const initialFallbackRec = fallbackBindingManager.getRecord();
  let fallbackVaultLocked = initialFallbackRec.vaultLocked;
  let fallbackSignedOutLocked = initialFallbackRec.signedOutLocked;
  let fallbackLeaseMode: VaultLifecycleUiState["leaseMode"] = "unleased";
  const fallbackDeviceSwitch = new DeviceSwitchController({
    acquireCloudAuthorityAndLease: async ({ expectedMinGeneration }) => ({
      writerGeneration: expectedMinGeneration,
    }),
  });
  const buildFallbackVaultLifecycle = (): VaultLifecycleUiState => {
    const rec = fallbackBindingManager.getRecord();
    return {
      vaultId: rec.vaultId,
      boundUserId: rec.boundUserId,
      boundUserLabel: rec.boundUserLabel,
      hasVaultDek: true,
      hasInboxKeypair: true,
      vaultLocked: fallbackVaultLocked,
      leaseMode: fallbackLeaseMode,
      writerGeneration: rec.writerGeneration,
      lastOrganizerEventSeq: rec.lastOrganizerEventSeq,
      committedEvidenceCount: 0,
      archivedProfilesCount: rec.archivedProfiles.length,
      pendingMergeUpload: rec.pendingMergeUpload,
      signedOutLocked: fallbackSignedOutLocked,
      pendingCollision: fallbackBindingManager.getPendingCollision(),
      deviceSwitch: fallbackDeviceSwitch.getState(),
      lastBackupAtIso: null,
      lastBackupPath: null,
    };
  };
  let cachedVaultLifecycle: VaultLifecycleUiState = buildFallbackVaultLifecycle();
  let cachedEmailForwardingSummary: EmailForwardingSummary | null = null;
  let lastMnevieStatus: ConnectorStatus | null = null;
  let refreshEmailForwardingSummary: (() => Promise<void>) | null = null;
  const clearEmailForwardingSummary = (): void => {
    cachedEmailForwardingSummary = null;
    if (brainStatus.emailQuota !== null) {
      brainStatus = { ...brainStatus, emailQuota: null };
    }
  };
  const handleOutgoingStatusChange = (
    connectorId: string,
    snapshotStatus: ConnectorStatus,
  ): void => {
    if (connectorId !== "mnevie") {
      return;
    }
    const prev = lastMnevieStatus;
    lastMnevieStatus = snapshotStatus;
    if (prev !== null && prev !== "connected" && snapshotStatus === "connected") {
      void refreshEmailForwardingSummary?.().catch(() => {});
    } else if (prev === "connected" && snapshotStatus !== "connected") {
      clearEmailForwardingSummary();
    }
  };
  if (options.vaultLifecycleBridge) {
    void options.vaultLifecycleBridge
      .getState()
      .then((s) => {
        cachedVaultLifecycle = s;
        emitState();
      })
      .catch(() => {});
  }

  const incomingDescriptors: LoadedIncomingPluginDescriptor[] = [];
  const outgoingDescriptors: LoadedOutgoingPluginDescriptor[] = [];
  const incomingInstances = new Map<string, IncomingConnectorInstance>();
  const outgoingInstances = new Map<string, OutgoingConnectorInstance>();
  const pluginFailures = new Map<string, string>();
  const pluginUnsubscribers: Array<() => void> = [];

  const router = new ConnectorRouter({
    logger: createPluginLogger("router", options.onError),
  });

  const buildIncomingSlots = (): ConnectorSlotState[] =>
    incomingDescriptors.map((desc) => {
      const instance = incomingInstances.get(desc.manifest.id);
      if (instance) {
        const snapshot = instance.getSnapshot();
        const filterState =
          desc.manifest.capabilities.chatFilters && instance.filters
            ? instance.filters.getFilterState()
            : null;
        return {
          manifest: desc.manifest,
          enabled: desc.entry.enabled,
          available: true,
          unavailableReason: null,
          snapshot,
          filterState,
        };
      }
      const failure = pluginFailures.get(`incoming:${desc.manifest.id}`);
      const unavailableReason = !desc.entry.enabled
        ? "Connector is disabled."
        : (failure ?? desc.unavailableReason ?? "Connector is unavailable.");
      return {
        manifest: desc.manifest,
        enabled: desc.entry.enabled,
        available: false,
        unavailableReason,
        snapshot: null,
        filterState: null,
      };
    });

  const buildOutgoingSlots = (): ConnectorSlotState[] =>
    outgoingDescriptors.map((desc) => {
      const instance = outgoingInstances.get(desc.manifest.id);
      if (instance) {
        return {
          manifest: desc.manifest,
          enabled: desc.entry.enabled,
          available: true,
          unavailableReason: null,
          snapshot: instance.getSnapshot(),
        };
      }
      const failure = pluginFailures.get(`outgoing:${desc.manifest.id}`);
      const unavailableReason = !desc.entry.enabled
        ? "Connector is disabled."
        : (failure ?? desc.unavailableReason ?? "Connector is unavailable.");
      return {
        manifest: desc.manifest,
        enabled: desc.entry.enabled,
        available: false,
        unavailableReason,
        snapshot: null,
      };
    });

  const getUiState = (): AppUiState => ({
    appName,
    appVersion,
    platform: platformKind,
    updaterStatus,
    incoming: buildIncomingSlots(),
    outgoing: buildOutgoingSlots(),
    routes: router.getRoutes(),
    lastError,
    brainStatus: {
      ...brainStatus,
      forcedUpdate: brainStatus.forcedUpdate ? { ...brainStatus.forcedUpdate } : null,
      emailQuota: brainStatus.emailQuota ? { ...brainStatus.emailQuota } : null,
      ...(brainStatus.shadowParity ? { shadowParity: { ...brainStatus.shadowParity } } : {}),
    },
    vaultLifecycle: cachedVaultLifecycle,
    emailForwardingSummary: cachedEmailForwardingSummary
      ? { ...cachedEmailForwardingSummary }
      : null,
  });

  const emitState = (): void => {
    if (stopped) {
      return;
    }
    const snapshot = getUiState();
    for (const listener of stateListeners) {
      try {
        listener(snapshot);
      } catch (err) {
        options.onError?.(err);
      }
    }

    if (shell && !stopped) {
      const activeSnapshots = [
        ...snapshot.incoming.map((s) => s.snapshot).filter((s) => s !== null),
        ...snapshot.outgoing.map((s) => s.snapshot).filter((s) => s !== null),
      ];
      const aggregateStatus = computeAggregateShellStatus(
        activeSnapshots.map((s) => s.status),
      );
      const queuedEvents = activeSnapshots.reduce(
        (sum, s) => sum + (s.queuedEvents ?? 0),
        0,
      );
      const queueAgeSec = activeSnapshots.reduce(
        (max, s) => Math.max(max, s.queueAgeSec ?? 0),
        0,
      );
      void shell
        .setState({
          status: aggregateStatus,
          queuedEvents,
          queueAgeSec,
        })
        .catch((err) => {
          if (!stopped) {
            options.onError?.(err);
          }
        });
    }
  };

  onUpdaterInstallErrorRef = (err: unknown) => {
    if (stopped) {
      return;
    }
    const code = normalizeDesktopErrorCode(err);
    lastError = code;
    lastErrorSource = "updater:install";
    updaterStatus = {
      state: "error",
      errorCode: code,
      message: err instanceof Error ? err.message : "Update installation failed.",
    };
    options.onTelemetryError?.({
      connectorId: "updater",
      action: "quit_and_install",
      errorCode: code,
    });
    emitState();
  };

  const invokeAction = async (
    direction: ConnectorDirection,
    connectorId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult> => {
    if (stopped) {
      return {
        ok: false,
        errorCode: "host_stopped",
        errorMessage: `${appName} host has stopped.`,
      };
    }
    const instance =
      direction === "incoming"
        ? incomingInstances.get(connectorId)
        : outgoingInstances.get(connectorId);
    if (!instance) {
      return {
        ok: false,
        errorCode: "connector_unavailable",
        errorMessage: `Connector "${direction}:${connectorId}" is not active.`,
      };
    }

    try {
      const result = await instance.invokeAction(actionId, payload);
      if (!stopped) {
        if (result.ok) {
          lastError = null;
          lastErrorSource = null;
        } else {
          lastError = result.errorCode ?? result.errorMessage ?? null;
          lastErrorSource = `${direction}:${connectorId}`;
          if (lastError) {
            options.onTelemetryError?.({
              connectorId,
              action: `invoke:${actionId}`,
              errorCode: lastError,
            });
          }
        }
        emitState();
      }
      return result;
    } catch (err) {
      const code = normalizeDesktopErrorCode(err);
      if (!stopped) {
        lastError = code;
        lastErrorSource = `${direction}:${connectorId}`;
        options.onTelemetryError?.({
          connectorId,
          action: `invoke:${actionId}`,
          errorCode: code,
        });
        emitState();
      }
      if (!stopped) {
        lastError = code;
        options.onError?.(err);
        emitState();
      }
      return {
        ok: false,
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : code,
      };
    }
  };

  const buildTrayMenuItems = (): TrayMenuItem[] => {
    const items: TrayMenuItem[] = [];

    for (const slot of buildIncomingSlots()) {
      const id = slot.manifest.id;
      const statusLabel = slot.snapshot?.statusLabel ?? (slot.enabled ? "Unavailable" : "Disabled");
      items.push({
        id: `incoming-${id}-status`,
        label: `${slot.manifest.displayName}: ${statusLabel}`,
        enabled: false,
      });
      if (slot.available && slot.snapshot) {
        if (slot.snapshot.status === "paused") {
          items.push({
            id: `incoming-${id}-resume`,
            label: `Resume ${slot.manifest.displayName}`,
            click: async () => {
              await invokeAction("incoming", id, "resume");
            },
          });
        } else if (
          slot.snapshot.status === "connected" ||
          slot.snapshot.status === "reconnecting" ||
          slot.snapshot.status === "connecting"
        ) {
          items.push({
            id: `incoming-${id}-pause`,
            label: `Pause ${slot.manifest.displayName}`,
            click: async () => {
              await invokeAction("incoming", id, "pause");
            },
          });
        }
        items.push({
          id: `incoming-${id}-open`,
          label: `Open ${slot.manifest.displayName}...`,
          click: async () => {
            await windowOpener?.({ kind: "connector", direction: "incoming", id });
          },
        });
      }
    }

    for (const slot of buildOutgoingSlots()) {
      const id = slot.manifest.id;
      const statusLabel = slot.snapshot?.statusLabel ?? (slot.enabled ? "Unavailable" : "Disabled");
      const queuedSuffix =
        slot.snapshot?.queuedEvents && slot.snapshot.queuedEvents > 0
          ? ` (${slot.snapshot.queuedEvents} queued)`
          : "";
      items.push({
        id: `outgoing-${id}-status`,
        label: `${slot.manifest.displayName}: ${statusLabel}${queuedSuffix}`,
        enabled: false,
      });
      if (slot.available) {
        items.push({
          id: `outgoing-${id}-open`,
          label: `Open ${slot.manifest.displayName}...`,
          click: async () => {
            await windowOpener?.({ kind: "connector", direction: "outgoing", id });
          },
        });
      }
    }

    items.push({ type: "separator" });
    items.push({
      id: "open-overview",
      label: `Open ${appName}`,
      click: async () => {
        await windowOpener?.({ kind: "overview" });
      },
    });
    return items;
  };

  shell = createConnectorShell({
    appName,
    clientVersion: appVersion,
    platformInfo: adapters.info,
    tray: adapters.tray,
    loginItem: adapters.loginItem,
    permissions: adapters.permissions,
    updater: adapters.updater,
    acquireSingleInstanceLock: adapters.acquireSingleInstanceLock,
    hooks: {
      getCustomMenuItems: buildTrayMenuItems,
      onOpenSetup: async () => {
        await windowOpener?.({ kind: "overview" });
      },
    },
    quitOnDuplicateInstance: false,
  });

  const { singleInstanceAcquired } = await shell.start();
  if (!singleInstanceAcquired) {
    return {
      acquired: false,
      shell,
      adapters,
      getUiState,
      onStateChanged: (listener) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
      setWindowOpener: (opener) => {
        windowOpener = opener;
      },
      invokeAction: async () => ({
        ok: false,
        errorCode: "instance_lock_not_acquired",
        errorMessage: `${appName} instance lock not acquired.`,
      }),
      filters: {
        setMode: async () => getUiState(),
        toggleExcluded: async () => getUiState(),
        toggleAttachments: async () => getUiState(),
        refreshChats: async () => getUiState(),
      },
      routes: {
        setEnabled: async () => getUiState(),
      },
      destinations: {
        listCatalog: async () => [],
        addDestination: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      externalAssistants: {
        getState: async () => ({
          assistants: [],
          lastSyncedAtIso: null,
          syncError: `${appName} instance lock not acquired.`,
        }),
        discover: async () => ({
          assistants: [],
          lastSyncedAtIso: null,
          syncError: `${appName} instance lock not acquired.`,
        }),
        setApproval: async () => ({
          assistants: [],
          lastSyncedAtIso: null,
          syncError: `${appName} instance lock not acquired.`,
        }),
      },
      brain: {
        getStatus: () => brainStatus,
        setPauseMode: async () => getUiState(),
        applyStatus: async () => getUiState(),
      },
      checkForUpdates: async () => getUiState(),
      downloadAndInstallUpdate: async () => getUiState(),
      quitAndInstallUpdate: async () => {},
      dismissLastError: async () => getUiState(),
      exportDiagnostics: async () => {
        throw new Error(`${appName} instance lock not acquired.`);
      },
      vaultLifecycle: {
        evaluateSignIn: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        resolveCollision: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        signOut: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        deleteAccount: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        evaluateDeviceSwitch: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        confirmDeviceSwitch: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        acknowledgeReadOnlyMode: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        exportBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        inspectBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        restoreBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        exportOpenBundle: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        pickOpenExportDir: async () => null,
        listCloudBackups: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        runCloudBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        rotateCloudBackupPassword: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        restoreCloudBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        downloadCloudBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        deleteCloudBackup: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        configureCloudBackupSchedule: async () => ({
          ok: false,
          state: getUiState(),
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        pickCloudBackupDownloadPath: async () => null,
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
      },
      emailForwarding: {
        getState: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        enable: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        rotate: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        update: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      getLocalMcpEndpoint: () => ({
        running: false,
        host: DEFAULT_LOCAL_MCP_HOST,
        port: null,
        mcpUrl: null,
        stdioScriptPath: "",
        nodeCommand: process.execPath,
      }),
      aiPermissions: {
        getState: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        grantLocalApp: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        toggleLocalCapability: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        rotateLocalAppToken: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        revokeLocalApp: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        revokeCloudApp: async () => ({
          ok: false,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: true,
            signedIn: false,
            cloudUpdatedAtIso: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      brainMigration: {
        getState: async () => ({
          ok: false,
          data: {
            signedIn: false,
            offline: false,
            inProgress: false,
            currentStep: "idle",
            migration: null,
            availability: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        startMigration: async () => ({
          ok: false,
          data: {
            signedIn: false,
            offline: false,
            inProgress: false,
            currentStep: "idle",
            migration: null,
            availability: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        abortMigration: async () => ({
          ok: false,
          data: {
            signedIn: false,
            offline: false,
            inProgress: false,
            currentStep: "idle",
            migration: null,
            availability: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        purgeLegacyCloudData: async () => ({
          ok: false,
          data: {
            signedIn: false,
            offline: false,
            inProgress: false,
            currentStep: "idle",
            migration: null,
            availability: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        refreshAvailability: async () => ({
          ok: false,
          data: {
            signedIn: false,
            offline: false,
            inProgress: false,
            currentStep: "idle",
            migration: null,
            availability: null,
          },
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      memoryExplorer: {
        getAuthority: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        browse: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        search: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        getProvenance: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        mutate: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      evalParticipation: {
        getState: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
        setEnabled: async () => ({
          ok: false,
          errorCode: "instance_lock_not_acquired",
          errorMessage: `${appName} instance lock not acquired.`,
        }),
      },
      stop: async () => {
        shell?.dispose();
      },
    };
  }

  const autoUpdateEnabled =
    options.autoUpdate?.enabled ??
    (inElectron && !options.adapters && process.env.MNEVIE_DISABLE_AUTO_UPDATE !== "1");
  const autoUpdateInitialDelayMs = Math.max(
    0,
    options.autoUpdate?.initialDelayMs ?? DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS,
  );
  const autoUpdateIntervalMs = Math.max(
    1_000,
    options.autoUpdate?.intervalMs ?? DEFAULT_AUTO_UPDATE_INTERVAL_MS,
  );
  let lastKnownUpdateVersion: string | undefined;
  let autoUpdateDownloadInFlight: Promise<void> | null = null;
  let autoUpdateCycleInFlight: Promise<void> | null = null;
  let autoUpdateInitialTimer: ReturnType<typeof setTimeout> | null = null;
  let autoUpdateIntervalTimer: ReturnType<typeof setInterval> | null = null;

  const triggerBackgroundStageDownload = (): Promise<void> => {
    if (stopped || updaterStatus.state === "downloaded") {
      return Promise.resolve();
    }
    const stageable = adapters.updater as StageCapableUpdaterAdapter;
    if (typeof stageable.downloadUpdate !== "function") {
      return Promise.resolve();
    }
    if (autoUpdateDownloadInFlight) {
      return autoUpdateDownloadInFlight;
    }
    const run = (async () => {
      try {
        await stageable.downloadUpdate?.();
      } catch (err) {
        if (!stopped && updaterStatus.state !== "downloaded") {
          updaterStatus = { state: "idle" };
          emitState();
        }
        options.onTelemetryError?.({
          connectorId: "updater",
          action: "auto_update_download",
          errorCode: normalizeDesktopErrorCode(err),
        });
      } finally {
        autoUpdateDownloadInFlight = null;
      }
    })();
    autoUpdateDownloadInFlight = run;
    return run;
  };

  const runBackgroundAutoUpdateCycle = (): Promise<void> => {
    if (stopped || updaterStatus.state === "downloaded" || updaterStatus.state === "downloading") {
      return Promise.resolve();
    }
    if (autoUpdateCycleInFlight) {
      return autoUpdateCycleInFlight;
    }
    const run = (async () => {
      try {
        const verification = await adapters.updater.checkForUpdates();
        if (stopped || updaterStatus.state === "downloaded") {
          return;
        }
        if (verification?.trusted) {
          await triggerBackgroundStageDownload();
        }
      } catch (err) {
        if (!stopped && updaterStatus.state !== "downloaded") {
          updaterStatus = { state: "idle" };
          emitState();
        }
        options.onTelemetryError?.({
          connectorId: "updater",
          action: "auto_update_check",
          errorCode: normalizeDesktopErrorCode(err),
        });
      } finally {
        autoUpdateCycleInFlight = null;
      }
    })();
    autoUpdateCycleInFlight = run;
    return run;
  };

  const unsubUpdater = adapters.updater.onStatus((evt) => {
    if (evt.version) {
      lastKnownUpdateVersion = evt.version;
    } else if (
      (evt.state === "not_available" || evt.state === "idle") &&
      updaterStatus.state !== "downloaded"
    ) {
      lastKnownUpdateVersion = undefined;
    }
    const enrichedEvent =
      (evt.state === "downloading" || evt.state === "downloaded") &&
      !evt.version &&
      lastKnownUpdateVersion
        ? { ...evt, version: lastKnownUpdateVersion }
        : evt;
    updaterStatus = enrichedEvent;
    emitState();

    if (
      autoUpdateEnabled &&
      !stopped &&
      enrichedEvent.state === "available" &&
      !autoUpdateDownloadInFlight
    ) {
      void triggerBackgroundStageDownload();
    }
  });

  if (autoUpdateEnabled) {
    autoUpdateInitialTimer = setTimeout(() => {
      autoUpdateInitialTimer = null;
      if (!stopped) {
        void runBackgroundAutoUpdateCycle();
      }
    }, autoUpdateInitialDelayMs);
    if (typeof (autoUpdateInitialTimer as { unref?: () => void }).unref === "function") {
      (autoUpdateInitialTimer as { unref: () => void }).unref();
    }

    autoUpdateIntervalTimer = setInterval(() => {
      if (!stopped) {
        void runBackgroundAutoUpdateCycle();
      }
    }, autoUpdateIntervalMs);
    if (typeof (autoUpdateIntervalTimer as { unref?: () => void }).unref === "function") {
      (autoUpdateIntervalTimer as { unref: () => void }).unref();
    }
  }

  const pluginSecretStores = new Map<string, SecretStore>();

  const getOrCreatePluginSecretStore = (
    direction: ConnectorDirection,
    connectorId: string,
    pluginPaths: AppPaths,
  ): SecretStore => {
    const cacheKey = `${direction}:${connectorId}`;
    const cached = pluginSecretStores.get(cacheKey);
    if (cached) {
      return cached;
    }
    const created = options.secretStoreFactory
      ? options.secretStoreFactory(direction, connectorId, pluginPaths)
      : inElectron
        ? createPlatformSecretStore({ secretsDir: pluginPaths.secretsDir, platform: platformKind })
        : createInMemorySecretStore();
    pluginSecretStores.set(cacheKey, created);
    return created;
  };

  const hydrateSecretConfigFields = async (
    configSchema: Record<string, unknown>,
    secretStore: SecretStore,
    baseConfig: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const props = configSchema["properties"];
    if (typeof props !== "object" || props === null || Array.isArray(props)) {
      return baseConfig;
    }
    const hydrated: Record<string, unknown> = { ...baseConfig };
    for (const [key, rawProp] of Object.entries(props)) {
      if (!isSecretConfigSchemaProperty(rawProp)) {
        continue;
      }
      if (hydrated[key] !== undefined && hydrated[key] !== null && hydrated[key] !== "") {
        continue;
      }
      const storedSecret = await secretStore.getSecret(getDestinationConfigSecretKey(key));
      if (storedSecret !== null) {
        hydrated[key] = storedSecret;
      }
    }
    return hydrated;
  };

  const createPluginContext = async (
    direction: ConnectorDirection,
    connectorId: string,
    resolvedConfig: Record<string, unknown>,
    configSchema?: Record<string, unknown>,
  ): Promise<ConnectorPluginContext> => {
    const pluginBaseDir = path.join(hostPaths.baseDir, direction, connectorId);
    const pluginPaths = ensureAppDirectories(createDirectoryAppPaths(pluginBaseDir));
    const secretStore = getOrCreatePluginSecretStore(direction, connectorId, pluginPaths);
    const hydratedConfig = configSchema
      ? await hydrateSecretConfigFields(configSchema, secretStore, resolvedConfig)
      : resolvedConfig;
    const overrideConfig = options.pluginConfigOverrides?.[connectorId];
    const effectiveConfig = overrideConfig
      ? deepMergeRecords(hydratedConfig, overrideConfig)
      : hydratedConfig;

    return {
      connectorId,
      appName,
      appVersion,
      platform: platformKind,
      platformInfo: adapters.info,
      config: effectiveConfig,
      paths: pluginPaths,
      secretStore,
      permissions: adapters.permissions,
      notifications: adapters.notifications,
      updater: adapters.updater,
      openExternalUrl: (url) => adapters.openExternalUrl(url),
      logger: createPluginLogger(connectorId, options.onError),
      onError: (err) => {
        if (stopped) {
          return;
        }
        const code = normalizeDesktopErrorCode(err);
        lastError = code;
        lastErrorSource = `${direction}:${connectorId}`;
        options.onTelemetryError?.({
          connectorId,
          action: "runtime",
          errorCode: code,
        });
        options.onError?.(err);
        emitState();
      },
    };
  };

  // Boot sequence (SPEC.md Gap 4):
  // 1. Load & merge config + persisted routes.json overrides
  const routesFilePath = path.join(hostPaths.baseDir, "routes.json");
  const baseConfig = loadMergedConnectorConfig(hostPaths.baseDir, options);
  const persistedRoutes = loadPersistedRoutes(routesFilePath, options.onError);
  const config =
    persistedRoutes.length > 0
      ? mergeConnectorConfigs(baseConfig, { routes: persistedRoutes })
      : baseConfig;

  // 2. Run idempotent crash-safe legacy channel storage migration
  migrateLegacyChannelStorage(hostPaths.baseDir);

  // 3. Load configured plugins via PluginLoader
  const loader = new PluginLoader({
    importer: (pkg) => import(pkg),
    overrides: options.pluginOverrides,
    runtimeMode: options.runtimeMode ?? "single_user",
    hostKind: options.hostKind ?? "desktop",
  });
  const loadedPlugins = await loader.loadConfiguredPlugins(config, platformKind);
  incomingDescriptors.push(...loadedPlugins.incoming);
  outgoingDescriptors.push(...loadedPlugins.outgoing);

  const incomingUnsubscribers = new Map<string, () => void>();
  const outgoingUnsubscribers = new Map<string, () => void>();

  // 4. Instantiate outgoing plugins
  for (const desc of outgoingDescriptors) {
    if (!desc.entry.enabled || !desc.available) {
      continue;
    }
    try {
      const effectiveOutgoingConfig =
        desc.manifest.id === "mnevie" &&
        (currentAuthorityMode === "desktop_primary" ||
          brainStatus.authorityMode === "desktop_primary" ||
          brainStatus.shadowParity?.authorityMode === "desktop_primary" ||
          brainStatus.shadowParity?.suppressesLiveCloudWriter === true)
          ? { ...desc.resolvedConfig, desktopPrimaryLocked: true }
          : desc.resolvedConfig;
      const ctx = await createPluginContext(
        "outgoing",
        desc.manifest.id,
        effectiveOutgoingConfig,
        desc.manifest.configSchema,
      );
      const instance = await desc.plugin.create(ctx);
      outgoingInstances.set(desc.manifest.id, instance);
      const unsub = instance.onStateChanged((snapshot) => {
        if (
          snapshot.status === "connected" &&
          (lastErrorSource === `outgoing:${desc.manifest.id}` || lastError === "network_error")
        ) {
          lastError = null;
          lastErrorSource = null;
        }
        handleOutgoingStatusChange(desc.manifest.id, snapshot.status);
        emitState();
      });
      outgoingUnsubscribers.set(desc.manifest.id, unsub);
      pluginUnsubscribers.push(unsub);
    } catch (err) {
      const code = normalizeDesktopErrorCode(err);
      pluginFailures.set(`outgoing:${desc.manifest.id}`, code);
      lastError = code;
      lastErrorSource = `outgoing:${desc.manifest.id}`;
      options.onTelemetryError?.({
        connectorId: desc.manifest.id,
        action: "create",
        errorCode: code,
      });
      options.onError?.(err);
    }
  }

  // 5. Instantiate incoming plugins
  for (const desc of incomingDescriptors) {
    if (!desc.entry.enabled || !desc.available) {
      continue;
    }
    try {
      const ctx = await createPluginContext(
        "incoming",
        desc.manifest.id,
        desc.resolvedConfig,
        desc.manifest.configSchema,
      );
      const instance = await desc.plugin.create(ctx);
      incomingInstances.set(desc.manifest.id, instance);
      const unsub = instance.onStateChanged((snapshot) => {
        if (
          snapshot.status === "connected" &&
          (lastErrorSource === `incoming:${desc.manifest.id}` || lastError === "network_error")
        ) {
          lastError = null;
          lastErrorSource = null;
        }
        emitState();
      });
      incomingUnsubscribers.set(desc.manifest.id, unsub);
      pluginUnsubscribers.push(unsub);
    } catch (err) {
      const code = normalizeDesktopErrorCode(err);
      pluginFailures.set(`incoming:${desc.manifest.id}`, code);
      lastError = code;
      lastErrorSource = `incoming:${desc.manifest.id}`;
      options.onTelemetryError?.({
        connectorId: desc.manifest.id,
        action: "create",
        errorCode: code,
      });
      options.onError?.(err);
    }
  }

  // 6. Register each enabled incoming source with outgoing plugins
  for (const desc of incomingDescriptors) {
    if (!incomingInstances.has(desc.manifest.id)) {
      continue;
    }
    for (const [outgoingId, outgoingInstance] of outgoingInstances.entries()) {
      if (typeof outgoingInstance.registerSource === "function") {
        try {
          await outgoingInstance.registerSource({
            id: desc.manifest.id,
            displayName: desc.manifest.displayName,
            kind: desc.manifest.id,
          });
        } catch (err) {
          const code = sanitizeErrorCode(err);
          lastError = code;
          options.onError?.(err);
          console.error(
            `Failed to register incoming source "${desc.manifest.id}" on outgoing "${outgoingId}": ${code}`,
          );
        }
      }
    }
  }

  // 7. Wire ConnectorRouter
  router.configureRoutes(config.routes);
  router.ensureRouteMatrix(
    Array.from(incomingInstances.keys()),
    Array.from(outgoingInstances.keys()),
  );
  for (const [outgoingId, outgoingInstance] of outgoingInstances.entries()) {
    router.registerOutgoing(outgoingId, outgoingInstance);
  }
  for (const [incomingId, incomingInstance] of incomingInstances.entries()) {
    router.registerIncoming(incomingId, incomingInstance);
  }

  const unsubRouter = router.onRouteChanged(() => {
    if (!stopped) {
      emitState();
    }
  });

  const isDesktopPrimaryStatus = (status: BrainRuntimeUiStatus): boolean =>
    currentAuthorityMode === "desktop_primary" ||
    status.authorityMode === "desktop_primary" ||
    status.shadowParity?.authorityMode === "desktop_primary" ||
    status.shadowParity?.suppressesLiveCloudWriter === true;

  const enforceDesktopPrimaryOnMnevieAndRoutes = async (): Promise<void> => {
    if (currentAuthorityMode !== "desktop_primary") {
      currentAuthorityMode = "desktop_primary";
      savePersistedHostAuthorityMode(authorityStateFilePath, "desktop_primary");
    }

    // Disable legacy Cloud ingestion routes in ConnectorRouter & pause outgoing-mnevie spool uploads
    // cleanly to prevent 409 storms against /v1/ingest/events while keeping OAuth/DirectOrganize/pending_inbox active.
    let routesChanged = false;
    for (const route of router.getRoutes()) {
      if (route.outgoingId === "mnevie" && route.enabled) {
        router.setRouteEnabled(route.incomingId, "mnevie", false);
        routesChanged = true;
      }
    }
    if (routesChanged) {
      savePersistedRoutes(
        routesFilePath,
        router.getRoutes().map((r) => ({
          incomingId: r.incomingId,
          outgoingId: r.outgoingId,
          enabled: r.enabled,
        })),
      );
    }

    const mnevieOut = outgoingInstances.get("mnevie");
    if (mnevieOut) {
      await mnevieOut
        .invokeAction("pause", { reason: "desktop_primary" })
        .catch(() => {});
    }
  };

  // Pre-start guard: if Desktop Primary authority is already active at startup,
  // disable legacy mnevie routes and pause/lock outgoing-mnevie BEFORE starting plugins
  // so spooled events cannot trigger 409 uploads against /v1/ingest/events during boot.
  if (isDesktopPrimaryStatus(brainStatus)) {
    await enforceDesktopPrimaryOnMnevieAndRoutes();
  }

  // 8. Start outgoing plugins before incoming plugins so no startup events are missed
  for (const [outgoingId, outgoingInstance] of Array.from(outgoingInstances.entries())) {
    try {
      await outgoingInstance.start();
    } catch (err) {
      const code = sanitizeErrorCode(err);
      pluginFailures.set(`outgoing:${outgoingId}`, code);
      outgoingInstances.delete(outgoingId);
      router.unregisterOutgoing(outgoingId);
      try {
        outgoingUnsubscribers.get(outgoingId)?.();
      } catch {
        // Ignore unsubscribe error during failed-start cleanup
      }
      outgoingUnsubscribers.delete(outgoingId);
      await withBoundedTimeout(
        Promise.resolve().then(() => outgoingInstance.stop()),
        shutdownTimeoutMs,
      ).catch(() => {});
      lastError = code;
      options.onError?.(err);
    }
  }

  for (const [incomingId, incomingInstance] of Array.from(incomingInstances.entries())) {
    try {
      await incomingInstance.start();
    } catch (err) {
      const code = sanitizeErrorCode(err);
      pluginFailures.set(`incoming:${incomingId}`, code);
      incomingInstances.delete(incomingId);
      router.unregisterIncoming(incomingId);
      try {
        incomingUnsubscribers.get(incomingId)?.();
      } catch {
        // Ignore unsubscribe error during failed-start cleanup
      }
      incomingUnsubscribers.delete(incomingId);
      await withBoundedTimeout(
        Promise.resolve().then(() => incomingInstance.stop()),
        shutdownTimeoutMs,
      ).catch(() => {});
      lastError = code;
      options.onError?.(err);
    }
  }

  const syncGlobalCapturePauseAcrossPlugins = async (
    nextStatus: BrainRuntimeUiStatus,
  ): Promise<void> => {
    if (stopped) {
      return;
    }
    const shouldHaltCapture =
      nextStatus.pauseMode === "paused_all" ||
      nextStatus.leaseState === "confirmed_another_holder" ||
      nextStatus.leaseState === "forced_update_required" ||
      nextStatus.lowDiskSpace;

    const effectiveAuthorityMode: BrainAuthorityMode = isDesktopPrimaryStatus(nextStatus)
      ? "desktop_primary"
      : "cloud_legacy";

    if (effectiveAuthorityMode === "desktop_primary") {
      await enforceDesktopPrimaryOnMnevieAndRoutes();
    }

    const localBrain = outgoingInstances.get("local-brain");
    if (localBrain) {
      await localBrain
        .invokeAction("sync_runtime_status", {
          pauseMode: nextStatus.pauseMode,
          leaseState: nextStatus.leaseState,
          lowDiskSpace: nextStatus.lowDiskSpace,
          ...(nextStatus.shadowParity || effectiveAuthorityMode === "desktop_primary"
            ? {
                shadowMode:
                  effectiveAuthorityMode === "desktop_primary"
                    ? false
                    : (nextStatus.shadowParity?.shadowMode ?? true),
                shadowParityEnabled: nextStatus.shadowParity?.shadowParityEnabled ?? true,
                authorityMode: effectiveAuthorityMode,
              }
            : {}),
        })
        .catch(() => {});
    }

    if (shouldHaltCapture) {
      let changed = false;
      for (const [id, instance] of incomingInstances.entries()) {
        const snap = instance.getSnapshot();
        if (snap.status !== "paused") {
          const res = await instance.invokeAction("pause").catch(() => ({ ok: false }));
          if (res.ok && !autoPausedIncomingIds.has(id)) {
            autoPausedIncomingIds.add(id);
            changed = true;
          }
        }
      }
      if (changed) {
        savePersistedPauseState(pauseStateFilePath, nextStatus.pauseMode, autoPausedIncomingIds);
      }
    } else if (nextStatus.leaseState !== "confirmed_another_holder") {
      if (autoPausedIncomingIds.size > 0) {
        const idsToResume = Array.from(autoPausedIncomingIds);
        autoPausedIncomingIds.clear();
        savePersistedPauseState(pauseStateFilePath, nextStatus.pauseMode, autoPausedIncomingIds);
        for (const id of idsToResume) {
          const instance = incomingInstances.get(id);
          if (instance && instance.getSnapshot().status === "paused") {
            await instance.invokeAction("resume").catch(() => {});
          }
        }
      }
    }
  };

  const enqueueCapturePauseSync = (nextStatus: BrainRuntimeUiStatus): Promise<void> => {
    const next = pauseSyncChain.then(() => syncGlobalCapturePauseAcrossPlugins(nextStatus));
    pauseSyncChain = next.catch(() => {});
    return next;
  };

  await enqueueCapturePauseSync(brainStatus);
  emitState();

  const requireIncomingFilters = (connectorId: string) => {
    const instance = incomingInstances.get(connectorId);
    if (!instance) {
      throw new Error(`Incoming connector "${connectorId}" is unavailable.`);
    }
    if (!instance.filters) {
      throw new Error(`Incoming connector "${connectorId}" does not support chat filters.`);
    }
    return instance.filters;
  };

  const userConfigPath = path.join(hostPaths.baseDir, "connectors.user.json");
  let addDestinationMutex = Promise.resolve();

  const withAddDestinationLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = addDestinationMutex;
    let release!: () => void;
    addDestinationMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const listDestinationCatalog = async (): Promise<readonly DestinationCatalogItem[]> => {
    if (stopped) {
      return [];
    }
    return outgoingDescriptors
      .filter((desc) => !desc.entry.enabled && !outgoingInstances.has(desc.manifest.id))
      .map((desc) => ({
        id: desc.manifest.id,
        package: desc.entry.package,
        displayName: desc.manifest.displayName,
        subtitle: desc.manifest.subtitle,
        platforms: [...desc.manifest.platforms],
        available: desc.available,
        unavailableReason: desc.unavailableReason,
        configSchema: desc.manifest.configSchema,
        defaultConfig: stripSecretConfigFields(
          desc.manifest.configSchema,
          desc.manifest.defaultConfig ?? {},
        ),
        currentConfig: stripSecretConfigFields(desc.manifest.configSchema, desc.resolvedConfig),
      }));
  };

  const addDestination = async (input: AddDestinationInput): Promise<AddDestinationResult> =>
    await withAddDestinationLock(async () => {
      if (stopped) {
        return {
          ok: false,
          state: getUiState(),
          errorCode: "host_stopped",
          errorMessage: `${appName} host has stopped.`,
        };
      }

      const descIndex = outgoingDescriptors.findIndex((d) => d.manifest.id === input.id);
      if (descIndex === -1) {
        return {
          ok: false,
          state: getUiState(),
          errorCode: "destination_not_found",
          errorMessage: `Unknown outgoing destination "${input.id}".`,
        };
      }

      const desc = outgoingDescriptors[descIndex]!;
      if (desc.entry.enabled || outgoingInstances.has(desc.manifest.id)) {
        return {
          ok: false,
          state: getUiState(),
          errorCode: "destination_already_enabled",
          errorMessage: `Destination "${desc.manifest.displayName}" is already enabled.`,
        };
      }

      if (!desc.available) {
        return {
          ok: false,
          state: getUiState(),
          errorCode: "destination_unavailable",
          errorMessage:
            desc.unavailableReason ??
            `Destination "${desc.manifest.displayName}" is unavailable on this platform.`,
        };
      }

      const validation = validateAndSplitDestinationConfig(
        desc.manifest.configSchema,
        input.config ?? {},
        desc.resolvedConfig,
      );
      if (!validation.ok) {
        return {
          ok: false,
          state: getUiState(),
          errorCode: validation.errorCode,
          errorMessage: validation.errorMessage,
        };
      }

      const pluginBaseDir = path.join(hostPaths.baseDir, "outgoing", desc.manifest.id);
      const pluginPaths = ensureAppDirectories(createDirectoryAppPaths(pluginBaseDir));
      const secretStore = getOrCreatePluginSecretStore("outgoing", desc.manifest.id, pluginPaths);

      const userConfigExisted = fs.existsSync(userConfigPath);
      const prevUserConfigRaw = userConfigExisted ? fs.readFileSync(userConfigPath, "utf8") : null;
      const routesFileExisted = fs.existsSync(routesFilePath);
      const prevRoutesRaw = routesFileExisted ? fs.readFileSync(routesFilePath, "utf8") : null;
      const prevSecretValues = new Map<string, string | null>();

      const prevEntry = {
        ...desc.entry,
        config: deepMergeRecords(desc.entry.config, {}),
      };
      const prevResolvedConfig = deepMergeRecords(desc.resolvedConfig, {});
      const prevDescriptor = desc;
      const priorRouteKeys = new Set(
        router.getRoutes().map((r) => `${r.incomingId}=>${r.outgoingId}`),
      );

      let createdInstance: OutgoingConnectorInstance | null = null;
      let createdUnsub: (() => void) | null = null;

      const rollbackAddDestination = async (): Promise<void> => {
        if (createdUnsub) {
          try {
            createdUnsub();
          } catch {
            // Ignore unsubscribe errors during rollback
          }
          const idx = pluginUnsubscribers.indexOf(createdUnsub);
          if (idx !== -1) {
            pluginUnsubscribers.splice(idx, 1);
          }
          createdUnsub = null;
        }
        outgoingUnsubscribers.delete(desc.manifest.id);
        outgoingInstances.delete(desc.manifest.id);
        router.unregisterOutgoing(desc.manifest.id);
        for (const r of router.getRoutes()) {
          if (
            r.outgoingId === desc.manifest.id &&
            !priorRouteKeys.has(`${r.incomingId}=>${r.outgoingId}`)
          ) {
            router.removeRoute(r.incomingId, r.outgoingId);
          }
        }
        outgoingDescriptors[descIndex] = prevDescriptor;
        prevDescriptor.entry = prevEntry;
        prevDescriptor.resolvedConfig = prevResolvedConfig;

        if (createdInstance) {
          const toStop = createdInstance;
          createdInstance = null;
          await withBoundedTimeout(
            Promise.resolve().then(() => toStop.stop()),
            shutdownTimeoutMs,
          ).catch(() => {});
        }

        try {
          if (userConfigExisted && prevUserConfigRaw !== null) {
            writeFileAtomic(userConfigPath, prevUserConfigRaw);
          } else if (!userConfigExisted && fs.existsSync(userConfigPath)) {
            fs.rmSync(userConfigPath, { force: true });
          }
        } catch {
          // Best-effort config rollback
        }

        try {
          if (routesFileExisted && prevRoutesRaw !== null) {
            writeFileAtomic(routesFilePath, prevRoutesRaw);
          } else if (!routesFileExisted && fs.existsSync(routesFilePath)) {
            fs.rmSync(routesFilePath, { force: true });
          }
        } catch {
          // Best-effort routes rollback
        }

        for (const [storeKey, prevVal] of prevSecretValues.entries()) {
          try {
            if (prevVal === null) {
              await secretStore.deleteSecret(storeKey);
            } else {
              await secretStore.setSecret(storeKey, prevVal);
            }
          } catch {
            // Best-effort secret rollback
          }
        }
      };

      try {
        // 1. Store all secret/password fields encrypted via SecretStore (never in connectors.user.json)
        for (const [fieldKey, secretValue] of Object.entries(validation.secretFields)) {
          const storeKey = getDestinationConfigSecretKey(fieldKey);
          prevSecretValues.set(storeKey, await secretStore.getSecret(storeKey));
          await secretStore.setSecret(storeKey, secretValue);
        }

        // 2. Persist non-secret config + enabled: true atomically to connectors.user.json
        const existingOverrides = loadUserConfigOverrides(userConfigPath);
        const existingOutgoing = (existingOverrides.outgoing ?? []).filter(
          (entry) => entry.id !== desc.manifest.id,
        );
        const nextOverrides: ConnectorAppConfigOverride = {
          ...existingOverrides,
          outgoing: [
            ...existingOutgoing,
            {
              id: desc.manifest.id,
              enabled: true,
              config: validation.nonSecretConfig,
            },
          ],
        };
        saveUserConfigOverrides(userConfigPath, nextOverrides);

        // 3. Hot-load plugin via PluginLoader
        const reloaded = await loader.loadPlugin(
          {
            id: desc.entry.id,
            package: desc.entry.package,
            enabled: true,
            config: validation.nonSecretConfig,
          },
          "outgoing",
          platformKind,
        );

        const ctx = await createPluginContext(
          "outgoing",
          desc.manifest.id,
          reloaded.resolvedConfig,
          reloaded.manifest.configSchema,
        );
        createdInstance = await reloaded.plugin.create(ctx);

        // 4. Register all active incoming sources before start()
        if (typeof createdInstance.registerSource === "function") {
          for (const inDesc of incomingDescriptors) {
            if (!incomingInstances.has(inDesc.manifest.id)) {
              continue;
            }
            await createdInstance.registerSource({
              id: inDesc.manifest.id,
              displayName: inDesc.manifest.displayName,
              kind: inDesc.manifest.id,
            });
          }
        }

        // 5. Start newly enabled destination plugin
        await createdInstance.start();

        if (stopped) {
          await rollbackAddDestination();
          return {
            ok: false,
            state: getUiState(),
            errorCode: "host_stopped",
            errorMessage: `${appName} host stopped while adding destination.`,
          };
        }

        createdUnsub = createdInstance.onStateChanged((snapshot) => {
          handleOutgoingStatusChange(desc.manifest.id, snapshot.status);
          emitState();
        });
        outgoingInstances.set(desc.manifest.id, createdInstance);
        handleOutgoingStatusChange(desc.manifest.id, createdInstance.getSnapshot().status);
        outgoingUnsubscribers.set(desc.manifest.id, createdUnsub);
        pluginUnsubscribers.push(createdUnsub);
        pluginFailures.delete(`outgoing:${desc.manifest.id}`);
        outgoingDescriptors[descIndex] = reloaded;

        // 6. Wire into ConnectorRouter and ensure enabled routes for active incoming sources
        router.registerOutgoing(desc.manifest.id, createdInstance);
        const autoEnableRoute = !(
          desc.manifest.id === "mnevie" && currentAuthorityMode === "desktop_primary"
        );
        router.ensureRouteMatrix(
          Array.from(incomingInstances.keys()),
          [desc.manifest.id],
          autoEnableRoute,
        );
        if (desc.manifest.id === "mnevie" && currentAuthorityMode === "desktop_primary") {
          await createdInstance
            .invokeAction("pause", { reason: "desktop_primary" })
            .catch(() => {});
        }
        if (incomingInstances.size > 0) {
          savePersistedRoutes(
            routesFilePath,
            router.getRoutes().map((r) => ({
              incomingId: r.incomingId,
              outgoingId: r.outgoingId,
              enabled: r.enabled,
            })),
          );
        }

        lastError = null;
        emitState();
        return {
          ok: true,
          state: getUiState(),
        };
      } catch (err) {
        const code = sanitizeErrorCode(err);
        await rollbackAddDestination();
        options.onError?.(err);
        return {
          ok: false,
          state: getUiState(),
          errorCode: code,
          errorMessage: err instanceof Error ? err.message : code,
        };
      }
    });

  const nowFn = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const aiPermissionsStore =
    options.aiPermissionsStore ??
    createAiPermissionsStore({
      userDataDir: hostPaths.baseDir,
      secretStore: adapters.secretStore,
      now: nowFn,
    });

  let localMcpServer: DesktopLocalMcpServerHandle | null = null;
  const resolveStdioScriptPath = (): string => {
    const candidates = [
      fileURLToPath(new URL("./local-mcp-stdio.js", import.meta.url)),
      fileURLToPath(new URL("../../dist/runtime/local-mcp-stdio.js", import.meta.url)),
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]!;
  };

  if (options.localMcpDelegate && options.localMcpPort !== null) {
    const requestedPort = options.localMcpPort ?? DEFAULT_LOCAL_MCP_PORT;
    try {
      localMcpServer = await startDesktopLocalMcpServer({
        aiPermissionsStore,
        delegate: options.localMcpDelegate,
        port: requestedPort,
        serverInfo: { name: appName, version: appVersion },
        onToolInvoked: options.onLocalMcpToolInvoked,
      });
    } catch (err) {
      // If the default port is busy in interactive mode, fall back to an ephemeral loopback port.
      const isAddrInUse =
        err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "EADDRINUSE";
      if (isAddrInUse && options.localMcpPort === undefined) {
        localMcpServer = await startDesktopLocalMcpServer({
          aiPermissionsStore,
          delegate: options.localMcpDelegate,
          port: 0,
          serverInfo: { name: appName, version: appVersion },
          onToolInvoked: options.onLocalMcpToolInvoked,
        });
      } else {
        throw err;
      }
    }
  }

  const getLocalMcpEndpoint = (): LocalMcpEndpointUiInfo => ({
    running: Boolean(localMcpServer),
    host: localMcpServer?.host ?? DEFAULT_LOCAL_MCP_HOST,
    port: localMcpServer?.port ?? null,
    mcpUrl: localMcpServer?.mcpUrl ?? null,
    stdioScriptPath: resolveStdioScriptPath(),
    nodeCommand: process.execPath,
  });

  const resolveCloudAuth = async (
    authOptions?: { forceRefresh?: boolean },
  ): Promise<{
    authBaseUrl: string;
    accessToken: string;
  } | null> => {
    if (options.cloudAuthResolver) {
      return await options.cloudAuthResolver();
    }
    const mnevieOut = outgoingInstances.get("mnevie");
    if (mnevieOut && typeof mnevieOut.getCloudAuthContext === "function") {
      return await mnevieOut.getCloudAuthContext(authOptions);
    }
    return null;
  };

  const buildEmptyEmailForwardingState = (opts: {
    signedIn: boolean;
    offline: boolean;
    error?: string | null;
  }): EmailForwardingUiState => ({
    signedIn: opts.signedIn,
    offline: opts.offline,
    enabled: false,
    paused: false,
    resendRetentionAcceptedAt: null,
    forwardingAddress: null,
    verifiedAccountEmail: null,
    excludedSenders: [],
    dailyCap: 150,
    quotaMeter: {
      used: 0,
      limit: 150,
      remaining: 150,
      warning: false,
      exceeded: false,
    },
    quarantineCount: 0,
    quarantineRecords: [],
    ...(opts.error !== undefined ? { error: opts.error } : {}),
  });

  const normalizeEmailForwardingDto = (raw: unknown): EmailForwardingUiState => {
    const dto = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const rawAddr =
      dto["forwardingAddress"] && typeof dto["forwardingAddress"] === "object"
        ? (dto["forwardingAddress"] as Record<string, unknown>)
        : null;
    const rawStats =
      dto["todayStats"] && typeof dto["todayStats"] === "object"
        ? (dto["todayStats"] as Record<string, unknown>)
        : null;
    const rawQuotaWarn =
      dto["quotaWarning"] && typeof dto["quotaWarning"] === "object"
        ? (dto["quotaWarning"] as Record<string, unknown>)
        : null;

    const dailyCap =
      typeof dto["dailyCap"] === "number" && dto["dailyCap"] > 0
        ? dto["dailyCap"]
        : typeof rawStats?.["dailyCap"] === "number" && rawStats["dailyCap"] > 0
          ? rawStats["dailyCap"]
          : 150;
    const used =
      typeof rawStats?.["processedCount"] === "number"
        ? rawStats["processedCount"]
        : typeof rawAddr?.["processedCountToday"] === "number"
          ? rawAddr["processedCountToday"]
          : 0;
    const remaining =
      typeof rawStats?.["remainingToday"] === "number"
        ? rawStats["remainingToday"]
        : Math.max(0, dailyCap - used);
    const exceeded =
      rawQuotaWarn?.["exceededToday"] === true || used >= dailyCap;
    const warning = exceeded || used >= Math.ceil(dailyCap * 0.8);

    const rawQuarantine = Array.isArray(dto["quarantineRecords"])
      ? dto["quarantineRecords"]
      : [];
    const quarantineRecords: EmailForwardingQuarantineSummary[] = [];
    for (const item of rawQuarantine) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r["id"] !== "string" || typeof r["senderEmail"] !== "string") continue;
      quarantineRecords.push({
        id: r["id"],
        senderEmail: r["senderEmail"],
        reason: typeof r["reason"] === "string" ? r["reason"] : "quarantined",
        subjectPreview: typeof r["subjectPreview"] === "string" ? r["subjectPreview"] : null,
        dismissedAt: typeof r["dismissedAt"] === "string" ? r["dismissedAt"] : null,
        expiresAt: typeof r["expiresAt"] === "string" ? r["expiresAt"] : "",
        createdAt: typeof r["createdAt"] === "string" ? r["createdAt"] : "",
      });
    }
    const activeQuarantineCount = quarantineRecords.filter((q) => !q.dismissedAt).length;
    const statsQuarantineCount =
      typeof rawStats?.["quarantinedCount"] === "number" ? rawStats["quarantinedCount"] : 0;

    const addrStatus =
      rawAddr?.["status"] === "active" ||
      rawAddr?.["status"] === "paused" ||
      rawAddr?.["status"] === "disabled"
        ? rawAddr["status"]
        : "disabled";

    return {
      signedIn: true,
      offline: false,
      enabled: dto["enabled"] === true,
      paused: dto["paused"] === true || addrStatus === "paused",
      resendRetentionAcceptedAt:
        typeof dto["resendRetentionAcceptedAt"] === "string"
          ? dto["resendRetentionAcceptedAt"]
          : null,
      forwardingAddress: rawAddr
        ? {
            id: String(rawAddr["id"] ?? ""),
            forwardingAddress: String(rawAddr["forwardingAddress"] ?? ""),
            status: addrStatus,
            excludedSenders: Array.isArray(rawAddr["excludedSenders"])
              ? rawAddr["excludedSenders"].filter((s): s is string => typeof s === "string")
              : [],
            dailyCap,
            processedCountToday:
              typeof rawAddr["processedCountToday"] === "number"
                ? rawAddr["processedCountToday"]
                : used,
            processedCountDate:
              typeof rawAddr["processedCountDate"] === "string"
                ? rawAddr["processedCountDate"]
                : null,
            resendRetentionAcceptedAt:
              typeof rawAddr["resendRetentionAcceptedAt"] === "string"
                ? rawAddr["resendRetentionAcceptedAt"]
                : null,
            lastEmailReceivedAt:
              typeof rawAddr["lastEmailReceivedAt"] === "string"
                ? rawAddr["lastEmailReceivedAt"]
                : null,
            rotatedAt:
              typeof rawAddr["rotatedAt"] === "string" ? rawAddr["rotatedAt"] : null,
          }
        : null,
      verifiedAccountEmail:
        typeof dto["verifiedAccountEmail"] === "string" ? dto["verifiedAccountEmail"] : null,
      excludedSenders: Array.isArray(dto["excludedSenders"])
        ? dto["excludedSenders"].filter((s): s is string => typeof s === "string")
        : [],
      dailyCap,
      quotaMeter: {
        used,
        limit: dailyCap,
        remaining,
        warning,
        exceeded,
      },
      quarantineCount: Math.max(activeQuarantineCount, statsQuarantineCount),
      quarantineRecords,
      error: null,
    };
  };

  const toEmailForwardingSummary = (state: EmailForwardingUiState): EmailForwardingSummary => {
    const addr = state.forwardingAddress;
    const status: EmailForwardingSummary["status"] = !addr
      ? "not_configured"
      : state.enabled && !state.paused
        ? "active"
        : state.enabled && state.paused
          ? "paused"
          : "disabled";
    return {
      signedIn: state.signedIn,
      enabled: state.enabled,
      paused: state.paused,
      status,
      forwardingAddress: addr?.forwardingAddress ?? null,
      usedToday: state.quotaMeter.used,
      dailyCap: state.dailyCap,
      lastEmailReceivedAt: addr?.lastEmailReceivedAt ?? null,
    };
  };

  const requestEmailForwardingApi = async (
    apiPath: string,
    init?: RequestInit,
  ): Promise<EmailForwardingActionResult> => {
    const auth = await resolveCloudAuth();
    if (!auth) {
      if (cachedEmailForwardingSummary !== null || brainStatus.emailQuota !== null) {
        clearEmailForwardingSummary();
        emitState();
      }
      return {
        ok: false,
        data: buildEmptyEmailForwardingState({
          signedIn: false,
          offline: false,
          error: "Sign in to your Mnevie account to manage Email Forwarding.",
        }),
        errorCode: "not_signed_in",
        errorMessage: "Sign in to your Mnevie account to manage Email Forwarding.",
      };
    }

    const base = auth.authBaseUrl.replace(/\/+$/, "");
    let res: Response;
    try {
      res = await fetchImpl(`${base}${apiPath}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      return {
        ok: false,
        data: buildEmptyEmailForwardingState({
          signedIn: true,
          offline: true,
          error: "Offline — unable to reach Mnevie Cloud for Email Forwarding settings.",
        }),
        errorCode: "network_offline",
        errorMessage: msg,
      };
    }

    const parsedJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const errCode =
        typeof parsedJson?.["error"] === "string" ? parsedJson["error"] : `http_${res.status}`;
      const errMsg =
        typeof parsedJson?.["message"] === "string"
          ? parsedJson["message"]
          : `Email forwarding request failed (${res.status})`;
      return {
        ok: false,
        errorCode: errCode,
        errorMessage: errMsg,
      };
    }

    const state = normalizeEmailForwardingDto(parsedJson);
    cachedEmailForwardingSummary = toEmailForwardingSummary(state);
    brainStatus = {
      ...brainStatus,
      emailQuota: {
        used: state.quotaMeter.used,
        limit: state.quotaMeter.limit,
        warning: state.quotaMeter.warning,
        exceeded: state.quotaMeter.exceeded,
      },
    };
    emitState();
    return {
      ok: true,
      data: state,
    };
  };

  refreshEmailForwardingSummary = async () => {
    if (stopped) {
      return;
    }
    await requestEmailForwardingApi("/api/connectors/email", { method: "GET" });
  };
  const initialMnevieOut = outgoingInstances.get("mnevie");
  lastMnevieStatus = initialMnevieOut ? initialMnevieOut.getSnapshot().status : "disconnected";

  const mapLocalGrants = (
    grants: readonly AppGrantRecord[],
    tokenMetaByClient: Record<string, LocalAppTokenMetadata>,
  ): LocalAiAppGrantView[] =>
    grants.map((g) => {
      const meta = tokenMetaByClient[g.clientId];
      return {
        clientId: g.clientId,
        appName: g.appName,
        capabilities: [...g.capabilities] as DesktopAppCapability[],
        revokedAt: g.revokedAt,
        createdAt: g.createdAt,
        updatedAt: g.updatedAt,
        tokenPrefix: meta?.tokenPrefix ?? null,
        tokenRotatedAt: meta?.rotatedAt ?? null,
        tokenRevokedAt: meta?.revokedAt ?? null,
      };
    });

  let lastCloudOffline = false;
  let lastCloudError: string | null = null;

  const buildAiPermissionsState = async (opts?: {
    skipCloudFetch?: boolean;
  }): Promise<AiPermissionsUiState> => {
    const [rawGrants, tokenMeta] = await Promise.all([
      aiPermissionsStore.listLocalApps(),
      aiPermissionsStore.listLocalTokenMetadata(),
    ]);
    const localApps = mapLocalGrants(rawGrants, tokenMeta);
    const localMcp = getLocalMcpEndpoint();
    const cached = await aiPermissionsStore.getCachedCloudApps();
    const auth = opts?.skipCloudFetch ? null : await resolveCloudAuth();

    if (opts?.skipCloudFetch) {
      const hasAuth = (await resolveCloudAuth()) !== null;
      const cloudOffline = !hasAuth || lastCloudOffline;
      return {
        localApps,
        cloudApps: cached.clients,
        cloudOffline,
        signedIn: hasAuth,
        cloudUpdatedAtIso: cached.updatedAtIso,
        cloudError: cloudOffline ? lastCloudError : null,
        localMcp,
      };
    }

    if (!auth) {
      lastCloudOffline = true;
      lastCloudError = null;
      return {
        localApps,
        cloudApps: cached.clients,
        cloudOffline: true,
        signedIn: false,
        cloudUpdatedAtIso: cached.updatedAtIso,
        cloudError: null,
        localMcp,
      };
    }

    try {
      const base = auth.authBaseUrl.replace(/\/+$/, "");
      const res = await fetchImpl(`${base}/api/mobile/settings`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
        },
      });
      if (!res.ok) {
        const errMsg = `Cloud settings returned HTTP ${res.status}`;
        lastCloudOffline = true;
        lastCloudError = errMsg;
        return {
          localApps,
          cloudApps: cached.clients,
          cloudOffline: true,
          signedIn: true,
          cloudUpdatedAtIso: cached.updatedAtIso,
          cloudError: errMsg,
          localMcp,
        };
      }
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const rawMcp =
        json?.["mcp"] && typeof json["mcp"] === "object"
          ? (json["mcp"] as Record<string, unknown>)
          : null;
      const rawClients = Array.isArray(rawMcp?.["clients"]) ? rawMcp["clients"] : [];
      const cloudApps: CloudAiAppView[] = [];
      for (const item of rawClients) {
        if (!item || typeof item !== "object") continue;
        const c = item as Record<string, unknown>;
        if (typeof c["id"] === "string" && c["id"].trim()) {
          cloudApps.push({
            id: c["id"].trim(),
            name: typeof c["name"] === "string" ? c["name"] : null,
            scopes: Array.isArray(c["scopes"])
              ? c["scopes"].filter((s): s is string => typeof s === "string")
              : [],
          });
        }
      }
      const updatedAtIso = new Date(nowFn()).toISOString();
      await aiPermissionsStore.setCachedCloudApps(cloudApps, updatedAtIso);
      lastCloudOffline = false;
      lastCloudError = null;
      return {
        localApps,
        cloudApps,
        cloudOffline: false,
        signedIn: true,
        cloudUpdatedAtIso: updatedAtIso,
        cloudError: null,
        localMcp,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Offline";
      lastCloudOffline = true;
      lastCloudError = errMsg;
      return {
        localApps,
        cloudApps: cached.clients,
        cloudOffline: true,
        signedIn: true,
        cloudUpdatedAtIso: cached.updatedAtIso,
        cloudError: errMsg,
        localMcp,
      };
    }
  };

  const brainMigrationController = new BrainMigrationController({
    resolveCloudAuth,
    fetchImpl,
    getTargetDeviceId: () =>
      options.brainMigrationBridge?.getDeviceId?.() ??
      adapters.info.deviceName ??
      "desktop-device-1",
    getTargetVaultId: async () =>
      (await options.brainMigrationBridge?.getVaultId?.()) ?? cachedVaultLifecycle.vaultId,
    importSnapshotInBrainWorker: async ({ snapshot }) => {
      const fn =
        options.brainMigrationBridge?.importSnapshot ??
        options.vaultLifecycleBridge?.importLegacyCloudSnapshot;
      if (!fn) {
        throw Object.assign(
          new Error("Brain worker SQLite migration bridge is unavailable."),
          { code: "brain_worker_unavailable" },
        );
      }
      return await fn(snapshot);
    },
    onAuthorityModeActivated: async () => {
      if (currentAuthorityMode === "desktop_primary") {
        return;
      }
      currentAuthorityMode = "desktop_primary";
      savePersistedHostAuthorityMode(authorityStateFilePath, "desktop_primary");

      const setAuthFn =
        options.brainMigrationBridge?.setAuthorityMode ??
        options.vaultLifecycleBridge?.setAuthorityMode;
      if (setAuthFn) {
        await setAuthFn("desktop_primary");
      }

      brainStatus = {
        ...brainStatus,
        authorityMode: "desktop_primary",
        legacyCloudUploadsPaused: true,
        ...(brainStatus.shadowParity
          ? {
              shadowParity: {
                ...brainStatus.shadowParity,
                authorityMode: "desktop_primary",
                shadowMode: false,
                suppressesLiveCloudWriter: true,
              },
            }
          : {}),
      };
      await enqueueCapturePauseSync(brainStatus);
      emitState();
    },
    onAuthorityModeObserved: async (mode) => {
      if (mode === "desktop_primary" && currentAuthorityMode !== "desktop_primary") {
        currentAuthorityMode = "desktop_primary";
        savePersistedHostAuthorityMode(authorityStateFilePath, "desktop_primary");
        const setAuthFn =
          options.brainMigrationBridge?.setAuthorityMode ??
          options.vaultLifecycleBridge?.setAuthorityMode;
        if (setAuthFn) {
          await setAuthFn("desktop_primary").catch(() => {});
        }
        brainStatus = {
          ...brainStatus,
          authorityMode: "desktop_primary",
          legacyCloudUploadsPaused: true,
          ...(brainStatus.shadowParity
            ? {
                shadowParity: {
                  ...brainStatus.shadowParity,
                  authorityMode: "desktop_primary",
                  shadowMode: false,
                  suppressesLiveCloudWriter: true,
                },
              }
            : {}),
        };
        await enqueueCapturePauseSync(brainStatus);
        emitState();
      }
    },
    now: nowFn,
  });

  return {
    acquired: true,
    shell,
    adapters,
    getUiState,
    onStateChanged: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    setWindowOpener: (opener) => {
      windowOpener = opener;
    },
    invokeAction,
    filters: {
      setMode: async (connectorId, mode) => {
        if (stopped) {
          return getUiState();
        }
        await requireIncomingFilters(connectorId).setFilterMode(mode);
        emitState();
        return getUiState();
      },
      toggleExcluded: async (connectorId, externalId, excluded) => {
        if (stopped) {
          return getUiState();
        }
        await requireIncomingFilters(connectorId).toggleChatExcluded(externalId, excluded);
        emitState();
        return getUiState();
      },
      toggleAttachments: async (connectorId, externalId, enabled) => {
        if (stopped) {
          return getUiState();
        }
        await requireIncomingFilters(connectorId).toggleChatAttachments(externalId, enabled);
        emitState();
        return getUiState();
      },
      refreshChats: async (connectorId) => {
        if (stopped) {
          return getUiState();
        }
        await requireIncomingFilters(connectorId).refreshChats();
        emitState();
        return getUiState();
      },
    },
    routes: {
      setEnabled: async (incomingId, outgoingId, enabled) => {
        if (stopped) {
          return getUiState();
        }
        const effectiveEnabled =
          outgoingId === "mnevie" && currentAuthorityMode === "desktop_primary" ? false : enabled;
        router.setRouteEnabled(incomingId, outgoingId, effectiveEnabled);
        savePersistedRoutes(
          routesFilePath,
          router.getRoutes().map((r) => ({
            incomingId: r.incomingId,
            outgoingId: r.outgoingId,
            enabled: r.enabled,
          })),
        );
        emitState();
        return getUiState();
      },
    },
    destinations: {
      listCatalog: listDestinationCatalog,
      addDestination,
    },
    brain: {
      getStatus: () => ({
        ...brainStatus,
        forcedUpdate: brainStatus.forcedUpdate ? { ...brainStatus.forcedUpdate } : null,
        emailQuota: brainStatus.emailQuota ? { ...brainStatus.emailQuota } : null,
      }),
      setPauseMode: async (mode: BrainPauseMode): Promise<AppUiState> => {
        if (stopped) {
          return getUiState();
        }
        savePersistedPauseState(pauseStateFilePath, mode, autoPausedIncomingIds);
        brainStatus = {
          ...brainStatus,
          pauseMode: mode,
          ...(mode !== "active" &&
          brainStatus.leaseState !== "confirmed_another_holder" &&
          brainStatus.leaseState !== "forced_update_required"
            ? { leaseState: "paused_by_user" as const }
            : {}),
        };
        await enqueueCapturePauseSync(brainStatus);
        emitState();
        await options.onPauseModeRequested?.(mode);
        return getUiState();
      },
      applyStatus: async (
        nextStatus: BrainRuntimeUiStatus,
        nextLifecycle?: VaultLifecycleUiState,
      ): Promise<AppUiState> => {
        if (stopped) {
          return getUiState();
        }
        if (nextLifecycle) {
          cachedVaultLifecycle = nextLifecycle;
        }
        savePersistedPauseState(pauseStateFilePath, nextStatus.pauseMode, autoPausedIncomingIds);
        const resolvedAuthority: BrainAuthorityMode =
          currentAuthorityMode === "desktop_primary" ||
          nextStatus.authorityMode === "desktop_primary" ||
          nextStatus.shadowParity?.authorityMode === "desktop_primary"
            ? "desktop_primary"
            : "cloud_legacy";
        if (resolvedAuthority === "desktop_primary" && currentAuthorityMode !== "desktop_primary") {
          currentAuthorityMode = "desktop_primary";
          savePersistedHostAuthorityMode(authorityStateFilePath, "desktop_primary");
        }
        const mergedShadowParity = nextStatus.shadowParity
          ? {
              ...nextStatus.shadowParity,
              ...(resolvedAuthority === "desktop_primary"
                ? {
                    authorityMode: "desktop_primary" as const,
                    shadowMode: false,
                    suppressesLiveCloudWriter: true,
                  }
                : {}),
            }
          : brainStatus.shadowParity
            ? {
                ...brainStatus.shadowParity,
                ...(resolvedAuthority === "desktop_primary"
                  ? {
                      authorityMode: "desktop_primary" as const,
                      shadowMode: false,
                      suppressesLiveCloudWriter: true,
                    }
                  : {}),
              }
            : undefined;
        brainStatus = {
          ...nextStatus,
          authorityMode: resolvedAuthority,
          legacyCloudUploadsPaused: resolvedAuthority === "desktop_primary",
          forcedUpdate: nextStatus.forcedUpdate ? { ...nextStatus.forcedUpdate } : null,
          emailQuota: nextStatus.emailQuota
            ? { ...nextStatus.emailQuota }
            : brainStatus.emailQuota
              ? { ...brainStatus.emailQuota }
              : null,
          ...(mergedShadowParity ? { shadowParity: mergedShadowParity } : {}),
        };
        await enqueueCapturePauseSync(brainStatus);
        emitState();
        return getUiState();
      },
    },
    checkForUpdates: async () => {
      if (stopped || updaterStatus.state === "downloaded") {
        return getUiState();
      }
      try {
        await adapters.updater.checkForUpdates();
        if (!stopped) {
          lastError = null;
          lastErrorSource = null;
        }
      } catch (err) {
        if (!stopped) {
          lastError = normalizeDesktopErrorCode(err);
          lastErrorSource = "updater:check";
          updaterStatus = {
            state: "error",
            errorCode: lastError,
            message: err instanceof Error ? err.message : "Update check failed.",
          };
          options.onTelemetryError?.({
            connectorId: "updater",
            action: "check_for_updates",
            errorCode: lastError,
          });
        }
      }
      emitState();
      return getUiState();
    },
    downloadAndInstallUpdate: async () => {
      if (stopped) {
        return getUiState();
      }
      try {
        await adapters.updater.downloadAndInstall?.();
        if (!stopped) {
          lastError = null;
          lastErrorSource = null;
        }
      } catch (err) {
        if (!stopped) {
          lastError = normalizeDesktopErrorCode(err);
          lastErrorSource = "updater:download";
          updaterStatus = {
            state: "error",
            errorCode: lastError,
            message: err instanceof Error ? err.message : "Update download failed.",
          };
          options.onTelemetryError?.({
            connectorId: "updater",
            action: "download_update",
            errorCode: lastError,
          });
        }
      }
      emitState();
      return getUiState();
    },
    quitAndInstallUpdate: async () => {
      if (stopped) {
        return;
      }
      try {
        await adapters.updater.quitAndInstall();
      } catch (err) {
        onUpdaterInstallErrorRef?.(err);
        throw err;
      }
    },
    dismissLastError: async () => {
      if (!stopped) {
        lastError = null;
        lastErrorSource = null;
        emitState();
      }
      return getUiState();
    },
    exportDiagnostics: async (scope: DesktopDiagnosticsScope = "all") => {
      const exportedAtIso = new Date().toISOString();
      const incoming: Record<string, SanitizedDiagnosticsSnapshot> = {};
      const outgoing: Record<string, SanitizedDiagnosticsSnapshot> = {};

      if (scope === "all") {
        for (const [id, instance] of incomingInstances.entries()) {
          if (typeof instance.exportDiagnostics === "function") {
            incoming[id] = await instance.exportDiagnostics();
          }
        }
        for (const [id, instance] of outgoingInstances.entries()) {
          if (typeof instance.exportDiagnostics === "function") {
            outgoing[id] = await instance.exportDiagnostics();
          }
        }
      } else if (scope.startsWith("incoming:")) {
        const id = scope.slice("incoming:".length);
        const instance = incomingInstances.get(id);
        if (!instance || typeof instance.exportDiagnostics !== "function") {
          throw new Error(`Diagnostics unavailable for incoming connector "${id}".`);
        }
        incoming[id] = await instance.exportDiagnostics();
      } else if (scope.startsWith("outgoing:")) {
        const id = scope.slice("outgoing:".length);
        const instance = outgoingInstances.get(id);
        if (!instance || typeof instance.exportDiagnostics !== "function") {
          throw new Error(`Diagnostics unavailable for outgoing connector "${id}".`);
        }
        outgoing[id] = await instance.exportDiagnostics();
      } else {
        throw new Error(`Unsupported diagnostics scope "${scope}".`);
      }

      const localBrain = outgoingInstances.get("local-brain") as
        | (OutgoingConnectorInstance & {
            getShadowParityStatus?: () => Pick<
              ShadowParityDiagnosticsView,
              | "shadowMode"
              | "shadowParityEnabled"
              | "authorityMode"
              | "liveCloudWriter"
              | "suppressesLiveCloudWriter"
            >;
          })
        | undefined;
      const localShadowStatus = localBrain?.getShadowParityStatus?.();
      const shadowParity: ShadowParityDiagnosticsView | undefined =
        localShadowStatus || brainStatus.shadowParity
          ? {
              shadowMode:
                localShadowStatus?.shadowMode ?? brainStatus.shadowParity?.shadowMode ?? true,
              shadowParityEnabled:
                localShadowStatus?.shadowParityEnabled ??
                brainStatus.shadowParity?.shadowParityEnabled ??
                true,
              authorityMode:
                currentAuthorityMode === "desktop_primary"
                  ? "desktop_primary"
                  : (localShadowStatus?.authorityMode ??
                    brainStatus.shadowParity?.authorityMode ??
                    "cloud_legacy"),
              liveCloudWriter: "outgoing-mnevie",
              suppressesLiveCloudWriter: currentAuthorityMode === "desktop_primary",
              ...(brainStatus.shadowParity?.localActionRuns !== undefined
                ? { localActionRuns: brainStatus.shadowParity.localActionRuns }
                : {}),
              ...(brainStatus.shadowParity?.localShadowMutations !== undefined
                ? { localShadowMutations: brainStatus.shadowParity.localShadowMutations }
                : {}),
              ...(brainStatus.shadowParity?.localMemoryExtractions !== undefined
                ? { localMemoryExtractions: brainStatus.shadowParity.localMemoryExtractions }
                : {}),
              ...(brainStatus.shadowParity?.telemetryEmittedCount !== undefined
                ? { telemetryEmittedCount: brainStatus.shadowParity.telemetryEmittedCount }
                : {}),
              ...(brainStatus.shadowParity?.lastShadowRunAtIso !== undefined
                ? { lastShadowRunAtIso: brainStatus.shadowParity.lastShadowRunAtIso }
                : {}),
            }
          : undefined;

      const snapshot: ExportDesktopDiagnosticsResult["snapshot"] = {
        appName,
        appVersion,
        platform: platformKind,
        exportedAtIso,
        incoming,
        outgoing,
        ...(shadowParity ? { shadowParity } : {}),
      };
      const safeScope = scope.replace(/[^a-zA-Z0-9_-]/g, "-") || "all";
      const fileName = `diagnostics-${safeScope}-${Date.now()}.json`;
      const filePath = path.join(hostPaths.diagnosticsDir, fileName);
      fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      return {
        scope,
        filePath,
        snapshot,
      };
    },
    vaultLifecycle: (() => {
      const clearMnevieCloudSession = async (): Promise<void> => {
        const mnevieOut = outgoingInstances.get("mnevie");
        if (mnevieOut) {
          await mnevieOut.invokeAction("sign_out").catch(() => {});
        }
      };

      const fallbackSignOutController = new SignOutLifecycleController({
        clearOAuthTokens: clearMnevieCloudSession,
        disconnectSessionBroker: async () => {
          fallbackLeaseMode = "unleased";
        },
        pauseBrain: async () => {
          fallbackVaultLocked = true;
        },
        lockVault: async () => {
          fallbackVaultLocked = true;
          fallbackSignedOutLocked = true;
          fallbackBindingManager.setLockState({ vaultLocked: true, signedOutLocked: true });
        },
        wipeLocalVaultAndDek: async () => {
          fallbackVaultLocked = true;
          fallbackSignedOutLocked = true;
          fallbackBindingManager.resetForLocalWipe({ lockAfterWipe: true });
        },
        deleteCloudAccount: async () => {
          if (!options.deleteCloudAccount) {
            throw Object.assign(
              new Error("Cloud account deletion endpoint is unavailable; cannot delete cloud account."),
              { code: "cloud_account_deletion_unavailable" },
            );
          }
          await options.deleteCloudAccount({ confirmationPhrase: "DELETE" });
        },
      });

      const runLifecycleAction = async <T = unknown>(
        fn: () => Promise<{ lifecycle: VaultLifecycleUiState; data?: T }>,
      ): Promise<VaultLifecycleActionResult<T>> => {
        try {
          const out = await fn();
          cachedVaultLifecycle = out.lifecycle;
          lastError = null;
          emitState();
          return { ok: true, state: getUiState(), ...(out.data !== undefined ? { data: out.data } : {}) };
        } catch (err) {
          const code = sanitizeErrorCode(err);
          return {
            ok: false,
            state: getUiState(),
            errorCode: code,
            errorMessage: err instanceof Error ? err.message : code,
          };
        }
      };

      return {
        evaluateSignIn: (input) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              return await options.vaultLifecycleBridge.evaluateSignIn(input);
            }
            const res = fallbackBindingManager.evaluateSignIn(input);
            if (res.status === "bound") {
              fallbackSignedOutLocked = false;
              fallbackVaultLocked = false;
            } else {
              fallbackVaultLocked = true;
            }
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        resolveCollision: (choice) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              return await options.vaultLifecycleBridge.resolveCollision(choice);
            }
            const res = await fallbackBindingManager.resolveCollision(choice);
            fallbackVaultLocked = res.record.vaultLocked;
            fallbackSignedOutLocked = res.record.signedOutLocked;
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        signOut: (input) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              const out = await options.vaultLifecycleBridge.signOut(input);
              await clearMnevieCloudSession();
              clearEmailForwardingSummary();
              return out;
            }
            await fallbackSignOutController.executeSignOut(input);
            clearEmailForwardingSummary();
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        deleteAccount: (input) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              const out = await options.vaultLifecycleBridge.deleteAccount(input);
              await clearMnevieCloudSession();
              clearEmailForwardingSummary();
              return out;
            }
            await fallbackSignOutController.executeAccountDeletion(input);
            clearEmailForwardingSummary();
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        evaluateDeviceSwitch: (input) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              return await options.vaultLifecycleBridge.evaluateDeviceSwitch(input);
            }
            const rec = fallbackBindingManager.getRecord();
            const st = fallbackDeviceSwitch.evaluate({
              leaseStatus: input.leaseStatus,
              localVaultId: rec.vaultId,
              localWriterGeneration: rec.writerGeneration,
              cloudActiveVaultId: input.cloudActiveVaultId,
              cloudWriterGeneration: input.cloudWriterGeneration,
              currentHolderDeviceLabel: input.currentHolderDeviceLabel,
              currentHolderLastActiveAtIso: input.currentHolderLastActiveAtIso,
              strandedOfflineEvidenceCount: input.strandedOfflineEvidenceCount,
            });
            if (st.readOnlyMode) {
              fallbackLeaseMode = "superseded_other";
            }
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        confirmDeviceSwitch: (confirmStrandedEvidenceWarning) =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              return await options.vaultLifecycleBridge.confirmDeviceSwitch(
                confirmStrandedEvidenceWarning,
              );
            }
            const rec = fallbackBindingManager.getRecord();
            const res = await fallbackDeviceSwitch.confirmSwitchToThisDevice({
              localVaultId: rec.vaultId,
              confirmStrandedEvidenceWarning,
            });
            fallbackBindingManager.setWriterGeneration(res.newWriterGeneration);
            fallbackLeaseMode = "active_self";
            fallbackVaultLocked = false;
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        acknowledgeReadOnlyMode: () =>
          runLifecycleAction(async () => {
            if (options.vaultLifecycleBridge) {
              return await options.vaultLifecycleBridge.acknowledgeReadOnlyMode();
            }
            fallbackDeviceSwitch.acknowledgeReadOnlyMode();
            return { lifecycle: buildFallbackVaultLifecycle() };
          }),
        exportBackup: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge) {
              throw new Error("Brain worker backup bridge is unavailable.");
            }
            return await options.vaultLifecycleBridge.exportBackup(input);
          }),
        inspectBackup: async (input) => {
          try {
            if (!options.vaultLifecycleBridge) {
              throw new Error("Brain worker backup bridge is unavailable.");
            }
            const data = await options.vaultLifecycleBridge.inspectBackup(input);
            return { ok: true, state: getUiState(), data };
          } catch (err) {
            const code = sanitizeErrorCode(err);
            return {
              ok: false,
              state: getUiState(),
              errorCode: code,
              errorMessage: err instanceof Error ? err.message : code,
            };
          }
        },
        restoreBackup: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge) {
              throw new Error("Brain worker backup bridge is unavailable.");
            }
            return await options.vaultLifecycleBridge.restoreBackup(input);
          }),
        exportOpenBundle: async (input) => {
          try {
            if (!options.vaultLifecycleBridge?.exportOpenBundle) {
              throw new Error("Open export bridge is unavailable.");
            }
            const out = await options.vaultLifecycleBridge.exportOpenBundle(input);
            cachedVaultLifecycle = out.lifecycle;
            emitState();
            return { ok: true, state: getUiState(), data: out.result };
          } catch (err) {
            const code = sanitizeErrorCode(err);
            return {
              ok: false,
              state: getUiState(),
              errorCode: code,
              errorMessage: err instanceof Error ? err.message : code,
            };
          }
        },
        pickOpenExportDir: async () =>
          options.vaultLifecycleBridge?.pickOpenExportDir
            ? await options.vaultLifecycleBridge.pickOpenExportDir()
            : null,
        listCloudBackups: async () => {
          try {
            if (!options.vaultLifecycleBridge?.listCloudBackups) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            const data = await options.vaultLifecycleBridge.listCloudBackups(
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
            return { ok: true, state: getUiState(), data };
          } catch (err) {
            const code = sanitizeErrorCode(err);
            return {
              ok: false,
              state: getUiState(),
              errorCode: code,
              errorMessage: err instanceof Error ? err.message : code,
            };
          }
        },
        runCloudBackup: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge?.runCloudBackup) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            return await options.vaultLifecycleBridge.runCloudBackup(
              input,
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
          }),
        rotateCloudBackupPassword: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge?.rotateCloudBackupPassword) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            return await options.vaultLifecycleBridge.rotateCloudBackupPassword(
              input,
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
          }),
        restoreCloudBackup: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge?.restoreCloudBackup) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            return await options.vaultLifecycleBridge.restoreCloudBackup(
              input,
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
          }),
        downloadCloudBackup: (input) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge?.downloadCloudBackup) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            return await options.vaultLifecycleBridge.downloadCloudBackup(
              input,
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
          }),
        deleteCloudBackup: (backupId) =>
          runLifecycleAction(async () => {
            if (!options.vaultLifecycleBridge?.deleteCloudBackup) {
              throw new Error("Managed cloud backup bridge is unavailable.");
            }
            const auth = await resolveCloudAuth();
            return await options.vaultLifecycleBridge.deleteCloudBackup(
              backupId,
              auth
                ? { dashboardBaseUrl: auth.authBaseUrl, authToken: auth.accessToken }
                : undefined,
            );
          }),
        configureCloudBackupSchedule: async (input) => {
          try {
            if (!options.vaultLifecycleBridge?.configureCloudBackupSchedule) {
              throw new Error("Managed cloud backup scheduler bridge is unavailable.");
            }
            const data = await options.vaultLifecycleBridge.configureCloudBackupSchedule(input);
            if (cachedVaultLifecycle) {
              cachedVaultLifecycle = {
                ...cachedVaultLifecycle,
                cloudBackupSchedule: data,
              };
              emitState();
            }
            return { ok: true, state: getUiState(), data };
          } catch (err) {
            const code = sanitizeErrorCode(err);
            return {
              ok: false,
              state: getUiState(),
              errorCode: code,
              errorMessage: err instanceof Error ? err.message : code,
            };
          }
        },
        pickCloudBackupDownloadPath: async (defaultFilename) =>
          options.vaultLifecycleBridge?.pickCloudBackupDownloadPath
            ? await options.vaultLifecycleBridge.pickCloudBackupDownloadPath(defaultFilename)
            : null,
        pickBackupSavePath: async () =>
          options.vaultLifecycleBridge?.pickBackupSavePath
            ? await options.vaultLifecycleBridge.pickBackupSavePath()
            : null,
        pickBackupOpenPath: async () =>
          options.vaultLifecycleBridge?.pickBackupOpenPath
            ? await options.vaultLifecycleBridge.pickBackupOpenPath()
            : null,
      };
    })(),
    emailForwarding: {
      getState: () => requestEmailForwardingApi("/api/connectors/email", { method: "GET" }),
      enable: async (input) => {
        if (input?.resendRetentionAccepted !== true) {
          return {
            ok: false,
            errorCode: "resend_retention_not_accepted",
            errorMessage:
              "You must accept the Resend 48-hour transient processing and 30-day retention disclosure before enabling email forwarding.",
          };
        }
        return await requestEmailForwardingApi("/api/connectors/email", {
          method: "POST",
          body: JSON.stringify({ resendRetentionAccepted: true }),
        });
      },
      rotate: () =>
        requestEmailForwardingApi("/api/connectors/email/rotate", {
          method: "POST",
        }),
      update: (input) =>
        requestEmailForwardingApi("/api/connectors/email", {
          method: "PATCH",
          body: JSON.stringify({
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.excludedSenders !== undefined
              ? { excludedSenders: input.excludedSenders }
              : {}),
          }),
        }),
    },
    getLocalMcpEndpoint,
    aiPermissions: {
      getState: async () => ({
        ok: true,
        data: await buildAiPermissionsState(),
      }),
      grantLocalApp: async (input) => {
        await aiPermissionsStore.grantLocalApp({
          clientId: input.clientId,
          appName: input.appName,
          capabilities: input.capabilities,
        });
        const existingMeta = await aiPermissionsStore.getLocalTokenMetadata(input.clientId);
        let issuedToken: IssuedLocalAppTokenView | null = null;
        if (!existingMeta || existingMeta.revokedAt !== null) {
          const issued = await aiPermissionsStore.issueLocalAppToken(input.clientId);
          issuedToken = {
            clientId: input.clientId,
            token: issued.token,
            tokenPrefix: issued.metadata.tokenPrefix,
            rotatedAt: issued.metadata.rotatedAt,
          };
        }
        await options.onLocalAppGrantsChanged?.(await aiPermissionsStore.listLocalApps());
        return {
          ok: true,
          data: await buildAiPermissionsState({ skipCloudFetch: true }),
          issuedToken,
        };
      },
      toggleLocalCapability: async (input) => {
        await aiPermissionsStore.toggleLocalCapability({
          clientId: input.clientId,
          appName: input.appName,
          capability: input.capability,
          enabled: input.enabled,
        });
        await options.onLocalAppGrantsChanged?.(await aiPermissionsStore.listLocalApps());
        return {
          ok: true,
          data: await buildAiPermissionsState({ skipCloudFetch: true }),
        };
      },
      rotateLocalAppToken: async (clientId) => {
        const issued = await aiPermissionsStore.issueLocalAppToken(clientId);
        return {
          ok: true,
          data: await buildAiPermissionsState({ skipCloudFetch: true }),
          issuedToken: {
            clientId,
            token: issued.token,
            tokenPrefix: issued.metadata.tokenPrefix,
            rotatedAt: issued.metadata.rotatedAt,
          },
        };
      },
      revokeLocalApp: async (clientId) => {
        await aiPermissionsStore.revokeLocalApp(clientId);
        await options.onLocalAppGrantsChanged?.(await aiPermissionsStore.listLocalApps());
        return {
          ok: true,
          data: await buildAiPermissionsState({ skipCloudFetch: true }),
        };
      },
      revokeCloudApp: async (clientId) => {
        const auth = await resolveCloudAuth();
        if (!auth) {
          return {
            ok: false,
            data: await buildAiPermissionsState({ skipCloudFetch: true }),
            errorCode: "not_signed_in",
            errorMessage:
              "Offline or signed out — Cloud AI app revocation requires an active Mnevie sign-in.",
          };
        }
        const base = auth.authBaseUrl.replace(/\/+$/, "");
        try {
          const res = await fetchImpl(
            `${base}/api/mobile/mcp/clients/${encodeURIComponent(clientId)}`,
            {
              method: "DELETE",
              headers: {
                Authorization: `Bearer ${auth.accessToken}`,
              },
            },
          );
          if (!res.ok && res.status !== 404) {
            const errJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            return {
              ok: false,
              data: await buildAiPermissionsState({ skipCloudFetch: true }),
              errorCode:
                typeof errJson?.["error"] === "string"
                  ? errJson["error"]
                  : `http_${res.status}`,
              errorMessage:
                typeof errJson?.["message"] === "string"
                  ? errJson["message"]
                  : `Failed to revoke Cloud AI app (${res.status})`,
            };
          }
          await aiPermissionsStore.removeCachedCloudApp(clientId);
          return {
            ok: true,
            data: await buildAiPermissionsState({ skipCloudFetch: false }),
          };
        } catch (err) {
          return {
            ok: false,
            data: await buildAiPermissionsState({ skipCloudFetch: true }),
            errorCode: "network_offline",
            errorMessage: err instanceof Error ? err.message : "Offline",
          };
        }
      },
    },
    externalAssistants: (() => {
      let cachedCloudAuth: { authBaseUrl: string; accessToken: string } | null = null;
      const manager = new ExternalAssistantManager({
        userDataDir: hostPaths.baseDir,
        getCloudAuth: () => ({
          organizerBaseUrl: cachedCloudAuth?.authBaseUrl ?? null,
          authToken: cachedCloudAuth?.accessToken ?? null,
          deviceId: "desktop-device-1",
          writerGeneration: 1,
        }),
      });
      return {
        getState: () => manager.getState(),
        discover: () => manager.discoverAndGetState(),
        setApproval: async (input) => {
          cachedCloudAuth = await resolveCloudAuth();
          return manager.setApproval(input);
        },
      };
    })(),
    brainMigration: {
      getState: () => brainMigrationController.getState(),
      startMigration: (input) => brainMigrationController.runMigration(input),
      abortMigration: (input) => brainMigrationController.abortMigration(input),
      purgeLegacyCloudData: (input) => brainMigrationController.purgeLegacyCloudData(input),
      refreshAvailability: () => brainMigrationController.refreshAvailability(),
    },
    memoryExplorer: (() => {
      const runMemoryExplorer = async <T>(
        fn: (bridge: MemoryExplorerHostBridge) => Promise<T>,
      ): Promise<MemoryExplorerActionResult<T>> => {
        if (!options.memoryExplorerBridge) {
          return {
            ok: false,
            errorCode: "memory_explorer_unavailable",
            errorMessage: "Brain worker Memory Explorer bridge is unavailable.",
          };
        }
        try {
          const data = await fn(options.memoryExplorerBridge);
          return { ok: true, data };
        } catch (err) {
          const rawCode =
            err &&
            typeof err === "object" &&
            "code" in err &&
            typeof (err as { code?: unknown }).code === "string"
              ? (err as { code: string }).code
              : sanitizeErrorCode(err);
          return {
            ok: false,
            errorCode: rawCode,
            errorMessage: err instanceof Error ? err.message : rawCode,
          };
        }
      };

      return {
        getAuthority: () => runMemoryExplorer((b) => b.getAuthority()),
        browse: (input) => runMemoryExplorer((b) => b.browse(input)),
        search: (input) => runMemoryExplorer((b) => b.search(input)),
        getProvenance: (input) => runMemoryExplorer((b) => b.getProvenance(input)),
        mutate: (input) => runMemoryExplorer((b) => b.mutate(input)),
      };
    })(),
    evalParticipation: {
      getState: async (): Promise<EvalParticipationActionResult> => {
        if (!options.evalParticipationBridge) {
          return {
            ok: false,
            errorCode: "eval_participation_unavailable",
            errorMessage: "Brain worker evaluation participation bridge is unavailable.",
          };
        }
        try {
          const data = await options.evalParticipationBridge.getState();
          return { ok: true, data };
        } catch (err) {
          const rawCode = sanitizeErrorCode(err);
          return {
            ok: false,
            errorCode: rawCode,
            errorMessage: err instanceof Error ? err.message : rawCode,
          };
        }
      },
      setEnabled: async (enabled: boolean): Promise<EvalParticipationActionResult> => {
        if (!options.evalParticipationBridge) {
          return {
            ok: false,
            errorCode: "eval_participation_unavailable",
            errorMessage: "Brain worker evaluation participation bridge is unavailable.",
          };
        }
        try {
          const res = await options.evalParticipationBridge.setEnabled(enabled);
          return {
            ok: res.ok,
            data: res.snapshot,
            ...(res.reason ? { reason: res.reason, errorCode: res.reason } : {}),
          };
        } catch (err) {
          const rawCode = sanitizeErrorCode(err);
          return {
            ok: false,
            errorCode: rawCode,
            errorMessage: err instanceof Error ? err.message : rawCode,
          };
        }
      },
    },
    ...(options.enableTestDispatch
      ? {
          dispatchTestEvents: (incomingId: string, events: readonly NormalizedIncomingEvent[]) => {
            if (!stopped) {
              router.dispatch(incomingId, events);
            }
          },
        }
      : {}),
    getCloudAuthContext: resolveCloudAuth,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (autoUpdateInitialTimer) {
        clearTimeout(autoUpdateInitialTimer);
        autoUpdateInitialTimer = null;
      }
      if (autoUpdateIntervalTimer) {
        clearInterval(autoUpdateIntervalTimer);
        autoUpdateIntervalTimer = null;
      }
      unsubUpdater();
      unsubRouter();
      for (const unsub of pluginUnsubscribers.splice(0)) {
        try {
          unsub();
        } catch (err) {
          options.onError?.(err);
        }
      }

      // Shutdown order (SPEC.md Gap 4):
      // 0. Stop Local MCP loopback server
      if (localMcpServer) {
        await localMcpServer.close().catch(() => {});
        localMcpServer = null;
      }

      // 1. Stop incoming plugins (bounded timeout, synchronous throw isolated)
      await Promise.allSettled(
        Array.from(incomingInstances.entries(), ([id, instance]) =>
          withBoundedTimeout(
            Promise.resolve().then(() => instance.stop()),
            shutdownTimeoutMs,
            () => {
              console.warn(`[${id}] incoming_stop_timeout`);
            },
          ),
        ),
      );

      // 2. Flush & stop ConnectorRouter
      try {
        await router.flushAndStop(shutdownTimeoutMs);
      } catch (err) {
        options.onError?.(err);
      }

      // 3. Stop outgoing plugins (bounded timeout, synchronous throw isolated)
      await Promise.allSettled(
        Array.from(outgoingInstances.entries(), ([id, instance]) =>
          withBoundedTimeout(
            Promise.resolve().then(() => instance.stop()),
            shutdownTimeoutMs,
            () => {
              console.warn(`[${id}] outgoing_stop_timeout`);
            },
          ),
        ),
      );

      // 4. Dispose shell (tray + single-instance lock release)
      shell?.dispose();
    },
  };
}
