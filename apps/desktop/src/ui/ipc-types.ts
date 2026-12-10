import type {
  ConnectorActionResult,
  ConnectorDirection,
  ConnectorPluginManifest,
  ConnectorSnapshot,
  IncomingFilterState,
  PlatformKind,
  RouteStatusView,
} from "@mnevie/connector-core/ui";
import type { SanitizedDiagnosticsSnapshot } from "@mnevie/connector-kit/diagnostics";
import type { UpdaterStatusEvent } from "@mnevie/connector-kit/platform";
export type BrainPauseMode = "active" | "paused_processing" | "paused_all";

export type BrokerConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "forced_update_required";

export type LeaseMachineState =
  | "accountless_local"
  | "online_lease_held"
  | "offline_lease_unverified"
  | "confirmed_another_holder"
  | "paused_by_user"
  | "forced_update_required";

export interface EmailDailyQuotaStatus {
  used: number;
  limit: number;
  warning: boolean;
  exceeded: boolean;
}

export interface ShadowParityDiagnosticsView {
  shadowMode: boolean;
  shadowParityEnabled: boolean;
  authorityMode: "cloud_legacy" | "desktop_primary";
  liveCloudWriter: "outgoing-mnevie";
  suppressesLiveCloudWriter: boolean;
  localActionRuns?: number;
  localShadowMutations?: number;
  localMemoryExtractions?: number;
  telemetryEmittedCount?: number;
  lastShadowRunAtIso?: string | null;
}

export interface BrainRuntimeUiStatus {
  connectionStatus: BrokerConnectionStatus;
  reconnectAttempt: number;
  leaseState: LeaseMachineState;
  holderDeviceLabel: string | null;
  pauseMode: BrainPauseMode;
  authorityMode?: "cloud_legacy" | "desktop_primary";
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
}

export type DesktopNavView =
  | { kind: "overview" }
  | { kind: "connector"; direction: ConnectorDirection; id: string }
  | { kind: "filters"; id: string }
  | { kind: "add-destination" }
  | { kind: "email-forwarding" }
  | { kind: "vault" }
  | { kind: "settings" }
  | { kind: "diagnostics" };

export interface EmailForwardingQuotaMeter {
  used: number;
  limit: number;
  remaining: number;
  warning: boolean;
  exceeded: boolean;
}

