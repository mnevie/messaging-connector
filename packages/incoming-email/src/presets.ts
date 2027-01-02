import dns from "node:dns/promises";
import net from "node:net";
import type { EmailAuthKind, EmailProviderId } from "./types.js";

export interface EmailProviderPreset {
  id: EmailProviderId;
  displayName: string;
  authKind: EmailAuthKind;
  imapHost: string;
  imapPort: number;
  secure: boolean;
  allowLoopbackBridge: boolean;
  appPasswordUrl?: string;
  domains: readonly string[];
  setupHint: string;
}

export const EMAIL_PROVIDER_PRESETS: Record<EmailProviderId, EmailProviderPreset> = {
  gmail: {
    id: "gmail",
    displayName: "Gmail",
    authKind: "app_password",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    appPasswordUrl: "https://myaccount.google.com/apppasswords",
    domains: ["gmail.com", "googlemail.com"],
    setupHint:
      "Enable 2-Step Verification on your Google Account and generate a 16-character App Password.",
  },
  icloud: {
    id: "icloud",
    displayName: "iCloud Mail",
    authKind: "app_password",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    appPasswordUrl: "https://account.apple.com",
    domains: ["icloud.com", "me.com", "mac.com"],
    setupHint:
      "Sign in at account.apple.com -> Sign-In and Security -> App-Specific Passwords.",
  },
  microsoft: {
    id: "microsoft",
    displayName: "Outlook / Microsoft 365",
    authKind: "microsoft_oauth2",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com", "office365.com"],
    setupHint:
      "Sign in with Microsoft OAuth2 (XOAUTH2). Basic password IMAP is disabled by Microsoft.",
  },
  fastmail: {
    id: "fastmail",
    displayName: "Fastmail",
    authKind: "app_password",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    appPasswordUrl: "https://app.fastmail.com/settings/security/tokens",
    domains: ["fastmail.com", "fastmail.fm"],
    setupHint:
      "Create a Fastmail App Password scoped strictly to IMAP access.",
  },
  yahoo: {
    id: "yahoo",
    displayName: "Yahoo Mail",
    authKind: "app_password",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    appPasswordUrl: "https://login.yahoo.com/account/security",
    domains: ["yahoo.com", "ymail.com"],
    setupHint:
      "Generate an App Password under Yahoo Account Security.",
  },
  proton_bridge: {
    id: "proton_bridge",
    displayName: "Proton Mail Bridge",
    authKind: "app_password",
    imapHost: "127.0.0.1",
    imapPort: 1143,
    secure: false, // Local Proton Bridge uses STARTTLS on 127.0.0.1:1143
    allowLoopbackBridge: true,
    domains: ["proton.me", "protonmail.com", "pm.me"],
    setupHint:
      "Run Proton Mail Bridge on this computer/appliance and paste the local 127.0.0.1 Bridge password.",
  },
  custom: {
    id: "custom",
    displayName: "Custom IMAP",
    authKind: "app_password",
    imapHost: "",
    imapPort: 993,
    secure: true,
    allowLoopbackBridge: false,
    domains: [],
    setupHint:
      "Enter your IMAP server hostname and port (993 TLS) or auto-discover via DNS SRV.",
  },
};

export function inferProviderFromEmail(email: string): EmailProviderPreset | null {
  const normalized = email.trim().toLowerCase();
  const atIdx = normalized.lastIndexOf("@");
  if (atIdx <= 0) return null;
  const domain = normalized.slice(atIdx + 1);
  for (const preset of Object.values(EMAIL_PROVIDER_PRESETS)) {
    if (preset.domains.includes(domain)) {
      return preset;
    }
  }
  return null;
}

function isIpv4PrivateOrLinkLocal(ip: string): { blocked: boolean; isLoopback: boolean } {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { blocked: true, isLoopback: false };
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) {
    return { blocked: false, isLoopback: true };
  }
  if (a === 0 || a === 10) {
    return { blocked: true, isLoopback: false };
  }
  if (a === 169 && b === 254) {
    return { blocked: true, isLoopback: false };
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return { blocked: true, isLoopback: false };
  }
  if (a === 192 && b === 168) {
    return { blocked: true, isLoopback: false };
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return { blocked: true, isLoopback: false };
  }
  return { blocked: false, isLoopback: false };
}

