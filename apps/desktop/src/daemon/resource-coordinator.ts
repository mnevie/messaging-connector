import { totalmem } from "node:os";
import {
  DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
  SystemResourceMonitor,
  type SystemResourceScheduleDecision,
} from "../runtime/system-resource-monitor.js";

export const HIGH_RAM_BACKFILL_THRESHOLD_BYTES = 16 * 1024 * 1024 * 1024; // 16 GiB
export const DEFAULT_COLD_START_STAGGER_MS = 1_500;
export const DEFAULT_RESTART_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RESTARTS_PER_WINDOW = 4;
export const DEFAULT_RESTART_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_RESTART_MAX_BACKOFF_MS = 30_000;

export type WorkLane = "live" | "backfill";
export type ManagedWorkerKind = "brain" | "connector";

export interface DiskUsageSnapshot {
  freeDiskBytes: number;
  vaultBytes: number;
  walBytes: number;
  attachmentsBytes: number;
  sampledAtMs?: number;
}

export interface DiskBudgetEvaluation {
  freeDiskBytes: number;
  totalUsedBytes: number;
  captureFenced: boolean;
  advanceCursorsAllowed: boolean;
  growthBytesPerHour: number | null;
  estimatedHoursUntilFence: number | null;
  warningCode: "low_disk_space" | "disk_growth_warning" | null;
}

export interface QueuedProfileWorkItem<T = unknown> {
  profileId: string;
  lane: WorkLane;
  payload: T;
  enqueuedAtMs: number;
}

export interface WorkerRestartDecision {
  profileId: string;
  workerKind: ManagedWorkerKind;
  shouldRestart: boolean;
  quarantined: boolean;
  delayMs: number;
  crashesInWindow: number;
  maxRestartsInWindow: number;
}

export interface ProfileQuarantineNotice {
  profileId: string;
  workerKind: ManagedWorkerKind;
  crashesInWindow: number;
  quarantinedAtIso: string;
  reason: string;
}

export interface HouseholdResourceCoordinatorOptions {
  monitor?: SystemResourceMonitor;
  totalMemoryBytes?: number;
  highRamBackfillOptIn?: boolean;
  minCaptureDiskBytes?: number;
  coldStartStaggerMs?: number;
  maxConcurrentColdStarts?: number;
  restartWindowMs?: number;
  maxRestartsPerWindow?: number;
  restartBaseBackoffMs?: number;
  restartMaxBackoffMs?: number;
  random?: () => number;
  now?: () => number;
  onProfileQuarantined?: (notice: ProfileQuarantineNotice) => void;
}

/**
 * Coordinates system resources across up to 10 household profiles (ADR 008 Phase 2):
 * - Staggered cold starts & index hydration
 * - Fair round-robin live/backfill queues across profiles
 * - Concurrency cap: max 1 concurrent historical backfill (2 on >= 16 GiB RAM when opted in)
 * - Disk usage / WAL / attachment growth forecasting & < 1 GiB capture fencing without cursor advance
 * - Bounded per-worker restart budgets with jitter & isolated profile quarantine
 */
export class HouseholdResourceCoordinator {
  readonly monitor: SystemResourceMonitor;

  private readonly totalMemoryBytes: number;
  private highRamBackfillOptIn: boolean;
  private readonly minCaptureDiskBytes: number;
  private readonly coldStartStaggerMs: number;
  private readonly maxConcurrentColdStarts: number;
  private readonly restartWindowMs: number;
  private readonly maxRestartsPerWindow: number;
  private readonly restartBaseBackoffMs: number;
  private readonly restartMaxBackoffMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly onProfileQuarantined?: (notice: ProfileQuarantineNotice) => void;

  private readonly activeBackfills = new Set<string>();
  private readonly activeColdStarts = new Set<string>();
  private nextColdStartSlotAtMs = 0;

  private readonly queues: Record<WorkLane, Map<string, QueuedProfileWorkItem[]>> = {
    live: new Map(),
    backfill: new Map(),
  };
  private readonly roundRobinOrder: Record<WorkLane, string[]> = {
    live: [],
    backfill: [],
  };
  private readonly roundRobinCursor: Record<WorkLane, number> = {
    live: 0,
    backfill: 0,
  };

