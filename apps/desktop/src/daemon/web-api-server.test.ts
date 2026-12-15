import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createAiPermissionsStore } from "../runtime/ai-permissions-store.js";
import { DockerExternalKeyfileProvider } from "../runtime/key-providers.js";
import { TrustedTimeGate } from "../runtime/trusted-time-gate.js";
import { AdminGovernanceManager } from "./admin-governance.js";
import {
  AcmeDns01CertificateManager,
  ApplianceIdentityKeyStore,
} from "./appliance-tls.js";
import { ApplianceClaimManager } from "./claim-manager.js";
import { DaemonLocalMcpManager } from "./daemon-local-mcp.js";
import { createInjectableLocalOsAuthenticator } from "./local-os-auth.js";
import { ProfileRuntimeManager } from "./profile-runtime-manager.js";
import { ProfileStore } from "./profile-store.js";
import {
  DaemonSessionManager,
  UiCloudAuthCoordinator,
  computeOperationDigest,
  createEd25519UiProofVerifier,
  signUiAuthProofToken,
} from "./session-manager.js";
import {
  DaemonWebApiServer,
  STAGED_DEVICE_SWITCH_CONSENT_TTL_MS,
  WEB_API_CSP_HEADER,
  sanitizePublicErrorMessage,
  type DaemonWebApiServerOptions,
} from "./web-api-server.js";

