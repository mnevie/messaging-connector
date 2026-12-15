import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import type {
  VaultCapturePortRequestMessage,
  VaultCapturePortResponseMessage,
  WorkerProcessTransport,
} from "./brain-ipc-protocol.js";

/**
 * Explicit allowlist of host environment variables permitted to be forwarded to
 * forked Node.js worker child processes. Arbitrary host secrets (cloud keys,
 * database URLs, keyfile paths, OAuth tokens) are intentionally excluded.
 */
export const DEFAULT_WORKER_ENV_ALLOWLIST = [
  "NODE_ENV",
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "COMSPEC",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "MNEVIE_PROMPT_BUNDLE_TRUSTED_PUBLIC_KEYS_JSON",
  "MNEVIE_PROMPT_BUNDLE_PUBLIC_KEY",
  "MNEVIE_PROMPT_BUNDLE_KEY_ID",
] as const;

export interface BuildAllowlistedWorkerEnvOptions {
  baseEnv?: Readonly<Record<string, string | undefined>>;
  allowlist?: readonly string[];
  extraEnv?: Readonly<Record<string, string | undefined>>;
  generation: number;
  profileId?: string;
}

export function buildAllowlistedWorkerEnv(
  options: BuildAllowlistedWorkerEnvOptions,
): Record<string, string> {
  const source = options.baseEnv ?? process.env;
  const allowlist = options.allowlist ?? DEFAULT_WORKER_ENV_ALLOWLIST;
  const env: Record<string, string> = {};

  for (const key of allowlist) {
    const val = source[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }

  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (typeof val === "string") {
        env[key] = val;
      }
    }
  }

  env["MNEVIE_WORKER_CHILD_IPC"] = "1";
  env["MNEVIE_WORKER_GENERATION"] = String(options.generation);
  if (options.profileId) {
    env["MNEVIE_PROFILE_ID"] = options.profileId;
  }

  return env;
}

let globalWorkerGenerationCounter = 0;

export function nextWorkerGeneration(): number {
  globalWorkerGenerationCounter += 1;
  return globalWorkerGenerationCounter;
}

export interface NodeChildProcessTransportOptions {
  profileId?: string;
  cwd?: string;
  generation?: number;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  envAllowlist?: readonly string[];
  extraEnv?: Readonly<Record<string, string | undefined>>;
  execArgv?: string[];
  pipeStdioToParent?: boolean;
  onStdout?: (chunk: string | Uint8Array) => void;
  onStderr?: (chunk: string | Uint8Array) => void;
}

export interface NodeChildProcessTransport extends WorkerProcessTransport {
  readonly generation: number;
  readonly profileId: string | undefined;
  readonly cwd: string;
  readonly envKeys: readonly string[];
}

export function createNodeChildProcessTransport(
  modulePath: string,
  options: NodeChildProcessTransportOptions = {},
): NodeChildProcessTransport {
  const resolvedModulePath = path.resolve(modulePath);
  if (!fs.existsSync(resolvedModulePath)) {
    throw new Error(`Node worker module not found at ${resolvedModulePath}`);
  }

  const generation = options.generation ?? nextWorkerGeneration();
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });

  const env = buildAllowlistedWorkerEnv({
    baseEnv: options.baseEnv,
    allowlist: options.envAllowlist,
    extraEnv: options.extraEnv,
    generation,
    profileId: options.profileId,
  });

  const child = fork(resolvedModulePath, [], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    ...(options.execArgv ? { execArgv: options.execArgv } : {}),
  });

  if (options.onStdout) {
    child.stdout?.on("data", options.onStdout);
  } else if (options.pipeStdioToParent) {
    child.stdout?.on("data", (chunk: string | Uint8Array) => {
      process.stdout.write(chunk);
    });
  }

  if (options.onStderr) {
    child.stderr?.on("data", options.onStderr);
  } else if (options.pipeStdioToParent) {
    child.stderr?.on("data", (chunk: string | Uint8Array) => {
      process.stderr.write(chunk);
    });
  }

  const envKeys = Object.freeze(Object.keys(env).sort());

  return {
    generation,
    profileId: options.profileId,
    cwd,
    envKeys,
    get pid() {
      return child.pid;
    },
    postMessage(message: unknown): void {
      if (child.connected) {
        try {
          child.send(message as Parameters<ChildProcess["send"]>[0]);
        } catch {
          // Child disconnected concurrently; exit listener handles cleanup.
        }
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      child.on("message", listener);
      return () => {
        child.off("message", listener);
      };
    },
    onExit(listener: (code: number) => void): () => void {
      const handler = (code: number | null) => {
        listener(code ?? 1);
      };
      child.on("exit", handler);
      return () => {
        child.off("exit", handler);
      };
    },
    kill(): boolean {
      if (child.exitCode !== null || child.killed) {
        return false;
      }
      return child.kill("SIGKILL");
    },
  };
}

