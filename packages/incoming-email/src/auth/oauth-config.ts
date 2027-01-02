import crypto from "node:crypto";

/**
 * Public Microsoft Entra ID Application (client) ID for Mnevie Brain.
 * Registered as a multi-tenant + personal MSA Public Client (no client secret).
 * See `specs/MICROSOFT_ENTRA_OAUTH_RUNBOOK.md` (MNE-1033).
 */
export const DEFAULT_MICROSOFT_OAUTH_CLIENT_ID = "";

export const MICROSOFT_OAUTH_AUTHORIZE_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const MICROSOFT_OAUTH_TOKEN_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const MICROSOFT_OAUTH_DEVICE_CODE_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode";

export const MICROSOFT_IMAP_SCOPES = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "offline_access",
  "openid",
  "email",
] as const;

export function resolveMicrosoftOAuthClientId(
  configClientId?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromConfig = configClientId?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = env.MNEVIE_MS_OAUTH_CLIENT_ID?.trim();
  if (fromEnv) return fromEnv;
  return DEFAULT_MICROSOFT_OAUTH_CLIENT_ID;
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function generateOAuthState(): string {
  return crypto.randomBytes(24).toString("base64url");
}
