import crypto from "node:crypto";
import type {
  ConnectorPluginContext,
  IncomingChatFilterApi,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  NormalizedIncomingEvent,
} from "@mnevie/connector-core";
import type {
  ConnectorActionResult,
  ConnectorSnapshot,
  IncomingFilterState,
} from "@mnevie/connector-core/ui";
import type { SanitizedDiagnosticsSnapshot } from "@mnevie/connector-kit/diagnostics";
import { z } from "zod";
import { verifyAppPasswordConnection } from "./auth/app-password.js";
import {
  MicrosoftOAuthError,
  pollMicrosoftDeviceCodeOnce,
  refreshMicrosoftOAuthToken,
  runMicrosoftDesktopPkceFlow,
  startMicrosoftDeviceCodeFlow,
  type StartedMicrosoftDeviceFlow,
} from "./auth/microsoft-oauth.js";
import { resolveMicrosoftOAuthClientId } from "./auth/oauth-config.js";
import {
  EmailSecretStore,
  type MicrosoftOAuthSecret,
} from "./auth/secret-store.js";
import {
  EMAIL_PROVIDER_PRESETS,
  type LookupAllFn,
  discoverImapEndpointForEmail,
  validateImapHostAndTls,
} from "./presets.js";
import {
  isFolderSyncEligible,
  syncEmailAccountOnce,
} from "./sync/folder-sync-worker.js";
import {
  ImapFlowClientAdapter,
  type ImapAuthParams,
  type ImapClientAdapter,
} from "./sync/imap-client-adapter.js";
import { EmailSyncStateStore } from "./sync/state-store.js";
import type {
  EmailAccountConfig,
  EmailAccountPublicView,
  EmailIncomingConfig,
  EmailPendingDeviceCodeFlow,
  EmailProviderId,
} from "./types.js";
import { buildEmailConnectorSnapshot } from "./ui-view.js";

const ConnectImapPayloadSchema = z.object({
  provider: z.enum([
    "gmail",
    "icloud",
    "microsoft",
    "fastmail",
    "yahoo",
    "proton_bridge",
    "custom",
  ]),
  email: z.string().email(),
  password: z.string().min(1),
  imapHost: z.string().optional(),
  imapPort: z.coerce.number().int().min(1).max(65535).optional(),
  secure: z.boolean().optional(),
  allowLoopbackBridge: z.boolean().optional(),
  syncMode: z.enum(["selected_folders", "inbox_filtered"]).optional(),
  selectedFolders: z.array(z.string().min(1)).optional(),
  backfillWindow: z.enum(["live_only", "24h", "7d"]).optional(),
  attachmentsEnabled: z.boolean().optional(),
  dropNewsletters: z.boolean().optional(),
  dailyCap: z.coerce.number().int().min(25).max(500).optional(),
});

const UpdateSettingsPayloadSchema = z.object({
  accountId: z.string().min(1),
  syncMode: z.enum(["selected_folders", "inbox_filtered"]).optional(),
  selectedFolders: z.array(z.string().min(1)).optional(),
  excludedSenders: z.array(z.string().min(1)).optional(),
  backfillWindow: z.enum(["live_only", "24h", "7d"]).optional(),
  attachmentsEnabled: z.boolean().optional(),
  dropNewsletters: z.boolean().optional(),
  dailyCap: z.coerce.number().int().min(25).max(500).optional(),
});

export interface EmailIncomingDeps {
  imapAdapter?: ImapClientAdapter;
  fetchImpl?: typeof fetch;
  now?: () => number;
  lookupAll?: LookupAllFn;
}

export class EmailIncomingInstance implements IncomingConnectorInstance {
  private readonly ctx: ConnectorPluginContext<EmailIncomingConfig>;
  private readonly secretStore: EmailSecretStore;
  private readonly stateStore: EmailSyncStateStore;
  private readonly imapAdapter: ImapClientAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly lookupAll?: LookupAllFn;

