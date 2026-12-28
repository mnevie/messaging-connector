import * as crypto from "node:crypto";
import type Database from "better-sqlite3-multiple-ciphers";
import { z } from "zod";
import {
  LocalHybridSearchEngine,
  frameUntrustedEvidence,
} from "@mnevie/brain-context";
import { D22DeletionCascadeService } from "@mnevie/brain-intake";
import {
  D22ReassessmentService,
  ForgetWithSuppressionService,
} from "@mnevie/brain-memory";
import {
  SearchDocumentKindSchema,
  type BrainStoragePort,
  type EmbeddingPort,
  type InferencePort,
  type OrganizerPort,
  type SearchDocumentKind,
  type SearchIndexPort,
  type StoredEvidenceRecord,
  type VaultEpisode,
  type VaultFact,
  type VaultPerson,
  type VaultPreference,
  type VaultRoutine,
  type VaultTombstone,
} from "@mnevie/brain-ports";
import {
  SqliteContextQueryAdapter,
  executeSqliteD22DeletionCascade,
} from "@mnevie/brain-storage-sqlite";
import type {
  MemoryExplorerAttachmentMeta,
  MemoryExplorerBrowseFilters,
  MemoryExplorerBrowseInput,
  MemoryExplorerBrowseResult,
  MemoryExplorerConversationalPreview,
  MemoryExplorerDecisionTraceView,
  MemoryExplorerEditPatch,
  MemoryExplorerEditableTargetKind,
  MemoryExplorerEpisodeView,
  MemoryExplorerEvidenceView,
  MemoryExplorerFactView,
  MemoryExplorerKnowledgeEntryView,
  MemoryExplorerKnowledgeKind,
  MemoryExplorerKnowledgeStatus,
  MemoryExplorerLinkMemoryKind,
  MemoryExplorerLinkRole,
  MemoryExplorerMutateInput,
  MemoryExplorerMutateResult,
  MemoryExplorerOrganizerItemType,
  MemoryExplorerOrganizerLinkView,
  MemoryExplorerPersonView,
  MemoryExplorerPlaceView,
  MemoryExplorerPreferenceView,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
  MemoryExplorerRevisionView,
  MemoryExplorerRoutineView,
  MemoryExplorerScope,
  MemoryExplorerSearchHitView,
  MemoryExplorerSearchInput,
  MemoryExplorerSearchResult,
  MemoryExplorerSummaryView,
  MemoryExplorerWriteAuthority,
} from "../ui/ipc-types.js";

export interface VaultWriteAuthorityInputs {
  boundUserId: string | null;
  leaseMode: "unleased" | "active_self" | "superseded_other";
  vaultLocked: boolean;
  signedOutLocked: boolean;
  deviceSwitchReadOnly: boolean;
  holderDeviceLabel?: string | null;
  hasPendingCollision?: boolean;
}

export function evaluateVaultWriteAuthority(
  input: VaultWriteAuthorityInputs,
): MemoryExplorerWriteAuthority {
  const hasPendingCollision = Boolean(input.hasPendingCollision);
  const isReadOnly =
    input.boundUserId === null ||
    input.leaseMode !== "active_self" ||
    input.vaultLocked ||
    input.signedOutLocked ||
    input.deviceSwitchReadOnly ||
    hasPendingCollision;

  let reasonCode: MemoryExplorerWriteAuthority["reasonCode"] = "writable";
  let reasonLabel = "Active writer lease — edits enabled";

  if (input.vaultLocked) {
    reasonCode = "vault_locked";
    reasonLabel = "Vault Locked — Read-Only";
  } else if (input.signedOutLocked) {
    reasonCode = "signed_out_locked";
    reasonLabel = "Signed Out & Locked — Read-Only";
  } else if (hasPendingCollision) {
    reasonCode = "pending_collision";
    reasonLabel = "Vault Account Collision Pending — Read-Only";
  } else if (input.boundUserId === null) {
    reasonCode = "accountless_local";
    reasonLabel = "Accountless local Vault — Read-Only";
  } else if (input.deviceSwitchReadOnly || input.leaseMode === "superseded_other") {
    reasonCode = input.deviceSwitchReadOnly ? "device_switch_read_only" : "superseded_other";
    const holder = input.holderDeviceLabel ? ` (${input.holderDeviceLabel})` : "";
    reasonLabel = `Another device holds the writer lease${holder} — Read-Only`;
  } else if (input.leaseMode !== "active_self") {
    reasonCode = "unleased";
    reasonLabel = "Unleased / Offline — Read-Only";
  }

  return {
    isReadOnly,
    reasonCode,
    reasonLabel,
    boundUserId: input.boundUserId,
    leaseMode: input.leaseMode,
    vaultLocked: input.vaultLocked,
    signedOutLocked: input.signedOutLocked,
    deviceSwitchReadOnly: input.deviceSwitchReadOnly,
    holderDeviceLabel: input.holderDeviceLabel ?? null,
  };
}

export function getWriteBlockedErrorCode(
  authority: MemoryExplorerWriteAuthority,
): "read_only_vault" | "writer_lease_required" {
  switch (authority.reasonCode) {
    case "vault_locked":
    case "signed_out_locked":
    case "accountless_local":
    case "pending_collision":
      return "read_only_vault";
    case "unleased":
    case "device_switch_read_only":
    case "superseded_other":
    case "writable":
      return "writer_lease_required";
  }
}

export function assertVaultWritable(authority: MemoryExplorerWriteAuthority): void {
  if (!authority.isReadOnly) {
    return;
  }
  const errorCode = getWriteBlockedErrorCode(authority);
  throw Object.assign(new Error(authority.reasonLabel), { code: errorCode });
}

export type VaultKnowledgeKind = MemoryExplorerKnowledgeKind;
export type VaultKnowledgeStatus = MemoryExplorerKnowledgeStatus;
export type OrganizerItemType = MemoryExplorerOrganizerItemType;

