import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { describe, expect, it } from "vitest";
import { verifyAppPasswordConnection } from "../src/auth/app-password.js";
import { EmailSecretStore, MAX_EMAIL_ACCOUNTS_PER_VAULT } from "../src/auth/secret-store.js";
import type { ImapClientAdapter } from "../src/sync/imap-client-adapter.js";

describe("@mnevie/incoming-email App Password auth & multi-account SecretStore (pure)", () => {
  it("verifies IMAP connection, classifies provider errors, and enforces 5-account limit + clean wipe", async () => {
    const adapter: ImapClientAdapter = {
      async verifyAndListFolders(params) {
        if (params.auth.kind === "app_password" && params.auth.pass === "bad-pass") {
          throw new Error("AUTHENTICATIONFAILED Application-specific password required");
        }
        return [
          { path: "INBOX", name: "Inbox", specialUse: "\\Inbox" },
          { path: "Mnevie", name: "Mnevie" },
        ];
      },
      async connect() {
        throw new Error("unused");
      },
    };

    const failRes = await verifyAppPasswordConnection({
      adapter,
      provider: "gmail",
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      allowLoopbackBridge: false,
      email: "alex@example.com",
      password: "bad-pass",
      lookupAll: async () => [{ address: "142.250.190.109", family: 4 }],
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.errorCode).toBe("app_password_required");
      expect(failRes.errorMessage).toContain("16-character App Password");
    }

    const okRes = await verifyAppPasswordConnection({
      adapter,
      provider: "gmail",
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      allowLoopbackBridge: false,
      email: "alex@example.com",
      password: "good-app-password",
      lookupAll: async () => [{ address: "142.250.190.109", family: 4 }],
    });
    expect(okRes.ok).toBe(true);

    const store = new EmailSecretStore(createInMemorySecretStore());
    for (let i = 1; i <= MAX_EMAIL_ACCOUNTS_PER_VAULT; i += 1) {
      await store.setAccountSecret(`acct-${i}`, {
        kind: "app_password",
        password: `secret-${i}`,
      });
    }
    await expect(
      store.setAccountSecret("acct-6", {
        kind: "app_password",
        password: "secret-6",
      }),
    ).rejects.toThrow(/Maximum/);

    await store.deleteAccountSecret("acct-1");
    expect(await store.getAccountSecret("acct-1")).toBeNull();
    expect(await store.getAccountSecret("acct-2")).toMatchObject({
      kind: "app_password",
      password: "secret-2",
    });

    await store.wipeAllAccountSecrets();
    expect(await store.listStoredAccountIds()).toEqual([]);
  });
});
