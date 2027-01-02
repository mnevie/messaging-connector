import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  createNoopNotificationAdapter,
  createNoopUpdaterAdapter,
  getPlatformInfo,
} from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import { EmailIncomingInstance, emailIncomingPlugin } from "../src/plugin.js";
import type { ImapClientAdapter } from "../src/sync/imap-client-adapter.js";

describe("@mnevie/incoming-email plugin lifecycle & zero-PII diagnostics (pure)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeContext() {
    const base = fs.mkdtempSync(path.join(tmpdir(), "mnevie-email-plugin-"));
    dirs.push(base);
    const paths = createDirectoryAppPaths(base);
    const secretStore = createInMemorySecretStore();
    return {
      ctx: {
        connectorId: "email",
        appName: "Mnevie Brain",
        appVersion: "0.3.10",
        platform: "macos" as const,
        platformInfo: getPlatformInfo(),
        config: { pollIntervalMs: 0, defaultDailyCap: 150 },
        paths,
        secretStore,
        permissions: {
          getSettingsUrl: () => null,
          openSettings: async () => false,
        },
        notifications: createNoopNotificationAdapter(),
        updater: createNoopUpdaterAdapter(),
        openExternalUrl: async () => {},
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
        },
        onError: () => {},
      },
      secretStore,
    };
  }

  it("connects via App Password, syncs events, exports zero-PII diagnostics, and wipes on disconnect", async () => {
    expect(emailIncomingPlugin.manifest.id).toBe("email");
    expect(emailIncomingPlugin.manifest.capabilities.headlessSupported).toBe(true);
    expect(emailIncomingPlugin.manifest.capabilities.singleUserOnly).toBe(false);

    const { ctx, secretStore } = makeContext();
    const rawMsg = Buffer.from(
      [
        "From: Dana <dana@example.com>",
        "To: alex@example.com",
        "Subject: Dentist appointment",
        "Date: Wed, 10 Dec 2026 16:00:00 +0000",
        "Message-ID: <dentist-1@example.com>",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Appointment confirmed for Tuesday at 2:00 PM.",
      ].join("\r\n"),
      "utf8",
    );

    const adapter: ImapClientAdapter = {
      async verifyAndListFolders() {
        return [{ path: "INBOX", name: "Inbox", specialUse: "\\Inbox" }];
      },
      async connect() {
        return {
          async listFolders() {
            return [{ path: "INBOX", name: "Inbox", specialUse: "\\Inbox" }];
          },
          async openFolder() {
            return { uidValidity: "1", exists: 1, uidNext: 2 };
          },
          async searchUids() {
            return [1];
          },
          async fetchRawMessages() {
            return [{ uid: 1, rawSource: rawMsg }];
          },
          async waitForNewMail() {
            return "timeout";
          },
          async close() {},
        };
      },
    };

    const instance = new EmailIncomingInstance(ctx, {
      imapAdapter: adapter,
      now: () => Date.parse("2026-12-10T16:05:00.000Z"),
      lookupAll: async () => [{ address: "142.250.190.109", family: 4 }],
    });
    const received: NormalizedIncomingEvent[] = [];
    instance.onEvents((evts) => {
      received.push(...evts);
    });

    await instance.start();
    const connectRes = await instance.invokeAction("email_connect_imap", {
      provider: "gmail",
      email: "alex@example.com",
      password: "super-secret-app-pw",
      backfillWindow: "24h",
    });
    expect(connectRes.ok).toBe(true);
    expect(await secretStore.hasSecret("email:account-ids")).toBe(true);

    const syncRes = await instance.invokeAction("email_sync_now");
    expect(syncRes.ok).toBe(true);
    expect(received).toHaveLength(1);
    if (received[0]!.event.kind !== "message.created") throw new Error("expected message.created");
    expect(received[0]!.event.message.text).toContain("Appointment confirmed");

    const diag = await instance.exportDiagnostics();
    const diagJson = JSON.stringify(diag);
    expect(diagJson).not.toContain("super-secret-app-pw");
    expect(diagJson).not.toContain("alex@example.com");
    expect(diag.counters.uploadedEvents).toBe(1);

    // Pause -> Resume -> Disconnect wipe
    await instance.invokeAction("email_pause_account");
    expect(instance.getSnapshot().status).toBe("paused");
    await instance.invokeAction("email_resume_account");
    expect(instance.getSnapshot().status).toBe("connected");

    await instance.invokeAction("email_disconnect_account");
    expect(instance.getPublicAccounts()).toHaveLength(0);
    expect(await secretStore.hasSecret("email:account-ids")).toBe(false);
    await instance.stop();
  });
});
