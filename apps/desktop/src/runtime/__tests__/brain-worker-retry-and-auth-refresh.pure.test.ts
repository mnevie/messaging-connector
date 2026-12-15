import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInMemoryBrainPortsBundle } from "@mnevie/brain-ports/stubs";
import {
  DEFAULT_MAX_JOB_ATTEMPTS,
  type EmbeddingPort,
  type GenerateStructuredRequest,
  type InferenceAgentTurnResponse,
  type InferenceEntailmentResult,
  type InferencePort,
  type InferenceResponse,
  type InferenceUsage,
  type TranscribeAudioResponse,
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

describe("BrainWorker auth token refresh preservation, exponential backoff, and dead-lettering (MNE-806)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-brain-retry-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not re-run action extraction after routine auth token refresh, applies exponential backoff, and dead-letters permanently failing extract_closed_window jobs", async () => {
    let clockMs = Date.parse("2026-12-12T22:00:00.000Z");
    const bundle = createInMemoryBrainPortsBundle({ now: () => clockMs });

    const failCalls: Array<{ attemptDelayMs: number; errorCode: string }> = [];
    const origFail = bundle.jobQueue.fail.bind(bundle.jobQueue);
    bundle.jobQueue.fail = async (jobId, leaseToken, retryAfterMs, errorCode, options) => {
      failCalls.push({
        attemptDelayMs: retryAfterMs - clockMs,
        errorCode,
      });
      return origFail(jobId, leaseToken, retryAfterMs, errorCode, options);
    };

    let actionTurnCalls = 0;
    let memoryStructuredCalls = 0;
    let lastMemoryMaxTokens: number | undefined;
    const actionStatuses: string[] = [];

    const inference: InferencePort = {
      model: "gemini-2.5-flash",
      provider: "vertex",
      async ping() {
        return true;
      },
      async generateStructured<T>(req: GenerateStructuredRequest<T>): Promise<InferenceResponse<T>> {
        if (req.messages.some((m) => m.content.includes("Extract personal memory ontology"))) {
          memoryStructuredCalls += 1;
          lastMemoryMaxTokens = req.maxTokens;
          throw new Error("Brain inference HTTP 502: SyntaxError: Unterminated string in JSON");
        }
        return {
          data: {} as T,
          usage: makeUsage(),
        };
      },
      async runAgentTurn(): Promise<InferenceAgentTurnResponse> {
        actionTurnCalls += 1;
        return {
          text: JSON.stringify({
            resource: "task",
            operation: "create",
            title: "Bring friend to Julian's house",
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
        actionStatuses.push(res.status);
      },
    });

    const host = new BrainWorkerHost({
      transport: pair.hostTransport,
    });
    await host.waitUntilReady();

    const vaultDir = makeTempDir();
    await host.init({
      vaultDir,
      brainVersion: "0.2.14",
      shadowParityEnabled: true,
      useSqliteVault: false,
      dashboardBaseUrl: "https://app.mnevie.com",
      authToken: "token-v1",
    });
    await host.setAuthorityMode("desktop_primary", { shadowMode: false });
    await host.configureBrokerSession({
      signedInUserId: "user-mnevie-806",
      dashboardBaseUrl: "https://app.mnevie.com",
      authToken: "token-v1",
    });
    await host.setLeaseMode("active_self", 10);

    await controller.captureWithAttachments({
      requestId: "req-julian-1",
      connectorId: "local-brain",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      cursorCheckpoint: "c-julian-1",
      events: [
        {
          sourceEventId: "msg-julian-1",
          kind: "message.created",
          occurredAt: new Date(clockMs).toISOString(),
          mode: "live",
          conversation: { externalId: "chat-family", type: "direct" },
          direction: "inbound",
          sender: {
            externalId: "peer-1",
            displayName: "Peer",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550001234" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Can you bring my friend to Julian's house after homework?",
          },
        },
      ],
    });

    // Step 1: Settle open buffer normally (live lane runs action extraction once).
    clockMs += 5 * 60_000;
    await host.setLeaseMode("active_self", 10);
    await controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      awaitBackground: true,
    });
    expect(actionTurnCalls).toBe(1);
    expect(memoryStructuredCalls).toBe(0);

    // Step 2: Close the already-settled buffer -> enqueues extract_closed_window.
    // Action pass is skipped (already assessed); memory extraction throws 502 -> schedules 5s retry.
    clockMs += 4 * 60 * 60_000;
    await host.setLeaseMode("active_self", 10);
    await controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      awaitBackground: true,
    });
    expect(actionTurnCalls).toBe(1);
    expect(memoryStructuredCalls).toBe(1);
    expect(lastMemoryMaxTokens).toBe(4096);
    expect(failCalls).toHaveLength(1);
    expect(failCalls[0]?.attemptDelayMs).toBe(5_000);

    // Step 3: Simulate routine ~hourly auth token refresh with the same dashboardBaseUrl.
    await host.configureBrokerSession({
      dashboardBaseUrl: "https://app.mnevie.com",
      authToken: "token-v2",
      connect: false,
    });

    // Step 4: Advance clock through remaining attempts up to DEFAULT_MAX_JOB_ATTEMPTS.
    for (let attempt = 2; attempt <= DEFAULT_MAX_JOB_ATTEMPTS; attempt += 1) {
      const expectedDelayMs = Math.min(5_000 * 2 ** (attempt - 2), 300_000);
      clockMs += expectedDelayMs + 1_000;
      await host.setLeaseMode("active_self", 10);
      await controller.flushShadowPipeline({
        sweepNowMs: clockMs,
        awaitBackground: true,
      });
    }

    // Action extraction must NEVER have re-run after initial settle despite auth refresh & retries.
    expect(actionTurnCalls).toBe(1);
    expect(memoryStructuredCalls).toBe(DEFAULT_MAX_JOB_ATTEMPTS);
    expect(actionStatuses[0]).toBe("succeeded");
    expect(actionStatuses.slice(1).every((s) => s === "skipped_already_assessed")).toBe(true);

    // Verify exponential backoff schedule capped at 300_000ms.
    expect(failCalls.map((c) => c.attemptDelayMs)).toEqual([
      5_000,
      10_000,
      20_000,
      40_000,
      80_000,
      160_000,
      300_000,
      300_000,
      300_000,
      300_000,
    ]);

    // After DEFAULT_MAX_JOB_ATTEMPTS failures, the job is dead-lettered and never runs again.
    clockMs += 1_000_000;
    await host.setLeaseMode("active_self", 10);
    await controller.flushShadowPipeline({
      sweepNowMs: clockMs,
      awaitBackground: true,
    });
    expect(memoryStructuredCalls).toBe(DEFAULT_MAX_JOB_ATTEMPTS);
    expect(actionTurnCalls).toBe(1);

    controller.dispose();
    await host.dispose();
  });
});
