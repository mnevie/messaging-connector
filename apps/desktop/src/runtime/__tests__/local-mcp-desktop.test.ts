import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  APP_CAPABILITIES,
  UNTRUSTED_EVIDENCE_TRUST_LEVEL,
} from "@mnevie/brain-context";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentPortLike, WorkerProcessTransport } from "../brain-ipc-protocol.js";
import { BrainWorkerHost } from "../brain-worker-host.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { startDesktopHostService } from "../desktop-host-service.js";
import { runLocalMcpStdioBridge } from "../local-mcp-stdio.js";
import { OrganizerProfileSyncManager } from "../organizer-profile-sync.js";

const BASE_TIME = "2026-12-08T14:00:00.000Z";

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

function createStubIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: id,
      subtitle: "Stub",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<IncomingConnectorInstance> {
      return {
        async start() {},
        async stop() {},
        getSnapshot: () => ({
          status: "connected",
          statusLabel: "Connected",
          uiView: { overviewCard: { metrics: [] }, sections: [] },
        }),
        onStateChanged: () => () => {},
        onEvents: () => () => {},
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function createStubOutgoingPlugin(): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "mnevie",
      direction: "outgoing",
      displayName: "Mnevie Cloud",
      subtitle: "Stub",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<OutgoingConnectorInstance> {
      return {
        async start() {},
        async stop() {},
        async ingest() {},
        getSnapshot: () => ({
          status: "connected",
          statusLabel: "Connected",
          uiView: { overviewCard: { metrics: [] }, sections: [] },
        }),
        onStateChanged: () => () => {},
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function sealRsaPendingItem(publicKeyPem: string, payloadObj: Record<string, unknown>) {
  const dek = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
  const ct = Buffer.concat([
    cipher.update(JSON.stringify(payloadObj), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const wrappedDek = crypto.publicEncrypt(
    {
      key: crypto.createPublicKey(publicKeyPem),
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    dek,
  );
  const payloadSha256 = crypto.createHash("sha256").update(ct).digest("hex");
  return {
    encryptionAlgorithm: "rsa-oaep-256-aes-256-gcm",
    ciphertextB64: ct.toString("base64"),
    wrappedDek: wrappedDek.toString("base64"),
    nonce: nonce.toString("base64"),
    payloadSha256,
  };
}

describe("MNE-688 Full BrainWorker + ChaCha20 SQLite + Local MCP Loopback & stdio Integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mne-688-sqlite-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("wires BrainWorkerHost IPC -> ChaCha20 SQLite Vault -> 127.0.0.1 HTTP + stdio bridge with offline read-only and leased capture", async () => {
    const dir = makeTempDir();
    const vaultDir = path.join(dir, "vault");
    const hostDir = path.join(dir, "host");
    const secretStore = createInMemorySecretStore();
    const nowMs = Date.parse(BASE_TIME);

    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const worker = createBrainWorkerController(workerPort, {
      secretStore,
      now: () => nowMs,
    });
    const brainHost = new BrainWorkerHost({
      transport: hostTransport,
      secretStore,
    });

    await brainHost.waitUntilReady();
    await brainHost.init({
      deviceId: "desktop-mcp-test-1",
      vaultDir,
      useSqliteVault: true,
    });

    // Seed an accountless SQLite Vault capture & person directly via BrainWorkerController
    await worker.captureWithAttachments({
      requestId: "req_seed_1",
      connectorId: "whatsapp",
      sourceAccountId: "acct_wa",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_1",
      events: [
        {
          sourceEventId: "wa_seed_1",
          kind: "message.created",
          occurredAt: BASE_TIME,
          mode: "live",
          conversation: {
            externalId: "chat_elena",
            type: "direct",
            title: "Elena Rostova",
          },
          direction: "inbound",
          sender: {
            externalId: "+15550007777",
            displayName: "Elena Rostova",
            identifiers: [{ type: "phone_e164", value: "+15550007777" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Meeting at Pine St Clinic at 2pm",
          },
          revision: 1,
        },
      ],
    });
    const activeStorage = worker.getActiveStoragePort();
    await activeStorage.people.upsert({
      id: "person_elena",
      displayName: "Elena Rostova",
      emails: ["elena@example.com"],
      phones: ["+15550007777"],
      relationshipLabel: "friend",
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    });

    const config: ConnectorAppConfig = {
      incoming: [{ id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} }],
      outgoing: [{ id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} }],
      routes: [{ incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true }],
    };

    const service = await startDesktopHostService({
      userDataDir: hostDir,
      connectorsConfig: config,
      platformKind: "macos",
      localMcpPort: 0,
      localMcpDelegate: {
        listAuthorizedTools: (p) => brainHost.localMcpListTools(p),
        invokeTool: (p) => brainHost.localMcpCallTool(p),
      },
      onLocalAppGrantsChanged: async (grants) => {
        await brainHost.syncLocalAppGrants([...grants]);
      },
      pluginOverrides: {
        "@mnevie/synthetic-in": createStubIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createStubOutgoingPlugin(),
      },
    });

    try {
      const endpoint = service.getLocalMcpEndpoint();
      expect(endpoint.running).toBe(true);

      const granted = await service.aiPermissions.grantLocalApp({
        clientId: "stdio-sqlite-app",
        appName: "Stdio SQLite App",
        capabilities: [...APP_CAPABILITIES],
      });
      const token = granted.issuedToken!.token;

      // 1. Run full stdio stream bridge against 127.0.0.1 while Vault is accountless & unleased
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdoutLines: string[] = [];
      let buffer = "";
      stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const p of parts) {
          if (p.trim()) stdoutLines.push(p);
        }
      });

      const bridgeDone = runLocalMcpStdioBridge({
        mcpUrl: endpoint.mcpUrl!,
        token,
        stdin,
        stdout,
        stderr,
      });

      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "people_search", arguments: { query: "Elena" } },
        })}\n`,
      );
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory_get_conversation_thread",
            arguments: { contextExternalId: "chat_elena" },
          },
        })}\n`,
      );
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "memory_capture",
            arguments: { content: "Accountless write should be rejected" },
          },
        })}\n`,
      );
      stdin.end();
      await bridgeDone;

      expect(stdoutLines).toHaveLength(3);
      const r1 = JSON.parse(stdoutLines[0]!);
      const r2 = JSON.parse(stdoutLines[1]!);
      const r3 = JSON.parse(stdoutLines[2]!);

      expect(r1.result.structuredContent.data.candidates[0].personId).toBe("person_elena");
      expect(r2.result.structuredContent.data.messages).toHaveLength(1);
      expect(r2.result.structuredContent.data.messages[0].trustLevel).toBe(
        UNTRUSTED_EVIDENCE_TRUST_LEVEL,
      );
      expect(r3.result.isError).toBe(true);
      expect(r3.result.structuredContent.errorCode).toBe("read_only_vault");

      // 2. Bind user + acquire active writer lease -> memory_capture succeeds via SQLite & IPC
      await brainHost.evaluateSignInBinding({
        userId: "user_1",
        userLabel: "user@example.com",
        cloudActiveVaultId: null,
      });
      await brainHost.setLeaseMode("active_self", 2);

      const capResp = await fetch(endpoint.mcpUrl!, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "memory_capture",
            arguments: {
              content: "Leased capture persisted in ChaCha20 SQLite",
              title: "Leased Note",
              clientRequestId: "sqlite_leased_1",
            },
          },
        }),
      });
      expect(capResp.status).toBe(200);
      const capJson = (await capResp.json()) as {
        result: { isError?: boolean; structuredContent: { data: { captureId: string; status: string } } };
      };
      expect(capJson.result.isError).toBeUndefined();
      expect(capJson.result.structuredContent.data.status).toBe("accepted");
      const captureId = capJson.result.structuredContent.data.captureId;

      // Verify exact capture round-trip via memory_get_capture
      const getCapResp = await fetch(endpoint.mcpUrl!, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "memory_get_capture",
            arguments: { captureId },
          },
        }),
      });
      const getCapJson = (await getCapResp.json()) as {
        result: { structuredContent: { data: { capture: { text: string; trustLevel: string } } } };
      };
      expect(getCapJson.result.structuredContent.data.capture.text).toBe(
        "Leased capture persisted in ChaCha20 SQLite",
      );
      expect(getCapJson.result.structuredContent.data.capture.trustLevel).toBe(
        UNTRUSTED_EVIDENCE_TRUST_LEVEL,
      );
    } finally {
      await service.stop();
      await brainHost.stop();
      worker.dispose();
    }
  });

  it("drains Option A memory_correction and research_link items from Cloud encrypted pending inbox in OrganizerProfileSyncManager", async () => {
    const dir = makeTempDir();
    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const worker = createBrainWorkerController(workerPort, {
      secretStore: createInMemorySecretStore(),
      now: () => Date.parse(BASE_TIME),
    });
    const brainHost = new BrainWorkerHost({
      transport: hostTransport,
      secretStore: createInMemorySecretStore(),
    });
    await brainHost.waitUntilReady();
    await brainHost.init({
      deviceId: "dev_sync_opt_a",
      vaultDir: path.join(dir, "vault"),
      useSqliteVault: false,
    });

    const storage = worker.getActiveStoragePort();
    await storage.facts.upsert({
      id: "fact_office",
      subjectId: "self",
      predicate: "works_at",
      objectValue: "Old Corp",
      confidence: 0.9,
      evidenceIds: ["ev_seed"],
      status: "active",
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    });

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const sealedEdit = sealRsaPendingItem(publicKey, {
      kind: "memory_correction",
      itemId: "pending_mc_1",
      occurredAt: BASE_TIME,
      action: "edit",
      targetKind: "fact",
      targetId: "fact_office",
      subjectId: "self",
      predicate: "works_at",
      objectValue: "New Studio",
    });

    const sealedLink = sealRsaPendingItem(publicKey, {
      kind: "research_link",
      itemId: "pending_rl_1",
      occurredAt: BASE_TIME,
      url: "https://example.com/local-mcp-spec",
      title: "Local MCP Architecture",
      note: "Zero-knowledge loopback spec",
      tags: ["mcp", "vault"],
    });

    const ackedBodies: unknown[] = [];
    const syncMgr = new OrganizerProfileSyncManager(
      {
        deviceId: "dev_sync_opt_a",
        apiBaseUrl: "https://cloud.example.com",
      },
      {
        storage,
        getAuthToken: () => "tok_sync",
        getInboxPrivateKeyPem: () => privateKey,
        getVaultId: () => "vault_sync_1",
        getWriterGeneration: () => 1,
        now: () => Date.parse(BASE_TIME),
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes("/api/mobile/brain/inbox?")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    itemId: "pending_mc_1",
                    organizerEventSeq: 10,
                    kind: "memory_correction",
                    ...sealedEdit,
                    occurredAt: BASE_TIME,
                    receivedAt: BASE_TIME,
                  },
                  {
                    itemId: "pending_rl_1",
                    organizerEventSeq: 11,
                    kind: "research_link",
                    ...sealedLink,
                    occurredAt: BASE_TIME,
                    receivedAt: BASE_TIME,
                  },
                ],
                hasMore: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/api/mobile/brain/inbox/ack")) {
            ackedBodies.push(JSON.parse(String(init?.body ?? "{}")));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      },
    );

    try {
      const drained = await syncMgr.drainPendingInbox({ afterSeq: 0 });
      expect(drained.fetchedCount).toBe(2);
      expect(drained.consumedCount).toBe(2);
      expect(drained.highestSeq).toBe(11);
      expect(drained.acked).toBe(true);
      expect(ackedBodies).toHaveLength(1);

      expect((await storage.facts.get("fact_office"))?.objectValue).toBe("New Studio");
      const eps = await storage.episodes.list();
      expect(eps.some((e) => e.title === "Local MCP Architecture")).toBe(true);
    } finally {
      syncMgr.dispose();
      await brainHost.stop();
      worker.dispose();
    }
  });
});