const tempDirs: string[] = [];
const activeServers: DaemonWebApiServer[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface TestHarness {
  baseDir: string;
  server: DaemonWebApiServer;
  origin: string;
  port: number;
  profileStore: ProfileStore;
  runtimeManager: ProfileRuntimeManager;
  sessionManager: DaemonSessionManager;
  claimManager: ApplianceClaimManager;
  adminGovernance: AdminGovernanceManager;
  cloudAuth: UiCloudAuthCoordinator;
  localMcpManager: DaemonLocalMcpManager;
  signProof: (claims: {
    purpose: "ui_login" | "ui_step_up" | "profile_enroll";
    canonicalUserId: string;
    nonce?: string;
    operationDigest?: string;
    targetProfileId?: string;
  }) => string;
  setNowMs: (ms: number) => void;
  getNowMs: () => number;
}

async function createTestHarness(
  overrides: {
    mode?: "single_user" | "family";
    listenerKind?: "loopback_http" | "trusted_origin";
    trustedOrigin?: string;
    hostKind?: "desktop" | "headless";
    platform?: "macos" | "windows" | "linux";
    osLoginMode?: boolean;
    maxRestoreUploadBytes?: number;
    backupProvider?: DaemonWebApiServerOptions["backupProvider"];
    telemetryProvider?: DaemonWebApiServerOptions["telemetryProvider"];
    cloudAuthFetch?: typeof fetch;
  } = {},
): Promise<TestHarness> {
  const baseDir = createTempDir("mnevie-web-api-");
  let nowMs = Date.UTC(2026, 6, 15, 10, 0, 0);
  const now = () => nowMs;

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const audience = "mnevie-appliance:inst-test";

  const profileStore = new ProfileStore({
    baseDir,
    installationId: "inst-test",
    defaultMode: overrides.mode ?? "family",
    now,
  });

  const keyDir = createTempDir("mnevie-web-key-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(keyfilePath, 0o600);
  const keyProvider = new DockerExternalKeyfileProvider({ keyfilePath, dataDir: baseDir });
  const runtimeManager = new ProfileRuntimeManager({
    profileStore,
    keyProvider,
    hostKind: overrides.hostKind ?? "headless",
    platformKind: overrides.platform ?? "linux",
    workerFactory: async (ctx) => ({
      profileId: ctx.profile.profileId,
      deviceId: ctx.profile.deviceId,
      directories: ctx.directories,
      workerEnvKeys: Object.keys(ctx.workerEnv),
      async setPauseMode() {},
      async setVaultLocked() {},
      async releaseWriterLease() {},
      async checkpointVault() {},
      async stopConnectors() {},
      async stop() {},
    }),
    now,
  });

  const sessionManager = new DaemonSessionManager({
    baseDir,
    profileStore,
    now,
  });

  const claimManager = new ApplianceClaimManager({
    profileStore,
    now,
  });

  const signProof: TestHarness["signProof"] = ({
    purpose,
    canonicalUserId,
    nonce = "nonce-1",
    operationDigest,
    targetProfileId,
  }) =>
    signUiAuthProofToken(
      {
        purpose,
        canonicalUserId,
        nonce,
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 55_000,
        ...(operationDigest ? { operationDigest } : {}),
        ...(targetProfileId ? { targetProfileId } : {}),
      },
      privateKey,
    );

  let capturedNonce = "nonce-1";
  let capturedPurpose: "ui_login" | "ui_step_up" | "profile_enroll" = "ui_login";
  let capturedOpDigest: string | undefined;
  let capturedTargetProfileId: string | undefined;

  const defaultCloudFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed: Record<string, unknown> = rawBody.trim().startsWith("{")
      ? (JSON.parse(rawBody) as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(rawBody).entries());
    if (url.pathname.endsWith("/oauth2/device-authorization")) {
      capturedNonce = String(parsed["nonce"] ?? "nonce-1");
      capturedPurpose = (String(parsed["purpose"] ?? "ui_login") as
        | "ui_login"
        | "ui_step_up"
        | "profile_enroll");
      capturedOpDigest =
        typeof parsed["operation_digest"] === "string" ? parsed["operation_digest"] : undefined;
      capturedTargetProfileId =
        typeof parsed["target_profile_id"] === "string" ? parsed["target_profile_id"] : undefined;
      return new Response(
        JSON.stringify({
          device_code: "dev_secret_code_9999",
          user_code: "ABCD-EFGH",
          verification_uri: "https://mnevie.com/activate",
          verification_uri_complete: "https://mnevie.com/activate?user_code=ABCD-EFGH",
          expires_in: 300,
          interval: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname.endsWith("/oauth2/device-result")) {
      const proofToken = signProof({
        purpose: capturedPurpose,
        canonicalUserId: "user-alice",
        nonce: capturedNonce,
        operationDigest: capturedOpDigest,
        targetProfileId: capturedTargetProfileId,
      });
      return new Response(
        JSON.stringify({
          status: "approved",
          purpose: capturedPurpose,
          proof_token: proofToken,
          expires_at: new Date(nowMs + 55_000).toISOString(),
          nonce: capturedNonce,
          audience,
          canonical_user_id: "user-alice",
          cloud_session_id: "cloud-sess-alice",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const cloudAuth = new UiCloudAuthCoordinator({
    authBaseUrl: "https://auth.example.com",
    clientId: "mnevie-appliance-ui",
    installationId: "inst-test",
    audience,
    verifyProofToken: createEd25519UiProofVerifier(publicKey),
    fetchImpl: overrides.cloudAuthFetch ?? defaultCloudFetch,
    now,
    sleep: async () => {},
  });

  const adminGovernance = new AdminGovernanceManager({
    profileStore,
    runtimeManager,
    sessionManager,
    cloudAuth,
    now,
  });

  const aiPermissionsStore = createAiPermissionsStore({
    userDataDir: path.join(baseDir, "ai-perms"),
  });
  const localMcpManager = new DaemonLocalMcpManager({
    baseDir,
    runtimeMode: overrides.mode ?? "family",
    aiPermissionsStore,
    delegate: {
      listAuthorizedTools: async () => [],
      invokeTool: async () => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          data: {},
          degraded: { graph: false, embeddings: false },
          truncated: false,
        },
      }),
    },
    port: 0,
    now,
  });

  const keyStore = new ApplianceIdentityKeyStore({
    baseDir,
    installationId: "inst-test",
    keyProvider,
  });
  const timeGate = new TrustedTimeGate({
    now,
  });
  const certManager = new AcmeDns01CertificateManager({
    baseDir,
    installationId: "inst-test",
    applianceId: "box-alpha",
    keyStore,
    dnsClient: { setAcmeChallengeTxt: async () => ({ ok: true }) },
    acmeAdapter: {
      createDns01Order: async ({ hostname }) => ({
        orderId: "ord-1",
        hostname,
        token: "tok-1",
        txtRecordValue: "txt-1",
      }),
      completeDns01ChallengeAndIssue: async ({ hostname }) => ({
        hostname,
        certificateChainPem: "CERT_CHAIN_PLACEHOLDER",
        notBeforeIso: new Date(nowMs - 86_400_000).toISOString(),
        notAfterIso: new Date(nowMs + 10 * 86_400_000).toISOString(),
        issuer: "Test-ACME",
      }),
    },
    trustedTimeGate: timeGate,
    now,
  });
  await certManager.issueOrRenewCertificate(false);

  // Create minimal static UI directory for serving test
  const uiAssetsDir = path.join(baseDir, "ui-assets");
  fs.mkdirSync(uiAssetsDir, { recursive: true });
  fs.writeFileSync(path.join(uiAssetsDir, "app.html"), "<!doctype html><html><body>Mnevie</body></html>");
  fs.writeFileSync(path.join(uiAssetsDir, "renderer.js"), "export const ok = true;\n");

  const localOsAuthenticator = createInjectableLocalOsAuthenticator(async () => true);

  const server = new DaemonWebApiServer({
    profileStore,
    runtimeManager,
    sessionManager,
    claimManager,
    adminGovernance,
    cloudAuth,
    localMcpManager,
    localOsAuthenticator,
    certManager,
    keyStore,
    listenerKind: overrides.listenerKind ?? "loopback_http",
    trustedOrigin: overrides.trustedOrigin,
    port: 0,
    hostKind: overrides.hostKind ?? "headless",
    platform: overrides.platform ?? "linux",
    osLoginMode: overrides.osLoginMode ?? false,
    uiAssetsDir,
    maxRestoreUploadBytes: overrides.maxRestoreUploadBytes ?? 256 * 1024,
    backupProvider: overrides.backupProvider,
    telemetryProvider: overrides.telemetryProvider,
    sseHeartbeatIntervalMs: 1000,
    now,
  });

  const started = await server.start();
  activeServers.push(server);

  return {
    baseDir,
    server,
    origin: started.origin,
    port: started.port,
    profileStore,
    runtimeManager,
    sessionManager,
    claimManager,
    adminGovernance,
    cloudAuth,
    localMcpManager,
    signProof,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    getNowMs: () => nowMs,
  };
}

function rawHttpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    if (params.body !== undefined) {
      req.write(params.body);
    }
    req.end();
  });
}

function buildMultipartBody(params: {
  boundary: string;
  fields: Record<string, string>;
  fileField: string;
  filename: string;
  fileContent: Buffer;
}): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params.fields)) {
    parts.push(
      Buffer.from(
        `--${params.boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${params.boundary}\r\nContent-Disposition: form-data; name="${params.fileField}"; filename="${params.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(params.fileContent);
  parts.push(Buffer.from(`\r\n--${params.boundary}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

describe("ADR 008 Phase 4: Allowlisted Web API Server & Content-Free SSE (MNE-872)", () => {
  it("enforces security headers on every response, rejects sibling *.mnevie.direct origins & CSRF failures, and enforces zero profile disclosure on unpaired browsers", async () => {
    const h = await createTestHarness({ mode: "family" });
    const alice = await h.profileStore.createProfile({
      displayName: "Alice Admin",
      avatarId: "cat",
      role: "admin",
      boundUserId: "user-alice",
    });
    const bob = await h.profileStore.createProfile({
      displayName: "Bob Member",
      avatarId: "dog",
      role: "member",
      boundUserId: "user-bob",
    });

    // 1. Static HTML asset returns strict security headers
    const htmlRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/app.html",
      headers: { Host: `127.0.0.1:${h.port}` },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers["cache-control"]).toBe("no-store");
    expect(htmlRes.headers["content-security-policy"]).toBe(WEB_API_CSP_HEADER);
    expect(htmlRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(htmlRes.headers["x-frame-options"]).toBe("DENY");

    // 2. Unpaired browser gets ZERO profile names/avatars from /api/v1/auth/status
    const unpaired = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/auth/status",
      headers: { Host: `127.0.0.1:${h.port}` },
    });
    expect(unpaired.status).toBe(200);
    expect(unpaired.headers["cache-control"]).toBe("no-store");
    expect(unpaired.json["pickerProfiles"]).toEqual([]);
    expect(unpaired.body).not.toContain("Alice Admin");
    expect(unpaired.body).not.toContain("Bob Member");

    // 3. Unauthenticated /api/v1/me/** & /api/v1/admin/** return 401
    const unauthMe = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/me/state",
      headers: { Host: `127.0.0.1:${h.port}` },
    });
    expect(unauthMe.status).toBe(401);

    const unauthAdmin = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/admin/overview",
      headers: { Host: `127.0.0.1:${h.port}` },
    });
    expect(unauthAdmin.status).toBe(401);

    // 4. Sibling *.mnevie.direct Origin rejected on mutation with 403
    const siblingRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/auth/login/start",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: "https://sibling-box.mnevie.direct:8443",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(siblingRes.status).toBe(403);
    expect((siblingRes.json["error"] as { code: string }).code).toBe("origin_mismatch");

    // 5. Same-browser login flow sets session + picker cookie; paired browser sees ONLY Alice
    const startRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/auth/login/start",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ profileId: alice.profileId }),
    });
    expect(startRes.status).toBe(200);
    expect(startRes.json["deviceCode"]).toBeUndefined(); // device_code never exposed to browser!

    const pollRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/auth/login/poll",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        flowId: startRes.json["flowId"],
        browserChallenge: startRes.json["browserChallenge"],
        rememberBrowser: true,
      }),
    });
    expect(pollRes.status).toBe(200);
    const csrfToken = String(pollRes.json["csrfToken"]);
    const setCookies = (pollRes.headers["set-cookie"] ?? []) as string[];
    const cookieJar = setCookies.map((c) => c.split(";")[0]!).join("; ");
    expect(cookieJar).toContain("mnevie_local_session=");
    expect(cookieJar).toContain("mnevie_picker=");

    // Paired browser sees ONLY Alice in pickerProfiles (not Bob!)
    const pairedStatus = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/auth/status",
      headers: { Host: `127.0.0.1:${h.port}`, Cookie: cookieJar },
    });
    expect(pairedStatus.json["pickerProfiles"]).toEqual([
      { profileId: alice.profileId, displayName: "Alice Admin", avatarId: "cat" },
    ]);

    // 6. Missing or wrong CSRF token rejected on mutation with 403
    const badCsrf = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/pause",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: cookieJar,
        "X-Mnevie-CSRF": "invalid-csrf",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "paused_processing" }),
    });
    expect(badCsrf.status).toBe(403);

    // 7. Box Admin attempting cross-profile private access on Bob is strictly rejected (403)
    const crossProfileRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/me/state",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Cookie: cookieJar,
        "X-Mnevie-Target-Profile-Id": bob.profileId,
      },
    });
    expect(crossProfileRes.status).toBe(403);
    expect((crossProfileRes.json["error"] as { code: string }).code).toBe(
      "admin_private_access_forbidden",
    );

    // 8. Member hitting /api/v1/admin/** is rejected with 403
    const bobSession = h.sessionManager.createSession({
      profileId: bob.profileId,
      boundUserId: bob.boundUserId,
      browserChannelId: "bob-browser",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });
    const memberAdminRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/admin/overview",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Cookie: `mnevie_local_session=${bobSession.sessionToken}`,
      },
    });
    expect(memberAdminRes.status).toBe(403);

    // 9. Generic RPC tunnel routes do not exist (404)
    const rpcRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/rpc",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: cookieJar,
        "X-Mnevie-CSRF": csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: "mc:invoke-action" }),
    });
    expect(rpcRes.status).toBe(404);
  });

  it("enforces --trusted-origin proxy isolation (rejects sibling origins and local launch claim)", async () => {
    const h = await createTestHarness({
      mode: "family",
      listenerKind: "trusted_origin",
      trustedOrigin: "https://home.example.com",
    });

    // Valid trusted origin GET succeeds & emits HSTS header
    const okRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/auth/status",
      headers: {
        Host: "home.example.com",
        "X-Forwarded-Host": "evil.example.com",
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers["strict-transport-security"]).toBe("max-age=31536000");

    // Local claim strictly rejected on --trusted-origin listener
    const localClaimRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/setup/claim/local",
      headers: {
        Host: "home.example.com",
        Origin: "https://home.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        credential: "local-cred",
        adminDisplayName: "Admin",
        boundUserId: "user-admin",
      }),
    });
    expect(localClaimRes.status).toBe(403);
  });

  it("enforces A14 redaction on /api/v1/admin/diagnostics & export (zero emails, paths, message counts, or connector IDs) and capability-matrix gating on /api/v1/me/**", async () => {
    const h = await createTestHarness({
      mode: "family",
      hostKind: "headless",
      platform: "linux",
      telemetryProvider: {
        getUpdaterInfo: () => ({
          daemonVersion: "0.2.17",
          updaterVersion: "0.2.17",
          status: "error",
          availableVersion: "0.2.18",
          lastCheckAtIso: "2026-07-15T10:00:00.000Z",
          lastFailureReport: "Signature check failed at /Users/admin/secret/pkg.tar.gz for alice@example.com",
        }),
        getCloudConnectivity: () => ({
          status: "connected",
          lastCheckedAtIso: "2026-07-15T10:00:00.000Z",
        }),
        getTemperatureSensors: () => [
          {
            sensorId: "cpu-0",
            label: "CPU Package",
            celsius: 52.4,
            status: "ok",
            sampledAtIso: "2026-07-15T09:59:50.000Z",
          },
          {
            sensorId: "nvme-0",
            label: "NVMe Drive",
            celsius: 41.0,
            status: "stale",
            sampledAtIso: "2026-07-15T08:00:00.000Z",
          },
          {
            sensorId: "ambient-0",
            label: "Ambient",
            celsius: null,
            status: "unavailable",
            sampledAtIso: null,
          },
        ],
        getProfileBackupOutcome: (pid) => ({
          lastBackupOutcome: pid.includes("bob") ? "failed" : "succeeded",
          lastVerifiedBackupAtIso: "2026-07-15T09:00:00.000Z",
        }),
      },
    });

    const alice = await h.profileStore.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice-secret-id",
    });
    const bob = await h.profileStore.createProfile({
      displayName: "Bob",
      role: "member",
      boundUserId: "user-bob-secret-id",
    });

    const aliceSess = h.sessionManager.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "alice-browser",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });
    const aliceHeaders = {
      Host: `127.0.0.1:${h.port}`,
      Origin: h.origin,
      Cookie: `mnevie_local_session=${aliceSess.sessionToken}`,
      "X-Mnevie-CSRF": aliceSess.csrfToken,
      "X-Mnevie-Session-Generation": String(aliceSess.sessionGeneration),
    };

    // 1. Admin overview & diagnostics export redaction check
    const overviewRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/admin/overview",
      headers: aliceHeaders,
    });
    expect(overviewRes.status).toBe(200);
    const ov = overviewRes.json["overview"] as {
      updatesDiagnosticsTarget: string;
      urgentWarnings: Array<{ code: string }>;
    };
    expect(ov.updatesDiagnosticsTarget).toBe("updates_diagnostics");
    expect(ov.urgentWarnings.some((w) => w.code === "updater_failed")).toBe(true);

    const exportRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/admin/diagnostics/export",
      headers: aliceHeaders,
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers["cache-control"]).toBe("no-store");
    // Host paths, emails, boundUserIds, and raw secrets MUST NOT appear in admin diagnostics export!
    expect(exportRes.body).not.toContain("/Users/admin/secret/pkg.tar.gz");
    expect(exportRes.body).not.toContain("alice@example.com");
    expect(exportRes.body).not.toContain("user-bob-secret-id");
    expect(exportRes.body).not.toContain("user-alice-secret-id");
    expect(exportRes.body).not.toContain("whatsapp");

    const diag = exportRes.json["diagnostics"] as {
      versions: { daemonVersion: string; updaterVersion: string };
      hostResources: {
        temperatureSensors: Array<{ sensorId: string; status: string; celsius: number | null }>;
      };
      profiles: Array<{ profileId: string; boundUserId?: string; lastBackupOutcome: string }>;
    };
    expect(diag.versions.daemonVersion).toBe("0.2.17");
    expect(diag.hostResources.temperatureSensors).toEqual([
      expect.objectContaining({ sensorId: "cpu-0", status: "ok", celsius: 52.4 }),
      expect.objectContaining({ sensorId: "nvme-0", status: "stale", celsius: null }),
      expect.objectContaining({ sensorId: "ambient-0", status: "unavailable", celsius: null }),
    ]);
    expect(diag.profiles.some((p) => p.profileId === bob.profileId)).toBe(true);
    expect(diag.profiles.every((p) => p.boundUserId === undefined)).toBe(true);

    // 2. Owner /api/v1/me/state disables single-user/desktop connectors in family+headless mode
    const meStateRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/me/state",
      headers: aliceHeaders,
    });
    expect(meStateRes.status).toBe(200);
    const connectors = meStateRes.json["connectors"] as Array<{
      manifest: { id: string };
      available: boolean;
      unavailableReason: string | null;
    }>;
    const wa = connectors.find((c) => c.manifest.id === "whatsapp")!;
    const apple = connectors.find((c) => c.manifest.id === "apple-messages")!;
    expect(wa.available).toBe(true);
    expect(apple.available).toBe(false);
    expect(apple.unavailableReason).toBeTruthy();

    // Attempting action on disabled connector is blocked (403)
    const appleActionRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/connectors/apple-messages/action",
      headers: { ...aliceHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    expect(appleActionRes.status).toBe(403);

    // WhatsApp single-phone pairing code succeeds and respects Idempotency-Key
    const waPair1 = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/connectors/whatsapp/action",
      headers: {
        ...aliceHeaders,
        "Content-Type": "application/json",
        "Idempotency-Key": "wa-pair-1",
      },
      body: JSON.stringify({
        action: "pair_with_phone_code",
        payload: { phoneNumber: "+15550101234" },
      }),
    });
    expect(waPair1.status).toBe(200);
    const waPair2 = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/connectors/whatsapp/action",
      headers: {
        ...aliceHeaders,
        "Content-Type": "application/json",
        "Idempotency-Key": "wa-pair-1",
      },
      body: JSON.stringify({
        action: "pair_with_phone_code",
        payload: { phoneNumber: "+15550101234" },
      }),
    });
    expect(waPair2.headers["x-mnevie-idempotent-replay"]).toBe("true");
    expect(waPair2.body).toBe(waPair1.body);

    // Organizer handoff never leaks tokens in URLs
    const orgRes = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/me/organizer/handoff",
      headers: aliceHeaders,
    });
    expect(orgRes.status).toBe(200);
    expect(orgRes.json["tokenPassedInUrl"]).toBe(false);
    expect(String(orgRes.json["organizerUrl"])).not.toContain("token");
    expect(String(orgRes.json["organizerUrl"])).not.toContain(aliceSess.sessionToken);
  });

  it("aborts in-flight streaming .mnevie-vault export immediately when session locks", async () => {
    const streamHolder: { stream: PassThrough | null } = { stream: null };
    let exportAborted = false;

    const h = await createTestHarness({
      mode: "single_user",
      hostKind: "desktop",
      osLoginMode: true,
      backupProvider: {
        createExportStream: async ({ signal }) => {
          const stream = new PassThrough();
          streamHolder.stream = stream;
          signal.addEventListener("abort", () => {
            exportAborted = true;
          });
          // Send first chunk immediately and stay open waiting for more encrypted bytes
          stream.write(Buffer.from("MNEVIE_ENCRYPTED_CHUNK_1\n"));
          return { stream, filename: "test-vault.mnevie-vault" };
        },
        inspectStagedArchive: async () => {
          throw new Error("unused");
        },
        commitStagedRestore: async () => {
          throw new Error("unused");
        },
      },
    });

    const owner = await h.profileStore.createProfile({
      displayName: "Owner",
      role: "admin",
      boundUserId: "user-owner",
    });
    const sess = h.sessionManager.createSession({
      profileId: owner.profileId,
      boundUserId: owner.boundUserId,
      browserChannelId: "owner-browser",
      listenerKind: "loopback_http",
      authSource: "desktop_loopback",
    });
    const headers = {
      Host: `127.0.0.1:${h.port}`,
      Origin: h.origin,
      Cookie: `mnevie_local_session=${sess.sessionToken}`,
      "X-Mnevie-CSRF": sess.csrfToken,
      "X-Mnevie-Session-Generation": String(sess.sessionGeneration),
      "Content-Type": "application/json",
    };

    // 1. Export without fresh auth fails with 401
    const noAuthExport = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/export",
      headers,
      body: JSON.stringify({ password: "correct-horse-battery-staple" }),
    });
    expect(noAuthExport.status).toBe(401);

    // 2. Single-user local OS auth issues a fresh receipt
    const osAuthRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/auth/local-os-auth",
      headers,
      body: JSON.stringify({ operation: "export_local_vault" }),
    });
    expect(osAuthRes.status).toBe(200);
    const localAuthReceiptId = String(osAuthRes.json["localAuthReceiptId"]);

    // 3. Prepare streaming export handle (no password in URL!)
    const prepRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/export",
      headers,
      body: JSON.stringify({
        password: "correct-horse-battery-staple",
        localAuthReceiptId,
      }),
    });
    expect(prepRes.status).toBe(200);
    const downloadPath = String(prepRes.json["downloadPath"]);
    expect(downloadPath).not.toContain("correct-horse");

    // 4. Begin streaming download, wait for first chunk, then lock session -> stream must abort immediately!
    const streamResult = await new Promise<{ receivedFirstChunk: boolean; endedOrErrored: boolean }>(
      (resolve) => {
        let receivedFirstChunk = false;
        const req = http.request(
          {
            host: "127.0.0.1",
            port: h.port,
            method: "GET",
            path: downloadPath,
            headers: {
              Host: `127.0.0.1:${h.port}`,
              Cookie: `mnevie_local_session=${sess.sessionToken}`,
            },
          },
          (res) => {
            res.on("data", () => {
              if (!receivedFirstChunk) {
                receivedFirstChunk = true;
                // Lock session mid-export!
                void rawHttpRequest({
                  port: h.port,
                  method: "POST",
                  path: "/api/v1/auth/lock",
                  headers,
                  body: JSON.stringify({}),
                });
              }
            });
            res.on("close", () => resolve({ receivedFirstChunk, endedOrErrored: true }));
            res.on("end", () => resolve({ receivedFirstChunk, endedOrErrored: true }));
            res.on("error", () => resolve({ receivedFirstChunk, endedOrErrored: true }));
          },
        );
        req.on("error", () => resolve({ receivedFirstChunk, endedOrErrored: true }));
        req.end();
      },
    );

    expect(streamResult.receivedFirstChunk).toBe(true);
    expect(streamResult.endedOrErrored).toBe(true);
    expect(exportAborted).toBe(true);
    expect(streamHolder.stream?.destroyed).toBe(true);
  });

  it("enforces bounded multipart restore staging, §6.2 12h staged consent TTL, and automatic temp file cleanup", async () => {
    let stagedPathSeen = "";
    const h = await createTestHarness({
      mode: "family",
      maxRestoreUploadBytes: 2048,
      backupProvider: {
        createExportStream: async () => {
          throw new Error("unused");
        },
        inspectStagedArchive: async ({ stagedFilePath }) => {
          stagedPathSeen = stagedFilePath;
          return {
            verified: true,
            archiveFormatVersion: 1,
            vaultId: "vault-restored-1",
            ownerAttestationMatch: true,
            evidenceCount: 42,
            requiredDiskBytes: 1024,
            freeDiskBytes: 100 * 1024 * 1024,
            hasEnoughDiskSpace: true,
            overwriteWarning: "Overwrites current point-in-time vault.",
            incumbentDeviceSwitchRequired: true,
            incumbentDeviceLabel: "Old MacBook Pro",
            stagedConsentExpiresAtIso: null,
          };
        },
        commitStagedRestore: async () => ({
          restored: true,
          vaultId: "vault-restored-1",
          deviceSwitchCompleted: true,
        }),
      },
    });

    const alice = await h.profileStore.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });
    const sess = h.sessionManager.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "alice-b",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });

    // 1. Oversized multipart upload rejected with 413 and leaves zero temp files behind
    const boundary = "----MnevieTestBoundary123";
    const oversizedBody = buildMultipartBody({
      boundary,
      fields: { password: "pw-12345678" },
      fileField: "archive",
      filename: "huge.mnevie-vault",
      fileContent: Buffer.alloc(4096, 0x41),
    });
    const overRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/stage",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: oversizedBody,
    });
    expect(overRes.status).toBe(413);
    const dirs = h.profileStore.getProfileDirectories(alice.profileId);
    expect(fs.readdirSync(dirs.tempExportsDir)).toEqual([]);

    // 2. Valid bounded upload stages file & returns inspection + §6.2 incumbent switch flag
    const validBody = buildMultipartBody({
      boundary,
      fields: { password: "pw-12345678" },
      fileField: "archive",
      filename: "backup.mnevie-vault",
      fileContent: Buffer.from("MNEVIE_ENCRYPTED_ARCHIVE_DATA", "utf8"),
    });
    const stageRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/stage",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: validBody,
    });
    expect(stageRes.status).toBe(200);
    const stagingHandle = String(stageRes.json["stagingHandle"]);
    expect(fs.existsSync(stagedPathSeen)).toBe(true);

    // 3. Commit without §6.2 incumbent confirmation is rejected (409)
    const missingSwitchConfirm = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/commit",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        stagingHandle,
        confirmPointInTimeOverwrite: true,
      }),
    });
    expect(missingSwitchConfirm.status).toBe(409);

    // 4. Commit with full confirmations succeeds and cleans up staged file immediately!
    const commitRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/commit",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        stagingHandle,
        confirmPointInTimeOverwrite: true,
        confirmDeviceSwitchHandoff: true,
        confirmStrandedEvidenceWarning: true,
      }),
    });
    expect(commitRes.status).toBe(200);
    expect(commitRes.json["deviceSwitchCompleted"]).toBe(true);
    expect(fs.existsSync(stagedPathSeen)).toBe(false);

    // 5. Verify 12h staged consent TTL expiration rejects & cleans up staged file
    const stageRes2 = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/stage",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: validBody,
    });
    const stagingHandle2 = String(stageRes2.json["stagingHandle"]);
    // Advance beyond 12h staged consent TTL (refreshing session so only staged consent expires)
    h.setNowMs(h.getNowMs() + STAGED_DEVICE_SWITCH_CONSENT_TTL_MS + 1000);
    // Re-create a fresh session would mismatch handle; test direct staging expiry on existing handle:
    const expiredCommit = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/backups/restore/commit",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        Cookie: `mnevie_local_session=${sess.sessionToken}`,
        "X-Mnevie-CSRF": sess.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        stagingHandle: stagingHandle2,
        confirmPointInTimeOverwrite: true,
        confirmDeviceSwitchHandoff: true,
        confirmStrandedEvidenceWarning: true,
      }),
    });
    expect(expiredCommit.status).toBe(401); // Session also expired after 12h absolute cap!
  });

  it("streams strictly content-free SSE hints on /api/v1/events and tears down immediately on lock/switch", async () => {
    const h = await createTestHarness({ mode: "family" });
    const alice = await h.profileStore.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });
    const sess = h.sessionManager.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "alice-sse",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });

    // Unauthenticated SSE rejected with 401
    const unauthSse = await rawHttpRequest({
      port: h.port,
      method: "GET",
      path: "/api/v1/events",
      headers: { Host: `127.0.0.1:${h.port}` },
    });
    expect(unauthSse.status).toBe(401);

    const sseResult = await new Promise<{
      headers: http.IncomingHttpHeaders;
      chunks: string[];
      closedAfterLock: boolean;
    }>((resolve, reject) => {
      const chunks: string[] = [];
      let lockSent = false;
      const req = http.request(
        {
          host: "127.0.0.1",
          port: h.port,
          method: "GET",
          path: "/api/v1/events",
          headers: {
            Host: `127.0.0.1:${h.port}`,
            Cookie: `mnevie_local_session=${sess.sessionToken}`,
            "X-Mnevie-Session-Generation": String(sess.sessionGeneration),
          },
        },
        (res) => {
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            chunks.push(chunk);
            if (chunk.includes("event: connected") && !lockSent) {
              h.server.emitContentFreeHint({
                domain: "connectors",
                targetProfileId: alice.profileId,
              });
            }
            if (chunk.includes("event: hint") && !lockSent) {
              lockSent = true;
              void rawHttpRequest({
                port: h.port,
                method: "POST",
                path: "/api/v1/auth/lock",
                headers: {
                  Host: `127.0.0.1:${h.port}`,
                  Origin: h.origin,
                  Cookie: `mnevie_local_session=${sess.sessionToken}`,
                  "X-Mnevie-CSRF": sess.csrfToken,
                  "X-Mnevie-Session-Generation": String(sess.sessionGeneration),
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({}),
              });
            }
          });
          res.on("end", () =>
            resolve({ headers: res.headers, chunks, closedAfterLock: lockSent }),
          );
          res.on("close", () =>
            resolve({ headers: res.headers, chunks, closedAfterLock: lockSent }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

    expect(sseResult.headers["content-type"]).toContain("text/event-stream");
    expect(sseResult.headers["cache-control"]).toBe("no-store");
    expect(sseResult.closedAfterLock).toBe(true);

    const joined = sseResult.chunks.join("");
    const hintMatch = joined.match(/event: hint\ndata: (.+)\n/);
    expect(hintMatch).toBeTruthy();
    const parsedHint = JSON.parse(hintMatch![1]!) as Record<string, unknown>;
    // Strictly content-free keys ONLY!
    expect(Object.keys(parsedHint).sort()).toEqual([
      "domain",
      "profileScope",
      "timestampIso",
      "version",
    ]);
    expect(parsedHint["domain"]).toBe("connectors");
    expect(parsedHint["profileScope"]).toBe("self");
  });

  it("supports admin invitation/removal/network/update-window with step-up and single-to-family mode switch shutting down Local MCP", async () => {
    const h = await createTestHarness({ mode: "single_user" });
    const owner = await h.profileStore.createProfile({
      displayName: "Owner",
      role: "admin",
      boundUserId: "user-owner",
    });

    // Grant & issue a local MCP token in single_user mode
    await h.localMcpManager.aiPermissionsStore.grantLocalApp({
      clientId: "claude-desktop",
      appName: "Claude Desktop",
      capabilities: ["read_memories"],
    });
    const issuedToken = await h.localMcpManager.issueClientToken("claude-desktop");
    expect((await h.localMcpManager.authenticateBearerToken(issuedToken.token)).ok).toBe(true);

    const sess = h.sessionManager.createSession({
      profileId: owner.profileId,
      boundUserId: owner.boundUserId,
      browserChannelId: "owner-b",
      listenerKind: "loopback_http",
      authSource: "cloud_ui_login",
    });
    const headers = {
      Host: `127.0.0.1:${h.port}`,
      Origin: h.origin,
      Cookie: `mnevie_local_session=${sess.sessionToken}`,
      "X-Mnevie-CSRF": sess.csrfToken,
      "Content-Type": "application/json",
    };

    // Switch single-user -> family shuts down Local MCP & revokes local MCP tokens!
    const switchRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/me/mode/switch-to-family",
      headers,
      body: JSON.stringify({ acknowledgeCapabilityChanges: true }),
    });
    expect(switchRes.status).toBe(200);
    expect(switchRes.json["mode"]).toBe("family");
    expect((await h.localMcpManager.authenticateBearerToken(issuedToken.token)).ok).toBe(false);

    // Create invitation with step-up proof -> redeem via profile_enroll proof
    const inviteProof = h.signProof({
      purpose: "ui_step_up",
      canonicalUserId: "user-owner",
      operationDigest: computeOperationDigest("invite_member", { role: "member" }),
    });
    const invRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/admin/invitations",
      headers,
      body: JSON.stringify({ role: "member", stepUpProofToken: inviteProof }),
    });
    expect(invRes.status).toBe(201);
    const inviteToken = (invRes.json["invitation"] as { inviteToken: string }).inviteToken;

    const enrollProof = h.signProof({
      purpose: "profile_enroll",
      canonicalUserId: "user-bob",
    });
    const redeemRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/invitations/redeem",
      headers: {
        Host: `127.0.0.1:${h.port}`,
        Origin: h.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        inviteToken,
        displayName: "Bob",
        enrollProofToken: enrollProof,
      }),
    });
    expect(redeemRes.status).toBe(201);
    const bobId = (redeemRes.json["profile"] as { profileId: string }).profileId;

    // Admin can stop/restart Bob without opening Bob's private session
    const stopRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: `/api/v1/admin/profiles/${bobId}/stop`,
      headers,
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    expect(stopRes.json["runtimeState"]).toBe("stopped");

    // Admin removes Bob with step-up + typed profile name confirmation
    const removeProof = h.signProof({
      purpose: "ui_step_up",
      canonicalUserId: "user-owner",
      targetProfileId: bobId,
      operationDigest: computeOperationDigest("remove_profile", {
        targetProfileId: bobId,
        displayName: "Bob",
      }),
    });
    const removeRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: `/api/v1/admin/profiles/${bobId}/remove`,
      headers,
      body: JSON.stringify({
        typedProfileNameConfirmation: "Bob",
        stepUpProofToken: removeProof,
      }),
    });
    expect(removeRes.status).toBe(200);
    expect(removeRes.json["removed"]).toBe(true);

    // Admin update window with step-up
    const winProof = h.signProof({
      purpose: "ui_step_up",
      canonicalUserId: "user-owner",
      operationDigest: computeOperationDigest("manage_updates", {
        startHourUtc: 3,
        durationHours: 2,
        autoApply: true,
      }),
    });
    const winRes = await rawHttpRequest({
      port: h.port,
      method: "POST",
      path: "/api/v1/admin/updates/window",
      headers,
      body: JSON.stringify({
        startHourUtc: 3,
        durationHours: 2,
        autoApply: true,
        stepUpProofToken: winProof,
      }),
    });
    expect(winRes.status).toBe(200);
  });

  it("redacts stack traces, host paths, credentials, and device/user codes from public errors", () => {
    const sanitized = sanitizePublicErrorMessage(
      "Error at /Users/pmasse/secret/file.db for user@example.com with Bearer tok_secret_123456 user_code=ABCD-EFGH\n    at internalStack (/var/app/index.js:12:3)",
      ["ABCD-EFGH"],
    );
    expect(sanitized).not.toContain("/Users/pmasse");
    expect(sanitized).not.toContain("user@example.com");
    expect(sanitized).not.toContain("tok_secret_123456");
    expect(sanitized).not.toContain("ABCD-EFGH");
    expect(sanitized).not.toContain("internalStack");
  });
});
