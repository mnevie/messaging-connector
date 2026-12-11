import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertContentFreeTelemetry } from "@mnevie/brain-actions";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  getPlatformInfo,
  type PlatformAdapters,
} from "@mnevie/connector-kit/platform";
import type {
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { APP_CAPABILITIES } from "@mnevie/brain-context";
import { createAiPermissionsStore } from "./ai-permissions-store.js";
import {
  normalizeDesktopErrorCode,
  startDesktopHostService,
} from "./desktop-host-service.js";
import {
  createDesktopTelemetryClient,
  isTransientConnectorHttpError,
} from "./desktop-telemetry.js";
import { startDesktopLocalMcpServer } from "./local-mcp-server.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-telemetry-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Desktop telemetry & sticky typeerror banner fixes (MNE-705)", () => {
  it("normalizes TypeError network errors to network_error", () => {
    expect(normalizeDesktopErrorCode(new TypeError("fetch failed"))).toBe("network_error");
    expect(normalizeDesktopErrorCode(new TypeError("Failed to fetch"))).toBe("network_error");
    expect(normalizeDesktopErrorCode(new TypeError("Cannot read properties of undefined"))).toBe(
      "typeerror",
    );
  });

  it("emits strictly content-free OTLP JSON for crash, error, usage_heartbeat, and local MCP tool calls", async () => {
    const capturedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];

    const client = createDesktopTelemetryClient({
      getCloudAuth: async () => ({
        accessToken: "bearer-test-token",
        baseUrl: "https://mnevie.com",
      }),
      getUserId: () => "user-1234",
      appVersion: "0.2.4",
      platform: "macos",
      arch: "arm64",
      flushIntervalMs: 0,
      fetchImpl: async (input, init) => {
        capturedRequests.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ partialSuccess: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    client.recordError({
      connectorId: "whatsapp",
      action: "runtime",
      errorCode: "network_error",
    });
    client.recordUsageHeartbeat({
      authorityMode: "desktop_primary",
      incomingEnabled: ["apple-messages", "whatsapp"],
      incomingConnected: ["whatsapp"],
      outgoingEnabled: ["local-brain"],
      outgoingConnected: ["local-brain"],
      localMcpRunning: true,
      localMcpClientCount: 1,
    });
    client.recordLocalMcpToolCall({
      toolName: "memory_search",
      clientId: "claude-desktop",
      outcome: "ok",
      durationMs: 42.4,
    });
    client.recordCrash({
      source: "main_process",
      errorCode: "unhandled_rejection",
      queuedEvents: 3,
      queueAgeSec: 12,
    });

    const flushed = await client.flush();
    expect(flushed).toBe(true);
    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);

    const allBodies = capturedRequests.map((r) => r.body);
    for (const req of capturedRequests) {
      expect(req.url).toBe("https://mnevie.com/api/mobile/telemetry/v1/logs");
      expect(req.headers["Authorization"]).toBe("Bearer bearer-test-token");
      expect(req.headers["X-Mnevie-Telemetry-Source"]).toBe("desktop-client");
      const resourceLogs = req.body.resourceLogs as Array<{
        resource: { attributes: Array<{ key: string; value: unknown }> };
        scopeLogs: Array<{ logRecords: Array<{ attributes: Array<{ key: string; value: unknown }> }> }>;
      }>;
      for (const rl of resourceLogs) {
        for (const attr of rl.resource.attributes) {
          assertContentFreeTelemetry(attr.value, attr.key);
        }
        for (const sl of rl.scopeLogs) {
          for (const lr of sl.logRecords) {
            for (const attr of lr.attributes) {
              assertContentFreeTelemetry(attr.value, attr.key);
            }
          }
        }
      }
    }

    const serialized = JSON.stringify(allBodies);
    expect(serialized).toContain("user-1234");
    expect(serialized).toContain("desktop.error");
    expect(serialized).toContain("desktop.usage_heartbeat");
    expect(serialized).toContain("desktop.local_mcp.tool_invoked");
    expect(serialized).toContain("desktop.crash");
    expect(serialized).toContain("memory_search");
    expect(serialized).toContain("claude-desktop");

    client.dispose();
  });

  it("clears lastError when connector recovers to connected or via dismissLastError()", async () => {
    const dir = makeTempDir();
    const hooks: {
      emitPluginState?: (snap: ConnectorSnapshot) => void;
      triggerPluginError?: (err: unknown) => void;
    } = {};
    const telemetryErrors: Array<{ connectorId: string; action: string; errorCode: string }> = [];

    const adapters: PlatformAdapters = {
      info: getPlatformInfo(),
      paths: createDirectoryAppPaths(dir),
      secretStore: createInMemorySecretStore(),
      tray: {
        setTooltip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        onActivate: () => {},
        getBounds: () => null,
        destroy: () => {},
      },
      loginItem: {
        isLoginItemEnabled: async () => false,
        setLoginItemEnabled: async () => {},
      },
      notifications: {
        isSupported: () => false,
        show: () => {},
      },
      permissions: {
        getSettingsUrl: () => null,
        openSettings: async () => false,
      },
      updater: {
        onStatus: () => () => {},
        checkForUpdates: async () => null,
        downloadAndInstall: async () => {},
        quitAndInstall: () => {},
      },
      openExternalUrl: async () => {},
      acquireSingleInstanceLock: () => ({ acquired: true, release: () => {} }),
    };

    const fakeIncomingPlugin: IncomingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "synthetic-in",
        direction: "incoming",
        displayName: "Synthetic In",
        subtitle: "Test",
        platforms: ["macos", "windows"],
        capabilities: {},
        configSchema: { type: "object" },
      },
      async create(ctx): Promise<IncomingConnectorInstance> {
        hooks.triggerPluginError = (err) => ctx.onError(err);
        let status: ConnectorSnapshot["status"] = "reconnecting";
        const listeners = new Set<(snap: ConnectorSnapshot) => void>();
        hooks.emitPluginState = (snap) => {
          status = snap.status;
          for (const listener of listeners) listener(snap);
        };
        return {
          async start() {},
          async stop() {},
          getSnapshot: () => ({
            status,
            statusLabel: status === "connected" ? "Connected" : "Reconnecting",
            uiView: { overviewCard: { metrics: [] }, sections: [] },
          }),
          onStateChanged(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          onEvents: () => () => {},
          async invokeAction() {
            return { ok: true };
          },
        };
      },
    };

    const fakeOutgoingPlugin: OutgoingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "mnevie",
        direction: "outgoing",
        displayName: "Mnevie Cloud",
        subtitle: "Test",
        platforms: ["macos", "windows"],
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
            return { ok: true };
          },
        };
      },
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      adapters,
      connectorsConfig: {
        incoming: [{ id: "synthetic-in", package: "@mnevie/stub-in", enabled: true, config: {} }],
        outgoing: [{ id: "mnevie", package: "@mnevie/stub-mnevie", enabled: true, config: {} }],
        routes: [],
      },
      pluginOverrides: {
        "@mnevie/stub-in": fakeIncomingPlugin,
        "@mnevie/stub-mnevie": fakeOutgoingPlugin,
      },
      onTelemetryError: (ev) => telemetryErrors.push(ev),
    });

    try {
      hooks.triggerPluginError?.(new TypeError("fetch failed"));
      expect(handle.getUiState().lastError).toBe("network_error");
      expect(telemetryErrors).toEqual([
        { connectorId: "synthetic-in", action: "runtime", errorCode: "network_error" },
      ]);

      // Recovering to "connected" clears lastError automatically
      hooks.emitPluginState?.({
        status: "connected",
        statusLabel: "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      expect(handle.getUiState().lastError).toBeNull();

      // Trigger another error and clear manually via dismissLastError()
      hooks.triggerPluginError?.(new Error("manual_dismiss_test"));
      expect(handle.getUiState().lastError).toBe("error");
      const afterDismiss = await handle.dismissLastError();
      expect(afterDismiss.lastError).toBeNull();
    } finally {
      await handle.stop();
    }
  });

  it("emits onToolInvoked telemetry when local MCP invokes a tool", async () => {
    const dir = makeTempDir();
    const store = createAiPermissionsStore({
      userDataDir: dir,
      secretStore: createInMemorySecretStore(),
    });
    await store.grantLocalApp({
      clientId: "claude-desktop",
      appName: "Claude Desktop",
      capabilities: [...APP_CAPABILITIES],
    });
    const enrolled = await store.issueLocalAppToken("claude-desktop");
    const invokedEvents: Array<{
      toolName: string;
      clientId: string;
      outcome: "ok" | "denied" | "error";
      durationMs: number;
      errorCode?: string;
    }> = [];

    const mcpServer = await startDesktopLocalMcpServer({
      aiPermissionsStore: store,
      port: 0,
      delegate: {
        listAuthorizedTools: async () => ["memory_search"],
        invokeTool: async () => ({
          content: [{ type: "text", text: "sensitive-result-never-telemetered" }],
          structuredContent: {
            ok: true,
            data: {},
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        }),
      },
      onToolInvoked: (ev) => invokedEvents.push(ev),
    });

    try {
      const res = await fetch(mcpServer.mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${enrolled.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { query: "secret user query" },
          },
        }),
      });
      expect(res.ok).toBe(true);
      expect(invokedEvents.length).toBe(1);
      expect(invokedEvents[0]!.toolName).toBe("memory_search");
      expect(invokedEvents[0]!.clientId).toBe("claude-desktop");
      expect(invokedEvents[0]!.outcome).toBe("ok");
      expect(invokedEvents[0]!.durationMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(invokedEvents[0])).not.toContain("secret user query");
      expect(JSON.stringify(invokedEvents[0])).not.toContain("sensitive-result");
    } finally {
      await mcpServer.close();
    }
  });

  it("classifies transient 5xx and 429 HTTP errors so they are not reported as crashes", () => {
    expect(isTransientConnectorHttpError({ status: 502, code: "unexpected_response" })).toBe(true);
    expect(isTransientConnectorHttpError({ status: 503, code: "unexpected_response" })).toBe(true);
    expect(isTransientConnectorHttpError({ status: 500 })).toBe(true);
    expect(isTransientConnectorHttpError({ status: 429 })).toBe(true);
    expect(isTransientConnectorHttpError({ status: 401 })).toBe(false);
    expect(isTransientConnectorHttpError({ status: 400 })).toBe(false);
    expect(isTransientConnectorHttpError(new TypeError("boom"))).toBe(false);
    expect(isTransientConnectorHttpError(null)).toBe(false);
  });
});
