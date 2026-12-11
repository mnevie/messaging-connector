import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  MacOsContactsAdapter,
  normalizeContactPhone,
  type ContactsCommandRunner,
} from "../src/contacts/contacts-adapter.js";
import {
  TextingToIngestMapper,
  createLiveSyncWindow,
} from "../src/mapper/texting-to-ingest.js";
import {
  unixMsToCocoaNanoseconds,
  type ChatDbChatRow,
  type ChatDbMessageRow,
} from "../src/reader/chat-db-reader.js";

describe("MacOsContactsAdapter & handle-only fallback", () => {
  it("normalizes phone numbers to E.164 compatible with TextingToIngestMapper", () => {
    expect(normalizeContactPhone("(555) 234-5678")).toBe("+15552345678");
    expect(normalizeContactPhone("1-555-234-5678")).toBe("+15552345678");
    expect(normalizeContactPhone("tel:+1 555 234 5679")).toBe("+15552345679");
    expect(normalizeContactPhone("0015552345680")).toBe("+15552345680");
    expect(normalizeContactPhone("+1 000 555 0958")).toBe("+10005550958");
    expect(normalizeContactPhone("123")).toBeNull();
    expect(normalizeContactPhone("not-a-number")).toBeNull();
  });

  it("loads and normalizes contacts when authorized and enriches TextingToIngestMapper", async () => {
    const runner = vi.fn<ContactsCommandRunner>(async (_bin, args) => {
      if (args[0] === "--status") {
        return { stdout: JSON.stringify({ status: "authorized" }), stderr: "" };
      }
      if (args[0] === "--fetch") {
        return {
          stdout: JSON.stringify({
            status: "authorized",
            contacts: [
              {
                externalId: "cnt-1",
                displayName: "Alex Rivera",
                phones: ["(555) 234-5678"],
                emails: ["Alex.Rivera@example.com"],
              },
              {
                externalId: "cnt-2",
                displayName: "Sam Chen",
                phones: ["+1 555 987 6543"],
                emails: [],
              },
            ],
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected flag: ${args.join(",")}`);
    });

    const adapter = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: runner,
    });

    const loaded = await adapter.loadContacts();
    expect(loaded.status).toBe("authorized");
    expect(loaded.contacts).toHaveLength(2);
    expect(loaded.contacts[0]).toEqual({
      externalId: "cnt-1",
      displayName: "Alex Rivera",
      phones: ["+15552345678"],
      emails: ["alex.rivera@example.com"],
    });

    const now = new Date("2026-12-01T12:00:00.000Z");
    const mapper = new TextingToIngestMapper({
      now: () => now.getTime(),
      syncWindow: createLiveSyncWindow(new Date("2026-12-01T10:00:00.000Z")),
    });
    mapper.setAddressBookContacts(loaded.contacts);

    const idEvents = mapper.mapAddressBookContacts(loaded.contacts);
    expect(idEvents).toHaveLength(2);
    expect(idEvents[0]?.source).toBe("address_book");
    expect(idEvents[0]?.subject.displayName).toBe("Alex Rivera");

    const groupChat: ChatDbChatRow = {
      rowId: 10,
      guid: "iMessage;+;chat_unnamed_1",
      chatIdentifier: "chat_unnamed_1",
      serviceName: "iMessage",
      displayName: null,
      style: 43,
      groupId: "grp1",
      lastAddressedHandle: "+15550000001",
      accountLogin: "p:+15550000001",
    };
    const convEvent = mapper.mapConversation({
      chat: groupChat,
      participants: [
        { rowId: 1, id: "+15552345678", service: "iMessage", uncanonicalizedId: null, country: "us" },
        { rowId: 2, id: "+15559876543", service: "iMessage", uncanonicalizedId: null, country: "us" },
      ],
      participantsComplete: true,
    });
    expect(convEvent.conversation.title).toBe("Alex Rivera, Sam Chen");
  });

  it.each(["denied", "restricted", "not_determined"] as const)(
    "operates in handle-only mode without invoking --fetch when permission is %s",
    async (status) => {
      const runner = vi.fn<ContactsCommandRunner>(async (_bin, args) => {
        if (args[0] === "--status" || args[0] === "--request") {
          return { stdout: JSON.stringify({ status }), stderr: "" };
        }
        throw new Error(`--fetch must not be called when ${status}`);
      });

      const adapter = new MacOsContactsAdapter({
        helperPath: "mock://contacts-helper",
        platformKind: "macos",
        runHelper: runner,
      });

      expect(await adapter.getAuthorizationStatus()).toBe(status);
      const loaded = await adapter.loadContacts();
      expect(loaded).toEqual({ status, contacts: [] });
      expect(runner).toHaveBeenCalledTimes(2);
      expect(runner.mock.calls.every((call) => call[1][0] === "--status")).toBe(true);

      const mapper = new TextingToIngestMapper({
        now: () => Date.parse("2026-12-01T12:00:00.000Z"),
        syncWindow: createLiveSyncWindow(new Date("2026-12-01T10:00:00.000Z")),
      });
      mapper.setAddressBookContacts(loaded.contacts);
      expect(mapper.mapAddressBookContacts(loaded.contacts)).toEqual([]);

      const row: ChatDbMessageRow = {
        rowId: 1,
        guid: "msg-handle-only-1",
        text: "Hello without contacts",
        decodedAttributedBody: null,
        resolvedText: "Hello without contacts",
        handleId: 1,
        service: "iMessage",
        dateCocoa: unixMsToCocoaNanoseconds(Date.parse("2026-12-01T12:00:00.000Z")),
        occurredAtIso: "2026-12-01T12:00:00.000Z",
        dateEditedCocoa: 0,
        editedAtIso: null,
        dateRetractedCocoa: 0,
        retractedAtIso: null,
        isFromMe: false,
        associatedMessageGuid: null,
        associatedMessageType: 0,
        associatedMessageEmoji: null,
        threadOriginatorGuid: null,
        replyToGuid: null,
        dateReadCocoa: 0,
        dateDeliveredCocoa: 0,
        cacheHasAttachments: false,
        itemType: 0,
        groupActionType: 0,
        destinationCallerId: null,
        account: null,
        chatRowId: 1,
        chatGuid: "iMessage;-;+15552345678",
        chatIdentifier: "+15552345678",
        chatServiceName: "iMessage",
        chatDisplayName: null,
        chatStyle: 45,
        chatGroupId: null,
        chatLastAddressedHandle: "+15550000001",
        chatAccountLogin: "p:+15550000001",
        handleIdentifier: "+15552345678",
        handleService: "iMessage",
        handleUncanonicalizedId: null,
        handleCountry: "us",
        attachments: [],
      };
      const events = mapper.mapMessageRow(row);
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("message.created");
      if (events[0]?.kind === "message.created") {
        expect(events[0].sender.displayName).toBeUndefined();
        expect(events[0].sender.identifiers[0]).toEqual({
          type: "phone_e164",
          value: "+15552345678",
        });
      }
    },
  );

  it("falls back cleanly to unavailable on non-macOS, missing binary, timeout, and malformed JSON", async () => {
    const nonMac = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "windows",
      runHelper: vi.fn(),
    });
    expect(await nonMac.getAuthorizationStatus()).toBe("unavailable");
    expect(nonMac.getLastErrorDetail()).toBe("platform_unsupported");
    expect(await nonMac.loadContacts()).toEqual({ status: "unavailable", contacts: [] });

    const missingBin = new MacOsContactsAdapter({
      helperPath: "/nonexistent/path/mnevie-contacts-helper",
      platformKind: "macos",
    });
    expect(await missingBin.getAuthorizationStatus()).toBe("unavailable");
    expect(missingBin.getLastErrorDetail()).toBe("helper_missing");
    expect(await missingBin.loadContacts()).toEqual({ status: "unavailable", contacts: [] });

    const timedOut = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: async () => {
        throw new Error("Command timed out");
      },
    });
    expect(await timedOut.requestAccess()).toBe("unavailable");
    expect(timedOut.getLastErrorDetail()).toBe("helper_timeout");
    expect(await timedOut.loadContacts()).toEqual({ status: "unavailable", contacts: [] });

    let shouldCrash = true;
    const crashedThenRecovered = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: async (_bin, args) => {
        if (shouldCrash) {
          throw Object.assign(new Error("Helper aborted"), { signal: "SIGABRT" });
        }
        if (args[0] === "--status") {
          return { stdout: JSON.stringify({ status: "authorized" }), stderr: "" };
        }
        return { stdout: JSON.stringify({ status: "authorized", contacts: [] }), stderr: "" };
      },
    });
    expect(await crashedThenRecovered.requestAccess()).toBe("unavailable");
    expect(crashedThenRecovered.getLastErrorDetail()).toBe("helper_crashed");
    shouldCrash = false;
    expect(await crashedThenRecovered.getAuthorizationStatus()).toBe("authorized");
    expect(crashedThenRecovered.getLastErrorDetail()).toBeNull();

    const malformedJson = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: async () => ({ stdout: "{not-valid-json", stderr: "" }),
    });
    expect(await malformedJson.getAuthorizationStatus()).toBe("unavailable");
    expect(malformedJson.getLastErrorDetail()).toBe("helper_invalid_json");

    const invalidSchema = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: async () => ({
        stdout: JSON.stringify({ status: "authorized", unexpectedField: true }),
        stderr: "",
      }),
    });
    expect(await invalidSchema.loadContacts()).toEqual({ status: "unavailable", contacts: [] });
    expect(invalidSchema.getLastErrorDetail()).toBe("helper_invalid_json");
  });

  it("loadFullContacts retains contacts without phones or emails and preserves birthday/org/addresses", async () => {
    const runner = vi.fn<ContactsCommandRunner>(async (_bin, args) => {
      if (args[0] === "--status") {
        return { stdout: JSON.stringify({ status: "authorized" }), stderr: "" };
      }
      if (args[0] === "--fetch-full") {
        return {
          stdout: JSON.stringify({
            status: "authorized",
            fullContacts: [
              {
                externalContactId: "cnt-bday-only",
                providerVersion: "v1-hash",
                displayName: "Aunt Clara",
                givenName: "Clara",
                familyName: "Vance",
                nicknames: ["Clary"],
                emails: [],
                phones: [],
                birthday: "--08-03",
                organization: { name: "Studio C", title: "Architect" },
                addresses: [{ street: "10 Pine St", city: "Portland", region: "OR", postalCode: "97201", country: "US", type: "home" }],
              },
              {
                externalContactId: "cnt-with-handles",
                providerVersion: "v2-hash",
                displayName: "Alex Rivera",
                givenName: "Alex",
                familyName: "Rivera",
                nicknames: [],
                emails: [{ value: "Alex@Example.Invalid", type: "work", isPrimary: true }],
                phones: [{ value: "(555) 234-5678", type: "mobile", isPrimary: true }],
                birthday: "1990-05-14",
                organization: null,
                addresses: [],
              },
            ],
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected flag: ${args.join(",")}`);
    });

    const adapter = new MacOsContactsAdapter({
      helperPath: "mock://contacts-helper",
      platformKind: "macos",
      runHelper: runner,
    });

    const full = await adapter.loadFullContacts();
    expect(full.status).toBe("authorized");
    expect(full.contacts).toHaveLength(2);
    expect(full.contacts[0]).toEqual({
      externalContactId: "cnt-bday-only",
      providerVersion: "v1-hash",
      displayName: "Aunt Clara",
      givenName: "Clara",
      familyName: "Vance",
      nicknames: ["Clary"],
      emails: [],
      phones: [],
      birthday: "--08-03",
      organization: { name: "Studio C", title: "Architect" },
      addresses: [{ street: "10 Pine St", city: "Portland", region: "OR", postalCode: "97201", country: "US", type: "home" }],
    });
    expect(full.contacts[1]?.emails[0]?.value).toBe("alex@example.invalid");
    expect(full.contacts[1]?.phones[0]?.canonicalE164).toBe("+15552345678");
  });

  it("applyContactPatch sends JSON stdin for birthday/email patches, detects version conflict, and deduplicates executionKey", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const tmpDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-contacts-ledger-"));
    const ledgerPath = path.join(tmpDir, "apple-contact-executions.json");

    try {
      let applyCalls = 0;
      const runner = vi.fn<ContactsCommandRunner>(async (_bin, args, _timeout, stdinJson) => {
        if (args[0] === "--apply-patch") {
          applyCalls += 1;
          const payload = JSON.parse(stdinJson ?? "{}") as {
            externalContactId: string;
            expectedVersion?: string;
            patchOperations: Array<{ field: string; value: string }>;
          };
          if (payload.expectedVersion === "stale-ver") {
            return {
              stdout: JSON.stringify({
                status: "authorized",
                applied: false,
                conflict: true,
                currentVersion: "newer-ver",
                errorCode: "version_conflict",
              }),
              stderr: "",
            };
          }
          expect(payload.patchOperations[0]).toEqual({
            field: "birthday",
            operation: "add",
            value: "1991-08-20",
          });
          return {
            stdout: JSON.stringify({
              status: "authorized",
              applied: true,
              conflict: false,
              currentVersion: "v2",
              errorCode: null,
            }),
            stderr: "",
          };
        }
        throw new Error(`Unexpected flag: ${args.join(",")}`);
      });

      const adapter = new MacOsContactsAdapter({
        helperPath: "mock://contacts-helper",
        platformKind: "macos",
        runHelper: runner,
        executionLedgerPath: ledgerPath,
      });

      const conflictRes = await adapter.applyContactPatch({
        externalContactId: "cnt-1",
        executionKey: "exec-conflict-1",
        expectedVersion: "stale-ver",
        patchOperations: [{ field: "birthday", operation: "add", value: "1991-08-20" }],
      });
      expect(conflictRes.applied).toBe(false);
      expect(conflictRes.conflict).toBe(true);
      expect(conflictRes.currentVersion).toBe("newer-ver");

      const okRes = await adapter.applyContactPatch({
        externalContactId: "cnt-1",
        executionKey: "exec-ok-1",
        expectedVersion: "v1",
        patchOperations: [{ field: "birthday", operation: "add", value: "1991-08-20" }],
      });
      expect(okRes.applied).toBe(true);
      expect(okRes.deduplicated).toBe(false);
      expect(okRes.currentVersion).toBe("v2");
      expect(applyCalls).toBe(2);

      // Re-instantiating adapter from same ledgerPath deduplicates without calling helper again
      const restartedAdapter = new MacOsContactsAdapter({
        helperPath: "mock://contacts-helper",
        platformKind: "macos",
        runHelper: runner,
        executionLedgerPath: ledgerPath,
      });
      const replayRes = await restartedAdapter.applyContactPatch({
        externalContactId: "cnt-1",
        executionKey: "exec-ok-1",
        expectedVersion: "v1",
        patchOperations: [{ field: "birthday", operation: "add", value: "1991-08-20" }],
      });
      expect(replayRes.applied).toBe(true);
      expect(replayRes.deduplicated).toBe(true);
      expect(replayRes.currentVersion).toBe("v2");
      expect(applyCalls).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
