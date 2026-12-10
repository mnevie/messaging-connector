import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  RedactedEvalUploadGate,
  type EvalAccountMode,
  type EvalUploadPolicy,
  type EvalUploadResult,
  type RedactedEvalUploadPayload,
} from "@mnevie/brain-actions";
import type { ReplayArtifact } from "@mnevie/brain-agent-core";

export const DEFAULT_EVAL_RETENTION_DAYS = 30 as const;
export const EVAL_CONSENT_STORE_FILENAME = "eval-consent-state.enc.json";
export const EVAL_CONSENT_POLICY_VERSION = "2026-12-10.v1";

export interface EvalConsentChoiceRecord {
  vaultId: string;
  userId: string;
  explicitUserChoice: boolean | null;
  inheritedDefault: false;
  effectiveOptIn: boolean;
  policyVersion: string;
  cohortAllowed: boolean;
  updatedAt: string;
  lastSyncedAtIso: string | null;
  lastSyncError: string | null;
}

export interface EvalConsentUiSnapshot {
  vaultId: string;
  userId: string | null;
  accountMode: EvalAccountMode;
  explicitUserChoice: boolean | null;
  inheritedDefault: false;
  effectiveOptIn: boolean;
  blockedReason: "accountless_mode_forbidden" | "eval_consent_not_granted" | null;
  policyVersion: string;
  cohortAllowed: boolean;
  retentionDays: number;
  retentionExplanation: string;
  redactionExplanation: string;
  deletionProcedure: string;
  lastSyncedAtIso: string | null;
  lastSyncError: string | null;
  pendingUploadCount: number;
}

interface EncryptedConsentStoreDiskEnvelope {
  version: 1;
  algorithm: "aes-256-gcm";
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
}

interface ConsentStorePlainPayload {
  version: 1;
  records: Record<string, EvalConsentChoiceRecord>;
}

type ForwardCompatibleEvalUploadHandler = (
  payload: RedactedEvalUploadPayload,
  options?: { signal?: AbortSignal },
) => Promise<void> | void;

type ForwardCompatibleUploadIfConsentedParams = Parameters<
  RedactedEvalUploadGate["uploadIfConsented"]
>[0] & {
  policyResolver?: () => EvalUploadPolicy;
  signal?: AbortSignal;
};

interface QueuedEvalUploadItem {
  artifact: ReplayArtifact;
  uploader: ForwardCompatibleEvalUploadHandler;
  epoch: number;
  throwOnBlocked?: boolean;
  resolve: (result: EvalUploadResult) => void;
  reject: (err: unknown) => void;
}

export interface EvalConsentStoreOptions {
  filePath?: string;
  getVaultDir?: () => string | null;
  getEncryptionKey?: () => Buffer | string | null;
  encryptionKey?: Buffer | string;
  getVaultId?: () => string;
  getUserId?: () => string | null;
  getDashboardBaseUrl?: () => string | undefined;
  getAuthToken?: () => string | undefined;
  fetchImpl?: typeof fetch;
  now?: () => number;
  gate?: RedactedEvalUploadGate;
}

function toKey256(keyOrSecret: Buffer | string): Buffer {
  if (Buffer.isBuffer(keyOrSecret) && keyOrSecret.byteLength === 32) {
    return keyOrSecret;
  }
  return crypto
    .createHash("sha256")
    .update(typeof keyOrSecret === "string" ? keyOrSecret : keyOrSecret.toString("utf8"), "utf8")
    .digest();
}

function makeScopedKey(vaultId: string, userId: string): string {
  return `${vaultId}::${userId}`;
}

/**
 * Encrypted local persistence & runtime upload gate for Desktop evaluation participation.
 *
 * Invariants:
 * - Strictly defaults OFF (`explicitUserChoice: null`, `inheritedDefault: false`, `effectiveOptIn: false`).
 * - Strictly keyed by `(vaultId, userId)` so consent NEVER leaks across accounts, sign-out, or accountless mode.
 * - Accountless vaults (`userId === null`) are unconditionally blocked (`accountless_mode_forbidden`).
 * - Calling `abortQueuedUploads()` (automatically invoked on opt-out or sign-out) cancels queued and
 *   in-flight uploads before network transmission.
 */
