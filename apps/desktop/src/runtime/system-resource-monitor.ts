import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import path from "node:path";
import { getPlatformKind } from "@mnevie/connector-kit/platform";

export type MemoryPressureLevel = "nominal" | "moderate" | "critical";

export interface SystemResourceSample {
  onBattery: boolean;
  cpuLoadRatio: number;
  memoryPressure: MemoryPressureLevel;
  freeDiskBytes: number;
  sampledAtIso: string;
}

export interface SystemResourceThresholds {
  minCaptureDiskBytes: number;
  moderateCpuLoadRatio: number;
  criticalCpuLoadRatio: number;
  moderateFreeMemRatio: number;
  criticalFreeMemRatio: number;
}

export const DEFAULT_SYSTEM_RESOURCE_THRESHOLDS: SystemResourceThresholds = {
  minCaptureDiskBytes: 1_073_741_824, // 1 GiB
  moderateCpuLoadRatio: 0.75,
  criticalCpuLoadRatio: 0.95,
  moderateFreeMemRatio: 0.15,
  criticalFreeMemRatio: 0.07,
};

export type SystemResourceWarningCode =
  | "low_disk_space"
  | "critical_system_pressure"
  | "battery_or_moderate_throttle";

export interface SystemResourceScheduleDecision {
  sample: SystemResourceSample;
  lowDiskSpace: boolean;
  forcedPauseMode: "paused_all" | null;
  allowCapture: boolean;
  allowLiveLane: boolean;
  allowBackfillLane: boolean;
  backfillDelayMultiplier: number;
  maxBackfillConcurrency: number;
  schedulerThrottled: boolean;
  warningCode: SystemResourceWarningCode | null;
  warningMessage: string | null;
}

export type SystemResourceProbe = (context: {
  onBattery: boolean;
  vaultDir?: string;
  thresholds: SystemResourceThresholds;
}) => Partial<SystemResourceSample>;

export function probeFreeDiskBytes(targetDir: string | undefined): number {
  const dir = targetDir?.trim() || process.cwd();
  let probePath = path.resolve(dir);
  while (!fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) {
      break;
    }
    probePath = parent;
  }

  try {
    if (typeof fs.statfsSync === "function") {
      const stats = fs.statfsSync(probePath);
      const avail = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(avail) && avail >= 0) {
        return avail;
      }
    }
  } catch {
    // Fall back to healthy default when statfs is unavailable in constrained environments.
  }
  return Number.MAX_SAFE_INTEGER;
}

export function deriveMemoryPressure(
  freeMemBytes: number,
  totalMemBytes: number,
  thresholds: SystemResourceThresholds = DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
): MemoryPressureLevel {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) {
    return "nominal";
  }
  const ratio = Math.max(0, Math.min(1, freeMemBytes / totalMemBytes));
  if (ratio <= thresholds.criticalFreeMemRatio) {
    return "critical";
  }
  if (ratio <= thresholds.moderateFreeMemRatio) {
    return "moderate";
  }
  return "nominal";
}

/**
 * Parses macOS `kern.memorystatus_vm_pressure_level` sysctl output (`1` = normal,
 * `2` = warn/moderate, `4` = critical).
 */
export function parseMacOsVmPressureLevel(
  raw: string | null | undefined,
): MemoryPressureLevel | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const level = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(level)) {
    return null;
  }
  if (level === 1) {
    return "nominal";
  }
  if (level === 2) {
    return "moderate";
  }
  if (level >= 4) {
    return "critical";
  }
  return null;
}

/**
 * Queries macOS kernel VM pressure level. Returns `null` on non-darwin platforms
 * or if `sysctl` fails.
 */
export function probeMacOsMemoryPressure(): MemoryPressureLevel | null {
  if (getPlatformKind() !== "macos") {
    return null;
  }
  try {
    const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseMacOsVmPressureLevel(out);
  } catch {
    return null;
  }
}

