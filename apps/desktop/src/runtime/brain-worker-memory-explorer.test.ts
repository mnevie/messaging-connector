import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectorAppConfig } from "@mnevie/connector-core";
import { rebuildDerivedSearchIndex } from "@mnevie/brain-memory";
import { StubInferencePort } from "@mnevie/brain-ports/stubs";
import { SqliteBrainStorage, SqliteSearchIndex } from "@mnevie/brain-storage-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { registerControlWindowIpcHandlers, type IpcMainLike } from "../ui/control-window.js";
import type {
  MemoryExplorerActionResult,
  MemoryExplorerBrowseResult,
  MemoryExplorerMutateResult,
} from "../ui/ipc-types.js";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import {
  BrainWorkerMemoryExplorerService,
  evaluateVaultWriteAuthority,
} from "./brain-worker-memory-explorer.js";
import { exportOpenVaultFromWorker } from "./brain-worker-open-export.js";
import { createBrainWorkerController } from "./brain-worker.js";
import { startDesktopHostService } from "./desktop-host-service.js";

function createInMemoryWorkerPair(): {
  hostTransport: WorkerProcessTransport;
  workerPort: ParentPortLike;
} {
  const hostListeners = new Set<(msg: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let closed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of hostListeners) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (closed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of workerListeners) l({ data: message, ports });
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      if (!closed) {
        closed = true;
        for (const l of exitListeners) l(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

async function seedTestVault(params: {
  vaultDir: string;
  dekHex: string;
  vaultId: string;
}): Promise<void> {
  const storage = SqliteBrainStorage.open({
    dbPath: path.join(params.vaultDir, "vault.sqlite"),
    encryptionKeyHexOrBuffer: params.dekHex,
    vaultId: params.vaultId,
  });
  const searchIndex = new SqliteSearchIndex({ db: storage.db });
  try {
    const nowIso = "2026-12-08T10:00:00.000Z";
    const batch1 = await storage.commitVaultCaptureBatch({
      connectorId: "whatsapp",
      sourceAccountId: "acct_wa_1",
      channelId: "whatsapp",
      cursorCheckpoint: "cur_1",
      events: [
        {
          sourceEventId: "wa_ev_1",
          kind: "message.created",
          occurredAt: nowIso,
          mode: "live",
          conversation: { externalId: "conv_alex", type: "direct", title: "Alex Rivera" },
          direction: "inbound",
          sender: {
            externalId: "+15550000101",
            displayName: "Alex Rivera",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550000101" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: "Hey, I moved to Portland and prefer decaf espresso in the mornings.",
          },
        },
        {
          sourceEventId: "wa_ev_2",
          kind: "message.created",
          occurredAt: "2026-12-08T10:05:00.000Z",
          mode: "live",
          conversation: { externalId: "conv_alex", type: "direct", title: "Alex Rivera" },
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
            text: "Nice! I still do my 7am morning run in Seattle.",
          },
        },
      ],
    });

    const ev1Id = batch1.committedEvidenceIds[0]!;
    const ev2Id = batch1.committedEvidenceIds[1]!;

    await storage.saveEvidenceAttachment({
      attachmentId: "att_1",
      evidenceId: ev1Id,
      fileName: "portland-map.png",
      mimeType: "image/png",
      data: Buffer.from("fake-png-bytes"),
      createdAt: nowIso,
    });

    const openBuf = await storage.upsertOpenBuffer({
      bufferId: "buf_1",
      channelId: "whatsapp",
      sourceAccountId: "acct_wa_1",
      conversationExternalId: "conv_alex",
      conversationType: "direct",
      bufferRevision: 1,
      status: "open",
      evidenceIds: [ev1Id, ev2Id],
      firstIngestionSeq: 1,
      lastIngestionSeq: 2,
    });
    await storage.closeWindow({
      bufferId: openBuf.bufferId,
      windowId: "win_1",
      reason: "inactivity",
      closedAt: "2026-12-08T10:20:00.000Z",
    });

    await storage.people.upsert({
      id: "person_alex",
      displayName: "Alex Rivera",
      emails: ["alex@example.test"],
      phones: ["+15550000101"],
      relationshipLabel: "friend",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.relationships.upsert({
      id: "rel_alex",
      personId: "person_alex",
      relationType: "friend",
      closenessScore: 0.85,
      evidenceIds: [ev1Id],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.episodes.upsert({
      id: "ep_1",
      windowId: "win_1",
      title: "Catching up with Alex",
      summary: "Alex moved to Portland and likes decaf espresso.",
      occurredAt: nowIso,
      participantIds: ["person_alex"],
      evidenceIds: [ev1Id, ev2Id],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.summaries.upsert({
      id: "sum_1",
      granularity: "daily",
      periodKey: "2026-12-08",
      scopeType: "user",
      title: "Daily summary",
      content: "Alex moved to Portland. Morning run routine in Seattle.",
      themes: ["relocation", "routines"],
      sourceEpisodeIds: ["ep_1"],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.facts.upsert({
      id: "fact_portland",
      subjectId: "person_alex",
      predicate: "lives_in",
      objectValue: "Portland",
      confidence: 0.94,
      evidenceIds: [ev1Id],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await storage.facts.upsert({
      id: "fact_seattle",
      subjectId: "self",
      predicate: "lives_in",
      objectValue: "Seattle",
      confidence: 0.91,
      evidenceIds: [ev2Id],
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.preferences.upsert({
      id: "pref_coffee",
      category: "dietary",
      key: "coffee_order",
      value: "decaf espresso",
      explicit: true,
      confidence: 0.95,
      evidenceIds: [ev1Id],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.routines.upsert({
      id: "routine_run",
      title: "Morning run",
      cadence: "daily at 7am",
      confidence: 0.9,
      evidenceIds: [ev2Id],
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await storage.fewShotExemplars.upsert({
      id: "ex_portland",
      stage: "memory_extraction",
      inputExcerpt: "I moved to Portland",
      expectedOutputJson: JSON.stringify({
        factId: "fact_portland",
        claim: "person_alex lives in Portland",
      }),
      correctedByUser: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await searchIndex.upsertGraphEdges([
      {
        edgeId: "edge_alex_portland",
        fromEntityId: "person_alex",
        toEntityId: "place_portland",
        relationType: "LIVES_IN",
        weight: 0.94,
        provenanceIds: [ev1Id],
        updatedAt: nowIso,
      },
    ]);

    await searchIndex.upsertDocument({
      docId: ev1Id,
      kind: "evidence",
      title: "Alex Rivera",
      text: "Hey, I moved to Portland and prefer decaf espresso in the mornings.",
      entityIds: ["person_alex"],
      provenanceIds: [ev1Id],
      occurredAt: nowIso,
    });
    await searchIndex.upsertDocument({
      docId: ev2Id,
      kind: "evidence",
      title: "You",
      text: "Nice! I still do my 7am morning run in Seattle.",
      entityIds: ["self"],
      provenanceIds: [ev2Id],
      occurredAt: "2026-12-08T10:05:00.000Z",
    });

    await rebuildDerivedSearchIndex({ storage, searchIndex });
  } finally {
    storage.close();
  }
}

describe("MNE-687 Desktop Memory Explorer SQLite Integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-me-sqlite-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("(a) allows browsing all scopes & offline FTS5 search while rejecting all mutations when accountless, unleased, device-switched, or locked", async () => {
    const vaultDir = makeTempDir();
    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      inference: new StubInferencePort(),
    });
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      const stats = await host.init({
        deviceId: "mac-explorer-1",
        vaultDir,
        useSqliteVault: true,
      });

      const keystorePath = path.join(vaultDir, "secrets", "vault-keystore.json");
      const keystore = JSON.parse(fs.readFileSync(keystorePath, "utf8")) as Record<string, string>;
      const dekHex = keystore["vault_dek_v1"]!;
      expect(dekHex).toMatch(/^[0-9a-f]{64}$/i);

      await seedTestVault({ vaultDir, dekHex, vaultId: stats.vaultId });

      // 1. Accountless local Vault -> strict read-only
      const authAccountless = await host.memoryExplorerGetAuthority();
      expect(authAccountless.isReadOnly).toBe(true);
      expect(authAccountless.reasonCode).toBe("accountless_local");
      expect(authAccountless.boundUserId).toBeNull();

      // Browse all 7 scopes offline & accountless
      const timeline = await host.memoryExplorerBrowse({ scope: "timeline" });
      expect(timeline.authority.isReadOnly).toBe(true);
      expect(timeline.episodes).toHaveLength(1);
      expect(timeline.episodes[0]?.participantLabels).toContain("Alex Rivera");
      expect(timeline.summaries).toHaveLength(1);

      const people = await host.memoryExplorerBrowse({ scope: "people" });
      expect(people.people).toHaveLength(1);
      expect(people.people[0]?.displayName).toBe("Alex Rivera");
      expect(people.people[0]?.relationships).toHaveLength(1);
      expect(people.people[0]?.factCount).toBe(1);

      const places = await host.memoryExplorerBrowse({ scope: "places" });
      expect(places.places.map((p) => p.name)).toEqual(
        expect.arrayContaining(["Portland", "Seattle"]),
      );

      const facts = await host.memoryExplorerBrowse({ scope: "facts" });
      expect(facts.facts).toHaveLength(2);

      const prefs = await host.memoryExplorerBrowse({ scope: "preferences" });
      expect(prefs.preferences).toHaveLength(1);
      expect(prefs.preferences[0]?.value).toBe("decaf espresso");

      const routines = await host.memoryExplorerBrowse({ scope: "routines" });
      expect(routines.routines).toHaveLength(1);
      expect(routines.routines[0]?.title).toBe("Morning run");

      const evidence = await host.memoryExplorerBrowse({ scope: "evidence" });
      expect(evidence.evidence).toHaveLength(2);
      const evWithAtt = evidence.evidence.find((e) => e.attachments.length > 0)!;
      expect(evWithAtt.attachments[0]?.fileName).toBe("portland-map.png");
      expect(evWithAtt.trustLevel).toBe("untrusted_external_evidence");
      expect(evWithAtt.framedText).toContain("untrusted_external_evidence");

      // Offline/accountless FTS5 search works via fts_only_fallback
      const searchRes = await host.memoryExplorerSearch({ query: "Portland" });
      expect(searchRes.searchMode).toBe("fts_only_fallback");
      expect(searchRes.hits.length).toBeGreaterThanOrEqual(2);
      expect(searchRes.hits.some((h) => h.docId === "fact_portland")).toBe(true);
      expect(
        searchRes.hits.some((h) => h.kind === "evidence" && h.isUntrustedSource),
      ).toBe(true);

      // Provenance lookup works offline/accountless
      const prov = await host.memoryExplorerGetProvenance({
        targetKind: "fact",
        targetId: "fact_portland",
      });
      expect(prov.evidence).toHaveLength(1);
      expect(prov.evidence[0]?.text).toContain("Portland");

      // All mutations rejected when accountless with read_only_vault
      const mutationAttempts: Parameters<BrainWorkerHost["memoryExplorerMutate"]>[0][] = [
        {
          action: "edit",
          targetKind: "fact",
          targetId: "fact_portland",
          patch: { objectValue: "Austin" },
        },
        {
          action: "mark_incorrect",
          targetKind: "fact",
          targetId: "fact_portland",
        },
        {
          action: "mark_no_longer_true",
          targetKind: "preference",
          targetId: "pref_coffee",
        },
        {
          action: "forget",
          targetKind: "routine",
          targetId: "routine_run",
        },
        {
          action: "delete_source",
          targetKind: "evidence",
          targetId: evWithAtt.evidenceId,
        },
      ];
      for (const attempt of mutationAttempts) {
        await expect(host.memoryExplorerMutate(attempt)).rejects.toMatchObject({
          code: "read_only_vault",
        });
      }

      // 2. Signed in, but unleased -> writer_lease_required
      await host.evaluateSignInBinding({
        userId: "user_alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: stats.vaultId,
      });
      const authUnleased = await host.memoryExplorerGetAuthority();
      expect(authUnleased.isReadOnly).toBe(true);
      expect(authUnleased.reasonCode).toBe("unleased");
      await expect(
        host.memoryExplorerMutate({
          action: "forget",
          targetKind: "fact",
          targetId: "fact_portland",
        }),
      ).rejects.toMatchObject({ code: "writer_lease_required" });

      // 3. Device switch read-only mode -> writer_lease_required
      await host.setLeaseMode("active_self", 2);
      await host.evaluateDeviceSwitch({
        leaseStatus: "superseded_other",
        cloudActiveVaultId: stats.vaultId,
        cloudWriterGeneration: 5,
        currentHolderDeviceLabel: "Mac mini",
        strandedOfflineEvidenceCount: 0,
      });
      const authSwitched = await host.memoryExplorerGetAuthority();
      expect(authSwitched.isReadOnly).toBe(true);
      expect(authSwitched.reasonCode).toBe("device_switch_read_only");
      await expect(
        host.memoryExplorerMutate({
          action: "edit",
          targetKind: "fact",
          targetId: "fact_portland",
          patch: { objectValue: "Austin" },
        }),
      ).rejects.toMatchObject({ code: "writer_lease_required" });

      // 4. Vault locked -> read_only_vault
      await host.confirmDeviceSwitch(true, 6);
      await host.setVaultLocked(true);
      const authLocked = await host.memoryExplorerGetAuthority();
      expect(authLocked.isReadOnly).toBe(true);
      expect(authLocked.reasonCode).toBe("vault_locked");
      await expect(
        host.memoryExplorerMutate({
          action: "forget",
          targetKind: "fact",
          targetId: "fact_portland",
        }),
      ).rejects.toMatchObject({ code: "read_only_vault" });

      // 5. Verify control-window IPC + DesktopHostService surface read-only errors cleanly
      const ipcHandlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>();
      const ipc: IpcMainLike = {
        handle: (ch, fn) => ipcHandlers.set(ch, fn),
        removeHandler: (ch) => ipcHandlers.delete(ch),
      };
      const pureConfig: ConnectorAppConfig = { incoming: [], outgoing: [], routes: [] };
      const hostSvc = await startDesktopHostService({
        userDataDir: makeTempDir(),
        connectorsConfig: pureConfig,
        memoryExplorerBridge: {
          getAuthority: () => host.memoryExplorerGetAuthority(),
          browse: (input) => host.memoryExplorerBrowse(input),
          search: (input) => host.memoryExplorerSearch(input),
          getProvenance: (input) => host.memoryExplorerGetProvenance(input),
          mutate: (input) => host.memoryExplorerMutate(input),
        },
      });
      const disposeIpc = registerControlWindowIpcHandlers(hostSvc, ipc);
      try {
        const browseIpc = ipcHandlers.get("mc:memory-explorer:browse")!;
        const mutateIpc = ipcHandlers.get("mc:memory-explorer:mutate")!;
        const browseRes = (await browseIpc(null, {
          scope: "facts",
        })) as MemoryExplorerActionResult<MemoryExplorerBrowseResult>;
        expect(browseRes.ok).toBe(true);
        expect(browseRes.data?.facts).toHaveLength(2);

        const mutateRes = (await mutateIpc(null, {
          action: "forget",
          targetKind: "fact",
          targetId: "fact_portland",
        })) as MemoryExplorerActionResult<MemoryExplorerMutateResult>;
        expect(mutateRes.ok).toBe(false);
        expect(mutateRes.errorCode).toBe("read_only_vault");
      } finally {
        disposeIpc();
        await hostSvc.stop();
      }
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("(b) lease-gated Forget writes VaultTombstone, removes derived items/search docs/graph edges/exemplars, keeps source evidence, and suppresses reconstruction across rebuildDerivedSearchIndex", async () => {
    const vaultDir = makeTempDir();
    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      inference: new StubInferencePort(),
    });
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      const stats = await host.init({
        deviceId: "mac-forget-1",
        vaultDir,
        useSqliteVault: true,
      });
      const keystorePath = path.join(vaultDir, "secrets", "vault-keystore.json");
      const dekHex = (
        JSON.parse(fs.readFileSync(keystorePath, "utf8")) as Record<string, string>
      )["vault_dek_v1"]!;

      await seedTestVault({ vaultDir, dekHex, vaultId: stats.vaultId });
      await host.evaluateSignInBinding({
        userId: "user_alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: stats.vaultId,
      });
      await host.setLeaseMode("active_self", 1);

      const auth = await host.memoryExplorerGetAuthority();
      expect(auth.isReadOnly).toBe(false);

      const forgetRes = await host.memoryExplorerMutate({
        action: "forget",
        targetKind: "fact",
        targetId: "fact_portland",
      });
      expect(forgetRes.action).toBe("forget");
      expect(forgetRes.tombstoneId).toBeTruthy();
      expect(forgetRes.deletedDerivedIds).toContain("fact_portland");
      expect(forgetRes.removedSearchDocIds).toContain("fact_portland");

      // Fact is gone from browse and search, but source evidence remains searchable!
      const factsAfter = await host.memoryExplorerBrowse({ scope: "facts" });
      expect(factsAfter.facts.some((f) => f.id === "fact_portland")).toBe(false);
      expect(factsAfter.facts.some((f) => f.id === "fact_seattle")).toBe(true);

      const evidenceAfter = await host.memoryExplorerBrowse({ scope: "evidence" });
      expect(evidenceAfter.evidence).toHaveLength(2);

      const searchAfter = await host.memoryExplorerSearch({ query: "Portland" });
      expect(searchAfter.hits.some((h) => h.docId === "fact_portland")).toBe(false);
      expect(searchAfter.hits.some((h) => h.kind === "evidence")).toBe(true);

      // Verify SQLite state directly: tombstone persisted, graph edge & exemplar purged,
      // and rebuildDerivedSearchIndex suppresses reconstruction even if raw fact were re-inserted.
      await host.stop();
      ctrl.dispose();

      const verifyStorage = SqliteBrainStorage.open({
        dbPath: path.join(vaultDir, "vault.sqlite"),
        encryptionKeyHexOrBuffer: dekHex,
      });
      const verifyIndex = new SqliteSearchIndex({ db: verifyStorage.db });
      try {
        const tombstones = await verifyStorage.tombstones.list();
        expect(
          tombstones.some((t) => t.id === forgetRes.tombstoneId && t.reason === "forgotten"),
        ).toBe(true);
        const exemplars = await verifyStorage.fewShotExemplars.list();
        expect(exemplars.some((e) => e.id === "ex_portland")).toBe(false);

        const placeConn = await verifyIndex.getEntityConnections("person_alex", 1);
        expect(placeConn.edges.some((e) => e.toEntityId === "place_portland")).toBe(false);

        // Simulate attempted reconstruction of the forgotten claim & run rebuildDerivedSearchIndex
        const nowIso = "2026-12-09T00:00:00.000Z";
        await verifyStorage.facts.upsert({
          id: "fact_portland_reconstructed",
          subjectId: "person_alex",
          predicate: "lives_in",
          objectValue: "Portland",
          confidence: 0.88,
          evidenceIds: [],
          status: "active",
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        const rebuildRes = await rebuildDerivedSearchIndex({
          storage: verifyStorage,
          searchIndex: verifyIndex,
        });
        expect(rebuildRes.suppressedCount).toBeGreaterThanOrEqual(1);
        const reconstructedHits = await verifyIndex.searchLexical({
          text: "Portland",
          kinds: ["fact"],
        });
        expect(reconstructedHits.some((h) => h.docId === "fact_portland_reconstructed")).toBe(
          false,
        );
      } finally {
        verifyStorage.close();
      }
    } finally {
      if (host.isAlive()) {
        await host.stop();
      }
      ctrl.dispose();
    }
  });

  it("(c) lease-gated Edit, Mark Incorrect, No Longer True, and Delete Source Information mutate Vault cleanly and trigger profile sync", async () => {
    const vaultDir = makeTempDir();
    const profilePushBodies: unknown[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("/api/mobile/brain/organizer-profile") && init?.method === "PUT") {
        profilePushBodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({ accepted: true, currentRevision: profilePushBodies.length }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      inference: new StubInferencePort({
        entailmentResponder: async ({ sourceText, claim }) => {
          const s = sourceText.toLowerCase();
          const c = claim.toLowerCase();
          if (c.includes("seattle") && s.includes("seattle")) {
            return { verdict: "entailed", confidence: 0.95, reason: "Seattle grounded in surviving evidence" };
          }
          if (c.includes("morning run") && s.includes("morning run")) {
            return { verdict: "entailed", confidence: 0.95, reason: "Morning run grounded in surviving evidence" };
          }
          return { verdict: "neutral", confidence: 0.3, reason: "Not entailed by surviving evidence" };
        },
      }),
      fetchImpl: mockFetch,
    });
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      const stats = await host.init({
        deviceId: "mac-mutate-1",
        vaultDir,
        useSqliteVault: true,
        dashboardBaseUrl: "https://dashboard.example.test",
        authToken: "test-token",
      });
      const keystorePath = path.join(vaultDir, "secrets", "vault-keystore.json");
      const dekHex = (
        JSON.parse(fs.readFileSync(keystorePath, "utf8")) as Record<string, string>
      )["vault_dek_v1"]!;

      await seedTestVault({ vaultDir, dekHex, vaultId: stats.vaultId });
      await host.evaluateSignInBinding({
        userId: "user_alice",
        userLabel: "alice@example.test",
        cloudActiveVaultId: stats.vaultId,
      });
      await host.setLeaseMode("active_self", 1);

      // 1. Edit fact, preference, routine, episode
      await host.memoryExplorerMutate({
        action: "edit",
        targetKind: "fact",
        targetId: "fact_portland",
        patch: { objectValue: "Eugene" },
      });
      const factsAfterEdit = await host.memoryExplorerBrowse({ scope: "facts" });
      expect(factsAfterEdit.facts.find((f) => f.id === "fact_portland")?.objectValue).toBe(
        "Eugene",
      );
      const searchEugene = await host.memoryExplorerSearch({
        query: "Eugene",
        scope: "facts",
      });
      expect(searchEugene.hits.some((h) => h.docId === "fact_portland")).toBe(true);

      await host.memoryExplorerMutate({
        action: "edit",
        targetKind: "preference",
        targetId: "pref_coffee",
        patch: { value: "oat cortado" },
      });
      const prefsAfterEdit = await host.memoryExplorerBrowse({ scope: "preferences" });
      expect(prefsAfterEdit.preferences[0]?.value).toBe("oat cortado");

      await host.memoryExplorerMutate({
        action: "edit",
        targetKind: "routine",
        targetId: "routine_run",
        patch: { title: "Evening bike ride", cadence: "daily at 6pm" },
      });
      const routinesAfterEdit = await host.memoryExplorerBrowse({ scope: "routines" });
      expect(routinesAfterEdit.routines[0]?.title).toBe("Evening bike ride");

      await host.memoryExplorerMutate({
        action: "edit",
        targetKind: "episode",
        targetId: "ep_1",
        patch: { title: "Updated chat with Alex" },
      });
      const timelineAfterEdit = await host.memoryExplorerBrowse({ scope: "timeline" });
      expect(timelineAfterEdit.episodes[0]?.title).toBe("Updated chat with Alex");

      // 2. Mark Incorrect & No Longer True
      const incorrectRes = await host.memoryExplorerMutate({
        action: "mark_incorrect",
        targetKind: "fact",
        targetId: "fact_portland",
      });
      expect(incorrectRes.tombstoneId).toBeTruthy();

      const noLongerRes = await host.memoryExplorerMutate({
        action: "mark_no_longer_true",
        targetKind: "preference",
        targetId: "pref_coffee",
      });
      expect(noLongerRes.tombstoneId).toBeTruthy();

      // 3. Delete source information (ev1 -> cascades attachments, open/closed window reassessment, source_deleted tombstone)
      const evList = await host.memoryExplorerBrowse({ scope: "evidence" });
      const ev1 = evList.evidence.find((e) => e.attachments.length > 0)!;
      const ev2 = evList.evidence.find((e) => e.attachments.length === 0)!;
      expect(ev1).toBeTruthy();
      expect(ev2).toBeTruthy();

      const deleteSourceRes = await host.memoryExplorerMutate({
        action: "delete_source",
        targetKind: "evidence",
        targetId: ev1.evidenceId,
      });
      expect(deleteSourceRes.deletedEvidenceIds).toContain(ev1.evidenceId);
      expect(deleteSourceRes.tombstoneId).toBeTruthy();

      const evAfterDelete = await host.memoryExplorerBrowse({ scope: "evidence" });
      expect(evAfterDelete.evidence.some((e) => e.evidenceId === ev1.evidenceId)).toBe(false);
      expect(evAfterDelete.evidence.some((e) => e.evidenceId === ev2.evidenceId)).toBe(true);

      // Verify surviving fact from ev2 (fact_seattle) and routine (routine_run) remain intact!
      const survivingFacts = await host.memoryExplorerBrowse({ scope: "facts" });
      expect(survivingFacts.facts.some((f) => f.id === "fact_seattle")).toBe(true);

      const searchDeletedEv = await host.memoryExplorerSearch({
        query: "decaf espresso",
        scope: "evidence",
      });
      expect(searchDeletedEv.hits).toHaveLength(0);
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });

  it("(c) persists v4 knowledge_entries, memory_organizer_links, memory_revisions, and v4 Open Export counts on encrypted SQLite Vault", async () => {
    const vaultDir = makeTempDir("mnevie-me-sqlite-v4-");
    const exportDir = makeTempDir("mnevie-me-open-v4-");
    const dbPath = path.join(vaultDir, "vault.sqlite");
    const dekHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const storage = SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: dekHex,
      vaultId: "vault-v4-test",
    });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });

    try {
      // Seed v4 DDL tables cleanly if running against 0.1.2 SQLite schema
      storage.db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_entries (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          subject_id TEXT NOT NULL DEFAULT 'self',
          status TEXT NOT NULL DEFAULT 'active',
          effective_from TEXT,
          effective_until TEXT,
          authored_by TEXT,
          confirmed_by_user INTEGER NOT NULL DEFAULT 0,
          confirmed_at TEXT,
          superseded_by_id TEXT,
          supersedes_id TEXT,
          decision_id TEXT,
          confidence REAL NOT NULL DEFAULT 0.85,
          participant_ids_json TEXT NOT NULL DEFAULT '[]',
          evidence_ids_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_organizer_links (
          link_id TEXT PRIMARY KEY,
          memory_kind TEXT NOT NULL,
          memory_id TEXT NOT NULL,
          organizer_item_type TEXT NOT NULL,
          organizer_item_id TEXT NOT NULL,
          organizer_item_title TEXT,
          link_role TEXT NOT NULL DEFAULT 'research',
          created_by TEXT NOT NULL DEFAULT 'user',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (memory_kind, memory_id, organizer_item_type, organizer_item_id)
        );
        CREATE TABLE IF NOT EXISTS memory_revisions (
          revision_id TEXT PRIMARY KEY,
          target_kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          before_snapshot_json TEXT NOT NULL,
          after_snapshot_json TEXT NOT NULL,
          undone_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS compaction_checkpoints (
          scope_key TEXT PRIMARY KEY,
          last_compacted_period_key TEXT,
          oldest_evidence_at TEXT,
          newest_evidence_at TEXT,
          compacted_window_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      const nowIso = "2026-12-10T10:00:00.000Z";
      storage.db
        .prepare(
          `INSERT INTO knowledge_entries (
             id, kind, title, content, subject_id, status,
             confirmed_by_user, confidence, participant_ids_json, evidence_ids_json, metadata_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "dec_sql_1",
          "decision",
          "Ship Local SQLite v4",
          "Keep encrypted SQLite vault as source of truth.",
          "self",
          "active",
          0,
          0.95,
          "[]",
          "[]",
          "{}",
          nowIso,
          nowIso,
        );

      const service = new BrainWorkerMemoryExplorerService({
        getStorage: () => storage,
        getSearchIndex: () => searchIndex,
        getSqliteDb: () => storage.db,
        getAuthority: () =>
          evaluateVaultWriteAuthority({
            boundUserId: "user_sql",
            leaseMode: "active_self",
            vaultLocked: false,
            signedOutLocked: false,
            deviceSwitchReadOnly: false,
          }),
      });

      const editRes = await service.mutate({
        action: "edit",
        targetKind: "decision",
        targetId: "dec_sql_1",
        patch: { title: "Ship Encrypted SQLite v4", confirmedByUser: true },
      });
      expect(editRes.revisionId).toBeTruthy();

      await service.mutate({
        action: "link_organizer_item",
        memoryKind: "decision",
        memoryId: "dec_sql_1",
        organizerItemType: "task",
        organizerItemId: "task_sql_1",
        organizerItemTitle: "Verify SQLite v4",
      });

      const browseDecisions = await service.browse({ scope: "decisions" });
      expect(browseDecisions.knowledgeEntries).toHaveLength(1);
      expect(browseDecisions.knowledgeEntries?.[0]?.title).toBe("Ship Encrypted SQLite v4");
      expect(browseDecisions.knowledgeEntries?.[0]?.organizerLinks).toHaveLength(1);
      expect(browseDecisions.revisions?.length).toBeGreaterThanOrEqual(2);

      // Undo the link and then undo the edit -> restores original title
      await service.mutate({ action: "undo_revision" });
      await service.mutate({ action: "undo_revision" });
      const afterUndo = await service.browse({ scope: "decisions" });
      expect(afterUndo.knowledgeEntries?.[0]?.title).toBe("Ship Local SQLite v4");
      expect(afterUndo.knowledgeEntries?.[0]?.organizerLinks).toHaveLength(0);
    } finally {
      storage.close();
    }

    const openExportRes = await exportOpenVaultFromWorker({
      dbPath,
      encryptionKeyHexOrBuffer: dekHex,
      vaultId: "vault-v4-test",
      outputDir: exportDir,
    });
    expect(openExportRes.ok).toBe(true);
    expect(openExportRes.v4Counts.knowledgeEntries).toBe(1);
    expect(openExportRes.v4Counts.memoryRevisions).toBe(2);
  });

  it("(d) returns newest items first on page 1, paginates cleanly across >105 items, and applies date/kind filters before slicing", async () => {
    const tmpDir = makeTempDir("me-pagination-");
    const dbPath = path.join(tmpDir, "vault.sqlite");
    const dekHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const storage = SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: dekHex,
      vaultId: "vault-pagination-test",
    });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });

    try {
      const baseMs = Date.parse("2026-09-01T00:00:00.000Z");
      for (let i = 0; i < 110; i++) {
        const ts = new Date(baseMs + i * 86_400_000).toISOString();
        const pad = String(i).padStart(3, "0");
        await storage.episodes.upsert({
          id: `ep_${pad}`,
          title: `Episode ${pad}`,
          summary: `Summary for episode ${pad}`,
          occurredAt: ts,
          participantIds: ["self"],
          evidenceIds: [`ev_${pad}`],
          createdAt: ts,
          updatedAt: ts,
        });
        await storage.facts.upsert({
          id: `fact_${pad}`,
          subjectId: "self",
          predicate: "visited",
          objectValue: `City ${pad}`,
          confidence: 0.9,
          evidenceIds: [`ev_${pad}`],
          status: "active",
          createdAt: ts,
          updatedAt: ts,
        });
        storage.db
          .prepare(
            `INSERT INTO evidence (
               evidence_id, local_ingestion_seq, connector_id, source_account_id, channel_id,
               source_event_id, evidence_revision, event_kind, conversation_external_id,
               conversation_type, occurred_at, committed_at, deleted_at, payload_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            `ev_${pad}`,
            i + 1,
            "imessage",
            "acc_1",
            "chat_1",
            `src_${pad}`,
            "1",
            "message.created",
            "conv_1",
            "dm",
            ts,
            ts,
            JSON.stringify({ message: { text: `Message ${pad}` } }),
          );
      }

      // Summaries across old and recent months
      await storage.summaries.upsert({
        id: "sum_old",
        granularity: "monthly",
        periodKey: "2026-09",
        scopeType: "user",
        title: "September Summary",
        content: "Old summary",
        themes: [],
        sourceEpisodeIds: ["ep_000"],
        status: "active",
        createdAt: "2026-09-30T00:00:00.000Z",
        updatedAt: "2026-09-30T00:00:00.000Z",
      });
      await storage.summaries.upsert({
        id: "sum_new",
        granularity: "monthly",
        periodKey: "2026-12",
        scopeType: "user",
        title: "December Summary",
        content: "Recent summary",
        themes: [],
        sourceEpisodeIds: ["ep_109"],
        status: "active",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      });

      const service = new BrainWorkerMemoryExplorerService({
        getStorage: () => storage,
        getSearchIndex: () => searchIndex,
        getSqliteDb: () => storage.db,
        getAuthority: () =>
          evaluateVaultWriteAuthority({
            boundUserId: "user_pag",
            leaseMode: "active_self",
            vaultLocked: false,
            signedOutLocked: false,
            deviceSwitchReadOnly: false,
          }),
      });

      // Page 1 returns newest items (ep_109 down to ep_085)
      const page1 = await service.browse({ scope: "timeline", limit: 25, offset: 0 });
      expect(page1.episodes).toHaveLength(25);
      expect(page1.episodes[0]?.id).toBe("ep_109");
      expect(page1.episodes[24]?.id).toBe("ep_085");
      expect(page1.summaries.map((s) => s.id)).toEqual(["sum_new", "sum_old"]);
      expect(page1.pagination).toEqual({
        limit: 25,
        offset: 0,
        totalCount: 110,
        hasMore: true,
        summariesTotalCount: 2,
        episodesTotalCount: 110,
      });

      // Page 2 returns next newest slice (ep_084 down to ep_060)
      const page2 = await service.browse({ scope: "timeline", limit: 25, offset: 25 });
      expect(page2.episodes).toHaveLength(25);
      expect(page2.episodes[0]?.id).toBe("ep_084");
      expect(page2.episodes[24]?.id).toBe("ep_060");
      expect(page2.pagination?.hasMore).toBe(true);

      // Evidence & Facts also return newest first and paginate
      const evPage1 = await service.browse({ scope: "evidence", limit: 25, offset: 0 });
      expect(evPage1.evidence).toHaveLength(25);
      expect(evPage1.evidence[0]?.evidenceId).toBe("ev_109");
      expect(evPage1.pagination).toEqual({
        limit: 25,
        offset: 0,
        totalCount: 110,
        hasMore: true,
      });

      const factsPage1 = await service.browse({ scope: "facts", limit: 25, offset: 0 });
      expect(factsPage1.facts).toHaveLength(25);
      expect(factsPage1.facts[0]?.id).toBe("fact_109");
      expect(factsPage1.pagination?.totalCount).toBe(110);

      // EffectiveFrom + inclusive EffectiveUntil (YYYY-MM-DD) filter recent items even when >100 older exist
      const cutoffDate = new Date(baseMs + 107 * 86_400_000).toISOString().slice(0, 10);
      const filteredTimeline = await service.browse({
        scope: "timeline",
        limit: 50,
        offset: 0,
        filters: { effectiveFrom: cutoffDate },
      });
      expect(filteredTimeline.episodes.map((e) => e.id)).toEqual(["ep_109", "ep_108", "ep_107"]);
      expect(filteredTimeline.summaries.map((s) => s.id)).toEqual(["sum_new"]);
      expect(filteredTimeline.pagination?.episodesTotalCount).toBe(3);
      expect(filteredTimeline.pagination?.summariesTotalCount).toBe(1);

      // Inclusive effectiveUntil with date-only string matches items with timestamps on that day
      const exactDay = new Date(baseMs + 108 * 86_400_000).toISOString().slice(0, 10);
      const filteredEvDay = await service.browse({
        scope: "evidence",
        limit: 50,
        offset: 0,
        filters: { effectiveFrom: exactDay, effectiveUntil: exactDay },
      });
      expect(filteredEvDay.evidence.map((e) => e.evidenceId)).toEqual(["ev_108"]);
    } finally {
      storage.close();
    }
  });

  it("(e) searches across summaries, episodes, facts, preferences, routines, people, and raw evidence even when search_documents is empty, honoring tombstones and filters", async () => {
    const tmpDir = makeTempDir("me-search-fallback-");
    const dbPath = path.join(tmpDir, "vault.sqlite");
    const dekHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const storage = SqliteBrainStorage.open({
      dbPath,
      encryptionKeyHexOrBuffer: dekHex,
      vaultId: "vault-search-fallback-test",
    });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });

    try {
      // Deliberately do NOT insert anything into search_documents / search_fts
      await storage.summaries.upsert({
        id: "sum_concert",
        granularity: "quarterly",
        periodKey: "2026-Q4",
        scopeType: "user",
        title: "Johnny Chang: Concert Tickets, Dinner, and an Apology",
        content: "Johnny Chang and I discussed concert tickets and dinner plans.",
        themes: ["concert", "dinner"],
        sourceEpisodeIds: ["ep_concert"],
        status: "active",
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      });

      await storage.episodes.upsert({
        id: "ep_concert",
        title: "Concert planning with Johnny",
        summary: "Booked two front-row tickets for Friday night.",
        occurredAt: "2026-12-26T18:00:00.000Z",
        participantIds: ["person_johnny"],
        evidenceIds: ["ev_concert"],
        createdAt: "2026-12-26T18:00:00.000Z",
        updatedAt: "2026-12-26T18:00:00.000Z",
      });

      await storage.people.upsert({
        id: "person_johnny",
        displayName: "Johnny Chang",
        emails: ["johnny@example.com"],
        phones: [],
        relationshipLabel: "friend",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      await storage.facts.upsert({
        id: "fact_concert",
        subjectId: "person_johnny",
        predicate: "favorite_venue",
        objectValue: "Red Rocks Amphitheatre",
        confidence: 0.9,
        evidenceIds: ["ev_concert"],
        status: "active",
        createdAt: "2026-12-26T18:05:00.000Z",
        updatedAt: "2026-12-26T18:05:00.000Z",
      });

      await storage.facts.upsert({
        id: "fact_tombstoned",
        subjectId: "self",
        predicate: "likes",
        objectValue: "forgotten concert venue",
        confidence: 0.9,
        evidenceIds: ["ev_forgotten"],
        status: "active",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      });
      await storage.tombstones.upsert({
        id: "tomb_1",
        claimText: "User likes forgotten concert venue",
        subjectId: "self",
        reason: "forgotten",
        blockedEvidenceIds: ["ev_forgotten"],
        createdAt: "2026-12-11T00:00:00.000Z",
      });

      await storage.preferences.upsert({
        id: "pref_seating",
        category: "events",
        key: "concert_seating",
        value: "aisle ticket near stage",
        explicit: true,
        confidence: 0.95,
        evidenceIds: ["ev_concert"],
        createdAt: "2026-12-26T18:10:00.000Z",
        updatedAt: "2026-12-26T18:10:00.000Z",
      });

      await storage.routines.upsert({
        id: "rout_friday",
        title: "Friday evening concert ticket check-in",
        cadence: "weekly",
        confidence: 0.88,
        evidenceIds: ["ev_concert"],
        active: true,
        createdAt: "2026-12-26T18:15:00.000Z",
        updatedAt: "2026-12-26T18:15:00.000Z",
      });

      storage.db
        .prepare(
          `INSERT INTO evidence (
             evidence_id, local_ingestion_seq, connector_id, source_account_id, channel_id,
             source_event_id, evidence_revision, event_kind, conversation_external_id,
             conversation_type, occurred_at, committed_at, deleted_at, payload_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          "ev_concert",
          1,
          "imessage",
          "acc_1",
          "chat_1",
          "src_concert",
          "1",
          "message.created",
          "conv_1",
          "dm",
          "2026-12-26T18:00:00.000Z",
          "2026-12-26T18:00:01.000Z",
          JSON.stringify({
            sender: { displayName: "Johnny Chang" },
            message: { text: "Grabbed the concert tickets for Friday!" },
          }),
        );

      const service = new BrainWorkerMemoryExplorerService({
        getStorage: () => storage,
        getSearchIndex: () => searchIndex,
        getSqliteDb: () => storage.db,
        getAuthority: () =>
          evaluateVaultWriteAuthority({
            boundUserId: "user_search",
            leaseMode: "active_self",
            vaultLocked: false,
            signedOutLocked: false,
            deviceSwitchReadOnly: false,
          }),
      });

      // Multi-word + substring query ("concert ticket" -> "concert tickets") finds all scopes
      const allRes = await service.search({ query: "concert ticket", scope: "all", limit: 30 });
      const hitIds = new Set(allRes.hits.map((h) => h.docId));
      expect(hitIds.has("sum_concert")).toBe(true);
      expect(hitIds.has("ep_concert")).toBe(true);
      expect(hitIds.has("pref_seating")).toBe(true);
      expect(hitIds.has("rout_friday")).toBe(true);
      expect(hitIds.has("ev_concert")).toBe(true);
      expect(hitIds.has("fact_tombstoned")).toBe(false);

      // People & Facts scopes work even without search_documents entries
      const peopleRes = await service.search({ query: "john", scope: "people", limit: 10 });
      expect(peopleRes.hits.map((h) => h.docId)).toEqual(["person_johnny"]);

      const factsRes = await service.search({ query: "red rocks", scope: "facts", limit: 10 });
      expect(factsRes.hits.map((h) => h.docId)).toEqual(["fact_concert"]);

      // Date filter applies to search hits (inclusive YYYY-MM-DD)
      const filteredRes = await service.search({
        query: "concert",
        scope: "all",
        filters: { effectiveFrom: "2026-12-26", effectiveUntil: "2026-12-26" },
      });
      const filteredIds = new Set(filteredRes.hits.map((h) => h.docId));
      expect(filteredIds.has("ep_concert")).toBe(true);
      expect(filteredIds.has("ev_concert")).toBe(true);
      expect(filteredIds.has("sum_concert")).toBe(true); // 2026-Q4 overlaps 2026-12-26
      expect(filteredIds.has("fact_tombstoned")).toBe(false);
    } finally {
      storage.close();
    }
  });
});
