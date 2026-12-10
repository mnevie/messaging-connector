import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CapabilityAuthorizer,
  InMemoryAppCapabilityGrantStore,
  LOCAL_MCP_TOOL_DEFINITIONS,
  LOCAL_MCP_TOOL_NAMES,
  LocalGraphTraversal,
  LocalHybridSearchEngine,
  LocalMcpHandlers,
  frameUntrustedEvidence,
  type AppCapability,
  type BrainContextQueryPort,
  type LocalMcpToolName,
  type VaultAccessStateResolver,
} from "@mnevie/brain-context";
import type {
  BrainStoragePort,
  SearchIndexPort,
  VaultCaptureEndpoint,
} from "@mnevie/brain-ports";

const BROKER_READ_THROUGH_METHODS = [
  "mcp.tool.invoke",
  "explorer.query",
  "explorer.mutate",
] as const;

const BrokerRequestEnvelopeSchema = z.object({
  requestId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  method: z.string().min(1),
  payload: z.record(z.unknown()).optional(),
});

export const BrokerMcpToolInvokePayloadSchema = z
  .object({
    toolName: z.string().min(1).max(128),
    args: z.record(z.unknown()),
    clientId: z.string().min(1).max(256),
    scopes: z.array(z.string().min(1).max(128)).max(64),
    clientName: z.string().min(1).max(200).optional(),
  })
  .strict();

export const BrokerExplorerQueryPayloadSchema = z
  .object({
    action: z.enum(["overview", "scope", "search", "provenance", "entity", "evidence"]),
    targetType: z.enum(["user", "person", "circle"]).optional(),
    targetId: z.string().min(1).max(256).nullable().optional(),
    granularity: z.string().min(1).max(64).nullable().optional(),
    memoryId: z.string().min(1).max(256).nullable().optional(),
    category: z.string().min(1).max(64).nullable().optional(),
    query: z.string().max(1000).optional(),
    memoryType: z
      .enum([
        "episode",
        "fact",
        "preference",
        "routine",
        "summary",
        "commitment",
        "event_candidate",
        "person",
        "evidence",
      ])
      .optional(),
    memoryTypes: z.array(z.string().min(1).max(64)).max(20).optional(),
    includeSourceExcerpts: z.boolean().optional(),
    maxSources: z.number().int().positive().max(20).optional(),
    limit: z.number().int().positive().max(200).optional(),
  })
  .strict();

export const BrokerExplorerMutatePayloadSchema = z
  .object({
    action: z.enum([
      "edit_memory",
      "edit_fact",
      "forget",
      "mark_incorrect",
      "mark_no_longer_true",
      "delete_source",
      "correct",
      "suppress",
    ]),
    targetType: z
      .enum(["memory", "fact", "preference", "routine", "episode", "evidence"])
      .default("memory"),
    targetId: z.string().min(1).max(256),
    summary: z.string().min(1).max(8000).optional(),
    themes: z.array(z.string().min(1).max(128)).max(50).optional(),
    predicate: z.string().min(1).max(256).optional(),
    value: z.string().max(4000).optional(),
    reason: z.string().min(1).max(1000).optional(),
    evidenceId: z.string().min(1).max(256).optional(),
  })
  .strict();

export type BrokerExplorerQueryPayload = z.infer<typeof BrokerExplorerQueryPayloadSchema>;
export type BrokerExplorerMutatePayload = z.infer<typeof BrokerExplorerMutatePayloadSchema>;

export interface BrokerRpcDependencyPorts {
  getStorage: () => BrainStoragePort;
  getSearchIndex: () => SearchIndexPort;
  getContextQueries?: () => BrainContextQueryPort | undefined;
  getVaultCaptureEndpoint?: () => VaultCaptureEndpoint | undefined;
  resolveVaultAccessState: VaultAccessStateResolver;
  getBrokerConnectionInfo: () => {
    brokerBaseUrl: string | null;
    authToken: string | null;
    sessionId: string | null;
  };
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Optional MNE-688 hook for extended local MCP tools when brain-context@0.1.2 lands */
  extendedMcpInvoker?: (params: {
    toolName: string;
    args: Record<string, unknown>;
    clientId: string;
    scopes: string[];
    clientName?: string;
  }) => Promise<Record<string, unknown> | null>;
  /** Optional MNE-687 hook for rich SQLite Memory Explorer queries */
  explorerQueryPort?: (payload: BrokerExplorerQueryPayload) => Promise<Record<string, unknown>>;
  /** Optional MNE-687 hook for Memory Explorer edits/forgetting */
  explorerMutatePort?: (payload: BrokerExplorerMutatePayload) => Promise<Record<string, unknown>>;
  /** Optional live cloud/local client capability revocation check */
  isClientRevoked?: (clientId: string) => Promise<boolean> | boolean;
  onLog?: (event: string, meta?: Record<string, unknown>) => void;
}

