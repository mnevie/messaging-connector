import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OpenBufferManager,
  VaultCaptureService,
} from "@mnevie/brain-intake";
import {
  type VaultCaptureRequest,
  type VaultCaptureResponse,
} from "@mnevie/brain-ports";
import { InMemoryBrainStorageStub } from "@mnevie/brain-ports/stubs";
import {
  ConnectorRouter,
  type ConnectorPluginContext,
} from "@mnevie/connector-core";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  createNoopNotificationAdapter,
  createNoopUpdaterAdapter,
  getPlatformInfo,
} from "@mnevie/connector-kit/platform";
import {
  EmailIncomingInstance,
  type EmailIncomingConfig,
  type ImapClientAdapter,
  type ImapFetchedMessage,
} from "@mnevie/incoming-email";
import { localBrainOutgoingPlugin } from "@mnevie/outgoing-local-brain";
import { afterEach, describe, expect, it } from "vitest";

function buildMimeWithIcs(params: {
  id: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  ics?: string;
}): Buffer {
  const boundary = "----=_EmailTest_Boundary";
  const headers = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${params.subject}`,
    `Date: Wed, 10 Dec 2026 14:00:00 +0000`,
    `Message-ID: <${params.id}@example.com>`,
  ];
  if (!params.ics) {
    return Buffer.from(
      [...headers, "Content-Type: text/plain; charset=utf-8", "", params.body].join("\r\n"),
      "utf8",
    );
  }
  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      params.body,
      `--${boundary}`,
      'Content-Type: text/calendar; name="invite.ics"',
      'Content-Disposition: attachment; filename="invite.ics"',
      "",
      params.ics,
      `--${boundary}--`,
    ].join("\r\n"),
    "utf8",
  );
}

function makeTestCtx<T>(
  connectorId: string,
  baseDir: string,
  config: T,
): ConnectorPluginContext<T> {
  return {
    connectorId,
    appName: "Mnevie Brain",
    appVersion: "0.3.10",
    platform: "macos",
    platformInfo: getPlatformInfo(),
    config,
    paths: createDirectoryAppPaths(baseDir),
    secretStore: createInMemorySecretStore(),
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
  };
}

describe("Direct Email -> Local Brain E2E & ADR 008 Multi-User Isolation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-email-e2e-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it("delivers IMAP email + .ics invite through ConnectorRouter & outgoing-local-brain into VaultCaptureService & OpenBuffer (email_thread), while dropping 2FA", async () => {
    const storage = new InMemoryBrainStorageStub();
    const openBufferManager = new OpenBufferManager({ storage });
    const vaultCapture = new VaultCaptureService({
      storage,
      openBufferManager,
    });

    const messages: ImapFetchedMessage[] = [
      {
        uid: 1,
        rawSource: buildMimeWithIcs({
          id: "otp-drop-1",
          from: "auth@example.com",
          to: "alex@example.com",
          subject: "Your login verification code",
          body: "Your one-time verification code is 991122.",
        }),
      },
      {
        uid: 2,
        rawSource: buildMimeWithIcs({
          id: "school-ics-1",
          from: "Principal <principal@example.com>",
          to: "alex@example.com",
          subject: "Winter Concert Reminder",
          body: "Doors open at 6:00 PM.",
          ics: [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "BEGIN:VEVENT",
            "SUMMARY:Winter Concert",
            "DTSTART:20261215T180000Z",
            "LOCATION:School Auditorium",
            "END:VEVENT",
            "END:VCALENDAR",
          ].join("\r\n"),
        }),
      },
    ];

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
            return { uidValidity: "10", exists: 2, uidNext: 3 };
          },
          async searchUids() {
            return [1, 2];
          },
          async fetchRawMessages(uids) {
            return messages.filter((m) => uids.includes(m.uid));
          },
          async waitForNewMail() {
            return "timeout";
          },
          async close() {},
        };
      },
    };

    const emailCtx = makeTestCtx<EmailIncomingConfig>("email", makeTempDir(), {
      pollIntervalMs: 0,
      defaultDailyCap: 150,
    });
    const emailInstance = new EmailIncomingInstance(emailCtx, {
      imapAdapter: adapter,
      now: () => Date.parse("2026-12-10T14:05:00.000Z"),
      lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    const brainOutCtx = makeTestCtx("local-brain", makeTempDir(), {
      channel: "mnevie:brain:vault-capture:v1",
      shadowMode: false,
      shadowParityEnabled: false,
    });
    const brainOut = await localBrainOutgoingPlugin.create(brainOutCtx);
    (
      brainOut as unknown as {
        setCaptureTransport: (
          fn: (ch: string, req: VaultCaptureRequest) => Promise<VaultCaptureResponse>,
        ) => void;
      }
    ).setCaptureTransport(async (_channel, req) => {
      return await vaultCapture.handleCapture(req);
    });

    const router = new ConnectorRouter();
    router.registerIncoming("email", emailInstance);
    router.registerOutgoing("local-brain", brainOut);
    router.configureRoutes([{ incomingId: "email", outgoingId: "local-brain", enabled: true }]);

    await brainOut.start();
    await emailInstance.start();

    const connectRes = await emailInstance.invokeAction("email_connect_imap", {
      provider: "custom",
      email: "alex@example.com",
      password: "app-password-1",
      imapHost: "imap.example.com",
      imapPort: 993,
      backfillWindow: "24h",
    });
    expect(connectRes.ok).toBe(true);

    await emailInstance.invokeAction("email_sync_now");
    await new Promise((r) => setTimeout(r, 50));
    await brainOut.invokeAction("drain_now");

    const allEvidence = await storage.listEvidence();
    expect(allEvidence).toHaveLength(1);
    expect(allEvidence[0]!.payloadJson).toContain("Doors open at 6:00 PM.");
    expect(allEvidence[0]!.payloadJson).toContain("[Calendar Invite: Summary: Winter Concert");
    expect(allEvidence[0]!.payloadJson).not.toContain("991122");

    const openBuffers = await storage.listOpenBuffers();
    expect(openBuffers).toHaveLength(1);
    expect(openBuffers[0]!.conversationType).toBe("email_thread");

    await emailInstance.stop();
    await brainOut.stop();
  });

  it("isolates credentials, cursors, and mailboxes across ADR 008 household members", async () => {
    const makeMemberAdapter = (sender: string, subject: string): ImapClientAdapter => ({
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
            return [
              {
                uid: 1,
                rawSource: buildMimeWithIcs({
                  id: `msg-${sender}`,
                  from: sender,
                  to: "member@example.com",
                  subject,
                  body: `Private body for ${subject}`,
                }),
              },
            ];
          },
          async waitForNewMail() {
            return "timeout";
          },
          async close() {},
        };
      },
    });

    const ctxA = makeTestCtx<EmailIncomingConfig>("email", makeTempDir("member-a-"), {
      pollIntervalMs: 0,
    });
    const ctxB = makeTestCtx<EmailIncomingConfig>("email", makeTempDir("member-b-"), {
      pollIntervalMs: 0,
    });

    const instA = new EmailIncomingInstance(ctxA, {
      imapAdapter: makeMemberAdapter("alice-contact@example.com", "Alice Note"),
      lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    const instB = new EmailIncomingInstance(ctxB, {
      imapAdapter: makeMemberAdapter("bob-contact@example.com", "Bob Note"),
      lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    await instA.start();
    await instB.start();

    await instA.invokeAction("email_connect_imap", {
      provider: "gmail",
      email: "alice@example.com",
      password: "alice-secret-password",
    });
    await instB.invokeAction("email_connect_imap", {
      provider: "icloud",
      email: "bob@example.com",
      password: "bob-secret-password",
    });

    expect(instA.getPublicAccounts().map((a) => a.email)).toEqual(["alice@example.com"]);
    expect(instB.getPublicAccounts().map((a) => a.email)).toEqual(["bob@example.com"]);

    // Disconnecting Member A must leave Member B completely intact
    await instA.invokeAction("email_disconnect_account");
    expect(instA.getPublicAccounts()).toHaveLength(0);
    expect(instB.getPublicAccounts().map((a) => a.email)).toEqual(["bob@example.com"]);
    expect(await ctxB.secretStore.hasSecret("email:account-ids")).toBe(true);

    await instA.stop();
    await instB.stop();
  });
});
