import {
  LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
  LegacyCloudMigrationSnapshotSchema,
  RestoreVerificationProofSchema,
  computeMigrationSnapshotSha256,
  validateBrainAuthorityTransition,
  type BrainAuthorityMode,
  type LegacyCloudMigrationSnapshot,
  type LegacyMigrationCounts,
  type RestoreVerificationProof,
} from "@mnevie/brain-ports";
import type {
  BrainAvailabilitySummaryView,
  BrainLegacyDataPurgeInput,
  BrainMigrationActionResult,
  BrainMigrationStatusView,
  BrainMigrationStepKind,
  BrainMigrationUiState,
} from "../ui/ipc-types.js";

export interface BrainMigrationCloudAuth {
  authBaseUrl: string;
  accessToken: string;
}

export interface BrainLegacyDataPurgeCloudResponse {
  ok: true;
  legacyDataState: "purged";
  purgedAt: string;
  alreadyPurged?: boolean;
  summary: Record<string, number>;
}

export interface BrainMigrationControllerDeps {
  resolveCloudAuth: () => Promise<BrainMigrationCloudAuth | null>;
  fetchImpl?: typeof fetch;
  getTargetDeviceId: () => string;
  getTargetVaultId: () => Promise<string> | string;
  importSnapshotInBrainWorker: (params: {
    snapshot: LegacyCloudMigrationSnapshot;
  }) => Promise<RestoreVerificationProof>;
  onAuthorityModeActivated?: (params: {
    brainAuthorityMode: "desktop_primary";
    proof: RestoreVerificationProof;
    status: BrainMigrationStatusView;
  }) => Promise<void> | void;
  onAuthorityModeObserved?: (mode: BrainAuthorityMode) => Promise<void> | void;
  now?: () => number;
}

class MigrationApiError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly errorMessage: string;

  constructor(status: number, errorCode: string, message: string) {
    super(message);
    this.name = "MigrationApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.errorMessage = message;
  }
}

function normalizeCounts(raw: unknown): LegacyMigrationCounts | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const num = (k: keyof LegacyMigrationCounts): number => {
    const val = r[k];
    return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
  };
  return {
    evidence: num("evidence"),
    conversationBuffers: num("conversationBuffers"),
    episodes: num("episodes"),
    facts: num("facts"),
    preferences: num("preferences"),
    routines: num("routines"),
    people: num("people"),
    relationships: num("relationships"),
    summaries: num("summaries"),
    tombstones: num("tombstones"),
    ignoredContexts: num("ignoredContexts"),
  };
}

function normalizeMigrationStatus(raw: unknown): BrainMigrationStatusView {
  if (!raw || typeof raw !== "object") {
    throw new MigrationApiError(500, "invalid_migration_status", "Invalid migration status payload.");
  }
  const r = raw as Record<string, unknown>;
  const validStatuses = new Set([
    "not_started",
    "paused",
    "exported",
    "restoring",
    "activated",
    "aborted",
    "failed",
  ]);
  const status =
    typeof r["status"] === "string" && validStatuses.has(r["status"])
      ? (r["status"] as BrainMigrationStatusView["status"])
      : "not_started";
  const brainAuthorityMode: BrainAuthorityMode =
    r["brainAuthorityMode"] === "desktop_primary" ? "desktop_primary" : "cloud_legacy";
  const legacyDataState =
    r["legacyDataState"] === "purge_in_progress" || r["legacyDataState"] === "purged"
      ? r["legacyDataState"]
      : "retained";
  const optStr = (key: string): string | null =>
    typeof r[key] === "string" && r[key].length > 0 ? r[key] : null;

  return {
    migrationId: optStr("migrationId"),
    status,
    brainAuthorityMode,
    legacyDataState,
    targetDeviceId: optStr("targetDeviceId"),
    targetVaultId: optStr("targetVaultId"),
    snapshotSha256: optStr("snapshotSha256"),
    snapshotCounts: normalizeCounts(r["snapshotCounts"]),
    verifiedCounts: normalizeCounts(r["verifiedCounts"]),
    exportWatermarkAt: optStr("exportWatermarkAt"),
    pausedAt: optStr("pausedAt"),
    exportedAt: optStr("exportedAt"),
    verifiedAt: optStr("verifiedAt"),
    activatedAt: optStr("activatedAt"),
    abortedAt: optStr("abortedAt"),
    legacyPurgedAt: optStr("legacyPurgedAt"),
    lastErrorCode: optStr("lastErrorCode"),
  };
}