export interface KnowledgeEntryRecord {
  id: string;
  kind: VaultKnowledgeKind;
  title: string;
  content: string;
  subjectId: string;
  status: VaultKnowledgeStatus;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  authoredBy?: string | null;
  confirmedByUser: boolean;
  confirmedAt?: string | null;
  supersededById?: string | null;
  supersedesId?: string | null;
  decisionId?: string | null;
  confidence: number;
  participantIds: string[];
  evidenceIds: string[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryOrganizerLinkRecord {
  linkId: string;
  memoryKind: MemoryExplorerLinkMemoryKind;
  memoryId: string;
  organizerItemType: OrganizerItemType;
  organizerItemId: string;
  organizerItemTitle?: string | null;
  linkRole: MemoryExplorerLinkRole;
  createdBy: "user" | "pipeline" | "mobile_capture";
  createdAt: string;
  updatedAt: string;
}

export type MemoryRevisionOperation =
  | "edit"
  | "merge"
  | "supersede"
  | "link"
  | "unlink"
  | "conversational_edit"
  | "confirm"
  | "forget"
  | "retract";

export interface MemoryRevisionRecord {
  revisionId: string;
  targetKind: string;
  targetId: string;
  operation: MemoryRevisionOperation;
  beforeSnapshotJson: string;
  afterSnapshotJson: string;
  undoneAt?: string | null;
  createdAt: string;
}

export interface CompactionCheckpointRecord {
  scopeKey: string;
  lastCompactedPeriodKey?: string | null;
  oldestEvidenceAt?: string | null;
  newestEvidenceAt?: string | null;
  compactedWindowCount: number;
  status: "idle" | "running" | "completed" | "paused" | "failed" | string;
  updatedAt: string;
}

export interface V4BrainStoragePortExtension {
  knowledgeEntries?: {
    upsert(record: KnowledgeEntryRecord): Promise<KnowledgeEntryRecord>;
    get(id: string): Promise<KnowledgeEntryRecord | null>;
    list(filter?: {
      kind?: VaultKnowledgeKind;
      status?: VaultKnowledgeStatus;
      subjectId?: string;
      decisionId?: string;
      supersededById?: string;
      supersedesId?: string;
      confirmedByUser?: boolean;
      includeSuperseded?: boolean;
      limit?: number;
    }): Promise<KnowledgeEntryRecord[]>;
    delete(id: string): Promise<boolean>;
  };
  memoryOrganizerLinks?: {
    upsert(record: MemoryOrganizerLinkRecord): Promise<MemoryOrganizerLinkRecord>;
    get(linkId: string): Promise<MemoryOrganizerLinkRecord | null>;
    list(filter?: {
      memoryKind?: MemoryExplorerLinkMemoryKind;
      memoryId?: string;
      organizerItemType?: OrganizerItemType;
      organizerItemId?: string;
      linkRole?: MemoryExplorerLinkRole;
      limit?: number;
    }): Promise<MemoryOrganizerLinkRecord[]>;
    delete(linkId: string): Promise<boolean>;
    deleteByOrganizerItem?(organizerItemType: OrganizerItemType, organizerItemId: string): Promise<number>;
    deleteByMemory?(memoryKind: MemoryExplorerLinkMemoryKind, memoryId: string): Promise<number>;
  };
  memoryRevisions?: {
    append(record: MemoryRevisionRecord): Promise<MemoryRevisionRecord>;
    upsert?(record: MemoryRevisionRecord): Promise<MemoryRevisionRecord>;
    get(revisionId: string): Promise<MemoryRevisionRecord | null>;
    list(filter?: {
      targetKind?: string;
      targetId?: string;
      operation?: MemoryRevisionOperation;
      includeUndone?: boolean;
      limit?: number;
    }): Promise<MemoryRevisionRecord[]>;
    markUndone?(revisionId: string, undoneAt: string): Promise<MemoryRevisionRecord | null>;
  };
  compactionCheckpoints?: {
    upsert(record: CompactionCheckpointRecord): Promise<CompactionCheckpointRecord>;
    get(scopeKey: string): Promise<CompactionCheckpointRecord | null>;
    list(): Promise<CompactionCheckpointRecord[]>;
  };
}

export interface V4BrainContextQueryExtension {
  listKnowledgeEntries?(filter?: {
    kind?: VaultKnowledgeKind;
    decisionId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<KnowledgeEntryRecord[]>;
  listMemoryOrganizerLinks?(filter?: {
    memoryKind?: MemoryExplorerLinkMemoryKind;
    memoryId?: string;
    organizerItemType?: OrganizerItemType;
    organizerItemId?: string;
    limit?: number;
  }): Promise<MemoryOrganizerLinkRecord[]>;
  queryDecisionTrace?(params?: {
    decisionId?: string;
    query?: string;
    subjectId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<{
    decisions: Array<{
      decision: KnowledgeEntryRecord;
      rationale: KnowledgeEntryRecord[];
      constraints: KnowledgeEntryRecord[];
      alternatives: KnowledgeEntryRecord[];
      outcomes: KnowledgeEntryRecord[];
      supersessionChain: KnowledgeEntryRecord[];
      replacedBy: KnowledgeEntryRecord | null;
      supersedes: KnowledgeEntryRecord | null;
      linkedOrganizerItems: MemoryOrganizerLinkRecord[];
    }>;
    undone: {
      openQuestions: KnowledgeEntryRecord[];
      activeCommitments: KnowledgeEntryRecord[];
      unresolvedGoals: KnowledgeEntryRecord[];
    };
    linkedOrganizerItems: MemoryOrganizerLinkRecord[];
    totalMatchedDecisions: number;
  } | null>;
}

export interface V4HistoricalCompactionPort {
  compactHistoricalWindows?(options?: {
    nowMs?: number;
    scopeKey?: string;
    granularities?: readonly ("monthly" | "quarterly" | "yearly")[];
    maxPeriodsPerRun?: number;
    consolidateFineGrainedSummaries?: boolean;
    dryRun?: boolean;
  }): Promise<{
    scopeKey: string;
    status: "completed" | "skipped_paused" | "no_eligible_periods";
    compactedPeriodKeys: string[];
    compactedWindowCount: number;
    checkpoint?: CompactionCheckpointRecord | null;
  }>;
  compactHistoricalPeriods?(input?: {
    nowIso?: string;
    maxPeriods?: number;
    horizonDays?: number;
  }): Promise<{
    compactedCount: number;
    lastCompactedPeriodKey?: string | null;
    summaryIds?: string[];
  }>;
}

export interface CompactionSchedulerTickInput {
  pauseMode: "active" | "paused_processing" | "paused_all";
  onBattery: boolean;
  lowDiskSpace: boolean;
  liveQueued: number;
  backfillQueued: number;
  storage: BrainStoragePort;
  compactionService?: V4HistoricalCompactionPort;
  sqliteDb?: Database.Database | null;
  now?: () => number;
}

export interface CompactionSchedulerTickResult {
  executed: boolean;
  skippedReason?:
    | "paused"
    | "on_battery"
    | "low_disk_space"
    | "higher_priority_lane_busy"
    | "service_unavailable";
  compactedCount: number;
  checkpoint?: CompactionCheckpointRecord | null;
}

/**
 * P3 Background Multi-Year Historical Compaction tick helper.
 * Strictly yields to live and 14-day backfill lanes, pause modes, battery, and low-disk guards.
 */
export async function runCompactionSchedulerTick(
  input: CompactionSchedulerTickInput,
): Promise<CompactionSchedulerTickResult> {
  if (input.pauseMode !== "active") {
    return { executed: false, skippedReason: "paused", compactedCount: 0 };
  }
  if (input.onBattery) {
    return { executed: false, skippedReason: "on_battery", compactedCount: 0 };
  }
  if (input.lowDiskSpace) {
    return { executed: false, skippedReason: "low_disk_space", compactedCount: 0 };
  }
  if (input.liveQueued > 0 || input.backfillQueued > 0) {
    return { executed: false, skippedReason: "higher_priority_lane_busy", compactedCount: 0 };
  }
  if (!input.compactionService) {
    return { executed: false, skippedReason: "service_unavailable", compactedCount: 0 };
  }

  const nowMs = (input.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  let compactedDelta = 0;
  let lastPeriod: string | null = null;
  let serviceCheckpoint: CompactionCheckpointRecord | null = null;

  if (input.compactionService.compactHistoricalWindows) {
    const res = await input.compactionService.compactHistoricalWindows({
      nowMs,
      scopeKey: "global_historical",
      maxPeriodsPerRun: 1,
    });
    compactedDelta = res.compactedWindowCount;
    lastPeriod = res.compactedPeriodKeys[res.compactedPeriodKeys.length - 1] ?? null;
    serviceCheckpoint = res.checkpoint ?? null;
  } else if (input.compactionService.compactHistoricalPeriods) {
    const res = await input.compactionService.compactHistoricalPeriods({ nowIso });
    compactedDelta = res.compactedCount;
    lastPeriod = res.lastCompactedPeriodKey ?? null;
  }

  if (serviceCheckpoint) {
    return {
      executed: true,
      compactedCount: compactedDelta,
      checkpoint: serviceCheckpoint,
    };
  }

  const ext = input.storage as BrainStoragePort & V4BrainStoragePortExtension;
  let prevCheckpoint: CompactionCheckpointRecord | null = null;
  if (ext.compactionCheckpoints) {
    prevCheckpoint = await ext.compactionCheckpoints.get("global_historical");
  } else if (input.sqliteDb && hasSqliteTable(input.sqliteDb, "compaction_checkpoints")) {
    const row = input.sqliteDb
      .prepare("SELECT * FROM compaction_checkpoints WHERE scope_key = ?")
      .get("global_historical") as
      | {
          scope_key: string;
          last_compacted_period_key: string | null;
          oldest_evidence_at: string | null;
          newest_evidence_at: string | null;
          compacted_window_count: number;
          status: string;
          updated_at: string;
        }
      | undefined;
    if (row) {
      prevCheckpoint = {
        scopeKey: row.scope_key,
        lastCompactedPeriodKey: row.last_compacted_period_key,
        oldestEvidenceAt: row.oldest_evidence_at,
        newestEvidenceAt: row.newest_evidence_at,
        compactedWindowCount: row.compacted_window_count,
        status: row.status,
        updatedAt: row.updated_at,
      };
    }
  }

  let checkpoint: CompactionCheckpointRecord = {
    scopeKey: "global_historical",
    lastCompactedPeriodKey: lastPeriod ?? prevCheckpoint?.lastCompactedPeriodKey ?? null,
    oldestEvidenceAt: prevCheckpoint?.oldestEvidenceAt ?? null,
    newestEvidenceAt: prevCheckpoint?.newestEvidenceAt ?? null,
    compactedWindowCount: (prevCheckpoint?.compactedWindowCount ?? 0) + compactedDelta,
    status: "idle",
    updatedAt: nowIso,
  };

  if (ext.compactionCheckpoints) {
    checkpoint = await ext.compactionCheckpoints.upsert(checkpoint);
  } else if (input.sqliteDb && hasSqliteTable(input.sqliteDb, "compaction_checkpoints")) {
    input.sqliteDb
      .prepare(
        `INSERT INTO compaction_checkpoints (
           scope_key, last_compacted_period_key, oldest_evidence_at, newest_evidence_at,
           compacted_window_count, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           last_compacted_period_key = excluded.last_compacted_period_key,
           oldest_evidence_at = excluded.oldest_evidence_at,
           newest_evidence_at = excluded.newest_evidence_at,
           compacted_window_count = excluded.compacted_window_count,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        checkpoint.scopeKey,
        checkpoint.lastCompactedPeriodKey ?? null,
        checkpoint.oldestEvidenceAt ?? null,
        checkpoint.newestEvidenceAt ?? null,
        checkpoint.compactedWindowCount,
        checkpoint.status,
        checkpoint.updatedAt,
      );
  }

  return {
    executed: true,
    compactedCount: compactedDelta,
    checkpoint,
  };
}

export interface BrainWorkerMemoryExplorerDeps {
  getStorage: () => BrainStoragePort;
  getSearchIndex: () => SearchIndexPort;
  getSqliteDb?: () => Database.Database | null;
  getOrganizer?: () => OrganizerPort | undefined;
  getContextQueries?: () => V4BrainContextQueryExtension | undefined;
  getEmbeddingPort?: () => EmbeddingPort | undefined;
  getInferencePort?: () => InferencePort | undefined;
  getCompactionService?: () => V4HistoricalCompactionPort | undefined;
  isOnlineAndAuthenticated?: () => boolean;
  getAuthority: () => MemoryExplorerWriteAuthority;
  onProfileMutated?: () => void;
  now?: () => number;
}

const PLACE_PREDICATES = new Set([
  "lives_in",
  "located_in",
  "based_in",
  "frequents",
  "visited",
  "place",
  "address",
  "city",
  "country",
  "home_location",
  "work_location",
]);

const PLACE_EDGE_RELATIONS = new Set([
  "LIVES_IN",
  "LOCATED_IN",
  "BASED_IN",
  "FREQUENTS",
  "VISITED",
  "AT_PLACE",
]);

function stableHashId(prefix: string, raw: string): string {
  const digest = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${prefix}_${digest}`;
}

function slugEntityId(prefix: string, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return `${prefix}_${slug || stableHashId("x", name)}`;
}

function formatFactClaim(fact: VaultFact): string {
  return `${fact.subjectId === "self" ? "User" : fact.subjectId} ${fact.predicate.replace(/_/g, " ")} ${fact.objectValue}`;
}

function formatPreferenceClaim(pref: VaultPreference): string {
  return `User prefers ${pref.category} ${pref.key.replace(/_/g, " ")} ${pref.value}`;
}

function formatRoutineClaim(routine: VaultRoutine): string {
  return `User routine: ${routine.title} (${routine.cadence})`;
}

const KNOWLEDGE_KIND_SET: ReadonlySet<string> = new Set<VaultKnowledgeKind>([
  "goal",
  "constraint",
  "alternative",
  "decision",
  "rationale",
  "outcome",
  "commitment",
  "open_question",
]);

const DECISION_SCOPE_KINDS: ReadonlyArray<VaultKnowledgeKind> = [
  "decision",
  "rationale",
  "alternative",
  "outcome",
];

const GOAL_SCOPE_KINDS: ReadonlyArray<VaultKnowledgeKind> = [
  "goal",
  "constraint",
  "commitment",
  "open_question",
];

function isKnowledgeKind(value: string): value is VaultKnowledgeKind {
  return KNOWLEDGE_KIND_SET.has(value);
}

function resolveSafeSearchDocKind(preferred: string): SearchDocumentKind {
  if (SearchDocumentKindSchema.safeParse(preferred).success) {
    return preferred as SearchDocumentKind;
  }
  return "summary";
}

function mapScopeToSearchKinds(
  scope?: MemoryExplorerScope | "all",
): { kinds?: SearchDocumentKind[]; knowledgeKinds?: VaultKnowledgeKind[] } {
  switch (scope) {
    case undefined:
    case "all":
    case "links":
      return {};
    case "timeline":
      return { kinds: ["episode", "summary"] };
    case "people":
      return { kinds: ["person"] };
    case "places":
      return { kinds: ["fact", "episode"] };
    case "facts":
      return { kinds: ["fact"] };
    case "preferences":
      return { kinds: ["preference"] };
    case "routines":
      return { kinds: ["routine"] };
    case "evidence":
      return { kinds: ["evidence"] };
    case "decisions": {
      const native = DECISION_SCOPE_KINDS.filter((k) => SearchDocumentKindSchema.safeParse(k).success);
      return {
        ...(native.length === DECISION_SCOPE_KINDS.length
          ? { kinds: native as unknown as SearchDocumentKind[] }
          : {}),
        knowledgeKinds: [...DECISION_SCOPE_KINDS],
      };
    }
    case "goals": {
      const native = GOAL_SCOPE_KINDS.filter((k) => SearchDocumentKindSchema.safeParse(k).success);
      return {
        ...(native.length === GOAL_SCOPE_KINDS.length
          ? { kinds: native as unknown as SearchDocumentKind[] }
          : {}),
        knowledgeKinds: [...GOAL_SCOPE_KINDS],
      };
    }
  }
}

const ConversationalEditProposalSchema = z.object({
  operation: z.enum(["edit", "supersede", "retract", "confirm"]).default("edit"),
  explanation: z.string().min(1),
  confidence: z.number().min(0).max(1).default(0.85),
  patch: z
    .object({
      title: z.string().optional(),
      content: z.string().optional(),
      summary: z.string().optional(),
      predicate: z.string().optional(),
      objectValue: z.string().optional(),
      category: z.string().optional(),
      key: z.string().optional(),
      value: z.string().optional(),
      cadence: z.string().optional(),
      active: z.boolean().optional(),
      status: z
        .enum(["active", "superseded", "resolved", "completed", "abandoned", "retracted"])
        .optional(),
      effectiveFrom: z.string().nullable().optional(),
      effectiveUntil: z.string().nullable().optional(),
      confirmedByUser: z.boolean().optional(),
    })
    .default({}),
});

function parseEvidencePayload(payloadJson: string): {
  text: string;
  subject: string | null;
  senderLabel: string | null;
  direction: string | null;
} {
  try {
    const parsed = JSON.parse(payloadJson) as {
      direction?: string;
      sender?: { displayName?: string; externalId?: string };
      conversation?: { title?: string };
      message?: { text?: string; userNote?: string; subject?: string };
    };
    const text = parsed.message?.text ?? parsed.message?.userNote ?? "";
    const subject = parsed.message?.subject ?? parsed.conversation?.title ?? null;
    const senderLabel = parsed.sender?.displayName ?? parsed.sender?.externalId ?? null;
    const direction = typeof parsed.direction === "string" ? parsed.direction : null;
    return { text, subject, senderLabel, direction };
  } catch {
    return { text: "", subject: null, senderLabel: null, direction: null };
  }
}

function hasSqliteTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function createSafeReassessmentInference(
  base: InferencePort | undefined,
): InferencePort {
  return {
    ping: async () => (base ? await base.ping().catch(() => false) : false),
    generateStructured: async (req) => {
      if (!base) {
        throw new Error("InferencePort not configured");
      }
      return base.generateStructured(req);
    },
    runAgentTurn: async (req) => {
      if (!base) {
        throw new Error("InferencePort not configured");
      }
      return base.runAgentTurn(req);
    },
    evaluateEntailment: async (req) => {
      if (!base) {
        return {
          verdict: "entailed",
          confidence: 0.5,
          reason: "Offline or unconfigured inference — preserving claims with surviving evidence",
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            latencyMs: 0,
            model: "offline-fallback",
            provider: "none",
          },
        };
      }
      try {
        return await base.evaluateEntailment(req);
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code ?? "")
            : "";
        if (code === "accountless_or_unconfigured" || code === "network_offline") {
          return {
            verdict: "entailed",
            confidence: 0.5,
            reason: "Inference unavailable — preserving claims with surviving evidence",
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              latencyMs: 0,
              model: "offline-fallback",
              provider: "none",
            },
          };
        }
        throw err;
      }
    },
    transcribeAudio: async (req) => {
      if (!base) {
        throw new Error("InferencePort not configured");
      }
      return base.transcribeAudio(req);
    },
  };
}

function humanizePlaceName(entityId: string): string {
  const stripped = entityId.replace(/^(?:place|org)_/, "").replace(/_/g, " ").trim();
  if (!stripped) return entityId;
  return stripped.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export class BrainWorkerMemoryExplorerService {
  private readonly deps: BrainWorkerMemoryExplorerDeps;
  private readonly nowFn: () => number;
  private readonly fallbackKnowledge = new Map<string, KnowledgeEntryRecord>();
  private readonly fallbackLinks = new Map<string, MemoryOrganizerLinkRecord>();
  private readonly fallbackRevisions = new Map<string, MemoryRevisionRecord>();

  constructor(deps: BrainWorkerMemoryExplorerDeps) {
    this.deps = deps;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  getAuthority(): MemoryExplorerWriteAuthority {
    return this.deps.getAuthority();
  }

  private getExtendedStorage(): BrainStoragePort & V4BrainStoragePortExtension {
    return this.deps.getStorage() as BrainStoragePort & V4BrainStoragePortExtension;
  }

  private parseJsonArray(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  private parseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  private optStr(val: unknown): string | undefined {
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  }

  private rowToKnowledgeEntry(row: Record<string, unknown>): KnowledgeEntryRecord {
    const effectiveFrom = this.optStr(row["effective_from"]);
    const effectiveUntil = this.optStr(row["effective_until"]);
    const authoredBy = this.optStr(row["authored_by"]);
    const confirmedAt = this.optStr(row["confirmed_at"]);
    const supersededById = this.optStr(row["superseded_by_id"]);
    const supersedesId = this.optStr(row["supersedes_id"]);
    const decisionId = this.optStr(row["decision_id"]);
    return {
      id: String(row["id"]),
      kind: String(row["kind"]) as VaultKnowledgeKind,
      title: String(row["title"] ?? ""),
      content: String(row["content"] ?? ""),
      subjectId: String(row["subject_id"] ?? "self"),
      status: String(row["status"] ?? "active") as VaultKnowledgeStatus,
      ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
      ...(effectiveUntil !== undefined ? { effectiveUntil } : {}),
      ...(authoredBy !== undefined ? { authoredBy } : {}),
      confirmedByUser: Boolean(Number(row["confirmed_by_user"] ?? 0)),
      ...(confirmedAt !== undefined ? { confirmedAt } : {}),
      ...(supersededById !== undefined ? { supersededById } : {}),
      ...(supersedesId !== undefined ? { supersedesId } : {}),
      ...(decisionId !== undefined ? { decisionId } : {}),
      confidence: Number(row["confidence"] ?? 0.85),
      participantIds: this.parseJsonArray(row["participant_ids_json"] as string | undefined),
      evidenceIds: this.parseJsonArray(row["evidence_ids_json"] as string | undefined),
      metadata: this.parseJsonRecord(row["metadata_json"] as string | undefined),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }

  private rowToOrganizerLink(row: Record<string, unknown>): MemoryOrganizerLinkRecord {
    const organizerItemTitle = this.optStr(row["organizer_item_title"]);
    return {
      linkId: String(row["link_id"]),
      memoryKind: String(row["memory_kind"]) as MemoryExplorerLinkMemoryKind,
      memoryId: String(row["memory_id"]),
      organizerItemType: String(row["organizer_item_type"]) as OrganizerItemType,
      organizerItemId: String(row["organizer_item_id"]),
      ...(organizerItemTitle !== undefined ? { organizerItemTitle } : {}),
      linkRole: String(row["link_role"] ?? "research") as MemoryExplorerLinkRole,
      createdBy: String(row["created_by"] ?? "user") as "user" | "pipeline" | "mobile_capture",
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }

  private sanitizeKnowledgeEntryForPort(entry: KnowledgeEntryRecord): KnowledgeEntryRecord {
    const effectiveFrom = this.optStr(entry.effectiveFrom);
    const effectiveUntil = this.optStr(entry.effectiveUntil);
    const authoredBy = this.optStr(entry.authoredBy);
    const confirmedAt = this.optStr(entry.confirmedAt);
    const supersededById = this.optStr(entry.supersededById);
    const supersedesId = this.optStr(entry.supersedesId);
    const decisionId = this.optStr(entry.decisionId);
    return {
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      content: entry.content,
      subjectId: entry.subjectId,
      status: entry.status,
      ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
      ...(effectiveUntil !== undefined ? { effectiveUntil } : {}),
      ...(authoredBy !== undefined ? { authoredBy } : {}),
      confirmedByUser: entry.confirmedByUser,
      ...(confirmedAt !== undefined ? { confirmedAt } : {}),
      ...(supersededById !== undefined ? { supersededById } : {}),
      ...(supersedesId !== undefined ? { supersedesId } : {}),
      ...(decisionId !== undefined ? { decisionId } : {}),
      confidence: entry.confidence,
      participantIds: [...entry.participantIds],
      evidenceIds: [...entry.evidenceIds],
      metadata: { ...(entry.metadata ?? {}) },
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  private sanitizeOrganizerLinkForPort(
    record: MemoryOrganizerLinkRecord,
  ): MemoryOrganizerLinkRecord {
    const organizerItemTitle = this.optStr(record.organizerItemTitle);
    return {
      linkId: record.linkId,
      memoryKind: record.memoryKind,
      memoryId: record.memoryId,
      organizerItemType: record.organizerItemType,
      organizerItemId: record.organizerItemId,
      ...(organizerItemTitle !== undefined ? { organizerItemTitle } : {}),
      linkRole: record.linkRole,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private rowToRevision(row: Record<string, unknown>): MemoryRevisionRecord {
    return {
      revisionId: String(row["revision_id"]),
      targetKind: String(row["target_kind"]),
      targetId: String(row["target_id"]),
      operation: String(row["operation"]) as MemoryRevisionOperation,
      beforeSnapshotJson: String(row["before_snapshot_json"]),
      afterSnapshotJson: String(row["after_snapshot_json"]),
      undoneAt: typeof row["undone_at"] === "string" ? row["undone_at"] : null,
      createdAt: String(row["created_at"]),
    };
  }

  private async getKnowledgeEntry(id: string): Promise<KnowledgeEntryRecord | null> {
    const ext = this.getExtendedStorage();
    if (ext.knowledgeEntries) {
      return ext.knowledgeEntries.get(id);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "knowledge_entries")) {
      const row = db
        .prepare("SELECT * FROM knowledge_entries WHERE id = ?")
        .get(id) as Record<string, unknown> | undefined;
      return row ? this.rowToKnowledgeEntry(row) : null;
    }
    return this.fallbackKnowledge.get(id) ?? null;
  }

  private async listKnowledgeEntries(filter?: {
    kind?: VaultKnowledgeKind;
    status?: VaultKnowledgeStatus;
    decisionId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<KnowledgeEntryRecord[]> {
    const ext = this.getExtendedStorage();
    let items: KnowledgeEntryRecord[];
    if (ext.knowledgeEntries) {
      items = await ext.knowledgeEntries.list({
        ...(filter?.kind !== undefined ? { kind: filter.kind } : {}),
        ...(filter?.status !== undefined ? { status: filter.status } : {}),
        ...(filter?.decisionId !== undefined ? { decisionId: filter.decisionId } : {}),
        includeSuperseded: filter?.includeSuperseded ?? true,
      });
    } else {
      const db = this.deps.getSqliteDb?.() ?? null;
      if (db && hasSqliteTable(db, "knowledge_entries")) {
        const rows = db
          .prepare("SELECT * FROM knowledge_entries ORDER BY updated_at DESC, id ASC")
          .all() as Record<string, unknown>[];
        items = rows.map((r) => this.rowToKnowledgeEntry(r));
      } else {
        items = Array.from(this.fallbackKnowledge.values());
      }
      if (filter?.kind) items = items.filter((i) => i.kind === filter.kind);
      if (filter?.status) items = items.filter((i) => i.status === filter.status);
      if (filter?.decisionId) items = items.filter((i) => i.decisionId === filter.decisionId);
    }
    items = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return filter?.limit ? items.slice(0, filter.limit) : items;
  }

  private async upsertKnowledgeEntry(entry: KnowledgeEntryRecord): Promise<KnowledgeEntryRecord> {
    const cleanEntry = this.sanitizeKnowledgeEntryForPort(entry);
    const ext = this.getExtendedStorage();
    if (ext.knowledgeEntries) {
      return ext.knowledgeEntries.upsert(cleanEntry);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "knowledge_entries")) {
      db.prepare(
        `INSERT INTO knowledge_entries (
           id, kind, title, content, subject_id, status,
           effective_from, effective_until, authored_by,
           confirmed_by_user, confirmed_at, superseded_by_id, supersedes_id, decision_id,
           confidence, participant_ids_json, evidence_ids_json, metadata_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           content = excluded.content,
           subject_id = excluded.subject_id,
           status = excluded.status,
           effective_from = excluded.effective_from,
           effective_until = excluded.effective_until,
           authored_by = excluded.authored_by,
           confirmed_by_user = excluded.confirmed_by_user,
           confirmed_at = excluded.confirmed_at,
           superseded_by_id = excluded.superseded_by_id,
           supersedes_id = excluded.supersedes_id,
           decision_id = excluded.decision_id,
           confidence = excluded.confidence,
           participant_ids_json = excluded.participant_ids_json,
           evidence_ids_json = excluded.evidence_ids_json,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      ).run(
        cleanEntry.id,
        cleanEntry.kind,
        cleanEntry.title,
        cleanEntry.content,
        cleanEntry.subjectId,
        cleanEntry.status,
        cleanEntry.effectiveFrom ?? null,
        cleanEntry.effectiveUntil ?? null,
        cleanEntry.authoredBy ?? null,
        cleanEntry.confirmedByUser ? 1 : 0,
        cleanEntry.confirmedAt ?? null,
        cleanEntry.supersededById ?? null,
        cleanEntry.supersedesId ?? null,
        cleanEntry.decisionId ?? null,
        cleanEntry.confidence,
        JSON.stringify(cleanEntry.participantIds),
        JSON.stringify(cleanEntry.evidenceIds),
        JSON.stringify(cleanEntry.metadata ?? {}),
        cleanEntry.createdAt,
        cleanEntry.updatedAt,
      );
      return structuredClone(cleanEntry);
    }
    this.fallbackKnowledge.set(cleanEntry.id, structuredClone(cleanEntry));
    return structuredClone(cleanEntry);
  }

  private async listOrganizerLinks(filter?: {
    memoryKind?: MemoryExplorerLinkMemoryKind;
    memoryId?: string;
    organizerItemType?: OrganizerItemType;
    organizerItemId?: string;
    limit?: number;
  }): Promise<MemoryOrganizerLinkRecord[]> {
    const ext = this.getExtendedStorage();
    if (ext.memoryOrganizerLinks) {
      return ext.memoryOrganizerLinks.list(filter);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    let items: MemoryOrganizerLinkRecord[];
    if (db && hasSqliteTable(db, "memory_organizer_links")) {
      const rows = db
        .prepare("SELECT * FROM memory_organizer_links ORDER BY updated_at DESC, link_id ASC")
        .all() as Record<string, unknown>[];
      items = rows.map((r) => this.rowToOrganizerLink(r));
    } else {
      items = Array.from(this.fallbackLinks.values());
    }
    if (filter?.memoryKind) items = items.filter((l) => l.memoryKind === filter.memoryKind);
    if (filter?.memoryId) items = items.filter((l) => l.memoryId === filter.memoryId);
    if (filter?.organizerItemType) {
      items = items.filter((l) => l.organizerItemType === filter.organizerItemType);
    }
    if (filter?.organizerItemId) {
      items = items.filter((l) => l.organizerItemId === filter.organizerItemId);
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.linkId.localeCompare(b.linkId));
    return filter?.limit ? items.slice(0, filter.limit) : items;
  }

  private async getOrganizerLink(linkId: string): Promise<MemoryOrganizerLinkRecord | null> {
    const ext = this.getExtendedStorage();
    if (ext.memoryOrganizerLinks) {
      return ext.memoryOrganizerLinks.get(linkId);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "memory_organizer_links")) {
      const row = db
        .prepare("SELECT * FROM memory_organizer_links WHERE link_id = ?")
        .get(linkId) as Record<string, unknown> | undefined;
      return row ? this.rowToOrganizerLink(row) : null;
    }
    return this.fallbackLinks.get(linkId) ?? null;
  }

  private async upsertOrganizerLink(
    record: MemoryOrganizerLinkRecord,
  ): Promise<MemoryOrganizerLinkRecord> {
    const cleanInput = this.sanitizeOrganizerLinkForPort(record);
    const existingAll = await this.listOrganizerLinks({
      memoryKind: cleanInput.memoryKind,
      memoryId: cleanInput.memoryId,
      organizerItemType: cleanInput.organizerItemType,
      organizerItemId: cleanInput.organizerItemId,
    });
    const duplicate = existingAll.find((l) => l.linkId !== cleanInput.linkId);
    if (duplicate) {
      await this.deleteOrganizerLink(cleanInput.linkId);
    }
    const effectiveRecord = this.sanitizeOrganizerLinkForPort(
      duplicate
        ? {
            ...cleanInput,
            linkId: duplicate.linkId,
            createdAt: duplicate.createdAt,
          }
        : cleanInput,
    );

    const ext = this.getExtendedStorage();
    if (ext.memoryOrganizerLinks) {
      return ext.memoryOrganizerLinks.upsert(effectiveRecord);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "memory_organizer_links")) {
      const existingById = db
        .prepare("SELECT link_id FROM memory_organizer_links WHERE link_id = ?")
        .get(effectiveRecord.linkId) as { link_id: string } | undefined;
      if (existingById) {
        db.prepare(
          `UPDATE memory_organizer_links
           SET memory_kind = ?,
               memory_id = ?,
               organizer_item_type = ?,
               organizer_item_id = ?,
               organizer_item_title = ?,
               link_role = ?,
               updated_at = ?
           WHERE link_id = ?`,
        ).run(
          effectiveRecord.memoryKind,
          effectiveRecord.memoryId,
          effectiveRecord.organizerItemType,
          effectiveRecord.organizerItemId,
          effectiveRecord.organizerItemTitle ?? null,
          effectiveRecord.linkRole,
          effectiveRecord.updatedAt,
          effectiveRecord.linkId,
        );
      } else {
        db.prepare(
          `INSERT INTO memory_organizer_links (
             link_id, memory_kind, memory_id, organizer_item_type, organizer_item_id,
             organizer_item_title, link_role, created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(memory_kind, memory_id, organizer_item_type, organizer_item_id) DO UPDATE SET
             organizer_item_title = excluded.organizer_item_title,
             link_role = excluded.link_role,
             updated_at = excluded.updated_at`,
        ).run(
          effectiveRecord.linkId,
          effectiveRecord.memoryKind,
          effectiveRecord.memoryId,
          effectiveRecord.organizerItemType,
          effectiveRecord.organizerItemId,
          effectiveRecord.organizerItemTitle ?? null,
          effectiveRecord.linkRole,
          effectiveRecord.createdBy,
          effectiveRecord.createdAt,
          effectiveRecord.updatedAt,
        );
      }
      return structuredClone(effectiveRecord);
    }
    this.fallbackLinks.set(effectiveRecord.linkId, structuredClone(effectiveRecord));
    return structuredClone(effectiveRecord);
  }

  private async deleteOrganizerLink(linkId: string): Promise<boolean> {
    const ext = this.getExtendedStorage();
    if (ext.memoryOrganizerLinks) {
      return ext.memoryOrganizerLinks.delete(linkId);
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "memory_organizer_links")) {
      const info = db.prepare("DELETE FROM memory_organizer_links WHERE link_id = ?").run(linkId);
      return info.changes > 0;
    }
    return this.fallbackLinks.delete(linkId);
  }

  private async recordRevision(params: {
    targetKind: string;
    targetId: string;
    operation: MemoryRevisionOperation;
    beforeSnapshot: unknown;
    afterSnapshot: unknown;
    nowIso: string;
  }): Promise<MemoryRevisionRecord> {
    const rev: MemoryRevisionRecord = {
      revisionId: `rev_${crypto.randomUUID()}`,
      targetKind: params.targetKind,
      targetId: params.targetId,
      operation: params.operation,
      beforeSnapshotJson: JSON.stringify(params.beforeSnapshot),
      afterSnapshotJson: JSON.stringify(params.afterSnapshot),
      undoneAt: null,
      createdAt: params.nowIso,
    };
    const ext = this.getExtendedStorage();
    if (ext.memoryRevisions) {
      if (typeof ext.memoryRevisions.append === "function") {
        return ext.memoryRevisions.append(rev);
      }
      if (typeof ext.memoryRevisions.upsert === "function") {
        return ext.memoryRevisions.upsert(rev);
      }
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "memory_revisions")) {
      db.prepare(
        `INSERT INTO memory_revisions (
           revision_id, target_kind, target_id, operation,
           before_snapshot_json, after_snapshot_json, undone_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rev.revisionId,
        rev.targetKind,
        rev.targetId,
        rev.operation,
        rev.beforeSnapshotJson,
        rev.afterSnapshotJson,
        null,
        rev.createdAt,
      );
      return rev;
    }
    this.fallbackRevisions.set(rev.revisionId, structuredClone(rev));
    return rev;
  }

  async listRevisions(limit = 30): Promise<MemoryExplorerRevisionView[]> {
    const ext = this.getExtendedStorage();
    let items: MemoryRevisionRecord[];
    if (ext.memoryRevisions) {
      items = await ext.memoryRevisions.list({ includeUndone: true, limit });
    } else {
      const db = this.deps.getSqliteDb?.() ?? null;
      if (db && hasSqliteTable(db, "memory_revisions")) {
        const rows = db
          .prepare("SELECT * FROM memory_revisions ORDER BY created_at DESC, rowid DESC LIMIT ?")
          .all(limit) as Record<string, unknown>[];
        items = rows.map((r) => this.rowToRevision(r));
      } else {
        items = Array.from(this.fallbackRevisions.values());
      }
    }
    return [...items]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.revisionId.localeCompare(a.revisionId))
      .slice(0, limit)
      .map((r) => ({
        revisionId: r.revisionId,
        targetKind: r.targetKind,
        targetId: r.targetId,
        operation: r.operation,
        beforeSnapshotJson: r.beforeSnapshotJson,
        afterSnapshotJson: r.afterSnapshotJson,
        undoneAt: r.undoneAt ?? null,
        createdAt: r.createdAt,
      }));
  }

  private async markRevisionUndone(
    revisionId: string,
    undoneAt: string,
  ): Promise<MemoryRevisionRecord | null> {
    const ext = this.getExtendedStorage();
    if (ext.memoryRevisions?.markUndone) {
      return ext.memoryRevisions.markUndone(revisionId, undoneAt);
    }
    if (ext.memoryRevisions?.upsert) {
      const existing = await ext.memoryRevisions.get(revisionId);
      if (!existing) return null;
      return ext.memoryRevisions.upsert({ ...existing, undoneAt });
    }
    const db = this.deps.getSqliteDb?.() ?? null;
    if (db && hasSqliteTable(db, "memory_revisions")) {
      db.prepare("UPDATE memory_revisions SET undone_at = ? WHERE revision_id = ?").run(
        undoneAt,
        revisionId,
      );
      const row = db
        .prepare("SELECT * FROM memory_revisions WHERE revision_id = ?")
        .get(revisionId) as Record<string, unknown> | undefined;
      return row ? this.rowToRevision(row) : null;
    }
    const existing = this.fallbackRevisions.get(revisionId);
    if (!existing) return null;
    const updated = { ...existing, undoneAt };
    this.fallbackRevisions.set(revisionId, updated);
    return structuredClone(updated);
  }

  /**
   * Lifecycle invariant: completing, archiving, or deleting an Organizer item NEVER deletes
   * or mutates linked Vault research/memories or removes memory_organizer_links.
   */
  async reconcileOrganizerItemLifecycle(event: {
    organizerItemType: OrganizerItemType;
    organizerItemId: string;
    lifecycleStatus: "completed" | "archived" | "deleted";
    organizerItemTitle?: string | null;
  }): Promise<{
    preservedLinkCount: number;
    preservedMemoryIds: string[];
  }> {
    const links = await this.listOrganizerLinks({
      organizerItemType: event.organizerItemType,
      organizerItemId: event.organizerItemId,
    });
    if (event.organizerItemTitle) {
      const nowIso = new Date(this.nowFn()).toISOString();
      for (const link of links) {
        await this.upsertOrganizerLink({
          ...link,
          organizerItemTitle: event.organizerItemTitle,
          updatedAt: nowIso,
        });
      }
    }
    return {
      preservedLinkCount: links.length,
      preservedMemoryIds: links.map((l) => l.memoryId),
    };
  }

  async runCompactionTick(params: {
    pauseMode: "active" | "paused_processing" | "paused_all";
    onBattery: boolean;
    lowDiskSpace: boolean;
    liveQueued: number;
    backfillQueued: number;
  }): Promise<CompactionSchedulerTickResult> {
    return runCompactionSchedulerTick({
      ...params,
      storage: this.deps.getStorage(),
      compactionService: this.deps.getCompactionService?.(),
      sqliteDb: this.deps.getSqliteDb?.() ?? null,
      now: this.nowFn,
    });
  }

  private toKnowledgeView(
    entry: KnowledgeEntryRecord,
    personMap: ReadonlyMap<string, VaultPerson>,
    linksByMemoryKey: ReadonlyMap<string, MemoryExplorerOrganizerLinkView[]>,
  ): MemoryExplorerKnowledgeEntryView {
    return {
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      content: entry.content,
      subjectId: entry.subjectId,
      subjectLabel: this.resolveEntityLabel(entry.subjectId, personMap),
      status: entry.status,
      effectiveFrom: entry.effectiveFrom ?? null,
      effectiveUntil: entry.effectiveUntil ?? null,
      authoredBy: entry.authoredBy ?? null,
      confirmedByUser: entry.confirmedByUser,
      confirmedAt: entry.confirmedAt ?? null,
      supersededById: entry.supersededById ?? null,
      supersedesId: entry.supersedesId ?? null,
      decisionId: entry.decisionId ?? null,
      confidence: entry.confidence,
      participantIds: [...entry.participantIds],
      participantLabels: entry.participantIds.map((id) => this.resolveEntityLabel(id, personMap)),
      evidenceIds: [...entry.evidenceIds],
      metadata: { ...(entry.metadata ?? {}) },
      organizerLinks: linksByMemoryKey.get(`${entry.kind}:${entry.id}`) ?? [],
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  private normalizeEffectiveUntil(value: string): string {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value;
  }

  private resolveSummaryDateBounds(summary: {
    periodKey: string;
    updatedAt: string;
  }): { start: string; end: string } {
    const pk = summary.periodKey.trim();
    const dayMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(pk);
    if (dayMatch) {
      return { start: `${dayMatch[1]}T00:00:00.000Z`, end: `${dayMatch[1]}T23:59:59.999Z` };
    }
    const monthMatch = /^(\d{4})-(\d{2})$/.exec(pk);
    if (monthMatch) {
      const year = Number(monthMatch[1]);
      const month = Number(monthMatch[2]);
      if (month >= 1 && month <= 12) {
        const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
        return {
          start: `${monthMatch[1]}-${monthMatch[2]}-01T00:00:00.000Z`,
          end: `${monthMatch[1]}-${monthMatch[2]}-${String(lastDay).padStart(2, "0")}T23:59:59.999Z`,
        };
      }
    }
    const quarterMatch = /^(\d{4})-Q([1-4])$/i.exec(pk);
    if (quarterMatch) {
      const year = Number(quarterMatch[1]);
      const q = Number(quarterMatch[2]);
      const startMonth = (q - 1) * 3 + 1;
      const endMonth = q * 3;
      const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
      return {
        start: `${year}-${String(startMonth).padStart(2, "0")}-01T00:00:00.000Z`,
        end: `${year}-${String(endMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}T23:59:59.999Z`,
      };
    }
    const yearMatch = /^(\d{4})$/.exec(pk);
    if (yearMatch) {
      return { start: `${yearMatch[1]}-01-01T00:00:00.000Z`, end: `${yearMatch[1]}-12-31T23:59:59.999Z` };
    }
    return { start: summary.updatedAt, end: summary.updatedAt };
  }

  private matchesFilters(
    candidate: {
      kind?: string;
      status?: string;
      confirmedByUser?: boolean;
      effectiveFrom?: string | null;
      effectiveUntil?: string | null;
      occurredAt?: string | null;
      links?: ReadonlyArray<MemoryExplorerOrganizerLinkView>;
    },
    filters?: MemoryExplorerBrowseFilters,
  ): boolean {
    if (!filters) {
      return candidate.status !== "superseded" && candidate.status !== "retracted";
    }
    if (!filters.includeSuperseded && candidate.status === "superseded") {
      return false;
    }
    if (candidate.status === "retracted" && filters.status !== "retracted") {
      return false;
    }
    if (filters.status && filters.status !== "all" && candidate.status !== filters.status) {
      return false;
    }
    if (filters.kind && filters.kind !== "all" && candidate.kind !== filters.kind) {
      return false;
    }
    if (filters.confirmationStatus === "confirmed" && !candidate.confirmedByUser) {
      return false;
    }
    if (filters.confirmationStatus === "unconfirmed" && candidate.confirmedByUser) {
      return false;
    }
    const anchorDate =
      candidate.effectiveFrom ?? candidate.occurredAt ?? candidate.effectiveUntil ?? null;
    if (filters.effectiveFrom && anchorDate && anchorDate < filters.effectiveFrom) {
      return false;
    }
    if (filters.effectiveUntil) {
      const upperAnchor = candidate.effectiveUntil ?? candidate.effectiveFrom ?? candidate.occurredAt ?? null;
      const upperBound = this.normalizeEffectiveUntil(filters.effectiveUntil);
      if (upperAnchor && upperAnchor > upperBound) {
        return false;
      }
    }
    if (filters.organizerItemId || filters.organizerItemType) {
      const links = candidate.links ?? [];
      const matched = links.some(
        (l) =>
          (!filters.organizerItemId || l.organizerItemId === filters.organizerItemId) &&
          (!filters.organizerItemType || l.organizerItemType === filters.organizerItemType),
      );
      if (!matched) {
        return false;
      }
    }
    return true;
  }

  private async upsertKnowledgeSearchDoc(entry: KnowledgeEntryRecord): Promise<void> {
    const searchIndex = this.deps.getSearchIndex();
    if (entry.status === "retracted" || entry.status === "superseded") {
      await searchIndex.deleteDocument(entry.id);
      return;
    }
    const text = `${entry.title}. ${entry.content}`;
    await searchIndex.upsertDocument({
      docId: entry.id,
      kind: resolveSafeSearchDocKind(entry.kind),
      title: entry.title,
      text,
      entityIds: [entry.subjectId, ...entry.participantIds],
      provenanceIds: entry.evidenceIds,
      occurredAt: entry.effectiveFrom ?? entry.updatedAt,
      metadata: {
        knowledgeKind: entry.kind,
        status: entry.status,
      },
      embedding: await this.embedSafe(text),
    });
  }

  private async buildLinksByMemoryKey(
    allLinks?: readonly MemoryOrganizerLinkRecord[],
  ): Promise<{
    allViews: MemoryExplorerOrganizerLinkView[];
    byMemoryKey: Map<string, MemoryExplorerOrganizerLinkView[]>;
  }> {
    const rawLinks = allLinks ?? (await this.listOrganizerLinks());
    const allViews: MemoryExplorerOrganizerLinkView[] = rawLinks
      .map((l) => ({
        linkId: l.linkId,
        memoryKind: l.memoryKind,
        memoryId: l.memoryId,
        organizerItemType: l.organizerItemType,
        organizerItemId: l.organizerItemId,
        organizerItemTitle: l.organizerItemTitle ?? null,
        linkRole: l.linkRole,
        createdBy: l.createdBy,
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.linkId.localeCompare(b.linkId));
    const byMemoryKey = new Map<string, MemoryExplorerOrganizerLinkView[]>();
    for (const v of allViews) {
      const key = `${v.memoryKind}:${v.memoryId}`;
      const list = byMemoryKey.get(key) ?? [];
      list.push(v);
      byMemoryKey.set(key, list);
    }
    return { allViews, byMemoryKey };
  }

  async getDecisionTrace(decisionId: string): Promise<MemoryExplorerDecisionTraceView> {
    const [allEntries, personMap, linkBundle] = await Promise.all([
      this.listKnowledgeEntries({ limit: 500 }),
      this.resolvePersonMap(),
      this.buildLinksByMemoryKey(),
    ]);

    const contextQueries = this.deps.getContextQueries?.();
    if (contextQueries?.queryDecisionTrace) {
      const native = await contextQueries.queryDecisionTrace({
        decisionId,
        includeSuperseded: true,
      });
      const entry = native?.decisions?.[0] ?? null;
      if (native && entry) {
        const toView = (e: KnowledgeEntryRecord) =>
          this.toKnowledgeView(e, personMap, linkBundle.byMemoryKey);
        const decisionView = toView(entry.decision);
        const rationale = entry.rationale.map(toView);
        const constraints = entry.constraints.map(toView);
        const alternatives = entry.alternatives.map(toView);
        const outcomes = entry.outcomes.map(toView);
        const chain = entry.supersessionChain.map(toView);
        const replaces = entry.supersedes ? [toView(entry.supersedes)] : [];
        const replacedBy = entry.replacedBy ? [toView(entry.replacedBy)] : [];
        const openQuestions = native.undone.openQuestions.map(toView);
        const unresolvedCommitments = native.undone.activeCommitments.map(toView);
        const unresolvedGoals = native.undone.unresolvedGoals.map(toView);
        const linkedOrganizerItems = entry.linkedOrganizerItems.map((l) => ({
          linkId: l.linkId,
          memoryKind: l.memoryKind,
          memoryId: l.memoryId,
          organizerItemType: l.organizerItemType,
          organizerItemId: l.organizerItemId,
          organizerItemTitle: l.organizerItemTitle ?? null,
          linkRole: l.linkRole,
          createdBy: l.createdBy,
          createdAt: l.createdAt,
          updatedAt: l.updatedAt,
        }));
        const evSet = new Set<string>(decisionView.evidenceIds);
        for (const group of [rationale, constraints, alternatives, outcomes]) {
          for (const item of group) {
            for (const eid of item.evidenceIds) evSet.add(eid);
          }
        }
        return {
          decisionId: decisionView.id,
          whatWasDecided: decisionView,
          why: { rationale, constraints, alternatives },
          outcomes,
          whatReplacedIt: { replaces, replacedBy, chain },
          whatRemainsUndone: { openQuestions, unresolvedCommitments, unresolvedGoals },
          linkedOrganizerItems,
          evidenceIds: [...evSet],
        };
      }
    }

    const byId = new Map(allEntries.map((e) => [e.id, e]));
    let rootEntry = byId.get(decisionId) ?? null;
    if (rootEntry && rootEntry.kind !== "decision" && rootEntry.decisionId) {
      rootEntry = byId.get(rootEntry.decisionId) ?? rootEntry;
    }
    const resolvedId = rootEntry?.id ?? decisionId;

    // Traverse supersession chain backwards and forwards safely (cycle-guarded)
    const replaces: KnowledgeEntryRecord[] = [];
    const seenBack = new Set<string>([resolvedId]);
    let cursorBack = rootEntry?.supersedesId ?? null;
    while (cursorBack && !seenBack.has(cursorBack)) {
      seenBack.add(cursorBack);
      const prev = byId.get(cursorBack) ?? allEntries.find((e) => e.supersededById === cursorBack);
      if (!prev) break;
      replaces.unshift(prev);
      cursorBack = prev.supersedesId ?? null;
    }
    if (replaces.length === 0) {
      for (const e of allEntries) {
        if (e.supersededById === resolvedId && !seenBack.has(e.id)) {
          replaces.push(e);
        }
      }
    }

    const replacedBy: KnowledgeEntryRecord[] = [];
    const seenFwd = new Set<string>([resolvedId]);
    let cursorFwd = rootEntry?.supersededById ?? null;
    while (cursorFwd && !seenFwd.has(cursorFwd)) {
      seenFwd.add(cursorFwd);
      const next = byId.get(cursorFwd);
      if (!next) break;
      replacedBy.push(next);
      cursorFwd = next.supersededById ?? null;
    }
    if (replacedBy.length === 0) {
      for (const e of allEntries) {
        if (e.supersedesId === resolvedId && !seenFwd.has(e.id)) {
          replacedBy.push(e);
        }
      }
    }

    const seenChain = new Set<string>();
    const chainEntries: KnowledgeEntryRecord[] = [];
    for (const candidate of [
      ...replaces,
      ...(rootEntry ? [rootEntry] : []),
      ...replacedBy,
    ]) {
      if (!seenChain.has(candidate.id)) {
        seenChain.add(candidate.id);
        chainEntries.push(candidate);
      }
    }
    const chainIds = new Set(chainEntries.map((e) => e.id));
    const rootEvSet = new Set(rootEntry?.evidenceIds ?? []);

    const isRelated = (e: KnowledgeEntryRecord): boolean => {
      if (e.decisionId && chainIds.has(e.decisionId)) return true;
      if (e.evidenceIds.some((eid) => rootEvSet.has(eid))) return true;
      return false;
    };

    const toView = (e: KnowledgeEntryRecord) =>
      this.toKnowledgeView(e, personMap, linkBundle.byMemoryKey);

    const rationale = allEntries.filter((e) => e.kind === "rationale" && isRelated(e)).map(toView);
    const constraints = allEntries.filter((e) => e.kind === "constraint" && isRelated(e)).map(toView);
    const alternatives = allEntries.filter((e) => e.kind === "alternative" && isRelated(e)).map(toView);
    const outcomes = allEntries.filter((e) => e.kind === "outcome" && isRelated(e)).map(toView);

    const openQuestions = allEntries
      .filter((e) => e.kind === "open_question" && e.status === "active" && isRelated(e))
      .map(toView);
    const unresolvedCommitments = allEntries
      .filter((e) => e.kind === "commitment" && e.status === "active" && isRelated(e))
      .map(toView);
    const unresolvedGoals = allEntries
      .filter((e) => e.kind === "goal" && e.status === "active" && isRelated(e))
      .map(toView);

    const linkedOrganizerItems = linkBundle.allViews.filter(
      (l) => chainIds.has(l.memoryId) || l.memoryId === resolvedId,
    );

    const allEvIds = new Set<string>(rootEntry?.evidenceIds ?? []);
    for (const item of [...rationale, ...constraints, ...alternatives, ...outcomes]) {
      for (const eid of item.evidenceIds) allEvIds.add(eid);
    }

    return {
      decisionId: resolvedId,
      whatWasDecided: rootEntry ? toView(rootEntry) : null,
      why: { rationale, constraints, alternatives },
      outcomes,
      whatReplacedIt: {
        replaces: replaces.map(toView),
        replacedBy: replacedBy.map(toView),
        chain: chainEntries.map(toView),
      },
      whatRemainsUndone: {
        openQuestions,
        unresolvedCommitments,
        unresolvedGoals,
      },
      linkedOrganizerItems,
      evidenceIds: [...allEvIds],
    };
  }

  private async buildEvidenceViews(
    records: readonly StoredEvidenceRecord[],
  ): Promise<MemoryExplorerEvidenceView[]> {
    const db = this.deps.getSqliteDb?.() ?? null;
    const storage = this.deps.getStorage();

    const attachmentsByEv = new Map<string, MemoryExplorerAttachmentMeta[]>();
    const aiCaptureById = new Map<
      string,
      {
        captureId: string;
        clientId: string;
        clientName: string | null;
        title: string | null;
        kind: "note" | "conversation_excerpt";
        capturedAt: string;
        storedChars: number;
      }
    >();

    const evIds = records.map((r) => r.evidenceId);
    if (db && evIds.length > 0) {
      const placeholders = evIds.map(() => "?").join(", ");
      const attRows = db
        .prepare(
          `SELECT attachment_id, evidence_id, file_name, mime_type, byte_size, sha256, created_at
           FROM evidence_attachments
           WHERE evidence_id IN (${placeholders})
           ORDER BY created_at ASC, attachment_id ASC`,
        )
        .all(...evIds) as Array<{
        attachment_id: string;
        evidence_id: string;
        file_name: string | null;
        mime_type: string | null;
        byte_size: number;
        sha256: string;
        created_at: string;
      }>;
      for (const row of attRows) {
        const list = attachmentsByEv.get(row.evidence_id) ?? [];
        list.push({
          attachmentId: row.attachment_id,
          evidenceId: row.evidence_id,
          fileName: row.file_name,
          mimeType: row.mime_type,
          byteSize: row.byte_size,
          sha256: row.sha256,
          createdAt: row.created_at,
        });
        attachmentsByEv.set(row.evidence_id, list);
      }

      if (hasSqliteTable(db, "ai_capture_ledger")) {
        const capRows = db
          .prepare(
            `SELECT capture_id, client_id, client_name, title, kind, captured_at, stored_chars
             FROM ai_capture_ledger
             WHERE capture_id IN (${placeholders})`,
          )
          .all(...evIds) as Array<{
          capture_id: string;
          client_id: string;
          client_name: string | null;
          title: string | null;
          kind: string;
          captured_at: string;
          stored_chars: number;
        }>;
        for (const row of capRows) {
          aiCaptureById.set(row.capture_id, {
            captureId: row.capture_id,
            clientId: row.client_id,
            clientName: row.client_name,
            title: row.title,
            kind: row.kind === "conversation_excerpt" ? "conversation_excerpt" : "note",
            capturedAt: row.captured_at,
            storedChars: row.stored_chars,
          });
        }
      }
    } else {
      for (const ev of records) {
        const atts = await storage.listEvidenceAttachments(ev.evidenceId);
        if (atts.length > 0) {
          attachmentsByEv.set(
            ev.evidenceId,
            atts.map((a) => ({
              attachmentId: a.attachmentId,
              evidenceId: a.evidenceId,
              fileName: a.fileName,
              mimeType: a.mimeType,
              byteSize: a.byteSize,
              sha256: a.sha256,
              createdAt: a.createdAt,
            })),
          );
        }
      }
    }

    return records
      .filter((r) => !r.deletedAt)
      .map((rec) => {
        const parsed = parseEvidencePayload(rec.payloadJson);
        const isAiCapture = rec.channelId === "ai_capture" || rec.connectorId === "ai_capture";
        const sourceKind = isAiCapture
          ? "ai_capture"
          : rec.eventKind === "email"
            ? "email"
            : "message";
        const framed = frameUntrustedEvidence({
          text: parsed.text,
          sourceKind,
          sourceId: rec.evidenceId,
          occurredAt: rec.occurredAt,
          direction: parsed.direction,
          senderLabel: parsed.senderLabel,
        });
        return {
          evidenceId: rec.evidenceId,
          connectorId: rec.connectorId,
          sourceAccountId: rec.sourceAccountId,
          channelId: rec.channelId,
          sourceEventId: rec.sourceEventId,
          eventKind: rec.eventKind,
          conversationExternalId: rec.conversationExternalId,
          conversationType: rec.conversationType,
          occurredAt: rec.occurredAt,
          committedAt: rec.committedAt,
          direction: parsed.direction,
          senderLabel: parsed.senderLabel,
          subject: parsed.subject,
          text: framed.text,
          framedText: framed.framedText,
          trustLevel: framed.trustLevel,
          isAiCapture,
          aiCaptureMeta: aiCaptureById.get(rec.evidenceId) ?? null,
          attachments: attachmentsByEv.get(rec.evidenceId) ?? [],
        };
      });
  }

  private async resolvePersonMap(): Promise<Map<string, VaultPerson>> {
    const people = await this.deps.getStorage().people.list();
    return new Map(people.map((p) => [p.id, p]));
  }

  private resolveEntityLabel(
    entityId: string,
    personMap: ReadonlyMap<string, VaultPerson>,
  ): string {
    if (entityId === "self") {
      return "You";
    }
    return personMap.get(entityId)?.displayName ?? entityId;
  }

  async browse(input: MemoryExplorerBrowseInput): Promise<MemoryExplorerBrowseResult> {
    const authority = this.getAuthority();
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 100), 1), 500);
    const offset = Math.max(Math.floor(input.offset ?? 0), 0);
    const storage = this.deps.getStorage();
    const filters = input.filters;
    const [{ allViews: allLinks, byMemoryKey: linksByMemoryKey }, revisions] = await Promise.all([
      this.buildLinksByMemoryKey(),
      this.listRevisions(30),
    ]);

    const empty: MemoryExplorerBrowseResult = {
      scope: input.scope,
      authority,
      episodes: [],
      summaries: [],
      people: [],
      places: [],
      facts: [],
      preferences: [],
      routines: [],
      evidence: [],
      knowledgeEntries: [],
      links: allLinks,
      revisions,
      decisionTraces: [],
    };

    switch (input.scope) {
      case "timeline": {
        const [episodes, summaries, personMap] = await Promise.all([
          storage.episodes.list(),
          storage.summaries.list(),
          this.resolvePersonMap(),
        ]);
        const filteredEpisodes: MemoryExplorerEpisodeView[] = [...episodes]
          .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
          .map((ep) => ({
            id: ep.id,
            ...(ep.windowId ? { windowId: ep.windowId } : {}),
            title: ep.title,
            summary: ep.summary,
            occurredAt: ep.occurredAt,
            participantIds: [...ep.participantIds],
            participantLabels: ep.participantIds.map((id) =>
              this.resolveEntityLabel(id, personMap),
            ),
            evidenceIds: [...ep.evidenceIds],
            organizerLinks: linksByMemoryKey.get(`episode:${ep.id}`) ?? [],
            createdAt: ep.createdAt,
            updatedAt: ep.updatedAt,
          }))
          .filter((ep) =>
            this.matchesFilters(
              {
                kind: "episode",
                status: "active",
                confirmedByUser: true,
                occurredAt: ep.occurredAt,
                links: ep.organizerLinks,
              },
              filters,
            ),
          );

        const filteredSummaries: MemoryExplorerSummaryView[] = [...summaries]
          .filter((s) => s.status !== "retracted")
          .sort(
            (a, b) =>
              b.periodKey.localeCompare(a.periodKey) ||
              b.updatedAt.localeCompare(a.updatedAt) ||
              a.id.localeCompare(b.id),
          )
          .filter((s) => {
            const bounds = this.resolveSummaryDateBounds(s);
            return this.matchesFilters(
              {
                kind: "summary",
                status: s.status,
                confirmedByUser: true,
                effectiveFrom: bounds.end,
                effectiveUntil: bounds.start,
                links: linksByMemoryKey.get(`summary:${s.id}`) ?? [],
              },
              filters,
            );
          })
          .map((s) => ({
            id: s.id,
            granularity: s.granularity,
            periodKey: s.periodKey,
            scopeType: s.scopeType,
            ...(s.personId ? { personId: s.personId } : {}),
            ...(s.title ? { title: s.title } : {}),
            content: s.content,
            themes: [...(s.themes ?? [])],
            sourceEpisodeIds: [...s.sourceEpisodeIds],
            status: s.status,
            updatedAt: s.updatedAt,
          }));

        const episodesTotalCount = filteredEpisodes.length;
        const summariesTotalCount = filteredSummaries.length;
        const totalCount = Math.max(summariesTotalCount, episodesTotalCount);

        return {
          ...empty,
          episodes: filteredEpisodes.slice(offset, offset + limit),
          summaries: filteredSummaries.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
            summariesTotalCount,
            episodesTotalCount,
          },
        };
      }

      case "people": {
        const [people, relationships, facts] = await Promise.all([
          storage.people.list(),
          storage.relationships.list(),
          storage.facts.list(),
        ]);
        const relsByPerson = new Map<string, MemoryExplorerPersonView["relationships"]>();
        for (const rel of relationships) {
          const list = relsByPerson.get(rel.personId) ?? [];
          list.push({
            id: rel.id,
            personId: rel.personId,
            relationType: rel.relationType,
            closenessScore: rel.closenessScore,
            evidenceIds: [...rel.evidenceIds],
            updatedAt: rel.updatedAt,
          });
          relsByPerson.set(rel.personId, list);
        }
        const factCountByPerson = new Map<string, number>();
        for (const fact of facts) {
          if (fact.status === "retracted") continue;
          factCountByPerson.set(fact.subjectId, (factCountByPerson.get(fact.subjectId) ?? 0) + 1);
        }
        const effectiveUntilBound = filters?.effectiveUntil
          ? this.normalizeEffectiveUntil(filters.effectiveUntil)
          : undefined;
        const filteredPeople: MemoryExplorerPersonView[] = [...people]
          .sort(
            (a, b) =>
              b.updatedAt.localeCompare(a.updatedAt) ||
              a.displayName.localeCompare(b.displayName) ||
              a.id.localeCompare(b.id),
          )
          .filter((p) => {
            if (filters?.effectiveFrom && p.updatedAt < filters.effectiveFrom) return false;
            if (effectiveUntilBound && p.updatedAt > effectiveUntilBound) return false;
            return true;
          })
          .map((p) => ({
            id: p.id,
            displayName: p.displayName,
            emails: [...p.emails],
            phones: [...p.phones],
            ...(p.relationshipLabel ? { relationshipLabel: p.relationshipLabel } : {}),
            ...(p.birthday ? { birthday: p.birthday } : {}),
            ...(p.notes ? { notes: p.notes } : {}),
            relationships: relsByPerson.get(p.id) ?? [],
            factCount: factCountByPerson.get(p.id) ?? 0,
            updatedAt: p.updatedAt,
          }));
        const totalCount = filteredPeople.length;
        return {
          ...empty,
          people: filteredPeople.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "places": {
        const [facts, personMap] = await Promise.all([
          storage.facts.list(),
          this.resolvePersonMap(),
        ]);
        const db = this.deps.getSqliteDb?.() ?? null;
        const searchIndex = this.deps.getSearchIndex();
        const edges = db
          ? await new SqliteContextQueryAdapter(db).listAllGraphEdges({ limit: 500 })
          : (await searchIndex.getEntityConnections("self", 2)).edges;

        const placesMap = new Map<
          string,
          {
            entityId: string;
            name: string;
            relationTypes: Set<string>;
            relatedEntityIds: Set<string>;
            evidenceIds: Set<string>;
            factIds: Set<string>;
            updatedAt: string;
          }
        >();

        const ensurePlace = (
          entityId: string,
          name: string,
          updatedAt: string,
        ) => {
          let entry = placesMap.get(entityId);
          if (!entry) {
            entry = {
              entityId,
              name,
              relationTypes: new Set(),
              relatedEntityIds: new Set(),
              evidenceIds: new Set(),
              factIds: new Set(),
              updatedAt,
            };
            placesMap.set(entityId, entry);
          } else if (updatedAt > entry.updatedAt) {
            entry.updatedAt = updatedAt;
          }
          return entry;
        };

        for (const edge of edges) {
          const isPlaceTarget =
            edge.toEntityId.startsWith("place_") ||
            PLACE_EDGE_RELATIONS.has(edge.relationType.toUpperCase());
          const isPlaceSource = edge.fromEntityId.startsWith("place_");
          if (!isPlaceTarget && !isPlaceSource) {
            continue;
          }
          const placeId = isPlaceSource ? edge.fromEntityId : edge.toEntityId;
          const otherId = isPlaceSource ? edge.toEntityId : edge.fromEntityId;
          const entry = ensurePlace(placeId, humanizePlaceName(placeId), edge.updatedAt);
          entry.relationTypes.add(edge.relationType);
          if (otherId) entry.relatedEntityIds.add(otherId);
          for (const eid of edge.provenanceIds) entry.evidenceIds.add(eid);
        }

        for (const fact of facts) {
          if (fact.status === "retracted") continue;
          const predLower = fact.predicate.toLowerCase();
          if (!PLACE_PREDICATES.has(predLower)) continue;
          const placeId = slugEntityId("place", fact.objectValue);
          const entry = ensurePlace(placeId, fact.objectValue.trim() || placeId, fact.updatedAt);
          entry.relationTypes.add(fact.predicate);
          entry.relatedEntityIds.add(fact.subjectId);
          entry.factIds.add(fact.id);
          for (const eid of fact.evidenceIds) entry.evidenceIds.add(eid);
        }

        const effectiveUntilBound = filters?.effectiveUntil
          ? this.normalizeEffectiveUntil(filters.effectiveUntil)
          : undefined;
        const filteredPlaces: MemoryExplorerPlaceView[] = Array.from(placesMap.values())
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name))
          .filter((p) => {
            if (filters?.effectiveFrom && p.updatedAt < filters.effectiveFrom) return false;
            if (effectiveUntilBound && p.updatedAt > effectiveUntilBound) return false;
            return true;
          })
          .map((p) => {
            const relatedIds = Array.from(p.relatedEntityIds);
            return {
              entityId: p.entityId,
              name: p.name,
              relationTypes: Array.from(p.relationTypes),
              relatedEntityIds: relatedIds,
              relatedEntityLabels: relatedIds.map((id) => this.resolveEntityLabel(id, personMap)),
              evidenceIds: Array.from(p.evidenceIds),
              factIds: Array.from(p.factIds),
              updatedAt: p.updatedAt,
            };
          });

        const totalCount = filteredPlaces.length;
        return {
          ...empty,
          places: filteredPlaces.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "facts": {
        const [facts, personMap] = await Promise.all([
          storage.facts.list(),
          this.resolvePersonMap(),
        ]);
        const filteredFacts: MemoryExplorerFactView[] = facts
          .filter((f) => f.status !== "retracted")
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .map((f) => ({
            id: f.id,
            subjectId: f.subjectId,
            subjectLabel: this.resolveEntityLabel(f.subjectId, personMap),
            predicate: f.predicate,
            objectValue: f.objectValue,
            confidence: f.confidence,
            evidenceIds: [...f.evidenceIds],
            status: f.status,
            organizerLinks: linksByMemoryKey.get(`fact:${f.id}`) ?? [],
            createdAt: f.createdAt,
            updatedAt: f.updatedAt,
          }))
          .filter((f) =>
            this.matchesFilters(
              {
                kind: "fact",
                status: f.status,
                confirmedByUser: true,
                occurredAt: f.updatedAt,
                links: f.organizerLinks,
              },
              filters,
            ),
          );
        const totalCount = filteredFacts.length;
        return {
          ...empty,
          facts: filteredFacts.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "preferences": {
        const prefs = await storage.preferences.list();
        const filteredPrefs: MemoryExplorerPreferenceView[] = [...prefs]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .map((p) => ({
            id: p.id,
            category: p.category,
            key: p.key,
            value: p.value,
            explicit: p.explicit,
            confidence: p.confidence,
            evidenceIds: [...p.evidenceIds],
            organizerLinks: linksByMemoryKey.get(`preference:${p.id}`) ?? [],
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
          }))
          .filter((p) =>
            this.matchesFilters(
              {
                kind: "preference",
                status: "active",
                confirmedByUser: p.explicit,
                occurredAt: p.updatedAt,
                links: p.organizerLinks,
              },
              filters,
            ),
          );
        const totalCount = filteredPrefs.length;
        return {
          ...empty,
          preferences: filteredPrefs.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "routines": {
        const routines = await storage.routines.list();
        const filteredRoutines: MemoryExplorerRoutineView[] = [...routines]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .map((r) => ({
            id: r.id,
            title: r.title,
            cadence: r.cadence,
            confidence: r.confidence,
            evidenceIds: [...r.evidenceIds],
            active: r.active,
            organizerLinks: linksByMemoryKey.get(`routine:${r.id}`) ?? [],
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          }))
          .filter((r) =>
            this.matchesFilters(
              {
                kind: "routine",
                status: r.active ? "active" : "superseded",
                confirmedByUser: true,
                occurredAt: r.updatedAt,
                links: r.organizerLinks,
              },
              filters,
            ),
          );
        const totalCount = filteredRoutines.length;
        return {
          ...empty,
          routines: filteredRoutines.slice(offset, offset + limit),
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "decisions":
      case "goals": {
        const targetKinds = new Set<VaultKnowledgeKind>(
          input.scope === "decisions" ? DECISION_SCOPE_KINDS : GOAL_SCOPE_KINDS,
        );
        const [entries, personMap] = await Promise.all([
          this.listKnowledgeEntries(),
          this.resolvePersonMap(),
        ]);
        const filteredKnowledge = entries
          .filter((e) => targetKinds.has(e.kind))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .map((e) => this.toKnowledgeView(e, personMap, linksByMemoryKey))
          .filter((e) =>
            this.matchesFilters(
              {
                kind: e.kind,
                status: e.status,
                confirmedByUser: e.confirmedByUser,
                effectiveFrom: e.effectiveFrom,
                effectiveUntil: e.effectiveUntil,
                occurredAt: e.updatedAt,
                links: e.organizerLinks,
              },
              filters,
            ),
          );
        const totalCount = filteredKnowledge.length;
        const pagedKnowledge = filteredKnowledge.slice(offset, offset + limit);

        const decisionTraces: MemoryExplorerDecisionTraceView[] = [];
        if (input.scope === "decisions") {
          const seenTraceIds = new Set<string>();
          for (const k of pagedKnowledge) {
            const traceTarget = k.kind === "decision" ? k.id : k.decisionId;
            if (traceTarget && !seenTraceIds.has(traceTarget)) {
              seenTraceIds.add(traceTarget);
              decisionTraces.push(await this.getDecisionTrace(traceTarget));
            }
          }
        }
        return {
          ...empty,
          knowledgeEntries: pagedKnowledge,
          decisionTraces,
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "links": {
        const [entries, personMap] = await Promise.all([
          this.listKnowledgeEntries(),
          this.resolvePersonMap(),
        ]);
        const effectiveUntilBound = filters?.effectiveUntil
          ? this.normalizeEffectiveUntil(filters.effectiveUntil)
          : undefined;
        const filteredLinks = allLinks.filter((l) => {
          if (filters?.organizerItemId && l.organizerItemId !== filters.organizerItemId) {
            return false;
          }
          if (filters?.organizerItemType && l.organizerItemType !== filters.organizerItemType) {
            return false;
          }
          if (filters?.kind && filters.kind !== "all" && l.memoryKind !== filters.kind) {
            return false;
          }
          if (filters?.effectiveFrom && l.updatedAt < filters.effectiveFrom) {
            return false;
          }
          if (effectiveUntilBound && l.updatedAt > effectiveUntilBound) {
            return false;
          }
          return true;
        });
        const totalCount = filteredLinks.length;
        const pagedLinks = filteredLinks.slice(offset, offset + limit);
        const linkedIds = new Set(pagedLinks.map((l) => l.memoryId));
        const linkedKnowledge = entries
          .filter((e) => linkedIds.has(e.id))
          .map((e) => this.toKnowledgeView(e, personMap, linksByMemoryKey));
        return {
          ...empty,
          knowledgeEntries: linkedKnowledge,
          links: pagedLinks,
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }

      case "evidence": {
        const effectiveUntilBound = filters?.effectiveUntil
          ? this.normalizeEffectiveUntil(filters.effectiveUntil)
          : undefined;
        const hasOrgFilter = Boolean(filters?.organizerItemId || filters?.organizerItemType);
        const matchedEvidenceIds = hasOrgFilter
          ? Array.from(
              new Set(
                allLinks
                  .filter(
                    (l) =>
                      l.memoryKind === "evidence" &&
                      (!filters?.organizerItemId || l.organizerItemId === filters.organizerItemId) &&
                      (!filters?.organizerItemType ||
                        l.organizerItemType === filters.organizerItemType),
                  )
                  .map((l) => l.memoryId),
              ),
            )
          : null;

        if (matchedEvidenceIds && matchedEvidenceIds.length === 0) {
          return {
            ...empty,
            evidence: [],
            pagination: { limit, offset, totalCount: 0, hasMore: false },
          };
        }

        const db = this.deps.getSqliteDb?.() ?? null;
        if (db && hasSqliteTable(db, "evidence")) {
          const conditions: string[] = ["deleted_at IS NULL"];
          const params: Array<string | number> = [];
          if (filters?.effectiveFrom) {
            conditions.push("occurred_at >= ?");
            params.push(filters.effectiveFrom);
          }
          if (effectiveUntilBound) {
            conditions.push("occurred_at <= ?");
            params.push(effectiveUntilBound);
          }
          if (matchedEvidenceIds) {
            const placeholders = matchedEvidenceIds.map(() => "?").join(", ");
            conditions.push(`evidence_id IN (${placeholders})`);
            params.push(...matchedEvidenceIds);
          }
          const whereClause = `WHERE ${conditions.join(" AND ")}`;
          const countRow = db
            .prepare(`SELECT COUNT(*) AS cnt FROM evidence ${whereClause}`)
            .get(...params) as { cnt: number };
          const totalCount = Number(countRow?.cnt ?? 0);

          const rows = db
            .prepare(
              `SELECT evidence_id, local_ingestion_seq, connector_id, source_account_id, channel_id,
                      source_event_id, evidence_revision, event_kind, conversation_external_id,
                      conversation_type, occurred_at, committed_at, deleted_at, payload_json
               FROM evidence
               ${whereClause}
               ORDER BY occurred_at DESC, local_ingestion_seq DESC
               LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as Array<{
            evidence_id: string;
            local_ingestion_seq: number;
            connector_id: StoredEvidenceRecord["connectorId"];
            source_account_id: string;
            channel_id: string;
            source_event_id: string;
            evidence_revision: number;
            event_kind: StoredEvidenceRecord["eventKind"];
            conversation_external_id: string;
            conversation_type: StoredEvidenceRecord["conversationType"];
            occurred_at: string;
            committed_at: string;
            deleted_at: string | null;
            payload_json: string;
          }>;
          const pageRecords: StoredEvidenceRecord[] = rows.map((r) => ({
            evidenceId: r.evidence_id,
            localIngestionSeq: r.local_ingestion_seq,
            connectorId: r.connector_id,
            sourceAccountId: r.source_account_id,
            channelId: r.channel_id,
            sourceEventId: r.source_event_id,
            evidenceRevision: r.evidence_revision,
            eventKind: r.event_kind,
            conversationExternalId: r.conversation_external_id,
            conversationType: r.conversation_type,
            occurredAt: r.occurred_at,
            committedAt: r.committed_at,
            deletedAt: r.deleted_at,
            payloadJson: r.payload_json,
          }));
          const evidenceViews = (await this.buildEvidenceViews(pageRecords)).map((ev) => ({
            ...ev,
            organizerLinks: linksByMemoryKey.get(`evidence:${ev.evidenceId}`) ?? [],
          }));
          return {
            ...empty,
            evidence: evidenceViews,
            pagination: {
              limit,
              offset,
              totalCount,
              hasMore: offset + limit < totalCount,
            },
          };
        }

        const rawEvidence = await storage.listEvidence();
        const filteredRaw = [...rawEvidence]
          .filter((e) => !e.deletedAt)
          .sort(
            (a, b) =>
              b.occurredAt.localeCompare(a.occurredAt) ||
              b.localIngestionSeq - a.localIngestionSeq,
          )
          .filter((ev) => {
            if (filters?.effectiveFrom && ev.occurredAt < filters.effectiveFrom) return false;
            if (effectiveUntilBound && ev.occurredAt > effectiveUntilBound) return false;
            if (matchedEvidenceIds && !matchedEvidenceIds.includes(ev.evidenceId)) return false;
            return true;
          });
        const totalCount = filteredRaw.length;
        const pageRecords = filteredRaw.slice(offset, offset + limit);
        const evidenceViews = (await this.buildEvidenceViews(pageRecords)).map((ev) => ({
          ...ev,
          organizerLinks: linksByMemoryKey.get(`evidence:${ev.evidenceId}`) ?? [],
        }));
        return {
          ...empty,
          evidence: evidenceViews,
          pagination: {
            limit,
            offset,
            totalCount,
            hasMore: offset + limit < totalCount,
          },
        };
      }
    }
  }

  private matchesSearchQuery(haystack: string, query: string): boolean {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return false;
    const lowerHay = haystack.toLowerCase();
    if (lowerHay.includes(trimmed)) return true;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    return tokens.length > 0 && tokens.every((tok) => lowerHay.includes(tok));
  }

  private escapeSqlLike(token: string): string {
    return token.replace(/[\\%_]/g, "\\$&");
  }

  async search(input: MemoryExplorerSearchInput): Promise<MemoryExplorerSearchResult> {
    const authority = this.getAuthority();
    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const scope = input.scope ?? "all";
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
    const trimmedQuery = input.query.trim();
    const { kinds, knowledgeKinds } = mapScopeToSearchKinds(scope);

    if (!trimmedQuery) {
      return {
        query: input.query,
        scope,
        authority,
        searchMode: "fts_only_fallback",
        lexicalCount: 0,
        vectorCount: 0,
        excludedTombstoneCount: 0,
        hits: [],
      };
    }

    const engine = new LocalHybridSearchEngine({
      searchIndex,
      embeddingPort: this.deps.getEmbeddingPort?.(),
      tombstones: storage.tombstones,
      facts: storage.facts,
      isOnlineAndAuthenticated: () => {
        if (authority.boundUserId === null) {
          return false;
        }
        return this.deps.isOnlineAndAuthenticated ? this.deps.isOnlineAndAuthenticated() : false;
      },
    });

    const needsWidePool = Boolean(input.filters || knowledgeKinds || scope === "links");
    const candidateLimit = needsWidePool ? Math.min(200, Math.max(limit * 4, 100)) : limit;

    let result: Awaited<ReturnType<LocalHybridSearchEngine["search"]>>;
    try {
      result = await engine.search({
        query: trimmedQuery,
        ...(kinds ? { kinds } : {}),
        limit: candidateLimit,
      });
    } catch {
      result = {
        hits: [],
        searchMode: "fts_only_fallback",
        lexicalCount: 0,
        vectorCount: 0,
        excludedTombstoneCount: 0,
      };
    }

    const [allKnowledge, linkBundle, tombstones] = await Promise.all([
      this.listKnowledgeEntries(),
      this.buildLinksByMemoryKey(),
      storage.tombstones.list(),
    ]);
    const knowledgeById = new Map(allKnowledge.map((k) => [k.id, k]));

    const blockedIds = new Set<string>();
    const rejectedClaimTexts = new Set<string>();
    for (const t of tombstones) {
      for (const bid of t.blockedEvidenceIds) blockedIds.add(bid);
      if (t.reason !== "source_deleted" && t.claimText.trim()) {
        rejectedClaimTexts.add(t.claimText.trim().toLowerCase());
      }
    }
    const isSuppressedByTombstone = (
      docId: string,
      provenanceIds: readonly string[],
      claimText?: string,
    ): boolean => {
      if (blockedIds.has(docId)) return true;
      if (provenanceIds.length > 0 && provenanceIds.every((pid) => blockedIds.has(pid))) {
        return true;
      }
      if (claimText && rejectedClaimTexts.has(claimText.trim().toLowerCase())) {
        return true;
      }
      return false;
    };

    const hits: MemoryExplorerSearchHitView[] = result.hits.map((h) => {
      const linkedKnowledge = knowledgeById.get(h.docId);
      const effectiveKind: MemoryExplorerSearchHitView["kind"] =
        linkedKnowledge ? linkedKnowledge.kind : h.kind;
      return {
        docId: h.docId,
        kind: effectiveKind,
        score: h.score,
        snippet: h.snippet,
        ...(h.framedSnippet ? { framedSnippet: h.framedSnippet } : {}),
        trustLevel: h.trustLevel,
        isUntrustedSource: h.isUntrustedSource,
        matchedBy: [...h.matchedBy],
        provenanceIds: [...h.provenanceIds],
        entityIds: [...h.entityIds],
        ...(h.occurredAt ? { occurredAt: h.occurredAt } : {}),
      };
    });

    const hitIdSet = new Set(hits.map((h) => h.docId));
    const summaryById = new Map<string, { periodKey: string; updatedAt: string; status: string }>();

    // Ensure knowledge entries matching query are surfaced even when absent from FTS5
    if (!kinds || knowledgeKinds) {
      const allowedKinds = knowledgeKinds ? new Set(knowledgeKinds) : null;
      for (const entry of allKnowledge) {
        if (hitIdSet.has(entry.id)) continue;
        if (allowedKinds && !allowedKinds.has(entry.kind)) continue;
        if (
          entry.status === "retracted" ||
          (!input.filters?.includeSuperseded && entry.status === "superseded")
        ) {
          continue;
        }
        const hay = `${entry.title} ${entry.content}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(entry.id, entry.evidenceIds, hay)
        ) {
          hits.push({
            docId: entry.id,
            kind: entry.kind,
            score: 0.5,
            snippet: `${entry.title}: ${entry.content}`.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...entry.evidenceIds],
            entityIds: [entry.subjectId, ...entry.participantIds],
            occurredAt: entry.effectiveFrom ?? entry.updatedAt,
          });
          hitIdSet.add(entry.id);
        }
      }
    }

    // Supplement from canonical Vault tables so imported/unindexed or substring queries always work
    if (scope === "all" || scope === "timeline") {
      const [episodes, summaries] = await Promise.all([
        storage.episodes.list(),
        storage.summaries.list(),
      ]);
      for (const s of summaries) {
        summaryById.set(s.id, { periodKey: s.periodKey, updatedAt: s.updatedAt, status: s.status });
        if (hitIdSet.has(s.id) || s.status === "retracted") continue;
        const hay = `${s.title ?? ""} ${s.content} ${s.periodKey} ${(s.themes ?? []).join(" ")}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(s.id, s.sourceEpisodeIds, hay)
        ) {
          hits.push({
            docId: s.id,
            kind: "summary",
            score: 0.45,
            snippet: `${s.title ?? s.periodKey}: ${s.content}`.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...s.sourceEpisodeIds],
            entityIds: s.personId ? [s.personId] : [],
            occurredAt: s.updatedAt,
          });
          hitIdSet.add(s.id);
        }
      }
      for (const ep of episodes) {
        if (hitIdSet.has(ep.id)) continue;
        const hay = `${ep.title} ${ep.summary}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(ep.id, ep.evidenceIds, hay)
        ) {
          hits.push({
            docId: ep.id,
            kind: "episode",
            score: 0.45,
            snippet: `${ep.title}: ${ep.summary}`.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...ep.evidenceIds],
            entityIds: [...ep.participantIds],
            occurredAt: ep.occurredAt,
          });
          hitIdSet.add(ep.id);
        }
      }
    }

    if (scope === "all" || scope === "facts" || scope === "places") {
      const [facts, personMap] = await Promise.all([
        storage.facts.list(),
        this.resolvePersonMap(),
      ]);
      for (const f of facts) {
        if (hitIdSet.has(f.id)) continue;
        if (f.status === "retracted" || (!input.filters?.includeSuperseded && f.status === "superseded")) {
          continue;
        }
        const subjectLabel = this.resolveEntityLabel(f.subjectId, personMap);
        const claim = formatFactClaim(f);
        const hay = `${subjectLabel} ${f.predicate.replace(/_/g, " ")} ${f.objectValue}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(f.id, f.evidenceIds, claim)
        ) {
          hits.push({
            docId: f.id,
            kind: "fact",
            score: 0.45,
            snippet: hay.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...f.evidenceIds],
            entityIds: [f.subjectId],
            occurredAt: f.updatedAt,
          });
          hitIdSet.add(f.id);
        }
      }
    }

    if (scope === "all" || scope === "preferences") {
      const prefs = await storage.preferences.list();
      for (const p of prefs) {
        if (hitIdSet.has(p.id)) continue;
        const claim = formatPreferenceClaim(p);
        const hay = `${p.category} ${p.key.replace(/_/g, " ")} ${p.value}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(p.id, p.evidenceIds, claim)
        ) {
          hits.push({
            docId: p.id,
            kind: "preference",
            score: 0.4,
            snippet: hay.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...p.evidenceIds],
            entityIds: ["self"],
            occurredAt: p.updatedAt,
          });
          hitIdSet.add(p.id);
        }
      }
    }

    if (scope === "all" || scope === "routines") {
      const routines = await storage.routines.list();
      for (const r of routines) {
        if (hitIdSet.has(r.id)) continue;
        if (!r.active && !input.filters?.includeSuperseded) continue;
        const claim = formatRoutineClaim(r);
        const hay = `${r.title} ${r.cadence}`;
        if (
          this.matchesSearchQuery(hay, trimmedQuery) &&
          !isSuppressedByTombstone(r.id, r.evidenceIds, claim)
        ) {
          hits.push({
            docId: r.id,
            kind: "routine",
            score: 0.4,
            snippet: `${r.title} (${r.cadence})`.slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [...r.evidenceIds],
            entityIds: ["self"],
            occurredAt: r.updatedAt,
          });
          hitIdSet.add(r.id);
        }
      }
    }

    if (scope === "all" || scope === "people") {
      const people = await storage.people.list();
      for (const p of people) {
        if (hitIdSet.has(p.id)) continue;
        const hay = `${p.displayName} ${p.emails.join(" ")} ${p.phones.join(" ")} ${p.relationshipLabel ?? ""} ${p.notes ?? ""}`;
        if (this.matchesSearchQuery(hay, trimmedQuery) && !blockedIds.has(p.id)) {
          hits.push({
            docId: p.id,
            kind: "person",
            score: 0.4,
            snippet: [p.displayName, p.relationshipLabel, ...p.emails, ...p.phones]
              .filter(Boolean)
              .join(" · ")
              .slice(0, 200),
            trustLevel: "canonical_memory",
            isUntrustedSource: false,
            matchedBy: ["lexical"],
            provenanceIds: [],
            entityIds: [p.id],
            occurredAt: p.updatedAt,
          });
          hitIdSet.add(p.id);
        }
      }
    }

    if (scope === "all" || scope === "evidence") {
      const db = this.deps.getSqliteDb?.() ?? null;
      const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
      const evLimit = Math.max(limit * 3, 100);
      if (db && hasSqliteTable(db, "evidence")) {
        const conditions: string[] = ["deleted_at IS NULL"];
        const params: Array<string | number> = [];
        for (const tok of tokens) {
          conditions.push("LOWER(payload_json) LIKE ? ESCAPE '\\'");
          params.push(`%${this.escapeSqlLike(tok)}%`);
        }
        if (input.filters?.effectiveFrom) {
          conditions.push("occurred_at >= ?");
          params.push(input.filters.effectiveFrom);
        }
        if (input.filters?.effectiveUntil) {
          conditions.push("occurred_at <= ?");
          params.push(this.normalizeEffectiveUntil(input.filters.effectiveUntil));
        }
        const rows = db
          .prepare(
            `SELECT evidence_id, occurred_at, payload_json
             FROM evidence
             WHERE ${conditions.join(" AND ")}
             ORDER BY occurred_at DESC, local_ingestion_seq DESC
             LIMIT ?`,
          )
          .all(...params, evLimit) as Array<{
          evidence_id: string;
          occurred_at: string;
          payload_json: string;
        }>;
        for (const row of rows) {
          if (hitIdSet.has(row.evidence_id) || blockedIds.has(row.evidence_id)) continue;
          const parsed = parseEvidencePayload(row.payload_json);
          const hay = `${parsed.subject ?? ""} ${parsed.senderLabel ?? ""} ${parsed.text}`;
          if (!this.matchesSearchQuery(hay, trimmedQuery)) continue;
          const rawSnippet = (parsed.subject ? `${parsed.subject}: ${parsed.text}` : parsed.text).slice(0, 200);
          const snippetText = rawSnippet || "(no text content)";
          hits.push({
            docId: row.evidence_id,
            kind: "evidence",
            score: 0.35,
            snippet: snippetText,
            framedSnippet: frameUntrustedEvidence({
              text: snippetText,
              sourceId: row.evidence_id,
              occurredAt: row.occurred_at,
              ...(parsed.direction ? { direction: parsed.direction } : {}),
              ...(parsed.senderLabel ? { senderLabel: parsed.senderLabel } : {}),
            }).framedText,
            trustLevel: "untrusted_external_evidence",
            isUntrustedSource: true,
            matchedBy: ["lexical"],
            provenanceIds: [row.evidence_id],
            entityIds: [],
            occurredAt: row.occurred_at,
          });
          hitIdSet.add(row.evidence_id);
        }
      } else {
        const rawEvidence = await storage.listEvidence();
        const sortedEv = [...rawEvidence]
          .filter((e) => !e.deletedAt)
          .sort(
            (a, b) =>
              b.occurredAt.localeCompare(a.occurredAt) ||
              b.localIngestionSeq - a.localIngestionSeq,
          );
        for (const ev of sortedEv) {
          if (hitIdSet.has(ev.evidenceId) || blockedIds.has(ev.evidenceId)) continue;
          const parsed = parseEvidencePayload(ev.payloadJson);
          const hay = `${parsed.subject ?? ""} ${parsed.senderLabel ?? ""} ${parsed.text}`;
          if (!this.matchesSearchQuery(hay, trimmedQuery)) continue;
          const rawSnippet = (parsed.subject ? `${parsed.subject}: ${parsed.text}` : parsed.text).slice(0, 200);
          const snippetText = rawSnippet || "(no text content)";
          hits.push({
            docId: ev.evidenceId,
            kind: "evidence",
            score: 0.35,
            snippet: snippetText,
            framedSnippet: frameUntrustedEvidence({
              text: snippetText,
              sourceId: ev.evidenceId,
              occurredAt: ev.occurredAt,
              ...(parsed.direction ? { direction: parsed.direction } : {}),
              ...(parsed.senderLabel ? { senderLabel: parsed.senderLabel } : {}),
            }).framedText,
            trustLevel: "untrusted_external_evidence",
            isUntrustedSource: true,
            matchedBy: ["lexical"],
            provenanceIds: [ev.evidenceId],
            entityIds: [],
            occurredAt: ev.occurredAt,
          });
          hitIdSet.add(ev.evidenceId);
          if (hits.length >= evLimit) break;
        }
      }
    }

    const filteredHits = hits
      .filter((hit) => {
        if (knowledgeKinds && !knowledgeKinds.includes(hit.kind as VaultKnowledgeKind)) {
          return false;
        }
        if (scope === "links") {
          const links = linkBundle.byMemoryKey.get(`${hit.kind}:${hit.docId}`) ?? [];
          if (links.length === 0) return false;
        }
        if (input.filters) {
          const entry = knowledgeById.get(hit.docId);
          const sumMeta = hit.kind === "summary" ? summaryById.get(hit.docId) : undefined;
          const sumBounds = sumMeta ? this.resolveSummaryDateBounds(sumMeta) : null;
          const links = linkBundle.byMemoryKey.get(`${hit.kind}:${hit.docId}`) ?? [];
          return this.matchesFilters(
            {
              kind: hit.kind,
              status: entry?.status ?? sumMeta?.status ?? "active",
              confirmedByUser: entry?.confirmedByUser ?? true,
              effectiveFrom: entry?.effectiveFrom ?? sumBounds?.end,
              effectiveUntil: entry?.effectiveUntil ?? sumBounds?.start,
              occurredAt: hit.occurredAt,
              links,
            },
            input.filters,
          );
        }
        return true;
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.occurredAt ?? "").localeCompare(a.occurredAt ?? "") ||
          a.docId.localeCompare(b.docId),
      );

    return {
      query: input.query,
      scope,
      authority,
      searchMode: result.searchMode,
      ...(result.embeddingsDegradedReason
        ? { embeddingsDegradedReason: result.embeddingsDegradedReason }
        : {}),
      lexicalCount: Math.max(result.lexicalCount, filteredHits.length),
      vectorCount: result.vectorCount,
      excludedTombstoneCount: result.excludedTombstoneCount,
      hits: filteredHits.slice(0, limit),
    };
  }

  async getProvenance(
    input: MemoryExplorerProvenanceInput,
  ): Promise<MemoryExplorerProvenanceResult> {
    const authority = this.getAuthority();
    const storage = this.deps.getStorage();
    const evidenceIdSet = new Set<string>(input.evidenceIds ?? []);

    if (input.targetKind === "evidence") {
      evidenceIdSet.add(input.targetId);
    } else if (input.targetKind === "episode") {
      const ep = await storage.episodes.get(input.targetId);
      for (const eid of ep?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "fact") {
      const fact = await storage.facts.get(input.targetId);
      for (const eid of fact?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "preference") {
      const pref = await storage.preferences.get(input.targetId);
      for (const eid of pref?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "routine") {
      const routine = await storage.routines.get(input.targetId);
      for (const eid of routine?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "relationship") {
      const rel = await storage.relationships.get(input.targetId);
      for (const eid of rel?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "knowledge_entry" || isKnowledgeKind(input.targetKind)) {
      const entry = await this.getKnowledgeEntry(input.targetId);
      for (const eid of entry?.evidenceIds ?? []) evidenceIdSet.add(eid);
    } else if (input.targetKind === "search_hit") {
      const db = this.deps.getSqliteDb?.() ?? null;
      if (db && hasSqliteTable(db, "search_documents")) {
        const row = db
          .prepare("SELECT provenance_ids_json FROM search_documents WHERE doc_id = ?")
          .get(input.targetId) as { provenance_ids_json: string } | undefined;
        if (row) {
          const parsed = JSON.parse(row.provenance_ids_json) as unknown[];
          for (const id of parsed) {
            if (typeof id === "string") evidenceIdSet.add(id);
          }
        }
      }
      if (evidenceIdSet.size === 0) {
        const [ep, fact, pref, routine, knowledge] = await Promise.all([
          storage.episodes.get(input.targetId),
          storage.facts.get(input.targetId),
          storage.preferences.get(input.targetId),
          storage.routines.get(input.targetId),
          this.getKnowledgeEntry(input.targetId),
        ]);
        for (const item of [ep, fact, pref, routine, knowledge]) {
          for (const eid of item?.evidenceIds ?? []) evidenceIdSet.add(eid);
        }
      }
    }

    const evidenceIds = Array.from(evidenceIdSet);
    const records: StoredEvidenceRecord[] = [];
    for (const evId of evidenceIds) {
      const rec = await storage.getEvidence(evId);
      if (rec && !rec.deletedAt) {
        records.push(rec);
      }
    }

    const evidence = await this.buildEvidenceViews(records);

    return {
      targetKind: input.targetKind,
      targetId: input.targetId,
      authority,
      evidenceIds,
      evidence,
    };
  }

  private async recordUserOverrideWatermark(params: {
    suppressedKey?: string;
    overrideKey?: string;
    overrideValue?: string | boolean | null;
  }): Promise<void> {
    const storage = this.deps.getStorage();
    if (!storage.getOrganizerProfileWatermark || !storage.upsertOrganizerProfileWatermark) {
      return;
    }
    const existing = await storage.getOrganizerProfileWatermark();
    const nowIso = new Date(this.nowFn()).toISOString();
    const suppressed = new Set(existing?.suppressedKeys ?? []);
    if (params.suppressedKey) {
      suppressed.add(params.suppressedKey);
    }
    const nextOverrides = { ...(existing?.userOverrides ?? {}) };
    if (params.overrideKey !== undefined && params.overrideValue !== undefined) {
      nextOverrides[params.overrideKey] = params.overrideValue;
    }
    await storage.upsertOrganizerProfileWatermark({
      lastPushedProfileRevision: existing?.lastPushedProfileRevision ?? 0,
      lastKnownSettingsRevision: existing?.lastKnownSettingsRevision ?? 0,
      suppressedKeys: [...suppressed],
      userOverrides: nextOverrides,
      lastPushedAt: existing?.lastPushedAt ?? null,
      updatedAt: nowIso,
    });
  }

  private async embedSafe(text: string): Promise<Float32Array | undefined> {
    const embeddingPort = this.deps.getEmbeddingPort?.();
    if (!embeddingPort) return undefined;
    try {
      return await embeddingPort.embedQuery(text);
    } catch {
      return undefined;
    }
  }

  private async reindexLegacyRecord(
    targetKind: "fact" | "preference" | "routine" | "episode",
    record: VaultFact | VaultPreference | VaultRoutine | VaultEpisode,
    themes?: string[],
  ): Promise<void> {
    const searchIndex = this.deps.getSearchIndex();
    if (targetKind === "fact") {
      const f = record as VaultFact;
      if (f.status !== "active") {
        await searchIndex.deleteDocument(f.id);
        return;
      }
      const claim = formatFactClaim(f);
      await searchIndex.upsertDocument({
        docId: f.id,
        kind: "fact",
        title: `${f.predicate.replace(/_/g, " ")}: ${f.objectValue}`,
        text: claim,
        entityIds: [f.subjectId],
        provenanceIds: f.evidenceIds,
        occurredAt: f.updatedAt,
        embedding: await this.embedSafe(claim),
      });
    } else if (targetKind === "preference") {
      const p = record as VaultPreference;
      const claim = formatPreferenceClaim(p);
      await searchIndex.upsertDocument({
        docId: p.id,
        kind: "preference",
        title: `${p.category}: ${p.key}`,
        text: claim,
        entityIds: ["self"],
        provenanceIds: p.evidenceIds,
        occurredAt: p.updatedAt,
        embedding: await this.embedSafe(claim),
      });
    } else if (targetKind === "routine") {
      const r = record as VaultRoutine;
      if (!r.active) {
        await searchIndex.deleteDocument(r.id);
        return;
      }
      const claim = formatRoutineClaim(r);
      await searchIndex.upsertDocument({
        docId: r.id,
        kind: "routine",
        title: r.title,
        text: claim,
        entityIds: ["self"],
        provenanceIds: r.evidenceIds,
        occurredAt: r.updatedAt,
        embedding: await this.embedSafe(claim),
      });
    } else {
      const ep = record as VaultEpisode;
      const themeSuffix = themes && themes.length > 0 ? ` [themes: ${themes.join(", ")}]` : "";
      await searchIndex.upsertDocument({
        docId: ep.id,
        kind: "episode",
        title: ep.title,
        text: `${ep.title}. ${ep.summary}${themeSuffix}`,
        entityIds: ["self", ...ep.participantIds],
        provenanceIds: ep.evidenceIds,
        occurredAt: ep.occurredAt,
        embedding: await this.embedSafe(`${ep.title} ${ep.summary}${themeSuffix}`),
      });
    }
  }

  private async applyEditMutation(
    targetKind: MemoryExplorerEditableTargetKind,
    targetId: string,
    patch: MemoryExplorerEditPatch,
    authority: MemoryExplorerWriteAuthority,
    nowIso: string,
    operationOverride?: MemoryRevisionOperation,
  ): Promise<MemoryExplorerMutateResult> {
    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();

    if (targetKind === "knowledge_entry" || isKnowledgeKind(targetKind)) {
      const existing = await this.getKnowledgeEntry(targetId);
      if (!existing) {
        throw Object.assign(new Error(`Knowledge entry "${targetId}" not found.`), {
          code: "not_found",
        });
      }
      const nextConfirmed =
        typeof patch.confirmedByUser === "boolean"
          ? patch.confirmedByUser
          : existing.confirmedByUser;
      const updated: KnowledgeEntryRecord = await this.upsertKnowledgeEntry({
        ...existing,
        title:
          patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title,
        content:
          patch.content !== undefined && patch.content.trim()
            ? patch.content.trim()
            : patch.summary !== undefined && patch.summary.trim()
              ? patch.summary.trim()
              : existing.content,
        subjectId:
          patch.subjectId !== undefined && patch.subjectId.trim()
            ? patch.subjectId.trim()
            : existing.subjectId,
        status: patch.status ?? existing.status,
        effectiveFrom:
          (patch.effectiveFrom !== undefined ? patch.effectiveFrom : existing.effectiveFrom) ??
          undefined,
        effectiveUntil:
          (patch.effectiveUntil !== undefined ? patch.effectiveUntil : existing.effectiveUntil) ??
          undefined,
        authoredBy:
          (patch.authoredBy !== undefined ? patch.authoredBy : existing.authoredBy) ?? undefined,
        confirmedByUser: nextConfirmed,
        confirmedAt:
          nextConfirmed && !existing.confirmedByUser
            ? nowIso
            : nextConfirmed
              ? (existing.confirmedAt ?? nowIso)
              : undefined,
        supersededById:
          (patch.supersededById !== undefined ? patch.supersededById : existing.supersededById) ??
          undefined,
        supersedesId:
          (patch.supersedesId !== undefined ? patch.supersedesId : existing.supersedesId) ??
          undefined,
        decisionId:
          (patch.decisionId !== undefined ? patch.decisionId : existing.decisionId) ?? undefined,
        confidence:
          typeof patch.confidence === "number"
            ? Math.max(0, Math.min(1, patch.confidence))
            : existing.confidence,
        updatedAt: nowIso,
      });

      await this.upsertKnowledgeSearchDoc(updated);
      if (updated.supersededById) {
        await searchIndex.upsertGraphEdges([
          {
            edgeId: stableHashId("edge", `${updated.id}:SUPERSEDED_BY:${updated.supersededById}`),
            fromEntityId: updated.id,
            toEntityId: updated.supersededById,
            relationType: "SUPERSEDED_BY",
            weight: 1,
            provenanceIds: updated.evidenceIds,
            updatedAt: nowIso,
          },
        ]);
      }

      const op: MemoryRevisionOperation =
        operationOverride ?? (patch.supersededById || patch.status === "superseded" ? "supersede" : "edit");
      const rev = await this.recordRevision({
        targetKind: existing.kind,
        targetId: existing.id,
        operation: op,
        beforeSnapshot: { kind: "knowledge_entry", record: existing },
        afterSnapshot: { kind: "knowledge_entry", record: updated },
        nowIso,
      });

      this.deps.onProfileMutated?.();
      return {
        action: "edit",
        targetId: updated.id,
        revisionId: rev.revisionId,
        authority,
        profileSyncTriggered: true,
      };
    }

    switch (targetKind) {
      case "fact": {
        const existing = await storage.facts.get(targetId);
        if (!existing) {
          throw Object.assign(new Error(`Fact "${targetId}" not found.`), {
            code: "not_found",
          });
        }
        const nextSubjectId =
          patch.subjectId !== undefined && patch.subjectId.trim()
            ? patch.subjectId.trim()
            : existing.subjectId;
        const nextPredicate =
          patch.predicate !== undefined && patch.predicate.trim()
            ? patch.predicate.trim()
            : existing.predicate;
        const nextObjectValue =
          patch.objectValue !== undefined && patch.objectValue.trim()
            ? patch.objectValue.trim()
            : existing.objectValue;
        const nextConfidence =
          typeof patch.confidence === "number"
            ? Math.max(0, Math.min(1, patch.confidence))
            : existing.confidence;
        const nextStatus =
          patch.status === "active" || patch.status === "superseded" || patch.status === "retracted"
            ? patch.status
            : existing.status;

        const updated: VaultFact = await storage.facts.upsert({
          ...existing,
          subjectId: nextSubjectId,
          predicate: nextPredicate,
          objectValue: nextObjectValue,
          status: nextStatus,
          confidence: nextConfidence,
          updatedAt: nowIso,
        });

        await this.reindexLegacyRecord("fact", updated);

        const resolveTargetEntityId = (pred: string, val: string): string | undefined => {
          if (["lives_in", "located_in", "based_in", "frequents"].includes(pred)) {
            return slugEntityId("place", val);
          }
          if (["works_at", "studies_at", "member_of"].includes(pred)) {
            return slugEntityId("org", val);
          }
          return undefined;
        };
        const oldEntity = resolveTargetEntityId(existing.predicate, existing.objectValue);
        const newEntity = resolveTargetEntityId(updated.predicate, updated.objectValue);
        if (
          oldEntity &&
          (oldEntity !== newEntity ||
            existing.subjectId !== updated.subjectId ||
            existing.predicate !== updated.predicate)
        ) {
          await searchIndex.deleteGraphEdges?.({
            edgeIds: [stableHashId("edge", `${existing.subjectId}:${existing.predicate}:${oldEntity}`)],
          });
        }
        if (newEntity) {
          await searchIndex.upsertGraphEdges([
            {
              edgeId: stableHashId("edge", `${updated.subjectId}:${updated.predicate}:${newEntity}`),
              fromEntityId: updated.subjectId,
              toEntityId: newEntity,
              relationType: updated.predicate.toUpperCase(),
              weight: updated.confidence,
              provenanceIds: updated.evidenceIds,
              updatedAt: nowIso,
            },
          ]);
        }

        const rev = await this.recordRevision({
          targetKind: "fact",
          targetId: existing.id,
          operation: operationOverride ?? "edit",
          beforeSnapshot: { kind: "fact", record: existing },
          afterSnapshot: { kind: "fact", record: updated },
          nowIso,
        });

        this.deps.onProfileMutated?.();
        return {
          action: "edit",
          targetId: updated.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      case "preference": {
        const existing = await storage.preferences.get(targetId);
        if (!existing) {
          throw Object.assign(new Error(`Preference "${targetId}" not found.`), {
            code: "not_found",
          });
        }
        const updated: VaultPreference = await storage.preferences.upsert({
          ...existing,
          category:
            patch.category !== undefined && patch.category.trim()
              ? patch.category.trim()
              : existing.category,
          key:
            patch.key !== undefined && patch.key.trim() ? patch.key.trim() : existing.key,
          value:
            patch.value !== undefined && patch.value.trim() ? patch.value.trim() : existing.value,
          explicit: typeof patch.explicit === "boolean" ? patch.explicit : true,
          confidence:
            typeof patch.confidence === "number"
              ? Math.max(0, Math.min(1, patch.confidence))
              : 1,
          updatedAt: nowIso,
        });

        await this.reindexLegacyRecord("preference", updated);
        await this.recordUserOverrideWatermark({
          overrideKey: updated.key,
          overrideValue: updated.value,
        });
        const rev = await this.recordRevision({
          targetKind: "preference",
          targetId: existing.id,
          operation: operationOverride ?? "edit",
          beforeSnapshot: { kind: "preference", record: existing },
          afterSnapshot: { kind: "preference", record: updated },
          nowIso,
        });

        this.deps.onProfileMutated?.();
        return {
          action: "edit",
          targetId: updated.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      case "routine": {
        const existing = await storage.routines.get(targetId);
        if (!existing) {
          throw Object.assign(new Error(`Routine "${targetId}" not found.`), {
            code: "not_found",
          });
        }
        const updated: VaultRoutine = await storage.routines.upsert({
          ...existing,
          title:
            patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title,
          cadence:
            patch.cadence !== undefined && patch.cadence.trim()
              ? patch.cadence.trim()
              : existing.cadence,
          active: typeof patch.active === "boolean" ? patch.active : existing.active,
          confidence:
            typeof patch.confidence === "number"
              ? Math.max(0, Math.min(1, patch.confidence))
              : existing.confidence,
          updatedAt: nowIso,
        });

        await this.reindexLegacyRecord("routine", updated);
        const rev = await this.recordRevision({
          targetKind: "routine",
          targetId: existing.id,
          operation: operationOverride ?? "edit",
          beforeSnapshot: { kind: "routine", record: existing },
          afterSnapshot: { kind: "routine", record: updated },
          nowIso,
        });

        this.deps.onProfileMutated?.();
        return {
          action: "edit",
          targetId: updated.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      case "episode": {
        const existing = await storage.episodes.get(targetId);
        if (!existing) {
          throw Object.assign(new Error(`Episode "${targetId}" not found.`), {
            code: "not_found",
          });
        }
        const updated: VaultEpisode = await storage.episodes.upsert({
          ...existing,
          title:
            patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title,
          summary:
            patch.summary !== undefined && patch.summary.trim()
              ? patch.summary.trim()
              : existing.summary,
          occurredAt:
            patch.occurredAt !== undefined && patch.occurredAt.trim()
              ? patch.occurredAt.trim()
              : existing.occurredAt,
          updatedAt: nowIso,
        });

        await this.reindexLegacyRecord("episode", updated, patch.themes);
        const rev = await this.recordRevision({
          targetKind: "episode",
          targetId: existing.id,
          operation: operationOverride ?? "edit",
          beforeSnapshot: { kind: "episode", record: existing },
          afterSnapshot: { kind: "episode", record: updated },
          nowIso,
        });

        this.deps.onProfileMutated?.();
        return {
          action: "edit",
          targetId: updated.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }
    }
  }

  async mutate(input: MemoryExplorerMutateInput): Promise<MemoryExplorerMutateResult> {
    const authority = this.getAuthority();
    if (input.action === "get_decision_trace") {
      const trace = await this.getDecisionTrace(input.decisionId);
      return {
        action: "get_decision_trace",
        targetId: input.decisionId,
        authority,
        decisionTrace: trace,
      };
    }

    assertVaultWritable(authority);

    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const nowIso = new Date(this.nowFn()).toISOString();

    if (input.action === "edit") {
      return this.applyEditMutation(input.targetKind, input.targetId, input.patch, authority, nowIso);
    }

    if (input.action === "confirm") {
      const existing = await this.getKnowledgeEntry(input.targetId);
      if (!existing) {
        throw Object.assign(new Error(`Knowledge entry "${input.targetId}" not found.`), {
          code: "not_found",
        });
      }
      const confirmed = input.confirmed ?? true;
      const updated = await this.upsertKnowledgeEntry({
        ...existing,
        confirmedByUser: confirmed,
        confirmedAt: confirmed ? nowIso : undefined,
        updatedAt: nowIso,
      });
      await this.upsertKnowledgeSearchDoc(updated);
      const rev = await this.recordRevision({
        targetKind: existing.kind,
        targetId: existing.id,
        operation: "confirm",
        beforeSnapshot: { kind: "knowledge_entry", record: existing },
        afterSnapshot: { kind: "knowledge_entry", record: updated },
        nowIso,
      });
      this.deps.onProfileMutated?.();
      return {
        action: "confirm",
        targetId: updated.id,
        revisionId: rev.revisionId,
        authority,
        profileSyncTriggered: true,
      };
    }

    if (input.action === "merge") {
      if (input.primaryId === input.secondaryId) {
        throw Object.assign(new Error("Cannot merge an entry into itself."), {
          code: "invalid_merge",
        });
      }
      const moveLinks = async (
        fromKind: MemoryExplorerLinkMemoryKind,
        fromId: string,
        toKind: MemoryExplorerLinkMemoryKind,
        toId: string,
      ) => {
        const secondaryLinks = await this.listOrganizerLinks({
          memoryKind: fromKind,
          memoryId: fromId,
        });
        const primaryLinks = await this.listOrganizerLinks({
          memoryKind: toKind,
          memoryId: toId,
        });
        const existingKeys = new Set(
          primaryLinks.map((l) => `${l.organizerItemType}:${l.organizerItemId}`),
        );
        const createdLinkIds: string[] = [];
        for (const sl of secondaryLinks) {
          await this.deleteOrganizerLink(sl.linkId);
          const key = `${sl.organizerItemType}:${sl.organizerItemId}`;
          if (!existingKeys.has(key)) {
            const moved = await this.upsertOrganizerLink({
              ...sl,
              linkId: `link_${crypto.randomUUID()}`,
              memoryKind: toKind,
              memoryId: toId,
              updatedAt: nowIso,
            });
            createdLinkIds.push(moved.linkId);
            existingKeys.add(key);
          }
        }
        return { secondaryLinks, createdLinkIds };
      };

      if (input.targetKind === "knowledge_entry" || isKnowledgeKind(input.targetKind)) {
        const [primary, secondary] = await Promise.all([
          this.getKnowledgeEntry(input.primaryId),
          this.getKnowledgeEntry(input.secondaryId),
        ]);
        if (!primary || !secondary) {
          throw Object.assign(new Error("Merge primary or secondary knowledge entry not found."), {
            code: "not_found",
          });
        }
        if (primary.id === secondary.id) {
          throw Object.assign(new Error("Cannot merge a knowledge entry into itself."), {
            code: "cyclic_merge",
          });
        }
        if (
          secondary.status === "superseded" ||
          Boolean(secondary.supersededById) ||
          primary.status === "superseded" ||
          Boolean(primary.supersededById)
        ) {
          throw Object.assign(
            new Error("Cannot merge an already-superseded knowledge entry (cyclic/redundant merge)."),
            {
              code: "cyclic_merge",
            },
          );
        }
        const allEntries = await this.listKnowledgeEntries();
        const byId = new Map(allEntries.map((entry) => [entry.id, entry]));
        const neighbors = (id: string): string[] => {
          const entry = byId.get(id);
          if (!entry) return [];
          const out: string[] = [];
          if (entry.supersedesId) out.push(entry.supersedesId);
          if (entry.supersededById) out.push(entry.supersededById);
          const mergedFrom = entry.metadata?.["mergedFromIds"];
          if (Array.isArray(mergedFrom)) {
            for (const item of mergedFrom) {
              if (typeof item === "string") out.push(item);
            }
          }
          return out;
        };
        const canReach = (startId: string, targetId: string): boolean => {
          const visited = new Set<string>([startId]);
          const stack = [startId];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            for (const next of neighbors(cur)) {
              if (next === targetId) return true;
              if (!visited.has(next)) {
                visited.add(next);
                stack.push(next);
              }
            }
          }
          return false;
        };
        if (canReach(primary.id, secondary.id) || canReach(secondary.id, primary.id)) {
          throw Object.assign(
            new Error("Cyclic or redundant merge detected across supersession chain."),
            {
              code: "cyclic_merge",
            },
          );
        }
        const mergedEvidence = Array.from(new Set([...primary.evidenceIds, ...secondary.evidenceIds]));
        const mergedParticipants = Array.from(
          new Set([...primary.participantIds, ...secondary.participantIds]),
        );
        const { secondaryLinks, createdLinkIds } = await moveLinks(
          secondary.kind,
          secondary.id,
          primary.kind,
          primary.id,
        );
        const updatedPrimary = await this.upsertKnowledgeEntry({
          ...primary,
          evidenceIds: mergedEvidence,
          participantIds: mergedParticipants,
          supersedesId: primary.supersedesId ?? secondary.id,
          metadata: {
            ...(primary.metadata ?? {}),
            mergedFromIds: [
              ...(Array.isArray(primary.metadata?.["mergedFromIds"])
                ? (primary.metadata?.["mergedFromIds"] as string[])
                : []),
              secondary.id,
            ],
          },
          updatedAt: nowIso,
        });
        const updatedSecondary = await this.upsertKnowledgeEntry({
          ...secondary,
          status: "superseded",
          supersededById: primary.id,
          updatedAt: nowIso,
        });
        await Promise.all([
          this.upsertKnowledgeSearchDoc(updatedPrimary),
          this.upsertKnowledgeSearchDoc(updatedSecondary),
          searchIndex.upsertGraphEdges([
            {
              edgeId: stableHashId("edge", `${secondary.id}:SUPERSEDED_BY:${primary.id}`),
              fromEntityId: secondary.id,
              toEntityId: primary.id,
              relationType: "SUPERSEDED_BY",
              weight: 1,
              provenanceIds: mergedEvidence,
              updatedAt: nowIso,
            },
          ]),
        ]);

        const rev = await this.recordRevision({
          targetKind: primary.kind,
          targetId: primary.id,
          operation: "merge",
          beforeSnapshot: {
            kind: "merge_knowledge",
            primary,
            secondary,
            secondaryLinks,
            createdLinkIds,
          },
          afterSnapshot: {
            kind: "merge_knowledge",
            primary: updatedPrimary,
            secondary: updatedSecondary,
          },
          nowIso,
        });

        this.deps.onProfileMutated?.();
        return {
          action: "merge",
          targetId: primary.id,
          mergedPrimaryId: primary.id,
          mergedSecondaryId: secondary.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      if (input.targetKind === "fact") {
        const [primary, secondary] = await Promise.all([
          storage.facts.get(input.primaryId),
          storage.facts.get(input.secondaryId),
        ]);
        if (!primary || !secondary) {
          throw Object.assign(new Error("Merge primary or secondary fact not found."), {
            code: "not_found",
          });
        }
        if (primary.id === secondary.id || secondary.status === "superseded" || primary.status === "superseded") {
          throw Object.assign(new Error("Cannot merge an already-superseded fact."), {
            code: "cyclic_merge",
          });
        }
        const mergedEvidence = Array.from(new Set([...primary.evidenceIds, ...secondary.evidenceIds]));
        const { secondaryLinks, createdLinkIds } = await moveLinks(
          "fact",
          secondary.id,
          "fact",
          primary.id,
        );
        const updatedPrimary = await storage.facts.upsert({
          ...primary,
          evidenceIds: mergedEvidence,
          updatedAt: nowIso,
        });
        const updatedSecondary = await storage.facts.upsert({
          ...secondary,
          status: "superseded",
          updatedAt: nowIso,
        });
        await Promise.all([
          this.reindexLegacyRecord("fact", updatedPrimary),
          this.reindexLegacyRecord("fact", updatedSecondary),
        ]);
        const rev = await this.recordRevision({
          targetKind: "fact",
          targetId: primary.id,
          operation: "merge",
          beforeSnapshot: {
            kind: "merge_fact",
            primary,
            secondary,
            secondaryLinks,
            createdLinkIds,
          },
          afterSnapshot: {
            kind: "merge_fact",
            primary: updatedPrimary,
            secondary: updatedSecondary,
          },
          nowIso,
        });
        this.deps.onProfileMutated?.();
        return {
          action: "merge",
          targetId: primary.id,
          mergedPrimaryId: primary.id,
          mergedSecondaryId: secondary.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      if (input.targetKind === "episode") {
        const [primary, secondary] = await Promise.all([
          storage.episodes.get(input.primaryId),
          storage.episodes.get(input.secondaryId),
        ]);
        if (!primary || !secondary) {
          throw Object.assign(new Error("Merge primary or secondary episode not found."), {
            code: "not_found",
          });
        }
        const { secondaryLinks, createdLinkIds } = await moveLinks(
          "episode",
          secondary.id,
          "episode",
          primary.id,
        );
        const updatedPrimary = await storage.episodes.upsert({
          ...primary,
          evidenceIds: Array.from(new Set([...primary.evidenceIds, ...secondary.evidenceIds])),
          participantIds: Array.from(
            new Set([...primary.participantIds, ...secondary.participantIds]),
          ),
          updatedAt: nowIso,
        });
        await storage.episodes.delete(secondary.id);
        await Promise.all([
          this.reindexLegacyRecord("episode", updatedPrimary),
          searchIndex.deleteDocument(secondary.id),
        ]);
        const rev = await this.recordRevision({
          targetKind: "episode",
          targetId: primary.id,
          operation: "merge",
          beforeSnapshot: {
            kind: "merge_episode",
            primary,
            secondary,
            secondaryLinks,
            createdLinkIds,
          },
          afterSnapshot: { kind: "merge_episode", primary: updatedPrimary },
          nowIso,
        });
        this.deps.onProfileMutated?.();
        return {
          action: "merge",
          targetId: primary.id,
          mergedPrimaryId: primary.id,
          mergedSecondaryId: secondary.id,
          revisionId: rev.revisionId,
          authority,
          profileSyncTriggered: true,
        };
      }

      throw Object.assign(new Error(`Merge is not supported for targetKind "${input.targetKind}".`), {
        code: "invalid_target_kind",
      });
    }

    if (input.action === "link_organizer_item") {
      // Strictly local Vault link: NEVER publishes private memory/research to Cloud spaces.
      const existingLinks = await this.listOrganizerLinks({
        memoryKind: input.memoryKind,
        memoryId: input.memoryId,
      });
      const priorLink = existingLinks.find(
        (candidate) =>
          candidate.organizerItemType === input.organizerItemType &&
          candidate.organizerItemId === input.organizerItemId,
      );
      const link: MemoryOrganizerLinkRecord = await this.upsertOrganizerLink({
        linkId: priorLink?.linkId ?? `link_${crypto.randomUUID()}`,
        memoryKind: input.memoryKind,
        memoryId: input.memoryId,
        organizerItemType: input.organizerItemType,
        organizerItemId: input.organizerItemId,
        organizerItemTitle: input.organizerItemTitle ?? undefined,
        linkRole: input.linkRole ?? "research",
        createdBy: priorLink ? priorLink.createdBy : (input.createdBy ?? "user"),
        createdAt: priorLink ? priorLink.createdAt : nowIso,
        updatedAt: nowIso,
      });
      const rev = await this.recordRevision({
        targetKind: input.memoryKind,
        targetId: input.memoryId,
        operation: "link",
        beforeSnapshot: priorLink
          ? { kind: "link_update", link: priorLink }
          : { kind: "link_create", linkId: link.linkId },
        afterSnapshot: priorLink
          ? { kind: "link_update", link }
          : { kind: "link_create", link },
        nowIso,
      });
      return {
        action: "link_organizer_item",
        targetId: link.linkId,
        revisionId: rev.revisionId,
        link: {
          ...link,
          organizerItemTitle: link.organizerItemTitle ?? null,
        },
        authority,
      };
    }

    if (input.action === "unlink_organizer_item") {
      let existing: MemoryOrganizerLinkRecord | null = null;
      if (input.linkId) {
        existing = await this.getOrganizerLink(input.linkId);
      } else if (input.memoryKind && input.memoryId && input.organizerItemId) {
        const matches = await this.listOrganizerLinks({
          memoryKind: input.memoryKind,
          memoryId: input.memoryId,
          organizerItemType: input.organizerItemType,
          organizerItemId: input.organizerItemId,
        });
        existing = matches[0] ?? null;
      } else {
        existing = await this.getOrganizerLink(input.targetId);
      }
      if (!existing) {
        throw Object.assign(new Error("Organizer link not found."), { code: "not_found" });
      }
      await this.deleteOrganizerLink(existing.linkId);
      const rev = await this.recordRevision({
        targetKind: existing.memoryKind,
        targetId: existing.memoryId,
        operation: "unlink",
        beforeSnapshot: { kind: "link_delete", link: existing },
        afterSnapshot: { kind: "link_delete", linkId: existing.linkId },
        nowIso,
      });
      return {
        action: "unlink_organizer_item",
        targetId: existing.linkId,
        revisionId: rev.revisionId,
        authority,
      };
    }

    if (input.action === "retarget_organizer_link") {
      const existing = await this.getOrganizerLink(input.linkId);
      if (!existing) {
        throw Object.assign(new Error(`Organizer link "${input.linkId}" not found.`), {
          code: "not_found",
        });
      }
      const updated = await this.upsertOrganizerLink({
        ...existing,
        organizerItemType: input.organizerItemType,
        organizerItemId: input.organizerItemId,
        organizerItemTitle:
          (input.organizerItemTitle !== undefined
            ? input.organizerItemTitle
            : existing.organizerItemTitle) ?? undefined,
        linkRole: input.linkRole ?? existing.linkRole,
        updatedAt: nowIso,
      });
      const rev = await this.recordRevision({
        targetKind: existing.memoryKind,
        targetId: existing.memoryId,
        operation: "link",
        beforeSnapshot: { kind: "link_retarget", link: existing },
        afterSnapshot: { kind: "link_retarget", link: updated },
        nowIso,
      });
      return {
        action: "retarget_organizer_link",
        targetId: updated.linkId,
        revisionId: rev.revisionId,
        link: {
          ...updated,
          organizerItemTitle: updated.organizerItemTitle ?? null,
        },
        authority,
      };
    }

    if (input.action === "conversational_edit") {
      const targetDescriptor = await (async (): Promise<{
        beforeSummary: string;
        recordJson: string;
      }> => {
        if (input.targetKind === "knowledge_entry" || isKnowledgeKind(input.targetKind)) {
          const entry = await this.getKnowledgeEntry(input.targetId);
          if (!entry) {
            throw Object.assign(new Error(`Knowledge entry "${input.targetId}" not found.`), {
              code: "not_found",
            });
          }
          return {
            beforeSummary: `[${entry.kind}] ${entry.title}: ${entry.content} (status=${entry.status})`,
            recordJson: JSON.stringify(entry),
          };
        }
        if (input.targetKind === "fact") {
          const f = await storage.facts.get(input.targetId);
          if (!f) throw Object.assign(new Error(`Fact "${input.targetId}" not found.`), { code: "not_found" });
          return { beforeSummary: formatFactClaim(f), recordJson: JSON.stringify(f) };
        }
        if (input.targetKind === "preference") {
          const p = await storage.preferences.get(input.targetId);
          if (!p) throw Object.assign(new Error(`Preference "${input.targetId}" not found.`), { code: "not_found" });
          return { beforeSummary: formatPreferenceClaim(p), recordJson: JSON.stringify(p) };
        }
        if (input.targetKind === "routine") {
          const r = await storage.routines.get(input.targetId);
          if (!r) throw Object.assign(new Error(`Routine "${input.targetId}" not found.`), { code: "not_found" });
          return { beforeSummary: formatRoutineClaim(r), recordJson: JSON.stringify(r) };
        }
        const ep = await storage.episodes.get(input.targetId);
        if (!ep) throw Object.assign(new Error(`Episode "${input.targetId}" not found.`), { code: "not_found" });
        return { beforeSummary: `${ep.title}: ${ep.summary}`, recordJson: JSON.stringify(ep) };
      })();

      if (!input.confirmed) {
        const inference = this.deps.getInferencePort?.();
        if (!inference) {
          throw Object.assign(
            new Error("InferencePort is required to preview conversational edits."),
            { code: "inference_unavailable" },
          );
        }
        const structured = await inference.generateStructured({
          modelProfile: "balanced",
          schema: ConversationalEditProposalSchema,
          messages: [
            {
              role: "system",
              content:
                "You translate a user's natural-language memory correction instruction into a structured patch against the exact memory record. Never invent evidence.",
            },
            {
              role: "user",
              content: JSON.stringify({
                targetKind: input.targetKind,
                targetId: input.targetId,
                currentRecord: JSON.parse(targetDescriptor.recordJson),
                instruction: input.instruction,
              }),
            },
          ],
          temperature: 0.1,
          maxTokens: 600,
        });
        const proposed = structured.data;
        const proposedOp = proposed.operation ?? "edit";
        const proposedConf = proposed.confidence ?? 0.85;
        const proposedPatch: MemoryExplorerEditPatch = {
          ...((proposed.patch ?? {}) as MemoryExplorerEditPatch),
        };
        const afterSummary =
          proposedOp === "retract"
            ? `Retract memory (${proposed.explanation})`
            : proposedOp === "confirm"
              ? `Confirm memory (${targetDescriptor.beforeSummary})`
              : `${targetDescriptor.beforeSummary} -> ${JSON.stringify(proposedPatch)}`;

        const preview: MemoryExplorerConversationalPreview = {
          requiresConfirmation: true,
          targetKind: input.targetKind,
          targetId: input.targetId,
          operation: proposedOp,
          explanation: proposed.explanation,
          confidence: proposedConf,
          beforeSummary: targetDescriptor.beforeSummary,
          afterSummary,
          proposedPatch,
        };
        return {
          action: "conversational_edit",
          targetId: input.targetId,
          authority,
          conversationalPreview: preview,
        };
      }

      if (input.proposedOperation === "retract") {
        return this.mutate({
          action: "mark_no_longer_true",
          targetKind: input.targetKind,
          targetId: input.targetId,
          claimText: input.instruction,
        });
      }

      const patchToApply: MemoryExplorerEditPatch = {
        ...(input.proposedPatch ?? {}),
        ...(input.proposedOperation === "confirm" ? { confirmedByUser: true } : {}),
      };
      const applied = await this.applyEditMutation(
        input.targetKind,
        input.targetId,
        patchToApply,
        authority,
        nowIso,
        "conversational_edit",
      );
      return {
        ...applied,
        action: "conversational_edit",
      };
    }

    if (input.action === "undo_revision") {
      const revisions = await this.listRevisions(100);
      const targetRev = input.revisionId
        ? revisions.find((r) => r.revisionId === input.revisionId)
        : revisions.find((r) => r.undoneAt === null);
      if (!targetRev) {
        throw Object.assign(new Error("No undoable memory revision found."), {
          code: "not_found",
        });
      }
      if (targetRev.undoneAt) {
        throw Object.assign(new Error(`Revision "${targetRev.revisionId}" was already undone.`), {
          code: "already_undone",
        });
      }

      const snapshot = JSON.parse(targetRev.beforeSnapshotJson) as Record<string, unknown>;
      const snapKind = String(snapshot["kind"] ?? "");

      if (snapKind === "knowledge_entry") {
        const rec = snapshot["record"] as KnowledgeEntryRecord;
        const restored = await this.upsertKnowledgeEntry({ ...rec, updatedAt: nowIso });
        await this.upsertKnowledgeSearchDoc(restored);
      } else if (
        snapKind === "fact" ||
        snapKind === "preference" ||
        snapKind === "routine" ||
        snapKind === "episode"
      ) {
        const rec = snapshot["record"] as VaultFact | VaultPreference | VaultRoutine | VaultEpisode;
        if (snapKind === "fact") {
          await storage.facts.upsert({ ...(rec as VaultFact), updatedAt: nowIso });
        } else if (snapKind === "preference") {
          await storage.preferences.upsert({ ...(rec as VaultPreference), updatedAt: nowIso });
        } else if (snapKind === "routine") {
          await storage.routines.upsert({ ...(rec as VaultRoutine), updatedAt: nowIso });
        } else {
          await storage.episodes.upsert({ ...(rec as VaultEpisode), updatedAt: nowIso });
        }
        await this.reindexLegacyRecord(snapKind, rec);
        if (typeof snapshot["tombstoneId"] === "string") {
          await storage.tombstones.delete(snapshot["tombstoneId"]);
        }
      } else if (snapKind === "forget_knowledge") {
        const rec = snapshot["record"] as KnowledgeEntryRecord;
        const restored = await this.upsertKnowledgeEntry({ ...rec, updatedAt: nowIso });
        await this.upsertKnowledgeSearchDoc(restored);
        if (typeof snapshot["tombstoneId"] === "string") {
          await storage.tombstones.delete(snapshot["tombstoneId"]);
        }
      } else if (snapKind === "merge_knowledge") {
        const primary = snapshot["primary"] as KnowledgeEntryRecord;
        const secondary = snapshot["secondary"] as KnowledgeEntryRecord;
        const createdLinkIds = (snapshot["createdLinkIds"] as string[] | undefined) ?? [];
        const secondaryLinks =
          (snapshot["secondaryLinks"] as MemoryOrganizerLinkRecord[] | undefined) ?? [];
        await Promise.all([
          this.upsertKnowledgeEntry({ ...primary, updatedAt: nowIso }),
          this.upsertKnowledgeEntry({ ...secondary, updatedAt: nowIso }),
        ]);
        for (const lid of createdLinkIds) {
          await this.deleteOrganizerLink(lid);
        }
        for (const sl of secondaryLinks) {
          await this.upsertOrganizerLink({ ...sl, updatedAt: nowIso });
        }
        await searchIndex.deleteGraphEdges?.({
          edgeIds: [stableHashId("edge", `${secondary.id}:SUPERSEDED_BY:${primary.id}`)],
        });
        await Promise.all([
          this.upsertKnowledgeSearchDoc(primary),
          this.upsertKnowledgeSearchDoc(secondary),
        ]);
      } else if (snapKind === "merge_fact") {
        const primary = snapshot["primary"] as VaultFact;
        const secondary = snapshot["secondary"] as VaultFact;
        const createdLinkIds = (snapshot["createdLinkIds"] as string[] | undefined) ?? [];
        const secondaryLinks =
          (snapshot["secondaryLinks"] as MemoryOrganizerLinkRecord[] | undefined) ?? [];
        await Promise.all([
          storage.facts.upsert({ ...primary, updatedAt: nowIso }),
          storage.facts.upsert({ ...secondary, updatedAt: nowIso }),
        ]);
        for (const lid of createdLinkIds) {
          await this.deleteOrganizerLink(lid);
        }
        for (const sl of secondaryLinks) {
          await this.upsertOrganizerLink({ ...sl, updatedAt: nowIso });
        }
        await Promise.all([
          this.reindexLegacyRecord("fact", primary),
          this.reindexLegacyRecord("fact", secondary),
        ]);
      } else if (snapKind === "merge_episode") {
        const primary = snapshot["primary"] as VaultEpisode;
        const secondary = snapshot["secondary"] as VaultEpisode;
        const createdLinkIds = (snapshot["createdLinkIds"] as string[] | undefined) ?? [];
        const secondaryLinks =
          (snapshot["secondaryLinks"] as MemoryOrganizerLinkRecord[] | undefined) ?? [];
        await Promise.all([
          storage.episodes.upsert({ ...primary, updatedAt: nowIso }),
          storage.episodes.upsert({ ...secondary, updatedAt: nowIso }),
        ]);
        for (const lid of createdLinkIds) {
          await this.deleteOrganizerLink(lid);
        }
        for (const sl of secondaryLinks) {
          await this.upsertOrganizerLink({ ...sl, updatedAt: nowIso });
        }
        await Promise.all([
          this.reindexLegacyRecord("episode", primary),
          this.reindexLegacyRecord("episode", secondary),
        ]);
      } else if (snapKind === "link_create") {
        const linkId = String(snapshot["linkId"]);
        await this.deleteOrganizerLink(linkId);
      } else if (
        snapKind === "link_delete" ||
        snapKind === "link_retarget" ||
        snapKind === "link_update"
      ) {
        const link = snapshot["link"] as MemoryOrganizerLinkRecord;
        await this.upsertOrganizerLink({
          ...link,
          organizerItemTitle: link.organizerItemTitle ?? undefined,
          updatedAt: nowIso,
        });
      }

      await this.markRevisionUndone(targetRev.revisionId, nowIso);
      this.deps.onProfileMutated?.();
      return {
        action: "undo_revision",
        targetId: targetRev.targetId,
        undoneRevisionId: targetRev.revisionId,
        authority,
        profileSyncTriggered: true,
      };
    }

    if (
      input.action === "mark_incorrect" ||
      input.action === "mark_no_longer_true" ||
      input.action === "forget"
    ) {
      const reason =
        input.action === "mark_incorrect"
          ? "incorrect"
          : input.action === "mark_no_longer_true"
            ? "no_longer_true"
            : "forgotten";

      if (input.targetKind === "knowledge_entry" || isKnowledgeKind(input.targetKind)) {
        const existing = await this.getKnowledgeEntry(input.targetId);
        if (!existing && !input.claimText?.trim()) {
          throw Object.assign(
            new Error(`${input.targetKind} "${input.targetId}" not found.`),
            { code: "not_found" },
          );
        }
        const claimText =
          input.claimText?.trim() ||
          (existing ? `${existing.title}: ${existing.content}` : input.targetId);
        const tombstone: VaultTombstone = await storage.tombstones.upsert({
          id: `tomb_${crypto.randomUUID()}`,
          claimText,
          ...(existing?.subjectId ? { subjectId: existing.subjectId } : {}),
          reason,
          blockedEvidenceIds: existing?.evidenceIds ?? [],
          createdAt: nowIso,
        });
        if (existing) {
          const updated = await this.upsertKnowledgeEntry({
            ...existing,
            status: "retracted",
            updatedAt: nowIso,
          });
          await this.upsertKnowledgeSearchDoc(updated);
          const rev = await this.recordRevision({
            targetKind: existing.kind,
            targetId: existing.id,
            operation: input.action === "forget" ? "forget" : "retract",
            beforeSnapshot: {
              kind: "forget_knowledge",
              record: existing,
              tombstoneId: tombstone.id,
            },
            afterSnapshot: {
              kind: "forget_knowledge",
              record: updated,
              tombstoneId: tombstone.id,
            },
            nowIso,
          });
          this.deps.onProfileMutated?.();
          return {
            action: input.action,
            targetId: input.targetId,
            authority,
            tombstoneId: tombstone.id,
            revisionId: rev.revisionId,
            deletedDerivedIds: [existing.id],
            removedSearchDocIds: [existing.id],
            profileSyncTriggered: true,
          };
        }
        this.deps.onProfileMutated?.();
        return {
          action: input.action,
          targetId: input.targetId,
          authority,
          tombstoneId: tombstone.id,
          profileSyncTriggered: true,
        };
      }

      const beforeRecord = await (async () => {
        switch (input.targetKind) {
          case "fact":
            return storage.facts.get(input.targetId);
          case "preference":
            return storage.preferences.get(input.targetId);
          case "routine":
            return storage.routines.get(input.targetId);
          case "relationship":
            return storage.relationships.get(input.targetId);
          case "episode":
            return storage.episodes.get(input.targetId);
        }
      })();
      if (!beforeRecord && !input.claimText?.trim()) {
        throw Object.assign(
          new Error(`${input.targetKind} "${input.targetId}" not found.`),
          { code: "not_found" },
        );
      }

      const forgetService = new ForgetWithSuppressionService({
        storage,
        searchIndex,
        organizer: this.deps.getOrganizer?.(),
        embeddings: this.deps.getEmbeddingPort?.(),
        inference: this.deps.getInferencePort?.(),
        now: this.nowFn,
      });

      const res = await forgetService.forgetMemory({
        targetKind: input.targetKind,
        targetId: input.targetId,
        ...(input.claimText ? { claimText: input.claimText } : {}),
        reason,
        pushOrganizerSnapshot: true,
        deferSlowWork: true,
      });

      for (const key of res.suppressedPreferenceKeys) {
        await this.recordUserOverrideWatermark({ suppressedKey: key });
      }

      let revisionId: string | undefined;
      if (
        beforeRecord &&
        (input.targetKind === "fact" ||
          input.targetKind === "preference" ||
          input.targetKind === "routine" ||
          input.targetKind === "episode")
      ) {
        const rev = await this.recordRevision({
          targetKind: input.targetKind,
          targetId: input.targetId,
          operation: input.action === "forget" ? "forget" : "retract",
          beforeSnapshot: {
            kind: input.targetKind,
            record: beforeRecord,
            tombstoneId: res.tombstone.id,
          },
          afterSnapshot: {
            kind: input.targetKind,
            deleted: true,
            tombstoneId: res.tombstone.id,
          },
          nowIso,
        });
        revisionId = rev.revisionId;
      }
      this.deps.onProfileMutated?.();

      return {
        action: input.action,
        targetId: input.targetId,
        authority,
        tombstoneId: res.tombstone.id,
        ...(revisionId ? { revisionId } : {}),
        deletedDerivedIds: [
          ...res.removedFactIds,
          ...res.removedPreferenceIds,
          ...res.removedRoutineIds,
          ...res.removedRelationshipIds,
          ...res.removedEpisodeIds,
        ],
        removedSearchDocIds: res.removedSearchDocIds,
        regeneratedSummaryIds: res.regeneratedSummaryIds,
        retractedSummaryIds: res.retractedSummaryIds,
        profileSyncTriggered: true,
      };
    }

    if (input.action === "delete_source") {
      const evidenceId = input.evidenceId ?? input.targetId;
      const existing = await storage.getEvidence(evidenceId);
      if (!existing) {
        throw Object.assign(new Error(`Evidence "${evidenceId}" not found.`), {
          code: "not_found",
        });
      }

      const db = this.deps.getSqliteDb?.() ?? null;
      const cascadeService = new D22DeletionCascadeService({
        storage,
        searchIndex,
        ...(db
          ? {
              atomicSqliteExecutor: (cascadeInput) =>
                executeSqliteD22DeletionCascade(db, cascadeInput),
            }
          : {}),
        now: this.nowFn,
      });

      const cascade = await cascadeService.execute({
        evidenceIds: [evidenceId],
        scheduleReevaluationOnPartial: false,
      });

      if (searchIndex.deleteGraphEdges && cascade.deletedEvidenceIds.length > 0) {
        await searchIndex.deleteGraphEdges({
          provenanceIds: cascade.deletedEvidenceIds,
        });
      }

      if (db && cascade.deletedEvidenceIds.length > 0 && hasSqliteTable(db, "ai_capture_ledger")) {
        const placeholders = cascade.deletedEvidenceIds.map(() => "?").join(", ");
        db.prepare(`DELETE FROM ai_capture_ledger WHERE capture_id IN (${placeholders})`).run(
          ...cascade.deletedEvidenceIds,
        );
      }

      let regeneratedSummaryIds: string[] = [];
      let retractedSummaryIds: string[] = [];
      let reassessmentRemovedIds: string[] = [];
      let reassessmentRemovedSearchDocs: string[] = [];

      if (cascade.redactedWindowIds.length > 0) {
        const reassessmentService = new D22ReassessmentService({
          storage,
          inference: createSafeReassessmentInference(this.deps.getInferencePort?.()),
          searchIndex,
          embeddings: this.deps.getEmbeddingPort?.(),
          now: this.nowFn,
        });
        const reassessment = await reassessmentService.reassessAfterEvidenceDeletion({
          deletedEvidenceIds: cascade.deletedEvidenceIds,
          windowIds: cascade.redactedWindowIds,
          writeSourceDeletedTombstone: false,
        });
        regeneratedSummaryIds = reassessment.regeneratedSummaryIds;
        retractedSummaryIds = reassessment.retractedSummaryIds;
        reassessmentRemovedIds = reassessment.removedClaimIds;
        reassessmentRemovedSearchDocs = reassessment.removedSearchDocIds;
      }

      this.deps.onProfileMutated?.();
      return {
        action: "delete_source",
        targetId: evidenceId,
        authority,
        tombstoneId: cascade.tombstoneIds[0],
        deletedEvidenceIds: cascade.deletedEvidenceIds,
        deletedDerivedIds: [...cascade.deletedDerivedIds, ...reassessmentRemovedIds],
        removedSearchDocIds: [
          ...cascade.deletedSearchDocIds,
          ...reassessmentRemovedSearchDocs,
        ],
        regeneratedSummaryIds,
        retractedSummaryIds,
        profileSyncTriggered: true,
      };
    }

    throw Object.assign(new Error("Unsupported Memory Explorer mutation action."), {
      code: "invalid_action",
    });
  }
}
