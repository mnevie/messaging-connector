import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeMode } from "@mnevie/connector-core";
import {
  activateStagedEnrollment,
  pollDeviceAuthorization,
  redactDeviceAuthSensitiveData,
  startDeviceAuthorization,
  type ActivateStagedEnrollmentOptions,
  type ActivateStagedEnrollmentResult,
  type DeviceAuthPurpose,
  type DeviceAuthorizationPollResult,
  type DeviceAuthorizationResponse,
} from "@mnevie/connector-kit/auth";
import { ProfileStore, writeFileAtomicSync0600 } from "./profile-store.js";

export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const CLOUD_SESSION_ABSOLUTE_EXPIRY_MS = 12 * 60 * 60 * 1000; // 12 hours
export const UI_AUTH_PROOF_MAX_TTL_MS = 60 * 1000; // 60 seconds

export const HTTPS_SESSION_COOKIE_NAME = "__Host-mnevie_session";
export const LOCAL_SESSION_COOKIE_NAME = "mnevie_local_session";
export const HTTPS_PICKER_COOKIE_NAME = "__Host-mnevie_picker";
export const LOCAL_PICKER_COOKIE_NAME = "mnevie_picker";

export type SessionListenerKind = "lan_direct" | "trusted_origin" | "loopback_http";
export type SessionAuthSource = "cloud_ui_login" | "desktop_loopback";
export type ActivityKind = "interactive" | "background" | "poll" | "ws_keepalive";

export class SessionAuthError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 401) {
    super(message);
    this.name = "SessionAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PersistedSessionRecord {
  sessionId: string;
  tokenSha256: string;
  csrfTokenSha256: string;
  profileId: string;
  boundUserId: string | null;
  cloudSessionId: string | null;
  browserChannelId: string;
  sessionGeneration: number;
  listenerKind: SessionListenerKind;
  authSource: SessionAuthSource;
  createdAtMs: number;
  lastInteractiveAtMs: number;
  idleTimeoutMs: number;
  absoluteExpiresAtMs: number | null;
}

