import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import { afterEach, describe, expect, it } from "vitest";
import { syncEmailAccountOnce } from "../src/sync/folder-sync-worker.js";
import type { ImapClientAdapter, ImapFetchedMessage } from "../src/sync/imap-client-adapter.js";
import { EmailSyncStateStore } from "../src/sync/state-store.js";
import type { EmailAccountConfig } from "../src/types.js";

function mimeMsg(id: string, from: string, subject: string, body: string, date = "Wed, 10 Dec 2026 12:00:00 +0000"): Buffer {
  return Buffer.from(
    [
      `From: ${from}`,
      `To: alex@example.com`,
      `Subject: ${subject}`,
      `Date: ${date}`,
      `Message-ID: <${id}@example.com>`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
    ].join("\r\n"),
    "utf8",
  );
}

describe("@mnevie/incoming-email FolderSyncWorker & D23 local spool (pure)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const d = fs.mkdtempSync(path.join(tmpdir(), "mnevie-email-sync-"));
    dirs.push(d);
    return d;
  }

  it("syncs selected folders, drops 2FA/newsletters, deduplicates across UIDVALIDITY reset, and enforces D23 daily cap spool", async () => {
    const stateStore = new EmailSyncStateStore(makeTempDir());
    const account: EmailAccountConfig = {
      accountId: "acct-1",
      provider: "gmail",
      authKind: "app_password",
      email: "alex@example.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      secure: true,
      allowLoopbackBridge: false,
      syncMode: "selected_folders",
      selectedFolders: ["Mnevie"],
      excludedSenders: [],
      backfillWindow: "24h",
      attachmentsEnabled: true,
      dropSecurityMail: true,
      dropNewsletters: true,
      dailyCap: 1,
      paused: false,
      status: "connected",
      createdAtIso: "2026-12-10T00:00:00.000Z",
    };

    let uidValidity = "100";
    const messages: ImapFetchedMessage[] = [
      {
        uid: 1,
        rawSource: mimeMsg("otp-1", "auth@example.com", "Your 2FA code", "Your verification code is 123456."),
      },
      {
        uid: 2,
        rawSource: mimeMsg("real-1", "school@example.com", "Field trip Friday", "Permission slip due Thursday."),
      },
      {
        uid: 3,
        rawSource: mimeMsg("real-2", "coach@example.com", "Soccer practice", "Practice moved to 5pm."),
      },
    ];

    const adapter: ImapClientAdapter = {
      async verifyAndListFolders() {
        return [];
      },
      async connect() {
        return {
          async listFolders() {
            return [
              { path: "INBOX", name: "Inbox", specialUse: "\\Inbox" },
              { path: "Mnevie", name: "Mnevie" },
              { path: "Spam", name: "Spam", specialUse: "\\Junk" },
            ];
          },
          async openFolder() {
            return { uidValidity, exists: messages.length, uidNext: 4 };
          },
          async searchUids() {
            return messages.map((m) => m.uid);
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

    const emitted: NormalizedIncomingEvent[] = [];
    const res1 = await syncEmailAccountOnce({
      account,
      auth: { kind: "app_password", user: "alex@example.com", pass: "secret" },
      adapter,
      stateStore,
      emitEvents: async (evts) => {
        emitted.push(...evts);
      },
      now: () => Date.parse("2026-12-10T12:05:00.000Z"),
    });

    expect(res1).toEqual({
      processedCount: 1, // real-1
      deferredCount: 1,  // real-2 deferred due to dailyCap: 1
      skippedCount: 1,   // otp-1 dropped by T10
      errorCount: 0,
    });
    expect(emitted).toHaveLength(1);
    if (emitted[0]!.event.kind !== "message.created") throw new Error("expected message.created");
    expect(emitted[0]!.event.conversation.title).toBe("Field trip Friday");
    expect(stateStore.listDeferredForAccount("acct-1")).toHaveLength(1);

    // While UIDVALIDITY is unchanged, Message-ID dedup prevents re-emitting real-1,
    // and raising dailyCap allows draining deferred real-2 chronologically by re-fetching UID 3!
    // (Also verify zero plaintext email bodies are stored on disk in email-sync-state.json.)
    expect(JSON.stringify(stateStore.listDeferredForAccount("acct-1"))).not.toContain("Soccer practice");
    account.dailyCap = 5;
    const res2 = await syncEmailAccountOnce({
      account,
      auth: { kind: "app_password", user: "alex@example.com", pass: "secret" },
      adapter,
      stateStore,
      emitEvents: async (evts) => {
        emitted.push(...evts);
      },
      now: () => Date.parse("2026-12-10T12:10:00.000Z"),
    });

    expect(res2.processedCount).toBe(1); // drained real-2
    expect(emitted).toHaveLength(2);
    if (emitted[1]!.event.kind !== "message.created") throw new Error("expected message.created");
    expect(emitted[1]!.event.conversation.title).toBe("Soccer practice");
    expect(stateStore.listDeferredForAccount("acct-1")).toHaveLength(0);

    // UIDVALIDITY reset does not duplicate already-seen Message-IDs
    uidValidity = "200";
    const res3 = await syncEmailAccountOnce({
      account,
      auth: { kind: "app_password", user: "alex@example.com", pass: "secret" },
      adapter,
      stateStore,
      emitEvents: async (evts) => {
        emitted.push(...evts);
      },
      now: () => Date.parse("2026-12-10T12:15:00.000Z"),
    });
    expect(res3.processedCount).toBe(0);
    expect(emitted).toHaveLength(2);
  });
});
