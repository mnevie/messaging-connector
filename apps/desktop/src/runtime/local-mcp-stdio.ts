import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const DEFAULT_LOCAL_MCP_STDIO_PORT = 39175 as const;

export interface LocalMcpStdioBridgeOptions {
  mcpUrl?: string;
  port?: number;
  token?: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export function resolveLoopbackMcpUrl(options: {
  mcpUrl?: string;
  port?: number;
}): string {
  if (options.mcpUrl?.trim()) {
    const parsed = new URL(options.mcpUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "http:" ||
      (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]")
    ) {
      throw new Error(
        `Local MCP stdio bridge only connects to loopback (127.0.0.1 / localhost); refused ${parsed.origin}`,
      );
    }
    return parsed.toString();
  }
  const port = options.port ?? DEFAULT_LOCAL_MCP_STDIO_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local MCP port: ${String(port)}`);
  }
  return `http://127.0.0.1:${port}/mcp`;
}

function buildJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

function extractRequestId(parsed: unknown): { hasId: boolean; id: string | number | null } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { hasId: false, id: null };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, "id")) {
    return { hasId: false, id: null };
  }
  const rawId = (parsed as { id?: unknown }).id;
  if (rawId === undefined) return { hasId: false, id: null };
  if (typeof rawId === "string" || typeof rawId === "number" || rawId === null) {
    return { hasId: true, id: rawId };
  }
  return { hasId: true, id: null };
}

export function createLocalMcpStdioBridge(options: LocalMcpStdioBridgeOptions = {}) {
  const mcpUrl = resolveLoopbackMcpUrl({
    mcpUrl: options.mcpUrl,
    port: options.port,
  });
  const token = options.token?.trim() ?? "";
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    mcpUrl,
    async forwardLine(rawLine: string): Promise<string | null> {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        return null;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return buildJsonRpcError(null, -32700, "Parse error: invalid JSON");
      }

      const { hasId, id } = extractRequestId(parsed);
      const isNotification = !hasId;

      if (!token) {
        if (isNotification) return null;
        return buildJsonRpcError(
          id,
          -32001,
          "Missing local MCP Bearer token (--token or MNEVIE_LOCAL_MCP_TOKEN)",
          { errorCode: "missing_token" },
        );
      }

      try {
        const res = await fetchImpl(mcpUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            ...(options.clientId ? { "x-mnevie-client-id": options.clientId } : {}),
          },
          body: JSON.stringify(parsed),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 202 || res.status === 204) {
          return null;
        }

        const text = await res.text();
        if (!res.ok) {
          if (isNotification) return null;
          let errBody: Record<string, unknown> | null = null;
          try {
            errBody = JSON.parse(text) as Record<string, unknown>;
          } catch {
            errBody = null;
          }
          if (
            errBody &&
            errBody["jsonrpc"] === "2.0" &&
            "error" in errBody &&
            errBody["error"] &&
            typeof errBody["error"] === "object"
          ) {
            return JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: errBody["error"],
            });
          }
          return buildJsonRpcError(
            id,
            -32001,
            typeof errBody?.["message"] === "string"
              ? errBody["message"]
              : `Desktop local MCP HTTP error (${res.status})`,
            {
              httpStatus: res.status,
              errorCode: errBody?.["error"] ?? "http_error",
            },
          );
        }

        if (isNotification) {
          return null;
        }
        const trimmedResp = text.trim();
        if (!trimmedResp) {
          return buildJsonRpcError(id, -32603, "Empty response from Desktop local MCP server");
        }
        // Validate JSON before writing to stdout so stdout never receives non-JSON-RPC bytes.
        JSON.parse(trimmedResp);
        return trimmedResp;
      } catch (err) {
        if (isNotification) {
          return null;
        }
        const detail = err instanceof Error ? err.message : String(err);
        return buildJsonRpcError(
          id,
          -32000,
          `Mnevie Desktop local MCP server is offline or unreachable at ${mcpUrl}: ${detail}`,
          { errorCode: "desktop_mcp_offline" },
        );
      }
    },
  };
}

export async function runLocalMcpStdioBridge(
  options: LocalMcpStdioBridgeOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const bridge = createLocalMcpStdioBridge(options);
  const rl = createInterface({
    input: stdin,
    crlfDelay: Infinity,
  });

  // Serialize line handling so responses preserve strict request arrival order.
  let queue: Promise<void> = Promise.resolve();

  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      queue = queue
        .then(async () => {
          const reply = await bridge.forwardLine(line);
          if (reply !== null) {
            stdout.write(`${reply}\n`);
          }
        })
        .catch((err) => {
          stderr.write(
            `[mnevie-local-mcp-stdio] unexpected error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        });
    });

    rl.on("close", () => {
      void queue.finally(resolve);
    });
  });
}

function parseCliArgs(argv: readonly string[]): LocalMcpStdioBridgeOptions {
  let mcpUrl = process.env.MNEVIE_LOCAL_MCP_URL;
  let port = process.env.MNEVIE_LOCAL_MCP_PORT
    ? Number.parseInt(process.env.MNEVIE_LOCAL_MCP_PORT, 10)
    : undefined;
  let token = process.env.MNEVIE_LOCAL_MCP_TOKEN;
  let clientId = process.env.MNEVIE_LOCAL_MCP_CLIENT_ID;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--url" || arg === "--mcp-url") && argv[i + 1]) {
      mcpUrl = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      port = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i];
    } else if (arg === "--client-id" && argv[i + 1]) {
      clientId = argv[++i];
    }
  }

  return { mcpUrl, port, token, clientId };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  void runLocalMcpStdioBridge(cliOpts).catch((err) => {
    process.stderr.write(
      `[mnevie-local-mcp-stdio] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
