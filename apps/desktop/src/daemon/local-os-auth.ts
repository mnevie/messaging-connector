import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { RuntimeMode } from "@mnevie/connector-core";
import { getPlatformKind, type PlatformKind } from "@mnevie/connector-kit/platform";
import {
  DaemonSessionManager,
  SessionAuthError,
  type IssuedSession,
} from "./session-manager.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_LAUNCH_SECRET_TTL_MS = 60 * 1000;

export class LocalOsAuthError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 403) {
    super(message);
    this.name = "LocalOsAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ============================================================================
// Single-User Desktop Loopback Per-Boot Launch Secret & Peer Reattachment
// ============================================================================

export interface ReattachPeerCredentials {
  uid?: number;
  pid?: number;
  expectedUid?: number;
  reattachProof?: string;
}

export interface DesktopLaunchSecretBrokerOptions {
  sessionManager: DaemonSessionManager;
  profileId: string;
  boundUserId: string | null;
  expectedUid?: number;
  launchSecretTtlMs?: number;
  now?: () => number;
}

interface PendingLaunchSecret {
  secretHash: string;
  issuedAtMs: number;
  expiresAtMs: number;
  consumed: boolean;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

/**
 * Manages per-boot single-use desktop shell launch secrets delivered over a
 * private parent-child pipe (never written to files, argv, URLs, or logs),
 * plus fail-closed peer verification for shell reattachment (ADR 008, MNE-870).
 */
export class DesktopLaunchSecretBroker {
  private readonly sessionManager: DaemonSessionManager;
  private readonly profileId: string;
  private readonly boundUserId: string | null;
  private readonly expectedUid: number | undefined;
  private readonly launchSecretTtlMs: number;
  private readonly now: () => number;

  private pendingLaunchSecret: PendingLaunchSecret | null = null;
  private reattachSharedKey: Buffer;