export interface EmailForwardingQuarantineSummary {
  id: string;
  senderEmail: string;
  reason: string;
  subjectPreview: string | null;
  dismissedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface EmailForwardingAddressView {
  id: string;
  forwardingAddress: string;
  status: "active" | "paused" | "disabled";
  excludedSenders: string[];
  dailyCap: number;
  processedCountToday: number;
  processedCountDate: string | null;
  resendRetentionAcceptedAt: string | null;
  lastEmailReceivedAt: string | null;
  rotatedAt: string | null;
}

export interface EmailForwardingUiState {
  signedIn: boolean;
  offline: boolean;
  enabled: boolean;
  paused: boolean;
  resendRetentionAcceptedAt: string | null;
  forwardingAddress: EmailForwardingAddressView | null;
  verifiedAccountEmail: string | null;
  excludedSenders: string[];
  dailyCap: number;
  quotaMeter: EmailForwardingQuotaMeter;
  quarantineCount: number;
  quarantineRecords: EmailForwardingQuarantineSummary[];
  error?: string | null;
}

export interface EmailForwardingEnableInput {
  resendRetentionAccepted: boolean;
}

export interface EmailForwardingUpdateInput {
  status?: "active" | "paused" | "disabled";
  excludedSenders?: string[];
}

export interface EmailForwardingActionResult {
  ok: boolean;
  data?: EmailForwardingUiState;
  errorCode?: string;
  errorMessage?: string;
}

export const DESKTOP_APP_CAPABILITIES = [
  "read_memories",
  "read_original_evidence",
  "contribute_memory",
  "read_organizer",
  "manage_organizer",
  "access_shared_spaces",
] as const;

export type DesktopAppCapability = (typeof DESKTOP_APP_CAPABILITIES)[number];

export interface LocalAiAppGrantView {
  clientId: string;
  appName: string;
  capabilities: DesktopAppCapability[];
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CloudAiAppView {
  id: string;
  name: string | null;
  scopes: string[];
}

export interface AiPermissionsUiState {
  localApps: LocalAiAppGrantView[];
  cloudApps: CloudAiAppView[];
  cloudOffline: boolean;
  signedIn: boolean;
  cloudUpdatedAtIso: string | null;
  cloudError?: string | null;
}

export interface AiPermissionsGrantLocalInput {
  clientId: string;
  appName: string;
  capabilities: DesktopAppCapability[];
}

export interface AiPermissionsToggleLocalInput {
  clientId: string;
  appName?: string;
  capability: DesktopAppCapability;
  enabled: boolean;
}

export interface AiPermissionsActionResult {
  ok: boolean;
  data: AiPermissionsUiState;
  errorCode?: string;
  errorMessage?: string;
}

export type VaultCollisionChoice =
  | "archive_and_create_new"
  | "merge_into_account"
  | "switch_to_cloud_device"
  | "cancel";

export interface VaultCollisionUiInfo {
  collisionKind: "accountless_with_existing_cloud_vault" | "bound_to_different_account";
  localVaultId: string;
  localBoundUserId: string | null;
  localBoundUserLabel: string | null;
  cloudActiveVaultId: string | null;
  signingInUserId: string;
  signingInUserLabel: string | null;
  allowedChoices: readonly VaultCollisionChoice[];
  message: string;
}

export interface DeviceSwitchUiInfo {
  required: boolean;
  reason: "none" | "confirmed_another_holder" | "cloud_authority_mismatch";
  readOnlyMode: boolean;
  currentHolderDeviceLabel: string | null;
  currentHolderVaultId: string | null;
  currentHolderLastActiveAtIso: string | null;
  cloudWriterGeneration: number;
  localWriterGeneration: number;
  strandedOfflineEvidenceCount: number;
  readOnlyExportAvailable: boolean;
  warningMessage: string | null;
}

export interface VaultLifecycleUiState {
  vaultId: string;
  boundUserId: string | null;
  boundUserLabel: string | null;
  hasVaultDek: boolean;
  hasInboxKeypair: boolean;
  vaultLocked: boolean;
  leaseMode: "unleased" | "active_self" | "superseded_other";
  writerGeneration: number;
  lastOrganizerEventSeq: number;
  committedEvidenceCount: number;
  archivedProfilesCount: number;
  pendingMergeUpload: boolean;
  signedOutLocked: boolean;
  pendingCollision: VaultCollisionUiInfo | null;
  deviceSwitch: DeviceSwitchUiInfo;
  lastBackupAtIso: string | null;
  lastBackupPath: string | null;
}

export interface VaultSignInEvaluateInput {
  userId: string;
  userLabel?: string;
  cloudActiveVaultId: string | null;
  cloudWriterGeneration?: number;
}

export interface VaultSignOutInput {
  localVaultDisposition: "lock_and_keep" | "wipe_local_copy";
  confirmWipeLocalCopy?: boolean;
}

export interface VaultAccountDeletionInput {
  confirmAccountDeletion: boolean;
  confirmationPhrase: string;
}

export interface VaultDeviceSwitchEvaluateInput {
  leaseStatus: "unleased" | "active_self" | "superseded_other";
  cloudActiveVaultId: string | null;
  cloudWriterGeneration: number;
  currentHolderDeviceLabel?: string | null;
  currentHolderLastActiveAtIso?: string | null;
  strandedOfflineEvidenceCount: number;
}

export interface VaultBackupExportInput {
  destPath: string;
  password: string;
}

export interface VaultBackupInspectInput {
  archivePath: string;
  password: string;
}

export interface VaultBackupRestoreInput {
  archivePath: string;
  password: string;
  confirmPointInTimeOverwrite: boolean;
}

export interface VaultBackupInspectionView {
  archivePath: string;
  vaultId: string;
  schemaVersion: number;
  archiveFormatVersion: number;
  evidenceCount: number;
  includesInboxPrivateKey: boolean;
  hasInboxPrivateKeyPem: boolean;
  hasInboxPublicKeyPem: boolean;
  lastOrganizerEventSeq: number;
  createdAt: string;
  pointInTimeWarning: string;
}

export interface VaultLifecycleActionResult<T = unknown> {
  ok: boolean;
  state: AppUiState;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
}

export type BrainMigrationStatusKind =
  | "not_started"
  | "paused"
  | "exported"
  | "restoring"
  | "activated"
  | "aborted"
  | "failed";

export type BrainLegacyDataStateKind = "retained" | "purge_in_progress" | "purged";

export type BrainMigrationStepKind =
  | "idle"
  | "pausing"
  | "exporting"
  | "restoring"
  | "activating"
  | "aborting"
  | "purging";

export interface LegacyMigrationCountsView {
  evidence: number;
  conversationBuffers: number;
  episodes: number;
  facts: number;
  preferences: number;
  routines: number;
  people: number;
  relationships: number;
  summaries: number;
  tombstones: number;
  ignoredContexts: number;
}

export interface BrainMigrationStatusView {
  migrationId: string | null;
  status: BrainMigrationStatusKind;
  brainAuthorityMode: "cloud_legacy" | "desktop_primary";
  legacyDataState: BrainLegacyDataStateKind;
  targetDeviceId: string | null;
  targetVaultId: string | null;
  snapshotSha256: string | null;
  snapshotCounts: LegacyMigrationCountsView | null;
  verifiedCounts: LegacyMigrationCountsView | null;
  exportWatermarkAt: string | null;
  pausedAt: string | null;
  exportedAt: string | null;
  verifiedAt: string | null;
  activatedAt: string | null;
  abortedAt: string | null;
  legacyPurgedAt: string | null;
  lastErrorCode: string | null;
}

export interface BrainAvailabilitySummaryView {
  userId: string;
  timeZone: string;
  activeHoursWindow: {
    startHourLocal: number;
    endHourLocal: number;
  };
  windowDays: number;
  activeHourSamples: number;
  activeHourOnlineSamples: number;
  activeHourOnlinePercent: number | null;
  totalSamples: number;
  totalOnlineSamples: number;
  missedRemoteMemoryRequests: number;
  missedByReason: {
    desktop_offline: number;
    remote_gateway_pending: number;
    desktop_timeout: number;
  };
  desktopOnlineNow: boolean;
  lastConnectedAt: string | null;
  brainAuthorityMode: "cloud_legacy" | "desktop_primary";
}

export interface BrainMigrationUiState {
  signedIn: boolean;
  offline: boolean;
  inProgress: boolean;
  currentStep: BrainMigrationStepKind;
  migration: BrainMigrationStatusView | null;
  availability: BrainAvailabilitySummaryView | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
}

export interface BrainLegacyDataPurgeInput {
  confirmDeleteLegacyCloudData: boolean;
  confirmationPhrase: string;
}

export interface BrainMigrationActionResult<T = unknown> {
  ok: boolean;
  data: BrainMigrationUiState;
  payload?: T;
  errorCode?: string;
  errorMessage?: string;
}

export interface DestinationCatalogItem {
  id: string;
  package: string;
  displayName: string;
  subtitle: string;
  platforms: readonly PlatformKind[];
  available: boolean;
  unavailableReason: string | null;
  configSchema: Record<string, unknown>;
  defaultConfig: Record<string, unknown>;
  currentConfig: Record<string, unknown>;
}

export interface AddDestinationInput {
  id: string;
  config?: Record<string, unknown>;
}

export interface AddDestinationResult {
  ok: boolean;
  state: AppUiState;
  errorCode?: string;
  errorMessage?: string;
}

export type DesktopDiagnosticsScope = string;

export interface ConnectorSlotState {
  manifest: ConnectorPluginManifest;
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
  snapshot: ConnectorSnapshot | null;
  filterState?: IncomingFilterState | null;
}

export interface AppUiState {
  appName: string;
  appVersion: string;
  platform: PlatformKind;
  updaterStatus: UpdaterStatusEvent;
  incoming: readonly ConnectorSlotState[];
  outgoing: readonly ConnectorSlotState[];
  routes: readonly RouteStatusView[];
  lastError: string | null;
  brainStatus?: BrainRuntimeUiStatus;
  vaultLifecycle?: VaultLifecycleUiState;
}

export interface ExportDesktopDiagnosticsResult {
  scope: DesktopDiagnosticsScope;
  filePath: string;
  snapshot: {
    appName: string;
    appVersion: string;
    platform: PlatformKind;
    exportedAtIso: string;
    incoming: Record<string, SanitizedDiagnosticsSnapshot>;
    outgoing: Record<string, SanitizedDiagnosticsSnapshot>;
    shadowParity?: ShadowParityDiagnosticsView;
  };
}

export interface MessagingConnectorBridge {
  getState(): Promise<AppUiState>;
  onStateChanged(listener: (state: AppUiState) => void): () => void;
  onNavigateView(listener: (view: DesktopNavView) => void): () => void;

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

