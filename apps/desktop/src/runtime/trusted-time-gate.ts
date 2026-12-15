export type TimeGatedOperation =
  | "tls"
  | "cert_change"
  | "writer_lease"
  | "local_console_recovery";

export interface TimeSyncCheckResult {
  synced: boolean;
  /** Reference UTC time in milliseconds (e.g. from NTP/HTTP Date header), if retrieved. */
  referenceTimeMs?: number;
  source?: string;
  reason?: string;
}

export type TimeSyncProbe = () => Promise<TimeSyncCheckResult>;

export interface TrustedTimeGateOptions {
  /**
   * Minimum plausible UTC epoch timestamp (ms). Defaults to the build-floor date
   * (`2026-01-01T00:00:00.000Z`). Clocks behind this floor (e.g. 1970/2020 on
   * RTC-less SBCs like Raspberry Pi 5 after power loss) are rejected.
   */
  buildFloorMs?: number;
  /** Maximum permissible skew between local clock and external reference (default 120s). */
  maxSkewMs?: number;
  /** Optional external time-sync verification probe (NTP/HTTP Date). */
  timeSyncProbe?: TimeSyncProbe;
  /** Require external timeSyncProbe to succeed (default true when timeSyncProbe is supplied). */
  requireExternalSync?: boolean;
  now?: () => number;
}

export interface TrustedTimeGateStatus {
  trusted: boolean;
  localTimeMs: number;
  buildFloorMs: number;
  referenceTimeMs: number | null;
  skewMs: number | null;
  source: string | null;
  reason: string | null;
  checkedAtMs: number;
}

/** Build-time plausibility floor: 2026-01-01T00:00:00.000Z */
export const DEFAULT_TRUSTED_TIME_FLOOR_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
export const DEFAULT_MAX_CLOCK_SKEW_MS = 120_000;

export class TrustedTimeError extends Error {
  readonly code: string;
  readonly operation: TimeGatedOperation;
  readonly status: TrustedTimeGateStatus;

  constructor(code: string, operation: TimeGatedOperation, status: TrustedTimeGateStatus) {
    super(
      status.reason ??
        `Operation "${operation}" blocked until host clock is synchronized (localTime=${new Date(status.localTimeMs).toISOString()}).`,
    );
    this.name = "TrustedTimeError";
    this.code = code;
    this.operation = operation;
    this.status = status;
  }
}

/**
 * Default HTTP Date probe against a configured HTTPS/HTTP endpoint when an
 * operator enables external clock verification without a separate NTP client.
 */
