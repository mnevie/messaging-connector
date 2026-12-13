import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  CloudBackupHealthStatus,
  CloudBackupVersionDescriptor,
  WrappedAttachmentKeyEntry,
} from "@mnevie/brain-ports";
import type { BrainStorageSqliteModule } from "./vault-backup-manager.js";

export interface CloudBackupAttachmentPayload {
  contentSha256: string;
  byteLength: number;
  ciphertextB64: string;
  ciphertextSha256?: string;
}

export interface CreateCloudBackupPayload {
  vaultId: string;
  deviceId: string;
  parentBackupId: string | null;
  sequenceNumber: number;
  isIncremental: boolean;
  backupWatermarkSeq: number;
  manifestCiphertextB64: string;
  manifestNonce: string;
  manifestSalt: string;
  snapshotCiphertextB64: string;
  snapshotSha256: string;
  snapshotByteLength: number;
  totalVaultBytes: number;
  evidenceCount: number;
  attachmentCount: number;
  referencedSha256s: string[];
  attachments: CloudBackupAttachmentPayload[];
}

export interface ListCloudBackupsApiResult {
  backups: CloudBackupVersionDescriptor[];
  health: CloudBackupHealthStatus;
  knownObjectSha256s: string[];
}

export interface CreateCloudBackupApiResult {
  backup: CloudBackupVersionDescriptor;
  uploadedBlobCount: number;
  deduplicatedSha256s: string[];
  missingSha256s: string[];
}

export interface VerifyCloudBackupApiResult {
  ok: true;
  backup: CloudBackupVersionDescriptor;
  health: CloudBackupHealthStatus;
}

export interface DownloadCloudBackupApiResult {
  backup: CloudBackupVersionDescriptor;
  manifestCiphertextB64: string;
  manifestNonce: string;
  manifestSalt: string;
  snapshotCiphertextB64: string;
  snapshotSha256: string;
  attachments: Array<{
    contentSha256: string;
    byteLength: number;
    ciphertextB64: string;
  }>;
}

export interface DeleteCloudBackupApiResult {
  ok: true;
  backupId: string;
  deletedSnapshotBlob: boolean;
  deletedAttachmentBlobCount: number;
  retainedSharedBlobCount: number;
}

export interface BackupWatermarkReportApiResult {
  accepted: boolean;
  purgedCount: number;
  backupWatermarkSeq: number;
  highestAckedSeq: number;
}

export interface CloudBackupClient {
  listBackups(): Promise<ListCloudBackupsApiResult>;
  createBackup(payload: CreateCloudBackupPayload): Promise<CreateCloudBackupApiResult>;
  verifyBackup(backupId: string, snapshotSha256?: string): Promise<VerifyCloudBackupApiResult>;
  downloadBackup(backupId: string): Promise<DownloadCloudBackupApiResult>;
  deleteBackup(backupId: string): Promise<DeleteCloudBackupApiResult>;
  reportBackupWatermark(input: {
    vaultId: string;
    backupWatermarkSeq: number;
    backupVerifiedAt: string;
    backupSha256: string;
    deviceId?: string;
  }): Promise<BackupWatermarkReportApiResult>;
}

export class CloudBackupHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CloudBackupHttpError";
    this.status = status;
    this.code = code;
  }
}