function isIpv6BlockedOrLoopback(ip: string): { blocked: boolean; isLoopback: boolean } {
  const lower = ip.toLowerCase();
  if (lower === "::1") {
    return { blocked: false, isLoopback: true };
  }
  if (lower.startsWith("::ffff:")) {
    return isIpv4PrivateOrLinkLocal(lower.slice(7));
  }
  // IPv4-compatible IPv6 (e.g. ::127.0.0.1, ::169.254.169.254)
  if (lower.startsWith("::") && lower.includes(".")) {
    return isIpv4PrivateOrLinkLocal(lower.slice(2));
  }
  if (
    lower === "::" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  ) {
    return { blocked: true, isLoopback: false };
  }
  return { blocked: false, isLoopback: false };
}

function isNonCanonicalIpLiteral(host: string): boolean {
  // Reject integer/hex/octal IPv4 encodings (e.g. 2852039166, 0x7f000001, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  const parts = host.split(".");
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))
  ) {
    if (net.isIP(host) !== 4) {
      return true;
    }
  }
  return false;
}

export function validateImapHostAndTls(params: {
  host: string;
  port: number;
  secure: boolean;
  allowLoopbackBridge: boolean;
}): { ok: true; normalizedHost: string } | { ok: false; errorCode: string; message: string } {
  const normalizedHost = params.host.trim().toLowerCase();
  if (!normalizedHost || /[\s/\\?#]/.test(normalizedHost)) {
    return {
      ok: false,
      errorCode: "invalid_imap_host",
      message: "IMAP hostname is invalid.",
    };
  }
  if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535) {
    return {
      ok: false,
      errorCode: "invalid_imap_port",
      message: "IMAP port must be between 1 and 65535.",
    };
  }

  if (isNonCanonicalIpLiteral(normalizedHost)) {
    return {
      ok: false,
      errorCode: "invalid_imap_host",
      message: "Non-canonical IP address encodings are not allowed for IMAP hosts.",
    };
  }

  const isLocalhostName =
    normalizedHost === "localhost" || normalizedHost.endsWith(".localhost");
  const ipFamily = net.isIP(normalizedHost);
  let isValidatedLoopback = false;

  if (isLocalhostName) {
    if (!params.allowLoopbackBridge) {
      return {
        ok: false,
        errorCode: "ssrf_loopback_blocked",
        message:
          "Loopback IMAP hosts are blocked unless Proton Mail Bridge mode is explicitly enabled.",
      };
    }
    isValidatedLoopback = true;
  } else if (ipFamily === 4) {
    const check = isIpv4PrivateOrLinkLocal(normalizedHost);
    if (check.isLoopback) {
      if (!params.allowLoopbackBridge) {
        return {
          ok: false,
          errorCode: "ssrf_loopback_blocked",
          message:
            "127.0.0.1 is blocked unless Proton Mail Bridge mode is explicitly enabled.",
        };
      }
      isValidatedLoopback = true;
    } else if (check.blocked) {
      return {
        ok: false,
        errorCode: "ssrf_private_ip_blocked",
        message: "Private, link-local, and cloud metadata IP addresses are blocked for IMAP.",
      };
    }
  } else if (ipFamily === 6) {
    const check = isIpv6BlockedOrLoopback(normalizedHost);
    if (check.isLoopback) {
      if (!params.allowLoopbackBridge) {
        return {
          ok: false,
          errorCode: "ssrf_loopback_blocked",
          message:
            "Loopback IPv6 ::1 is blocked unless Proton Mail Bridge mode is explicitly enabled.",
        };
      }
      isValidatedLoopback = true;
    } else if (check.blocked) {
      return {
        ok: false,
        errorCode: "ssrf_private_ip_blocked",
        message: "Private, link-local, and ULA IPv6 addresses are blocked for IMAP.",
      };
    }
  }

  if (
    normalizedHost === "metadata.google.internal" ||
    normalizedHost.endsWith(".internal") ||
    normalizedHost.endsWith(".local")
  ) {
    return {
      ok: false,
      errorCode: "ssrf_internal_host_blocked",
      message: "Internal/metadata hostnames cannot be used as IMAP servers.",
    };
  }

  // Remote hosts must always use TLS; allowLoopbackBridge only relaxes TLS for validated loopback hosts.
  if (!params.secure && !isValidatedLoopback) {
    return {
      ok: false,
      errorCode: "tls_required",
      message: "Encrypted TLS is required for remote IMAP connections.",
    };
  }

  return { ok: true, normalizedHost };
}

