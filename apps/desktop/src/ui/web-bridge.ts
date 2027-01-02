// Browser adapter calling ONLY the allowlisted `/api/v1/**` daemon Web API.
// Never exposes host filesystem paths, native file pickers, or generic plugin RPC dispatch.

export type AllowlistedConnectorAction =
  | "start"
  | "stop"
  | "pair_qr"
  | "pair_with_phone_code"
  | "disconnect"
  | "set_chat_filter"
  | "sync_now"
  | "email_list_accounts"
  | "email_connect_imap"
  | "email_ms_oauth_start"
  | "email_ms_oauth_poll"
  | "email_ms_oauth_cancel"
  | "email_update_settings"
  | "email_pause_account"
  | "email_resume_account"
  | "email_disconnect_account";

export type WebContentFreeDomain =
  | "health"
  | "connectors"
  | "profiles"
  | "backups"
  | "session";

export interface WebContentFreeHint {
  version: number;
  domain: WebContentFreeDomain;
  profileScope: "self" | "host";
  timestampIso: string;
}

export interface WebPickerProfile {
  profileId: string;
  displayName: string;
  avatarId: string;
}

export interface WebSessionSummary {
  sessionId: string;
  profileId: string;
  displayName: string;
  avatarId: string;
  role: "admin" | "member";
  sessionGeneration: number;
  authSource: string;
  expiresAtIso: string | null;
  idleTimeoutMs: number;
}

export interface WebAuthStatusResponse {
  ok: true;
  setupState: "unclaimed" | "claimed";
  mode: "single_user" | "family";
  hostKind: "desktop" | "headless";
  platform: "macos" | "windows" | "linux";
  listenerKind: "lan_direct" | "trusted_origin" | "loopback_http";
  lanEnabled: boolean;
  directHostname: string | null;
  session: WebSessionSummary | null;
  pickerProfiles: WebPickerProfile[];
}

export interface WebDeviceAuthStartResponse {
  ok: true;
  flowId: string;
  browserChallenge: string;
  verificationUri: string;
  verificationUriComplete: string;
  userCode: string;
  expiresAt: string;
  intervalSec: number;
  operationDigest?: string;
}

export interface WebLoginPollResponse {
  ok: true;
  session: WebSessionSummary;
  csrfToken: string;
  pickerProfiles: WebPickerProfile[];
}

export interface WebConnectorItem {
  manifest: {
    id: string;
    direction: "incoming" | "outgoing";
    displayName: string;
    subtitle: string;
    platforms: readonly string[];
    capabilities: {
      chatFilters?: boolean;
      attachments?: boolean;
      singleUserOnly?: boolean;
      headlessSupported?: boolean;
    };
  };
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
  status: string;
  statusLabel: string;
  pairingState?: {
    qrDataUrl?: string | null;
    phonePairingCode?: string | null;
    phoneNumberHint?: string | null;
    expiresAtIso?: string | null;
  };
  chatFilterMode?: "opt_out" | "opt_in";
  includedChatCount?: number;
  excludedChatCount?: number;
}

export interface WebUrgentWarning {
  code: string;
  severity: "warn" | "critical";
  title: string;
  summary: string;
}

export interface WebTemperatureSensor {
  sensorId: string;
  label: string;
  celsius: number | null;
  status: "ok" | "stale" | "unavailable";
  sampledAtIso: string | null;
}

