import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  BrainAuthorityModeSchema,
  type BrainAuthorityMode,
} from "@mnevie/brain-ports";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  VaultCaptureRequestSchema,
  VaultCaptureResponseSchema,
  type VaultCaptureEndpoint,
  type VaultCaptureLeaseStatus,
  type VaultCaptureRequest,
  type VaultCaptureResponse,
} from "@mnevie/brain-ports/ipc";
import { IngestEventSchema } from "@mnevie/ingestion-protocol";
import type {
  ConnectorActionResult,
  ConnectorPluginContext,
  ConnectorSnapshot,
  ConnectorStatus,
  NormalizedIncomingEvent,
  OutgoingConnectorInstance,
  OutgoingSourceRegistration,
} from "@mnevie/connector-core";
import {
  buildSanitizedDiagnosticsSnapshot,
  sanitizeErrorCode,
  type SanitizedDiagnosticsSnapshot,
} from "@mnevie/connector-kit/diagnostics";

const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 100;
const DEFAULT_MAX_PENDING_EVENTS = 1_000;
const DEFAULT_SOURCE_ACCOUNT_ID = "local-default";

export type VaultCaptureTransport = (
  channel: string,
  request: VaultCaptureRequest,
) => Promise<VaultCaptureResponse>;

export const OutgoingLocalBrainConfigSchema = z.object({
  channel: z.string().min(1).default(VAULT_CAPTURE_IPC_CHANNEL),
  batchSize: z.number().int().min(1).max(MAX_BATCH_SIZE).default(DEFAULT_BATCH_SIZE),
  maxPendingEvents: z.number().int().min(1).default(DEFAULT_MAX_PENDING_EVENTS),
  sourceAccountId: z.string().min(1).default(DEFAULT_SOURCE_ACCOUNT_ID),
  observedLeaseGeneration: z.number().int().min(1).optional(),
  shadowMode: z.boolean().default(true),
  shadowParityEnabled: z.boolean().default(true),
  authorityMode: BrainAuthorityModeSchema.default("cloud_legacy"),
});

export type OutgoingLocalBrainParsedConfig = z.output<typeof OutgoingLocalBrainConfigSchema>;

export interface LocalBrainShadowParityStatus {
  shadowMode: boolean;
  shadowParityEnabled: boolean;
  authorityMode: BrainAuthorityMode;
  liveCloudWriter: "outgoing-mnevie";
  suppressesLiveCloudWriter: false;
}

export interface LocalBrainOutgoingConfig {
  channel?: string;
  batchSize?: number;
  maxPendingEvents?: number;
  sourceAccountId?: string;
  observedLeaseGeneration?: number;
  shadowMode?: boolean;
  shadowParityEnabled?: boolean;
  authorityMode?: BrainAuthorityMode;
  sendVaultCaptureRequest?: VaultCaptureTransport;
  captureEndpoint?: VaultCaptureEndpoint;
  now?: () => number;
}

export interface LocalBrainSourceStats {
  sourceId: string;
  displayName: string;
  kind: string;
  committedCount: number;
  deduplicatedCount: number;
  pendingCount: number;
  cursorCheckpoint: string | null;
  lastCommittedAtIso: string | null;
  lastError: string | null;
}

interface ManagedSourceEntry {
  source: OutgoingSourceRegistration;
  committedCount: number;
  deduplicatedCount: number;
  cursorCheckpoint: string | null;
  seqCounter: number;
  pendingQueue: NormalizedIncomingEvent[];
  lastCommittedAtIso: string | null;
  lastError: string | null;
  chain: Promise<void>;
}

function clampBatchSize(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_BATCH_SIZE;
  }
  const int = Math.trunc(raw);
  if (int < 1) return 1;
  if (int > MAX_BATCH_SIZE) return MAX_BATCH_SIZE;
  return int;
}

function clampMaxPendingEvents(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_MAX_PENDING_EVENTS;
  }
  return Math.max(1, Math.trunc(raw));
}