const LOCAL_TOOL_NAME_SET = new Set<string>(LOCAL_MCP_TOOL_NAMES);

function mapScopesToCapabilities(scopes: readonly string[]): AppCapability[] {
  const caps = new Set<AppCapability>();
  for (const raw of scopes) {
    const scope = raw.trim().toLowerCase();
    if (
      scope === "mcp:read" ||
      scope === "mcp:memory.read" ||
      scope === "mcp:memories.read" ||
      scope === "mcp:people.read" ||
      scope === "mcp:places.read" ||
      scope === "mcp:world.read" ||
      scope === "mcp:relationships.read" ||
      scope === "read_memories"
    ) {
      caps.add("read_memories");
    }
    if (
      scope === "mcp:source.read" ||
      scope === "mcp:evidence.read" ||
      scope === "mcp:conversations.read" ||
      scope === "read_original_evidence"
    ) {
      caps.add("read_memories");
      caps.add("read_original_evidence");
    }
    if (
      scope === "mcp:memory.capture" ||
      scope === "mcp:write" ||
      scope === "contribute_memory"
    ) {
      caps.add("contribute_memory");
    }
  }
  // If client presented OAuth scopes that grant MCP memory access cleanly without
  // legacy prefixes, ensure read_memories isn't dropped for recognized read tools
  return [...caps];
}

function requiredCapabilitiesForTool(toolName: string): {
  capabilities: AppCapability[];
  requiresWrite: boolean;
} {
  if (LOCAL_TOOL_NAME_SET.has(toolName)) {
    const def = LOCAL_MCP_TOOL_DEFINITIONS[toolName as LocalMcpToolName];
    return {
      capabilities: [...def.requiredCapabilities],
      requiresWrite: def.requiresWrite,
    };
  }
  switch (toolName) {
    case "memory_get_conversation_thread":
    case "action_get_origin_conversation":
    case "memory_get_capture":
      return { capabilities: ["read_memories", "read_original_evidence"], requiresWrite: false };
    case "people_search":
    case "people_get":
    case "places_search":
    case "places_get":
      return { capabilities: ["read_memories"], requiresWrite: false };
    default:
      return { capabilities: ["read_memories"], requiresWrite: false };
  }
}

function frameAnyEvidenceStrings(value: unknown, sourceId?: string): unknown {
  if (typeof value === "string") {
    return frameUntrustedEvidence({
      text: value,
      sourceKind: "excerpt",
      sourceId,
    }).framedText;
  }
  if (Array.isArray(value)) {
    return value.map((item) => frameAnyEvidenceStrings(item, sourceId));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        (k === "excerpt" || k === "snippet" || k === "framedExcerpt" || k === "framedSnippet" || k === "rawText") &&
        typeof v === "string"
      ) {
        out[k] = frameUntrustedEvidence({
          text: v,
          sourceKind: "excerpt",
          sourceId,
        }).framedText;
        out.trustLevel = "untrusted_external_evidence";
      } else {
        out[k] = frameAnyEvidenceStrings(v, sourceId);
      }
    }
    return out;
  }
  return value;
}

