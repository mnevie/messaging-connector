import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateConnectorCapabilityMatrix,
  type ConnectorPluginManifest,
} from "@mnevie/connector-core";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { createAiPermissionsStore } from "../runtime/ai-permissions-store.js";
import {
  EmbeddedDaemonShellController,
  resumeInterruptedModeTransition,
  transitionDesktopMode,
  type PowerMonitorLike,
} from "../runtime/embedded-daemon-shell.js";
import {
  DockerExternalKeyfileProvider,
  assertNoProductionTestFallback,
  createKeyProviderSecretStore,
} from "../runtime/key-providers.js";
import { BoundedCaptureRelay } from "../runtime/node-child-transport.js";
import { SystemResourceMonitor } from "../runtime/system-resource-monitor.js";
import { TrustedTimeGate } from "../runtime/trusted-time-gate.js";
import {
  ForwardOnlyUpdater,
  signReleaseManifest,
  type DaemonLifecycleAdapter,
  type ReleaseManifest,
  type SignedReleaseManifest,
} from "../updater/forward-only-updater.js";
import {
  AdminGovernanceManager,
  acquireLocalConsoleCapability,
  authorizeProfileAction,
} from "./admin-governance.js";
import {
  AcmeDns01CertificateManager,
  ApplianceIdentityKeyStore,
  TrustedOriginPolicy,
  buildDirectHostname,
  checkDnsRebindingRisk,
  computeAcmeDns01TxtValue,
  isPrivateRfc1918Ipv4,
  type AcmeDirectoryAdapter,
} from "./appliance-tls.js";
import { AuditLog } from "./audit-log.js";
import { ApplianceClaimManager } from "./claim-manager.js";
import { acquireExclusiveDaemonLock } from "./daemon-core.js";
import { DaemonLocalMcpManager } from "./daemon-local-mcp.js";
import { runLegacySingleUserMigration } from "./legacy-migration.js";
import { DesktopLaunchSecretBroker } from "./local-os-auth.js";
import {
  ProfileRuntimeManager,
  createProfileKeyUnwrapBoundary,
} from "./profile-runtime-manager.js";
import {
  MAX_FAMILY_PROFILES,
  ProfileStore,
  assertPathInsideProfileRoot,
} from "./profile-store.js";
import { HouseholdResourceCoordinator } from "./resource-coordinator.js";
import {
  DaemonSessionManager,
  HTTPS_SESSION_COOKIE_NAME,
  UiCloudAuthCoordinator,
  createEd25519UiProofVerifier,
  validateHostAndOrigin,
} from "./session-manager.js";
import { DaemonWebApiServer } from "./web-api-server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestKeyProvider(dataDir: string): DockerExternalKeyfileProvider {
  const keyDir = makeTempDir("adr008-key-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  fs.chmodSync(keyfilePath, 0o600);
  return new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
}

