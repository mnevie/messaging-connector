import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplayArtifact } from "@mnevie/brain-agent-core";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { AppUiState, MessagingConnectorBridge } from "../../ui/ipc-types.js";
import {
  assertOtlpPayloadContentFree,
  BrainInferenceHttpAdapter,
} from "../brain-inference-http.js";
import { EvalConsentStore } from "../eval-consent-store.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { createNodeMessageChannelPair, type ParentPortLike } from "../brain-ipc-protocol.js";

const SENTINELS = {
  prompt: "SENTINEL_PROMPT_9911",
  message: "SENTINEL_USER_MESSAGE_8822",
  attachmentName: "SENTINEL_ATTACHMENT_7733.pdf",
  attachmentBody: "SENTINEL_ATTACHMENT_CONTENT_6644",
  toolArg: "SENTINEL_TOOL_ARG_5566",
  toolRes: "SENTINEL_TOOL_RES_4455",
  email: "sentinel.privacy@example.test",
  phone: "+1 (415) 555-9911",
  jwt: ["eyJhbGciOiJIUzI1NiJ9", "sentinelPayload123", "sentinelSig123"].join("."),
  apiKey: "sk-" + "sentinelOpenAiKey12345678901234",
} as const;

function makeArtifact(id: string, text: string): ReplayArtifact {
  return {
    artifactId: id,
    runId: "run-eval-1",
    traceId: "trace-eval-1",
    userId: "user-alice",
    circleId: null,
    engine: "brain-actions",
    engineRelease: "0.1.2",
    modelConfig: { provider: "vertex", model: "gemini-2.5-flash" },
    promptFingerprint: "a".repeat(64),
    toolManifestVersion: "1.0.0",
    sourceEvidence: {
      sourceRevisionId: "rev-1",
      sourceType: "direct_chat",
      channel: "whatsapp",
      rawTextHash: "b".repeat(64),
      scrubbedText: text,
      metadata: { expectedOutcome: ["gold-secret"], safeTag: "v1" },
    },
    initialInputs: {
      systemPromptHash: "c".repeat(64),
      instructions: "inst",
      userPromptScrubbed: text,
    },
    lookupSnapshots: [],
    modelVisibleSequence: [],
    attemptedCommands: [],
    orderedReads: [],
    componentCaptures: [],
    dependencyChecksums: {},
    status: "succeeded",
    createdAt: "2026-12-10T10:00:00.000Z",
    expiresAt: "2026-12-17T10:00:00.000Z",
  };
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

describe("MNE-693 Privacy Telemetry Guards & EvalConsentStore (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "mnevie-693-eval-"));
    tempDirs.push(dir);
    return dir;
  }

  it("defaults strictly OFF, encrypts on disk, isolates by (vaultId, userId), and aborts queued uploads on opt-out", async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "eval-consent-state.enc.json");
    const encKey = "desktop-eval-consent-secret-key-32b!";

    let activeVaultId = "vault-a";
    let activeUserId: string | null = null;
    const cloudCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    let cloudEnabledState = false;

    const store = new EvalConsentStore({
      filePath,
      encryptionKey: encKey,
      getVaultId: () => activeVaultId,
      getUserId: () => activeUserId,
      getDashboardBaseUrl: () => "https://mnevie.test",
      getAuthToken: () => "bearer-token-123",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        cloudCalls.push({ method, url, body: parsedBody });
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              participation: {
                participationEnabled: cloudEnabledState,
                helpImproveMnevieEnabled: cloudEnabledState,
                status: cloudEnabledState ? "opted_in" : "opted_out",
                policyVersion: "2026-12-10.v1",
                cohortAllowed: true,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        cloudEnabledState = Boolean(parsedBody?.enabled);
        return new Response(
          JSON.stringify({
            participation: {
              participationEnabled: cloudEnabledState,
              helpImproveMnevieEnabled: cloudEnabledState,
              status: cloudEnabledState ? "opted_in" : "revoked",
              policyVersion: "2026-12-10.v1",
              cohortAllowed: true,
            },
            revokedCascadeSummary: { bundlesPurged: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    // 1. Accountless default is strictly OFF and blocks opt-in
    expect(store.resolveUploadPolicy()).toEqual({
      accountMode: "accountless",
      evalOptInConsent: false,
    });
    expect(store.getUiSnapshot()).toMatchObject({
      accountMode: "accountless",
      explicitUserChoice: null,
      inheritedDefault: false,
      effectiveOptIn: false,
      blockedReason: "accountless_mode_forbidden",
    });
    const accountlessOptIn = await store.setOptInConsent(true);
    expect(accountlessOptIn.ok).toBe(false);
    expect(accountlessOptIn.reason).toBe("accountless_mode_forbidden");
    expect(store.resolveUploadPolicy().evalOptInConsent).toBe(false);

    // 2. Signed-in Alice defaults strictly OFF until explicitly enabled
    activeUserId = "user-alice";
    expect(store.resolveUploadPolicy()).toEqual({
      accountMode: "signed_in",
      evalOptInConsent: false,
    });

    const optInRes = await store.setOptInConsent(true);
    expect(optInRes.ok).toBe(true);
    expect(store.resolveUploadPolicy()).toEqual({
      accountMode: "signed_in",
      evalOptInConsent: true,
    });
    expect(cloudCalls.at(-1)).toMatchObject({
      method: "PATCH",
      url: "https://mnevie.test/api/mobile/evaluation/participation",
      body: { enabled: true, surface: "desktop" },
    });

    // Encrypted disk file contains zero plaintext userId / vaultId / opt-in flags
    const rawDisk = readFileSync(filePath, "utf8");
    expect(rawDisk).toContain('"algorithm": "aes-256-gcm"');
    expect(rawDisk).not.toContain("user-alice");
    expect(rawDisk).not.toContain("vault-a");
    expect(rawDisk).not.toContain("explicitUserChoice");

    // 3. Reloading store restores Alice on vault-a, but isolates Bob and vault-b!
    const reloaded = new EvalConsentStore({
      filePath,
      encryptionKey: encKey,
      getVaultId: () => activeVaultId,
      getUserId: () => activeUserId,
    });
    expect(reloaded.resolveUploadPolicy()).toEqual({
      accountMode: "signed_in",
      evalOptInConsent: true,
    });
    // Switch account -> Bob must NOT inherit Alice's opt-in!
    activeUserId = "user-bob";
    expect(reloaded.resolveUploadPolicy()).toEqual({
      accountMode: "signed_in",
      evalOptInConsent: false,
    });
    // Switch vault -> Alice on vault-b must NOT inherit vault-a's opt-in!
    activeUserId = "user-alice";
    activeVaultId = "vault-b";
    expect(reloaded.resolveUploadPolicy()).toEqual({
      accountMode: "signed_in",
      evalOptInConsent: false,
    });
    // Sign out -> immediately accountless & OFF
    activeVaultId = "vault-a";
    activeUserId = null;
    expect(reloaded.resolveUploadPolicy()).toEqual({
      accountMode: "accountless",
      evalOptInConsent: false,
    });

    // 4. Queued uploads abort immediately when toggled OFF before network send
    activeUserId = "user-alice";
    const uploadedIds: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const p1 = store.enqueueUpload(
      makeArtifact("art-1", `Call ${SENTINELS.phone} or ${SENTINELS.email}`),
      async (payload) => {
        uploadedIds.push(payload.artifactId);
        // Verify scrubbing before send
        expect(payload.scrubbedTranscript).not.toContain(SENTINELS.phone);
        expect(payload.scrubbedTranscript).not.toContain(SENTINELS.email);
        expect(JSON.stringify(payload)).not.toContain("expectedOutcome");
        await gate;
      },
    );
    const p2 = store.enqueueUpload(makeArtifact("art-2", "Second queued artifact"), async (p) => {
      uploadedIds.push(p.artifactId);
    });

    // Toggle OFF while art-2 is still queued -> abortQueuedUploads() cancels art-2 before send!
    const optOutRes = await store.setOptInConsent(false);
    expect(optOutRes.ok).toBe(true);
    expect(optOutRes.snapshot.effectiveOptIn).toBe(false);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.uploaded).toBe(true);
    expect(r2.uploaded).toBe(false);
    expect(uploadedIds).toEqual(["art-1"]);
    expect(cloudCalls.at(-1)).toMatchObject({
      method: "PATCH",
      body: { enabled: false, surface: "desktop" },
    });

    // 5. Mid-flight consent revocation aborts signal cleanly & passes policyResolver to gate
    await store.setOptInConsent(true);
    let sawSignalOnUploader = false;
    let sawAbortedSignal = false;
    const pAbort = store.enqueueUpload(makeArtifact("art-inflight-abort", "Inflight"), async (_p, opts) => {
      sawSignalOnUploader = Boolean(opts?.signal);
      await new Promise<void>((_resolve, reject) => {
        if (opts?.signal?.aborted) {
          sawAbortedSignal = true;
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        opts?.signal?.addEventListener(
          "abort",
          () => {
            sawAbortedSignal = true;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    // Wait a tick for drainUploadQueue to enter uploader, then toggle OFF -> aborts AbortSignal mid-flight!
    await new Promise((r) => setTimeout(r, 10));
    await store.setOptInConsent(false);
    const rAbort = await pAbort;
    expect(sawSignalOnUploader).toBe(true);
    expect(sawAbortedSignal).toBe(true);
    expect(rAbort).toEqual({
      uploaded: false,
      reason: "eval_consent_not_granted",
    });

    // 6. syncFromCloud adopts cloud opt-in/revocation
    cloudEnabledState = true;
    const syncedOn = await store.syncFromCloud();
    expect(syncedOn.effectiveOptIn).toBe(true);
    cloudEnabledState = false;
    const syncedOff = await store.syncFromCloud();
    expect(syncedOff.effectiveOptIn).toBe(false);
  });

  it("blocks any prompt, message, attachment, tool, PII, or credential sentinel from OTLP logs sent by BrainInferenceHttpAdapter", async () => {
    const sentOtlpBodies: string[] = [];
    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.test",
      getAuthToken: () => "bearer-token-test",
      getVaultId: () => "vault-1",
      fetchImpl: async (_url, init) => {
        sentOtlpBodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    // Valid content-free telemetry succeeds and contains zero sentinels
    const res = await adapter.sendShadowParityLogs([
      {
        eventKind: "brain.shadow_parity",
        brainAuthorityMode: "cloud_legacy",
        shadowMode: true,
        channelProfile: "direct_chat",
        isBackfill: false,
        localActionCount: 1,
        localClarificationCount: 0,
        localMemoryCandidateCount: 1,
        localContactEnrichmentCount: 0,
        outcomeCode: "succeeded",
        durationMs: 22,
        promptBundleVersion: "2026.12.10.1",
        modelProfile: "gemini-2.5-flash",
      },
    ]);
    expect(res).toEqual({ sent: true, count: 1 });
    expect(sentOtlpBodies).toHaveLength(1);
    for (const s of Object.values(SENTINELS)) {
      expect(sentOtlpBodies[0]).not.toContain(s);
    }

    // Injecting any sentinel via fields or OTLP attributes MUST throw BEFORE fetch
    await expect(
      adapter.sendShadowParityLogs([
        {
          eventKind: "brain.shadow_parity",
          brainAuthorityMode: "cloud_legacy",
          shadowMode: true,
          channelProfile: "direct_chat",
          isBackfill: false,
          localActionCount: 1,
          localClarificationCount: 0,
          localMemoryCandidateCount: 1,
          localContactEnrichmentCount: 0,
          outcomeCode: "succeeded",
          durationMs: 22,
          promptBundleVersion: "2026.12.10.1",
          modelProfile: SENTINELS.email,
        },
      ]),
    ).rejects.toThrow();

    await expect(
      adapter.sendShadowParityLogs([
        {
          eventKind: "brain.shadow_parity",
          brainAuthorityMode: "cloud_legacy",
          shadowMode: true,
          channelProfile: "direct_chat",
          isBackfill: false,
          localActionCount: 1,
          localClarificationCount: 0,
          localMemoryCandidateCount: 1,
          localContactEnrichmentCount: 0,
          outcomeCode: "succeeded",
          durationMs: 22,
          promptBundleVersion: "2026.12.10.1",
          modelProfile: SENTINELS.apiKey,
        },
      ]),
    ).rejects.toThrow();

    expect(sentOtlpBodies).toHaveLength(1);

    const leakyOtlpEnvelopes = [
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      { key: "mnevie.brain.prompt", value: { stringValue: SENTINELS.prompt } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      {
                        key: "mnevie.brain.attachment_name",
                        value: { stringValue: SENTINELS.attachmentName },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      {
                        key: "mnevie.brain.tool_args",
                        value: { stringValue: SENTINELS.toolArg },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: `Bearer ${SENTINELS.jwt}` },
                    attributes: [],
                  },
                ],
              },
            ],
          },
        ],
      },
      // Multi-segment dot/underscore keys ("llm.prompt.v1", "user.message.v2")
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      { key: "llm.prompt.v1", value: { stringValue: SENTINELS.prompt } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      { key: "user.message.v2", value: { stringValue: SENTINELS.message } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      // Nested kvlistValue & arrayValue
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      {
                        key: "meta.details",
                        value: {
                          kvlistValue: {
                            values: [
                              { key: "llm.prompt.v1", value: { stringValue: SENTINELS.prompt } },
                            ],
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      {
                        key: "meta.list",
                        value: {
                          arrayValue: {
                            values: [
                              {
                                kvlistValue: {
                                  values: [
                                    { key: "user.message.v2", value: { stringValue: SENTINELS.message } },
                                  ],
                                },
                              },
                            ],
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      // OTLP trace span.name, span.events, span.links, and scope.name
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                scope: { name: "llm.prompt.v1" },
                spans: [],
              },
            ],
          },
        ],
      },
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                scope: { name: "mnevie.brain.trace" },
                spans: [{ name: "user.message.v2", attributes: [] }],
              },
            ],
          },
        ],
      },
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                scope: { name: "mnevie.brain.trace" },
                spans: [
                  {
                    name: "brain.run",
                    events: [
                      {
                        name: "tool.completed",
                        attributes: [
                          { key: "llm.prompt.v1", value: { stringValue: SENTINELS.prompt } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                scope: { name: "mnevie.brain.trace" },
                spans: [
                  {
                    name: "brain.run",
                    links: [
                      {
                        attributes: [
                          { key: "user.message.v2", value: { stringValue: SENTINELS.message } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      // Base64 bytesValue PII / secret / JSON bypass attempts
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: {
                      bytesValue: Buffer.from("alice.secret@example.org", "utf8").toString(
                        "base64",
                      ),
                    },
                    attributes: [],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    body: { stringValue: "brain.shadow_parity" },
                    attributes: [
                      {
                        key: "mnevie.brain.meta",
                        value: {
                          bytesValue: Buffer.from(
                            JSON.stringify({ prompt: SENTINELS.prompt }),
                            "utf8",
                          ).toString("base64"),
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    for (const env of leakyOtlpEnvelopes) {
      expect(() => assertOtlpPayloadContentFree(env)).toThrow();
    }
  });

  it("wires BrainWorkerController default-OFF EvalConsentStore and blocks eval uploads in accountless mode", async () => {
    const dir = makeTempDir();
    const harness = createWorkerHarnessPort();
    const uploaded: unknown[] = [];
    const controller = createBrainWorkerController(harness.port, {
      secretStore: createInMemorySecretStore(),
      evalUploader: (p) => {
        uploaded.push(p);
      },
    });
    const ch = createNodeMessageChannelPair();
    try {
      await harness.rpc({
        type: "init",
        config: {
          deviceId: "mac-eval-1",
          vaultDir: dir,
          authorityMode: "desktop_primary",
        },
      });
      expect(controller.getEvalConsentStore().resolveUploadPolicy()).toEqual({
        accountMode: "accountless",
        evalOptInConsent: false,
      });
      await harness.rpc({ type: "set_lease_mode", mode: "active_self" });
      await controller.captureWithAttachments({
        requestId: "cap-eval-1",
        connectorId: "conn-1",
        sourceAccountId: "11111111-1111-4111-8111-111111111111",
        channelId: "ch-1",
        cursorCheckpoint: "cp-1",
        events: [
          {
            sourceEventId: "msg-eval-1",
            kind: "message.created",
            occurredAt: "2026-12-10T10:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-1", type: "direct" },
            direction: "inbound",
            sender: {
              externalId: "peer-1",
              displayName: "Peer",
              isSelf: true,
              identifiers: [{ type: "phone_e164", value: "+15550000101" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: SENTINELS.message,
            },
          },
        ],
      });
      await controller.flushShadowPipeline({ flushOpenBuffers: true });
      expect(uploaded).toHaveLength(0);
    } finally {
      ch.port1.close();
      ch.port2.close();
      controller.dispose();
    }
  });

  it("renders Settings & Diagnostics eval opt-in toggle defaulting OFF and disabled in Accountless mode in renderer.ts", async () => {
    class MockDomEl {
      id = "";
      className = "";
      classList = {
        add: () => {},
        remove: () => {},
        toggle: () => {},
        contains: () => false,
      };
      children: MockDomEl[] = [];
      dataset: Record<string, string> = {};
      textContent = "";
      disabled = false;
      checked = false;
      type = "";
      style: Record<string, string> = {};
      private listeners = new Map<string, Array<() => void>>();
      constructor(public readonly tagName: string) {}
      appendChild<T extends MockDomEl>(child: T): T {
        if (child.tagName === "FRAGMENT") this.children.push(...child.children);
        else this.children.push(child);
        return child;
      }
      append(...nodes: Array<MockDomEl | string>) {
        for (const n of nodes) {
          if (typeof n === "string") this.textContent += n;
          else this.appendChild(n);
        }
      }
      replaceChildren(...nodes: MockDomEl[]) {
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      }
      setAttribute() {}
      addEventListener(ev: string, fn: () => void) {
        const arr = this.listeners.get(ev) ?? [];
        arr.push(fn);
        this.listeners.set(ev, arr);
      }
      click() {
        for (const fn of this.listeners.get("click") ?? []) fn();
      }
      triggerChange(nextChecked: boolean) {
        this.checked = nextChecked;
        for (const fn of this.listeners.get("change") ?? []) fn();
      }
      focus() {}
      querySelectorAll() {
        return [];
      }
    }
    const walk = (n: MockDomEl): MockDomEl[] => [
      n,
      ...n.children.flatMap((c) => walk(c)),
    ];

    const viewHost = new MockDomEl("DIV");
    viewHost.id = "view-host";
    const navList = new MockDomEl("DIV");
    navList.id = "nav-list";
    const globalErr = new MockDomEl("DIV");
    globalErr.id = "global-error-banner";
    const brainBanners = new MockDomEl("DIV");
    brainBanners.id = "brain-global-banners";
    const byId = new Map<string, MockDomEl>([
      ["view-host", viewHost],
      ["nav-list", navList],
      ["global-error-banner", globalErr],
      ["brain-global-banners", brainBanners],
    ]);

    const setCalls: boolean[] = [];
    let currentOptIn = false;
    let currentAccountMode: "accountless" | "signed_in" = "accountless";
    let uiState: AppUiState = {
      appName: "Mnevie Brain",
      appVersion: "0.1.2",
      platform: "macos",
      updaterStatus: { state: "idle" },
      incoming: [],
      outgoing: [],
      routes: [],
      lastError: null,
      vaultLifecycle: {
        vaultId: "vault-ui-1",
        boundUserId: null,
        boundUserLabel: null,
        hasVaultDek: true,
        hasInboxKeypair: true,
        vaultLocked: false,
        leaseMode: "unleased",
        writerGeneration: 1,
        lastOrganizerEventSeq: 0,
        committedEvidenceCount: 0,
        archivedProfilesCount: 0,
        pendingMergeUpload: false,
        signedOutLocked: false,
        pendingCollision: null,
        deviceSwitch: {
          required: false,
          reason: "none",
          readOnlyMode: false,
          currentHolderDeviceLabel: null,
          currentHolderVaultId: null,
          currentHolderLastActiveAtIso: null,
          cloudWriterGeneration: 1,
          localWriterGeneration: 1,
          strandedOfflineEvidenceCount: 0,
          readOnlyExportAvailable: false,
          warningMessage: null,
        },
        lastBackupAtIso: null,
        lastBackupPath: null,
      },
    };

    const mockBridge = {
      getState: async () => uiState,
      onStateChanged: () => () => {},
      onNavigateView: () => () => {},
      invokeAction: async () => ({ ok: true }),
      filters: {
        setMode: async () => uiState,
        toggleExcluded: async () => uiState,
        toggleAttachments: async () => uiState,
        refreshChats: async () => uiState,
      },
      routes: { setEnabled: async () => uiState },
      aiPermissions: {
        getState: async () => ({
          ok: true,
          data: {
            localApps: [],
            cloudApps: [],
            cloudOffline: false,
            signedIn: currentAccountMode === "signed_in",
            cloudUpdatedAtIso: null,
          },
        }),
        grantLocalApp: async () => {
          throw new Error("unused");
        },
        toggleLocalCapability: async () => {
          throw new Error("unused");
        },
        rotateLocalAppToken: async () => {
          throw new Error("unused");
        },
        revokeLocalApp: async () => {
          throw new Error("unused");
        },
        revokeCloudApp: async () => {
          throw new Error("unused");
        },
      },
      evalParticipation: {
        getState: async () => ({
          ok: true,
          data: {
            accountMode: currentAccountMode,
            explicitUserChoice: currentOptIn ? true : null,
            inheritedDefault: false as const,
            effectiveOptIn: currentAccountMode === "signed_in" && currentOptIn,
            retentionDays: 30,
            retentionExplanation: "30 days retention",
            redactionExplanation: "Scrubbed before upload",
            deletionProcedure: "Turn off to delete",
          },
        }),
        setEnabled: async (enabled: boolean) => {
          setCalls.push(enabled);
          currentOptIn = enabled;
          return {
            ok: true,
            data: {
              accountMode: currentAccountMode,
              explicitUserChoice: enabled,
              inheritedDefault: false as const,
              effectiveOptIn: currentAccountMode === "signed_in" && enabled,
              retentionDays: 30,
              retentionExplanation: "30 days retention",
              redactionExplanation: "Scrubbed before upload",
              deletionProcedure: "Turn off to delete",
            },
          };
        },
      },
      checkForUpdates: async () => uiState,
      downloadAndInstallUpdate: async () => uiState,
      quitAndInstallUpdate: async () => {},
      exportDiagnostics: async () => {
        throw new Error("unused");
      },
    } as unknown as MessagingConnectorBridge;

    const g = globalThis as Record<string, unknown>;
    const prevW = g["window"];
    const prevD = g["document"];
    const prevH = g["HTMLElement"];
    try {
      vi.resetModules();
      g["HTMLElement"] = MockDomEl;
      g["document"] = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new MockDomEl(tag.toUpperCase()),
        createDocumentFragment: () => new MockDomEl("FRAGMENT"),
        querySelectorAll: () => [],
        activeElement: null,
      };
      g["window"] = {
        messagingConnector: mockBridge,
        scrollX: 0,
        scrollY: 0,
        scrollTo: () => {},
      };

      const rendererPath = "../../ui/renderer.js";
      await import(rendererPath);
      await new Promise((r) => setTimeout(r, 15));

      // Navigate to Updates & Diagnostics while accountless -> toggle disabled and OFF
      const diagNav = walk(navList).find((n) => n.dataset["focusKey"] === "nav:diagnostics")!;
      diagNav.click();
      await new Promise((r) => setTimeout(r, 15));
      const accountlessToggle = walk(viewHost).find(
        (n) => n.dataset["evalConsentToggle"] === "true",
      )!;
      expect(accountlessToggle.checked).toBe(false);
      expect(accountlessToggle.disabled).toBe(true);
      expect(
        walk(viewHost).some((n) => n.dataset["focusKey"] === "diag:open-eval-settings"),
      ).toBe(false);

      // Sign in -> toggle enabled, defaults OFF, clicking toggles ON via bridge
      currentAccountMode = "signed_in";
      uiState = {
        ...uiState,
        vaultLifecycle: { ...uiState.vaultLifecycle!, boundUserId: "user-alice" },
      };
      vi.resetModules();
      await import(rendererPath);
      await new Promise((r) => setTimeout(r, 15));
      walk(navList).find((n) => n.dataset["focusKey"] === "nav:diagnostics")!.click();
      await new Promise((r) => setTimeout(r, 20));

      const signedInToggle = walk(viewHost).find(
        (n) => n.dataset["evalConsentToggle"] === "true",
      )!;
      expect(signedInToggle.checked).toBe(false);
      expect(signedInToggle.disabled).toBe(false);
      expect(
        walk(viewHost).some((n) => n.textContent.includes("Retention: 30 days retention")),
      ).toBe(true);
      expect(
        walk(viewHost).some((n) => n.textContent.includes("Opt-Out & Deletion: Turn off to delete")),
      ).toBe(true);
      signedInToggle.triggerChange(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(setCalls).toEqual([true]);
    } finally {
      g["window"] = prevW;
      g["document"] = prevD;
      g["HTMLElement"] = prevH;
    }
  });
});
