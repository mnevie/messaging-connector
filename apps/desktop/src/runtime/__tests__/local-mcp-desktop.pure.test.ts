import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  APP_CAPABILITIES,
  AppGrantRecordSchema,
  LOCAL_MCP_TOOL_NAMES,
  UNTRUSTED_EVIDENCE_TRUST_LEVEL,
} from "@mnevie/brain-context";
import { createInMemoryBrainPortsBundle } from "@mnevie/brain-ports/stubs";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import {
  SecretStoreUnavailableError,
  createInMemorySecretStore,
} from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import { registerControlWindowIpcHandlers, type IpcMainLike } from "../../ui/control-window.js";
import {
  AI_PERMISSIONS_ENC_FILE,
  createAiPermissionsStore,
} from "../ai-permissions-store.js";
import { createBrainWorkerContext } from "../brain-worker-context.js";
import { startDesktopHostService } from "../desktop-host-service.js";
import {
  createLocalMcpStdioBridge,
  resolveLoopbackMcpUrl,
  runLocalMcpStdioBridge,
} from "../local-mcp-stdio.js";

const BASE_TIME = "2026-12-08T12:00:00.000Z";

function createStubIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: id,
      subtitle: "Pure stub",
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
      subtitle: "Pure stub",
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

function createStubIpcMain(): {
  ipc: IpcMainLike;
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
} {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    ipc: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    },
    handlers,
  };
}