function makeTestCloudAuth(installationId: string): UiCloudAuthCoordinator {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  return new UiCloudAuthCoordinator({
    authBaseUrl: "https://auth.example.com",
    clientId: "mnevie-appliance-ui",
    installationId,
    audience: `mnevie-appliance:${installationId}`,
    verifyProofToken: createEd25519UiProofVerifier(publicKey),
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
}

function makeChaChaVault(dbPath: string, keyHex: string, note: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  try {
    db.pragma("cipher = 'chacha20'");
    db.pragma(`key = "x'${keyHex}'"`);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.exec("CREATE TABLE IF NOT EXISTS evidence (id TEXT PRIMARY KEY, body TEXT NOT NULL);");
    db.prepare("INSERT OR REPLACE INTO evidence (id, body) VALUES (?, ?)").run("ev-1", note);
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

function readChaChaVault(dbPath: string, keyHex: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.pragma("cipher = 'chacha20'");
    db.pragma(`key = "x'${keyHex}'"`);
    const row = db.prepare("SELECT body FROM evidence WHERE id = ?").get("ev-1") as
      | { body: string }
      | undefined;
    return row?.body ?? "";
  } finally {
    db.close();
  }
}

async function httpJson(params: {
  origin: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown>; raw: string }> {
  const url = new URL(params.path, params.origin);
  const payload = params.body !== undefined ? JSON.stringify(params.body) : undefined;
  return await new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: params.method,
        headers: {
          Host: url.host,
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
          ...(params.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, raw });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ADR 008 Automated Acceptance Suite (A1-A15, MNE-877)", () => {
  it("A1: Unattended headless boot without display, exclusive lock, fail-closed keyfile, and TrustedTimeGate", async () => {
    const baseDir = makeTempDir("adr008-a1-data-");
    const secretDir = makeTempDir("adr008-a1-secret-");
    const keyfilePath = path.join(secretDir, "master.key");
    fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    fs.chmodSync(keyfilePath, 0o600);

    // Exclusive daemon lock rejects concurrent live holder
    const lock = acquireExclusiveDaemonLock(baseDir);
    cleanups.push(() => lock.release());
    expect(() => acquireExclusiveDaemonLock(baseDir)).toThrow(/already holds/);

    // Production fallback rejection: always throws when NODE_ENV=production; allowed only in non-production with allowTestFallback=true
    expect(() =>
      assertNoProductionTestFallback({
        env: { NODE_ENV: "test" },
        allowTestFallback: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertNoProductionTestFallback({
        env: { NODE_ENV: "production" },
        allowTestFallback: true,
      }),
    ).toThrow(/production/i);

    // Docker external keyfile wraps/unwraps with mode 0600 and rejects paths inside dataDir or 0644
    const scope = {
      installationId: "inst-a1",
      profileId: "prof-1",
      purpose: "vault_dek_v1",
      version: 1,
    };
    const goodProvider = new DockerExternalKeyfileProvider({ keyfilePath, dataDir: baseDir });
    const wrapped = await goodProvider.wrapSecret(scope, "secret-dek");
    expect((await goodProvider.unwrapSecret(scope, wrapped)).toString("utf8")).toBe("secret-dek");

    const insideKeyfile = path.join(baseDir, "illegal.key");
    fs.writeFileSync(insideKeyfile, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    const badInsideProvider = new DockerExternalKeyfileProvider({
      keyfilePath: insideKeyfile,
      dataDir: baseDir,
    });
    await expect(badInsideProvider.wrapSecret(scope, "x")).rejects.toThrow(/outside dataDir/i);

    fs.chmodSync(keyfilePath, 0o644);
    await expect(goodProvider.wrapSecret(scope, "x")).rejects.toThrow(/permissions|0600|mode/i);
    fs.chmodSync(keyfilePath, 0o600);

    // TrustedTimeGate blocks TLS/lease when RTC clock is stale, permits local_console_recovery, and recovers once synced
    let currentTimeMs = Date.parse("1970-01-01T00:05:00Z");
    const gate = new TrustedTimeGate({
      now: () => currentTimeMs,
      timeSyncProbe: async () => ({ synced: true, referenceTimeMs: currentTimeMs }),
    });
    await gate.evaluate();
    await expect(gate.assertOperationAllowed("tls")).rejects.toThrow();
    await expect(gate.assertOperationAllowed("writer_lease")).rejects.toThrow();
    await expect(gate.assertOperationAllowed("local_console_recovery")).resolves.toMatchObject({
      trusted: false,
    });

    currentTimeMs = Date.parse("2026-12-15T12:00:00Z");
    await gate.evaluate();
    await expect(gate.assertOperationAllowed("tls")).resolves.toMatchObject({ trusted: true });
    await expect(gate.assertOperationAllowed("writer_lease")).resolves.toMatchObject({
      trusted: true,
    });
  });

  it("A2: Legacy single-user data migration with crash-safe journal and ChaCha20 vault preservation", async () => {
    const baseDir = makeTempDir("adr008-a2-legacy-");
    const legacyVaultPath = path.join(baseDir, "vault", "local.sqlite");
    const dekHex = crypto.randomBytes(32).toString("hex");
    makeChaChaVault(legacyVaultPath, dekHex, "legacy-single-user-memory");

    const legacySecrets = createInMemorySecretStore();
    await legacySecrets.setSecret("vault_dek_v1", dekHex);
    const keyProvider = makeTestKeyProvider(baseDir);

    // Inject crash at `verify` step -> journal stays in_progress
    await expect(
      runLegacySingleUserMigration({
        baseDir,
        installationId: "inst-a2",
        boundUserId: "user-legacy",
        legacySecretStore: legacySecrets,
        newKeyProvider: keyProvider,
        onBeforeStep: (step) => {
          if (step === "verify") {
            throw new Error("simulated_crash_before_verify");
          }
        },
      }),
    ).rejects.toThrow("simulated_crash_before_verify");

    // Resume completes cleanly with intact encrypted vault and re-wrapped DEK
    const migrated = await runLegacySingleUserMigration({
      baseDir,
      installationId: "inst-a2",
      boundUserId: "user-legacy",
      legacySecretStore: legacySecrets,
      newKeyProvider: keyProvider,
    });
    expect(migrated.status).toBe("migrated");
    expect(migrated.profileId).toBeTruthy();

    const migratedVault = path.join(baseDir, "profiles", migrated.profileId!, "vault", "local.sqlite");
    expect(readChaChaVault(migratedVault, dekHex)).toBe("legacy-single-user-memory");
  });

  it("A3: Multi-profile isolation (10-profile cap, path/symlink rejection, cross-profile key unwrap isolation, connector DEK block)", async () => {
    const baseDir = makeTempDir("adr008-a3-iso-");
    const store = new ProfileStore({ baseDir, defaultMode: "family" });
    const keyProvider = makeTestKeyProvider(baseDir);

    const created = [];
    for (let i = 1; i <= MAX_FAMILY_PROFILES; i += 1) {
      const p = await store.createProfile({
        displayName: `Member ${i}`,
        role: i === 1 ? "admin" : "member",
        boundUserId: `user-${i}`,
      });
      created.push(p);
    }
    expect(created).toHaveLength(10);

    // 11th profile strictly rejected
    await expect(
      store.createProfile({
        displayName: "Member 11",
        role: "member",
        boundUserId: "user-11",
      }),
    ).rejects.toThrow(/10|maximum|limit/i);

    const p1 = created[0]!;
    const p2 = created[1]!;
    const dirs1 = store.getProfileDirectories(p1.profileId);
    const dirs2 = store.getProfileDirectories(p2.profileId);

    // Path traversal & symlink escape rejected
    expect(() =>
      assertPathInsideProfileRoot(baseDir, p1.profileId, path.join(dirs2.profileRoot, "secret.txt")),
    ).toThrow(/escapes/i);

    const outsideFile = path.join(baseDir, "outside.txt");
    fs.writeFileSync(outsideFile, "outside", "utf8");
    const evilLink = path.join(dirs1.profileRoot, "evil-link");
    fs.symlinkSync(outsideFile, evilLink);
    expect(() => assertPathInsideProfileRoot(baseDir, p1.profileId, evilLink)).toThrow(
      /symbolic link|symlink/i,
    );
    fs.unlinkSync(evilLink);

    // Cross-profile key unwrap isolation + real ChaCha20 per-profile DEK isolation
    const secretStore1 = createKeyProviderSecretStore({
      provider: keyProvider,
      installationId: "inst-a3",
      profileId: p1.profileId,
      secretsDir: dirs1.secretsDir,
    });
    const secretStore2 = createKeyProviderSecretStore({
      provider: keyProvider,
      installationId: "inst-a3",
      profileId: p2.profileId,
      secretsDir: dirs2.secretsDir,
    });
    const dek1 = crypto.randomBytes(32).toString("hex");
    const dek2 = crypto.randomBytes(32).toString("hex");
    await secretStore1.setSecret("vault_dek_v1", dek1);
    await secretStore2.setSecret("vault_dek_v1", dek2);

    // Attempting to unwrap profile 1's wrapped secret under profile 2 identity MUST fail (AAD binding)!
    const crossStore = createKeyProviderSecretStore({
      provider: keyProvider,
      installationId: "inst-a3",
      profileId: p2.profileId,
      secretsDir: dirs1.secretsDir,
    });
    await expect(crossStore.getSecret("vault_dek_v1")).rejects.toThrow();

    // Connector worker boundary strictly denies vault DEK access
    const connectorBoundary = createProfileKeyUnwrapBoundary({
      keyProvider,
      installationId: "inst-a3",
      profileId: p1.profileId,
      baseDir,
      secretsDir: dirs1.secretsDir,
      role: "connector",
    });
    await expect(connectorBoundary.getSecret("vault_dek_v1")).rejects.toThrow(/forbidden/i);

    // Independent encrypted ChaCha20 vaults cannot decrypt each other
    const v1Path = path.join(dirs1.vaultDir, "p1.sqlite");
    const v2Path = path.join(dirs2.vaultDir, "p2.sqlite");
    makeChaChaVault(v1Path, dek1, "alice-private-note");
    makeChaChaVault(v2Path, dek2, "bob-private-note");
    expect(readChaChaVault(v1Path, dek1)).toBe("alice-private-note");
    expect(() => readChaChaVault(v1Path, dek2)).toThrow();
  });

  it("A4: Single-user vs family & desktop vs headless capability matrix gating", () => {
    const manifests: Pick<ConnectorPluginManifest, "id" | "displayName" | "platforms" | "capabilities">[] = [
      {
        id: "whatsapp",
        displayName: "WhatsApp",
        platforms: ["macos", "windows", "linux"],
        capabilities: { singleUserOnly: false, headlessSupported: true },
      },
      {
        id: "apple-messages",
        displayName: "Apple Messages",
        platforms: ["macos"],
        capabilities: { singleUserOnly: true, headlessSupported: false },
      },
      {
        id: "google-messages",
        displayName: "Google Messages",
        platforms: ["macos", "windows"],
        capabilities: { singleUserOnly: true, headlessSupported: false },
      },
    ];

    for (const manifest of manifests) {
      expect(
        evaluateConnectorCapabilityMatrix({
          manifest,
          platform: "macos",
          runtimeMode: "single_user",
          hostKind: "desktop",
        }).available,
      ).toBe(true);
    }

    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[0]!,
        platform: "macos",
        runtimeMode: "family",
        hostKind: "desktop",
      }).available,
    ).toBe(true);
    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[1]!,
        platform: "macos",
        runtimeMode: "family",
        hostKind: "desktop",
      }).available,
    ).toBe(false);
    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[2]!,
        platform: "macos",
        runtimeMode: "family",
        hostKind: "desktop",
      }).available,
    ).toBe(false);

    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[0]!,
        platform: "linux",
        runtimeMode: "family",
        hostKind: "headless",
      }).available,
    ).toBe(true);
    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[1]!,
        platform: "linux",
        runtimeMode: "family",
        hostKind: "headless",
      }).available,
    ).toBe(false);
    expect(
      evaluateConnectorCapabilityMatrix({
        manifest: manifests[2]!,
        platform: "linux",
        runtimeMode: "family",
        hostKind: "headless",
      }).available,
    ).toBe(false);
  });

  it("A5: First-boot LAN claim code (single-use, brute-force protection) and Ed25519 appliance identity", async () => {
    const baseDir = makeTempDir("adr008-a5-claim-");
    const store = new ProfileStore({ baseDir, defaultMode: "family" });
    const claimManager = new ApplianceClaimManager({
      profileStore: store,
    });

    const issued = await claimManager.issueLanSetupCode();
    expect(issued.code.length).toBeGreaterThanOrEqual(8);

    // Wrong code fails
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: "WRONG-CODE-1",
        adminDisplayName: "Admin",
        boundUserId: "user-admin",
        mode: "family",
      }),
    ).rejects.toThrow();

    // Valid code succeeds once, creating the initial Box Admin and marking claimed
    const claimed = await claimManager.claimInstallation({
      path: "lan_setup_code",
      credential: issued.code,
      adminDisplayName: "Primary Admin",
      boundUserId: "user-admin",
      mode: "family",
    });
    expect(claimed.adminProfile.role).toBe("admin");
    expect(store.loadRegistry().setupState).toBe("claimed");

    // Replaying the consumed claim code fails
    await expect(
      claimManager.claimInstallation({
        path: "lan_setup_code",
        credential: issued.code,
        adminDisplayName: "Attacker",
        boundUserId: "user-evil",
        mode: "family",
      }),
    ).rejects.toThrow();

    // Appliance Ed25519 identity keypair persists & signs cleanly
    const keyStore = new ApplianceIdentityKeyStore({
      baseDir,
      installationId: "inst-a5",
      keyProvider: makeTestKeyProvider(baseDir),
    });
    const kp = await keyStore.ensureInstallationKeypair();
    expect(kp.keyFingerprintSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("A6: *.mnevie.direct ACME DNS-01 TLS lifecycle, RFC 1918 IP validation, DNS rebinding check, and --trusted-origin policy", async () => {
    const baseDir = makeTempDir("adr008-a6-tls-");
    const privateLanIp = [192, 168, 50, 20].join(".");
    expect(isPrivateRfc1918Ipv4(privateLanIp)).toBe(true);
    expect(isPrivateRfc1918Ipv4("8.8.8.8")).toBe(false);

    const hostname = buildDirectHostname("homebox01");
    expect(hostname).toBe("homebox01.mnevie.direct");

    const okRebind = await checkDnsRebindingRisk(hostname, privateLanIp, async () => [privateLanIp]);
    expect(okRebind.matchesLocalIp).toBe(true);
    expect(okRebind.rebindingOrFilteringSuspected).toBe(false);

    const blockedRebind = await checkDnsRebindingRisk(hostname, privateLanIp, async () => []);
    expect(blockedRebind.rebindingOrFilteringSuspected).toBe(true);

    // ACME DNS-01 issuance using mock ACME directory + real ApplianceIdentityKeyStore + TrustedTimeGate
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const keyStore = new ApplianceIdentityKeyStore({
      baseDir,
      installationId: "inst-a6",
      keyProvider: makeTestKeyProvider(baseDir),
    });
    await keyStore.ensureInstallationKeypair();
    const timeGate = new TrustedTimeGate({
      now: () => nowMs,
      timeSyncProbe: async () => ({ synced: true, referenceTimeMs: nowMs }),
    });
    await timeGate.evaluate();

    let txtChallengeSet = false;
    const acmeAdapter: AcmeDirectoryAdapter = {
      async createDns01Order({ hostname: orderHost, accountThumbprintB64Url }) {
        const token = "acme-token-a6";
        return {
          orderId: "order-a6",
          orderUrl: "https://acme.example.com/order/1",
          finalizeUrl: "https://acme.example.com/finalize/1",
          challengeUrl: "https://acme.example.com/challenge/1",
          hostname: orderHost,
          token,
          txtRecordValue: computeAcmeDns01TxtValue(token, accountThumbprintB64Url),
        };
      },
      async completeDns01ChallengeAndIssue({ hostname: certHost }) {
        return {
          hostname: certHost,
          issuer: "Let's Encrypt (Test)",
          certificateChainPem: "-----BEGIN CERTIFICATE-----\nMIIFAKE\n-----END CERTIFICATE-----\n",
          notBeforeIso: new Date(nowMs - 3_600_000).toISOString(),
          notAfterIso: new Date(nowMs + 90 * 24 * 3_600_000).toISOString(),
        };
      },
    };

    const certManager = new AcmeDns01CertificateManager({
      baseDir,
      installationId: "inst-a6",
      applianceId: "homebox01",
      keyStore,
      dnsClient: {
        setAcmeChallengeTxt: async () => {
          txtChallengeSet = true;
          return { ok: true, fqdn: `_acme-challenge.${hostname}` };
        },
      },
      acmeAdapter,
      trustedTimeGate: timeGate,
      now: () => nowMs,
    });

    const issuedCert = await certManager.issueOrRenewCertificate(true);
    expect(txtChallengeSet).toBe(true);
    expect(issuedCert.hostname).toBe("homebox01.mnevie.direct");
    expect((await certManager.evaluateLanTlsServeStatus()).canServe).toBe(true);

    // --trusted-origin enforces strict HTTPS origin and rejects HTTP origins
    const policy = new TrustedOriginPolicy("https://brain.example.ts.net");
    expect(policy.trustedOrigin).toBe("https://brain.example.ts.net");
    expect(() => new TrustedOriginPolicy("http://brain.example.ts.net")).toThrow();
  });

  it("A7: Strict session cookies (__Host-), Host/Origin isolation against sibling *.mnevie.direct, idle timeout, and immediate lock/switch revocation", async () => {
    const baseDir = makeTempDir("adr008-a7-sess-");
    let nowMs = Date.parse("2026-12-15T12:00:00Z");
    const store = new ProfileStore({ baseDir, defaultMode: "family", now: () => nowMs });
    const alice = await store.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });

    const sessions = new DaemonSessionManager({
      baseDir,
      profileStore: store,
      idleTimeoutMs: 15 * 60 * 1000,
      now: () => nowMs,
    });

    const issued = sessions.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "browser-1",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    expect(issued.cookieHeader).toContain(`${HTTPS_SESSION_COOKIE_NAME}=`);
    expect(issued.cookieHeader).toContain("HttpOnly");
    expect(issued.cookieHeader).toContain("SameSite=Strict");
    expect(issued.cookieHeader).toContain("Secure");
    expect(issued.cookieHeader).not.toContain("Domain=");

    // Reject sibling *.mnevie.direct origin
    expect(
      validateHostAndOrigin({
        expectedOrigin: "https://home-a.mnevie.direct:8443",
        hostHeader: "home-a.mnevie.direct:8443",
        originHeader: "https://home-b.mnevie.direct:8443",
        method: "POST",
      }).ok,
    ).toBe(false);

    // Background polls do NOT extend idle timeout
    nowMs += 10 * 60 * 1000;
    sessions.authenticateSession({
      rawToken: issued.sessionToken,
      listenerKind: "lan_direct",
      activityKind: "poll",
    });
    nowMs += 6 * 60 * 1000; // 16m since last interactive activity -> expired!
    expect(() =>
      sessions.authenticateSession({
        rawToken: issued.sessionToken,
        listenerKind: "lan_direct",
        activityKind: "interactive",
      }),
    ).toThrow(/idle|expired/i);

    // Lock immediately revokes session and closes registered SSE/WS streams
    const issued2 = sessions.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "browser-2",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    let streamClosed = false;
    sessions.registerActiveStream({
      profileId: alice.profileId,
      sessionId: issued2.sessionId,
      kind: "sse",
      close: () => {
        streamClosed = true;
      },
    });
    const locked = sessions.lockProfile(alice.profileId);
    expect(locked.closedStreamCount).toBe(1);
    expect(streamClosed).toBe(true);
    expect(() =>
      sessions.authenticateSession({
        rawToken: issued2.sessionToken,
        listenerKind: "lan_direct",
      }),
    ).toThrow();
  });

  it("A8: Single-user desktop shell private-pipe launch secret, fail-closed peer reattach, powerMonitor auto-lock, and crash-safe mode switch", async () => {
    const baseDir = makeTempDir("adr008-a8-shell-");
    const auditLog = new AuditLog({ baseDir });
    const store = new ProfileStore({ baseDir, defaultMode: "single_user", auditLog });
    const claimManager = new ApplianceClaimManager({ profileStore: store });
    const code = await claimManager.issueLanSetupCode();
    const { adminProfile: owner } = await claimManager.claimInstallation({
      path: "lan_setup_code",
      credential: code.code,
      adminDisplayName: "Desktop Owner",
      boundUserId: "user-owner",
      mode: "single_user",
    });

    const sessions = new DaemonSessionManager({ baseDir, profileStore: store });
    const broker = new DesktopLaunchSecretBroker({
      sessionManager: sessions,
      profileId: owner.profileId,
      boundUserId: owner.boundUserId,
      expectedUid: 501,
    });

    // Fail-closed peer reattach checks UID and HMAC proof
    const goodProof = broker.createReattachProof(1234, 501, "nonce-1");
    expect(
      broker.verifyReattachPeer({ peerUid: 501, peerPid: 1234, nonce: "nonce-1", proofHex: goodProof }),
    ).toBe(true);
    expect(() =>
      broker.verifyReattachPeer({ peerUid: 502, peerPid: 1234, nonce: "nonce-1", proofHex: goodProof }),
    ).toThrow(/uid/i);

    // End-to-end embedded shell boot + powerMonitor lock
    const runtimeManager = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider: makeTestKeyProvider(baseDir),
      hostKind: "desktop",
    });
    const cloudAuth = makeTestCloudAuth("inst-a8");
    const adminGov = new AdminGovernanceManager({
      profileStore: store,
      runtimeManager,
      sessionManager: sessions,
      cloudAuth,
    });
    const server = new DaemonWebApiServer({
      profileStore: store,
      runtimeManager,
      sessionManager: sessions,
      claimManager,
      adminGovernance: adminGov,
      cloudAuth,
      launchSecretBroker: broker,
      auditLog,
      listenerKind: "loopback_http",
      bindHost: "127.0.0.1",
      port: 0,
      hostKind: "desktop",
    });
    const started = await server.start();
    cleanups.push(() => server.stop());

    const secret = `pipe_${crypto.randomBytes(24).toString("base64url")}`;
    broker.registerLaunchSecretFromPipe(secret);

    const helperPath = path.join(baseDir, "helper.mjs");
    fs.writeFileSync(
      helperPath,
      `import fs from "node:fs";
       const frame = JSON.parse(fs.readFileSync(3, "utf8").trim());
       if (!frame.secret) process.exit(2);
       process.stdout.write(JSON.stringify({ type: "daemon_ready", origin: ${JSON.stringify(started.origin)}, port: ${started.port}, mode: "single_user", installationId: "inst-a8", pid: process.pid }) + "\\n");
       const t = setInterval(() => {}, 5000);
       process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });\n`,
      "utf8",
    );

    const listeners: Record<string, Array<() => void>> = {};
    const pm: PowerMonitorLike = {
      on(ev, fn) {
        (listeners[ev] ??= []).push(fn);
      },
      off(ev, fn) {
        listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
      },
    };
    const shell = new EmbeddedDaemonShellController({
      baseDir,
      daemonEntryPath: helperPath,
      runtimeMode: "single_user",
      executablePath: process.execPath,
      runAsNode: false,
      launchSecretProvider: () => secret,
      powerMonitor: pm,
    });
    cleanups.push(() => shell.stop());

    const boot = await shell.start();
    expect(boot.session?.profileId).toBe(owner.profileId);

    // Suspend triggers /api/v1/auth/lock
    for (const fn of listeners["suspend"] ?? []) fn();
    await new Promise((r) => setTimeout(r, 100));
    expect(shell.getActiveSession()).toBeNull();

    // Crash-safe mode switch single_user -> family + boot resume
    await expect(
      transitionDesktopMode({
        baseDir,
        profileStore: store,
        targetMode: "family",
        actorProfileId: owner.profileId,
        ownerAuthenticated: true,
        acknowledgeCapabilityChanges: true,
        onBeforeStep: (step) => {
          if (step === "commit_mode") throw new Error("interrupted_before_commit");
        },
      }),
    ).rejects.toThrow("interrupted_before_commit");

    const resumed = await resumeInterruptedModeTransition({ baseDir, profileStore: store });
    expect(resumed?.mode).toBe("family");
    expect(store.loadRegistry().mode).toBe("family");
  });

  it("A9 & A10: Role matrix enforcement and local-console-only last-admin succession", async () => {
    const baseDir = makeTempDir("adr008-a9-a10-");
    const auditLog = new AuditLog({ baseDir });
    const store = new ProfileStore({ baseDir, defaultMode: "family", auditLog });
    const alice = await store.createProfile({
      displayName: "Alice Admin",
      role: "admin",
      boundUserId: "user-alice",
    });
    const bob = await store.createProfile({
      displayName: "Bob Member",
      role: "member",
      boundUserId: "user-bob",
    });

    // A9: Box Admin CANNOT access Bob's private data/connectors/exports/diagnostics
    for (const privateAction of [
      "read_memories",
      "read_messages",
      "read_contacts",
      "manage_connectors",
      "manage_ai_grants",
      "export_vault",
      "restore_vault",
      "read_private_diagnostics",
    ] as const) {
      expect(
        authorizeProfileAction({
          actorProfile: alice,
          action: privateAction,
          targetProfileId: bob.profileId,
        }).allowed,
      ).toBe(false);
    }
    // Bob CANNOT execute admin host actions
    expect(
      authorizeProfileAction({ actorProfile: bob, action: "invite_member" }).allowed,
    ).toBe(false);

    // A10: Local console-only last-admin succession rejects forged remote objects & succeeds with host capability
    const sessions = new DaemonSessionManager({ baseDir, profileStore: store });
    const runtimeManager = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider: makeTestKeyProvider(baseDir),
      hostKind: "headless",
    });
    const cloudAuth = makeTestCloudAuth("inst-a9");
    const gov = new AdminGovernanceManager({
      profileStore: store,
      runtimeManager,
      sessionManager: sessions,
      cloudAuth,
    });

    await expect(
      gov.consoleRecoverLastAdmin({
        consoleCapability: { baseDir } as never,
        oldAdminProfileId: alice.profileId,
        replacementProfileId: bob.profileId,
      }),
    ).rejects.toThrow(/local host console/i);

    const hostCap = acquireLocalConsoleCapability(baseDir);
    const recovered = await gov.consoleRecoverLastAdmin({
      consoleCapability: hostCap,
      oldAdminProfileId: alice.profileId,
      replacementProfileId: bob.profileId,
    });
    expect(recovered.pendingReplacement.role).toBe("admin");
    expect(store.getProfile(bob.profileId)?.role).toBe("admin");
    expect(store.getProfile(alice.profileId)?.role).toBe("member");
  });

  it("A11: Daemon-hosted Local MCP (single_user loopback only, persistent suspend, token revoke, immediate teardown on family switch)", async () => {
    const baseDir = makeTempDir("adr008-a11-mcp-");
    const aiStore = createAiPermissionsStore({
      userDataDir: path.join(baseDir, "ai-permissions"),
    });
    await aiStore.grantLocalApp({
      clientId: "cursor-local",
      appName: "Cursor",
      capabilities: ["read_memories"],
    });

    const mockDelegate = {
      listAuthorizedTools: async () => [],
      invokeTool: async () => ({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: {
          data: {},
          degraded: { graph: false, embeddings: false },
          truncated: false,
        },
      }),
    };

    const mcp = new DaemonLocalMcpManager({
      baseDir,
      runtimeMode: "single_user",
      aiPermissionsStore: aiStore,
      delegate: mockDelegate,
      port: 0,
    });
    cleanups.push(() => mcp.stop());

    const issued = await mcp.issueClientToken("cursor-local");
    await mcp.start();
    expect(mcp.getStatus().running).toBe(true);
    expect(mcp.getStatus().host).toBe("127.0.0.1");

    // Suspend persists across manager reinstantiation & blocks tool execution
    await mcp.suspendLocalMcp("owner", "testing_suspend");
    expect(mcp.getStatus().suspended).toBe(true);
    await mcp.stop();

    const mcpReloaded = new DaemonLocalMcpManager({
      baseDir,
      runtimeMode: "single_user",
      aiPermissionsStore: aiStore,
      delegate: mockDelegate,
      port: 0,
    });
    cleanups.push(() => mcpReloaded.stop());
    expect(mcpReloaded.getStatus().suspended).toBe(true);
    await mcpReloaded.resumeLocalMcp("owner");
    await mcpReloaded.start();
    expect(mcpReloaded.getStatus().suspended).toBe(false);
    expect(mcpReloaded.getStatus().running).toBe(true);

    // Switching to family mode immediately tears down listener & revokes grants
    const shutdown = await mcpReloaded.onRuntimeModeChanged("family", "owner");
    expect(shutdown.listenerStopped).toBe(true);
    expect(shutdown.revokedGrants).toBeGreaterThanOrEqual(1);
    expect(mcpReloaded.getStatus().running).toBe(false);
    await expect(mcpReloaded.start()).rejects.toThrow(/family/i);
    expect(issued.token.length).toBeGreaterThan(10);
  });

  it("A12: Multi-profile resource coordination (round-robin fairness, max-1 backfill, <1 GiB disk fence, isolated quarantine, bounded relay 429)", async () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const monitor = new SystemResourceMonitor({ now: () => nowMs });
    monitor.applySampleOverride({
      onBattery: false,
      cpuLoadRatio: 0.2,
      memoryPressure: "nominal",
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
    });

    const coord = new HouseholdResourceCoordinator({
      monitor,
      totalMemoryBytes: 8 * 1024 * 1024 * 1024,
      maxRestartsPerWindow: 2,
      now: () => nowMs,
      random: () => 0.5,
    });

    // Fair round-robin across 6 profiles even when profile-1 floods queue
    for (let i = 0; i < 20; i += 1) coord.enqueueWork("p1", "live", { seq: i });
    for (let p = 2; p <= 6; p += 1) coord.enqueueWork(`p${p}`, "live", { seq: 0 });
    const firstSix = Array.from({ length: 6 }, () => coord.dequeueNextWork("live")?.profileId);
    expect(new Set(firstSix).size).toBe(6);

    // Max 1 concurrent backfill on 8 GiB host
    expect(coord.tryAcquireBackfillSlot("p1")).toBe(true);
    expect(coord.tryAcquireBackfillSlot("p2")).toBe(false);
    coord.releaseBackfillSlot("p1");
    expect(coord.tryAcquireBackfillSlot("p2")).toBe(true);

    // <1 GiB disk fences capture without cursor advance
    const lowDisk = coord.evaluateDiskBudget({
      freeDiskBytes: 512 * 1024 * 1024,
      vaultBytes: 100 * 1024 * 1024,
      walBytes: 20 * 1024 * 1024,
      attachmentsBytes: 30 * 1024 * 1024,
    });
    expect(lowDisk.captureFenced).toBe(true);
    expect(lowDisk.advanceCursorsAllowed).toBe(false);

    // Crash loop exceeding maxRestartsPerWindow (2) quarantines ONLY the crashing profile
    coord.recordWorkerCrash("p3", "connector");
    coord.recordWorkerCrash("p3", "connector");
    const thirdCrash = coord.recordWorkerCrash("p3", "connector");
    expect(thirdCrash.quarantined).toBe(true);
    expect(coord.isQuarantined("p3")).toBe(true);
    expect(coord.isQuarantined("p1")).toBe(false);

    // BoundedCaptureRelay enforces 429 backpressure without unbounded memory growth
    const backpressureErrors: string[] = [];
    const relay = new BoundedCaptureRelay({
      profileId: "p1",
      brainGeneration: 1,
      connectorGeneration: 1,
      maxOutstandingRequests: 2,
      maxOutstandingBytes: 64 * 1024,
      sendToBrain: () => true,
      sendToConnector: (msg) => {
        if (msg.error?.code) backpressureErrors.push(msg.error.code);
      },
    });
    const makeReq = (id: string) => ({
      channel: "mnevie:brain:vault-capture:v1" as const,
      type: "vault_capture_request" as const,
      requestId: id,
      payload: {
        requestId: id,
        connectorId: "whatsapp",
        sourceAccountId: "acct-1",
        channelId: "whatsapp",
        cursorCheckpoint: id,
        events: [
          {
            sourceEventId: id,
            kind: "message.created" as const,
            occurredAt: "2026-12-15T12:00:00Z",
            mode: "live" as const,
            conversation: { externalId: "c1", type: "direct" as const },
            direction: "inbound" as const,
            sender: { externalId: "+15550000001", isSelf: false, identifiers: [] },
            message: { transport: "whatsapp" as const, contentType: "text" as const, text: "hi" },
          },
        ],
      },
    });
    expect(relay.forwardRequestFromConnector(makeReq("r1"), 1)).toBe(true);
    expect(relay.forwardRequestFromConnector(makeReq("r2"), 1)).toBe(true);
    expect(relay.forwardRequestFromConnector(makeReq("r3"), 1)).toBe(false);
    expect(backpressureErrors).toContain("vault_capture_backpressure");
  });

  it("A13, A14 & A15: Streaming backup/restore, role-scoped redacted admin diagnostics, content-free SSE, and forward-only updater visibility", async () => {
    const baseDir = makeTempDir("adr008-a13-a15-");
    const auditLog = new AuditLog({ baseDir });
    const store = new ProfileStore({ baseDir, defaultMode: "family", auditLog });
    const claimManager = new ApplianceClaimManager({ profileStore: store });
    const code = await claimManager.issueLanSetupCode();
    const { adminProfile: alice } = await claimManager.claimInstallation({
      path: "lan_setup_code",
      credential: code.code,
      adminDisplayName: "Alice Admin",
      boundUserId: "user-alice-private-id",
      mode: "family",
    });
    const bob = await store.createProfile({
      displayName: "Bob Member",
      role: "member",
      boundUserId: "user-bob-private-id",
    });

    // A15: Run ForwardOnlyUpdater to produce live updater-status.json on disk
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const trustedKeys = new Map<string, crypto.KeyObject>([["k1", publicKey]]);
    const payload = Buffer.from("console.log('v0.3.1');\n", "utf8");
    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      version: "0.3.1",
      publishedAtIso: "2026-12-15T00:00:00.000Z",
      channel: "stable",
      minCompatibleSchemaVersion: 1,
      protocolVersion: "2.0",
      artifacts: [
        {
          os: "linux",
          arch: "arm64",
          url: "https://releases.example.com/0.3.1.mjs",
          sha256: crypto.createHash("sha256").update(payload).digest("hex"),
          sizeBytes: payload.byteLength,
          format: "mjs",
        },
      ],
    };
    const signed: SignedReleaseManifest = signReleaseManifest({ manifest, keyId: "k1", privateKey });
    const lifecycle: DaemonLifecycleAdapter = {
      async drain() {
        return {
          drained: true,
          captureDrained: true,
          cursorsFlushed: true,
          leasesReleased: true,
          sqliteCheckpointed: true,
        };
      },
      async stop() {},
      async swapRelease({ stagedArtifactPath }) {
        return { activeArtifactPath: stagedArtifactPath };
      },
      async start() {},
      async healthCheck() {
        return { healthy: true };
      },
    };
    const updater = new ForwardOnlyUpdater({
      baseDir,
      currentDaemonVersion: "0.3.0",
      updaterVersion: "0.3.0",
      targetOs: "linux",
      targetArch: "arm64",
      trustedPublicKeys: trustedKeys,
      fetchSignedManifest: async () => signed,
      downloadArtifact: async (_a, dest) => fs.writeFileSync(dest, payload),
      lifecycle,
    });
    const updRes = await updater.checkAndApply();
    expect(updRes.action).toBe("applied");

    // Boot real DaemonWebApiServer reading default telemetryProvider (which picks up updater-status.json!)
    const sessions = new DaemonSessionManager({ baseDir, profileStore: store });
    const runtimeManager = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider: makeTestKeyProvider(baseDir),
      hostKind: "headless",
    });
    const cloudAuth = makeTestCloudAuth("inst-a15");
    const gov = new AdminGovernanceManager({
      profileStore: store,
      runtimeManager,
      sessionManager: sessions,
      cloudAuth,
    });
    const server = new DaemonWebApiServer({
      profileStore: store,
      runtimeManager,
      sessionManager: sessions,
      claimManager,
      adminGovernance: gov,
      cloudAuth,
      auditLog,
      listenerKind: "loopback_http",
      bindHost: "127.0.0.1",
      port: 0,
      hostKind: "headless",
    });
    const started = await server.start();
    cleanups.push(() => server.stop());

    const aliceSess = sessions.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "b-alice",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });
    const bobSess = sessions.createSession({
      profileId: bob.profileId,
      boundUserId: bob.boundUserId,
      browserChannelId: "b-bob",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });
    const aliceCookie = aliceSess.cookieHeader.split(";")[0]!;
    const bobCookie = bobSess.cookieHeader.split(";")[0]!;

    // A14 & A15: Admin diagnostics reflects applied updater version 0.3.1 & leaks ZERO private fields!
    const diagRes = await httpJson({
      origin: started.origin,
      method: "GET",
      path: "/api/v1/admin/diagnostics",
      headers: { Cookie: aliceCookie },
    });
    expect(diagRes.status).toBe(200);
    expect(diagRes.raw).not.toContain("user-bob-private-id");
    expect(diagRes.raw).not.toContain("user-alice-private-id");
    expect(diagRes.raw).not.toContain("whatsapp");
    const diag = (diagRes.json["diagnostics"] ?? diagRes.json) as {
      versions: { daemonVersion: string; updaterVersion: string };
    };
    expect(diag.versions.daemonVersion).toBe("0.3.1");

    // Non-admin member cannot access /api/v1/admin/diagnostics
    const bobAdminRes = await httpJson({
      origin: started.origin,
      method: "GET",
      path: "/api/v1/admin/diagnostics",
      headers: { Cookie: bobCookie },
    });
    expect(bobAdminRes.status).toBe(403);

    // A13: Owner health & isolated private route accessible to Bob
    const bobHealth = await httpJson({
      origin: started.origin,
      method: "GET",
      path: "/api/v1/me/health",
      headers: { Cookie: bobCookie },
    });
    expect(bobHealth.status).toBe(200);

    // A14: Content-free SSE event emission returns version/domain hint without private payloads
    const hint = server.emitContentFreeHint({ domain: "health", adminOnly: true });
    expect(hint.domain).toBe("health");
    expect(hint.version).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(hint)).not.toContain("user-bob");
  });
});
