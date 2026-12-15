import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConnectorDirection, ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { BrowserWindow, WebContentsView, ipcMain, session as electronSession, shell } from "electron";
import type { DesktopHostServiceHandle } from "../runtime/desktop-host-service.js";
import {
  DESKTOP_APP_CAPABILITIES,
  type BrainPauseMode,
  type DesktopAppCapability,
  type DesktopNavView,
  type MemoryExplorerBrowseFilters,
  type MemoryExplorerBrowseInput,
  type MemoryExplorerEditPatch,
  type MemoryExplorerEditableTargetKind,
  type MemoryExplorerKnowledgeKind,
  type MemoryExplorerKnowledgeStatus,
  type MemoryExplorerLinkMemoryKind,
  type MemoryExplorerLinkRole,
  type MemoryExplorerMutateInput,
  type MemoryExplorerOrganizerItemType,
  type MemoryExplorerProvenanceInput,
  type MemoryExplorerScope,
  type MemoryExplorerSearchInput,
  type VaultCollisionChoice,
  type WorkspaceState,
  type WorkspaceTab,
} from "./ipc-types.js";

export const CONTROL_WINDOW_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
} as const;

export const WORKSPACE_TOPBAR_HEIGHT_PX = 44;
export const DEFAULT_ORGANIZER_BASE_URL = "https://mnevie.com";

export const ORGANIZER_VIEW_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
  partition: "persist:mnevie-organizer",
} as const;

export const ORGANIZER_PARTITION_PREFIX = "persist:mnevie-organizer-";

/**
 * Returns the strictly profile-isolated Electron session partition name:
 * `persist:mnevie-organizer-<profileId>` (ADR 008 MNE-873).
 */
export function getOrganizerPartitionForProfile(profileId: string): string {
  const safe = profileId.trim();
  if (!safe || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(safe)) {
    throw new TypeError(
      `Invalid profileId for Organizer partition: "${profileId}".`,
    );
  }
  return `${ORGANIZER_PARTITION_PREFIX}${safe}`;
}

export function buildOrganizerWebPreferencesForProfile(
  profileId: string,
  preloadPath?: string,
): {
  contextIsolation: true;
  nodeIntegration: false;
  sandbox: true;
  webviewTag: false;
  allowRunningInsecureContent: false;
  partition: string;
  preload?: string;
} {
  return {
    ...ORGANIZER_VIEW_WEB_PREFERENCES,
    partition: getOrganizerPartitionForProfile(profileId),
    ...(preloadPath ? { preload: preloadPath } : {}),
  };
}

export interface OrganizerSubjectVerificationResult {
  matches: boolean;
  observedSubject: string | null;
  reason?: string;
}

export interface PerProfileOrganizerPartitionManagerOptions {
  destroyCurrentView: () => void;
  clearPartitionStorage?: (partition: string) => Promise<void> | void;
  verifyCloudSubject?: (params: {
    profileId: string;
    partition: string;
    expectedBoundUserId: string;
  }) => Promise<OrganizerSubjectVerificationResult> | OrganizerSubjectVerificationResult;
}

/**
 * Coordinates per-profile Organizer `WebContentsView` isolation (ADR 008, MNE-873):
 * - Isolates cookies/storage under `persist:mnevie-organizer-<profileId>`.
 * - Destroys the active `WebContentsView` immediately on profile lock or switch.
 * - Verifies signed-in cloud subject before displaying the view again.
 * - Clears partition storage immediately on unlink, subject mismatch, or deletion.
 */
export class PerProfileOrganizerPartitionManager {
  private readonly destroyCurrentView: () => void;
  private readonly clearPartitionStorage: (partition: string) => Promise<void> | void;
  private readonly verifyCloudSubject?: PerProfileOrganizerPartitionManagerOptions["verifyCloudSubject"];

  private activeProfileId: string | null = null;
  private activeBoundUserId: string | null = null;
  private subjectVerifiedForProfileId: string | null = null;

  constructor(options: PerProfileOrganizerPartitionManagerOptions) {
    this.destroyCurrentView = options.destroyCurrentView;
    this.clearPartitionStorage =
      options.clearPartitionStorage ??
      (async (partition: string) => {
        if (typeof electronSession?.fromPartition === "function") {
          const ses = electronSession.fromPartition(partition);
          await ses.clearStorageData();
          await ses.clearCache();
        }
      });
    this.verifyCloudSubject = options.verifyCloudSubject;
  }

  getActiveProfileId(): string | null {
    return this.activeProfileId;
  }

  getActiveBoundUserId(): string | null {
    return this.activeBoundUserId;
  }

  getActivePartition(): string | null {
    return this.activeProfileId ? getOrganizerPartitionForProfile(this.activeProfileId) : null;
  }

  isSubjectVerifiedForActiveProfile(): boolean {
    return (
      this.activeProfileId !== null && this.subjectVerifiedForProfileId === this.activeProfileId
    );
  }

  /**
   * Immediately destroys any mounted Organizer WebContentsView when a profile
   * locks or switches so the previous member's DOM/cookies never linger.
   */
  onProfileLockedOrSwitched(): void {
    this.subjectVerifiedForProfileId = null;
    this.activeProfileId = null;
    this.activeBoundUserId = null;
    this.destroyCurrentView();
  }

  setActiveProfile(profileId: string, boundUserId: string | null): string {
    const partition = getOrganizerPartitionForProfile(profileId);
    if (this.activeProfileId && this.activeProfileId !== profileId) {
      this.destroyCurrentView();
    }
    this.activeProfileId = profileId;
    this.activeBoundUserId = boundUserId?.trim() || null;
    this.subjectVerifiedForProfileId = null;
    return partition;
  }

  /**
   * Verifies that the Organizer partition's signed-in cloud subject matches the
   * profile's bound canonical user before allowing the view to become visible.
   * On mismatch, immediately clears the partition storage and destroys the view!
   */
  async verifyBeforeShowing(profileId: string, expectedBoundUserId: string | null): Promise<{
    allowed: boolean;
    partition: string;
    clearedOnMismatch: boolean;
    reason?: string;
  }> {
    const partition = getOrganizerPartitionForProfile(profileId);
    const normalizedExpected = expectedBoundUserId?.trim() || null;
    if (!normalizedExpected || !this.verifyCloudSubject) {
      this.subjectVerifiedForProfileId = profileId;
      return { allowed: true, partition, clearedOnMismatch: false };
    }

    const res = await this.verifyCloudSubject({
      profileId,
      partition,
      expectedBoundUserId: normalizedExpected,
    });
    if (!res.matches) {
      this.subjectVerifiedForProfileId = null;
      this.destroyCurrentView();
      await this.clearPartitionStorage(partition);
      return {
        allowed: false,
        partition,
        clearedOnMismatch: true,
        reason:
          res.reason ??
          "Signed-in cloud Organizer account does not match this profile; partition storage cleared.",
      };
    }

    this.subjectVerifiedForProfileId = profileId;
    return { allowed: true, partition, clearedOnMismatch: false };
  }

  /**
   * Clears all storage & cache in `persist:mnevie-organizer-<profileId>` on
   * profile unlink, subject mismatch, or profile deletion.
   */
  async clearPartitionForProfile(profileId: string): Promise<string> {
    const partition = getOrganizerPartitionForProfile(profileId);
    if (this.activeProfileId === profileId) {
      this.onProfileLockedOrSwitched();
    }
    await this.clearPartitionStorage(partition);
    return partition;
  }
}

const TRUSTED_ORGANIZER_OAUTH_HOSTS = new Set([
  "accounts.google.com",
  "appleid.apple.com",
  "github.com",
]);

export function resolveOrganizerUrl(configuredBaseUrl?: string | null): string {
  const candidate = (configuredBaseUrl ?? "").trim() || DEFAULT_ORGANIZER_BASE_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return `${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`;
    }
    parsed.searchParams.set("embedded", "desktop");
    return parsed.toString();
  } catch {
    return `${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`;
  }
}

