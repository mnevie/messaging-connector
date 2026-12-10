import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteBrainStorage, SqliteSearchIndex } from "@mnevie/brain-storage-sqlite";
import { StubInferencePort } from "@mnevie/brain-ports/stubs";
import {
  BrainWorkerMemoryExplorerService,
  evaluateVaultWriteAuthority,
} from "./brain-worker-memory-explorer.js";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { createBrainWorkerController } from "./brain-worker.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mnevie-gate2-reg-"): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

function seedV4Tables(storage: SqliteBrainStorage): void {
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
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MNE-692 Gate 2 Reproducible Regressions (desktop-692)", () => {
  it("retarget_organizer_link and undo_revision work on SQLite Vault without PK collision on link_id", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "vault.sqlite");
    const dekHex = Buffer.alloc(32, 0x11).toString("hex");
    const storage = SqliteBrainStorage.open({ dbPath, encryptionKeyHexOrBuffer: dekHex });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });
    seedV4Tables(storage);

    try {
      const nowIso = "2026-12-10T10:00:00.000Z";
      storage.db
        .prepare(
          `INSERT INTO knowledge_entries (
             id, kind, title, content, subject_id, status, confirmed_by_user,
             confidence, participant_ids_json, evidence_ids_json, metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("dec_1", "decision", "D1", "C1", "self", "active", 0, 0.9, "[]", "[]", "{}", nowIso, nowIso);

      const service = new BrainWorkerMemoryExplorerService({
        getStorage: () => storage,
        getSearchIndex: () => searchIndex,
        getSqliteDb: () => storage.db,
        getAuthority: () =>
          evaluateVaultWriteAuthority({
            boundUserId: "user_1",
            leaseMode: "active_self",
            vaultLocked: false,
            signedOutLocked: false,
            deviceSwitchReadOnly: false,
          }),
      });

      const linkRes = await service.mutate({
        action: "link_organizer_item",
        memoryKind: "decision",
        memoryId: "dec_1",
        organizerItemType: "task",
        organizerItemId: "task_1",
        organizerItemTitle: "Task 1",
        linkRole: "research",
      });

      const retargetRes = await service.mutate({
        action: "retarget_organizer_link",
        linkId: linkRes.link!.linkId,
        organizerItemType: "event",
        organizerItemId: "event_2",
        organizerItemTitle: "Event 2",
        linkRole: "outcome",
      });
      expect(retargetRes.link?.organizerItemId).toBe("event_2");

      await service.mutate({ action: "undo_revision", revisionId: retargetRes.revisionId });
      const linksAfterUndo = (await service.browse({ scope: "links" })).links ?? [];
      expect(linksAfterUndo).toHaveLength(1);
      expect(linksAfterUndo[0]?.organizerItemId).toBe("task_1");
    } finally {
      storage.close();
    }
  });

  it("undo of link_organizer_item updating an existing link restores prior role instead of deleting the link", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "vault-link-dup.sqlite");
    const dekHex = Buffer.alloc(32, 0x12).toString("hex");
    const storage = SqliteBrainStorage.open({ dbPath, encryptionKeyHexOrBuffer: dekHex });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });
    seedV4Tables(storage);

    try {
      const nowIso = "2026-12-10T10:00:00.000Z";
      storage.db
        .prepare(
          `INSERT INTO knowledge_entries (
             id, kind, title, content, subject_id, status, confirmed_by_user,
             confidence, participant_ids_json, evidence_ids_json, metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("dec_1", "decision", "D1", "C1", "self", "active", 0, 0.9, "[]", "[]", "{}", nowIso, nowIso);

      const service = new BrainWorkerMemoryExplorerService({
        getStorage: () => storage,
        getSearchIndex: () => searchIndex,
        getSqliteDb: () => storage.db,
        getAuthority: () =>
          evaluateVaultWriteAuthority({
            boundUserId: "user_1",
            leaseMode: "active_self",
            vaultLocked: false,
            signedOutLocked: false,
            deviceSwitchReadOnly: false,
          }),
      });

      await service.mutate({
        action: "link_organizer_item",
        memoryKind: "decision",
        memoryId: "dec_1",
        organizerItemType: "task",
        organizerItemId: "task_1",
        linkRole: "research",
      });
      const second = await service.mutate({
        action: "link_organizer_item",
        memoryKind: "decision",
        memoryId: "dec_1",
        organizerItemType: "task",
        organizerItemId: "task_1",
        linkRole: "outcome",
      });
      await service.mutate({ action: "undo_revision", revisionId: second.revisionId });
      const links = (await service.browse({ scope: "links" })).links ?? [];
      expect(links).toHaveLength(1);
      expect(links[0]?.linkRole).toBe("research");
    } finally {
      storage.close();
    }
  });

  it("rejects cyclic merge or deduplicates supersession chain in getDecisionTrace", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "vault-merge.sqlite");
    const dekHex = Buffer.alloc(32, 0x13).toString("hex");
    const storage = SqliteBrainStorage.open({ dbPath, encryptionKeyHexOrBuffer: dekHex });
    const searchIndex = new SqliteSearchIndex({ db: storage.db });
    seedV4Tables(storage);

    const pushProfileSpy = vi.fn(async () => ({ accepted: true, profileRevision: 1 }));
    const service = new BrainWorkerMemoryExplorerService({
      getStorage: () => storage,
      getSearchIndex: () => searchIndex,
      getSqliteDb: () => storage.db,
      getOrganizer: () => ({ pushDerivedProfile: pushProfileSpy } as never),
      getAuthority: () =>
        evaluateVaultWriteAuthority({
          boundUserId: "user_1",
          leaseMode: "active_self",
          vaultLocked: false,
          signedOutLocked: false,
          deviceSwitchReadOnly: false,
        }),
    });

    try {
      const nowIso = "2026-12-10T10:00:00.000Z";
      storage.db
        .prepare(
          `INSERT INTO knowledge_entries (
             id, kind, title, content, subject_id, status, confirmed_by_user,
             confidence, participant_ids_json, evidence_ids_json, metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("dec_a", "decision", "A", "A", "self", "active", 0, 0.9, "[]", '["ev_1"]', "{}", nowIso, nowIso);
      storage.db
        .prepare(
          `INSERT INTO knowledge_entries (
             id, kind, title, content, subject_id, status, confirmed_by_user,
             confidence, participant_ids_json, evidence_ids_json, metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("dec_b", "decision", "B", "B", "self", "active", 0, 0.9, "[]", '["ev_2"]', "{}", nowIso, nowIso);

      await service.mutate({
        action: "merge",
        targetKind: "decision",
        primaryId: "dec_a",
        secondaryId: "dec_b",
      });
      await expect(
        service.mutate({
          action: "merge",
          targetKind: "decision",
          primaryId: "dec_b",
          secondaryId: "dec_a",
        }),
      ).rejects.toThrow(/superseded|cyclic/i);
      const traceA = await service.getDecisionTrace("dec_a");
      expect(traceA.whatReplacedIt.chain.length).toBeLessThanOrEqual(2);
      const chainIds = traceA.whatReplacedIt.chain.map((entry) => entry.id);
      expect(new Set(chainIds).size).toBe(chainIds.length);
    } finally {
      storage.close();
    }
  });

  it("allows get_decision_trace through BrainWorkerHost in read-only (accountless/unleased) mode", async () => {
    const vaultDir = makeTempDir("mnevie-gate2-host-");
    const { hostTransport, workerPort } = createInMemoryWorkerPair();
    const ctrl = createBrainWorkerController(workerPort, {
      inference: new StubInferencePort(),
    });
    const host = new BrainWorkerHost({ transport: hostTransport });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-ro-trace",
        vaultDir,
        useSqliteVault: true,
      });

      const auth = await host.memoryExplorerGetAuthority();
      expect(auth.isReadOnly).toBe(true);

      const res = await host.memoryExplorerMutate({
        action: "get_decision_trace",
        decisionId: "dec_missing",
      });
      expect(res.action).toBe("get_decision_trace");
    } finally {
      await host.stop();
      ctrl.dispose();
    }
  });
});