export function createHttpDateTimeSyncProbe(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): TimeSyncProbe {
  return async (): Promise<TimeSyncCheckResult> => {
    try {
      const response = await fetchImpl(url, {
        method: "HEAD",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const dateHeader = response.headers.get("date");
      if (!dateHeader) {
        return {
          synced: false,
          source: url,
          reason: "Time-sync endpoint response did not include a Date header.",
        };
      }
      const parsedMs = Date.parse(dateHeader);
      if (!Number.isFinite(parsedMs)) {
        return {
          synced: false,
          source: url,
          reason: `Unparseable Date header from time-sync endpoint: "${dateHeader}".`,
        };
      }
      return {
        synced: true,
        referenceTimeMs: parsedMs,
        source: url,
      };
    } catch (err) {
      return {
        synced: false,
        source: url,
        reason: `External time-sync probe failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };
}

/**
 * Guards TLS handshakes, certificate mutations, and cloud writer lease acquisition
 * on hosts without battery-backed RTC (e.g. Raspberry Pi 5 after cold boot).
 * Local console recovery remains available even while the clock is untrusted.
 */
export class TrustedTimeGate {
  private readonly buildFloorMs: number;
  private readonly maxSkewMs: number;
  private readonly timeSyncProbe?: TimeSyncProbe;
  private readonly requireExternalSync: boolean;
  private readonly now: () => number;
  private lastStatus: TrustedTimeGateStatus | null = null;

  constructor(options: TrustedTimeGateOptions = {}) {
    this.buildFloorMs = options.buildFloorMs ?? DEFAULT_TRUSTED_TIME_FLOOR_MS;
    this.maxSkewMs = Math.max(1_000, options.maxSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS);
    this.timeSyncProbe = options.timeSyncProbe;
    this.requireExternalSync = options.requireExternalSync ?? Boolean(options.timeSyncProbe);
    this.now = options.now ?? (() => Date.now());
  }

  getLastStatus(): TrustedTimeGateStatus | null {
    return this.lastStatus;
  }

  async evaluate(): Promise<TrustedTimeGateStatus> {
    const localTimeMs = this.now();
    const checkedAtMs = localTimeMs;

    if (!Number.isFinite(localTimeMs) || localTimeMs < this.buildFloorMs) {
      this.lastStatus = {
        trusted: false,
        localTimeMs,
        buildFloorMs: this.buildFloorMs,
        referenceTimeMs: null,
        skewMs: null,
        source: "local_clock_floor",
        reason: `Host clock (${new Date(localTimeMs).toISOString()}) is earlier than minimum plausible floor (${new Date(this.buildFloorMs).toISOString()}). Wait for NTP/time sync before TLS or writer lease operations.`,
        checkedAtMs,
      };
      return this.lastStatus;
    }

    if (this.timeSyncProbe && this.requireExternalSync) {
      const probeResult = await this.timeSyncProbe();
      if (!probeResult.synced) {
        this.lastStatus = {
          trusted: false,
          localTimeMs,
          buildFloorMs: this.buildFloorMs,
          referenceTimeMs: probeResult.referenceTimeMs ?? null,
          skewMs: null,
          source: probeResult.source ?? "external_probe",
          reason:
            probeResult.reason ??
            "Host time-sync verification failed; blocking TLS, cert changes, and writer leases until clock sync recovers.",
          checkedAtMs,
        };
        return this.lastStatus;
      }

      if (typeof probeResult.referenceTimeMs === "number" && Number.isFinite(probeResult.referenceTimeMs)) {
        const skewMs = Math.abs(localTimeMs - probeResult.referenceTimeMs);
        if (skewMs > this.maxSkewMs) {
          this.lastStatus = {
            trusted: false,
            localTimeMs,
            buildFloorMs: this.buildFloorMs,
            referenceTimeMs: probeResult.referenceTimeMs,
            skewMs,
            source: probeResult.source ?? "external_probe",
            reason: `Host clock skew (${Math.round(skewMs / 1000)}s) exceeds allowed tolerance (${Math.round(this.maxSkewMs / 1000)}s).`,
            checkedAtMs,
          };
          return this.lastStatus;
        }
        this.lastStatus = {
          trusted: true,
          localTimeMs,
          buildFloorMs: this.buildFloorMs,
          referenceTimeMs: probeResult.referenceTimeMs,
          skewMs,
          source: probeResult.source ?? "external_probe",
          reason: null,
          checkedAtMs,
        };
        return this.lastStatus;
      }

      this.lastStatus = {
        trusted: true,
        localTimeMs,
        buildFloorMs: this.buildFloorMs,
        referenceTimeMs: null,
        skewMs: null,
        source: probeResult.source ?? "external_probe",
        reason: null,
        checkedAtMs,
      };
      return this.lastStatus;
    }

    this.lastStatus = {
      trusted: true,
      localTimeMs,
      buildFloorMs: this.buildFloorMs,
      referenceTimeMs: null,
      skewMs: 0,
      source: "local_clock_floor",
      reason: null,
      checkedAtMs,
    };
    return this.lastStatus;
  }

  async canRunOperation(operation: TimeGatedOperation): Promise<{
    allowed: boolean;
    status: TrustedTimeGateStatus;
  }> {
    const status = await this.evaluate();
    if (operation === "local_console_recovery") {
      return { allowed: true, status };
    }
    return { allowed: status.trusted, status };
  }

  async assertOperationAllowed(operation: TimeGatedOperation): Promise<TrustedTimeGateStatus> {
    const { allowed, status } = await this.canRunOperation(operation);
    if (!allowed) {
      throw new TrustedTimeError("clock_untrusted", operation, status);
    }
    return status;
  }
}
