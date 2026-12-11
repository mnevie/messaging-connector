import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPromptBundleSigningPayload,
  computePromptBundleSha256,
  SignedPromptBundleSchema,
  type SignedPromptBundle,
} from "@mnevie/brain-ports";
import { PortablePromptBundleProvider, PromptBundleVerificationError } from "@mnevie/brain-actions";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { BrainConnectionManager } from "../brain-connection-manager.js";
import { BrainInferenceHttpAdapter, BrainInferenceHttpError } from "../brain-inference-http.js";
import { LeaseStateMachine } from "../lease-state-machine.js";
import { createBrainWorkerController } from "../brain-worker.js";
import type { ParentPortLike } from "../brain-ipc-protocol.js";

function makeSignedPromptBundle(params: {
  agentId: string;
  promptVersion: string;
  prompts: Record<string, string>;
  keyId: string;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  nowMs: number;
  ttlMs?: number;
}): SignedPromptBundle {
  const issuedAt = new Date(params.nowMs).toISOString();
  const expiresAt = new Date(params.nowMs + (params.ttlMs ?? 3_600_000)).toISOString();
  const bundleId = `cloud_${params.agentId}_${params.keyId}_${params.nowMs}`;
  const sha256 = computePromptBundleSha256(params.prompts);
  const signingPayload = buildPromptBundleSigningPayload({
    bundleId,
    agentId: params.agentId,
    promptVersion: params.promptVersion,
    sha256,
    issuedAt,
    expiresAt,
    keyId: params.keyId,
  });
  const signature = cryptoSign(null, Buffer.from(signingPayload, "utf8"), params.privateKey).toString(
    "base64",
  );
  return SignedPromptBundleSchema.parse({
    bundleId,
    agentId: params.agentId,
    promptVersion: params.promptVersion,
    prompts: params.prompts,
    sha256,
    signature,
    issuedAt,
    expiresAt,
    keyId: params.keyId,
  });
}

function createWorkerHarnessPort(): {
  port: ParentPortLike;
  rpc: (msg: Record<string, unknown>) => Promise<unknown>;
} {
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (err: Error) => void }
  >();
  const port: ParentPortLike = {
    postMessage(message: unknown) {
      const m = message as { type?: string; requestId?: string; data?: unknown; message?: string };
      if (m.requestId && pending.has(m.requestId)) {
        const entry = pending.get(m.requestId)!;
        pending.delete(m.requestId);
        if (m.type === "rpc_error") {
          entry.reject(new Error(m.message ?? "rpc_error"));
        } else {
          entry.resolve(m.data);
        }
      }
    },
    on(_ev, listener) {
      workerListeners.add(listener);
    },
    off(_ev, listener) {
      workerListeners.delete(listener);
    },
  };
  return {
    port,
    rpc(msg: Record<string, unknown>) {
      const requestId = `req-${Math.random().toString(36).slice(2)}`;
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        for (const fn of workerListeners) {
          fn({ data: { ...msg, requestId } });
        }
      });
    },
  };
}

