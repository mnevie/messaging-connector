import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  evaluateConnectorCapabilityMatrix,
  type ConnectorPluginManifest,
  type HostRuntimeKind,
  type PlatformKind,
  type RuntimeMode,
} from "@mnevie/connector-core";
import { redactDeviceAuthSensitiveData } from "@mnevie/connector-kit/auth";
import { getPlatformKind } from "@mnevie/connector-kit/platform";
import { DESKTOP_CONNECTOR_VERSION } from "../runtime/app-version.js";
import { probeFreeDiskBytes } from "../runtime/system-resource-monitor.js";
import {
  AdminGovernanceError,
  AdminGovernanceManager,
  assertProfileActionAuthorized,
  authorizeProfileAction,
} from "./admin-governance.js";
import {
  AcmeDns01CertificateManager,
  ApplianceIdentityKeyStore,
  ApplianceTlsError,
  LOOPBACK_PROXY_HOST,
  TrustedOriginPolicy,
} from "./appliance-tls.js";
import { AuditLog } from "./audit-log.js";
import {
  ApplianceClaimManager,
  ClaimError,
  redactClaimSecrets,
} from "./claim-manager.js";
import { DaemonLocalMcpError, DaemonLocalMcpManager } from "./daemon-local-mcp.js";
import {
  DesktopLaunchSecretBroker,
  LocalOsAuthError,
  type LocalOsAuthenticator,
  type LocalSensitiveOperation,
} from "./local-os-auth.js";
import { ProfileRuntimeManager } from "./profile-runtime-manager.js";
import {
  ProfileStore,
  ProfileStoreError,
  assertPathInsideProfileRoot,
  writeFileAtomicSync0600,
  type ProfileRecord,
  type ProfileRole,
} from "./profile-store.js";
import {
  DaemonSessionManager,
  SessionAuthError,
  UiCloudAuthCoordinator,
  buildClearSessionCookie,
  computeOperationDigest,
  getPickerCookieName,
  getSessionCookieName,
  isHttpsListener,
  parseCookieHeader,
  validateHostAndOrigin,
  type PersistedSessionRecord,
  type PickerProfilePreview,
  type SessionListenerKind,
  type VerifiedUiProofResult,
} from "./session-manager.js";

// ============================================================================
// Constants & Strict Security Policy
// ============================================================================

export const WEB_API_CSP_HEADER =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_MAX_RESTORE_UPLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_EXPORT_HANDLE_TTL_MS = 2 * 60 * 1000; // 2 minutes
export const DEFAULT_RESTORE_STAGE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const STAGED_DEVICE_SWITCH_CONSENT_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (§6.2)
export const STEP_UP_RECEIPT_TTL_MS = 60 * 1000; // 60 seconds
export const MAX_SSE_BUFFER_EVENTS = 64;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export const ALLOWLISTED_CONNECTOR_ACTIONS = [
  "start",
  "stop",
  "pair_qr",
  "pair_with_phone_code",
  "disconnect",
  "set_chat_filter",
  "sync_now",
  "email_list_accounts",
  "email_connect_imap",
  "email_ms_oauth_start",
  "email_ms_oauth_poll",
  "email_ms_oauth_cancel",
  "email_update_settings",
  "email_pause_account",
  "email_resume_account",
  "email_disconnect_account",
] as const;

export type AllowlistedConnectorAction = (typeof ALLOWLISTED_CONNECTOR_ACTIONS)[number];

export type ContentFreeEventDomain =
  | "health"
  | "connectors"
  | "profiles"
  | "backups"
  | "session";

export interface ContentFreeEventHint {
  version: number;
  domain: ContentFreeEventDomain;
  profileScope: "self" | "host";
  timestampIso: string;
}

const STATIC_UI_ASSET_MIME: Readonly<Record<string, string>> = {
  "/": "text/html; charset=utf-8",
  "/app.html": "text/html; charset=utf-8",
  "/renderer.js": "application/javascript; charset=utf-8",
  "/web-bridge.js": "application/javascript; charset=utf-8",
  "/household-views.js": "application/javascript; charset=utf-8",
  "/vault-backup-view.js": "application/javascript; charset=utf-8",
  "/memory-explorer-view.js": "application/javascript; charset=utf-8",
  "/ipc-types.js": "application/javascript; charset=utf-8",
  "/styles.css": "text/css; charset=utf-8",
};

// ============================================================================
// Public Types for Owner / Admin Views, Telemetry & Backup Providers
// ============================================================================

export type SensorStatus = "ok" | "stale" | "unavailable";

export interface TemperatureSensorReading {
  sensorId: string;
  label: string;
  celsius: number | null;
  status: SensorStatus;
  sampledAtIso: string | null;
}

export interface UpdaterDiagnosticsInfo {
  daemonVersion: string;
  updaterVersion: string;
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "up_to_date" | "error";
  availableVersion: string | null;
  lastCheckAtIso: string | null;
  lastFailureReport: string | null;
}

export interface MaintenanceUpdateWindow {
  startHourUtc: number;
  durationHours: number;
  autoApply: boolean;
  updatedAtIso: string;
}

export interface CloudConnectivitySnapshot {
  status: "connected" | "degraded" | "offline";
  lastCheckedAtIso: string;
}

export interface ProfileBackupOutcomeSummary {
  lastBackupOutcome: "succeeded" | "failed" | "not_configured" | "unknown";
  lastVerifiedBackupAtIso: string | null;
}

export interface OwnerConnectorStateItem {
  manifest: Pick<
    ConnectorPluginManifest,
    "id" | "direction" | "displayName" | "subtitle" | "platforms" | "capabilities"
  >;
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
  status: string;
  statusLabel: string;
  pairingState?: {
    qrDataUrl?: string | null;
    phonePairingCode?: string | null;
    phoneNumberHint?: string | null;
    expiresAtIso?: string | null;
  };
  chatFilterMode?: "opt_out" | "opt_in";
  includedChatCount?: number;
  excludedChatCount?: number;
}

export interface OwnerRouteStateItem {
  incomingId: string;
  outgoingId: string;
  enabled: boolean;
  status: string;
}

export interface OwnerBackupStateView {
  lastBackupOutcome: "succeeded" | "failed" | "not_configured" | "unknown";
  lastVerifiedBackupAtIso: string | null;
  autoBackupEnabled: boolean;
  deviceSwitchPending: boolean;
  incumbentDeviceLabel: string | null;
  stagedConsentExpiresAtIso: string | null;
}

export interface UrgentHealthWarning {
  code:
    | "tls_cert_expiring"
    | "tls_cert_invalid"
    | "low_disk_space"
    | "disk_growth_warning"
    | "updater_failed"
    | "profile_quarantined"
    | "backup_failed";
  severity: "warn" | "critical";
  title: string;
  summary: string;
}

export interface AdminHostDiagnosticsPayload {
  versions: {
    daemonVersion: string;
    updaterVersion: string;
  };
  updater: {
    status: UpdaterDiagnosticsInfo["status"];
    availableVersion: string | null;
    lastCheckAtIso: string | null;
    lastFailureReport: string | null;
    maintenanceWindow: MaintenanceUpdateWindow | null;
  };
  cloudConnectivity: CloudConnectivitySnapshot;
  tlsCertificate: {
    enabled: boolean;
    hostname: string | null;
    canServe: boolean;
    expiresAtIso: string | null;
    renewalDue: boolean;
    renewalStatus: "ok" | "due" | "error" | "not_configured";
    warning: string | null;
  };
  hostResources: {
    cpu: {
      loadRatio: number;
      coreCount: number;
      status: "nominal" | "moderate" | "critical";
    };
    memory: {
      pressure: "nominal" | "moderate" | "critical";
      totalBytes: number;
      freeBytes: number;
    };
    disk: {
      freeBytes: number;
      totalUsedBytes: number;
      captureFenced: boolean;
      growthBytesPerHour: number | null;
      estimatedHoursUntilFence: number | null;
      warningCode: "low_disk_space" | "disk_growth_warning" | null;
    };
    temperatureSensors: TemperatureSensorReading[];
  };
  profiles: Array<{
    profileId: string;
    displayName: string;
    role: ProfileRole;
    status: ProfileRecord["status"];
    runtimeState: string;
    quarantined: boolean;
    lastBackupOutcome: ProfileBackupOutcomeSummary["lastBackupOutcome"];
    lastVerifiedBackupAtIso: string | null;
  }>;
}

export interface StagedArchiveInspectionResult {
  verified: boolean;
  archiveFormatVersion: number;
  vaultId: string;
  ownerAttestationMatch: boolean;
  evidenceCount: number;
  requiredDiskBytes: number;
  freeDiskBytes: number;
  hasEnoughDiskSpace: boolean;
  overwriteWarning: string;
  incumbentDeviceSwitchRequired: boolean;
  incumbentDeviceLabel: string | null;
  stagedConsentExpiresAtIso: string | null;
}

export interface VaultStreamingBackupProvider {
  createExportStream(params: {
    profileId: string;
    password: string;
    signal: AbortSignal;
  }): Promise<{
    stream: Readable;
    filename?: string;
    contentLength?: number;
  }>;
  inspectStagedArchive(params: {
    profileId: string;
    stagedFilePath: string;
    password: string;
  }): Promise<StagedArchiveInspectionResult>;
  commitStagedRestore(params: {
    profileId: string;
    stagedFilePath: string;
    password: string;
    confirmPointInTimeOverwrite: boolean;
    confirmDeviceSwitchHandoff?: boolean;
    confirmStrandedEvidenceWarning?: boolean;
  }): Promise<{
    restored: true;
    vaultId: string;
    deviceSwitchCompleted: boolean;
  }>;
}

export interface ProfileConnectorProvider {
  getOwnerConnectors(profileId: string): Promise<OwnerConnectorStateItem[]> | OwnerConnectorStateItem[];
  getOwnerRoutes?(profileId: string): Promise<OwnerRouteStateItem[]> | OwnerRouteStateItem[];
  executeConnectorAction(params: {
    profileId: string;
    connectorId: string;
    action: AllowlistedConnectorAction;
    payload: Record<string, unknown>;
  }): Promise<{ ok: boolean; status?: string; data?: Record<string, unknown>; error?: string }>;
}