export interface WebHostDiagnostics {
  versions: {
    daemonVersion: string;
    updaterVersion: string;
  };
  updater: {
    status: string;
    availableVersion: string | null;
    lastCheckAtIso: string | null;
    lastFailureReport: string | null;
    maintenanceWindow: {
      startHourUtc: number;
      durationHours: number;
      autoApply: boolean;
      updatedAtIso: string;
    } | null;
  };
  cloudConnectivity: {
    status: "connected" | "degraded" | "offline";
    lastCheckedAtIso: string;
  };
  tlsCertificate: {
    enabled: boolean;
    hostname: string | null;
    canServe: boolean;
    expiresAtIso: string | null;
    renewalDue: boolean;
    renewalStatus: "ok" | "due" | "error" | "not_configured";
    warning: string | null;
  };
  hostResources: {
    cpu: {
      loadRatio: number;
      coreCount: number;
      status: "nominal" | "moderate" | "critical";
    };
    memory: {
      pressure: "nominal" | "moderate" | "critical";
      totalBytes: number;
      freeBytes: number;
    };
    disk: {
      freeBytes: number;
      totalUsedBytes: number;
      captureFenced: boolean;
      growthBytesPerHour: number | null;
      estimatedHoursUntilFence: number | null;
      warningCode: "low_disk_space" | "disk_growth_warning" | null;
    };
    temperatureSensors: WebTemperatureSensor[];
  };
  profiles: Array<{
    profileId: string;
    displayName: string;
    role: "admin" | "member";
    status: string;
    runtimeState: string;
    quarantined: boolean;
    lastBackupOutcome: "succeeded" | "failed" | "not_configured" | "unknown";
    lastVerifiedBackupAtIso: string | null;
  }>;
}

export interface WebMeHealthView {
  overallStatus: "healthy" | "degraded" | "critical";
  urgentWarnings: WebUrgentWarning[];
  updatesDiagnosticsTarget: "updates_diagnostics";
  profileRuntime: {
    profileId: string;
    state: string;
    quarantined: boolean;
    captureFenced: boolean;
    lastError: string | null;
  };
  backupOutcome: {
    lastBackupOutcome: "succeeded" | "failed" | "not_configured" | "unknown";
    lastVerifiedBackupAtIso: string | null;
  };
  versions: WebHostDiagnostics["versions"];
  updater: WebHostDiagnostics["updater"];
  cloudConnectivity: WebHostDiagnostics["cloudConnectivity"];
  tlsCertificate: WebHostDiagnostics["tlsCertificate"];
  hostResources: WebHostDiagnostics["hostResources"];
}

export interface WebMeStateResponse {
  ok: true;
  profile: {
    profileId: string;
    displayName: string;
    avatarId: string;
    role: "admin" | "member";
    status: string;
    boundUserId: string | null;
  };
  runtimeMode: "single_user" | "family";
  hostKind: "desktop" | "headless";
  platform: "macos" | "windows" | "linux";
  runtime: {
    profileId: string;
    state: string;
    quarantined: boolean;
    captureFenced: boolean;
    lastError: string | null;
  };
  connectors: WebConnectorItem[];
  routes: Array<{ incomingId: string; outgoingId: string; enabled: boolean; status: string }>;
  pauseMode: "active" | "paused_processing" | "paused_all";
  localMcp: {
    available: boolean;
    running?: boolean;
    suspended?: boolean;
    reason?: string;
  };
  backups: {
    lastBackupOutcome: "succeeded" | "failed" | "not_configured" | "unknown";
    lastVerifiedBackupAtIso: string | null;
    autoBackupEnabled: boolean;
    deviceSwitchPending: boolean;
    incumbentDeviceLabel: string | null;
    stagedConsentExpiresAtIso: string | null;
  };
  health: WebMeHealthView;
}

export interface WebAdminOverviewResponse {
  ok: true;
  overview: {
    overallStatus: "healthy" | "degraded" | "critical";
    urgentWarnings: WebUrgentWarning[];
    profileCounts: {
      totalProfiles: number;
      maxProfiles: number;
      byState: Record<string, number>;
    };
    mode: "single_user" | "family";
    updatesDiagnosticsTarget: "updates_diagnostics";
  };
}

export interface WebOrganizerHandoffResponse {
  ok: true;
  expectedCanonicalUserId: string | null;
  expectedDisplayName: string;
  organizerOrigin: string;
  organizerUrl: string;
  tokenPassedInUrl: false;
  sharedBrowserSignOutHint: string;
}