function toDiagnosticsStatus(
  status: ConnectorStatus,
):
  | "connected"
  | "reconnecting"
  | "requires_reconnect"
  | "paused"
  | "disconnected"
  | "update_required"
  | "takeover_displaced" {
  switch (status) {
    case "connected":
    case "reconnecting":
    case "requires_reconnect":
    case "paused":
    case "disconnected":
    case "update_required":
    case "takeover_displaced":
      return status;
    case "connecting":
      return "reconnecting";
    case "unavailable":
    default:
      return "disconnected";
  }
}

export class LocalBrainOutgoingInstance implements OutgoingConnectorInstance {
  private readonly ctx: ConnectorPluginContext<LocalBrainOutgoingConfig>;
  private readonly channel: string;
  private readonly batchSize: number;
  private readonly maxPendingEvents: number;
  private readonly sourceAccountId: string;
  private readonly now: () => number;

  private observedLeaseGeneration: number | undefined;
  private shadowMode: boolean;
  private shadowParityEnabled: boolean;
  private authorityMode: BrainAuthorityMode;
  private captureTransport: VaultCaptureTransport | null = null;

  private readonly sources = new Map<string, ManagedSourceEntry>();
  private readonly stateListeners = new Set<(snapshot: ConnectorSnapshot) => void>();

  private started = false;
  private stopped = false;
  private paused = false;
  private halted = false;
  private leaseStatus: VaultCaptureLeaseStatus = "unleased";
  private status: ConnectorStatus = "disconnected";
  private lastError: string | null = null;
  private lastSeenAtIso: string | null = null;
  private failedBatchesCount = 0;

  private constructor(
    ctx: ConnectorPluginContext<LocalBrainOutgoingConfig>,
    config: LocalBrainOutgoingConfig,
  ) {
    this.ctx = ctx;
    const parsed = OutgoingLocalBrainConfigSchema.parse({
      channel: config.channel?.trim() || VAULT_CAPTURE_IPC_CHANNEL,
      batchSize: clampBatchSize(config.batchSize),
      maxPendingEvents: clampMaxPendingEvents(config.maxPendingEvents),
      sourceAccountId: config.sourceAccountId?.trim() || DEFAULT_SOURCE_ACCOUNT_ID,
      ...(config.observedLeaseGeneration !== undefined
        ? { observedLeaseGeneration: config.observedLeaseGeneration }
        : {}),
      ...(config.shadowMode !== undefined ? { shadowMode: config.shadowMode } : {}),
      ...(config.shadowParityEnabled !== undefined
        ? { shadowParityEnabled: config.shadowParityEnabled }
        : {}),
      ...(config.authorityMode !== undefined ? { authorityMode: config.authorityMode } : {}),
    });
    this.channel = parsed.channel;
    this.batchSize = parsed.batchSize;
    this.maxPendingEvents = parsed.maxPendingEvents;
    this.sourceAccountId = parsed.sourceAccountId;
    this.observedLeaseGeneration = parsed.observedLeaseGeneration;
    this.shadowMode = parsed.shadowMode;
    this.shadowParityEnabled = parsed.shadowParityEnabled;
    this.authorityMode = parsed.authorityMode;
    this.now = config.now ?? (() => Date.now());

    if (typeof config.sendVaultCaptureRequest === "function") {
      this.captureTransport = config.sendVaultCaptureRequest;
    } else if (config.captureEndpoint && typeof config.captureEndpoint.handleCapture === "function") {
      const endpoint = config.captureEndpoint;
      this.captureTransport = async (_channel, request) => await endpoint.handleCapture(request);
    }
  }

  static async create(
    ctx: ConnectorPluginContext<LocalBrainOutgoingConfig>,
  ): Promise<LocalBrainOutgoingInstance> {
    return new LocalBrainOutgoingInstance(ctx, ctx.config ?? {});
  }

  setCaptureTransport(transport: VaultCaptureTransport | null): void {
    this.captureTransport = transport;
    if (!this.stopped && !this.halted && !this.paused && this.started) {
      this.status = transport ? "connected" : "disconnected";
      this.emitStateChanged();
    }
  }

  getLeaseStatus(): VaultCaptureLeaseStatus {
    return this.leaseStatus;
  }