function normalizeAvailabilitySummary(raw: unknown): BrainAvailabilitySummaryView | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r["userId"] !== "string" || !r["userId"]) {
    return null;
  }
  const win =
    r["activeHoursWindow"] && typeof r["activeHoursWindow"] === "object"
      ? (r["activeHoursWindow"] as Record<string, unknown>)
      : {};
  const missed =
    r["missedByReason"] && typeof r["missedByReason"] === "object"
      ? (r["missedByReason"] as Record<string, unknown>)
      : {};
  const num = (val: unknown, fallback = 0): number =>
    typeof val === "number" && Number.isFinite(val) ? val : fallback;

  return {
    userId: r["userId"],
    timeZone: typeof r["timeZone"] === "string" && r["timeZone"] ? r["timeZone"] : "UTC",
    activeHoursWindow: {
      startHourLocal: num(win["startHourLocal"], 8),
      endHourLocal: num(win["endHourLocal"], 22),
    },
    windowDays: num(r["windowDays"], 7),
    activeHourSamples: num(r["activeHourSamples"], 0),
    activeHourOnlineSamples: num(r["activeHourOnlineSamples"], 0),
    activeHourOnlinePercent:
      typeof r["activeHourOnlinePercent"] === "number" &&
      Number.isFinite(r["activeHourOnlinePercent"])
        ? r["activeHourOnlinePercent"]
        : null,
    totalSamples: num(r["totalSamples"], 0),
    totalOnlineSamples: num(r["totalOnlineSamples"], 0),
    missedRemoteMemoryRequests: num(r["missedRemoteMemoryRequests"], 0),
    missedByReason: {
      desktop_offline: num(missed["desktop_offline"], 0),
      remote_gateway_pending: num(missed["remote_gateway_pending"], 0),
      desktop_timeout: num(missed["desktop_timeout"], 0),
    },
    desktopOnlineNow: r["desktopOnlineNow"] === true,
    lastConnectedAt: typeof r["lastConnectedAt"] === "string" ? r["lastConnectedAt"] : null,
    brainAuthorityMode:
      r["brainAuthorityMode"] === "desktop_primary" ? "desktop_primary" : "cloud_legacy",
  };
}

function countsMatchExact(a: LegacyMigrationCounts, b: LegacyMigrationCounts): boolean {
  return (Object.keys(a) as Array<keyof LegacyMigrationCounts>).every((k) => a[k] === b[k]);
}

export class BrainMigrationController {
  private readonly deps: BrainMigrationControllerDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private cachedMigration: BrainMigrationStatusView | null = null;
  private cachedAvailability: BrainAvailabilitySummaryView | null = null;
  private observedAuthorityMode: BrainAuthorityMode = "cloud_legacy";
  private currentStep: BrainMigrationStepKind = "idle";
  private inProgress = false;
  private lastErrorCode: string | null = null;
  private lastErrorMessage: string | null = null;
  private operationChain: Promise<void> = Promise.resolve();

  constructor(deps: BrainMigrationControllerDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
  }

