import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  VaultCaptureRequestSchema,
  type VaultCaptureLeaseStatus,
} from "@mnevie/brain-ports/ipc";
import {
  AppleVisionOcrAdapter,
  D22DeletionCascadeService,
  OpenBufferManager,
  StubOcrPort,
  TwoLaneJobScheduler,
  VaultCaptureService,
  mapConversationTypeToProfile,
  type OcrPort,
  type OcrResult,
  type OpenBufferManagerOptions,
  type OpenBufferSettledEvent,
  type VaultCaptureDetailedResult,
  type VaultCaptureWithAttachmentsInput,
} from "@mnevie/brain-intake";
import {
  ClosedWindowMemoryExtractor,
  HistoricalCompactionService,
  type ClosedWindowExtractionResult,
  type CompactionGranularity,
} from "@mnevie/brain-memory";
import {
  OpenBufferActionProcessor,
  PortablePromptBundleProvider,
  ShadowOrganizerPort,
  ShadowParityTelemetryEventSchema,
  assertContentFreeTelemetry,
  type ActionProcessingResult,
  type BrainActionsTelemetrySink,
  type EvalUploadHandler,
  type EvalUploadPolicy,
  type ShadowCapturedMutation,
  type ShadowOrganizerPortOptions,
  type ShadowParityTelemetryEvent,
  type WriterLeaseHandle,
  type WriterLeaseProvider,
} from "@mnevie/brain-actions";
import {
  DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS,
  DEFAULT_SELF_CHAT_IDLE_GAP_MS,
  SelfChatAwareBoundaryDetector,
  extractOwnIdentifiersFromAccountProfile,
  isSelfChatMessageEvent,
} from "./brain-self-chat-buffer.js";
import {
  validateBrainAuthorityTransition,
  type BrainAuthorityMode,
  type BrainStoragePort,
  type ClosedWindow,
  type EmbeddingPort,
  type InferencePort,
  type JobLane,
  type JobQueueMode,
  type JobQueuePort,
  type LeasedJob,
  type LegacyCloudMigrationSnapshotInput,
  type OrganizerPort,
  type PromptBundleProvider,
  type RestoreVerificationProof,
  type SearchIndexPort,
} from "@mnevie/brain-ports";
import {
  createInMemoryBrainPortsBundle,
  type InMemoryBrainPortsBundle,
} from "@mnevie/brain-ports/stubs";
import type {
  EmailDailyQuotaStatus,
  MemoryExplorerEditableTargetKind,
  MemoryExplorerKnowledgeKind,
  MemoryExplorerLinkMemoryKind,
  ShadowParityDiagnosticsView,
  VaultLifecycleUiState,
} from "../ui/ipc-types.js";
import { DESKTOP_CONNECTOR_VERSION } from "./app-version.js";
import {
  BrainConnectionManager,
  type BrokerStreamConnector,
} from "./brain-connection-manager.js";
import {
  createBrainWorkerBrokerRpcHandler,
  type BrokerRpcDependencyPorts,
} from "./brain-worker-broker-rpc.js";
import { ExternalAssistantManager } from "./external-assistant-manager.js";
import { EXTERNAL_ASSISTANTS_ENC_FILE } from "./external-assistant-store.js";
import {
  createInMemorySecretStore,
  getPlatformKind,
  isElectronRuntime,
  type PlatformKind,
  type SecretStore,
} from "@mnevie/connector-kit/platform";
import type {
  BrainInitConfig,
  BrainToMainMessage,
  BrainVaultStatsSnapshot,
  MainToBrainMessage,
  MessagePortLike,
  ParentPortLike,
  RawMessagePortLike,
  VaultCapturePortRequestMessage,
  VaultCapturePortResponseMessage,
} from "./brain-ipc-protocol.js";
import { BrainInferenceHttpAdapter } from "./brain-inference-http.js";
import { BrainOrganizerHttpAdapter } from "./brain-organizer-http.js";
import {
  isMainToBrainMessage,
  isVaultCapturePortRequest,
  wrapRawMessagePort,
} from "./brain-ipc-protocol.js";
import {
  LeaseStateMachine,
  type LeaseStateSnapshot,
} from "./lease-state-machine.js";
import {
  SystemResourceMonitor,
  type SystemResourceProbe,
  type SystemResourceScheduleDecision,
} from "./system-resource-monitor.js";
import { DeviceSwitchController } from "./device-switch-controller.js";
import { SignOutLifecycleController } from "./sign-out-lifecycle.js";
import {
  VaultBackupManager,
  type BrainStorageSqliteModule,
} from "./vault-backup-manager.js";
import {
  BrainWorkerContext,
  createBrainWorkerContext,
} from "./brain-worker-context.js";
import {
  VaultCloudBackupManager,
  createCloudBackupHttpClient,
  type CloudBackupClient,
} from "./vault-backup-manager-cloud.js";
import { exportOpenVaultFromWorker } from "./brain-worker-open-export.js";
import { importAndVerifyLegacyCloudSnapshot } from "./brain-worker-migration.js";
import {
  BrainWorkerMemoryExplorerService,
  assertVaultWritable,
  evaluateVaultWriteAuthority,
} from "./brain-worker-memory-explorer.js";
import { VaultBindingManager } from "./vault-binding-manager.js";
import {
  ContactsSyncManager,
  type ContactsChangeObservation,
  type ContactsSyncNativeAdapter,
} from "./contacts-sync-manager.js";
import { OrganizerProfileSyncManager } from "./organizer-profile-sync.js";
import { WindowsOcrAdapter } from "./windows-ocr-adapter.js";
import { EvalConsentStore } from "./eval-consent-store.js";

const VAULT_DEK_SECRET_KEY = "vault_dek_v1";
const VAULT_INBOX_KEYS_SECRET_KEY = "vault_inbox_keys_v1";
const VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY = "vault_cloud_backup_password_v1";
const VAULT_ARCHIVED_DEK_PREFIX = "vault_dek_archived_";
const CLOUD_BACKUP_SCHEDULE_FILENAME = "cloud-backup-schedule.json";

export interface AttachmentRetentionRecord {
  attachmentId: string;
  evidenceId: string;
  mimeType: string;
  fileName: string | null;
  localOnly: boolean;
  shouldUploadRawToCloud: boolean;
  ocrStatus: OcrResult["status"];
  extractedText: string;
  confidence?: number;
  metadata?: OcrResult["metadata"];
}

export interface BrainWorkerControllerDeps {
  bundleFactory?: (config: BrainInitConfig) => InMemoryBrainPortsBundle;
  fetchImpl?: typeof fetch;
  streamConnector?: BrokerStreamConnector;
  resourceProbe?: SystemResourceProbe;
  brainVersion?: string;
  now?: () => number;
  secretStore?: SecretStore;
  sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
  ocrPort?: OcrPort;
  minOcrConfidence?: number;
  clearOAuthTokens?: () => Promise<void> | void;
  disconnectSessionBroker?: () => Promise<void> | void;
  releaseWriterLease?: () => Promise<void> | void;
  deleteCloudAccount?: (params?: { confirmationPhrase?: string }) => Promise<void> | void;
  acquireCloudAuthorityAndLease?: (params: {
    vaultId: string;
    expectedMinGeneration: number;
  }) => Promise<{ writerGeneration: number }>;
  replayPendingInbox?: (afterSeq: number) => Promise<void> | void;
  contactsSyncAdapter?: ContactsSyncNativeAdapter;
  contactsSyncPollIntervalMs?: number;
  onContactsChangeObservation?: (observation: ContactsChangeObservation) => Promise<void> | void;
  inference?: InferencePort;
  embedding?: EmbeddingPort;
  promptBundleProvider?: PromptBundleProvider;
  readOnlyOrganizer?: ShadowOrganizerPortOptions["readOnlyOrganizer"];
  organizer?: OrganizerPort;
  importLegacyCloudSnapshot?: (params: {
    snapshot: LegacyCloudMigrationSnapshotInput;
    deviceId: string;
    vaultId: string;
    verifiedAt?: string;
  }) => Promise<RestoreVerificationProof>;
  telemetrySink?: BrainActionsTelemetrySink;
  trustedPromptBundlePublicKeys?: Readonly<Record<string, string>>;
  evalConsentStore?: EvalConsentStore;
  evalPolicyResolver?: () => EvalUploadPolicy;
  evalUploader?: EvalUploadHandler;
  authorityMode?: BrainAuthorityMode;
  shadowMode?: boolean;
  shadowParityEnabled?: boolean;
  openBufferProfileOverrides?: OpenBufferManagerOptions["profileOverrides"];
  selfChatIdleGapMs?: number;
  selfChatCloseAfterSettleMs?: number;
  onShadowActionResult?: (result: ActionProcessingResult) => void;
  onShadowMemoryResult?: (result: ClosedWindowExtractionResult) => void;
  cloudBackupClient?: CloudBackupClient;
  cloudBackupCatchUpDelayMs?: number;
  brokerRpcPorts?: Partial<BrokerRpcDependencyPorts>;
  timeZone?: string;
  runtimeMode?: "single_user" | "family";
  hostKind?: "desktop" | "headless";
  platformKind?: PlatformKind;
  allowTestSecretStoreFallback?: boolean;
}

function resolveHostTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim().length > 0) {
      return tz.trim();
    }
  } catch {
    // Fallback to UTC when host timezone cannot be resolved
  }
  return "UTC";
}

function validNonUtcIanaTimeZone(tz?: string | null): string | undefined {
  if (!tz || typeof tz !== "string") return undefined;
  const trimmed = tz.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === "UTC" || upper === "ETC/UTC") return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return undefined;
  }
}

export interface DesktopActionTimeZoneContext {
  timeZone: string;
  homeTimeZone: string;
  clientTimeZone?: string;
  clientTimeZoneObservedAt?: string;
}

export function resolveDesktopActionTimeZoneContext(input: {
  explicitTimeZone?: string;
  hostKind?: "desktop" | "headless";
  hostTimeZone: string;
  syncedHomeTimeZone?: string;
  syncedClientTimeZone?: string;
  syncedClientTimeZoneUpdatedAt?: string;
}): DesktopActionTimeZoneContext {
  const explicitTz = validNonUtcIanaTimeZone(input.explicitTimeZone);
  const hostTz = validNonUtcIanaTimeZone(input.hostTimeZone);
  const syncedHomeTz = validNonUtcIanaTimeZone(input.syncedHomeTimeZone);
  const syncedClientTz = validNonUtcIanaTimeZone(input.syncedClientTimeZone);

  const homeTimeZone =
    syncedHomeTz ?? explicitTz ?? hostTz ?? syncedClientTz ?? input.explicitTimeZone?.trim() ?? "UTC";

  if (input.hostKind === "headless") {
    const clientTimeZone = syncedClientTz ?? explicitTz;
    return {
      timeZone: clientTimeZone ?? homeTimeZone,
      homeTimeZone,
      ...(clientTimeZone ? { clientTimeZone } : {}),
      ...(syncedClientTz && input.syncedClientTimeZoneUpdatedAt
        ? { clientTimeZoneObservedAt: input.syncedClientTimeZoneUpdatedAt }
        : {}),
    };
  }

  const clientTimeZone = explicitTz ?? hostTz ?? syncedClientTz;
  const observedAt =
    !explicitTz && !hostTz && syncedClientTz ? input.syncedClientTimeZoneUpdatedAt : undefined;
  return {
    timeZone: clientTimeZone ?? homeTimeZone,
    homeTimeZone,
    ...(clientTimeZone ? { clientTimeZone } : {}),
    ...(observedAt ? { clientTimeZoneObservedAt: observedAt } : {}),
  };
}

export interface BrainWorkerCaptureWithAttachmentsResult extends VaultCaptureDetailedResult {
  retentions: AttachmentRetentionRecord[];
}

export function shouldEnableMacOsContactsSync(options: {
  platform?: PlatformKind | NodeJS.Platform;
  runtimeMode?: "single_user" | "family";
  hostKind?: "desktop" | "headless";
} = {}): boolean {
  const platform = options.platform ?? getPlatformKind();
  const isMacOs = platform === "macos" || platform === "darwin";
  const runtimeMode = options.runtimeMode ?? "single_user";
  const hostKind = options.hostKind ?? "desktop";
  return isMacOs && runtimeMode === "single_user" && hostKind === "desktop";
}

export async function loadDefaultMacOsContactsSyncAdapter(options: {
  executionLedgerPath?: string;
  platform?: PlatformKind | NodeJS.Platform;
  runtimeMode?: "single_user" | "family";
  hostKind?: "desktop" | "headless";
} = {}): Promise<ContactsSyncNativeAdapter | undefined> {
  if (!shouldEnableMacOsContactsSync(options)) {
    return undefined;
  }
  try {
    const pkg = ["@mnevie", "incoming-apple-messages"].join("/");
    const mod = (await import(pkg)) as {
      MacOsContactsAdapter?: new (opts?: { executionLedgerPath?: string }) => ContactsSyncNativeAdapter;
    };
    if (typeof mod.MacOsContactsAdapter !== "function") {
      return undefined;
    }
    return new mod.MacOsContactsAdapter({
      ...(options.executionLedgerPath ? { executionLedgerPath: options.executionLedgerPath } : {}),
    });
  } catch {
    return undefined;
  }
}

export interface BrainWorkerController {
  getStats(): Promise<BrainVaultStatsSnapshot>;
  captureWithAttachments(
    input: VaultCaptureWithAttachmentsInput,
  ): Promise<BrainWorkerCaptureWithAttachmentsResult>;
  getAttachmentRetention(attachmentId: string): AttachmentRetentionRecord | null;
  getActiveStoragePort(): BrainStoragePort;
  getBrainWorkerContext(): BrainWorkerContext;
  getEvalConsentStore(): EvalConsentStore;
  getShadowOrganizerMutations(): ShadowCapturedMutation[];
  getShadowParityStats(): ShadowParityDiagnosticsView;
  flushShadowPipeline(options?: {
    sweepNowMs?: number;
    flushOpenBuffers?: boolean;
    awaitBackground?: boolean;
  }): Promise<void>;
  dispose(): void;
}

function resolvePersistStatePath(cfg: BrainInitConfig): string | undefined {
  if (cfg.persistStatePath?.trim()) {
    return cfg.persistStatePath.trim();
  }
  if (cfg.vaultDir?.trim()) {
    return path.join(cfg.vaultDir.trim(), "brain-runtime-state.json");
  }
  return undefined;
}

const BRAIN_AUTHORITY_STATE_FILENAME = "brain-authority-state.json";

function savePersistedAuthorityMode(dir: string | null, mode: BrainAuthorityMode): void {
  if (!dir) {
    return;
  }
  const filePath = path.join(dir, BRAIN_AUTHORITY_STATE_FILENAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, authorityMode: mode }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function computeEffectiveQueueMode(
  leaseSnap: LeaseStateSnapshot,
  sysDecision: SystemResourceScheduleDecision,
  options: { authorityMode?: BrainAuthorityMode; shadowMode?: boolean } = {},
): JobQueueMode {
  if (
    leaseSnap.state === "forced_update_required" ||
    leaseSnap.lastKnownLeaseState === "confirmed_another_holder" ||
    sysDecision.forcedPauseMode === "paused_all" ||
    leaseSnap.pauseMode === "paused_all"
  ) {
    return "paused_all";
  }
  const allowCloudLegacyShadowProcessing =
    options.authorityMode === "cloud_legacy" &&
    options.shadowMode === true &&
    leaseSnap.state === "offline_lease_unverified";
  if (
    leaseSnap.pauseMode === "paused_processing" ||
    (!allowCloudLegacyShadowProcessing && leaseSnap.state === "offline_lease_unverified") ||
    !sysDecision.allowLiveLane
  ) {
    return "paused_processing";
  }
  return "active";
}

function generateInboxKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
  };
}

/**
 * File-backed SecretStore used ONLY in non-Electron Node/Vitest environments when
 * `vaultDir` is specified and no host `ElectronSafeStorageSecretStore` is attached.
 */
function createNodeTestFileSecretStore(filePath: string): SecretStore {
  const readMap = (): Record<string, string> => {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") {
            out[k] = v;
          }
        }
        return out;
      }
    } catch {
      // Corrupt keystore; fall back to empty map.
    }
    return {};
  };

  const writeMap = (data: Record<string, string>): void => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, filePath);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  };

  return {
    async getSecret(key: string): Promise<string | null> {
      const map = readMap();
      return Object.prototype.hasOwnProperty.call(map, key) ? map[key]! : null;
    },
    async setSecret(key: string, value: string): Promise<void> {
      const map = readMap();
      map[key] = value;
      writeMap(map);
    },
    async deleteSecret(key: string): Promise<void> {
      const map = readMap();
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        delete map[key];
        writeMap(map);
      }
    },
    async hasSecret(key: string): Promise<boolean> {
      const map = readMap();
      return Object.prototype.hasOwnProperty.call(map, key);
    },
    async clearAll(): Promise<void> {
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
    },
  };
}

function resolveTrustedPromptBundlePublicKeys(
  explicit?: Readonly<Record<string, string>>,
): Record<string, string> {
  const keys: Record<string, string> = {};
  const rawJson = process.env.MNEVIE_PROMPT_BUNDLE_TRUSTED_PUBLIC_KEYS_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && k.trim() && v.trim()) {
            keys[k.trim()] = v.trim();
          }
        }
      }
    } catch {
      // Ignore malformed env JSON so provider stays fail-closed unless valid keys are configured
    }
  }
  const singlePub = process.env.MNEVIE_PROMPT_BUNDLE_PUBLIC_KEY?.trim();
  if (singlePub) {
    const singleKeyId =
      process.env.MNEVIE_PROMPT_BUNDLE_KEY_ID?.trim() || "mnevie-brain-prompts-v1";
    keys[singleKeyId] = singlePub;
  }
  if (explicit) {
    for (const [k, v] of Object.entries(explicit)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        keys[k.trim()] = v.trim();
      }
    }
  }
  return keys;
}

