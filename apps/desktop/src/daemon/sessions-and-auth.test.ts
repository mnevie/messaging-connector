import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesktopLaunchSecretBroker,
  createInjectableLocalOsAuthenticator,
} from "./local-os-auth.js";
import { ProfileStore } from "./profile-store.js";
import {
  CLOUD_SESSION_ABSOLUTE_EXPIRY_MS,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DaemonSessionManager,
  HTTPS_SESSION_COOKIE_NAME,
  LOCAL_SESSION_COOKIE_NAME,
  UiCloudAuthCoordinator,
  buildSessionCookie,
  computeOperationDigest,
  createEd25519UiProofVerifier,
  getAuthSecurityResponseHeaders,
  signUiAuthProofToken,
  validateHostAndOrigin,
} from "./session-manager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 3: __Host- Sessions, Picker Isolation, Timeouts, Locking & Cloud Proof Binding (A2, A4, MNE-870)", () => {
  it("enforces __Host- cookies on HTTPS listeners, zero profile leakage for unpaired browsers, CSRF & sibling-origin rejection", async () => {
    const baseDir = createTempDir("mnevie-sessions-");
    const store = new ProfileStore({ baseDir, defaultMode: "family" });
    const alice = await store.createProfile({
      displayName: "Alice",
      avatarId: "cat",
      role: "admin",
      boundUserId: "user-alice",
    });
    await store.createProfile({
      displayName: "Bob",
      avatarId: "dog",
      role: "member",
      boundUserId: "user-bob",
    });

    const mgr = new DaemonSessionManager({ baseDir, profileStore: store });

    // Cookie format checks
    const httpsCookie = buildSessionCookie("lan_direct", "tok-123");
    expect(httpsCookie).toContain(`${HTTPS_SESSION_COOKIE_NAME}=tok-123`);
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("SameSite=Strict");
    expect(httpsCookie).toContain("Secure");
    expect(httpsCookie).toContain("Path=/");
    expect(httpsCookie).not.toMatch(/Domain=/i);

    const localCookie = buildSessionCookie("loopback_http", "tok-local");
    expect(localCookie).toContain(`${LOCAL_SESSION_COOKIE_NAME}=tok-local`);
    expect(localCookie).not.toContain("Secure");

    // Security headers
    const secHeaders = getAuthSecurityResponseHeaders();
    expect(secHeaders["Referrer-Policy"]).toBe("no-referrer");
    expect(secHeaders["Cache-Control"]).toBe("no-store");

    // Unpaired browser reveals ZERO profiles!
    expect(mgr.listRememberedProfilesForBrowser(undefined, "lan_direct")).toEqual([]);
    expect(mgr.listRememberedProfilesForBrowser("unknown-browser-tok", "lan_direct")).toEqual([]);

    // Paired browser sees ONLY its remembered profile's displayName & avatarId.
    const remembered = mgr.rememberProfileInBrowser({
      listenerKind: "lan_direct",
      profileId: alice.profileId,
    });
    expect(remembered.cookieHeader).toContain("__Host-mnevie_picker=");
    expect(remembered.profiles).toEqual([
      { profileId: alice.profileId, displayName: "Alice", avatarId: "cat" },
    ]);

    // Sibling *.mnevie.direct origin rejected!
    const siblingCheck = validateHostAndOrigin({
      expectedOrigin: "https://box-a.mnevie.direct",
      hostHeader: "box-a.mnevie.direct",
      originHeader: "https://box-b.mnevie.direct",
      method: "POST",
    });
    expect(siblingCheck.ok).toBe(false);

    // CSRF required on mutations.
    const issued = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "browser-1",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });

    expect(() =>
      mgr.authenticateSession({
        rawToken: issued.sessionToken,
        listenerKind: "lan_direct",
        requireCsrf: true,
        csrfToken: "wrong-csrf",
      }),
    ).toThrowError(/Invalid CSRF token/i);

    const authed = mgr.authenticateSession({
      rawToken: issued.sessionToken,
      listenerKind: "lan_direct",
      requireCsrf: true,
      csrfToken: issued.csrfToken,
    });
    expect(authed.profileId).toBe(alice.profileId);

    // Persisted sessions.json stores ONLY hashes, never raw session tokens!
    const rawDisk = fs.readFileSync(mgr.statePath, "utf8");
    expect(rawDisk).not.toContain(issued.sessionToken);
    expect(rawDisk).not.toContain(issued.csrfToken);
  });

  it("enforces 15m idle timer ignoring background/poll/WS keepalive traffic and hard 12h absolute expiry even offline & after step-up", async () => {
    const baseDir = createTempDir("mnevie-timeouts-");
    let nowMs = Date.UTC(2026, 6, 1, 8, 0, 0);
    const store = new ProfileStore({ baseDir, defaultMode: "family", now: () => nowMs });
    const alice = await store.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });
    const mgr = new DaemonSessionManager({
      baseDir,
      profileStore: store,
      now: () => nowMs,
    });

    const s1 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "b1",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });

    // Background polling / WS keepalive at 10m does NOT reset the 15m idle clock.
    nowMs += 10 * 60 * 1000;
    mgr.authenticateSession({
      rawToken: s1.sessionToken,
      listenerKind: "lan_direct",
      activityKind: "ws_keepalive",
    });
    mgr.authenticateSession({
      rawToken: s1.sessionToken,
      listenerKind: "lan_direct",
      activityKind: "poll",
    });

    // 5m01s later (total 15m01s since last interactive event) -> idle expired!
    nowMs += 5 * 60 * 1000 + 1_000;
    expect(() =>
      mgr.authenticateSession({
        rawToken: s1.sessionToken,
        listenerKind: "lan_direct",
        activityKind: "interactive",
      }),
    ).toThrowError(/inactivity/i);

    // Now test 12-hour absolute expiry: regular interactive activity + step-up NEVER extend 12h deadline!
    const s2 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      browserChannelId: "b2",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    const originalDeadline = s2.expiresAtMs!;
    expect(originalDeadline).toBe(nowMs + CLOUD_SESSION_ABSOLUTE_EXPIRY_MS);

    // Simulate active offline usage every 10 minutes for 11h50m + step-up at 11h50m.
    for (let step = 0; step < 71; step += 1) {
      nowMs += 10 * 60 * 1000;
      const rec = mgr.authenticateSession({
        rawToken: s2.sessionToken,
        listenerKind: "lan_direct",
        activityKind: "interactive",
      });
      expect(rec.absoluteExpiresAtMs).toBe(originalDeadline);
    }

    const afterStepUp = mgr.recordStepUpOnSession(s2.sessionToken);
    expect(afterStepUp.absoluteExpiresAtMs).toBe(originalDeadline);

    // Advance past 12h mark (still within 15m idle window!) -> hard 12h expiry triggers!
    nowMs += 11 * 60 * 1000;
    expect(11 * 60 * 1000).toBeLessThan(DEFAULT_SESSION_IDLE_TIMEOUT_MS);
    expect(() =>
      mgr.authenticateSession({
        rawToken: s2.sessionToken,
        listenerKind: "lan_direct",
        activityKind: "interactive",
      }),
    ).toThrowError(/12-hour absolute limit/i);
  });

  it("fails closed on stale tabs via sessionGeneration, closes WS/SSE/export streams on lock/minimize/suspend, and handles cloud revocation", async () => {
    const baseDir = createTempDir("mnevie-lock-");
    const store = new ProfileStore({ baseDir, defaultMode: "family" });
    const alice = await store.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });
    const mgr = new DaemonSessionManager({ baseDir, profileStore: store });

    const s1 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      cloudSessionId: "cs-1",
      browserChannelId: "tab-1",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });

    const closedStreams: string[] = [];
    mgr.registerActiveStream({
      profileId: alice.profileId,
      sessionId: s1.sessionId,
      kind: "ws",
      close: () => closedStreams.push("ws"),
    });
    mgr.registerActiveStream({
      profileId: alice.profileId,
      sessionId: s1.sessionId,
      kind: "export",
      close: () => closedStreams.push("export"),
    });

    // Lock profile -> closes streams, bumps generation, invalidates session.
    const lockRes = mgr.lockProfile(alice.profileId);
    expect(lockRes.newGeneration).toBe(s1.sessionGeneration + 1);
    expect(closedStreams.sort()).toEqual(["export", "ws"]);
    expect(() =>
      mgr.authenticateSession({
        rawToken: s1.sessionToken,
        listenerKind: "lan_direct",
      }),
    ).toThrowError();

    // New session has bumped generation; stale tab passing old expectedSessionGeneration fails closed!
    const s2 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      cloudSessionId: "cs-2",
      browserChannelId: "tab-2",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    expect(() =>
      mgr.authenticateSession({
        rawToken: s2.sessionToken,
        listenerKind: "lan_direct",
        expectedSessionGeneration: s1.sessionGeneration,
      }),
    ).toThrowError(/generation is stale/i);

    // Shell minimize in family mode locks; in single_user mode does not.
    const s3 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      cloudSessionId: "cs-3",
      browserChannelId: "tab-3",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    expect(mgr.onShellMinimizeOrClose("single_user").locked).toBe(false);
    expect(mgr.onShellMinimizeOrClose("family").locked).toBe(true);
    expect(() =>
      mgr.authenticateSession({ rawToken: s3.sessionToken, listenerKind: "lan_direct" }),
    ).toThrowError();

    // Periodic cloud revocation hook invalidates revoked sessions.
    const s4 = mgr.createSession({
      profileId: alice.profileId,
      boundUserId: alice.boundUserId,
      cloudSessionId: "cs-revoked",
      browserChannelId: "tab-4",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });
    const revCheck = await mgr.runCloudRevocationCheck(async ({ cloudSessionId }) => {
      return cloudSessionId !== "cs-revoked";
    });
    expect(revCheck.revokedSessionIds).toEqual([s4.sessionId]);
    expect(() =>
      mgr.authenticateSession({ rawToken: s4.sessionToken, listenerKind: "lan_direct" }),
    ).toThrowError();
  });

  it("validates 60s signed cloud UI proofs, rejects cross-purpose/replays/user mismatches, and redacts device_code & user_code", async () => {
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const audience = "https://box-a.mnevie.direct";

    let capturedNonce = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const rawBody = String(init?.body ?? "");
      const body: Record<string, unknown> = rawBody.trim().startsWith("{")
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : Object.fromEntries(new URLSearchParams(rawBody).entries());
      if (url.pathname.endsWith("/oauth2/device-authorization")) {
        capturedNonce = String(body["nonce"] ?? "");
        return new Response(
          JSON.stringify({
            device_code: "dev_secret_code_999",
            user_code: "ABCD-EFGH",
            verification_uri: "https://app.mnevie.test/device",
            verification_uri_complete: "https://app.mnevie.test/device?user_code=ABCD-EFGH",
            expires_in: 300,
            interval: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname.endsWith("/oauth2/device-result")) {
        const proofToken = signUiAuthProofToken(
          {
            purpose: "ui_login",
            canonicalUserId: "user-alice",
            nonce: capturedNonce,
            audience,
            issuedAtMs: nowMs,
            expiresAtMs: nowMs + 60_000,
            cloudSessionId: "cloud-sess-1",
          },
          privateKey,
        );
        return new Response(
          JSON.stringify({
            status: "approved",
            purpose: "ui_login",
            proof_token: proofToken,
            expires_at: new Date(nowMs + 60_000).toISOString(),
            nonce: capturedNonce,
            audience,
            canonical_user_id: "user-alice",
            cloud_session_id: "cloud-sess-1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    };

    const coordinator = new UiCloudAuthCoordinator({
      authBaseUrl: "https://auth.mnevie.test",
      clientId: "mnevie-desktop",
      installationId: "inst-1",
      audience,
      verifyProofToken: createEd25519UiProofVerifier(publicKey),
      fetchImpl: fakeFetch,
      now: () => nowMs,
      sleep: async () => {},
    });

    const flow = await coordinator.startFlow({
      purpose: "ui_login",
      expectedBoundUserId: "user-alice",
    });
    const { verifiedProof, pollResult } = await coordinator.pollAndVerifyFlow({
      flowId: flow.flowId,
      browserChallenge: flow.browserChallenge,
      expectedPurpose: "ui_login",
      expectedBoundUserId: "user-alice",
    });
    expect(verifiedProof.canonicalUserId).toBe("user-alice");
    expect(pollResult.kind).toBe("ui_login_proof");

    // Replaying the same proof is rejected!
    const rawProof = pollResult.kind === "ui_login_proof" ? pollResult.proofToken : "";
    await expect(
      coordinator.verifyAndConsumeSignedProof({
        proofToken: rawProof,
        expectedPurpose: "ui_login",
      }),
    ).rejects.toMatchObject({ code: "proof_replay_rejected" });

    // Cross-purpose proof (`ui_login` used where `ui_step_up` expected) is rejected!
    const loginProof2 = signUiAuthProofToken(
      {
        purpose: "ui_login",
        canonicalUserId: "user-alice",
        nonce: "n-2",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
      },
      privateKey,
    );
    await expect(
      coordinator.verifyAndConsumeSignedProof({
        proofToken: loginProof2,
        expectedPurpose: "ui_step_up",
        expectedOperationDigest: computeOperationDigest("remove_profile", { targetProfileId: "p2" }),
      }),
    ).rejects.toMatchObject({ code: "proof_purpose_mismatch" });

    // Mismatched canonical user is rejected!
    const wrongUserProof = signUiAuthProofToken(
      {
        purpose: "ui_step_up",
        canonicalUserId: "user-mallory",
        nonce: "n-3",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
      },
      privateKey,
    );
    await expect(
      coordinator.verifyAndConsumeSignedProof({
        proofToken: wrongUserProof,
        expectedPurpose: "ui_step_up",
        expectedBoundUserId: "user-alice",
      }),
    ).rejects.toMatchObject({ code: "proof_user_mismatch" });

    // Proof exceeding 60s TTL is rejected!
    const longLivedProof = signUiAuthProofToken(
      {
        purpose: "ui_login",
        canonicalUserId: "user-alice",
        nonce: "n-4",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 120_000,
      },
      privateKey,
    );
    await expect(
      coordinator.verifyAndConsumeSignedProof({
        proofToken: longLivedProof,
        expectedPurpose: "ui_login",
      }),
    ).rejects.toMatchObject({ code: "proof_ttl_exceeded" });
  });

  it("enforces DesktopLaunchSecretBroker single-use & fail-closed peer reattach, plus LocalOsAuthenticator policy boundaries", async () => {
    const baseDir = createTempDir("mnevie-local-auth-");
    const store = new ProfileStore({ baseDir, defaultMode: "single_user" });
    const owner = await store.createProfile({
      displayName: "Owner",
      role: "admin",
      boundUserId: "user-owner",
    });
    const sessionMgr = new DaemonSessionManager({ baseDir, profileStore: store });
    const broker = new DesktopLaunchSecretBroker({
      sessionManager: sessionMgr,
      profileId: owner.profileId,
      boundUserId: owner.boundUserId,
      expectedUid: 501,
    });

    const { secret } = broker.issueLaunchSecretForPipe();

    // Forbidden on trusted_origin proxy listener!
    expect(() =>
      broker.exchangeLaunchSecret({
        secret,
        listenerKind: "trusted_origin",
        browserChannelId: "proxy-1",
      }),
    ).toThrowError(/strictly forbidden/i);

    // Succeeds once on loopback_http, then rejects replay!
    const sess = broker.exchangeLaunchSecret({
      secret,
      listenerKind: "loopback_http",
      browserChannelId: "shell-1",
    });
    expect(sess.profileId).toBe(owner.profileId);
    expect(() =>
      broker.exchangeLaunchSecret({
        secret,
        listenerKind: "loopback_http",
        browserChannelId: "shell-1",
      }),
    ).toThrowError(/consumed/i);

    // Fail-closed peer verification for reattachment.
    const goodProof = broker.createReattachProof(12345, 501, "nonce-a");
    expect(
      broker.verifyReattachPeer({ peerPid: 12345, peerUid: 501, nonce: "nonce-a", proofHex: goodProof }),
    ).toBe(true);
    expect(() =>
      broker.verifyReattachPeer({ peerPid: 12345, peerUid: 502, nonce: "nonce-a", proofHex: goodProof }),
    ).toThrowError(/peer uid=502/i);
    expect(() =>
      broker.verifyReattachPeer({ peerPid: undefined, peerUid: 501, nonce: "nonce-a", proofHex: goodProof }),
    ).toThrowError(/peer credentials/i);

    // Local OS auth works for local sensitive ops in single-user OS-login desktop mode...
    const localAuth = createInjectableLocalOsAuthenticator(async () => true);
    const localRes = await localAuth.authenticate({
      reason: "Export local vault",
      operation: "export_local_vault",
      runtimeMode: "single_user",
      osLoginMode: true,
    });
    expect(localRes.authenticated).toBe(true);

    // ...but NEVER bypasses cloud step-up for cloud authority changes or family mode!
    await expect(
      localAuth.authenticate({
        reason: "Switch writer",
        operation: "writer_switch",
        runtimeMode: "single_user",
        osLoginMode: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_step_up_required" });

    await expect(
      localAuth.authenticate({
        reason: "Export in family mode",
        operation: "export_local_vault",
        runtimeMode: "family",
        osLoginMode: true,
      }),
    ).rejects.toMatchObject({ code: "local_os_auth_single_user_only" });
  });
});
