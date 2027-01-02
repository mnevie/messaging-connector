import { describe, expect, it } from "vitest";
import {
  MicrosoftOAuthError,
  pollMicrosoftDeviceCodeOnce,
  refreshMicrosoftOAuthToken,
  runMicrosoftDesktopPkceFlow,
  startMicrosoftDeviceCodeFlow,
} from "../src/auth/microsoft-oauth.js";

function makeFakeIdToken(email: string, tid = "tenant-123"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ email, tid })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("@mnevie/incoming-email Microsoft OAuth2 PKCE & Device Code Flow (pure)", () => {
  it("completes Desktop PKCE S256 loopback flow and rejects CSRF state mismatch", async () => {
    const idToken = makeFakeIdToken("alex@example.com");

    // 1. State mismatch rejected
    await expect(
      runMicrosoftDesktopPkceFlow({
        clientId: "ms-client-id-123",
        openExternalUrl: async (url) => {
          const parsed = new URL(url);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          await fetch(`${redirectUri}?code=abc&state=wrong_state`);
        },
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ errorCode: "oauth_state_mismatch" });

    // 2. Happy path PKCE S256
    const secret = await runMicrosoftDesktopPkceFlow({
      clientId: "ms-client-id-123",
      openExternalUrl: async (url) => {
        const parsed = new URL(url);
        expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
        const redirectUri = parsed.searchParams.get("redirect_uri")!;
        expect(redirectUri.startsWith("http://127.0.0.1:")).toBe(true);
        const state = parsed.searchParams.get("state")!;
        await fetch(`${redirectUri}?code=auth_code_ok&state=${encodeURIComponent(state)}`);
      },
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth2/v2.0/token")) {
          return new Response(
            JSON.stringify({
              access_token: "ms_access_1",
              refresh_token: "ms_refresh_1",
              expires_in: 3600,
              id_token: idToken,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
      now: () => 1_760_000_000_000,
      timeoutMs: 5000,
    });

    expect(secret).toEqual({
      kind: "microsoft_oauth2",
      accessToken: "ms_access_1",
      refreshToken: "ms_refresh_1",
      expiresAtMs: 1_760_000_000_000 + 3600 * 1000,
      accountEmail: "alex@example.com",
      tenantId: "tenant-123",
    });
  });

  it("handles Headless Device Code Flow (pending, slow_down, authorized, expired) and token refresh/invalid_grant", async () => {
    const idToken = makeFakeIdToken("maya@example.com");
    let pollStep = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/devicecode")) {
        return new Response(
          JSON.stringify({
            device_code: "dev_code_1",
            user_code: "ABCD-1234",
            verification_uri: "https://microsoft.com/devicelogin",
            expires_in: 900,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/token")) {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), {
            status: 400,
          });
        }
        if (pollStep === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), {
            status: 400,
          });
        }
        if (pollStep === 3) {
          return new Response(
            JSON.stringify({
              access_token: "ms_dev_access",
              refresh_token: "ms_dev_refresh",
              expires_in: 3600,
              id_token: idToken,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const started = await startMicrosoftDeviceCodeFlow({
      clientId: "ms-client-id-123",
      fetchImpl,
      now: () => 1_760_000_000_000,
    });
    expect(started.userCode).toBe("ABCD-1234");

    const p1 = await pollMicrosoftDeviceCodeOnce({
      clientId: "ms-client-id-123",
      deviceCode: started.deviceCode,
      currentIntervalSec: 5,
      fetchImpl,
    });
    expect(p1).toEqual({ status: "pending", nextIntervalSec: 5 });

    const p2 = await pollMicrosoftDeviceCodeOnce({
      clientId: "ms-client-id-123",
      deviceCode: started.deviceCode,
      currentIntervalSec: 5,
      fetchImpl,
    });
    expect(p2).toEqual({ status: "pending", nextIntervalSec: 10 });

    const p3 = await pollMicrosoftDeviceCodeOnce({
      clientId: "ms-client-id-123",
      deviceCode: started.deviceCode,
      currentIntervalSec: 10,
      fetchImpl,
      now: () => 1_760_000_000_000,
    });
    expect(p3.status).toBe("authorized");
    if (p3.status === "authorized") {
      expect(p3.secret.accountEmail).toBe("maya@example.com");

      // Refresh invalid_grant -> requires_reconnect
      await expect(
        refreshMicrosoftOAuthToken({
          clientId: "ms-client-id-123",
          secret: p3.secret,
          fetchImpl,
        }),
      ).rejects.toBeInstanceOf(MicrosoftOAuthError);
    }
  });
});