// ============================================================================
// Bounded Generation-Fenced Vault Capture Relay
// ============================================================================

export const DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_REQUESTS = 32;
export const DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CAPTURE_RELAY_REQUEST_TIMEOUT_MS = 15_000;

export interface BoundedCaptureRelayOptions {
  profileId: string;
  brainGeneration: number;
  connectorGeneration: number;
  maxOutstandingRequests?: number;
  maxOutstandingBytes?: number;
  requestTimeoutMs?: number;
  sendToBrain: (message: VaultCapturePortRequestMessage, brainGeneration: number) => boolean;
  sendToConnector: (
    message: VaultCapturePortResponseMessage,
    connectorGeneration: number,
    disconnected: boolean,
  ) => void;
  estimateBytes?: (message: VaultCapturePortRequestMessage) => number;
  now?: () => number;
}

export interface BoundedCaptureRelayStats {
  profileId: string;
  brainGeneration: number;
  connectorGeneration: number;
  brainAlive: boolean;
  connectorAlive: boolean;
  outstandingRequests: number;
  outstandingBytes: number;
  totalForwarded: number;
  totalCompleted: number;
  rejectedBackpressureCount: number;
  droppedStaleRepliesCount: number;
  rejectedStaleRequestsCount: number;
  timedOutCount: number;
}

interface PendingRelayEntry {
  requestId: string;
  byteSize: number;
  brainGeneration: number;
  connectorGeneration: number;
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

function defaultEstimateRequestBytes(message: VaultCapturePortRequestMessage): number {
  try {
    return Buffer.byteLength(JSON.stringify(message), "utf8");
  } catch {
    return 1024;
  }
}

/**
 * Bounded, generation-fenced Vault Capture relay binding exactly one
 * `(profileId, brainGeneration, connectorGeneration)` tuple.
 *
 * Invariants (ADR 008 §6.2):
 * - Enforces maxOutstandingRequests & maxOutstandingBytes before queueing,
 *   returning a 429/busy backpressure error so the Connector preserves its cursor.
 * - Rejects requests/replies from stale worker generations.
 * - Clears all pending calls immediately when either worker exits.
 * - Never logs message bodies, payloads, or attachment bytes.
 */
export class BoundedCaptureRelay {
  readonly profileId: string;
  private brainGeneration: number;
  private connectorGeneration: number;
  private readonly maxOutstandingRequests: number;
  private readonly maxOutstandingBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly sendToBrain: BoundedCaptureRelayOptions["sendToBrain"];
  private readonly sendToConnector: BoundedCaptureRelayOptions["sendToConnector"];
  private readonly estimateBytes: (message: VaultCapturePortRequestMessage) => number;
  private readonly now: () => number;

  private brainAlive = true;
  private connectorAlive = true;
  private outstandingBytes = 0;
  private totalForwarded = 0;
  private totalCompleted = 0;
  private rejectedBackpressureCount = 0;
  private droppedStaleRepliesCount = 0;
  private rejectedStaleRequestsCount = 0;
  private timedOutCount = 0;

  private readonly pending = new Map<string, PendingRelayEntry>();