export interface WebStagedRestoreResponse {
  ok: true;
  stagingHandle: string;
  uploadedBytes: number;
  inspection: {
    verified: boolean;
    archiveFormatVersion: number;
    vaultId: string;
    ownerAttestationMatch: boolean;
    evidenceCount: number;
    requiredDiskBytes: number;
    freeDiskBytes: number;
    hasEnoughDiskSpace: boolean;
    overwriteWarning: string;
    incumbentDeviceSwitchRequired: boolean;
    incumbentDeviceLabel: string | null;
    stagedConsentExpiresAtIso: string | null;
  };
  expiresAtIso: string;
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (ev: { data?: string }) => void): void;
  close(): void;
}

export interface WindowEventsLike {
  addEventListener(
    type: string,
    listener: (ev: { persisted?: boolean }) => void,
  ): void;
  removeEventListener?(
    type: string,
    listener: (ev: { persisted?: boolean }) => void,
  ): void;
}

export class WebApiBridgeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WebApiBridgeError";
    this.status = status;
    this.code = code;
  }
}

export interface DaemonWebBridgeOptions {
  baseOrigin?: string;
  fetchImpl?: typeof fetch;
  eventSourceFactory?: (url: string) => EventSourceLike;
  windowEvents?: WindowEventsLike;
}

/**
 * Browser-side adapter for the allowlisted daemon Web API (`/api/v1/**`).
 * - Always sends `credentials: "same-origin"`.
 * - Attaches `X-Mnevie-CSRF` on all mutating calls and `X-Mnevie-Session-Generation`
 *   on all authenticated calls so stale tabs fail closed after lock/switch.
 * - Subscribes to `/api/v1/events` SSE for content-free change hints.
 * - Handles `pageshow` (`event.persisted`) bfcache restores by immediately clearing
 *   private DOM state and rechecking `/api/v1/auth/status`.
 */
export class DaemonWebBridge {
  private readonly baseOrigin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly eventSourceFactory?: (url: string) => EventSourceLike;
  private readonly windowEvents?: WindowEventsLike;

  private csrfToken: string | null = null;
  private sessionGeneration: number | null = null;
  private currentSession: WebSessionSummary | null = null;
  private eventSource: EventSourceLike | null = null;

  private readonly hintListeners = new Set<(hint: WebContentFreeHint) => void>();
  private readonly sessionInvalidatedListeners = new Set<(reason: string) => void>();

  constructor(options: DaemonWebBridgeOptions = {}) {
    this.baseOrigin = (options.baseOrigin ?? "").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.eventSourceFactory = options.eventSourceFactory;
    const g = globalThis as Record<string, unknown>;
    this.windowEvents =
      options.windowEvents ??
      (g["window"] && typeof (g["window"] as WindowEventsLike).addEventListener === "function"
        ? (g["window"] as WindowEventsLike)
        : undefined);
  }

  getCsrfToken(): string | null {
    return this.csrfToken;
  }

  getSessionGeneration(): number | null {
    return this.sessionGeneration;
  }

  getCurrentSession(): WebSessionSummary | null {
    return this.currentSession ? { ...this.currentSession } : null;
  }

  setSessionCredentials(params: {
    csrfToken: string | null;
    sessionGeneration: number | null;
    session?: WebSessionSummary | null;
  }): void {
    this.csrfToken = params.csrfToken;
    this.sessionGeneration = params.sessionGeneration;
    if (params.session !== undefined) {
      this.currentSession = params.session;
    }
  }

  clearClientSessionState(reason = "session_cleared"): void {
    this.csrfToken = null;
    this.sessionGeneration = null;
    this.currentSession = null;
    this.disconnectEventStream();
    for (const listener of this.sessionInvalidatedListeners) {
      listener(reason);
    }
  }

  onEventHint(listener: (hint: WebContentFreeHint) => void): () => void {
    this.hintListeners.add(listener);
    return () => {
      this.hintListeners.delete(listener);
    };
  }

  onSessionInvalidated(listener: (reason: string) => void): () => void {
    this.sessionInvalidatedListeners.add(listener);
    return () => {
      this.sessionInvalidatedListeners.delete(listener);
    };
  }