  private readonly diskHistory: Array<{ sampledAtMs: number; usedBytes: number }> = [];
  private lastDiskEvaluation: DiskBudgetEvaluation | null = null;

  private readonly restartHistory = new Map<string, number[]>();
  private readonly quarantinedProfiles = new Map<string, ProfileQuarantineNotice>();

  constructor(options: HouseholdResourceCoordinatorOptions = {}) {
    this.monitor = options.monitor ?? new SystemResourceMonitor({ now: options.now });
    this.totalMemoryBytes = options.totalMemoryBytes ?? totalmem();
    this.highRamBackfillOptIn = Boolean(options.highRamBackfillOptIn);
    this.minCaptureDiskBytes =
      options.minCaptureDiskBytes ?? DEFAULT_SYSTEM_RESOURCE_THRESHOLDS.minCaptureDiskBytes;
    this.coldStartStaggerMs = Math.max(0, options.coldStartStaggerMs ?? DEFAULT_COLD_START_STAGGER_MS);
    this.maxConcurrentColdStarts = Math.max(1, options.maxConcurrentColdStarts ?? 2);
    this.restartWindowMs = Math.max(1_000, options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS);
    this.maxRestartsPerWindow = Math.max(
      1,
      options.maxRestartsPerWindow ?? DEFAULT_MAX_RESTARTS_PER_WINDOW,
    );
    this.restartBaseBackoffMs = Math.max(
      10,
      options.restartBaseBackoffMs ?? DEFAULT_RESTART_BASE_BACKOFF_MS,
    );
    this.restartMaxBackoffMs = Math.max(
      this.restartBaseBackoffMs,
      options.restartMaxBackoffMs ?? DEFAULT_RESTART_MAX_BACKOFF_MS,
    );
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.onProfileQuarantined = options.onProfileQuarantined;
  }

  getResourceDecision(): SystemResourceScheduleDecision {
    return this.monitor.getDecision();
  }

  setHighRamBackfillOptIn(enabled: boolean): void {
    this.highRamBackfillOptIn = enabled;
  }

  getMaxConcurrentBackfills(): number {
    const decision = this.monitor.getDecision();
    if (!decision.allowBackfillLane || decision.lowDiskSpace) {
      return 0;
    }
    if (this.highRamBackfillOptIn && this.totalMemoryBytes >= HIGH_RAM_BACKFILL_THRESHOLD_BYTES) {
      return 2;
    }
    return 1;
  }

  // --------------------------------------------------------------------------
  // Staggered Cold Starts & Index Hydration
  // --------------------------------------------------------------------------

  reserveColdStartDelay(profileId: string): { delayMs: number; slotAtMs: number } {
    const nowMs = this.now();
    const baseAt = Math.max(nowMs, this.nextColdStartSlotAtMs);
    const activeFactor =
      this.activeColdStarts.size >= this.maxConcurrentColdStarts ? this.coldStartStaggerMs : 0;
    const slotAtMs = baseAt + activeFactor;
    this.nextColdStartSlotAtMs = slotAtMs + this.coldStartStaggerMs;
    this.activeColdStarts.add(profileId);
    return {
      delayMs: Math.max(0, slotAtMs - nowMs),
      slotAtMs,
    };
  }

  completeColdStart(profileId: string): void {
    this.activeColdStarts.delete(profileId);
  }

  // --------------------------------------------------------------------------
  // Historical Backfill Concurrency Cap
  // --------------------------------------------------------------------------

  tryAcquireBackfillSlot(profileId: string): boolean {
    if (this.isQuarantined(profileId)) {
      return false;
    }
    if (this.activeBackfills.has(profileId)) {
      return true;
    }
    const maxSlots = this.getMaxConcurrentBackfills();
    if (this.activeBackfills.size >= maxSlots) {
      return false;
    }
    this.activeBackfills.add(profileId);
    return true;
  }

  releaseBackfillSlot(profileId: string): void {
    this.activeBackfills.delete(profileId);
  }

  getActiveBackfillProfiles(): string[] {
    return Array.from(this.activeBackfills);
  }