  private finishOperation(): void {
    this.inProgress = false;
    this.currentStep = "idle";
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.operationChain.then(fn, fn);
    this.operationChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private buildUiState(opts: { signedIn: boolean; offline: boolean }): BrainMigrationUiState {
    const migration = this.cachedMigration
      ? {
          ...this.cachedMigration,
          brainAuthorityMode:
            this.observedAuthorityMode === "desktop_primary"
              ? ("desktop_primary" as const)
              : this.cachedMigration.brainAuthorityMode,
        }
      : null;
    const availability = this.cachedAvailability
      ? {
          ...this.cachedAvailability,
          brainAuthorityMode:
            this.observedAuthorityMode === "desktop_primary"
              ? ("desktop_primary" as const)
              : this.cachedAvailability.brainAuthorityMode,
        }
      : null;

    return {
      signedIn: opts.signedIn,
      offline: opts.offline,
      inProgress: this.inProgress,
      currentStep: this.currentStep,
      migration,
      availability,
      lastErrorCode: this.lastErrorCode,
      lastErrorMessage: this.lastErrorMessage,
    };
  }

  async onCloudAuthorityObserved(mode: BrainAuthorityMode): Promise<void> {
    const transition = validateBrainAuthorityTransition(this.observedAuthorityMode, mode);
    if (!transition.allowed) {
      return;
    }
    const changed = this.observedAuthorityMode !== mode;
    this.observedAuthorityMode = mode;
    if (this.cachedMigration && mode === "desktop_primary") {
      this.cachedMigration = {
        ...this.cachedMigration,
        brainAuthorityMode: "desktop_primary",
      };
    }
    if (changed) {
      await this.deps.onAuthorityModeObserved?.(mode);
    }
  }

  private async requestCloudJson<T = unknown>(
    auth: BrainMigrationCloudAuth,
    apiPath: string,
    init?: RequestInit,
  ): Promise<T> {
    const base = auth.authBaseUrl.replace(/\/+$/, "");
    let res: Response;
    try {
      res = await this.fetchImpl(`${base}${apiPath}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      });
    } catch (err) {
      throw new MigrationApiError(
        0,
        "network_offline",
        err instanceof Error ? err.message : "Network error reaching Mnevie Cloud.",
      );
    }

    const parsedJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code =
        typeof parsedJson?.["error"] === "string"
          ? parsedJson["error"]
          : typeof parsedJson?.["code"] === "string"
            ? parsedJson["code"]
            : `http_${res.status}`;
      const message =
        typeof parsedJson?.["message"] === "string"
          ? parsedJson["message"]
          : `Migration request to ${apiPath} failed (${res.status})`;
      throw new MigrationApiError(res.status, code, message);
    }

    return parsedJson as T;
  }

  async getState(): Promise<BrainMigrationActionResult> {
    const auth = await this.deps.resolveCloudAuth();
    if (!auth) {
      return {
        ok: false,
        data: this.buildUiState({ signedIn: false, offline: false }),
        errorCode: "not_signed_in",
        errorMessage: "Sign in to your Mnevie account to view migration status.",
      };
    }

    try {
      const statusRaw = await this.requestCloudJson(auth, "/api/mobile/brain/migration/status", {
        method: "GET",
      });
      const status = normalizeMigrationStatus(statusRaw);
      this.cachedMigration = status;
      await this.onCloudAuthorityObserved(status.brainAuthorityMode);

      try {
        const availRaw = await this.requestCloudJson(auth, "/api/mobile/brain/availability", {
          method: "GET",
        });
        const avail = normalizeAvailabilitySummary(availRaw);
        if (avail) {
          this.cachedAvailability = avail;
          await this.onCloudAuthorityObserved(avail.brainAuthorityMode);
        }
      } catch {
        // Availability endpoint may be temporarily unavailable; preserve cached availability.
      }

      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      return {
        ok: true,
        data: this.buildUiState({ signedIn: true, offline: false }),
      };
    } catch (err) {
      const apiErr =
        err instanceof MigrationApiError
          ? err
          : new MigrationApiError(
              500,
              "migration_status_failed",
              err instanceof Error ? err.message : "Failed to fetch migration status.",
            );
      const offline = apiErr.errorCode === "network_offline";
      this.lastErrorCode = apiErr.errorCode;
      this.lastErrorMessage = apiErr.errorMessage;
      return {
        ok: false,
        data: this.buildUiState({ signedIn: true, offline }),
        errorCode: apiErr.errorCode,
        errorMessage: apiErr.errorMessage,
      };
    }
  }

  async refreshAvailability(): Promise<BrainMigrationActionResult> {
    const auth = await this.deps.resolveCloudAuth();
    if (!auth) {
      return {
        ok: false,
        data: this.buildUiState({ signedIn: false, offline: false }),
        errorCode: "not_signed_in",
        errorMessage: "Sign in to your Mnevie account to view Desktop availability.",
      };
    }

    try {
      const availRaw = await this.requestCloudJson(auth, "/api/mobile/brain/availability", {
        method: "GET",
      });
      const avail = normalizeAvailabilitySummary(availRaw);
      if (avail) {
        this.cachedAvailability = avail;
        await this.onCloudAuthorityObserved(avail.brainAuthorityMode);
      }
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      return {
        ok: true,
        data: this.buildUiState({ signedIn: true, offline: false }),
      };
    } catch (err) {
      const apiErr =
        err instanceof MigrationApiError
          ? err
          : new MigrationApiError(
              500,
              "availability_fetch_failed",
              err instanceof Error ? err.message : "Failed to fetch availability.",
            );
      this.lastErrorCode = apiErr.errorCode;
      this.lastErrorMessage = apiErr.errorMessage;
      return {
        ok: false,
        data: this.buildUiState({
          signedIn: true,
          offline: apiErr.errorCode === "network_offline",
        }),
        errorCode: apiErr.errorCode,
        errorMessage: apiErr.errorMessage,
      };
    }
  }

  /**
   * Executes the strict one-way 5-step Cloud -> Desktop migration:
   * 1. Pause legacy writer (`start`)
   * 2. Export consistent Cloud snapshot (`export`)
   * 3. Import & verify snapshot inside BrainWorker (`RestoreVerificationProof`)
   * 4. Atomically activate `desktop_primary` (`activate` with `proof`)
   *
   * Failure in steps 1–3 leaves `cloud_legacy` authoritative and supports clean retry or abort.
   * Legacy Cloud personal data remains `retained` until explicit user-approved purge.
   */
  async runMigration(
    options: { resumeIfPaused?: boolean } = {},
  ): Promise<
    BrainMigrationActionResult<{
      alreadyMigrated?: boolean;
      proof?: RestoreVerificationProof;
    }>
  > {
    return await this.runExclusive(async () => {
      const auth = await this.deps.resolveCloudAuth();
      if (!auth) {
        return {
          ok: false,
          data: this.buildUiState({ signedIn: false, offline: false }),
          errorCode: "not_signed_in",
          errorMessage: "Sign in to your Mnevie account before migrating.",
        };
      }

      if (
        this.observedAuthorityMode === "desktop_primary" ||
        this.cachedMigration?.brainAuthorityMode === "desktop_primary" ||
        this.cachedMigration?.status === "activated"
      ) {
        await this.onCloudAuthorityObserved("desktop_primary");
        return {
          ok: true,
          data: this.buildUiState({ signedIn: true, offline: false }),
          payload: { alreadyMigrated: true },
        };
      }

      this.inProgress = true;
      this.lastErrorCode = null;
      this.lastErrorMessage = null;

      try {
        // Step 1: Pause legacy writer
        this.currentStep = "pausing";
        const targetDeviceId = this.deps.getTargetDeviceId();
        const targetVaultId = await this.deps.getTargetVaultId();

        let startedStatus: BrainMigrationStatusView;
        try {
          const startRaw = await this.requestCloudJson(auth, "/api/mobile/brain/migration/start", {
            method: "POST",
            body: JSON.stringify({
              targetDeviceId,
              targetVaultId,
              ...(options.resumeIfPaused !== undefined
                ? { resumeIfPaused: options.resumeIfPaused }
                : {}),
            }),
          });
          startedStatus = normalizeMigrationStatus(startRaw);
          this.cachedMigration = startedStatus;
        } catch (err) {
          if (err instanceof MigrationApiError && err.errorCode === "already_migrated_desktop_primary") {
            await this.onCloudAuthorityObserved("desktop_primary");
            const latestRaw = await this.requestCloudJson(
              auth,
              "/api/mobile/brain/migration/status",
              { method: "GET" },
            ).catch(() => null);
            if (latestRaw) {
              this.cachedMigration = normalizeMigrationStatus(latestRaw);
            }
            this.finishOperation();
            return {
              ok: true,
              data: this.buildUiState({ signedIn: true, offline: false }),
              payload: { alreadyMigrated: true },
            };
          }
          throw err;
        }

        if (
          startedStatus.brainAuthorityMode === "desktop_primary" ||
          startedStatus.status === "activated"
        ) {
          await this.onCloudAuthorityObserved("desktop_primary");
          this.finishOperation();
          return {
            ok: true,
            data: this.buildUiState({ signedIn: true, offline: false }),
            payload: { alreadyMigrated: true },
          };
        }

        if (!startedStatus.migrationId) {
          throw new MigrationApiError(
            500,
            "missing_migration_id",
            "Cloud migration start did not return a migrationId.",
          );
        }

        // Step 2: Export consistent snapshot
        this.currentStep = "exporting";
        const exportRaw = await this.requestCloudJson<Record<string, unknown>>(
          auth,
          "/api/mobile/brain/migration/export",
          {
            method: "POST",
            body: JSON.stringify({ migrationId: startedStatus.migrationId }),
          },
        );
        const snapshotInput =
          exportRaw && typeof exportRaw === "object" && "snapshot" in exportRaw
            ? exportRaw["snapshot"]
            : exportRaw;
        const snapshot = LegacyCloudMigrationSnapshotSchema.parse(snapshotInput);

        if (snapshot.migrationId !== startedStatus.migrationId) {
          throw new MigrationApiError(
            409,
            "migration_id_mismatch",
            `Exported snapshot migrationId ${snapshot.migrationId} does not match ${startedStatus.migrationId}.`,
          );
        }
        const computedSha = computeMigrationSnapshotSha256({
          counts: snapshot.counts,
          vaultBundleSeed: snapshot.vaultBundleSeed,
        });
        if (snapshot.snapshotSha256 !== computedSha) {
          throw new MigrationApiError(
            409,
            "snapshot_sha256_mismatch",
            "Exported Cloud snapshot SHA-256 verification failed.",
          );
        }

        this.cachedMigration = {
          ...startedStatus,
          status: "exported",
          snapshotSha256: snapshot.snapshotSha256,
          snapshotCounts: snapshot.counts,
          exportWatermarkAt: snapshot.watermarkAt,
          exportedAt: snapshot.exportedAt,
        };

        // Step 3: Import & verify inside BrainWorker utility process over IPC
        this.currentStep = "restoring";
        const rawProof = await this.deps.importSnapshotInBrainWorker({ snapshot });
        const proof = RestoreVerificationProofSchema.parse(rawProof);

        if (proof.migrationId !== snapshot.migrationId) {
          throw new MigrationApiError(
            409,
            "restore_verification_mismatch",
            "RestoreVerificationProof migrationId mismatch.",
          );
        }
        if (proof.snapshotSha256 !== snapshot.snapshotSha256) {
          throw new MigrationApiError(
            409,
            "restore_verification_mismatch",
            "RestoreVerificationProof snapshotSha256 mismatch.",
          );
        }
        if (!countsMatchExact(proof.restoredCounts, snapshot.counts)) {
          throw new MigrationApiError(
            409,
            "restore_verification_mismatch",
            "RestoreVerificationProof restoredCounts do not match exported snapshot counts.",
          );
        }

        // Step 4: Activate one-way desktop_primary authority
        this.currentStep = "activating";
        const activateRaw = await this.requestCloudJson(
          auth,
          "/api/mobile/brain/migration/activate",
          {
            method: "POST",
            body: JSON.stringify({
              migrationId: snapshot.migrationId,
              proof,
            }),
          },
        );
        const activatedStatus = normalizeMigrationStatus(activateRaw);
        if (
          activatedStatus.brainAuthorityMode !== "desktop_primary" ||
          activatedStatus.status !== "activated"
        ) {
          throw new MigrationApiError(
            409,
            "activation_did_not_commit_desktop_primary",
            "Cloud activation response did not confirm desktop_primary authority.",
          );
        }

        this.cachedMigration = activatedStatus;
        await this.onCloudAuthorityObserved("desktop_primary");
        await this.deps.onAuthorityModeActivated?.({
          brainAuthorityMode: "desktop_primary",
          proof,
          status: activatedStatus,
        });

        try {
          const availRaw = await this.requestCloudJson(auth, "/api/mobile/brain/availability", {
            method: "GET",
          });
          const avail = normalizeAvailabilitySummary(availRaw);
          if (avail) {
            this.cachedAvailability = avail;
          }
        } catch {
          // Best-effort availability refresh after activation.
        }

        this.finishOperation();
        return {
          ok: true,
          data: this.buildUiState({ signedIn: true, offline: false }),
          payload: { alreadyMigrated: false, proof },
        };
      } catch (err) {
        const rawErrCode =
          err instanceof MigrationApiError
            ? err.errorCode
            : err &&
                typeof err === "object" &&
                "code" in err &&
                typeof (err as { code?: unknown }).code === "string"
              ? (err as { code: string }).code
              : "migration_step_failed";
        const rawErrMsg =
          err instanceof Error ? err.message : "Legacy migration failed prior to activation.";
        const offline = rawErrCode === "network_offline";

        // Refresh latest Cloud status on pre-activation failure (if reachable) so UI reflects paused/failed accurately.
        try {
          const statusRaw = await this.requestCloudJson(auth, "/api/mobile/brain/migration/status", {
            method: "GET",
          });
          const refreshed = normalizeMigrationStatus(statusRaw);
          this.cachedMigration = refreshed;
          await this.onCloudAuthorityObserved(refreshed.brainAuthorityMode);
        } catch {
          if (this.cachedMigration && this.cachedMigration.status !== "activated") {
            this.cachedMigration = {
              ...this.cachedMigration,
              lastErrorCode: rawErrCode,
            };
          }
        }

        this.lastErrorCode = rawErrCode;
        this.lastErrorMessage = rawErrMsg;
        this.finishOperation();
        return {
          ok: false,
          data: this.buildUiState({ signedIn: true, offline }),
          errorCode: rawErrCode,
          errorMessage: rawErrMsg,
        };
      } finally {
        this.finishOperation();
      }
    });
  }

  /**
   * Aborts a pre-activation migration (`paused`, `exported`, `restoring`, `failed`)
   * and unpauses the Cloud legacy writer. Strictly rejected once `desktop_primary` is active.
   */
  async abortMigration(
    options: { reason?: string } = {},
  ): Promise<BrainMigrationActionResult> {
    return await this.runExclusive(async () => {
      if (
        this.observedAuthorityMode === "desktop_primary" ||
        this.cachedMigration?.brainAuthorityMode === "desktop_primary" ||
        this.cachedMigration?.status === "activated"
      ) {
        const message =
          "Migration has already activated Desktop Primary authority and cannot be aborted or reverted.";
        this.lastErrorCode = "irreversible_authority_transition";
        this.lastErrorMessage = message;
        return {
          ok: false,
          data: this.buildUiState({ signedIn: true, offline: false }),
          errorCode: "irreversible_authority_transition",
          errorMessage: message,
        };
      }

      const auth = await this.deps.resolveCloudAuth();
      if (!auth) {
        return {
          ok: false,
          data: this.buildUiState({ signedIn: false, offline: false }),
          errorCode: "not_signed_in",
          errorMessage: "Sign in to your Mnevie account to abort migration.",
        };
      }

      this.inProgress = true;
      this.currentStep = "aborting";
      this.lastErrorCode = null;
      this.lastErrorMessage = null;

      try {
        const abortRaw = await this.requestCloudJson(auth, "/api/mobile/brain/migration/abort", {
          method: "POST",
          body: JSON.stringify({
            ...(this.cachedMigration?.migrationId
              ? { migrationId: this.cachedMigration.migrationId }
              : {}),
            ...(options.reason ? { reason: options.reason } : {}),
          }),
        });
        const nextStatus = normalizeMigrationStatus(abortRaw);
        this.cachedMigration = nextStatus;
        await this.onCloudAuthorityObserved(nextStatus.brainAuthorityMode);
        this.finishOperation();
        return {
          ok: true,
          data: this.buildUiState({ signedIn: true, offline: false }),
        };
      } catch (err) {
        const apiErr =
          err instanceof MigrationApiError
            ? err
            : new MigrationApiError(
                500,
                "migration_abort_failed",
                err instanceof Error ? err.message : "Failed to abort migration.",
              );
        if (apiErr.errorCode === "irreversible_authority_transition") {
          const latestRaw = await this.requestCloudJson(
            auth,
            "/api/mobile/brain/migration/status",
            { method: "GET" },
          ).catch(() => null);
          if (latestRaw) {
            const parsed = normalizeMigrationStatus(latestRaw);
            this.cachedMigration = parsed;
            await this.onCloudAuthorityObserved(parsed.brainAuthorityMode);
          }
        }
        this.lastErrorCode = apiErr.errorCode;
        this.lastErrorMessage = apiErr.errorMessage;
        this.finishOperation();
        return {
          ok: false,
          data: this.buildUiState({
            signedIn: true,
            offline: apiErr.errorCode === "network_offline",
          }),
          errorCode: apiErr.errorCode,
          errorMessage: apiErr.errorMessage,
        };
      } finally {
        this.finishOperation();
      }
    });
  }

  /**
   * Separate explicit-approval deletion of retained legacy Cloud personal Brain data.
   * Requires `confirmDeleteLegacyCloudData === true`, exact typed phrase `"DELETE LEGACY CLOUD DATA"`,
   * and verified `desktop_primary` activation. Preserves Cloud Organizer & Identity data 100%.
   */
  async purgeLegacyCloudData(
    input: BrainLegacyDataPurgeInput,
  ): Promise<BrainMigrationActionResult<BrainLegacyDataPurgeCloudResponse>> {
    return await this.runExclusive(async () => {
      if (
        input.confirmDeleteLegacyCloudData !== true ||
        input.confirmationPhrase !== LEGACY_DATA_PURGE_CONFIRMATION_PHRASE
      ) {
        const message = `Explicit confirmation and exact phrase "${LEGACY_DATA_PURGE_CONFIRMATION_PHRASE}" are required to delete retained legacy Cloud data.`;
        this.lastErrorCode = "confirmation_required";
        this.lastErrorMessage = message;
        return {
          ok: false,
          data: this.buildUiState({ signedIn: true, offline: false }),
          errorCode: "confirmation_required",
          errorMessage: message,
        };
      }

      const auth = await this.deps.resolveCloudAuth();
      if (!auth) {
        return {
          ok: false,
          data: this.buildUiState({ signedIn: false, offline: false }),
          errorCode: "not_signed_in",
          errorMessage: "Sign in to your Mnevie account to delete retained legacy Cloud data.",
        };
      }

      this.inProgress = true;
      this.currentStep = "purging";
      this.lastErrorCode = null;
      this.lastErrorMessage = null;

      try {
        // Ensure migration status confirms desktop_primary activation before invoking purge.
        if (
          this.observedAuthorityMode !== "desktop_primary" &&
          this.cachedMigration?.status !== "activated"
        ) {
          const statusRaw = await this.requestCloudJson(
            auth,
            "/api/mobile/brain/migration/status",
            { method: "GET" },
          );
          const parsed = normalizeMigrationStatus(statusRaw);
          this.cachedMigration = parsed;
          await this.onCloudAuthorityObserved(parsed.brainAuthorityMode);
        }

        if (
          this.observedAuthorityMode !== "desktop_primary" &&
          this.cachedMigration?.brainAuthorityMode !== "desktop_primary"
        ) {
          throw new MigrationApiError(
            409,
            "migration_required",
            "Legacy Cloud data can only be deleted after completing migration to Desktop Primary.",
          );
        }

        const purgeRes = await this.requestCloudJson<BrainLegacyDataPurgeCloudResponse>(
          auth,
          "/api/mobile/brain/migration/purge-legacy",
          {
            method: "POST",
            body: JSON.stringify({
              confirmDeleteLegacyCloudData: true,
              confirmationPhrase: LEGACY_DATA_PURGE_CONFIRMATION_PHRASE,
            }),
          },
        );

        if (this.cachedMigration) {
          this.cachedMigration = {
            ...this.cachedMigration,
            legacyDataState: "purged",
            legacyPurgedAt: purgeRes.purgedAt ?? new Date(this.now()).toISOString(),
          };
        }

        this.finishOperation();
        return {
          ok: true,
          data: this.buildUiState({ signedIn: true, offline: false }),
          payload: purgeRes,
        };
      } catch (err) {
        const apiErr =
          err instanceof MigrationApiError
            ? err
            : new MigrationApiError(
                500,
                "legacy_purge_failed",
                err instanceof Error ? err.message : "Failed to delete retained legacy Cloud data.",
              );
        this.lastErrorCode = apiErr.errorCode;
        this.lastErrorMessage = apiErr.errorMessage;
        this.finishOperation();
        return {
          ok: false,
          data: this.buildUiState({
            signedIn: true,
            offline: apiErr.errorCode === "network_offline",
          }),
          errorCode: apiErr.errorCode,
          errorMessage: apiErr.errorMessage,
        };
      } finally {
        this.finishOperation();
      }
    });
  }
}
