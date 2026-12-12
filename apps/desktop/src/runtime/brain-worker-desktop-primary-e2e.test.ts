import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { runCompactionSchedulerTick } from "./brain-worker-memory-explorer.js";
import { createBrainWorkerController } from "./brain-worker.js";

function createInMemoryWorkerPair(): {
  hostTransport: WorkerProcessTransport;
  workerPort: ParentPortLike;
} {
  const hostListeners = new Set<(msg: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let closed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of hostListeners) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (closed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of workerListeners) l({ data: message, ports });
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      if (!closed) {
        closed = true;
        for (const l of exitListeners) l(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

describe("Desktop Primary E2E: WhatsApp ingestion -> inference -> Cloud Organizer reminder upsert (MNE-745)", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
  }

  it("flows WhatsApp self-reminder through OpenBuffer -> inference -> live POST /api/mobile/brain/proposals/upsert", async () => {
    const vaultDir = makeTempDir("mnevie-745-e2e-");
    let nowMs = Date.parse("2026-12-11T20:54:00.000Z");
    const pair = createInMemoryWorkerPair();

    const httpRequests: Array<{ url: string; method: string; body: unknown }> = [];
    const proposalUpsertPayloads: Array<Record<string, unknown>> = [];
    const inferencePayloads: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      httpRequests.push({ url, method, body });

      if (url.endsWith("/api/mobile/brain/lease")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease-e2e-1",
            brainDeviceId: "mac-e2e-745",
            writerGeneration: 1,
            acquiredAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 120_000).toISOString(),
            status: "active",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/organizer/search")) {
        return new Response(
          JSON.stringify({
            tasks: [],
            events: [],
            reminders: [],
            lists: [],
            persons: [],
            pendingProposals: [],
            fetchedAt: new Date(nowMs).toISOString(),
            ttlMs: 30_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/embeddings")) {
        const reqBody = body as { texts?: string[] };
        const count = Array.isArray(reqBody?.texts) ? reqBody.texts.length : 1;
        return new Response(
          JSON.stringify({
            embeddings: Array.from({ length: count }, () => [0.1, 0.2, 0.3]),
            model: "gemini-embedding-001",
            dimensions: 3,
            usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5, costUsd: 0, latencyMs: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/inference")) {
        if (body) inferencePayloads.push(body);
        const reqBody = body as { kind?: string };
        if (reqBody.kind === "structured") {
          return new Response(
            JSON.stringify({
              data: {
                shouldFlush: false,
                reason: "same_topic",
                confidence: 0.9,
              },
              usage: {
                inputTokens: 50,
                outputTokens: 10,
                totalTokens: 60,
                costUsd: 0.0001,
                latencyMs: 20,
                model: "gemini-2.5-flash",
                provider: "vertex",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        // agent_turn for action extraction
        return new Response(
          JSON.stringify({
            text: JSON.stringify({
              resource: "reminder",
              operation: "create",
              title: "Pickup SL",
              triggerAt: "2026-12-11T23:00:00.000Z",
              timeZone: "America/Los_Angeles",
              channel: "whatsapp",
            }),
            toolCalls: [],
            finishReason: "stop",
            usage: {
              inputTokens: 120,
              outputTokens: 45,
              totalTokens: 165,
              costUsd: 0.0002,
              latencyMs: 30,
              model: "gemini-2.5-flash",
              provider: "vertex",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/proposals/upsert")) {
        const payload = body as Record<string, unknown>;
        proposalUpsertPayloads.push(payload);
        return new Response(
          JSON.stringify({
            actionId: "00000000-0000-4000-8000-000000000745",
            outcome: "created",
            currentWriterGeneration: 1,
            shouldNotify: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/telemetry/v1/logs")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const actionResults: unknown[] = [];
    const ctrl = createBrainWorkerController(pair.workerPort, {
      secretStore: createInMemorySecretStore(),
      fetchImpl,
      now: () => nowMs,
      timeZone: "America/Los_Angeles",
      onShadowActionResult: (res) => {
        actionResults.push(res);
      },
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date(nowMs).toISOString(),
      }),
      authorityMode: "desktop_primary",
      shadowMode: false,
    });
    const host = new BrainWorkerHost({ transport: pair.hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-e2e-745",
        vaultDir,
        useSqliteVault: true,
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "tok-e2e-745",
        authorityMode: "desktop_primary",
        shadowMode: false,
      });
      await host.configureBrokerSession({
        signedInUserId: "144e4b12-b244-4131-a098-a39f4ce59172",
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "tok-e2e-745",
      });

      await host.setLeaseMode("active_self", 1);

      const captureRes = await ctrl.captureWithAttachments({
        requestId: "req-wa-745",
        connectorId: "local-brain",
        sourceAccountId: "acct-wa",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "wa-self-745",
            kind: "message.created",
            occurredAt: new Date(nowMs).toISOString(),
            mode: "live",
            conversation: { externalId: "self-chat-1", type: "direct" },
            direction: "outbound",
            sender: {
              externalId: "+15551234567",
              displayName: "Me",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15551234567" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Remind me to pickup SL at 3pm today",
            },
          },
        ],
      });
      expect(captureRes.response.ok).toBe(true);

      // Advance clock past 5-minute direct_chat idleGapMs and refresh lease (simulating heartbeat)
      nowMs += 6 * 60_000;
      await host.setLeaseMode("active_self", 1);
      await ctrl.flushShadowPipeline({ sweepNowMs: nowMs, flushOpenBuffers: true });

      const inferenceCalls = httpRequests.filter((r) =>
        r.url.endsWith("/api/mobile/brain/inference"),
      );
      expect(inferenceCalls.length).toBeGreaterThanOrEqual(1);
      expect(proposalUpsertPayloads.length).toBeGreaterThanOrEqual(1);

      const reminderUpsert = proposalUpsertPayloads.find(
        (p) => (p["operation"] as Record<string, unknown> | undefined)?.["resource"] === "reminder",
      );
      expect(reminderUpsert).toBeDefined();
      expect(reminderUpsert?.["operation"]).toMatchObject({
        resource: "reminder",
        operation: "create",
        title: "Pickup SL",
        triggerAt: "2026-12-11T23:00:00.000Z",
      });
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("runCompactionSchedulerTick caps maxPeriodsPerRun to 1", async () => {
    const compactHistoricalWindows = vi.fn(async () => ({
      scopeKey: "global_historical",
      status: "completed" as const,
      horizonCutoffIso: "2026-11-27T00:00:00.000Z",
      eligiblePeriodKeys: ["2026-10", "2026-11"],
      compactedPeriodKeys: ["2026-10"],
      generatedSummaryIds: ["sum-1"],
      retractedSummaryIds: [],
      consolidatedDailyWeeklySummaryIds: [],
      preservedEvidenceCount: 10,
      preservedTombstoneCount: 0,
      preservedSupersessionChainCount: 0,
      compactedWindowCount: 1,
      checkpoint: {
        scopeKey: "global_historical",
        lastCompactedPeriodKey: "2026-10",
        oldestEvidenceAt: null,
        newestEvidenceAt: null,
        compactedWindowCount: 1,
        status: "idle" as const,
        updatedAt: "2026-12-11T21:00:00.000Z",
      },
    }));

    const res = await runCompactionSchedulerTick({
      pauseMode: "active",
      onBattery: false,
      lowDiskSpace: false,
      liveQueued: 0,
      backfillQueued: 0,
      storage: {} as never,
      compactionService: { compactHistoricalWindows } as never,
      now: () => Date.parse("2026-12-11T21:00:00.000Z"),
    });

    expect(res.executed).toBe(true);
    expect(compactHistoricalWindows).toHaveBeenCalledWith(
      expect.objectContaining({
        maxPeriodsPerRun: 1,
      }),
    );
  });

  it("fast-tracks self-chat settle at ~15s without flushOpenBuffers while keeping 5m for other 1:1 chats", async () => {
    const vaultDir = makeTempDir("mnevie-e2e-746-");
    const pair = createInMemoryWorkerPair();
    const t0 = Date.parse("2026-12-11T15:00:00.000Z");
    let nowMs = t0;

    const proposalUpsertPayloads: Array<Record<string, unknown>> = [];
    const inferencePayloads: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyRaw = typeof init?.body === "string" ? init.body : undefined;
      const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : undefined;

      if (url.endsWith("/api/mobile/brain/lease")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease-e2e-746",
            brainDeviceId: "mac-e2e-746",
            writerGeneration: 1,
            acquiredAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 120_000).toISOString(),
            status: "active",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/mobile/organizer/search")) {
        return new Response(
          JSON.stringify({
            tasks: [],
            events: [],
            reminders: [],
            lists: [],
            persons: [],
            pendingProposals: [],
            fetchedAt: new Date(nowMs).toISOString(),
            ttlMs: 30_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/mobile/brain/embeddings")) {
        const reqBody = body as { texts?: string[] };
        const count = Array.isArray(reqBody?.texts) ? reqBody.texts.length : 1;
        return new Response(
          JSON.stringify({
            embeddings: Array.from({ length: count }, () => [0.1, 0.2, 0.3]),
            model: "gemini-embedding-001",
            dimensions: 3,
            usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5, costUsd: 0, latencyMs: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/mobile/brain/inference")) {
        if (body) inferencePayloads.push(body);
        const reqBody = body as { kind?: string };
        if (reqBody.kind === "structured") {
          return new Response(
            JSON.stringify({
              data: {
                shouldFlush: false,
                reason: "same_topic",
                confidence: 0.9,
              },
              usage: {
                inputTokens: 50,
                outputTokens: 10,
                totalTokens: 60,
                costUsd: 0.0001,
                latencyMs: 20,
                model: "gemini-2.5-flash",
                provider: "vertex",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            text: JSON.stringify({
              resource: "reminder",
              operation: "create",
              title: "Pickup SL",
              triggerAt: "2026-12-11T23:00:00.000Z",
              timeZone: "America/Los_Angeles",
              channel: "whatsapp",
            }),
            toolCalls: [],
            finishReason: "stop",
            usage: {
              inputTokens: 80,
              outputTokens: 30,
              totalTokens: 110,
              costUsd: 0.0001,
              latencyMs: 15,
              model: "gemini-2.5-flash",
              provider: "vertex",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/mobile/brain/proposals/upsert")) {
        if (body) proposalUpsertPayloads.push(body);
        return new Response(
          JSON.stringify({
            actionId: "00000000-0000-4000-8000-000000000746",
            outcome: "created",
            currentWriterGeneration: 1,
            shouldNotify: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const actionResults: Array<{ status?: string; source?: string }> = [];
    const ctrl = createBrainWorkerController(pair.workerPort, {
      secretStore: createInMemorySecretStore(),
      fetchImpl,
      now: () => nowMs,
      timeZone: "America/Los_Angeles",
      onShadowActionResult: (res) => {
        actionResults.push(res as { status?: string; source?: string });
      },
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date(nowMs).toISOString(),
      }),
      authorityMode: "desktop_primary",
      shadowMode: false,
    });
    const host = new BrainWorkerHost({ transport: pair.hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-e2e-746",
        vaultDir,
        useSqliteVault: true,
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "tok-e2e-746",
        authorityMode: "desktop_primary",
        shadowMode: false,
      });
      await host.configureBrokerSession({
        signedInUserId: "144e4b12-b244-4131-a098-a39f4ce59172",
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "tok-e2e-746",
      });
      await host.setLeaseMode("active_self", 1);

      await ctrl.captureWithAttachments({
        requestId: "req-746",
        connectorId: "local-brain",
        sourceAccountId: "wa-acct-1",
        channelId: "whatsapp",
        cursorCheckpoint: "cursor-746",
        events: [
          {
            sourceEventId: "wa_self_746",
            kind: "message.created",
            occurredAt: new Date(t0).toISOString(),
            mode: "live",
            conversation: {
              externalId: "15555550101@wa.test",
              type: "direct",
            },
            direction: "outbound",
            sender: {
              externalId: "15555550101@wa.test",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15555550101" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Remind me to pickup SL at 3pm today",
            },
          },
          {
            sourceEventId: "wa_other_746",
            kind: "message.created",
            occurredAt: new Date(t0).toISOString(),
            mode: "live",
            conversation: {
              externalId: "15555550199@wa.test",
              type: "direct",
            },
            direction: "outbound",
            sender: {
              externalId: "15555550101@wa.test",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15555550101" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Can you send me the SL doc later?",
            },
          },
        ],
      });

      // Sweep at t0 + 16s without flushOpenBuffers: ONLY the self-chat settles and creates a reminder
      nowMs = t0 + 16_000;
      await host.setLeaseMode("active_self", 1);
      await ctrl.flushShadowPipeline({ sweepNowMs: nowMs });

      expect(proposalUpsertPayloads).toHaveLength(1);
      expect(JSON.stringify(inferencePayloads)).toContain("America/Los_Angeles");
      expect(proposalUpsertPayloads[0]?.["operation"]).toMatchObject({
        resource: "reminder",
        operation: "create",
        title: "Pickup SL",
      });
      expect(actionResults).toHaveLength(1);

      const diagLog = fs.readFileSync(path.join(vaultDir, "brain-worker.log"), "utf8");
      expect(diagLog).toContain('"event":"capture_committed"');
      expect(diagLog).toContain('"event":"job_completed"');
      expect(diagLog).not.toContain("Remind me to pickup SL");
      expect(diagLog).not.toContain("tok-e2e-746");
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });
});