  getShadowParityStatus(): LocalBrainShadowParityStatus {
    return {
      shadowMode: this.shadowMode,
      shadowParityEnabled: this.shadowParityEnabled,
      authorityMode: this.authorityMode,
      liveCloudWriter: "outgoing-mnevie",
      suppressesLiveCloudWriter: false,
    };
  }

  getSourceStats(sourceId: string): LocalBrainSourceStats | null {
    const entry = this.sources.get(sourceId);
    if (!entry) {
      return null;
    }
    return {
      sourceId: entry.source.id,
      displayName: entry.source.displayName,
      kind: entry.source.kind,
      committedCount: entry.committedCount,
      deduplicatedCount: entry.deduplicatedCount,
      pendingCount: entry.pendingQueue.length,
      cursorCheckpoint: entry.cursorCheckpoint,
      lastCommittedAtIso: entry.lastCommittedAtIso,
      lastError: entry.lastError,
    };
  }

  private getOrCreateSourceEntry(source: OutgoingSourceRegistration): ManagedSourceEntry {
    const existing = this.sources.get(source.id);
    if (existing) {
      existing.source = { ...source };
      return existing;
    }
    const created: ManagedSourceEntry = {
      source: { ...source },
      committedCount: 0,
      deduplicatedCount: 0,
      cursorCheckpoint: null,
      seqCounter: 0,
      pendingQueue: [],
      lastCommittedAtIso: null,
      lastError: null,
      chain: Promise.resolve(),
    };
    this.sources.set(source.id, created);
    return created;
  }

  private enqueueTask(entry: ManagedSourceEntry, task: () => Promise<void>): Promise<void> {
    const next = entry.chain.then(task, task);
    entry.chain = next.catch(() => {});
    return next;
  }

  private computeTotals(): {
    committedEvents: number;
    deduplicatedEvents: number;
    queuedEvents: number;
  } {
    let committedEvents = 0;
    let deduplicatedEvents = 0;
    let queuedEvents = 0;
    for (const entry of this.sources.values()) {
      committedEvents += entry.committedCount;
      deduplicatedEvents += entry.deduplicatedCount;
      queuedEvents += entry.pendingQueue.length;
    }
    return { committedEvents, deduplicatedEvents, queuedEvents };
  }

  private computeEffectiveStatus(): { status: ConnectorStatus; statusLabel: string } {
    if (this.halted) {
      return { status: "takeover_displaced", statusLabel: "Takeover displaced" };
    }
    if (this.stopped || !this.started) {
      return { status: "disconnected", statusLabel: this.stopped ? "Stopped" : "Not started" };
    }
    if (this.paused) {
      if (this.lastError === "disk_low") {
        return { status: "paused", statusLabel: "Paused (Low disk)" };
      }
      if (this.lastError === "paused_all") {
        return { status: "paused", statusLabel: "Paused (Everything)" };
      }
      if (this.lastError === "forced_update_required") {
        return { status: "update_required", statusLabel: "Update Required (426)" };
      }
      return { status: "paused", statusLabel: "Paused" };
    }
    if (!this.captureTransport) {
      return { status: "disconnected", statusLabel: "Waiting for Brain IPC" };
    }
    if (this.status === "reconnecting") {
      return { status: "reconnecting", statusLabel: "Reconnecting to Brain" };
    }
    if (this.status === "paused") {
      return {
        status: "paused",
        statusLabel:
          this.lastError === "disk_low"
            ? "Paused (Low disk)"
            : this.lastError === "paused_all"
              ? "Paused (Everything)"
              : "Brain capture paused",
      };
    }
    return {
      status: "connected",
      statusLabel:
        this.leaseStatus === "active_self" ? "Connected" : "Connected (Offline / Unleased)",
    };
  }

  private emitStateChanged(): void {
    if (this.stateListeners.size === 0) {
      return;
    }
    const snapshot = this.getSnapshot();
    for (const listener of Array.from(this.stateListeners)) {
      if (!this.stateListeners.has(listener)) {
        continue;
      }
      try {
        listener(snapshot);
      } catch (err) {
        this.ctx.onError(err);
      }
    }
  }

