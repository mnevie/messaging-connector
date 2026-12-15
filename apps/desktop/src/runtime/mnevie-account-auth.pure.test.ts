import { describe, expect, it } from "vitest";
import type { TokenProvider, TokenProviderStatus } from "@mnevie/connector-kit/auth";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { MnevieAccountAuthService } from "./mnevie-account-auth.js";

describe("MnevieAccountAuthService", () => {
  it("hydrates initial state, handles signIn, getCloudAuthContext (including forceRefresh), requires_reconnect, and signOut", async () => {
    let tokenStatus: TokenProviderStatus = "signed_out";
    let currentToken = "tok-initial";
    let clearedCount = 0;
    const onAuthEventRef: {
      current?: (event: { type: string; reason?: string }) => void;
    } = {};

    const fakeProvider: TokenProvider & { signIn: () => Promise<void> } = {
      mode: "oauth_pkce",
      async getStatus() {
        return tokenStatus;
      },
      async getAccessToken() {
        return currentToken;
      },
      async forceRefresh() {
        currentToken = "tok-refreshed";
        return currentToken;
      },
      async clearCredentials() {
        clearedCount += 1;
        tokenStatus = "signed_out";
      },
      async signIn() {
        tokenStatus = "authenticated";
        currentToken = "tok-signed-in";
        onAuthEventRef.current?.({ type: "authenticated" });
      },
    };

    const seenStates: string[] = [];
    const svc = new MnevieAccountAuthService({
      secretStore: createInMemorySecretStore(),
      clientVersion: "0.3.0",
      deviceName: "Test Mac",
      openBrowser: async () => {},
      tokenProviderFactory: ({ onAuthEvent }) => {
        onAuthEventRef.current = onAuthEvent;
        return fakeProvider;
      },
    });
    svc.onStateChanged((s) => seenStates.push(s.status));

    await svc.start();
    expect(svc.getState()).toEqual({
      status: "signed_out",
      authBaseUrl: "https://mnevie.com",
      lastError: null,
    });
    expect(await svc.getCloudAuthContext()).toBeNull();

    const signInRes = await svc.signIn();
    expect(signInRes.ok).toBe(true);
    expect(svc.getState().status).toBe("authenticated");
    expect(await svc.getCloudAuthContext()).toEqual({
      authBaseUrl: "https://mnevie.com",
      accessToken: "tok-signed-in",
    });
    expect(await svc.getCloudAuthContext({ forceRefresh: true })).toEqual({
      authBaseUrl: "https://mnevie.com",
      accessToken: "tok-refreshed",
    });

    onAuthEventRef.current?.({ type: "requires_reconnect", reason: "invalid_grant" });
    expect(svc.getState().status).toBe("requires_reconnect");
    expect(svc.getState().lastError).toBe("invalid_grant");
    expect(await svc.getCloudAuthContext()).toBeNull();

    const signOutRes = await svc.signOut();
    expect(signOutRes.ok).toBe(true);
    expect(clearedCount).toBe(1);
    expect(svc.getState().status).toBe("signed_out");
    expect(seenStates).toContain("authenticated");
    expect(seenStates).toContain("requires_reconnect");
    expect(seenStates.at(-1)).toBe("signed_out");

    await svc.stop();
  });
});