  // --------------------------------------------------------------------------
  // Fair Round-Robin Per-Profile Queues
  // --------------------------------------------------------------------------

  enqueueWork<T>(profileId: string, lane: WorkLane, payload: T): void {
    const laneMap = this.queues[lane];
    let queue = laneMap.get(profileId);
    if (!queue) {
      queue = [];
      laneMap.set(profileId, queue);
      if (!this.roundRobinOrder[lane].includes(profileId)) {
        this.roundRobinOrder[lane].push(profileId);
      }
    }
    queue.push({
      profileId,
      lane,
      payload,
      enqueuedAtMs: this.now(),
    });
  }

  dequeueNextWork<T = unknown>(lane: WorkLane): QueuedProfileWorkItem<T> | null {
    const decision = this.monitor.getDecision();
    if (lane === "live" && !decision.allowLiveLane) {
      return null;
    }
    if (lane === "backfill" && this.getMaxConcurrentBackfills() <= 0) {
      return null;
    }

    const order = this.roundRobinOrder[lane];
    const laneMap = this.queues[lane];
    if (order.length === 0) {
      return null;
    }

    const totalProfiles = order.length;
    for (let i = 0; i < totalProfiles; i += 1) {
      const idx = (this.roundRobinCursor[lane] + i) % totalProfiles;
      const profileId = order[idx]!;
      if (this.isQuarantined(profileId)) {
        continue;
      }
      const queue = laneMap.get(profileId);
      if (queue && queue.length > 0) {
        const item = queue.shift() as QueuedProfileWorkItem<T>;
        this.roundRobinCursor[lane] = (idx + 1) % totalProfiles;
        if (queue.length === 0) {
          laneMap.delete(profileId);
          order.splice(idx, 1);
          if (order.length === 0) {
            this.roundRobinCursor[lane] = 0;
          } else if (idx < this.roundRobinCursor[lane]) {
            this.roundRobinCursor[lane] = (this.roundRobinCursor[lane] - 1) % order.length;
          } else {
            this.roundRobinCursor[lane] = this.roundRobinCursor[lane] % order.length;
          }
        }
        return item;
      }
    }

    return null;
  }

  clearProfileWork(profileId: string): void {
    for (const lane of ["live", "backfill"] as const) {
      this.queues[lane].delete(profileId);
      const idx = this.roundRobinOrder[lane].indexOf(profileId);
      if (idx !== -1) {
        this.roundRobinOrder[lane].splice(idx, 1);
      }
      if (this.roundRobinOrder[lane].length === 0) {
        this.roundRobinCursor[lane] = 0;
      } else {
        this.roundRobinCursor[lane] = this.roundRobinCursor[lane] % this.roundRobinOrder[lane].length;
      }
    }
    this.activeBackfills.delete(profileId);
    this.activeColdStarts.delete(profileId);
  }

  // --------------------------------------------------------------------------
  // Disk / WAL / Attachment Forecasting & < 1 GiB Capture Fencing
  // --------------------------------------------------------------------------