  private enqueuePendingEvents(
    entry: ManagedSourceEntry,
    events: readonly NormalizedIncomingEvent[],
  ): void {
    for (const item of events) {
      entry.pendingQueue.push(item);
    }
    if (entry.pendingQueue.length > this.maxPendingEvents) {
      const overflow = entry.pendingQueue.length - this.maxPendingEvents;
      entry.pendingQueue.splice(0, overflow);
      this.ctx.logger.warn("local_brain_pending_overflow", {
        sourceId: entry.source.id,
        droppedEvents: overflow,
        maxPendingEvents: this.maxPendingEvents,
      });
    }
  }

  private async flushSource(entry: ManagedSourceEntry): Promise<void> {
    if (this.stopped || this.halted || this.paused || !this.captureTransport) {
      return;
    }

    while (
      !this.stopped &&
      !this.halted &&
      !this.paused &&
      Boolean(this.captureTransport) &&
      entry.pendingQueue.length > 0
    ) {
      const rawBatch = entry.pendingQueue.slice(0, this.batchSize);
      const validBatch: NormalizedIncomingEvent[] = [];
      const invalidErrors: unknown[] = [];

      for (const item of rawBatch) {
        const parsedEvent = IngestEventSchema.safeParse(item.event);
        if (parsedEvent.success) {
          validBatch.push(item);
        } else {
          invalidErrors.push(parsedEvent.error);
        }
      }

      if (invalidErrors.length > 0) {
        // Drop only malformed event(s) from the front slice while preserving valid siblings.
        entry.pendingQueue.splice(0, rawBatch.length, ...validBatch);
        this.failedBatchesCount += invalidErrors.length;
        this.lastError = sanitizeErrorCode(invalidErrors[0]);
        entry.lastError = this.lastError;
        this.ctx.logger.warn("local_brain_invalid_event_dropped", {
          sourceId: entry.source.id,
          droppedCount: invalidErrors.length,
          preservedValidCount: validBatch.length,
        });
        for (const err of invalidErrors) {
          this.ctx.onError(err);
        }
        this.emitStateChanged();
        if (validBatch.length === 0) {
          continue;
        }
      }

      const lastItem = validBatch[validBatch.length - 1]!;
      const nextSeq = entry.seqCounter + validBatch.length;
      const candidateCursor = `seq:${nextSeq}:${lastItem.event.sourceEventId}:${lastItem.event.occurredAt}`;

      let request: VaultCaptureRequest;
      try {
        request = VaultCaptureRequestSchema.parse({
          requestId: randomUUID(),
          connectorId: this.ctx.connectorId || "local-brain",
          sourceAccountId: this.sourceAccountId,
          channelId: entry.source.id,
          events: validBatch.map((item) => item.event),
          cursorCheckpoint: candidateCursor,
          ...(this.observedLeaseGeneration !== undefined
            ? { observedLeaseGeneration: this.observedLeaseGeneration }
            : {}),
        });
      } catch (err) {
        // Malformed request envelope; drop this slice and isolate error without advancing cursor.
        entry.pendingQueue.splice(0, validBatch.length);
        this.failedBatchesCount += 1;
        this.lastError = sanitizeErrorCode(err);
        entry.lastError = this.lastError;
        this.ctx.onError(err);
        this.emitStateChanged();
        continue;
      }

      let response: VaultCaptureResponse;
      try {
        const rawResponse = await this.captureTransport(this.channel, request);
        response = VaultCaptureResponseSchema.parse(rawResponse);
      } catch (err) {
        // Bounded transport error: leave batch in pendingQueue, do NOT advance cursor.
        this.failedBatchesCount += 1;
        const code = sanitizeErrorCode(err);
        this.lastError = code;
        entry.lastError = code;
        this.status = "reconnecting";
        this.ctx.logger.warn("local_brain_ipc_transport_error", {
          sourceId: entry.source.id,
          errorCode: code,
          pendingEvents: entry.pendingQueue.length,
        });
        this.emitStateChanged();
        return;
      }

      this.leaseStatus = response.leaseStatus;

      if (response.leaseStatus === "superseded_other" || response.errorCode === "lease_superseded") {
        // Another Desktop is confirmed as active writer lease holder -> halt capture immediately.
        this.halted = true;
        this.status = "takeover_displaced";
        this.lastError = "takeover_displaced";
        entry.lastError = "takeover_displaced";
        this.ctx.logger.warn("local_brain_takeover_displaced", {
          sourceId: entry.source.id,
          leaseStatus: response.leaseStatus,
        });
        this.emitStateChanged();
        return;
      }

      if (!response.ok) {
        // Vault rejected batch (e.g. vault_locked, disk_low, paused_all) -> keep batch & cursor unchanged.
        this.failedBatchesCount += 1;
        const code = response.errorCode ?? "vault_capture_rejected";
        this.lastError = code;
        entry.lastError = code;
        this.status =
          code === "vault_locked" || code === "paused_all" || code === "disk_low"
            ? "paused"
            : "reconnecting";
        this.ctx.logger.warn("local_brain_capture_rejected", {
          sourceId: entry.source.id,
          errorCode: code,
          pendingEvents: entry.pendingQueue.length,
        });
        this.emitStateChanged();
        return;
      }

      // Committed atomically by Brain Vault -> advance cursor and pop committed batch.
      entry.pendingQueue.splice(0, validBatch.length);
      entry.seqCounter = nextSeq;
      entry.cursorCheckpoint = response.cursorCheckpoint;
      entry.committedCount += response.committedEvidenceIds.length;
      entry.deduplicatedCount += response.deduplicatedCount;
      entry.lastCommittedAtIso = new Date(this.now()).toISOString();
      entry.lastError = null;

      this.lastSeenAtIso = entry.lastCommittedAtIso;
      this.lastError = null;
      this.status = "connected";
      this.emitStateChanged();
    }
  }

