import {
  AssistantDiscoveryService,
  type DiscoveredLocalAssistant,
  type ExternalAssistantProvider,
} from "./external-assistant-discovery.js";
import {
  BrokerAssistantJobExecutePayloadSchema,
  ExternalAssistantRunner,
  type BrokerAssistantJobExecutePayload,
} from "./external-assistant-runner.js";
import {
  ExternalAssistantApprovalStore,
  type ExternalAssistantApprovalRecord,
} from "./external-assistant-store.js";

export interface ExternalAssistantMergedItem {
  provider: ExternalAssistantProvider;
  displayName: string;
  cliBinary: string;
  installed: boolean;
  signedIn: boolean;
  statusLabel: string;
  cliVersion: string | null;
  accountLabel: string | null;
  approved: boolean;
  canFeedQa: boolean;
  canTaskDelegation: boolean;
}

export interface ExternalAssistantsStateSnapshot {
  assistants: ExternalAssistantMergedItem[];
  lastSyncedAtIso: string | null;
  syncError: string | null;
}

export class ExternalAssistantManager {
  private readonly discovery: AssistantDiscoveryService;
  private readonly store: ExternalAssistantApprovalStore;
  private readonly runner: ExternalAssistantRunner;
  private readonly getCloudAuth: () => {
    organizerBaseUrl: string | null;
    authToken: string | null;
    deviceId: string;
    writerGeneration: number;
  };
  private readonly fetchImpl: typeof fetch;
  private lastDiscovery: DiscoveredLocalAssistant[] = [];
  private lastSyncedAtIso: string | null = null;
  private syncError: string | null = null;

