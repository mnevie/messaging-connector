import { randomUUID } from "node:crypto";
import {
  BRAIN_UPGRADE_REQUIRED_HTTP_STATUS,
  WRITER_LEASE_HEARTBEAT_MS,
  WRITER_LEASE_TTL_MS,
  validateBrainAuthorityTransition,
  type BrainAuthorityMode,
  type BrainVersionHandshakeResponse,
  type WriterLeaseSnapshot,
} from "@mnevie/brain-ports";
import type { BrokerConnectionStatus } from "../ui/ipc-types.js";
import type { LeaseStateMachine } from "./lease-state-machine.js";

export type { BrokerConnectionStatus };

export const DEFAULT_SESSION_HEARTBEAT_MS = 60_000 as const;
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000 as const;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 60_000 as const;
export const DEFAULT_RECONNECT_JITTER_RATIO = 0.25 as const;

export interface BrainConnectionStatusSnapshot {
  status: BrokerConnectionStatus;
  reconnectAttempt: number;
  nextReconnectDelayMs: number | null;
  sessionId: string | null;
  lastConnectedAtIso: string | null;
  lastHeartbeatAtIso: string | null;
  lastError: string | null;
  brainAuthorityMode: BrainAuthorityMode | null;
}

export interface BrokerStreamEvent {
  event: string;
  data: unknown;
}

export interface BrokerStreamHandle {
  close(): void;
}

export type BrokerStreamConnector = (input: {
  url: string;
  headers: Record<string, string>;
  onEvent: (evt: BrokerStreamEvent) => void;
  onError: (err: unknown, httpStatus?: number, body?: unknown) => void;
  onClose: () => void;
}) => Promise<BrokerStreamHandle>;

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export function computeReconnectDelayMs(
  attempt: number,
  options: BackoffOptions = {},
): number {
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS);
  const jitterRatio = Math.max(0, Math.min(0.9, options.jitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO));
  const random = options.random ?? Math.random;

  const safeAttempt = Math.max(0, Math.trunc(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
  const jitterFactor = 1 - jitterRatio + 2 * jitterRatio * Math.max(0, Math.min(1, random()));
  return Math.max(1, Math.round(exponential * jitterFactor));
}

export interface BrainConnectionManagerConfig {
  brokerBaseUrl?: string;
  authToken?: string;
  deviceId: string;
  brainVersion: string;
  protocolVersion?: string;
  upgradeUrl?: string;
  sessionHeartbeatMs?: number;
  leaseHeartbeatMs?: number;
  leaseTtlMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectJitterRatio?: number;
  initialAuthorityMode?: BrainAuthorityMode;
}

export interface BrainConnectionManagerDeps {
  leaseStateMachine: LeaseStateMachine;
  fetchImpl?: typeof fetch;
  streamConnector?: BrokerStreamConnector;
  random?: () => number;
  now?: () => number;
  onBrokerRequest?: (payload: unknown) => void;
  onPendingInboxWakeup?: (payload: unknown) => void;
  onAuthRejected?: (status: 401 | 403, code: string) => void;
  onAuthorityModeChanged?: (mode: BrainAuthorityMode) => void;
}

function parseSseBlock(rawBlock: string): BrokerStreamEvent | null {
  const lines = rawBlock.split(/\r?\n/);
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice("event:".length).trim() || "message";
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  const rawData = dataLines.join("\n");
  try {
    return { event: eventName, data: JSON.parse(rawData) as unknown };
  } catch {
    return { event: eventName, data: rawData };
  }
}

export class BrokerStreamHttpError extends Error {
  readonly httpStatus: number;
  readonly body: unknown;

  constructor(httpStatus: number, body: unknown) {
    super(`Stream HTTP ${httpStatus}`);
    this.name = "BrokerStreamHttpError";
    this.httpStatus = httpStatus;
    this.body = body;
  }
}

export function createFetchSseStreamConnector(fetchImpl: typeof fetch = fetch): BrokerStreamConnector {
  return async ({ url, headers, onEvent, onError, onClose }) => {
    const controller = new AbortController();
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      controller.abort();
    };

    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        ...headers,
        Accept: "text/event-stream",
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      let body: unknown = null;
      try {
        body = (await res.json()) as unknown;
      } catch {
        body = null;
      }
      throw new BrokerStreamHttpError(res.status, body);
    }

    if (!res.body) {
      onClose();
      return { close };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    void (async () => {
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let sepIdx = buffer.indexOf("\n\n");
          while (sepIdx !== -1) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            const parsed = parseSseBlock(rawBlock);
            if (parsed) {
              onEvent(parsed);
            }
            sepIdx = buffer.indexOf("\n\n");
          }
        }
        if (!closed) {
          closed = true;
          onClose();
        }
      } catch (err) {
        if (!closed) {
          closed = true;
          onError(err);
        }
      }
    })();

    return { close };
  };
}