export interface RememberedBrowserRecord {
  browserTokenSha256: string;
  browserId: string;
  listenerKind: SessionListenerKind;
  rememberedProfileIds: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

interface PersistedSessionsState {
  schemaVersion: 1;
  profileGenerations: Record<string, number>;
  sessions: PersistedSessionRecord[];
  rememberedBrowsers: RememberedBrowserRecord[];
}

export interface IssuedSession {
  sessionId: string;
  sessionToken: string;
  csrfToken: string;
  profileId: string;
  sessionGeneration: number;
  listenerKind: SessionListenerKind;
  cookieHeader: string;
  expiresAtMs: number | null;
  idleTimeoutMs: number;
}

export interface PickerProfilePreview {
  profileId: string;
  displayName: string;
  avatarId: string;
}

export interface ActiveStreamHandle {
  profileId: string;
  sessionId: string;
  kind: "ws" | "sse" | "export";
  close: () => void;
}

export interface SessionManagerOptions {
  baseDir: string;
  profileStore: ProfileStore;
  idleTimeoutMs?: number;
  cloudAbsoluteExpiryMs?: number;
  now?: () => number;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

export function isHttpsListener(listenerKind: SessionListenerKind): boolean {
  return listenerKind === "lan_direct" || listenerKind === "trusted_origin";
}

export function getSessionCookieName(listenerKind: SessionListenerKind): string {
  return isHttpsListener(listenerKind) ? HTTPS_SESSION_COOKIE_NAME : LOCAL_SESSION_COOKIE_NAME;
}

export function getPickerCookieName(listenerKind: SessionListenerKind): string {
  return isHttpsListener(listenerKind) ? HTTPS_PICKER_COOKIE_NAME : LOCAL_PICKER_COOKIE_NAME;
}

/**
 * Builds a strict session cookie header:
 * - HTTPS (`lan_direct` / `trusted_origin`): `__Host-mnevie_session=...; HttpOnly; SameSite=Strict; Secure; Path=/` (NO `Domain`!)
 * - Loopback HTTP: `mnevie_local_session=...; HttpOnly; SameSite=Strict; Path=/`
 */
export function buildSessionCookie(
  listenerKind: SessionListenerKind,
  rawToken: string,
  maxAgeSeconds?: number,
): string {
  const name = getSessionCookieName(listenerKind);
  const parts = [`${name}=${rawToken}`, "Path=/", "HttpOnly", "SameSite=Strict"];
  if (isHttpsListener(listenerKind)) {
    parts.push("Secure");
  }
  if (typeof maxAgeSeconds === "number" && Number.isFinite(maxAgeSeconds)) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  }
  return parts.join("; ");
}

export function buildClearSessionCookie(listenerKind: SessionListenerKind): string {
  return buildSessionCookie(listenerKind, "", 0);
}

export function buildPickerCookie(
  listenerKind: SessionListenerKind,
  rawBrowserToken: string,
  maxAgeSeconds = 30 * 24 * 60 * 60,
): string {
  const name = getPickerCookieName(listenerKind);
  const parts = [
    `${name}=${rawBrowserToken}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isHttpsListener(listenerKind)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      out[key] = val;
    }
  }
  return out;
}

export function getAuthSecurityResponseHeaders(): Readonly<Record<string, string>> {
  return {
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
}

/**
 * Validates `Host` and `Origin` headers strictly for daemon UI HTTP requests,
 * explicitly rejecting sibling `*.mnevie.direct` origins or mismatched hosts.
 */
export function validateHostAndOrigin(params: {
  expectedOrigin: string;
  hostHeader: string | undefined;
  originHeader: string | undefined;
  method: string;
}): { ok: true } | { ok: false; code: string; message: string } {
  let expectedUrl: URL;
  try {
    expectedUrl = new URL(params.expectedOrigin);
  } catch {
    return { ok: false, code: "invalid_expected_origin", message: "Expected origin is invalid." };
  }

  const normalizedHost = params.hostHeader?.trim().toLowerCase();
  if (!normalizedHost || normalizedHost !== expectedUrl.host.toLowerCase()) {
    return {
      ok: false,
      code: "host_mismatch",
      message: `Host header "${normalizedHost ?? ""}" does not match expected host "${expectedUrl.host}".`,
    };
  }

  const isMutating = !["GET", "HEAD", "OPTIONS"].includes(params.method.toUpperCase());
  const rawOrigin = params.originHeader?.trim();
  if (rawOrigin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      return { ok: false, code: "invalid_origin", message: "Malformed Origin header." };
    }
    if (parsedOrigin.origin !== expectedUrl.origin) {
      return {
        ok: false,
        code: "origin_mismatch",
        message: `Cross-origin request from "${parsedOrigin.origin}" rejected (expected "${expectedUrl.origin}").`,
      };
    }
  } else if (isMutating) {
    return {
      ok: false,
      code: "missing_origin",
      message: "Origin header is required for mutating requests.",
    };
  }

  return { ok: true };
}

/**
 * Server-side session, remembered-browser picker, CSRF, timeout, locking, and
 * stream-teardown manager persisted at `<baseDir>/state/sessions.json` (0600).
 */
export class DaemonSessionManager {
  readonly statePath: string;
  readonly profileStore: ProfileStore;

  private readonly defaultIdleTimeoutMs: number;
  private readonly cloudAbsoluteExpiryMs: number;
  private readonly now: () => number;
  private state: PersistedSessionsState;
  private readonly activeStreams = new Set<ActiveStreamHandle>();

  constructor(options: SessionManagerOptions) {
    this.statePath = path.join(path.resolve(options.baseDir), "state", "sessions.json");
    this.profileStore = options.profileStore;
    this.defaultIdleTimeoutMs = Math.max(
      1_000,
      options.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
    );
    this.cloudAbsoluteExpiryMs = Math.max(
      1_000,
      options.cloudAbsoluteExpiryMs ?? CLOUD_SESSION_ABSOLUTE_EXPIRY_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.state = this.loadStateFromDisk();
  }

  private loadStateFromDisk(): PersistedSessionsState {
    if (!fs.existsSync(this.statePath)) {
      return {
        schemaVersion: 1,
        profileGenerations: {},
        sessions: [],
        rememberedBrowsers: [],
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<PersistedSessionsState>;
      return {
        schemaVersion: 1,
        profileGenerations:
          parsed.profileGenerations && typeof parsed.profileGenerations === "object"
            ? { ...parsed.profileGenerations }
            : {},
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions.map((s) => ({ ...s })) : [],
        rememberedBrowsers: Array.isArray(parsed.rememberedBrowsers)
          ? parsed.rememberedBrowsers.map((b) => ({
              ...b,
              rememberedProfileIds: [...(b.rememberedProfileIds ?? [])],
            }))
          : [],
      };
    } catch {
      return {
        schemaVersion: 1,
        profileGenerations: {},
        sessions: [],
        rememberedBrowsers: [],
      };
    }
  }

  private persistState(): void {
    writeFileAtomicSync0600(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  getProfileGeneration(profileId: string): number {
    return this.state.profileGenerations[profileId] ?? 1;
  }

  private bumpProfileGeneration(profileId: string): number {
    const next = this.getProfileGeneration(profileId) + 1;
    this.state.profileGenerations[profileId] = next;
    return next;
  }

  registerActiveStream(stream: ActiveStreamHandle): () => void {
    this.activeStreams.add(stream);
    return () => {
      this.activeStreams.delete(stream);
    };
  }

  private closeStreamsMatching(predicate: (stream: ActiveStreamHandle) => boolean): number {
    let closed = 0;
    for (const stream of Array.from(this.activeStreams)) {
      if (predicate(stream)) {
        this.activeStreams.delete(stream);
        try {
          stream.close();
        } catch {
          // Best-effort stream teardown.
        }
        closed += 1;
      }
    }
    return closed;
  }

  createSession(params: {
    profileId: string;
    boundUserId: string | null;
    cloudSessionId?: string | null;
    browserChannelId: string;
    listenerKind: SessionListenerKind;
    authSource: SessionAuthSource;
    idleTimeoutMs?: number;
  }): IssuedSession {
    const nowMs = this.now();
    const sessionToken = crypto.randomBytes(32).toString("base64url"); // 256-bit opaque token
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    const sessionGeneration = this.getProfileGeneration(params.profileId);
    const idleTimeoutMs = Math.max(1_000, params.idleTimeoutMs ?? this.defaultIdleTimeoutMs);
    const absoluteExpiresAtMs =
      params.authSource === "cloud_ui_login" ? nowMs + this.cloudAbsoluteExpiryMs : null;

    const record: PersistedSessionRecord = {
      sessionId: crypto.randomUUID(),
      tokenSha256: sha256Hex(sessionToken),
      csrfTokenSha256: sha256Hex(csrfToken),
      profileId: params.profileId,
      boundUserId: params.boundUserId,
      cloudSessionId: params.cloudSessionId ?? null,
      browserChannelId: params.browserChannelId,
      sessionGeneration,
      listenerKind: params.listenerKind,
      authSource: params.authSource,
      createdAtMs: nowMs,
      lastInteractiveAtMs: nowMs,
      idleTimeoutMs,
      absoluteExpiresAtMs,
    };

    this.state.sessions.push(record);
    this.persistState();

    const maxAgeSec =
      absoluteExpiresAtMs !== null
        ? Math.max(1, Math.floor((absoluteExpiresAtMs - nowMs) / 1000))
        : undefined;

    return {
      sessionId: record.sessionId,
      sessionToken,
      csrfToken,
      profileId: record.profileId,
      sessionGeneration: record.sessionGeneration,
      listenerKind: record.listenerKind,
      cookieHeader: buildSessionCookie(record.listenerKind, sessionToken, maxAgeSec),
      expiresAtMs: absoluteExpiresAtMs,
      idleTimeoutMs,
    };
  }

  /**
   * Authenticates a session token, checking:
   * - listener kind binding
   * - browser channel binding
   * - profile sessionGeneration (stale tabs fail closed!)
   * - 15-minute idle timeout (only `"interactive"` activity refreshes idle timer!)
   * - 12-hour absolute expiry for cloud-authenticated sessions (NEVER extended!)
   */
  authenticateSession(params: {
    rawToken: string;
    listenerKind: SessionListenerKind;
    browserChannelId?: string;
    expectedSessionGeneration?: number;
    activityKind?: ActivityKind;
    csrfToken?: string;
    requireCsrf?: boolean;
  }): PersistedSessionRecord {
    const tokenHash = sha256Hex(params.rawToken.trim());
    const idx = this.state.sessions.findIndex((s) => timingSafeHexEqual(s.tokenSha256, tokenHash));
    if (idx === -1) {
      throw new SessionAuthError("session_not_found", "Session is missing or invalidated.", 401);
    }

    const session = this.state.sessions[idx]!;
    const nowMs = this.now();

    if (session.listenerKind !== params.listenerKind) {
      throw new SessionAuthError(
        "session_listener_mismatch",
        "Session cookie is bound to a different listener type.",
        401,
      );
    }
    if (params.browserChannelId && session.browserChannelId !== params.browserChannelId) {
      throw new SessionAuthError(
        "session_browser_mismatch",
        "Session is bound to a different browser channel.",
        401,
      );
    }

    const currentGen = this.getProfileGeneration(session.profileId);
    if (
      session.sessionGeneration !== currentGen ||
      (params.expectedSessionGeneration !== undefined &&
        params.expectedSessionGeneration !== currentGen)
    ) {
      this.revokeSessionById(session.sessionId);
      throw new SessionAuthError(
        "session_generation_stale",
        "Session generation is stale (profile locked or switched); re-authentication required.",
        401,
      );
    }

    if (session.absoluteExpiresAtMs !== null && nowMs >= session.absoluteExpiresAtMs) {
      this.revokeSessionById(session.sessionId);
      throw new SessionAuthError(
        "session_absolute_expired",
        "Cloud-authenticated session exceeded its 12-hour absolute limit.",
        401,
      );
    }

    if (nowMs - session.lastInteractiveAtMs >= session.idleTimeoutMs) {
      this.revokeSessionById(session.sessionId);
      throw new SessionAuthError(
        "session_idle_expired",
        "Session expired due to inactivity.",
        401,
      );
    }

    if (params.requireCsrf) {
      if (!params.csrfToken?.trim()) {
        throw new SessionAuthError("csrf_token_missing", "CSRF token required for mutation.", 403);
      }
      const candidateCsrfHash = sha256Hex(params.csrfToken.trim());
      if (!timingSafeHexEqual(candidateCsrfHash, session.csrfTokenSha256)) {
        throw new SessionAuthError("csrf_token_invalid", "Invalid CSRF token.", 403);
      }
    }

    // Critical invariant: ONLY interactive user activity resets the idle timer!
    // Background polling and WS keepalive traffic NEVER extend idle timeout.
    // Absolute 12-hour expiry is NEVER extended by activity OR step-up!
    const activityKind: ActivityKind = params.activityKind ?? "interactive";
    if (activityKind === "interactive") {
      session.lastInteractiveAtMs = nowMs;
      this.persistState();
    }

    return { ...session };
  }

  /**
   * Records a step-up authentication event on an existing session without ever
   * extending the 12-hour absolute expiry deadline!
   */
  recordStepUpOnSession(rawToken: string): PersistedSessionRecord {
    const session = this.authenticateSession({
      rawToken,
      listenerKind: this.findSessionListenerKind(rawToken),
      activityKind: "interactive",
    });
    // Explicitly preserve `absoluteExpiresAtMs` untouched!
    return session;
  }

  private findSessionListenerKind(rawToken: string): SessionListenerKind {
    const hash = sha256Hex(rawToken.trim());
    const found = this.state.sessions.find((s) => timingSafeHexEqual(s.tokenSha256, hash));
    if (!found) {
      throw new SessionAuthError("session_not_found", "Session is missing or invalidated.", 401);
    }
    return found.listenerKind;
  }

  revokeSessionById(sessionId: string): boolean {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => s.sessionId !== sessionId);
    const removed = this.state.sessions.length !== before;
    if (removed) {
      this.persistState();
    }
    this.closeStreamsMatching((stream) => stream.sessionId === sessionId);
    return removed;
  }

  /**
   * Immediately locks a profile: invalidates all sessions for that profile,
   * bumps `sessionGeneration` so stale tabs fail closed, and closes active WS/SSE
   * and in-flight export streams.
   */
  lockProfile(profileId: string): {
    newGeneration: number;
    revokedSessionCount: number;
    closedStreamCount: number;
  } {
    const newGeneration = this.bumpProfileGeneration(profileId);
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => s.profileId !== profileId);
    const revokedSessionCount = before - this.state.sessions.length;
    this.persistState();
    const closedStreamCount = this.closeStreamsMatching((stream) => stream.profileId === profileId);
    return { newGeneration, revokedSessionCount, closedStreamCount };
  }

  lockAllProfiles(): { revokedSessionCount: number; closedStreamCount: number } {
    const profileIds = new Set<string>([
      ...Object.keys(this.state.profileGenerations),
      ...this.state.sessions.map((s) => s.profileId),
      ...this.profileStore.listProfiles().map((p) => p.profileId),
    ]);
    for (const pid of profileIds) {
      this.bumpProfileGeneration(pid);
    }
    const revokedSessionCount = this.state.sessions.length;
    this.state.sessions = [];
    this.persistState();
    const closedStreamCount = this.closeStreamsMatching(() => true);
    return { revokedSessionCount, closedStreamCount };
  }

  onSwitchProfile(previousProfileId: string): {
    newGeneration: number;
    revokedSessionCount: number;
    closedStreamCount: number;
  } {
    return this.lockProfile(previousProfileId);
  }

  onShellMinimizeOrClose(mode: RuntimeMode): { locked: boolean; revokedSessionCount: number } {
    if (mode !== "family") {
      return { locked: false, revokedSessionCount: 0 };
    }
    const result = this.lockAllProfiles();
    return { locked: true, revokedSessionCount: result.revokedSessionCount };
  }

  onOsSuspendOrLock(): { revokedSessionCount: number; closedStreamCount: number } {
    return this.lockAllProfiles();
  }

  /**
   * Periodic cloud revocation check hook: queries the provided checker for
   * active cloud sessions and immediately invalidates any revoked sessions.
   */
  async runCloudRevocationCheck(
    isCloudSessionStillActive: (params: {
      profileId: string;
      boundUserId: string | null;
      cloudSessionId: string | null;
    }) => Promise<boolean>,
  ): Promise<{ checked: number; revokedSessionIds: string[] }> {
    const cloudSessions = this.state.sessions.filter((s) => s.authSource === "cloud_ui_login");
    const revokedSessionIds: string[] = [];

    for (const session of cloudSessions) {
      const stillActive = await isCloudSessionStillActive({
        profileId: session.profileId,
        boundUserId: session.boundUserId,
        cloudSessionId: session.cloudSessionId,
      });
      if (!stillActive) {
        this.bumpProfileGeneration(session.profileId);
        this.revokeSessionById(session.sessionId);
        revokedSessionIds.push(session.sessionId);
      }
    }

    return { checked: cloudSessions.length, revokedSessionIds };
  }

  // --------------------------------------------------------------------------
  // Remembered-Browser Picker Cookie (Unpaired Browsers Reveal ZERO Profiles!)
  // --------------------------------------------------------------------------

  rememberProfileInBrowser(params: {
    existingBrowserToken?: string | null;
    listenerKind: SessionListenerKind;
    profileId: string;
  }): { browserToken: string; cookieHeader: string; profiles: PickerProfilePreview[] } {
    const nowMs = this.now();
    let rawToken = params.existingBrowserToken?.trim() || "";
    let record: RememberedBrowserRecord | undefined;

    if (rawToken) {
      const hash = sha256Hex(rawToken);
      record = this.state.rememberedBrowsers.find(
        (b) =>
          b.listenerKind === params.listenerKind &&
          timingSafeHexEqual(b.browserTokenSha256, hash),
      );
    }

    if (!record) {
      rawToken = crypto.randomBytes(32).toString("base64url");
      record = {
        browserTokenSha256: sha256Hex(rawToken),
        browserId: crypto.randomUUID(),
        listenerKind: params.listenerKind,
        rememberedProfileIds: [],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.state.rememberedBrowsers.push(record);
    }

    if (!record.rememberedProfileIds.includes(params.profileId)) {
      record.rememberedProfileIds.push(params.profileId);
    }
    record.updatedAtMs = nowMs;
    this.persistState();

    return {
      browserToken: rawToken,
      cookieHeader: buildPickerCookie(params.listenerKind, rawToken),
      profiles: this.listRememberedProfilesForBrowser(rawToken, params.listenerKind),
    };
  }

  /**
   * Returns ONLY display names & avatars for profiles remembered by this specific
   * browser token. Unpaired browsers (missing/unknown token) receive `[]` — zero
   * profile enumeration!
   */
  listRememberedProfilesForBrowser(
    rawBrowserToken: string | null | undefined,
    listenerKind: SessionListenerKind,
  ): PickerProfilePreview[] {
    const trimmed = rawBrowserToken?.trim();
    if (!trimmed) {
      return [];
    }
    const hash = sha256Hex(trimmed);
    const record = this.state.rememberedBrowsers.find(
      (b) => b.listenerKind === listenerKind && timingSafeHexEqual(b.browserTokenSha256, hash),
    );
    if (!record) {
      return [];
    }

    const activeProfiles = new Map(
      this.profileStore.listProfiles().map((p) => [p.profileId, p]),
    );
    const previews: PickerProfilePreview[] = [];
    for (const pid of record.rememberedProfileIds) {
      const profile = activeProfiles.get(pid);
      if (profile && profile.status !== "deleting") {
        previews.push({
          profileId: profile.profileId,
          displayName: profile.displayName,
          avatarId: profile.avatarId,
        });
      }
    }
    return previews;
  }

  forgetProfileFromAllBrowsers(profileId: string): void {
    let changed = false;
    for (const browser of this.state.rememberedBrowsers) {
      const next = browser.rememberedProfileIds.filter((id) => id !== profileId);
      if (next.length !== browser.rememberedProfileIds.length) {
        browser.rememberedProfileIds = next;
        changed = true;
      }
    }
    if (changed) {
      this.persistState();
    }
  }

  revokeRememberedBrowser(rawBrowserToken: string): boolean {
    const hash = sha256Hex(rawBrowserToken.trim());
    const before = this.state.rememberedBrowsers.length;
    this.state.rememberedBrowsers = this.state.rememberedBrowsers.filter(
      (b) => !timingSafeHexEqual(b.browserTokenSha256, hash),
    );
    if (this.state.rememberedBrowsers.length !== before) {
      this.persistState();
      return true;
    }
    return false;
  }
}

// ============================================================================
// Same-Browser Mnevie Cloud UI Login, Step-Up & Profile Enrollment Coordinator
// ============================================================================

export interface SignedUiAuthProofClaims {
  purpose: DeviceAuthPurpose;
  canonicalUserId: string;
  nonce: string;
  audience: string;
  issuedAtMs: number;
  expiresAtMs: number;
  cloudSessionId?: string;
  operationDigest?: string;
  targetProfileId?: string;
}

export type UiProofTokenVerifier = (
  proofToken: string,
) => Promise<SignedUiAuthProofClaims | null> | SignedUiAuthProofClaims | null;

export interface PendingUiCloudAuthFlow {
  flowId: string;
  purpose: DeviceAuthPurpose;
  browserChallenge: string;
  browserChallengeHash: string;
  nonce: string;
  audience: string;
  expectedBoundUserId?: string;
  targetProfileId?: string;
  operationDigest?: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSec: number;
  expiresAt: string;
  createdAtMs: number;
}

export interface VerifiedUiProofResult {
  purpose: DeviceAuthPurpose;
  canonicalUserId: string;
  nonce: string;
  audience: string;
  cloudSessionId: string | null;
  operationDigest: string | null;
  targetProfileId: string | null;
  expiresAtIso: string;
  proofTokenSha256: string;
}

export interface UiCloudAuthCoordinatorOptions {
  authBaseUrl: string;
  clientId: string;
  installationId: string;
  applianceId?: string;
  audience: string;
  verifyProofToken: UiProofTokenVerifier;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Helper to create an Ed25519-signed compact proof token (`base64url(json).base64url(sig)`)
 * and matching verifier for production JWKS/public-key verification and tests.
 */
export function signUiAuthProofToken(
  claims: SignedUiAuthProofClaims,
  privateKey: crypto.KeyObject,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sigB64 = crypto.sign(null, Buffer.from(payloadB64, "utf8"), privateKey).toString("base64url");
  return `${payloadB64}.${sigB64}`;
}

export function createEd25519UiProofVerifier(publicKey: crypto.KeyObject): UiProofTokenVerifier {
  return (proofToken: string): SignedUiAuthProofClaims | null => {
    const parts = proofToken.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return null;
    }
    const [payloadB64, sigB64] = parts;
    const valid = crypto.verify(
      null,
      Buffer.from(payloadB64, "utf8"),
      publicKey,
      Buffer.from(sigB64, "base64url"),
    );
    if (!valid) {
      return null;
    }
    try {
      return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as SignedUiAuthProofClaims;
    } catch {
      return null;
    }
  };
}

export function computeOperationDigest(operation: string, params: Record<string, unknown> = {}): string {
  const keys = Object.keys(params).sort();
  const canonical = JSON.stringify({
    operation,
    params: Object.fromEntries(keys.map((k) => [k, params[k]])),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Coordinates same-browser Mnevie Cloud `ui_login`, `ui_step_up`, and `profile_enroll`
 * via `@mnevie/connector-kit/auth`, strictly binding browser challenge, nonce, audience,
 * expected canonical userId, 60s signed proof validity, single-use replay rejection,
 * and `user_code`/`device_code` redaction (ADR 008, MNE-870).
 */
export class UiCloudAuthCoordinator {
  private readonly authBaseUrl: string;
  private readonly clientId: string;
  private readonly installationId: string;
  private readonly applianceId?: string;
  private readonly audience: string;
  private readonly verifyProofToken: UiProofTokenVerifier;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly pendingFlows = new Map<string, PendingUiCloudAuthFlow>();
  private readonly consumedProofHashes = new Map<string, number>();

  constructor(options: UiCloudAuthCoordinatorOptions) {
    this.authBaseUrl = options.authBaseUrl;
    this.clientId = options.clientId;
    this.installationId = options.installationId;
    this.applianceId = options.applianceId;
    this.audience = options.audience;
    this.verifyProofToken = options.verifyProofToken;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep;
  }

  async startFlow(params: {
    purpose: Extract<DeviceAuthPurpose, "ui_login" | "ui_step_up" | "profile_enroll">;
    expectedBoundUserId?: string;
    targetProfileId?: string;
    operationDigest?: string;
    deviceKey?: string;
    deviceName?: string;
    signal?: AbortSignal;
  }): Promise<{
    flowId: string;
    purpose: DeviceAuthPurpose;
    browserChallenge: string;
    nonce: string;
    audience: string;
    verificationUri: string;
    verificationUriComplete: string;
    userCode: string;
    expiresAt: string;
    intervalSec: number;
  }> {
    const browserChallenge = crypto.randomBytes(32).toString("base64url");
    const browserChallengeHash = crypto
      .createHash("sha256")
      .update(browserChallenge, "utf8")
      .digest("base64url");
    const nonce = crypto.randomBytes(24).toString("base64url");

    let authResp: DeviceAuthorizationResponse;
    try {
      authResp = await startDeviceAuthorization({
        authBaseUrl: this.authBaseUrl,
        clientId: this.clientId,
        purpose: params.purpose,
        installationId: this.installationId,
        applianceId: this.applianceId,
        audience: this.audience,
        browserChallengeHash,
        nonce,
        expectedOwnerUserId: params.expectedBoundUserId,
        targetProfileId: params.targetProfileId,
        operationDigest: params.operationDigest,
        deviceKey: params.deviceKey,
        deviceName: params.deviceName,
        fetchImpl: this.fetchImpl,
        signal: params.signal,
        now: this.now,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SessionAuthError(
        "cloud_device_auth_start_failed",
        redactDeviceAuthSensitiveData(msg),
        502,
      );
    }

    const flowId = crypto.randomUUID();
    const pending: PendingUiCloudAuthFlow = {
      flowId,
      purpose: params.purpose,
      browserChallenge,
      browserChallengeHash,
      nonce,
      audience: this.audience,
      expectedBoundUserId: params.expectedBoundUserId,
      targetProfileId: params.targetProfileId,
      operationDigest: params.operationDigest,
      deviceCode: authResp.deviceCode,
      userCode: authResp.userCode,
      verificationUri: authResp.verificationUri,
      verificationUriComplete: authResp.verificationUriComplete,
      intervalSec: authResp.interval,
      expiresAt: authResp.expiresAt,
      createdAtMs: this.now(),
    };
    this.pendingFlows.set(flowId, pending);

    return {
      flowId,
      purpose: pending.purpose,
      browserChallenge,
      nonce,
      audience: pending.audience,
      verificationUri: pending.verificationUri,
      verificationUriComplete: pending.verificationUriComplete,
      userCode: pending.userCode,
      expiresAt: pending.expiresAt,
      intervalSec: pending.intervalSec,
    };
  }

  async pollAndVerifyFlow(params: {
    flowId: string;
    browserChallenge: string;
    expectedPurpose: Extract<DeviceAuthPurpose, "ui_login" | "ui_step_up" | "profile_enroll">;
    expectedBoundUserId?: string;
    expectedTargetProfileId?: string;
    expectedOperationDigest?: string;
    signal?: AbortSignal;
  }): Promise<{
    pollResult: DeviceAuthorizationPollResult;
    verifiedProof: VerifiedUiProofResult;
  }> {
    const flow = this.pendingFlows.get(params.flowId);
    if (!flow) {
      throw new SessionAuthError("auth_flow_not_found", "Unknown or already completed auth flow.", 401);
    }

    if (flow.purpose !== params.expectedPurpose) {
      throw new SessionAuthError(
        "proof_purpose_mismatch",
        `Auth flow purpose "${flow.purpose}" does not match expected purpose "${params.expectedPurpose}".`,
        403,
      );
    }

    const providedHash = crypto
      .createHash("sha256")
      .update(params.browserChallenge, "utf8")
      .digest("base64url");
    if (
      providedHash.length !== flow.browserChallengeHash.length ||
      !crypto.timingSafeEqual(Buffer.from(providedHash), Buffer.from(flow.browserChallengeHash))
    ) {
      throw new SessionAuthError(
        "browser_challenge_mismatch",
        "Browser challenge binding does not match this authorization flow.",
        403,
      );
    }

    let pollResult: DeviceAuthorizationPollResult;
    try {
      pollResult = await pollDeviceAuthorization({
        authBaseUrl: this.authBaseUrl,
        clientId: this.clientId,
        deviceCode: flow.deviceCode,
        userCode: flow.userCode,
        purpose: flow.purpose,
        intervalSec: flow.intervalSec,
        expiresAt: flow.expiresAt,
        browserChallengeHash: flow.browserChallengeHash,
        nonce: flow.nonce,
        audience: flow.audience,
        operationDigest: flow.operationDigest,
        installationId: this.installationId,
        fetchImpl: this.fetchImpl,
        now: this.now,
        sleep: this.sleep,
        signal: params.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SessionAuthError(
        "cloud_device_auth_poll_failed",
        redactDeviceAuthSensitiveData(msg, [flow.deviceCode, flow.userCode]),
        401,
      );
    }

    this.pendingFlows.delete(params.flowId);

    const rawProofToken =
      pollResult.kind === "ui_login_proof" || pollResult.kind === "ui_step_up_proof"
        ? pollResult.proofToken
        : pollResult.kind === "enrolled_active" || pollResult.kind === "enrolled_staged"
          ? pollResult.uiProofToken
          : null;

    if (!rawProofToken) {
      throw new SessionAuthError(
        "ui_proof_missing",
        "Cloud authorization response did not include a signed UI proof token.",
        401,
      );
    }

    const verifiedProof = await this.verifyAndConsumeSignedProof({
      proofToken: rawProofToken,
      expectedPurpose: params.expectedPurpose,
      expectedNonce: flow.nonce,
      expectedAudience: flow.audience,
      expectedBoundUserId: params.expectedBoundUserId ?? flow.expectedBoundUserId,
      expectedTargetProfileId: params.expectedTargetProfileId ?? flow.targetProfileId,
      expectedOperationDigest: params.expectedOperationDigest ?? flow.operationDigest,
    });

    return { pollResult, verifiedProof };
  }

  /**
   * Cryptographically verifies and single-use consumes a 60-second signed cloud UI proof.
   * Rejects invalid signatures, expired proofs (> 60s), replays, cross-purpose proofs,
   * audience/nonce mismatches, canonical userId mismatches, and operation/target mismatches.
   */
  async verifyAndConsumeSignedProof(params: {
    proofToken: string;
    expectedPurpose: DeviceAuthPurpose;
    expectedNonce?: string;
    expectedAudience?: string;
    expectedBoundUserId?: string;
    expectedTargetProfileId?: string;
    expectedOperationDigest?: string;
  }): Promise<VerifiedUiProofResult> {
    const proofHash = sha256Hex(params.proofToken);
    this.pruneExpiredConsumedProofs();

    if (this.consumedProofHashes.has(proofHash)) {
      throw new SessionAuthError(
        "proof_replay_rejected",
        "Signed UI authorization proof has already been consumed.",
        401,
      );
    }

    const claims = await this.verifyProofToken(params.proofToken);
    if (!claims) {
      throw new SessionAuthError(
        "proof_signature_invalid",
        "Signed UI authorization proof failed cryptographic verification.",
        401,
      );
    }

    const nowMs = this.now();
    if (claims.expiresAtMs <= nowMs) {
      throw new SessionAuthError(
        "proof_expired",
        "Signed UI authorization proof has expired.",
        401,
      );
    }
    if (claims.expiresAtMs - claims.issuedAtMs > UI_AUTH_PROOF_MAX_TTL_MS + 1_000) {
      throw new SessionAuthError(
        "proof_ttl_exceeded",
        "Signed UI authorization proof TTL exceeds maximum allowed 60 seconds.",
        401,
      );
    }
    if (claims.purpose !== params.expectedPurpose) {
      throw new SessionAuthError(
        "proof_purpose_mismatch",
        `Signed proof purpose "${claims.purpose}" cannot be used for "${params.expectedPurpose}".`,
        403,
      );
    }

    const expectedAudience = params.expectedAudience ?? this.audience;
    if (claims.audience !== expectedAudience) {
      throw new SessionAuthError(
        "proof_audience_mismatch",
        "Signed proof audience does not match this appliance installation.",
        403,
      );
    }
    if (params.expectedNonce && claims.nonce !== params.expectedNonce) {
      throw new SessionAuthError(
        "proof_nonce_mismatch",
        "Signed proof nonce does not match active browser challenge.",
        403,
      );
    }
    if (params.expectedBoundUserId && claims.canonicalUserId !== params.expectedBoundUserId) {
      throw new SessionAuthError(
        "proof_user_mismatch",
        "Authenticated Mnevie account does not match the profile's bound canonical user.",
        403,
      );
    }
    if (params.expectedTargetProfileId && claims.targetProfileId !== params.expectedTargetProfileId) {
      throw new SessionAuthError(
        "proof_target_profile_mismatch",
        "Step-up proof is not bound to the exact target profile.",
        403,
      );
    }
    if (params.expectedOperationDigest && claims.operationDigest !== params.expectedOperationDigest) {
      throw new SessionAuthError(
        "proof_operation_mismatch",
        "Step-up proof operation digest does not match the requested operation.",
        403,
      );
    }

    // Consume proof single-use until after its expiry.
    this.consumedProofHashes.set(proofHash, claims.expiresAtMs + 60_000);

    return {
      purpose: claims.purpose,
      canonicalUserId: claims.canonicalUserId,
      nonce: claims.nonce,
      audience: claims.audience,
      cloudSessionId: claims.cloudSessionId ?? null,
      operationDigest: claims.operationDigest ?? null,
      targetProfileId: claims.targetProfileId ?? null,
      expiresAtIso: new Date(claims.expiresAtMs).toISOString(),
      proofTokenSha256: proofHash,
    };
  }

  async activateStagedEnrollmentWithStepUp(
    options: ActivateStagedEnrollmentOptions,
  ): Promise<ActivateStagedEnrollmentResult> {
    try {
      return await activateStagedEnrollment({
        ...options,
        authBaseUrl: options.authBaseUrl ?? this.authBaseUrl,
        clientId: options.clientId ?? this.clientId,
        installationId: options.installationId ?? this.installationId,
        fetchImpl: options.fetchImpl ?? this.fetchImpl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SessionAuthError(
        "staged_enrollment_activation_failed",
        redactDeviceAuthSensitiveData(msg),
        400,
      );
    }
  }

  private pruneExpiredConsumedProofs(): void {
    const nowMs = this.now();
    for (const [hash, retainUntilMs] of this.consumedProofHashes) {
      if (retainUntilMs <= nowMs) {
        this.consumedProofHashes.delete(hash);
      }
    }
  }
}
