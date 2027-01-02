import type { ImapClientAdapter } from "../sync/imap-client-adapter.js";
import type { EmailFolderInfo, EmailProviderId } from "../types.js";
import { type LookupAllFn, resolveAndValidateImapHost } from "../presets.js";

export interface AppPasswordProbeResult {
  ok: true;
  folders: EmailFolderInfo[];
}

export interface AppPasswordProbeFailure {
  ok: false;
  errorCode: string;
  errorMessage: string;
}

export function classifyImapAuthError(
  err: unknown,
  provider: EmailProviderId,
): { errorCode: string; errorMessage: string } {
  const rawMessage = err instanceof Error ? err.message : String(err ?? "");
  const code =
    err && typeof err === "object" && "responseStatus" in err
      ? String((err as { responseStatus?: unknown }).responseStatus ?? "")
      : "";
  const combined = `${code} ${rawMessage}`.toLowerCase();

  if (combined.includes("application-specific password") || combined.includes("app password")) {
    return {
      errorCode: "app_password_required",
      errorMessage:
        provider === "gmail"
          ? "Google requires a 16-character App Password (not your regular Google password)."
          : "This provider requires an App-Specific Password.",
    };
  }

  if (
    combined.includes("authenticationfailed") ||
    combined.includes("invalid credentials") ||
    combined.includes("login failed") ||
    combined.includes("bad credentials") ||
    combined.includes("auth")
  ) {
    if (provider === "gmail") {
      return {
        errorCode: "imap_auth_failed",
        errorMessage:
          "Google rejected your credentials. Ensure 2-Step Verification is enabled and enter a 16-character App Password.",
      };
    }
    if (provider === "icloud") {
      return {
        errorCode: "imap_auth_failed",
        errorMessage:
          "Apple rejected your credentials. Use your Apple Account email and an App-Specific Password from account.apple.com.",
      };
    }
    return {
      errorCode: "imap_auth_failed",
      errorMessage:
        "IMAP authentication failed. Check your email address and App Password.",
    };
  }

  if (combined.includes("imap") && combined.includes("disabled")) {
    return {
      errorCode: "imap_disabled",
      errorMessage:
        "IMAP access is disabled on this mailbox. Enable IMAP in your provider settings.",
    };
  }

  if (
    combined.includes("certificate") ||
    combined.includes("tls") ||
    combined.includes("ssl")
  ) {
    return {
      errorCode: "tls_error",
      errorMessage: "TLS certificate verification failed for this IMAP server.",
    };
  }

  if (combined.includes("timeout") || combined.includes("etimedout")) {
    return {
      errorCode: "imap_timeout",
      errorMessage: "Timed out connecting to the IMAP server. Verify host and port.",
    };
  }

  if (
    combined.includes("enotfound") ||
    combined.includes("econnrefused") ||
    combined.includes("ehostunreach")
  ) {
    return {
      errorCode: "imap_unreachable",
      errorMessage: "Could not reach the IMAP server. Check hostname, port, or network.",
    };
  }

  return {
    errorCode: "imap_connection_failed",
    errorMessage: "Could not connect to the IMAP server.",
  };
}

export async function verifyAppPasswordConnection(params: {
  adapter: ImapClientAdapter;
  provider: EmailProviderId;
  host: string;
  port: number;
  secure: boolean;
  allowLoopbackBridge: boolean;
  email: string;
  password: string;
  timeoutMs?: number;
  lookupAll?: LookupAllFn;
}): Promise<AppPasswordProbeResult | AppPasswordProbeFailure> {
  const email = params.email.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      ok: false,
      errorCode: "invalid_email",
      errorMessage: "Enter a valid email address.",
    };
  }

  if (!params.password || params.password.trim().length === 0) {
    return {
      ok: false,
      errorCode: "missing_password",
      errorMessage: "Enter your App Password.",
    };
  }

  const hostValidation = await resolveAndValidateImapHost(
    {
      host: params.host,
      port: params.port,
      secure: params.secure,
      allowLoopbackBridge: params.allowLoopbackBridge,
    },
    { lookupAll: params.lookupAll },
  );
  if (!hostValidation.ok) {
    return {
      ok: false,
      errorCode: hostValidation.errorCode,
      errorMessage: hostValidation.message,
    };
  }

  const timeoutMs = params.timeoutMs ?? 15_000;
  try {
    const folders = await params.adapter.verifyAndListFolders({
      host: hostValidation.normalizedHost,
      port: params.port,
      secure: params.secure,
      auth: {
        kind: "app_password",
        user: email,
        pass: params.password,
      },
      timeoutMs,
    });
    return { ok: true, folders };
  } catch (err) {
    const classified = classifyImapAuthError(err, params.provider);
    return {
      ok: false,
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
    };
  }
}
