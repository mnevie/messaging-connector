import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerExternalKeyfileProvider } from "../runtime/key-providers.js";
import { TrustedTimeGate } from "../runtime/trusted-time-gate.js";
import {
  AcmeDns01CertificateManager,
  ApplianceIdentityKeyStore,
  CloudApplianceDnsClient,
  DhcpIpWatcher,
  LOOPBACK_PROXY_HOST,
  TrustedOriginPolicy,
  buildDirectHostname,
  buildSignedApplianceRequestPayload,
  checkDnsRebindingRisk,
  computeAcmeDns01TxtValue,
  detectPrimaryPrivateIpv4,
  isPrivateRfc1918Ipv4,
  verifyApplianceSignature,
  type AcmeDirectoryAdapter,
} from "./appliance-tls.js";
import { ApplianceClaimManager, redactClaimSecrets } from "./claim-manager.js";
import { ProfileStore } from "./profile-store.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestKeyProvider(dataDir: string): DockerExternalKeyfileProvider {
  const keyDir = createTempDir("mnevie-tls-key-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(keyfilePath, 0o600);
  return new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
}

function joinIp(...octets: number[]): string {
  return octets.join(".");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 3: Appliance Claim Paths (A1, MNE-868)", () => {
  it("racing LAN setup code vs local SSH claim commits at most ONE and closes setup listener", async () => {
    const baseDir = createTempDir("mnevie-claim-race-");
    const nowMs = Date.UTC(2026, 6, 1, 10, 0, 0);
    const listenerEvents: Array<{ open: boolean; reason: string }> = [];
    const store = new ProfileStore({ baseDir, now: () => nowMs });
    const claimManager = new ApplianceClaimManager({
      profileStore: store,
      now: () => nowMs,
      onSetupListenerStateChanged: (open, reason) => listenerEvents.push({ open, reason }),
    });

    const lanCode = await claimManager.issueLanSetupCode();
    const sshCred = await claimManager.issueLocalLaunchCredential();
    expect(claimManager.isSetupListenerOpen()).toBe(true);

    const [lanRes, sshRes] = await Promise.allSettled([
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: lanCode.code,
        adminDisplayName: "LAN Admin",
        boundUserId: "user-lan",
        mode: "family",
      }),
      claimManager.claimInstallation({
        path: "local_loopback_ssh",
        credential: sshCred.credential,
        adminDisplayName: "SSH Admin",
        boundUserId: "user-ssh",
        mode: "single_user",
      }),
    ]);

    const winners = [lanRes, sshRes].filter((r) => r.status === "fulfilled");
    const losers = [lanRes, sshRes].filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(store.listProfiles()).toHaveLength(1);
    expect(claimManager.isSetupListenerOpen()).toBe(false);
    expect(listenerEvents[listenerEvents.length - 1]).toEqual({
      open: false,
      reason: "installation_claimed",
    });

    // Reusing either credential after claim is rejected.
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: lanCode.code,
        adminDisplayName: "Replay",
        boundUserId: "user-replay",
      }),
    ).rejects.toMatchObject({ code: "installation_already_claimed" });
  });

  it("enforces setup code TTL, 5-attempt cap, prior code invalidation on reissue, origin check, and secret redaction", async () => {
    const baseDir = createTempDir("mnevie-claim-codes-");
    let nowMs = Date.UTC(2026, 6, 1, 10, 0, 0);
    const store = new ProfileStore({ baseDir, now: () => nowMs });
    const claimManager = new ApplianceClaimManager({
      profileStore: store,
      now: () => nowMs,
    });

    const first = await claimManager.issueLanSetupCode();
    const second = await claimManager.issueLanSetupCode();
    expect(first.code).not.toBe(second.code);

    // Prior code invalidated on reissue!
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: first.code,
        adminDisplayName: "Admin",
        boundUserId: "user-1",
      }),
    ).rejects.toMatchObject({ code: "setup_code_invalid" });

    // Wrong origin rejected without leaking code.
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: second.code,
        origin: "https://other.mnevie.direct",
        expectedOrigin: "https://box-a.mnevie.direct",
        adminDisplayName: "Admin",
        boundUserId: "user-1",
      }),
    ).rejects.toMatchObject({ code: "origin_mismatch" });

    // 4 more bad attempts (total 5) exhaust and close setup listener.
    for (let i = 0; i < 4; i += 1) {
      await expect(
        claimManager.claimInstallation({
          path: "lan_setup_code",
          credential: "AAAA-BBBB-CCCC-DDDD",
          adminDisplayName: "Admin",
          boundUserId: "user-1",
        }),
      ).rejects.toMatchObject({ code: "setup_code_invalid" });
    }
    expect(claimManager.isSetupListenerOpen()).toBe(false);

    // Issue fresh code and expire after 10 minutes.
    const third = await claimManager.issueLanSetupCode();
    expect(claimManager.isSetupListenerOpen()).toBe(true);
    nowMs += 10 * 60 * 1000 + 1;
    expect(claimManager.isSetupListenerOpen()).toBe(false);
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: third.code,
        adminDisplayName: "Admin",
        boundUserId: "user-1",
      }),
    ).rejects.toMatchObject({ code: "setup_code_invalid" });

    // Redaction strips setup code from strings & query params.
    const redacted = redactClaimSecrets(
      `Failed with code ${third.code} at https://box.mnevie.direct?setup_code=${third.code}`,
      [third.code],
    );
    expect(redacted).not.toContain(third.code);
  });

  it("keeps LAN OFF on local SSH claim and blocks clean claim when existing unmanaged data is present", async () => {
    const sshDir = createTempDir("mnevie-claim-ssh-");
    const sshStore = new ProfileStore({ baseDir: sshDir });
    const sshClaim = new ApplianceClaimManager({ profileStore: sshStore });
    const cred = await sshClaim.issueLocalLaunchCredential();
    const res = await sshClaim.claimInstallation({
      path: "local_loopback_ssh",
      credential: cred.credential,
      adminDisplayName: "Local Owner",
      boundUserId: "user-local",
    });
    expect(res.lanEnabled).toBe(false);
    expect(sshStore.loadRegistry().lanConfig.enabled).toBe(false);

    // Existing unmanaged legacy data blocks clean claim!
    const existingDataDir = createTempDir("mnevie-claim-existing-");
    fs.mkdirSync(path.join(existingDataDir, "vault"), { recursive: true });
    fs.writeFileSync(path.join(existingDataDir, "vault", "state.bin"), "data");
    const existingStore = new ProfileStore({ baseDir: existingDataDir });
    const blockedClaim = new ApplianceClaimManager({ profileStore: existingStore });
    await expect(blockedClaim.issueLanSetupCode()).rejects.toMatchObject({
      code: "migration_or_recovery_required",
    });
  });
});