  constructor(options: DesktopLaunchSecretBrokerOptions) {
    this.sessionManager = options.sessionManager;
    this.profileId = options.profileId;
    this.boundUserId = options.boundUserId;
    this.expectedUid =
      options.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    this.launchSecretTtlMs = Math.max(1_000, options.launchSecretTtlMs ?? DEFAULT_LAUNCH_SECRET_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.reattachSharedKey = crypto.randomBytes(32);
  }

  /**
   * Issues a per-boot random single-use launch secret intended strictly for
   * private parent-child pipe delivery (never files, argv, URLs, or logs).
   */
  issueLaunchSecretForPipe(): { secret: string; expiresAtIso: string } {
    const secret = crypto.randomBytes(32).toString("base64url");
    const nowMs = this.now();
    const expiresAtMs = nowMs + this.launchSecretTtlMs;
    this.pendingLaunchSecret = {
      secretHash: sha256Hex(secret),
      issuedAtMs: nowMs,
      expiresAtMs,
      consumed: false,
    };
    return {
      secret,
      expiresAtIso: new Date(expiresAtMs).toISOString(),
    };
  }

  /**
   * Registers a single-use launch secret received exclusively over a private
   * parent-child pipe from the launching desktop shell process.
   */
  registerLaunchSecretFromPipe(secret: string): { expiresAtIso: string } {
    const trimmed = secret.trim();
    if (trimmed.length < 16) {
      throw new SessionAuthError(
        "launch_secret_invalid",
        "Launch secret received over private pipe is invalid.",
        400,
      );
    }
    const nowMs = this.now();
    const expiresAtMs = nowMs + this.launchSecretTtlMs;
    this.pendingLaunchSecret = {
      secretHash: sha256Hex(trimmed),
      issuedAtMs: nowMs,
      expiresAtMs,
      consumed: false,
    };
    return {
      expiresAtIso: new Date(expiresAtMs).toISOString(),
    };
  }

  /**
   * Exchanges the single-use launch secret on the loopback desktop listener
   * for a `loopback_http` session. Strictly rejects replays, expiry, and
   * non-loopback listeners (e.g., `--trusted-origin` proxy!).
   */
  exchangeLaunchSecret(params: {
    secret: string;
    listenerKind: "loopback_http" | "trusted_origin" | "lan_direct";
    browserChannelId: string;
  }): IssuedSession {
    if (params.listenerKind !== "loopback_http") {
      throw new SessionAuthError(
        "launch_secret_listener_forbidden",
        "Desktop shell launch credentials are strictly forbidden outside the loopback desktop listener.",
        403,
      );
    }

    const pending = this.pendingLaunchSecret;
    if (!pending || pending.consumed) {
      throw new SessionAuthError(
        "launch_secret_consumed",
        "Launch secret is missing or has already been consumed.",
        401,
      );
    }

    if (this.now() >= pending.expiresAtMs) {
      this.pendingLaunchSecret = null;
      throw new SessionAuthError("launch_secret_expired", "Launch secret has expired.", 401);
    }

    const candidateHash = sha256Hex(params.secret.trim());
    if (!timingSafeHexEqual(candidateHash, pending.secretHash)) {
      throw new SessionAuthError("launch_secret_invalid", "Invalid desktop launch secret.", 401);
    }

    pending.consumed = true;
    this.pendingLaunchSecret = null;

    return this.sessionManager.createSession({
      profileId: this.profileId,
      boundUserId: this.boundUserId,
      browserChannelId: params.browserChannelId,
      listenerKind: "loopback_http",
      authSource: "desktop_loopback",
    });
  }

  /**
   * Produces a peer reattachment HMAC proof bound to `(pid, uid, nonce)` for
   * trusted local desktop shell reattachment.
   */
  createReattachProof(pid: number, uid: number, nonce: string): string {
    return crypto
      .createHmac("sha256", this.reattachSharedKey)
      .update(`${pid}:${uid}:${nonce}`, "utf8")
      .digest("hex");
  }

  /**
   * Fail-closed peer verification for desktop shell reattachment.
   * Rejects missing peer UID/PID, mismatched OS user UID, or invalid proof.
   */
  verifyReattachPeer(params: {
    peerUid: number | undefined;
    peerPid: number | undefined;
    nonce: string;
    proofHex: string;
  }): boolean {
    if (
      params.peerUid === undefined ||
      params.peerPid === undefined ||
      !Number.isInteger(params.peerPid) ||
      params.peerPid <= 0
    ) {
      throw new LocalOsAuthError(
        "peer_credentials_unavailable",
        "Fail-closed: OS peer credentials (uid/pid) are required for shell reattachment.",
        403,
      );
    }
    if (this.expectedUid !== undefined && params.peerUid !== this.expectedUid) {
      throw new LocalOsAuthError(
        "peer_uid_mismatch",
        `Fail-closed: peer uid=${params.peerUid} does not match daemon owner uid=${this.expectedUid}.`,
        403,
      );
    }

    const expectedHex = this.createReattachProof(params.peerPid, params.peerUid, params.nonce);
    if (!timingSafeHexEqual(params.proofHex.trim().toLowerCase(), expectedHex)) {
      throw new LocalOsAuthError(
        "peer_reattach_proof_invalid",
        "Fail-closed: invalid shell reattachment peer proof.",
        403,
      );
    }
    return true;
  }
}

// ============================================================================
// Local OS Authenticator (macOS LocalAuthentication / Windows Hello / Test)
// ============================================================================

export type LocalSensitiveOperation =
  | "export_local_vault"
  | "view_local_diagnostics"
  | "manage_local_mcp_token"
  | "unlock_local_settings";

export type CloudAuthorityOperation =
  | "writer_switch"
  | "account_deletion"
  | "cloud_revocation"
  | "admin_profile_removal"
  | "admin_role_transfer"
  | "invite_family_member";

export type SensitiveOperationKind = LocalSensitiveOperation | CloudAuthorityOperation;

const CLOUD_AUTHORITY_OPERATIONS = new Set<string>([
  "writer_switch",
  "account_deletion",
  "cloud_revocation",
  "admin_profile_removal",
  "admin_role_transfer",
  "invite_family_member",
]);

export interface LocalOsAuthRequest {
  reason: string;
  operation: SensitiveOperationKind;
  runtimeMode: RuntimeMode;
  osLoginMode: boolean;
}

export interface LocalOsAuthResult {
  authenticated: boolean;
  mechanism: "macos_local_auth" | "windows_hello_credui" | "injected_test" | "unavailable";
  reason?: string;
}

export interface LocalOsAuthenticator {
  readonly kind: LocalOsAuthResult["mechanism"];
  authenticate(request: LocalOsAuthRequest): Promise<LocalOsAuthResult>;
}

/**
 * Policy guard ensuring Local OS auth is ONLY permitted for local sensitive
 * operations in single-user OS-login desktop mode, and NEVER bypasses Mnevie
 * Cloud step-up approval for cloud authority changes!
 */
export function assertLocalOsAuthPolicy(request: LocalOsAuthRequest): void {
  if (CLOUD_AUTHORITY_OPERATIONS.has(request.operation)) {
    throw new LocalOsAuthError(
      "cloud_step_up_required",
      `Operation "${request.operation}" modifies cloud or household authority and MUST use Mnevie Cloud step-up authentication; Local OS auth cannot bypass cloud approval.`,
      403,
    );
  }
  if (request.runtimeMode !== "single_user") {
    throw new LocalOsAuthError(
      "local_os_auth_single_user_only",
      "Local OS authentication is only permitted in single-user desktop mode; family mode requires Mnevie Cloud authentication.",
      403,
    );
  }
  if (!request.osLoginMode) {
    throw new LocalOsAuthError(
      "local_os_auth_disabled",
      "Local OS authentication is disabled because this profile uses cloud login mode.",
      403,
    );
  }
}

export type LocalOsCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultCommandRunner: LocalOsCommandRunner = async (command, args) => {
  const { stdout, stderr } = await execFileAsync(command, [...args], {
    timeout: 60_000,
    encoding: "utf8",
  });
  return { stdout, stderr };
};

export class MacOsLocalAuthenticator implements LocalOsAuthenticator {
  readonly kind = "macos_local_auth" as const;
  private readonly platform: PlatformKind;
  private readonly runCommand: LocalOsCommandRunner;

