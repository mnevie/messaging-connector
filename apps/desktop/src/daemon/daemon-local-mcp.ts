import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeMode } from "@mnevie/connector-core";
import {
  CapabilityAuthorizationError,
  DEFAULT_LOCAL_MCP_HOST,
  DEFAULT_LOCAL_MCP_PATH,
  DEFAULT_LOCAL_MCP_PORT,
  LOCAL_MCP_TOOL_DEFINITIONS,
  startLocalMcpHttpServer,
  type AppCapability,
  type AppGrantRecord,
  type LocalMcpCallToolResult,
  type LocalMcpHttpServerHandle,
  type LocalMcpToolDefinition,
  type LocalMcpToolExecutor,
  type LocalMcpToolName,
  type VaultAccessState,
} from "@mnevie/brain-context";
import type { AiPermissionsStore, LocalAppTokenMetadata } from "../runtime/ai-permissions-store.js";
import type { LocalMcpToolDelegate } from "../runtime/local-mcp-server.js";
import { AuditLog } from "./audit-log.js";
import { writeFileAtomicSync0600 } from "./profile-store.js";

export class DaemonLocalMcpError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 403) {
    super(message);
    this.name = "DaemonLocalMcpError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PersistedLocalMcpState {
  schemaVersion: 1;
  suspended: boolean;
  suspendedAtIso: string | null;
  suspendedReason: string | null;
  updatedAtIso: string;
}

export interface DaemonLocalMcpActiveSession {
  sessionId: string;
  clientId: string;
  close: () => void;
}

export interface DaemonLocalMcpManagerOptions {
  baseDir: string;
  runtimeMode: RuntimeMode;
  aiPermissionsStore: AiPermissionsStore;
  delegate: LocalMcpToolDelegate;
  resolveVaultAccessState?: () => Promise<VaultAccessState> | VaultAccessState;
  requiredCapabilitiesForTool?: (toolName: LocalMcpToolName) => readonly AppCapability[];
  auditLog?: AuditLog;
  port?: number;
  mcpPath?: string;
  serverInfo?: { name: string; version: string };
  now?: () => number;
}

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function defaultRequiredCapabilities(toolName: LocalMcpToolName): readonly AppCapability[] {
  const name = String(toolName);
  if (name.includes("capture")) {
    return ["contribute_memory"];
  }
  if (name.includes("task") || name.includes("calendar") || name.includes("reminder")) {
    return ["read_organizer"];
  }
  return ["read_memories"];
}

/**
 * Daemon-hosted loopback (`127.0.0.1`) Local MCP server manager (ADR 008 D10, MNE-871):
 * - Runs ONLY in `single_user` mode (desktop & headless).
 * - Maintains a SHA-256 digest-indexed token lookup table paired with live
 *   `AiPermissionsStore` verification.
 * - Persists owner suspension (`suspendLocalMcp` / `resumeLocalMcp`) across reboots,
 *   immediately tearing down active connections on suspend.
 * - Supports immediate individual token revocation & per-call recheck of grant,
 *   scope, suspension, mode, and vault writer lease.
 * - On `family` mode (or single-to-family mode switch): immediately shuts down
 *   the Local MCP listener, closes all active connections, revokes all local MCP
 *   grants, and blocks starting Local MCP!
 */
export class DaemonLocalMcpManager {
  readonly statePath: string;
  readonly aiPermissionsStore: AiPermissionsStore;
  readonly auditLog: AuditLog;

  private runtimeMode: RuntimeMode;
  private readonly delegate: LocalMcpToolDelegate;
  private readonly resolveVaultAccessState: () => Promise<VaultAccessState> | VaultAccessState;
  private readonly requiredCapabilitiesForTool: (
    toolName: LocalMcpToolName,
  ) => readonly AppCapability[];
  private readonly port: number;
  private readonly mcpPath: string;
  private readonly serverInfo?: { name: string; version: string };
  private readonly now: () => number;

  private state: PersistedLocalMcpState;
  private serverHandle: LocalMcpHttpServerHandle | null = null;
  /** O(1) SHA-256 raw-token digest -> clientId lookup index. */
  private readonly tokenDigestIndex = new Map<string, string>();
  private readonly activeSessions = new Set<DaemonLocalMcpActiveSession>();