  async registerSource(source: OutgoingSourceRegistration): Promise<void> {
    this.getOrCreateSourceEntry(source);
    this.emitStateChanged();
  }

  async start(): Promise<void> {
    if (this.stopped || this.started) {
      return;
    }
    this.started = true;
    if (!this.halted && !this.paused) {
      this.status = this.captureTransport ? "connected" : "disconnected";
    }
    this.emitStateChanged();
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.started = false;
    await Promise.allSettled(Array.from(this.sources.values(), (entry) => entry.chain));
    this.status = "disconnected";
    this.emitStateChanged();
  }

  async ingest(sourceId: string, events: readonly NormalizedIncomingEvent[]): Promise<void> {
    if (this.stopped || this.halted || events.length === 0) {
      return;
    }
    const entry = this.getOrCreateSourceEntry({
      id: sourceId,
      displayName: sourceId,
      kind: sourceId,
    });

    await this.enqueueTask(entry, async () => {
      if (this.stopped || this.halted || events.length === 0) {
        return;
      }
      this.enqueuePendingEvents(entry, events);
      if (!this.captureTransport || this.paused) {
        this.emitStateChanged();
        return;
      }
      await this.flushSource(entry);
    });
  }

  getSnapshot(): ConnectorSnapshot {
    const totals = this.computeTotals();
    const effective = this.computeEffectiveStatus();
    const sourceRows = Array.from(this.sources.values()).map((entry) => [
      entry.source.displayName,
      String(entry.committedCount),
      String(entry.deduplicatedCount),
      String(entry.pendingQueue.length),
      entry.cursorCheckpoint ?? "—",
    ]);

    return {
      status: effective.status,
      statusLabel: effective.statusLabel,
      queuedEvents: totals.queuedEvents,
      lastSeenAtIso: this.lastSeenAtIso,
      unavailableReason: this.halted
        ? "Capture halted: another device holds the active Brain writer lease."
        : (this.paused || this.status === "paused") && this.lastError === "disk_low"
          ? "Capture paused safely: low disk space. Free disk space to resume."
          : (this.paused || this.status === "paused") && this.lastError === "paused_all"
            ? "Capture paused by user (Pause everything)."
            : !this.captureTransport && this.started && !this.stopped
              ? "Vault Capture IPC transport is not attached."
              : null,
      uiView: {
        overviewCard: {
          metrics: [
            { label: "Committed", value: String(totals.committedEvents) },
            { label: "Pending", value: String(totals.queuedEvents) },
            { label: "Lease", value: this.leaseStatus },
            {
              label: "Mode",
              value: this.shadowMode ? `Shadow (${this.authorityMode})` : this.authorityMode,
            },
          ],
          primaryAction: this.paused
            ? { actionId: "resume", label: "Resume Capture", variant: "primary" }
            : { actionId: "drain_now", label: "Flush Pending", variant: "secondary" },
        },
        sections: [
          {
            id: "vault-capture",
            title: "Local Brain Vault Capture",
            description: `IPC channel ${this.channel}`,
            blocks: [
              {
                type: "metrics",
                items: [
                  { label: "Committed", value: String(totals.committedEvents) },
                  { label: "Deduplicated", value: String(totals.deduplicatedEvents) },
                  { label: "Pending", value: String(totals.queuedEvents) },
                  { label: "Failed Batches", value: String(this.failedBatchesCount) },
                  { label: "Lease Status", value: this.leaseStatus },
                  { label: "Shadow Mode", value: this.shadowMode ? "Enabled" : "Disabled" },
                  {
                    label: "Shadow Parity",
                    value: this.shadowParityEnabled ? "Enabled" : "Disabled",
                  },
                  { label: "Authority Mode", value: this.authorityMode },
                ],
              },
              {
                type: "actions",
                items: [
                  { actionId: "drain_now", label: "Flush Pending", variant: "secondary" },
                  this.paused
                    ? { actionId: "resume", label: "Resume", variant: "primary" }
                    : { actionId: "pause", label: "Pause", variant: "secondary" },
                ],
              },
            ],
          },
          {
            id: "sources",
            title: "Captured Sources",
            blocks: [
              {
                type: "table",
                columns: ["Source", "Committed", "Deduplicated", "Pending", "Cursor"],
                rows: sourceRows,
                emptyText: "No incoming sources registered.",
              },
            ],
          },
        ],
      },
    };
  }

