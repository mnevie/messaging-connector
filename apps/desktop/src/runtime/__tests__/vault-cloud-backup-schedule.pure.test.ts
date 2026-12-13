import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VaultCloudBackupManager } from "../vault-backup-manager-cloud.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("VaultCloudBackupManager persistent schedule (pure TS)", () => {
  it("persists schedule state to disk, runs scheduled ticks, retries on failure, and catches up when overdue after restart", async () => {
    const dir = makeTempDir("mnevie-cloud-sched-pure-");
    const statePath = path.join(dir, "cloud-backup-schedule.json");

    let ticks = 0;
    let shouldFail = true;
    let stateChanges = 0;

    const mgr1 = new VaultCloudBackupManager({
      onScheduleStateChanged: () => {
        stateChanges += 1;
      },
    });

    try {
      const configured = mgr1.configureSchedule({
        enabled: true,
        intervalMs: 120,
        scheduleStatePath: statePath,
        onScheduledTick: async () => {
          ticks += 1;
          if (shouldFail) {
            throw new Error("Simulated transient offline failure");
          }
        },
      });
      expect(configured.enabled).toBe(true);
      expect(fs.existsSync(statePath)).toBe(true);

      // Wait for initial failing tick
      const deadline1 = Date.now() + 2_000;
      while (ticks < 1 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(ticks).toBeGreaterThanOrEqual(1);
      expect(mgr1.getScheduleState().lastError).toContain("Simulated transient offline failure");
      expect(stateChanges).toBeGreaterThanOrEqual(1);

      // Recover and trigger due retry
      shouldFail = false;
      const triggered = await mgr1.triggerIfDue();
      expect(triggered).toBe(true);
      expect(mgr1.getScheduleState().lastError).toBeNull();
      expect(mgr1.getScheduleState().lastScheduledRunAt).not.toBeNull();

      // Record manual backup success advances nextScheduledRunAt
      const beforeManual = mgr1.getScheduleState().nextScheduledRunAt;
      await new Promise((r) => setTimeout(r, 20));
      mgr1.recordManualBackupSuccess();
      expect(mgr1.getScheduleState().nextScheduledRunAt).not.toBe(beforeManual);
    } finally {
      mgr1.dispose();
    }

    // Rewrite nextScheduledRunAt into the past to simulate laptop sleep/restart
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
    raw["nextScheduledRunAt"] = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2), "utf8");

    let catchUpTicks = 0;
    const mgr2 = new VaultCloudBackupManager();
    try {
      const restored = mgr2.loadPersistedSchedule({
        scheduleStatePath: statePath,
        startupCatchUpDelayMs: 100,
        onScheduledTick: async () => {
          catchUpTicks += 1;
        },
      });
      expect(restored.enabled).toBe(true);

      const deadline2 = Date.now() + 2_000;
      while (catchUpTicks < 1 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(catchUpTicks).toBeGreaterThanOrEqual(1);

      mgr2.resetScheduleState(statePath);
      expect(mgr2.getScheduleState().enabled).toBe(false);
      expect(fs.existsSync(statePath)).toBe(false);
    } finally {
      mgr2.dispose();
    }
  });
});