  private readonly stateListeners = new Set<(snapshot: ConnectorSnapshot) => void>();
  private readonly eventListeners = new Set<
    (events: readonly NormalizedIncomingEvent[]) => void | Promise<void>
  >();
  private readonly refreshInFlight = new Map<string, Promise<MicrosoftOAuthSecret>>();
  private readonly activeDeviceFlows = new Map<
    string,
    { flow: StartedMicrosoftDeviceFlow; view: EmailPendingDeviceCodeFlow }
  >();
  private pkceAbortController: AbortController | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncInFlight = false;
  private started = false;
  private stopped = false;
  private lastError: string | null = null;
  private lastSyncAtIso: string | null = null;

  readonly filters: IncomingChatFilterApi;

  constructor(
    ctx: ConnectorPluginContext<EmailIncomingConfig>,
    deps: EmailIncomingDeps = {},
  ) {
    this.ctx = ctx;
    this.secretStore = new EmailSecretStore(ctx.secretStore);
    this.stateStore = new EmailSyncStateStore(ctx.paths.baseDir);
    this.imapAdapter = deps.imapAdapter ?? new ImapFlowClientAdapter();
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.lookupAll = deps.lookupAll;

    this.filters = {
      getFilterState: () => this.buildFilterState(),
      setFilterMode: async (mode) => {
        const accounts = this.stateStore.listAccounts();
        for (const acct of accounts) {
          this.stateStore.upsertAccount({
            ...acct,
            syncMode: mode === "opt_in" ? "selected_folders" : "inbox_filtered",
          });
        }
        this.emitStateChanged();
      },
      toggleChatExcluded: async (externalId, excluded) => {
        for (const acct of this.stateStore.listAccounts()) {
          const folders = this.stateStore.getFolders(acct.accountId);
          if (folders.some((f) => f.path === externalId)) {
            const set = new Set(acct.selectedFolders);
            if (excluded) {
              set.delete(externalId);
            } else {
              set.add(externalId);
            }
            this.stateStore.upsertAccount({
              ...acct,
              selectedFolders: [...set],
            });
          }
        }
        this.emitStateChanged();
      },
      toggleChatAttachments: async (_externalId, enabled) => {
        for (const acct of this.stateStore.listAccounts()) {
          this.stateStore.upsertAccount({
            ...acct,
            attachmentsEnabled: enabled,
          });
        }
        this.emitStateChanged();
      },
      refreshChats: async () => {
        await this.syncAllAccounts();
      },
    };
  }

  private buildFilterState(): IncomingFilterState {
    const accounts = this.stateStore.listAccounts();
    const first = accounts[0];
    if (!first) {
      return {
        filterMode: "opt_in",
        includedCount: 0,
        excludedCount: 0,
        chats: [],
      };
    }
    const folders = this.stateStore
      .getFolders(first.accountId)
      .filter(isFolderSyncEligible);
    const selectedSet = new Set(first.selectedFolders);
    const chats = folders.map((f) => ({
      externalId: f.path,
      displayName: f.name,
      isGroup: false,
      excluded:
        first.syncMode === "selected_folders" ? !selectedSet.has(f.path) : false,
      attachmentsEnabled: first.attachmentsEnabled,
    }));
    const includedCount = chats.filter((c) => !c.excluded).length;
    return {
      filterMode: first.syncMode === "selected_folders" ? "opt_in" : "opt_out",
      includedCount,
      excludedCount: chats.length - includedCount,
      chats,
    };
  }