  onStateChanged(listener: (snapshot: ConnectorSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async invokeAction(
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult> {
    if (this.stopped) {
      return {
        ok: false,
        errorCode: "connector_stopped",
        errorMessage: "Local Brain connector is stopped.",
      };
    }

    switch (actionId) {
      case "drain_now":
      case "flush_now": {
        if (this.halted) {
          return {
            ok: false,
            errorCode: "takeover_displaced",
            errorMessage: "Capture halted because another device holds the writer lease.",
          };
        }
        await Promise.all(
          Array.from(this.sources.values(), (entry) =>
            this.enqueueTask(entry, () => this.flushSource(entry)),
          ),
        );
        const totals = this.computeTotals();
        return {
          ok: true,
          data: {
            committed: totals.committedEvents,
            deduplicated: totals.deduplicatedEvents,
            pending: totals.queuedEvents,
          },
        };
      }

      case "pause":
      case "pause_all": {
        if (this.halted) {
          return {
            ok: false,
            errorCode: "takeover_displaced",
            errorMessage: "Capture halted because another device holds the writer lease.",
          };
        }
        this.paused = true;
        this.status = "paused";
        if (actionId === "pause_all") {
          this.lastError = "paused_all";
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "resume":
      case "resume_all": {
        if (this.halted) {
          return {
            ok: false,
            errorCode: "takeover_displaced",
            errorMessage: "Capture halted because another device holds the writer lease.",
          };
        }
        this.paused = false;
        this.lastError = null;
        this.status = this.captureTransport ? "connected" : "disconnected";
        this.emitStateChanged();
        await Promise.all(
          Array.from(this.sources.values(), (entry) =>
            this.enqueueTask(entry, () => this.flushSource(entry)),
          ),
        );
        return { ok: true };
      }

      case "sync_runtime_status": {
        const leaseState =
          typeof payload?.["leaseState"] === "string" ? payload["leaseState"] : undefined;
        const pauseMode =
          typeof payload?.["pauseMode"] === "string" ? payload["pauseMode"] : undefined;
        const lowDiskSpace = payload?.["lowDiskSpace"] === true;
        if (typeof payload?.["shadowMode"] === "boolean") {
          this.shadowMode = payload["shadowMode"];
        }
        if (typeof payload?.["shadowParityEnabled"] === "boolean") {
          this.shadowParityEnabled = payload["shadowParityEnabled"];
        }
        if (
          payload?.["authorityMode"] === "cloud_legacy" ||
          payload?.["authorityMode"] === "desktop_primary"
        ) {
          this.authorityMode = payload["authorityMode"];
        }

        if (leaseState === "confirmed_another_holder") {
          this.halted = true;
          this.leaseStatus = "superseded_other";
          this.status = "takeover_displaced";
          this.lastError = "takeover_displaced";
          this.emitStateChanged();
          return { ok: true };
        }

        // Non-superseded leaseState clears any prior takeover displacement cleanly.
        let recoveredFromHalt = false;
        if (this.halted && leaseState !== undefined) {
          this.halted = false;
          this.leaseStatus = leaseState === "online_lease_held" ? "active_self" : "unleased";
          if (this.lastError === "takeover_displaced") {
            this.lastError = null;
          }
          recoveredFromHalt = true;
        } else if (leaseState === "online_lease_held") {
          this.leaseStatus = "active_self";
        } else if (
          leaseState === "accountless_local" ||
          leaseState === "offline_lease_unverified"
        ) {
          this.leaseStatus = "unleased";
        }

        if (lowDiskSpace) {
          this.paused = true;
          this.status = "paused";
          this.lastError = "disk_low";
          this.emitStateChanged();
          return { ok: true };
        }

        if (leaseState === "forced_update_required") {
          this.paused = true;
          this.status = "update_required";
          this.lastError = "forced_update_required";
          this.emitStateChanged();
          return { ok: true };
        }

        if (pauseMode === "paused_all") {
          this.paused = true;
          this.status = "paused";
          this.lastError = "paused_all";
          this.emitStateChanged();
          return { ok: true };
        }

        if (
          !this.halted &&
          (recoveredFromHalt ||
            (this.paused &&
              (this.lastError === "paused_all" ||
                this.lastError === "disk_low" ||
                this.lastError === "forced_update_required" ||
                this.lastError === null)))
        ) {
          this.paused = false;
          this.lastError = null;
          this.status = this.captureTransport ? "connected" : "disconnected";
          this.emitStateChanged();
          await Promise.all(
            Array.from(this.sources.values(), (entry) =>
              this.enqueueTask(entry, () => this.flushSource(entry)),
            ),
          );
        } else {
          this.emitStateChanged();
        }
        return { ok: true };
      }

      case "takeover": {
        if (typeof payload?.["observedLeaseGeneration"] === "number") {
          const gen = payload["observedLeaseGeneration"];
          if (Number.isInteger(gen) && gen >= 1) {
            this.observedLeaseGeneration = gen;
          }
        }
        this.halted = false;
        this.paused = false;
        this.leaseStatus = this.observedLeaseGeneration ? "active_self" : "unleased";
        this.lastError = null;
        this.status = this.captureTransport ? "connected" : "disconnected";
        this.emitStateChanged();
        await Promise.all(
          Array.from(this.sources.values(), (entry) =>
            this.enqueueTask(entry, () => this.flushSource(entry)),
          ),
        );
        return { ok: true };
      }

      default:
        return {
          ok: false,
          errorCode: "unknown_action",
          errorMessage: `Unknown action "${actionId}".`,
        };
    }
  }

  async exportDiagnostics(): Promise<SanitizedDiagnosticsSnapshot> {
    const totals = this.computeTotals();
    const effective = this.computeEffectiveStatus();
    return buildSanitizedDiagnosticsSnapshot({
      appId: `local-brain:${this.ctx.connectorId}`,
      clientVersion: this.ctx.appVersion,
      status: toDiagnosticsStatus(effective.status),
      error: this.lastError,
      generatedAt: new Date(this.now()).toISOString(),
      counters: {
        uploadedEvents: totals.committedEvents,
        queuedEvents: totals.queuedEvents,
        failedBatches: this.failedBatchesCount,
      },
    });
  }
}
