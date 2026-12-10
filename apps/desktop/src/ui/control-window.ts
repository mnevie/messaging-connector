import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConnectorDirection } from "@mnevie/connector-core/ui";
import { BrowserWindow, ipcMain } from "electron";
import type { DesktopHostServiceHandle } from "../runtime/desktop-host-service.js";
import {
  DESKTOP_APP_CAPABILITIES,
  type BrainPauseMode,
  type DesktopAppCapability,
  type DesktopNavView,
  type MemoryExplorerBrowseInput,
  type MemoryExplorerEditPatch,
  type MemoryExplorerMutateInput,
  type MemoryExplorerProvenanceInput,
  type MemoryExplorerScope,
  type MemoryExplorerSearchInput,
  type VaultCollisionChoice,
} from "./ipc-types.js";

export const CONTROL_WINDOW_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
} as const;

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
} {
  const candidates = [
    {
      appHtmlPath: fileURLToPath(new URL("./app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
    {
      appHtmlPath: fileURLToPath(new URL("../../dist/ui/app.html", import.meta.url)),
      preloadPath: fileURLToPath(new URL("../../dist/ui/preload.cjs", import.meta.url)),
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
}

export interface ControlWindowController {
  open(view?: DesktopNavView): Promise<void>;
  closeForQuit(): void;
  dispose(): void;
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
    return service.vaultLifecycle.configureCloudBackupSchedule({
      enabled: assertBoolean(valid["enabled"], "enabled"),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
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
    "evidence",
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

  handle("mc:memory-explorer:get-authority", () => service.memoryExplorer.getAuthority());

  handle("mc:memory-explorer:browse", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const scope = assertMemoryExplorerScope(valid["scope"]);
    const limit = assertOptionalLimit(valid["limit"]);
    const input: MemoryExplorerBrowseInput = {
      scope,
      ...(limit !== undefined ? { limit } : {}),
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
    return service.memoryExplorer.search({
      query: valid["query"],
      ...(scope !== undefined ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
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
      targetKind !== "search_hit"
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
      targetKind,
      targetId,
      ...(evidenceIds !== undefined ? { evidenceIds } : {}),
    };
    return service.memoryExplorer.getProvenance(input);
  });

  handle("mc:memory-explorer:mutate", (rawInput) => {
    const valid = assertPlainRecord(rawInput, "input");
    const action = assertNonEmptyString(valid["action"], "action");
    const targetId = assertNonEmptyString(valid["targetId"], "targetId");

    if (action === "edit") {
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (
        targetKind !== "fact" &&
        targetKind !== "preference" &&
        targetKind !== "routine" &&
        targetKind !== "episode"
      ) {
        throw new TypeError(`Invalid IPC argument "targetKind" for edit.`);
      }
      const rawPatch = assertPlainRecord(valid["patch"], "patch");
      const patch: MemoryExplorerEditPatch = {
        ...(typeof rawPatch["title"] === "string" ? { title: rawPatch["title"] } : {}),
        ...(typeof rawPatch["summary"] === "string" ? { summary: rawPatch["summary"] } : {}),
        ...(typeof rawPatch["occurredAt"] === "string" ? { occurredAt: rawPatch["occurredAt"] } : {}),
        ...(typeof rawPatch["subjectId"] === "string" ? { subjectId: rawPatch["subjectId"] } : {}),
        ...(typeof rawPatch["predicate"] === "string" ? { predicate: rawPatch["predicate"] } : {}),
        ...(typeof rawPatch["objectValue"] === "string" ? { objectValue: rawPatch["objectValue"] } : {}),
        ...(typeof rawPatch["category"] === "string" ? { category: rawPatch["category"] } : {}),
        ...(typeof rawPatch["key"] === "string" ? { key: rawPatch["key"] } : {}),
        ...(typeof rawPatch["value"] === "string" ? { value: rawPatch["value"] } : {}),
        ...(typeof rawPatch["explicit"] === "boolean" ? { explicit: rawPatch["explicit"] } : {}),
        ...(typeof rawPatch["cadence"] === "string" ? { cadence: rawPatch["cadence"] } : {}),
        ...(typeof rawPatch["active"] === "boolean" ? { active: rawPatch["active"] } : {}),
        ...(typeof rawPatch["confidence"] === "number" ? { confidence: rawPatch["confidence"] } : {}),
      };
      const input: MemoryExplorerMutateInput = {
        action: "edit",
        targetKind,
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
      const targetKind = assertNonEmptyString(valid["targetKind"], "targetKind");
      if (
        targetKind !== "fact" &&
        targetKind !== "preference" &&
        targetKind !== "routine" &&
        targetKind !== "relationship" &&
        targetKind !== "episode"
      ) {
        throw new TypeError(`Invalid IPC argument "targetKind" for ${action}.`);
      }
      const claimText =
        typeof valid["claimText"] === "string" && valid["claimText"].trim().length > 0
          ? valid["claimText"]
          : undefined;
      return service.memoryExplorer.mutate({
        action,
        targetKind,
        targetId,
        ...(claimText ? { claimText } : {}),
      });
    }

    if (action === "delete_source") {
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

    throw new TypeError(`Invalid IPC argument "action": unsupported mutation action.`);
  });

  return () => {
    for (const ch of registeredChannels) {
      ipc.removeHandler(ch);
    }
  };
}

export function createControlWindowController(
  service: DesktopHostServiceHandle,
): ControlWindowController {
  const { appHtmlPath, preloadPath } = resolveControlWindowAssetPaths();
  const appFileUrl = pathToFileURL(path.resolve(appHtmlPath)).toString();
  let win: BrowserWindowLike | null = null;
  let quitting = false;

  const disposeIpc = registerControlWindowIpcHandlers(service);

  const unsubState = service.onStateChanged((state) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("mc:state", state);
    }
  });

  const open = async (view?: DesktopNavView): Promise<void> => {
    if (!win || win.isDestroyed()) {
      win = new BrowserWindow({
        width: 980,
        height: 720,
        minWidth: 740,
        minHeight: 540,
        title: "Messaging Connector",
        webPreferences: {
          ...CONTROL_WINDOW_WEB_PREFERENCES,
          preload: preloadPath,
        },
      }) as unknown as BrowserWindowLike;

      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (event, url) => {
        if (!isAllowedControlWindowNavigation(url, appFileUrl)) {
          event.preventDefault();
        }
      });
      win.on("close", (event) => {
        if (!quitting) {
          event.preventDefault();
          win?.hide();
        }
      });
      win.on("closed", () => {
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
      win.webContents.send("mc:navigate-view", view);
    }
  };

  return {
    open,
    closeForQuit: () => {
      quitting = true;
      if (win && !win.isDestroyed()) {
        win.close();
      }
    },
    dispose: () => {
      unsubState();
      disposeIpc();
      quitting = true;
      if (win && !win.isDestroyed()) {
        win.close();
      }
      win = null;
    },
  };
}