export function createCloudBackupHttpClient(options: {
  apiBaseUrl: string;
  getAuthToken: () => string | undefined;
  fetchImpl?: typeof fetch;
}): CloudBackupClient {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = options.apiBaseUrl.replace(/\/+$/, "");

  const requestJson = async <T>(apiPath: string, init?: RequestInit): Promise<T> => {
    const token = options.getAuthToken();
    if (!token) {
      throw new CloudBackupHttpError(401, "not_signed_in", "Sign in to access managed cloud backups.");
    }
    const res = await fetchFn(`${baseUrl}${apiPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code = typeof parsed?.["error"] === "string" ? parsed["error"] : `http_${res.status}`;
      const message =
        typeof parsed?.["message"] === "string"
          ? parsed["message"]
          : `Cloud backup request failed (${res.status})`;
      throw new CloudBackupHttpError(res.status, code, message);
    }
    return parsed as T;
  };

  return {
    listBackups: () => requestJson<ListCloudBackupsApiResult>("/api/mobile/brain/backups", { method: "GET" }),
    createBackup: (payload) =>
      requestJson<CreateCloudBackupApiResult>("/api/mobile/brain/backups", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    verifyBackup: (backupId, snapshotSha256) =>
      requestJson<VerifyCloudBackupApiResult>(
        `/api/mobile/brain/backups/${encodeURIComponent(backupId)}/verify`,
        {
          method: "POST",
          body: JSON.stringify(snapshotSha256 ? { snapshotSha256 } : {}),
        },
      ),
    downloadBackup: (backupId) =>
      requestJson<DownloadCloudBackupApiResult>(
        `/api/mobile/brain/backups/${encodeURIComponent(backupId)}/download`,
        { method: "GET" },
      ),
    deleteBackup: (backupId) =>
      requestJson<DeleteCloudBackupApiResult>(
        `/api/mobile/brain/backups/${encodeURIComponent(backupId)}`,
        { method: "DELETE" },
      ),
    reportBackupWatermark: (input) =>
      requestJson<BackupWatermarkReportApiResult>("/api/mobile/brain/inbox/backup-watermark", {
        method: "POST",
        body: JSON.stringify(input),
      }),
  };
}

interface EncryptedManifestCacheEntry {
  vaultId: string;
  backupId: string;
  sequenceNumber: number;
  manifestCiphertextB64: string;
  manifestNonce: string;
  manifestSalt: string;
  updatedAt: string;
}

function readEncryptedManifestCache(filePath: string | undefined): EncryptedManifestCacheEntry | null {
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<EncryptedManifestCacheEntry>;
    if (
      typeof parsed.vaultId === "string" &&
      typeof parsed.backupId === "string" &&
      typeof parsed.sequenceNumber === "number" &&
      typeof parsed.manifestCiphertextB64 === "string" &&
      typeof parsed.manifestNonce === "string" &&
      typeof parsed.manifestSalt === "string"
    ) {
      return parsed as EncryptedManifestCacheEntry;
    }
    return null;
  } catch {
    return null;
  }
}

function writeEncryptedManifestCache(
  filePath: string | undefined,
  entry: EncryptedManifestCacheEntry,
): void {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export interface RunCloudBackupResult {
  ok: true;
  backup: CloudBackupVersionDescriptor;
  health: CloudBackupHealthStatus;
  uploadedBlobCount: number;
  deduplicatedCount: number;
  backupWatermarkSeq: number;
  watermarkReport: BackupWatermarkReportApiResult;
}

export interface RotateCloudBackupPasswordResult {
  ok: true;
  backup: CloudBackupVersionDescriptor;
  health: CloudBackupHealthStatus;
  referencedBlobCount: number;
  reuploadedBlobCount: 0;
  watermarkReport: BackupWatermarkReportApiResult;
}

export interface RestoreCloudBackupResult {
  ok: true;
  backup: CloudBackupVersionDescriptor;
  verification: import("@mnevie/brain-storage-sqlite").IncrementalBackupRestoreVerification;
  replayTriggered: boolean;
  bumpedWriterGeneration: number | null;
  restoredLocalStateOnly: true;
}

export interface DownloadCloudBackupToFileResult {
  ok: true;
  filePath: string;
  byteSize: number;
  backup: CloudBackupVersionDescriptor;
}

export interface CloudBackupScheduleState {
  enabled: boolean;
  intervalMs: number;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
  lastError: string | null;
  hasStoredPassword?: boolean;
}

interface PersistedCloudBackupScheduleFile {
  version: 1;
  enabled: boolean;
  intervalMs: number;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

const DEFAULT_CLOUD_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLOUD_BACKUP_RETRY_DELAY_MS = 15 * 60 * 1000;
const DEFAULT_STARTUP_CATCH_UP_DELAY_MS = 15_000;
const MIN_SCHEDULE_INTERVAL_MS = 100;

function readPersistedScheduleFile(
  filePath: string | undefined,
): PersistedCloudBackupScheduleFile | null {
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      fs.readFileSync(filePath, "utf8"),
    ) as Partial<PersistedCloudBackupScheduleFile>;
    if (typeof parsed.enabled !== "boolean") {
      return null;
    }
    const intervalMs =
      typeof parsed.intervalMs === "number" &&
      Number.isFinite(parsed.intervalMs) &&
      parsed.intervalMs >= MIN_SCHEDULE_INTERVAL_MS
        ? Math.floor(parsed.intervalMs)
        : DEFAULT_CLOUD_BACKUP_INTERVAL_MS;
    return {
      version: 1,
      enabled: parsed.enabled,
      intervalMs,
      lastScheduledRunAt:
        typeof parsed.lastScheduledRunAt === "string" ? parsed.lastScheduledRunAt : null,
      nextScheduledRunAt:
        typeof parsed.nextScheduledRunAt === "string" ? parsed.nextScheduledRunAt : null,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

function writePersistedScheduleFile(
  filePath: string | undefined,
  state: CloudBackupScheduleState,
  nowMs: number,
): void {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload: PersistedCloudBackupScheduleFile = {
    version: 1,
    enabled: state.enabled,
    intervalMs: state.intervalMs,
    lastScheduledRunAt: state.lastScheduledRunAt,
    nextScheduledRunAt: state.nextScheduledRunAt,
    lastError: state.lastError,
    updatedAt: new Date(nowMs).toISOString(),
  };
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export class VaultCloudBackupManager {
  private readonly sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
  private readonly nowFn: () => number;
  private readonly onScheduleStateChanged?: () => void;
  private readonly memoryManifestCache = new Map<string, EncryptedManifestCacheEntry>();
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleEnabled = false;
  private scheduleIntervalMs = DEFAULT_CLOUD_BACKUP_INTERVAL_MS;
  private lastScheduledRunAt: string | null = null;
  private nextScheduledRunAt: string | null = null;
  private lastScheduleError: string | null = null;
  private scheduleStatePath: string | undefined;
  private scheduledTickFn: (() => Promise<void>) | undefined;
  private inFlightTick: Promise<void> | null = null;
  private disposed = false;

  constructor(deps: {
    sqliteLoader?: () => Promise<BrainStorageSqliteModule>;
    now?: () => number;
    onScheduleStateChanged?: () => void;
  } = {}) {
    this.sqliteLoader = deps.sqliteLoader;
    this.nowFn = deps.now ?? (() => Date.now());
    this.onScheduleStateChanged = deps.onScheduleStateChanged;
  }

  private async loadSqlite(): Promise<BrainStorageSqliteModule> {
    if (this.sqliteLoader) {
      return await this.sqliteLoader();
    }
    return await import("@mnevie/brain-storage-sqlite");
  }

  private getCachedManifest(
    vaultId: string,
    manifestCachePath?: string,
  ): EncryptedManifestCacheEntry | null {
    const mem = this.memoryManifestCache.get(vaultId);
    if (mem) return mem;
    const disk = readEncryptedManifestCache(manifestCachePath);
    if (disk && disk.vaultId === vaultId) {
      this.memoryManifestCache.set(vaultId, disk);
      return disk;
    }
    return null;
  }

  private saveCachedManifest(
    entry: EncryptedManifestCacheEntry,
    manifestCachePath?: string,
  ): void {
    this.memoryManifestCache.set(entry.vaultId, entry);
    writeEncryptedManifestCache(manifestCachePath, entry);
  }

  private clearScheduleTimer(): void {
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  private persistScheduleBestEffort(): void {
    try {
      writePersistedScheduleFile(this.scheduleStatePath, this.getScheduleState(), this.nowFn());
    } catch {
      // Non-fatal; schedule stays active in memory.
    }
  }

  private armNextTimer(delayMs: number): void {
    this.clearScheduleTimer();
    if (this.disposed || !this.scheduleEnabled || !this.scheduledTickFn) {
      return;
    }
    const clampedDelayMs = Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.floor(delayMs));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      void this.runScheduledTickInternal();
    }, clampedDelayMs);
    if (typeof this.scheduleTimer.unref === "function") {
      this.scheduleTimer.unref();
    }
  }

  private async runScheduledTickInternal(): Promise<void> {
    if (this.disposed || !this.scheduleEnabled || !this.scheduledTickFn) {
      return;
    }
    if (this.inFlightTick) {
      await this.inFlightTick;
      return;
    }

    const tickFn = this.scheduledTickFn;
    const runPromise = (async () => {
      try {
        await tickFn();
        const completedAtMs = this.nowFn();
        this.lastScheduledRunAt = new Date(completedAtMs).toISOString();
        this.lastScheduleError = null;
        if (this.scheduleEnabled && !this.disposed) {
          this.nextScheduledRunAt = new Date(completedAtMs + this.scheduleIntervalMs).toISOString();
          this.persistScheduleBestEffort();
          this.armNextTimer(this.scheduleIntervalMs);
        }
      } catch (err) {
        const failedAtMs = this.nowFn();
        this.lastScheduleError = err instanceof Error ? err.message : String(err);
        if (this.scheduleEnabled && !this.disposed) {
          const retryDelayMs = Math.min(this.scheduleIntervalMs, DEFAULT_CLOUD_BACKUP_RETRY_DELAY_MS);
          this.nextScheduledRunAt = new Date(failedAtMs + retryDelayMs).toISOString();
          this.persistScheduleBestEffort();
          this.armNextTimer(retryDelayMs);
        }
      } finally {
        this.inFlightTick = null;
        if (!this.disposed) {
          this.onScheduleStateChanged?.();
        }
      }
    })();

    this.inFlightTick = runPromise;
    await runPromise;
  }

  getScheduleState(): CloudBackupScheduleState {
    return {
      enabled: this.scheduleEnabled,
      intervalMs: this.scheduleIntervalMs,
      lastScheduledRunAt: this.lastScheduledRunAt,
      nextScheduledRunAt: this.nextScheduledRunAt,
      lastError: this.lastScheduleError,
    };
  }

  loadPersistedSchedule(options: {
    scheduleStatePath?: string;
    onScheduledTick?: () => Promise<void>;
    startupCatchUpDelayMs?: number;
  }): CloudBackupScheduleState {
    this.disposed = false;
    this.clearScheduleTimer();
    this.scheduleStatePath = options.scheduleStatePath;
    if (options.onScheduledTick) {
      this.scheduledTickFn = options.onScheduledTick;
    }

    const persisted = readPersistedScheduleFile(options.scheduleStatePath);
    if (!persisted) {
      this.scheduleEnabled = false;
      this.scheduleIntervalMs = DEFAULT_CLOUD_BACKUP_INTERVAL_MS;
      this.lastScheduledRunAt = null;
      this.nextScheduledRunAt = null;
      this.lastScheduleError = null;
      return this.getScheduleState();
    }

    this.scheduleEnabled = persisted.enabled;
    this.scheduleIntervalMs = persisted.intervalMs;
    this.lastScheduledRunAt = persisted.lastScheduledRunAt;
    this.nextScheduledRunAt = persisted.nextScheduledRunAt;
    this.lastScheduleError = persisted.lastError;

    if (!this.scheduleEnabled) {
      this.nextScheduledRunAt = null;
      return this.getScheduleState();
    }

    const nowMs = this.nowFn();
    const parsedDueMs = this.nextScheduledRunAt ? Date.parse(this.nextScheduledRunAt) : Number.NaN;
    const catchUpDelayMs = Math.min(
      this.scheduleIntervalMs,
      Math.max(
        MIN_SCHEDULE_INTERVAL_MS,
        Math.floor(options.startupCatchUpDelayMs ?? DEFAULT_STARTUP_CATCH_UP_DELAY_MS),
      ),
    );

    if (!Number.isFinite(parsedDueMs) || parsedDueMs <= nowMs) {
      this.nextScheduledRunAt = new Date(nowMs + catchUpDelayMs).toISOString();
      this.persistScheduleBestEffort();
      this.armNextTimer(catchUpDelayMs);
    } else {
      this.armNextTimer(parsedDueMs - nowMs);
    }

    return this.getScheduleState();
  }

  configureSchedule(options: {
    enabled: boolean;
    intervalMs?: number;
    onScheduledTick?: () => Promise<void>;
    scheduleStatePath?: string;
    runImmediately?: boolean;
  }): CloudBackupScheduleState {
    this.disposed = false;
    this.clearScheduleTimer();
    if (options.scheduleStatePath !== undefined) {
      this.scheduleStatePath = options.scheduleStatePath;
    }
    if (options.onScheduledTick !== undefined) {
      this.scheduledTickFn = options.onScheduledTick;
    }

    this.scheduleEnabled = options.enabled;
    if (typeof options.intervalMs === "number" && options.intervalMs > 0) {
      this.scheduleIntervalMs = Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.floor(options.intervalMs));
    }

    if (!this.scheduleEnabled) {
      this.nextScheduledRunAt = null;
      this.persistScheduleBestEffort();
      return this.getScheduleState();
    }

    const nowMs = this.nowFn();
    const delayMs = options.runImmediately ? MIN_SCHEDULE_INTERVAL_MS : this.scheduleIntervalMs;
    this.lastScheduleError = null;
    this.nextScheduledRunAt = new Date(nowMs + delayMs).toISOString();
    this.persistScheduleBestEffort();
    this.armNextTimer(delayMs);

    return this.getScheduleState();
  }

  async triggerIfDue(): Promise<boolean> {
    if (this.disposed || !this.scheduleEnabled || !this.scheduledTickFn || this.inFlightTick) {
      return false;
    }
    const nowMs = this.nowFn();
    const dueMs = this.nextScheduledRunAt ? Date.parse(this.nextScheduledRunAt) : Number.NaN;
    const isOverdue = !Number.isFinite(dueMs) || dueMs <= nowMs;
    const hadTransientError = this.lastScheduleError !== null;
    if (!isOverdue && !hadTransientError) {
      return false;
    }
    this.clearScheduleTimer();
    await this.runScheduledTickInternal();
    return true;
  }

  recordManualBackupSuccess(completedAtIso?: string): void {
    const nowMs = completedAtIso ? Date.parse(completedAtIso) : this.nowFn();
    const resolvedNowMs = Number.isFinite(nowMs) ? nowMs : this.nowFn();
    if (!this.scheduleEnabled) {
      return;
    }
    this.lastScheduledRunAt = new Date(resolvedNowMs).toISOString();
    this.lastScheduleError = null;
    this.nextScheduledRunAt = new Date(resolvedNowMs + this.scheduleIntervalMs).toISOString();
    this.persistScheduleBestEffort();
    this.armNextTimer(this.scheduleIntervalMs);
  }

  resetScheduleState(scheduleStatePath?: string): void {
    this.clearScheduleTimer();
    const targetPath = scheduleStatePath ?? this.scheduleStatePath;
    this.scheduleEnabled = false;
    this.scheduleIntervalMs = DEFAULT_CLOUD_BACKUP_INTERVAL_MS;
    this.lastScheduledRunAt = null;
    this.nextScheduledRunAt = null;
    this.lastScheduleError = null;
    if (targetPath && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearScheduleTimer();
  }

  async runCloudBackup(params: {
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    vaultId: string;
    deviceId: string;
    snapshotDir?: string;
    password: string;
    cloudClient: CloudBackupClient;
    manifestCachePath?: string;
    now?: string;
  }): Promise<RunCloudBackupResult> {
    if (!params.password || params.password.length === 0) {
      throw new Error("Backup password must be non-empty.");
    }

    const mod = await this.loadSqlite();
    const listResp = await params.cloudClient.listBackups();
    const activeForVault = listResp.backups
      .filter((b) => b.vaultId === params.vaultId && b.status !== "deleted")
      .sort((a, b) => b.sequenceNumber - a.sequenceNumber);
    const allMaxSeq = listResp.backups
      .filter((b) => b.vaultId === params.vaultId)
      .reduce((max, b) => Math.max(max, b.sequenceNumber), 0);
    const parentBackup = activeForVault.find((b) => b.status === "verified") ?? activeForVault[0] ?? null;
    const sequenceNumber = allMaxSeq + 1;

    let previousAttachmentKeysBySha256: Record<string, WrappedAttachmentKeyEntry> | undefined;
    const cached = this.getCachedManifest(params.vaultId, params.manifestCachePath);
    if (cached) {
      try {
        const opened = mod.openIncrementalBackupManifest({
          manifestCiphertextB64: cached.manifestCiphertextB64,
          manifestNonce: cached.manifestNonce,
          manifestSalt: cached.manifestSalt,
          password: params.password,
        });
        previousAttachmentKeysBySha256 = opened.attachmentKeysBySha256;
      } catch {
        // Password rotated externally or stale cache; fall back to downloading parent manifest if needed.
      }
    }

    if (!previousAttachmentKeysBySha256 && parentBackup && listResp.knownObjectSha256s.length > 0) {
      try {
        const prevDownload = await params.cloudClient.downloadBackup(parentBackup.backupId);
        const opened = mod.openIncrementalBackupManifest({
          manifestCiphertextB64: prevDownload.manifestCiphertextB64,
          manifestNonce: prevDownload.manifestNonce,
          manifestSalt: prevDownload.manifestSalt,
          password: params.password,
        });
        previousAttachmentKeysBySha256 = opened.attachmentKeysBySha256;
      } catch {
        // If password differs from prior version, new backup encrypts fresh attachment blobs standalone.
      }
    }

    const nowIso = params.now ?? new Date(this.nowFn()).toISOString();
    const storage = mod.SqliteBrainStorage.open({
      dbPath: params.dbPath,
      encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
      vaultId: params.vaultId,
      snapshotDir: params.snapshotDir,
      now: this.nowFn,
    });

    let prepared: ReturnType<BrainStorageSqliteModule["prepareIncrementalBackupUpload"]>;
    try {
      prepared = mod.prepareIncrementalBackupUpload({
        storageOrHandle: storage,
        password: params.password,
        deviceId: params.deviceId,
        sequenceNumber,
        parentBackupId: parentBackup?.backupId ?? null,
        existingRemoteSha256s: previousAttachmentKeysBySha256 ? listResp.knownObjectSha256s : [],
        previousAttachmentKeysBySha256,
        now: nowIso,
      });
    } finally {
      storage.close();
    }

    const created = await params.cloudClient.createBackup({
      vaultId: prepared.manifest.vaultId,
      deviceId: prepared.manifest.deviceId,
      parentBackupId: prepared.manifest.parentBackupId,
      sequenceNumber: prepared.manifest.sequenceNumber,
      isIncremental: prepared.manifest.isIncremental,
      backupWatermarkSeq: prepared.backupWatermarkSeq,
      manifestCiphertextB64: prepared.manifestCiphertextB64,
      manifestNonce: prepared.manifestNonce,
      manifestSalt: prepared.manifestSalt,
      snapshotCiphertextB64: Buffer.from(prepared.snapshotBytes).toString("base64"),
      snapshotSha256: prepared.snapshotSha256,
      snapshotByteLength: prepared.snapshotByteLength,
      totalVaultBytes: prepared.totalVaultBytes,
      evidenceCount: prepared.manifest.evidenceCount,
      attachmentCount: prepared.manifest.attachmentCount,
      referencedSha256s: prepared.referencedSha256s,
      attachments: prepared.blobsToUpload.map((blob) => ({
        contentSha256: blob.contentSha256,
        byteLength: blob.byteSize,
        ciphertextB64: Buffer.from(blob.ciphertext).toString("base64"),
        ciphertextSha256: blob.ciphertextSha256,
      })),
    });

    const verified = await params.cloudClient.verifyBackup(
      created.backup.backupId,
      prepared.snapshotSha256,
    );

    const verifiedAtIso = verified.backup.verifiedAt ?? nowIso;
    const watermarkReport = await params.cloudClient.reportBackupWatermark({
      vaultId: verified.backup.vaultId,
      backupWatermarkSeq: verified.backup.backupWatermarkSeq,
      backupVerifiedAt: verifiedAtIso,
      backupSha256: verified.backup.payloadSha256,
      deviceId: params.deviceId,
    });

    this.saveCachedManifest(
      {
        vaultId: prepared.manifest.vaultId,
        backupId: verified.backup.backupId,
        sequenceNumber: verified.backup.sequenceNumber,
        manifestCiphertextB64: prepared.manifestCiphertextB64,
        manifestNonce: prepared.manifestNonce,
        manifestSalt: prepared.manifestSalt,
        updatedAt: verifiedAtIso,
      },
      params.manifestCachePath,
    );

    return {
      ok: true,
      backup: verified.backup,
      health: verified.health,
      uploadedBlobCount: created.uploadedBlobCount,
      deduplicatedCount: created.deduplicatedSha256s.length,
      backupWatermarkSeq: verified.backup.backupWatermarkSeq,
      watermarkReport,
    };
  }

  async rotateCloudBackupPassword(params: {
    vaultId: string;
    deviceId: string;
    oldPassword: string;
    newPassword: string;
    cloudClient: CloudBackupClient;
    manifestCachePath?: string;
    now?: string;
  }): Promise<RotateCloudBackupPasswordResult> {
    if (!params.oldPassword || !params.newPassword) {
      throw new Error("Both current and new backup passwords are required.");
    }

    const mod = await this.loadSqlite();
    const listResp = await params.cloudClient.listBackups();
    const vaultBackups = listResp.backups
      .filter((b) => b.vaultId === params.vaultId && b.status !== "deleted")
      .sort((a, b) => b.sequenceNumber - a.sequenceNumber);
    const latest = vaultBackups.find((b) => b.status === "verified") ?? vaultBackups[0];
    if (!latest) {
      throw new Error("No verified cloud backup exists yet to rotate its password.");
    }

    const maxSeq = listResp.backups
      .filter((b) => b.vaultId === params.vaultId)
      .reduce((max, b) => Math.max(max, b.sequenceNumber), 0);

    const downloaded = await params.cloudClient.downloadBackup(latest.backupId);
    const nowIso = params.now ?? new Date(this.nowFn()).toISOString();
    const rotated = mod.rotateIncrementalBackupPassword({
      manifestCiphertextB64: downloaded.manifestCiphertextB64,
      manifestNonce: downloaded.manifestNonce,
      manifestSalt: downloaded.manifestSalt,
      snapshotBytes: Buffer.from(downloaded.snapshotCiphertextB64, "base64"),
      oldPassword: params.oldPassword,
      newPassword: params.newPassword,
      sequenceNumber: maxSeq + 1,
      parentBackupId: latest.backupId,
      now: nowIso,
    });

    const created = await params.cloudClient.createBackup({
      vaultId: rotated.manifest.vaultId,
      deviceId: params.deviceId,
      parentBackupId: latest.backupId,
      sequenceNumber: rotated.manifest.sequenceNumber,
      isIncremental: true,
      backupWatermarkSeq: rotated.manifest.backupWatermarkSeq,
      manifestCiphertextB64: rotated.manifestCiphertextB64,
      manifestNonce: rotated.manifestNonce,
      manifestSalt: rotated.manifestSalt,
      snapshotCiphertextB64: rotated.snapshotBytes.toString("base64"),
      snapshotSha256: rotated.snapshotSha256,
      snapshotByteLength: rotated.snapshotByteLength,
      totalVaultBytes: rotated.snapshotByteLength,
      evidenceCount: rotated.manifest.evidenceCount,
      attachmentCount: rotated.manifest.attachmentCount,
      referencedSha256s: rotated.referencedSha256s,
      attachments: [],
    });

    const verified = await params.cloudClient.verifyBackup(
      created.backup.backupId,
      rotated.snapshotSha256,
    );

    const verifiedAtIso = verified.backup.verifiedAt ?? nowIso;
    const watermarkReport = await params.cloudClient.reportBackupWatermark({
      vaultId: verified.backup.vaultId,
      backupWatermarkSeq: verified.backup.backupWatermarkSeq,
      backupVerifiedAt: verifiedAtIso,
      backupSha256: verified.backup.payloadSha256,
      deviceId: params.deviceId,
    });

    this.saveCachedManifest(
      {
        vaultId: rotated.manifest.vaultId,
        backupId: verified.backup.backupId,
        sequenceNumber: verified.backup.sequenceNumber,
        manifestCiphertextB64: rotated.manifestCiphertextB64,
        manifestNonce: rotated.manifestNonce,
        manifestSalt: rotated.manifestSalt,
        updatedAt: verifiedAtIso,
      },
      params.manifestCachePath,
    );

    return {
      ok: true,
      backup: verified.backup,
      health: verified.health,
      referencedBlobCount: rotated.referencedSha256s.length,
      reuploadedBlobCount: 0,
      watermarkReport,
    };
  }

  async restoreCloudBackup(params: {
    backupId: string;
    password: string;
    confirmPointInTimeOverwrite: boolean;
    dbPath: string;
    encryptionKeyHexOrBuffer: string | Buffer | Uint8Array;
    snapshotDir?: string;
    cloudClient: CloudBackupClient;
    signedIn: boolean;
    onReplayPendingInbox?: (backupWatermarkSeq: number) => Promise<void> | void;
    onBumpWriterGeneration?: () => Promise<number> | number;
  }): Promise<RestoreCloudBackupResult> {
    if (!params.confirmPointInTimeOverwrite) {
      throw new Error(
        "Point-in-time overwrite confirmation is required before restoring a cloud backup.",
      );
    }

    const mod = await this.loadSqlite();
    const downloaded = await params.cloudClient.downloadBackup(params.backupId);
    const attachmentBlobsBySha256 = new Map<string, Uint8Array>();
    for (const att of downloaded.attachments) {
      attachmentBlobsBySha256.set(
        att.contentSha256.toLowerCase(),
        Buffer.from(att.ciphertextB64, "base64"),
      );
    }

    const { storage, verification } = await mod.restoreIncrementalBackupToVault({
      manifestCiphertextB64: downloaded.manifestCiphertextB64,
      manifestNonce: downloaded.manifestNonce,
      manifestSalt: downloaded.manifestSalt,
      snapshotBytes: Buffer.from(downloaded.snapshotCiphertextB64, "base64"),
      attachmentBlobsBySha256,
      password: params.password,
      dbPath: params.dbPath,
      encryptionKeyHexOrBuffer: params.encryptionKeyHexOrBuffer,
      snapshotDir: params.snapshotDir,
      now: this.nowFn,
    });
    storage.close();

    let replayTriggered = false;
    let bumpedWriterGeneration: number | null = null;
    if (params.signedIn) {
      if (params.onReplayPendingInbox) {
        await params.onReplayPendingInbox(verification.backupWatermarkSeq);
        replayTriggered = true;
      }
      if (params.onBumpWriterGeneration) {
        bumpedWriterGeneration = await params.onBumpWriterGeneration();
      }
    }

    return {
      ok: true,
      backup: downloaded.backup,
      verification,
      replayTriggered,
      bumpedWriterGeneration,
      restoredLocalStateOnly: true,
    };
  }

  async downloadCloudBackupToFile(params: {
    backupId: string;
    destPath: string;
    cloudClient: CloudBackupClient;
  }): Promise<DownloadCloudBackupToFileResult> {
    const downloaded = await params.cloudClient.downloadBackup(params.backupId);
    const dir = path.dirname(params.destPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(
      {
        format: "mnevie-cloud-backup-v1",
        downloadedAt: new Date(this.nowFn()).toISOString(),
        ...downloaded,
      },
      null,
      2,
    );
    const tmp = `${params.destPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    try {
      fs.writeFileSync(tmp, `${serialized}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, params.destPath);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    const stat = fs.statSync(params.destPath);
    return {
      ok: true,
      filePath: params.destPath,
      byteSize: stat.size,
      backup: downloaded.backup,
    };
  }
}