  constructor(options: DaemonLocalMcpManagerOptions) {
    this.statePath = path.join(path.resolve(options.baseDir), "state", "local-mcp-state.json");
    this.runtimeMode = options.runtimeMode;
    this.aiPermissionsStore = options.aiPermissionsStore;
    this.delegate = options.delegate;
    this.resolveVaultAccessState =
      options.resolveVaultAccessState ??
      (() => ({
        accountStatus: "signed_in",
        leaseStatus: "active_self",
        canWrite: true,
        readOnly: false,
        captureEnabled: true,
      }));
    this.requiredCapabilitiesForTool =
      options.requiredCapabilitiesForTool ?? defaultRequiredCapabilities;
    this.auditLog = options.auditLog ?? new AuditLog({ baseDir: options.baseDir, now: options.now });
    this.port = options.port ?? DEFAULT_LOCAL_MCP_PORT;
    this.mcpPath = options.mcpPath ?? DEFAULT_LOCAL_MCP_PATH;
    this.serverInfo = options.serverInfo;
    this.now = options.now ?? (() => Date.now());
    this.state = this.loadState();
  }

  private loadState(): PersistedLocalMcpState {
    if (!fs.existsSync(this.statePath)) {
      return {
        schemaVersion: 1,
        suspended: false,
        suspendedAtIso: null,
        suspendedReason: null,
        updatedAtIso: new Date(this.now()).toISOString(),
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<PersistedLocalMcpState>;
      return {
        schemaVersion: 1,
        suspended: Boolean(parsed.suspended),
        suspendedAtIso: typeof parsed.suspendedAtIso === "string" ? parsed.suspendedAtIso : null,
        suspendedReason: typeof parsed.suspendedReason === "string" ? parsed.suspendedReason : null,
        updatedAtIso:
          typeof parsed.updatedAtIso === "string"
            ? parsed.updatedAtIso
            : new Date(this.now()).toISOString(),
      };
    } catch {
      return {
        schemaVersion: 1,
        suspended: false,
        suspendedAtIso: null,
        suspendedReason: null,
        updatedAtIso: new Date(this.now()).toISOString(),
      };
    }
  }

  private saveState(): void {
    this.state.updatedAtIso = new Date(this.now()).toISOString();
    writeFileAtomicSync0600(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  getStatus(): {
    running: boolean;
    runtimeMode: RuntimeMode;
    suspended: boolean;
    suspendedAtIso: string | null;
    host: string;
    port: number | null;
    url: string | null;
    indexedTokenCount: number;
    activeSessionCount: number;
  } {
    return {
      running: this.serverHandle !== null,
      runtimeMode: this.runtimeMode,
      suspended: this.state.suspended,
      suspendedAtIso: this.state.suspendedAtIso,
      host: DEFAULT_LOCAL_MCP_HOST,
      port: this.serverHandle?.port ?? null,
      url: this.serverHandle?.mcpUrl ?? null,
      indexedTokenCount: this.tokenDigestIndex.size,
      activeSessionCount: this.activeSessions.size,
    };
  }

  registerActiveSession(session: DaemonLocalMcpActiveSession): () => void {
    this.activeSessions.add(session);
    return () => {
      this.activeSessions.delete(session);
    };
  }

  private closeSessionsMatching(predicate: (s: DaemonLocalMcpActiveSession) => boolean): number {
    let closed = 0;
    for (const s of Array.from(this.activeSessions)) {
      if (predicate(s)) {
        this.activeSessions.delete(s);
        try {
          s.close();
        } catch {
          // Best-effort close.
        }
        closed += 1;
      }
    }
    return closed;
  }

  /**
   * Issues/rotates a client bearer token in `AiPermissionsStore` and updates the
   * SHA-256 digest lookup index (evicting any prior token for the same client).
   */
  async issueClientToken(clientId: string): Promise<{
    token: string;
    tokenSha256: string;
    metadata: LocalAppTokenMetadata;
  }> {
    if (this.runtimeMode === "family") {
      throw new DaemonLocalMcpError(
        "local_mcp_forbidden_in_family_mode",
        "Local MCP tokens cannot be issued in family mode.",
        403,
      );
    }

    for (const [digest, cid] of this.tokenDigestIndex) {
      if (cid === clientId) {
        this.tokenDigestIndex.delete(digest);
      }
    }

    const issued = await this.aiPermissionsStore.issueLocalAppToken(clientId);
    const digest = sha256Hex(issued.token);
    this.tokenDigestIndex.set(digest, clientId);
    return {
      token: issued.token,
      tokenSha256: digest,
      metadata: issued.metadata,
    };
  }

  /**
   * Immediately revokes an individual client token, evicts its SHA-256 index entry,
   * and closes all active sessions for that client.
   */
  async revokeClientToken(
    clientId: string,
    actorProfileId = "owner",
  ): Promise<{ revoked: boolean; closedSessions: number }> {
    for (const [digest, cid] of this.tokenDigestIndex) {
      if (cid === clientId) {
        this.tokenDigestIndex.delete(digest);
      }
    }
    const revokedGrant = await this.aiPermissionsStore.revokeLocalApp(clientId);
    const closedSessions = this.closeSessionsMatching((s) => s.clientId === clientId);
    this.auditLog.append({
      actorProfileId,
      action: "local_mcp.revoked",
      outcome: "success",
      metadata: { closedSessions },
    });
    return {
      revoked: revokedGrant !== null,
      closedSessions,
    };
  }

  /**
   * Persistently suspends Local MCP (survives daemon restarts) and immediately
   * closes all active client sessions.
   */
  async suspendLocalMcp(reason = "owner_suspended", actorProfileId = "owner"): Promise<{
    suspended: true;
    closedSessions: number;
  }> {
    this.state.suspended = true;
    this.state.suspendedAtIso = new Date(this.now()).toISOString();
    this.state.suspendedReason = reason;
    this.saveState();
    const closedSessions = this.closeSessionsMatching(() => true);
    this.auditLog.append({
      actorProfileId,
      action: "local_mcp.suspended",
      outcome: "success",
      metadata: { closedSessions },
    });
    return { suspended: true, closedSessions };
  }

  async resumeLocalMcp(actorProfileId = "owner"): Promise<{ suspended: false }> {
    if (this.runtimeMode === "family") {
      throw new DaemonLocalMcpError(
        "local_mcp_forbidden_in_family_mode",
        "Local MCP cannot be resumed in family mode.",
        403,
      );
    }
    this.state.suspended = false;
    this.state.suspendedAtIso = null;
    this.state.suspendedReason = null;
    this.saveState();
    this.auditLog.append({
      actorProfileId,
      action: "local_mcp.resumed",
      outcome: "success",
    });
    return { suspended: false };
  }

  /**
   * Authenticates a Bearer token via SHA-256 digest index + live `AiPermissionsStore`
   * recheck, rejecting when family mode is active or Local MCP is suspended.
   */
  async authenticateBearerToken(rawToken: string): Promise<
    | { ok: true; clientId: string; grant: AppGrantRecord; indexedHit: boolean }
    | { ok: false; status: 401 | 403; code: string; message: string }
  > {
    if (this.runtimeMode === "family") {
      return {
        ok: false,
        status: 403,
        code: "local_mcp_forbidden_in_family_mode",
        message: "Local MCP is disabled in family mode.",
      };
    }
    if (this.state.suspended) {
      return {
        ok: false,
        status: 403,
        code: "local_mcp_suspended",
        message: "Local MCP is currently suspended by the profile owner.",
      };
    }

    const trimmed = rawToken.trim();
    if (!trimmed) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Bearer token required.",
      };
    }

    const digest = sha256Hex(trimmed);
    const indexedClientId = this.tokenDigestIndex.get(digest);
    const verified = await this.aiPermissionsStore.verifyLocalAppBearerToken(trimmed);
    if (!verified.ok) {
      if (indexedClientId) {
        this.tokenDigestIndex.delete(digest);
      }
      return verified;
    }

    // Keep SHA-256 lookup index warm for tokens persisted across daemon restarts.
    if (!indexedClientId) {
      this.tokenDigestIndex.set(digest, verified.clientId);
    }

    return {
      ok: true,
      clientId: verified.clientId,
      grant: verified.grant,
      indexedHit: indexedClientId === verified.clientId,
    };
  }

  /**
   * Per-call authorization gate checking mode, suspension, live grant/scopes,
   * and vault writer lease (for write tools such as `memory.capture`).
   */
  async authorizeToolCall(params: {
    clientId: string;
    toolName: LocalMcpToolName;
  }): Promise<{ grant: AppGrantRecord; accessState: VaultAccessState }> {
    if (this.runtimeMode === "family") {
      throw new CapabilityAuthorizationError(
        "capability_denied",
        "Local MCP is forbidden in family mode.",
      );
    }
    if (this.state.suspended) {
      throw new CapabilityAuthorizationError(
        "capability_revoked",
        "Local MCP is suspended by the owner.",
      );
    }

    const grant = await this.aiPermissionsStore.getLocalApp(params.clientId);
    if (!grant || grant.revokedAt !== null) {
      throw new CapabilityAuthorizationError(
        "capability_revoked",
        `Local MCP grant for client "${params.clientId}" is missing or revoked.`,
      );
    }

    const requiredCaps = this.requiredCapabilitiesForTool(params.toolName);
    for (const cap of requiredCaps) {
      if (!grant.capabilities.includes(cap)) {
        throw new CapabilityAuthorizationError(
          "capability_denied",
          `Client "${params.clientId}" lacks required capability "${cap}".`,
        );
      }
    }

    const accessState = await this.resolveVaultAccessState();
    const requiresWrite =
      requiredCaps.includes("contribute_memory") || requiredCaps.includes("manage_organizer");
    if (requiresWrite) {
      if (!accessState.captureEnabled) {
        throw new CapabilityAuthorizationError(
          "capture_disabled",
          "Memory capture is disabled on this vault.",
        );
      }
      if (accessState.readOnly || !accessState.canWrite || accessState.leaseStatus !== "active_self") {
        throw new CapabilityAuthorizationError(
          "writer_lease_required",
          "Active writer lease is required for Local MCP write tool invocation.",
        );
      }
    }

    return { grant, accessState };
  }

  async start(): Promise<LocalMcpHttpServerHandle> {
    if (this.runtimeMode === "family") {
      throw new DaemonLocalMcpError(
        "local_mcp_forbidden_in_family_mode",
        "Local MCP server cannot start in family mode (ADR 008 D10).",
        403,
      );
    }
    if (this.serverHandle) {
      return this.serverHandle;
    }

    const executor: LocalMcpToolExecutor = {
      listAuthorizedTools: async (clientId: string): Promise<LocalMcpToolDefinition[]> => {
        if (this.runtimeMode === "family" || this.state.suspended) {
          throw new CapabilityAuthorizationError(
            "capability_revoked",
            "Local MCP is suspended or unavailable.",
          );
        }
        const grantSnapshot = (await this.aiPermissionsStore.getLocalApp(clientId)) ?? undefined;
        if (!grantSnapshot || grantSnapshot.revokedAt !== null) {
          throw new CapabilityAuthorizationError(
            "capability_revoked",
            `Local MCP client "${clientId}" is revoked.`,
          );
        }
        const rawList = await this.delegate.listAuthorizedTools({ clientId, grantSnapshot });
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
            if (def) defs.push(def);
          }
        }
        return defs;
      },

      invoke: async (toolName, rawArgs, context): Promise<LocalMcpCallToolResult> => {
        const { grant } = await this.authorizeToolCall({
          clientId: context.clientId,
          toolName,
        });
        return await this.delegate.invokeTool({
          toolName,
          args: rawArgs,
          clientId: context.clientId,
          grantSnapshot: grant,
        });
      },
    };

