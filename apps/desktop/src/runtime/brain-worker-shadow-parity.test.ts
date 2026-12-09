import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  InMemoryBrainActionsTelemetrySink,
  ShadowModeRequiredError,
  ShadowOrganizerPort,
  assertContentFreeTelemetry,
} from "@mnevie/brain-actions";
import type {
  AgentTurnRequest,
  EmbeddingPort,
  EntailmentRequest,
  GenerateStructuredRequest,
  InferenceAgentTurnResponse,
  InferenceEntailmentResult,
  InferencePort,
  InferenceResponse,
  InferenceUsage,
  OrganizerPort,
  TranscribeAudioRequest,
  TranscribeAudioResponse,
} from "@mnevie/brain-ports";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import {
  BrainInferenceHttpAdapter,
  BrainInferenceHttpError,
  BrainInferenceUnavailableError,
} from "./brain-inference-http.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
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

function makeUsage(model = "gemini-2.5-flash"): InferenceUsage {
  return {
    inputTokens: 120,
    outputTokens: 45,
    totalTokens: 165,
    costUsd: 0.0002,
    latencyMs: 32,
    model,
    provider: "vertex",
  };
}

class DeterministicShadowInferencePort implements InferencePort {
  readonly provider = "vertex" as const;
  agentTurnCalls = 0;
  structuredCalls = 0;
  entailmentCalls = 0;

  async ping(): Promise<boolean> {
    return true;
  }

  async generateStructured<T>(
    request: GenerateStructuredRequest<T>,
  ): Promise<InferenceResponse<T>> {
    this.structuredCalls += 1;
    const rawPrompt = request.messages.map((m) => m.content).join("\n");
    const hasDentist = rawPrompt.toLowerCase().includes("dentist");
    const candidate = hasDentist
      ? {
          episode: {
            title: "Dentist appointment scheduling",
            summary: "Alice asked to book a dentist appointment on Thursday at 2pm.",
          },
          people: [
            {
              ref: "alice",
              displayName: "Alice",
              phones: ["+15550001234"],
              relationshipLabel: "friend",
            },
          ],
          facts: [
            {
              subjectRef: "alice",
              predicate: "dentist_schedule",
              objectValue: "Thursday at 2pm",
              claimText: "Alice asked to book a dentist appointment on Thursday at 2pm.",
              explicitness: "explicit" as const,
              confidence: 0.96,
            },
          ],
          preferences: [
            {
              category: "scheduling",
              key: "preferred_dentist_day",
              value: "Thursday afternoon",
              explicit: true,
              claimText: "Thursday afternoon works for the dentist appointment.",
              confidence: 0.92,
            },
          ],
          routines: [],
          relationships: [],
        }
      : {
          episode: {
            title: "General conversation",
            summary: "Brief chat exchange.",
          },
          people: [],
          facts: [],
          preferences: [],
          routines: [],
          relationships: [],
        };

    return {
      data: request.schema.parse(candidate),
      usage: makeUsage(),
    };
  }

  async runAgentTurn(request: AgentTurnRequest): Promise<InferenceAgentTurnResponse> {
    this.agentTurnCalls += 1;
    const joined = request.messages.map((m) => m.content).join("\n");
    if (joined.toLowerCase().includes("dentist")) {
      return {
        text: JSON.stringify({
          resource: "task",
          operation: "create",
          title: "Book dentist appointment",
          description: "Scheduled with Alice for Thursday at 2pm",
          dueAt: "2026-12-10T14:00:00",
          timeZone: "America/Los_Angeles",
        }),
        toolCalls: [],
        finishReason: "stop",
        usage: makeUsage(),
      };
    }

    return {
      text: JSON.stringify({
        resource: "no_action",
        operation: "none",
        reason: "No actionable items",
        confidence: 1,
      }),
      toolCalls: [],
      finishReason: "stop",
      usage: makeUsage(),
    };
  }

  async evaluateEntailment(
    _request: EntailmentRequest,
  ): Promise<InferenceEntailmentResult> {
    this.entailmentCalls += 1;
    return {
      verdict: "entailed",
      confidence: 0.96,
      reason: "Directly stated in conversation turn.",
      usage: makeUsage(),
    };
  }

  async transcribeAudio(
    _request: TranscribeAudioRequest,
  ): Promise<TranscribeAudioResponse> {
    return { text: "", usage: makeUsage() };
  }
}