  constructor(options: { platform?: PlatformKind; runCommand?: LocalOsCommandRunner } = {}) {
    this.platform = options.platform ?? getPlatformKind();
    this.runCommand = options.runCommand ?? defaultCommandRunner;
  }

  async authenticate(request: LocalOsAuthRequest): Promise<LocalOsAuthResult> {
    assertLocalOsAuthPolicy(request);
    if (this.platform !== "macos") {
      return {
        authenticated: false,
        mechanism: "unavailable",
        reason: `macOS LocalAuthentication unavailable on platform "${this.platform}".`,
      };
    }

    const sanitizedReason = request.reason.replace(/["\\\n\r]/g, " ").trim() || "Authenticate Mnevie";
    const swiftScript = [
      "import LocalAuthentication",
      "import Foundation",
      "let ctx = LAContext()",
      "let sem = DispatchSemaphore(value: 0)",
      "var ok = false",
      "var err: NSError?",
      `if ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) {`,
      `  ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "${sanitizedReason}") { success, _ in ok = success; sem.signal() }`,
      "  sem.wait()",
      "}",
      "print(ok ? \"OK\" : \"DENIED\")",
    ].join("\n");

    try {
      const { stdout } = await this.runCommand("/usr/bin/swift", ["-e", swiftScript]);
      const ok = stdout.trim().endsWith("OK");
      return {
        authenticated: ok,
        mechanism: "macos_local_auth",
        ...(ok ? {} : { reason: "macOS LocalAuthentication was cancelled or denied." }),
      };
    } catch (err) {
      return {
        authenticated: false,
        mechanism: "macos_local_auth",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class WindowsHelloAuthenticator implements LocalOsAuthenticator {
  readonly kind = "windows_hello_credui" as const;
  private readonly platform: PlatformKind;
  private readonly runCommand: LocalOsCommandRunner;

  constructor(options: { platform?: PlatformKind; runCommand?: LocalOsCommandRunner } = {}) {
    this.platform = options.platform ?? getPlatformKind();
    this.runCommand = options.runCommand ?? defaultCommandRunner;
  }

  async authenticate(request: LocalOsAuthRequest): Promise<LocalOsAuthResult> {
    assertLocalOsAuthPolicy(request);
    if (this.platform !== "windows") {
      return {
        authenticated: false,
        mechanism: "unavailable",
        reason: `Windows Hello / CredUI unavailable on platform "${this.platform}".`,
      };
    }

    const sanitizedReason = request.reason.replace(/['"\n\r]/g, " ").trim() || "Authenticate Mnevie";
    const psScript = [
      "Add-Type -AssemblyName System.Runtime.WindowsRuntime;",
      `$res = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]::RequestVerificationAsync('${sanitizedReason}').GetAwaiter().GetResult();`,
      "if ($res -eq 'Verified') { 'OK' } else { 'DENIED' }",
    ].join(" ");

    try {
      const { stdout } = await this.runCommand("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psScript,
      ]);
      const ok = stdout.trim().endsWith("OK");
      return {
        authenticated: ok,
        mechanism: "windows_hello_credui",
        ...(ok ? {} : { reason: "Windows Hello / CredUI verification was denied." }),
      };
    } catch (err) {
      return {
        authenticated: false,
        mechanism: "windows_hello_credui",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export function createInjectableLocalOsAuthenticator(
  handler: (request: LocalOsAuthRequest) => Promise<boolean> | boolean,
): LocalOsAuthenticator {
  return {
    kind: "injected_test",
    async authenticate(request: LocalOsAuthRequest): Promise<LocalOsAuthResult> {
      assertLocalOsAuthPolicy(request);
      const ok = await handler(request);
      return {
        authenticated: ok,
        mechanism: "injected_test",
        ...(ok ? {} : { reason: "Local OS authentication denied." }),
      };
    },
  };
}