export type LookupAllFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export async function resolveAndValidateImapHost(
  params: {
    host: string;
    port: number;
    secure: boolean;
    allowLoopbackBridge: boolean;
  },
  options: { lookupAll?: LookupAllFn } = {},
): Promise<
  | { ok: true; normalizedHost: string; resolvedAddresses: Array<{ address: string; family: number }> }
  | { ok: false; errorCode: string; message: string }
> {
  const staticCheck = validateImapHostAndTls(params);
  if (!staticCheck.ok) {
    return staticCheck;
  }

  const host = staticCheck.normalizedHost;
  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    return {
      ok: true,
      normalizedHost: host,
      resolvedAddresses: [{ address: host, family: ipFamily }],
    };
  }

  const lookupAll =
    options.lookupAll ??
    ((name: string) => dns.lookup(name, { all: true, verbatim: true }));

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupAll(host);
  } catch {
    return {
      ok: false,
      errorCode: "imap_unreachable",
      message: "Could not resolve IMAP server hostname.",
    };
  }

  if (records.length === 0) {
    return {
      ok: false,
      errorCode: "imap_unreachable",
      message: "IMAP server hostname resolved to zero addresses.",
    };
  }

  for (const rec of records) {
    const check =
      rec.family === 6
        ? isIpv6BlockedOrLoopback(rec.address)
        : isIpv4PrivateOrLinkLocal(rec.address);
    if (check.isLoopback && !params.allowLoopbackBridge) {
      return {
        ok: false,
        errorCode: "ssrf_loopback_blocked",
        message: "IMAP hostname resolved to a loopback IP address.",
      };
    }
    if (check.blocked) {
      return {
        ok: false,
        errorCode: "ssrf_private_ip_blocked",
        message: "IMAP hostname resolved to a private, link-local, or metadata IP address.",
      };
    }
  }

  return {
    ok: true,
    normalizedHost: host,
    resolvedAddresses: records,
  };
}

export interface DiscoveredImapEndpoint {
  host: string;
  port: number;
  secure: boolean;
  source: "preset" | "dns_srv" | "fallback";
}

export type ResolveSrvFn = (
  hostname: string,
) => Promise<Array<{ name: string; port: number; priority: number; weight: number }>>;

export async function discoverImapEndpointForEmail(
  email: string,
  options: { resolveSrv?: ResolveSrvFn } = {},
): Promise<DiscoveredImapEndpoint | null> {
  const preset = inferProviderFromEmail(email);
  if (preset && preset.imapHost) {
    return {
      host: preset.imapHost,
      port: preset.imapPort,
      secure: preset.secure,
      source: "preset",
    };
  }

  const atIdx = email.trim().toLowerCase().lastIndexOf("@");
  if (atIdx <= 0) return null;
  const domain = email.trim().toLowerCase().slice(atIdx + 1);
  if (!domain || !domain.includes(".")) return null;

  const resolveSrv = options.resolveSrv ?? ((name: string) => dns.resolveSrv(name));
  try {
    const records = await resolveSrv(`_imaps._tcp.${domain}`);
    const sorted = [...records]
      .filter((r) => r.name && r.port > 0)
      .sort((a, b) => a.priority - b.priority || b.weight - a.weight);
    const best = sorted[0];
    if (best) {
      const hostCheck = validateImapHostAndTls({
        host: best.name,
        port: best.port,
        secure: true,
        allowLoopbackBridge: false,
      });
      if (hostCheck.ok) {
        return {
          host: hostCheck.normalizedHost,
          port: best.port,
          secure: true,
          source: "dns_srv",
        };
      }
    }
  } catch {
    // SRV record absent or DNS unavailable; fall back to imap.<domain>:993
  }

  return {
    host: `imap.${domain}`,
    port: 993,
    secure: true,
    source: "fallback",
  };
}