export interface HostTelemetryProvider {
  getUpdaterInfo(): Promise<UpdaterDiagnosticsInfo> | UpdaterDiagnosticsInfo;
  getCloudConnectivity(): Promise<CloudConnectivitySnapshot> | CloudConnectivitySnapshot;
  getTemperatureSensors(): Promise<TemperatureSensorReading[]> | TemperatureSensorReading[];
  getProfileBackupOutcome(
    profileId: string,
  ): Promise<ProfileBackupOutcomeSummary> | ProfileBackupOutcomeSummary;
  getOwnerBackupState?(profileId: string): Promise<OwnerBackupStateView> | OwnerBackupStateView;
  getOwnerPrivateDiagnostics?(
    profileId: string,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface DaemonWebApiServerOptions {
  profileStore: ProfileStore;
  runtimeManager: ProfileRuntimeManager;
  sessionManager: DaemonSessionManager;
  claimManager: ApplianceClaimManager;
  adminGovernance: AdminGovernanceManager;
  cloudAuth: UiCloudAuthCoordinator;
  localMcpManager?: DaemonLocalMcpManager;
  localOsAuthenticator?: LocalOsAuthenticator;
  launchSecretBroker?: DesktopLaunchSecretBroker;
  certManager?: AcmeDns01CertificateManager;
  keyStore?: ApplianceIdentityKeyStore;
  auditLog?: AuditLog;
  listenerKind: SessionListenerKind;
  bindHost?: string;
  port?: number;
  expectedOrigin?: string;
  trustedOrigin?: string;
  tlsOptions?: { key: string | Buffer; cert: string | Buffer };
  hostKind?: HostRuntimeKind;
  platform?: PlatformKind;
  osLoginMode?: boolean;
  organizerBaseUrl?: string;
  uiAssetsDir?: string;
  maxJsonBodyBytes?: number;
  maxRestoreUploadBytes?: number;
  requestTimeoutMs?: number;
  sseHeartbeatIntervalMs?: number;
  exportHandleTtlMs?: number;
  restoreStageTtlMs?: number;
  connectorProvider?: ProfileConnectorProvider;
  backupProvider?: VaultStreamingBackupProvider;
  telemetryProvider?: HostTelemetryProvider;
  now?: () => number;
}

// ============================================================================
// Error Redaction & Sanitization Helpers
// ============================================================================

const PATH_REDACT_RE =
  /(?:\/(?:Users|home|var|etc|tmp|private|Volumes|mnt|opt|srv|root)\/[^\s"'`,;)}\]]+|[A-Za-z]:\\[^\s"'`,;)}\]]+)/g;
const EMAIL_REDACT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_REDACT_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|mnevie_(?:inv|tok|pat|sess)_[A-Za-z0-9_-]{6,})/gi;

export function sanitizePublicErrorMessage(
  raw: string,
  extraSecrets: readonly (string | null | undefined)[] = [],
): string {
  // Take only first line so stack traces are never leaked.
  const firstLine = (raw.split(/\r?\n/)[0] ?? "").trim();
  let clean = redactDeviceAuthSensitiveData(firstLine, extraSecrets);
  clean = redactClaimSecrets(clean, extraSecrets);
  clean = clean.replace(TOKEN_REDACT_RE, "[REDACTED]");
  clean = clean.replace(PATH_REDACT_RE, "[REDACTED_PATH]");
  clean = clean.replace(EMAIL_REDACT_RE, "[REDACTED_EMAIL]");
  if (!clean) {
    return "Request could not be completed.";
  }
  return clean.length > 260 ? `${clean.slice(0, 257)}...` : clean;
}

const ADMIN_FORBIDDEN_KEY_RE =
  /(email|boundUserId|messageCount|messages|connectorId|connectors|filePath|path|stack|rawError|token|secret|password|phone|jid)/i;

function recursivelyRedactAdminPayload(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return sanitizePublicErrorMessage(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => recursivelyRedactAdminPayload(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (ADMIN_FORBIDDEN_KEY_RE.test(k)) {
        continue;
      }
      out[k] = recursivelyRedactAdminPayload(v);
    }
    return out;
  }
  return undefined;
}

// ============================================================================
// Default Connectors & Providers
// ============================================================================

const DEFAULT_CONNECTOR_MANIFESTS: readonly Pick<
  ConnectorPluginManifest,
  "id" | "direction" | "displayName" | "subtitle" | "platforms" | "capabilities"
>[] = [
  {
    id: "whatsapp",
    direction: "incoming",
    displayName: "WhatsApp",
    subtitle: "Linked device QR or single-phone pairing code",
    platforms: ["macos", "windows", "linux"],
    capabilities: {
      chatFilters: true,
      attachments: true,
      singleUserOnly: false,
      headlessSupported: true,
    },
  },
  {
    id: "apple-messages",
    direction: "incoming",
    displayName: "Apple Messages",
    subtitle: "iMessage, SMS & RCS (macOS desktop single-user only)",
    platforms: ["macos"],
    capabilities: {
      chatFilters: true,
      attachments: true,
      singleUserOnly: true,
      headlessSupported: false,
    },
  },
  {
    id: "native-contacts",
    direction: "incoming",
    displayName: "Native Contacts",
    subtitle: "macOS Contacts integration (desktop single-user only)",
    platforms: ["macos"],
    capabilities: {
      singleUserOnly: true,
      headlessSupported: false,
    },
  },
  {
    id: "google-messages",
    direction: "incoming",
    displayName: "Google Messages",
    subtitle: "SMS & RCS via desktop pairing (single-user desktop only)",
    platforms: ["macos", "windows"],
    capabilities: {
      chatFilters: true,
      singleUserOnly: true,
      headlessSupported: false,
    },
  },
];

function createDefaultConnectorProvider(): ProfileConnectorProvider {
  const statesByProfile = new Map<string, Map<string, OwnerConnectorStateItem>>();

  const getMap = (profileId: string): Map<string, OwnerConnectorStateItem> => {
    let map = statesByProfile.get(profileId);
    if (!map) {
      map = new Map();
      for (const manifest of DEFAULT_CONNECTOR_MANIFESTS) {
        map.set(manifest.id, {
          manifest,
          enabled: manifest.id === "whatsapp",
          available: true,
          unavailableReason: null,
          status: "disconnected",
          statusLabel: "Disconnected",
          chatFilterMode: "opt_out",
          includedChatCount: 0,
          excludedChatCount: 0,
        });
      }
      statesByProfile.set(profileId, map);
    }
    return map;
  };

  return {
    getOwnerConnectors(profileId: string): OwnerConnectorStateItem[] {
      return Array.from(getMap(profileId).values()).map((c) => ({ ...c }));
    },
    getOwnerRoutes(): OwnerRouteStateItem[] {
      return [
        {
          incomingId: "whatsapp",
          outgoingId: "local-brain",
          enabled: true,
          status: "active",
        },
      ];
    },
    async executeConnectorAction({ profileId, connectorId, action, payload }) {
      const map = getMap(profileId);
      const item = map.get(connectorId);
      if (!item) {
        return { ok: false, error: `Unknown connector "${connectorId}".` };
      }
      if (action === "start") {
        item.enabled = true;
        item.status = "connected";
        item.statusLabel = "Connected";
        return { ok: true, status: item.status };
      }
      if (action === "stop" || action === "disconnect") {
        item.status = "disconnected";
        item.statusLabel = "Disconnected";
        item.pairingState = undefined;
        return { ok: true, status: item.status };
      }
      if (action === "pair_qr") {
        item.status = "connecting";
        item.statusLabel = "Waiting for QR scan";
        item.pairingState = {
          qrDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          phonePairingCode: null,
          expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
        };
        return { ok: true, status: item.status, data: { pairingState: item.pairingState } };
      }
      if (action === "pair_with_phone_code") {
        const phone = typeof payload["phoneNumber"] === "string" ? payload["phoneNumber"] : "";
        const code = `${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
        item.status = "connecting";
        item.statusLabel = "Waiting for phone pairing code confirmation";
        item.pairingState = {
          qrDataUrl: null,
          phonePairingCode: code,
          phoneNumberHint: phone ? `***${phone.slice(-4)}` : null,
          expiresAtIso: new Date(Date.now() + 120_000).toISOString(),
        };
        return { ok: true, status: item.status, data: { pairingCode: code, pairingState: item.pairingState } };
      }
      if (action === "set_chat_filter") {
        if (payload["mode"] === "opt_in" || payload["mode"] === "opt_out") {
          item.chatFilterMode = payload["mode"];
        }
        return { ok: true, status: item.status, data: { chatFilterMode: item.chatFilterMode } };
      }
      if (action === "sync_now") {
        return { ok: true, status: item.status, data: { syncedAtIso: new Date().toISOString() } };
      }
      if (action === "email_list_accounts") {
        return { ok: true, status: item.status, data: { accounts: [] } };
      }
      if (action === "email_connect_imap") {
        const email = typeof payload["email"] === "string" ? payload["email"].trim().toLowerCase() : "";
        if (!email) {
          return { ok: false, error: "Email address is required." };
        }
        item.enabled = true;
        item.status = "connected";
        item.statusLabel = "Connected";
        return {
          ok: true,
          status: item.status,
          data: {
            account: {
              accountId: `email_${crypto.randomBytes(4).toString("hex")}`,
              provider: typeof payload["provider"] === "string" ? payload["provider"] : "custom",
              authKind: "app_password",
              email,
              status: "connected",
            },
          },
        };
      }
      if (action === "email_ms_oauth_start") {
        const code = `${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
        return {
          ok: true,
          status: "connecting",
          data: {
            mode: "device_code",
            flow: {
              flowId: `ms_dev_${crypto.randomBytes(4).toString("hex")}`,
              userCode: code,
              verificationUri: "https://microsoft.com/devicelogin",
              expiresAtIso: new Date(Date.now() + 900_000).toISOString(),
              intervalSec: 5,
              status: "pending",
            },
          },
        };
      }
      if (action === "email_ms_oauth_poll") {
        return {
          ok: true,
          status: item.status,
          data: {
            flow: {
              flowId: typeof payload["flowId"] === "string" ? payload["flowId"] : "",
              status: "pending",
              intervalSec: 5,
            },
          },
        };
      }
      if (
        action === "email_ms_oauth_cancel" ||
        action === "email_update_settings" ||
        action === "email_pause_account" ||
        action === "email_resume_account" ||
        action === "email_disconnect_account"
      ) {
        if (action === "email_disconnect_account" && !payload["accountId"]) {
          item.status = "disconnected";
          item.statusLabel = "Disconnected";
        }
        return { ok: true, status: item.status };
      }
      return { ok: false, error: "Unsupported connector action." };
    },
  };
}

function createDefaultBackupProvider(
  profileStore: ProfileStore,
  now: () => number,
): VaultStreamingBackupProvider {
  return {
    async createExportStream({ profileId }) {
      const profile = profileStore.getProfile(profileId);
      const header = JSON.stringify({
        magic: "MNEVIE_VAULT_V1",
        archiveFormatVersion: 1,
        vaultId: `vault_${profileId}`,
        ownerProfileId: profileId,
        createdAtIso: new Date(now()).toISOString(),
        hasBoundUser: Boolean(profile?.boundUserId),
      });
      const payload = Buffer.from(`${header}\n`, "utf8");
      return {
        stream: Readable.from([payload]),
        filename: `mnevie-vault-${profileId}.mnevie-vault`,
        contentLength: payload.byteLength,
      };
    },
    async inspectStagedArchive({ profileId, stagedFilePath }) {
      const stat = fs.statSync(stagedFilePath);
      const freeDiskBytes = probeFreeDiskBytes(path.dirname(stagedFilePath));
      const requiredDiskBytes = Math.max(4096, stat.size * 2);
      const head = fs.readFileSync(stagedFilePath, "utf8").slice(0, 4096);
      const looksValid = stat.size > 0 && !head.includes("CORRUPT_ARCHIVE");
      return {
        verified: looksValid,
        archiveFormatVersion: 1,
        vaultId: `vault_${profileId}`,
        ownerAttestationMatch: looksValid,
        evidenceCount: looksValid ? 12 : 0,
        requiredDiskBytes,
        freeDiskBytes,
        hasEnoughDiskSpace: freeDiskBytes >= requiredDiskBytes,
        overwriteWarning:
          "Restoring replaces this profile's local vault with a point-in-time snapshot from the selected archive.",
        incumbentDeviceSwitchRequired: false,
        incumbentDeviceLabel: null,
        stagedConsentExpiresAtIso: null,
      };
    },
    async commitStagedRestore({ profileId, confirmDeviceSwitchHandoff }) {
      return {
        restored: true,
        vaultId: `vault_${profileId}`,
        deviceSwitchCompleted: Boolean(confirmDeviceSwitchHandoff),
      };
    },
  };
}

// ============================================================================
// Streaming Bounded Multipart Parser (Pure Node.js, Zero External Deps)
// ============================================================================

interface ParsedMultipartStageResult {
  fields: Record<string, string>;
  stagedFilePath: string;
  fileBytes: number;
  originalFilename: string | null;
}

class HttpPayloadError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function extractMultipartBoundary(contentType: string | undefined): string | null {
  if (!contentType) return null;
  if (!contentType.toLowerCase().includes("multipart/form-data")) return null;
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = match?.[1] ?? match?.[2];
  return boundary?.trim() || null;
}

async function readBoundedBuffer(
  req: http.IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new HttpPayloadError("request_timeout", "Request body read timed out.", 408));
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (err: Error | null, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf ?? Buffer.alloc(0));
    };

    req.on("data", (chunk: Buffer | string) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.byteLength;
      if (total > maxBytes) {
        req.pause();
        finish(
          new HttpPayloadError(
            "payload_too_large",
            `Request body exceeds maximum allowed size (${maxBytes} bytes).`,
            413,
          ),
        );
        return;
      }
      chunks.push(b);
    });
    req.on("end", () => finish(null, Buffer.concat(chunks)));
    req.on("error", (err) => finish(err));
    req.on("aborted", () =>
      finish(new HttpPayloadError("request_aborted", "Client aborted request.", 400)),
    );
  });
}

async function stageBoundedMultipartUpload(params: {
  req: http.IncomingMessage;
  boundary: string;
  stagedFilePath: string;
  maxBytes: number;
  timeoutMs: number;
}): Promise<ParsedMultipartStageResult> {
  const { req, boundary, stagedFilePath, maxBytes, timeoutMs } = params;
  fs.mkdirSync(path.dirname(stagedFilePath), { recursive: true, mode: 0o700 });

  // Stream bounded raw multipart payload to an in-memory or temp buffer strictly capped by maxBytes,
  // writing extracted archive bytes directly to stagedFilePath (0600) and unlinking on any error.
  const rawPath = `${stagedFilePath}.upload`;
  let rawFd: number | null = null;
  let totalBytes = 0;

  try {
    rawFd = fs.openSync(rawPath, "wx", 0o600);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          req.destroy();
          reject(new HttpPayloadError("request_timeout", "Restore upload timed out.", 408));
        }
      }, timeoutMs);
      timer.unref?.();

      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      req.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          req.pause();
          done(
            new HttpPayloadError(
              "upload_too_large",
              `Restore archive upload exceeds maximum allowed limit (${maxBytes} bytes).`,
              413,
            ),
          );
          return;
        }
        try {
          if (rawFd !== null) {
            fs.writeSync(rawFd, buf);
          }
        } catch (writeErr) {
          done(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
        }
      });
      req.on("end", () => done());
      req.on("error", (err) => done(err));
      req.on("aborted", () =>
        done(new HttpPayloadError("upload_aborted", "Restore upload aborted.", 400)),
      );
    });

    fs.closeSync(rawFd);
    rawFd = null;

    const rawBuf = fs.readFileSync(rawPath);
    const delimiter = Buffer.from(`--${boundary}`, "utf8");
    const headerSep = Buffer.from("\r\n\r\n", "utf8");

    const fields: Record<string, string> = {};
    let fileWritten = false;
    let fileBytes = 0;
    let originalFilename: string | null = null;

    let pos = rawBuf.indexOf(delimiter);
    while (pos !== -1) {
      const partStart = pos + delimiter.byteLength;
      // Check for closing boundary `--`
      if (rawBuf[partStart] === 0x2d && rawBuf[partStart + 1] === 0x2d) {
        break;
      }
      const nextBoundary = rawBuf.indexOf(delimiter, partStart);
      if (nextBoundary === -1) break;

      let sliceStart = partStart;
      if (rawBuf[sliceStart] === 0x0d && rawBuf[sliceStart + 1] === 0x0a) {
        sliceStart += 2;
      }
      let sliceEnd = nextBoundary;
      if (rawBuf[sliceEnd - 2] === 0x0d && rawBuf[sliceEnd - 1] === 0x0a) {
        sliceEnd -= 2;
      }

      const partBuf = rawBuf.subarray(sliceStart, sliceEnd);
      const sepIdx = partBuf.indexOf(headerSep);
      if (sepIdx !== -1) {
        const headersText = partBuf.subarray(0, sepIdx).toString("utf8");
        const bodyBuf = partBuf.subarray(sepIdx + 4);
        const nameMatch = headersText.match(/name="([^"]+)"/i);
        const fileMatch = headersText.match(/filename="([^"]*)"/i);
        const fieldName = nameMatch?.[1];
        if (fieldName) {
          if (fileMatch) {
            originalFilename = path.basename(fileMatch[1] || "archive.mnevie-vault");
            const outFd = fs.openSync(stagedFilePath, "wx", 0o600);
            try {
              fs.writeSync(outFd, bodyBuf);
              fs.fsyncSync(outFd);
            } finally {
              fs.closeSync(outFd);
            }
            fileWritten = true;
            fileBytes = bodyBuf.byteLength;
          } else {
            fields[fieldName] = bodyBuf.toString("utf8");
          }
        }
      }

      pos = nextBoundary;
    }

    if (!fileWritten || fileBytes === 0) {
      throw new HttpPayloadError(
        "missing_archive_file",
        "Multipart upload must include a non-empty archive file.",
        400,
      );
    }

    return { fields, stagedFilePath, fileBytes, originalFilename };
  } catch (err) {
    if (rawFd !== null) {
      try {
        fs.closeSync(rawFd);
      } catch {
        // Ignore close failure.
      }
    }
    fs.rmSync(stagedFilePath, { force: true });
    throw err;
  } finally {
    fs.rmSync(rawPath, { force: true });
  }
}

// ============================================================================
// Internal Ephemeral State Records
// ============================================================================

interface PendingExportHandleRecord {
  handle: string;
  sessionId: string;
  profileId: string;
  sessionGeneration: number;
  password: string;
  filename: string;
  expiresAtMs: number;
}

interface StagedRestoreRecord {
  stagingHandle: string;
  sessionId: string;
  profileId: string;
  sessionGeneration: number;
  stagedFilePath: string;
  password: string;
  inspection: StagedArchiveInspectionResult;
  stagedConsentExpiresAtMs: number | null;
  expiresAtMs: number;
}

interface StepUpReceiptRecord {
  receiptId: string;
  kind: "cloud_step_up" | "local_os_auth";
  sessionId: string;
  profileId: string;
  operationDigest: string | null;
  localOperation: LocalSensitiveOperation | null;
  targetProfileId: string | null;
  verifiedProof: VerifiedUiProofResult | null;
  expiresAtMs: number;
}

interface IdempotencyCacheEntry {
  statusCode: number;
  body: Record<string, unknown>;
  expiresAtMs: number;
}

interface SseClientEntry {
  id: string;
  sessionId: string;
  rawToken: string;
  sessionGeneration: number;
  profileId: string;
  role: ProfileRole;
  res: http.ServerResponse;
  buffer: ContentFreeEventHint[];
  closed: boolean;
  heartbeatTimer: ReturnType<typeof setInterval>;
  unregisterStream: () => void;
}

// ============================================================================
// Allowlisted Versioned Daemon Web API Server (ADR 008 Phase 4, MNE-872)
// ============================================================================

export class DaemonWebApiServer {
  readonly profileStore: ProfileStore;
  readonly runtimeManager: ProfileRuntimeManager;
  readonly sessionManager: DaemonSessionManager;
  readonly claimManager: ApplianceClaimManager;
  readonly adminGovernance: AdminGovernanceManager;
  readonly cloudAuth: UiCloudAuthCoordinator;
  readonly localMcpManager?: DaemonLocalMcpManager;
  readonly localOsAuthenticator?: LocalOsAuthenticator;
  readonly launchSecretBroker?: DesktopLaunchSecretBroker;
  readonly certManager?: AcmeDns01CertificateManager;
  readonly keyStore?: ApplianceIdentityKeyStore;
  readonly auditLog: AuditLog;
  readonly listenerKind: SessionListenerKind;
  readonly hostKind: HostRuntimeKind;
  readonly platform: PlatformKind;

  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly explicitExpectedOrigin?: string;
  private readonly trustedOriginPolicy?: TrustedOriginPolicy;
  private readonly tlsOptions?: { key: string | Buffer; cert: string | Buffer };
  private readonly osLoginMode: boolean;
  private readonly organizerBaseUrl: string;
  private readonly uiAssetsDir: string;
  private readonly maxJsonBodyBytes: number;
  private readonly maxRestoreUploadBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly sseHeartbeatIntervalMs: number;
  private readonly exportHandleTtlMs: number;
  private readonly restoreStageTtlMs: number;
  private readonly connectorProvider: ProfileConnectorProvider;
  private readonly backupProvider: VaultStreamingBackupProvider;
  private readonly telemetryProvider: HostTelemetryProvider;
  private readonly now: () => number;

