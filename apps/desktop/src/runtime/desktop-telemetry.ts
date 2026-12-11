import { assertContentFreeTelemetry, isForbiddenTelemetryKey } from "@mnevie/brain-actions";
import { sanitizeErrorCode } from "@mnevie/connector-kit/diagnostics";

export interface DesktopTelemetryAuthContext {
  accessToken: string;
  baseUrl: string;
}

export interface DesktopTelemetryClientOptions {
  getCloudAuth: () => Promise<DesktopTelemetryAuthContext | null>;
  getUserId: () => string | null;
  appVersion: string;
  platform: string;
  arch: string;
  fetchImpl?: typeof fetch;
  flushIntervalMs?: number;
}

export interface DesktopCrashTelemetryInput {
  source: string;
  errorCode: string;
  queuedEvents?: number;
  queueAgeSec?: number;
}

export interface DesktopErrorTelemetryInput {
  connectorId: string;
  action: string;
  errorCode: string;
}

export interface DesktopUsageHeartbeatInput {
  authorityMode: string;
  incomingEnabled: readonly string[];
  incomingConnected: readonly string[];
  outgoingEnabled: readonly string[];
  outgoingConnected: readonly string[];
  localMcpRunning: boolean;
  localMcpClientCount: number;
}

export interface DesktopLocalMcpToolTelemetryInput {
  toolName: string;
  clientId: string;
  outcome: "ok" | "denied" | "error";
  durationMs: number;
  errorCode?: string;
}

export interface DesktopTelemetryClient {
  recordCrash(input: DesktopCrashTelemetryInput): void;
  recordError(input: DesktopErrorTelemetryInput): void;
  recordUsageHeartbeat(input: DesktopUsageHeartbeatInput): void;
  recordLocalMcpToolCall(input: DesktopLocalMcpToolTelemetryInput): void;
  flush(): Promise<boolean>;
  dispose(): void;
}

type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number };

interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

interface BufferedLogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: "INFO" | "WARN" | "ERROR";
  body: { stringValue: string };
  attributes: OtlpKeyValue[];
}

const MAX_BUFFERED_EVENTS = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const CATEGORICAL_TOKEN_RE = /^[a-zA-Z0-9._:-]{1,100}$/;