  /**
   * Attaches a `pageshow` listener so browser back/forward cache (bfcache)
   * restores immediately clear any stale private DOM and re-verify session status.
   */
  attachBfcacheGuard(onClearPrivateDom: () => void): () => void {
    if (!this.windowEvents) {
      return () => {};
    }
    const handler = (ev: { persisted?: boolean }) => {
      if (ev?.persisted) {
        onClearPrivateDom();
        void this.getAuthStatus()
          .then((status) => {
            if (!status.session) {
              this.clearClientSessionState("bfcache_session_expired");
            }
          })
          .catch(() => {
            this.clearClientSessionState("bfcache_recheck_failed");
          });
      }
    };
    this.windowEvents.addEventListener("pageshow", handler);
    return () => {
      this.windowEvents?.removeEventListener?.("pageshow", handler);
    };
  }

  connectEventStream(): void {
    this.disconnectEventStream();
    const url = `${this.baseOrigin}/api/v1/events`;

    let source: EventSourceLike | null = null;
    const g = globalThis as Record<string, unknown>;
    const EventSourceCtor = g["EventSource"] as
      | (new (url: string, init?: { withCredentials?: boolean }) => EventSourceLike)
      | undefined;
    if (this.eventSourceFactory) {
      source = this.eventSourceFactory(url);
    } else if (typeof EventSourceCtor === "function") {
      source = new EventSourceCtor(url, { withCredentials: true });
    }
    if (!source) return;

    this.eventSource = source;
    source.addEventListener("hint", (ev) => {
      if (!ev?.data) return;
      try {
        const hint = JSON.parse(ev.data) as WebContentFreeHint;
        for (const listener of this.hintListeners) {
          listener(hint);
        }
      } catch {
        // Ignore malformed SSE event data.
      }
    });
    source.addEventListener("error", () => {
      // Re-check auth status on stream drop; if locked/expired, clear session state.
      void this.getAuthStatus()
        .then((status) => {
          if (!status.session) {
            this.clearClientSessionState("sse_session_closed");
          }
        })
        .catch(() => {
          // Transient offline state.
        });
    });
  }