export class EvalConsentStore {
  private readonly explicitFilePath?: string;
  private readonly getVaultDir?: () => string | null;
  private readonly getEncryptionKey?: () => Buffer | string | null;
  private readonly staticEncryptionKey?: Buffer | string;
  private readonly getVaultId: () => string;
  private readonly getUserId: () => string | null;
  private readonly getDashboardBaseUrl?: () => string | undefined;
  private readonly getAuthToken?: () => string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly gate: RedactedEvalUploadGate;

  private readonly records = new Map<string, EvalConsentChoiceRecord>();
  private readonly uploadQueue: QueuedEvalUploadItem[] = [];
  private activeAbortController: AbortController | null = null;
  private epoch = 0;
  private draining = false;
  private loadedFromPath: string | null = null;

  constructor(options: EvalConsentStoreOptions = {}) {
    this.explicitFilePath = options.filePath;
    this.getVaultDir = options.getVaultDir;
    this.getEncryptionKey = options.getEncryptionKey;
    this.staticEncryptionKey = options.encryptionKey;
    this.getVaultId = options.getVaultId ?? (() => "default-vault");
    this.getUserId = options.getUserId ?? (() => null);
    this.getDashboardBaseUrl = options.getDashboardBaseUrl;
    this.getAuthToken = options.getAuthToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.gate = options.gate ?? new RedactedEvalUploadGate();
  }

  private resolveFilePath(): string | null {
    if (this.explicitFilePath?.trim()) {
      return this.explicitFilePath.trim();
    }
    const dir = this.getVaultDir?.()?.trim();
    if (dir) {
      return path.join(dir, EVAL_CONSENT_STORE_FILENAME);
    }
    return null;
  }

  private resolveKey(): Buffer | null {
    const dynamicKey = this.getEncryptionKey?.() ?? this.staticEncryptionKey;
    if (dynamicKey) {
      return toKey256(dynamicKey);
    }
    return null;
  }