interface HttpJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T | null;
}

export class BrainConnectionManager {
  private readonly leaseStateMachine: LeaseStateMachine;
  private readonly fetchImpl: typeof fetch;
  private readonly streamConnector: BrokerStreamConnector;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly onBrokerRequest?: (payload: unknown) => void;
  private readonly onPendingInboxWakeup?: (payload: unknown) => void;
  private readonly onAuthRejected?: (status: 401 | 403, code: string) => void;
  private readonly onAuthorityModeChanged?: (mode: BrainAuthorityMode) => void;

  private readonly statusListeners = new Set<(snapshot: BrainConnectionStatusSnapshot) => void>();

  private brokerBaseUrl: string | null = null;
  private authToken: string | null = null;
  private deviceId: string;
  private brainVersion: string;
  private protocolVersion: string;
  private upgradeUrl?: string;

  private sessionHeartbeatMs: number;
  private leaseHeartbeatMs: number;
  private leaseTtlMs: number;
  private reconnectBaseDelayMs: number;
  private reconnectMaxDelayMs: number;
  private reconnectJitterRatio: number;

  private status: BrokerConnectionStatus = "disconnected";
  private reconnectAttempt = 0;
  private nextReconnectDelayMs: number | null = null;
  private sessionId: string | null = null;
  private lastConnectedAtIso: string | null = null;
  private lastHeartbeatAtIso: string | null = null;
  private lastError: string | null = null;
  private brainAuthorityMode: BrainAuthorityMode | null = null;