/**
 * Probes platform memory pressure. On macOS, uses kernel VM pressure level
 * (never raw `os.freemem()` which excludes reclaimable inactive/purgeable pages
 * and causes false-critical pauses).
 */
export function probePlatformMemoryPressure(
  thresholds: SystemResourceThresholds = DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
): MemoryPressureLevel {
  if (getPlatformKind() === "macos") {
    return probeMacOsMemoryPressure() ?? "nominal";
  }
  return deriveMemoryPressure(freemem(), totalmem(), thresholds);
}

export function evaluateSystemResourceSchedule(
  sample: SystemResourceSample,
  thresholds: SystemResourceThresholds = DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
): SystemResourceScheduleDecision {
  const lowDiskSpace = sample.freeDiskBytes < thresholds.minCaptureDiskBytes;
  if (lowDiskSpace) {
    return {
      sample,
      lowDiskSpace: true,
      forcedPauseMode: "paused_all",
      allowCapture: false,
      allowLiveLane: false,
      allowBackfillLane: false,
      backfillDelayMultiplier: Number.POSITIVE_INFINITY,
      maxBackfillConcurrency: 0,
      schedulerThrottled: true,
      warningCode: "low_disk_space",
      warningMessage:
        "Disk space is critically low. Capture paused safely at last durable commit without deleting queued evidence.",
    };
  }

  const criticalPressure =
    sample.memoryPressure === "critical" ||
    sample.cpuLoadRatio >= thresholds.criticalCpuLoadRatio;

  if (criticalPressure) {
    return {
      sample,
      lowDiskSpace: false,
      forcedPauseMode: null,
      allowCapture: true,
      allowLiveLane: false,
      allowBackfillLane: false,
      backfillDelayMultiplier: Number.POSITIVE_INFINITY,
      maxBackfillConcurrency: 0,
      schedulerThrottled: true,
      warningCode: "critical_system_pressure",
      warningMessage:
        "System CPU or memory pressure is critical. Cognitive extraction paused while raw capture continues.",
    };
  }

  const moderateOrBattery =
    sample.onBattery ||
    sample.memoryPressure === "moderate" ||
    sample.cpuLoadRatio >= thresholds.moderateCpuLoadRatio;

  if (moderateOrBattery) {
    return {
      sample,
      lowDiskSpace: false,
      forcedPauseMode: null,
      allowCapture: true,
      allowLiveLane: true,
      allowBackfillLane: false,
      backfillDelayMultiplier: 5,
      maxBackfillConcurrency: 0,
      schedulerThrottled: true,
      warningCode: "battery_or_moderate_throttle",
      warningMessage: sample.onBattery
        ? "On battery power: historical backfill is paused while live message processing continues."
        : "Moderate system load: historical backfill is throttled while live message processing continues.",
    };
  }

  return {
    sample,
    lowDiskSpace: false,
    forcedPauseMode: null,
    allowCapture: true,
    allowLiveLane: true,
    allowBackfillLane: true,
    backfillDelayMultiplier: 1,
    maxBackfillConcurrency: 1,
    schedulerThrottled: false,
    warningCode: null,
    warningMessage: null,
  };
}

export interface SystemResourceMonitorOptions {
  vaultDir?: string;
  thresholds?: Partial<SystemResourceThresholds>;
  probe?: SystemResourceProbe;
  pollIntervalMs?: number;
  initialOnBattery?: boolean;
  now?: () => number;
}

export class SystemResourceMonitor {
  private readonly thresholds: SystemResourceThresholds;
  private readonly probe: SystemResourceProbe;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<(decision: SystemResourceScheduleDecision) => void>();