  private ensureLoaded(): void {
    const filePath = this.resolveFilePath();
    if (!filePath || this.loadedFromPath === filePath) {
      return;
    }
    this.loadedFromPath = filePath;
    if (!fs.existsSync(filePath)) {
      return;
    }
    const key = this.resolveKey();
    if (!key) {
      return;
    }
    try {
      const raw = JSON.parse(
        fs.readFileSync(filePath, "utf8"),
      ) as Partial<EncryptedConsentStoreDiskEnvelope>;
      if (
        raw.version !== 1 ||
        raw.algorithm !== "aes-256-gcm" ||
        typeof raw.ivB64 !== "string" ||
        typeof raw.tagB64 !== "string" ||
        typeof raw.ciphertextB64 !== "string"
      ) {
        return;
      }
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(raw.ivB64, "base64"),
      );
      decipher.setAuthTag(Buffer.from(raw.tagB64, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(raw.ciphertextB64, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const parsed = JSON.parse(plaintext) as Partial<ConsentStorePlainPayload>;
      if (parsed.version === 1 && parsed.records && typeof parsed.records === "object") {
        this.records.clear();
        for (const [k, rec] of Object.entries(parsed.records)) {
          if (rec && typeof rec.vaultId === "string" && typeof rec.userId === "string") {
            const explicitUserChoice =
              typeof rec.explicitUserChoice === "boolean" ? rec.explicitUserChoice : null;
            this.records.set(k, {
              vaultId: rec.vaultId,
              userId: rec.userId,
              explicitUserChoice,
              inheritedDefault: false,
              effectiveOptIn: explicitUserChoice === true,
              policyVersion:
                typeof rec.policyVersion === "string"
                  ? rec.policyVersion
                  : EVAL_CONSENT_POLICY_VERSION,
              cohortAllowed: typeof rec.cohortAllowed === "boolean" ? rec.cohortAllowed : true,
              updatedAt:
                typeof rec.updatedAt === "string"
                  ? rec.updatedAt
                  : new Date(this.now()).toISOString(),
              lastSyncedAtIso:
                typeof rec.lastSyncedAtIso === "string" ? rec.lastSyncedAtIso : null,
              lastSyncError:
                typeof rec.lastSyncError === "string" ? rec.lastSyncError : null,
            });
          }
        }
      }
    } catch {
      // Fail closed to default OFF if encrypted store cannot be decrypted or was corrupted.
      this.records.clear();
    }
  }

  private persist(): void {
    const filePath = this.resolveFilePath();
    const key = this.resolveKey();
    if (!filePath || !key) {
      return;
    }
    const payloadObj: ConsentStorePlainPayload = {
      version: 1,
      records: Object.fromEntries(this.records.entries()),
    };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(payloadObj), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedConsentStoreDiskEnvelope = {
      version: 1,
      algorithm: "aes-256-gcm",
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"),
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${this.now()}-${crypto.randomUUID().slice(0, 6)}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(envelope, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, filePath);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  private resolveScope(override?: {
    vaultId?: string;
    userId?: string | null;
  }): { vaultId: string; userId: string | null } {
    const vaultId = (override?.vaultId ?? this.getVaultId()).trim() || "default-vault";
    const rawUser = override && "userId" in override ? override.userId : this.getUserId();
    const userId = typeof rawUser === "string" && rawUser.trim().length > 0 ? rawUser.trim() : null;
    return { vaultId, userId };
  }

  getRecord(scopeOverride?: {
    vaultId?: string;
    userId?: string | null;
  }): EvalConsentChoiceRecord | null {
    this.ensureLoaded();
    const { vaultId, userId } = this.resolveScope(scopeOverride);
    if (!userId) {
      return null;
    }
    const existing = this.records.get(makeScopedKey(vaultId, userId));
    return existing ? { ...existing } : null;
  }

  resolveUploadPolicy(scopeOverride?: {
    vaultId?: string;
    userId?: string | null;
  }): EvalUploadPolicy {
    this.ensureLoaded();
    const { vaultId, userId } = this.resolveScope(scopeOverride);
    if (!userId) {
      return {
        accountMode: "accountless",
        evalOptInConsent: false,
      };
    }
    const rec = this.records.get(makeScopedKey(vaultId, userId));
    const effectiveOptIn = rec?.explicitUserChoice === true;
    return {
      accountMode: "signed_in",
      evalOptInConsent: effectiveOptIn,
    };
  }

  getUiSnapshot(scopeOverride?: {
    vaultId?: string;
    userId?: string | null;
  }): EvalConsentUiSnapshot {
    this.ensureLoaded();
    const { vaultId, userId } = this.resolveScope(scopeOverride);
    const rec = userId ? this.records.get(makeScopedKey(vaultId, userId)) : undefined;
    const accountMode: EvalAccountMode = userId ? "signed_in" : "accountless";
    const explicitUserChoice = userId ? (rec?.explicitUserChoice ?? null) : null;
    const effectiveOptIn = accountMode === "signed_in" && explicitUserChoice === true;

    return {
      vaultId,
      userId,
      accountMode,
      explicitUserChoice,
      inheritedDefault: false,
      effectiveOptIn,
      blockedReason:
        accountMode === "accountless"
          ? "accountless_mode_forbidden"
          : effectiveOptIn
            ? null
            : "eval_consent_not_granted",
      policyVersion: rec?.policyVersion ?? EVAL_CONSENT_POLICY_VERSION,
      cohortAllowed: rec?.cohortAllowed ?? true,
      retentionDays: DEFAULT_EVAL_RETENTION_DAYS,
      retentionExplanation:
        `Off by default. Only when explicitly enabled on a signed-in account, redacted evaluation bundles may be retained for up to ${DEFAULT_EVAL_RETENTION_DAYS} days before automatic expiry.`,
      redactionExplanation:
        "Before any evaluation artifact leaves your device, bearer tokens, JWTs, API keys, emails, phone numbers, and gold evaluation answers are scrubbed.",
      deletionProcedure:
        "Toggle off here or in Web Settings -> Help improve Mnevie at any time to immediately halt queued uploads and purge derived evaluation bundles, or email privacy@mnevie.com.",
      lastSyncedAtIso: rec?.lastSyncedAtIso ?? null,
      lastSyncError: rec?.lastSyncError ?? null,
      pendingUploadCount: this.uploadQueue.length,
    };
  }

  /**
   * Aborts any queued and in-flight uploads immediately before network transmission.
   */
  abortQueuedUploads(): number {
    this.epoch += 1;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    const policy = this.resolveUploadPolicy();
    const reason: "accountless_mode_forbidden" | "eval_consent_not_granted" =
      policy.accountMode === "accountless"
        ? "accountless_mode_forbidden"
        : "eval_consent_not_granted";

    const dropped = this.uploadQueue.splice(0, this.uploadQueue.length);
    for (const item of dropped) {
      if (item.throwOnBlocked) {
        item.reject(new Error(`Evaluation upload blocked: ${reason}`));
      } else {
        item.resolve({
          uploaded: false,
          reason,
        });
      }
    }
    return dropped.length;
  }

  /**
   * Updates local encrypted consent for the active `(vaultId, userId)`.
   * - Accountless Vaults cannot opt in (`accountless_mode_forbidden`).
   * - Toggling OFF (`enabled: false`) immediately aborts queued uploads and syncs revocation to Cloud when online.
   */
  async setOptInConsent(
    enabled: boolean,
    options: {
      vaultId?: string;
      userId?: string | null;
      syncToCloud?: boolean;
      reason?: string;
    } = {},
  ): Promise<{
    ok: boolean;
    reason?: "accountless_mode_forbidden" | "cloud_sync_failed";
    snapshot: EvalConsentUiSnapshot;
    revokedCascadeSummary?: unknown;
  }> {
    this.ensureLoaded();
    const { vaultId, userId } = this.resolveScope(options);
    if (!userId) {
      this.abortQueuedUploads();
      return {
        ok: false,
        reason: "accountless_mode_forbidden",
        snapshot: this.getUiSnapshot({ vaultId, userId: null }),
      };
    }

    if (!enabled) {
      this.abortQueuedUploads();
    }

    const key = makeScopedKey(vaultId, userId);
    const existing = this.records.get(key);
    const nowIso = new Date(this.now()).toISOString();
    const updated: EvalConsentChoiceRecord = {
      vaultId,
      userId,
      explicitUserChoice: enabled,
      inheritedDefault: false,
      effectiveOptIn: enabled,
      policyVersion: existing?.policyVersion ?? EVAL_CONSENT_POLICY_VERSION,
      cohortAllowed: existing?.cohortAllowed ?? true,
      updatedAt: nowIso,
      lastSyncedAtIso: existing?.lastSyncedAtIso ?? null,
      lastSyncError: null,
    };
    this.records.set(key, updated);
    this.persist();

    let revokedCascadeSummary: unknown;
    const shouldSync = options.syncToCloud !== false;
    const baseUrl = this.getDashboardBaseUrl?.()?.trim().replace(/\/+$/, "");
    const token = this.getAuthToken?.()?.trim();

    if (shouldSync && baseUrl && token) {
      try {
        const res = await this.fetchImpl(`${baseUrl}/api/mobile/evaluation/participation`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            enabled,
            surface: "desktop",
            policyVersion: updated.policyVersion,
            reason:
              options.reason ??
              (enabled ? "desktop_settings_opt_in" : "desktop_settings_opt_out"),
          }),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const errMsg =
            typeof body?.["error"] === "string"
              ? body["error"]
              : `cloud_sync_http_${res.status}`;
          this.records.set(key, {
            ...updated,
            // If cloud rejects enabling (e.g. cohort rollout disabled), keep OFF locally too.
            ...(enabled ? { explicitUserChoice: false, effectiveOptIn: false } : {}),
            lastSyncError: errMsg,
          });
          this.persist();
          if (enabled) {
            this.abortQueuedUploads();
          }
          return {
            ok: false,
            reason: "cloud_sync_failed",
            snapshot: this.getUiSnapshot({ vaultId, userId }),
          };
        }

        const participation =
          body?.["participation"] && typeof body["participation"] === "object"
            ? (body["participation"] as Record<string, unknown>)
            : null;
        revokedCascadeSummary = body?.["revokedCascadeSummary"];

        const cloudEnabled =
          typeof participation?.["participationEnabled"] === "boolean"
            ? participation["participationEnabled"]
            : enabled;
        this.records.set(key, {
          ...updated,
          explicitUserChoice: cloudEnabled,
          effectiveOptIn: cloudEnabled,
          cohortAllowed:
            typeof participation?.["cohortAllowed"] === "boolean"
              ? participation["cohortAllowed"]
              : updated.cohortAllowed,
          policyVersion:
            typeof participation?.["policyVersion"] === "string"
              ? participation["policyVersion"]
              : updated.policyVersion,
          lastSyncedAtIso: new Date(this.now()).toISOString(),
          lastSyncError: null,
        });
        this.persist();
        if (!cloudEnabled) {
          this.abortQueuedUploads();
        }
      } catch (err) {
        this.records.set(key, {
          ...updated,
          lastSyncError: err instanceof Error ? err.message : "cloud_sync_failed",
        });
        this.persist();
      }
    }

    return {
      ok: true,
      snapshot: this.getUiSnapshot({ vaultId, userId }),
      ...(revokedCascadeSummary !== undefined ? { revokedCascadeSummary } : {}),
    };
  }

  /**
   * Pulls authoritative participation state from Cloud `GET /api/mobile/evaluation/participation`
   * for the active signed-in `(vaultId, userId)` and aborts queued uploads if OFF/revoked.
   */
  async syncFromCloud(scopeOverride?: {
    vaultId?: string;
    userId?: string | null;
  }): Promise<EvalConsentUiSnapshot> {
    this.ensureLoaded();
    const { vaultId, userId } = this.resolveScope(scopeOverride);
    const baseUrl = this.getDashboardBaseUrl?.()?.trim().replace(/\/+$/, "");
    const token = this.getAuthToken?.()?.trim();
    if (!userId || !baseUrl || !token) {
      if (!userId) {
        this.abortQueuedUploads();
      }
      return this.getUiSnapshot({ vaultId, userId });
    }

    const key = makeScopedKey(vaultId, userId);
    const existing = this.records.get(key);
    try {
      const res = await this.fetchImpl(`${baseUrl}/api/mobile/evaluation/participation`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body) {
        if (existing) {
          this.records.set(key, {
            ...existing,
            lastSyncError: `cloud_sync_http_${res.status}`,
          });
          this.persist();
        }
        return this.getUiSnapshot({ vaultId, userId });
      }

      const participation =
        body["participation"] && typeof body["participation"] === "object"
          ? (body["participation"] as Record<string, unknown>)
          : {};
      const cloudEnabled = participation["participationEnabled"] === true;
      const status = participation["status"];
      const explicitChoice: boolean | null =
        cloudEnabled ? true : status === "revoked" ? false : (existing?.explicitUserChoice ?? null);

      const nextRec: EvalConsentChoiceRecord = {
        vaultId,
        userId,
        explicitUserChoice: cloudEnabled ? true : explicitChoice === true ? false : explicitChoice,
        inheritedDefault: false,
        effectiveOptIn: cloudEnabled,
        policyVersion:
          typeof participation["policyVersion"] === "string"
            ? participation["policyVersion"]
            : (existing?.policyVersion ?? EVAL_CONSENT_POLICY_VERSION),
        cohortAllowed:
          typeof participation["cohortAllowed"] === "boolean"
            ? participation["cohortAllowed"]
            : true,
        updatedAt: new Date(this.now()).toISOString(),
        lastSyncedAtIso: new Date(this.now()).toISOString(),
        lastSyncError: null,
      };
      this.records.set(key, nextRec);
      this.persist();
      if (!nextRec.effectiveOptIn) {
        this.abortQueuedUploads();
      }
    } catch (err) {
      if (existing) {
        this.records.set(key, {
          ...existing,
          lastSyncError: err instanceof Error ? err.message : "cloud_sync_failed",
        });
        this.persist();
      }
    }
    return this.getUiSnapshot({ vaultId, userId });
  }

  /**
   * Enqueues a redacted evaluation upload gated by current `(vaultId, userId)` consent.
   * Any pending item is immediately aborted before network send if `abortQueuedUploads()` is called
   * or consent transitions to OFF / accountless before dispatch.
   *
   * IPC convergence contract for `window.messagingConnector.evalParticipation`:
   * - `getState()`: invokes `syncFromCloud()` (if online) and returns `getUiSnapshot()`.
   * - `setEnabled(enabled)`: invokes `setOptInConsent(enabled)` and returns `{ ok, reason?, snapshot }`.
   */
  enqueueUpload(
    artifact: ReplayArtifact,
    uploader: ForwardCompatibleEvalUploadHandler,
    options?: { throwOnBlocked?: boolean },
  ): Promise<EvalUploadResult> {
    const decision = this.gate.evaluatePolicy(this.resolveUploadPolicy());
    if (!decision.allowed) {
      if (options?.throwOnBlocked) {
        return Promise.reject(new Error(`Evaluation upload blocked: ${decision.reason}`));
      }
      return Promise.resolve({
        uploaded: false,
        reason: decision.reason,
      });
    }

    return new Promise<EvalUploadResult>((resolve, reject) => {
      this.uploadQueue.push({
        artifact,
        uploader,
        epoch: this.epoch,
        throwOnBlocked: options?.throwOnBlocked,
        resolve,
        reject,
      });
      void this.drainUploadQueue();
    });
  }

  private async drainUploadQueue(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.uploadQueue.length > 0) {
        const next = this.uploadQueue.shift()!;
        const currentPolicy = this.resolveUploadPolicy();
        if (next.epoch !== this.epoch) {
          const reason =
            currentPolicy.accountMode === "accountless"
              ? "accountless_mode_forbidden"
              : "eval_consent_not_granted";
          if (next.throwOnBlocked) {
            next.reject(new Error(`Evaluation upload blocked: ${reason}`));
          } else {
            next.resolve({ uploaded: false, reason });
          }
          continue;
        }

        const controller = new AbortController();
        this.activeAbortController = controller;
        try {
          const policyAtDispatch = this.resolveUploadPolicy();
          const decision = this.gate.evaluatePolicy(policyAtDispatch);
          if (!decision.allowed || next.epoch !== this.epoch || controller.signal.aborted) {
            const reason = !decision.allowed
              ? decision.reason
              : policyAtDispatch.accountMode === "accountless"
                ? "accountless_mode_forbidden"
                : "eval_consent_not_granted";
            if (next.throwOnBlocked) {
              next.reject(new Error(`Evaluation upload blocked: ${reason}`));
            } else {
              next.resolve({ uploaded: false, reason });
            }
            continue;
          }

          let abortedBeforeSendReason:
            | "accountless_mode_forbidden"
            | "eval_consent_not_granted"
            | null = null;
          const uploadParams: ForwardCompatibleUploadIfConsentedParams = {
            policy: policyAtDispatch,
            policyResolver: () => this.resolveUploadPolicy(),
            signal: controller.signal,
            artifact: next.artifact,
            uploader: async (payload: RedactedEvalUploadPayload) => {
              const livePolicy = this.resolveUploadPolicy();
              if (
                next.epoch !== this.epoch ||
                controller.signal.aborted ||
                livePolicy.accountMode !== "signed_in" ||
                livePolicy.evalOptInConsent !== true
              ) {
                abortedBeforeSendReason =
                  livePolicy.accountMode === "accountless"
                    ? "accountless_mode_forbidden"
                    : "eval_consent_not_granted";
                return;
              }
              await next.uploader(payload, { signal: controller.signal });
            },
            throwOnBlocked: next.throwOnBlocked,
          };
          const res = await this.gate.uploadIfConsented(uploadParams);
          if (abortedBeforeSendReason) {
            if (next.throwOnBlocked) {
              next.reject(new Error(`Evaluation upload blocked: ${abortedBeforeSendReason}`));
            } else {
              next.resolve({ uploaded: false, reason: abortedBeforeSendReason });
            }
          } else {
            next.resolve(res);
          }
        } catch (err) {
          if (controller.signal.aborted && !next.throwOnBlocked) {
            const livePolicy = this.resolveUploadPolicy();
            next.resolve({
              uploaded: false,
              reason:
                livePolicy.accountMode === "accountless"
                  ? "accountless_mode_forbidden"
                  : "eval_consent_not_granted",
            });
          } else {
            next.reject(err);
          }
        } finally {
          if (this.activeAbortController === controller) {
            this.activeAbortController = null;
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