    this.serverHandle = await startLocalMcpHttpServer({
      port: this.port,
      mcpPath: this.mcpPath,
      serverInfo: this.serverInfo,
      executor,
      authenticateToken: async (token) => {
        const res = await this.authenticateBearerToken(token);
        if (!res.ok) {
          return res;
        }
        return { ok: true, clientId: res.clientId };
      },
    });

    return this.serverHandle;
  }

  async stop(): Promise<void> {
    this.closeSessionsMatching(() => true);
    if (this.serverHandle) {
      const handle = this.serverHandle;
      this.serverHandle = null;
      await handle.close();
    }
  }

  /**
   * Handles runtime mode switches. Switching to `family` mode immediately shuts
   * down the Local MCP listener, closes all active connections, clears the token
   * index, and revokes all local MCP grants in `AiPermissionsStore` (ADR 008 D10).
   */
  async onRuntimeModeChanged(
    nextMode: RuntimeMode,
    actorProfileId = "system",
  ): Promise<{ revokedGrants: number; closedSessions: number; listenerStopped: boolean }> {
    this.runtimeMode = nextMode;
    if (nextMode !== "family") {
      return { revokedGrants: 0, closedSessions: 0, listenerStopped: false };
    }

    const listenerStopped = this.serverHandle !== null;
    const closedSessions = this.closeSessionsMatching(() => true);
    await this.stop();
    this.tokenDigestIndex.clear();

    const grants = await this.aiPermissionsStore.listLocalApps();
    let revokedGrants = 0;
    for (const grant of grants) {
      if (grant.revokedAt === null) {
        await this.aiPermissionsStore.revokeLocalApp(grant.clientId);
        revokedGrants += 1;
      }
    }

    this.auditLog.append({
      actorProfileId,
      action: "local_mcp.shutdown_family_mode",
      outcome: "success",
      metadata: { revokedGrants, closedSessions, listenerStopped },
    });

    return { revokedGrants, closedSessions, listenerStopped };
  }
}
