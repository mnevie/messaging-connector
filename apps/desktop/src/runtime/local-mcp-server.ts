import {
  CapabilityAuthorizationError,
  DEFAULT_LOCAL_MCP_HOST,
  DEFAULT_LOCAL_MCP_PATH,
  DEFAULT_LOCAL_MCP_PORT,
  LOCAL_MCP_TOOL_DEFINITIONS,
  startLocalMcpHttpServer,
  type AppGrantRecord,
  type CapabilityAuthErrorCode,
  type LocalMcpCallToolResult,
  type LocalMcpHttpServerHandle,
  type LocalMcpToolDefinition,
  type LocalMcpToolExecutor,
  type LocalMcpToolName,
} from "@mnevie/brain-context";
import type { AiPermissionsStore } from "./ai-permissions-store.js";

const CAPABILITY_AUTH_ERROR_CODES = new Set<string>([
  "capability_denied",
  "capability_revoked",
  "read_only_vault",
  "writer_lease_required",
  "capture_disabled",
]);

export interface LocalMcpToolDelegate {
  listAuthorizedTools(params: {
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<Array<string | { name: string } | LocalMcpToolDefinition>>;
  invokeTool(params: {
    toolName: LocalMcpToolName;
    args: unknown;
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<LocalMcpCallToolResult>;
}

export interface StartDesktopLocalMcpServerOptions {
  aiPermissionsStore: AiPermissionsStore;
  delegate: LocalMcpToolDelegate;
  port?: number;
  mcpPath?: string;
  serverInfo?: { name: string; version: string };
  onToolInvoked?: (event: {
    toolName: string;
    clientId: string;
    outcome: "ok" | "denied" | "error";
    durationMs: number;
    errorCode?: string;
  }) => void;
}

export type DesktopLocalMcpServerHandle = LocalMcpHttpServerHandle;

function toCapabilityAuthErrorOrRethrow(err: unknown): never {
  if (err instanceof CapabilityAuthorizationError) {
    throw err;
  }
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code?: unknown }).code ?? "");
    if (CAPABILITY_AUTH_ERROR_CODES.has(code)) {
      const msg = err instanceof Error ? err.message : code;
      throw new CapabilityAuthorizationError(code as CapabilityAuthErrorCode, msg);
    }
  }
  throw err;
}

export async function startDesktopLocalMcpServer(
  options: StartDesktopLocalMcpServerOptions,
): Promise<DesktopLocalMcpServerHandle> {
  const { aiPermissionsStore, delegate } = options;

  const executor: LocalMcpToolExecutor = {
    async listAuthorizedTools(clientId: string): Promise<LocalMcpToolDefinition[]> {
      const grantSnapshot = (await aiPermissionsStore.getLocalApp(clientId)) ?? undefined;
      try {
        const rawList = await delegate.listAuthorizedTools({ clientId, grantSnapshot });
        const defsByName = LOCAL_MCP_TOOL_DEFINITIONS as Record<
          string,
          LocalMcpToolDefinition | undefined
        >;
        const defs: LocalMcpToolDefinition[] = [];
        for (const item of rawList) {
          if (typeof item === "string") {
            const def = defsByName[item];
            if (def) defs.push(def);
          } else if (item && typeof item === "object" && "name" in item) {
            const def = defsByName[item.name];
            if (def) {
              defs.push(def);
            } else if (
              "inputSchema" in item &&
              item.inputSchema &&
              typeof item.inputSchema === "object" &&
              "safeParse" in item.inputSchema
            ) {
              defs.push(item as LocalMcpToolDefinition);
            }
          }
        }
        return defs;
      } catch (err) {
        return toCapabilityAuthErrorOrRethrow(err);
      }
    },

    async invoke(toolName, rawArgs, context): Promise<LocalMcpCallToolResult> {
      const grantSnapshot = (await aiPermissionsStore.getLocalApp(context.clientId)) ?? undefined;
      const startedAt = performance.now();
      try {
        const result = await delegate.invokeTool({
          toolName,
          args: rawArgs,
          clientId: context.clientId,
          grantSnapshot,
        });
        options.onToolInvoked?.({
          toolName,
          clientId: context.clientId,
          outcome: "ok",
          durationMs: performance.now() - startedAt,
        });
        return result;
      } catch (err) {
        const isDenied =
          err instanceof CapabilityAuthorizationError ||
          (err !== null &&
            typeof err === "object" &&
            "code" in err &&
            CAPABILITY_AUTH_ERROR_CODES.has(String((err as { code?: unknown }).code ?? "")));
        const errorCode =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code ?? "mcp_tool_error")
            : err instanceof Error
              ? err.name
              : "mcp_tool_error";
        options.onToolInvoked?.({
          toolName,
          clientId: context.clientId,
          outcome: isDenied ? "denied" : "error",
          durationMs: performance.now() - startedAt,
          errorCode,
        });
        return toCapabilityAuthErrorOrRethrow(err);
      }
    },
  };

  return await startLocalMcpHttpServer({
    port: options.port ?? DEFAULT_LOCAL_MCP_PORT,
    mcpPath: options.mcpPath ?? DEFAULT_LOCAL_MCP_PATH,
    serverInfo: options.serverInfo,
    executor,
    authenticateToken: async (token) => {
      const verified = await aiPermissionsStore.verifyLocalAppBearerToken(token);
      if (!verified.ok) {
        return {
          ok: false,
          status: verified.status,
          code: verified.code,
          message: verified.message,
        };
      }
      return {
        ok: true,
        clientId: verified.clientId,
      };
    },
  });
}

export { DEFAULT_LOCAL_MCP_HOST, DEFAULT_LOCAL_MCP_PATH, DEFAULT_LOCAL_MCP_PORT };
