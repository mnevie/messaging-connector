import { getPlatformKind } from "@mnevie/connector-kit/platform";
import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import { describe, expect, it } from "vitest";
import {
  createNodeMessageChannelPair,
  isVaultCapturePortResponse,
  type ParentPortLike,
} from "../brain-ipc-protocol.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import {
  DEFAULT_SYSTEM_RESOURCE_THRESHOLDS,
  SystemResourceMonitor,
  evaluateSystemResourceSchedule,
  parseMacOsVmPressureLevel,
  probePlatformMemoryPressure,
} from "../system-resource-monitor.js";

function createInMemoryBrainWorkerPair(deps: Parameters<typeof createBrainWorkerController>[1] = {}) {
  const hostMsgs = new Set<(m: unknown) => void>();
  const hostExits = new Set<(c: number) => void>();
  const workerMsgs = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();

  const workerPort: ParentPortLike = {
    postMessage(msg) {
      queueMicrotask(() => {
        for (const fn of hostMsgs) fn(msg);
      });
    },
    on(_ev, fn) {
      workerMsgs.add(fn);
    },
    off(_ev, fn) {
      workerMsgs.delete(fn);
    },
  };

  const controller = createBrainWorkerController(workerPort, deps);
  const host = new BrainWorkerHost({
    transport: {
      pid: 12345,
      postMessage(msg, ports) {
        const clonedPorts = ports ? [...ports] : undefined;
        queueMicrotask(() => {
          for (const fn of workerMsgs) fn({ data: msg, ports: clonedPorts });
        });
      },
      onMessage(fn) {
        hostMsgs.add(fn);
        return () => hostMsgs.delete(fn);
      },
      onExit(fn) {
        hostExits.add(fn);
        return () => hostExits.delete(fn);
      },
      kill() {
        controller.dispose();
        for (const fn of hostExits) fn(0);
        return true;
      },
    },
  });

  return { host, controller };
}

