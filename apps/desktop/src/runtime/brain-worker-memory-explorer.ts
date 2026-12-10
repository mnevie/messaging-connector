import * as crypto from "node:crypto";
import type Database from "better-sqlite3-multiple-ciphers";
import {
  LocalHybridSearchEngine,
  frameUntrustedEvidence,
} from "@mnevie/brain-context";
import { D22DeletionCascadeService } from "@mnevie/brain-intake";
import {
  D22ReassessmentService,
  ForgetWithSuppressionService,
} from "@mnevie/brain-memory";
import type {
  BrainStoragePort,
  EmbeddingPort,
  InferencePort,
  OrganizerPort,
  SearchDocumentKind,
  SearchIndexPort,
  StoredEvidenceRecord,
  VaultEpisode,
  VaultFact,
  VaultPerson,
  VaultPreference,
  VaultRoutine,
} from "@mnevie/brain-ports";
import {
  SqliteContextQueryAdapter,
  executeSqliteD22DeletionCascade,
} from "@mnevie/brain-storage-sqlite";
import type {
  MemoryExplorerAttachmentMeta,
  MemoryExplorerBrowseInput,
  MemoryExplorerBrowseResult,
  MemoryExplorerEpisodeView,
  MemoryExplorerEvidenceView,
  MemoryExplorerFactView,
  MemoryExplorerMutateInput,
  MemoryExplorerMutateResult,
  MemoryExplorerPersonView,
  MemoryExplorerPlaceView,
  MemoryExplorerPreferenceView,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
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

export interface BrainWorkerMemoryExplorerDeps {
  getStorage: () => BrainStoragePort;
  getSearchIndex: () => SearchIndexPort;
  getSqliteDb?: () => Database.Database | null;
  getOrganizer?: () => OrganizerPort | undefined;
  getEmbeddingPort?: () => EmbeddingPort | undefined;
  getInferencePort?: () => InferencePort | undefined;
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

function mapScopeToSearchKinds(
  scope?: MemoryExplorerScope | "all",
): SearchDocumentKind[] | undefined {
  switch (scope) {
    case undefined:
    case "all":
      return undefined;
    case "timeline":
      return ["episode", "summary"];
    case "people":
      return ["person"];
    case "places":
      return ["fact", "episode"];
    case "facts":
      return ["fact"];
    case "preferences":
      return ["preference"];
    case "routines":
      return ["routine"];
    case "evidence":
      return ["evidence"];
  }
}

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

  constructor(deps: BrainWorkerMemoryExplorerDeps) {
    this.deps = deps;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  getAuthority(): MemoryExplorerWriteAuthority {
    return this.deps.getAuthority();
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
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const storage = this.deps.getStorage();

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
    };

    switch (input.scope) {
      case "timeline": {
        const [episodes, summaries, personMap] = await Promise.all([
          storage.episodes.list({ limit }),
          storage.summaries.list({ limit }),
          this.resolvePersonMap(),
        ]);
        const sortedEpisodes: MemoryExplorerEpisodeView[] = [...episodes]
          .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
          .slice(0, limit)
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
            createdAt: ep.createdAt,
            updatedAt: ep.updatedAt,
          }));

        const sortedSummaries: MemoryExplorerSummaryView[] = summaries
          .filter((s) => s.status !== "retracted")
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .slice(0, limit)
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

        return {
          ...empty,
          episodes: sortedEpisodes,
          summaries: sortedSummaries,
        };
      }

      case "people": {
        const [people, relationships, facts] = await Promise.all([
          storage.people.list({ limit }),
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
        const views: MemoryExplorerPersonView[] = [...people]
          .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id))
          .slice(0, limit)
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
        return { ...empty, people: views };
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

        const places: MemoryExplorerPlaceView[] = Array.from(placesMap.values())
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name))
          .slice(0, limit)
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

        return { ...empty, places };
      }

      case "facts": {
        const [facts, personMap] = await Promise.all([
          storage.facts.list({ limit }),
          this.resolvePersonMap(),
        ]);
        const factViews: MemoryExplorerFactView[] = facts
          .filter((f) => f.status !== "retracted")
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((f) => ({
            id: f.id,
            subjectId: f.subjectId,
            subjectLabel: this.resolveEntityLabel(f.subjectId, personMap),
            predicate: f.predicate,
            objectValue: f.objectValue,
            confidence: f.confidence,
            evidenceIds: [...f.evidenceIds],
            status: f.status,
            createdAt: f.createdAt,
            updatedAt: f.updatedAt,
          }));
        return { ...empty, facts: factViews };
      }

      case "preferences": {
        const prefs = await storage.preferences.list({ limit });
        const prefViews: MemoryExplorerPreferenceView[] = [...prefs]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((p) => ({
            id: p.id,
            category: p.category,
            key: p.key,
            value: p.value,
            explicit: p.explicit,
            confidence: p.confidence,
            evidenceIds: [...p.evidenceIds],
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
          }));
        return { ...empty, preferences: prefViews };
      }

      case "routines": {
        const routines = await storage.routines.list({ limit });
        const routineViews: MemoryExplorerRoutineView[] = [...routines]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((r) => ({
            id: r.id,
            title: r.title,
            cadence: r.cadence,
            confidence: r.confidence,
            evidenceIds: [...r.evidenceIds],
            active: r.active,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          }));
        return { ...empty, routines: routineViews };
      }

      case "evidence": {
        const rawEvidence = await storage.listEvidence({ limit });
        const sorted = [...rawEvidence]
          .filter((e) => !e.deletedAt)
          .sort(
            (a, b) =>
              b.occurredAt.localeCompare(a.occurredAt) ||
              b.localIngestionSeq - a.localIngestionSeq,
          )
          .slice(0, limit);
        const evidenceViews = await this.buildEvidenceViews(sorted);
        return { ...empty, evidence: evidenceViews };
      }
    }
  }

  async search(input: MemoryExplorerSearchInput): Promise<MemoryExplorerSearchResult> {
    const authority = this.getAuthority();
    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const scope = input.scope ?? "all";
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
    const kinds = mapScopeToSearchKinds(scope);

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

    const result = await engine.search({
      query: input.query,
      ...(kinds ? { kinds } : {}),
      limit,
    });

    const hits: MemoryExplorerSearchHitView[] = result.hits.map((h) => ({
      docId: h.docId,
      kind: h.kind,
      score: h.score,
      snippet: h.snippet,
      ...(h.framedSnippet ? { framedSnippet: h.framedSnippet } : {}),
      trustLevel: h.trustLevel,
      isUntrustedSource: h.isUntrustedSource,
      matchedBy: [...h.matchedBy],
      provenanceIds: [...h.provenanceIds],
      entityIds: [...h.entityIds],
      ...(h.occurredAt ? { occurredAt: h.occurredAt } : {}),
    }));

    return {
      query: input.query,
      scope,
      authority,
      searchMode: result.searchMode,
      ...(result.embeddingsDegradedReason
        ? { embeddingsDegradedReason: result.embeddingsDegradedReason }
        : {}),
      lexicalCount: result.lexicalCount,
      vectorCount: result.vectorCount,
      excludedTombstoneCount: result.excludedTombstoneCount,
      hits,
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
        const [ep, fact, pref, routine] = await Promise.all([
          storage.episodes.get(input.targetId),
          storage.facts.get(input.targetId),
          storage.preferences.get(input.targetId),
          storage.routines.get(input.targetId),
        ]);
        for (const item of [ep, fact, pref, routine]) {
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

  async mutate(input: MemoryExplorerMutateInput): Promise<MemoryExplorerMutateResult> {
    const authority = this.getAuthority();
    assertVaultWritable(authority);

    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const nowIso = new Date(this.nowFn()).toISOString();

    if (input.action === "edit") {
      switch (input.targetKind) {
        case "fact": {
          const existing = await storage.facts.get(input.targetId);
          if (!existing) {
            throw Object.assign(new Error(`Fact "${input.targetId}" not found.`), {
              code: "not_found",
            });
          }
          const nextSubjectId =
            input.patch.subjectId !== undefined && input.patch.subjectId.trim()
              ? input.patch.subjectId.trim()
              : existing.subjectId;
          const nextPredicate =
            input.patch.predicate !== undefined && input.patch.predicate.trim()
              ? input.patch.predicate.trim()
              : existing.predicate;
          const nextObjectValue =
            input.patch.objectValue !== undefined && input.patch.objectValue.trim()
              ? input.patch.objectValue.trim()
              : existing.objectValue;
          const nextConfidence =
            typeof input.patch.confidence === "number"
              ? Math.max(0, Math.min(1, input.patch.confidence))
              : existing.confidence;

          const updated: VaultFact = await storage.facts.upsert({
            ...existing,
            subjectId: nextSubjectId,
            predicate: nextPredicate,
            objectValue: nextObjectValue,
            confidence: nextConfidence,
            updatedAt: nowIso,
          });

          const claim = formatFactClaim(updated);
          await searchIndex.upsertDocument({
            docId: updated.id,
            kind: "fact",
            title: `${updated.predicate.replace(/_/g, " ")}: ${updated.objectValue}`,
            text: claim,
            entityIds: [updated.subjectId],
            provenanceIds: updated.evidenceIds,
            occurredAt: updated.updatedAt,
            embedding: await this.embedSafe(claim),
          });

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
          if (oldEntity && (oldEntity !== newEntity || existing.subjectId !== updated.subjectId || existing.predicate !== updated.predicate)) {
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

          this.deps.onProfileMutated?.();
          return {
            action: "edit",
            targetId: updated.id,
            authority,
            profileSyncTriggered: true,
          };
        }

        case "preference": {
          const existing = await storage.preferences.get(input.targetId);
          if (!existing) {
            throw Object.assign(new Error(`Preference "${input.targetId}" not found.`), {
              code: "not_found",
            });
          }
          const updated: VaultPreference = await storage.preferences.upsert({
            ...existing,
            category:
              input.patch.category !== undefined && input.patch.category.trim()
                ? input.patch.category.trim()
                : existing.category,
            key:
              input.patch.key !== undefined && input.patch.key.trim()
                ? input.patch.key.trim()
                : existing.key,
            value:
              input.patch.value !== undefined && input.patch.value.trim()
                ? input.patch.value.trim()
                : existing.value,
            explicit:
              typeof input.patch.explicit === "boolean"
                ? input.patch.explicit
                : true,
            confidence:
              typeof input.patch.confidence === "number"
                ? Math.max(0, Math.min(1, input.patch.confidence))
                : 1,
            updatedAt: nowIso,
          });

          const claim = formatPreferenceClaim(updated);
          await searchIndex.upsertDocument({
            docId: updated.id,
            kind: "preference",
            title: `${updated.category}: ${updated.key}`,
            text: claim,
            entityIds: ["self"],
            provenanceIds: updated.evidenceIds,
            occurredAt: updated.updatedAt,
            embedding: await this.embedSafe(claim),
          });

          await this.recordUserOverrideWatermark({
            overrideKey: updated.key,
            overrideValue: updated.value,
          });
          this.deps.onProfileMutated?.();
          return {
            action: "edit",
            targetId: updated.id,
            authority,
            profileSyncTriggered: true,
          };
        }

        case "routine": {
          const existing = await storage.routines.get(input.targetId);
          if (!existing) {
            throw Object.assign(new Error(`Routine "${input.targetId}" not found.`), {
              code: "not_found",
            });
          }
          const updated: VaultRoutine = await storage.routines.upsert({
            ...existing,
            title:
              input.patch.title !== undefined && input.patch.title.trim()
                ? input.patch.title.trim()
                : existing.title,
            cadence:
              input.patch.cadence !== undefined && input.patch.cadence.trim()
                ? input.patch.cadence.trim()
                : existing.cadence,
            active:
              typeof input.patch.active === "boolean" ? input.patch.active : existing.active,
            confidence:
              typeof input.patch.confidence === "number"
                ? Math.max(0, Math.min(1, input.patch.confidence))
                : existing.confidence,
            updatedAt: nowIso,
          });

          if (updated.active) {
            const claim = formatRoutineClaim(updated);
            await searchIndex.upsertDocument({
              docId: updated.id,
              kind: "routine",
              title: updated.title,
              text: claim,
              entityIds: ["self"],
              provenanceIds: updated.evidenceIds,
              occurredAt: updated.updatedAt,
              embedding: await this.embedSafe(claim),
            });
          } else {
            await searchIndex.deleteDocument(updated.id);
          }

          this.deps.onProfileMutated?.();
          return {
            action: "edit",
            targetId: updated.id,
            authority,
            profileSyncTriggered: true,
          };
        }

        case "episode": {
          const existing = await storage.episodes.get(input.targetId);
          if (!existing) {
            throw Object.assign(new Error(`Episode "${input.targetId}" not found.`), {
              code: "not_found",
            });
          }
          const updated: VaultEpisode = await storage.episodes.upsert({
            ...existing,
            title:
              input.patch.title !== undefined && input.patch.title.trim()
                ? input.patch.title.trim()
                : existing.title,
            summary:
              input.patch.summary !== undefined && input.patch.summary.trim()
                ? input.patch.summary.trim()
                : existing.summary,
            occurredAt:
              input.patch.occurredAt !== undefined && input.patch.occurredAt.trim()
                ? input.patch.occurredAt.trim()
                : existing.occurredAt,
            updatedAt: nowIso,
          });

          const themeSuffix =
            input.patch.themes && input.patch.themes.length > 0
              ? ` [themes: ${input.patch.themes.join(", ")}]`
              : "";
          await searchIndex.upsertDocument({
            docId: updated.id,
            kind: "episode",
            title: updated.title,
            text: `${updated.title}. ${updated.summary}${themeSuffix}`,
            entityIds: ["self", ...updated.participantIds],
            provenanceIds: updated.evidenceIds,
            occurredAt: updated.occurredAt,
            embedding: await this.embedSafe(`${updated.title} ${updated.summary}${themeSuffix}`),
          });

          this.deps.onProfileMutated?.();
          return {
            action: "edit",
            targetId: updated.id,
            authority,
            profileSyncTriggered: true,
          };
        }
      }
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

      const targetExists = await (async () => {
        switch (input.targetKind) {
          case "fact":
            return Boolean(await storage.facts.get(input.targetId));
          case "preference":
            return Boolean(await storage.preferences.get(input.targetId));
          case "routine":
            return Boolean(await storage.routines.get(input.targetId));
          case "relationship":
            return Boolean(await storage.relationships.get(input.targetId));
          case "episode":
            return Boolean(await storage.episodes.get(input.targetId));
        }
      })();
      if (!targetExists && !input.claimText?.trim()) {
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
      });

      for (const key of res.suppressedPreferenceKeys) {
        await this.recordUserOverrideWatermark({ suppressedKey: key });
      }
      this.deps.onProfileMutated?.();

      return {
        action: input.action,
        targetId: input.targetId,
        authority,
        tombstoneId: res.tombstone.id,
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