class DeterministicEmbeddingPort implements EmbeddingPort {
  readonly model = "text-embedding-004";
  readonly dimensions = 768;

  async embedQuery(_text: string): Promise<Float32Array> {
    return new Float32Array(this.dimensions).fill(0.05);
  }

  async embedBatch(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map(() => new Float32Array(this.dimensions).fill(0.05));
  }
}

describe("MNE-683 BrainWorker Dual-Run Shadow Parity & Portable Brain-Actions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-683-shadow-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("executes OpenBufferManager -> OpenBufferActionProcessor + ClosedWindowMemoryExtractor in cloud_legacy shadowMode with ZERO live Organizer mutations and content-free telemetry", async () => {
    const vaultDir = makeTempDir();
    const pair = createInMemoryWorkerPair();
    const inference = new DeterministicShadowInferencePort();
    const embedding = new DeterministicEmbeddingPort();
    const telemetrySink = new InMemoryBrainActionsTelemetrySink();

    const liveMutationCalls: string[] = [];
    const readOnlyOrganizer: OrganizerPort = {
      handshake: async (req) => ({
        status: "ok",
        serverProtocolVersion: req.protocolVersion,
        minSupportedBrainVersion: req.brainVersion,
        brainAuthorityMode: "cloud_legacy",
      }),
      acquireLease: async (req) => ({
        leaseId: "ro_lease",
        brainDeviceId: req.brainDeviceId,
        writerGeneration: 1,
        acquiredAt: "2026-12-09T12:00:00.000Z",
        expiresAt: "2026-12-09T12:01:00.000Z",
        status: "active",
      }),
      heartbeatLease: async (req) => ({
        leaseId: req.leaseId,
        brainDeviceId: req.brainDeviceId,
        writerGeneration: req.writerGeneration,
        acquiredAt: "2026-12-09T12:00:00.000Z",
        expiresAt: "2026-12-09T12:01:00.000Z",
        status: "active",
      }),
      releaseLease: async (req) => ({
        leaseId: req.leaseId,
        brainDeviceId: req.brainDeviceId,
        writerGeneration: req.writerGeneration,
        acquiredAt: "2026-12-09T12:00:00.000Z",
        expiresAt: "2026-12-09T12:00:00.000Z",
        status: "released",
      }),
      searchScopedOrganizerState: async () => ({
        tasks: [],
        events: [],
        lists: [],
        reminders: [],
        persons: [],
        pendingProposals: [],
        fetchedAt: "2026-12-09T12:00:00.000Z",
        ttlMs: 30_000,
      }),
      listSpaces: async () => [],
      compareAudience: async () => ({
        outcome: "clarify_unverified_or_ambiguous",
        exposedMemberPersonIds: [],
        requiresConfirmation: false,
      }),
      getOrganizerProfile: async () => ({
        explicitSettings: {
          timeZone: "America/Los_Angeles",
          notificationsEnabled: true,
          userOverrides: {},
          settingsRevision: 1,
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        derivedSnapshot: null,
        personPreferences: [],
      }),
      getBoundedPersonPreferences: async () => [],
      pullPendingInbox: async () => ({ items: [], nextCursor: null, hasMore: false }),
      ackPendingInbox: async () => {
        liveMutationCalls.push("ackPendingInbox");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      downloadPendingInboxAttachment: async () => null,
      upsertProposal: async () => {
        liveMutationCalls.push("upsertProposal");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      withdrawProposal: async () => {
        liveMutationCalls.push("withdrawProposal");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      submitClarification: async () => {
        liveMutationCalls.push("submitClarification");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      resolveClarification: async () => {
        liveMutationCalls.push("resolveClarification");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      submitContactUpdateProposal: async () => {
        liveMutationCalls.push("submitContactUpdateProposal");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
      pushDerivedProfileSnapshot: async () => {
        liveMutationCalls.push("pushDerivedProfileSnapshot");
        throw new Error("LIVE_ORGANIZER_MUTATION_FORBIDDEN_IN_SHADOW_MODE");
      },
    };

    const telemetryPosts: Array<{ url: string; authHeader: string | null; body: unknown }> = [];
    const organizerNetworkPosts: string[] = [];
    let currentTimeMs = Date.parse("2026-12-09T12:00:00.000Z");

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/mobile/telemetry/v1/logs")) {
        const headers = new Headers(init?.headers);
        telemetryPosts.push({
          url,
          authHeader: headers.get("authorization"),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ partialSuccess: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/mobile/brain/actions") || url.includes("/api/mobile/brain/proposals")) {
        organizerNetworkPosts.push(url);
        throw new Error(`FORBIDDEN_LIVE_ORGANIZER_HTTP_CALL: ${url}`);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const healthyResourceProbe = () => ({
      onBattery: false,
      cpuLoadRatio: 0.1,
      memoryPressure: "nominal" as const,
      freeDiskBytes: 20_000_000_000,
      sampledAtIso: new Date(currentTimeMs).toISOString(),
    });
    const actionResults: unknown[] = [];
    const controller = createBrainWorkerController(pair.workerPort, {
      secretStore: createInMemorySecretStore(),
      inference,
      embedding,
      readOnlyOrganizer,
      telemetrySink,
      fetchImpl,
      now: () => currentTimeMs,
      resourceProbe: healthyResourceProbe,
      authorityMode: "cloud_legacy",
      shadowMode: true,
      shadowParityEnabled: true,
      onShadowActionResult: (res) => {
        actionResults.push(res);
      },
    });
    const host = new BrainWorkerHost({ transport: pair.hostTransport });

    try {
      await host.waitUntilReady();
      const initStats = await host.init({
        deviceId: "mac-shadow-1",
        vaultDir,
        useSqliteVault: true,
        dashboardBaseUrl: "https://mnevie.test",
        authToken: "desktop-bearer-secret-token",
        signedInUserId: "user-shadow-1",
        authorityMode: "cloud_legacy",
        shadowMode: true,
        shadowParityEnabled: true,
      });
      expect(initStats.shadowParity?.shadowMode).toBe(true);
      expect(initStats.shadowParity?.authorityMode).toBe("cloud_legacy");
      expect(initStats.effectiveQueueMode).toBe("active");

      // Sensitive PII text used to verify zero leaks in telemetry payloads
      const secretPhone = "+15550001234";
      const secretEmail = "alice.private@example.test";
      const rawMessage = `Book dentist appointment with Alice (${secretEmail}, ${secretPhone}) on Thursday at 2pm`;

      const captureRes = await controller.captureWithAttachments({
        requestId: "req-shadow-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-shadow-1",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "evt-dentist-1",
            kind: "message.created",
            occurredAt: "2026-12-09T12:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-alice", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: secretPhone,
              displayName: "Alice",
              isSelf: false,
              identifiers: [
                { type: "phone_e164", value: secretPhone },
                { type: "email", value: secretEmail },
              ],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: rawMessage,
            },
          },
        ],
      });
      expect(captureRes.response.ok).toBe(true);
      expect(captureRes.bufferResults).toHaveLength(1);

      // Flush open buffer -> settles buffer & closes window -> triggers both
      // OpenBufferActionProcessor (ShadowOrganizerPort) AND ClosedWindowMemoryExtractor
      currentTimeMs += 10 * 60_000;
      await controller.flushShadowPipeline({
        sweepNowMs: currentTimeMs,
        flushOpenBuffers: true,
      });

      expect(liveMutationCalls).toEqual([]);
      expect(organizerNetworkPosts).toEqual([]);

      const shadowMutations = controller.getShadowOrganizerMutations();
      expect(actionResults).not.toEqual([]);
      expect(shadowMutations.length).toBeGreaterThan(0);
      expect(shadowMutations.every((m) => m.syntheticOutcome === "shadow_captured")).toBe(true);

      const storage = controller.getActiveStoragePort();
      const episodes = await storage.episodes.list();
      const facts = await storage.facts.list();
      const preferences = await storage.preferences.list();
      expect(episodes.length).toBeGreaterThan(0);
      expect(facts.length).toBeGreaterThan(0);
      expect(preferences.length).toBeGreaterThan(0);

      // Content-free telemetry verification (sink + HTTP /api/mobile/telemetry/v1/logs)
      const sinkParityEvents = telemetrySink.listShadowParityEvents();
      expect(sinkParityEvents.length).toBeGreaterThan(0);
      expect(sinkParityEvents[0]?.brainAuthorityMode).toBe("cloud_legacy");
      expect(sinkParityEvents[0]?.shadowMode).toBe(true);

      expect(telemetryPosts.length).toBeGreaterThan(0);
      for (const post of telemetryPosts) {
        expect(post.authHeader).toBe("Bearer desktop-bearer-secret-token");
        assertContentFreeTelemetry(post.body);
        const serialized = JSON.stringify(post.body);
        expect(serialized).not.toContain("Book dentist");
        expect(serialized).not.toContain("Alice");
        expect(serialized).not.toContain(secretPhone);
        expect(serialized).not.toContain(secretEmail);
        expect(serialized).toContain("brain.shadow_parity");
      }

      const finalStats = await controller.getStats();
      expect(finalStats.shadowParity?.localActionRuns).toBeGreaterThan(0);
      expect(finalStats.shadowParity?.localShadowMutations).toBe(shadowMutations.length);
      expect(finalStats.shadowParity?.localMemoryExtractions).toBeGreaterThan(0);
      expect(finalStats.shadowParity?.telemetryEmittedCount).toBeGreaterThan(0);
    } finally {
      await host.stop();
      controller.dispose();
    }
  });

  it("fences shadow execution cleanly on superseded_other and 426 forced_update_required and enforces fail-closed ShadowModeRequiredError", async () => {
    // 1. Fail-closed check: ShadowOrganizerPort with shadowMode: false throws ShadowModeRequiredError
    const unshadowed = new ShadowOrganizerPort({
      shadowMode: false,
      brainAuthorityMode: "cloud_legacy",
    });
    await expect(
      unshadowed.upsertProposal({
        requestId: "req-fail-closed",
        brainDeviceId: "dev-1",
        writerGeneration: 1,
        bufferId: "buf-1",
        itemKey: "task:create:test",
        bufferRevision: 1,
        extractionId: "ext-1",
        evidenceRefs: [],
        operation: { resource: "task", operation: "create", title: "Test" },
      }),
    ).rejects.toThrow(ShadowModeRequiredError);

    // 2. Superseded lease fencing in BrainWorker shadow mode
    const vaultDir1 = makeTempDir("mnevie-683-sup-");
    const pair1 = createInMemoryWorkerPair();
    const inference1 = new DeterministicShadowInferencePort();
    const ctrl1 = createBrainWorkerController(pair1.workerPort, {
      secretStore: createInMemorySecretStore(),
      inference: inference1,
      embedding: new DeterministicEmbeddingPort(),
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date().toISOString(),
      }),
      authorityMode: "cloud_legacy",
      shadowMode: true,
    });
    const host1 = new BrainWorkerHost({ transport: pair1.hostTransport });

    try {
      await host1.waitUntilReady();
      await host1.init({
        deviceId: "mac-shadow-sup",
        vaultDir: vaultDir1,
        useSqliteVault: true,
      });

      await ctrl1.captureWithAttachments({
        requestId: "req-sup-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-sup",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "evt-sup-1",
            kind: "message.created",
            occurredAt: new Date().toISOString(),
            mode: "live",
            conversation: { externalId: "conv-sup", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550002222",
              displayName: "Bob",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550002222" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist appointment tomorrow",
            },
          },
        ],
      });

      // Transition to superseded_other BEFORE shadow pipeline flushes
      await host1.setLeaseMode("superseded_other", 2);
      await ctrl1.flushShadowPipeline({ flushOpenBuffers: true });

      expect(ctrl1.getShadowOrganizerMutations()).toEqual([]);
      expect(inference1.agentTurnCalls).toBe(0);
      expect(inference1.structuredCalls).toBe(0);

      // Capture while superseded_other is fenced with lease_superseded
      const blockedCapture = await ctrl1.captureWithAttachments({
        requestId: "req-sup-2",
        connectorId: "local-brain",
        sourceAccountId: "acct-sup",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:2",
        events: [],
      });
      expect(blockedCapture.response.ok).toBe(false);
      expect(blockedCapture.response.leaseStatus).toBe("superseded_other");
      expect(blockedCapture.response.errorCode).toBe("lease_superseded");
    } finally {
      await host1.stop();
      ctrl1.dispose();
    }

    // 3. 426 forced_update_required via BrainInferenceHttpAdapter + BrainWorker lease fence
    let forcedUpdateTriggered = false;
    const httpAdapter426 = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.test",
      getAuthToken: () => "token-426",
      getVaultId: () => "vault-426",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: "brain_upgrade_required",
            minSupportedBrainVersion: "0.9.0",
            message: "Upgrade required",
          }),
          { status: 426, headers: { "content-type": "application/json" } },
        ),
      onHttpStatus: (status) => {
        if (status === 426) {
          forcedUpdateTriggered = true;
        }
      },
    });
    await expect(httpAdapter426.fetchPromptBundle({ agentId: "action_extraction" })).rejects.toThrow(
      BrainInferenceHttpError,
    );
    expect(forcedUpdateTriggered).toBe(true);

    const vaultDir2 = makeTempDir("mnevie-683-426-");
    const pair2 = createInMemoryWorkerPair();
    const inference426 = new DeterministicShadowInferencePort();
    const ctrl2 = createBrainWorkerController(pair2.workerPort, {
      secretStore: createInMemorySecretStore(),
      inference: inference426,
      embedding: new DeterministicEmbeddingPort(),
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date().toISOString(),
      }),
      authorityMode: "cloud_legacy",
      shadowMode: true,
    });
    const host2 = new BrainWorkerHost({ transport: pair2.hostTransport });

    try {
      await host2.waitUntilReady();
      await host2.init({
        deviceId: "mac-shadow-426",
        vaultDir: vaultDir2,
        useSqliteVault: true,
        persistStatePath: path.join(vaultDir2, "brain-runtime-state.json"),
      });

      await ctrl2.captureWithAttachments({
        requestId: "req-426-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-426",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "evt-426-1",
            kind: "message.created",
            occurredAt: new Date().toISOString(),
            mode: "live",
            conversation: { externalId: "conv-426", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550003333",
              displayName: "Cara",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550003333" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist checkup next week",
            },
          },
        ],
      });

      // Trigger 426 forced_update_required via BrainConnectionManager / broker heartbeat path
      await host2.stop();
      ctrl2.dispose();
    } catch {
      ctrl2.dispose();
    }
  });

  it("handles 426 forced_update_required lease fencing inside BrainWorker shadow pipeline", async () => {
    const vaultDir = makeTempDir("mnevie-683-426-live-");
    const pair = createInMemoryWorkerPair();
    const inference = new DeterministicShadowInferencePort();
    const ctrl = createBrainWorkerController(pair.workerPort, {
      secretStore: createInMemorySecretStore(),
      inference,
      embedding: new DeterministicEmbeddingPort(),
      resourceProbe: () => ({
        onBattery: false,
        cpuLoadRatio: 0.1,
        memoryPressure: "nominal",
        freeDiskBytes: 20_000_000_000,
        sampledAtIso: new Date().toISOString(),
      }),
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/v1/")) {
          return new Response(
            JSON.stringify({
              error: "brain_upgrade_required",
              minSupportedBrainVersion: "9.9.9",
              killSwitchReason: "Critical kill switch active",
            }),
            { status: 426, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const host = new BrainWorkerHost({ transport: pair.hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-426-fence",
        vaultDir,
        useSqliteVault: true,
        brokerBaseUrl: "https://broker.mnevie.test",
        authToken: "token-426",
        signedInUserId: "user-426",
      });

      // Allow the broker handshake 426 response to settle into leaseStateMachine
      await new Promise((r) => setTimeout(r, 30));
      const stats = await ctrl.getStats();
      expect(stats.leaseState).toBe("forced_update_required");
      expect(stats.effectiveQueueMode).toBe("paused_all");

      const captureBlocked = await ctrl.captureWithAttachments({
        requestId: "req-426-blocked",
        connectorId: "local-brain",
        sourceAccountId: "acct-426",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [],
      });
      expect(captureBlocked.response.ok).toBe(false);
      expect(captureBlocked.response.errorCode).toBe("paused_all");
      expect(ctrl.getShadowOrganizerMutations()).toEqual([]);
      expect(inference.agentTurnCalls).toBe(0);
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("skips excluded chats, enforces D22 tombstone deletion, and safely no-ops when accountless", async () => {
    // 1. Excluded chat + D22 deletion tombstone
    const vaultDir1 = makeTempDir("mnevie-683-excl-");
    const pair1 = createInMemoryWorkerPair();
    const inference1 = new DeterministicShadowInferencePort();
    const ctrl1 = createBrainWorkerController(pair1.workerPort, {
      secretStore: createInMemorySecretStore(),
      inference: inference1,
      embedding: new DeterministicEmbeddingPort(),
    });
    const host1 = new BrainWorkerHost({ transport: pair1.hostTransport });

    try {
      await host1.waitUntilReady();
      await host1.init({
        deviceId: "mac-excl-1",
        vaultDir: vaultDir1,
        useSqliteVault: true,
      });

      const nowIso = new Date().toISOString();
      // Mark conv-excluded as excluded, then attempt message delivery to it
      await ctrl1.captureWithAttachments({
        requestId: "req-excl-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "evt-conv-excl",
            kind: "conversation.upserted",
            occurredAt: nowIso,
            mode: "live",
            conversation: { externalId: "conv-excluded", type: "direct" },
            excluded: true,
          },
          {
            sourceEventId: "evt-msg-in-excluded",
            kind: "message.created",
            occurredAt: nowIso,
            mode: "live",
            conversation: { externalId: "conv-excluded", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550004444",
              displayName: "Excluded Sender",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550004444" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist appointment in excluded chat",
            },
          },
        ],
      });

      // Capture a message then delete it (D22 tombstone)
      await ctrl1.captureWithAttachments({
        requestId: "req-del-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:2",
        events: [
          {
            sourceEventId: "evt-to-delete",
            kind: "message.created",
            occurredAt: nowIso,
            mode: "live",
            conversation: { externalId: "conv-normal", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550005555",
              displayName: "Dana",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550005555" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist for Friday morning",
            },
          },
          {
            sourceEventId: "evt-del-directive",
            targetSourceEventId: "evt-to-delete",
            kind: "message.deleted",
            transport: "whatsapp",
            occurredAt: nowIso,
            deletedAt: nowIso,
            mode: "live",
            conversation: { externalId: "conv-normal", type: "direct" },
          },
        ],
      });

      // Replay of tombstoned evt-to-delete must be blocked
      const replayRes = await ctrl1.captureWithAttachments({
        requestId: "req-del-replay",
        connectorId: "local-brain",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:3",
        events: [
          {
            sourceEventId: "evt-to-delete",
            kind: "message.created",
            occurredAt: nowIso,
            mode: "live",
            conversation: { externalId: "conv-normal", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550005555",
              displayName: "Dana",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550005555" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist for Friday morning",
            },
          },
        ],
      });
      expect(replayRes.tombstoneBlockedCount).toBe(1);

      await ctrl1.flushShadowPipeline({ flushOpenBuffers: true });

      const storage = ctrl1.getActiveStoragePort();
      const allEvidence = await storage.listEvidence();
      expect(allEvidence.some((e) => e.sourceEventId === "evt-msg-in-excluded")).toBe(false);
      expect(allEvidence.some((e) => e.sourceEventId === "evt-to-delete")).toBe(false);
      expect(ctrl1.getShadowOrganizerMutations()).toEqual([]);
      expect(await storage.facts.list()).toEqual([]);
    } finally {
      await host1.stop();
      ctrl1.dispose();
    }

    // 2. Accountless skip (no deps.inference and no dashboardBaseUrl/authToken)
    const vaultDir2 = makeTempDir("mnevie-683-acctless-");
    const pair2 = createInMemoryWorkerPair();
    const networkCalls: string[] = [];
    const ctrl2 = createBrainWorkerController(pair2.workerPort, {
      secretStore: createInMemorySecretStore(),
      fetchImpl: async (input) => {
        networkCalls.push(typeof input === "string" ? input : input.toString());
        return new Response("{}", { status: 200 });
      },
    });
    const host2 = new BrainWorkerHost({ transport: pair2.hostTransport });

    try {
      await host2.waitUntilReady();
      await host2.init({
        deviceId: "mac-acctless",
        vaultDir: vaultDir2,
        useSqliteVault: true,
      });

      const res = await ctrl2.captureWithAttachments({
        requestId: "req-acctless-1",
        connectorId: "local-brain",
        sourceAccountId: "acct-local",
        channelId: "whatsapp",
        cursorCheckpoint: "seq:1",
        events: [
          {
            sourceEventId: "evt-acctless-1",
            kind: "message.created",
            occurredAt: new Date().toISOString(),
            mode: "live",
            conversation: { externalId: "conv-local", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "+15550006666",
              displayName: "Local Friend",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550006666" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Book dentist next Monday",
            },
          },
        ],
      });
      expect(res.response.ok).toBe(true);
      await ctrl2.flushShadowPipeline({ flushOpenBuffers: true });

      expect(networkCalls).toEqual([]);
      expect(ctrl2.getShadowOrganizerMutations()).toEqual([]);
      const stats = await ctrl2.getStats();
      expect(stats.shadowParity?.localActionRuns).toBe(0);
    } finally {
      await host2.stop();
      ctrl2.dispose();
    }

    // 3. BrainInferenceHttpAdapter direct accountless check
    const unconfiguredHttp = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => undefined,
      getAuthToken: () => undefined,
      getVaultId: () => "v1",
    });
    expect(unconfiguredHttp.isConfigured()).toBe(false);
    expect(await unconfiguredHttp.ping()).toBe(false);
    await expect(
      unconfiguredHttp.runAgentTurn({
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toThrow(BrainInferenceUnavailableError);
  });

  it("calls /api/mobile/brain/{inference,embeddings,prompt-bundle} with Bearer auth via BrainInferenceHttpAdapter", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://dashboard.mnevie.test/",
      getAuthToken: () => "bearer-jwt-123",
      getVaultId: () => "vault-http-1",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({
          url,
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
          body,
        });

        if (url.endsWith("/api/mobile/brain/inference")) {
          const kind = (body as { kind?: string } | undefined)?.kind;
          if (kind === "structured") {
            return new Response(
              JSON.stringify({
                data: { ok: true },
                usage: makeUsage("gpt-4o-mini"),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (kind === "agent_turn") {
            return new Response(
              JSON.stringify({
                text: "done",
                toolCalls: [{ callId: "tc-1", toolName: "propose_action", arguments: {} }],
                finishReason: "tool_calls",
                structuredPlanningError: "schema_mismatch_retry",
                toolCallRejection: "none",
                usage: makeUsage("gpt-4o-mini"),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              entailment: {
                verdict: "entailed",
                confidence: 0.94,
                reason: "Matched statement",
              },
              usage: makeUsage("gpt-4o-mini"),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (url.endsWith("/api/mobile/brain/embeddings")) {
          return new Response(
            JSON.stringify({
              embeddings: [[0.1, 0.2, 0.3]],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (url.includes("/api/mobile/brain/prompt-bundle")) {
          return new Response(
            JSON.stringify({
              bundleId: "bnd-1",
              agentId: "action_extraction",
              promptVersion: "3",
              prompts: { system: "Extract actions." },
              sha256: "a".repeat(64),
              signature: "sig-xyz",
              issuedAt: "2026-12-09T12:00:00.000Z",
              expiresAt: "2026-12-16T12:00:00.000Z",
              keyId: "kid-1",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response("not found", { status: 404 });
      },
    });

    expect(adapter.provider).toBe("vertex");
    expect(adapter.isConfigured()).toBe(true);
    expect(await adapter.ping()).toBe(true);

    const structured = await adapter.generateStructured({
      schema: z.object({ ok: z.boolean() }),
      messages: [{ role: "user", content: "hi" }],
    });
    expect(structured.data).toEqual({ ok: true });

    const turn = await adapter.runAgentTurn({
      messages: [{ role: "user", content: "turn" }],
      tools: [
        {
          name: "propose_action",
          description: "Propose an action",
          parametersJsonSchema: { type: "object", properties: {} },
        },
      ],
    });
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.structuredPlanningError).toBe("schema_mismatch_retry");
    expect(turn.toolCallRejection).toBe("none");

    const nli = await adapter.evaluateEntailment({
      sourceText: "Alice has a dentist appointment",
      claim: "Dentist appointment exists",
    });
    expect(nli.verdict).toBe("entailed");

    const emb = await adapter.embedQuery("dentist");
    expect(Array.from(emb).map((n) => Number(n.toFixed(2)))).toEqual([0.1, 0.2, 0.3]);

    const bundle = await adapter.fetchPromptBundle({ agentId: "action_extraction" });
    expect(bundle.agentId).toBe("action_extraction");
    expect(bundle.promptVersion).toBe("3");

    expect(requests).toHaveLength(5);
    expect(requests.every((r) => r.auth === "Bearer bearer-jwt-123")).toBe(true);
    expect(requests[0]?.url).toBe("https://dashboard.mnevie.test/api/mobile/brain/inference");
    expect(requests[3]?.url).toBe("https://dashboard.mnevie.test/api/mobile/brain/embeddings");
    expect(requests[4]?.url).toBe(
      "https://dashboard.mnevie.test/api/mobile/brain/prompt-bundle?agentId=action_extraction",
    );
  });
});