describe("MNE-688 Local Desktop MCP (127.0.0.1 + stdio + AiPermissionsStore fail-closed)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mne-688-pure-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("keeps AppGrantRecordSchema.strict() intact, hashes localTokens without plaintext storage, and fails closed in Electron runtime", async () => {
    // 1. AppGrantRecordSchema.strict() remains strict (H5)
    expect(() =>
      AppGrantRecordSchema.parse({
        clientId: "c1",
        appName: "Test",
        capabilities: ["read_memories"],
        revokedAt: null,
        createdAt: BASE_TIME,
        updatedAt: BASE_TIME,
        tokenSha256: "should-not-exist-on-grant",
      }),
    ).toThrow();

    // 2. Fail-closed key protection in Electron runtime (no plaintext ai-permissions.key fallback)
    const electronDir = makeTempDir();
    const failClosedStore = createAiPermissionsStore({
      userDataDir: electronDir,
      isElectron: () => true,
    });
    await expect(
      failClosedStore.grantLocalApp({
        clientId: "electron-app",
        appName: "Electron Fail Closed",
        capabilities: ["read_memories"],
      }),
    ).rejects.toBeInstanceOf(SecretStoreUnavailableError);
    expect(fs.existsSync(path.join(electronDir, "ai-permissions.key"))).toBe(false);

    // 3. Separate hashed localTokens map + immediate token rotation & revocation
    const userDataDir = makeTempDir();
    const secretStore = createInMemorySecretStore();
    const store = createAiPermissionsStore({
      userDataDir,
      secretStore,
      isElectron: () => true,
    });

    await store.grantLocalApp({
      clientId: "claude-local",
      appName: "Claude Desktop",
      capabilities: ["read_memories", "read_original_evidence"],
    });
    const issued1 = await store.issueLocalAppToken("claude-local");
    expect(issued1.token).toMatch(/^mnevie_loc_/);

    // Raw token MUST NEVER appear in encrypted file or metadata
    const rawEnc = fs.readFileSync(path.join(userDataDir, AI_PERMISSIONS_ENC_FILE), "utf8");
    expect(rawEnc).not.toContain(issued1.token);

    const verified1 = await store.verifyLocalAppBearerToken(issued1.token);
    expect(verified1.ok).toBe(true);
    if (verified1.ok) {
      expect(verified1.clientId).toBe("claude-local");
    }

    // Rotate invalidates previous token immediately
    const issued2 = await store.issueLocalAppToken("claude-local");
    expect(issued2.token).not.toBe(issued1.token);
    expect((await store.verifyLocalAppBearerToken(issued1.token)).ok).toBe(false);
    expect((await store.verifyLocalAppBearerToken(issued2.token)).ok).toBe(true);

    // Revoking local app synchronizes localTokens.revokedAt and rejects immediately
    await store.revokeLocalApp("claude-local");
    const afterRevoke = await store.verifyLocalAppBearerToken(issued2.token);
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) {
      expect(afterRevoke.status).toBe(403);
      expect(["token_revoked", "capability_revoked"]).toContain(afterRevoke.code);
    }
  });

  it("refuses non-loopback URLs in stdio bridge and returns clean JSON-RPC error when Desktop is offline", async () => {
    expect(() =>
      resolveLoopbackMcpUrl({ mcpUrl: "http://198.51.100.10:39175/mcp" }),
    ).toThrow(/loopback/i);
    expect(() =>
      resolveLoopbackMcpUrl({ mcpUrl: "https://example.com/mcp" }),
    ).toThrow(/loopback/i);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outChunks: string[] = [];
    stdout.on("data", (c) => outChunks.push(c.toString("utf8")));

    const bridgePromise = runLocalMcpStdioBridge({
      port: 59999,
      token: "mnevie_loc_offline_test",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
      stdin,
      stdout,
      stderr,
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
    stdin.end();
    await bridgePromise;

    const stdoutText = outChunks.join("");
    const lines = stdoutText.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: {
        code: -32000,
        data: { errorCode: "desktop_mcp_offline" },
      },
    });
  });

  it("serves Local MCP over 127.0.0.1 and stdio offline/accountless, blocks writes unless leased, and revokes on next request", async () => {
    const userDataDir = makeTempDir();
    const nowMs = Date.parse(BASE_TIME);
    const bundle = createInMemoryBrainPortsBundle({ now: () => nowMs });

    let accessState = {
      accountStatus: "accountless" as "accountless" | "signed_in",
      leaseStatus: "unleased" as "unleased" | "active_self" | "superseded_other",
      canWrite: false,
      readOnly: true,
      captureEnabled: true,
    };

    const brainContext = createBrainWorkerContext({
      getStorage: () => bundle.storage,
      getSearchIndex: () => bundle.searchIndex,
      vaultCaptureEndpoint: bundle.vaultCapture,
      resolveAccessState: () => accessState,
      now: () => nowMs,
    });

    // Seed offline accountless Vault data
    await bundle.storage.people.upsert({
      id: "person_sam",
      displayName: "Sam Chen",
      emails: ["sam@example.com"],
      phones: ["+15550004444"],
      relationshipLabel: "sibling",
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    });
    await bundle.storage.facts.upsert({
      id: "fact_sam_place",
      subjectId: "place_library",
      predicate: "name",
      objectValue: "Central Library",
      confidence: 0.95,
      evidenceIds: ["ev_1"],
      status: "active",
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    });
    const capRes = await bundle.storage.commitVaultCaptureBatch({
      connectorId: "ai_capture",
      sourceAccountId: "ai_capture_local",
      channelId: "ai_capture",
      cursorCheckpoint: "cur_1",
      events: [
        {
          sourceEventId: "src_cap_1",
          kind: "message.created",
          occurredAt: BASE_TIME,
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Note" },
          direction: "inbound",
          sender: {
            externalId: "seed",
            displayName: "Seed",
            identifiers: [{ type: "provider_user_id", value: "ai_capture:seed" }],
          },
          message: {
            transport: "imessage",
            contentType: "text",
            text: "Remember gate code 4821",
          },
          revision: 1,
        },
      ],
    });
    const seededEvidenceId = capRes.committedEvidenceIds[0]!;

    const config: ConnectorAppConfig = {
      incoming: [{ id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} }],
      outgoing: [{ id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} }],
      routes: [{ incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true }],
    };

    const service = await startDesktopHostService({
      userDataDir,
      connectorsConfig: config,
      platformKind: "macos",
      localMcpPort: 0,
      localMcpDelegate: {
        listAuthorizedTools: (p) => brainContext.listAuthorizedTools(p),
        invokeTool: (p) => brainContext.invokeTool(p),
      },
      pluginOverrides: {
        "@mnevie/synthetic-in": createStubIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createStubOutgoingPlugin(),
      },
    });

    try {
      const endpoint = service.getLocalMcpEndpoint();
      expect(endpoint.running).toBe(true);
      expect(endpoint.host).toBe("127.0.0.1");
      expect(endpoint.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

      const { ipc, handlers } = createStubIpcMain();
      registerControlWindowIpcHandlers(service, ipc);

      // Register local app over Settings IPC -> receives one-time Bearer token
      const grantRes = (await handlers.get("mc:ai-permissions:grant-local")!(
        {},
        {
          clientId: "cursor-local",
          appName: "Cursor Local",
          capabilities: [...APP_CAPABILITIES],
        },
      )) as {
        ok: boolean;
        issuedToken?: { clientId: string; token: string };
        data: { localMcp?: { running: boolean; mcpUrl: string | null } };
      };
      expect(grantRes.ok).toBe(true);
      expect(grantRes.data.localMcp?.running).toBe(true);
      const token = grantRes.issuedToken!.token;
      expect(token).toMatch(/^mnevie_loc_/);

      // 1. DNS-rebinding Host header rejected with 403
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: endpoint.port!,
            path: "/mcp",
            method: "POST",
            headers: {
              host: "attacker.example.com",
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      });
      expect(rebindStatus).toBe(403);

      // 2. stdio bridge forwards over 127.0.0.1 completely offline & accountless (zero non-JSON-RPC bytes on stdout)
      const stdioBridge = createLocalMcpStdioBridge({
        mcpUrl: endpoint.mcpUrl!,
        token,
      });

      const listLine = await stdioBridge.forwardLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );
      const listJson = JSON.parse(listLine!) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.map((t) => t.name)).toEqual([...LOCAL_MCP_TOOL_NAMES]);

      const peopleLine = await stdioBridge.forwardLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "people_search", arguments: { query: "Sam" } },
        }),
      );
      expect(JSON.parse(peopleLine!).result.structuredContent.data.candidates[0].personId).toBe(
        "person_sam",
      );

      const placesLine = await stdioBridge.forwardLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "places_search", arguments: { query: "Central" } },
        }),
      );
      expect(JSON.parse(placesLine!).result.structuredContent.data.places[0].placeId).toBe(
        "place_library",
      );

      const getCapLine = await stdioBridge.forwardLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "memory_get_capture", arguments: { captureId: seededEvidenceId } },
        }),
      );
      const getCapParsed = JSON.parse(getCapLine!);
      expect(getCapParsed.result.structuredContent.data.capture.text).toBe(
        "Remember gate code 4821",
      );
      expect(getCapParsed.result.structuredContent.data.capture.trustLevel).toBe(
        UNTRUSTED_EVIDENCE_TRUST_LEVEL,
      );

      // 3. memory_capture blocked cleanly in read-only accountless/unleased mode
      const writeBlockedLine = await stdioBridge.forwardLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "memory_capture", arguments: { content: "Blocked note" } },
        }),
      );
      const writeBlocked = JSON.parse(writeBlockedLine!);
      expect(writeBlocked.result.isError).toBe(true);
      expect(writeBlocked.result.structuredContent.errorCode).toBe("read_only_vault");

      // 4. Signed-in + active lease allows memory_capture
      accessState = {
        accountStatus: "signed_in",
        leaseStatus: "active_self",
        canWrite: true,
        readOnly: false,
        captureEnabled: true,
      };
      const writeOkLine = await stdioBridge.forwardLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "memory_capture",
            arguments: { content: "Allowed leased note", clientRequestId: "leased_1" },
          },
        }),
      );
      const writeOk = JSON.parse(writeOkLine!);
      expect(writeOk.result.isError).toBeUndefined();
      expect(writeOk.result.structuredContent.data.status).toBe("accepted");

      // 5. Token rotation via IPC invalidates old token & activates new token
      const rotateRes = (await handlers.get("mc:ai-permissions:rotate-local-token")!(
        {},
        "cursor-local",
      )) as { ok: boolean; issuedToken?: { token: string } };
      expect(rotateRes.ok).toBe(true);
      const rotatedToken = rotateRes.issuedToken!.token;

      const oldTokErr = await stdioBridge.forwardLine(
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      );
      expect(JSON.parse(oldTokErr!).error).toBeDefined();

      const rotatedBridge = createLocalMcpStdioBridge({
        mcpUrl: endpoint.mcpUrl!,
        token: rotatedToken,
      });
      const newTokOk = await rotatedBridge.forwardLine(
        JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
      );
      expect(JSON.parse(newTokOk!).result).toEqual({});

      // 6. Immediate revocation via IPC rejects the very next request
      await handlers.get("mc:ai-permissions:revoke-local")!({}, "cursor-local");
      const revokedErr = await rotatedBridge.forwardLine(
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      );
      expect(JSON.parse(revokedErr!).error.data.errorCode).toBe("token_revoked");
    } finally {
      await service.stop();
    }
  });
});
