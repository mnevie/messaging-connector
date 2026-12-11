import { contextBridge, ipcRenderer } from "electron";
import type {
  ConnectorActionResult,
  ConnectorDirection,
} from "@mnevie/connector-core/ui";
import type {
  AddDestinationInput,
  AddDestinationResult,
  AiPermissionsActionResult,
  AiPermissionsGrantLocalInput,
  AiPermissionsToggleLocalInput,
  AppUiState,
  BrainLegacyDataPurgeInput,
  BrainMigrationActionResult,
  BrainPauseMode,
  DesktopDiagnosticsScope,
  DesktopNavView,
  DestinationCatalogItem,
  EmailForwardingActionResult,
  EmailForwardingEnableInput,
  EmailForwardingUpdateInput,
  EvalParticipationActionResult,
  ExportDesktopDiagnosticsResult,
  ExternalAssistantsUiState,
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
  MessagingConnectorBridge,
  VaultAccountDeletionInput,
  VaultBackupExportInput,
  VaultBackupInspectInput,
  VaultBackupInspectionView,
  VaultBackupRestoreInput,
  VaultCollisionChoice,
  VaultDeviceSwitchEvaluateInput,
  VaultLifecycleActionResult,
  VaultOpenExportInput,
  VaultOpenExportResultView,
  VaultSignInEvaluateInput,
  VaultSignOutInput,
  WorkspaceState,
  WorkspaceTab,
  CloudBackupDownloadInput,
  CloudBackupListResultView,
  CloudBackupRestoreInput,
  CloudBackupRotatePasswordInput,
  CloudBackupRunInput,
  CloudBackupScheduleInput,
  CloudBackupScheduleView,
} from "./ipc-types.js";