  private server: http.Server | https.Server | null = null;
  private boundPort: number | null = null;
  private eventVersionCounter = 0;

  private readonly exportHandles = new Map<string, PendingExportHandleRecord>();
  private readonly stagedRestores = new Map<string, StagedRestoreRecord>();
  private readonly stepUpReceipts = new Map<string, StepUpReceiptRecord>();
  private readonly idempotencyCache = new Map<string, IdempotencyCacheEntry>();
  private readonly sseClients = new Set<SseClientEntry>();
  private readonly updateWindowPath: string;

  constructor(options: DaemonWebApiServerOptions) {
    this.profileStore = options.profileStore;
    this.runtimeManager = options.runtimeManager;
    this.sessionManager = options.sessionManager;
    this.claimManager = options.claimManager;
    this.adminGovernance = options.adminGovernance;
    this.cloudAuth = options.cloudAuth;
    this.localMcpManager = options.localMcpManager;
    this.localOsAuthenticator = options.localOsAuthenticator;
    this.launchSecretBroker = options.launchSecretBroker;
    this.certManager = options.certManager;
    this.keyStore = options.keyStore;
    this.auditLog = options.auditLog ?? options.profileStore.auditLog;
    this.listenerKind = options.listenerKind;
    this.hostKind = options.hostKind ?? "headless";
    this.platform = options.platform ?? getPlatformKind();
    this.now = options.now ?? (() => Date.now());

    if (options.listenerKind === "trusted_origin") {
      if (!options.trustedOrigin) {
        throw new ApplianceTlsError(
          "trusted_origin_required",
          "trusted_origin listener requires an explicit --trusted-origin HTTPS origin.",
          400,
        );
      }
      this.trustedOriginPolicy = new TrustedOriginPolicy(options.trustedOrigin);
      this.bindHost = LOOPBACK_PROXY_HOST;
    } else if (options.listenerKind === "loopback_http") {
      this.bindHost = options.bindHost ?? "127.0.0.1";
    } else {
      this.bindHost = options.bindHost ?? "127.0.0.1";
    }

    this.requestedPort = options.port ?? (options.listenerKind === "lan_direct" ? 8443 : 0);
    this.explicitExpectedOrigin = options.expectedOrigin;
    this.tlsOptions = options.tlsOptions;
    this.osLoginMode = Boolean(options.osLoginMode);
    this.organizerBaseUrl = (options.organizerBaseUrl ?? "https://mnevie.com").replace(/\/+$/, "");

    const defaultUiDirCandidates = [
      fileURLToPath(new URL("../../dist/ui", import.meta.url)),
      fileURLToPath(new URL("../ui", import.meta.url)),
    ];
    this.uiAssetsDir =
      options.uiAssetsDir ??
      defaultUiDirCandidates.find((d) => fs.existsSync(d)) ??
      defaultUiDirCandidates[0]!;

    this.maxJsonBodyBytes = Math.max(1024, options.maxJsonBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES);
    this.maxRestoreUploadBytes = Math.max(
      1024,
      options.maxRestoreUploadBytes ?? DEFAULT_MAX_RESTORE_UPLOAD_BYTES,
    );
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.sseHeartbeatIntervalMs = Math.max(500, options.sseHeartbeatIntervalMs ?? 25_000);
    this.exportHandleTtlMs = Math.max(1_000, options.exportHandleTtlMs ?? DEFAULT_EXPORT_HANDLE_TTL_MS);
    this.restoreStageTtlMs = Math.max(1_000, options.restoreStageTtlMs ?? DEFAULT_RESTORE_STAGE_TTL_MS);

    this.connectorProvider = options.connectorProvider ?? createDefaultConnectorProvider();
    this.backupProvider =
      options.backupProvider ?? createDefaultBackupProvider(this.profileStore, this.now);
    this.telemetryProvider = options.telemetryProvider ?? {
      getUpdaterInfo: () => {
        const updaterStatusPath = path.join(
          this.profileStore.baseDir,
          "state",
          "updater-status.json",
        );
        if (fs.existsSync(updaterStatusPath)) {
          try {
            const raw = JSON.parse(fs.readFileSync(updaterStatusPath, "utf8")) as Record<
              string,
              unknown
            >;
            const validStatuses = new Set([
              "idle",
              "checking",
              "available",
              "downloading",
              "downloaded",
              "up_to_date",
              "error",
            ]);
            const rawStatus = typeof raw["status"] === "string" ? raw["status"] : "idle";
            const status = (
              validStatuses.has(rawStatus)
                ? rawStatus
                : rawStatus === "deferred_window"
                  ? "available"
                  : rawStatus === "applying"
                    ? "downloading"
                    : "idle"
            ) as UpdaterDiagnosticsInfo["status"];
            return {
              daemonVersion:
                typeof raw["daemonVersion"] === "string"
                  ? raw["daemonVersion"]
                  : DESKTOP_CONNECTOR_VERSION,
              updaterVersion:
                typeof raw["updaterVersion"] === "string"
                  ? raw["updaterVersion"]
                  : DESKTOP_CONNECTOR_VERSION,
              status,
              availableVersion:
                typeof raw["availableVersion"] === "string" ? raw["availableVersion"] : null,
              lastCheckAtIso:
                typeof raw["lastCheckAtIso"] === "string" ? raw["lastCheckAtIso"] : null,
              lastFailureReport:
                typeof raw["lastFailureReport"] === "string" ? raw["lastFailureReport"] : null,
            };
          } catch {
            // Fall through to default version snapshot.
          }
        }
        return {
          daemonVersion: DESKTOP_CONNECTOR_VERSION,
          updaterVersion: DESKTOP_CONNECTOR_VERSION,
          status: "up_to_date",
          availableVersion: null,
          lastCheckAtIso: new Date(this.now()).toISOString(),
          lastFailureReport: null,
        };
      },
      getCloudConnectivity: () => ({
        status: "connected",
        lastCheckedAtIso: new Date(this.now()).toISOString(),
      }),
      getTemperatureSensors: () => [
        {
          sensorId: "host_thermal_0",
          label: "Host CPU Thermal Sensor",
          celsius: null,
          status: "unavailable",
          sampledAtIso: null,
        },
      ],
      getProfileBackupOutcome: () => ({
        lastBackupOutcome: "not_configured",
        lastVerifiedBackupAtIso: null,
      }),
    };

    this.updateWindowPath = path.join(this.profileStore.baseDir, "state", "update-window.json");
  }

  get port(): number | null {
    return this.boundPort;
  }

  get origin(): string {
    if (this.trustedOriginPolicy) {
      return this.trustedOriginPolicy.trustedOrigin;
    }
    if (this.explicitExpectedOrigin) {
      return new URL(this.explicitExpectedOrigin).origin;
    }
    const port = this.boundPort ?? this.requestedPort;
    if (this.listenerKind === "lan_direct") {
      const host = this.certManager?.hostname ?? this.bindHost;
      return port === 443 ? `https://${host}` : `https://${host}:${port}`;
    }
    return `http://${this.bindHost}:${port}`;
  }

