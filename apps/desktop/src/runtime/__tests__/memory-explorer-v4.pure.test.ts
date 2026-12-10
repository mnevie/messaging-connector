import { describe, expect, it, vi } from "vitest";
import { LOCAL_MCP_TOOL_NAMES, InMemoryBrainContextQueryAdapter } from "@mnevie/brain-context";
import {
  StubEmbeddingPort,
  StubInferencePort,
  createInMemoryBrainPortsBundle,
} from "@mnevie/brain-ports/stubs";
import {
  BrainWorkerMemoryExplorerService,
  evaluateVaultWriteAuthority,
  runCompactionSchedulerTick,
  type CompactionCheckpointRecord,
  type KnowledgeEntryRecord,
  type MemoryOrganizerLinkRecord,
  type MemoryRevisionRecord,
  type V4BrainStoragePortExtension,
} from "../brain-worker-memory-explorer.js";
import { createBrainWorkerBrokerRpcHandler } from "../brain-worker-broker-rpc.js";
import type { MemoryExplorerWriteAuthority } from "../../ui/ipc-types.js";

function createV4InMemoryStorageWrapper(
  base: ReturnType<typeof createInMemoryBrainPortsBundle>["storage"],
) {
  const knowledgeMap = new Map<string, KnowledgeEntryRecord>();
  const linkMap = new Map<string, MemoryOrganizerLinkRecord>();
  const revisionList: MemoryRevisionRecord[] = [];
  const checkpointMap = new Map<string, CompactionCheckpointRecord>();

  const v4Ext: V4BrainStoragePortExtension = {
    knowledgeEntries: {
      upsert: async (rec) => {
        knowledgeMap.set(rec.id, structuredClone(rec));
        return structuredClone(rec);
      },
      get: async (id) => structuredClone(knowledgeMap.get(id) ?? null),
      list: async (filter) => {
        let items = Array.from(knowledgeMap.values());
        if (filter?.kind) items = items.filter((i) => i.kind === filter.kind);
        if (filter?.status) items = items.filter((i) => i.status === filter.status);
        if (filter?.decisionId) items = items.filter((i) => i.decisionId === filter.decisionId);
        if (!filter?.includeSuperseded) {
          items = items.filter((i) => i.status !== "superseded");
        }
        return items.slice(0, filter?.limit ?? 500).map((i) => structuredClone(i));
      },
      delete: async (id) => knowledgeMap.delete(id),
    },
    memoryOrganizerLinks: {
      upsert: async (rec) => {
        for (const existing of linkMap.values()) {
          if (
            existing.memoryKind === rec.memoryKind &&
            existing.memoryId === rec.memoryId &&
            existing.organizerItemType === rec.organizerItemType &&
            existing.organizerItemId === rec.organizerItemId &&
            existing.linkId !== rec.linkId
          ) {
            const merged = { ...rec, linkId: existing.linkId, createdAt: existing.createdAt };
            linkMap.set(merged.linkId, structuredClone(merged));
            return structuredClone(merged);
          }
        }
        linkMap.set(rec.linkId, structuredClone(rec));
        return structuredClone(rec);
      },
      get: async (linkId) => structuredClone(linkMap.get(linkId) ?? null),
      list: async (filter) => {
        let items = Array.from(linkMap.values());
        if (filter?.memoryKind) items = items.filter((l) => l.memoryKind === filter.memoryKind);
        if (filter?.memoryId) items = items.filter((l) => l.memoryId === filter.memoryId);
        if (filter?.organizerItemType) {
          items = items.filter((l) => l.organizerItemType === filter.organizerItemType);
        }
        if (filter?.organizerItemId) {
          items = items.filter((l) => l.organizerItemId === filter.organizerItemId);
        }
        return items.slice(0, filter?.limit ?? 500).map((i) => structuredClone(i));
      },
      delete: async (linkId) => linkMap.delete(linkId),
    },
    memoryRevisions: {
      append: async (rec) => {
        revisionList.push(structuredClone(rec));
        return structuredClone(rec);
      },
      get: async (revisionId) =>
        structuredClone(revisionList.find((r) => r.revisionId === revisionId) ?? null),
      list: async (filter) => {
        let items = [...revisionList].reverse();
        if (!filter?.includeUndone) items = items.filter((r) => !r.undoneAt);
        if (filter?.targetKind) items = items.filter((r) => r.targetKind === filter.targetKind);
        if (filter?.targetId) items = items.filter((r) => r.targetId === filter.targetId);
        return items.slice(0, filter?.limit ?? 100).map((i) => structuredClone(i));
      },
      markUndone: async (revisionId, undoneAt) => {
        const idx = revisionList.findIndex((r) => r.revisionId === revisionId);
        if (idx < 0) return null;
        revisionList[idx] = { ...revisionList[idx]!, undoneAt };
        return structuredClone(revisionList[idx]!);
      },
    },
    compactionCheckpoints: {
      upsert: async (rec) => {
        checkpointMap.set(rec.scopeKey, structuredClone(rec));
        return structuredClone(rec);
      },
      get: async (scopeKey) => structuredClone(checkpointMap.get(scopeKey) ?? null),
      list: async () => Array.from(checkpointMap.values()).map((c) => structuredClone(c)),
    },
  };

  return {
    storage: Object.assign(base, v4Ext),
    knowledgeMap,
    linkMap,
    revisionList,
    checkpointMap,
  };
}

