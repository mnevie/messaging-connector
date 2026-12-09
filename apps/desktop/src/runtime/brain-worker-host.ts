import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { VaultCaptureLeaseStatus } from "@mnevie/brain-ports/ipc";
import type { BrainPauseMode, EmailDailyQuotaStatus } from "../ui/ipc-types.js";
import type { SystemResourceSample } from "./system-resource-monitor.js";
import {
  createElectronUtilityProcessTransport,
  isBrainToMainMessage,
  type BrainInitConfig,
  type BrainVaultStatsSnapshot,
  type MainToBrainMessage,
  type RawMessagePortLike,
  type VaultCapturePortRequestMessage,
  type VaultCapturePortResponseMessage,
  type WorkerProcessTransport,
} from "./brain-ipc-protocol.js";

export interface CreateElectronBrainWorkerTransportOptions {
  workerModulePath?: string;
  serviceName?: string;
  env?: Record<string, string | undefined>;
}

export function createElectronBrainWorkerTransport(
  options: CreateElectronBrainWorkerTransportOptions = {},
): WorkerProcessTransport {
  const workerModulePath =
    options.workerModulePath ?? fileURLToPath(new URL("./brain-worker.js", import.meta.url));
  return createElectronUtilityProcessTransport({
    workerModulePath,
    serviceName: options.serviceName ?? "mnevie-desktop-brain",
    env: options.env,
  });
}

export interface BrainWorkerHostHandlers {
  onTunnelVaultCaptureResponse?: (message: VaultCapturePortResponseMessage) => void;
  onBrainStatusChanged?: (stats: BrainVaultStatsSnapshot) => void;
  onError?: (errorCode: string, message?: string) => void;
  onExit?: (code: number) => void;
}

export interface BrainWorkerHostOptions {
  transport: WorkerProcessTransport;
  handlers?: BrainWorkerHostHandlers;
  rpcTimeoutMs?: number;
  initTimeoutMs?: number;
}

const DEFAULT_BRAIN_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_BRAIN_INIT_TIMEOUT_MS = 90_000;

export class BrainWorkerHost {
  private readonly transport: WorkerProcessTransport;
  private readonly handlers: BrainWorkerHostHandlers;
  private readonly rpcTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly pendingRpcs = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readyPromise: Promise<{ pid: number }>;
  private resolveReady!: (value: { pid: number }) => void;
  private rejectReady!: (err: Error) => void;
  private isReady = false;
  private exited = false;
  private disposed = false;
  private workerPid: number | undefined;
  private latestStats: BrainVaultStatsSnapshot | null = null;
  private readonly statusListeners = new Set<(stats: BrainVaultStatsSnapshot) => void>();
  private readonly exitListeners = new Set<(code: number) => void>();
  private readonly unsubMessage: () => void;
  private readonly unsubExit: () => void;

  constructor(options: BrainWorkerHostOptions) {
    this.transport = options.transport;
    this.handlers = options.handlers ?? {};
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_BRAIN_RPC_TIMEOUT_MS;
    this.initTimeoutMs =
      options.initTimeoutMs ?? options.rpcTimeoutMs ?? DEFAULT_BRAIN_INIT_TIMEOUT_MS;
    this.workerPid = options.transport.pid;

    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => {});