  destinations?: {
    listCatalog(): Promise<readonly DestinationCatalogItem[]>;
    addDestination(input: AddDestinationInput): Promise<AddDestinationResult>;
  };

  brain?: {
    setPauseMode(mode: BrainPauseMode): Promise<AppUiState>;
  };

  vault?: {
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
    pickBackupSavePath(): Promise<string | null>;
    pickBackupOpenPath(): Promise<string | null>;
  };

  emailForwarding?: {
    getState(): Promise<EmailForwardingActionResult>;
    enable(input: EmailForwardingEnableInput): Promise<EmailForwardingActionResult>;
    rotate(): Promise<EmailForwardingActionResult>;
    update(input: EmailForwardingUpdateInput): Promise<EmailForwardingActionResult>;
  };

  aiPermissions?: {
    getState(): Promise<AiPermissionsActionResult>;
    grantLocalApp(input: AiPermissionsGrantLocalInput): Promise<AiPermissionsActionResult>;
    toggleLocalCapability(input: AiPermissionsToggleLocalInput): Promise<AiPermissionsActionResult>;
    revokeLocalApp(clientId: string): Promise<AiPermissionsActionResult>;
    revokeCloudApp(clientId: string): Promise<AiPermissionsActionResult>;
  };

  brainMigration?: {
    getState(): Promise<BrainMigrationActionResult>;
    startMigration(input?: { resumeIfPaused?: boolean }): Promise<BrainMigrationActionResult>;
    abortMigration(input?: { reason?: string }): Promise<BrainMigrationActionResult>;
    purgeLegacyCloudData(input: BrainLegacyDataPurgeInput): Promise<BrainMigrationActionResult>;
    refreshAvailability(): Promise<BrainMigrationActionResult>;
  };

  checkForUpdates(): Promise<AppUiState>;
  downloadAndInstallUpdate(): Promise<AppUiState>;
  quitAndInstallUpdate(): Promise<void>;
  exportDiagnostics(scope: DesktopDiagnosticsScope): Promise<ExportDesktopDiagnosticsResult>;
}