export function createBrainWorkerController(
  port: ParentPortLike,
  deps: BrainWorkerControllerDeps = {},
): BrainWorkerController {
  const nowFn = deps.now ?? (() => Date.now());
  const defaultBrainVersion = deps.brainVersion ?? DESKTOP_CONNECTOR_VERSION;
  let runtimeBrainVersion = defaultBrainVersion;
  let runtimePlatformKind: PlatformKind = deps.platformKind ?? getPlatformKind();
  let runtimeMode: "single_user" | "family" = deps.runtimeMode ?? "single_user";
  let runtimeHostKind: "desktop" | "headless" = deps.hostKind ?? "desktop";
  let allowTestSecretStoreFallback =
    process.env.NODE_ENV === "production"
      ? false
      : (deps.allowTestSecretStoreFallback ?? true);

  function resolvePlatformOcr(platform: PlatformKind): {
    port: OcrPort;
    available: boolean;
    unavailableReason: string | null;
  } {
    if (deps.ocrPort) {
      return { port: deps.ocrPort, available: true, unavailableReason: null };
    }
    if (platform === "macos") {
      return { port: new AppleVisionOcrAdapter(), available: true, unavailableReason: null };
    }
    if (platform === "windows") {
      return { port: new WindowsOcrAdapter(), available: true, unavailableReason: null };
    }
    return {
      port: new StubOcrPort(),
      available: false,
      unavailableReason:
        "Local OCR is unavailable on Linux (Apple Vision and Windows OCR are not available). Attachments are retained locally without cloud OCR fallback.",
    };
  }

  let resolvedOcr = resolvePlatformOcr(runtimePlatformKind);
  let ocrPort: OcrPort = resolvedOcr.port;
  let ocrAvailable = resolvedOcr.available;
  let ocrUnavailableReason: string | null = resolvedOcr.unavailableReason;
  const minOcrConfidence =
    typeof deps.minOcrConfidence === "number" && Number.isFinite(deps.minOcrConfidence)
      ? Math.max(0, Math.min(1, deps.minOcrConfidence))
      : 0.3;
  let disposed = false;
  let initialized = false;
  let deviceId = "desktop-device-1";
  let vaultDir: string | null = null;
  let useSqliteVault = false;
  let activeSqliteStorage: InstanceType<BrainStorageSqliteModule["SqliteBrainStorage"]> | null =
    null;
  let activeSqliteModule: BrainStorageSqliteModule | null = null;
  let activeSqliteSearchIndex: InstanceType<BrainStorageSqliteModule["SqliteSearchIndex"]> | null =
    null;
  let activeSqliteJobQueue: InstanceType<BrainStorageSqliteModule["SqliteJobQueue"]> | null = null;
  const attachmentRetentions = new Map<string, AttachmentRetentionRecord>();

  // Vault DEK & inbox private key are retained strictly inside Brain utilityProcess memory + SecretStore; never serialized over IPC stats/UI.
  let vaultDek: Buffer | null = crypto.randomBytes(32);
  let inboxKeyPair: { privateKeyPem: string; publicKeyPem: string } | null = null;
  let vaultLocked = false;
  let signedOutLocked = false;
  let leaseMode: VaultCaptureLeaseStatus = "unleased";
  let liveQueued = 0;
  let backfillQueued = 0;
  let emailQuota: EmailDailyQuotaStatus | null = null;
  let brokerConfigured = false;
  let lastBackupAtIso: string | null = null;
  let lastBackupPath: string | null = null;
  let hasStoredCloudBackupPassword = false;
  let cloudBackupInFlight = false;
  let organizerProfileSync: OrganizerProfileSyncManager | null = null;
  let syncedHomeTimeZone: string | undefined;
  let syncedClientTimeZone: string | undefined;
  let syncedClientTimeZoneUpdatedAt: string | undefined;
  let lastBrokerConnStatus: string | null = null;
  let runtimeDashboardBaseUrl: string | undefined;
  let runtimeAuthToken: string | undefined;
  let authorityMode: BrainAuthorityMode = "desktop_primary";
  let shadowMode = false;
  let shadowParityEnabled: boolean = deps.shadowParityEnabled ?? true;
  let localActionRuns = 0;
  let localMemoryExtractions = 0;
  let telemetryEmittedCount = 0;
  let lastShadowRunAtIso: string | null = null;
  let lastCompactionTickAtMs = 0;
  const excludedConversations = new Set<string>();
  const selfChatConversations = new Map<string, boolean>();
  const ownIdentifiersByAccount = new Map<string, Set<string>>();
  const selfChatIdleGapMs = deps.selfChatIdleGapMs ?? DEFAULT_SELF_CHAT_IDLE_GAP_MS;
  const selfChatCloseAfterSettleMs =
    deps.selfChatCloseAfterSettleMs ?? DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS;
  const LIVE_JOB_LEASE_TTL_MS = 10 * 60_000;
  const BACKGROUND_JOB_LEASE_TTL_MS = 60 * 60_000;
  let liveDrainChain: Promise<void> = Promise.resolve();
  let backgroundDrainChain: Promise<void> = Promise.resolve();
  let shadowSweepTimer: ReturnType<typeof setInterval> | null = null;
  let selfChatSweepTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDrainSkippedDiagAtMs = 0;

  function sanitizeDiagErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err ?? "unknown");
    return raw
      .replace(/Bearer\s+[A-Za-z0-9._\-~+/]+=*/gi, "Bearer [REDACTED]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
  }

  function appendBrainWorkerDiag(
    event: string,
    fields: Record<string, string | number | boolean | null | undefined> = {},
  ): void {
    const targetDir = vaultDir?.trim();
    if (!targetDir) {
      return;
    }
    try {
      const logPath = path.join(targetDir, "brain-worker.log");
      if (fs.existsSync(logPath)) {
        const st = fs.statSync(logPath);
        if (st.size > 512 * 1024) {
          fs.renameSync(logPath, `${logPath}.1`);
        }
      }
      const line = JSON.stringify({
        ts: new Date(nowFn()).toISOString(),
        event,
        ...fields,
      });
      fs.appendFileSync(logPath, `${line}\n`, "utf8");
    } catch {
      // Best-effort diagnostics must never break worker execution
    }
  }

  function scheduleSelfChatSweep(): void {
    if (selfChatSweepTimer) {
      clearTimeout(selfChatSweepTimer);
    }
    selfChatSweepTimer = setTimeout(() => {
      selfChatSweepTimer = null;
      void flushShadowPipeline().catch((err) => {
        const errorName = err instanceof Error ? err.name : "Error";
        const errorMessage = sanitizeDiagErrorMessage(err);
        appendBrainWorkerDiag("flush_shadow_failed", {
          source: "self_chat_sweep",
          errorName,
          errorMessage,
        });
        console.warn(`[brain-worker] self-chat sweep failed: ${errorName}: ${errorMessage}`);
      });
    }, selfChatIdleGapMs + 250);
    selfChatSweepTimer.unref?.();
  }

  interface ShadowPipelineContext {
    storage: BrainStoragePort;
    searchIndex: SearchIndexPort;
    jobQueue: JobQueuePort;
    scheduler: TwoLaneJobScheduler;
    deletionCascade: D22DeletionCascadeService;
    openBufferManager: OpenBufferManager;
    shadowOrganizer: ShadowOrganizerPort | null;
    actionProcessor: OpenBufferActionProcessor;
    memoryExtractor: ClosedWindowMemoryExtractor;
    compactionService: HistoricalCompactionService;
    inference: InferencePort;
    embeddings?: EmbeddingPort;
  }
  let shadowPipeline: ShadowPipelineContext | null = null;

  const pendingSecretStoreRpcs = new Map<
    string,
    {
      resolve: (value: string | null) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingCloudDeleteRpcs = new Map<
    string,
    {
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  let resolvedSecretStore: SecretStore | null = deps.secretStore ?? null;

  const createFreshBundle = (cfg: BrainInitConfig): InMemoryBrainPortsBundle =>
    (
      deps.bundleFactory ??
      ((bundleCfg) =>
        createInMemoryBrainPortsBundle({
          deviceId: bundleCfg.deviceId ?? deviceId,
          now: deps.now,
        }))
    )({ ...cfg, deviceId });

  const archiveVaultFilesForDir = (targetVaultDir: string | null) =>
    async ({ vaultId: prevId, archiveId }: { vaultId: string; archiveId: string }) => {
      if (!targetVaultDir) {
        return `archived-vaults/${prevId}/${archiveId}`;
      }
      const archiveDir = path.join(targetVaultDir, "archived-vaults", `${prevId}-${archiveId}`);
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      const sqliteFile = path.join(targetVaultDir, "vault.sqlite");
      if (fs.existsSync(sqliteFile)) {
        fs.renameSync(sqliteFile, path.join(archiveDir, "vault.sqlite"));
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${sqliteFile}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.rmSync(sidecar, { force: true });
        }
      }
      return archiveDir;
    };

  let bindingManager = new VaultBindingManager({
    now: nowFn,
    archiveLocalVaultFiles: archiveVaultFilesForDir(null),
  });

  let vaultId = bindingManager.getRecord().vaultId;

  const evalConsentStore =
    deps.evalConsentStore ??
    new EvalConsentStore({
      getVaultDir: () => vaultDir,
      getEncryptionKey: () => vaultDek,
      getVaultId: () => vaultId,
      getUserId: () => {
        const rec = bindingManager.getRecord();
        return rec.boundUserId !== null && !signedOutLocked ? rec.boundUserId : null;
      },
      getDashboardBaseUrl: () => runtimeDashboardBaseUrl,
      getAuthToken: () => runtimeAuthToken,
      fetchImpl: deps.fetchImpl,
      now: nowFn,
    });

  const backupManager = new VaultBackupManager({
    sqliteLoader: deps.sqliteLoader,
    now: nowFn,
  });

  const getCloudBackupScheduleStatePath = (): string | undefined =>
    vaultDir ? path.join(vaultDir, CLOUD_BACKUP_SCHEDULE_FILENAME) : undefined;

  const cloudBackupManager = new VaultCloudBackupManager({
    sqliteLoader: deps.sqliteLoader,
    now: nowFn,
    onScheduleStateChanged: () => {
      publishStatusChanged();
    },
  });

  const getCloudBackupScheduleView = () => ({
    ...cloudBackupManager.getScheduleState(),
    hasStoredPassword: hasStoredCloudBackupPassword,
  });

  const executeCloudBackup = async (params: {
    password: string;
    dashboardBaseUrl?: string;
    authToken?: string;
  }) => {
    if (cloudBackupInFlight) {
      throw new Error("A cloud backup is already in progress.");
    }
    cloudBackupInFlight = true;
    const wasOpen = Boolean(activeSqliteStorage);
    closeActiveSqliteStorage();
    try {
      const dbPath = await ensureSqliteVaultSeededIfNeeded();
      if (!vaultDek) {
        throw new Error("Vault DEK is unavailable for cloud backup.");
      }
      const client = resolveCloudBackupClient({
        dashboardBaseUrl: params.dashboardBaseUrl,
        authToken: params.authToken,
      });
      const result = await cloudBackupManager.runCloudBackup({
        dbPath,
        encryptionKeyHexOrBuffer: vaultDek,
        vaultId,
        deviceId,
        snapshotDir: vaultDir ? path.join(vaultDir, "snapshots") : undefined,
        password: params.password,
        cloudClient: client,
        manifestCachePath: vaultDir
          ? path.join(vaultDir, "cloud-backup-manifest-cache.json")
          : undefined,
      });
      lastBackupAtIso = result.backup.verifiedAt ?? result.backup.createdAt;
      return result;
    } finally {
      cloudBackupInFlight = false;
      if (wasOpen) {
        await openActiveSqliteStorageIfNeeded();
        rebindOrganizerProfileSync();
        rebindShadowPipeline();
      }
    }
  };

  const runScheduledCloudBackupTick = async (): Promise<void> => {
    if (disposed || !initialized) {
      return;
    }
    if (vaultLocked || signedOutLocked || bindingManager.getRecord().boundUserId === null) {
      throw new Error("Auto-backup paused while Vault is locked or signed out.");
    }
    if (!deps.cloudBackupClient && (!runtimeDashboardBaseUrl || !runtimeAuthToken)) {
      throw new Error("Auto-backup waiting for Mnevie Cloud sign-in.");
    }
    const store = await resolveSecretStore();
    const storedPassword = await store.getSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY);
    if (!storedPassword) {
      hasStoredCloudBackupPassword = false;
      throw new Error(
        "Saved backup password is missing. Re-enter your backup password to resume daily auto-backups.",
      );
    }
    try {
      const result = await executeCloudBackup({ password: storedPassword });
      appendBrainWorkerDiag("cloud_backup_scheduled_completed", {
        sequenceNumber: result.backup.sequenceNumber,
        uploadedBlobCount: result.uploadedBlobCount,
        deduplicatedCount: result.deduplicatedCount,
        backupWatermarkSeq: result.backupWatermarkSeq,
      });
    } catch (err) {
      appendBrainWorkerDiag("cloud_backup_scheduled_failed", {
        error: sanitizeDiagErrorMessage(err),
      });
      throw err;
    }
  };

  const resolveCloudBackupClient = (overrides?: {
    dashboardBaseUrl?: string;
    authToken?: string;
  }): CloudBackupClient => {
    if (deps.cloudBackupClient) {
      return deps.cloudBackupClient;
    }
    const baseUrl = overrides?.dashboardBaseUrl?.trim() || runtimeDashboardBaseUrl;
    if (!baseUrl) {
      throw new Error("Mnevie Cloud URL is not configured for managed backups.");
    }
    return createCloudBackupHttpClient({
      apiBaseUrl: baseUrl,
      getAuthToken: () => overrides?.authToken?.trim() || runtimeAuthToken,
      fetchImpl: deps.fetchImpl,
    });
  };

  let bundle: InMemoryBrainPortsBundle = createFreshBundle({ deviceId });

  const trackedCursors = new Map<string, string>();
  const seenEvidenceIds = new Set<string>();

  let capturePort: MessagePortLike | null = null;
  let unsubCapturePortMsg: (() => void) | null = null;
  let unsubCapturePortClose: (() => void) | null = null;

  let leaseStateMachine = new LeaseStateMachine({
    deviceId,
    currentBrainVersion: defaultBrainVersion,
    now: nowFn,
  });
  let systemResourceMonitor = new SystemResourceMonitor({
    probe: deps.resourceProbe,
    pollIntervalMs: 0,
    now: nowFn,
  });
  let connectionManager = new BrainConnectionManager(
    {
      deviceId,
      brainVersion: defaultBrainVersion,
    },
    {
      leaseStateMachine,
      fetchImpl: deps.fetchImpl,
      streamConnector: deps.streamConnector,
      onBrokerRequest: (payload) => {
        void handleBrokerRpcRequest(payload);
      },
      now: nowFn,
    },
  );
  let unsubLease: (() => void) | null = null;
  let unsubSys: (() => void) | null = null;
  let unsubConn: (() => void) | null = null;
  let contactsSyncManager: ContactsSyncManager | null = null;
  function post(message: BrainToMainMessage): void {
    if (!disposed) {
      port.postMessage(message);
    }
  }

  async function syncRuntimeModes(): Promise<JobQueueMode> {
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();
    if (leaseSnap.lowDiskSpace !== sysDecision.lowDiskSpace) {
      leaseStateMachine.setLowDiskSpace(sysDecision.lowDiskSpace);
    }
    const updatedLeaseSnap = leaseStateMachine.getSnapshot();
    leaseMode = updatedLeaseSnap.vaultCaptureLeaseStatus;
    bundle.vaultCapture.setDiskLow(sysDecision.lowDiskSpace);
    const effectiveMode = computeEffectiveQueueMode(updatedLeaseSnap, sysDecision, {
      authorityMode,
      shadowMode,
    });
    await bundle.jobQueue.setMode(effectiveMode);
    if (activeSqliteJobQueue) {
      await activeSqliteJobQueue.setMode(effectiveMode);
    }
    return effectiveMode;
  }

  function buildLifecycleState(): VaultLifecycleUiState {
    const rec = bindingManager.getRecord();
    const activeLease = bundle.organizer.getActiveLeaseSnapshot();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const writerGeneration = Math.max(
      rec.writerGeneration,
      leaseSnap.writerGeneration,
      activeLease?.writerGeneration ?? bundle.organizer.getCurrentWriterGeneration(),
    );
    return {
      vaultId: rec.vaultId,
      boundUserId: rec.boundUserId,
      boundUserLabel: rec.boundUserLabel,
      hasVaultDek: Boolean(vaultDek && vaultDek.byteLength === 32),
      hasInboxKeypair: Boolean(inboxKeyPair?.privateKeyPem && inboxKeyPair?.publicKeyPem),
      vaultLocked,
      leaseMode,
      writerGeneration,
      lastOrganizerEventSeq: rec.lastOrganizerEventSeq,
      committedEvidenceCount: seenEvidenceIds.size,
      archivedProfilesCount: rec.archivedProfiles.length,
      pendingMergeUpload: rec.pendingMergeUpload,
      signedOutLocked,
      pendingCollision: bindingManager.getPendingCollision(),
      deviceSwitch: deviceSwitchController.getState(),
      lastBackupAtIso,
      lastBackupPath,
      cloudBackupSchedule: getCloudBackupScheduleView(),
    };
  }

  async function buildStats(): Promise<BrainVaultStatsSnapshot> {
    const effectiveQueueMode = await syncRuntimeModes();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();
    const connSnap = connectionManager.getStatus();
    const activeLease = bundle.organizer.getActiveLeaseSnapshot();
    const lifecycle = buildLifecycleState();

    const cursors: Record<string, string> = {};
    for (const [k, v] of trackedCursors.entries()) {
      cursors[k] = v;
    }

    return {
      initialized,
      vaultId: lifecycle.vaultId,
      hasVaultDek: Boolean(vaultDek && vaultDek.byteLength === 32),
      vaultLocked,
      leaseMode,
      writerGeneration: Math.max(
        lifecycle.writerGeneration,
        leaseSnap.writerGeneration,
        activeLease?.writerGeneration ?? bundle.organizer.getCurrentWriterGeneration(),
      ),
      committedEvidenceCount: seenEvidenceIds.size,
      captureCursors: cursors,
      connectionStatus: connSnap.status,
      reconnectAttempt: connSnap.reconnectAttempt,
      leaseState: leaseSnap.state,
      holderDeviceLabel: leaseSnap.holderDeviceLabel,
      pauseMode: leaseSnap.pauseMode,
      effectiveQueueMode,
      authorityMode,
      legacyCloudUploadsPaused: authorityMode === "desktop_primary",
      lowDiskSpace: sysDecision.lowDiskSpace,
      freeDiskBytes: Number.isFinite(sysDecision.sample.freeDiskBytes)
        ? sysDecision.sample.freeDiskBytes
        : null,
      schedulerThrottled: sysDecision.schedulerThrottled,
      onBattery: sysDecision.sample.onBattery,
      systemWarningMessage: sysDecision.warningMessage,
      forcedUpdate: leaseSnap.forcedUpdate
        ? {
            minSupportedVersion: leaseSnap.forcedUpdate.minSupportedVersion,
            reason: leaseSnap.forcedUpdate.reason,
            ...(leaseSnap.forcedUpdate.upgradeUrl
              ? { upgradeUrl: leaseSnap.forcedUpdate.upgradeUrl }
              : {}),
          }
        : null,
      lastProcessedAtIso: leaseSnap.lastProcessedAtIso,
      liveQueued,
      backfillQueued,
      emailQuota: emailQuota ? { ...emailQuota } : null,
      shadowParity: getShadowParityStats(),
      ocrAvailable,
      ocrUnavailableReason,
      lifecycle,
    };
  }

  function getShadowParityStats(): ShadowParityDiagnosticsView {
    return {
      shadowMode,
      shadowParityEnabled,
      authorityMode,
      liveCloudWriter: "outgoing-mnevie",
      suppressesLiveCloudWriter: authorityMode === "desktop_primary",
      localActionRuns,
      localShadowMutations: shadowPipeline?.shadowOrganizer?.getCapturedMutations().length ?? 0,
      localMemoryExtractions,
      telemetryEmittedCount,
      lastShadowRunAtIso,
    };
  }

  async function applyAuthorityModeTransition(
    nextMode: BrainAuthorityMode,
    options: { shadowMode?: boolean; strictRejectReversal?: boolean } = {},
  ): Promise<boolean> {
    const check = validateBrainAuthorityTransition(authorityMode, nextMode);
    if (!check.allowed) {
      if (options.strictRejectReversal) {
        throw Object.assign(new Error(check.reason), {
          code: check.code,
        });
      }
      return false;
    }

    const nextShadow =
      nextMode === "desktop_primary"
        ? false
        : (options.shadowMode ?? shadowMode);
    const changed = authorityMode !== nextMode || shadowMode !== nextShadow;
    authorityMode = nextMode;
    shadowMode = nextShadow;

    if (vaultDir && authorityMode === "desktop_primary") {
      savePersistedAuthorityMode(vaultDir, authorityMode);
    }

    connectionManager.applyAuthorityMode(authorityMode);

    if (changed) {
      rebindShadowPipeline();
      await syncRuntimeModes();
    }
    return changed;
  }

  function publishStatusChanged(): void {
    if (!initialized || disposed) {
      return;
    }
    void buildStats()
      .then((stats) => {
        if (!disposed) {
          post({ type: "brain_status_changed", stats });
        }
      })
      .catch(() => {});
  }

  function rebindOrganizerProfileSync(): void {
    organizerProfileSync?.dispose();
    organizerProfileSync = new OrganizerProfileSyncManager(
      {
        deviceId,
        apiBaseUrl: runtimeDashboardBaseUrl,
      },
      {
        storage: getActiveStoragePort(),
        searchIndex: getActiveSearchIndexPort(),
        organizerPort: bundle.organizer,
        inference: bundle.inference,
        embeddings: bundle.embeddings,
        fetchImpl: deps.fetchImpl,
        getAuthToken: () => runtimeAuthToken,
        getWriterGeneration: () =>
          Math.max(
            leaseStateMachine.getSnapshot().writerGeneration,
            bindingManager.getRecord().writerGeneration,
          ),
        getInboxPrivateKeyPem: () => inboxKeyPair?.privateKeyPem,
        getVaultId: () => vaultId,
        getLastInboxSeq: () => bindingManager.getRecord().lastOrganizerEventSeq,
        onInboxSeqAcked: (seq) => {
          bindingManager.setLastOrganizerEventSeq(seq);
        },
        onProfileSynced: (cloudState) => {
          const es = cloudState.explicitSettings;
          if (es.timeZone && es.timeZone.trim()) {
            syncedHomeTimeZone = es.timeZone.trim();
          }
          if (es.clientTimeZone && es.clientTimeZone.trim()) {
            syncedClientTimeZone = es.clientTimeZone.trim();
            syncedClientTimeZoneUpdatedAt = es.clientTimeZoneUpdatedAt;
          }
        },
        now: nowFn,
      },
    );
  }

  function bindManagers(cfg: BrainInitConfig): void {
    unsubLease?.();
    unsubSys?.();
    unsubConn?.();
    contactsSyncManager?.dispose();
    organizerProfileSync?.dispose();
    organizerProfileSync = null;
    lastBrokerConnStatus = null;
    connectionManager.dispose();
    systemResourceMonitor.stop();

    if (cfg.dashboardBaseUrl !== undefined) {
      runtimeDashboardBaseUrl = cfg.dashboardBaseUrl.trim() || undefined;
    }
    if (cfg.authToken !== undefined) {
      runtimeAuthToken = cfg.authToken;
    }

    const brainVersion = cfg.brainVersion?.trim() || defaultBrainVersion;
    runtimeBrainVersion = brainVersion;
    const persistPath = resolvePersistStatePath(cfg);

    leaseStateMachine = new LeaseStateMachine({
      deviceId,
      currentBrainVersion: brainVersion,
      persistPath,
      now: nowFn,
    });
    if (cfg.signedInUserId) {
      leaseStateMachine.onSignedIn({ userId: cfg.signedInUserId });
    } else if (cfg.signedInUserId === null) {
      leaseStateMachine.onSignedOut();
    }

    systemResourceMonitor = new SystemResourceMonitor({
      vaultDir: cfg.vaultDir,
      thresholds:
        cfg.minCaptureDiskBytes !== undefined
          ? { minCaptureDiskBytes: cfg.minCaptureDiskBytes }
          : undefined,
      probe: deps.resourceProbe,
      initialOnBattery: cfg.initialOnBattery,
      pollIntervalMs: cfg.vaultDir ? 30_000 : 0,
      now: nowFn,
    });

    connectionManager = new BrainConnectionManager(
      {
        deviceId,
        brainVersion,
        protocolVersion: cfg.protocolVersion,
        brokerBaseUrl: cfg.brokerBaseUrl,
        authToken: cfg.authToken,
        upgradeUrl: cfg.upgradeUrl,
        initialAuthorityMode: authorityMode,
      },
      {
        leaseStateMachine,
        fetchImpl: deps.fetchImpl,
        streamConnector: deps.streamConnector,
        onAuthorityModeChanged: (nextMode) => {
          void applyAuthorityModeTransition(nextMode)
            .then((changed) => {
              if (changed) {
                publishStatusChanged();
              }
            })
            .catch(() => {});
        },
        onPendingInboxWakeup: () => {
          if (runtimeDashboardBaseUrl && runtimeAuthToken) {
            void organizerProfileSync?.drainPendingInbox().catch(() => {});
          }
        },
        onBrokerRequest: (payload) => {
          void handleBrokerRpcRequest(payload);
        },
        onAuthRejected: (status, code) => {
          post({ type: "auth_rejected", status, code });
        },
        now: nowFn,
      },
    );

    contactsSyncManager = new ContactsSyncManager({
      deviceId,
      cloudBaseUrl: cfg.brokerBaseUrl,
      authToken: cfg.authToken,
      stateFilePath: cfg.vaultDir ? path.join(cfg.vaultDir, "apple-contacts-sync-state.json") : undefined,
      ...(deps.contactsSyncPollIntervalMs !== undefined
        ? { pollIntervalMs: deps.contactsSyncPollIntervalMs }
        : {}),
      nativeAdapter: deps.contactsSyncAdapter,
      fetchImpl: deps.fetchImpl,
      now: nowFn,
      onContactsChangeObservation: async (obs) => {
        await deps.onContactsChangeObservation?.(obs);
        const id = obs.personId ?? `apple_cnt_${crypto.createHash("sha256").update(obs.itemId).digest("hex").slice(0, 12)}`;
        const existing = await bundle.storage.people.get(id);
        await bundle.storage.people.upsert({
          id,
          displayName: obs.displayName,
          emails: Array.from(new Set([...(existing?.emails ?? []), ...obs.emails])),
          phones: Array.from(new Set([...(existing?.phones ?? []), ...obs.phones])),
          ...(obs.birthday ?? existing?.birthday ? { birthday: obs.birthday ?? existing?.birthday } : {}),
          createdAt: existing?.createdAt ?? obs.occurredAt,
          updatedAt: obs.occurredAt,
        });
      },
    });
    if (cfg.brokerBaseUrl && cfg.authToken && deps.contactsSyncAdapter) {
      contactsSyncManager.start();
    }

    rebindOrganizerProfileSync();
    rebindShadowPipeline();

    if (shadowSweepTimer) {
      clearInterval(shadowSweepTimer);
      shadowSweepTimer = null;
    }
    if (cfg.vaultDir) {
      shadowSweepTimer = setInterval(() => {
        void flushShadowPipeline().catch((err) => {
          const errorName = err instanceof Error ? err.name : "Error";
          const errorMessage = sanitizeDiagErrorMessage(err);
          appendBrainWorkerDiag("flush_shadow_failed", {
            source: "periodic_sweep",
            errorName,
            errorMessage,
          });
          console.warn(`[brain-worker] periodic sweep failed: ${errorName}: ${errorMessage}`);
        });
      }, 60_000);
      shadowSweepTimer.unref?.();
    }

    unsubLease = leaseStateMachine.onChange(() => {
      publishStatusChanged();
    });
    unsubSys = systemResourceMonitor.onDecisionChanged((decision) => {
      leaseStateMachine.setLowDiskSpace(decision.lowDiskSpace);
      publishStatusChanged();
    });
    unsubConn = connectionManager.onStatusChanged((statusSnap) => {
      const prev = lastBrokerConnStatus;
      lastBrokerConnStatus = statusSnap.status;
      if (statusSnap.status === "connected") {
        void contactsSyncManager?.onReconnect().catch(() => {});
        if (prev !== "connected") {
          void flushShadowPipeline().catch((err) => {
            const errorName = err instanceof Error ? err.name : "Error";
            const errorMessage = sanitizeDiagErrorMessage(err);
            appendBrainWorkerDiag("flush_on_reconnect_failed", {
              errorName,
              errorMessage,
            });
            console.warn(`[brain-worker] reconnect flush failed: ${errorName}: ${errorMessage}`);
          });
          if (runtimeDashboardBaseUrl && runtimeAuthToken) {
            void organizerProfileSync
              ?.drainPendingInbox()
              .then(() => organizerProfileSync?.reconcileOnReconnect())
              .catch(() => {});
          }
        }
      }
      publishStatusChanged();
    });

    leaseStateMachine.setLowDiskSpace(systemResourceMonitor.getDecision().lowDiskSpace);
    if (cfg.vaultDir) {
      systemResourceMonitor.start();
    }
  }
  function callHostSecretStore(
    op: "get" | "set" | "delete",
    key: string,
    value?: string,
  ): Promise<string | null> {
    if (disposed) {
      return Promise.reject(new Error("Brain worker disposed"));
    }
    const requestId = crypto.randomUUID();
    return new Promise<string | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingSecretStoreRpcs.delete(requestId);
        reject(new Error("secret_store_rpc_timeout"));
      }, 10_000);
      pendingSecretStoreRpcs.set(requestId, { resolve, reject, timer });
      post({
        type: "secret_store_request",
        requestId,
        op,
        key,
        ...(value !== undefined ? { value } : {}),
      });
    });
  }

  function callHostDeleteCloudAccount(confirmationPhrase: string): Promise<void> {
    if (disposed) {
      return Promise.reject(new Error("Brain worker disposed"));
    }
    const requestId = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCloudDeleteRpcs.delete(requestId);
        reject(
          Object.assign(new Error("cloud_account_deletion_timeout"), {
            code: "cloud_account_deletion_timeout",
          }),
        );
      }, 30_000);
      pendingCloudDeleteRpcs.set(requestId, { resolve, reject, timer });
      post({
        type: "delete_cloud_account_request",
        requestId,
        confirmationPhrase,
      });
    });
  }

  async function resolveSecretStore(): Promise<SecretStore> {
    if (resolvedSecretStore) {
      return resolvedSecretStore;
    }
    // Probe whether BrainWorkerHost has a SecretStore (e.g. ElectronSafeStorageSecretStore in main.ts)
    try {
      await callHostSecretStore("get", VAULT_DEK_SECRET_KEY);
      resolvedSecretStore = {
        getSecret: (k) => callHostSecretStore("get", k),
        setSecret: async (k, v) => {
          await callHostSecretStore("set", k, v);
        },
        deleteSecret: async (k) => {
          await callHostSecretStore("delete", k);
        },
        hasSecret: async (k) => (await callHostSecretStore("get", k)) !== null,
        clearAll: async () => {
          await callHostSecretStore("delete", VAULT_DEK_SECRET_KEY);
          await callHostSecretStore("delete", VAULT_INBOX_KEYS_SECRET_KEY);
          await callHostSecretStore("delete", VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY);
        },
      };
      return resolvedSecretStore;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "secret_store_unconfigured" && msg !== "secret_store_rpc_timeout") {
        throw err;
      }
    }

    if (!allowTestSecretStoreFallback || process.env.NODE_ENV === "production") {
      throw Object.assign(
        new Error(
          "Production secret store is unavailable; refusing plaintext file or in-memory fallback.",
        ),
        { code: "production_secret_store_required" },
      );
    }

    if (vaultDir && !isElectronRuntime()) {
      resolvedSecretStore = createNodeTestFileSecretStore(
        path.join(vaultDir, "secrets", "vault-keystore.json"),
      );
      return resolvedSecretStore;
    }

    resolvedSecretStore = createInMemorySecretStore();
    return resolvedSecretStore;
  }

  async function loadOrProvisionVaultSecrets(): Promise<void> {
    const store = await resolveSecretStore();
    hasStoredCloudBackupPassword = Boolean(
      await store.getSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY),
    );
    const existingDekHex = await store.getSecret(VAULT_DEK_SECRET_KEY);
    if (existingDekHex && /^[0-9a-f]{64}$/i.test(existingDekHex.trim())) {
      vaultDek = Buffer.from(existingDekHex.trim(), "hex");
    } else {
      if (useSqliteVault && vaultDir && fs.existsSync(path.join(vaultDir, "vault.sqlite"))) {
        throw Object.assign(
          new Error(
            "Vault encryption key is missing for an existing encrypted SQLite vault; refusing to generate a replacement key.",
          ),
          { code: "vault_dek_missing_for_existing_vault" },
        );
      }
      vaultDek = crypto.randomBytes(32);
      await store.setSecret(VAULT_DEK_SECRET_KEY, vaultDek.toString("hex"));
    }

    const existingInboxJson = await store.getSecret(VAULT_INBOX_KEYS_SECRET_KEY);
    if (existingInboxJson) {
      try {
        const parsed = JSON.parse(existingInboxJson) as {
          privateKeyPem?: unknown;
          publicKeyPem?: unknown;
        };
        if (
          typeof parsed.privateKeyPem === "string" &&
          typeof parsed.publicKeyPem === "string"
        ) {
          inboxKeyPair = {
            privateKeyPem: parsed.privateKeyPem,
            publicKeyPem: parsed.publicKeyPem,
          };
          return;
        }
      } catch {
        // Fall through to regenerate
      }
    }
    inboxKeyPair = generateInboxKeyPair();
    await store.setSecret(VAULT_INBOX_KEYS_SECRET_KEY, JSON.stringify(inboxKeyPair));
  }

  async function rotateVaultSecrets(archivePreviousVaultId?: string): Promise<void> {
    const store = await resolveSecretStore();
    if (archivePreviousVaultId && vaultDek) {
      await store.setSecret(
        `${VAULT_ARCHIVED_DEK_PREFIX}${archivePreviousVaultId}`,
        vaultDek.toString("hex"),
      );
    }
    if (vaultDek) {
      vaultDek.fill(0);
    }
    vaultDek = crypto.randomBytes(32);
    inboxKeyPair = generateInboxKeyPair();
    await store.setSecret(VAULT_DEK_SECRET_KEY, vaultDek.toString("hex"));
    await store.setSecret(VAULT_INBOX_KEYS_SECRET_KEY, JSON.stringify(inboxKeyPair));
  }

  async function wipePersistedVaultSecretsAndFiles(clearArchives: boolean): Promise<void> {
    closeActiveSqliteStorage();
    const store = await resolveSecretStore();
    if (clearArchives) {
      for (const arch of bindingManager.getRecord().archivedProfiles) {
        await store.deleteSecret(`${VAULT_ARCHIVED_DEK_PREFIX}${arch.vaultId}`);
      }
    }
    await store.deleteSecret(VAULT_DEK_SECRET_KEY);
    await store.deleteSecret(VAULT_INBOX_KEYS_SECRET_KEY);
    await store.deleteSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY);
    hasStoredCloudBackupPassword = false;
    cloudBackupManager.resetScheduleState(getCloudBackupScheduleStatePath());

    if (vaultDek) {
      vaultDek.fill(0);
      vaultDek = null;
    }
    inboxKeyPair = null;
    seenEvidenceIds.clear();
    trackedCursors.clear();
    attachmentRetentions.clear();
    excludedConversations.clear();
    shadowPipeline = null;
    bundle = createFreshBundle({ deviceId });

    if (vaultDir) {
      const targets = [
        "vault.sqlite",
        "vault.sqlite-wal",
        "vault.sqlite-shm",
        "snapshots",
        CLOUD_BACKUP_SCHEDULE_FILENAME,
        "cloud-backup-manifest-cache.json",
        BRAIN_AUTHORITY_STATE_FILENAME,
        ...(clearArchives ? ["archived-vaults"] : []),
      ];
      for (const rel of targets) {
        const target = path.join(vaultDir, rel);
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    }
  }

  const deviceSwitchController = new DeviceSwitchController({
    acquireCloudAuthorityAndLease:
      deps.acquireCloudAuthorityAndLease ??
      (async ({ expectedMinGeneration }) => {
        if (brokerConfigured) {
          const brokerSnap = await connectionManager.acquireLease({ takeover: true });
          if (!brokerSnap) {
            throw new Error("Failed to acquire cloud writer lease during device switch.");
          }
          const nextGen = Math.max(expectedMinGeneration, brokerSnap.writerGeneration);
          return { writerGeneration: nextGen };
        }
        const snap = await bundle.organizer.acquireLease({
          brainDeviceId: deviceId,
          takeover: true,
        });
        const nextGen = Math.max(expectedMinGeneration, snap.writerGeneration);
        leaseStateMachine.onTakeoverConfirmed({
          leaseId: snap.leaseId,
          writerGeneration: nextGen,
          expiresAtIso: snap.expiresAt,
        });
        return { writerGeneration: nextGen };
      }),
  });

  let pendingDeleteConfirmationPhrase = "DELETE";
  let pendingWipeClearArchives = false;

  const signOutController = new SignOutLifecycleController({
    now: nowFn,
    clearOAuthTokens: deps.clearOAuthTokens ?? (() => {}),
    disconnectSessionBroker: async () => {
      await deps.disconnectSessionBroker?.();
      brokerConfigured = false;
      await connectionManager.disconnect({ releaseLease: false }).catch(() => {});
      leaseStateMachine.onSignedOut();
    },
    releaseWriterLease:
      deps.releaseWriterLease ??
      (async () => {
        if (brokerConfigured) {
          await connectionManager.releaseLease().catch(() => false);
        }
        const active = bundle.organizer.getActiveLeaseSnapshot();
        if (active && active.status === "active") {
          await bundle.organizer.releaseLease({
            leaseId: active.leaseId,
            brainDeviceId: active.brainDeviceId,
            writerGeneration: active.writerGeneration,
          });
        }
        leaseStateMachine.onLeaseReleased();
        leaseMode = "unleased";
      }),
    pauseBrain: async () => {
      leaseStateMachine.setPauseMode("paused_all");
      bundle.vaultCapture.setVaultLocked(true);
      await syncRuntimeModes();
    },
    lockVault: async () => {
      vaultLocked = true;
      signedOutLocked = true;
      evalConsentStore.abortQueuedUploads();
      bundle.vaultCapture.setVaultLocked(true);
      bindingManager.setLockState({ vaultLocked: true, signedOutLocked: true });
    },
    wipeLocalVaultAndDek: async () => {
      vaultLocked = true;
      signedOutLocked = true;
      evalConsentStore.abortQueuedUploads();
      await wipePersistedVaultSecretsAndFiles(pendingWipeClearArchives);
      bundle.vaultCapture.setVaultLocked(true);
      const nextRec = bindingManager.resetForLocalWipe({
        lockAfterWipe: true,
        clearArchives: pendingWipeClearArchives,
      });
      vaultId = nextRec.vaultId;
    },
    deleteCloudAccount: async () => {
      if (deps.deleteCloudAccount) {
        await deps.deleteCloudAccount({ confirmationPhrase: pendingDeleteConfirmationPhrase });
        return;
      }
      await callHostDeleteCloudAccount(pendingDeleteConfirmationPhrase);
    },
  });

  function detachCapturePort(): void {
    unsubCapturePortMsg?.();
    unsubCapturePortMsg = null;
    unsubCapturePortClose?.();
    unsubCapturePortClose = null;
    try {
      capturePort?.close();
    } catch {
      // Best-effort port close
    }
    capturePort = null;
  }

  function getVaultSqlitePath(): string {
    if (!vaultDir) {
      throw new Error("SQLite Vault path is unavailable because vaultDir is not configured.");
    }
    return path.join(vaultDir, "vault.sqlite");
  }

  function closeActiveSqliteStorage(): void {
    shadowPipeline = null;
    if (activeSqliteStorage) {
      try {
        activeSqliteStorage.close();
      } catch {
        // Best-effort SQLite close
      }
      activeSqliteStorage = null;
      activeSqliteSearchIndex = null;
      activeSqliteJobQueue = null;
    }
  }

  async function openActiveSqliteStorageIfNeeded(): Promise<void> {
    if (!useSqliteVault || !vaultDir || !vaultDek) {
      return;
    }
    if (activeSqliteStorage) {
      return;
    }
    const dbPath = getVaultSqlitePath();
    const mod = await (deps.sqliteLoader
      ? deps.sqliteLoader()
      : import("@mnevie/brain-storage-sqlite"));
    activeSqliteModule = mod;
    const storage = mod.SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: vaultDek,
      vaultId,
      now: nowFn,
    });
    activeSqliteStorage = storage;
    activeSqliteSearchIndex = new mod.SqliteSearchIndex({ db: storage.db, now: nowFn });
    activeSqliteJobQueue = new mod.SqliteJobQueue({ db: storage.db, now: nowFn });
  }

  function getActiveStoragePort(): BrainStoragePort {
    return activeSqliteStorage ?? bundle.storage;
  }

  function getActiveSearchIndexPort(): SearchIndexPort {
    return activeSqliteSearchIndex ?? bundle.searchIndex;
  }

  function getActiveJobQueuePort(): JobQueuePort {
    return activeSqliteJobQueue ?? bundle.jobQueue;
  }

  const resolveBrainAccessState = () => {
    const rec = bindingManager.getRecord();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const isSignedIn = rec.boundUserId !== null && !signedOutLocked;
    const isSuperseded =
      deviceSwitchController.getState().readOnlyMode ||
      leaseSnap.lastKnownLeaseState === "confirmed_another_holder" ||
      leaseMode === "superseded_other";
    const resolvedLeaseMode: VaultCaptureLeaseStatus = isSuperseded
      ? "superseded_other"
      : leaseMode;
    const canWrite = Boolean(
      isSignedIn &&
        !vaultLocked &&
        !signedOutLocked &&
        !bindingManager.getPendingCollision() &&
        !isSuperseded &&
        resolvedLeaseMode === "active_self",
    );
    return {
      accountStatus: isSignedIn ? ("signed_in" as const) : ("accountless" as const),
      leaseStatus: resolvedLeaseMode,
      canWrite,
      readOnly: !canWrite,
      captureEnabled: true,
    };
  };

  const brainContext = createBrainWorkerContext({
    getStorage: getActiveStoragePort,
    getSearchIndex: getActiveSearchIndexPort,
    getEmbeddingPort: () =>
      deps.embedding ?? (httpInferenceAdapter.isConfigured() ? httpInferenceAdapter : undefined),
    isOnlineAndAuthenticated: () => {
      const rec = bindingManager.getRecord();
      if (rec.boundUserId === null || signedOutLocked) return false;
      if (brokerConfigured && connectionManager.getStatus().status === "offline") return false;
      return Boolean(deps.embedding || httpInferenceAdapter.isConfigured());
    },
    getSqliteStorage: () => activeSqliteStorage,
    getSqliteModule: () => activeSqliteModule,
    vaultCaptureEndpoint: {
      handleCapture: async (req) => {
        const res = await captureWithAttachments(req);
        return res.response;
      },
    },
    resolveAccessState: resolveBrainAccessState,
    now: nowFn,
  });

  const externalAssistantManager = new ExternalAssistantManager({
    getFilePath: () =>
      vaultDir
        ? path.join(path.dirname(vaultDir), EXTERNAL_ASSISTANTS_ENC_FILE)
        : EXTERNAL_ASSISTANTS_ENC_FILE,
    getCloudAuth: () => {
      const snap = leaseStateMachine.getSnapshot();
      return {
        organizerBaseUrl: runtimeDashboardBaseUrl || null,
        authToken: runtimeAuthToken || null,
        deviceId: snap.deviceId,
        writerGeneration: snap.writerGeneration,
      };
    },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  const handleBrokerRpcRequest = createBrainWorkerBrokerRpcHandler({
    getStorage: () => getActiveStoragePort(),
    getSearchIndex: () => getActiveSearchIndexPort(),
    getContextQueries: () => brainContext.getActiveContextQueries(),
    getVaultCaptureEndpoint: () => ({
      handleCapture: async (req) => {
        const res = await captureWithAttachments(req);
        return res.response;
      },
    }),
    resolveVaultAccessState: resolveBrainAccessState,
    getBrokerConnectionInfo: () => connectionManager.getConnectionCredentials(),
    handleAssistantJobExecute: (payload) =>
      externalAssistantManager.handleBrokerJobExecute(payload),
    explorerMutatePort: async (mutation) => {
      if (mutation.action === "delete_source" || mutation.targetType === "evidence") {
        const res = await memoryExplorerService.mutate({
          action: "delete_source",
          targetKind: "evidence",
          targetId: mutation.targetId,
          ...(mutation.evidenceId ? { evidenceId: mutation.evidenceId } : {}),
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.deletedEvidenceIds ? { deletedEvidenceIds: res.deletedEvidenceIds } : {}),
        };
      }

      if (mutation.action === "undo_revision") {
        const res = await memoryExplorerService.mutate({
          action: "undo_revision",
          ...(mutation.revisionId ? { revisionId: mutation.revisionId } : {}),
          targetId: mutation.targetId,
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.undoneRevisionId ? { undoneRevisionId: res.undoneRevisionId } : {}),
        };
      }

      if (mutation.action === "unlink_organizer_item") {
        const res = await memoryExplorerService.mutate({
          action: "unlink_organizer_item",
          targetId: mutation.targetId,
          ...(mutation.linkId ? { linkId: mutation.linkId } : {}),
          ...(mutation.organizerItemType ? { organizerItemType: mutation.organizerItemType } : {}),
          ...(mutation.organizerItemId ? { organizerItemId: mutation.organizerItemId } : {}),
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
        };
      }

      if (mutation.action === "retarget_organizer_link") {
        if (!mutation.organizerItemType || !mutation.organizerItemId) {
          throw new Error("retarget_organizer_link requires organizerItemType and organizerItemId");
        }
        const res = await memoryExplorerService.mutate({
          action: "retarget_organizer_link",
          linkId: mutation.linkId ?? mutation.targetId,
          organizerItemType: mutation.organizerItemType,
          organizerItemId: mutation.organizerItemId,
          ...(mutation.organizerItemTitle !== undefined
            ? { organizerItemTitle: mutation.organizerItemTitle }
            : {}),
          ...(mutation.linkRole ? { linkRole: mutation.linkRole } : {}),
          targetId: mutation.targetId,
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
          ...(res.link ? { link: res.link } : {}),
        };
      }

      const KNOWLEDGE_TARGET_SET = new Set<string>([
        "goal",
        "constraint",
        "alternative",
        "decision",
        "rationale",
        "outcome",
        "commitment",
        "open_question",
      ]);

      const storage = getActiveStoragePort();
      const resolveEditableTargetKind = async (
        targetId: string,
      ): Promise<MemoryExplorerEditableTargetKind> => {
        if (
          mutation.targetType === "fact" ||
          mutation.targetType === "preference" ||
          mutation.targetType === "routine" ||
          mutation.targetType === "episode" ||
          mutation.targetType === "knowledge_entry" ||
          KNOWLEDGE_TARGET_SET.has(mutation.targetType)
        ) {
          return mutation.targetType as MemoryExplorerEditableTargetKind;
        }
        const [fact, pref, routine, episode, knowledge] = await Promise.all([
          storage.facts.get(targetId),
          storage.preferences.get(targetId),
          storage.routines.get(targetId),
          storage.episodes.get(targetId),
          storage.knowledgeEntries.get(targetId),
        ]);
        if (knowledge) return knowledge.kind as MemoryExplorerKnowledgeKind;
        if (fact) return "fact";
        if (pref) return "preference";
        if (routine) return "routine";
        if (episode) return "episode";
        return mutation.action === "edit_memory" ? "episode" : "fact";
      };

      if (mutation.action === "confirm") {
        const resolved = await resolveEditableTargetKind(mutation.targetId);
        const targetKind: "knowledge_entry" | MemoryExplorerKnowledgeKind =
          resolved === "knowledge_entry" || KNOWLEDGE_TARGET_SET.has(resolved)
            ? (resolved as "knowledge_entry" | MemoryExplorerKnowledgeKind)
            : "knowledge_entry";
        const res = await memoryExplorerService.mutate({
          action: "confirm",
          targetKind,
          targetId: mutation.targetId,
          ...(mutation.confirmed !== undefined ? { confirmed: mutation.confirmed } : {}),
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
        };
      }

      if (mutation.action === "merge") {
        const primaryId = mutation.primaryId ?? mutation.targetId;
        const secondaryId = mutation.secondaryId ?? "";
        const targetKind = await resolveEditableTargetKind(primaryId);
        const res = await memoryExplorerService.mutate({
          action: "merge",
          targetKind,
          primaryId,
          secondaryId,
          targetId: primaryId,
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.mergedPrimaryId ? { mergedPrimaryId: res.mergedPrimaryId } : {}),
          ...(res.mergedSecondaryId ? { mergedSecondaryId: res.mergedSecondaryId } : {}),
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
        };
      }

      if (mutation.action === "link_organizer_item") {
        if (!mutation.organizerItemType || !mutation.organizerItemId) {
          throw new Error("link_organizer_item requires organizerItemType and organizerItemId");
        }
        const resolved = await resolveEditableTargetKind(mutation.targetId);
        const res = await memoryExplorerService.mutate({
          action: "link_organizer_item",
          memoryKind: resolved as MemoryExplorerLinkMemoryKind,
          memoryId: mutation.targetId,
          organizerItemType: mutation.organizerItemType,
          organizerItemId: mutation.organizerItemId,
          ...(mutation.organizerItemTitle !== undefined
            ? { organizerItemTitle: mutation.organizerItemTitle }
            : {}),
          ...(mutation.linkRole ? { linkRole: mutation.linkRole } : {}),
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
          ...(res.link ? { link: res.link } : {}),
        };
      }

      const targetKind = await resolveEditableTargetKind(mutation.targetId);

      if (
        mutation.action === "forget" ||
        mutation.action === "mark_incorrect" ||
        mutation.action === "mark_no_longer_true" ||
        mutation.action === "suppress"
      ) {
        const explorerAction =
          mutation.action === "forget"
            ? "forget"
            : mutation.action === "mark_no_longer_true"
              ? "mark_no_longer_true"
              : "mark_incorrect";
        const res = await memoryExplorerService.mutate({
          action: explorerAction,
          targetKind,
          targetId: mutation.targetId,
          claimText: mutation.summary ?? mutation.value,
        });
        return {
          ok: true,
          applied: true,
          targetId: res.targetId,
          action: mutation.action,
          tombstoneId: res.tombstoneId,
          ...(res.revisionId ? { revisionId: res.revisionId } : {}),
        };
      }

      const res = await memoryExplorerService.mutate({
        action: "edit",
        targetKind,
        targetId: mutation.targetId,
        patch: {
          summary: mutation.summary,
          content: mutation.content ?? mutation.summary,
          ...(mutation.themes ? { themes: mutation.themes } : {}),
          predicate: mutation.predicate,
          objectValue: mutation.value,
          value: mutation.value,
          title: mutation.title ?? mutation.summary,
        },
      });
      return {
        ok: true,
        applied: true,
        targetId: res.targetId,
        action: mutation.action,
        ...(res.revisionId ? { revisionId: res.revisionId } : {}),
      };
    },
    fetchImpl: deps.fetchImpl,
    now: nowFn,
    ...deps.brokerRpcPorts,
  });

  const httpInferenceAdapter = new BrainInferenceHttpAdapter({
    getDashboardBaseUrl: () => runtimeDashboardBaseUrl,
    getAuthToken: () => runtimeAuthToken,
    getVaultId: () => vaultId,
    getBrainVersion: () => runtimeBrainVersion,
    fetchImpl: deps.fetchImpl,
    onHttpStatus: (status, body) => {
      if (status === 426) {
        connectionManager.notifyUpgradeRequired(body);
        publishStatusChanged();
      }
    },
    onAuthRejected: (status, code) => {
      post({ type: "auth_rejected", status, code });
    },
    now: nowFn,
  });

  const httpOrganizerAdapter = new BrainOrganizerHttpAdapter({
    getDashboardBaseUrl: () => runtimeDashboardBaseUrl,
    getAuthToken: () => runtimeAuthToken,
    getBrainVersion: () => runtimeBrainVersion,
    getDeviceId: () => deviceId,
    fetchImpl: deps.fetchImpl,
    onHttpStatus: (status, body) => {
      if (status === 426) {
        connectionManager.notifyUpgradeRequired(body);
        publishStatusChanged();
      }
    },
    onAuthRejected: (status, code) => {
      post({ type: "auth_rejected", status, code });
    },
  });

  function resolveLiveOrganizerPort() {
    if (deps.organizer) {
      return deps.organizer;
    }
    if (authorityMode === "desktop_primary" && !shadowMode && httpOrganizerAdapter.isConfigured()) {
      return httpOrganizerAdapter;
    }
    return bundle.organizer;
  }

  function getMemoryExplorerWriteAuthority() {
    const rec = bindingManager.getRecord();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const effectiveLeaseMode =
      deviceSwitchController.getState().readOnlyMode ||
      leaseSnap.lastKnownLeaseState === "confirmed_another_holder"
        ? "superseded_other"
        : leaseSnap.vaultCaptureLeaseStatus;
    return evaluateVaultWriteAuthority({
      boundUserId: rec.boundUserId,
      leaseMode: effectiveLeaseMode,
      vaultLocked,
      signedOutLocked,
      deviceSwitchReadOnly: deviceSwitchController.getState().readOnlyMode,
      holderDeviceLabel:
        deviceSwitchController.getState().currentHolderDeviceLabel ??
        leaseSnap.holderDeviceLabel,
      hasPendingCollision: Boolean(bindingManager.getPendingCollision()),
    });
  }

  const memoryExplorerService = new BrainWorkerMemoryExplorerService({
    getStorage: getActiveStoragePort,
    getSearchIndex: getActiveSearchIndexPort,
    getSqliteDb: () => activeSqliteStorage?.db ?? null,
    getOrganizer: () => resolveLiveOrganizerPort(),
    getContextQueries: () => brainContext.getActiveContextQueries(),
    getEmbeddingPort: () => deps.embedding ?? httpInferenceAdapter,
    getInferencePort: () => deps.inference ?? httpInferenceAdapter,
    getCompactionService: () => ensureShadowPipeline().compactionService,
    isOnlineAndAuthenticated: () => {
      if (bindingManager.getRecord().boundUserId === null) {
        return false;
      }
      if (deps.embedding) {
        return true;
      }
      if (!httpInferenceAdapter.isConfigured()) {
        return false;
      }
      const connStatus = connectionManager.getStatus().status;
      return connStatus !== "offline" && connStatus !== "disconnected";
    },
    getAuthority: getMemoryExplorerWriteAuthority,
    onProfileMutated: () => {
      organizerProfileSync?.schedulePush();
    },
    now: nowFn,
  });

  function createShadowLeaseProvider(): WriterLeaseProvider {
    return {
      getActiveLease: (): WriterLeaseHandle | null => {
        if (disposed || vaultLocked || signedOutLocked || bindingManager.getPendingCollision()) {
          return null;
        }
        const leaseSnap = leaseStateMachine.getSnapshot();
        const sysDecision = systemResourceMonitor.getDecision();
        if (
          deviceSwitchController.getState().readOnlyMode ||
          leaseSnap.lastKnownLeaseState === "confirmed_another_holder" ||
          leaseMode === "superseded_other"
        ) {
          return {
            leaseId: leaseSnap.leaseId ?? `shadow_superseded_${deviceId}`,
            brainDeviceId: deviceId,
            writerGeneration: Math.max(1, leaseSnap.writerGeneration),
            expiresAtMs: nowFn() + 60_000,
            status: "superseded",
          };
        }
        if (
          leaseSnap.state === "forced_update_required" ||
          leaseSnap.pauseMode !== "active" ||
          sysDecision.lowDiskSpace
        ) {
          return null;
        }
        if (authorityMode === "cloud_legacy" && shadowMode) {
          return {
            leaseId: leaseSnap.leaseId ?? `shadow_lease_${vaultId}_${deviceId}`,
            brainDeviceId: deviceId,
            writerGeneration: Math.max(1, leaseSnap.writerGeneration),
            expiresAtMs: nowFn() + 60_000,
            status: "active",
          };
        }
        if (leaseSnap.state === "online_lease_held" && leaseSnap.leaseId) {
          return {
            leaseId: leaseSnap.leaseId,
            brainDeviceId: deviceId,
            writerGeneration: Math.max(1, leaseSnap.writerGeneration),
            expiresAtMs: leaseSnap.leaseExpiresAtIso
              ? Date.parse(leaseSnap.leaseExpiresAtIso)
              : nowFn() + 60_000,
            status: "active",
          };
        }
        return null;
      },
    };
  }

  function createShadowPipeline(): ShadowPipelineContext {
    const storage = getActiveStoragePort();
    const searchIndex = getActiveSearchIndexPort();
    const jobQueue = getActiveJobQueuePort();
    const leaseResolver = createLeaseResolver();
    const scheduler = new TwoLaneJobScheduler({
      jobQueue,
      leaseResolver,
      now: nowFn,
    });
    const deletionCascade = new D22DeletionCascadeService({
      storage,
      searchIndex,
      scheduler,
      now: nowFn,
    });
    const openBufferManager = new OpenBufferManager({
      storage,
      detector: new SelfChatAwareBoundaryDetector({
        storage,
        isKnownSelfChat: (sourceAccountId, channelId, conversationExternalId) =>
          selfChatConversations.get(`${sourceAccountId}::${channelId}::${conversationExternalId}`),
        markSelfChat: (sourceAccountId, channelId, conversationExternalId, isSelf) => {
          selfChatConversations.set(
            `${sourceAccountId}::${channelId}::${conversationExternalId}`,
            isSelf,
          );
        },
        getOwnIdentifiers: (sourceAccountId, channelId) =>
          ownIdentifiersByAccount.get(`${sourceAccountId}::${channelId}`),
        selfChatIdleGapMs,
        selfChatCloseAfterSettleMs,
      }),
      profileOverrides: deps.openBufferProfileOverrides,
      now: nowFn,
    });

    // Enforce fail-closed ShadowOrganizerPort whenever authorityMode === "cloud_legacy"
    // or shadowMode === true so local shadow execution never emits live cloud Organizer mutations.
    const effectiveShadowMode = authorityMode === "desktop_primary" ? false : shadowMode;
    const useShadowOrganizer = authorityMode === "cloud_legacy" || effectiveShadowMode;
    const shadowOrganizer = useShadowOrganizer
      ? new ShadowOrganizerPort({
          readOnlyOrganizer: deps.readOnlyOrganizer,
          shadowMode: effectiveShadowMode,
          brainAuthorityMode: authorityMode,
          now: nowFn,
        })
      : null;

    const activeInference: InferencePort = deps.inference ?? httpInferenceAdapter;
    const activeEmbedding: EmbeddingPort = deps.embedding ?? httpInferenceAdapter;
    const trustedPublicKeysById = resolveTrustedPromptBundlePublicKeys(
      deps.trustedPromptBundlePublicKeys,
    );
    const hasConfiguredTrustedCloudKeys = Object.keys(trustedPublicKeysById).length > 0;
    const inFlightPromptFetches = new Map<
      string,
      ReturnType<typeof httpInferenceAdapter.fetchPromptBundle>
    >();
    const promptBundleProvider: PromptBundleProvider =
      deps.promptBundleProvider ??
      new PortablePromptBundleProvider({
        trustedPublicKeysById,
        fetchCloudBundle: httpInferenceAdapter.isConfigured()
          ? (agentId, signal) => {
              const existing = inFlightPromptFetches.get(agentId);
              if (existing) {
                return existing;
              }
              const pending = httpInferenceAdapter
                .fetchPromptBundle({ agentId, signal })
                .finally(() => {
                  inFlightPromptFetches.delete(agentId);
                });
              inFlightPromptFetches.set(agentId, pending);
              return pending;
            }
          : undefined,
        preferCloud: Boolean(hasConfiguredTrustedCloudKeys && httpInferenceAdapter.isConfigured()),
        now: nowFn,
      });

    const evalPolicyResolver =
      deps.evalPolicyResolver ?? (() => evalConsentStore.resolveUploadPolicy());
    const evalController = deps.evalUploader
      ? evalConsentStore.bindUploadController(deps.evalUploader, {
          policyResolver: evalPolicyResolver,
        })
      : undefined;

    const actionProcessor = new OpenBufferActionProcessor({
      storage,
      organizer: shadowOrganizer ?? resolveLiveOrganizerPort(),
      inference: activeInference,
      leaseProvider: createShadowLeaseProvider(),
      brainDeviceId: deviceId,
      brainAuthorityMode: authorityMode,
      shadowMode: effectiveShadowMode,
      promptBundleProvider,
      searchIndex,
      telemetrySink: deps.telemetrySink,
      evalPolicyResolver,
      ...(evalController ? { evalController } : {}),
      ...(deps.evalUploader ? { evalUploader: deps.evalUploader } : {}),
      now: nowFn,
    });

    const memoryExtractor = new ClosedWindowMemoryExtractor({
      storage,
      inference: activeInference,
      searchIndex,
      embeddings: activeEmbedding,
      now: nowFn,
    });

    const compactionService = new HistoricalCompactionService({
      storage,
      searchIndex,
      inference: activeInference,
      embeddings: activeEmbedding,
      jobQueue,
      now: nowFn,
    });

    return {
      storage,
      searchIndex,
      jobQueue,
      scheduler,
      deletionCascade,
      openBufferManager,
      shadowOrganizer,
      actionProcessor,
      memoryExtractor,
      compactionService,
      inference: activeInference,
      embeddings: activeEmbedding,
    };
  }

  function rebindShadowPipeline(): ShadowPipelineContext {
    shadowPipeline = createShadowPipeline();
    return shadowPipeline;
  }

  function ensureShadowPipeline(): ShadowPipelineContext {
    const activeStorage = getActiveStoragePort();
    if (!shadowPipeline || shadowPipeline.storage !== activeStorage) {
      shadowPipeline = createShadowPipeline();
    }
    return shadowPipeline;
  }

  function canRunShadowInference(): boolean {
    if (disposed || !shadowParityEnabled) {
      return false;
    }
    if (vaultLocked || signedOutLocked || bindingManager.getPendingCollision()) {
      return false;
    }
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();
    if (
      deviceSwitchController.getState().readOnlyMode ||
      leaseSnap.lastKnownLeaseState === "confirmed_another_holder" ||
      leaseSnap.state === "forced_update_required" ||
      leaseSnap.pauseMode !== "active" ||
      sysDecision.lowDiskSpace
    ) {
      return false;
    }
    if (deps.inference) {
      return true;
    }
    if (!httpInferenceAdapter.isConfigured()) {
      return false;
    }
    if (brokerConfigured && connectionManager.getStatus().status === "offline") {
      return false;
    }
    return true;
  }

  function isConversationExcluded(
    sourceAccountId: string,
    channelId: string,
    conversationExternalId: string,
  ): boolean {
    return excludedConversations.has(
      `${sourceAccountId}::${channelId}::${conversationExternalId}`,
    );
  }

  async function emitShadowParityTelemetry(params: {
    actionResult: ActionProcessingResult;
    localMemoryCandidateCount: number;
    channelProfile: "direct_chat" | "group_chat" | "email_thread";
    isBackfill: boolean;
  }): Promise<void> {
    if (!shadowMode) {
      return;
    }
    const { actionResult, localMemoryCandidateCount, channelProfile, isBackfill } = params;
    const telemetryEvent: ShadowParityTelemetryEvent = ShadowParityTelemetryEventSchema.parse({
      eventKind: "brain.shadow_parity",
      brainAuthorityMode: authorityMode,
      shadowMode: true,
      channelProfile,
      isBackfill,
      localActionCount:
        actionResult.upsertedProposals.length + actionResult.withdrawnProposals.length,
      localClarificationCount: actionResult.submittedClarifications.length,
      localMemoryCandidateCount,
      localContactEnrichmentCount: actionResult.contactProposals.length,
      outcomeCode: actionResult.status,
      durationMs: Math.max(0, actionResult.telemetry.latencyMs),
      promptBundleVersion: actionResult.promptVersion ?? "2026.12.08-p1-bundled.1",
      modelProfile: actionResult.telemetry.tokenUsage.model || "default",
      runId: actionResult.runId,
      bufferId: actionResult.bufferId,
      bufferRevision: actionResult.bufferRevision,
      timestamp: new Date(nowFn()).toISOString(),
    });
    assertContentFreeTelemetry(telemetryEvent);
    deps.telemetrySink?.emitShadowParity?.(telemetryEvent);
    const uploadRes = await httpInferenceAdapter.sendShadowParityLogs([telemetryEvent], {
      serviceVersion: defaultBrainVersion,
    });
    if (uploadRes.sent || deps.telemetrySink?.emitShadowParity) {
      telemetryEmittedCount += 1;
    }
  }

  async function canDrainShadowJobs(): Promise<boolean> {
    if (!canRunShadowInference()) {
      const diagNowMs = nowFn();
      if (diagNowMs - lastDrainSkippedDiagAtMs >= 30_000) {
        lastDrainSkippedDiagAtMs = diagNowMs;
        const leaseSnap = leaseStateMachine.getSnapshot();
        const sysDecision = systemResourceMonitor.getDecision();
        appendBrainWorkerDiag("drain_skipped", {
          reason: "canRunShadowInference_false",
          disposed,
          shadowParityEnabled,
          vaultLocked,
          signedOutLocked,
          pendingCollision: Boolean(bindingManager.getPendingCollision()),
          readOnlyMode: deviceSwitchController.getState().readOnlyMode,
          leaseState: leaseSnap.state,
          lastKnownLeaseState: leaseSnap.lastKnownLeaseState,
          pauseMode: leaseSnap.pauseMode,
          lowDiskSpace: sysDecision.lowDiskSpace,
          httpInferenceConfigured: httpInferenceAdapter.isConfigured(),
          brokerConfigured,
          connStatus: connectionManager.getStatus().status,
        });
      }
      return false;
    }
    const effectiveMode = await syncRuntimeModes();
    if (effectiveMode !== "active") {
      const diagNowMs = nowFn();
      if (diagNowMs - lastDrainSkippedDiagAtMs >= 30_000) {
        lastDrainSkippedDiagAtMs = diagNowMs;
        const leaseSnap = leaseStateMachine.getSnapshot();
        const sysDecision = systemResourceMonitor.getDecision();
        appendBrainWorkerDiag("drain_skipped", {
          reason: "effective_mode_not_active",
          effectiveMode,
          leaseState: leaseSnap.state,
          pauseMode: leaseSnap.pauseMode,
          allowLiveLane: sysDecision.allowLiveLane,
          sysWarningCode: sysDecision.warningCode,
          connStatus: connectionManager.getStatus().status,
        });
      }
      return false;
    }
    return true;
  }

  async function canDequeueFromQueue(pipeline: ShadowPipelineContext): Promise<boolean> {
    const mode = await pipeline.jobQueue.getMode();
    if (mode !== "active") {
      return false;
    }
    const leaseStatus = createLeaseResolver().getLeaseStatus();
    if (leaseStatus === "superseded_other") {
      return false;
    }
    return true;
  }

  async function executeShadowJob(
    pipeline: ShadowPipelineContext,
    job: LeasedJob,
  ): Promise<void> {
    const jobStartedMs = nowFn();
    let workCompleted = false;
    try {
      if (job.jobType === "assess_open_buffer_settled") {
        const payload = job.payload as Record<string, unknown>;
        const sourceAccountId = String(payload["sourceAccountId"] ?? "local-default");
        const channelId = String(payload["channelId"] ?? "unknown");
        const conversationExternalId = String(payload["conversationExternalId"] ?? "");
        if (isConversationExcluded(sourceAccountId, channelId, conversationExternalId)) {
          workCompleted = true;
          await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
          return;
        }
        const settledEvent: OpenBufferSettledEvent = {
          bufferId: String(payload["bufferId"] ?? ""),
          bufferRevision: Number(payload["bufferRevision"] ?? 1),
          channelId,
          sourceAccountId,
          conversationExternalId,
          conversationType:
            (payload["conversationType"] as OpenBufferSettledEvent["conversationType"]) ?? "direct",
          channelProfile:
            (payload["channelProfile"] as OpenBufferSettledEvent["channelProfile"]) ?? "direct_chat",
          evidenceIds: Array.isArray(payload["evidenceIds"])
            ? payload["evidenceIds"].filter((x): x is string => typeof x === "string")
            : [],
          isBackfill: payload["isBackfill"] === true,
          suppressPush: payload["suppressPush"] === true,
          settledReason:
            (payload["settledReason"] as OpenBufferSettledEvent["settledReason"]) ?? "idle_timeout",
          settledAt: String(payload["settledAt"] ?? new Date(nowFn()).toISOString()),
        };

        const tzCtx = resolveDesktopActionTimeZoneContext({
          explicitTimeZone: deps.timeZone,
          hostKind: deps.hostKind,
          hostTimeZone: resolveHostTimeZone(),
          syncedHomeTimeZone,
          syncedClientTimeZone,
          syncedClientTimeZoneUpdatedAt,
        });
        const actionResult = await pipeline.actionProcessor.processOpenBufferSettled(
          settledEvent,
          {
            timeZone: tzCtx.timeZone,
            homeTimeZone: tzCtx.homeTimeZone,
            ...(tzCtx.clientTimeZone ? { clientTimeZone: tzCtx.clientTimeZone } : {}),
            ...(tzCtx.clientTimeZoneObservedAt
              ? { clientTimeZoneObservedAt: tzCtx.clientTimeZoneObservedAt }
              : {}),
          },
        );
        deps.onShadowActionResult?.(actionResult);
        if (
          actionResult.status !== "skipped_already_assessed" &&
          actionResult.status !== "aborted_lease_expired" &&
          actionResult.status !== "aborted_stale_generation"
        ) {
          localActionRuns += 1;
        }
        lastShadowRunAtIso = new Date(nowFn()).toISOString();
        leaseStateMachine.recordProcessedAt(lastShadowRunAtIso);
        appendBrainWorkerDiag("job_completed", {
          jobType: job.jobType,
          durationMs: Math.max(0, nowFn() - jobStartedMs),
          actionStatus: actionResult.status,
          upserted: actionResult.upsertedProposals.length,
          withdrawn: actionResult.withdrawnProposals.length,
          clarifications: actionResult.submittedClarifications.length,
        });
        await emitShadowParityTelemetry({
          actionResult,
          localMemoryCandidateCount: 0,
          channelProfile: settledEvent.channelProfile,
          isBackfill: settledEvent.isBackfill,
        });
        workCompleted = true;
        await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
      } else if (job.jobType === "extract_closed_window") {
        const payload = job.payload as Record<string, unknown>;
        const windowId = String(payload["windowId"] ?? "");
        const closedWindow: ClosedWindow | null = windowId
          ? await pipeline.storage.getClosedWindow(windowId)
          : null;
        if (
          !closedWindow ||
          isConversationExcluded(
            closedWindow.sourceAccountId,
            closedWindow.channelId,
            closedWindow.conversationExternalId,
          )
        ) {
          workCompleted = true;
          await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
          return;
        }

        const tzCtx = resolveDesktopActionTimeZoneContext({
          explicitTimeZone: deps.timeZone,
          hostKind: deps.hostKind,
          hostTimeZone: resolveHostTimeZone(),
          syncedHomeTimeZone,
          syncedClientTimeZone,
          syncedClientTimeZoneUpdatedAt,
        });
        const actionResult = await pipeline.actionProcessor.processClosedWindow(
          closedWindow,
          {
            timeZone: tzCtx.timeZone,
            homeTimeZone: tzCtx.homeTimeZone,
            ...(tzCtx.clientTimeZone ? { clientTimeZone: tzCtx.clientTimeZone } : {}),
            ...(tzCtx.clientTimeZoneObservedAt
              ? { clientTimeZoneObservedAt: tzCtx.clientTimeZoneObservedAt }
              : {}),
          },
        );
        deps.onShadowActionResult?.(actionResult);
        const fenced =
          actionResult.status === "aborted_lease_expired" ||
          actionResult.status === "aborted_stale_generation";

        let localMemoryCandidateCount = 0;
        if (!fenced) {
          const memoryResult = await pipeline.memoryExtractor.extractFromClosedWindow(closedWindow);
          deps.onShadowMemoryResult?.(memoryResult);
          if (memoryResult.status === "processed") {
            localMemoryExtractions += 1;
            localMemoryCandidateCount =
              memoryResult.episodes.length +
              memoryResult.facts.length +
              memoryResult.preferences.length +
              memoryResult.routines.length +
              memoryResult.relationships.length;
          }
          if (actionResult.status !== "skipped_already_assessed") {
            localActionRuns += 1;
          }
        }

        lastShadowRunAtIso = new Date(nowFn()).toISOString();
        leaseStateMachine.recordProcessedAt(lastShadowRunAtIso);
        appendBrainWorkerDiag("job_completed", {
          jobType: job.jobType,
          durationMs: Math.max(0, nowFn() - jobStartedMs),
          actionStatus: actionResult.status,
          upserted: actionResult.upsertedProposals.length,
          withdrawn: actionResult.withdrawnProposals.length,
          clarifications: actionResult.submittedClarifications.length,
          memoryCandidates: localMemoryCandidateCount,
        });
        await emitShadowParityTelemetry({
          actionResult,
          localMemoryCandidateCount,
          channelProfile: mapConversationTypeToProfile(closedWindow.conversationType),
          isBackfill: closedWindow.isBackfill || payload["isBackfill"] === true,
        });
        workCompleted = true;
        await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
      } else if (job.jobType === "compact_historical_windows") {
        const payload = job.payload as Record<string, unknown>;
        const granularities = Array.isArray(payload["granularities"])
          ? payload["granularities"].filter(
              (g): g is CompactionGranularity =>
                g === "monthly" || g === "quarterly" || g === "yearly",
            )
          : undefined;
        await pipeline.compactionService.compactHistoricalWindows({
          ...(typeof payload["scopeKey"] === "string" && payload["scopeKey"].length > 0
            ? { scopeKey: payload["scopeKey"] }
            : {}),
          ...(granularities && granularities.length > 0 ? { granularities } : {}),
          ...(typeof payload["maxPeriodsPerRun"] === "number"
            ? { maxPeriodsPerRun: payload["maxPeriodsPerRun"] }
            : {}),
        });
        lastShadowRunAtIso = new Date(nowFn()).toISOString();
        workCompleted = true;
        await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
      } else {
        workCompleted = true;
        await pipeline.scheduler.completeJob(job.jobId, job.leaseToken);
      }
    } catch (err) {
      const code = err instanceof Error && err.name ? err.name.slice(0, 64) : "shadow_job_failed";
      const errorMessage = sanitizeDiagErrorMessage(err);
      if (workCompleted) {
        appendBrainWorkerDiag("job_complete_failed", {
          jobType: job.jobType,
          durationMs: Math.max(0, nowFn() - jobStartedMs),
          errorName: code,
          errorMessage,
        });
        console.warn(`[brain-worker] shadow job complete failed: ${code}: ${errorMessage}`);
        return;
      }
      const retryDelayMs = Math.min(5_000 * 2 ** Math.max(0, job.attempt - 1), 300_000);
      appendBrainWorkerDiag("job_failed", {
        jobType: job.jobType,
        attempt: job.attempt,
        retryDelayMs,
        durationMs: Math.max(0, nowFn() - jobStartedMs),
        errorName: code,
        errorMessage,
      });
      console.warn(`[brain-worker] shadow job failed: ${code}: ${errorMessage}`);
      await pipeline.scheduler.failJob(job.jobId, job.leaseToken, nowFn() + retryDelayMs, code);
    }
  }

  async function drainLiveJobs(): Promise<void> {
    if (!(await canDrainShadowJobs())) {
      return;
    }
    const pipeline = ensureShadowPipeline();
    const workerId = `brain-live-${deviceId}`;

    while (!disposed && canRunShadowInference()) {
      if (!(await canDequeueFromQueue(pipeline))) {
        break;
      }
      const job = await pipeline.jobQueue.leaseNext(["live"], workerId, LIVE_JOB_LEASE_TTL_MS, {
        excludeJobTypes: ["extract_closed_window", "compact_historical_windows"],
      });
      if (!job) {
        break;
      }
      await executeShadowJob(pipeline, job);
    }
    publishStatusChanged();
  }

  async function drainBackgroundJobs(): Promise<void> {
    if (!(await canDrainShadowJobs())) {
      return;
    }
    const pipeline = ensureShadowPipeline();
    const workerId = `brain-bg-${deviceId}`;

    let processedAnyJob = false;
    while (!disposed && canRunShadowInference()) {
      if (!(await canDequeueFromQueue(pipeline))) {
        break;
      }
      const bgLanes: JobLane[] = [];
      if (pipeline.scheduler.getEffectiveMaxBackfillConcurrency() > 0) {
        bgLanes.push("backfill");
      }
      if (pipeline.scheduler.getEffectiveMaxCompactionConcurrency() > 0) {
        bgLanes.push("compaction");
      }
      let job = await pipeline.jobQueue.leaseNext(
        ["live"],
        workerId,
        BACKGROUND_JOB_LEASE_TTL_MS,
        { jobTypes: ["extract_closed_window"] },
      );
      if (!job && bgLanes.length > 0) {
        job = await pipeline.jobQueue.leaseNext(bgLanes, workerId, BACKGROUND_JOB_LEASE_TTL_MS);
      }
      if (!job) {
        break;
      }
      processedAnyJob = true;
      await executeShadowJob(pipeline, job);
    }
    const COMPACTION_TICK_MIN_INTERVAL_MS = 5 * 60_000;
    const nowMs = nowFn();
    if (
      !disposed &&
      canRunShadowInference() &&
      !processedAnyJob &&
      nowMs - lastCompactionTickAtMs >= COMPACTION_TICK_MIN_INTERVAL_MS
    ) {
      const openBuffers = await pipeline.storage.listOpenBuffers({ status: "open" });
      if (openBuffers.length === 0) {
        lastCompactionTickAtMs = nowMs;
        const leaseSnap = leaseStateMachine.getSnapshot();
        const sysDecision = systemResourceMonitor.getDecision();
        await memoryExplorerService
          .runCompactionTick({
            pauseMode: leaseSnap.pauseMode,
            onBattery: sysDecision.sample.onBattery,
            lowDiskSpace: sysDecision.lowDiskSpace,
            liveQueued,
            backfillQueued,
          })
          .catch(() => {});
      }
    }
    publishStatusChanged();
  }

  function scheduleLiveDrain(): Promise<void> {
    const next = liveDrainChain.then(() => drainLiveJobs());
    liveDrainChain = next.catch(() => {});
    return liveDrainChain;
  }

  function scheduleBackgroundDrain(): Promise<void> {
    const next = backgroundDrainChain.then(() => drainBackgroundJobs());
    backgroundDrainChain = next.catch(() => {});
    return backgroundDrainChain;
  }

  function scheduleShadowDrain(options: { awaitBackground?: boolean } = {}): Promise<void> {
    const livePromise = scheduleLiveDrain();
    const bgPromise = scheduleBackgroundDrain();
    if (options.awaitBackground) {
      return Promise.all([livePromise, bgPromise]).then(() => undefined);
    }
    return livePromise;
  }

  async function flushShadowPipeline(
    options: { sweepNowMs?: number; flushOpenBuffers?: boolean; awaitBackground?: boolean } = {},
  ): Promise<void> {
    const pipeline = ensureShadowPipeline();
    const sweepMs = options.sweepNowMs ?? nowFn();
    if (options.flushOpenBuffers) {
      const openBuffers = await pipeline.storage.listOpenBuffers({ status: "open" });
      for (const buf of openBuffers) {
        if (isConversationExcluded(buf.sourceAccountId, buf.channelId, buf.conversationExternalId)) {
          continue;
        }
        const flushed = await pipeline.openBufferManager.flushBuffer(
          buf.bufferId,
          "manual",
          sweepMs,
        );
        if (flushed.settled) {
          await pipeline.scheduler.scheduleBufferSettledJob(flushed.settled);
        }
        await pipeline.scheduler.scheduleClosedWindowExtraction(flushed.closed, {
          isBackfill: flushed.closed.isBackfill,
          occurredAt: flushed.closed.latestOccurredAt ?? flushed.closed.closedAt,
          nowMs: sweepMs,
        });
      }
    }
    const swept = await pipeline.openBufferManager.sweepExpiredBuffers(sweepMs);
    for (const settled of swept.settled) {
      await pipeline.scheduler.scheduleBufferSettledJob(settled);
    }
    for (const closed of swept.closed) {
      await pipeline.scheduler.scheduleClosedWindowExtraction(closed, {
        isBackfill: closed.isBackfill,
        occurredAt: closed.latestOccurredAt ?? closed.closedAt,
        nowMs: sweepMs,
      });
    }
    await scheduleShadowDrain({
      awaitBackground:
        options.awaitBackground ??
        Boolean(options.flushOpenBuffers || options.sweepNowMs !== undefined),
    });
  }

  function createLeaseResolver() {
    return {
      getLeaseStatus: (observedLeaseGeneration?: number): VaultCaptureLeaseStatus => {
        const active = bundle.organizer.getActiveLeaseSnapshot();
        const snap = leaseStateMachine.getSnapshot();
        if (
          deviceSwitchController.getState().readOnlyMode ||
          snap.lastKnownLeaseState === "confirmed_another_holder"
        ) {
          return "superseded_other";
        }
        if (!active || active.status !== "active") {
          if (
            observedLeaseGeneration !== undefined &&
            observedLeaseGeneration < bundle.organizer.getCurrentWriterGeneration()
          ) {
            return "superseded_other";
          }
          return snap.vaultCaptureLeaseStatus;
        }
        if (active.brainDeviceId !== deviceId) {
          return "superseded_other";
        }
        if (
          observedLeaseGeneration !== undefined &&
          observedLeaseGeneration < active.writerGeneration
        ) {
          return "superseded_other";
        }
        return "active_self";
      },
    };
  }

  async function captureWithAttachments(
    input: VaultCaptureWithAttachmentsInput,
  ): Promise<BrainWorkerCaptureWithAttachmentsResult> {
    const effectiveMode = await syncRuntimeModes();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();

    if (
      deviceSwitchController.getState().readOnlyMode ||
      leaseSnap.lastKnownLeaseState === "confirmed_another_holder"
    ) {
      return {
        response: {
          ok: false,
          requestId: input.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: input.cursorCheckpoint,
          leaseStatus: "superseded_other",
          errorCode: "lease_superseded",
        },
        ocrResults: [],
        bufferResults: [],
        deletionResults: [],
        scheduledResults: [],
        tombstoneBlockedCount: 0,
        beyondHorizonCount: 0,
        retentions: [],
      };
    }

    if (vaultLocked || signedOutLocked || bindingManager.getPendingCollision()) {
      return {
        response: {
          ok: false,
          requestId: input.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: input.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "vault_locked",
        },
        ocrResults: [],
        bufferResults: [],
        deletionResults: [],
        scheduledResults: [],
        tombstoneBlockedCount: 0,
        beyondHorizonCount: 0,
        retentions: [],
      };
    }

    if (sysDecision.lowDiskSpace) {
      return {
        response: {
          ok: false,
          requestId: input.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: input.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "disk_low",
        },
        ocrResults: [],
        bufferResults: [],
        deletionResults: [],
        scheduledResults: [],
        tombstoneBlockedCount: 0,
        beyondHorizonCount: 0,
        retentions: [],
      };
    }

    if (effectiveMode === "paused_all") {
      return {
        response: {
          ok: false,
          requestId: input.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: input.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "paused_all",
        },
        ocrResults: [],
        bufferResults: [],
        deletionResults: [],
        scheduledResults: [],
        tombstoneBlockedCount: 0,
        beyondHorizonCount: 0,
        retentions: [],
      };
    }

    if (useSqliteVault && !activeSqliteStorage) {
      await openActiveSqliteStorageIfNeeded();
    }

    const storage = getActiveStoragePort();
    const searchIndex = getActiveSearchIndexPort();
    const jobQueue = getActiveJobQueuePort();
    const pipeline = ensureShadowPipeline();

    let hasLiveSelfChatCommit = false;
    const accountKey = `${input.sourceAccountId}::${input.channelId}`;
    const filteredEvents: VaultCaptureWithAttachmentsInput["events"] = [];
    for (const ev of input.events) {
      if (ev.kind === "account.profile") {
        const extracted = extractOwnIdentifiersFromAccountProfile(ev);
        if (extracted.length > 0) {
          let ownSet = ownIdentifiersByAccount.get(accountKey);
          if (!ownSet) {
            ownSet = new Set<string>();
            ownIdentifiersByAccount.set(accountKey, ownSet);
          }
          for (const id of extracted) {
            ownSet.add(id);
          }
        }
        filteredEvents.push(ev);
        continue;
      }
      if (ev.kind === "conversation.upserted") {
        const key = `${input.sourceAccountId}::${input.channelId}::${ev.conversation.externalId}`;
        if (ev.excluded) {
          excludedConversations.add(key);
          await pipeline.deletionCascade.execute({
            conversationExternalId: ev.conversation.externalId,
          });
        } else {
          excludedConversations.delete(key);
        }
        filteredEvents.push(ev);
        continue;
      }
      if (
        (ev.kind === "message.created" || ev.kind === "message.edited") &&
        isConversationExcluded(input.sourceAccountId, input.channelId, ev.conversation.externalId)
      ) {
        continue;
      }
      if (ev.kind === "message.created") {
        const convKey = `${accountKey}::${ev.conversation.externalId}`;
        if (ev.sender.isSelf !== true) {
          selfChatConversations.set(convKey, false);
        } else if (isSelfChatMessageEvent(ev, ownIdentifiersByAccount.get(accountKey))) {
          selfChatConversations.set(convKey, true);
          if (ev.mode !== "backfill") {
            hasLiveSelfChatCommit = true;
          }
        }
      }
      filteredEvents.push(ev);
    }

    if (filteredEvents.length === 0) {
      return {
        response: {
          ok: true,
          requestId: input.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: input.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
        },
        ocrResults: [],
        bufferResults: [],
        deletionResults: [],
        scheduledResults: [],
        tombstoneBlockedCount: 0,
        beyondHorizonCount: 0,
        retentions: [],
      };
    }

    const captureService = new VaultCaptureService({
      storage,
      jobQueue,
      ocrPort,
      leaseResolver: createLeaseResolver(),
      openBufferManager: pipeline.openBufferManager,
      scheduler: pipeline.scheduler,
      deletionCascade: pipeline.deletionCascade,
      now: nowFn,
    });
    captureService.setVaultLocked(vaultLocked);
    captureService.setDiskLow(sysDecision.lowDiskSpace);

    const detailed = await captureService.captureWithAttachments({
      ...input,
      events: filteredEvents,
    });
    const retentions: AttachmentRetentionRecord[] = [];

    if (detailed.response.ok) {
      for (const id of detailed.response.committedEvidenceIds) {
        seenEvidenceIds.add(id);
      }
      trackedCursors.set(
        `${input.sourceAccountId}:${input.channelId}`,
        detailed.response.cursorCheckpoint,
      );

      for (const ocr of detailed.ocrResults) {
        const attachment = await storage.getEvidenceAttachment(ocr.attachmentId);
        const evidenceId =
          attachment?.evidenceId ?? detailed.response.committedEvidenceIds[0] ?? ocr.attachmentId;
        const mimeType = attachment?.mimeType ?? "application/octet-stream";
        const fileName = attachment?.fileName ?? null;
        const ocrSucceeded =
          ocr.status === "ok" &&
          ocr.text.trim().length > 0 &&
          (ocr.confidence ?? 1) >= minOcrConfidence;

        if (ocrSucceeded) {
          const nowIso = new Date(nowFn()).toISOString();
          await storage.facts.upsert({
            id: `ocr_fact_${ocr.attachmentId}`,
            subjectId: "attachment",
            predicate: "ocr_extracted_text",
            objectValue: ocr.text.trim(),
            confidence: ocr.confidence ?? 0.9,
            evidenceIds: [evidenceId],
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          await searchIndex.upsertDocument({
            docId: `ocr_${ocr.attachmentId}`,
            kind: "evidence",
            ...(fileName ? { title: fileName } : {}),
            text: ocr.text.trim(),
            entityIds: [],
            provenanceIds: [evidenceId],
            occurredAt: input.events[0]?.occurredAt ?? nowIso,
          });
        }

        const record: AttachmentRetentionRecord = {
          attachmentId: ocr.attachmentId,
          evidenceId,
          mimeType,
          fileName,
          localOnly: !ocrAvailable ? true : ocrSucceeded,
          shouldUploadRawToCloud: !ocrAvailable ? false : !ocrSucceeded,
          ocrStatus: !ocrAvailable ? "unavailable" : ocr.status,
          extractedText: ocr.text,
          ...(ocr.confidence !== undefined ? { confidence: ocr.confidence } : {}),
          ...(ocr.metadata ? { metadata: ocr.metadata } : {}),
        };
        attachmentRetentions.set(ocr.attachmentId, record);
        retentions.push(record);
      }

      if (detailed.response.committedEvidenceIds.length > 0) {
        appendBrainWorkerDiag("capture_committed", {
          channelId: input.channelId,
          committed: detailed.response.committedEvidenceIds.length,
          hasLiveSelfChatCommit,
          settled: detailed.bufferResults.reduce((sum, b) => sum + b.settledEvents.length, 0),
          closed: detailed.bufferResults.reduce((sum, b) => sum + b.closedWindows.length, 0),
        });
        publishStatusChanged();
      }
      if (
        detailed.scheduledResults.some((s) => s.scheduled) ||
        detailed.bufferResults.some(
          (b) => b.settledEvents.length > 0 || b.closedWindows.length > 0,
        )
      ) {
        void scheduleShadowDrain();
      }
      if (hasLiveSelfChatCommit && detailed.response.committedEvidenceIds.length > 0) {
        scheduleSelfChatSweep();
      }
    }

    return {
      ...detailed,
      retentions,
    };
  }

  async function ensureSqliteVaultSeededIfNeeded(): Promise<string> {
    const dbPath = getVaultSqlitePath();
    if (!vaultDek) {
      await loadOrProvisionVaultSecrets();
    }
    if (!vaultDek) {
      throw new Error("Vault DEK is unavailable.");
    }
    const wasOpen = Boolean(activeSqliteStorage);
    closeActiveSqliteStorage();
    const mod = await (deps.sqliteLoader
      ? deps.sqliteLoader()
      : import("@mnevie/brain-storage-sqlite"));
    activeSqliteModule = mod;
    const storage = mod.SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: vaultDek,
      vaultId,
      now: nowFn,
    });
    try {
      const existingKeys = await storage.getInboxKeyPair();
      if (!existingKeys.privateKeyPem && inboxKeyPair) {
        await storage.setInboxKeyPair(inboxKeyPair);
      } else if (existingKeys.privateKeyPem && existingKeys.publicKeyPem) {
        inboxKeyPair = {
          privateKeyPem: existingKeys.privateKeyPem,
          publicKeyPem: existingKeys.publicKeyPem,
        };
        const store = await resolveSecretStore();
        await store.setSecret(VAULT_INBOX_KEYS_SECRET_KEY, JSON.stringify(inboxKeyPair));
      }
    } finally {
      storage.close();
    }
    if (wasOpen) {
      await openActiveSqliteStorageIfNeeded();
    }
    return dbPath;
  }

  async function processCaptureRequestMessage(
    reqMsg: VaultCapturePortRequestMessage,
  ): Promise<VaultCapturePortResponseMessage> {
    const parsed = VaultCaptureRequestSchema.safeParse(reqMsg.payload);
    if (!parsed.success) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: reqMsg.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: "invalid",
          leaseStatus: leaseMode,
          errorCode: "invalid_event",
        },
      };
    }

    const effectiveMode = await syncRuntimeModes();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();

    if (
      deviceSwitchController.getState().readOnlyMode ||
      leaseSnap.lastKnownLeaseState === "confirmed_another_holder"
    ) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: "superseded_other",
          errorCode: "lease_superseded",
        },
      };
    }

    if (vaultLocked || signedOutLocked || bindingManager.getPendingCollision()) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "vault_locked",
        },
      };
    }

    if (sysDecision.lowDiskSpace) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "disk_low",
        },
      };
    }

    if (effectiveMode === "paused_all") {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "paused_all",
        },
      };
    }

    const res = (await captureWithAttachments(parsed.data)).response;
    if (res.leaseStatus === "superseded_other" || res.errorCode === "lease_superseded") {
      leaseStateMachine.onAnotherHolderConfirmed({
        writerGeneration: parsed.data.observedLeaseGeneration,
      });
    }
    leaseMode = leaseStateMachine.getSnapshot().vaultCaptureLeaseStatus;

    if (res.ok) {
      for (const id of res.committedEvidenceIds) {
        seenEvidenceIds.add(id);
      }
      trackedCursors.set(
        `${parsed.data.sourceAccountId}:${parsed.data.channelId}`,
        res.cursorCheckpoint,
      );
      if (res.committedEvidenceIds.length > 0) {
        if (effectiveMode === "paused_processing" || !leaseSnap.capabilities.canProcess) {
          let newBackfill = 0;
          for (const ev of parsed.data.events) {
            if (ev.mode === "backfill") newBackfill += 1;
          }
          // Bound queued delta to newly committed items
          const totalCommitted = res.committedEvidenceIds.length;
          const bf = Math.min(totalCommitted, newBackfill);
          const lv = Math.max(0, totalCommitted - bf);
          backfillQueued += bf;
          liveQueued += lv;
        } else {
          leaseStateMachine.recordProcessedAt(new Date(nowFn()).toISOString());
          organizerProfileSync?.schedulePush();
        }
        publishStatusChanged();
      }
    }

    return {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      type: "vault_capture_response",
      requestId: reqMsg.requestId,
      response: {
        ...res,
        leaseStatus: leaseStateMachine.getSnapshot().vaultCaptureLeaseStatus,
      },
    };
  }

  function attachCapturePort(rawPort: RawMessagePortLike): void {
    detachCapturePort();
    const wrapped = wrapRawMessagePort(rawPort);
    capturePort = wrapped;

    unsubCapturePortMsg = wrapped.onMessage((raw) => {
      if (disposed || !isVaultCapturePortRequest(raw)) {
        return;
      }
      void processCaptureRequestMessage(raw)
        .then((reply) => {
          if (!disposed && capturePort === wrapped) {
            wrapped.postMessage(reply);
          }
        })
        .catch((err) => {
          if (!disposed && capturePort === wrapped) {
            wrapped.postMessage({
              channel: VAULT_CAPTURE_IPC_CHANNEL,
              type: "vault_capture_response",
              requestId: raw.requestId,
              error: {
                code: "brain_capture_internal_error",
                message: err instanceof Error ? err.message : "Vault capture failed",
              },
            } satisfies VaultCapturePortResponseMessage);
          }
        });
    });

    unsubCapturePortClose = wrapped.onClose(() => {
      if (capturePort === wrapped) {
        capturePort = null;
        unsubCapturePortMsg = null;
        unsubCapturePortClose = null;
      }
    });

    wrapped.start();
  }

  async function handleCommand(
    msg: MainToBrainMessage,
    ports?: readonly unknown[],
  ): Promise<void> {
    switch (msg.type) {
      case "ping": {
        post({ type: "pong", requestId: msg.requestId });
        return;
      }

      case "secret_store_response": {
        const pending = pendingSecretStoreRpcs.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingSecretStoreRpcs.delete(msg.requestId);
        if (msg.error) {
          pending.reject(new Error(msg.error));
        } else {
          pending.resolve(msg.value ?? null);
        }
        return;
      }

      case "delete_cloud_account_response": {
        const pending = pendingCloudDeleteRpcs.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingCloudDeleteRpcs.delete(msg.requestId);
        if (msg.ok) {
          pending.resolve();
        } else {
          const errCode = msg.error ?? "cloud_account_deletion_unavailable";
          pending.reject(Object.assign(new Error(errCode), { code: errCode }));
        }
        return;
      }

      case "init": {
        evalConsentStore.abortQueuedUploads();
        closeActiveSqliteStorage();
        deviceId = msg.config.deviceId?.trim() || deviceId;
        vaultDir = msg.config.vaultDir?.trim() || null;
        useSqliteVault = Boolean(msg.config.useSqliteVault && vaultDir);
        runtimePlatformKind = msg.config.platformKind ?? deps.platformKind ?? getPlatformKind();
        runtimeMode = msg.config.runtimeMode ?? deps.runtimeMode ?? "single_user";
        runtimeHostKind = msg.config.hostKind ?? deps.hostKind ?? "desktop";
        allowTestSecretStoreFallback =
          process.env.NODE_ENV === "production"
            ? false
            : (msg.config.allowTestSecretStoreFallback ??
              deps.allowTestSecretStoreFallback ??
              true);
        resolvedOcr = resolvePlatformOcr(runtimePlatformKind);
        ocrPort = resolvedOcr.port;
        ocrAvailable = resolvedOcr.available;
        ocrUnavailableReason = resolvedOcr.unavailableReason;
        runtimeDashboardBaseUrl = msg.config.dashboardBaseUrl?.trim() || undefined;
        runtimeAuthToken = msg.config.authToken ?? undefined;
        authorityMode = "desktop_primary";
        shadowMode = false;
        shadowParityEnabled = msg.config.shadowParityEnabled ?? deps.shadowParityEnabled ?? true;
        resolvedSecretStore = deps.secretStore ?? null;
        if (vaultDir) {
          savePersistedAuthorityMode(vaultDir, "desktop_primary");
        }

        if (vaultDir) {
          fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
          bindingManager = new VaultBindingManager({
            bindingFilePath: path.join(vaultDir, "vault-binding.json"),
            initialVaultId: msg.config.vaultId,
            now: nowFn,
            archiveLocalVaultFiles: archiveVaultFilesForDir(vaultDir),
          });
        } else if (msg.config.vaultId?.trim()) {
          bindingManager = new VaultBindingManager({
            initialVaultId: msg.config.vaultId.trim(),
            now: nowFn,
            archiveLocalVaultFiles: archiveVaultFilesForDir(null),
          });
        }

        const loadedRec = bindingManager.getRecord();
        vaultId = loadedRec.vaultId;
        vaultLocked = loadedRec.vaultLocked;
        signedOutLocked = loadedRec.signedOutLocked;

        await loadOrProvisionVaultSecrets();

        if (useSqliteVault && vaultDir && vaultDek) {
          const mod = await (deps.sqliteLoader
            ? deps.sqliteLoader()
            : import("@mnevie/brain-storage-sqlite"));
          const dbPath = path.join(vaultDir, "vault.sqlite");
          const preMig = await backupManager.openWithPreMigrationSnapshot({
            dbPath,
            encryptionKeyHexOrBuffer: vaultDek,
            vaultId,
            snapshotDir: path.join(vaultDir, "snapshots"),
            targetSchemaVersion: mod.SCHEMA_VERSION,
          });
          if (!preMig.ok) {
            throw new Error(preMig.errorMessage ?? "Failed to open encrypted SQLite vault.");
          }
          await ensureSqliteVaultSeededIfNeeded();
          await openActiveSqliteStorageIfNeeded();
        }

        bundle = createFreshBundle(msg.config);
        bundle.vaultCapture.setVaultLocked(vaultLocked);
        bindManagers(msg.config);
        brokerConfigured = Boolean(msg.config.brokerBaseUrl && msg.config.authToken);

        if (brokerConfigured) {
          if (
            !deps.contactsSyncAdapter &&
            shouldEnableMacOsContactsSync({
              platform: runtimePlatformKind,
              runtimeMode,
              hostKind: runtimeHostKind,
            })
          ) {
            const adapter = await loadDefaultMacOsContactsSyncAdapter({
              executionLedgerPath: msg.config.vaultDir
                ? path.join(msg.config.vaultDir, "apple-contact-executions.json")
                : undefined,
              platform: runtimePlatformKind,
              runtimeMode,
              hostKind: runtimeHostKind,
            });
            if (adapter && !disposed) {
              contactsSyncManager?.configure({ nativeAdapter: adapter });
            }
          }
          if (
            deps.contactsSyncAdapter ||
            shouldEnableMacOsContactsSync({
              platform: runtimePlatformKind,
              runtimeMode,
              hostKind: runtimeHostKind,
            })
          ) {
            contactsSyncManager?.start();
          }
          void connectionManager.start().catch(() => {});
        }

        initialized = true;
        {
          const restoredSchedule = cloudBackupManager.loadPersistedSchedule({
            scheduleStatePath: getCloudBackupScheduleStatePath(),
            onScheduledTick: runScheduledCloudBackupTick,
            ...(deps.cloudBackupCatchUpDelayMs !== undefined
              ? { startupCatchUpDelayMs: deps.cloudBackupCatchUpDelayMs }
              : {}),
          });
          if (restoredSchedule.lastScheduledRunAt && !lastBackupAtIso) {
            lastBackupAtIso = restoredSchedule.lastScheduledRunAt;
          }
        }
        if (
          loadedRec.boundUserId !== null &&
          !signedOutLocked &&
          runtimeDashboardBaseUrl &&
          runtimeAuthToken
        ) {
          void evalConsentStore.syncFromCloud().catch(() => {});
          void cloudBackupManager.triggerIfDue().catch(() => {});
        }
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "attach_vault_capture_port": {
        const rawPort = ports?.[0] as RawMessagePortLike | undefined;
        if (!rawPort || typeof rawPort.postMessage !== "function") {
          post({
            type: "rpc_error",
            requestId: msg.requestId,
            errorCode: "missing_message_port",
            message: "attach_vault_capture_port requires a transferred MessagePort.",
          });
          return;
        }
        attachCapturePort(rawPort);
        post({ type: "rpc_result", requestId: msg.requestId, data: { attached: true } });
        return;
      }

      case "get_vault_stats": {
        post({ type: "rpc_result", requestId: msg.requestId, data: await buildStats() });
        return;
      }

      case "get_vault_lifecycle_state": {
        post({ type: "rpc_result", requestId: msg.requestId, data: buildLifecycleState() });
        return;
      }

      case "set_vault_locked": {
        vaultLocked = msg.locked;
        if (msg.locked) {
          evalConsentStore.abortQueuedUploads();
        }
        bindingManager.setLockState({ vaultLocked: msg.locked });
        bundle.vaultCapture.setVaultLocked(msg.locked);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "set_lease_mode": {
        if (msg.mode === "unleased") {
          const active = bundle.organizer.getActiveLeaseSnapshot();
          if (active && active.status === "active") {
            await bundle.organizer.releaseLease({
              leaseId: active.leaseId,
              brainDeviceId: active.brainDeviceId,
              writerGeneration: active.writerGeneration,
            });
          }
          leaseStateMachine.onLeaseReleased();
          leaseMode = "unleased";
        } else if (msg.mode === "active_self") {
          const acquired = await bundle.organizer.acquireLease({
            brainDeviceId: deviceId,
            takeover: true,
          });
          leaseStateMachine.onTakeoverConfirmed({
            leaseId: acquired.leaseId,
            writerGeneration: msg.writerGeneration ?? acquired.writerGeneration,
            expiresAtIso: acquired.expiresAt,
          });
          leaseMode = "active_self";
        } else if (msg.mode === "superseded_other") {
          const displaced = await bundle.organizer.acquireLease({
            brainDeviceId: "other-displacing-device",
            takeover: true,
          });
          leaseStateMachine.onAnotherHolderConfirmed({
            holderDeviceId: displaced.brainDeviceId,
            holderDeviceLabel: "Another device",
            writerGeneration: msg.writerGeneration ?? displaced.writerGeneration,
          });
          leaseMode = "superseded_other";
        }
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "set_pause_mode": {
        leaseStateMachine.setPauseMode(msg.pauseMode);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "update_system_resources": {
        systemResourceMonitor.applySampleOverride(msg.sample);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "configure_broker_session": {
        if (msg.signedInUserId === null) {
          evalConsentStore.abortQueuedUploads();
          brokerConfigured = false;
          contactsSyncManager?.stop();
          runtimeAuthToken = undefined;
          organizerProfileSync?.updateConfig({ authToken: null });
          await connectionManager.disconnect({ releaseLease: Boolean(msg.releaseLease) });
          leaseStateMachine.onSignedOut();
        } else {
          if (msg.signedInUserId) {
            if (
              bindingManager.getRecord().boundUserId !== null &&
              bindingManager.getRecord().boundUserId !== msg.signedInUserId
            ) {
              evalConsentStore.abortQueuedUploads();
            }
            leaseStateMachine.onSignedIn({ userId: msg.signedInUserId });
          }
          const prevInferenceConfigured = httpInferenceAdapter.isConfigured();
          const prevOrganizerConfigured = httpOrganizerAdapter.isConfigured();
          const prevDashboardBaseUrl = runtimeDashboardBaseUrl;
          if (msg.dashboardBaseUrl !== undefined) {
            runtimeDashboardBaseUrl = msg.dashboardBaseUrl?.trim() || undefined;
          }
          if (msg.authToken !== undefined) {
            runtimeAuthToken = msg.authToken ?? undefined;
          }
          // Avoid tearing down OpenBufferActionProcessor on routine authToken refreshes:
          // httpInferenceAdapter and httpOrganizerAdapter read runtimeAuthToken dynamically.
          // Only rebind when the pipeline is not yet created or adapter configuration/URL changed.
          if (
            !shadowPipeline ||
            prevInferenceConfigured !== httpInferenceAdapter.isConfigured() ||
            prevOrganizerConfigured !== httpOrganizerAdapter.isConfigured() ||
            prevDashboardBaseUrl !== runtimeDashboardBaseUrl
          ) {
            rebindShadowPipeline();
          }
          organizerProfileSync?.updateConfig({
            apiBaseUrl: runtimeDashboardBaseUrl ?? null,
            authToken: runtimeAuthToken ?? null,
          });
          connectionManager.configure({
            brokerBaseUrl: msg.brokerBaseUrl,
            authToken: msg.authToken,
          });
          contactsSyncManager?.configure({
            cloudBaseUrl: msg.brokerBaseUrl,
            authToken: msg.authToken,
          });
          if (msg.brokerBaseUrl !== undefined && msg.authToken !== undefined) {
            brokerConfigured = Boolean(msg.brokerBaseUrl && msg.authToken);
          }
          if ((brokerConfigured || msg.connect) && msg.connect !== false) {
            const allowNativeMacContacts = shouldEnableMacOsContactsSync({
              platform: runtimePlatformKind,
              runtimeMode,
              hostKind: runtimeHostKind,
            });
            if (!deps.contactsSyncAdapter && allowNativeMacContacts) {
              const adapter = await loadDefaultMacOsContactsSyncAdapter({
                executionLedgerPath: vaultDir
                  ? path.join(vaultDir, "apple-contact-executions.json")
                  : undefined,
                platform: runtimePlatformKind,
                runtimeMode,
                hostKind: runtimeHostKind,
              });
              if (adapter && !disposed) {
                contactsSyncManager?.configure({ nativeAdapter: adapter });
              }
            }
            if (deps.contactsSyncAdapter || allowNativeMacContacts) {
              contactsSyncManager?.start();
            } else {
              contactsSyncManager?.stop();
            }
          }
          if (msg.connect) {
            brokerConfigured = true;
            await connectionManager.start({ takeover: Boolean(msg.takeover) });
          } else if (msg.connect === false) {
            contactsSyncManager?.stop();
            await connectionManager.disconnect({ releaseLease: Boolean(msg.releaseLease) });
          }
          if (
            msg.signedInUserId &&
            bindingManager.getRecord().boundUserId === msg.signedInUserId &&
            !signedOutLocked &&
            runtimeDashboardBaseUrl &&
            runtimeAuthToken
          ) {
            void evalConsentStore.syncFromCloud().catch(() => {});
          }
          if (
            !signedOutLocked &&
            bindingManager.getRecord().boundUserId !== null &&
            (deps.cloudBackupClient || (runtimeDashboardBaseUrl && runtimeAuthToken))
          ) {
            void cloudBackupManager.triggerIfDue().catch(() => {});
          }
        }
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "set_email_quota_status": {
        emailQuota = msg.quota ? { ...msg.quota } : null;
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "record_processed_event": {
        if (msg.liveQueued !== undefined) {
          liveQueued = Math.max(0, msg.liveQueued);
        }
        if (msg.backfillQueued !== undefined) {
          backfillQueued = Math.max(0, msg.backfillQueued);
        }
        leaseStateMachine.recordProcessedAt(
          msg.processedAtIso ?? new Date(nowFn()).toISOString(),
        );
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "evaluate_sign_in_binding": {
        const prevUserId = bindingManager.getRecord().boundUserId;
        const evaluation = bindingManager.evaluateSignIn(msg.input);
        vaultId = evaluation.record.vaultId;
        vaultLocked = evaluation.record.vaultLocked;
        signedOutLocked = evaluation.record.signedOutLocked;
        bundle.vaultCapture.setVaultLocked(vaultLocked);
        if (evaluation.status !== "bound" || prevUserId !== evaluation.record.boundUserId) {
          evalConsentStore.abortQueuedUploads();
        }
        if (evaluation.status === "bound") {
          leaseStateMachine.onSignedIn({ userId: msg.input.userId });
          if (!vaultDek) {
            await loadOrProvisionVaultSecrets();
          }
          if (!signedOutLocked && runtimeDashboardBaseUrl && runtimeAuthToken) {
            void evalConsentStore.syncFromCloud().catch(() => {});
          }
        }
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { evaluation, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "resolve_vault_collision": {
        const prevVaultId = bindingManager.getRecord().vaultId;
        const prevUserId = bindingManager.getRecord().boundUserId;
        const result = await bindingManager.resolveCollision(msg.choice);
        vaultId = result.record.vaultId;
        vaultLocked = result.record.vaultLocked;
        signedOutLocked = result.record.signedOutLocked;
        bundle.vaultCapture.setVaultLocked(vaultLocked);

        if (
          result.resolved &&
          (result.record.vaultId !== prevVaultId || result.record.boundUserId !== prevUserId)
        ) {
          evalConsentStore.abortQueuedUploads();
        }
        if (result.resolved && result.record.boundUserId) {
          leaseStateMachine.onSignedIn({ userId: result.record.boundUserId });
        }

        if (result.resolved && result.record.vaultId !== prevVaultId) {
          closeActiveSqliteStorage();
          await rotateVaultSecrets(prevVaultId);
          seenEvidenceIds.clear();
          trackedCursors.clear();
          bundle = createFreshBundle({ deviceId });
          bundle.vaultCapture.setVaultLocked(vaultLocked);
          if (useSqliteVault && vaultDir) {
            await ensureSqliteVaultSeededIfNeeded();
            await openActiveSqliteStorageIfNeeded();
          }
          rebindOrganizerProfileSync();
          rebindShadowPipeline();
        }
        if (
          result.resolved &&
          result.record.boundUserId &&
          !signedOutLocked &&
          runtimeDashboardBaseUrl &&
          runtimeAuthToken
        ) {
          void evalConsentStore.syncFromCloud().catch(() => {});
        }
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "execute_sign_out": {
        pendingWipeClearArchives = false;
        const result = await signOutController.executeSignOut(msg.input);
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "execute_account_deletion": {
        pendingDeleteConfirmationPhrase = msg.input.confirmationPhrase;
        pendingWipeClearArchives = true;
        try {
          const result = await signOutController.executeAccountDeletion(msg.input);
          post({
            type: "rpc_result",
            requestId: msg.requestId,
            data: { result, lifecycle: buildLifecycleState() },
          });
          publishStatusChanged();
        } finally {
          pendingWipeClearArchives = false;
        }
        return;
      }

      case "evaluate_device_switch": {
        const rec = bindingManager.getRecord();
        deviceSwitchController.evaluate({
          leaseStatus: msg.input.leaseStatus,
          localVaultId: rec.vaultId,
          localWriterGeneration: rec.writerGeneration,
          cloudActiveVaultId: msg.input.cloudActiveVaultId,
          cloudWriterGeneration: msg.input.cloudWriterGeneration,
          currentHolderDeviceLabel: msg.input.currentHolderDeviceLabel,
          currentHolderLastActiveAtIso: msg.input.currentHolderLastActiveAtIso,
          strandedOfflineEvidenceCount: msg.input.strandedOfflineEvidenceCount,
        });
        if (deviceSwitchController.getState().readOnlyMode) {
          leaseStateMachine.onAnotherHolderConfirmed({
            holderDeviceLabel: msg.input.currentHolderDeviceLabel ?? undefined,
            writerGeneration: msg.input.cloudWriterGeneration,
          });
          await syncRuntimeModes();
          bundle.vaultCapture.setVaultLocked(true);
        }
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "confirm_device_switch": {
        const rec = bindingManager.getRecord();
        const result = await deviceSwitchController.confirmSwitchToThisDevice({
          localVaultId: rec.vaultId,
          confirmStrandedEvidenceWarning: msg.confirmStrandedEvidenceWarning,
        });
        const nextGen =
          typeof msg.newWriterGeneration === "number"
            ? Math.max(msg.newWriterGeneration, result.newWriterGeneration)
            : result.newWriterGeneration;
        bindingManager.setWriterGeneration(nextGen);
        if (leaseStateMachine.getSnapshot().writerGeneration < nextGen) {
          leaseStateMachine.onTakeoverConfirmed({
            leaseId: bundle.organizer.getActiveLeaseSnapshot()?.leaseId ?? "device-switch-lease",
            writerGeneration: nextGen,
            expiresAtIso: new Date(nowFn() + 60_000).toISOString(),
          });
        }
        vaultLocked = false;
        bindingManager.setLockState({ vaultLocked: false });
        bundle.vaultCapture.setVaultLocked(false);
        await syncRuntimeModes();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "acknowledge_read_only_mode": {
        deviceSwitchController.acknowledgeReadOnlyMode();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "export_vault_backup": {
        closeActiveSqliteStorage();
        const dbPath = await ensureSqliteVaultSeededIfNeeded();
        if (!vaultDek) {
          throw new Error("Vault DEK is unavailable for backup export.");
        }
        const result = await backupManager.exportBackup({
          dbPath,
          encryptionKeyHexOrBuffer: vaultDek,
          destPath: msg.input.destPath,
          password: msg.input.password,
          vaultId,
          snapshotDir: vaultDir ? path.join(vaultDir, "snapshots") : undefined,
        });
        await openActiveSqliteStorageIfNeeded();
        rebindOrganizerProfileSync();
        rebindShadowPipeline();
        lastBackupAtIso = result.descriptor.createdAt;
        lastBackupPath = result.filePath;
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "inspect_vault_backup": {
        const inspection = await backupManager.inspectBackup({
          archivePath: msg.input.archivePath,
          password: msg.input.password,
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: inspection,
        });
        return;
      }

      case "restore_vault_backup": {
        closeActiveSqliteStorage();
        const dbPath = getVaultSqlitePath();
        if (!vaultDek) {
          await loadOrProvisionVaultSecrets();
        }
        if (!vaultDek) {
          throw new Error("Vault DEK is unavailable for restore.");
        }
        const rec = bindingManager.getRecord();
        const isSignedIn = rec.boundUserId !== null && !signedOutLocked;
        const result = await backupManager.restoreBackup({
          archivePath: msg.input.archivePath,
          password: msg.input.password,
          dbPath,
          encryptionKeyHexOrBuffer: vaultDek,
          snapshotDir: vaultDir ? path.join(vaultDir, "snapshots") : undefined,
          confirmPointInTimeOverwrite: msg.input.confirmPointInTimeOverwrite,
          signedIn: isSignedIn,
          onReplayPendingInbox:
            deps.replayPendingInbox ??
            (brokerConfigured
              ? async () => {
                  await connectionManager.start();
                }
              : undefined),
          onBumpWriterGeneration: async () => {
            const nextGen = rec.writerGeneration + 1;
            bindingManager.setWriterGeneration(nextGen);
            return nextGen;
          },
        });
        bindingManager.adoptRestoredVault({
          vaultId: result.descriptor.vaultId,
          lastOrganizerEventSeq: result.lastOrganizerEventSeq,
          writerGeneration: result.bumpedWriterGeneration ?? undefined,
        });
        vaultId = result.descriptor.vaultId;
        await ensureSqliteVaultSeededIfNeeded();
        await openActiveSqliteStorageIfNeeded();
        seenEvidenceIds.clear();
        if (activeSqliteStorage) {
          const restoredEvidenceRows = activeSqliteStorage.db
            .prepare("SELECT evidence_id FROM evidence")
            .all() as Array<{ evidence_id: string }>;
          for (const row of restoredEvidenceRows) {
            seenEvidenceIds.add(row.evidence_id);
          }
        }
        rebindOrganizerProfileSync();
        rebindShadowPipeline();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "export_open_vault": {
        const wasOpen = Boolean(activeSqliteStorage);
        closeActiveSqliteStorage();
        const dbPath = await ensureSqliteVaultSeededIfNeeded();
        if (!vaultDek) {
          throw new Error("Vault DEK is unavailable for open export.");
        }
        try {
          const result = await exportOpenVaultFromWorker({
            dbPath,
            encryptionKeyHexOrBuffer: vaultDek,
            vaultId,
            snapshotDir: vaultDir ? path.join(vaultDir, "snapshots") : undefined,
            outputDir: msg.input.outputDir,
            includeAttachments: msg.input.includeAttachments,
            sqliteLoader: deps.sqliteLoader,
          });
          post({
            type: "rpc_result",
            requestId: msg.requestId,
            data: { result, lifecycle: buildLifecycleState() },
          });
        } finally {
          if (wasOpen) {
            await openActiveSqliteStorageIfNeeded();
            rebindOrganizerProfileSync();
            rebindShadowPipeline();
          }
        }
        return;
      }

      case "list_cloud_backups": {
        const client = resolveCloudBackupClient({
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        const list = await client.listBackups();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: {
            backups: list.backups,
            health: list.health,
            schedule: getCloudBackupScheduleView(),
          },
        });
        return;
      }

      case "run_cloud_backup": {
        const providedPassword = msg.input.password?.trim() ?? "";
        let effectivePassword = providedPassword;
        if (!effectivePassword && hasStoredCloudBackupPassword) {
          const store = await resolveSecretStore();
          effectivePassword =
            (await store.getSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY))?.trim() ?? "";
        }
        if (!effectivePassword) {
          throw new Error("Enter a cloud backup encryption password.");
        }
        const result = await executeCloudBackup({
          password: effectivePassword,
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        if (hasStoredCloudBackupPassword && providedPassword) {
          const store = await resolveSecretStore();
          await store.setSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY, effectivePassword);
        }
        cloudBackupManager.recordManualBackupSuccess(
          result.backup.verifiedAt ?? result.backup.createdAt,
        );
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "rotate_cloud_backup_password": {
        const client = resolveCloudBackupClient({
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        const result = await cloudBackupManager.rotateCloudBackupPassword({
          vaultId,
          deviceId,
          oldPassword: msg.input.oldPassword,
          newPassword: msg.input.newPassword,
          cloudClient: client,
          manifestCachePath: vaultDir
            ? path.join(vaultDir, "cloud-backup-manifest-cache.json")
            : undefined,
        });
        if (hasStoredCloudBackupPassword) {
          const store = await resolveSecretStore();
          await store.setSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY, msg.input.newPassword);
        }
        lastBackupAtIso = result.backup.verifiedAt ?? result.backup.createdAt;
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        publishStatusChanged();
        return;
      }

      case "restore_cloud_backup": {
        closeActiveSqliteStorage();
        const dbPath = getVaultSqlitePath();
        if (!vaultDek) {
          await loadOrProvisionVaultSecrets();
        }
        if (!vaultDek) {
          throw new Error("Vault DEK is unavailable for cloud backup restore.");
        }
        const client = resolveCloudBackupClient({
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        const rec = bindingManager.getRecord();
        const isSignedIn = rec.boundUserId !== null && !signedOutLocked;
        const result = await cloudBackupManager.restoreCloudBackup({
          backupId: msg.input.backupId,
          password: msg.input.password,
          confirmPointInTimeOverwrite: msg.input.confirmPointInTimeOverwrite,
          dbPath,
          encryptionKeyHexOrBuffer: vaultDek,
          snapshotDir: vaultDir ? path.join(vaultDir, "snapshots") : undefined,
          cloudClient: client,
          signedIn: isSignedIn,
          onReplayPendingInbox:
            deps.replayPendingInbox ??
            (brokerConfigured
              ? async () => {
                  await connectionManager.start();
                }
              : undefined),
          onBumpWriterGeneration: async () => {
            const nextGen = rec.writerGeneration + 1;
            bindingManager.setWriterGeneration(nextGen);
            return nextGen;
          },
        });
        bindingManager.adoptRestoredVault({
          vaultId: result.verification.vaultId,
          lastOrganizerEventSeq: result.verification.backupWatermarkSeq,
          writerGeneration: result.bumpedWriterGeneration ?? undefined,
        });
        vaultId = result.verification.vaultId;
        await ensureSqliteVaultSeededIfNeeded();
        await openActiveSqliteStorageIfNeeded();
        seenEvidenceIds.clear();
        if (activeSqliteStorage) {
          const restoredEvidenceRows = activeSqliteStorage.db
            .prepare("SELECT evidence_id FROM evidence")
            .all() as Array<{ evidence_id: string }>;
          for (const row of restoredEvidenceRows) {
            seenEvidenceIds.add(row.evidence_id);
          }
        }
        rebindOrganizerProfileSync();
        rebindShadowPipeline();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "download_cloud_backup": {
        const client = resolveCloudBackupClient({
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        const result = await cloudBackupManager.downloadCloudBackupToFile({
          backupId: msg.input.backupId,
          destPath: msg.input.destPath,
          cloudClient: client,
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "delete_cloud_backup": {
        const client = resolveCloudBackupClient({
          dashboardBaseUrl: msg.dashboardBaseUrl,
          authToken: msg.authToken,
        });
        const result = await client.deleteBackup(msg.backupId);
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { result, lifecycle: buildLifecycleState() },
        });
        return;
      }

      case "configure_cloud_backup_schedule": {
        const store = await resolveSecretStore();
        if (msg.input.clearStoredPassword) {
          await store.deleteSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY);
          hasStoredCloudBackupPassword = false;
        }
        if (typeof msg.input.password === "string" && msg.input.password.length > 0) {
          await store.setSecret(VAULT_CLOUD_BACKUP_PASSWORD_SECRET_KEY, msg.input.password);
          hasStoredCloudBackupPassword = true;
        }
        if (msg.input.enabled && !hasStoredCloudBackupPassword) {
          throw new Error(
            "Enter your cloud backup encryption password before enabling daily auto-backup.",
          );
        }
        cloudBackupManager.configureSchedule({
          enabled: msg.input.enabled,
          intervalMs: msg.input.intervalMs,
          scheduleStatePath: getCloudBackupScheduleStatePath(),
          onScheduledTick: runScheduledCloudBackupTick,
        });
        const scheduleView = getCloudBackupScheduleView();
        appendBrainWorkerDiag("cloud_backup_schedule_updated", {
          enabled: scheduleView.enabled,
          intervalMs: scheduleView.intervalMs,
          hasStoredPassword: scheduleView.hasStoredPassword ?? false,
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: scheduleView,
        });
        publishStatusChanged();
        return;
      }

      case "import_legacy_cloud_snapshot": {
        let proof: RestoreVerificationProof;
        if (deps.importLegacyCloudSnapshot) {
          proof = await deps.importLegacyCloudSnapshot({
            snapshot: msg.snapshot,
            deviceId,
            vaultId,
            ...(msg.verifiedAt ? { verifiedAt: msg.verifiedAt } : {}),
          });
        } else {
          if (!vaultDir) {
            throw Object.assign(
              new Error("SQLite Vault directory is unconfigured for legacy Cloud snapshot import."),
              { code: "sqlite_vault_unconfigured" },
            );
          }
          if (!vaultDek) {
            await loadOrProvisionVaultSecrets();
          }
          if (!vaultDek) {
            throw Object.assign(new Error("Vault DEK is unavailable for legacy migration import."), {
              code: "vault_dek_unavailable",
            });
          }
          const wasOpen = Boolean(activeSqliteStorage);
          closeActiveSqliteStorage();
          try {
            const dbPath = getVaultSqlitePath();
            const imported = await importAndVerifyLegacyCloudSnapshot({
              dbPath,
              encryptionKeyHexOrBuffer: vaultDek,
              vaultId,
              deviceId,
              snapshotDir: path.join(vaultDir, "snapshots"),
              snapshot: msg.snapshot,
              verifiedAt: msg.verifiedAt,
              now: nowFn,
              sqliteLoader: deps.sqliteLoader,
            });
            proof = imported.proof;
            if (imported.inboxKeyPair.privateKeyPem && imported.inboxKeyPair.publicKeyPem) {
              inboxKeyPair = {
                privateKeyPem: imported.inboxKeyPair.privateKeyPem,
                publicKeyPem: imported.inboxKeyPair.publicKeyPem,
              };
              const store = await resolveSecretStore();
              await store.setSecret(VAULT_INBOX_KEYS_SECRET_KEY, JSON.stringify(inboxKeyPair));
            }
          } finally {
            if (wasOpen || useSqliteVault) {
              await openActiveSqliteStorageIfNeeded();
              rebindOrganizerProfileSync();
              rebindShadowPipeline();
            }
          }
        }

        for (const ev of msg.snapshot.vaultBundleSeed.evidence) {
          seenEvidenceIds.add(ev.evidenceId);
        }
        for (const c of msg.snapshot.vaultBundleSeed.captureCursors ?? []) {
          trackedCursors.set(`${c.sourceAccountId}:${c.channelId}`, c.cursorCheckpoint);
        }

        if (bindingManager.getRecord().boundUserId === null && msg.snapshot.userId) {
          const bindEval = bindingManager.evaluateSignIn({
            userId: msg.snapshot.userId,
            cloudActiveVaultId: null,
          });
          vaultId = bindEval.record.vaultId;
          vaultLocked = bindEval.record.vaultLocked;
          signedOutLocked = bindEval.record.signedOutLocked;
          bundle.vaultCapture.setVaultLocked(vaultLocked);
          if (bindEval.status === "bound") {
            leaseStateMachine.onSignedIn({ userId: msg.snapshot.userId });
          }
        }

        const stats = await buildStats();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: {
            proof,
            stats,
            lifecycle: buildLifecycleState(),
          },
        });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "set_authority_mode": {
        await applyAuthorityModeTransition(msg.authorityMode, {
          shadowMode: msg.shadowMode,
          strictRejectReversal: true,
        });
        const stats = await buildStats();
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: stats,
        });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "sync_local_app_grants": {
        await brainContext.syncAllGrants(msg.grants);
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: { synced: msg.grants.length },
        });
        return;
      }

      case "local_mcp_list_tools": {
        const tools = await brainContext.listAuthorizedTools({
          clientId: msg.clientId,
          grantSnapshot: msg.grantSnapshot,
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: tools.map((t) => ({ name: t.name })),
        });
        return;
      }

      case "local_mcp_call_tool": {
        const result = await brainContext.invokeTool({
          toolName: msg.toolName,
          args: msg.args,
          clientId: msg.clientId,
          grantSnapshot: msg.grantSnapshot,
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: result,
        });
        return;
      }

      case "tunnel_vault_capture_request": {
        const reply = await processCaptureRequestMessage(msg.message);
        post({ type: "tunnel_vault_capture_response", message: reply });
        return;
      }

      case "memory_explorer_get_authority": {
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: getMemoryExplorerWriteAuthority(),
        });
        return;
      }

      case "memory_explorer_browse": {
        if (useSqliteVault && !activeSqliteStorage) {
          await openActiveSqliteStorageIfNeeded();
        }
        const data = await memoryExplorerService.browse(msg.input);
        post({ type: "rpc_result", requestId: msg.requestId, data });
        return;
      }

      case "memory_explorer_search": {
        if (useSqliteVault && !activeSqliteStorage) {
          await openActiveSqliteStorageIfNeeded();
        }
        const data = await memoryExplorerService.search(msg.input);
        post({ type: "rpc_result", requestId: msg.requestId, data });
        return;
      }

      case "memory_explorer_get_provenance": {
        if (useSqliteVault && !activeSqliteStorage) {
          await openActiveSqliteStorageIfNeeded();
        }
        const data = await memoryExplorerService.getProvenance(msg.input);
        post({ type: "rpc_result", requestId: msg.requestId, data });
        return;
      }

      case "memory_explorer_mutate": {
        if (msg.input.action !== "get_decision_trace") {
          const authority = getMemoryExplorerWriteAuthority();
          assertVaultWritable(authority);
        }
        if (useSqliteVault && !activeSqliteStorage) {
          await openActiveSqliteStorageIfNeeded();
        }
        const data = await memoryExplorerService.mutate(msg.input);
        if (data.deletedEvidenceIds && data.deletedEvidenceIds.length > 0) {
          for (const evId of data.deletedEvidenceIds) {
            seenEvidenceIds.delete(evId);
          }
          publishStatusChanged();
        }
        post({ type: "rpc_result", requestId: msg.requestId, data });
        return;
      }

      case "eval_participation_get_state": {
        const snapshot =
          msg.syncFromCloud !== false &&
          bindingManager.getRecord().boundUserId !== null &&
          !signedOutLocked &&
          runtimeDashboardBaseUrl &&
          runtimeAuthToken
            ? await evalConsentStore.syncFromCloud()
            : evalConsentStore.getUiSnapshot();
        post({ type: "rpc_result", requestId: msg.requestId, data: snapshot });
        return;
      }

      case "eval_participation_set_enabled": {
        const result = await evalConsentStore.setOptInConsent(msg.enabled);
        post({ type: "rpc_result", requestId: msg.requestId, data: result });
        publishStatusChanged();
        return;
      }

      case "stop": {
        evalConsentStore.abortQueuedUploads();
        if (shadowSweepTimer) {
          clearInterval(shadowSweepTimer);
          shadowSweepTimer = null;
        }
        if (selfChatSweepTimer) {
          clearTimeout(selfChatSweepTimer);
          selfChatSweepTimer = null;
        }
        closeActiveSqliteStorage();
        detachCapturePort();
        unsubLease?.();
        unsubSys?.();
        unsubConn?.();
        contactsSyncManager?.dispose();
        organizerProfileSync?.dispose();
        await connectionManager.disconnect({ releaseLease: false }).catch(() => {});
        connectionManager.dispose();
        systemResourceMonitor.stop();
        for (const [id, p] of pendingSecretStoreRpcs) {
          clearTimeout(p.timer);
          p.reject(new Error("Brain worker stopped"));
          pendingSecretStoreRpcs.delete(id);
        }
        for (const [id, p] of pendingCloudDeleteRpcs) {
          clearTimeout(p.timer);
          p.reject(new Error("Brain worker stopped"));
          pendingCloudDeleteRpcs.delete(id);
        }
        if (vaultDek) {
          vaultDek.fill(0);
          vaultDek = null;
        }
        inboxKeyPair = null;
        post({ type: "rpc_result", requestId: msg.requestId, data: { stopped: true } });
        return;
      }
    }
  }

  const onMessage = (ev: { data: unknown; ports?: unknown[] }): void => {
    const msg = ev.data;
    if (!isMainToBrainMessage(msg)) {
      return;
    }
    void handleCommand(msg, ev.ports).catch((err) => {
      const rawCode =
        err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : "brain_worker_command_failed";
      if ("requestId" in msg && typeof msg.requestId === "string") {
        post({
          type: "rpc_error",
          requestId: msg.requestId,
          errorCode: rawCode,
          message: err instanceof Error ? err.message : "Brain worker command failed",
        });
      } else {
        post({
          type: "error",
          errorCode: rawCode,
          message: err instanceof Error ? err.message : "Brain worker command failed",
        });
      }
    });
  };

  port.on("message", onMessage);
  post({ type: "ready", pid: process.pid });

  return {
    getStats: buildStats,
    captureWithAttachments,
    getAttachmentRetention: (attachmentId: string) =>
      attachmentRetentions.get(attachmentId) ?? null,
    getActiveStoragePort,
    getBrainWorkerContext: () => brainContext,
    getEvalConsentStore: () => evalConsentStore,
    getShadowOrganizerMutations: () =>
      shadowPipeline?.shadowOrganizer?.getCapturedMutations() ?? [],
    getShadowParityStats,
    flushShadowPipeline,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      evalConsentStore.abortQueuedUploads();
      if (shadowSweepTimer) {
        clearInterval(shadowSweepTimer);
        shadowSweepTimer = null;
      }
      if (selfChatSweepTimer) {
        clearTimeout(selfChatSweepTimer);
        selfChatSweepTimer = null;
      }
      closeActiveSqliteStorage();
      port.off?.("message", onMessage);
      port.removeListener?.("message", onMessage);
      detachCapturePort();
      unsubLease?.();
      unsubSys?.();
      unsubConn?.();
      contactsSyncManager?.dispose();
      organizerProfileSync?.dispose();
      cloudBackupManager.dispose();
      connectionManager.dispose();
      systemResourceMonitor.stop();
      for (const [id, p] of pendingSecretStoreRpcs) {
        clearTimeout(p.timer);
        p.reject(new Error("Brain worker disposed"));
        pendingSecretStoreRpcs.delete(id);
      }
      for (const [id, p] of pendingCloudDeleteRpcs) {
        clearTimeout(p.timer);
        p.reject(new Error("Brain worker disposed"));
        pendingCloudDeleteRpcs.delete(id);
      }
      if (vaultDek) {
        vaultDek.fill(0);
        vaultDek = null;
      }
      inboxKeyPair = null;
    },
  };
}

if (typeof process.parentPort !== "undefined" && process.parentPort !== null) {
  createBrainWorkerController(process.parentPort as ParentPortLike);
} else if (process.env.MNEVIE_WORKER_CHILD_IPC === "1" && typeof process.send === "function") {
  const childPort: ParentPortLike = {
    postMessage(message: unknown) {
      process.send?.(message);
    },
    on(_event, listener) {
      const wrapped = (data: unknown) => listener({ data });
      process.on("message", wrapped);
      (listener as { __wrapped?: (d: unknown) => void }).__wrapped = wrapped;
    },
    off(_event, listener) {
      const wrapped = (listener as { __wrapped?: (d: unknown) => void }).__wrapped;
      if (wrapped) {
        process.off("message", wrapped);
      }
    },
  };
  createBrainWorkerController(childPort);
}
