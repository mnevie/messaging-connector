import {
  CapabilityAuthorizer,
  InMemoryAppCapabilityGrantStore,
  InMemoryBrainContextQueryAdapter,
  LocalGraphTraversal,
  LocalHybridSearchEngine,
  LocalMcpHandlers,
  formatToolDefinitionForMcp,
  type AppCapability,
  type AppCapabilityGrantStore,
  type AppGrantRecord,
  type BrainContextQueryPort,
  type LocalMcpCallToolResult,
  type LocalMcpToolDefinition,
  type LocalMcpToolName,
  type VaultAccessState,
  type VaultAccessStateResolver,
} from "@mnevie/brain-context";
import type {
  BrainStoragePort,
  EmbeddingPort,
  SearchIndexPort,
  VaultCaptureEndpoint,
} from "@mnevie/brain-ports";
import type {
  SqliteAppCapabilityGrantStore,
  SqliteBrainStorage,
  SqliteContextQueryAdapter,
} from "@mnevie/brain-storage-sqlite";
import type { BrainStorageSqliteModule } from "./vault-backup-manager.js";

export interface BrainWorkerContextDeps {
  getStorage: () => BrainStoragePort;
  getSearchIndex: () => SearchIndexPort;
  getEmbeddingPort?: () => EmbeddingPort | undefined;
  isOnlineAndAuthenticated?: () => Promise<boolean> | boolean;
  getSqliteStorage?: () => SqliteBrainStorage | null;
  getSqliteModule?: () => BrainStorageSqliteModule | null;
  vaultCaptureEndpoint?: VaultCaptureEndpoint;
  resolveAccessState: VaultAccessStateResolver;
  grantStore?: AppCapabilityGrantStore;
  now?: () => number;
}

export class BrainWorkerContext {
  private readonly deps: BrainWorkerContextDeps;
  private readonly now: () => number;
  private readonly memoryGrantStore: InMemoryAppCapabilityGrantStore;
  private readonly inMemoryContextQueries = new InMemoryBrainContextQueryAdapter();

  private cachedSqliteStorage: SqliteBrainStorage | null = null;
  private cachedSqliteQueries: SqliteContextQueryAdapter | null = null;
  private cachedSqliteGrants: SqliteAppCapabilityGrantStore | null = null;

  constructor(deps: BrainWorkerContextDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.memoryGrantStore = new InMemoryAppCapabilityGrantStore({ now: this.now });
  }

  private getActiveSqlite(): SqliteBrainStorage | null {
    const sqlite = this.deps.getSqliteStorage?.() ?? null;
    const sqliteMod = this.deps.getSqliteModule?.() ?? null;
    if (sqlite !== this.cachedSqliteStorage) {
      this.cachedSqliteStorage = sqlite;
      if (sqlite && sqliteMod) {
        this.cachedSqliteQueries = new sqliteMod.SqliteContextQueryAdapter(sqlite.db);
        this.cachedSqliteGrants = new sqliteMod.SqliteAppCapabilityGrantStore(sqlite.db, {
          now: this.now,
        });
      } else {
        this.cachedSqliteQueries = null;
        this.cachedSqliteGrants = null;
      }
    }
    return sqlite;
  }

  getActiveContextQueries(): BrainContextQueryPort {
    this.getActiveSqlite();
    return (
      (this.cachedSqliteQueries as unknown as BrainContextQueryPort | null) ??
      this.inMemoryContextQueries
    );
  }

  getActiveGrantStore(): AppCapabilityGrantStore {
    if (this.deps.grantStore) {
      return this.deps.grantStore;
    }
    this.getActiveSqlite();
    return (
      (this.cachedSqliteGrants as unknown as AppCapabilityGrantStore | null) ??
      this.memoryGrantStore
    );
  }

  async syncGrantSnapshot(grant: AppGrantRecord): Promise<void> {
    const store = this.getActiveGrantStore();
    if (grant.revokedAt !== null) {
      await store.grantCapabilities({
        clientId: grant.clientId,
        appName: grant.appName,
        capabilities: grant.capabilities,
      });
      await store.revokeClient(grant.clientId);
      return;
    }
    await store.grantCapabilities({
      clientId: grant.clientId,
      appName: grant.appName,
      capabilities: grant.capabilities,
    });
  }