export function isAllowedOrganizerNavigation(
  targetUrl: string,
  organizerBaseUrl: string,
): boolean {
  try {
    const target = new URL(targetUrl);
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      return false;
    }
    const base = new URL(organizerBaseUrl);
    if (target.origin === base.origin) {
      return true;
    }
    return TRUSTED_ORGANIZER_OAUTH_HOSTS.has(target.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isAllowedControlWindowNavigation(
  targetUrl: string,
  appFileUrl: string,
): boolean {
  if (targetUrl === appFileUrl) {
    return true;
  }
  return targetUrl.startsWith(`${appFileUrl}#`);
}

export function resolveControlWindowAssetPaths(): {
  appHtmlPath: string;
  preloadPath: string;
  organizerPreloadPath: string;
} {
  const candidates = [
    {
      appHtmlPath: fileURLToPath(new URL("./app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      organizerPreloadPath: fileURLToPath(new URL("./organizer-preload.cjs", import.meta.url)),
    },
    {
      appHtmlPath: fileURLToPath(new URL("../../dist/ui/app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("../../dist/ui/preload.cjs", import.meta.url)),
      organizerPreloadPath: fileURLToPath(new URL("../../dist/ui/organizer-preload.cjs", import.meta.url)),
    },
  ];
  const found = candidates.find(
    (item) => fs.existsSync(item.appHtmlPath) && fs.existsSync(item.preloadPath),
  );
  return found ?? candidates[0]!;
}

export interface BrowserWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  hide(): void;
  close(): void;
  loadFile(filePath: string): Promise<void>;
  on(event: "close", listener: (event: { preventDefault(): void }) => void): void;
  on(event: "closed", listener: () => void): void;
  on(event: "focus", listener: () => void): void;
  webContents: {
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
    on(
      event: "will-navigate",
      listener: (event: { preventDefault(): void }, url: string) => void,
    ): void;
    send(channel: string, ...args: unknown[]): void;
  };
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
  removeHandler(channel: string): void;
  on?(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  removeListener?(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

export interface ControlWindowController {
  open(view?: DesktopNavView): Promise<void>;
  lockOrSwitchProfile?(): void;
  switchActiveProfile?(profileId: string, boundUserId: string | null): Promise<string>;
  clearProfileOrganizerPartition?(profileId: string): Promise<string>;
  prepareForQuit(): void;
  closeForQuit(): void;
  dispose(): void;
}

export const CONTACTS_FOCUS_PROBE_COOLDOWN_MS = 3_000;

function extractContactsSectionLabel(snapshot: ConnectorSnapshot): string | null {
  const sections = snapshot.uiView?.sections;
  if (sections) {
    const contactsSection = sections.find((s) => s.id === "contacts");
    if (contactsSection) {
      for (const block of contactsSection.blocks) {
        if (block.type === "metrics") {
          const item = block.items.find((m) => m.label === "Contacts Permission");
          if (item && typeof item.value === "string") {
            return item.value;
          }
        }
      }
    }
  }
  const overviewMetrics = snapshot.uiView?.overviewCard?.metrics;
  if (overviewMetrics) {
    const item = overviewMetrics.find((m) => m.label === "Contacts");
    if (item && typeof item.value === "string") {
      return item.value;
    }
  }
  return null;
}

function slotSupportsRefreshContacts(snapshot: ConnectorSnapshot): boolean {
  const sections = snapshot.uiView?.sections;
  if (!sections) {
    return false;
  }
  return sections.some(
    (section) =>
      section.id === "contacts" &&
      section.blocks.some(
        (block) =>
          block.type === "actions" &&
          block.items.some((action) => action.actionId === "refresh_contacts"),
      ),
  );
}

function isContactsProbeNeeded(snapshot: ConnectorSnapshot): boolean {
  if (!slotSupportsRefreshContacts(snapshot)) {
    return false;
  }
  const rawSnapshot = snapshot as unknown as Record<string, unknown>;
  if (rawSnapshot["contactsSkipped"] === true || rawSnapshot["contactsStatus"] === "authorized") {
    return false;
  }
  const contactsLabel = extractContactsSectionLabel(snapshot);
  if (contactsLabel) {
    if (/skipped/i.test(contactsLabel)) {
      return false;
    }
    if (/authorized/i.test(contactsLabel) && !/not\s+authorized/i.test(contactsLabel)) {
      return false;
    }
  }
  return true;
}

export function createWindowFocusContactsProbe(
  service: Pick<DesktopHostServiceHandle, "getUiState" | "invokeAction">,
  options?: { cooldownMs?: number; now?: () => number },
): () => void {
  const cooldownMs = options?.cooldownMs ?? CONTACTS_FOCUS_PROBE_COOLDOWN_MS;
  const now = options?.now ?? (() => Date.now());
  let lastProbeAtMs = Number.NEGATIVE_INFINITY;
  let inFlight = false;

  return () => {
    const nowMs = now();
    if (inFlight || nowMs - lastProbeAtMs < cooldownMs) {
      return;
    }
    const state = service.getUiState();
    const targetSlots = state.incoming.filter(
      (slot) => slot.available && slot.snapshot !== null && isContactsProbeNeeded(slot.snapshot),
    );
    if (targetSlots.length === 0) {
      return;
    }
    lastProbeAtMs = nowMs;
    inFlight = true;
    void Promise.allSettled(
      targetSlots.map((slot) =>
        service.invokeAction("incoming", slot.manifest.id, "refresh_contacts", {
          forceEmit: false,
          passive: true,
        }),
      ),
    ).finally(() => {
      inFlight = false;
    });
  };
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`Invalid IPC argument "${fieldName}": expected non-empty string.`);
  }
  return value;
}

function assertDirection(value: unknown): ConnectorDirection {
  if (value !== "incoming" && value !== "outgoing") {
    throw new TypeError(`Invalid IPC argument "direction": expected "incoming" or "outgoing".`);
  }
  return value;
}

function assertBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`Invalid IPC argument "${fieldName}": expected boolean.`);
  }
  return value;
}

function assertFilterMode(value: unknown): "opt_out" | "opt_in" {
  if (value !== "opt_out" && value !== "opt_in") {
    throw new TypeError(`Invalid IPC argument "mode": expected "opt_out" or "opt_in".`);
  }
  return value;
}

function assertPlainRecord(
  value: unknown,
  fieldName: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`Invalid IPC argument "${fieldName}": expected plain object.`);
  }
  return value as Record<string, unknown>;
}

function assertOptionalPlainRecord(
  value: unknown,
  fieldName: string,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  return assertPlainRecord(value, fieldName);
}

function assertBrainPauseMode(value: unknown): BrainPauseMode {
  if (value !== "active" && value !== "paused_processing" && value !== "paused_all") {
    throw new TypeError(
      `Invalid IPC argument "mode": expected "active", "paused_processing", or "paused_all".`,
    );
  }
  return value;
}

export function registerControlWindowIpcHandlers(
  service: DesktopHostServiceHandle,
  ipc: IpcMainLike = ipcMain,
): () => void {
  const registeredChannels: string[] = [];
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    registeredChannels.push(channel);
    ipc.handle(channel, async (_event, ...args) => fn(...args));
  };

  handle("mc:get-state", () => service.getUiState());
  handle("mc:app:check-updates", () => service.checkForUpdates());
  handle("mc:app:download-update", () => service.downloadAndInstallUpdate());
  handle("mc:app:quit-install-update", () => service.quitAndInstallUpdate());
  handle("mc:app:dismiss-error", () => service.dismissLastError());
  handle("mc:app:export-diagnostics", (scope) => {
    const validScope = scope === undefined ? "all" : assertNonEmptyString(scope, "scope");
    return service.exportDiagnostics(validScope);
  });

  handle("mc:invoke-action", (direction, connectorId, actionId, payload) => {
    const validDirection = assertDirection(direction);
    const validId = assertNonEmptyString(connectorId, "connectorId");
    const validAction = assertNonEmptyString(actionId, "actionId");
    const validPayload = assertOptionalPlainRecord(payload, "payload");
    return service.invokeAction(validDirection, validId, validAction, validPayload);
  });

  handle("mc:filters:set-mode", (connectorId, mode) => {
    const validId = assertNonEmptyString(connectorId, "connectorId");
    const validMode = assertFilterMode(mode);
    return service.filters.setMode(validId, validMode);
  });

  handle("mc:filters:toggle-excluded", (connectorId, externalId, excluded) => {
    const validId = assertNonEmptyString(connectorId, "connectorId");
    const validExternalId = assertNonEmptyString(externalId, "externalId");
    const validExcluded = assertBoolean(excluded, "excluded");
    return service.filters.toggleExcluded(validId, validExternalId, validExcluded);
  });

  handle("mc:filters:toggle-attachments", (connectorId, externalId, enabled) => {
    const validId = assertNonEmptyString(connectorId, "connectorId");
    const validExternalId = assertNonEmptyString(externalId, "externalId");
    const validEnabled = assertBoolean(enabled, "enabled");
    return service.filters.toggleAttachments(validId, validExternalId, validEnabled);
  });

  handle("mc:filters:refresh-chats", (connectorId) => {
    const validId = assertNonEmptyString(connectorId, "connectorId");
    return service.filters.refreshChats(validId);
  });

  handle("mc:routes:set-enabled", (incomingId, outgoingId, enabled) => {
    const validIncomingId = assertNonEmptyString(incomingId, "incomingId");
    const validOutgoingId = assertNonEmptyString(outgoingId, "outgoingId");
    const validEnabled = assertBoolean(enabled, "enabled");
    return service.routes.setEnabled(validIncomingId, validOutgoingId, validEnabled);
  });

  handle("mc:destinations:list-catalog", () => service.destinations.listCatalog());

  handle("mc:destinations:add", (rawInput) => {
    const validInput = assertPlainRecord(rawInput, "input");
    const validId = assertNonEmptyString(validInput["id"], "id");
    const validConfig = assertOptionalPlainRecord(validInput["config"], "config");
    return service.destinations.addDestination({
      id: validId,
      ...(validConfig !== undefined ? { config: validConfig } : {}),
    });
  });

  handle("mc:brain:set-pause-mode", (mode) => {
    const validMode = assertBrainPauseMode(mode);
    return service.brain.setPauseMode(validMode);
  });

  handle("mc:vault:evaluate-sign-in", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const userId = assertNonEmptyString(valid["userId"], "userId");
    const userLabel =
      typeof valid["userLabel"] === "string" && valid["userLabel"].trim().length > 0
        ? valid["userLabel"]
        : undefined;
    const cloudActiveVaultId =
      typeof valid["cloudActiveVaultId"] === "string" && valid["cloudActiveVaultId"].trim().length > 0
        ? valid["cloudActiveVaultId"]
        : null;
    const cloudWriterGeneration =
      typeof valid["cloudWriterGeneration"] === "number"
        ? valid["cloudWriterGeneration"]
        : undefined;
    return service.vaultLifecycle.evaluateSignIn({
      userId,
      userLabel,
      cloudActiveVaultId,
      cloudWriterGeneration,
    });
  });

  handle("mc:vault:resolve-collision", (choice) => {
    const validChoice = assertNonEmptyString(choice, "choice") as VaultCollisionChoice;
    if (
      validChoice !== "archive_and_create_new" &&
      validChoice !== "merge_into_account" &&
      validChoice !== "switch_to_cloud_device" &&
      validChoice !== "cancel"
    ) {
      throw new TypeError(`Invalid IPC argument "choice": unsupported collision resolution.`);
    }
    return service.vaultLifecycle.resolveCollision(validChoice);
  });

  handle("mc:vault:sign-out", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const disp = assertNonEmptyString(valid["localVaultDisposition"], "localVaultDisposition");
    if (disp !== "lock_and_keep" && disp !== "wipe_local_copy") {
      throw new TypeError(`Invalid IPC argument "localVaultDisposition".`);
    }
    const confirmWipeLocalCopy =
      valid["confirmWipeLocalCopy"] === undefined
        ? undefined
        : assertBoolean(valid["confirmWipeLocalCopy"], "confirmWipeLocalCopy");
    return service.vaultLifecycle.signOut({
      localVaultDisposition: disp,
      confirmWipeLocalCopy,
    });
  });

  handle("mc:vault:delete-account", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const confirmAccountDeletion = assertBoolean(
      valid["confirmAccountDeletion"],
      "confirmAccountDeletion",
    );
    const confirmationPhrase = assertNonEmptyString(
      valid["confirmationPhrase"],
      "confirmationPhrase",
    );
    return service.vaultLifecycle.deleteAccount({
      confirmAccountDeletion,
      confirmationPhrase,
    });
  });

  handle("mc:vault:evaluate-device-switch", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const leaseStatus = assertNonEmptyString(valid["leaseStatus"], "leaseStatus");
    if (
      leaseStatus !== "unleased" &&
      leaseStatus !== "active_self" &&
      leaseStatus !== "superseded_other"
    ) {
      throw new TypeError(`Invalid IPC argument "leaseStatus".`);
    }
    const cloudActiveVaultId =
      typeof valid["cloudActiveVaultId"] === "string" && valid["cloudActiveVaultId"].trim().length > 0
        ? valid["cloudActiveVaultId"]
        : null;
    const cloudWriterGeneration =
      typeof valid["cloudWriterGeneration"] === "number" ? valid["cloudWriterGeneration"] : 1;
    const strandedOfflineEvidenceCount =
      typeof valid["strandedOfflineEvidenceCount"] === "number"
        ? valid["strandedOfflineEvidenceCount"]
        : 0;
    return service.vaultLifecycle.evaluateDeviceSwitch({
      leaseStatus,
      cloudActiveVaultId,
      cloudWriterGeneration,
      currentHolderDeviceLabel:
        typeof valid["currentHolderDeviceLabel"] === "string"
          ? valid["currentHolderDeviceLabel"]
          : null,
      currentHolderLastActiveAtIso:
        typeof valid["currentHolderLastActiveAtIso"] === "string"
          ? valid["currentHolderLastActiveAtIso"]
          : null,
      strandedOfflineEvidenceCount,
    });
  });

  handle("mc:vault:confirm-device-switch", (confirmStranded) => {
    return service.vaultLifecycle.confirmDeviceSwitch(
      assertBoolean(confirmStranded, "confirmStrandedEvidenceWarning"),
    );
  });

  handle("mc:vault:acknowledge-read-only", () => service.vaultLifecycle.acknowledgeReadOnlyMode());

  handle("mc:vault:export-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.exportBackup({
      destPath: assertNonEmptyString(valid["destPath"], "destPath"),
      password: assertNonEmptyString(valid["password"], "password"),
    });
  });

  handle("mc:vault:inspect-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.inspectBackup({
      archivePath: assertNonEmptyString(valid["archivePath"], "archivePath"),
      password: assertNonEmptyString(valid["password"], "password"),
    });
  });

  handle("mc:vault:restore-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.restoreBackup({
      archivePath: assertNonEmptyString(valid["archivePath"], "archivePath"),
      password: assertNonEmptyString(valid["password"], "password"),
      confirmPointInTimeOverwrite: assertBoolean(
        valid["confirmPointInTimeOverwrite"],
        "confirmPointInTimeOverwrite",
      ),
    });
  });

  handle("mc:vault:pick-backup-save-path", () => service.vaultLifecycle.pickBackupSavePath());
  handle("mc:vault:pick-backup-open-path", () => service.vaultLifecycle.pickBackupOpenPath());

  handle("mc:vault:export-open-bundle", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const includeAttachments = valid["includeAttachments"];
    if (includeAttachments !== undefined && typeof includeAttachments !== "boolean") {
      throw new Error("includeAttachments must be a boolean.");
    }
    return service.vaultLifecycle.exportOpenBundle({
      outputDir: assertNonEmptyString(valid["outputDir"], "outputDir"),
      ...(includeAttachments !== undefined ? { includeAttachments } : {}),
    });
  });

  handle("mc:vault:pick-open-export-dir", () => service.vaultLifecycle.pickOpenExportDir());

  handle("mc:vault:list-cloud-backups", () => service.vaultLifecycle.listCloudBackups());

  handle("mc:vault:run-cloud-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.runCloudBackup({
      password: assertNonEmptyString(valid["password"], "password"),
    });
  });

  handle("mc:vault:rotate-cloud-backup-password", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.rotateCloudBackupPassword({
      oldPassword: assertNonEmptyString(valid["oldPassword"], "oldPassword"),
      newPassword: assertNonEmptyString(valid["newPassword"], "newPassword"),
    });
  });

  handle("mc:vault:restore-cloud-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.restoreCloudBackup({
      backupId: assertNonEmptyString(valid["backupId"], "backupId"),
      password: assertNonEmptyString(valid["password"], "password"),
      confirmPointInTimeOverwrite: assertBoolean(
        valid["confirmPointInTimeOverwrite"],
        "confirmPointInTimeOverwrite",
      ),
    });
  });

  handle("mc:vault:download-cloud-backup", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.vaultLifecycle.downloadCloudBackup({
      backupId: assertNonEmptyString(valid["backupId"], "backupId"),
      destPath: assertNonEmptyString(valid["destPath"], "destPath"),
    });
  });

  handle("mc:vault:delete-cloud-backup", (backupId) =>
    service.vaultLifecycle.deleteCloudBackup(assertNonEmptyString(backupId, "backupId")),
  );

  handle("mc:vault:configure-cloud-backup-schedule", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const intervalMs = valid["intervalMs"];
    if (intervalMs !== undefined && (typeof intervalMs !== "number" || !Number.isFinite(intervalMs))) {
      throw new Error("intervalMs must be a finite number.");
    }
    const password = valid["password"];
    if (password !== undefined && typeof password !== "string") {
      throw new Error("password must be a string.");
    }
    const clearStoredPassword = valid["clearStoredPassword"];
    if (clearStoredPassword !== undefined && typeof clearStoredPassword !== "boolean") {
      throw new Error("clearStoredPassword must be a boolean.");
    }
    return service.vaultLifecycle.configureCloudBackupSchedule({
      enabled: assertBoolean(valid["enabled"], "enabled"),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(password !== undefined && password.length > 0 ? { password } : {}),
      ...(clearStoredPassword !== undefined ? { clearStoredPassword } : {}),
    });
  });

  handle("mc:vault:pick-cloud-backup-download-path", (defaultFilename) =>
    service.vaultLifecycle.pickCloudBackupDownloadPath(
      typeof defaultFilename === "string" ? defaultFilename : undefined,
    ),
  );

  handle("mc:email-forwarding:get-state", () => service.emailForwarding.getState());
  handle("mc:email-forwarding:enable", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    return service.emailForwarding.enable({
      resendRetentionAccepted: assertBoolean(
        valid["resendRetentionAccepted"],
        "resendRetentionAccepted",
      ),
    });
  });
  handle("mc:email-forwarding:rotate", () => service.emailForwarding.rotate());
  handle("mc:email-forwarding:update", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const statusRaw = valid["status"];
    let status: "active" | "paused" | "disabled" | undefined;
    if (statusRaw !== undefined) {
      if (statusRaw !== "active" && statusRaw !== "paused" && statusRaw !== "disabled") {
        throw new TypeError(`Invalid IPC argument "status".`);
      }
      status = statusRaw;
    }
    const excludedRaw = valid["excludedSenders"];
    let excludedSenders: string[] | undefined;
    if (excludedRaw !== undefined) {
      if (!Array.isArray(excludedRaw) || excludedRaw.some((s) => typeof s !== "string")) {
        throw new TypeError(`Invalid IPC argument "excludedSenders": expected string array.`);
      }
      excludedSenders = excludedRaw as string[];
    }
    return service.emailForwarding.update({
      ...(status !== undefined ? { status } : {}),
      ...(excludedSenders !== undefined ? { excludedSenders } : {}),
    });
  });

  const assertCapability = (value: unknown): DesktopAppCapability => {
    if (
      typeof value !== "string" ||
      !(DESKTOP_APP_CAPABILITIES as readonly string[]).includes(value)
    ) {
      throw new TypeError(`Invalid IPC argument "capability".`);
    }
    return value as DesktopAppCapability;
  };

  handle("mc:ai-permissions:get-state", () => service.aiPermissions.getState());
  handle("mc:ai-permissions:grant-local", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const clientId = assertNonEmptyString(valid["clientId"], "clientId");
    const appName = assertNonEmptyString(valid["appName"], "appName");
    if (!Array.isArray(valid["capabilities"])) {
      throw new TypeError(`Invalid IPC argument "capabilities": expected array.`);
    }
    const capabilities = valid["capabilities"].map(assertCapability);
    return service.aiPermissions.grantLocalApp({
      clientId,
      appName,
      capabilities,
    });
  });
  handle("mc:ai-permissions:toggle-local", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const clientId = assertNonEmptyString(valid["clientId"], "clientId");
    const appName =
      typeof valid["appName"] === "string" && valid["appName"].trim().length > 0
        ? valid["appName"]
        : undefined;
    const capability = assertCapability(valid["capability"]);
    const enabled = assertBoolean(valid["enabled"], "enabled");
    return service.aiPermissions.toggleLocalCapability({
      clientId,
      ...(appName !== undefined ? { appName } : {}),
      capability,
      enabled,
    });
  });
  handle("mc:ai-permissions:revoke-local", (clientId) => {
    return service.aiPermissions.revokeLocalApp(assertNonEmptyString(clientId, "clientId"));
  });
  handle("mc:ai-permissions:rotate-local-token", (clientId) => {
    return service.aiPermissions.rotateLocalAppToken(assertNonEmptyString(clientId, "clientId"));
  });
  handle("mc:ai-permissions:revoke-cloud", (clientId) => {
    return service.aiPermissions.revokeCloudApp(assertNonEmptyString(clientId, "clientId"));
  });

  handle("mc:external-assistants:get-state", () =>
    service.externalAssistants.getState(),
  );
  handle("mc:external-assistants:discover", () =>
    service.externalAssistants.discover(),
  );
  handle("mc:external-assistants:set-approval", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const provider = assertNonEmptyString(valid["provider"], "provider");
    if (provider !== "chatgpt" && provider !== "claude" && provider !== "gemini") {
      throw new TypeError(`Invalid IPC argument "provider".`);
    }
    return service.externalAssistants.setApproval({
      provider,
      ...(typeof valid["approved"] === "boolean" ? { approved: valid["approved"] } : {}),
      ...(typeof valid["canFeedQa"] === "boolean" ? { canFeedQa: valid["canFeedQa"] } : {}),
      ...(typeof valid["canTaskDelegation"] === "boolean"
        ? { canTaskDelegation: valid["canTaskDelegation"] }
        : {}),
    });
  });

  handle("mc:brain-migration:get-state", () => service.brainMigration.getState());
  handle("mc:brain-migration:start", (rawInput) => {
    const valid = assertOptionalPlainRecord(rawInput, "input");
    const resumeIfPaused =
      valid?.["resumeIfPaused"] === undefined
        ? undefined
        : assertBoolean(valid["resumeIfPaused"], "resumeIfPaused");
    return service.brainMigration.startMigration(
      resumeIfPaused !== undefined ? { resumeIfPaused } : undefined,
    );
  });
  handle("mc:brain-migration:abort", (rawInput) => {
    const valid = assertOptionalPlainRecord(rawInput, "input");
    const reason =
      typeof valid?.["reason"] === "string" && valid["reason"].trim().length > 0
        ? valid["reason"].trim()
        : undefined;
    return service.brainMigration.abortMigration(reason ? { reason } : undefined);
  });
  handle("mc:brain-migration:purge-legacy", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const confirmDeleteLegacyCloudData = assertBoolean(
      valid["confirmDeleteLegacyCloudData"],
      "confirmDeleteLegacyCloudData",
    );
    const confirmationPhrase = assertNonEmptyString(
      valid["confirmationPhrase"],
      "confirmationPhrase",
    );
    return service.brainMigration.purgeLegacyCloudData({
      confirmDeleteLegacyCloudData,
      confirmationPhrase,
    });
  });
  handle("mc:brain-migration:refresh-availability", () =>
    service.brainMigration.refreshAvailability(),
  );

  const MEMORY_EXPLORER_SCOPES = new Set<string>([
    "timeline",
    "people",
    "places",
    "facts",
    "preferences",
    "routines",
    "decisions",
    "goals",
    "links",
    "evidence",
  ]);

  const KNOWLEDGE_KINDS = new Set<string>([
    "goal",
    "constraint",
    "alternative",
    "decision",
    "rationale",
    "outcome",
    "commitment",
    "open_question",
  ]);

  const KNOWLEDGE_STATUSES = new Set<string>([
    "active",
    "superseded",
    "resolved",
    "completed",
    "abandoned",
    "retracted",
    "all",
  ]);

  const EDITABLE_TARGET_KINDS = new Set<string>([
    "fact",
    "preference",
    "routine",
    "episode",
    "knowledge_entry",
    ...KNOWLEDGE_KINDS,
  ]);

  const ORGANIZER_ITEM_TYPES = new Set<string>([
    "task",
    "subtask",
    "event",
    "list",
    "list_item",
    "reminder",
  ]);

  const ORGANIZER_LINK_ROLES = new Set<string>([
    "research",
    "origin",
    "decision_context",
    "constraint",
    "outcome",
  ]);

  const assertMemoryExplorerScope = (value: unknown): MemoryExplorerScope => {
    if (typeof value !== "string" || !MEMORY_EXPLORER_SCOPES.has(value)) {
      throw new TypeError(`Invalid IPC argument "scope": unsupported Memory Explorer scope.`);
    }
    return value as MemoryExplorerScope;
  };

  const assertOptionalLimit = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
      throw new TypeError(`Invalid IPC argument "limit": expected positive number.`);
    }
    return Math.min(500, Math.floor(value));
  };

  const assertOptionalFilters = (raw: unknown): MemoryExplorerBrowseFilters | undefined => {
    if (raw === undefined) return undefined;
    const valid = assertPlainRecord(raw, "filters");
    const out: MemoryExplorerBrowseFilters = {};
    if (valid["kind"] !== undefined) {
      if (
        typeof valid["kind"] !== "string" ||
        (valid["kind"] !== "all" &&
          valid["kind"] !== "summary" &&
          !EDITABLE_TARGET_KINDS.has(valid["kind"]))
      ) {
        throw new TypeError(`Invalid IPC argument "filters.kind".`);
      }
      if (valid["kind"] !== "knowledge_entry") {
        out.kind = valid["kind"] as MemoryExplorerBrowseFilters["kind"];
      }
    }
    if (valid["confirmationStatus"] !== undefined) {
      if (
        valid["confirmationStatus"] !== "all" &&
        valid["confirmationStatus"] !== "confirmed" &&
        valid["confirmationStatus"] !== "unconfirmed"
      ) {
        throw new TypeError(`Invalid IPC argument "filters.confirmationStatus".`);
      }
      out.confirmationStatus = valid["confirmationStatus"];
    }
    if (valid["effectiveFrom"] !== undefined) {
      if (typeof valid["effectiveFrom"] !== "string") {
        throw new TypeError(`Invalid IPC argument "filters.effectiveFrom".`);
      }
      out.effectiveFrom = valid["effectiveFrom"];
    }
    if (valid["effectiveUntil"] !== undefined) {
      if (typeof valid["effectiveUntil"] !== "string") {
        throw new TypeError(`Invalid IPC argument "filters.effectiveUntil".`);
      }
      out.effectiveUntil = valid["effectiveUntil"];
    }
    if (valid["includeSuperseded"] !== undefined) {
      if (typeof valid["includeSuperseded"] !== "boolean") {
        throw new TypeError(`Invalid IPC argument "filters.includeSuperseded".`);
      }
      out.includeSuperseded = valid["includeSuperseded"];
    }
    if (valid["organizerItemId"] !== undefined) {
      if (typeof valid["organizerItemId"] !== "string") {
        throw new TypeError(`Invalid IPC argument "filters.organizerItemId".`);
      }
      out.organizerItemId = valid["organizerItemId"];
    }
    if (valid["organizerItemType"] !== undefined) {
      if (
        typeof valid["organizerItemType"] !== "string" ||
        !ORGANIZER_ITEM_TYPES.has(valid["organizerItemType"])
      ) {
        throw new TypeError(`Invalid IPC argument "filters.organizerItemType".`);
      }
      out.organizerItemType = valid["organizerItemType"] as MemoryExplorerOrganizerItemType;
    }
    if (valid["status"] !== undefined) {
      if (typeof valid["status"] !== "string" || !KNOWLEDGE_STATUSES.has(valid["status"])) {
        throw new TypeError(`Invalid IPC argument "filters.status".`);
      }
      out.status = valid["status"] as MemoryExplorerBrowseFilters["status"];
    }
    return out;
  };

  const parseEditPatch = (rawPatchRaw: unknown): MemoryExplorerEditPatch => {
    const rawPatch = assertPlainRecord(rawPatchRaw, "patch");
    return {
      ...(typeof rawPatch["title"] === "string" ? { title: rawPatch["title"] } : {}),
      ...(typeof rawPatch["content"] === "string" ? { content: rawPatch["content"] } : {}),
      ...(typeof rawPatch["summary"] === "string" ? { summary: rawPatch["summary"] } : {}),
      ...(Array.isArray(rawPatch["themes"]) &&
      rawPatch["themes"].every((item) => typeof item === "string")
        ? { themes: rawPatch["themes"] as string[] }
        : {}),
      ...(typeof rawPatch["occurredAt"] === "string" ? { occurredAt: rawPatch["occurredAt"] } : {}),
      ...(typeof rawPatch["subjectId"] === "string" ? { subjectId: rawPatch["subjectId"] } : {}),
      ...(typeof rawPatch["predicate"] === "string" ? { predicate: rawPatch["predicate"] } : {}),
      ...(typeof rawPatch["objectValue"] === "string"
        ? { objectValue: rawPatch["objectValue"] }
        : {}),
      ...(typeof rawPatch["category"] === "string" ? { category: rawPatch["category"] } : {}),
      ...(typeof rawPatch["key"] === "string" ? { key: rawPatch["key"] } : {}),
      ...(typeof rawPatch["value"] === "string" ? { value: rawPatch["value"] } : {}),
      ...(typeof rawPatch["explicit"] === "boolean" ? { explicit: rawPatch["explicit"] } : {}),
      ...(typeof rawPatch["cadence"] === "string" ? { cadence: rawPatch["cadence"] } : {}),
      ...(typeof rawPatch["active"] === "boolean" ? { active: rawPatch["active"] } : {}),
      ...(typeof rawPatch["confidence"] === "number" ? { confidence: rawPatch["confidence"] } : {}),
      ...(typeof rawPatch["status"] === "string" &&
      KNOWLEDGE_STATUSES.has(rawPatch["status"]) &&
      rawPatch["status"] !== "all"
        ? { status: rawPatch["status"] as MemoryExplorerKnowledgeStatus }
        : {}),
      ...(typeof rawPatch["effectiveFrom"] === "string" || rawPatch["effectiveFrom"] === null
        ? { effectiveFrom: rawPatch["effectiveFrom"] as string | null }
        : {}),
      ...(typeof rawPatch["effectiveUntil"] === "string" || rawPatch["effectiveUntil"] === null
        ? { effectiveUntil: rawPatch["effectiveUntil"] as string | null }
        : {}),
      ...(typeof rawPatch["authoredBy"] === "string" || rawPatch["authoredBy"] === null
        ? { authoredBy: rawPatch["authoredBy"] as string | null }
        : {}),
      ...(typeof rawPatch["confirmedByUser"] === "boolean"
        ? { confirmedByUser: rawPatch["confirmedByUser"] }
        : {}),
      ...(typeof rawPatch["supersededById"] === "string" || rawPatch["supersededById"] === null
        ? { supersededById: rawPatch["supersededById"] as string | null }
        : {}),
      ...(typeof rawPatch["supersedesId"] === "string" || rawPatch["supersedesId"] === null
        ? { supersedesId: rawPatch["supersedesId"] as string | null }
        : {}),
      ...(typeof rawPatch["decisionId"] === "string" || rawPatch["decisionId"] === null
        ? { decisionId: rawPatch["decisionId"] as string | null }
        : {}),
    };
  };

  handle("mc:memory-explorer:get-authority", () => service.memoryExplorer.getAuthority());

  handle("mc:memory-explorer:browse", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const scope = assertMemoryExplorerScope(valid["scope"]);
    const limit = assertOptionalLimit(valid["limit"]);
    const filters = assertOptionalFilters(valid["filters"]);
    const input: MemoryExplorerBrowseInput = {
      scope,
      ...(limit !== undefined ? { limit } : {}),
      ...(filters !== undefined ? { filters } : {}),
    };
    return service.memoryExplorer.browse(input);
  });

  handle("mc:memory-explorer:search", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    if (typeof valid["query"] !== "string") {
      throw new TypeError(`Invalid IPC argument "query": expected string.`);
    }
    const scopeRaw = valid["scope"];
    let scope: MemoryExplorerSearchInput["scope"];
    if (scopeRaw !== undefined) {
      if (scopeRaw !== "all" && !MEMORY_EXPLORER_SCOPES.has(String(scopeRaw))) {
        throw new TypeError(`Invalid IPC argument "scope".`);
      }
      scope = scopeRaw as MemoryExplorerSearchInput["scope"];
    }
    const limit = assertOptionalLimit(valid["limit"]);
    const filters = assertOptionalFilters(valid["filters"]);
    return service.memoryExplorer.search({
      query: valid["query"],
      ...(scope !== undefined ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(filters !== undefined ? { filters } : {}),
    });
  });

  handle("mc:memory-explorer:get-provenance", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
    if (
      targetKind !== "episode" &&
      targetKind !== "fact" &&
      targetKind !== "preference" &&
      targetKind !== "routine" &&
      targetKind !== "relationship" &&
      targetKind !== "evidence" &&
      targetKind !== "search_hit" &&
      targetKind !== "knowledge_entry" &&
      !KNOWLEDGE_KINDS.has(targetKind)
    ) {
      throw new TypeError(`Invalid IPC argument "targetKind".`);
    }
    const targetId = assertNonEmptyString(valid["targetId"], "targetId");
    const evIdsRaw = valid["evidenceIds"];
    let evidenceIds: string[] | undefined;
    if (evIdsRaw !== undefined) {
      if (!Array.isArray(evIdsRaw) || evIdsRaw.some((x) => typeof x !== "string")) {
        throw new TypeError(`Invalid IPC argument "evidenceIds": expected string array.`);
      }
      evidenceIds = evIdsRaw as string[];
    }
    const input: MemoryExplorerProvenanceInput = {
      targetKind: targetKind as MemoryExplorerProvenanceInput["targetKind"],
      targetId,
      ...(evidenceIds !== undefined ? { evidenceIds } : {}),
    };
    return service.memoryExplorer.getProvenance(input);
  });

  handle("mc:memory-explorer:mutate", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const action = assertNonEmptyString(valid["action"], "action");
    const optionalTargetId =
      typeof valid["targetId"] === "string" && valid["targetId"].trim().length > 0
        ? valid["targetId"].trim()
        : undefined;

    if (action === "edit") {
      const targetId = assertNonEmptyString(valid["targetId"], "targetId");
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (!EDITABLE_TARGET_KINDS.has(targetKind)) {
        throw new TypeError(`Invalid IPC argument "targetKind" for edit.`);
      }
      const patch = parseEditPatch(valid["patch"]);
      const input: MemoryExplorerMutateInput = {
        action: "edit",
        targetKind: targetKind as MemoryExplorerEditableTargetKind,
        targetId,
        patch,
      };
      return service.memoryExplorer.mutate(input);
    }

    if (
      action === "mark_incorrect" ||
      action === "mark_no_longer_true" ||
      action === "forget"
    ) {
      const targetId = assertNonEmptyString(valid["targetId"], "targetId");
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (!EDITABLE_TARGET_KINDS.has(targetKind) && targetKind !== "relationship") {
        throw new TypeError(`Invalid IPC argument "targetKind" for ${action}.`);
      }
      const claimText =
        typeof valid["claimText"] === "string" && valid["claimText"].trim().length > 0
          ? valid["claimText"]
          : undefined;
      return service.memoryExplorer.mutate({
        action,
        targetKind: targetKind as MemoryExplorerEditableTargetKind | "relationship",
        targetId,
        ...(claimText ? { claimText } : {}),
      });
    }

    if (action === "delete_source") {
      const targetId = assertNonEmptyString(valid["targetId"], "targetId");
      const evidenceId =
        typeof valid["evidenceId"] === "string" && valid["evidenceId"].trim().length > 0
          ? valid["evidenceId"]
          : undefined;
      return service.memoryExplorer.mutate({
        action: "delete_source",
        targetKind: "evidence",
        targetId,
        ...(evidenceId ? { evidenceId } : {}),
      });
    }

    if (action === "confirm") {
      const targetId = assertNonEmptyString(valid["targetId"], "targetId");
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (targetKind !== "knowledge_entry" && !KNOWLEDGE_KINDS.has(targetKind)) {
        throw new TypeError(`Invalid IPC argument "targetKind" for confirm.`);
      }
      const confirmed =
        valid["confirmed"] !== undefined
          ? (() => {
              if (typeof valid["confirmed"] !== "boolean") {
                throw new TypeError(`Invalid IPC argument "confirmed": expected boolean.`);
              }
              return valid["confirmed"];
            })()
          : undefined;
      return service.memoryExplorer.mutate({
        action: "confirm",
        targetKind: targetKind as "knowledge_entry" | MemoryExplorerKnowledgeKind,
        targetId,
        ...(confirmed !== undefined ? { confirmed } : {}),
      });
    }

    if (action === "merge") {
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (!EDITABLE_TARGET_KINDS.has(targetKind)) {
        throw new TypeError(`Invalid IPC argument "targetKind" for merge.`);
      }
      const primaryId = assertNonEmptyString(valid["primaryId"], "primaryId");
      const secondaryId = assertNonEmptyString(valid["secondaryId"], "secondaryId");
      return service.memoryExplorer.mutate({
        action: "merge",
        targetKind: targetKind as MemoryExplorerEditableTargetKind,
        primaryId,
        secondaryId,
        ...(optionalTargetId ? { targetId: optionalTargetId } : {}),
      });
    }

    if (action === "link_organizer_item") {
      const memoryKind = assertNonEmptyString(valid["memoryKind"], "memoryKind");
      if (!EDITABLE_TARGET_KINDS.has(memoryKind)) {
        throw new TypeError(`Invalid IPC argument "memoryKind" for link_organizer_item.`);
      }
      const memoryId = assertNonEmptyString(valid["memoryId"], "memoryId");
      const organizerItemType = assertNonEmptyString(
        valid["organizerItemType"],
        "organizerItemType",
      );
      if (!ORGANIZER_ITEM_TYPES.has(organizerItemType)) {
        throw new TypeError(`Invalid IPC argument "organizerItemType".`);
      }
      const organizerItemId = assertNonEmptyString(valid["organizerItemId"], "organizerItemId");
      let organizerItemTitle: string | null | undefined;
      if (valid["organizerItemTitle"] !== undefined) {
        if (
          typeof valid["organizerItemTitle"] !== "string" &&
          valid["organizerItemTitle"] !== null
        ) {
          throw new TypeError(`Invalid IPC argument "organizerItemTitle".`);
        }
        organizerItemTitle = valid["organizerItemTitle"];
      }
      let linkRole: MemoryExplorerLinkRole | undefined;
      if (valid["linkRole"] !== undefined) {
        if (typeof valid["linkRole"] !== "string" || !ORGANIZER_LINK_ROLES.has(valid["linkRole"])) {
          throw new TypeError(`Invalid IPC argument "linkRole".`);
        }
        linkRole = valid["linkRole"] as MemoryExplorerLinkRole;
      }
      let createdBy: "user" | "pipeline" | "mobile_capture" | undefined;
      if (valid["createdBy"] !== undefined) {
        if (
          valid["createdBy"] !== "user" &&
          valid["createdBy"] !== "pipeline" &&
          valid["createdBy"] !== "mobile_capture"
        ) {
          throw new TypeError(`Invalid IPC argument "createdBy".`);
        }
        createdBy = valid["createdBy"];
      }
      return service.memoryExplorer.mutate({
        action: "link_organizer_item",
        memoryKind: memoryKind as MemoryExplorerLinkMemoryKind,
        memoryId,
        organizerItemType: organizerItemType as MemoryExplorerOrganizerItemType,
        organizerItemId,
        ...(organizerItemTitle !== undefined ? { organizerItemTitle } : {}),
        ...(linkRole !== undefined ? { linkRole } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
        ...(optionalTargetId ? { targetId: optionalTargetId } : {}),
      });
    }

    if (action === "unlink_organizer_item") {
      const linkId =
        typeof valid["linkId"] === "string" && valid["linkId"].trim().length > 0
          ? valid["linkId"].trim()
          : undefined;
      const memoryId =
        typeof valid["memoryId"] === "string" && valid["memoryId"].trim().length > 0
          ? valid["memoryId"].trim()
          : undefined;
      const organizerItemId =
        typeof valid["organizerItemId"] === "string" && valid["organizerItemId"].trim().length > 0
          ? valid["organizerItemId"].trim()
          : undefined;
      const memoryKind =
        typeof valid["memoryKind"] === "string" && EDITABLE_TARGET_KINDS.has(valid["memoryKind"])
          ? (valid["memoryKind"] as MemoryExplorerLinkMemoryKind)
          : undefined;
      const organizerItemType =
        typeof valid["organizerItemType"] === "string" &&
        ORGANIZER_ITEM_TYPES.has(valid["organizerItemType"])
          ? (valid["organizerItemType"] as MemoryExplorerOrganizerItemType)
          : undefined;
      const resolvedTargetId = optionalTargetId ?? linkId ?? memoryId ?? organizerItemId;
      if (!resolvedTargetId) {
        throw new TypeError(`Invalid IPC argument "targetId" or "linkId" for unlink_organizer_item.`);
      }
      return service.memoryExplorer.mutate({
        action: "unlink_organizer_item",
        targetId: resolvedTargetId,
        ...(linkId ? { linkId } : {}),
        ...(memoryKind ? { memoryKind } : {}),
        ...(memoryId ? { memoryId } : {}),
        ...(organizerItemType ? { organizerItemType } : {}),
        ...(organizerItemId ? { organizerItemId } : {}),
      });
    }

    if (action === "retarget_organizer_link") {
      const linkId = assertNonEmptyString(valid["linkId"], "linkId");
      const organizerItemType = assertNonEmptyString(
        valid["organizerItemType"],
        "organizerItemType",
      );
      if (!ORGANIZER_ITEM_TYPES.has(organizerItemType)) {
        throw new TypeError(`Invalid IPC argument "organizerItemType".`);
      }
      const organizerItemId = assertNonEmptyString(valid["organizerItemId"], "organizerItemId");
      let organizerItemTitle: string | null | undefined;
      if (valid["organizerItemTitle"] !== undefined) {
        if (
          typeof valid["organizerItemTitle"] !== "string" &&
          valid["organizerItemTitle"] !== null
        ) {
          throw new TypeError(`Invalid IPC argument "organizerItemTitle".`);
        }
        organizerItemTitle = valid["organizerItemTitle"];
      }
      let linkRole: MemoryExplorerLinkRole | undefined;
      if (valid["linkRole"] !== undefined) {
        if (typeof valid["linkRole"] !== "string" || !ORGANIZER_LINK_ROLES.has(valid["linkRole"])) {
          throw new TypeError(`Invalid IPC argument "linkRole".`);
        }
        linkRole = valid["linkRole"] as MemoryExplorerLinkRole;
      }
      return service.memoryExplorer.mutate({
        action: "retarget_organizer_link",
        linkId,
        organizerItemType: organizerItemType as MemoryExplorerOrganizerItemType,
        organizerItemId,
        ...(organizerItemTitle !== undefined ? { organizerItemTitle } : {}),
        ...(linkRole !== undefined ? { linkRole } : {}),
        ...(optionalTargetId ? { targetId: optionalTargetId } : {}),
      });
    }

    if (action === "conversational_edit") {
      const targetId = assertNonEmptyString(valid["targetId"], "targetId");
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (!EDITABLE_TARGET_KINDS.has(targetKind)) {
        throw new TypeError(`Invalid IPC argument "targetKind" for conversational_edit.`);
      }
      const instruction = assertNonEmptyString(valid["instruction"], "instruction");
      const confirmed =
        typeof valid["confirmed"] === "boolean" ? valid["confirmed"] : undefined;
      const proposedPatch =
        valid["proposedPatch"] !== undefined ? parseEditPatch(valid["proposedPatch"]) : undefined;
      const proposedOperation =
        valid["proposedOperation"] === "edit" ||
        valid["proposedOperation"] === "supersede" ||
        valid["proposedOperation"] === "retract" ||
        valid["proposedOperation"] === "confirm"
          ? valid["proposedOperation"]
          : undefined;
      return service.memoryExplorer.mutate({
        action: "conversational_edit",
        targetKind: targetKind as MemoryExplorerEditableTargetKind,
        targetId,
        instruction,
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(proposedPatch !== undefined ? { proposedPatch } : {}),
        ...(proposedOperation !== undefined ? { proposedOperation } : {}),
      });
    }

    if (action === "undo_revision") {
      const revisionId =
        typeof valid["revisionId"] === "string" && valid["revisionId"].trim().length > 0
          ? valid["revisionId"].trim()
          : undefined;
      return service.memoryExplorer.mutate({
        action: "undo_revision",
        ...(revisionId ? { revisionId } : {}),
        ...(optionalTargetId ? { targetId: optionalTargetId } : {}),
      });
    }

    if (action === "get_decision_trace") {
      const decisionId = assertNonEmptyString(valid["decisionId"], "decisionId");
      return service.memoryExplorer.mutate({
        action: "get_decision_trace",
        decisionId,
        ...(optionalTargetId ? { targetId: optionalTargetId } : {}),
      });
    }

    throw new TypeError(`Invalid IPC argument "action": unsupported mutation action.`);
  });

  handle("mc:eval-participation:get-state", () => service.evalParticipation.getState());

  handle("mc:eval-participation:set-enabled", (rawEnabled) => {
    if (typeof rawEnabled !== "boolean") {
      throw new TypeError(`Invalid IPC argument "enabled": expected boolean.`);
    }
    return service.evalParticipation.setEnabled(rawEnabled);
  });

  return () => {
    for (const ch of registeredChannels) {
      ipc.removeHandler(ch);
    }
  };
}