  private vaultDir?: string;
  private onBattery: boolean;
  private manualOverride: Partial<SystemResourceSample> | null = null;
  private lastDecision: SystemResourceScheduleDecision;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SystemResourceMonitorOptions = {}) {
    this.vaultDir = options.vaultDir;
    this.thresholds = {
      ...DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
      ...(options.thresholds ?? {}),
    };
    this.now = options.now ?? (() => Date.now());
    this.onBattery = Boolean(options.initialOnBattery);
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.probe =
      options.probe ??
      (({ onBattery, vaultDir, thresholds }) => {
        const cpuCount = Math.max(1, cpus().length);
        const load1m = loadavg()[0] ?? 0;
        const cpuLoadRatio = Math.max(0, load1m / cpuCount);
        const memoryPressure = probePlatformMemoryPressure(thresholds);
        const freeDiskBytes = probeFreeDiskBytes(vaultDir);
        return {
          onBattery,
          cpuLoadRatio,
          memoryPressure,
          freeDiskBytes,
          sampledAtIso: new Date(this.now()).toISOString(),
        };
      });

    this.lastDecision = this.computeDecision();
  }

  private computeDecision(): SystemResourceScheduleDecision {
    const probed = this.probe({
      onBattery: this.onBattery,
      vaultDir: this.vaultDir,
      thresholds: this.thresholds,
    });
    const sample: SystemResourceSample = {
      onBattery: this.manualOverride?.onBattery ?? probed.onBattery ?? this.onBattery,
      cpuLoadRatio: this.manualOverride?.cpuLoadRatio ?? probed.cpuLoadRatio ?? 0,
      memoryPressure: this.manualOverride?.memoryPressure ?? probed.memoryPressure ?? "nominal",
      freeDiskBytes:
        this.manualOverride?.freeDiskBytes ??
        probed.freeDiskBytes ??
        Number.MAX_SAFE_INTEGER,
      sampledAtIso:
        this.manualOverride?.sampledAtIso ??
        probed.sampledAtIso ??
        new Date(this.now()).toISOString(),
    };
    return evaluateSystemResourceSchedule(sample, this.thresholds);
  }

  getDecision(): SystemResourceScheduleDecision {
    return this.lastDecision;
  }

  onDecisionChanged(
    listener: (decision: SystemResourceScheduleDecision) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitIfChanged(next: SystemResourceScheduleDecision, forceEmit = false): void {
    const prev = this.lastDecision;
    const changed =
      forceEmit ||
      prev.lowDiskSpace !== next.lowDiskSpace ||
      prev.forcedPauseMode !== next.forcedPauseMode ||
      prev.allowCapture !== next.allowCapture ||
      prev.allowLiveLane !== next.allowLiveLane ||
      prev.allowBackfillLane !== next.allowBackfillLane ||
      prev.schedulerThrottled !== next.schedulerThrottled ||
      prev.warningCode !== next.warningCode ||
      prev.sample.onBattery !== next.sample.onBattery ||
      prev.sample.memoryPressure !== next.sample.memoryPressure ||
      prev.sample.freeDiskBytes !== next.sample.freeDiskBytes;

    this.lastDecision = next;
    if (changed) {
      for (const listener of Array.from(this.listeners)) {
        listener(next);
      }
    }
  }

  setVaultDir(vaultDir: string | undefined): SystemResourceScheduleDecision {
    this.vaultDir = vaultDir;
    return this.sampleNow(true);
  }

  setOnBattery(onBattery: boolean): SystemResourceScheduleDecision {
    this.onBattery = onBattery;
    if (this.manualOverride) {
      this.manualOverride = { ...this.manualOverride, onBattery };
    }
    return this.sampleNow();
  }

  applySampleOverride(partial: Partial<SystemResourceSample> | null): SystemResourceScheduleDecision {
    if (partial === null) {
      this.manualOverride = null;
    } else {
      this.manualOverride = {
        ...(this.manualOverride ?? {}),
        ...partial,
        sampledAtIso: partial.sampledAtIso ?? new Date(this.now()).toISOString(),
      };
      if (partial.onBattery !== undefined) {
        this.onBattery = partial.onBattery;
      }
    }
    return this.sampleNow(true);
  }

  sampleNow(forceEmit = false): SystemResourceScheduleDecision {
    const next = this.computeDecision();
    this.emitIfChanged(next, forceEmit);
    return next;
  }

  start(): void {
    if (this.pollTimer || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.sampleNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