  evaluateDiskBudget(snapshot: DiskUsageSnapshot): DiskBudgetEvaluation {
    const sampledAtMs = snapshot.sampledAtMs ?? this.now();
    const totalUsedBytes =
      Math.max(0, snapshot.vaultBytes) +
      Math.max(0, snapshot.walBytes) +
      Math.max(0, snapshot.attachmentsBytes);

    this.diskHistory.push({ sampledAtMs, usedBytes: totalUsedBytes });
    if (this.diskHistory.length > 24) {
      this.diskHistory.shift();
    }

    let growthBytesPerHour: number | null = null;
    if (this.diskHistory.length >= 2) {
      const oldest = this.diskHistory[0]!;
      const newest = this.diskHistory[this.diskHistory.length - 1]!;
      const deltaMs = newest.sampledAtMs - oldest.sampledAtMs;
      const deltaBytes = newest.usedBytes - oldest.usedBytes;
      if (deltaMs > 0 && deltaBytes > 0) {
        growthBytesPerHour = (deltaBytes / deltaMs) * 3_600_000;
      } else if (deltaMs > 0) {
        growthBytesPerHour = 0;
      }
    }

    const captureFenced = snapshot.freeDiskBytes < this.minCaptureDiskBytes;
    const headroomBytes = Math.max(0, snapshot.freeDiskBytes - this.minCaptureDiskBytes);
    const estimatedHoursUntilFence =
      captureFenced
        ? 0
        : growthBytesPerHour !== null && growthBytesPerHour > 0
          ? headroomBytes / growthBytesPerHour
          : null;

    const warningCode = captureFenced
      ? "low_disk_space"
      : estimatedHoursUntilFence !== null && estimatedHoursUntilFence <= 24
        ? "disk_growth_warning"
        : null;

    const evaluation: DiskBudgetEvaluation = {
      freeDiskBytes: snapshot.freeDiskBytes,
      totalUsedBytes,
      captureFenced,
      // Critical invariant: when disk is fenced (< 1 GiB), capture pauses WITHOUT advancing cursors!
      advanceCursorsAllowed: !captureFenced,
      growthBytesPerHour,
      estimatedHoursUntilFence,
      warningCode,
    };

    this.lastDiskEvaluation = evaluation;
    if (captureFenced) {
      this.monitor.applySampleOverride({
        freeDiskBytes: snapshot.freeDiskBytes,
        sampledAtIso: new Date(sampledAtMs).toISOString(),
      });
    }
    return evaluation;
  }

  getLastDiskEvaluation(): DiskBudgetEvaluation | null {
    return this.lastDiskEvaluation;
  }

  // --------------------------------------------------------------------------
  // Bounded Per-Worker Restart Budgets with Jitter & Isolated Quarantine
  // --------------------------------------------------------------------------

  recordWorkerCrash(profileId: string, workerKind: ManagedWorkerKind): WorkerRestartDecision {
    const nowMs = this.now();
    const key = `${profileId}:${workerKind}`;
    const cutoff = nowMs - this.restartWindowMs;
    const history = (this.restartHistory.get(key) ?? []).filter((ts) => ts >= cutoff);
    history.push(nowMs);
    this.restartHistory.set(key, history);

    const crashesInWindow = history.length;
    if (crashesInWindow > this.maxRestartsPerWindow) {
      const notice: ProfileQuarantineNotice = {
        profileId,
        workerKind,
        crashesInWindow,
        quarantinedAtIso: new Date(nowMs).toISOString(),
        reason: `Worker "${workerKind}" exceeded restart budget (${crashesInWindow}/${this.maxRestartsPerWindow} within ${Math.round(this.restartWindowMs / 1000)}s).`,
      };
      this.quarantinedProfiles.set(profileId, notice);
      this.activeBackfills.delete(profileId);
      this.onProfileQuarantined?.(notice);
      return {
        profileId,
        workerKind,
        shouldRestart: false,
        quarantined: true,
        delayMs: 0,
        crashesInWindow,
        maxRestartsInWindow: this.maxRestartsPerWindow,
      };
    }

    const expBackoff = Math.min(
      this.restartMaxBackoffMs,
      this.restartBaseBackoffMs * Math.pow(2, crashesInWindow - 1),
    );
    // Symmetric jitter in [0.75, 1.25] of exponential backoff, capped at restartMaxBackoffMs.
    const jitterFactor = 0.75 + Math.max(0, Math.min(1, this.random())) * 0.5;
    const delayMs = Math.min(this.restartMaxBackoffMs, Math.round(expBackoff * jitterFactor));

    return {
      profileId,
      workerKind,
      shouldRestart: true,
      quarantined: false,
      delayMs,
      crashesInWindow,
      maxRestartsInWindow: this.maxRestartsPerWindow,
    };
  }

  isQuarantined(profileId: string): boolean {
    return this.quarantinedProfiles.has(profileId);
  }

  getQuarantineNotice(profileId: string): ProfileQuarantineNotice | null {
    return this.quarantinedProfiles.get(profileId) ?? null;
  }

  clearQuarantine(profileId: string): void {
    this.quarantinedProfiles.delete(profileId);
    this.restartHistory.delete(`${profileId}:brain`);
    this.restartHistory.delete(`${profileId}:connector`);
  }
}
