import {
  DEFAULT_AUTH_BASE_URL,
  OAuthPkceTokenProvider,
  type TokenProvider,
} from "@mnevie/connector-kit/auth";
import { INGESTION_API_BASE_URL } from "@mnevie/ingestion-protocol";
import { sanitizeErrorCode } from "@mnevie/connector-kit/diagnostics";
import type { SecretStore } from "@mnevie/connector-kit/platform";
import type { MnevieAccountActionResult, MnevieAccountStatus, MnevieAccountUiState } from "../ui/ipc-types.js";

export const DEFAULT_MNEVIE_OAUTH_CLIENT_ID = "mnevie-whatsapp-connector" as const;
export const DEFAULT_MNEVIE_RESOURCE_URL = INGESTION_API_BASE_URL;

export interface MnevieAccountAuthServiceOptions {
  secretStore: SecretStore;
  clientVersion: string;
  deviceName?: string;
  deviceKey?: string;
  clientId?: string;
  authBaseUrl?: string;
  resourceUrl?: string;
  openBrowser: (authorizeUrl: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  tokenProviderFactory?: (params: {
    secretStore: SecretStore;
    clientId: string;
    deviceKey: string;
    authBaseUrl: string;
    resourceUrl: string;
    onAuthEvent: (event: { type: string; reason?: string }) => void;
    onWipeRequired: (err: { reason?: string }) => Promise<void>;
  }) => TokenProvider;
  onError?: (err: unknown) => void;
}

function sanitizeDeviceKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "mnevie-desktop";
}

function resolveSemver(version: string | undefined): string {
  const trimmed = (version ?? "").trim();
  const match = trimmed.match(/^(\d+\.\d+\.\d+)/);
  return match?.[1] ?? "0.3.0";
}

export class MnevieAccountAuthService {
  private readonly secretStore: SecretStore;
  private readonly authBaseUrl: string;
  private readonly resourceUrl: string;
  private readonly clientId: string;
  private readonly clientVersion: string;
  private readonly deviceKey: string;
  private readonly deviceName: string | undefined;
  private readonly openBrowser: (authorizeUrl: string) => Promise<void>;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly onError: ((err: unknown) => void) | undefined;
  private readonly tokenProvider: TokenProvider;
  private readonly listeners = new Set<(state: MnevieAccountUiState) => void>();

  private status: MnevieAccountStatus = "signed_out";
  private lastError: string | null = null;
  private started = false;
  private stopped = false;

  constructor(options: MnevieAccountAuthServiceOptions) {
    this.secretStore = options.secretStore;
    this.authBaseUrl = options.authBaseUrl?.trim() || DEFAULT_AUTH_BASE_URL;
    this.resourceUrl = options.resourceUrl?.trim() || DEFAULT_MNEVIE_RESOURCE_URL;
    this.clientId = options.clientId?.trim() || DEFAULT_MNEVIE_OAUTH_CLIENT_ID;
    this.clientVersion = resolveSemver(options.clientVersion);
    this.deviceName = options.deviceName;
    this.deviceKey = sanitizeDeviceKey(
      options.deviceKey ?? `mnevie-${options.deviceName || "desktop"}`,
    );
    this.openBrowser = options.openBrowser;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;

    const onAuthEvent = (event: { type: string; reason?: string }): void => {
      if (this.stopped) return;
      if (event.type === "authenticated" || event.type === "refreshed") {
        this.status = "authenticated";
        this.lastError = null;
      } else if (event.type === "requires_reconnect") {
        this.status = "requires_reconnect";
        this.lastError = event.reason ? sanitizeErrorCode(event.reason) : "requires_reconnect";
      } else if (event.type === "signed_out") {
        this.status = "signed_out";
      }
      this.emitStateChanged();
    };

    const onWipeRequired = async (err: { reason?: string }): Promise<void> => {
      if (this.stopped) return;
      this.status = "requires_reconnect";
      this.lastError = err.reason ? sanitizeErrorCode(err.reason) : "requires_reconnect";
      await this.tokenProvider.clearCredentials().catch(() => {});
      this.emitStateChanged();
    };

    this.tokenProvider = options.tokenProviderFactory
      ? options.tokenProviderFactory({
          secretStore: this.secretStore,
          clientId: this.clientId,
          deviceKey: this.deviceKey,
          authBaseUrl: this.authBaseUrl,
          resourceUrl: this.resourceUrl,
          onAuthEvent,
          onWipeRequired,
        })
      : new OAuthPkceTokenProvider({
          clientId: this.clientId,
          clientVersion: this.clientVersion,
          deviceKey: this.deviceKey,
          ...(this.deviceName ? { deviceName: this.deviceName } : {}),
          authBaseUrl: this.authBaseUrl,
          resourceUrl: this.resourceUrl,
          secretStore: this.secretStore,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          now: this.now,
          openBrowser: this.openBrowser,
          onAuthEvent,
          onWipeRequired,
        });
  }