  private running = false;
  private disposed = false;
  private connectInFlight: Promise<void> | null = null;
  private streamHandle: BrokerStreamHandle | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: BrainConnectionManagerConfig, deps: BrainConnectionManagerDeps) {
    this.leaseStateMachine = deps.leaseStateMachine;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.streamConnector = deps.streamConnector ?? createFetchSseStreamConnector(this.fetchImpl);
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? (() => Date.now());
    this.onBrokerRequest = deps.onBrokerRequest;
    this.onPendingInboxWakeup = deps.onPendingInboxWakeup;
    this.onAuthRejected = deps.onAuthRejected;
    this.onAuthorityModeChanged = deps.onAuthorityModeChanged;

    this.brokerBaseUrl = config.brokerBaseUrl?.trim().replace(/\/+$/, "") || null;
    this.authToken = config.authToken?.trim() || null;
    this.deviceId = config.deviceId;
    this.brainVersion = config.brainVersion;
    this.protocolVersion = config.protocolVersion ?? "1.0.0";
    this.upgradeUrl = config.upgradeUrl;
    this.brainAuthorityMode = config.initialAuthorityMode ?? null;

    this.sessionHeartbeatMs = config.sessionHeartbeatMs ?? DEFAULT_SESSION_HEARTBEAT_MS;
    this.leaseHeartbeatMs = config.leaseHeartbeatMs ?? WRITER_LEASE_HEARTBEAT_MS;
    this.leaseTtlMs = config.leaseTtlMs ?? WRITER_LEASE_TTL_MS;
    this.reconnectBaseDelayMs = config.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = config.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.reconnectJitterRatio = config.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO;

    if (this.leaseStateMachine.getSnapshot().state === "forced_update_required") {
      this.status = "forced_update_required";
    }
  }

  onStatusChanged(listener: (snapshot: BrainConnectionStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getStatus(): BrainConnectionStatusSnapshot {
    return {
      status: this.status,
      reconnectAttempt: this.reconnectAttempt,
      nextReconnectDelayMs: this.nextReconnectDelayMs,
      sessionId: this.sessionId,
      lastConnectedAtIso: this.lastConnectedAtIso,
      lastHeartbeatAtIso: this.lastHeartbeatAtIso,
      lastError: this.lastError,
      brainAuthorityMode: this.brainAuthorityMode,
    };
  }

  getConnectionCredentials(): {
    brokerBaseUrl: string | null;
    authToken: string | null;
    sessionId: string | null;
  } {
    return {
      brokerBaseUrl: this.brokerBaseUrl,
      authToken: this.authToken,
      sessionId: this.sessionId,
    };
  }

  /**
   * Applies an authoritative Brain mode (from handshake or post-activation),
   * strictly enforcing the one-way `cloud_legacy -> desktop_primary` invariant.
   */
  applyAuthorityMode(mode: BrainAuthorityMode): BrainAuthorityMode {
    const current = this.brainAuthorityMode ?? "cloud_legacy";
    const check = validateBrainAuthorityTransition(current, mode);
    if (!check.allowed) {
      // One-way invariant: never revert desktop_primary -> cloud_legacy.
      return current;
    }
    const changed = this.brainAuthorityMode !== mode;
    this.brainAuthorityMode = mode;
    if (changed) {
      this.onAuthorityModeChanged?.(mode);
      this.emitStatus();
    }
    return mode;
  }

  private emitStatus(): void {
    const snap = this.getStatus();
    for (const listener of Array.from(this.statusListeners)) {
      listener(snap);
    }
  }

  configure(update: {
    brokerBaseUrl?: string | null;
    authToken?: string | null;
    deviceId?: string;
    upgradeUrl?: string;
  }): void {
    if (update.brokerBaseUrl !== undefined) {
      this.brokerBaseUrl = update.brokerBaseUrl?.trim().replace(/\/+$/, "") || null;
    }
    if (update.authToken !== undefined) {
      this.authToken = update.authToken?.trim() || null;
    }
    if (update.deviceId !== undefined && update.deviceId.trim()) {
      this.deviceId = update.deviceId.trim();
    }
    if (update.upgradeUrl !== undefined) {
      this.upgradeUrl = update.upgradeUrl;
    }
  }

  private clearAllTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sessionHeartbeatTimer) {
      clearInterval(this.sessionHeartbeatTimer);
      this.sessionHeartbeatTimer = null;
    }
    if (this.leaseHeartbeatTimer) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = null;
    }
  }

  private closeStream(): void {
    if (this.streamHandle) {
      try {
        this.streamHandle.close();
      } catch {
        // Ignore stream close errors
      }
      this.streamHandle = null;
    }
  }

  private authHeaders(): Record<string, string> {
    const version = this.brainVersion.trim();
    return {
      Authorization: `Bearer ${this.authToken ?? ""}`,
      "Content-Type": "application/json",
      ...(version ? { "x-mnevie-brain-version": version } : {}),
    };
  }

  private async postJson<T = Record<string, unknown>>(
    pathName: string,
    body: unknown,
  ): Promise<HttpJsonResult<T>> {
    if (!this.brokerBaseUrl) {
      throw new Error("broker_base_url_unconfigured");
    }
    const res = await this.fetchImpl(`${this.brokerBaseUrl}${pathName}`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(body),
    });
    let data: T | null = null;
    try {
      data = (await res.json()) as T;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  /**
   * Allows external HTTP adapters (e.g. `BrainInferenceHttpAdapter.fetchPromptBundle` or inference proxy)
   * to notify the connection manager when the Cloud kill switch returns `426 Upgrade Required`.
   */
  notifyUpgradeRequired(payload: unknown): void {
    this.handle426UpgradeRequired(payload);
  }

  private handle426UpgradeRequired(payload: unknown): void {
    this.running = false;
    this.clearAllTimers();
    this.closeStream();
    this.nextReconnectDelayMs = null;

    const record =
      payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const minSupportedVersion =
      typeof record["minSupportedBrainVersion"] === "string"
        ? record["minSupportedBrainVersion"]
        : typeof record["minSupportedVersion"] === "string"
          ? record["minSupportedVersion"]
          : null;
    const reason =
      typeof record["killSwitchReason"] === "string"
        ? record["killSwitchReason"]
        : typeof record["reason"] === "string"
          ? record["reason"]
          : typeof record["message"] === "string"
            ? record["message"]
            : "Desktop Brain upgrade required to connect to Mnevie.";
    const upgradeUrl =
      typeof record["upgradeUrl"] === "string" ? record["upgradeUrl"] : this.upgradeUrl;

    this.status = "forced_update_required";
    this.lastError = "brain_upgrade_required";
    this.leaseStateMachine.onForcedUpdateRequired({
      minSupportedVersion,
      detectedAtBrainVersion: this.brainVersion,
      reason,
      ...(upgradeUrl ? { upgradeUrl } : {}),
    });
    this.emitStatus();
  }

  private get sessionTtlMs(): number {
    return Math.min(
      WRITER_LEASE_TTL_MS * 2,
      Math.max(this.leaseTtlMs, this.sessionHeartbeatMs * 2),
    );
  }

  private isSessionSupersededWithoutAnotherHolder(payload: unknown): boolean {
    if (!payload || typeof payload !== "object") {
      return false;
    }
    const errRecord = payload as Record<string, unknown>;
    const errCode = typeof errRecord["error"] === "string" ? errRecord["error"] : "";
    const hasExplicitHolder =
      Boolean(errRecord["activeLease"]) ||
      typeof errRecord["currentWriterGeneration"] === "number" ||
      typeof errRecord["holderDeviceId"] === "string";
    return !hasExplicitHolder && (errCode === "session_superseded" || errCode === "");
  }

  private extractHolderDeviceId(payload: unknown): string | null {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    const record = payload as Record<string, unknown>;
    const activeLease =
      record["activeLease"] && typeof record["activeLease"] === "object"
        ? (record["activeLease"] as Record<string, unknown>)
        : {};
    const raw =
      typeof activeLease["brainDeviceId"] === "string"
        ? activeLease["brainDeviceId"]
        : typeof record["holderDeviceId"] === "string"
          ? record["holderDeviceId"]
          : null;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : null;
  }

  private isReconnectableLeaseLoss(payload: unknown): boolean {
    if (!payload || typeof payload !== "object") {
      return false;
    }
    const record = payload as Record<string, unknown>;
    const errCode = typeof record["error"] === "string" ? record["error"] : "";
    const status = typeof record["status"] === "string" ? record["status"] : "";

    // Own lease expired while asleep/offline: no other device holds it; reconnect to re-acquire.
    if (errCode === "lease_expired" || status === "expired") {
      return true;
    }

    const holderDeviceId = this.extractHolderDeviceId(payload);
    // Active lease is still held by this same device (e.g. stale generation after reconnect race).
    if (holderDeviceId !== null && holderDeviceId === this.deviceId) {
      return true;
    }

    // Legacy server without activeLease on rejected_stale_generation: only treat as another holder
    // when status === "superseded" (which session-broker sets when brainDeviceId !== existing.brainDeviceId).
    if (errCode === "rejected_stale_generation" && status !== "superseded" && holderDeviceId === null) {
      return true;
    }

    return false;
  }

  private isLeaseConflict403(payload: unknown): boolean {
    if (!payload || typeof payload !== "object") {
      return false;
    }
    const errRecord = payload as Record<string, unknown>;
    const errCode = typeof errRecord["error"] === "string" ? errRecord["error"] : "";
    return (
      errCode === "rejected_stale_generation" ||
      errCode === "lease_superseded" ||
      errCode === "lease_held_by_other" ||
      Boolean(errRecord["activeLease"]) ||
      typeof errRecord["currentWriterGeneration"] === "number"
    );
  }

  private handleStreamHttpOrTransportError(
    err: unknown,
    httpStatus?: number,
    body?: unknown,
  ): void {
    const resolvedStatus =
      httpStatus ?? (err instanceof BrokerStreamHttpError ? err.httpStatus : undefined);
    const resolvedBody =
      body ?? (err instanceof BrokerStreamHttpError ? err.body : undefined);

    if (resolvedStatus === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS) {
      this.handle426UpgradeRequired(resolvedBody);
      return;
    }
    if (resolvedStatus === 409) {
      if (this.isSessionSupersededWithoutAnotherHolder(resolvedBody)) {
        this.scheduleReconnect("session_superseded");
      } else {
        this.handle409AnotherHolder(resolvedBody);
      }
      return;
    }
    if (resolvedStatus === 401 || resolvedStatus === 403) {
      this.running = false;
      this.clearAllTimers();
      this.closeStream();
      this.status = "disconnected";
      const errCode =
        resolvedBody && typeof resolvedBody === "object"
          ? (resolvedBody as Record<string, unknown>)["error"]
          : undefined;
      this.lastError =
        typeof errCode === "string" ? errCode : `stream_http_${resolvedStatus}`;
      this.emitStatus();
      this.onAuthRejected?.(resolvedStatus, this.lastError);
      return;
    }
    this.scheduleReconnect(
      err instanceof Error ? err.message : `stream_http_${resolvedStatus ?? "error"}`,
    );
  }

  private handle409AnotherHolder(payload: unknown): void {
    const record =
      payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const errCode =
      typeof record["error"] === "string" ? record["error"] : "confirmed_another_holder";
    const holderDeviceId = this.extractHolderDeviceId(payload);

    if (holderDeviceId !== null && holderDeviceId === this.deviceId) {
      this.scheduleReconnect(errCode);
      return;
    }

    this.running = false;
    this.clearAllTimers();
    this.closeStream();
    this.nextReconnectDelayMs = null;

    const activeLease =
      record["activeLease"] && typeof record["activeLease"] === "object"
        ? (record["activeLease"] as Record<string, unknown>)
        : {};
    const holderDeviceLabel =
      typeof record["holderDeviceLabel"] === "string"
        ? record["holderDeviceLabel"]
        : holderDeviceId;
    const currentWriterGeneration =
      typeof record["currentWriterGeneration"] === "number"
        ? record["currentWriterGeneration"]
        : typeof activeLease["writerGeneration"] === "number"
          ? activeLease["writerGeneration"]
          : undefined;

    this.lastError = errCode;
    this.leaseStateMachine.onAnotherHolderConfirmed({
      holderDeviceId,
      holderDeviceLabel,
      writerGeneration: currentWriterGeneration,
    });
    this.status = "disconnected";
    this.emitStatus();
  }

  private scheduleReconnect(errorCode: string): void {
    if (this.disposed || !this.running) {
      return;
    }
    if (this.leaseStateMachine.getSnapshot().state === "forced_update_required") {
      this.status = "forced_update_required";
      this.emitStatus();
      return;
    }

    this.clearAllTimers();
    this.closeStream();
    this.leaseStateMachine.onBrokerOffline();

    const delayMs = computeReconnectDelayMs(this.reconnectAttempt, {
      baseDelayMs: this.reconnectBaseDelayMs,
      maxDelayMs: this.reconnectMaxDelayMs,
      jitterRatio: this.reconnectJitterRatio,
      random: this.random,
    });
    this.reconnectAttempt += 1;
    this.nextReconnectDelayMs = delayMs;
    this.lastError = errorCode;
    this.status = this.reconnectAttempt > 1 ? "reconnecting" : "offline";
    this.emitStatus();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running && !this.disposed) {
        void this.connectOnce();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private startHeartbeats(): void {
    this.clearAllTimers();

    if (this.sessionHeartbeatMs > 0) {
      this.sessionHeartbeatTimer = setInterval(() => {
        void this.sendSessionHeartbeat();
      }, this.sessionHeartbeatMs);
      this.sessionHeartbeatTimer.unref?.();
    }

    if (this.leaseHeartbeatMs > 0) {
      this.leaseHeartbeatTimer = setInterval(() => {
        void this.sendLeaseHeartbeat();
      }, this.leaseHeartbeatMs);
      this.leaseHeartbeatTimer.unref?.();
    }
  }

  async sendSessionHeartbeat(): Promise<boolean> {
    if (this.disposed || !this.running || !this.sessionId) {
      return false;
    }
    const leaseSnap = this.leaseStateMachine.getSnapshot();
    const writerGeneration = Math.max(1, leaseSnap.writerGeneration);
    try {
      const res = await this.postJson("/v1/sessions/heartbeat", {
        deviceId: this.deviceId,
        sessionId: this.sessionId,
        writerGeneration,
        ttlMs: this.sessionTtlMs,
      });
      if (res.status === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS) {
        this.handle426UpgradeRequired(res.data);
        return false;
      }
      if (res.status === 409) {
        if (this.isSessionSupersededWithoutAnotherHolder(res.data)) {
          this.scheduleReconnect("session_superseded");
        } else {
          this.handle409AnotherHolder(res.data);
        }
        return false;
      }
      if (res.status === 401 || res.status === 403) {
        this.running = false;
        this.clearAllTimers();
        this.closeStream();
        this.status = "disconnected";
        this.lastError = String((res.data as Record<string, unknown> | null)?.["error"] ?? `http_${res.status}`);
        this.emitStatus();
        this.onAuthRejected?.(res.status, this.lastError);
        return false;
      }
      if (!res.ok) {
        this.scheduleReconnect(`session_heartbeat_http_${res.status}`);
        return false;
      }
      this.lastHeartbeatAtIso = new Date(this.now()).toISOString();
      this.emitStatus();
      return true;
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : "session_heartbeat_failed");
      return false;
    }
  }

  async sendLeaseHeartbeat(): Promise<boolean> {
    if (this.disposed || !this.running) {
      return false;
    }
    const leaseSnap = this.leaseStateMachine.getSnapshot();
    if (!leaseSnap.leaseId || leaseSnap.state !== "online_lease_held") {
      return false;
    }
    try {
      const res = await this.postJson<WriterLeaseSnapshot & Record<string, unknown>>(
        "/v1/brain/lease/heartbeat",
        {
          leaseId: leaseSnap.leaseId,
          brainDeviceId: this.deviceId,
          writerGeneration: leaseSnap.writerGeneration,
          ttlMs: this.leaseTtlMs,
        },
      );
      if (res.status === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS) {
        this.handle426UpgradeRequired(res.data);
        return false;
      }
      if (res.status === 409) {
        if (this.isReconnectableLeaseLoss(res.data)) {
          const errCode =
            res.data && typeof res.data === "object" && typeof res.data["error"] === "string"
              ? res.data["error"]
              : "lease_expired";
          this.scheduleReconnect(errCode);
          return false;
        }
        this.handle409AnotherHolder(res.data);
        return false;
      }
      if (res.status === 401 || res.status === 403) {
        if (res.status === 403 && this.isLeaseConflict403(res.data)) {
          if (this.isReconnectableLeaseLoss(res.data)) {
            const errCode =
              res.data && typeof res.data === "object" && typeof res.data["error"] === "string"
                ? res.data["error"]
                : "rejected_stale_generation";
            this.scheduleReconnect(errCode);
            return false;
          }
          this.handle409AnotherHolder(res.data);
          return false;
        }
        this.running = false;
        this.clearAllTimers();
        this.closeStream();
        this.status = "disconnected";
        this.lastError = String(
          (res.data as Record<string, unknown> | null)?.["error"] ?? `http_${res.status}`,
        );
        this.emitStatus();
        this.onAuthRejected?.(res.status, this.lastError);
        return false;
      }
      if (!res.ok || !res.data) {
        this.scheduleReconnect(`lease_heartbeat_http_${res.status}`);
        return false;
      }
      this.leaseStateMachine.onLeaseHeartbeatOk({
        leaseId: res.data.leaseId,
        writerGeneration: res.data.writerGeneration,
        expiresAtIso: res.data.expiresAt,
      });
      this.lastHeartbeatAtIso = new Date(this.now()).toISOString();
      this.emitStatus();
      return true;
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : "lease_heartbeat_failed");
      return false;
    }
  }

  async acquireLease(options: { takeover?: boolean } = {}): Promise<WriterLeaseSnapshot | null> {
    const res = await this.postJson<WriterLeaseSnapshot & Record<string, unknown>>(
      "/v1/brain/lease/acquire",
      {
        brainDeviceId: this.deviceId,
        ttlMs: this.leaseTtlMs,
        ...(options.takeover ? { takeover: true } : {}),
      },
    );
    if (res.status === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS) {
      this.handle426UpgradeRequired(res.data);
      return null;
    }
    if (res.status === 409) {
      if (this.isReconnectableLeaseLoss(res.data)) {
        const errCode =
          res.data && typeof res.data === "object" && typeof res.data["error"] === "string"
            ? res.data["error"]
            : "lease_conflict_self";
        this.scheduleReconnect(errCode);
        return null;
      }
      this.handle409AnotherHolder(res.data);
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      this.running = false;
      this.clearAllTimers();
      this.status = "disconnected";
      this.lastError = String((res.data as Record<string, unknown> | null)?.["error"] ?? `http_${res.status}`);
      this.emitStatus();
      this.onAuthRejected?.(res.status, this.lastError);
      return null;
    }
    if (!res.ok || !res.data) {
      throw new Error(`lease_acquire_http_${res.status}`);
    }
    if (options.takeover) {
      this.leaseStateMachine.onTakeoverConfirmed({
        leaseId: res.data.leaseId,
        writerGeneration: res.data.writerGeneration,
        expiresAtIso: res.data.expiresAt,
      });
    } else {
      this.leaseStateMachine.onLeaseAcquired({
        leaseId: res.data.leaseId,
        writerGeneration: res.data.writerGeneration,
        expiresAtIso: res.data.expiresAt,
      });
    }
    return res.data;
  }

  async releaseLease(): Promise<boolean> {
    const snap = this.leaseStateMachine.getSnapshot();
    if (!snap.leaseId || !this.brokerBaseUrl || !this.authToken) {
      this.leaseStateMachine.onLeaseReleased();
      return true;
    }
    try {
      const res = await this.postJson("/v1/brain/lease/release", {
        leaseId: snap.leaseId,
        brainDeviceId: this.deviceId,
        writerGeneration: Math.max(1, snap.writerGeneration),
      });
      this.leaseStateMachine.onLeaseReleased();
      return res.ok;
    } catch {
      this.leaseStateMachine.onLeaseReleased();
      return false;
    }
  }

  async start(options: { takeover?: boolean } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.leaseStateMachine.getSnapshot().state === "forced_update_required") {
      this.status = "forced_update_required";
      this.emitStatus();
      return;
    }
    if (!this.brokerBaseUrl || !this.authToken) {
      this.status = "disconnected";
      this.emitStatus();
      return;
    }
    this.running = true;
    this.reconnectAttempt = 0;
    this.nextReconnectDelayMs = null;
    await this.connectOnce(options);
  }

  async connectOnce(options: { takeover?: boolean } = {}): Promise<void> {
    if (this.connectInFlight) {
      return this.connectInFlight;
    }
    this.connectInFlight = this.doConnectOnce(options).finally(() => {
      this.connectInFlight = null;
    });
    return this.connectInFlight;
  }

  private async doConnectOnce(options: { takeover?: boolean } = {}): Promise<void> {
    if (this.disposed || !this.running) {
      return;
    }
    const currentLease = this.leaseStateMachine.getSnapshot();
    if (currentLease.state === "forced_update_required") {
      this.running = false;
      this.status = "forced_update_required";
      this.emitStatus();
      return;
    }
    if (currentLease.state === "confirmed_another_holder" && !options.takeover) {
      this.running = false;
      this.status = "disconnected";
      this.emitStatus();
      return;
    }
    if (!this.brokerBaseUrl || !this.authToken) {
      this.running = false;
      this.status = "disconnected";
      this.emitStatus();
      return;
    }

    this.status = this.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    this.emitStatus();

    try {
      // 1. Version handshake & 426 kill switch check
      const handshakeRes = await this.postJson<BrainVersionHandshakeResponse>(
        "/v1/brain/handshake",
        {
          clientKind: "desktop_brain",
          brainVersion: this.brainVersion,
          protocolVersion: this.protocolVersion,
          deviceId: this.deviceId,
        },
      );

      if (
        handshakeRes.status === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS ||
        (handshakeRes.data && handshakeRes.data.status === "upgrade_required")
      ) {
        this.handle426UpgradeRequired(handshakeRes.data);
        return;
      }
      if (handshakeRes.status === 401 || handshakeRes.status === 403) {
        this.running = false;
        this.status = "disconnected";
        this.lastError = String((handshakeRes.data as Record<string, unknown> | null)?.["error"] ?? `http_${handshakeRes.status}`);
        this.emitStatus();
        this.onAuthRejected?.(handshakeRes.status, this.lastError);
        return;
      }
      if (!handshakeRes.ok) {
        this.scheduleReconnect(`handshake_http_${handshakeRes.status}`);
        return;
      }

      if (handshakeRes.data && handshakeRes.data.status === "ok") {
        const mode = handshakeRes.data.brainAuthorityMode;
        if (mode === "cloud_legacy" || mode === "desktop_primary") {
          this.applyAuthorityMode(mode);
        }
      }

      // 2. Acquire (or verify) writer lease
      const lease = await this.acquireLease({ takeover: options.takeover });
      if (!lease) {
        // 426, 409, or 401/403 already handled cleanly
        return;
      }

      // 3. Register session connection
      const sessionId = `sess-${randomUUID()}`;
      this.sessionId = sessionId;
      const registerRes = await this.postJson("/v1/sessions/register", {
        deviceId: this.deviceId,
        sessionId,
        writerGeneration: lease.writerGeneration,
        protocolVersion: this.protocolVersion,
        brainVersion: this.brainVersion,
        ttlMs: this.sessionTtlMs,
      });

      if (registerRes.status === BRAIN_UPGRADE_REQUIRED_HTTP_STATUS) {
        this.handle426UpgradeRequired(registerRes.data);
        return;
      }
      if (registerRes.status === 409) {
        this.handle409AnotherHolder(registerRes.data);
        return;
      }
      if (!registerRes.ok) {
        this.scheduleReconnect(`register_http_${registerRes.status}`);
        return;
      }

      // 4. Open persistent SSE stream
      this.closeStream();
      const query = new URLSearchParams({
        deviceId: this.deviceId,
        sessionId,
        writerGeneration: String(lease.writerGeneration),
        protocolVersion: this.protocolVersion,
        brainVersion: this.brainVersion,
        ttlMs: String(this.sessionTtlMs),
      });
      const streamUrl = `${this.brokerBaseUrl}/v1/sessions/stream?${query.toString()}`;
      let streamFailedOnConnect = false;
      let handle: BrokerStreamHandle;
      try {
        handle = await this.streamConnector({
          url: streamUrl,
          headers: {
            Authorization: `Bearer ${this.authToken}`,
            ...(this.brainVersion.trim()
              ? { "x-mnevie-brain-version": this.brainVersion.trim() }
              : {}),
          },
          onEvent: (evt) => {
            if (evt.event === "request") {
              this.onBrokerRequest?.(evt.data);
            } else if (evt.event === "pending_inbox_available") {
              this.onPendingInboxWakeup?.(evt.data);
            }
          },
          onError: (err, httpStatus, body) => {
            streamFailedOnConnect = true;
            this.handleStreamHttpOrTransportError(err, httpStatus, body);
          },
          onClose: () => {
            if (this.running && !this.disposed) {
              this.scheduleReconnect("stream_closed");
            }
          },
        });
      } catch (err) {
        this.handleStreamHttpOrTransportError(err);
        return;
      }

      if (streamFailedOnConnect || !this.running || this.disposed) {
        try {
          handle.close();
        } catch {
          // Ignore close errors
        }
        return;
      }
      this.streamHandle = handle;

      this.reconnectAttempt = 0;
      this.nextReconnectDelayMs = null;
      this.lastConnectedAtIso = new Date(this.now()).toISOString();
      this.lastHeartbeatAtIso = this.lastConnectedAtIso;
      this.lastError = null;
      this.status = "connected";
      this.startHeartbeats();
      this.emitStatus();
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : "broker_connect_failed");
    }
  }

  async disconnect(options: { releaseLease?: boolean } = {}): Promise<void> {
    this.running = false;
    this.clearAllTimers();
    this.closeStream();
    this.nextReconnectDelayMs = null;

    const snap = this.leaseStateMachine.getSnapshot();
    const activeSessionId = this.sessionId;
    this.sessionId = null;

    if (activeSessionId && this.brokerBaseUrl && this.authToken) {
      try {
        await this.postJson("/v1/sessions/disconnect", {
          deviceId: this.deviceId,
          sessionId: activeSessionId,
          writerGeneration: Math.max(1, snap.writerGeneration),
        });
      } catch {
        // Best-effort disconnect
      }
    }

    if (options.releaseLease) {
      await this.releaseLease();
    } else {
      this.leaseStateMachine.onBrokerOffline();
    }

    if (this.leaseStateMachine.getSnapshot().state === "forced_update_required") {
      this.status = "forced_update_required";
    } else {
      this.status = "disconnected";
    }
    this.emitStatus();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.clearAllTimers();
    this.closeStream();
  }
}
