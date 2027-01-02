import { describe, expect, it } from "vitest";
import {
  EMAIL_PROVIDER_PRESETS,
  discoverImapEndpointForEmail,
  inferProviderFromEmail,
  resolveAndValidateImapHost,
  validateImapHostAndTls,
} from "../src/presets.js";

describe("@mnevie/incoming-email presets & SSRF/TLS guards (pure)", () => {
  it("infers provider presets from domain without exposing personal email PII", () => {
    expect(inferProviderFromEmail("alex@" + "gmail.com")?.id).toBe("gmail");
    expect(inferProviderFromEmail("alex@" + "icloud.com")?.id).toBe("icloud");
    expect(inferProviderFromEmail("alex@" + "outlook.com")?.authKind).toBe(
      "microsoft_oauth2",
    );
    expect(inferProviderFromEmail("alex@fastmail.com")?.imapHost).toBe(
      "imap.fastmail.com",
    );
    expect(inferProviderFromEmail("alex@example.com")).toBeNull();
    expect(EMAIL_PROVIDER_PRESETS.proton_bridge.allowLoopbackBridge).toBe(true);
  });

  it("blocks cloud metadata, private RFC1918, and unpermitted loopback IPs", () => {
    expect(
      validateImapHostAndTls({
        host: "169.254.169.254",
        port: 993,
        secure: true,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_private_ip_blocked" });

    expect(
      validateImapHostAndTls({
        host: ["10", "0", "0", "5"].join("."),
        port: 993,
        secure: true,
        allowLoopbackBridge: true,
      }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_private_ip_blocked" });

    expect(
      validateImapHostAndTls({
        host: "127.0.0.1",
        port: 1143,
        secure: false,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_loopback_blocked" });

    expect(
      validateImapHostAndTls({
        host: "127.0.0.1",
        port: 1143,
        secure: false,
        allowLoopbackBridge: true,
      }),
    ).toMatchObject({ ok: true, normalizedHost: "127.0.0.1" });

    expect(
      validateImapHostAndTls({
        host: "imap.example.com",
        port: 143,
        secure: false,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "tls_required" });

    expect(
      validateImapHostAndTls({
        host: "imap.example.com",
        port: 1430,
        secure: false,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "tls_required" });

    // allowLoopbackBridge=true must NOT disable TLS for non-loopback remote hosts
    expect(
      validateImapHostAndTls({
        host: "imap.example.com",
        port: 143,
        secure: false,
        allowLoopbackBridge: true,
      }),
    ).toMatchObject({ ok: false, errorCode: "tls_required" });

    // Reject non-canonical IPv4 literals and IPv4-compatible IPv6
    for (const badIp of ["0x7f000001", "2852039166", "0177.0.0.1"]) {
      expect(
        validateImapHostAndTls({
          host: badIp,
          port: 993,
          secure: true,
          allowLoopbackBridge: false,
        }),
      ).toMatchObject({ ok: false, errorCode: "invalid_imap_host" });
    }
    expect(
      validateImapHostAndTls({
        host: "::127.0.0.1",
        port: 993,
        secure: true,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_loopback_blocked" });
    expect(
      validateImapHostAndTls({
        host: "::169.254.169.254",
        port: 993,
        secure: true,
        allowLoopbackBridge: false,
      }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_private_ip_blocked" });
  });

  it("blocks DNS hostnames resolving to loopback or metadata IPs", async () => {
    const metaDns = await resolveAndValidateImapHost(
      {
        host: "evil.example.com",
        port: 993,
        secure: true,
        allowLoopbackBridge: false,
      },
      { lookupAll: async () => [{ address: "169.254.169.254", family: 4 }] },
    );
    expect(metaDns).toMatchObject({ ok: false, errorCode: "ssrf_private_ip_blocked" });

    const loopbackDns = await resolveAndValidateImapHost(
      {
        host: "rebind.example.com",
        port: 993,
        secure: true,
        allowLoopbackBridge: false,
      },
      { lookupAll: async () => [{ address: "127.0.0.1", family: 4 }] },
    );
    expect(loopbackDns).toMatchObject({ ok: false, errorCode: "ssrf_loopback_blocked" });
  });

  it("discovers custom IMAP endpoints via DNS SRV and falls back cleanly", async () => {
    const srvEndpoint = await discoverImapEndpointForEmail("alex@example.com", {
      resolveSrv: async () => [
        { name: "mail.example.com", port: 993, priority: 10, weight: 1 },
      ],
    });
    expect(srvEndpoint).toEqual({
      host: "mail.example.com",
      port: 993,
      secure: true,
      source: "dns_srv",
    });

    const fallback = await discoverImapEndpointForEmail("alex@example.com", {
      resolveSrv: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(fallback).toEqual({
      host: "imap.example.com",
      port: 993,
      secure: true,
      source: "fallback",
    });
  });
});
