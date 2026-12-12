import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createInMemoryBrainPortsBundle,
  type InMemoryBrainPortsBundle,
} from "@mnevie/brain-ports/stubs";
import type {
  EmbeddingPort,
  GenerateStructuredRequest,
  InferenceAgentTurnResponse,
  InferenceEntailmentResult,
  InferencePort,
  InferenceResponse,
  InferenceUsage,
  TranscribeAudioResponse,
} from "@mnevie/brain-ports";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { ParentPortLike, WorkerProcessTransport } from "../brain-ipc-protocol.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createBrainWorkerController } from "../brain-worker.js";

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

function makeUsage(): InferenceUsage {
  return {
    inputTokens: 50,
    outputTokens: 20,
    totalTokens: 70,
    costUsd: 0.0001,
    latencyMs: 5,
    model: "gemini-2.5-flash",
    provider: "vertex",
  };
}

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("brain-worker live vs background lane isolation & lease TTL (MNE-761)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "brain-lane-isolation-"));
    tempDirs.push(dir);
    return dir;
  }

  it("processes live assess_open_buffer_settled immediately while a backfill extract_closed_window is blocked, and uses extended lease TTLs", async () => {
    let clockMs = Date.UTC(2026, 11, 12, 22, 0, 0);
    const bundle: InMemoryBrainPortsBundle = createInMemoryBrainPortsBundle({
      now: () => clockMs,
    });

    const leaseCalls: Array<{ lanes: readonly string[]; workerId: string; ttlMs: number }> = [];
    const origLeaseNext = bundle.jobQueue.leaseNext.bind(bundle.jobQueue);
    bundle.jobQueue.leaseNext = async (lanes, workerId, ttlMs) => {
      leaseCalls.push({ lanes: [...lanes], workerId, ttlMs });
      return origLeaseNext(lanes, workerId, ttlMs);
    };

    const backfillEntered = makeDeferred<void>();
    const releaseBackfill = makeDeferred<void>();
    const completedEvents: string[] = [];
    let blockedBackfill = false;

    const inference: InferencePort = {
      model: "gemini-2.5-flash",
      provider: "vertex",
      async ping() {
        return true;
      },
      async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<InferenceResponse<T>> {
        if (!blockedBackfill) {
          blockedBackfill = true;
          backfillEntered.resolve();
          await releaseBackfill.promise;
        }
        const candidate = {
          episode: {
            title: "Old chat",
            summary: "Summary.",
          },
          people: [],
          facts: [],
          preferences: [],
          routines: [],
          relationships: [],
        };
        const parsed = request.schema.safeParse(candidate);
        return {
          data: (parsed.success ? parsed.data : candidate) as T,
          usage: makeUsage(),
        };
      },
      async runAgentTurn(): Promise<InferenceAgentTurnResponse> {
        return {
          text: JSON.stringify({
            resource: "reminder",
            operation: "create",
            title: "Buy croissants",
            triggerAt: "2026-12-13T16:00:00.000Z",
            timeZone: "America/Los_Angeles",
          }),
          toolCalls: [],
          finishReason: "stop",
          usage: makeUsage(),
        };
      },
      async evaluateEntailment(): Promise<InferenceEntailmentResult> {
        return {
          verdict: "entailed",
          confidence: 0.99,
          reason: "Supported by message",
          usage: makeUsage(),
        };
      },
      async transcribeAudio(): Promise<TranscribeAudioResponse> {
        return { text: "", usage: makeUsage() };
      },
    };

    const embedding: EmbeddingPort = {
      model: "gemini-embedding-001",
      dimensions: 4,
      async embedQuery() {
        return new Float32Array([0.1, 0.2, 0.3, 0.4]);
      },
      async embedBatch(texts) {
        return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
      },
    };

    const pair = createInMemoryWorkerPair();
    const controller = createBrainWorkerController(pair.workerPort, {
      now: () => clockMs,
      bundleFactory: () => bundle,
      organizer: bundle.organizer,
      inference,
      embedding,
      secretStore: createInMemorySecretStore(),
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date(clockMs).toISOString(),
      }),
      onShadowActionResult: (res) => {
        completedEvents.push(`action:${res.bufferId}`);
      },
      onShadowMemoryResult: (res) => {
        completedEvents.push(`memory:${res.windowId}`);
      },
    });

    const host = new BrainWorkerHost({
      transport: pair.hostTransport,
    });
    await host.waitUntilReady();

    const vaultDir = makeTempDir();
    await host.init({
      vaultDir,
      brainVersion: "0.2.12",
      shadowParityEnabled: true,
      useSqliteVault: false,
    });
    await host.setAuthorityMode("cloud_legacy", { shadowMode: true });

    // 1. Enqueue and start a slow backfill closed-window extraction job
    const backfillOccurredIso = new Date(clockMs - 3 * 24 * 60 * 60 * 1000).toISOString();
    const backfillCapture = await controller.captureWithAttachments({
      requestId: "req-backfill-1",
      connectorId: "local-brain",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      cursorCheckpoint: "c1",
      events: [
        {
          sourceEventId: "msg-backfill-1",
          kind: "message.created",
          occurredAt: backfillOccurredIso,
          mode: "backfill",
          conversation: { externalId: "chat-old", type: "direct" },
          direction: "inbound",
          sender: {
            externalId: "peer-1",
            displayName: "Peer",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550001234" }],
          },
          message: { transport: "whatsapp", contentType: "text", text: "old backfill message" },
        },
      ],
    });
    expect(
      backfillCapture.response.committedEvidenceIds,
      JSON.stringify(backfillCapture.response),
    ).toHaveLength(1);

    // Flush open buffer into a closed window on the backfill lane, without awaiting background
    const flushBackfillPromise = controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      flushOpenBuffers: true,
      awaitBackground: false,
    });
    await Promise.race([
      backfillEntered.promise,
      new Promise<void>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for backfillEntered. leaseCalls=${JSON.stringify(leaseCalls)} completed=${JSON.stringify(completedEvents)}`,
              ),
            ),
          10_000,
        ),
      ),
    ]);

    // 2. While backfill is STILL blocked, commit a live self-chat message and flush live lane
    clockMs += 1_000;
    const liveCapture = await controller.captureWithAttachments({
      requestId: "req-live-1",
      connectorId: "local-brain",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      cursorCheckpoint: "c2",
      events: [
        {
          sourceEventId: "msg-live-1",
          kind: "message.created",
          occurredAt: new Date(clockMs).toISOString(),
          mode: "live",
          conversation: { externalId: "chat-self", type: "direct" },
          direction: "outbound",
          sender: {
            externalId: "self",
            displayName: "Me",
            isSelf: true,
            identifiers: [{ type: "phone_e164", value: "+15550009999" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Remind me to buy croissants tomorrow at 8am",
          },
        },
      ],
    });
    expect(liveCapture.response.committedEvidenceIds).toHaveLength(1);

    // Advance past self-chat settle gap and flush ONLY awaiting live lane
    clockMs += 20_000;
    await controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      awaitBackground: false,
    });

    // Live action assessment must have completed BEFORE backfill finished!
    expect(completedEvents.some((e) => e.startsWith("action:"))).toBe(true);
    expect(completedEvents.some((e) => e.startsWith("memory:"))).toBe(false);

    // 3. Release backfill and await completion
    releaseBackfill.resolve();
    await flushBackfillPromise;
    await controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      awaitBackground: true,
    });

    expect(completedEvents.some((e) => e.startsWith("memory:"))).toBe(true);

    // 4. Verify lane separation & extended lease TTLs
    const liveLeases = leaseCalls.filter((c) => c.lanes.includes("live"));
    const bgLeases = leaseCalls.filter((c) => c.lanes.includes("backfill"));
    expect(liveLeases.length).toBeGreaterThanOrEqual(1);
    expect(bgLeases.length).toBeGreaterThanOrEqual(1);
    for (const c of liveLeases) {
      expect(c.lanes).toEqual(["live"]);
      expect(c.ttlMs).toBeGreaterThanOrEqual(5 * 60_000);
    }
    for (const c of bgLeases) {
      expect(c.lanes).not.toContain("live");
      expect(c.ttlMs).toBeGreaterThanOrEqual(30 * 60_000);
    }

    controller.dispose();
    await host.dispose();
  });
});