describe("MNE-692 Full Memory Explorer, Links, Conversational Edits, Undo & P3 Compaction (pure-TS)", () => {
  it("enforces read-only vault authority across all new v4 mutations and supports browse filters & Decision Trace", async () => {
    const bundle = createInMemoryBrainPortsBundle({ deviceId: "dev-v4-1" });
    const { storage, knowledgeMap } = createV4InMemoryStorageWrapper(bundle.storage);
    const inference = new StubInferencePort();
    let clockMs = Date.parse("2026-12-10T10:00:00.000Z");

    let authority: MemoryExplorerWriteAuthority = evaluateVaultWriteAuthority({
      boundUserId: null,
      leaseMode: "unleased",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
    });

    const explorer = new BrainWorkerMemoryExplorerService({
      getStorage: () => storage,
      getSearchIndex: () => bundle.searchIndex,
      getEmbeddingPort: () => new StubEmbeddingPort(),
      getInferencePort: () => inference,
      getAuthority: () => authority,
      now: () => clockMs,
    });

    const batch = await storage.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_1",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_1",
      events: [
        {
          sourceEventId: "ev_src_1",
          kind: "message.created",
          occurredAt: "2026-12-01T09:00:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Planning" },
          direction: "outbound",
          sender: {
            externalId: "+15550000100",
            displayName: "You",
            isSelf: true,
            identifiers: [{ type: "phone_e164", value: "+15550000100" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Let's migrate off legacy cloud to local SQLite Vault because privacy matters.",
          },
        },
        {
          sourceEventId: "ev_src_2",
          kind: "message.created",
          occurredAt: "2026-12-05T09:00:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_1", type: "direct", title: "Planning" },
          direction: "outbound",
          sender: {
            externalId: "+15550000100",
            displayName: "You",
            isSelf: true,
            identifiers: [{ type: "phone_e164", value: "+15550000100" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Upgrade to Vault v4 with ChaCha20 snapshots and decision trace.",
          },
        },
      ],
    });
    const ev1 = batch.committedEvidenceIds[0]!;
    const ev2 = batch.committedEvidenceIds[1]!;

    const nowIso = "2026-12-05T10:00:00.000Z";
    knowledgeMap.set("dec_v3", {
      id: "dec_v3",
      kind: "decision",
      title: "Use Local Vault v3",
      content: "Store basic facts in SQLite v3.",
      subjectId: "self",
      status: "superseded",
      effectiveFrom: "2026-12-01",
      effectiveUntil: "2026-12-05",
      authoredBy: "self",
      confirmedByUser: true,
      confirmedAt: nowIso,
      supersededById: "dec_v4",
      supersedesId: null,
      decisionId: null,
      confidence: 0.9,
      participantIds: [],
      evidenceIds: [ev1],
      metadata: {},
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z",
    });
    knowledgeMap.set("dec_v4", {
      id: "dec_v4",
      kind: "decision",
      title: "Upgrade to Vault v4",
      content: "Add knowledge_entries, organizer links, revisions, and P3 compaction.",
      subjectId: "self",
      status: "active",
      effectiveFrom: "2026-12-05",
      effectiveUntil: null,
      authoredBy: "self",
      confirmedByUser: false,
      confirmedAt: null,
      supersededById: null,
      supersedesId: "dec_v3",
      decisionId: null,
      confidence: 0.95,
      participantIds: [],
      evidenceIds: [ev2],
      metadata: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("rat_v4", {
      id: "rat_v4",
      kind: "rationale",
      title: "Privacy & Zero Lock-In",
      content: "Users own their encrypted SQLite file locally.",
      subjectId: "self",
      status: "active",
      confirmedByUser: true,
      decisionId: "dec_v4",
      confidence: 0.93,
      participantIds: [],
      evidenceIds: [ev2],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("con_v4", {
      id: "con_v4",
      kind: "constraint",
      title: "Preserve 18 MCP tools",
      content: "Do not break Cloud MCP parity.",
      subjectId: "self",
      status: "active",
      confirmedByUser: true,
      decisionId: "dec_v4",
      confidence: 0.96,
      participantIds: [],
      evidenceIds: [ev2],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("alt_v4", {
      id: "alt_v4",
      kind: "alternative",
      title: "Store decisions inside facts table",
      content: "Rejected because facts lack supersession and rationale pointers.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      decisionId: "dec_v4",
      confidence: 0.85,
      participantIds: [],
      evidenceIds: [ev2],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("oq_v4", {
      id: "oq_v4",
      kind: "open_question",
      title: "Verify Windows CI pure-TS runtime",
      content: "Confirm zero sqlite imports leak into pure-TS bundles.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      decisionId: "dec_v4",
      confidence: 0.88,
      participantIds: [],
      evidenceIds: [ev2],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("goal_v4", {
      id: "goal_v4",
      kind: "goal",
      title: "Ship Wave 10 Public Pre-Flight",
      content: "Complete MNE-691, MNE-692, and MNE-693.",
      subjectId: "self",
      status: "active",
      effectiveFrom: "2026-12-10",
      confirmedByUser: true,
      decisionId: "dec_v4",
      confidence: 0.94,
      participantIds: [],
      evidenceIds: [ev2],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 1. Accountless vault blocks all new mutations with read_only_vault
    await expect(
      explorer.mutate({ action: "confirm", targetKind: "decision", targetId: "dec_v4" }),
    ).rejects.toMatchObject({ code: "read_only_vault" });
    await expect(
      explorer.mutate({
        action: "link_organizer_item",
        memoryKind: "decision",
        memoryId: "dec_v4",
        organizerItemType: "task",
        organizerItemId: "task_1",
      }),
    ).rejects.toMatchObject({ code: "read_only_vault" });
    await expect(
      explorer.mutate({
        action: "conversational_edit",
        targetKind: "decision",
        targetId: "dec_v4",
        instruction: "Confirm this",
      }),
    ).rejects.toMatchObject({ code: "read_only_vault" });
    await expect(explorer.mutate({ action: "undo_revision" })).rejects.toMatchObject({
      code: "read_only_vault",
    });

    // Signed-in but unleased blocks with writer_lease_required
    authority = evaluateVaultWriteAuthority({
      boundUserId: "user_1",
      leaseMode: "unleased",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
    });
    await expect(
      explorer.mutate({ action: "confirm", targetKind: "decision", targetId: "dec_v4" }),
    ).rejects.toMatchObject({ code: "writer_lease_required" });

    // 2. Browse & filter checks (allowed even in read-only!)
    const activeDecisions = await explorer.browse({ scope: "decisions" });
    expect(activeDecisions.knowledgeEntries?.some((e) => e.id === "dec_v4")).toBe(true);
    expect(activeDecisions.knowledgeEntries?.some((e) => e.id === "dec_v3")).toBe(false);

    const withSuperseded = await explorer.browse({
      scope: "decisions",
      filters: { includeSuperseded: true, kind: "decision" },
    });
    expect(withSuperseded.knowledgeEntries?.map((e) => e.id)).toEqual(
      expect.arrayContaining(["dec_v3", "dec_v4"]),
    );

    const unconfirmedOnly = await explorer.browse({
      scope: "decisions",
      filters: { confirmationStatus: "unconfirmed" },
    });
    expect(unconfirmedOnly.knowledgeEntries?.every((e) => !e.confirmedByUser)).toBe(true);
    expect(unconfirmedOnly.knowledgeEntries?.some((e) => e.id === "dec_v4")).toBe(true);

    const goalsBrowse = await explorer.browse({
      scope: "goals",
      filters: { effectiveFrom: "2026-12-09" },
    });
    expect(goalsBrowse.knowledgeEntries?.map((g) => g.id)).toEqual(["goal_v4"]);

    // 3. Decision Trace: What was decided, why, what replaced it, what remains undone
    const trace = await explorer.getDecisionTrace("dec_v4");
    expect(trace.whatWasDecided?.id).toBe("dec_v4");
    expect(trace.why.rationale.map((r) => r.id)).toEqual(["rat_v4"]);
    expect(trace.why.constraints.map((c) => c.id)).toEqual(["con_v4"]);
    expect(trace.why.alternatives.map((a) => a.id)).toEqual(["alt_v4"]);
    expect(trace.whatReplacedIt.replaces.map((r) => r.id)).toEqual(["dec_v3"]);
    expect(trace.whatRemainsUndone.openQuestions.map((q) => q.id)).toEqual(["oq_v4"]);
    expect(trace.whatRemainsUndone.unresolvedGoals.map((g) => g.id)).toEqual(["goal_v4"]);

    // Grant active writer lease
    authority = evaluateVaultWriteAuthority({
      boundUserId: "user_1",
      leaseMode: "active_self",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
    });

    // 4. Link / Retarget / Lifecycle Preservation / Privacy check
    const linkRes = await explorer.mutate({
      action: "link_organizer_item",
      memoryKind: "goal",
      memoryId: "goal_v4",
      organizerItemType: "task",
      organizerItemId: "task_wave10",
      organizerItemTitle: "Complete Wave 10",
      linkRole: "research",
    });
    expect(linkRes.link?.organizerItemId).toBe("task_wave10");

    const retargetRes = await explorer.mutate({
      action: "retarget_organizer_link",
      linkId: linkRes.link!.linkId,
      organizerItemType: "event",
      organizerItemId: "event_launch",
      organizerItemTitle: "Wave 10 Launch",
      linkRole: "outcome",
    });
    expect(retargetRes.link?.organizerItemId).toBe("event_launch");

    const lifecycle = await explorer.reconcileOrganizerItemLifecycle({
      organizerItemType: "event",
      organizerItemId: "event_launch",
      lifecycleStatus: "deleted",
    });
    expect(lifecycle.preservedLinkCount).toBe(1);
    expect(lifecycle.preservedMemoryIds).toEqual(["goal_v4"]);
    expect((await storage.knowledgeEntries!.get("goal_v4"))?.status).toBe("active");

    // 5. Merge Duplicates + Undo
    clockMs += 1000;
    knowledgeMap.set("dec_dup", {
      id: "dec_dup",
      kind: "decision",
      title: "Vault v4 Decision Duplicate",
      content: "Duplicate copy of Vault v4 upgrade decision.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      confidence: 0.7,
      participantIds: ["person_1"],
      evidenceIds: [ev1],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await explorer.mutate({
      action: "link_organizer_item",
      memoryKind: "decision",
      memoryId: "dec_dup",
      organizerItemType: "reminder",
      organizerItemId: "rem_dup",
    });
    const mergeRes = await explorer.mutate({
      action: "merge",
      targetKind: "decision",
      primaryId: "dec_v4",
      secondaryId: "dec_dup",
    });
    expect(mergeRes.mergedPrimaryId).toBe("dec_v4");
    expect(mergeRes.mergedSecondaryId).toBe("dec_dup");
    const mergedPrimary = await storage.knowledgeEntries!.get("dec_v4");
    const mergedSecondary = await storage.knowledgeEntries!.get("dec_dup");
    expect(mergedPrimary?.evidenceIds).toEqual(expect.arrayContaining([ev1, ev2]));
    expect(mergedSecondary?.status).toBe("superseded");
    expect(mergedSecondary?.supersededById).toBe("dec_v4");
    const primaryLinksAfterMerge = await storage.memoryOrganizerLinks!.list({
      memoryKind: "decision",
      memoryId: "dec_v4",
    });
    expect(primaryLinksAfterMerge.some((l) => l.organizerItemId === "rem_dup")).toBe(true);

    // Undo the merge -> restores both dec_v4 and dec_dup and link back to dec_dup
    clockMs += 1000;
    const undoMerge = await explorer.mutate({
      action: "undo_revision",
      revisionId: mergeRes.revisionId,
    });
    expect(undoMerge.undoneRevisionId).toBe(mergeRes.revisionId);
    expect((await storage.knowledgeEntries!.get("dec_dup"))?.status).toBe("active");
    expect((await storage.knowledgeEntries!.get("dec_dup"))?.supersededById ?? null).toBeNull();
    expect(
      (await storage.memoryOrganizerLinks!.list({ memoryId: "dec_dup" })).some(
        (l) => l.organizerItemId === "rem_dup",
      ),
    ).toBe(true);

    // Double undo fails cleanly
    await expect(
      explorer.mutate({ action: "undo_revision", revisionId: mergeRes.revisionId }),
    ).rejects.toMatchObject({ code: "already_undone" });

    // 6. Conversational Edit (Preview -> No Mutation -> Confirm -> Revision -> Undo)
    inference.enqueueStructuredResponse({
      operation: "edit",
      explanation: "Update title and confirm decision.",
      confidence: 0.97,
      patch: {
        title: "Upgrade to Encrypted Vault v4",
        confirmedByUser: true,
      },
    });
    const previewRes = await explorer.mutate({
      action: "conversational_edit",
      targetKind: "decision",
      targetId: "dec_v4",
      instruction: "Rename to Upgrade to Encrypted Vault v4 and confirm it",
      confirmed: false,
    });
    expect(previewRes.conversationalPreview?.requiresConfirmation).toBe(true);
    expect((await storage.knowledgeEntries!.get("dec_v4"))?.title).toBe("Upgrade to Vault v4");

    const applyConv = await explorer.mutate({
      action: "conversational_edit",
      targetKind: "decision",
      targetId: "dec_v4",
      instruction: "Rename to Upgrade to Encrypted Vault v4 and confirm it",
      confirmed: true,
      proposedOperation: previewRes.conversationalPreview!.operation,
      proposedPatch: previewRes.conversationalPreview!.proposedPatch,
    });
    expect(applyConv.revisionId).toBeTruthy();
    expect((await storage.knowledgeEntries!.get("dec_v4"))?.title).toBe(
      "Upgrade to Encrypted Vault v4",
    );
    expect((await storage.knowledgeEntries!.get("dec_v4"))?.confirmedByUser).toBe(true);

    // Search decisions scope finds the updated entry
    const searchDec = await explorer.search({ query: "Encrypted Vault v4", scope: "decisions" });
    expect(searchDec.hits.some((h) => h.docId === "dec_v4" && h.kind === "decision")).toBe(true);

    // Undo last revision restores title "Upgrade to Vault v4"
    await explorer.mutate({ action: "undo_revision" });
    expect((await storage.knowledgeEntries!.get("dec_v4"))?.title).toBe("Upgrade to Vault v4");
  });

  it("aligns Broker RPC with expanded ontology & links while preserving 18 LOCAL_MCP_TOOL_NAMES, and executes P3 compaction safely", async () => {
    expect(LOCAL_MCP_TOOL_NAMES).toHaveLength(18);

    const bundle = createInMemoryBrainPortsBundle({ deviceId: "dev-broker-v4" });
    const { storage, knowledgeMap, linkMap, checkpointMap } = createV4InMemoryStorageWrapper(
      bundle.storage,
    );
    const contextQueries = new InMemoryBrainContextQueryAdapter();

    const nowIso = "2026-12-10T08:00:00.000Z";
    knowledgeMap.set("dec_10", {
      id: "dec_10",
      kind: "decision",
      title: "Adopt Q4 Roadmap",
      content: "Prioritize privacy pre-flight.",
      subjectId: "self",
      status: "active",
      confirmedByUser: true,
      confidence: 0.9,
      participantIds: [],
      evidenceIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    knowledgeMap.set("rat_10", {
      id: "rat_10",
      kind: "rationale",
      title: "Public Launch Readiness",
      content: "Zero-retention verification is mandatory.",
      subjectId: "self",
      status: "active",
      confirmedByUser: true,
      decisionId: "dec_10",
      confidence: 0.9,
      participantIds: [],
      evidenceIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    linkMap.set("link_10", {
      linkId: "link_10",
      memoryKind: "decision",
      memoryId: "dec_10",
      organizerItemType: "task",
      organizerItemId: "task_q4",
      organizerItemTitle: "Q4 Launch",
      linkRole: "decision_context",
      createdBy: "user",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const replies: Array<{ status: number; body: Record<string, unknown> }> = [];
    const handler = createBrainWorkerBrokerRpcHandler({
      getStorage: () => storage,
      getSearchIndex: () => bundle.searchIndex,
      getContextQueries: () => contextQueries,
      resolveVaultAccessState: () => ({
        accountStatus: "signed_in",
        leaseStatus: "active_self",
        canWrite: true,
        readOnly: false,
        captureEnabled: true,
      }),
      getBrokerConnectionInfo: () => ({
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        sessionId: "sess-v4",
      }),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          status: number;
          body: Record<string, unknown>;
        };
        replies.push({ status: parsed.status, body: parsed.body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await handler({
      requestId: "r-scope",
      method: "explorer.query",
      payload: { action: "scope" },
    });
    expect(replies[0]!.status).toBe(200);
    const scopeBody = replies[0]!.body as {
      stats: { totalDecisions: number; totalLinks: number };
      scopeData: { knowledgeEntries: unknown[]; organizerLinks: unknown[] };
    };
    expect(scopeBody.stats.totalDecisions).toBe(1);
    expect(scopeBody.stats.totalLinks).toBe(1);
    expect(scopeBody.scopeData.knowledgeEntries).toHaveLength(2);

    await handler({
      requestId: "r-trace",
      method: "explorer.query",
      payload: { action: "decision_trace", memoryId: "dec_10" },
    });
    expect(replies[1]!.status).toBe(200);
    expect((replies[1]!.body as { rationale: unknown[] }).rationale).toHaveLength(1);

    await handler({
      requestId: "r-search",
      method: "explorer.query",
      payload: { action: "search", query: "Roadmap", memoryTypes: ["decision"] },
    });
    expect(replies[2]!.status).toBe(200);
    expect(
      (replies[2]!.body as { hits: Array<{ id: string }> }).hits.some((h) => h.id === "dec_10"),
    ).toBe(true);

    // P3 Compaction Scheduler Tick yields when live/backfill/battery/paused, runs when idle
    const compactSpy = vi.fn(async () => ({
      scopeKey: "global_historical",
      status: "completed" as const,
      compactedPeriodKeys: ["2024-Q1", "2024-Q2"],
      compactedWindowCount: 12,
    }));

    const skippedBattery = await runCompactionSchedulerTick({
      pauseMode: "active",
      onBattery: true,
      lowDiskSpace: false,
      liveQueued: 0,
      backfillQueued: 0,
      storage,
      compactionService: { compactHistoricalWindows: compactSpy },
    });
    expect(skippedBattery.executed).toBe(false);
    expect(skippedBattery.skippedReason).toBe("on_battery");

    const skippedLive = await runCompactionSchedulerTick({
      pauseMode: "active",
      onBattery: false,
      lowDiskSpace: false,
      liveQueued: 1,
      backfillQueued: 0,
      storage,
      compactionService: { compactHistoricalWindows: compactSpy },
    });
    expect(skippedLive.executed).toBe(false);
    expect(skippedLive.skippedReason).toBe("higher_priority_lane_busy");
    expect(compactSpy).not.toHaveBeenCalled();

    const executed = await runCompactionSchedulerTick({
      pauseMode: "active",
      onBattery: false,
      lowDiskSpace: false,
      liveQueued: 0,
      backfillQueued: 0,
      storage,
      compactionService: { compactHistoricalWindows: compactSpy },
    });
    expect(executed.executed).toBe(true);
    expect(executed.compactedCount).toBe(12);
    expect(checkpointMap.get("global_historical")?.lastCompactedPeriodKey).toBe("2024-Q2");
    expect(checkpointMap.get("global_historical")?.compactedWindowCount).toBe(12);
  });

  it("normalizes optional v4 fields to undefined (no null), rejects cyclic merge, and filters retracted/superseded search hits", async () => {
    const baseBundle = createInMemoryBrainPortsBundle({ deviceId: "dev-v4-nulls" });
    const { storage, knowledgeMap, linkMap } = createV4InMemoryStorageWrapper(baseBundle.storage);

    const observedNullKeys: string[] = [];
    const origKUpsert = storage.knowledgeEntries!.upsert.bind(storage.knowledgeEntries);
    storage.knowledgeEntries!.upsert = async (rec) => {
      for (const [k, v] of Object.entries(rec)) {
        if (v === null) observedNullKeys.push(`knowledge:${k}`);
      }
      return origKUpsert(rec);
    };
    const origLUpsert = storage.memoryOrganizerLinks!.upsert.bind(storage.memoryOrganizerLinks);
    storage.memoryOrganizerLinks!.upsert = async (rec) => {
      for (const [k, v] of Object.entries(rec)) {
        if (v === null) observedNullKeys.push(`link:${k}`);
      }
      return origLUpsert(rec);
    };

    const now = "2026-12-10T10:00:00.000Z";
    await storage.knowledgeEntries!.upsert({
      id: "dec_active",
      kind: "decision",
      title: "Use PostgreSQL",
      content: "Store transactional state in PostgreSQL.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      confidence: 0.9,
      participantIds: [],
      evidenceIds: ["ev_1"],
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
    await storage.knowledgeEntries!.upsert({
      id: "dec_dup",
      kind: "decision",
      title: "Use Postgres",
      content: "Duplicate decision for PostgreSQL.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      confidence: 0.85,
      participantIds: [],
      evidenceIds: ["ev_2"],
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
    await storage.knowledgeEntries!.upsert({
      id: "dec_retracted",
      kind: "decision",
      title: "Retracted PostgreSQL note",
      content: "Retracted PostgreSQL choice.",
      subjectId: "self",
      status: "active",
      confirmedByUser: false,
      confidence: 0.4,
      participantIds: [],
      evidenceIds: ["ev_3"],
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });

    const service = new BrainWorkerMemoryExplorerService({
      getStorage: () => storage,
      getSearchIndex: () => baseBundle.searchIndex,
      getEmbeddingPort: () => new StubEmbeddingPort(),
      getInferencePort: () => new StubInferencePort(),
      getAuthority: () =>
        evaluateVaultWriteAuthority({
          boundUserId: "user_1",
          leaseMode: "active_self",
          vaultLocked: false,
          signedOutLocked: false,
          deviceSwitchReadOnly: false,
        }),
      now: () => Date.parse(now),
    });

    // Index all three entries via edit/confirm mutations and verify no null optional fields
    await service.mutate({
      action: "edit",
      targetKind: "decision",
      targetId: "dec_active",
      patch: {
        effectiveFrom: null,
        effectiveUntil: null,
        confirmedByUser: false,
        supersededById: null,
        supersedesId: null,
        decisionId: null,
      },
    });
    await service.mutate({
      action: "edit",
      targetKind: "decision",
      targetId: "dec_retracted",
      patch: { status: "retracted" },
    });
    await service.mutate({
      action: "confirm",
      targetKind: "decision",
      targetId: "dec_active",
      confirmed: false,
    });
    await service.mutate({
      action: "link_organizer_item",
      memoryKind: "decision",
      memoryId: "dec_active",
      organizerItemType: "task",
      organizerItemId: "task_1",
      linkRole: "research",
    });
    // Updating existing link role and undoing must restore prior role
    const secondLink = await service.mutate({
      action: "link_organizer_item",
      memoryKind: "decision",
      memoryId: "dec_active",
      organizerItemType: "task",
      organizerItemId: "task_1",
      linkRole: "decision_context",
    });
    await service.mutate({
      action: "undo_revision",
      revisionId: secondLink.revisionId!,
    });
    expect(linkMap.get(secondLink.targetId!)?.linkRole).toBe("research");

    // Merge dec_dup into dec_active, then verify reverse cyclic merge throws
    await service.mutate({
      action: "merge",
      targetKind: "decision",
      primaryId: "dec_active",
      secondaryId: "dec_dup",
    });
    await expect(
      service.mutate({
        action: "merge",
        targetKind: "decision",
        primaryId: "dec_dup",
        secondaryId: "dec_active",
      }),
    ).rejects.toThrow(/superseded|cyclic/i);

    expect(observedNullKeys).toEqual([]);
    expect(knowledgeMap.get("dec_active")?.confirmedAt).toBeUndefined();

    const replies: Array<{ status: number; body: Record<string, unknown> }> = [];
    const contextQueries = new InMemoryBrainContextQueryAdapter();
    const handler = createBrainWorkerBrokerRpcHandler({
      getStorage: () => storage,
      getSearchIndex: () => baseBundle.searchIndex,
      getContextQueries: () => contextQueries,
      resolveVaultAccessState: () => ({
        accountStatus: "signed_in",
        leaseStatus: "active_self",
        canWrite: true,
        readOnly: false,
        captureEnabled: true,
      }),
      getBrokerConnectionInfo: () => ({
        brokerBaseUrl: "https://broker.example.test",
        authToken: "tok",
        sessionId: "sess-v4-filter",
      }),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          status: number;
          body: Record<string, unknown>;
        };
        replies.push({ status: parsed.status, body: parsed.body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await handler({
      requestId: "r-search-default",
      method: "explorer.query",
      payload: { action: "search", query: "PostgreSQL", memoryTypes: ["decision"] },
    });
    const defaultIds = (replies[0]!.body as { hits: Array<{ id: string }> }).hits.map((h) => h.id);
    expect(defaultIds).toContain("dec_active");
    expect(defaultIds).not.toContain("dec_dup");
    expect(defaultIds).not.toContain("dec_retracted");

    await handler({
      requestId: "r-search-superseded",
      method: "explorer.query",
      payload: {
        action: "search",
        query: "PostgreSQL",
        memoryTypes: ["decision"],
        includeSuperseded: true,
      },
    });
    const supIds = (replies[1]!.body as { hits: Array<{ id: string }> }).hits.map((h) => h.id);
    expect(supIds).toContain("dec_active");
    expect(supIds).toContain("dec_dup");
    expect(supIds).not.toContain("dec_retracted");
  });
});