  constructor(options: {
    userDataDir?: string;
    getFilePath?: () => string;
    discovery?: AssistantDiscoveryService;
    store?: ExternalAssistantApprovalStore;
    runner?: ExternalAssistantRunner;
    getCloudAuth: () => {
      organizerBaseUrl: string | null;
      authToken: string | null;
      deviceId: string;
      writerGeneration: number;
    };
    fetchImpl?: typeof fetch;
  }) {
    this.discovery = options.discovery ?? new AssistantDiscoveryService();
    this.store =
      options.store ??
      new ExternalAssistantApprovalStore({
        userDataDir: options.userDataDir,
        getFilePath: options.getFilePath,
      });
    this.runner =
      options.runner ?? new ExternalAssistantRunner({ store: this.store });
    this.getCloudAuth = options.getCloudAuth;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async discoverAndGetState(options?: {
    syncIfApproved?: boolean;
  }): Promise<ExternalAssistantsStateSnapshot> {
    this.lastDiscovery = await this.discovery.discoverAll();
    if (options?.syncIfApproved) {
      const current = await this.getState();
      const hasApprovedInstalled = current.assistants.some((a) => a.approved && a.installed);
      if (hasApprovedInstalled || this.syncError) {
        await this.syncApprovedToCloud();
      }
    }
    return this.getState();
  }

  async getState(): Promise<ExternalAssistantsStateSnapshot> {
    if (this.lastDiscovery.length === 0) {
      this.lastDiscovery = await this.discovery.discoverAll();
    }
    const records = await this.store.getAll();
    const byProvider = new Map<ExternalAssistantProvider, ExternalAssistantApprovalRecord>(
      records.map((r) => [r.provider, r]),
    );

    const assistants: ExternalAssistantMergedItem[] = this.lastDiscovery.map((d) => {
      const rec = byProvider.get(d.provider);
      return {
        provider: d.provider,
        displayName: d.displayName,
        cliBinary: d.cliBinary,
        installed: d.installed,
        signedIn: d.signedIn,
        statusLabel: d.statusLabel,
        cliVersion: d.cliVersion,
        accountLabel: d.accountLabel,
        approved: rec?.approved ?? false,
        canFeedQa: rec?.canFeedQa ?? true,
        canTaskDelegation: rec?.canTaskDelegation ?? true,
      };
    });

    return {
      assistants,
      lastSyncedAtIso: this.lastSyncedAtIso,
      syncError: this.syncError,
    };
  }

  async setApproval(input: {
    provider: ExternalAssistantProvider;
    approved?: boolean;
    canFeedQa?: boolean;
    canTaskDelegation?: boolean;
  }): Promise<ExternalAssistantsStateSnapshot> {
    await this.store.setApproval(input);
    await this.syncApprovedToCloud();
    return this.getState();
  }

  private async putApprovedAssistants(
    auth: {
      organizerBaseUrl: string;
      authToken: string;
      deviceId: string;
      writerGeneration: number;
    },
    approvedAssistants: Array<{
      provider: ExternalAssistantProvider;
      displayName: string;
      canFeedQa: boolean;
      canTaskDelegation: boolean;
      metadata: {
        cliVersion: string | null;
        accountLabel: string | null;
      };
    }>,
  ): Promise<Response> {
    const baseUrl = auth.organizerBaseUrl.replace(/\/+$/, "");
    return this.fetchImpl(`${baseUrl}/api/mobile/brain/assistants`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${auth.authToken}`,
      },
      body: JSON.stringify({
        brainDeviceId: auth.deviceId,
        writerGeneration: auth.writerGeneration,
        approvedAssistants,
      }),
    });
  }

  /**
   * Syncs ONLY user-approved assistants to Cloud Organizer (`PUT /api/mobile/brain/assistants`).
   * Unapproved providers are never sent; toggling an assistant OFF revokes it on Cloud.
   */
  async syncApprovedToCloud(): Promise<void> {
    const auth = this.getCloudAuth();
    if (!auth.organizerBaseUrl || !auth.authToken) {
      return;
    }
    if (auth.writerGeneration < 1) {
      this.syncError = "Waiting for active Brain lease";
      return;
    }

    const state = await this.getState();
    const approvedAssistants = state.assistants
      .filter((a) => a.approved && a.installed)
      .map((a) => ({
        provider: a.provider,
        displayName: a.displayName,
        canFeedQa: a.canFeedQa,
        canTaskDelegation: a.canTaskDelegation,
        metadata: {
          cliVersion: a.cliVersion,
          accountLabel: a.accountLabel,
        },
      }));

    try {
      let res = await this.putApprovedAssistants(
        {
          organizerBaseUrl: auth.organizerBaseUrl,
          authToken: auth.authToken,
          deviceId: auth.deviceId,
          writerGeneration: auth.writerGeneration,
        },
        approvedAssistants,
      );

      if (res.status === 409) {
        const refreshedAuth = this.getCloudAuth();
        if (
          refreshedAuth.organizerBaseUrl &&
          refreshedAuth.authToken &&
          refreshedAuth.writerGeneration >= 1 &&
          (refreshedAuth.writerGeneration !== auth.writerGeneration ||
            refreshedAuth.deviceId !== auth.deviceId)
        ) {
          res = await this.putApprovedAssistants(
            {
              organizerBaseUrl: refreshedAuth.organizerBaseUrl,
              authToken: refreshedAuth.authToken,
              deviceId: refreshedAuth.deviceId,
              writerGeneration: refreshedAuth.writerGeneration,
            },
            approvedAssistants,
          );
        }
      }

      if (!res.ok) {
        let detail: string | null = null;
        try {
          const errJson = (await res.json()) as {
            error?: unknown;
            rejectedReason?: unknown;
          };
          if (typeof errJson.rejectedReason === "string" && errJson.rejectedReason.trim()) {
            detail = errJson.rejectedReason.trim();
          } else if (typeof errJson.error === "string" && errJson.error.trim()) {
            detail = errJson.error.trim();
          }
        } catch {
          // ignore non-JSON error responses
        }
        this.syncError = detail
          ? `Sync failed (HTTP ${res.status}: ${detail})`
          : `Sync failed (HTTP ${res.status})`;
        return;
      }

      this.syncError = null;
      this.lastSyncedAtIso = new Date().toISOString();

      const data = (await res.json()) as { queuedJobIds?: string[] };
      if (Array.isArray(data.queuedJobIds) && data.queuedJobIds.length > 0) {
        await this.drainQueuedJobs();
      }
    } catch (err) {
      this.syncError = err instanceof Error ? err.message : String(err);
    }
  }

  async drainQueuedJobs(): Promise<void> {
    const auth = this.getCloudAuth();
    if (!auth.organizerBaseUrl || !auth.authToken) return;
    const baseUrl = auth.organizerBaseUrl.replace(/\/+$/, "");
    try {
      const res = await this.fetchImpl(
        `${baseUrl}/api/mobile/brain/assistants/jobs/queued?deviceId=${encodeURIComponent(auth.deviceId)}&claim=true`,
        {
          headers: { authorization: `Bearer ${auth.authToken}` },
        },
      );
      if (!res.ok) return;
      const body = (await res.json()) as { jobs?: unknown[] };
      for (const rawJob of body.jobs ?? []) {
        const parsed = BrokerAssistantJobExecutePayloadSchema.safeParse(rawJob);
        if (!parsed.success) continue;
        void this.runPayloadAsync(parsed.data);
      }
    } catch {
      // ignore transient drain failures
    }
  }

  async handleBrokerJobExecute(
    rawPayload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const parsed = BrokerAssistantJobExecutePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          accepted: false,
          jobId:
            typeof rawPayload.jobId === "string"
              ? rawPayload.jobId
              : "00000000-0000-0000-0000-000000000000",
          errorCode: "invalid_schema",
          errorMessage: parsed.error.issues[0]?.message ?? "Invalid assistant job payload",
        },
      };
    }

    const gate = await this.runner.verifyCanExecute(parsed.data);
    if (!gate.ok) {
      return {
        status: 403,
        body: {
          accepted: false,
          jobId: parsed.data.jobId,
          errorCode: gate.code,
          errorMessage: gate.message,
        },
      };
    }

    // Kick off CLI execution asynchronously and return fast 202
    void this.runPayloadAsync(parsed.data);
    return {
      status: 202,
      body: {
        accepted: true,
        jobId: parsed.data.jobId,
        status: "running",
      },
    };
  }

  private async runPayloadAsync(payload: BrokerAssistantJobExecutePayload): Promise<void> {
    await this.runner.executeAndReport({
      payload,
      reportCompletion: async (result) => {
        const auth = this.getCloudAuth();
        if (!auth.organizerBaseUrl || !auth.authToken) return;
        const baseUrl = auth.organizerBaseUrl.replace(/\/+$/, "");
        await this.fetchImpl(
          `${baseUrl}/api/mobile/brain/assistants/jobs/${result.jobId}/complete`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${auth.authToken}`,
            },
            body: JSON.stringify({
              status: result.status,
              replyMarkdown: result.replyMarkdown ?? null,
              errorCode: result.errorCode ?? null,
              errorMessage: result.errorMessage ?? null,
            }),
          },
        ).catch(() => null);
      },
    });
  }
}
