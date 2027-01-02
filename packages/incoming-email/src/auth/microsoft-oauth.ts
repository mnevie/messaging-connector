import http from "node:http";
import type { MicrosoftOAuthSecret } from "./secret-store.js";
import {
  MICROSOFT_IMAP_SCOPES,
  MICROSOFT_OAUTH_AUTHORIZE_URL,
  MICROSOFT_OAUTH_DEVICE_CODE_URL,
  MICROSOFT_OAUTH_TOKEN_URL,
  generateOAuthState,
  generatePkcePair,
} from "./oauth-config.js";

export class MicrosoftOAuthError extends Error {
  constructor(
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "MicrosoftOAuthError";
  }
}

interface MicrosoftTokenJson {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface MicrosoftDeviceCodeJson {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

export function extractEmailFromJwtIdToken(idToken?: string): {
  email: string | null;
  tenantId?: string;
} {
  if (!idToken) return { email: null };
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return { email: null };
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const rawEmail =
      (typeof payload.email === "string" && payload.email) ||
      (typeof payload.preferred_username === "string" && payload.preferred_username) ||
      (typeof payload.upn === "string" && payload.upn) ||
      null;
    const tenantId =
      typeof payload.tid === "string" && payload.tid.trim()
        ? payload.tid.trim()
        : undefined;
    return {
      email: rawEmail ? rawEmail.trim().toLowerCase() : null,
      ...(tenantId ? { tenantId } : {}),
    };
  } catch {
    return { email: null };
  }
}

function buildTokenSecretFromResponse(
  json: MicrosoftTokenJson,
  fallbackEmail?: string,
  fallbackRefreshToken?: string,
  nowMs: number = Date.now(),
): MicrosoftOAuthSecret {
  const accessToken = json.access_token?.trim();
  const refreshToken = json.refresh_token?.trim() || fallbackRefreshToken?.trim();
  if (!accessToken || !refreshToken) {
    throw new MicrosoftOAuthError(
      "oauth_token_missing",
      "Microsoft OAuth response did not include required access and refresh tokens.",
    );
  }
  const expiresInSec =
    typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
      ? json.expires_in
      : 3600;
  const claims = extractEmailFromJwtIdToken(json.id_token);
  const accountEmail = claims.email || fallbackEmail?.trim().toLowerCase();
  if (!accountEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(accountEmail)) {
    throw new MicrosoftOAuthError(
      "oauth_email_missing",
      "Could not determine Microsoft mailbox email address from ID token.",
    );
  }
  return {
    kind: "microsoft_oauth2",
    accessToken,
    refreshToken,
    expiresAtMs: nowMs + expiresInSec * 1000,
    accountEmail,
    ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
  };
}

export async function runMicrosoftDesktopPkceFlow(params: {
  clientId: string;
  openExternalUrl: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<MicrosoftOAuthSecret> {
  if (!params.clientId.trim()) {
    throw new MicrosoftOAuthError(
      "microsoft_oauth_not_configured",
      "Microsoft Entra ID Client ID is not configured yet (MNE-1033).",
    );
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? (() => Date.now());
  const timeoutMs = params.timeoutMs ?? 5 * 60_000;
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const expectedState = generateOAuthState();

  return new Promise<MicrosoftOAuthSecret>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (server: http.Server) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        server.close();
      } catch {
        // ignore close errors
      }
    };

    const fail = (server: http.Server, err: Error) => {
      if (settled) return;
      settled = true;
      cleanup(server);
      reject(err);
    };

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const returnedState = reqUrl.searchParams.get("state");
      if (returnedState !== expectedState) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Sign-in failed</h3><p>Invalid OAuth state. You may close this window.</p>");
        fail(
          server,
          new MicrosoftOAuthError(
            "oauth_state_mismatch",
            "OAuth state verification failed.",
          ),
        );
        return;
      }

      const oauthError = reqUrl.searchParams.get("error");
      if (oauthError) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Sign-in cancelled</h3><p>You may close this window and return to Mnevie Brain.</p>");
        fail(
          server,
          new MicrosoftOAuthError(
            oauthError === "access_denied" ? "oauth_access_denied" : "oauth_failed",
            reqUrl.searchParams.get("error_description") ?? "Microsoft sign-in failed.",
          ),
        );
        return;
      }