describe("Phase 3: RFC 1918 IPv4, Cloud DNS, ACME DNS-01 TLS & --trusted-origin (MNE-868)", () => {
  it("validates RFC 1918 private IPv4 addresses, detects DHCP changes, and checks DNS rebinding", async () => {
    const lan10 = joinIp(10, 42, 0, 15);
    const lan172 = joinIp(172, 16, 8, 4);
    const lan192 = joinIp(192, 168, 50, 22);
    const lan192Next = joinIp(192, 168, 50, 99);
    const publicIp = joinIp(203, 0, 113, 10);
    const loopbackIp = joinIp(127, 0, 0, 1);
    const cgnatIp = joinIp(100, 64, 1, 1);
    const nonPrivate172 = joinIp(172, 32, 0, 1);

    expect(isPrivateRfc1918Ipv4(lan10)).toBe(true);
    expect(isPrivateRfc1918Ipv4(lan172)).toBe(true);
    expect(isPrivateRfc1918Ipv4(lan192)).toBe(true);
    expect(isPrivateRfc1918Ipv4(publicIp)).toBe(false);
    expect(isPrivateRfc1918Ipv4(loopbackIp)).toBe(false);
    expect(isPrivateRfc1918Ipv4(cgnatIp)).toBe(false);
    expect(isPrivateRfc1918Ipv4(nonPrivate172)).toBe(false);

    const detected = detectPrimaryPrivateIpv4(() => ({
      lo0: [{ address: loopbackIp, netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: null }],
      en0: [{ address: lan192, netmask: "255.255.255.0", family: "IPv4", mac: "00:11:22:33:44:55", internal: false, cidr: null }],
    }));
    expect(detected).toBe(lan192);

    // DHCP watcher updates A-record automatically when private IP changes.
    let currentIp = lan192;
    const updates: string[] = [];
    const watcher = new DhcpIpWatcher({
      applianceId: "home-box-1",
      initialIp: lan192,
      detectIp: () => currentIp,
      dnsClient: {
        async updateARecord(_id, ip) {
          updates.push(ip);
          return { ok: true, privateIpv4: ip };
        },
      },
    });
    expect((await watcher.checkNow()).changed).toBe(false);
    currentIp = lan192Next;
    expect((await watcher.checkNow()).changed).toBe(true);
    expect(updates).toEqual([lan192Next]);

    // DNS rebinding check flags empty/mismatched responses.
    const okRebind = await checkDnsRebindingRisk("home-box-1.mnevie.direct", lan192Next, async () => [
      lan192Next,
    ]);
    expect(okRebind.rebindingOrFilteringSuspected).toBe(false);

    const blockedRebind = await checkDnsRebindingRisk(
      "home-box-1.mnevie.direct",
      lan192Next,
      async () => [],
    );
    expect(blockedRebind.rebindingOrFilteringSuspected).toBe(true);
  });

  it("signs CloudApplianceDnsClient requests with Ed25519 and rejects cross-installation mismatch", async () => {
    const baseDir = createTempDir("mnevie-dns-client-");
    const keyProvider = createTestKeyProvider(baseDir);
    const keyStore = new ApplianceIdentityKeyStore({
      baseDir,
      installationId: "inst-alpha",
      keyProvider,
    });
    const lanIp = joinIp(192, 168, 2, 14);
    const publicIp = joinIp(198, 51, 100, 9);

    let verifiedSignature = false;
    let respondWithWrongInstallation = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const bodyText = String(init?.body ?? "");
      const payload = buildSignedApplianceRequestPayload({
        method: init?.method ?? "POST",
        requestPath: url.pathname,
        timestampIso: headers.get("x-mnevie-timestamp") ?? "",
        nonce: headers.get("x-mnevie-nonce") ?? "",
        bodyText,
      });
      verifiedSignature = verifyApplianceSignature({
        publicKeySpkiB64Url: headers.get("x-mnevie-public-key") ?? "",
        payload,
        signatureB64Url: headers.get("x-mnevie-signature") ?? "",
      });

      if (url.pathname === "/api/appliances/register") {
        return new Response(
          JSON.stringify({
            applianceId: "box-alpha1",
            installationId: respondWithWrongInstallation ? "inst-other" : "inst-alpha",
            directHostname: buildDirectHostname("box-alpha1"),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, privateIpv4: lanIp }), { status: 200 });
    };

    const client = new CloudApplianceDnsClient({
      cloudBaseUrl: "https://cloud.mnevie.test",
      installationId: "inst-alpha",
      keyStore,
      fetchImpl: fakeFetch,
    });

    // Rejects non-RFC1918 IP before network call.
    await expect(client.registerAppliance({ privateIpv4: publicIp })).rejects.toMatchObject({
      code: "non_private_ip_rejected",
    });

    const reg = await client.registerAppliance({ privateIpv4: lanIp });
    expect(verifiedSignature).toBe(true);
    expect(reg.directHostname).toBe("box-alpha1.mnevie.direct");

    // Cross-installation mismatch rejected!
    respondWithWrongInstallation = true;
    await expect(client.registerAppliance({ privateIpv4: lanIp })).rejects.toMatchObject({
      code: "cross_installation_mismatch",
    });
  });

  it("runs ACME DNS-01 flow gated by TrustedTimeGate, cleans TXT records, and fails closed on expiry/key loss", async () => {
    const baseDir = createTempDir("mnevie-acme-");
    const keyProvider = createTestKeyProvider(baseDir);
    const keyStore = new ApplianceIdentityKeyStore({
      baseDir,
      installationId: "inst-acme",
      keyProvider,
    });

    let nowMs = Date.UTC(2020, 0, 1); // Untrusted RTC-less cold boot clock!
    const timeGate = new TrustedTimeGate({ now: () => nowMs });
    const txtOps: Array<{ action: "present" | "cleanup"; value: string }> = [];
    let observedPublicKeyPem = "";

    const mockAcme: AcmeDirectoryAdapter = {
      async createDns01Order({ hostname, accountThumbprintB64Url }) {
        const token = "acme-token-xyz";
        return {
          orderId: "ord-1",
          hostname,
          token,
          txtRecordValue: computeAcmeDns01TxtValue(token, accountThumbprintB64Url),
        };
      },
      async completeDns01ChallengeAndIssue({ hostname, publicKeySpkiPem }) {
        observedPublicKeyPem = publicKeySpkiPem;
        return {
          hostname,
          certificateChainPem: `-----BEGIN CERTIFICATE-----\nMOCK-${hostname}\n-----END CERTIFICATE-----\n`,
          notBeforeIso: new Date(nowMs - 1_000).toISOString(),
          notAfterIso: new Date(nowMs + 90 * 24 * 60 * 60 * 1000).toISOString(),
          issuer: "Mock ACME CA",
        };
      },
    };

    const certManager = new AcmeDns01CertificateManager({
      baseDir,
      installationId: "inst-acme",
      applianceId: "family-box-7",
      keyStore,
      dnsClient: {
        async setAcmeChallengeTxt(_id, action, txtValue) {
          txtOps.push({ action, value: txtValue });
          return { ok: true };
        },
      },
      acmeAdapter: mockAcme,
      trustedTimeGate: timeGate,
      now: () => nowMs,
    });

    // Blocked while clock is untrusted!
    await expect(certManager.issueOrRenewCertificate()).rejects.toMatchObject({
      code: "clock_untrusted",
    });
    expect((await certManager.evaluateLanTlsServeStatus()).canServe).toBe(false);

    // Sync clock -> ACME DNS-01 succeeds, presents & cleans TXT, keeps private key local!
    nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const cert = await certManager.issueOrRenewCertificate();
    expect(cert.hostname).toBe("family-box-7.mnevie.direct");
    expect(txtOps.map((o) => o.action)).toEqual(["present", "cleanup"]);
    expect(observedPublicKeyPem).toContain("PUBLIC KEY");
    expect(observedPublicKeyPem).not.toContain("PRIVATE");

    const healthy = await certManager.evaluateLanTlsServeStatus();
    expect(healthy.canServe).toBe(true);
    expect(healthy.renewalDue).toBe(false);

    // 65 days later -> within 30-day renewal window!
    nowMs += 65 * 24 * 60 * 60 * 1000;
    expect(certManager.isRenewalDue()).toBe(true);

    // Past expiry -> fails closed (stops serving LAN TLS)!
    nowMs += 30 * 24 * 60 * 60 * 1000;
    const expired = await certManager.evaluateLanTlsServeStatus();
    expect(expired.canServe).toBe(false);
    expect(expired.reason).toMatch(/expired/i);

    // Re-issue and simulate key loss -> fails closed!
    const refreshed = await certManager.issueOrRenewCertificate(true);
    expect(refreshed.hostname).toBe("family-box-7.mnevie.direct");
    expect((await certManager.evaluateLanTlsServeStatus()).canServe).toBe(true);
    await keyStore.deleteLocalTlsPrivateKey();
    const keyLost = await certManager.evaluateLanTlsServeStatus();
    expect(keyLost.canServe).toBe(false);
    expect(keyLost.reason).toMatch(/private key is missing/i);
  });

  it("enforces --trusted-origin loopback proxy isolation, rejects sibling origins, ignores X-Forwarded-*, and forbids shell credentials", () => {
    // Rejects non-HTTPS, wildcards, multiple origins, and paths.
    expect(() => new TrustedOriginPolicy("http://box.example.com")).toThrowError(/https/i);
    expect(() => new TrustedOriginPolicy("https://*.example.com")).toThrowError(/wildcards/i);
    expect(() => new TrustedOriginPolicy("https://a.example.com,https://b.example.com")).toThrowError();
    expect(() => new TrustedOriginPolicy("https://box.example.com/subpath")).toThrowError(/bare HTTPS/i);

    const policy = new TrustedOriginPolicy("https://mnevie.home.example");

    // Valid proxy request on 127.0.0.1 with ignored X-Forwarded-* headers.
    const ok = policy.validateRequest({
      listenerAddress: LOOPBACK_PROXY_HOST,
      method: "POST",
      headers: {
        host: "mnevie.home.example",
        origin: "https://mnevie.home.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "http",
      },
    });
    expect(ok.allowed).toBe(true);
    expect(ok.secureCookiesRequired).toBe(true);
    expect(ok.allowShellLaunchCredential).toBe(false);
    expect(ok.ignoredForwardedHeaders).toEqual(["x-forwarded-host", "x-forwarded-proto"]);

    // Rejects sibling *.mnevie.direct origin!
    const sibling = policy.validateRequest({
      listenerAddress: LOOPBACK_PROXY_HOST,
      method: "POST",
      headers: {
        host: "mnevie.home.example",
        origin: "https://other-box.mnevie.direct",
      },
    });
    expect(sibling.allowed).toBe(false);

    // Strictly forbids shell launch credentials on proxy listener!
    const withLaunchCred = policy.validateRequest({
      listenerAddress: LOOPBACK_PROXY_HOST,
      method: "POST",
      hasShellLaunchCredential: true,
      headers: {
        host: "mnevie.home.example",
        origin: "https://mnevie.home.example",
      },
    });
    expect(withLaunchCred.allowed).toBe(false);
    expect(withLaunchCred.reason).toMatch(/launch credentials are strictly forbidden/i);
  });
});