  async syncAllGrants(grants: readonly AppGrantRecord[]): Promise<void> {
    const store = this.getActiveGrantStore();
    const incomingIds = new Set(grants.map((g) => g.clientId));
    const existing = await store.listGrants();
    for (const prev of existing) {
      if (!incomingIds.has(prev.clientId) && prev.revokedAt === null) {
        await store.revokeClient(prev.clientId);
      }
    }
    for (const grant of grants) {
      await this.syncGrantSnapshot(grant);
    }
  }

  createAuthorizer(overrideGrant?: AppGrantRecord): CapabilityAuthorizer {
    const baseStore = this.getActiveGrantStore();
    const effectiveStore: AppCapabilityGrantStore = overrideGrant
      ? {
          grantCapabilities: (p) => baseStore.grantCapabilities(p),
          revokeClient: (id) => baseStore.revokeClient(id),
          revokeCapabilities: (id, caps) => baseStore.revokeCapabilities(id, caps),
          listGrants: () => baseStore.listGrants(),
          getGrant: async (id) => {
            if (id === overrideGrant.clientId) {
              return structuredClone(overrideGrant);
            }
            return baseStore.getGrant(id);
          },
        }
      : baseStore;

    return new CapabilityAuthorizer({
      store: effectiveStore,
      resolveAccessState: this.deps.resolveAccessState,
    });
  }

  createHybridSearchEngine(): LocalHybridSearchEngine {
    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const embeddingPort = this.deps.getEmbeddingPort?.();
    return new LocalHybridSearchEngine({
      searchIndex,
      embeddingPort,
      tombstones: storage.tombstones,
      facts: storage.facts,
      isOnlineAndAuthenticated: this.deps.isOnlineAndAuthenticated,
    });
  }

  createGraphTraversal(): LocalGraphTraversal {
    const storage = this.deps.getStorage();
    const searchIndex = this.deps.getSearchIndex();
    const contextQueries = this.getActiveContextQueries();
    return new LocalGraphTraversal({
      storage,
      searchIndex,
      contextQueries,
    });
  }

  createMcpHandlers(overrideGrant?: AppGrantRecord): LocalMcpHandlers {
    const storage = this.deps.getStorage();
    const hybridSearch = this.createHybridSearchEngine();
    const graphTraversal = this.createGraphTraversal();
    const authorizer = this.createAuthorizer(overrideGrant);
    const contextQueries = this.getActiveContextQueries();

    return new LocalMcpHandlers({
      storage,
      hybridSearch,
      graphTraversal,
      authorizer,
      contextQueries,
      vaultCaptureEndpoint: this.deps.vaultCaptureEndpoint,
      now: this.now,
    });
  }

  async resolveAccessState(): Promise<VaultAccessState> {
    return await this.deps.resolveAccessState();
  }

  async listAuthorizedTools(params: {
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<ReturnType<typeof formatToolDefinitionForMcp>[]> {
    const handlers = this.createMcpHandlers(params.grantSnapshot);
    const defs: LocalMcpToolDefinition[] = await handlers.listAuthorizedTools(params.clientId);
    return defs.map(formatToolDefinitionForMcp);
  }

  async invokeTool(params: {
    toolName: LocalMcpToolName;
    args: unknown;
    clientId: string;
    grantSnapshot?: AppGrantRecord;
  }): Promise<LocalMcpCallToolResult> {
    const handlers = this.createMcpHandlers(params.grantSnapshot);
    return await handlers.invoke(params.toolName, params.args, {
      clientId: params.clientId,
    });
  }

  async checkCapabilities(params: {
    clientId: string;
    requiredCapabilities: readonly AppCapability[];
    requiresWrite?: boolean;
    grantSnapshot?: AppGrantRecord;
  }) {
    const authorizer = this.createAuthorizer(params.grantSnapshot);
    return await authorizer.check({
      clientId: params.clientId,
      requiredCapabilities: params.requiredCapabilities,
      requiresWrite: params.requiresWrite,
    });
  }
}

export function createBrainWorkerContext(deps: BrainWorkerContextDeps): BrainWorkerContext {
  return new BrainWorkerContext(deps);
}