  disconnectEventStream(): void {
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {
        // Ignore close errors.
      }
      this.eventSource = null;
    }
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    apiPath: string,
    options: {
      body?: Record<string, unknown>;
      mutating?: boolean;
      idempotencyKey?: string;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const isMutating = options.mutating ?? method !== "GET";
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (isMutating && this.csrfToken) {
      headers["X-Mnevie-CSRF"] = this.csrfToken;
    }
    if (this.sessionGeneration !== null) {
      headers["X-Mnevie-Session-Generation"] = String(this.sessionGeneration);
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const res = await this.fetchImpl(`${this.baseOrigin}${apiPath}`, {
      method,
      credentials: "same-origin",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }

    if (!res.ok) {
      const errObj = parsed["error"] as { code?: string; message?: string } | undefined;
      const code = errObj?.code ?? `http_${res.status}`;
      const message = errObj?.message ?? `Request failed with HTTP ${res.status}.`;
      if (
        res.status === 401 &&
        (code === "session_generation_stale" ||
          code === "session_idle_expired" ||
          code === "session_absolute_expired" ||
          code === "session_not_found" ||
          code === "unauthenticated")
      ) {
        this.clearClientSessionState(code);
      }
      throw new WebApiBridgeError(res.status, code, message);
    }

    return parsed as T;
  }

  // --------------------------------------------------------------------------
  // Setup, Claim, Picker & Auth
  // --------------------------------------------------------------------------

  async getAuthStatus(): Promise<WebAuthStatusResponse> {
    const res = await this.requestJson<WebAuthStatusResponse>("GET", "/api/v1/auth/status", {
      mutating: false,
    });
    if (res.session) {
      this.currentSession = res.session;
      this.sessionGeneration = res.session.sessionGeneration;
    } else {
      this.currentSession = null;
      this.sessionGeneration = null;
    }
    return res;
  }

  async claimLan(input: {
    credential: string;
    adminDisplayName: string;
    adminAvatarId?: string;
    boundUserId: string;
    mode?: "single_user" | "family";
    applianceId?: string;
    directHostname?: string;
  }): Promise<{ ok: true; claim: Record<string, unknown> }> {
    return await this.requestJson("POST", "/api/v1/setup/claim/lan", { body: input });
  }

  async claimLocal(input: {
    credential: string;
    adminDisplayName: string;
    adminAvatarId?: string;
    boundUserId: string;
    mode?: "single_user" | "family";
  }): Promise<{ ok: true; claim: Record<string, unknown> }> {
    return await this.requestJson("POST", "/api/v1/setup/claim/local", { body: input });
  }

  async startLogin(input: {
    profileId?: string;
    deviceName?: string;
  } = {}): Promise<WebDeviceAuthStartResponse> {
    return await this.requestJson("POST", "/api/v1/auth/login/start", { body: input });
  }

  async pollLogin(input: {
    flowId: string;
    browserChallenge: string;
    rememberBrowser?: boolean;
  }): Promise<WebLoginPollResponse> {
    const res = await this.requestJson<WebLoginPollResponse>("POST", "/api/v1/auth/login/poll", {
      body: input,
    });
    this.csrfToken = res.csrfToken;
    this.sessionGeneration = res.session.sessionGeneration;
    this.currentSession = res.session;
    this.connectEventStream();
    return res;
  }

  async startStepUp(input: {
    operation: string;
    operationParams?: Record<string, unknown>;
    targetProfileId?: string;
  }): Promise<WebDeviceAuthStartResponse> {
    return await this.requestJson("POST", "/api/v1/auth/step-up/start", { body: input });
  }

  async pollStepUp(input: {
    flowId: string;
    browserChallenge: string;
    expectedOperationDigest?: string;
    expectedTargetProfileId?: string;
  }): Promise<{
    ok: true;
    verified: true;
    stepUpReceiptId: string;
    operationDigest: string | null;
    targetProfileId: string | null;
    expiresAtIso: string;
  }> {
    return await this.requestJson("POST", "/api/v1/auth/step-up/poll", { body: input });
  }

  async authenticateLocalOs(input: {
    operation:
      | "export_local_vault"
      | "view_local_diagnostics"
      | "manage_local_mcp_token"
      | "unlock_local_settings";
    reason?: string;
  }): Promise<{
    ok: true;
    authenticated: true;
    mechanism: string;
    localAuthReceiptId: string;
    expiresAtIso: string;
  }> {
    return await this.requestJson("POST", "/api/v1/auth/local-os-auth", { body: input });
  }

  async lock(): Promise<{ ok: true; locked: true; sessionGeneration: number }> {
    const res = await this.requestJson<{ ok: true; locked: true; sessionGeneration: number }>(
      "POST",
      "/api/v1/auth/lock",
      { body: {} },
    );
    this.clearClientSessionState("locked_by_user");
    return res;
  }

  async switchProfile(): Promise<{ ok: true; locked: true; sessionGeneration: number }> {
    const res = await this.requestJson<{ ok: true; locked: true; sessionGeneration: number }>(
      "POST",
      "/api/v1/auth/switch",
      { body: {} },
    );
    this.clearClientSessionState("switched_profile");
    return res;
  }

  async startInvitationEnroll(deviceName?: string): Promise<WebDeviceAuthStartResponse> {
    return await this.requestJson("POST", "/api/v1/invitations/enroll/start", {
      body: deviceName ? { deviceName } : {},
    });
  }

  async redeemInvitation(input: {
    inviteToken: string;
    displayName: string;
    avatarId?: string;
    enrollProofToken?: string;
    enrollFlowId?: string;
    browserChallenge?: string;
  }): Promise<{
    ok: true;
    profile: { profileId: string; displayName: string; avatarId: string; role: string; status: string };
  }> {
    return await this.requestJson("POST", "/api/v1/invitations/redeem", { body: input });
  }

  // --------------------------------------------------------------------------
  // Private Owner Surface (`/api/v1/me/**`)
  // --------------------------------------------------------------------------

  async getMeState(): Promise<WebMeStateResponse> {
    return await this.requestJson("GET", "/api/v1/me/state", { mutating: false });
  }

  async executeConnectorAction(
    connectorId: string,
    action: AllowlistedConnectorAction,
    payload: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<{ ok: true; connectorId: string; action: AllowlistedConnectorAction; result: Record<string, unknown> }> {
    return await this.requestJson(
      "POST",
      `/api/v1/me/connectors/${encodeURIComponent(connectorId)}/action`,
      { body: { action, payload }, idempotencyKey },
    );
  }

  async setPauseMode(
    mode: "active" | "paused_processing" | "paused_all",
  ): Promise<{ ok: true; pauseMode: string }> {
    return await this.requestJson("POST", "/api/v1/me/pause", { body: { mode } });
  }

  async suspendLocalMcp(reason?: string): Promise<{ ok: true; suspended: true }> {
    return await this.requestJson("POST", "/api/v1/me/local-mcp/suspend", {
      body: reason ? { reason } : {},
    });
  }

  async resumeLocalMcp(): Promise<{ ok: true; suspended: false }> {
    return await this.requestJson("POST", "/api/v1/me/local-mcp/resume", { body: {} });
  }

  async revokeLocalMcpToken(clientId: string): Promise<{ ok: true; revoked: boolean }> {
    return await this.requestJson("POST", "/api/v1/me/local-mcp/revoke", { body: { clientId } });
  }

  async prepareVaultExport(input: {
    password: string;
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
    localAuthReceiptId?: string;
  }): Promise<{
    ok: true;
    exportHandle: string;
    downloadPath: string;
    filename: string;
    expiresAtIso: string;
  }> {
    return await this.requestJson("POST", "/api/v1/me/backups/export", { body: input });
  }

  getVaultExportDownloadUrl(exportHandle: string): string {
    return `${this.baseOrigin}/api/v1/me/backups/export/${encodeURIComponent(exportHandle)}`;
  }

  async stageVaultRestore(
    archiveBlob: Blob,
    filename: string,
    password: string,
  ): Promise<WebStagedRestoreResponse> {
    const form = new FormData();
    form.append("password", password);
    form.append("archive", archiveBlob, filename);

    const headers: Record<string, string> = {};
    if (this.csrfToken) {
      headers["X-Mnevie-CSRF"] = this.csrfToken;
    }
    if (this.sessionGeneration !== null) {
      headers["X-Mnevie-Session-Generation"] = String(this.sessionGeneration);
    }

    const res = await this.fetchImpl(`${this.baseOrigin}/api/v1/me/backups/restore/stage`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: form,
    });

    const parsed = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const errObj = parsed["error"] as { code?: string; message?: string } | undefined;
      throw new WebApiBridgeError(
        res.status,
        errObj?.code ?? `http_${res.status}`,
        errObj?.message ?? "Restore staging failed.",
      );
    }
    return parsed as unknown as WebStagedRestoreResponse;
  }

  async commitVaultRestore(input: {
    stagingHandle: string;
    confirmPointInTimeOverwrite: boolean;
    confirmDeviceSwitchHandoff?: boolean;
    confirmStrandedEvidenceWarning?: boolean;
  }): Promise<{ ok: true; restored: true; vaultId: string; deviceSwitchCompleted: boolean }> {
    return await this.requestJson("POST", "/api/v1/me/backups/restore/commit", { body: input });
  }

  async getOrganizerHandoff(): Promise<WebOrganizerHandoffResponse> {
    return await this.requestJson("GET", "/api/v1/me/organizer/handoff", { mutating: false });
  }

  async getMeHealth(): Promise<{ ok: true; health: WebMeHealthView }> {
    return await this.requestJson("GET", "/api/v1/me/health", { mutating: false });
  }

  getMeDiagnosticsExportUrl(): string {
    return `${this.baseOrigin}/api/v1/me/diagnostics/export`;
  }

  async switchModeToFamily(
    acknowledgeCapabilityChanges: boolean,
  ): Promise<{ ok: true; mode: "family"; disabledConnectors: string[] }> {
    return await this.requestJson("POST", "/api/v1/me/mode/switch-to-family", {
      body: { acknowledgeCapabilityChanges },
    });
  }

  async acceptAdminRoleTransfer(input: {
    transferId: string;
    acceptanceToken: string;
    demotePreviousAdmin?: boolean;
  }): Promise<{ ok: true; newAdminProfileId: string }> {
    return await this.requestJson("POST", "/api/v1/me/roles/accept-transfer", { body: input });
  }

  // --------------------------------------------------------------------------
  // Box Admin Surface (`/api/v1/admin/**`)
  // --------------------------------------------------------------------------

  async getAdminOverview(): Promise<WebAdminOverviewResponse> {
    return await this.requestJson("GET", "/api/v1/admin/overview", { mutating: false });
  }

  async getAdminDiagnostics(): Promise<{ ok: true; diagnostics: WebHostDiagnostics }> {
    return await this.requestJson("GET", "/api/v1/admin/diagnostics", { mutating: false });
  }

  getAdminDiagnosticsExportUrl(): string {
    return `${this.baseOrigin}/api/v1/admin/diagnostics/export`;
  }

  async getAdminProfiles(): Promise<{
    ok: true;
    profiles: WebHostDiagnostics["profiles"];
  }> {
    return await this.requestJson("GET", "/api/v1/admin/profiles", { mutating: false });
  }

  async adminStopProfile(profileId: string): Promise<{ ok: true; runtimeState: string }> {
    return await this.requestJson(
      "POST",
      `/api/v1/admin/profiles/${encodeURIComponent(profileId)}/stop`,
      { body: {} },
    );
  }

  async adminRestartProfile(profileId: string): Promise<{ ok: true; runtimeState: string }> {
    return await this.requestJson(
      "POST",
      `/api/v1/admin/profiles/${encodeURIComponent(profileId)}/restart`,
      { body: {} },
    );
  }

  async adminRemoveProfile(
    profileId: string,
    input: {
      typedProfileNameConfirmation: string;
      stepUpProofToken?: string;
      stepUpReceiptId?: string;
    },
  ): Promise<{ ok: true; removed: true; finalBackupOutcome: string }> {
    return await this.requestJson(
      "POST",
      `/api/v1/admin/profiles/${encodeURIComponent(profileId)}/remove`,
      { body: input },
    );
  }

  async adminCreateInvitation(input: {
    role?: "member" | "admin";
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
  }): Promise<{
    ok: true;
    invitation: { invitationId: string; inviteToken: string; role: string; expiresAtIso: string };
  }> {
    return await this.requestJson("POST", "/api/v1/admin/invitations", { body: input });
  }

  async adminInitiateRoleTransfer(input: {
    targetMemberProfileId: string;
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
  }): Promise<{
    ok: true;
    transfer: { transferId: string; acceptanceToken: string; expiresAtIso: string };
  }> {
    return await this.requestJson("POST", "/api/v1/admin/roles/transfer", {
      body: { action: "initiate", ...input },
    });
  }

  async adminUpdateNetwork(input: {
    enabled?: boolean;
    trustedOrigin?: string | null;
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
  }): Promise<{ ok: true; lanConfig: Record<string, unknown> }> {
    return await this.requestJson("POST", "/api/v1/admin/network", { body: input });
  }

  async adminSetUpdateWindow(input: {
    startHourUtc: number;
    durationHours: number;
    autoApply: boolean;
    stepUpProofToken?: string;
    stepUpReceiptId?: string;
  }): Promise<{ ok: true; maintenanceWindow: Record<string, unknown> }> {
    return await this.requestJson("POST", "/api/v1/admin/updates/window", { body: input });
  }
}