  getState(): MnevieAccountUiState {
    return {
      status: this.status,
      authBaseUrl: this.authBaseUrl,
      lastError: this.lastError,
    };
  }

  onStateChanged(listener: (state: MnevieAccountUiState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitStateChanged(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        this.onError?.(err);
      }
    }
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    const tokenStatus = await this.tokenProvider.getStatus();
    if (tokenStatus === "authenticated") {
      this.status = "authenticated";
      this.lastError = null;
    } else if (tokenStatus === "requires_reconnect") {
      this.status = "requires_reconnect";
      this.lastError = "requires_reconnect";
    } else {
      this.status = "signed_out";
      this.lastError = null;
    }
    this.emitStateChanged();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (
      "abortPendingRefresh" in this.tokenProvider &&
      typeof this.tokenProvider.abortPendingRefresh === "function"
    ) {
      this.tokenProvider.abortPendingRefresh();
    }
    this.listeners.clear();
  }

  async signIn(): Promise<MnevieAccountActionResult> {
    if (this.stopped) {
      return {
        ok: false,
        data: this.getState(),
        errorCode: "stopped",
        errorMessage: "Mnevie account auth service is stopped.",
      };
    }
    try {
      if (this.tokenProvider instanceof OAuthPkceTokenProvider) {
        await this.tokenProvider.signIn();
      } else if (
        "signIn" in this.tokenProvider &&
        typeof (this.tokenProvider as { signIn?: () => Promise<unknown> }).signIn === "function"
      ) {
        await (this.tokenProvider as { signIn: () => Promise<unknown> }).signIn();
      } else {
        const st = await this.tokenProvider.getStatus();
        if (st !== "authenticated") {
          this.status = "signed_out";
          this.emitStateChanged();
          return {
            ok: false,
            data: this.getState(),
            errorCode: "missing_credentials",
            errorMessage: "Credentials are required to sign in.",
          };
        }
      }
      this.status = "authenticated";
      this.lastError = null;
      this.emitStateChanged();
      return { ok: true, data: this.getState() };
    } catch (err) {
      const code = sanitizeErrorCode(err);
      this.lastError = code;
      this.emitStateChanged();
      return {
        ok: false,
        data: this.getState(),
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async signOut(): Promise<MnevieAccountActionResult> {
    try {
      await this.tokenProvider.clearCredentials();
      this.status = "signed_out";
      this.lastError = null;
      this.emitStateChanged();
      return { ok: true, data: this.getState() };
    } catch (err) {
      const code = sanitizeErrorCode(err);
      this.lastError = code;
      this.emitStateChanged();
      return {
        ok: false,
        data: this.getState(),
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getCloudAuthContext(options?: {
    forceRefresh?: boolean;
  }): Promise<{ authBaseUrl: string; accessToken: string } | null> {
    if (this.stopped || this.status !== "authenticated") {
      return null;
    }
    try {
      const accessToken = options?.forceRefresh
        ? await this.tokenProvider.forceRefresh()
        : await this.tokenProvider.getAccessToken();
      if (!accessToken.trim()) {
        return null;
      }
      return {
        authBaseUrl: this.authBaseUrl,
        accessToken,
      };
    } catch {
      return null;
    }
  }
}