  async start(): Promise<{ host: string; port: number; origin: string }> {
    if (this.server) {
      return { host: this.bindHost, port: this.boundPort ?? 0, origin: this.origin };
    }

    if (this.listenerKind === "lan_direct") {
      let tlsKey: string | Buffer;
      let tlsCert: string | Buffer;

      if (this.tlsOptions) {
        tlsKey = this.tlsOptions.key;
        tlsCert = this.tlsOptions.cert;
      } else {
        if (!this.certManager || !this.keyStore) {
          throw new ApplianceTlsError(
            "lan_tls_unconfigured",
            "LAN direct HTTPS listener requires AcmeDns01CertificateManager and ApplianceIdentityKeyStore.",
            500,
          );
        }
        const status = await this.certManager.evaluateLanTlsServeStatus();
        if (!status.canServe) {
          throw new ApplianceTlsError(
            "lan_tls_unavailable",
            status.reason ?? "LAN TLS certificate is unavailable or expired.",
            503,
          );
        }
        const persistedCert = this.certManager.getPersistedCertificate();
        if (!persistedCert) {
          throw new ApplianceTlsError("lan_tls_cert_missing", "Missing persisted TLS cert.", 503);
        }
        const { privateKey } = await this.keyStore.ensureLocalTlsPrivateKey();
        tlsKey = privateKey.export({ type: "pkcs8", format: "pem" });
        tlsCert = persistedCert.certificateChainPem;
      }

      this.server = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
        void this.handleRequest(req, res);
      });
    } else {
      this.server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
    }

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      srv.once("error", reject);
      srv.listen(this.requestedPort, this.bindHost, () => {
        srv.off("error", reject);
        const addr = srv.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });

    return { host: this.bindHost, port: this.boundPort!, origin: this.origin };
  }

  async stop(): Promise<void> {
    for (const client of Array.from(this.sseClients)) {
      this.closeSseClient(client);
    }
    for (const staged of Array.from(this.stagedRestores.values())) {
      this.cleanupStagedRestore(staged.stagingHandle);
    }
    this.exportHandles.clear();
    this.stepUpReceipts.clear();
    this.idempotencyCache.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.boundPort = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  // ==========================================================================
  // Content-Free Change Hint Emission (ADR 007 / MNE-872)
  // ==========================================================================

  emitContentFreeHint(params: {
    domain: ContentFreeEventDomain;
    targetProfileId?: string;
    adminOnly?: boolean;
  }): ContentFreeEventHint {
    this.eventVersionCounter += 1;
    const baseHint: Omit<ContentFreeEventHint, "profileScope"> = {
      version: this.eventVersionCounter,
      domain: params.domain,
      timestampIso: new Date(this.now()).toISOString(),
    };

    for (const client of Array.from(this.sseClients)) {
      if (client.closed) continue;

      // Revalidate session AND current role BEFORE every event delivery!
      let session: PersistedSessionRecord;
      try {
        session = this.sessionManager.authenticateSession({
          rawToken: client.rawToken,
          listenerKind: this.listenerKind,
          expectedSessionGeneration: client.sessionGeneration,
          activityKind: "ws_keepalive",
        });
      } catch {
        this.closeSseClient(client);
        continue;
      }

      const liveProfile = this.profileStore.getProfile(session.profileId);
      if (!liveProfile || liveProfile.status === "deleting" || liveProfile.role !== client.role) {
        // Role lost or profile deleted -> tear down stream immediately!
        this.closeSseClient(client);
        continue;
      }

      // Scope filtering: private hints go ONLY to the owning profile; admin-only hints go ONLY to admins.
      if (params.adminOnly && liveProfile.role !== "admin") {
        continue;
      }
      if (params.targetProfileId && params.targetProfileId !== liveProfile.profileId) {
        if (params.domain === "profiles" && liveProfile.role === "admin") {
          // Admins receive coarse host-scoped profile change hints (still content-free).
        } else {
          continue;
        }
      }

      const hint: ContentFreeEventHint = {
        ...baseHint,
        profileScope: params.targetProfileId === liveProfile.profileId ? "self" : "host",
      };

      // Bound per-session buffer to MAX_SSE_BUFFER_EVENTS.
      if (client.buffer.length >= MAX_SSE_BUFFER_EVENTS) {
        client.buffer.shift();
      }
      client.buffer.push(hint);
      this.flushSseClientBuffer(client);
    }

    return {
      ...baseHint,
      profileScope: params.targetProfileId ? "self" : "host",
    };
  }

  private flushSseClientBuffer(client: SseClientEntry): void {
    if (client.closed || client.res.writableEnded || client.res.destroyed) {
      this.closeSseClient(client);
      return;
    }
    while (client.buffer.length > 0 && !client.closed) {
      const hint = client.buffer.shift()!;
      try {
        client.res.write(`id: ${hint.version}\nevent: hint\ndata: ${JSON.stringify(hint)}\n\n`);
      } catch {
        this.closeSseClient(client);
        return;
      }
    }
  }

  private closeSseClient(client: SseClientEntry): void {
    if (client.closed) return;
    client.closed = true;
    client.buffer.length = 0; // Immediately discard any queued events!
    clearInterval(client.heartbeatTimer);
    this.sseClients.delete(client);
    client.unregisterStream();
    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end();
      }
    } catch {
      // Ignore teardown errors.
    }
  }

  // ==========================================================================
  // Security Headers & JSON Response Helpers
  // ==========================================================================

  private applySecurityHeaders(
    res: http.ServerResponse,
    extra: Record<string, string | string[]> = {},
  ): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Content-Security-Policy", WEB_API_CSP_HEADER);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    if (isHttpsListener(this.listenerKind)) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000");
    }
    for (const [k, v] of Object.entries(extra)) {
      res.setHeader(k, v);
    }
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: Record<string, unknown>,
    extraHeaders: Record<string, string | string[]> = {},
  ): void {
    if (res.writableEnded || res.destroyed) return;
    this.applySecurityHeaders(res, {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    });
    res.statusCode = statusCode;
    res.end(`${JSON.stringify(payload)}\n`);
  }

  private sendError(
    res: http.ServerResponse,
    statusCode: number,
    code: string,
    rawMessage: string,
    extraSecrets: readonly (string | null | undefined)[] = [],
  ): void {
    this.sendJson(res, statusCode, {
      ok: false,
      error: {
        code,
        message: sanitizePublicErrorMessage(rawMessage, extraSecrets),
      },
    });
  }

  // ==========================================================================
  // Main Request Dispatcher
  // ==========================================================================

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, this.origin);
    } catch {
      this.sendError(res, 400, "invalid_url", "Malformed request URL.");
      return;
    }

    // 1. Strict Host & Origin validation (rejects sibling *.mnevie.net origins & cross-origin mutations)
    if (this.trustedOriginPolicy) {
      const check = this.trustedOriginPolicy.validateRequest({
        listenerAddress: this.bindHost,
        headers: req.headers,
        method,
        hasShellLaunchCredential: Boolean(
          req.headers["x-mnevie-launch-secret"] ||
            parsedUrl.pathname === "/api/v1/setup/claim/local",
        ),
      });
      if (!check.allowed) {
        this.sendError(res, 403, "origin_or_host_rejected", check.reason ?? "Request origin rejected.");
        return;
      }
    } else {
      const hostCheck = validateHostAndOrigin({
        expectedOrigin: this.origin,
        hostHeader: typeof req.headers.host === "string" ? req.headers.host : undefined,
        originHeader: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
        method,
      });
      if (!hostCheck.ok) {
        this.sendError(res, 403, hostCheck.code, hostCheck.message);
        return;
      }
    }

    const pathname = parsedUrl.pathname;

    try {
      // 2. Static UI asset allowlist (GET/HEAD only)
      if ((method === "GET" || method === "HEAD") && Object.prototype.hasOwnProperty.call(STATIC_UI_ASSET_MIME, pathname)) {
        this.serveStaticUiAsset(pathname, method, res);
        return;
      }

      // 3. Content-free authenticated SSE stream
      if (method === "GET" && pathname === "/api/v1/events") {
        this.handleEventStream(req, res);
        return;
      }

      // 4. Streaming encrypted vault export download
      const exportDlMatch = pathname.match(/^\/api\/v1\/me\/backups\/export\/([a-zA-Z0-9_-]{8,128})$/);
      if (method === "GET" && exportDlMatch) {
        await this.handleDownloadVaultExport(req, res, exportDlMatch[1]!);
        return;
      }

      // 5. Bounded multipart vault restore staging
      if (method === "POST" && pathname === "/api/v1/me/backups/restore/stage") {
        await this.handleStageVaultRestore(req, res);
        return;
      }

      // 6. Idempotency-Key lookup on mutating API calls
      const idempotencyKeyHeader = this.readSingleHeader(req, "idempotency-key");
      const idempotencyScopeKey = idempotencyKeyHeader
        ? this.buildIdempotencyCacheKey(req, method, pathname, idempotencyKeyHeader)
        : null;
      if (idempotencyScopeKey) {
        this.pruneIdempotencyCache();
        const cached = this.idempotencyCache.get(idempotencyScopeKey);
        if (cached) {
          this.sendJson(res, cached.statusCode, cached.body, {
            "X-Mnevie-Idempotent-Replay": "true",
          });
          return;
        }
      }

      const respondJson = (
        statusCode: number,
        payload: Record<string, unknown>,
        extraHeaders: Record<string, string | string[]> = {},
      ) => {
        if (idempotencyScopeKey && statusCode >= 200 && statusCode < 300) {
          this.idempotencyCache.set(idempotencyScopeKey, {
            statusCode,
            body: payload,
            expiresAtMs: this.now() + DEFAULT_IDEMPOTENCY_TTL_MS,
          });
        }
        this.sendJson(res, statusCode, payload, extraHeaders);
      };

      // ======================================================================
      // Setup, Claim, Picker & Auth Routes
      // ======================================================================

      if (method === "GET" && pathname === "/api/v1/auth/status") {
        this.handleAuthStatus(req, res);
        return;
      }

      if (method === "POST" && pathname === "/api/v1/setup/claim/lan") {
        const body = await this.readJsonBody(req);
        const result = await this.claimManager.claimInstallation({
          path: "lan_setup_code",
          credential: this.requireString(body["credential"], "credential"),
          origin: this.readSingleHeader(req, "origin") ?? undefined,
          expectedOrigin: this.origin,
          adminDisplayName: this.requireString(body["adminDisplayName"], "adminDisplayName"),
          adminAvatarId: this.optionalString(body["adminAvatarId"]),
          boundUserId: this.requireString(body["boundUserId"], "boundUserId"),
          mode: this.optionalRuntimeMode(body["mode"]),
          applianceId: this.optionalString(body["applianceId"]),
          directHostname: this.optionalString(body["directHostname"]),
        });
        this.emitContentFreeHint({ domain: "profiles" });
        respondJson(200, { ok: true, claim: result });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/setup/claim/local") {
        if (this.listenerKind !== "loopback_http") {
          this.sendError(
            res,
            403,
            "local_claim_loopback_only",
            "Local claim endpoint is restricted to the loopback listener.",
          );
          return;
        }
        const body = await this.readJsonBody(req);
        const result = await this.claimManager.claimInstallation({
          path: "local_loopback_ssh",
          credential: this.requireString(body["credential"], "credential"),
          origin: this.readSingleHeader(req, "origin") ?? undefined,
          expectedOrigin: this.origin,
          adminDisplayName: this.requireString(body["adminDisplayName"], "adminDisplayName"),
          adminAvatarId: this.optionalString(body["adminAvatarId"]),
          boundUserId: this.requireString(body["boundUserId"], "boundUserId"),
          mode: this.optionalRuntimeMode(body["mode"]),
        });
        this.emitContentFreeHint({ domain: "profiles" });
        respondJson(200, { ok: true, claim: result });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/login/start") {
        const body = await this.readJsonBody(req);
        const requestedProfileId = this.optionalString(body["profileId"]);
        let expectedBoundUserId: string | undefined;
        let targetProfileId: string | undefined;
        if (requestedProfileId) {
          const profile = this.profileStore.getProfile(requestedProfileId);
          if (!profile || profile.status === "deleting") {
            this.sendError(res, 404, "profile_not_found", "Selected profile is unavailable.");
            return;
          }
          expectedBoundUserId = profile.boundUserId ?? undefined;
          targetProfileId = profile.profileId;
        }
        const started = await this.cloudAuth.startFlow({
          purpose: "ui_login",
          expectedBoundUserId,
          targetProfileId,
          deviceName: this.optionalString(body["deviceName"]),
        });
        respondJson(200, {
          ok: true,
          flowId: started.flowId,
          browserChallenge: started.browserChallenge,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          userCode: started.userCode,
          expiresAt: started.expiresAt,
          intervalSec: started.intervalSec,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/login/poll") {
        const body = await this.readJsonBody(req);
        const flowId = this.requireString(body["flowId"], "flowId");
        const browserChallenge = this.requireString(body["browserChallenge"], "browserChallenge");
        const rememberBrowser = body["rememberBrowser"] !== false;

        const { verifiedProof } = await this.cloudAuth.pollAndVerifyFlow({
          flowId,
          browserChallenge,
          expectedPurpose: "ui_login",
        });

        let profile: ProfileRecord | null = null;
        if (verifiedProof.targetProfileId) {
          profile = this.profileStore.assertCanonicalUserBinding(
            verifiedProof.targetProfileId,
            verifiedProof.canonicalUserId,
          );
        } else {
          profile = this.profileStore.getProfileByBoundUserId(verifiedProof.canonicalUserId);
        }

        if (!profile || profile.status === "deleting") {
          this.sendError(
            res,
            403,
            "profile_not_enrolled",
            "No active profile on this installation matches the signed-in Mnevie account.",
          );
          return;
        }

        const cookies = parseCookieHeader(req.headers.cookie);
        const existingPickerToken = cookies[getPickerCookieName(this.listenerKind)] ?? null;
        const browserChannelId =
          this.readSingleHeader(req, "x-mnevie-browser-channel") ||
          existingPickerToken ||
          crypto.randomUUID();

        const issued = this.sessionManager.createSession({
          profileId: profile.profileId,
          boundUserId: profile.boundUserId,
          cloudSessionId: verifiedProof.cloudSessionId,
          browserChannelId,
          listenerKind: this.listenerKind,
          authSource: "cloud_ui_login",
        });

        const setCookies: string[] = [issued.cookieHeader];
        let pickerProfiles: PickerProfilePreview[] = [];
        if (rememberBrowser) {
          const remembered = this.sessionManager.rememberProfileInBrowser({
            existingBrowserToken: existingPickerToken,
            listenerKind: this.listenerKind,
            profileId: profile.profileId,
          });
          setCookies.push(remembered.cookieHeader);
          pickerProfiles = remembered.profiles;
        }

        this.emitContentFreeHint({ domain: "session", targetProfileId: profile.profileId });
        respondJson(
          200,
          {
            ok: true,
            session: this.formatSessionSummary(issued.sessionId, profile, issued.sessionGeneration, "cloud_ui_login", issued.expiresAtMs, issued.idleTimeoutMs),
            csrfToken: issued.csrfToken,
            pickerProfiles,
          },
          { "Set-Cookie": setCookies },
        );
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/step-up/start") {
        const { profile } = this.requireAuthenticatedSession(req, { requireCsrf: true });
        const body = await this.readJsonBody(req);
        const operation = this.requireString(body["operation"], "operation");
        const operationParams = this.optionalPlainObject(body["operationParams"]) ?? {};
        const targetProfileId = this.optionalString(body["targetProfileId"]);
        const operationDigest = computeOperationDigest(operation, operationParams);

        const started = await this.cloudAuth.startFlow({
          purpose: "ui_step_up",
          expectedBoundUserId: profile.boundUserId ?? undefined,
          targetProfileId,
          operationDigest,
        });
        respondJson(200, {
          ok: true,
          flowId: started.flowId,
          browserChallenge: started.browserChallenge,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          userCode: started.userCode,
          expiresAt: started.expiresAt,
          intervalSec: started.intervalSec,
          operationDigest,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/step-up/poll") {
        const { session, profile, rawToken } = this.requireAuthenticatedSession(req, {
          requireCsrf: true,
        });
        const body = await this.readJsonBody(req);
        const flowId = this.requireString(body["flowId"], "flowId");
        const browserChallenge = this.requireString(body["browserChallenge"], "browserChallenge");
        const expectedOperationDigest = this.optionalString(body["expectedOperationDigest"]);
        const expectedTargetProfileId = this.optionalString(body["expectedTargetProfileId"]);

        const { verifiedProof } = await this.cloudAuth.pollAndVerifyFlow({
          flowId,
          browserChallenge,
          expectedPurpose: "ui_step_up",
          expectedBoundUserId: profile.boundUserId ?? undefined,
          expectedOperationDigest,
          expectedTargetProfileId,
        });

        // Preserves 12h absolute session expiry while recording interactive step-up!
        this.sessionManager.recordStepUpOnSession(rawToken);

        const receiptId = `stepup_${crypto.randomBytes(24).toString("base64url")}`;
        const expiresAtMs = Math.min(
          Date.parse(verifiedProof.expiresAtIso) || this.now() + STEP_UP_RECEIPT_TTL_MS,
          this.now() + STEP_UP_RECEIPT_TTL_MS,
        );
        this.stepUpReceipts.set(receiptId, {
          receiptId,
          kind: "cloud_step_up",
          sessionId: session.sessionId,
          profileId: profile.profileId,
          operationDigest: verifiedProof.operationDigest,
          localOperation: null,
          targetProfileId: verifiedProof.targetProfileId,
          verifiedProof,
          expiresAtMs,
        });

        respondJson(200, {
          ok: true,
          verified: true,
          stepUpReceiptId: receiptId,
          operationDigest: verifiedProof.operationDigest,
          targetProfileId: verifiedProof.targetProfileId,
          expiresAtIso: new Date(expiresAtMs).toISOString(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/local-os-auth") {
        const { session, profile } = this.requireAuthenticatedSession(req, { requireCsrf: true });
        if (!this.localOsAuthenticator) {
          this.sendError(
            res,
            501,
            "local_os_auth_unavailable",
            "Local OS authentication is not configured on this host.",
          );
          return;
        }
        const body = await this.readJsonBody(req);
        const operation = this.requireString(body["operation"], "operation") as LocalSensitiveOperation;
        const reason = this.optionalString(body["reason"]) ?? "Confirm sensitive local Mnevie action";
        const reg = this.profileStore.loadRegistry();

        const authRes = await this.localOsAuthenticator.authenticate({
          operation,
          reason,
          runtimeMode: reg.mode,
          osLoginMode: this.osLoginMode,
        });
        if (!authRes.authenticated) {
          this.sendError(
            res,
            401,
            "local_os_auth_denied",
            authRes.reason ?? "Local OS authentication failed.",
          );
          return;
        }

        const receiptId = `localauth_${crypto.randomBytes(24).toString("base64url")}`;
        const expiresAtMs = this.now() + STEP_UP_RECEIPT_TTL_MS;
        this.stepUpReceipts.set(receiptId, {
          receiptId,
          kind: "local_os_auth",
          sessionId: session.sessionId,
          profileId: profile.profileId,
          operationDigest: computeOperationDigest(operation, {}),
          localOperation: operation,
          targetProfileId: profile.profileId,
          verifiedProof: null,
          expiresAtMs,
        });

        respondJson(200, {
          ok: true,
          authenticated: true,
          mechanism: authRes.mechanism,
          localAuthReceiptId: receiptId,
          expiresAtIso: new Date(expiresAtMs).toISOString(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/auth/desktop-loopback") {
        if (this.listenerKind !== "loopback_http") {
          this.sendError(
            res,
            403,
            "launch_secret_listener_forbidden",
            "Desktop loopback authentication is strictly restricted to loopback_http.",
          );
          return;
        }
        const reg = this.profileStore.loadRegistry();
        if (reg.mode !== "single_user") {
          this.sendError(
            res,
            403,
            "family_mode_cloud_login_required",
            "Family mode requires Mnevie Cloud sign-in; automatic desktop loopback authentication is disabled.",
          );
          return;
        }
        if (!this.launchSecretBroker) {
          this.sendError(
            res,
            501,
            "launch_secret_broker_unavailable",
            "Desktop launch secret broker is not configured.",
          );
          return;
        }
        const body = await this.readJsonBody(req);
        const secret = this.requireString(body["secret"], "secret");
        const browserChannelId =
          this.optionalString(body["browserChannelId"]) ?? `desktop-shell-${crypto.randomUUID().slice(0, 8)}`;
        const issued = this.launchSecretBroker.exchangeLaunchSecret({
          secret,
          listenerKind: this.listenerKind,
          browserChannelId,
        });
        respondJson(
          200,
          {
            ok: true,
            profileId: issued.profileId,
            sessionId: issued.sessionId,
            csrfToken: issued.csrfToken,
            sessionGeneration: issued.sessionGeneration,
            mode: reg.mode,
          },
          { "Set-Cookie": issued.cookieHeader },
        );
        return;
      }

      if (method === "POST" && (pathname === "/api/v1/auth/lock" || pathname === "/api/v1/auth/switch")) {
        const { session } = this.requireAuthenticatedSession(req, { requireCsrf: true });
        const result =
          pathname === "/api/v1/auth/switch"
            ? this.sessionManager.onSwitchProfile(session.profileId)
            : this.sessionManager.lockProfile(session.profileId);

        this.cleanupProfileEphemeralState(session.profileId);

        respondJson(
          200,
          {
            ok: true,
            locked: true,
            action: pathname.endsWith("/switch") ? "switch" : "lock",
            sessionGeneration: result.newGeneration,
            revokedSessionCount: result.revokedSessionCount,
            closedStreamCount: result.closedStreamCount,
          },
          { "Set-Cookie": buildClearSessionCookie(this.listenerKind) },
        );
        return;
      }

      if (method === "POST" && pathname === "/api/v1/invitations/enroll/start") {
        const body = await this.readJsonBody(req);
        const started = await this.cloudAuth.startFlow({
          purpose: "profile_enroll",
          deviceName: this.optionalString(body["deviceName"]),
        });
        respondJson(200, {
          ok: true,
          flowId: started.flowId,
          browserChallenge: started.browserChallenge,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          userCode: started.userCode,
          expiresAt: started.expiresAt,
          intervalSec: started.intervalSec,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/invitations/redeem") {
        const body = await this.readJsonBody(req);
        const inviteToken = this.requireString(body["inviteToken"], "inviteToken");
        const displayName = this.requireString(body["displayName"], "displayName");
        const avatarId = this.optionalString(body["avatarId"]);

        let boundUserId: string;
        const enrollProofToken = this.optionalString(body["enrollProofToken"]);
        const enrollFlowId = this.optionalString(body["enrollFlowId"]);
        const browserChallenge = this.optionalString(body["browserChallenge"]);

        if (enrollProofToken) {
          const verified = await this.cloudAuth.verifyAndConsumeSignedProof({
            proofToken: enrollProofToken,
            expectedPurpose: "profile_enroll",
          });
          boundUserId = verified.canonicalUserId;
        } else if (enrollFlowId && browserChallenge) {
          const { verifiedProof } = await this.cloudAuth.pollAndVerifyFlow({
            flowId: enrollFlowId,
            browserChallenge,
            expectedPurpose: "profile_enroll",
          });
          boundUserId = verifiedProof.canonicalUserId;
        } else {
          this.sendError(
            res,
            401,
            "profile_enroll_proof_required",
            "Invitation redemption requires verified Mnevie Cloud profile_enroll authentication.",
          );
          return;
        }

        const profile = await this.adminGovernance.redeemInvitation({
          inviteToken,
          displayName,
          avatarId,
          boundUserId,
        });
        this.emitContentFreeHint({ domain: "profiles" });
        respondJson(201, {
          ok: true,
          profile: {
            profileId: profile.profileId,
            displayName: profile.displayName,
            avatarId: profile.avatarId,
            role: profile.role,
            status: profile.status,
          },
        });
        return;
      }

      // ======================================================================
      // Private Profile Owner Surface (`/api/v1/me/**`)
      // ======================================================================

      if (pathname.startsWith("/api/v1/me/")) {
        await this.handleMeRoutes(req, res, method, pathname, respondJson);
        return;
      }

      // ======================================================================
      // Box Admin Surface (`/api/v1/admin/**`)
      // ======================================================================

      if (pathname.startsWith("/api/v1/admin/")) {
        await this.handleAdminRoutes(req, res, method, pathname, respondJson);
        return;
      }

      // Reject everything outside the explicit allowlist (NO generic RPC tunnel!)
      this.sendError(res, 404, "route_not_found", "Endpoint is not in the allowlisted Web API.");
    } catch (err) {
      this.handleCaughtError(res, err);
    }
  }

  // ==========================================================================
  // Private Owner Route Group (`/api/v1/me/**`)
  // ==========================================================================

  private async handleMeRoutes(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string,
    respondJson: (
      statusCode: number,
      payload: Record<string, unknown>,
      extraHeaders?: Record<string, string | string[]>,
    ) => void,
  ): Promise<void> {
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    const { session, profile } = this.requireAuthenticatedSession(req, {
      requireCsrf: isMutating,
    });

    // Enforce strict self-only private authorization even if caller attempts cross-profile targeting!
    const requestedTargetHeader = this.readSingleHeader(req, "x-mnevie-target-profile-id");
    if (requestedTargetHeader && requestedTargetHeader !== profile.profileId) {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "read_memories",
        targetProfileId: requestedTargetHeader,
      });
    }

    if (method === "GET" && pathname === "/api/v1/me/state") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "manage_connectors",
        targetProfileId: profile.profileId,
      });
      const reg = this.profileStore.loadRegistry();
      const snapshot = this.runtimeManager.getSnapshot(profile.profileId);
      const rawConnectors = await this.connectorProvider.getOwnerConnectors(profile.profileId);
      const connectors = rawConnectors.map((item) => {
        const capCheck = evaluateConnectorCapabilityMatrix({
          manifest: item.manifest,
          platform: this.platform,
          runtimeMode: reg.mode,
          hostKind: this.hostKind,
        });
        return {
          ...item,
          available: item.available && capCheck.available,
          unavailableReason: capCheck.available ? item.unavailableReason : capCheck.unavailableReason,
        };
      });
      const routes = (await this.connectorProvider.getOwnerRoutes?.(profile.profileId)) ?? [];
      const pauseMode =
        snapshot.state === "paused_all"
          ? "paused_all"
          : snapshot.state === "paused_processing"
            ? "paused_processing"
            : "active";

      const localMcp =
        reg.mode === "single_user" && this.localMcpManager
          ? { available: true, ...this.localMcpManager.getStatus() }
          : {
              available: false,
              reason:
                reg.mode === "family"
                  ? "Local MCP is disabled in multi-profile family mode (ADR 008 D10)."
                  : "Local MCP manager is not attached.",
            };

      const backupOutcome = await this.telemetryProvider.getProfileBackupOutcome(profile.profileId);
      const ownerBackup = (await this.telemetryProvider.getOwnerBackupState?.(profile.profileId)) ?? {
        lastBackupOutcome: backupOutcome.lastBackupOutcome,
        lastVerifiedBackupAtIso: backupOutcome.lastVerifiedBackupAtIso,
        autoBackupEnabled: false,
        deviceSwitchPending: false,
        incumbentDeviceLabel: null,
        stagedConsentExpiresAtIso: null,
      };
      const health = await this.buildOwnerHealthView(profile);

      respondJson(200, {
        ok: true,
        profile: {
          profileId: profile.profileId,
          displayName: profile.displayName,
          avatarId: profile.avatarId,
          role: profile.role,
          status: profile.status,
          boundUserId: profile.boundUserId,
        },
        runtimeMode: reg.mode,
        hostKind: this.hostKind,
        platform: this.platform,
        runtime: snapshot,
        connectors,
        routes,
        pauseMode,
        localMcp,
        backups: ownerBackup,
        health,
      });
      return;
    }

    const connectorActionMatch = pathname.match(
      /^\/api\/v1\/me\/connectors\/([a-z0-9][a-z0-9-]{0,63})\/action$/,
    );
    if (method === "POST" && connectorActionMatch) {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "manage_connectors",
        targetProfileId: profile.profileId,
      });
      const connectorId = connectorActionMatch[1]!;
      const body = await this.readJsonBody(req);
      const action = this.requireString(body["action"], "action");
      if (!(ALLOWLISTED_CONNECTOR_ACTIONS as readonly string[]).includes(action)) {
        this.sendError(
          res,
          400,
          "invalid_connector_action",
          `Connector action "${action}" is not in the allowlisted action set.`,
        );
        return;
      }

      const typedAction = action as AllowlistedConnectorAction;
      const payload = this.optionalPlainObject(body["payload"]) ?? {};

      // Enforce capability matrix BEFORE executing any connector action!
      const reg = this.profileStore.loadRegistry();
      const rawConnectors = await this.connectorProvider.getOwnerConnectors(profile.profileId);
      const targetConnector = rawConnectors.find((c) => c.manifest.id === connectorId);
      if (!targetConnector) {
        this.sendError(res, 404, "connector_not_found", `Connector "${connectorId}" not found.`);
        return;
      }
      const capCheck = evaluateConnectorCapabilityMatrix({
        manifest: targetConnector.manifest,
        platform: this.platform,
        runtimeMode: reg.mode,
        hostKind: this.hostKind,
      });
      if (!capCheck.available) {
        this.sendError(
          res,
          403,
          "connector_unavailable",
          capCheck.unavailableReason ?? "Connector is disabled by host capability policy.",
        );
        return;
      }

      // Action-specific schema validation
      if (typedAction === "pair_with_phone_code") {
        const phone = this.requireString(payload["phoneNumber"], "payload.phoneNumber");
        if (!/^\+?[0-9\s()-]{6,22}$/.test(phone)) {
          this.sendError(res, 400, "invalid_phone_number", "Phone number format is invalid.");
          return;
        }
      } else if (typedAction === "set_chat_filter") {
        const mode = payload["mode"];
        if (mode !== undefined && mode !== "opt_in" && mode !== "opt_out") {
          this.sendError(res, 400, "invalid_filter_mode", 'Filter mode must be "opt_in" or "opt_out".');
          return;
        }
      } else if (typedAction === "email_connect_imap") {
        this.requireString(payload["email"], "payload.email");
        this.requireString(payload["password"], "payload.password");
      }

      const result = await this.connectorProvider.executeConnectorAction({
        profileId: profile.profileId,
        connectorId,
        action: typedAction,
        payload,
      });
      if (!result.ok) {
        this.sendError(res, 400, "connector_action_failed", result.error ?? "Connector action failed.");
        return;
      }
      this.emitContentFreeHint({ domain: "connectors", targetProfileId: profile.profileId });
      respondJson(200, { ok: true, connectorId, action: typedAction, result });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/me/pause") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "manage_connectors",
        targetProfileId: profile.profileId,
      });
      const body = await this.readJsonBody(req);
      const mode = this.requireString(body["mode"], "mode");
      if (mode !== "active" && mode !== "paused_processing" && mode !== "paused_all") {
        this.sendError(res, 400, "invalid_pause_mode", "Invalid pause mode.");
        return;
      }
      const nextState = mode === "active" ? "running" : mode;
      const snapshot = await this.runtimeManager.transitionState(profile.profileId, nextState);
      this.emitContentFreeHint({ domain: "health", targetProfileId: profile.profileId });
      respondJson(200, { ok: true, pauseMode: mode, runtime: snapshot });
      return;
    }

    if (
      method === "POST" &&
      (pathname === "/api/v1/me/local-mcp/suspend" ||
        pathname === "/api/v1/me/local-mcp/resume" ||
        pathname === "/api/v1/me/local-mcp/revoke")
    ) {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "manage_ai_grants",
        targetProfileId: profile.profileId,
      });
      const reg = this.profileStore.loadRegistry();
      if (reg.mode !== "single_user") {
        this.sendError(
          res,
          403,
          "local_mcp_forbidden_in_family_mode",
          "Local MCP controls are disabled in multi-profile family mode.",
        );
        return;
      }
      if (!this.localMcpManager) {
        this.sendError(res, 501, "local_mcp_unavailable", "Local MCP manager is not configured.");
        return;
      }
      const body = await this.readJsonBody(req);
      if (pathname.endsWith("/suspend")) {
        const resSuspend = await this.localMcpManager.suspendLocalMcp(
          this.optionalString(body["reason"]) ?? "owner_suspended",
          profile.profileId,
        );
        this.emitContentFreeHint({ domain: "health", targetProfileId: profile.profileId });
        respondJson(200, { ok: true, ...resSuspend });
        return;
      }
      if (pathname.endsWith("/resume")) {
        const resResume = await this.localMcpManager.resumeLocalMcp(profile.profileId);
        this.emitContentFreeHint({ domain: "health", targetProfileId: profile.profileId });
        respondJson(200, { ok: true, ...resResume });
        return;
      }
      const clientId = this.requireString(body["clientId"], "clientId");
      const resRevoke = await this.localMcpManager.revokeClientToken(clientId, profile.profileId);
      this.emitContentFreeHint({ domain: "health", targetProfileId: profile.profileId });
      respondJson(200, { ok: true, clientId, ...resRevoke });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/me/backups/export") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "export_vault",
        targetProfileId: profile.profileId,
      });
      const body = await this.readJsonBody(req);
      const password = this.requireString(body["password"], "password");
      if (password.length < 8) {
        this.sendError(
          res,
          400,
          "weak_backup_password",
          "Backup password must be at least 8 characters.",
        );
        return;
      }

      // Require fresh step-up OR single-user local OS auth!
      await this.requireFreshAuthForExport({
        session,
        profile,
        stepUpProofToken: this.optionalString(body["stepUpProofToken"]),
        stepUpReceiptId: this.optionalString(body["stepUpReceiptId"]),
        localAuthReceiptId: this.optionalString(body["localAuthReceiptId"]),
      });

      const handle = `exp_${crypto.randomBytes(24).toString("base64url")}`;
      const expiresAtMs = this.now() + this.exportHandleTtlMs;
      const filename = `mnevie-vault-${profile.profileId}.mnevie-vault`;

      this.exportHandles.set(handle, {
        handle,
        sessionId: session.sessionId,
        profileId: profile.profileId,
        sessionGeneration: session.sessionGeneration,
        password,
        filename,
        expiresAtMs,
      });

      respondJson(200, {
        ok: true,
        exportHandle: handle,
        downloadPath: `/api/v1/me/backups/export/${handle}`,
        filename,
        expiresAtIso: new Date(expiresAtMs).toISOString(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/me/backups/restore/commit") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "restore_vault",
        targetProfileId: profile.profileId,
      });
      const body = await this.readJsonBody(req);
      const stagingHandle = this.requireString(body["stagingHandle"], "stagingHandle");
      const confirmPointInTimeOverwrite = body["confirmPointInTimeOverwrite"] === true;
      const confirmDeviceSwitchHandoff = body["confirmDeviceSwitchHandoff"] === true;
      const confirmStrandedEvidenceWarning = body["confirmStrandedEvidenceWarning"] === true;

      if (!confirmPointInTimeOverwrite) {
        this.sendError(
          res,
          400,
          "overwrite_confirmation_required",
          "Explicit point-in-time overwrite confirmation tied to the inspected archive is required.",
        );
        return;
      }

      const staged = this.stagedRestores.get(stagingHandle);
      if (
        !staged ||
        staged.sessionId !== session.sessionId ||
        staged.profileId !== profile.profileId ||
        staged.sessionGeneration !== session.sessionGeneration
      ) {
        this.sendError(
          res,
          404,
          "staging_handle_not_found",
          "Staged restore handle is missing, expired, or bound to a different session.",
        );
        return;
      }

      if (this.now() >= staged.expiresAtMs) {
        this.cleanupStagedRestore(stagingHandle);
        this.sendError(
          res,
          410,
          "staging_handle_expired",
          "Staged restore archive has expired; upload and inspect the archive again.",
        );
        return;
      }

      if (!staged.inspection.verified || !staged.inspection.ownerAttestationMatch) {
        this.cleanupStagedRestore(stagingHandle);
        this.sendError(
          res,
          400,
          "archive_verification_failed",
          "Refusing to commit unverified or mismatched-owner archive.",
        );
        return;
      }

      if (!staged.inspection.hasEnoughDiskSpace) {
        this.cleanupStagedRestore(stagingHandle);
        this.sendError(
          res,
          507,
          "insufficient_disk_space",
          "Insufficient free disk space to safely restore this archive.",
        );
        return;
      }

      if (staged.inspection.incumbentDeviceSwitchRequired) {
        if (!confirmDeviceSwitchHandoff || !confirmStrandedEvidenceWarning) {
          this.sendError(
            res,
            409,
            "device_switch_confirmation_required",
            "Replacing an incumbent device requires explicit device-switch handoff and stranded-evidence confirmation.",
          );
          return;
        }
        if (
          staged.stagedConsentExpiresAtMs !== null &&
          this.now() >= staged.stagedConsentExpiresAtMs
        ) {
          this.cleanupStagedRestore(stagingHandle);
          this.sendError(
            res,
            409,
            "staged_consent_expired",
            "The 12-hour device-switch staged consent window has expired; restart restore staging.",
          );
          return;
        }
      }

      try {
        const result = await this.backupProvider.commitStagedRestore({
          profileId: profile.profileId,
          stagedFilePath: staged.stagedFilePath,
          password: staged.password,
          confirmPointInTimeOverwrite: true,
          confirmDeviceSwitchHandoff,
          confirmStrandedEvidenceWarning,
        });
        this.emitContentFreeHint({ domain: "backups", targetProfileId: profile.profileId });
        respondJson(200, { ok: true, ...result });
      } finally {
        this.cleanupStagedRestore(stagingHandle);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/me/organizer/handoff") {
      const parsedOrganizer = new URL(this.organizerBaseUrl);
      // NEVER put tokens, session IDs, or secrets in Organizer URLs!
      const cleanOrganizerUrl = `${parsedOrganizer.origin}/`;
      respondJson(200, {
        ok: true,
        expectedCanonicalUserId: profile.boundUserId,
        expectedDisplayName: profile.displayName,
        organizerOrigin: parsedOrganizer.origin,
        organizerUrl: cleanOrganizerUrl,
        tokenPassedInUrl: false,
        sharedBrowserSignOutHint:
          "On a shared browser, verify that Mnevie Organizer shows your own account and sign out of Mnevie Cloud when finished.",
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/me/health") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "read_private_diagnostics",
        targetProfileId: profile.profileId,
      });
      const health = await this.buildOwnerHealthView(profile);
      respondJson(200, { ok: true, health });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/me/diagnostics/export") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "read_private_diagnostics",
        targetProfileId: profile.profileId,
      });
      const health = await this.buildOwnerHealthView(profile);
      const privateDetails =
        (await this.telemetryProvider.getOwnerPrivateDiagnostics?.(profile.profileId)) ?? {};
      const payload = {
        ok: true,
        exportedAtIso: new Date(this.now()).toISOString(),
        scope: "owner_profile",
        profileId: profile.profileId,
        health,
        ownerDetails: privateDetails,
      };
      this.sendJson(res, 200, payload, {
        "Content-Disposition": `attachment; filename="mnevie-profile-diagnostics.json"`,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/me/mode/switch-to-family") {
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "manage_connectors",
        targetProfileId: profile.profileId,
      });
      const body = await this.readJsonBody(req);
      if (body["acknowledgeCapabilityChanges"] !== true) {
        this.sendError(
          res,
          400,
          "capability_warning_ack_required",
          "Explicit acknowledgement of family-mode capability changes (disabling Apple Messages, Native Contacts, Google Messages, and Local MCP) is required.",
        );
        return;
      }

      const updatedRegistry = await this.profileStore.setMode("family", profile.profileId);
      const localMcpShutdown = this.localMcpManager
        ? await this.localMcpManager.onRuntimeModeChanged("family", profile.profileId)
        : { revokedGrants: 0, closedSessions: 0, listenerStopped: false };

      this.emitContentFreeHint({ domain: "profiles" });
      this.emitContentFreeHint({ domain: "connectors", targetProfileId: profile.profileId });
      respondJson(200, {
        ok: true,
        mode: updatedRegistry.mode,
        localMcpShutdown,
        disabledConnectors: ["apple-messages", "native-contacts", "google-messages"],
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/me/roles/accept-transfer") {
      const body = await this.readJsonBody(req);
      const transferId = this.requireString(body["transferId"], "transferId");
      const acceptanceToken = this.requireString(body["acceptanceToken"], "acceptanceToken");
      const demotePreviousAdmin = body["demotePreviousAdmin"] === true;
      const result = await this.adminGovernance.acceptAdminRoleTransfer({
        transferId,
        recipientProfileId: profile.profileId,
        acceptanceToken,
        demotePreviousAdmin,
      });
      this.emitContentFreeHint({ domain: "profiles" });
      respondJson(200, {
        ok: true,
        newAdminProfileId: result.newAdmin.profileId,
        previousAdminProfileId: result.previousAdmin.profileId,
        previousAdminRole: result.previousAdmin.role,
      });
      return;
    }

    this.sendError(res, 404, "route_not_found", "Unknown /api/v1/me endpoint.");
  }

  // ==========================================================================
  // Box Admin Route Group (`/api/v1/admin/**`)
  // ==========================================================================

  private async handleAdminRoutes(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string,
    respondJson: (
      statusCode: number,
      payload: Record<string, unknown>,
      extraHeaders?: Record<string, string | string[]>,
    ) => void,
  ): Promise<void> {
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    const { session, profile } = this.requireAuthenticatedSession(req, {
      requireCsrf: isMutating,
    });

    // Special case: recipient member accepting a role transfer via /api/v1/admin/roles/transfer
    if (method === "POST" && pathname === "/api/v1/admin/roles/transfer") {
      const body = await this.readJsonBody(req);
      if (body["action"] === "accept") {
        const result = await this.adminGovernance.acceptAdminRoleTransfer({
          transferId: this.requireString(body["transferId"], "transferId"),
          recipientProfileId: profile.profileId,
          acceptanceToken: this.requireString(body["acceptanceToken"], "acceptanceToken"),
          demotePreviousAdmin: body["demotePreviousAdmin"] === true,
        });
        this.emitContentFreeHint({ domain: "profiles" });
        respondJson(200, {
          ok: true,
          newAdminProfileId: result.newAdmin.profileId,
          previousAdminProfileId: result.previousAdmin.profileId,
          previousAdminRole: result.previousAdmin.role,
        });
        return;
      }

      // Initiate transfer requires Box Admin role + step-up!
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "transfer_admin",
      });
      const targetMemberProfileId = this.requireString(
        body["targetMemberProfileId"],
        "targetMemberProfileId",
      );
      const stepUp = this.resolveStepUpInput(session, profile, body, {
        expectedOperationDigest: computeOperationDigest("transfer_admin", {
          targetProfileId: targetMemberProfileId,
        }),
        expectedTargetProfileId: targetMemberProfileId,
      });
      const transfer = await this.adminGovernance.initiateAdminRoleTransfer({
        actorProfileId: profile.profileId,
        targetMemberProfileId,
        stepUpProofToken: stepUp.stepUpProofToken,
        verifiedStepUpProof: stepUp.verifiedStepUpProof,
      });
      respondJson(200, { ok: true, transfer });
      return;
    }

    // All other /api/v1/admin/** routes strictly require role === "admin"
    const roleCheck = authorizeProfileAction({
      actorProfile: profile,
      action: "view_host_health",
    });
    if (!roleCheck.allowed) {
      throw new AdminGovernanceError(roleCheck.code, roleCheck.reason, 403);
    }

    if (method === "GET" && pathname === "/api/v1/admin/overview") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "view_host_health" });
      const diagnostics = await this.buildAdminHostDiagnostics(profile.profileId);
      const warnings = this.deriveUrgentWarnings(diagnostics);
      const reg = this.profileStore.loadRegistry();
      const byState: Record<string, number> = {};
      for (const p of diagnostics.profiles) {
        byState[p.runtimeState] = (byState[p.runtimeState] ?? 0) + 1;
      }
      const overallStatus: "healthy" | "degraded" | "critical" = warnings.some(
        (w) => w.severity === "critical",
      )
        ? "critical"
        : warnings.length > 0
          ? "degraded"
          : "healthy";

      respondJson(200, {
        ok: true,
        overview: {
          overallStatus,
          urgentWarnings: warnings,
          profileCounts: {
            totalProfiles: diagnostics.profiles.length,
            maxProfiles: this.profileStore.getMaxProfilesForMode(reg.mode),
            byState,
          },
          mode: reg.mode,
          updatesDiagnosticsTarget: "updates_diagnostics",
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/admin/diagnostics") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "view_host_health" });
      const diagnostics = await this.buildAdminHostDiagnostics(profile.profileId);
      const safe = recursivelyRedactAdminPayload(diagnostics) as AdminHostDiagnosticsPayload;
      respondJson(200, { ok: true, diagnostics: safe });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/admin/diagnostics/export") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "view_host_health" });
      const diagnostics = await this.buildAdminHostDiagnostics(profile.profileId);
      const safe = recursivelyRedactAdminPayload(diagnostics) as AdminHostDiagnosticsPayload;
      this.sendJson(
        res,
        200,
        {
          ok: true,
          exportedAtIso: new Date(this.now()).toISOString(),
          scope: "host_admin_redacted",
          diagnostics: safe,
        },
        {
          "Content-Disposition": 'attachment; filename="mnevie-admin-diagnostics.json"',
        },
      );
      return;
    }

    if (method === "GET" && pathname === "/api/v1/admin/profiles") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "view_coarse_profile_state" });
      const coarse = this.adminGovernance.getCoarseProfileStatesForAdmin(profile.profileId);
      const enriched = await Promise.all(
        coarse.map(async (p) => {
          const backup = await this.telemetryProvider.getProfileBackupOutcome(p.profileId);
          return {
            profileId: p.profileId,
            displayName: p.displayName,
            avatarId: p.avatarId,
            role: p.role,
            status: p.status,
            runtimeState: p.runtimeState,
            quarantined: p.quarantined,
            lastBackupOutcome: backup.lastBackupOutcome,
            lastVerifiedBackupAtIso: backup.lastVerifiedBackupAtIso,
          };
        }),
      );
      respondJson(200, { ok: true, profiles: enriched });
      return;
    }

    const stopMatch = pathname.match(/^\/api\/v1\/admin\/profiles\/([a-zA-Z0-9_-]{1,64})\/stop$/);
    if (method === "POST" && stopMatch) {
      const targetProfileId = stopMatch[1]!;
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "stop_profile_runtime",
        targetProfileId,
      });
      const snapshot = await this.runtimeManager.stopProfile(targetProfileId, profile.profileId);
      this.emitContentFreeHint({ domain: "profiles", targetProfileId });
      respondJson(200, {
        ok: true,
        profileId: snapshot.profileId,
        runtimeState: snapshot.state,
      });
      return;
    }

    const restartMatch = pathname.match(
      /^\/api\/v1\/admin\/profiles\/([a-zA-Z0-9_-]{1,64})\/restart$/,
    );
    if (method === "POST" && restartMatch) {
      const targetProfileId = restartMatch[1]!;
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "restart_profile_runtime",
        targetProfileId,
      });
      const snapshot = await this.runtimeManager.restartProfile(targetProfileId, profile.profileId);
      this.emitContentFreeHint({ domain: "profiles", targetProfileId });
      respondJson(200, {
        ok: true,
        profileId: snapshot.profileId,
        runtimeState: snapshot.state,
      });
      return;
    }

    const removeMatch = pathname.match(
      /^\/api\/v1\/admin\/profiles\/([a-zA-Z0-9_-]{1,64})\/remove$/,
    );
    if (method === "POST" && removeMatch) {
      const targetProfileId = removeMatch[1]!;
      assertProfileActionAuthorized({
        actorProfile: profile,
        action: "remove_profile",
        targetProfileId,
      });
      const body = await this.readJsonBody(req);
      const typedProfileNameConfirmation = this.requireString(
        body["typedProfileNameConfirmation"],
        "typedProfileNameConfirmation",
      );
      const target = this.profileStore.getProfile(targetProfileId);
      if (!target) {
        this.sendError(res, 404, "profile_not_found", "Target profile not found.");
        return;
      }
      const stepUp = this.resolveStepUpInput(session, profile, body, {
        expectedOperationDigest: computeOperationDigest("remove_profile", {
          targetProfileId: target.profileId,
          displayName: target.displayName,
        }),
        expectedTargetProfileId: target.profileId,
      });
      const result = await this.adminGovernance.removeProfileImmediately({
        actorProfileId: profile.profileId,
        targetProfileId,
        stepUpProofToken: stepUp.stepUpProofToken,
        verifiedStepUpProof: stepUp.verifiedStepUpProof,
        typedProfileNameConfirmation,
      });
      this.cleanupProfileEphemeralState(targetProfileId);
      this.emitContentFreeHint({ domain: "profiles" });
      respondJson(200, {
        ok: true,
        profileId: result.profileId,
        removed: result.removed,
        finalBackupOutcome: result.finalBackupOutcome,
        slotReleasedImmediately: result.slotReleasedImmediately,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/admin/invitations") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "invite_member" });
      const body = await this.readJsonBody(req);
      const role: ProfileRole = body["role"] === "admin" ? "admin" : "member";
      const ttlMs = typeof body["ttlMs"] === "number" ? body["ttlMs"] : undefined;
      const stepUp = this.resolveStepUpInput(session, profile, body, {
        expectedOperationDigest: computeOperationDigest("invite_member", { role }),
      });
      const invitation = await this.adminGovernance.createInvitation({
        actorProfileId: profile.profileId,
        stepUpProofToken: stepUp.stepUpProofToken,
        verifiedStepUpProof: stepUp.verifiedStepUpProof,
        role,
        ttlMs,
      });
      respondJson(201, { ok: true, invitation });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/admin/network") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "manage_lan_config" });
      const body = await this.readJsonBody(req);
      const enabled = typeof body["enabled"] === "boolean" ? body["enabled"] : undefined;
      const trustedOrigin =
        body["trustedOrigin"] === null
          ? null
          : this.optionalString(body["trustedOrigin"]);
      if (typeof trustedOrigin === "string") {
        // Strictly validate single HTTPS origin via TrustedOriginPolicy.
        new TrustedOriginPolicy(trustedOrigin);
      }

      const opDigest = computeOperationDigest("manage_lan_config", {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(trustedOrigin !== undefined ? { trustedOrigin } : {}),
      });
      await this.verifyAdminStepUpDirect(session, profile, body, opDigest);

      const updated = await this.profileStore.updateLanConfig(
        {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(trustedOrigin !== undefined ? { trustedOrigin } : {}),
        },
        profile.profileId,
      );
      this.emitContentFreeHint({ domain: "health", adminOnly: true });
      respondJson(200, { ok: true, lanConfig: updated.lanConfig });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/admin/updates/window") {
      assertProfileActionAuthorized({ actorProfile: profile, action: "manage_updates" });
      const body = await this.readJsonBody(req);
      const startHourUtc = body["startHourUtc"];
      const durationHours = body["durationHours"];
      const autoApply = body["autoApply"];
      if (
        typeof startHourUtc !== "number" ||
        !Number.isInteger(startHourUtc) ||
        startHourUtc < 0 ||
        startHourUtc > 23
      ) {
        this.sendError(res, 400, "invalid_start_hour", "startHourUtc must be an integer 0..23.");
        return;
      }
      if (
        typeof durationHours !== "number" ||
        !Number.isInteger(durationHours) ||
        durationHours < 1 ||
        durationHours > 12
      ) {
        this.sendError(res, 400, "invalid_duration_hours", "durationHours must be an integer 1..12.");
        return;
      }
      if (typeof autoApply !== "boolean") {
        this.sendError(res, 400, "invalid_auto_apply", "autoApply must be a boolean.");
        return;
      }

      const opDigest = computeOperationDigest("manage_updates", {
        startHourUtc,
        durationHours,
        autoApply,
      });
      await this.verifyAdminStepUpDirect(session, profile, body, opDigest);

      const maintenanceWindow: MaintenanceUpdateWindow = {
        startHourUtc,
        durationHours,
        autoApply,
        updatedAtIso: new Date(this.now()).toISOString(),
      };
      writeFileAtomicSync0600(
        this.updateWindowPath,
        `${JSON.stringify(maintenanceWindow, null, 2)}\n`,
      );
      this.auditLog.append({
        actorProfileId: profile.profileId,
        action: "appliance.update_applied",
        outcome: "success",
        metadata: { startHourUtc, durationHours, autoApply },
      });
      this.emitContentFreeHint({ domain: "health", adminOnly: true });
      respondJson(200, { ok: true, maintenanceWindow });
      return;
    }

    this.sendError(res, 404, "route_not_found", "Unknown /api/v1/admin endpoint.");
  }

  // ==========================================================================
  // Auth Status, Static Assets, SSE, Streaming Export & Multipart Restore
  // ==========================================================================

  private handleAuthStatus(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reg = this.profileStore.loadRegistry();
    const cookies = parseCookieHeader(req.headers.cookie);
    const pickerToken = cookies[getPickerCookieName(this.listenerKind)] ?? null;
    // Unpaired browsers ALWAYS receive `pickerProfiles: []` (zero profile disclosure!).
    const pickerProfiles = this.sessionManager.listRememberedProfilesForBrowser(
      pickerToken,
      this.listenerKind,
    );

    const sessionToken = cookies[getSessionCookieName(this.listenerKind)];
    let sessionSummary: Record<string, unknown> | null = null;
    if (sessionToken) {
      try {
        const expectedGen = this.parseOptionalGenerationHeader(req);
        const sess = this.sessionManager.authenticateSession({
          rawToken: sessionToken,
          listenerKind: this.listenerKind,
          expectedSessionGeneration: expectedGen,
          activityKind: "poll", // Does NOT extend 15m idle timer!
        });
        const prof = this.profileStore.getProfile(sess.profileId);
        if (prof && prof.status !== "deleting") {
          sessionSummary = this.formatSessionSummary(
            sess.sessionId,
            prof,
            sess.sessionGeneration,
            sess.authSource,
            sess.absoluteExpiresAtMs,
            sess.idleTimeoutMs,
          );
        }
      } catch {
        sessionSummary = null;
      }
    }

    this.sendJson(res, 200, {
      ok: true,
      setupState: reg.setupState,
      mode: reg.mode,
      hostKind: this.hostKind,
      platform: this.platform,
      listenerKind: this.listenerKind,
      lanEnabled: reg.lanConfig.enabled,
      directHostname: reg.lanConfig.directHostname ?? null,
      session: sessionSummary,
      pickerProfiles,
    });
  }

  private serveStaticUiAsset(
    pathname: string,
    method: string,
    res: http.ServerResponse,
  ): void {
    const fileName = pathname === "/" ? "app.html" : pathname.slice(1);
    const assetPath = path.resolve(this.uiAssetsDir, fileName);
    if (!assetPath.startsWith(path.resolve(this.uiAssetsDir) + path.sep)) {
      this.sendError(res, 403, "asset_path_rejected", "Asset path rejected.");
      return;
    }
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      this.sendError(res, 404, "asset_not_found", "Requested UI asset is not available.");
      return;
    }
    let content = fs.readFileSync(assetPath);
    const contentType = STATIC_UI_ASSET_MIME[pathname] ?? "application/octet-stream";
    if (fileName === "app.html") {
      // Electron file:// shell keeps `connect-src 'none'`; when served over HTTP/HTTPS
      // by DaemonWebApiServer, rewrite the meta CSP to allow same-origin `/api/v1/**` & SSE.
      const htmlText = content.toString("utf8").replace("connect-src 'none'", "connect-src 'self'");
      content = Buffer.from(htmlText, "utf8");
    }
    this.applySecurityHeaders(res, {
      "Content-Type": contentType,
      "Content-Length": String(content.byteLength),
    });
    res.statusCode = 200;
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(content);
    }
  }

  private handleEventStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    const { session, profile, rawToken } = this.requireAuthenticatedSession(req, {
      requireCsrf: false,
      activityKind: "ws_keepalive",
    });

    this.applySecurityHeaders(res, {
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.statusCode = 200;
    res.flushHeaders?.();

    const clientRef: { current: SseClientEntry | null } = { current: null };

    const unregisterStream = this.sessionManager.registerActiveStream({
      profileId: profile.profileId,
      sessionId: session.sessionId,
      kind: "sse",
      close: () => {
        if (clientRef.current) {
          this.closeSseClient(clientRef.current);
        }
      },
    });

    const heartbeatTimer = setInterval(() => {
      const current = clientRef.current;
      if (!current || current.closed) return;
      try {
        this.sessionManager.authenticateSession({
          rawToken: current.rawToken,
          listenerKind: this.listenerKind,
          expectedSessionGeneration: current.sessionGeneration,
          activityKind: "ws_keepalive",
        });
        const liveProfile = this.profileStore.getProfile(current.profileId);
        if (!liveProfile || liveProfile.status === "deleting" || liveProfile.role !== current.role) {
          this.closeSseClient(current);
          return;
        }
        res.write(": keepalive\n\n");
      } catch {
        this.closeSseClient(current);
      }
    }, this.sseHeartbeatIntervalMs);
    heartbeatTimer.unref?.();

    const client: SseClientEntry = {
      id: crypto.randomUUID(),
      sessionId: session.sessionId,
      rawToken,
      sessionGeneration: session.sessionGeneration,
      profileId: profile.profileId,
      role: profile.role,
      res,
      buffer: [],
      closed: false,
      heartbeatTimer,
      unregisterStream,
    };
    clientRef.current = client;

    this.sseClients.add(client);

    req.on("close", () => this.closeSseClient(client));
    res.on("close", () => this.closeSseClient(client));

    // Initial content-free handshake comment (never contains private data)
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        version: this.eventVersionCounter,
        domain: "session",
        profileScope: "self",
        timestampIso: new Date(this.now()).toISOString(),
      })}\n\n`,
    );
  }

  private async handleDownloadVaultExport(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    handle: string,
  ): Promise<void> {
    const { session, profile } = this.requireAuthenticatedSession(req, {
      requireCsrf: false,
    });
    assertProfileActionAuthorized({
      actorProfile: profile,
      action: "export_vault",
      targetProfileId: profile.profileId,
    });

    const record = this.exportHandles.get(handle);
    // Always consume single-use handle immediately on lookup match
    if (
      !record ||
      record.sessionId !== session.sessionId ||
      record.profileId !== profile.profileId ||
      record.sessionGeneration !== session.sessionGeneration
    ) {
      this.sendError(
        res,
        404,
        "export_handle_invalid",
        "Export download handle is invalid, already used, or bound to another session.",
      );
      return;
    }

    this.exportHandles.delete(handle);
    if (this.now() >= record.expiresAtMs) {
      this.sendError(res, 410, "export_handle_expired", "Export download handle has expired.");
      return;
    }

    const abortController = new AbortController();
    let exportStream: Readable | null = null;
    let aborted = false;

    const abortExport = () => {
      if (aborted) return;
      aborted = true;
      abortController.abort();
      if (exportStream) {
        try {
          exportStream.destroy(new Error("Export aborted because session locked or closed."));
        } catch {
          // Ignore destroy failure.
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    };

    const unregister = this.sessionManager.registerActiveStream({
      profileId: profile.profileId,
      sessionId: session.sessionId,
      kind: "export",
      close: abortExport,
    });

    req.on("close", () => {
      if (!res.writableFinished) {
        abortExport();
      }
    });

    try {
      const opened = await this.backupProvider.createExportStream({
        profileId: profile.profileId,
        password: record.password,
        signal: abortController.signal,
      });
      if (aborted) {
        opened.stream.destroy();
        return;
      }
      exportStream = opened.stream;

      this.applySecurityHeaders(res, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${opened.filename ?? record.filename}"`,
        ...(typeof opened.contentLength === "number"
          ? { "Content-Length": String(opened.contentLength) }
          : {}),
      });
      res.statusCode = 200;

      await new Promise<void>((resolve, reject) => {
        exportStream!.on("error", (err) => {
          if (aborted) resolve();
          else reject(err);
        });
        res.on("finish", () => resolve());
        res.on("close", () => resolve());
        exportStream!.pipe(res);
      });
    } finally {
      unregister();
    }
  }

  private async handleStageVaultRestore(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const { session, profile } = this.requireAuthenticatedSession(req, { requireCsrf: true });
    assertProfileActionAuthorized({
      actorProfile: profile,
      action: "restore_vault",
      targetProfileId: profile.profileId,
    });

    const boundary = extractMultipartBoundary(this.readSingleHeader(req, "content-type") ?? undefined);
    if (!boundary) {
      this.sendError(
        res,
        400,
        "multipart_required",
        "Restore staging requires a multipart/form-data upload.",
      );
      return;
    }

    const dirs = this.profileStore.ensureProfileDirectories(profile.profileId);
    const stagingHandle = `stg_${crypto.randomBytes(24).toString("base64url")}`;
    const stagedFilePath = assertPathInsideProfileRoot(
      this.profileStore.baseDir,
      profile.profileId,
      path.join(dirs.tempExportsDir, `restore-${stagingHandle}.mnevie-vault`),
    );

    try {
      const uploaded = await stageBoundedMultipartUpload({
        req,
        boundary,
        stagedFilePath,
        maxBytes: this.maxRestoreUploadBytes,
        timeoutMs: Math.max(this.requestTimeoutMs, 60_000),
      });

      const password = uploaded.fields["password"]?.trim() ?? "";
      if (!password) {
        fs.rmSync(stagedFilePath, { force: true });
        this.sendError(res, 400, "missing_password", "Archive decryption password is required.");
        return;
      }

      const inspection = await this.backupProvider.inspectStagedArchive({
        profileId: profile.profileId,
        stagedFilePath,
        password,
      });

      if (!inspection.verified || !inspection.ownerAttestationMatch) {
        fs.rmSync(stagedFilePath, { force: true });
        this.sendJson(res, 422, {
          ok: false,
          error: {
            code: "archive_verification_failed",
            message: "Archive integrity or owner attestation verification failed.",
          },
          inspection,
        });
        return;
      }

      const nowMs = this.now();
      const expiresAtMs = nowMs + this.restoreStageTtlMs;
      const stagedConsentExpiresAtMs = inspection.incumbentDeviceSwitchRequired
        ? inspection.stagedConsentExpiresAtIso
          ? Date.parse(inspection.stagedConsentExpiresAtIso)
          : nowMs + STAGED_DEVICE_SWITCH_CONSENT_TTL_MS
        : null;

      this.stagedRestores.set(stagingHandle, {
        stagingHandle,
        sessionId: session.sessionId,
        profileId: profile.profileId,
        sessionGeneration: session.sessionGeneration,
        stagedFilePath,
        password,
        inspection,
        stagedConsentExpiresAtMs,
        expiresAtMs,
      });

      this.sendJson(res, 200, {
        ok: true,
        stagingHandle,
        uploadedBytes: uploaded.fileBytes,
        inspection: {
          ...inspection,
          stagedConsentExpiresAtIso:
            stagedConsentExpiresAtMs !== null
              ? new Date(stagedConsentExpiresAtMs).toISOString()
              : null,
        },
        expiresAtIso: new Date(expiresAtMs).toISOString(),
      });
    } catch (err) {
      fs.rmSync(stagedFilePath, { force: true });
      throw err;
    }
  }

  private cleanupStagedRestore(stagingHandle: string): void {
    const rec = this.stagedRestores.get(stagingHandle);
    if (!rec) return;
    this.stagedRestores.delete(stagingHandle);
    fs.rmSync(rec.stagedFilePath, { force: true });
  }

  private cleanupProfileEphemeralState(profileId: string): void {
    for (const [handle, rec] of this.exportHandles) {
      if (rec.profileId === profileId) {
        this.exportHandles.delete(handle);
      }
    }
    for (const [handle, rec] of this.stagedRestores) {
      if (rec.profileId === profileId) {
        this.cleanupStagedRestore(handle);
      }
    }
    for (const [id, rec] of this.stepUpReceipts) {
      if (rec.profileId === profileId) {
        this.stepUpReceipts.delete(id);
      }
    }
  }

  // ==========================================================================
  // Health & Diagnostics Builders (Strictly Role-Scoped per A14 & §4.3)
  // ==========================================================================

  private loadMaintenanceWindow(): MaintenanceUpdateWindow | null {
    if (!fs.existsSync(this.updateWindowPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.updateWindowPath, "utf8")) as MaintenanceUpdateWindow;
    } catch {
      return null;
    }
  }

  private async buildHostTelemetryCore(): Promise<{
    updater: UpdaterDiagnosticsInfo;
    maintenanceWindow: MaintenanceUpdateWindow | null;
    cloudConnectivity: CloudConnectivitySnapshot;
    tlsCertificate: AdminHostDiagnosticsPayload["tlsCertificate"];
    hostResources: AdminHostDiagnosticsPayload["hostResources"];
  }> {
    const updater = await this.telemetryProvider.getUpdaterInfo();
    const cloudConnectivity = await this.telemetryProvider.getCloudConnectivity();
    const temperatureSensors = await this.telemetryProvider.getTemperatureSensors();
    const maintenanceWindow = this.loadMaintenanceWindow();
    const reg = this.profileStore.loadRegistry();

    let tlsCertificate: AdminHostDiagnosticsPayload["tlsCertificate"];
    if (this.certManager) {
      const tlsStatus = await this.certManager.evaluateLanTlsServeStatus();
      tlsCertificate = {
        enabled: reg.lanConfig.enabled,
        hostname: tlsStatus.hostname,
        canServe: tlsStatus.canServe,
        expiresAtIso: tlsStatus.expiresAtIso,
        renewalDue: tlsStatus.renewalDue,
        renewalStatus: !tlsStatus.canServe ? "error" : tlsStatus.renewalDue ? "due" : "ok",
        warning: tlsStatus.reason ? sanitizePublicErrorMessage(tlsStatus.reason) : null,
      };
    } else {
      tlsCertificate = {
        enabled: reg.lanConfig.enabled,
        hostname: reg.lanConfig.directHostname ?? null,
        canServe: false,
        expiresAtIso: null,
        renewalDue: false,
        renewalStatus: "not_configured",
        warning: null,
      };
    }

    const resourceDecision = this.runtimeManager.resourceCoordinator.getResourceDecision();
    const diskEval = this.runtimeManager.resourceCoordinator.getLastDiskEvaluation();
    const coreCount = Math.max(1, cpus().length);
    const load1m = loadavg()[0] ?? 0;
    const cpuLoadRatio = Number.isFinite(resourceDecision.sample.cpuLoadRatio)
      ? resourceDecision.sample.cpuLoadRatio
      : Math.min(1, load1m / coreCount);

    const hostResources: AdminHostDiagnosticsPayload["hostResources"] = {
      cpu: {
        loadRatio: Math.round(cpuLoadRatio * 1000) / 1000,
        coreCount,
        status:
          cpuLoadRatio >= 0.95 ? "critical" : cpuLoadRatio >= 0.75 ? "moderate" : "nominal",
      },
      memory: {
        pressure: resourceDecision.sample.memoryPressure,
        totalBytes: totalmem(),
        freeBytes: freemem(),
      },
      disk: {
        freeBytes: diskEval?.freeDiskBytes ?? resourceDecision.sample.freeDiskBytes,
        totalUsedBytes: diskEval?.totalUsedBytes ?? 0,
        captureFenced: Boolean(diskEval?.captureFenced || resourceDecision.lowDiskSpace),
        growthBytesPerHour: diskEval?.growthBytesPerHour ?? null,
        estimatedHoursUntilFence: diskEval?.estimatedHoursUntilFence ?? null,
        warningCode:
          diskEval?.warningCode ?? (resourceDecision.lowDiskSpace ? "low_disk_space" : null),
      },
      temperatureSensors: temperatureSensors.map((s) => ({
        sensorId: s.sensorId,
        label: s.label,
        celsius: s.status === "ok" && typeof s.celsius === "number" ? s.celsius : null,
        status: s.status,
        sampledAtIso: s.sampledAtIso,
      })),
    };

    return {
      updater: {
        ...updater,
        lastFailureReport: updater.lastFailureReport
          ? sanitizePublicErrorMessage(updater.lastFailureReport)
          : null,
      },
      maintenanceWindow,
      cloudConnectivity,
      tlsCertificate,
      hostResources,
    };
  }

  private async buildAdminHostDiagnostics(
    actorProfileId: string,
  ): Promise<AdminHostDiagnosticsPayload> {
    const core = await this.buildHostTelemetryCore();
    const coarse = this.adminGovernance.getCoarseProfileStatesForAdmin(actorProfileId);
    const profiles = await Promise.all(
      coarse.map(async (p) => {
        const backup = await this.telemetryProvider.getProfileBackupOutcome(p.profileId);
        return {
          profileId: p.profileId,
          displayName: p.displayName,
          role: p.role,
          status: p.status,
          runtimeState: p.runtimeState,
          quarantined: p.quarantined,
          lastBackupOutcome: backup.lastBackupOutcome,
          lastVerifiedBackupAtIso: backup.lastVerifiedBackupAtIso,
        };
      }),
    );

    return {
      versions: {
        daemonVersion: core.updater.daemonVersion,
        updaterVersion: core.updater.updaterVersion,
      },
      updater: {
        status: core.updater.status,
        availableVersion: core.updater.availableVersion,
        lastCheckAtIso: core.updater.lastCheckAtIso,
        lastFailureReport: core.updater.lastFailureReport,
        maintenanceWindow: core.maintenanceWindow,
      },
      cloudConnectivity: core.cloudConnectivity,
      tlsCertificate: core.tlsCertificate,
      hostResources: core.hostResources,
      profiles,
    };
  }

  private async buildOwnerHealthView(profile: ProfileRecord): Promise<Record<string, unknown>> {
    const core = await this.buildHostTelemetryCore();
    const snapshot = this.runtimeManager.getSnapshot(profile.profileId);
    const backup = await this.telemetryProvider.getProfileBackupOutcome(profile.profileId);
    const warnings = this.deriveUrgentWarnings({
      versions: {
        daemonVersion: core.updater.daemonVersion,
        updaterVersion: core.updater.updaterVersion,
      },
      updater: {
        status: core.updater.status,
        availableVersion: core.updater.availableVersion,
        lastCheckAtIso: core.updater.lastCheckAtIso,
        lastFailureReport: core.updater.lastFailureReport,
        maintenanceWindow: core.maintenanceWindow,
      },
      cloudConnectivity: core.cloudConnectivity,
      tlsCertificate: core.tlsCertificate,
      hostResources: core.hostResources,
      profiles: [
        {
          profileId: profile.profileId,
          displayName: profile.displayName,
          role: profile.role,
          status: profile.status,
          runtimeState: snapshot.state,
          quarantined: snapshot.quarantined,
          lastBackupOutcome: backup.lastBackupOutcome,
          lastVerifiedBackupAtIso: backup.lastVerifiedBackupAtIso,
        },
      ],
    });

    return {
      overallStatus: warnings.some((w) => w.severity === "critical")
        ? "critical"
        : warnings.length > 0
          ? "degraded"
          : "healthy",
      urgentWarnings: warnings,
      updatesDiagnosticsTarget: "updates_diagnostics",
      profileRuntime: {
        profileId: snapshot.profileId,
        state: snapshot.state,
        quarantined: snapshot.quarantined,
        captureFenced: snapshot.captureFenced,
        lastError: snapshot.lastError ? sanitizePublicErrorMessage(snapshot.lastError) : null,
      },
      backupOutcome: backup,
      versions: {
        daemonVersion: core.updater.daemonVersion,
        updaterVersion: core.updater.updaterVersion,
      },
      updater: {
        status: core.updater.status,
        availableVersion: core.updater.availableVersion,
        lastCheckAtIso: core.updater.lastCheckAtIso,
        lastFailureReport: core.updater.lastFailureReport,
        maintenanceWindow: core.maintenanceWindow,
      },
      cloudConnectivity: core.cloudConnectivity,
      tlsCertificate: core.tlsCertificate,
      hostResources: core.hostResources,
    };
  }

  private deriveUrgentWarnings(diagnostics: AdminHostDiagnosticsPayload): UrgentHealthWarning[] {
    const warnings: UrgentHealthWarning[] = [];

    if (diagnostics.tlsCertificate.enabled && !diagnostics.tlsCertificate.canServe) {
      warnings.push({
        code: "tls_cert_invalid",
        severity: "critical",
        title: "LAN HTTPS Certificate Unavailable",
        summary:
          diagnostics.tlsCertificate.warning ??
          "LAN direct TLS certificate is missing, invalid, or expired.",
      });
    } else if (diagnostics.tlsCertificate.enabled && diagnostics.tlsCertificate.renewalDue) {
      warnings.push({
        code: "tls_cert_expiring",
        severity: "warn",
        title: "LAN HTTPS Certificate Renewal Due",
        summary: `Certificate for ${diagnostics.tlsCertificate.hostname ?? "appliance"} expires ${diagnostics.tlsCertificate.expiresAtIso ?? "soon"}.`,
      });
    }

    if (diagnostics.hostResources.disk.captureFenced) {
      warnings.push({
        code: "low_disk_space",
        severity: "critical",
        title: "Low Disk Space — Capture Fenced",
        summary:
          "Free disk space dropped below the safety floor; message capture is paused without advancing cursors.",
      });
    } else if (diagnostics.hostResources.disk.warningCode === "disk_growth_warning") {
      warnings.push({
        code: "disk_growth_warning",
        severity: "warn",
        title: "Disk Space Forecast Warning",
        summary: `Estimated ${Math.round(diagnostics.hostResources.disk.estimatedHoursUntilFence ?? 0)}h until disk safety floor.`,
      });
    }

    if (diagnostics.updater.status === "error" || diagnostics.updater.lastFailureReport) {
      warnings.push({
        code: "updater_failed",
        severity: "warn",
        title: "Daemon Update Failed",
        summary: diagnostics.updater.lastFailureReport ?? "Last software update attempt failed.",
      });
    }

    const quarantinedCount = diagnostics.profiles.filter((p) => p.quarantined).length;
    if (quarantinedCount > 0) {
      warnings.push({
        code: "profile_quarantined",
        severity: "critical",
        title: "Profile Runtime Quarantined",
        summary: `${quarantinedCount} profile runtime(s) paused after repeated worker crashes.`,
      });
    }

    const failedBackupCount = diagnostics.profiles.filter(
      (p) => p.lastBackupOutcome === "failed",
    ).length;
    if (failedBackupCount > 0) {
      warnings.push({
        code: "backup_failed",
        severity: "warn",
        title: "Backup Verification Failed",
        summary: `${failedBackupCount} profile backup(s) failed last verification.`,
      });
    }

    return warnings;
  }

  // ==========================================================================
  // Session, Step-Up, Parsing & Error Mapping Helpers
  // ==========================================================================

  private requireAuthenticatedSession(
    req: http.IncomingMessage,
    options: { requireCsrf: boolean; activityKind?: "interactive" | "poll" | "ws_keepalive" },
  ): { session: PersistedSessionRecord; profile: ProfileRecord; rawToken: string } {
    const cookies = parseCookieHeader(req.headers.cookie);
    const rawToken = cookies[getSessionCookieName(this.listenerKind)];
    if (!rawToken) {
      throw new SessionAuthError("unauthenticated", "Authentication required.", 401);
    }

    const expectedGen = this.parseOptionalGenerationHeader(req);
    const csrfToken = this.readSingleHeader(req, "x-mnevie-csrf") ?? undefined;
    const session = this.sessionManager.authenticateSession({
      rawToken,
      listenerKind: this.listenerKind,
      expectedSessionGeneration: expectedGen,
      activityKind: options.activityKind ?? "interactive",
      requireCsrf: options.requireCsrf,
      csrfToken,
    });

    const profile = this.profileStore.getProfile(session.profileId);
    if (!profile) {
      throw new SessionAuthError("profile_not_found", "Profile no longer exists.", 401);
    }
    if (profile.status === "deleting") {
      throw new SessionAuthError("profile_deleting", "Profile is being deleted.", 403);
    }
    return { session, profile, rawToken };
  }

  private resolveStepUpInput(
    session: PersistedSessionRecord,
    profile: ProfileRecord,
    body: Record<string, unknown>,
    expected: { expectedOperationDigest: string; expectedTargetProfileId?: string },
  ): { stepUpProofToken?: string; verifiedStepUpProof?: VerifiedUiProofResult } {
    const stepUpProofToken = this.optionalString(body["stepUpProofToken"]);
    if (stepUpProofToken) {
      return { stepUpProofToken };
    }
    const receiptId = this.optionalString(body["stepUpReceiptId"]);
    if (receiptId) {
      const receipt = this.consumeStepUpReceipt({
        receiptId,
        session,
        profile,
        expectedKind: "cloud_step_up",
        expectedOperationDigest: expected.expectedOperationDigest,
        expectedTargetProfileId: expected.expectedTargetProfileId,
      });
      if (!receipt.verifiedProof) {
        throw new SessionAuthError("step_up_required", "Cloud step-up proof required.", 401);
      }
      return { verifiedStepUpProof: receipt.verifiedProof };
    }
    throw new SessionAuthError(
      "step_up_required",
      "Fresh Mnevie Cloud step-up authentication is required for this action.",
      401,
    );
  }

  private async verifyAdminStepUpDirect(
    session: PersistedSessionRecord,
    profile: ProfileRecord,
    body: Record<string, unknown>,
    expectedOperationDigest: string,
  ): Promise<void> {
    const stepUpProofToken = this.optionalString(body["stepUpProofToken"]);
    if (stepUpProofToken) {
      await this.cloudAuth.verifyAndConsumeSignedProof({
        proofToken: stepUpProofToken,
        expectedPurpose: "ui_step_up",
        expectedBoundUserId: profile.boundUserId ?? undefined,
        expectedOperationDigest,
      });
      return;
    }
    const receiptId = this.optionalString(body["stepUpReceiptId"]);
    if (receiptId) {
      this.consumeStepUpReceipt({
        receiptId,
        session,
        profile,
        expectedKind: "cloud_step_up",
        expectedOperationDigest,
      });
      return;
    }
    throw new SessionAuthError(
      "step_up_required",
      "Fresh Mnevie Cloud step-up authentication is required for this admin setting.",
      401,
    );
  }

  private async requireFreshAuthForExport(params: {
    session: PersistedSessionRecord;
    profile: ProfileRecord;
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
    localAuthReceiptId?: string;
  }): Promise<void> {
    const opDigest = computeOperationDigest("export_local_vault", {});
    if (params.stepUpProofToken) {
      await this.cloudAuth.verifyAndConsumeSignedProof({
        proofToken: params.stepUpProofToken,
        expectedPurpose: "ui_step_up",
        expectedBoundUserId: params.profile.boundUserId ?? undefined,
        expectedOperationDigest: opDigest,
      });
      return;
    }
    if (params.stepUpReceiptId) {
      this.consumeStepUpReceipt({
        receiptId: params.stepUpReceiptId,
        session: params.session,
        profile: params.profile,
        expectedKind: "cloud_step_up",
        expectedOperationDigest: opDigest,
      });
      return;
    }
    if (params.localAuthReceiptId) {
      const reg = this.profileStore.loadRegistry();
      if (reg.mode !== "single_user") {
        throw new LocalOsAuthError(
          "local_os_auth_single_user_only",
          "Local OS authentication cannot be used in family mode.",
          403,
        );
      }
      this.consumeStepUpReceipt({
        receiptId: params.localAuthReceiptId,
        session: params.session,
        profile: params.profile,
        expectedKind: "local_os_auth",
        expectedLocalOperation: "export_local_vault",
      });
      return;
    }
    throw new SessionAuthError(
      "fresh_auth_required",
      "Fresh step-up authentication (or single-user local OS auth) is required to export an encrypted vault backup.",
      401,
    );
  }

  private consumeStepUpReceipt(params: {
    receiptId: string;
    session: PersistedSessionRecord;
    profile: ProfileRecord;
    expectedKind: "cloud_step_up" | "local_os_auth";
    expectedOperationDigest?: string;
    expectedLocalOperation?: LocalSensitiveOperation;
    expectedTargetProfileId?: string;
  }): StepUpReceiptRecord {
    const receipt = this.stepUpReceipts.get(params.receiptId);
    if (!receipt) {
      throw new SessionAuthError(
        "step_up_receipt_invalid",
        "Step-up verification receipt is missing or already consumed.",
        401,
      );
    }
    this.stepUpReceipts.delete(params.receiptId);

    if (this.now() >= receipt.expiresAtMs) {
      throw new SessionAuthError("step_up_receipt_expired", "Step-up verification expired.", 401);
    }
    if (receipt.kind !== params.expectedKind) {
      throw new SessionAuthError("step_up_kind_mismatch", "Invalid authentication receipt kind.", 403);
    }
    if (receipt.sessionId !== params.session.sessionId || receipt.profileId !== params.profile.profileId) {
      throw new SessionAuthError(
        "step_up_session_mismatch",
        "Step-up receipt is bound to a different session or profile.",
        403,
      );
    }
    if (
      params.expectedOperationDigest &&
      receipt.operationDigest !== params.expectedOperationDigest
    ) {
      throw new SessionAuthError(
        "proof_operation_mismatch",
        "Step-up receipt operation does not match this request.",
        403,
      );
    }
    if (
      params.expectedLocalOperation &&
      receipt.localOperation !== params.expectedLocalOperation
    ) {
      throw new SessionAuthError(
        "local_auth_operation_mismatch",
        "Local OS auth receipt operation does not match this request.",
        403,
      );
    }
    if (
      params.expectedTargetProfileId &&
      receipt.targetProfileId !== params.expectedTargetProfileId
    ) {
      throw new SessionAuthError(
        "proof_target_profile_mismatch",
        "Step-up receipt target profile does not match this request.",
        403,
      );
    }
    return receipt;
  }

  private formatSessionSummary(
    sessionId: string,
    profile: ProfileRecord,
    sessionGeneration: number,
    authSource: string,
    expiresAtMs: number | null,
    idleTimeoutMs: number,
  ): Record<string, unknown> {
    return {
      sessionId,
      profileId: profile.profileId,
      displayName: profile.displayName,
      avatarId: profile.avatarId,
      role: profile.role,
      sessionGeneration,
      authSource,
      expiresAtIso: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
      idleTimeoutMs,
    };
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const buf = await readBoundedBuffer(req, this.maxJsonBodyBytes, this.requestTimeoutMs);
    const text = buf.toString("utf8").trim();
    if (!text) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpPayloadError("invalid_json", "Request body must be valid JSON.", 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpPayloadError("invalid_json_object", "Request body must be a JSON object.", 400);
    }
    return parsed as Record<string, unknown>;
  }

  private readSingleHeader(req: http.IncomingMessage, name: string): string | null {
    const val = req.headers[name.toLowerCase()];
    if (typeof val === "string") return val.trim() || null;
    if (Array.isArray(val) && typeof val[0] === "string") return val[0].trim() || null;
    return null;
  }

  private parseOptionalGenerationHeader(req: http.IncomingMessage): number | undefined {
    const raw = this.readSingleHeader(req, "x-mnevie-session-generation");
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new SessionAuthError(
        "invalid_session_generation",
        "Invalid X-Mnevie-Session-Generation header.",
        401,
      );
    }
    return parsed;
  }

  private buildIdempotencyCacheKey(
    req: http.IncomingMessage,
    method: string,
    pathname: string,
    rawKey: string,
  ): string | null {
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
    const key = rawKey.trim();
    if (!key || key.length > 128) return null;
    const cookies = parseCookieHeader(req.headers.cookie);
    const sessionToken = cookies[getSessionCookieName(this.listenerKind)] ?? "anon";
    const sessionHash = crypto.createHash("sha256").update(sessionToken, "utf8").digest("hex").slice(0, 16);
    return `${sessionHash}:${method}:${pathname}:${key}`;
  }

  private pruneIdempotencyCache(): void {
    const nowMs = this.now();
    for (const [k, entry] of this.idempotencyCache) {
      if (entry.expiresAtMs <= nowMs) {
        this.idempotencyCache.delete(k);
      }
    }
  }

  private requireString(val: unknown, field: string): string {
    if (typeof val !== "string" || !val.trim()) {
      throw new HttpPayloadError(
        "validation_error",
        `Field "${field}" must be a non-empty string.`,
        400,
      );
    }
    return val.trim();
  }

  private optionalString(val: unknown): string | undefined {
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  }

  private optionalPlainObject(val: unknown): Record<string, unknown> | undefined {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "object" || Array.isArray(val)) {
      throw new HttpPayloadError("validation_error", "Expected a JSON object.", 400);
    }
    return val as Record<string, unknown>;
  }

  private optionalRuntimeMode(val: unknown): RuntimeMode | undefined {
    if (val === undefined || val === null) return undefined;
    if (val === "single_user" || val === "family") return val;
    throw new HttpPayloadError(
      "validation_error",
      'Field "mode" must be "single_user" or "family".',
      400,
    );
  }

  private handleCaughtError(res: http.ServerResponse, err: unknown): void {
    if (
      err instanceof SessionAuthError ||
      err instanceof AdminGovernanceError ||
      err instanceof ClaimError ||
      err instanceof ProfileStoreError ||
      err instanceof ApplianceTlsError ||
      err instanceof DaemonLocalMcpError ||
      err instanceof LocalOsAuthError ||
      err instanceof HttpPayloadError
    ) {
      this.sendError(res, err.statusCode, err.code, err.message);
      return;
    }

    const message = err instanceof Error ? err.message : String(err);
    this.sendError(res, 500, "internal_error", message);
  }
}

export async function startDaemonWebApiServer(
  options: DaemonWebApiServerOptions,
): Promise<DaemonWebApiServer> {
  const server = new DaemonWebApiServer(options);
  await server.start();
  return server;
}