export function createControlWindowController(
  service: DesktopHostServiceHandle,
  options?: {
    organizerBaseUrl?: string | null;
    profileId?: string;
    boundUserId?: string | null;
    verifyOrganizerCloudSubject?: PerProfileOrganizerPartitionManagerOptions["verifyCloudSubject"];
    clearOrganizerPartitionStorage?: PerProfileOrganizerPartitionManagerOptions["clearPartitionStorage"];
    ipc?: IpcMainLike;
    windowFactory?: (
      webPreferences: Electron.BrowserWindowConstructorOptions["webPreferences"],
    ) => BrowserWindowLike;
    now?: () => number;
  },
): ControlWindowController {
  const { appHtmlPath, preloadPath, organizerPreloadPath } = resolveControlWindowAssetPaths();
  const appFileUrl = pathToFileURL(path.resolve(appHtmlPath)).toString();
  const ipc = options?.ipc ?? (ipcMain as unknown as IpcMainLike);
  const configuredOrganizerBase =
    options?.organizerBaseUrl ??
    process.env.MNEVIE_DASHBOARD_URL?.trim() ??
    process.env.MNEVIE_API_URL?.trim() ??
    null;
  const organizerUrl = resolveOrganizerUrl(configuredOrganizerBase);

  let win: BrowserWindowLike | null = null;
  let organizerView: WebContentsView | null = null;
  let quitting = false;
  let activeProfileId = options?.profileId ?? "default";
  let activeBoundUserId = options?.boundUserId ?? null;
  const onWindowFocus = createWindowFocusContactsProbe(service, { now: options?.now });

  const destroyOrganizerViewOnly = (): void => {
    if (!organizerView) {
      return;
    }
    const rawWin = win as unknown as BrowserWindow | null;
    try {
      if (rawWin && typeof rawWin.off === "function") {
        rawWin.off("resize", syncOrganizerViewBounds);
      }
      if (rawWin && typeof rawWin.contentView?.removeChildView === "function") {
        rawWin.contentView.removeChildView(organizerView);
      }
      const viewContents = organizerView.webContents as unknown as { close?: () => void };
      viewContents?.close?.();
    } catch {
      // Best-effort cleanup of embedded WebContentsView.
    }
    organizerView = null;
    workspaceState.organizer.status = "idle";
  };

  const partitionManager = new PerProfileOrganizerPartitionManager({
    destroyCurrentView: destroyOrganizerViewOnly,
    clearPartitionStorage: options?.clearOrganizerPartitionStorage,
    verifyCloudSubject: options?.verifyOrganizerCloudSubject,
  });
  partitionManager.setActiveProfile(activeProfileId, activeBoundUserId);

  const workspaceState: WorkspaceState = {
    activeTab: "organizer",
    returnLabel: null,
    organizer: {
      status: "idle",
      url: organizerUrl,
      errorDescription: null,
      unreadCount: 0,
    },
  };

  const broadcastWorkspaceState = (): void => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("mc:workspace:state", {
        ...workspaceState,
        organizer: { ...workspaceState.organizer },
      });
    }
  };

  const syncOrganizerViewBounds = (): void => {
    if (!win || win.isDestroyed() || !organizerView) return;
    const rawWin = win as unknown as BrowserWindow;
    if (typeof rawWin.getContentBounds !== "function") return;
    const bounds = rawWin.getContentBounds();
    organizerView.setBounds({
      x: 0,
      y: WORKSPACE_TOPBAR_HEIGHT_PX,
      width: Math.max(0, bounds.width),
      height: Math.max(0, bounds.height - WORKSPACE_TOPBAR_HEIGHT_PX),
    });
  };

  const syncOrganizerVisibility = (): void => {
    if (!organizerView) return;
    const shouldShow =
      workspaceState.activeTab === "organizer" &&
      workspaceState.organizer.status !== "offline";
    organizerView.setVisible(shouldShow);
    if (shouldShow) {
      syncOrganizerViewBounds();
    }
  };

  const ensureOrganizerLoaded = (forceReload = false): void => {
    if (!organizerView) return;
    if (
      forceReload ||
      workspaceState.organizer.status === "idle" ||
      workspaceState.organizer.status === "offline"
    ) {
      workspaceState.organizer.status = "loading";
      workspaceState.organizer.errorDescription = null;
      broadcastWorkspaceState();
      syncOrganizerVisibility();
      void organizerView.webContents.loadURL(organizerUrl).catch(() => {});
    }
  };

  const setActiveTab = (tab: WorkspaceTab, returnLabel?: string | null): WorkspaceState => {
    const prevTab = workspaceState.activeTab;
    workspaceState.activeTab = tab;
    if (tab === "brain") {
      if (returnLabel !== undefined) {
        workspaceState.returnLabel = returnLabel;
      } else if (prevTab === "organizer" && !workspaceState.returnLabel) {
        workspaceState.returnLabel = "Organizer";
      }
    }
    if (tab === "organizer") {
      ensureOrganizerLoaded(false);
    }
    syncOrganizerVisibility();
    broadcastWorkspaceState();
    return {
      ...workspaceState,
      organizer: { ...workspaceState.organizer },
    };
  };

  const workspaceChannels = [
    "mc:workspace:get-state",
    "mc:workspace:set-active-tab",
    "mc:workspace:reload-organizer",
    "mc:workspace:open-organizer-external",
    "mc:organizer-bridge:open-brain",
  ];

  ipc.handle("mc:workspace:get-state", () => ({
    ...workspaceState,
    organizer: { ...workspaceState.organizer },
  }));

  ipc.handle("mc:workspace:set-active-tab", (_event, rawTab: unknown) => {
    if (rawTab !== "organizer" && rawTab !== "brain") {
      throw new TypeError(`Invalid workspace tab "${String(rawTab)}".`);
    }
    return setActiveTab(rawTab);
  });

  ipc.handle("mc:workspace:reload-organizer", () => {
    ensureOrganizerLoaded(true);
  });

  ipc.handle("mc:workspace:open-organizer-external", async () => {
    const externalUrl = organizerUrl.replace(/([?&])embedded=desktop(&|$)/, (_m, sep, end) =>
      end === "&" ? sep : "",
    );
    await shell.openExternal(externalUrl);
  });

  ipc.handle("mc:organizer-bridge:open-brain", (event, rawOptions: unknown) => {
    const ev = event as { sender?: unknown } | undefined;
    if (organizerView && ev?.sender !== organizerView.webContents) {
      throw new Error("Unauthorized organizer bridge sender.");
    }
    const opts =
      rawOptions && typeof rawOptions === "object"
        ? (rawOptions as Record<string, unknown>)
        : {};
    const kindRaw = typeof opts["kind"] === "string" ? opts["kind"] : "overview";
    const returnLabel =
      typeof opts["returnLabel"] === "string" && opts["returnLabel"].trim().length > 0
        ? opts["returnLabel"].trim().slice(0, 80)
        : "Organizer";

    const viewMap: Record<string, DesktopNavView> = {
      overview: { kind: "overview" },
      "memory-explorer": { kind: "memory-explorer" },
      vault: { kind: "vault" },
      settings: { kind: "settings" },
    };
    const targetView = viewMap[kindRaw] ?? { kind: "overview" };

    setActiveTab("brain", returnLabel);
    if (win && !win.isDestroyed()) {
      win.webContents.send("mc:navigate-view", targetView);
    }
  });

  const onUnreadCount = (event: unknown, rawCount: unknown): void => {
    const ev = event as { sender?: unknown } | undefined;
    if (organizerView && ev?.sender !== organizerView.webContents) {
      return;
    }
    const count =
      typeof rawCount === "number" && Number.isFinite(rawCount)
        ? Math.max(0, Math.floor(rawCount))
        : 0;
    if (workspaceState.organizer.unreadCount !== count) {
      workspaceState.organizer.unreadCount = count;
      broadcastWorkspaceState();
    }
  };
  ipc.on?.("mc:organizer-bridge:unread-count", onUnreadCount);

  const disposeIpc = registerControlWindowIpcHandlers(service, ipc);

  const unsubState = service.onStateChanged((state) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("mc:state", state);
    }
  });

  const open = async (view?: DesktopNavView): Promise<void> => {
    if (!win || win.isDestroyed()) {
      const webPrefs = {
        ...CONTROL_WINDOW_WEB_PREFERENCES,
        preload: preloadPath,
      };
      win = options?.windowFactory
        ? options.windowFactory(webPrefs)
        : (new BrowserWindow({
            width: 1120,
            height: 760,
            minWidth: 820,
            minHeight: 560,
            title: "Mnevie Brain",
            webPreferences: webPrefs,
          }) as unknown as BrowserWindowLike);

      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, url) => {
        if (!isAllowedControlWindowNavigation(url, appFileUrl)) {
          event.preventDefault();
        }
      });

      const rawWin = win as unknown as BrowserWindow;
      if (typeof rawWin.contentView?.addChildView === "function") {
        organizerView = new WebContentsView({
          webPreferences: buildOrganizerWebPreferencesForProfile(
            activeProfileId,
            organizerPreloadPath,
          ),
        });
        rawWin.contentView.addChildView(organizerView);
        syncOrganizerViewBounds();
        rawWin.on("resize", syncOrganizerViewBounds);

        organizerView.webContents.setWindowOpenHandler((details) => {
          if (details.url.startsWith("https://") || details.url.startsWith("http://")) {
            void shell.openExternal(details.url);
          }
          return { action: "deny" };
        });

        organizerView.webContents.on("will-navigate", (event, url) => {
          if (!isAllowedOrganizerNavigation(url, organizerUrl)) {
            event.preventDefault();
            if (url.startsWith("https://") || url.startsWith("http://")) {
              void shell.openExternal(url);
            }
          }
        });

        organizerView.webContents.on("did-start-loading", () => {
          if (workspaceState.organizer.status !== "ready") {
            workspaceState.organizer.status = "loading";
            workspaceState.organizer.errorDescription = null;
            broadcastWorkspaceState();
          }
        });

        organizerView.webContents.on("did-finish-load", () => {
          void partitionManager
            .verifyBeforeShowing(activeProfileId, activeBoundUserId)
            .then((verification) => {
              if (!verification.allowed) {
                workspaceState.organizer.status = "offline";
                workspaceState.organizer.errorDescription =
                  verification.reason ?? "Cloud Organizer account mismatch.";
              } else {
                workspaceState.organizer.status = "ready";
                workspaceState.organizer.errorDescription = null;
              }
              syncOrganizerVisibility();
              broadcastWorkspaceState();
            })
            .catch(() => {
              workspaceState.organizer.status = "offline";
              workspaceState.organizer.errorDescription =
                "Failed to verify Organizer account binding.";
              syncOrganizerVisibility();
              broadcastWorkspaceState();
            });
        });

        organizerView.webContents.on(
          "did-fail-load",
          (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) {
              return;
            }
            workspaceState.organizer.status = "offline";
            workspaceState.organizer.errorDescription = errorDescription || "Connection failed";
            syncOrganizerVisibility();
            broadcastWorkspaceState();
          },
        );
      }

      win.on("focus", onWindowFocus);
      win.on("close", (event) => {
        if (!quitting) {
          event.preventDefault();
          win?.hide();
        }
      });
      win.on("closed", () => {
        organizerView = null;
        win = null;
      });
      await win.loadFile(appHtmlPath);
    }

    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    win.webContents.send("mc:state", service.getUiState());

    if (view) {
      setActiveTab("brain", "Organizer");
      win.webContents.send("mc:navigate-view", view);
    } else {
      setActiveTab(workspaceState.activeTab);
    }
  };

  const cleanupOrganizerView = (): void => {
    destroyOrganizerViewOnly();
  };

  const closeForQuit = (): void => {
    quitting = true;
    cleanupOrganizerView();
    if (win && !win.isDestroyed()) {
      win.close();
    }
  };

  return {
    open,
    lockOrSwitchProfile: () => {
      partitionManager.onProfileLockedOrSwitched();
      broadcastWorkspaceState();
    },
    switchActiveProfile: async (profileId: string, boundUserId: string | null) => {
      activeProfileId = profileId;
      activeBoundUserId = boundUserId;
      const partition = partitionManager.setActiveProfile(profileId, boundUserId);
      broadcastWorkspaceState();
      return partition;
    },
    clearProfileOrganizerPartition: async (profileId: string) => {
      return await partitionManager.clearPartitionForProfile(profileId);
    },
    prepareForQuit: () => {
      quitting = true;
    },
    closeForQuit,
    dispose: () => {
      unsubState();
      disposeIpc();
      for (const ch of workspaceChannels) {
        ipc.removeHandler(ch);
      }
      ipc.removeListener?.("mc:organizer-bridge:unread-count", onUnreadCount);
      closeForQuit();
      win = null;
    },
  };
}