    this.unsubMessage = this.transport.onMessage((raw) => {
      this.handleWorkerMessage(raw);
    });
    this.unsubExit = this.transport.onExit((code) => {
      this.exited = true;
      this.rejectAllPending(new Error(`Brain worker exited with code ${code}`));
      this.handlers.onExit?.(code);
      for (const listener of Array.from(this.exitListeners)) {
        listener(code);
      }
    });
  }

  get pid(): number | undefined {
    return this.workerPid ?? this.transport.pid;
  }

  isAlive(): boolean {
    return !this.exited && !this.disposed;
  }

  onStatusChanged(listener: (stats: BrainVaultStatsSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getLatestStats(): BrainVaultStatsSnapshot | null {
    return this.latestStats;
  }

  onExit(listener: (code: number) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  private rejectAllPending(err: Error): void {
    if (!this.isReady) {
      this.isReady = true;
      this.rejectReady(err);
    }
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private callRpc<T>(
    buildMessage: (requestId: string) => MainToBrainMessage,
    transferPorts?: readonly unknown[],
    timeoutMsOverride?: number,
  ): Promise<T> {
    if (this.disposed || this.exited) {
      return Promise.reject(new Error("BrainWorkerHost is unavailable."));
    }
    const requestId = randomUUID();
    const timeoutMs = timeoutMsOverride ?? this.rpcTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(
          Object.assign(new Error(`Brain worker RPC timed out (${requestId})`), {
            code: "brain_worker_rpc_timeout",
          }),
        );
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.transport.postMessage(buildMessage(requestId), transferPorts);
    });
  }

  private handleWorkerMessage(raw: unknown): void {
    if (!isBrainToMainMessage(raw)) {
      return;
    }
    switch (raw.type) {
      case "ready": {
        this.workerPid = raw.pid;
        if (!this.isReady) {
          this.isReady = true;
          this.resolveReady({ pid: raw.pid });
        }
        return;
      }
      case "pong": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve({ ok: true });
        return;
      }
      case "rpc_result": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve(raw.data);
        return;
      }
      case "rpc_error": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.reject(
          Object.assign(new Error(`${raw.errorCode}: ${raw.message}`), {
            code: raw.errorCode,
          }),
        );
        return;
      }
      case "brain_status_changed": {
        this.latestStats = raw.stats;
        this.handlers.onBrainStatusChanged?.(raw.stats);
        for (const listener of Array.from(this.statusListeners)) {
          listener(raw.stats);
        }
        return;
      }
      case "tunnel_vault_capture_response": {
        this.handlers.onTunnelVaultCaptureResponse?.(raw.message);
        return;
      }
      case "error": {
        this.handlers.onError?.(raw.errorCode, raw.message);
        return;
      }
    }
  }

  async waitUntilReady(timeoutMs = this.initTimeoutMs): Promise<{ pid: number }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for Brain worker ready")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async ping(): Promise<boolean> {
    await this.callRpc<{ ok: true }>((requestId) => ({ type: "ping", requestId }));
    return true;
  }

  async init(config: BrainInitConfig = {}): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>(
      (requestId) => ({
        type: "init",
        requestId,
        config,
      }),
      undefined,
      this.initTimeoutMs,
    );
    this.latestStats = stats;
    return stats;
  }

  async attachVaultCapturePort(port1: RawMessagePortLike): Promise<void> {
    await this.callRpc<{ attached: boolean }>(
      (requestId) => ({ type: "attach_vault_capture_port", requestId }),
      [port1],
    );
  }

  async getVaultStats(): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "get_vault_stats",
      requestId,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setVaultLocked(locked: boolean): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_vault_locked",
      requestId,
      locked,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setLeaseMode(
    mode: VaultCaptureLeaseStatus,
    writerGeneration?: number,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_lease_mode",
      requestId,
      mode,
      ...(writerGeneration !== undefined ? { writerGeneration } : {}),
    }));
    this.latestStats = stats;
    return stats;
  }

  async setPauseMode(pauseMode: BrainPauseMode): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_pause_mode",
      requestId,
      pauseMode,
    }));
    this.latestStats = stats;
    return stats;
  }

  async updateSystemResources(
    sample: Partial<SystemResourceSample> | null,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "update_system_resources",
      requestId,
      sample,
    }));
    this.latestStats = stats;
    return stats;
  }

  async configureBrokerSession(input: {
    signedInUserId?: string | null;
    brokerBaseUrl?: string | null;
    authToken?: string | null;
    connect?: boolean;
    takeover?: boolean;
    releaseLease?: boolean;
  }): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "configure_broker_session",
      requestId,
      ...input,
    }));
    this.latestStats = stats;
    return stats;
  }

  async setEmailQuotaStatus(
    quota: EmailDailyQuotaStatus | null,
  ): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "set_email_quota_status",
      requestId,
      quota,
    }));
    this.latestStats = stats;
    return stats;
  }

  async recordProcessedEvent(input: {
    processedAtIso?: string;
    liveQueued?: number;
    backfillQueued?: number;
  } = {}): Promise<BrainVaultStatsSnapshot> {
    const stats = await this.callRpc<BrainVaultStatsSnapshot>((requestId) => ({
      type: "record_processed_event",
      requestId,
      ...input,
    }));
    this.latestStats = stats;
    return stats;
  }

  forwardTunnelCaptureRequest(message: VaultCapturePortRequestMessage): void {
    if (this.disposed || this.exited) {
      return;
    }
    this.transport.postMessage({
      type: "tunnel_vault_capture_request",
      requestId: message.requestId,
      message,
    } satisfies MainToBrainMessage);
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    if (!this.exited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.callRpc<{ stopped: boolean }>(
            (requestId) => ({ type: "stop", requestId }),
            undefined,
            timeoutMs,
          ).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubMessage();
    this.unsubExit();
    this.rejectAllPending(new Error("BrainWorkerHost disposed"));
    this.transport.kill();
  }
}