  constructor(options: BoundedCaptureRelayOptions) {
    this.profileId = options.profileId;
    this.brainGeneration = options.brainGeneration;
    this.connectorGeneration = options.connectorGeneration;
    this.maxOutstandingRequests = Math.max(
      1,
      options.maxOutstandingRequests ?? DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_REQUESTS,
    );
    this.maxOutstandingBytes = Math.max(
      1024,
      options.maxOutstandingBytes ?? DEFAULT_CAPTURE_RELAY_MAX_OUTSTANDING_BYTES,
    );
    this.requestTimeoutMs = Math.max(
      100,
      options.requestTimeoutMs ?? DEFAULT_CAPTURE_RELAY_REQUEST_TIMEOUT_MS,
    );
    this.sendToBrain = options.sendToBrain;
    this.sendToConnector = options.sendToConnector;
    this.estimateBytes = options.estimateBytes ?? defaultEstimateRequestBytes;
    this.now = options.now ?? (() => Date.now());
  }

  getActiveGenerations(): { brainGeneration: number; connectorGeneration: number } {
    return {
      brainGeneration: this.brainGeneration,
      connectorGeneration: this.connectorGeneration,
    };
  }

  getStats(): BoundedCaptureRelayStats {
    return {
      profileId: this.profileId,
      brainGeneration: this.brainGeneration,
      connectorGeneration: this.connectorGeneration,
      brainAlive: this.brainAlive,
      connectorAlive: this.connectorAlive,
      outstandingRequests: this.pending.size,
      outstandingBytes: this.outstandingBytes,
      totalForwarded: this.totalForwarded,
      totalCompleted: this.totalCompleted,
      rejectedBackpressureCount: this.rejectedBackpressureCount,
      droppedStaleRepliesCount: this.droppedStaleRepliesCount,
      rejectedStaleRequestsCount: this.rejectedStaleRequestsCount,
      timedOutCount: this.timedOutCount,
    };
  }

  forwardRequestFromConnector(
    message: VaultCapturePortRequestMessage,
    connectorGeneration: number,
  ): boolean {
    if (connectorGeneration !== this.connectorGeneration || !this.connectorAlive) {
      this.rejectedStaleRequestsCount += 1;
      return false;
    }

    if (!this.brainAlive) {
      this.sendToConnector(
        {
          channel: VAULT_CAPTURE_IPC_CHANNEL,
          type: "vault_capture_response",
          requestId: message.requestId,
          error: {
            code: "vault_capture_port_unavailable",
            message: "Brain worker is unavailable.",
          },
        },
        connectorGeneration,
        true,
      );
      return false;
    }

    const byteSize = Math.max(1, this.estimateBytes(message));
    if (
      this.pending.size >= this.maxOutstandingRequests ||
      byteSize > this.maxOutstandingBytes ||
      this.outstandingBytes + byteSize > this.maxOutstandingBytes
    ) {
      this.rejectedBackpressureCount += 1;
      this.sendToConnector(
        {
          channel: VAULT_CAPTURE_IPC_CHANNEL,
          type: "vault_capture_response",
          requestId: message.requestId,
          error: {
            code: "vault_capture_backpressure",
            message: "429: Vault capture relay backpressure limit reached; retry later.",
          },
        },
        connectorGeneration,
        false,
      );
      return false;
    }

    const activeBrainGen = this.brainGeneration;
    const activeConnGen = this.connectorGeneration;

    const timer = setTimeout(() => {
      const entry = this.pending.get(message.requestId);
      if (!entry) return;
      this.pending.delete(message.requestId);
      this.outstandingBytes = Math.max(0, this.outstandingBytes - entry.byteSize);
      this.timedOutCount += 1;
      if (this.connectorAlive && entry.connectorGeneration === this.connectorGeneration) {
        this.sendToConnector(
          {
            channel: VAULT_CAPTURE_IPC_CHANNEL,
            type: "vault_capture_response",
            requestId: message.requestId,
            error: {
              code: "vault_capture_ipc_timeout",
              message: "Vault capture relay request timed out.",
            },
          },
          activeConnGen,
          false,
        );
      }
    }, this.requestTimeoutMs);
    timer.unref?.();

    const entry: PendingRelayEntry = {
      requestId: message.requestId,
      byteSize,
      brainGeneration: activeBrainGen,
      connectorGeneration: activeConnGen,
      startedAtMs: this.now(),
      timer,
    };

    this.pending.set(message.requestId, entry);
    this.outstandingBytes += byteSize;

    const delivered = this.sendToBrain(message, activeBrainGen);
    if (!delivered) {
      clearTimeout(timer);
      this.pending.delete(message.requestId);
      this.outstandingBytes = Math.max(0, this.outstandingBytes - byteSize);
      this.sendToConnector(
        {
          channel: VAULT_CAPTURE_IPC_CHANNEL,
          type: "vault_capture_response",
          requestId: message.requestId,
          error: {
            code: "vault_capture_port_unavailable",
            message: "Brain worker is unavailable.",
          },
        },
        activeConnGen,
        true,
      );
      return false;
    }

    this.totalForwarded += 1;
    return true;
  }