const bridge: MessagingConnectorBridge = {
  getState: () => ipcRenderer.invoke("mc:get-state") as Promise<AppUiState>,
  onStateChanged: (listener) => {
    const wrapped = (_event: unknown, state: AppUiState) => listener(state);
    ipcRenderer.on("mc:state", wrapped);
    return () => ipcRenderer.off("mc:state", wrapped);
  },
  onNavigateView: (listener) => {
    const wrapped = (_event: unknown, view: DesktopNavView) => listener(view);
    ipcRenderer.on("mc:navigate-view", wrapped);
    return () => ipcRenderer.off("mc:navigate-view", wrapped);
  },

  invokeAction: (
    direction: ConnectorDirection,
    connectorId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ) =>
    ipcRenderer.invoke(
      "mc:invoke-action",
      direction,
      connectorId,
      actionId,
      payload,
    ) as Promise<ConnectorActionResult>,

  filters: {
    setMode: (connectorId, mode) =>
      ipcRenderer.invoke("mc:filters:set-mode", connectorId, mode) as Promise<AppUiState>,
    toggleExcluded: (connectorId, externalId, excluded) =>
      ipcRenderer.invoke(
        "mc:filters:toggle-excluded",
        connectorId,
        externalId,
        excluded,
      ) as Promise<AppUiState>,
    toggleAttachments: (connectorId, externalId, enabled) =>
      ipcRenderer.invoke(
        "mc:filters:toggle-attachments",
        connectorId,
        externalId,
        enabled,
      ) as Promise<AppUiState>,
    refreshChats: (connectorId) =>
      ipcRenderer.invoke("mc:filters:refresh-chats", connectorId) as Promise<AppUiState>,
  },

  routes: {
    setEnabled: (incomingId, outgoingId, enabled) =>
      ipcRenderer.invoke(
        "mc:routes:set-enabled",
        incomingId,
        outgoingId,
        enabled,
      ) as Promise<AppUiState>,
  },

  destinations: {
    listCatalog: () =>
      ipcRenderer.invoke("mc:destinations:list-catalog") as Promise<
        readonly DestinationCatalogItem[]
      >,
    addDestination: (input: AddDestinationInput) =>
      ipcRenderer.invoke("mc:destinations:add", input) as Promise<AddDestinationResult>,
  },

  brain: {
    setPauseMode: (mode: BrainPauseMode) =>
      ipcRenderer.invoke("mc:brain:set-pause-mode", mode) as Promise<AppUiState>,
  },

  vault: {
    evaluateSignIn: (input: VaultSignInEvaluateInput) =>
      ipcRenderer.invoke("mc:vault:evaluate-sign-in", input) as Promise<VaultLifecycleActionResult>,
    resolveCollision: (choice: VaultCollisionChoice) =>
      ipcRenderer.invoke("mc:vault:resolve-collision", choice) as Promise<VaultLifecycleActionResult>,
    signOut: (input: VaultSignOutInput) =>
      ipcRenderer.invoke("mc:vault:sign-out", input) as Promise<VaultLifecycleActionResult>,
    deleteAccount: (input: VaultAccountDeletionInput) =>
      ipcRenderer.invoke("mc:vault:delete-account", input) as Promise<VaultLifecycleActionResult>,
    evaluateDeviceSwitch: (input: VaultDeviceSwitchEvaluateInput) =>
      ipcRenderer.invoke("mc:vault:evaluate-device-switch", input) as Promise<VaultLifecycleActionResult>,
    confirmDeviceSwitch: (confirmStrandedEvidenceWarning: boolean) =>
      ipcRenderer.invoke(
        "mc:vault:confirm-device-switch",
        confirmStrandedEvidenceWarning,
      ) as Promise<VaultLifecycleActionResult>,
    acknowledgeReadOnlyMode: () =>
      ipcRenderer.invoke("mc:vault:acknowledge-read-only") as Promise<VaultLifecycleActionResult>,
    exportBackup: (input: VaultBackupExportInput) =>
      ipcRenderer.invoke("mc:vault:export-backup", input) as Promise<VaultLifecycleActionResult>,
    inspectBackup: (input: VaultBackupInspectInput) =>
      ipcRenderer.invoke(
        "mc:vault:inspect-backup",
        input,
      ) as Promise<VaultLifecycleActionResult<VaultBackupInspectionView>>,
    restoreBackup: (input: VaultBackupRestoreInput) =>
      ipcRenderer.invoke("mc:vault:restore-backup", input) as Promise<VaultLifecycleActionResult>,
    pickBackupSavePath: () =>
      ipcRenderer.invoke("mc:vault:pick-backup-save-path") as Promise<string | null>,
    pickBackupOpenPath: () =>
      ipcRenderer.invoke("mc:vault:pick-backup-open-path") as Promise<string | null>,
    exportOpenBundle: (input: VaultOpenExportInput) =>
      ipcRenderer.invoke(
        "mc:vault:export-open-bundle",
        input,
      ) as Promise<VaultLifecycleActionResult<VaultOpenExportResultView>>,
    pickOpenExportDir: () =>
      ipcRenderer.invoke("mc:vault:pick-open-export-dir") as Promise<string | null>,
    listCloudBackups: () =>
      ipcRenderer.invoke(
        "mc:vault:list-cloud-backups",
      ) as Promise<VaultLifecycleActionResult<CloudBackupListResultView>>,
    runCloudBackup: (input: CloudBackupRunInput) =>
      ipcRenderer.invoke("mc:vault:run-cloud-backup", input) as Promise<VaultLifecycleActionResult>,
    rotateCloudBackupPassword: (input: CloudBackupRotatePasswordInput) =>
      ipcRenderer.invoke(
        "mc:vault:rotate-cloud-backup-password",
        input,
      ) as Promise<VaultLifecycleActionResult>,
    restoreCloudBackup: (input: CloudBackupRestoreInput) =>
      ipcRenderer.invoke(
        "mc:vault:restore-cloud-backup",
        input,
      ) as Promise<VaultLifecycleActionResult>,
    downloadCloudBackup: (input: CloudBackupDownloadInput) =>
      ipcRenderer.invoke(
        "mc:vault:download-cloud-backup",
        input,
      ) as Promise<VaultLifecycleActionResult>,
    deleteCloudBackup: (backupId: string) =>
      ipcRenderer.invoke("mc:vault:delete-cloud-backup", backupId) as Promise<VaultLifecycleActionResult>,
    configureCloudBackupSchedule: (input: CloudBackupScheduleInput) =>
      ipcRenderer.invoke(
        "mc:vault:configure-cloud-backup-schedule",
        input,
      ) as Promise<VaultLifecycleActionResult<CloudBackupScheduleView>>,
    pickCloudBackupDownloadPath: (defaultFilename?: string) =>
      ipcRenderer.invoke("mc:vault:pick-cloud-backup-download-path", defaultFilename) as Promise<
        string | null
      >,
  },

  emailForwarding: {
    getState: () =>
      ipcRenderer.invoke("mc:email-forwarding:get-state") as Promise<EmailForwardingActionResult>,
    enable: (input: EmailForwardingEnableInput) =>
      ipcRenderer.invoke(
        "mc:email-forwarding:enable",
        input,
      ) as Promise<EmailForwardingActionResult>,
    rotate: () =>
      ipcRenderer.invoke("mc:email-forwarding:rotate") as Promise<EmailForwardingActionResult>,
    update: (input: EmailForwardingUpdateInput) =>
      ipcRenderer.invoke(
        "mc:email-forwarding:update",
        input,
      ) as Promise<EmailForwardingActionResult>,
  },

  aiPermissions: {
    getState: () =>
      ipcRenderer.invoke("mc:ai-permissions:get-state") as Promise<AiPermissionsActionResult>,
    grantLocalApp: (input: AiPermissionsGrantLocalInput) =>
      ipcRenderer.invoke(
        "mc:ai-permissions:grant-local",
        input,
      ) as Promise<AiPermissionsActionResult>,
    toggleLocalCapability: (input: AiPermissionsToggleLocalInput) =>
      ipcRenderer.invoke(
        "mc:ai-permissions:toggle-local",
        input,
      ) as Promise<AiPermissionsActionResult>,
    rotateLocalAppToken: (clientId: string) =>
      ipcRenderer.invoke(
        "mc:ai-permissions:rotate-local-token",
        clientId,
      ) as Promise<AiPermissionsActionResult>,
    revokeLocalApp: (clientId: string) =>
      ipcRenderer.invoke(
        "mc:ai-permissions:revoke-local",
        clientId,
      ) as Promise<AiPermissionsActionResult>,
    revokeCloudApp: (clientId: string) =>
      ipcRenderer.invoke(
        "mc:ai-permissions:revoke-cloud",
        clientId,
      ) as Promise<AiPermissionsActionResult>,
  },

  brainMigration: {
    getState: () =>
      ipcRenderer.invoke("mc:brain-migration:get-state") as Promise<BrainMigrationActionResult>,
    startMigration: (input?: { resumeIfPaused?: boolean }) =>
      ipcRenderer.invoke(
        "mc:brain-migration:start",
        input,
      ) as Promise<BrainMigrationActionResult>,
    abortMigration: (input?: { reason?: string }) =>
      ipcRenderer.invoke(
        "mc:brain-migration:abort",
        input,
      ) as Promise<BrainMigrationActionResult>,
    purgeLegacyCloudData: (input: BrainLegacyDataPurgeInput) =>
      ipcRenderer.invoke(
        "mc:brain-migration:purge-legacy",
        input,
      ) as Promise<BrainMigrationActionResult>,
    refreshAvailability: () =>
      ipcRenderer.invoke(
        "mc:brain-migration:refresh-availability",
      ) as Promise<BrainMigrationActionResult>,
  },

  memoryExplorer: {
    getAuthority: () =>
      ipcRenderer.invoke("mc:memory-explorer:get-authority") as Promise<
        MemoryExplorerActionResult<MemoryExplorerWriteAuthority>
      >,
    browse: (input: MemoryExplorerBrowseInput) =>
      ipcRenderer.invoke("mc:memory-explorer:browse", input) as Promise<
        MemoryExplorerActionResult<MemoryExplorerBrowseResult>
      >,
    search: (input: MemoryExplorerSearchInput) =>
      ipcRenderer.invoke("mc:memory-explorer:search", input) as Promise<
        MemoryExplorerActionResult<MemoryExplorerSearchResult>
      >,
    getProvenance: (input: MemoryExplorerProvenanceInput) =>
      ipcRenderer.invoke("mc:memory-explorer:get-provenance", input) as Promise<
        MemoryExplorerActionResult<MemoryExplorerProvenanceResult>
      >,
    mutate: (input: MemoryExplorerMutateInput) =>
      ipcRenderer.invoke("mc:memory-explorer:mutate", input) as Promise<
        MemoryExplorerActionResult<MemoryExplorerMutateResult>
      >,
  },

  evalParticipation: {
    getState: () =>
      ipcRenderer.invoke(
        "mc:eval-participation:get-state",
      ) as Promise<EvalParticipationActionResult>,
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke(
        "mc:eval-participation:set-enabled",
        enabled,
      ) as Promise<EvalParticipationActionResult>,
  },

  checkForUpdates: () =>
    ipcRenderer.invoke("mc:app:check-updates") as Promise<AppUiState>,
  downloadAndInstallUpdate: () =>
    ipcRenderer.invoke("mc:app:download-update") as Promise<AppUiState>,
  quitAndInstallUpdate: () =>
    ipcRenderer.invoke("mc:app:quit-install-update") as Promise<void>,
  dismissLastError: () =>
    ipcRenderer.invoke("mc:app:dismiss-error") as Promise<AppUiState>,
  exportDiagnostics: (scope: DesktopDiagnosticsScope) =>
    ipcRenderer.invoke(
      "mc:app:export-diagnostics",
      scope,
    ) as Promise<ExportDesktopDiagnosticsResult>,

  workspace: {
    getState: () =>
      ipcRenderer.invoke("mc:workspace:get-state") as Promise<WorkspaceState>,
    onStateChanged: (listener) => {
      const wrapped = (_event: unknown, state: WorkspaceState) => listener(state);
      ipcRenderer.on("mc:workspace:state", wrapped);
      return () => ipcRenderer.off("mc:workspace:state", wrapped);
    },
    setActiveTab: (tab: WorkspaceTab) =>
      ipcRenderer.invoke("mc:workspace:set-active-tab", tab) as Promise<WorkspaceState>,
    reloadOrganizer: () =>
      ipcRenderer.invoke("mc:workspace:reload-organizer") as Promise<void>,
    openOrganizerExternal: () =>
      ipcRenderer.invoke("mc:workspace:open-organizer-external") as Promise<void>,
  },

  externalAssistants: {
    getState: () =>
      ipcRenderer.invoke(
        "mc:external-assistants:get-state",
      ) as Promise<ExternalAssistantsUiState>,
    discover: () =>
      ipcRenderer.invoke(
        "mc:external-assistants:discover",
      ) as Promise<ExternalAssistantsUiState>,
    setApproval: (input) =>
      ipcRenderer.invoke(
        "mc:external-assistants:set-approval",
        input,
      ) as Promise<ExternalAssistantsUiState>,
  },
};

contextBridge.exposeInMainWorld("messagingConnector", bridge);