  async start(): Promise<void> {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    const intervalMs = this.ctx.config.pollIntervalMs ?? 5 * 60_000;
    if (intervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.syncAllAccounts().catch((err) => {
          this.ctx.onError(err);
        });
      }, intervalMs);
      this.pollTimer.unref?.();
    }
    this.emitStateChanged();
    if (this.stateStore.listAccounts().length > 0) {
      void this.syncAllAccounts().catch((err) => {
        this.ctx.onError(err);
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pkceAbortController) {
      this.pkceAbortController.abort();
      this.pkceAbortController = null;
    }
    this.emitStateChanged();
  }

  getPublicAccounts(): EmailAccountPublicView[] {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    return this.stateStore.listAccounts().map((acct) => ({
      ...acct,
      todayStats: this.stateStore.getDailyStats(acct.accountId, today),
      deferredCount: this.stateStore.listDeferredForAccount(acct.accountId).length,
      availableFolders: this.stateStore.getFolders(acct.accountId),
    }));
  }

  getSnapshot(): ConnectorSnapshot {
    const pendingFlow =
      Array.from(this.activeDeviceFlows.values()).find(
        (entry) => entry.view.status === "pending",
      )?.view ?? null;

    return buildEmailConnectorSnapshot({
      started: this.started && !this.stopped,
      accounts: this.getPublicAccounts(),
      pendingDeviceFlow: pendingFlow,
      lastError: this.lastError,
      lastSyncAtIso: this.lastSyncAtIso,
    });
  }

  onStateChanged(listener: (snapshot: ConnectorSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onEvents(
    listener: (events: readonly NormalizedIncomingEvent[]) => void | Promise<void>,
  ): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitStateChanged(): void {
    if (this.stateListeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of Array.from(this.stateListeners)) {
      try {
        listener(snap);
      } catch (err) {
        this.ctx.onError(err);
      }
    }
  }

  private async emitEvents(events: readonly NormalizedIncomingEvent[]): Promise<void> {
    if (events.length === 0) return;
    for (const listener of Array.from(this.eventListeners)) {
      await listener(events);
    }
  }

  private async resolveAuthForAccount(
    account: EmailAccountConfig,
  ): Promise<ImapAuthParams> {
    const stored = await this.secretStore.getAccountSecret(account.accountId);
    if (!stored) {
      throw new MicrosoftOAuthError(
        "requires_reconnect",
        "Stored credentials for this mailbox are missing. Please reconnect.",
      );
    }

    if (stored.kind === "app_password") {
      return {
        kind: "app_password",
        user: account.email,
        pass: stored.password,
      };
    }

    const nowMs = this.now();
    if (stored.expiresAtMs - nowMs > 5 * 60_000) {
      return {
        kind: "microsoft_oauth2",
        user: stored.accountEmail,
        accessToken: stored.accessToken,
      };
    }

    const inflight = this.refreshInFlight.get(account.accountId);
    if (inflight) {
      const refreshed = await inflight;
      return {
        kind: "microsoft_oauth2",
        user: refreshed.accountEmail,
        accessToken: refreshed.accessToken,
      };
    }

    const clientId = resolveMicrosoftOAuthClientId(this.ctx.config.microsoftClientId);
    const refreshPromise = refreshMicrosoftOAuthToken({
      clientId,
      secret: stored,
      fetchImpl: this.fetchImpl,
      now: this.now,
    }).then(async (nextSecret) => {
      await this.secretStore.setAccountSecret(account.accountId, nextSecret);
      return nextSecret;
    });

    this.refreshInFlight.set(account.accountId, refreshPromise);
    try {
      const refreshed = await refreshPromise;
      return {
        kind: "microsoft_oauth2",
        user: refreshed.accountEmail,
        accessToken: refreshed.accessToken,
      };
    } finally {
      this.refreshInFlight.delete(account.accountId);
    }
  }

  async syncAllAccounts(): Promise<{ syncedAccounts: number; processed: number }> {
    if (this.syncInFlight || this.stopped) {
      return { syncedAccounts: 0, processed: 0 };
    }
    this.syncInFlight = true;
    let syncedAccounts = 0;
    let processed = 0;

    try {
      const accounts = this.stateStore.listAccounts();
      for (const account of accounts) {
        if (account.paused || account.status === "paused") continue;
        if (account.status === "requires_reconnect") continue;

        try {
          const auth = await this.resolveAuthForAccount(account);
          const res = await syncEmailAccountOnce({
            account,
            auth,
            adapter: this.imapAdapter,
            stateStore: this.stateStore,
            emitEvents: (events) => this.emitEvents(events),
            now: this.now,
            onItemError: (err) => {
              this.ctx.logger.warn("email.item_parse_error", {
                accountId: account.accountId,
                error: err instanceof Error ? err.name : "parse_error",
              });
            },
          });

          const nowIso = new Date(this.now()).toISOString();
          this.lastSyncAtIso = nowIso;
          this.lastError = null;
          this.stateStore.upsertAccount({
            ...account,
            status: "connected",
            lastErrorCode: null,
            lastErrorMessage: null,
            lastSyncAtIso: nowIso,
          });
          syncedAccounts += 1;
          processed += res.processedCount;
        } catch (err) {
          const errCode =
            err instanceof MicrosoftOAuthError
              ? err.errorCode
              : "imap_sync_error";
          const nextStatus =
            errCode === "requires_reconnect" ? "requires_reconnect" : "error";
          const errMsg =
            err instanceof Error ? err.message : "Email sync failed.";
          this.lastError = errMsg;
          this.stateStore.upsertAccount({
            ...account,
            status: nextStatus,
            lastErrorCode: errCode,
            lastErrorMessage: errMsg,
          });
          this.ctx.logger.warn("email.account_sync_failed", {
            accountId: account.accountId,
            errorCode: errCode,
          });
        }
      }
    } finally {
      this.syncInFlight = false;
      this.emitStateChanged();
    }

    return { syncedAccounts, processed };
  }

  async invokeAction(
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult> {
    switch (actionId) {
      case "list_accounts":
      case "email_list_accounts": {
        return {
          ok: true,
          data: {
            accounts: this.getPublicAccounts(),
            presets: Object.values(EMAIL_PROVIDER_PRESETS),
          },
        };
      }

      case "autodiscover_imap": {
        const email = typeof payload?.email === "string" ? payload.email : "";
        const discovered = await discoverImapEndpointForEmail(email);
        return {
          ok: true,
          data: { discovered },
        };
      }

      case "connect_imap":
      case "email_connect_imap": {
        const parsed = ConnectImapPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          return {
            ok: false,
            errorCode: "invalid_payload",
            errorMessage: parsed.error.issues[0]?.message ?? "Invalid email setup payload.",
          };
        }
        const input = parsed.data;
        const preset = EMAIL_PROVIDER_PRESETS[input.provider as EmailProviderId];
        const host = (input.imapHost?.trim() || preset.imapHost).toLowerCase();
        const port = input.imapPort ?? preset.imapPort;
        const allowLoopbackBridge =
          input.allowLoopbackBridge ?? preset.allowLoopbackBridge;
        const secure = input.secure ?? (allowLoopbackBridge ? false : true);

        const probe = await verifyAppPasswordConnection({
          adapter: this.imapAdapter,
          provider: input.provider,
          host,
          port,
          secure,
          allowLoopbackBridge,
          email: input.email,
          password: input.password,
          lookupAll: this.lookupAll,
        });

        if (!probe.ok) {
          return {
            ok: false,
            errorCode: probe.errorCode,
            errorMessage: probe.errorMessage,
          };
        }

        const existing = this.stateStore
          .listAccounts()
          .find(
            (a) =>
              a.email.toLowerCase() === input.email.trim().toLowerCase() &&
              a.authKind === "app_password",
          );
        const accountId =
          existing?.accountId ?? `email_${crypto.randomUUID().slice(0, 12)}`;

        try {
          await this.secretStore.setAccountSecret(accountId, {
            kind: "app_password",
            password: input.password,
          });
        } catch (err) {
          return {
            ok: false,
            errorCode: "max_accounts_reached",
            errorMessage:
              err instanceof Error ? err.message : "Could not save mailbox credentials.",
          };
        }

        const defaultFolders = probe.folders
          .filter((f) => isFolderSyncEligible(f) && f.specialUse === "\\Inbox")
          .map((f) => f.path);
        const selectedFolders =
          input.selectedFolders && input.selectedFolders.length > 0
            ? input.selectedFolders
            : defaultFolders.length > 0
              ? defaultFolders
              : ["INBOX"];

        const account: EmailAccountConfig = {
          accountId,
          provider: input.provider,
          authKind: "app_password",
          email: input.email.trim().toLowerCase(),
          imapHost: host,
          imapPort: port,
          secure,
          allowLoopbackBridge,
          syncMode: input.syncMode ?? "selected_folders",
          selectedFolders,
          excludedSenders: existing?.excludedSenders ?? [],
          backfillWindow: input.backfillWindow ?? "24h",
          attachmentsEnabled: input.attachmentsEnabled ?? true,
          dropSecurityMail: true,
          dropNewsletters: input.dropNewsletters ?? true,
          dailyCap: input.dailyCap ?? this.ctx.config.defaultDailyCap ?? 150,
          paused: false,
          status: "connected",
          lastErrorCode: null,
          lastErrorMessage: null,
          lastSyncAtIso: null,
          createdAtIso: existing?.createdAtIso ?? new Date(this.now()).toISOString(),
        };

        this.stateStore.upsertAccount(account);
        this.stateStore.setFolders(accountId, probe.folders);
        this.emitStateChanged();

        return {
          ok: true,
          data: {
            account: this.getPublicAccounts().find((a) => a.accountId === accountId),
            folders: probe.folders,
          },
        };
      }

      case "start_microsoft_oauth":
      case "email_ms_oauth_start": {
        const clientId = resolveMicrosoftOAuthClientId(this.ctx.config.microsoftClientId);
        if (!clientId) {
          return {
            ok: false,
            errorCode: "microsoft_oauth_not_configured",
            errorMessage:
              "Microsoft Entra ID Client ID is not configured yet (see MNE-1033 / MICROSOFT_ENTRA_OAUTH_RUNBOOK.md).",
          };
        }

        const preferDeviceCode =
          payload?.mode === "device_code" || payload?.headless === true;

        if (preferDeviceCode) {
          try {
            const started = await startMicrosoftDeviceCodeFlow({
              clientId,
              fetchImpl: this.fetchImpl,
              now: this.now,
            });
            const flowId = `ms_dev_${crypto.randomUUID().slice(0, 12)}`;
            const view: EmailPendingDeviceCodeFlow = {
              flowId,
              userCode: started.userCode,
              verificationUri: started.verificationUri,
              ...(started.verificationUriComplete
                ? { verificationUriComplete: started.verificationUriComplete }
                : {}),
              expiresAtIso: started.expiresAtIso,
              intervalSec: started.intervalSec,
              status: "pending",
            };
            this.activeDeviceFlows.set(flowId, { flow: started, view });
            this.emitStateChanged();
            return { ok: true, data: { mode: "device_code", flow: view } };
          } catch (err) {
            return {
              ok: false,
              errorCode:
                err instanceof MicrosoftOAuthError
                  ? err.errorCode
                  : "device_code_start_failed",
              errorMessage:
                err instanceof Error
                  ? err.message
                  : "Failed to start Microsoft Device Code sign-in.",
            };
          }
        }

        // Desktop PKCE loopback flow
        if (this.pkceAbortController) {
          this.pkceAbortController.abort();
        }
        this.pkceAbortController = new AbortController();

        try {
          const secret = await runMicrosoftDesktopPkceFlow({
            clientId,
            openExternalUrl: (url) => this.ctx.openExternalUrl(url),
            fetchImpl: this.fetchImpl,
            now: this.now,
            signal: this.pkceAbortController.signal,
          });
          const acctView = await this.finalizeMicrosoftSecret(secret);
          return {
            ok: true,
            data: { mode: "pkce_loopback", account: acctView },
          };
        } catch (err) {
          return {
            ok: false,
            errorCode:
              err instanceof MicrosoftOAuthError ? err.errorCode : "oauth_failed",
            errorMessage:
              err instanceof Error ? err.message : "Microsoft sign-in failed.",
          };
        } finally {
          this.pkceAbortController = null;
        }
      }

      case "poll_microsoft_device_code":
      case "email_ms_oauth_poll": {
        const flowId = typeof payload?.flowId === "string" ? payload.flowId : "";
        const entry = this.activeDeviceFlows.get(flowId);
        if (!entry) {
          return {
            ok: false,
            errorCode: "device_flow_not_found",
            errorMessage: "Device code flow not found or already cancelled.",
          };
        }
        if (entry.view.status !== "pending") {
          return { ok: true, data: { flow: entry.view } };
        }

        const clientId = resolveMicrosoftOAuthClientId(this.ctx.config.microsoftClientId);
        try {
          const step = await pollMicrosoftDeviceCodeOnce({
            clientId,
            deviceCode: entry.flow.deviceCode,
            currentIntervalSec: entry.view.intervalSec,
            fetchImpl: this.fetchImpl,
            now: this.now,
          });
          if (step.status === "pending") {
            entry.view.intervalSec = step.nextIntervalSec;
            return { ok: true, data: { flow: entry.view } };
          }
          if (step.status !== "authorized") {
            entry.view.status = step.status;
            entry.view.errorMessage = step.message;
            this.emitStateChanged();
            return { ok: true, data: { flow: entry.view } };
          }
          entry.view.status = "authorized";
          const account = await this.finalizeMicrosoftSecret(step.secret);
          entry.view.accountId = account.accountId;
          this.emitStateChanged();
          return { ok: true, data: { flow: entry.view, account } };
        } catch (err) {
          entry.view.status = "error";
          entry.view.errorMessage =
            err instanceof Error ? err.message : "Device code polling failed.";
          this.emitStateChanged();
          return {
            ok: false,
            errorCode:
              err instanceof MicrosoftOAuthError ? err.errorCode : "device_code_poll_failed",
            errorMessage: entry.view.errorMessage,
          };
        }
      }

      case "cancel_microsoft_oauth":
      case "email_ms_oauth_cancel": {
        if (this.pkceAbortController) {
          this.pkceAbortController.abort();
          this.pkceAbortController = null;
        }
        const flowId = typeof payload?.flowId === "string" ? payload.flowId : "";
        if (flowId && this.activeDeviceFlows.has(flowId)) {
          const entry = this.activeDeviceFlows.get(flowId)!;
          entry.view.status = "cancelled";
          this.activeDeviceFlows.delete(flowId);
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "update_account_settings":
      case "email_update_settings": {
        const parsed = UpdateSettingsPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          return {
            ok: false,
            errorCode: "invalid_payload",
            errorMessage: parsed.error.issues[0]?.message ?? "Invalid settings update.",
          };
        }
        const existing = this.stateStore.getAccount(parsed.data.accountId);
        if (!existing) {
          return {
            ok: false,
            errorCode: "account_not_found",
            errorMessage: "Email account not found.",
          };
        }
        const updated: EmailAccountConfig = {
          ...existing,
          ...(parsed.data.syncMode !== undefined
            ? { syncMode: parsed.data.syncMode }
            : {}),
          ...(parsed.data.selectedFolders !== undefined
            ? { selectedFolders: parsed.data.selectedFolders }
            : {}),
          ...(parsed.data.excludedSenders !== undefined
            ? {
                excludedSenders: parsed.data.excludedSenders
                  .map((s) => s.trim().toLowerCase())
                  .filter(Boolean),
              }
            : {}),
          ...(parsed.data.backfillWindow !== undefined
            ? { backfillWindow: parsed.data.backfillWindow }
            : {}),
          ...(parsed.data.attachmentsEnabled !== undefined
            ? { attachmentsEnabled: parsed.data.attachmentsEnabled }
            : {}),
          dropSecurityMail: true,
          ...(parsed.data.dropNewsletters !== undefined
            ? { dropNewsletters: parsed.data.dropNewsletters }
            : {}),
          ...(parsed.data.dailyCap !== undefined
            ? { dailyCap: parsed.data.dailyCap }
            : {}),
        };
        this.stateStore.upsertAccount(updated);
        this.emitStateChanged();
        return {
          ok: true,
          data: {
            account: this.getPublicAccounts().find(
              (a) => a.accountId === updated.accountId,
            ),
          },
        };
      }

      case "sync_now":
      case "email_sync_now": {
        const res = await this.syncAllAccounts();
        return { ok: true, data: res };
      }

      case "pause":
      case "email_pause_account": {
        const accountId =
          typeof payload?.accountId === "string" ? payload.accountId : null;
        for (const acct of this.stateStore.listAccounts()) {
          if (!accountId || acct.accountId === accountId) {
            this.stateStore.upsertAccount({
              ...acct,
              paused: true,
              status: "paused",
            });
          }
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "resume":
      case "email_resume_account": {
        const accountId =
          typeof payload?.accountId === "string" ? payload.accountId : null;
        for (const acct of this.stateStore.listAccounts()) {
          if (!accountId || acct.accountId === accountId) {
            this.stateStore.upsertAccount({
              ...acct,
              paused: false,
              status: "connected",
            });
          }
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "disconnect":
      case "email_disconnect_account": {
        const accountId =
          typeof payload?.accountId === "string" ? payload.accountId : null;
        if (accountId) {
          await this.secretStore.deleteAccountSecret(accountId);
          this.stateStore.removeAccount(accountId);
        } else {
          await this.secretStore.wipeAllAccountSecrets();
          this.stateStore.wipeAll();
        }
        this.emitStateChanged();
        return { ok: true };
      }

      case "validate_host": {
        const host = typeof payload?.host === "string" ? payload.host : "";
        const port = Number(payload?.port ?? 993);
        const secure = payload?.secure !== false;
        const allowLoopbackBridge = payload?.allowLoopbackBridge === true;
        const res = validateImapHostAndTls({
          host,
          port,
          secure,
          allowLoopbackBridge,
        });
        return res.ok
          ? { ok: true, data: { host: res.normalizedHost } }
          : { ok: false, errorCode: res.errorCode, errorMessage: res.message };
      }

      default:
        return {
          ok: false,
          errorCode: "unknown_action",
          errorMessage: `Unknown email connector action: ${actionId}`,
        };
    }
  }

  private async finalizeMicrosoftSecret(
    secret: MicrosoftOAuthSecret,
  ): Promise<EmailAccountPublicView> {
    const preset = EMAIL_PROVIDER_PRESETS.microsoft;
    const folders = await this.imapAdapter.verifyAndListFolders({
      host: preset.imapHost,
      port: preset.imapPort,
      secure: preset.secure,
      auth: {
        kind: "microsoft_oauth2",
        user: secret.accountEmail,
        accessToken: secret.accessToken,
      },
      timeoutMs: 15_000,
    });

    const existing = this.stateStore
      .listAccounts()
      .find(
        (a) =>
          a.email.toLowerCase() === secret.accountEmail.toLowerCase() &&
          a.authKind === "microsoft_oauth2",
      );
    const accountId =
      existing?.accountId ?? `email_${crypto.randomUUID().slice(0, 12)}`;

    await this.secretStore.setAccountSecret(accountId, secret);

    const inboxFolder = folders.find(
      (f) => isFolderSyncEligible(f) && f.specialUse === "\\Inbox",
    );
    const account: EmailAccountConfig = {
      accountId,
      provider: "microsoft",
      authKind: "microsoft_oauth2",
      email: secret.accountEmail,
      imapHost: preset.imapHost,
      imapPort: preset.imapPort,
      secure: preset.secure,
      allowLoopbackBridge: false,
      syncMode: existing?.syncMode ?? "selected_folders",
      selectedFolders: existing?.selectedFolders ?? [inboxFolder?.path ?? "INBOX"],
      excludedSenders: existing?.excludedSenders ?? [],
      backfillWindow: existing?.backfillWindow ?? "24h",
      attachmentsEnabled: existing?.attachmentsEnabled ?? true,
      dropSecurityMail: existing?.dropSecurityMail ?? true,
      dropNewsletters: existing?.dropNewsletters ?? true,
      dailyCap: existing?.dailyCap ?? this.ctx.config.defaultDailyCap ?? 150,
      paused: false,
      status: "connected",
      lastErrorCode: null,
      lastErrorMessage: null,
      lastSyncAtIso: existing?.lastSyncAtIso ?? null,
      createdAtIso: existing?.createdAtIso ?? new Date(this.now()).toISOString(),
    };

    this.stateStore.upsertAccount(account);
    this.stateStore.setFolders(accountId, folders);
    this.emitStateChanged();

    return this.getPublicAccounts().find((a) => a.accountId === accountId)!;
  }

  async exportDiagnostics(): Promise<SanitizedDiagnosticsSnapshot> {
    const accounts = this.getPublicAccounts();
    const rawStatus = this.getSnapshot().status;
    const diagStatus = rawStatus === "connecting" ? "reconnecting" : rawStatus === "unavailable" ? "disconnected" : rawStatus;
    const totalDeferred = accounts.reduce((s, a) => s + a.deferredCount, 0);
    return {
      schemaVersion: "1.0",
      appId: this.ctx.connectorId,
      clientVersion: this.ctx.appVersion,
      platform: this.ctx.platform,
      osRelease: this.ctx.platformInfo.osRelease,
      arch: this.ctx.platformInfo.arch,
      deviceId: null,
      installationId: null,
      generation: 0,
      status: diagStatus,
      errorCode: this.lastError ? "email_sync_error" : null,
      counters: {
        queuedEvents: totalDeferred,
        quarantinedEvents: 0,
        uploadedEvents: accounts.reduce(
          (s, a) => s + a.todayStats.processedCount,
          0,
        ),
        failedBatches: accounts.filter((a) => a.status === "error").length,
        queueAgeSec: 0,
        queueOverflow: false,
        unrecoverableGap: false,
      },
      recentReceipts: [],
      recentErrors: [],
      generatedAt: new Date(this.now()).toISOString(),
    };
  }
}

export const emailIncomingPlugin: IncomingConnectorPlugin<EmailIncomingConfig> = {
  manifest: {
    apiVersion: "1.0",
    id: "email",
    direction: "incoming",
    displayName: "Email",
    subtitle: "Direct local IMAP & Microsoft OAuth2 mailboxes",
    platforms: ["macos", "windows", "linux"],
    capabilities: {
      chatFilters: true,
      attachments: true,
      syncWindow: true,
      diagnostics: true,
      singleUserOnly: false,
      headlessSupported: true,
    },
    configSchema: {
      type: "object",
      properties: {
        microsoftClientId: {
          type: "string",
          title: "Microsoft Entra Public Client ID (optional override)",
        },
        pollIntervalMs: {
          type: "integer",
          title: "Fallback poll interval (ms)",
          minimum: 0,
          default: 300000,
        },
        defaultDailyCap: {
          type: "integer",
          title: "Default daily email cap",
          minimum: 25,
          maximum: 500,
          default: 150,
        },
      },
      additionalProperties: true,
    },
    defaultConfig: {
      pollIntervalMs: 300000,
      defaultDailyCap: 150,
    },
  },

  async create(
    ctx: ConnectorPluginContext<EmailIncomingConfig>,
  ): Promise<EmailIncomingInstance> {
    return new EmailIncomingInstance(ctx);
  },
};

export const plugin = emailIncomingPlugin;
export default emailIncomingPlugin;