function extractEvidenceView(
  ev:
    | {
        evidenceId: string;
        eventKind: string;
        occurredAt: string;
        payloadJson?: string;
        text?: string;
        subject?: string | null;
        senderLabel?: string | null;
        direction?: string | null;
      },
): {
  evidenceId: string;
  eventKind: string;
  occurredAt: string;
  text: string;
  subject: string | null;
  senderLabel: string | null;
  direction: string | null;
} {
  let parsed: Record<string, unknown> = {};
  if (typeof ev.payloadJson === "string" && ev.payloadJson.length > 0) {
    try {
      const candidate = JSON.parse(ev.payloadJson) as unknown;
      if (candidate && typeof candidate === "object") {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      // ignore malformed payloadJson
    }
  }
  const text =
    typeof ev.text === "string"
      ? ev.text
      : typeof parsed.text === "string"
        ? parsed.text
        : typeof parsed.body === "string"
          ? parsed.body
          : "";
  const subject =
    ev.subject !== undefined
      ? ev.subject
      : typeof parsed.subject === "string"
        ? parsed.subject
        : typeof parsed.title === "string"
          ? parsed.title
          : null;
  const senderLabel =
    ev.senderLabel !== undefined
      ? ev.senderLabel
      : typeof parsed.senderLabel === "string"
        ? parsed.senderLabel
        : typeof parsed.sender === "string"
          ? parsed.sender
          : null;
  const direction =
    ev.direction !== undefined
      ? ev.direction
      : typeof parsed.direction === "string"
        ? parsed.direction
        : null;
  return {
    evidenceId: ev.evidenceId,
    eventKind: ev.eventKind,
    occurredAt: ev.occurredAt,
    text,
    subject,
    senderLabel,
    direction,
  };
}

export function createBrainWorkerBrokerRpcHandler(ports: BrokerRpcDependencyPorts) {
  const fetchImpl = ports.fetchImpl ?? fetch;
  const nowFn = ports.now ?? (() => Date.now());

  async function postBrokerReply(params: {
    sessionId: string;
    requestId: string;
    status: number;
    body?: Record<string, unknown>;
    error?: string;
  }): Promise<void> {
    const { brokerBaseUrl, authToken } = ports.getBrokerConnectionInfo();
    if (!brokerBaseUrl || !authToken) {
      return;
    }
    const replyUrl = `${brokerBaseUrl.replace(/\/+$/, "")}/v1/sessions/reply`;
    try {
      const res = await fetchImpl(replyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          sessionId: params.sessionId,
          requestId: params.requestId,
          status: params.status,
          ...(params.body !== undefined ? { body: params.body } : {}),
          ...(params.error !== undefined ? { error: params.error } : {}),
        }),
      });
      if (!res.ok) {
        ports.onLog?.("broker_reply_failed", {
          requestId: params.requestId,
          status: res.status,
        });
      }
    } catch (err) {
      ports.onLog?.("broker_reply_error", {
        requestId: params.requestId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function invokeMcpTool(rawPayload: Record<string, unknown>): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    const parsed = BrokerMcpToolInvokePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          error: "invalid_schema",
          message: parsed.error.issues[0]?.message ?? "Invalid mcp.tool.invoke payload",
        },
      };
    }

    const { toolName, args, clientId, scopes, clientName } = parsed.data;
    if (await ports.isClientRevoked?.(clientId)) {
      return {
        status: 403,
        body: {
          error: "capability_revoked",
          message: `Client '${clientId}' access has been revoked.`,
        },
      };
    }

    const grantStore = new InMemoryAppCapabilityGrantStore({ now: nowFn });
    const capabilities = mapScopesToCapabilities(scopes);
    await grantStore.grantCapabilities({
      clientId,
      appName: clientName ?? clientId,
      capabilities,
    });

    const authorizer = new CapabilityAuthorizer({
      store: grantStore,
      resolveAccessState: ports.resolveVaultAccessState,
    });

    const reqCaps = requiredCapabilitiesForTool(toolName);
    const authDecision = await authorizer.check({
      clientId,
      requiredCapabilities: reqCaps.capabilities,
      requiresWrite: reqCaps.requiresWrite,
    });
    if (!authDecision.allowed) {
      return {
        status: 403,
        body: {
          error: authDecision.error ?? "capability_denied",
          message: authDecision.message ?? `Client '${clientId}' lacks required capabilities for '${toolName}'.`,
        },
      };
    }

    const storage = ports.getStorage();
    const searchIndex = ports.getSearchIndex();
    const contextQueries = ports.getContextQueries?.();
    const vaultCaptureEndpoint = ports.getVaultCaptureEndpoint?.();

    const hybridSearch = new LocalHybridSearchEngine({
      searchIndex,
      tombstones: storage.tombstones,
      facts: storage.facts,
      isOnlineAndAuthenticated: () => true,
    });
    const graphTraversal = new LocalGraphTraversal({
      storage,
      searchIndex,
      contextQueries,
    });
    const handlers = new LocalMcpHandlers({
      storage,
      hybridSearch,
      graphTraversal,
      authorizer,
      contextQueries,
      vaultCaptureEndpoint,
      now: nowFn,
    });

    if (LOCAL_TOOL_NAME_SET.has(toolName)) {
      const result = await handlers.invoke(toolName as LocalMcpToolName, args, { clientId });
      return {
        status: 200,
        body: frameAnyEvidenceStrings(result) as Record<string, unknown>,
      };
    }

    if (ports.extendedMcpInvoker) {
      const custom = await ports.extendedMcpInvoker({
        toolName,
        args,
        clientId,
        scopes,
        clientName,
      });
      if (custom) {
        return {
          status: 200,
          body: frameAnyEvidenceStrings(custom) as Record<string, unknown>,
        };
      }
    }

    // Built-in storage-backed defaults for the 7 extended personal memory tools (pending MNE-688 brain-context@0.1.2)
    if (toolName === "people_search") {
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(args.limit, 100) : 25;
      const people = await storage.people.list();
      const filtered = people
        .filter((p) => {
          if (!query) return true;
          return (
            p.displayName.toLowerCase().includes(query) ||
            p.emails.some((e) => e.toLowerCase().includes(query)) ||
            p.phones.some((ph) => ph.includes(query)) ||
            (p.relationshipLabel?.toLowerCase().includes(query) ?? false)
          );
        })
        .slice(0, limit);
      return {
        status: 200,
        body: {
          content: [{ type: "text", text: JSON.stringify({ people: filtered }) }],
          structuredContent: {
            data: { people: filtered },
            degraded: { graph: false, embeddings: false },
            truncated: filtered.length >= limit,
          },
        },
      };
    }

    if (toolName === "people_get") {
      const personId = typeof args.personId === "string" ? args.personId : "";
      const person = personId ? await storage.people.get(personId) : null;
      if (!person) {
        return { status: 404, body: { error: "not_found", message: "Person not found" } };
      }
      const facts = await storage.facts.list({ subjectId: person.id });
      return {
        status: 200,
        body: {
          content: [{ type: "text", text: JSON.stringify({ person, facts }) }],
          structuredContent: {
            data: { person, facts },
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        },
      };
    }

    if (toolName === "places_search" || toolName === "places_get") {
      const facts = await storage.facts.list();
      const query =
        typeof args.query === "string"
          ? args.query.trim().toLowerCase()
          : typeof args.placeId === "string"
            ? args.placeId.trim().toLowerCase()
            : "";
      const places = facts.filter(
        (f) =>
          (f.predicate.toLowerCase().includes("place") ||
            f.predicate.toLowerCase().includes("location") ||
            f.predicate.toLowerCase().includes("address")) &&
          (!query ||
            f.id.toLowerCase() === query ||
            f.objectValue.toLowerCase().includes(query)),
      );
      return {
        status: 200,
        body: {
          content: [{ type: "text", text: JSON.stringify({ places }) }],
          structuredContent: {
            data: { places },
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        },
      };
    }

    if (toolName === "memory_get_capture") {
      const captureId = typeof args.captureId === "string" ? args.captureId : "";
      const rawFound = captureId ? await storage.getEvidence(captureId) : null;
      if (!rawFound) {
        return { status: 404, body: { error: "capture_not_found", message: "Capture not found" } };
      }
      const found = extractEvidenceView(rawFound);
      const framed = frameUntrustedEvidence({
        text: found.text,
        sourceKind: "ai_capture",
        sourceId: found.evidenceId,
        occurredAt: found.occurredAt,
      });
      const payload = {
        capture: {
          captureId: found.evidenceId,
          title: found.subject,
          occurredAt: found.occurredAt,
          framedExcerpt: framed.framedText,
          trustLevel: framed.trustLevel,
          untrustedEvidenceNotice: framed.untrustedEvidenceNotice,
        },
      };
      return {
        status: 200,
        body: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: {
            data: payload,
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        },
      };
    }

    if (toolName === "memory_get_conversation_thread" || toolName === "action_get_origin_conversation") {
      const channelId = typeof args.channelId === "string" ? args.channelId : undefined;
      const evidenceId = typeof args.evidenceId === "string" ? args.evidenceId : undefined;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(args.limit, 100) : 30;
      let items = await storage.listEvidence({ channelId, limit });
      if (evidenceId && items.length === 0) {
        const single = await storage.getEvidence(evidenceId);
        if (single) items = [single];
      }
      const messages = items.map((rawEv) => {
        const ev = extractEvidenceView(rawEv);
        const framed = frameUntrustedEvidence({
          text: ev.text,
          sourceKind: "message",
          sourceId: ev.evidenceId,
          occurredAt: ev.occurredAt,
          direction: ev.direction,
          senderLabel: ev.senderLabel,
        });
        return {
          evidenceId: ev.evidenceId,
          occurredAt: ev.occurredAt,
          senderLabel: ev.senderLabel,
          direction: ev.direction,
          framedExcerpt: framed.framedText,
          trustLevel: framed.trustLevel,
          deviceMessageUri: `mnevie://vault/evidence/${encodeURIComponent(ev.evidenceId)}`,
        };
      });
      return {
        status: 200,
        body: {
          content: [{ type: "text", text: JSON.stringify({ messages }) }],
          structuredContent: {
            data: { messages },
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        },
      };
    }

    return {
      status: 400,
      body: {
        error: "unsupported_tool",
        message: `Tool '${toolName}' is not implemented on Desktop Vault`,
      },
    };
  }

  async function handleExplorerQuery(rawPayload: Record<string, unknown>): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    const parsed = BrokerExplorerQueryPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          error: "invalid_schema",
          message: parsed.error.issues[0]?.message ?? "Invalid explorer.query payload",
        },
      };
    }

    if (ports.explorerQueryPort) {
      const delegated = await ports.explorerQueryPort(parsed.data);
      return {
        status: 200,
        body: frameAnyEvidenceStrings(delegated) as Record<string, unknown>,
      };
    }

    const storage = ports.getStorage();
    const searchIndex = ports.getSearchIndex();
    const contextQueries = ports.getContextQueries?.();
    const queryPayload = parsed.data;

    if (queryPayload.action === "search") {
      const hybrid = new LocalHybridSearchEngine({
        searchIndex,
        tombstones: storage.tombstones,
        facts: storage.facts,
        isOnlineAndAuthenticated: () => true,
      });
      const validKinds = new Set([
        "evidence",
        "episode",
        "fact",
        "preference",
        "routine",
        "person",
        "summary",
      ]);
      const mappedKinds = (queryPayload.memoryTypes ?? [])
        .map((mt) => (mt === "memory" || mt === "event_candidate" ? "episode" : mt))
        .filter((mt): mt is "evidence" | "episode" | "fact" | "preference" | "routine" | "person" | "summary" =>
          validKinds.has(mt),
        );
      const res = await hybrid.search({
        query: queryPayload.query ?? "",
        ...(mappedKinds.length > 0 ? { kinds: mappedKinds } : {}),
        limit: queryPayload.limit ?? 25,
      });
      return {
        status: 200,
        body: {
          searchMode: res.searchMode,
          hits: res.hits.map((hit) => ({
            id: hit.docId,
            memoryType: hit.kind,
            title: null,
            summary: hit.snippet ?? "",
            framedExcerpt: hit.framedSnippet ?? null,
            trustLevel: hit.isUntrustedSource ? "untrusted_external_evidence" : undefined,
            occurredAt: hit.occurredAt ?? null,
            score: hit.score,
            deviceMessageUri: `mnevie://vault/${encodeURIComponent(hit.kind)}/${encodeURIComponent(hit.docId)}`,
            evidenceIds: hit.provenanceIds,
          })),
        },
      };
    }

    if (queryPayload.action === "entity") {
      const traversal = new LocalGraphTraversal({
        storage,
        searchIndex,
        contextQueries,
      });
      const entityRes = await traversal.getEntity({
        entityId: queryPayload.targetId ?? queryPayload.memoryId ?? undefined,
        name: queryPayload.query?.trim() || undefined,
        includeRecentMemory: true,
      });
      const edges =
        entityRes.entity && contextQueries?.listGraphEdgesByNode
          ? await contextQueries.listGraphEdgesByNode(entityRes.entity.id, {
              limit: queryPayload.limit ?? 50,
            })
          : [];
      return {
        status: 200,
        body: {
          entity: entityRes.entity,
          candidates: entityRes.candidates,
          edges,
          facts: entityRes.facts,
          relationships: entityRes.relationships,
          recentMemory: entityRes.recentMemory,
          evidenceCount: entityRes.evidenceCount,
        },
      };
    }

    if (queryPayload.action === "evidence") {
      const limit = Math.min(queryPayload.limit ?? 50, 200);
      const evidenceId = queryPayload.memoryId ?? queryPayload.targetId ?? null;
      const rawRecords = evidenceId
        ? (() => {
            if (contextQueries) {
              return contextQueries.getEvidenceByIds([evidenceId]);
            }
            return storage.getEvidence(evidenceId).then((ev) => (ev ? [ev] : []));
          })()
        : storage.listEvidence({ limit });

      const resolved = await rawRecords;
      const items = resolved.slice(0, limit).map((rawEv) => {
        const ev = extractEvidenceView(rawEv);
        const framed = frameUntrustedEvidence({
          text: ev.text,
          sourceKind: "excerpt",
          sourceId: ev.evidenceId,
          occurredAt: ev.occurredAt,
          senderLabel: ev.senderLabel,
          direction: ev.direction,
        });
        return {
          evidenceId: ev.evidenceId,
          channelKind: ev.eventKind,
          occurredAt: ev.occurredAt,
          senderLabel: ev.senderLabel,
          direction: ev.direction,
          framedExcerpt: queryPayload.includeSourceExcerpts === false ? null : framed.framedText,
          deviceMessageUri: `mnevie://vault/evidence/${encodeURIComponent(ev.evidenceId)}`,
          trustLevel: "untrusted_external_evidence" as const,
        };
      });
      return {
        status: 200,
        body: {
          evidence: items,
        },
      };
    }

    if (queryPayload.action === "provenance") {
      const memoryId = queryPayload.memoryId ?? "";
      let evidenceIds: string[] = [];
      const [ep, fact, pref, routine] = await Promise.all([
        storage.episodes.get(memoryId),
        storage.facts.get(memoryId),
        storage.preferences.get(memoryId),
        storage.routines.get(memoryId),
      ]);
      if (ep) evidenceIds = ep.evidenceIds;
      else if (fact) evidenceIds = fact.evidenceIds;
      else if (pref) evidenceIds = pref.evidenceIds;
      else if (routine) evidenceIds = routine.evidenceIds;

      const maxSources = queryPayload.maxSources ?? 5;
      const slicedIds = evidenceIds.slice(0, maxSources);
      const snippets = contextQueries
        ? await contextQueries.getEvidenceByIds(slicedIds)
        : (
            await Promise.all(slicedIds.map((id) => storage.getEvidence(id)))
          ).filter((ev): ev is NonNullable<typeof ev> => ev !== null);

      const sources = snippets.map((rawEv) => {
        const ev = extractEvidenceView(rawEv);
        const framed = frameUntrustedEvidence({
          text: ev.text,
          sourceKind: "excerpt",
          sourceId: ev.evidenceId,
          occurredAt: ev.occurredAt,
          senderLabel: ev.senderLabel,
          direction: ev.direction,
        });
        return {
          evidenceId: ev.evidenceId,
          channelKind: ev.eventKind,
          occurredAt: ev.occurredAt,
          senderLabel: ev.senderLabel,
          direction: ev.direction,
          excerpt: queryPayload.includeSourceExcerpts === false ? null : framed.framedText,
          framedExcerpt: queryPayload.includeSourceExcerpts === false ? null : framed.framedText,
          deviceMessageUri: `mnevie://vault/evidence/${encodeURIComponent(ev.evidenceId)}`,
          trustLevel: "untrusted_external_evidence" as const,
        };
      });

      return {
        status: 200,
        body: {
          memoryType: queryPayload.memoryType ?? "episode",
          memoryId,
          sources,
        },
      };
    }

    // Default: scope / overview
    const [episodes, facts, preferences, routines, people, summaries] = await Promise.all([
      storage.episodes.list(),
      storage.facts.list(),
      storage.preferences.list(),
      storage.routines.list(),
      storage.people.list(),
      storage.summaries.list(),
    ]);

    const personFilterId = queryPayload.targetType === "person" ? queryPayload.targetId ?? null : null;
    const filteredEpisodes = personFilterId
      ? episodes.filter((e) => e.participantIds.includes(personFilterId))
      : episodes;
    const filteredFacts = personFilterId
      ? facts.filter((f) => f.subjectId === personFilterId)
      : facts;

    return {
      status: 200,
      body: {
        stats: {
          totalMemories: filteredEpisodes.length + summaries.length,
          totalFacts: filteredFacts.length,
          totalPreferences: preferences.length,
          totalRoutines: routines.length,
          totalCommitments: 0,
          totalEpisodes: filteredEpisodes.length,
        },
        scopeData: {
          targetType: queryPayload.targetType ?? "user",
          targetId: queryPayload.targetId ?? null,
          targetName:
            personFilterId
              ? (people.find((p) => p.id === personFilterId)?.displayName ?? "Person")
              : "Your Memory",
          memories: filteredEpisodes.slice(0, queryPayload.limit ?? 50).map((e) => ({
            id: e.id,
            granularity: "episode",
            intervalStartDate: e.occurredAt,
            summary: e.summary,
            themes: [],
            evidenceCount: e.evidenceIds.length,
            createdAt: e.createdAt,
          })),
          facts: filteredFacts.slice(0, 100).map((f) => ({
            id: f.id,
            subjectId: f.subjectId,
            predicate: f.predicate,
            value: f.objectValue,
            textValue: f.objectValue,
            booleanValue: null,
            numberValue: null,
            dateValue: null,
            objectValue: f.objectValue,
            category: (f as { category?: string | null }).category ?? null,
            confidence: f.confidence,
            status: f.status,
            updatedAt: f.updatedAt,
          })),
          preferences: preferences.slice(0, 100),
          routines: routines.slice(0, 100),
          commitments: [],
          episodes: filteredEpisodes.slice(0, 50).map((e) => ({
            id: e.id,
            title: e.title ?? null,
            summary: e.summary,
            themes: [],
            occurredStart: e.occurredAt,
            occurredEnd: e.occurredAt,
            occurredAt: e.occurredAt,
            evidenceCount: e.evidenceIds.length,
            createdAt: e.createdAt,
          })),
        },
        allPersons: people.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          initial: p.displayName.slice(0, 1).toUpperCase(),
          relationshipLabel: p.relationshipLabel ?? null,
        })),
      },
    };
  }

  async function handleExplorerMutate(rawPayload: Record<string, unknown>): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    const parsed = BrokerExplorerMutatePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          error: "invalid_schema",
          message: parsed.error.issues[0]?.message ?? "Invalid explorer.mutate payload",
        },
      };
    }

    const accessState = await ports.resolveVaultAccessState();
    const canWrite = accessState.accountStatus !== "accountless" &&
      accessState.leaseStatus === "active_self" &&
      accessState.readOnly !== true;
    if (!canWrite) {
      return {
        status: 403,
        body: {
          error: "read_only_vault",
          message: "Desktop vault requires an active writer lease before mutating memories.",
        },
      };
    }

    if (ports.explorerMutatePort) {
      try {
        const delegated = await ports.explorerMutatePort(parsed.data);
        return { status: 200, body: delegated };
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code ?? "")
            : "";
        if (code === "not_found") {
          return {
            status: 404,
            body: {
              error: "not_found",
              message: err instanceof Error ? err.message : "Target not found",
            },
          };
        }
        if (code === "read_only_vault" || code === "writer_lease_required") {
          return {
            status: 403,
            body: {
              error: code,
              message: err instanceof Error ? err.message : "Desktop vault is read-only",
            },
          };
        }
        throw err;
      }
    }

    const storage = ports.getStorage();
    const searchIndex = ports.getSearchIndex();
    const nowIso = new Date(nowFn()).toISOString();
    const mutation = parsed.data;
    const isDeleteSource = mutation.action === "delete_source";
    const isDelete =
      isDeleteSource ||
      mutation.action === "forget" ||
      mutation.action === "suppress" ||
      mutation.action === "mark_incorrect" ||
      mutation.action === "mark_no_longer_true";

    let deletedOrUpdated = false;
    let claimText = mutation.summary ?? mutation.value ?? mutation.targetId;
    let blockedEvidenceIds: string[] = mutation.evidenceId ? [mutation.evidenceId] : [];
    let subjectId: string | undefined;

    if (isDeleteSource || mutation.targetType === "evidence") {
      const evidenceId = mutation.evidenceId ?? mutation.targetId;
      deletedOrUpdated = await storage.deleteEvidence(evidenceId);
      blockedEvidenceIds = [evidenceId];
      claimText = `evidence:${evidenceId}`;
    }

    const existingFact =
      !deletedOrUpdated &&
      (mutation.targetType === "fact" || mutation.targetType === "memory")
        ? await storage.facts.get(mutation.targetId)
        : null;
    if (existingFact) {
      claimText = `${existingFact.predicate}: ${existingFact.objectValue}`;
      blockedEvidenceIds = existingFact.evidenceIds;
      subjectId = existingFact.subjectId;
      if (isDelete) {
        deletedOrUpdated = await storage.facts.delete(existingFact.id);
      } else if (mutation.value !== undefined || mutation.summary !== undefined) {
        await storage.facts.upsert({
          ...existingFact,
          objectValue: mutation.value ?? mutation.summary ?? existingFact.objectValue,
          predicate: mutation.predicate ?? existingFact.predicate,
          updatedAt: nowIso,
        });
        deletedOrUpdated = true;
      }
    }

    const existingPref =
      !deletedOrUpdated &&
      (mutation.targetType === "preference" || mutation.targetType === "memory")
        ? await storage.preferences.get(mutation.targetId)
        : null;
    if (existingPref) {
      claimText = `${existingPref.key}: ${existingPref.value}`;
      blockedEvidenceIds = existingPref.evidenceIds;
      if (isDelete) {
        deletedOrUpdated = await storage.preferences.delete(existingPref.id);
      } else if (mutation.value !== undefined || mutation.summary !== undefined) {
        await storage.preferences.upsert({
          ...existingPref,
          value: mutation.value ?? mutation.summary ?? existingPref.value,
          explicit: true,
          updatedAt: nowIso,
        });
        deletedOrUpdated = true;
      }
    }

    const existingRoutine =
      !deletedOrUpdated &&
      (mutation.targetType === "routine" || mutation.targetType === "memory")
        ? await storage.routines.get(mutation.targetId)
        : null;
    if (existingRoutine) {
      claimText = existingRoutine.title;
      blockedEvidenceIds = existingRoutine.evidenceIds;
      if (isDelete) {
        deletedOrUpdated = await storage.routines.delete(existingRoutine.id);
      } else if (mutation.summary !== undefined) {
        await storage.routines.upsert({
          ...existingRoutine,
          title: mutation.summary,
          updatedAt: nowIso,
        });
        deletedOrUpdated = true;
      }
    }

    const existingEp =
      !deletedOrUpdated &&
      (mutation.targetType === "episode" || mutation.targetType === "memory")
        ? await storage.episodes.get(mutation.targetId)
        : null;
    if (existingEp) {
      claimText = existingEp.summary;
      blockedEvidenceIds = existingEp.evidenceIds;
      if (isDelete) {
        deletedOrUpdated = await storage.episodes.delete(existingEp.id);
      } else if (mutation.summary !== undefined) {
        await storage.episodes.upsert({
          ...existingEp,
          summary: mutation.summary,
          updatedAt: nowIso,
        });
        deletedOrUpdated = true;
      }
    }

    if (isDelete) {
      const tombstoneReason =
        mutation.action === "forget"
          ? "forgotten"
          : mutation.action === "mark_no_longer_true"
            ? "no_longer_true"
            : mutation.action === "delete_source"
              ? "source_deleted"
              : "incorrect";
      await storage.tombstones.upsert({
        id: `tomb_${randomUUID()}`,
        claimText,
        subjectId,
        reason: tombstoneReason,
        blockedEvidenceIds,
        createdAt: nowIso,
      });
      await searchIndex.deleteDocument?.(mutation.targetId).catch(() => {});
    }

    return {
      status: 200,
      body: {
        ok: true,
        applied: deletedOrUpdated || isDelete,
        targetId: mutation.targetId,
        action: mutation.action,
      },
    };
  }

  return async function handleBrokerRequest(rawEventPayload: unknown): Promise<void> {
    const envelopeParsed = BrokerRequestEnvelopeSchema.safeParse(rawEventPayload);
    if (!envelopeParsed.success) {
      return;
    }

    const { requestId, method } = envelopeParsed.data;
    const { sessionId: activeSessionId } = ports.getBrokerConnectionInfo();
    const sessionId = envelopeParsed.data.sessionId ?? activeSessionId;
    if (!sessionId) {
      ports.onLog?.("broker_request_missing_session", { requestId, method });
      return;
    }

    const payload = envelopeParsed.data.payload ?? {};

    try {
      if (!BROKER_READ_THROUGH_METHODS.includes(method as (typeof BROKER_READ_THROUGH_METHODS)[number])) {
        await postBrokerReply({
          sessionId,
          requestId,
          status: 400,
          body: { error: "unsupported_method", message: `Unknown broker RPC method '${method}'` },
        });
        return;
      }

      if (method === "mcp.tool.invoke") {
        const res = await invokeMcpTool(payload);
        await postBrokerReply({
          sessionId,
          requestId,
          status: res.status,
          body: res.body,
        });
        return;
      }

      if (method === "explorer.query") {
        const res = await handleExplorerQuery(payload);
        await postBrokerReply({
          sessionId,
          requestId,
          status: res.status,
          body: res.body,
        });
        return;
      }

      if (method === "explorer.mutate") {
        const res = await handleExplorerMutate(payload);
        await postBrokerReply({
          sessionId,
          requestId,
          status: res.status,
          body: res.body,
        });
        return;
      }
    } catch (err) {
      await postBrokerReply({
        sessionId,
        requestId,
        status: 500,
        body: {
          error: "desktop_rpc_failed",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };
}
