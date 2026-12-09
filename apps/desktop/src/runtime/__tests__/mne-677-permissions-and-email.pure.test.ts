import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { APP_CAPABILITIES } from "@mnevie/brain-context";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import { registerControlWindowIpcHandlers, type IpcMainLike } from "../../ui/control-window.js";
import { DESKTOP_APP_CAPABILITIES } from "../../ui/ipc-types.js";
import {
  AI_PERMISSIONS_ENC_FILE,
  createAiPermissionsStore,
} from "../ai-permissions-store.js";
import { startDesktopHostService } from "../desktop-host-service.js";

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

describe("MNE-677 AI permissions store & desktop email forwarding IPC (pure)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-677-pure-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("supports all 6 capabilities, encrypts local grants at rest, and enforces immediate offline revocation on the very next request", async () => {
    expect([...DESKTOP_APP_CAPABILITIES]).toEqual([...APP_CAPABILITIES]);
    expect(APP_CAPABILITIES).toEqual([
      "read_memories",
      "read_original_evidence",
      "contribute_memory",
      "read_organizer",
      "manage_organizer",
      "access_shared_spaces",
    ]);

    const userDataDir = makeTempDir();
    const secretStore = createInMemorySecretStore();
    let clock = 1_760_000_000_000;

    const store1 = createAiPermissionsStore({
      userDataDir,
      secretStore,
      now: () => (clock += 100),
    });

    const granted = await store1.grantLocalApp({
      clientId: "local-claude-desktop",
      appName: "Claude Desktop (Local)",
      capabilities: [...APP_CAPABILITIES],
    });
    expect(granted.capabilities).toHaveLength(6);
    expect(granted.revokedAt).toBeNull();

    // Encrypted file on disk must not leak raw app names or capability tokens.
    const encFile = path.join(userDataDir, AI_PERMISSIONS_ENC_FILE);
    expect(fs.existsSync(encFile)).toBe(true);
    const rawDisk = fs.readFileSync(encFile, "utf8");
    expect(rawDisk).not.toContain("Claude Desktop (Local)");
    expect(rawDisk).not.toContain("access_shared_spaces");
    expect(JSON.parse(rawDisk)).toMatchObject({ v: 1, alg: "aes-256-gcm" });

    // Reopening from encrypted disk with the same SecretStore offline works without Cloud.
    const store2 = createAiPermissionsStore({
      userDataDir,
      secretStore,
      now: () => (clock += 100),
    });
    const beforeRevoke = await store2.checkAuthorization({
      clientId: "local-claude-desktop",
      requiredCapabilities: ["read_memories", "access_shared_spaces"],
    });
    expect(beforeRevoke.allowed).toBe(true);

    // Toggle one capability off offline and verify immediate enforcement.
    await store2.toggleLocalCapability({
      clientId: "local-claude-desktop",
      capability: "access_shared_spaces",
      enabled: false,
    });
    const afterToggle = await store2.checkAuthorization({
      clientId: "local-claude-desktop",
      requiredCapabilities: ["access_shared_spaces"],
    });
    expect(afterToggle.allowed).toBe(false);
    expect(afterToggle.error).toBe("capability_denied");

    const stillAllowed = await store2.checkAuthorization({
      clientId: "local-claude-desktop",
      requiredCapabilities: ["read_memories"],
    });
    expect(stillAllowed.allowed).toBe(true);

    // Revoke client offline and verify immediate rejection on the very next request
    // even from another store instance reading the encrypted file (offline).
    const revoked = await store2.revokeLocalApp("local-claude-desktop");
    expect(revoked?.revokedAt).not.toBeNull();

    const nextRequestSameStore = await store2.checkAuthorization({
      clientId: "local-claude-desktop",
      requiredCapabilities: ["read_memories"],
    });
    expect(nextRequestSameStore.allowed).toBe(false);
    expect(nextRequestSameStore.error).toBe("capability_revoked");

    const nextRequestReloaded = await store1.checkAuthorization({
      clientId: "local-claude-desktop",
      requiredCapabilities: ["read_memories"],
    });
    expect(nextRequestReloaded.allowed).toBe(false);
    expect(nextRequestReloaded.error).toBe("capability_revoked");
  });

  it("enforces mandatory Resend retention disclosure before calling Cloud email forwarding APIs and tracks quota/rotate/pause/quarantine + IPC", async () => {
    const userDataDir = makeTempDir();
    const fetchCalls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];

    let serverDto: Record<string, unknown> = {
      enabled: false,
      paused: false,
      resendRetentionAcceptedAt: null,
      forwardingAddress: null,
      verifiedAccountEmail: "alex@example.com",
      excludedSenders: [],
      dailyCap: 150,
      quotaMeter: {
        used: 0,
        limit: 150,
        remaining: 150,
        warning: false,
        exceeded: false,
      },
      quarantineCount: 2,
      quarantineRecords: [
        {
          id: "quar-1",
          senderEmail: "unverified@example.com",
          reason: "sender_not_verified",
          subjectPreview: "Flight receipt",
          dismissedAt: null,
          expiresAt: "2026-12-16T00:00:00.000Z",
          createdAt: "2026-12-09T00:00:00.000Z",
        },
        {
          id: "quar-2",
          senderEmail: "other@example.com",
          reason: "spf_fail",
          subjectPreview: "Receipt",
          dismissedAt: null,
          expiresAt: "2026-12-16T00:00:00.000Z",
          createdAt: "2026-12-09T01:00:00.000Z",
        },
      ],
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      fetchCalls.push({
        url,
        method,
        body: typeof init?.body === "string" ? init.body : undefined,
        auth: headers.get("Authorization") ?? undefined,
      });

      if (url.endsWith("/api/connectors/email") && method === "GET") {
        return new Response(JSON.stringify(serverDto), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/connectors/email") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          resendRetentionAccepted?: boolean;
        };
        if (body.resendRetentionAccepted !== true) {
          return new Response(JSON.stringify({ error: "resend_disclosure_required" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        serverDto = {
          ...serverDto,
          enabled: true,
          paused: false,
          resendRetentionAcceptedAt: "2026-12-09T02:00:00.000Z",
          forwardingAddress: {
            id: "fwd-1",
            forwardingAddress: "fwd_token_one@mail.example.com",
            status: "active",
            excludedSenders: [],
            dailyCap: 150,
            processedCountToday: 124,
            processedCountDate: "2026-12-09",
            resendRetentionAcceptedAt: "2026-12-09T02:00:00.000Z",
            lastEmailReceivedAt: null,
            rotatedAt: null,
          },
          quotaMeter: {
            used: 124,
            limit: 150,
            remaining: 26,
            warning: true,
            exceeded: false,
          },
        };
        return new Response(JSON.stringify(serverDto), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/connectors/email/rotate") && method === "POST") {
        serverDto = {
          ...serverDto,
          forwardingAddress: {
            ...(serverDto["forwardingAddress"] as Record<string, unknown>),
            forwardingAddress: "fwd_token_rotated@mail.example.com",
            processedCountToday: 150,
            rotatedAt: "2026-12-09T02:05:00.000Z",
          },
          todayStats: {
            dailyCap: 150,
            processedCount: 150,
            remainingToday: 0,
            quarantinedCount: 2,
          },
          quotaWarning: {
            exceededToday: true,
          },
        };
        return new Response(JSON.stringify(serverDto), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/connectors/email") && method === "PATCH") {
        const patch = JSON.parse(String(init?.body ?? "{}")) as {
          status?: "active" | "paused" | "disabled";
          excludedSenders?: string[];
        };
        const prevAddr = (serverDto["forwardingAddress"] ?? {}) as Record<string, unknown>;
        serverDto = {
          ...serverDto,
          paused: patch.status === "paused",
          enabled: patch.status !== "disabled",
          excludedSenders: patch.excludedSenders ?? serverDto["excludedSenders"],
          forwardingAddress: {
            ...prevAddr,
            status: patch.status ?? prevAddr["status"],
            excludedSenders: patch.excludedSenders ?? prevAddr["excludedSenders"],
          },
        };
        return new Response(JSON.stringify(serverDto), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    };

    const config: ConnectorAppConfig = {
      incoming: [{ id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} }],
      outgoing: [{ id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} }],
      routes: [{ incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true }],
    };

    const service = await startDesktopHostService({
      userDataDir,
      connectorsConfig: config,
      platformKind: "macos",
      fetchImpl,
      cloudAuthResolver: async () => ({
        authBaseUrl: "https://cloud.example.com",
        accessToken: "bearer_test_tok",
      }),
      pluginOverrides: {
        "@mnevie/synthetic-in": createStubIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createStubOutgoingPlugin(),
      },
    });

    try {
      const { ipc, handlers } = createStubIpcMain();
      registerControlWindowIpcHandlers(service, ipc);

      // 1. Missing Resend disclosure MUST fail locally before any network call.
      const blocked = await service.emailForwarding.enable({ resendRetentionAccepted: false });
      expect(blocked.ok).toBe(false);
      expect(blocked.errorCode).toBe("resend_retention_not_accepted");
      expect(fetchCalls).toHaveLength(0);

      // IPC handler also rejects non-boolean / false disclosure cleanly.
      const ipcBlocked = (await handlers.get("mc:email-forwarding:enable")!(
        {},
        { resendRetentionAccepted: false },
      )) as { ok: boolean; errorCode?: string };
      expect(ipcBlocked.ok).toBe(false);
      expect(ipcBlocked.errorCode).toBe("resend_retention_not_accepted");

      // 2. Enabling with accepted disclosure calls POST /api/connectors/email and syncs emailQuota (>= 120 warning).
      const enabled = (await handlers.get("mc:email-forwarding:enable")!(
        {},
        { resendRetentionAccepted: true },
      )) as { ok: boolean; data?: { forwardingAddress?: { forwardingAddress: string }; quotaMeter: { used: number; warning: boolean; exceeded: boolean }; quarantineCount: number } };
      expect(enabled.ok).toBe(true);
      expect(enabled.data?.forwardingAddress?.forwardingAddress).toBe("fwd_token_one@mail.example.com");
      expect(enabled.data?.quotaMeter).toEqual({
        used: 124,
        limit: 150,
        remaining: 26,
        warning: true,
        exceeded: false,
      });
      expect(enabled.data?.quarantineCount).toBe(2);
      expect(service.getUiState().brainStatus?.emailQuota).toEqual({
        used: 124,
        limit: 150,
        warning: true,
        exceeded: false,
      });
      expect(fetchCalls[0]).toMatchObject({
        url: "https://cloud.example.com/api/connectors/email",
        method: "POST",
        auth: "Bearer bearer_test_tok",
      });

      // 3. Rotate updates address and reflects 150/150 cap exceeded.
      const rotated = (await handlers.get("mc:email-forwarding:rotate")!({})) as {
        ok: boolean;
        data?: { forwardingAddress?: { forwardingAddress: string }; quotaMeter: { used: number; exceeded: boolean } };
      };
      expect(rotated.ok).toBe(true);
      expect(rotated.data?.forwardingAddress?.forwardingAddress).toBe("fwd_token_rotated@mail.example.com");
      expect(rotated.data?.quotaMeter.exceeded).toBe(true);
      expect(service.getUiState().brainStatus?.emailQuota?.exceeded).toBe(true);

      // 4. Pause & update excludedSenders.
      const paused = (await handlers.get("mc:email-forwarding:update")!(
        {},
        { status: "paused", excludedSenders: ["newsletter@example.com"] },
      )) as { ok: boolean; data?: { paused: boolean; excludedSenders: string[] } };
      expect(paused.ok).toBe(true);
      expect(paused.data?.paused).toBe(true);
      expect(paused.data?.excludedSenders).toEqual(["newsletter@example.com"]);

      // 5. Regression: brain_status_changed (brain.applyStatus with emailQuota: null) preserves sidebar emailQuota.
      const beforeBrainTick = service.brain.getStatus();
      expect(beforeBrainTick.emailQuota?.exceeded).toBe(true);
      await service.brain.applyStatus({
        ...beforeBrainTick,
        liveQueued: 3,
        emailQuota: null,
      });
      expect(service.getUiState().brainStatus?.liveQueued).toBe(3);
      expect(service.getUiState().brainStatus?.emailQuota).toEqual(beforeBrainTick.emailQuota);
    } finally {
      await service.stop();
    }
  });

  it("caches Cloud AI apps read-only offline and revokes Cloud AI apps online via DELETE /api/mobile/mcp/clients/[clientId] plus offline Local AI revocation", async () => {
    const userDataDir = makeTempDir();
    let online = true;
    const deletedClients: string[] = [];
    let cloudClients = [
      { id: "cloud-mcp-1", name: "Cloud Assistant", scopes: ["mcp:memory.read", "mcp:tasks.write"] },
    ];

    const fetchImpl: typeof fetch = async (input, init) => {
      if (!online) {
        throw new Error("network_unreachable");
      }
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/mobile/settings") && method === "GET") {
        return new Response(JSON.stringify({ mcp: { clients: cloudClients } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/mobile/mcp/clients/") && method === "DELETE") {
        const clientId = decodeURIComponent(url.split("/").pop() ?? "");
        deletedClients.push(clientId);
        cloudClients = cloudClients.filter((c) => c.id !== clientId);
        return new Response(JSON.stringify({ ok: true, revokedClientId: clientId }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const config: ConnectorAppConfig = {
      incoming: [{ id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} }],
      outgoing: [{ id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} }],
      routes: [{ incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true }],
    };

    const service = await startDesktopHostService({
      userDataDir,
      connectorsConfig: config,
      platformKind: "macos",
      fetchImpl,
      cloudAuthResolver: async () =>
        online
          ? {
              authBaseUrl: "https://cloud.example.com",
              accessToken: "bearer_cloud_tok",
            }
          : null,
      pluginOverrides: {
        "@mnevie/synthetic-in": createStubIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createStubOutgoingPlugin(),
      },
    });

    try {
      const { ipc, handlers } = createStubIpcMain();
      registerControlWindowIpcHandlers(service, ipc);

      // Online fetch populates cached Cloud AI apps.
      const onlineState = await service.aiPermissions.getState();
      expect(onlineState.ok).toBe(true);
      expect(onlineState.data.signedIn).toBe(true);
      expect(onlineState.data.cloudOffline).toBe(false);
      expect(onlineState.data.cloudApps).toEqual([
        { id: "cloud-mcp-1", name: "Cloud Assistant", scopes: ["mcp:memory.read", "mcp:tasks.write"] },
      ]);

      // Go offline: Cloud AI apps remain visible (read-only cached) while Local AI apps stay writable & revocable offline.
      online = false;
      const offlineState = await service.aiPermissions.getState();
      expect(offlineState.data.cloudOffline).toBe(true);
      expect(offlineState.data.cloudApps).toHaveLength(1);

      const grantLocalRes = (await handlers.get("mc:ai-permissions:grant-local")!(
        {},
        {
          clientId: "local-cursor",
          appName: "Cursor Local",
          capabilities: ["read_memories", "contribute_memory"],
        },
      )) as { ok: boolean; data: { localApps: Array<{ clientId: string; revokedAt: string | null }> } };
      expect(grantLocalRes.ok).toBe(true);
      expect(grantLocalRes.data.localApps.find((a) => a.clientId === "local-cursor")?.revokedAt).toBeNull();

      // Revoking Cloud AI app while offline fails cleanly without mutating cache.
      const offlineCloudRevoke = (await handlers.get("mc:ai-permissions:revoke-cloud")!(
        {},
        "cloud-mcp-1",
      )) as { ok: boolean; errorCode?: string; data: { cloudApps: Array<{ id: string }> } };
      expect(offlineCloudRevoke.ok).toBe(false);
      expect(offlineCloudRevoke.errorCode).toBe("not_signed_in");
      expect(offlineCloudRevoke.data.cloudApps).toHaveLength(1);

      // Revoking Local AI app while offline succeeds immediately.
      const revokeLocalRes = (await handlers.get("mc:ai-permissions:revoke-local")!(
        {},
        "local-cursor",
      )) as { ok: boolean; data: { localApps: Array<{ clientId: string; revokedAt: string | null }> } };
      expect(revokeLocalRes.ok).toBe(true);
      expect(revokeLocalRes.data.localApps.find((a) => a.clientId === "local-cursor")?.revokedAt).not.toBeNull();

      // 2b. Even when signed-in, if Cloud settings API fails (503/network), toggling a local AI app preserves cloudOffline: true.
      let cloudStatus = 200;
      online = true;
      await service.aiPermissions.grantLocalApp({
        clientId: "local-cursor-2",
        appName: "Cursor Offline Toggle",
        capabilities: ["read_memories", "read_organizer"],
      });
      cloudStatus = 503;
      const failFetchService = await startDesktopHostService({
        userDataDir: makeTempDir(),
        connectorsConfig: config,
        platformKind: "macos",
        fetchImpl: async (input, init) => {
          if (cloudStatus === 503 && String(input).endsWith("/api/mobile/settings")) {
            return new Response("unavailable", { status: 503 });
          }
          return fetchImpl(input, init);
        },
        cloudAuthResolver: async () => ({
          authBaseUrl: "https://cloud.example.com",
          accessToken: "bearer_cloud_tok",
        }),
        pluginOverrides: {
          "@mnevie/synthetic-in": createStubIncomingPlugin("synthetic-in"),
          "@mnevie/synthetic-mnevie": createStubOutgoingPlugin(),
        },
      });
      try {
        const failedCloudState = await failFetchService.aiPermissions.getState();
        expect(failedCloudState.data.signedIn).toBe(true);
        expect(failedCloudState.data.cloudOffline).toBe(true);
        const afterLocalToggle = await failFetchService.aiPermissions.toggleLocalCapability({
          clientId: "local-offline-only",
          appName: "Offline Toggle App",
          capability: "read_memories",
          enabled: true,
        });
        expect(afterLocalToggle.ok).toBe(true);
        expect(afterLocalToggle.data.signedIn).toBe(true);
        expect(afterLocalToggle.data.cloudOffline).toBe(true);
      } finally {
        await failFetchService.stop();
      }
      online = true;
      const onlineCloudRevoke = (await handlers.get("mc:ai-permissions:revoke-cloud")!(
        {},
        "cloud-mcp-1",
      )) as { ok: boolean; data: { cloudApps: Array<{ id: string }> } };
      expect(onlineCloudRevoke.ok).toBe(true);
      expect(deletedClients).toEqual(["cloud-mcp-1"]);
      expect(onlineCloudRevoke.data.cloudApps).toHaveLength(0);
    } finally {
      await service.stop();
    }
  });
});