      const code = reqUrl.searchParams.get("code");
      if (!code) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Sign-in failed</h3><p>Missing authorization code.</p>");
        fail(
          server,
          new MicrosoftOAuthError("oauth_missing_code", "Missing authorization code."),
        );
        return;
      }

      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<h3>Mnevie Brain connected</h3><p>Microsoft authorization complete. You may close this tab.</p>",
      );

      void (async () => {
        try {
          const body = new URLSearchParams({
            client_id: params.clientId,
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
            scope: MICROSOFT_IMAP_SCOPES.join(" "),
          });
          const tokenRes = await fetchImpl(MICROSOFT_OAUTH_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
          });
          const json = (await tokenRes.json().catch(() => ({}))) as MicrosoftTokenJson;
          if (!tokenRes.ok || json.error) {
            throw new MicrosoftOAuthError(
              json.error ?? "oauth_token_exchange_failed",
              json.error_description ?? "Failed to exchange Microsoft authorization code.",
            );
          }
          const secret = buildTokenSecretFromResponse(json, undefined, undefined, now());
          if (!settled) {
            settled = true;
            cleanup(server);
            resolve(secret);
          }
        } catch (err) {
          fail(
            server,
            err instanceof Error
              ? err
              : new MicrosoftOAuthError("oauth_token_exchange_failed", String(err)),
          );
        }
      })();
    });

    if (params.signal) {
      if (params.signal.aborted) {
        reject(new MicrosoftOAuthError("oauth_cancelled", "Microsoft sign-in cancelled."));
        return;
      }
      params.signal.addEventListener(
        "abort",
        () => {
          fail(
            server,
            new MicrosoftOAuthError("oauth_cancelled", "Microsoft sign-in cancelled."),
          );
        },
        { once: true },
      );
    }

    server.on("error", (err) => {
      fail(
        server,
        new MicrosoftOAuthError("oauth_loopback_error", err.message),
      );
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        fail(
          server,
          new MicrosoftOAuthError(
            "oauth_loopback_error",
            "Failed to bind 127.0.0.1 loopback callback server.",
          ),
        );
        return;
      }
      const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const authUrl = new URL(MICROSOFT_OAUTH_AUTHORIZE_URL);
      authUrl.searchParams.set("client_id", params.clientId);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_mode", "query");
      authUrl.searchParams.set("scope", MICROSOFT_IMAP_SCOPES.join(" "));
      authUrl.searchParams.set("state", expectedState);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("prompt", "select_account");

      timer = setTimeout(() => {
        fail(
          server,
          new MicrosoftOAuthError("oauth_timeout", "Microsoft sign-in timed out."),
        );
      }, timeoutMs);

      void params.openExternalUrl(authUrl.toString()).catch((err) => {
        fail(
          server,
          new MicrosoftOAuthError(
            "oauth_browser_launch_failed",
            err instanceof Error ? err.message : "Could not open browser for sign-in.",
          ),
        );
      });
    });
  });
}

export interface StartedMicrosoftDeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAtIso: string;
  intervalSec: number;
}

export async function startMicrosoftDeviceCodeFlow(params: {
  clientId: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<StartedMicrosoftDeviceFlow> {
  if (!params.clientId.trim()) {
    throw new MicrosoftOAuthError(
      "microsoft_oauth_not_configured",
      "Microsoft Entra ID Client ID is not configured yet (MNE-1033).",
    );
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? (() => Date.now());

  const body = new URLSearchParams({
    client_id: params.clientId,
    scope: MICROSOFT_IMAP_SCOPES.join(" "),
  });

  const res = await fetchImpl(MICROSOFT_OAUTH_DEVICE_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as MicrosoftDeviceCodeJson;
  if (!res.ok || json.error || !json.device_code || !json.user_code || !json.verification_uri) {
    throw new MicrosoftOAuthError(
      json.error ?? "device_code_start_failed",
      json.error_description ?? "Failed to start Microsoft device code sign-in.",
    );
  }

  const expiresInSec =
    typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
      ? json.expires_in
      : 900;
  const intervalSec =
    typeof json.interval === "number" && Number.isFinite(json.interval)
      ? Math.max(1, json.interval)
      : 5;

  return {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri: json.verification_uri,
    ...(json.verification_uri_complete
      ? { verificationUriComplete: json.verification_uri_complete }
      : {}),
    expiresAtIso: new Date(now() + expiresInSec * 1000).toISOString(),
    intervalSec,
  };
}

export type PollDeviceCodeStepResult =
  | { status: "pending"; nextIntervalSec: number }
  | { status: "authorized"; secret: MicrosoftOAuthSecret }
  | { status: "expired" | "denied"; message: string };

export async function pollMicrosoftDeviceCodeOnce(params: {
  clientId: string;
  deviceCode: string;
  currentIntervalSec: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<PollDeviceCodeStepResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? (() => Date.now());

  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: params.deviceCode,
  });

  const res = await fetchImpl(MICROSOFT_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as MicrosoftTokenJson;

  if (res.ok && json.access_token) {
    return {
      status: "authorized",
      secret: buildTokenSecretFromResponse(json, undefined, undefined, now()),
    };
  }

  if (json.error === "authorization_pending") {
    return { status: "pending", nextIntervalSec: params.currentIntervalSec };
  }
  if (json.error === "slow_down") {
    return { status: "pending", nextIntervalSec: params.currentIntervalSec + 5 };
  }
  if (json.error === "expired_token") {
    return {
      status: "expired",
      message: "Device sign-in code expired. Start a new code to continue.",
    };
  }
  if (json.error === "access_denied") {
    return {
      status: "denied",
      message: "Microsoft sign-in was denied.",
    };
  }

  throw new MicrosoftOAuthError(
    json.error ?? "device_code_poll_failed",
    json.error_description ?? "Failed polling Microsoft device code status.",
  );
}

export async function refreshMicrosoftOAuthToken(params: {
  clientId: string;
  secret: MicrosoftOAuthSecret;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<MicrosoftOAuthSecret> {
  if (!params.clientId.trim()) {
    throw new MicrosoftOAuthError(
      "microsoft_oauth_not_configured",
      "Microsoft Entra ID Client ID is not configured.",
    );
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? (() => Date.now());

  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: "refresh_token",
    refresh_token: params.secret.refreshToken,
    scope: MICROSOFT_IMAP_SCOPES.join(" "),
  });

  const res = await fetchImpl(MICROSOFT_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as MicrosoftTokenJson;

  if (!res.ok || json.error) {
    const errCode = json.error ?? "refresh_failed";
    if (errCode === "invalid_grant" || errCode === "interaction_required") {
      throw new MicrosoftOAuthError(
        "requires_reconnect",
        "Microsoft session expired or was revoked. Re-authorize to resume email sync.",
      );
    }
    throw new MicrosoftOAuthError(
      errCode,
      json.error_description ?? "Failed to refresh Microsoft OAuth token.",
    );
  }

  return buildTokenSecretFromResponse(
    json,
    params.secret.accountEmail,
    params.secret.refreshToken,
    now(),
  );
}