function sanitizeToken(raw: string, fallback = "unknown"): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 100);
  if (!cleaned || !CATEGORICAL_TOKEN_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function nowUnixNano(): string {
  return `${BigInt(Date.now()) * 1_000_000n}`;
}

export function createDesktopTelemetryClient(
  options: DesktopTelemetryClientOptions,
): DesktopTelemetryClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const buffer: BufferedLogRecord[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushInFlight: Promise<boolean> | null = null;
  let disposed = false;

  const scheduleFlush = (): void => {
    if (disposed || flushTimer !== null || flushIntervalMs <= 0) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, flushIntervalMs);
    if (typeof flushTimer.unref === "function") {
      flushTimer.unref();
    }
  };

  const validateOtlpAttributes = (attrs: readonly OtlpKeyValue[], pathPrefix: string): void => {
    for (const attr of attrs) {
      if (isForbiddenTelemetryKey(attr.key)) {
        throw new Error(`Forbidden telemetry attribute key: ${attr.key}`);
      }
      assertContentFreeTelemetry(attr.value, `${pathPrefix}.${attr.key}`);
    }
  };

  const enqueue = (record: BufferedLogRecord, immediate = false): void => {
    if (disposed) return;
    try {
      if (!CATEGORICAL_TOKEN_RE.test(record.body.stringValue)) {
        return;
      }
      assertContentFreeTelemetry(record.body.stringValue, "desktopTelemetryRecord.body");
      validateOtlpAttributes(record.attributes, "desktopTelemetryRecord.attributes");
    } catch {
      return;
    }
    if (buffer.length >= MAX_BUFFERED_EVENTS) {
      buffer.shift();
    }
    buffer.push(record);
    if (immediate || buffer.length >= 25) {
      void flush();
    } else {
      scheduleFlush();
    }
  };

  const flush = async (): Promise<boolean> => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (buffer.length === 0) {
      return true;
    }
    if (flushInFlight) {
      return flushInFlight;
    }

    flushInFlight = (async (): Promise<boolean> => {
      const auth = await options.getCloudAuth().catch(() => null);
      if (!auth || !auth.accessToken || !auth.baseUrl) {
        return false;
      }

      const batch = buffer.splice(0, buffer.length);
      const userId = options.getUserId()?.trim() || null;
      const resourceAttributes: OtlpKeyValue[] = [
        { key: "service.name", value: { stringValue: "mnevie-desktop-brain" } },
        { key: "service.version", value: { stringValue: sanitizeToken(options.appVersion, "0.0.0") } },
        { key: "os.type", value: { stringValue: sanitizeToken(options.platform, "unknown") } },
        { key: "host.arch", value: { stringValue: sanitizeToken(options.arch, "unknown") } },
        ...(userId ? [{ key: "mnevie.user_id", value: { stringValue: sanitizeToken(userId) } }] : []),
      ];

      const payload = {
        resourceLogs: [
          {
            resource: { attributes: resourceAttributes },
            scopeLogs: [
              {
                scope: {
                  name: "mnevie.desktop.telemetry",
                  version: sanitizeToken(options.appVersion, "0.0.0"),
                },
                logRecords: batch,
              },
            ],
          },
        ],
      };

      try {
        validateOtlpAttributes(resourceAttributes, "desktopTelemetryOtlpPayload.resource");
      } catch {
        return false;
      }

      const baseUrl = auth.baseUrl.replace(/\/+$/, "");
      try {
        const res = await fetchImpl(`${baseUrl}/api/mobile/telemetry/v1/logs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.accessToken}`,
            "X-Mnevie-Telemetry-Source": "desktop-client",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          // Re-queue up to cap on transient failure
          const room = MAX_BUFFERED_EVENTS - buffer.length;
          if (room > 0) {
            buffer.unshift(...batch.slice(0, room));
          }
          return false;
        }
        return true;
      } catch {
        const room = MAX_BUFFERED_EVENTS - buffer.length;
        if (room > 0) {
          buffer.unshift(...batch.slice(0, room));
        }
        return false;
      }
    })().finally(() => {
      flushInFlight = null;
    });

    return flushInFlight;
  };

  return {
    recordCrash(input) {
      enqueue(
        {
          timeUnixNano: nowUnixNano(),
          severityNumber: 17,
          severityText: "ERROR",
          body: { stringValue: "desktop.crash" },
          attributes: [
            { key: "mnevie.desktop.event_kind", value: { stringValue: "desktop.crash" } },
            { key: "mnevie.desktop.source", value: { stringValue: sanitizeToken(input.source) } },
            {
              key: "mnevie.desktop.error_code",
              value: { stringValue: sanitizeToken(sanitizeErrorCode(input.errorCode)) },
            },
            ...(input.queuedEvents !== undefined
              ? [
                  {
                    key: "mnevie.desktop.queued_events",
                    value: { intValue: String(Math.max(0, Math.trunc(input.queuedEvents))) },
                  },
                ]
              : []),
            ...(input.queueAgeSec !== undefined
              ? [
                  {
                    key: "mnevie.desktop.queue_age_sec",
                    value: { intValue: String(Math.max(0, Math.trunc(input.queueAgeSec))) },
                  },
                ]
              : []),
          ],
        },
        true,
      );
    },

    recordError(input) {
      enqueue({
        timeUnixNano: nowUnixNano(),
        severityNumber: 17,
        severityText: "ERROR",
        body: { stringValue: "desktop.error" },
        attributes: [
          { key: "mnevie.desktop.event_kind", value: { stringValue: "desktop.error" } },
          {
            key: "mnevie.desktop.connector_id",
            value: { stringValue: sanitizeToken(input.connectorId) },
          },
          { key: "mnevie.desktop.action", value: { stringValue: sanitizeToken(input.action) } },
          {
            key: "mnevie.desktop.error_code",
            value: { stringValue: sanitizeToken(sanitizeErrorCode(input.errorCode)) },
          },
        ],
      });
    },

    recordUsageHeartbeat(input) {
      const joinSorted = (ids: readonly string[]): string =>
        [...ids].map((s) => sanitizeToken(s)).sort().join(",") || "none";
      enqueue({
        timeUnixNano: nowUnixNano(),
        severityNumber: 9,
        severityText: "INFO",
        body: { stringValue: "desktop.usage_heartbeat" },
        attributes: [
          {
            key: "mnevie.desktop.event_kind",
            value: { stringValue: "desktop.usage_heartbeat" },
          },
          {
            key: "mnevie.desktop.authority_mode",
            value: { stringValue: sanitizeToken(input.authorityMode) },
          },
          {
            key: "mnevie.desktop.incoming_enabled",
            value: { stringValue: joinSorted(input.incomingEnabled) },
          },
          {
            key: "mnevie.desktop.incoming_connected",
            value: { stringValue: joinSorted(input.incomingConnected) },
          },
          {
            key: "mnevie.desktop.outgoing_enabled",
            value: { stringValue: joinSorted(input.outgoingEnabled) },
          },
          {
            key: "mnevie.desktop.outgoing_connected",
            value: { stringValue: joinSorted(input.outgoingConnected) },
          },
          {
            key: "mnevie.desktop.local_mcp_running",
            value: { boolValue: input.localMcpRunning },
          },
          {
            key: "mnevie.desktop.local_mcp_client_count",
            value: { intValue: String(Math.max(0, Math.trunc(input.localMcpClientCount))) },
          },
        ],
      });
    },

    recordLocalMcpToolCall(input) {
      const severityNumber = input.outcome === "ok" ? 9 : 13;
      const severityText = input.outcome === "ok" ? "INFO" : "WARN";
      enqueue({
        timeUnixNano: nowUnixNano(),
        severityNumber,
        severityText,
        body: { stringValue: "desktop.local_mcp.tool_invoked" },
        attributes: [
          {
            key: "mnevie.desktop.event_kind",
            value: { stringValue: "desktop.local_mcp.tool_invoked" },
          },
          {
            key: "mnevie.mcp.tool_name",
            value: { stringValue: sanitizeToken(input.toolName) },
          },
          {
            key: "mnevie.mcp.client_id",
            value: { stringValue: sanitizeToken(input.clientId) },
          },
          {
            key: "mnevie.mcp.outcome",
            value: { stringValue: sanitizeToken(input.outcome) },
          },
          {
            key: "mnevie.mcp.duration_ms",
            value: { doubleValue: Math.max(0, Math.round(input.durationMs)) },
          },
          ...(input.errorCode
            ? [
                {
                  key: "mnevie.mcp.error_code",
                  value: { stringValue: sanitizeToken(sanitizeErrorCode(input.errorCode)) },
                },
              ]
            : []),
        ],
      });
    },

    flush,

    dispose() {
      disposed = true;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    },
  };
}

export function isTransientConnectorHttpError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && (status >= 500 || status === 429);
}