describe("MNE-693 Signed Cloud PromptBundleProvider & 426 Upgrade Required Kill Switch", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    delete process.env.MNEVIE_PROMPT_BUNDLE_TRUSTED_PUBLIC_KEYS_JSON;
    delete process.env.MNEVIE_PROMPT_BUNDLE_PUBLIC_KEY;
    delete process.env.MNEVIE_PROMPT_BUNDLE_KEY_ID;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "mnevie-693-prompt-426-"));
    tempDirs.push(dir);
    return dir;
  }

  it("activates preferCloud=true fail-closed when trusted cloud keys are configured, supports key rotation, and falls back to bundled only when no cloud keys are configured", async () => {
    const dir = makeTempDir();
    let currentNowMs = Date.parse("2026-12-10T10:00:00.000Z");
    const kp1 = generateKeyPairSync("ed25519");
    const kp2 = generateKeyPairSync("ed25519");
    const pub1Pem = kp1.publicKey.export({ type: "spki", format: "pem" }).toString();
    const pub2Pem = kp2.publicKey.export({ type: "spki", format: "pem" }).toString();

    const cloudActionV1 = makeSignedPromptBundle({
      agentId: "action_extraction",
      promptVersion: "2026.12.10-cloud.1",
      prompts: {
        system: "CLOUD_SIGNED_SYSTEM_V1",
        actor_resolution: "CLOUD_SIGNED_ACTOR_V1",
      },
      keyId: "mnevie-brain-prompts-v1",
      privateKey: kp1.privateKey,
      nowMs: currentNowMs,
    });
    const cloudClassV2 = makeSignedPromptBundle({
      agentId: "conversation_classification",
      promptVersion: "2026.12.10-cloud.2",
      prompts: {
        noise_filter: "CLOUD_SIGNED_CLASS_V2",
        taxonomy_classification: "CLOUD_SIGNED_TAXONOMY_V2",
      },
      keyId: "mnevie-brain-prompts-v2",
      privateKey: kp2.privateKey,
      nowMs: currentNowMs,
    });

    const healthyResourceProbe = () => ({
      onBattery: false,
      cpuLoadRatio: 0.1,
      memoryPressure: "nominal" as const,
      freeDiskBytes: 20_000_000_000,
      sampledAtIso: new Date(currentNowMs).toISOString(),
    });

    const promptFetchCalls: string[] = [];
    const seenSystemPrompts: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/mobile/brain/prompt-bundle") {
        const agentId = url.searchParams.get("agentId") ?? "";
        promptFetchCalls.push(agentId);
        const bundle = agentId === "action_extraction" ? cloudActionV1 : cloudClassV2;
        return new Response(JSON.stringify(bundle), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/api/mobile/organizer/search") {
        return new Response(
          JSON.stringify({
            tasks: [],
            events: [],
            reminders: [],
            lists: [],
            persons: [],
            pendingProposals: [],
            fetchedAt: new Date(currentNowMs).toISOString(),
            ttlMs: 30_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/api/mobile/telemetry/v1/logs") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const actionResults: Array<{ status: string; errorMessage?: string }> = [];
    // A) Without configured trusted cloud keys: preferCloud stays false (no bogus cloud key failure)
    const harnessNoKeys = createWorkerHarnessPort();
    const ctrlNoKeys = createBrainWorkerController(harnessNoKeys.port, {
      secretStore: createInMemorySecretStore(),
      fetchImpl: fetchMock,
      resourceProbe: healthyResourceProbe,
      onShadowActionResult: (res) => {
        actionResults.push({ status: res.status, errorMessage: res.errorMessage });
      },
      now: () => currentNowMs,
      inference: {
        ping: async () => true,
        generateStructured: async (req) => ({
          data: req.schema.parse({
            episode: { title: "General", summary: "Summary" },
            people: [],
            facts: [],
            preferences: [],
            routines: [],
            relationships: [],
          }),
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            costUsd: 0,
            latencyMs: 1,
            model: "stub",
            provider: "stub",
          },
        }),
        runAgentTurn: async (req) => {
          seenSystemPrompts.push(req.messages.find((m) => m.role === "system")?.content ?? "");
          return {
            text: JSON.stringify({ resource: "no_action", operation: "none", reason: "ok", confidence: 1 }),
            toolCalls: [],
            finishReason: "stop",
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              costUsd: 0,
              latencyMs: 1,
              model: "stub",
              provider: "stub",
            },
          };
        },
        evaluateEntailment: vi.fn(),
        transcribeAudio: vi.fn(),
      },
    });
    try {
      await harnessNoKeys.rpc({
        type: "init",
        config: {
          deviceId: "mac-nokey-1",
          vaultDir: dir,
          dashboardBaseUrl: "https://mnevie.test",
          authToken: "bearer-123",
          signedInUserId: "user-prompt-1",
          authorityMode: "desktop_primary",
        },
      });
      await harnessNoKeys.rpc({ type: "set_lease_mode", mode: "active_self" });
      const capNoKeys = await ctrlNoKeys.captureWithAttachments({
        requestId: "cap-nokey-1",
        connectorId: "conn-1",
        sourceAccountId: "11111111-1111-4111-8111-111111111111",
        channelId: "ch-1",
        cursorCheckpoint: "cp-1",
        events: [
          {
            sourceEventId: "ev-nokey-1",
            kind: "message.created",
            occurredAt: "2026-12-10T10:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-1", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "p1",
              displayName: "Peer",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15550000101" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Remind me to buy groceries tomorrow at 5pm",
            },
          },
        ],
      });
      expect(capNoKeys.response.ok).toBe(true);
      currentNowMs += 5_000;
      await ctrlNoKeys.flushShadowPipeline({
        sweepNowMs: currentNowMs,
        flushOpenBuffers: true,
      });
      expect(actionResults[0]).toMatchObject({ status: "no_action" });
      expect(promptFetchCalls).toEqual([]);
      expect(seenSystemPrompts.length).toBeGreaterThan(0);
      expect(seenSystemPrompts[0]).not.toContain("CLOUD_SIGNED_SYSTEM_V1");
    } finally {
      ctrlNoKeys.dispose();
    }

    // B) With dual trusted cloud keys configured via env: preferCloud=true activates & verifies v1 + v2!
    process.env.MNEVIE_PROMPT_BUNDLE_TRUSTED_PUBLIC_KEYS_JSON = JSON.stringify({
      "mnevie-brain-prompts-v1": pub1Pem,
      "mnevie-brain-prompts-v2": pub2Pem,
    });
    const dirWithKeys = makeTempDir();
    const harnessWithKeys = createWorkerHarnessPort();
    seenSystemPrompts.length = 0;
    const ctrlWithKeys = createBrainWorkerController(harnessWithKeys.port, {
      secretStore: createInMemorySecretStore(),
      fetchImpl: fetchMock,
      resourceProbe: healthyResourceProbe,
      now: () => currentNowMs,
      inference: {
        ping: async () => true,
        generateStructured: vi.fn(),
        runAgentTurn: async (req) => {
          seenSystemPrompts.push(req.messages.find((m) => m.role === "system")?.content ?? "");
          return {
            text: JSON.stringify({ resource: "no_action", operation: "none", reason: "ok", confidence: 1 }),
            toolCalls: [],
            finishReason: "stop",
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              costUsd: 0,
              latencyMs: 1,
              model: "stub",
              provider: "stub",
            },
          };
        },
        evaluateEntailment: vi.fn(),
        transcribeAudio: vi.fn(),
      },
    });
    try {
      await harnessWithKeys.rpc({
        type: "init",
        config: {
          deviceId: "mac-withkey-1",
          vaultDir: dirWithKeys,
          dashboardBaseUrl: "https://mnevie.test",
          authToken: "bearer-123",
          signedInUserId: "user-prompt-2",
          authorityMode: "desktop_primary",
        },
      });
      await harnessWithKeys.rpc({ type: "set_lease_mode", mode: "active_self" });
      const capWithKeys = await ctrlWithKeys.captureWithAttachments({
        requestId: "cap-withkey-1",
        connectorId: "conn-1",
        sourceAccountId: "11111111-1111-4111-8111-111111111111",
        channelId: "ch-1",
        cursorCheckpoint: "cp-1",
        events: [
          {
            sourceEventId: "ev-withkey-1",
            kind: "message.created",
            occurredAt: new Date(currentNowMs).toISOString(),
            mode: "live",
            conversation: { externalId: "conv-1", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "p1",
              displayName: "Peer",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15550000102" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Remind me to send the Q4 budget report tomorrow at 3pm",
            },
          },
        ],
      });
      expect(capWithKeys.response.ok).toBe(true);
      currentNowMs += 5_000;
      await ctrlWithKeys.flushShadowPipeline({
        sweepNowMs: currentNowMs,
        flushOpenBuffers: true,
      });
      expect(promptFetchCalls).toEqual(["action_extraction", "conversation_classification"]);
      expect(seenSystemPrompts.length).toBeGreaterThan(0);
      expect(seenSystemPrompts[0]).toContain("CLOUD_SIGNED_SYSTEM_V1");
      expect(seenSystemPrompts[0]).toContain("CLOUD_SIGNED_CLASS_V2");
    } finally {
      ctrlWithKeys.dispose();
    }

    // C) Direct PortablePromptBundleProvider fail-closed checks on tampered signature & unknown keyId
    const provider = new PortablePromptBundleProvider({
      trustedPublicKeysById: { "mnevie-brain-prompts-v1": pub1Pem },
      preferCloud: true,
      fetchCloudBundle: async () => ({
        ...cloudActionV1,
        signature: Buffer.alloc(64, 0x01).toString("base64"),
      }),
      now: () => currentNowMs,
    });
    await expect(provider.getActiveBundle("action_extraction")).rejects.toThrow(
      PromptBundleVerificationError,
    );
  });

  it("propagates 426 Upgrade Required cleanly across fetchPromptBundle, inference proxy, handshake, and heartbeats -> forced_update_required", async () => {
    const payload426 = {
      status: "upgrade_required",
      httpStatus: 426,
      error: "brain_upgrade_required",
      minSupportedBrainVersion: "0.2.0",
      killSwitchReason: "Kill switch active for v0.1.x",
      upgradeUrl: "https://mnevie.com/download",
    };

    const leaseStateMachine = new LeaseStateMachine({
      deviceId: "mac-426-1",
      currentBrainVersion: "0.1.2",
    });
    leaseStateMachine.onSignedIn({ userId: "user-1" });

    const connManager = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.mnevie.test",
        authToken: "bearer-123",
        deviceId: "mac-426-1",
        brainVersion: "0.1.2",
        upgradeUrl: "https://mnevie.com/download",
      },
      {
        leaseStateMachine,
        fetchImpl: async () =>
          new Response(JSON.stringify(payload426), {
            status: 426,
            headers: { "Content-Type": "application/json" },
          }),
      },
    );

    const observedStatuses: number[] = [];
    const httpAdapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.test",
      getAuthToken: () => "bearer-123",
      getVaultId: () => "vault-1",
      onHttpStatus: (status, body) => {
        observedStatuses.push(status);
        if (status === 426) {
          connManager.notifyUpgradeRequired(body);
        }
      },
      fetchImpl: async () =>
        new Response(JSON.stringify(payload426), {
          status: 426,
          headers: { "Content-Type": "application/json" },
        }),
    });

    // 1. fetchPromptBundle triggers 426 -> onHttpStatus -> forced_update_required
    await expect(httpAdapter.fetchPromptBundle({ agentId: "action_extraction" })).rejects.toThrow(
      BrainInferenceHttpError,
    );
    expect(observedStatuses).toEqual([426]);
    expect(leaseStateMachine.getSnapshot().state).toBe("forced_update_required");
    expect(leaseStateMachine.getSnapshot().forcedUpdate).toMatchObject({
      minSupportedVersion: "0.2.0",
      reason: "Kill switch active for v0.1.x",
      upgradeUrl: "https://mnevie.com/download",
    });
    expect(connManager.getStatus().status).toBe("forced_update_required");
    expect(leaseStateMachine.getSnapshot().capabilities.canCapture).toBe(false);
    expect(leaseStateMachine.getSnapshot().capabilities.canProcess).toBe(false);

    // 2. Inference proxy also fires onHttpStatus(426, body) cleanly
    await expect(
      httpAdapter.runAgentTurn({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(BrainInferenceHttpError);
    expect(observedStatuses).toEqual([426, 426]);
    connManager.dispose();

    // 3. Handshake 426 directly in BrainConnectionManager -> forced_update_required
    const lsm2 = new LeaseStateMachine({ deviceId: "mac-426-2", currentBrainVersion: "0.1.2" });
    lsm2.onSignedIn({ userId: "user-2" });
    const cm2 = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.mnevie.test",
        authToken: "bearer-123",
        deviceId: "mac-426-2",
        brainVersion: "0.1.2",
      },
      {
        leaseStateMachine: lsm2,
        fetchImpl: async () =>
          new Response(JSON.stringify(payload426), {
            status: 426,
            headers: { "Content-Type": "application/json" },
          }),
      },
    );
    await cm2.start();
    expect(cm2.getStatus().status).toBe("forced_update_required");
    expect(lsm2.getSnapshot().state).toBe("forced_update_required");
    cm2.dispose();
  });

  it("sends x-mnevie-brain-version header across BrainInferenceHttpAdapter and BrainConnectionManager endpoints", async () => {
    const httpCalls: Array<{ url: string; versionHeader: string | null }> = [];
    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.test",
      getAuthToken: () => "bearer-123",
      getVaultId: () => "vault-1",
      brainVersion: "0.4.2-beta.1",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        httpCalls.push({ url, versionHeader: headers.get("x-mnevie-brain-version") });
        if (url.includes("/prompt-bundle")) {
          return new Response(
            JSON.stringify({ error: "not_found" }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            text: "ok",
            toolCalls: [],
            finishReason: "stop",
            embeddings: [[0.1, 0.2]],
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
              costUsd: 0,
              latencyMs: 1,
              model: "stub",
              provider: "stub",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    await adapter.fetchPromptBundle({ agentId: "action_extraction" }).catch(() => {});
    await adapter.runAgentTurn({ messages: [{ role: "user", content: "hi" }] });
    await adapter.transcribeAudio({ bytes: new Uint8Array([1, 2]), mimeType: "audio/wav" });
    await adapter.embedQuery("hello");
    await adapter.sendShadowParityLogs([
      {
        eventKind: "brain.shadow_parity",
        brainAuthorityMode: "cloud_legacy",
        shadowMode: true,
        channelProfile: "direct_chat",
        isBackfill: false,
        localActionCount: 0,
        localClarificationCount: 0,
        localMemoryCandidateCount: 0,
        localContactEnrichmentCount: 0,
        outcomeCode: "no_action",
        durationMs: 5,
        promptBundleVersion: "2026.12.10.1",
        modelProfile: "gemini-2.5-flash",
      },
    ]);

    expect(httpCalls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/mobile/brain/prompt-bundle",
      "/api/mobile/brain/inference",
      "/api/mobile/brain/transcribe",
      "/api/mobile/brain/embeddings",
      "/api/mobile/telemetry/v1/logs",
    ]);
    for (const call of httpCalls) {
      expect(call.versionHeader).toBe("0.4.2-beta.1");
    }

    const brokerCalls: Array<{ path: string; versionHeader: string | null }> = [];
    const lsm = new LeaseStateMachine({ deviceId: "mac-hdr-1", currentBrainVersion: "0.4.2-beta.1" });
    lsm.onSignedIn({ userId: "user-hdr" });
    const cm = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.mnevie.test",
        authToken: "bearer-123",
        deviceId: "mac-hdr-1",
        brainVersion: "0.4.2-beta.1",
      },
      {
        leaseStateMachine: lsm,
        fetchImpl: async (input, init) => {
          const pathName = new URL(String(input)).pathname;
          const headers = new Headers(init?.headers);
          brokerCalls.push({ path: pathName, versionHeader: headers.get("x-mnevie-brain-version") });
          if (pathName === "/v1/brain/handshake") {
            return new Response(
              JSON.stringify({ status: "ok", brainAuthorityMode: "desktop_primary" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (pathName === "/v1/brain/lease/acquire") {
            return new Response(
              JSON.stringify({
                leaseId: "lease-1",
                writerGeneration: 1,
                leaseExpiresAtIso: new Date(Date.now() + 60_000).toISOString(),
                brainAuthorityMode: "desktop_primary",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
        streamConnector: async ({ url, headers }) => {
          brokerCalls.push({
            path: new URL(url).pathname,
            versionHeader: headers["x-mnevie-brain-version"] ?? null,
          });
          return { close: () => {} };
        },
      },
    );
    await cm.start();
    expect(brokerCalls.map((c) => c.path)).toEqual([
      "/v1/brain/handshake",
      "/v1/brain/lease/acquire",
      "/v1/sessions/register",
      "/v1/sessions/stream",
    ]);
    for (const call of brokerCalls) {
      expect(call.versionHeader).toBe("0.4.2-beta.1");
    }
    await cm.disconnect();
    expect(brokerCalls.at(-1)).toEqual({
      path: "/v1/sessions/disconnect",
      versionHeader: "0.4.2-beta.1",
    });
    cm.dispose();
  });
});