describe("SystemResourceMonitor & Low-Disk Non-Destructive Capture Pause (pure-TS)", () => {
  it("throttles backfill on battery/moderate load and pauses extraction on critical pressure", () => {
    const nominal = evaluateSystemResourceSchedule({
      onBattery: false,
      cpuLoadRatio: 0.25,
      memoryPressure: "nominal",
      freeDiskBytes: 10 * 1024 ** 3,
      sampledAtIso: "2026-12-09T00:00:00.000Z",
    });
    expect(nominal.lowDiskSpace).toBe(false);
    expect(nominal.allowCapture).toBe(true);
    expect(nominal.allowLiveLane).toBe(true);
    expect(nominal.allowBackfillLane).toBe(true);
    expect(nominal.backfillDelayMultiplier).toBe(1);
    expect(nominal.schedulerThrottled).toBe(false);

    const onBattery = evaluateSystemResourceSchedule({
      onBattery: true,
      cpuLoadRatio: 0.2,
      memoryPressure: "nominal",
      freeDiskBytes: 10 * 1024 ** 3,
      sampledAtIso: "2026-12-09T00:00:00.000Z",
    });
    expect(onBattery.allowCapture).toBe(true);
    expect(onBattery.allowLiveLane).toBe(true);
    expect(onBattery.allowBackfillLane).toBe(false);
    expect(onBattery.backfillDelayMultiplier).toBe(5);
    expect(onBattery.schedulerThrottled).toBe(true);
    expect(onBattery.warningCode).toBe("battery_or_moderate_throttle");

    const critical = evaluateSystemResourceSchedule({
      onBattery: false,
      cpuLoadRatio: 0.98,
      memoryPressure: "critical",
      freeDiskBytes: 10 * 1024 ** 3,
      sampledAtIso: "2026-12-09T00:00:00.000Z",
    });
    expect(critical.allowCapture).toBe(true);
    expect(critical.allowLiveLane).toBe(false);
    expect(critical.allowBackfillLane).toBe(false);
    expect(critical.schedulerThrottled).toBe(true);
    expect(critical.warningCode).toBe("critical_system_pressure");
  });

  it("emits non-destructive paused_all warning on low disk space and recovers cleanly", () => {
    let fakeDiskBytes = 5 * 1024 ** 3;
    const decisions: Array<{ lowDiskSpace: boolean; forcedPauseMode: string | null }> = [];
    const monitor = new SystemResourceMonitor({
      pollIntervalMs: 0,
      probe: ({ onBattery }) => ({
        onBattery,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: fakeDiskBytes,
      }),
    });
    monitor.onDecisionChanged((d) => {
      decisions.push({ lowDiskSpace: d.lowDiskSpace, forcedPauseMode: d.forcedPauseMode });
    });

    expect(monitor.getDecision().allowCapture).toBe(true);

    fakeDiskBytes = DEFAULT_SYSTEM_RESOURCE_THRESHOLDS.minCaptureDiskBytes - 1024;
    const low = monitor.sampleNow();
    expect(low.lowDiskSpace).toBe(true);
    expect(low.forcedPauseMode).toBe("paused_all");
    expect(low.allowCapture).toBe(false);
    expect(low.warningCode).toBe("low_disk_space");
    expect(low.warningMessage).toContain("without deleting queued evidence");

    fakeDiskBytes = 4 * 1024 ** 3;
    const recovered = monitor.sampleNow();
    expect(recovered.lowDiskSpace).toBe(false);
    expect(recovered.forcedPauseMode).toBeNull();
    expect(recovered.allowCapture).toBe(true);
    expect(decisions).toEqual([
      { lowDiskSpace: true, forcedPauseMode: "paused_all" },
      { lowDiskSpace: false, forcedPauseMode: null },
    ]);
  });

  it("pauses Vault capture on low disk without deleting committed evidence and preserves user pauseMode on recovery", async () => {
    let fakeDiskBytes = 10 * 1024 ** 3;
    const { host } = createInMemoryBrainWorkerPair({
      resourceProbe: ({ onBattery }) => ({
        onBattery,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: fakeDiskBytes,
      }),
    });
    const ch = createNodeMessageChannelPair();

    try {
      await host.waitUntilReady();
      await host.init({ deviceId: "mac-disk-test" });
      await host.attachVaultCapturePort(ch.rawPort1);

      const sendCapture = (sourceEventId: string) =>
        new Promise<{ ok: boolean; errorCode?: string; committedEvidenceIds: string[] }>(
          (resolve, reject) => {
            const reqId = `req-${sourceEventId}`;
            const unsub = ch.port2.onMessage((raw) => {
              if (!isVaultCapturePortResponse(raw) || raw.requestId !== reqId) return;
              unsub();
              if (raw.error) reject(new Error(raw.error.message));
              else resolve(raw.response!);
            });
            ch.port2.postMessage({
              channel: VAULT_CAPTURE_IPC_CHANNEL,
              type: "vault_capture_request",
              requestId: reqId,
              payload: {
                requestId: reqId,
                connectorId: "local-brain",
                sourceAccountId: "local-default",
                channelId: "whatsapp",
                cursorCheckpoint: `seq:${sourceEventId}`,
                events: [
                  {
                    sourceEventId,
                    kind: "message.created",
                    occurredAt: "2026-12-09T00:00:00.000Z",
                    mode: "live",
                    conversation: { externalId: "c1", type: "direct" },
                    direction: "inbound",
                    sender: {
                      externalId: "+15550000111",
                      displayName: "Alice",
                      isSelf: false,
                      identifiers: [{ type: "phone_e164", value: "+15550000111" }],
                    },
                    message: {
                      transport: "whatsapp",
                      contentType: "text",
                      text: `Message ${sourceEventId}`,
                    },
                  },
                ],
              },
            });
          },
        );

      // 1. Capture succeeds normally
      const first = await sendCapture("evt-1");
      expect(first.ok).toBe(true);
      expect(first.committedEvidenceIds).toHaveLength(1);

      // User also sets paused_processing before disk fills
      await host.setPauseMode("paused_processing");

      // 2. Disk drops below minimum -> capture rejects with disk_low and preserves existing evidence
      fakeDiskBytes = 100_000;
      const lowStats = await host.updateSystemResources({ freeDiskBytes: fakeDiskBytes });
      expect(lowStats.lowDiskSpace).toBe(true);
      expect(lowStats.effectiveQueueMode).toBe("paused_all");
      expect(lowStats.committedEvidenceCount).toBe(1);

      const rejected = await sendCapture("evt-2");
      expect(rejected.ok).toBe(false);
      expect(rejected.errorCode).toBe("disk_low");
      expect((await host.getVaultStats()).committedEvidenceCount).toBe(1);

      // 3. Disk recovers -> capture resumes, user's paused_processing mode remains intact!
      fakeDiskBytes = 8 * 1024 ** 3;
      const recoveredStats = await host.updateSystemResources(null);
      expect(recoveredStats.lowDiskSpace).toBe(false);
      expect(recoveredStats.pauseMode).toBe("paused_processing");
      expect(recoveredStats.effectiveQueueMode).toBe("paused_processing");

      const second = await sendCapture("evt-3");
      expect(second.ok).toBe(true);
      expect((await host.getVaultStats()).committedEvidenceCount).toBe(2);
    } finally {
      ch.port1.close();
      ch.port2.close();
      await host.stop();
    }
  });

  it("parses macOS kern.memorystatus_vm_pressure_level and avoids false-critical os.freemem pauses on darwin", () => {
    expect(parseMacOsVmPressureLevel("1\n")).toBe("nominal");
    expect(parseMacOsVmPressureLevel("2\n")).toBe("moderate");
    expect(parseMacOsVmPressureLevel("4\n")).toBe("critical");
    expect(parseMacOsVmPressureLevel("")).toBeNull();
    expect(parseMacOsVmPressureLevel("abc")).toBeNull();

    if (getPlatformKind() === "macos") {
      expect(["nominal", "moderate"]).toContain(probePlatformMemoryPressure());
    }
  });
});