  forwardResponseFromBrain(
    message: VaultCapturePortResponseMessage,
    brainGeneration: number,
  ): boolean {
    if (brainGeneration !== this.brainGeneration) {
      this.droppedStaleRepliesCount += 1;
      return false;
    }

    const entry = this.pending.get(message.requestId);
    if (!entry) {
      this.droppedStaleRepliesCount += 1;
      return false;
    }

    if (
      entry.brainGeneration !== brainGeneration ||
      entry.connectorGeneration !== this.connectorGeneration ||
      !this.connectorAlive
    ) {
      clearTimeout(entry.timer);
      this.pending.delete(message.requestId);
      this.outstandingBytes = Math.max(0, this.outstandingBytes - entry.byteSize);
      this.droppedStaleRepliesCount += 1;
      return false;
    }

    clearTimeout(entry.timer);
    this.pending.delete(message.requestId);
    this.outstandingBytes = Math.max(0, this.outstandingBytes - entry.byteSize);
    this.totalCompleted += 1;
    this.sendToConnector(message, entry.connectorGeneration, false);
    return true;
  }

  onBrainExited(exitedGeneration: number): void {
    if (exitedGeneration !== this.brainGeneration) {
      return;
    }
    this.brainAlive = false;
    this.clearPendingAndNotifyConnector(true);
  }

  onConnectorExited(exitedGeneration: number): void {
    if (exitedGeneration !== this.connectorGeneration) {
      return;
    }
    this.connectorAlive = false;
    this.clearAllPendingSilently();
  }

  rebind(next: { brainGeneration?: number; connectorGeneration?: number }): void {
    if (next.brainGeneration !== undefined) {
      this.clearPendingAndNotifyConnector(true);
      this.brainGeneration = next.brainGeneration;
      this.brainAlive = true;
    }
    if (next.connectorGeneration !== undefined) {
      this.clearAllPendingSilently();
      this.connectorGeneration = next.connectorGeneration;
      this.connectorAlive = true;
    }
  }

  dispose(): void {
    this.brainAlive = false;
    this.connectorAlive = false;
    this.clearAllPendingSilently();
  }

  private clearAllPendingSilently(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.outstandingBytes = 0;
  }

  private clearPendingAndNotifyConnector(disconnected: boolean): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    this.outstandingBytes = 0;

    for (const entry of entries) {
      clearTimeout(entry.timer);
      if (this.connectorAlive && entry.connectorGeneration === this.connectorGeneration) {
        this.sendToConnector(
          {
            channel: VAULT_CAPTURE_IPC_CHANNEL,
            type: "vault_capture_response",
            requestId: entry.requestId,
            error: {
              code: "vault_capture_port_unavailable",
              message: "Brain worker exited before completing Vault Capture request.",
            },
          },
          entry.connectorGeneration,
          disconnected,
        );
      }
    }

    if (entries.length === 0 && disconnected && this.connectorAlive) {
      this.sendToConnector(
        {
          channel: VAULT_CAPTURE_IPC_CHANNEL,
          type: "vault_capture_response",
          requestId: "disconnected",
        },
        this.connectorGeneration,
        true,
      );
    }
  }
}
