import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type ParentPortLike } from "../brain-ipc-protocol.js";
import {
  createBrainWorkerController,
  loadDefaultMacOsContactsSyncAdapter,
} from "../brain-worker.js";
import { getPlatformKind } from "@mnevie/connector-kit/platform";
import { BrainWorkerHost } from "../brain-worker-host.js";
import {
  ContactsSyncManager,
  normalizeCloudContactsChangePayload,
  type ContactsChangeObservation,
  type ContactsSyncDeviceContact,
  type ContactsSyncNativeAdapter,
} from "../contacts-sync-manager.js";

describe("ContactsSyncManager & Cloud contacts_change normalization (MNE-678)", () => {
  it("normalizes Cloud manual_people_edit and outbound_contact_update_executed payloads into ContactsChangeObservation", () => {
    const manual = normalizeCloudContactsChangePayload({
      itemId: "item-1",
      occurredAt: "2026-12-09T10:00:00.000Z",
      payload: {
        changeType: "manual_people_edit",
        personId: "00000000-0000-4000-8000-000000000001",
        name: "Maya Lin",
        preferredEmail: "maya@example.invalid",
        birthday: "1988-11-20",
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
    });

    expect(manual).toEqual({
      kind: "contacts_change",
      itemId: "item-1",
      occurredAt: "2026-12-09T10:00:00.000Z",
      personId: "00000000-0000-4000-8000-000000000001",
      displayName: "Maya Lin",
      emails: ["maya@example.invalid"],
      phones: [],
      birthday: "1988-11-20",
    });

    const outbound = normalizeCloudContactsChangePayload({
      itemId: "item-2",
      occurredAt: "2026-12-09T10:05:00.000Z",
      payload: {
        changeType: "outbound_contact_update_executed",
        personId: "00000000-0000-4000-8000-000000000002",
        patches: [
          { field: "email", operation: "add", value: "nora@example.invalid" },
          { field: "phone", operation: "add", value: "+15551234567" },
          { field: "birthday", operation: "add", value: "--05-14" },
        ],
      },
    });
    expect(outbound).toEqual({
      kind: "contacts_change",
      itemId: "item-2",
      occurredAt: "2026-12-09T10:05:00.000Z",
      personId: "00000000-0000-4000-8000-000000000002",
      displayName: "nora@example.invalid",
      emails: ["nora@example.invalid"],
      phones: ["+15551234567"],
      birthday: "--05-14",
    });
  });

  it("executes approved apple_contacts proposals idempotently with executionKey and detects manual macOS edits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "mnevie-contacts-sync-"));
    const stateFilePath = path.join(tmpDir, "apple-contacts-sync-state.json");

    try {
      let currentContacts: ContactsSyncDeviceContact[] = [
        {
          externalContactId: "apple-cnt-1",
          providerVersion: "v1",
          displayName: "Nora Chen",
          nicknames: [],
          emails: [{ value: "nora@example.invalid", isPrimary: true }],
          phones: [{ value: "+15552223333", canonicalE164: "+15552223333", isPrimary: true }],
          birthday: null,
          addresses: [],
          deleted: false,
        },
      ];

      let patchApplyCalls = 0;
      const nativeAdapter: ContactsSyncNativeAdapter = {
        loadFullContacts: vi.fn<ContactsSyncNativeAdapter["loadFullContacts"]>(async () => ({
          status: "authorized",
          contacts: currentContacts,
        })),
        applyContactPatch: vi.fn<ContactsSyncNativeAdapter["applyContactPatch"]>(async (input) => {
          patchApplyCalls += 1;
          const bdayPatch = input.patchOperations.find((p) => p.field === "birthday");
          if (bdayPatch) {
            currentContacts = currentContacts.map((c) =>
              c.externalContactId === input.externalContactId
                ? { ...c, birthday: bdayPatch.value, providerVersion: "v2" }
                : c,
            );
          }
          return {
            status: "authorized",
            applied: true,
            conflict: false,
            deduplicated: false,
            currentVersion: "v2",
            errorCode: null,
          };
        }),
      };

      const nativeResultCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      let returnPendingProposal = true;
      const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith("/api/mobile/contacts/sync")) {
          return new Response(
            JSON.stringify({
              syncedAt: "2026-12-09T12:00:00.000Z",
              nextSyncCursor: "apple:mac-1:2026-12-09T12:00:00.000Z",
              matchedCount: 1,
              createdCount: 0,
              mergedMatchCandidateCount: 0,
              updatedPeople: [
                {
                  personId: "00000000-0000-4000-8000-000000000010",
                  externalContactId: "apple-cnt-1",
                },
              ],
              pendingOutboundProposals: returnPendingProposal
                ? [
                    {
                      id: "prop-apple-1",
                      personId: "00000000-0000-4000-8000-000000000010",
                      personName: "Nora Chen",
                      targetProvider: "apple_contacts",
                      externalContactId: "apple-cnt-1",
                      providerVersion: "v1",
                      executionKey: "contact_update:prop-apple-1:apple_contacts:abc",
                      status: "approved",
                      patchOperations: [
                        { field: "birthday", operation: "add", value: "1993-09-12" },
                      ],
                    },
                  ]
                : [],
              deletedExternalIds: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/native-result")) {
          nativeResultCalls.push({ url, body });
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });

      const observations: ContactsChangeObservation[] = [];
      const manager = new ContactsSyncManager({
        deviceId: "mac-1",
        cloudBaseUrl: "https://api.example.invalid",
        authToken: "synthetic-bearer-token",
        stateFilePath,
        pollIntervalMs: 0,
        nativeAdapter,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => Date.parse("2026-12-09T12:00:00.000Z"),
        onContactsChangeObservation: (obs) => {
          observations.push(obs);
        },
      });

      // 1st sync: executes approved birthday patch and reports executionKey
      const res1 = await manager.syncNow();
      expect(res1.ok).toBe(true);
      expect(res1.outboundExecutedCount).toBe(1);
      expect(res1.manualChangesEmittedCount).toBe(0);
      expect(patchApplyCalls).toBe(1);
      expect(nativeResultCalls).toHaveLength(1);
      expect(nativeResultCalls[0]?.body).toMatchObject({
        status: "executed",
        executionKey: "contact_update:prop-apple-1:apple_contacts:abc",
      });

      // 2nd sync (even if Cloud still returns the same proposal before ACK settled, and restart manager):
      // executionKey ledger deduplicates native write AND does NOT emit a false manual edit for our own patch!
      const restartedManager = new ContactsSyncManager({
        deviceId: "mac-1",
        cloudBaseUrl: "https://api.example.invalid",
        authToken: "synthetic-bearer-token",
        stateFilePath,
        pollIntervalMs: 0,
        nativeAdapter,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => Date.parse("2026-12-09T12:05:00.000Z"),
        onContactsChangeObservation: (obs) => {
          observations.push(obs);
        },
      });
      const res2 = await restartedManager.syncNow();
      expect(res2.ok).toBe(true);
      expect(res2.outboundExecutedCount).toBe(0);
      expect(res2.outboundDeduplicatedCount).toBe(1);
      expect(res2.manualChangesEmittedCount).toBe(0);
      expect(patchApplyCalls).toBe(1);

      // 3rd sync: user manually edits macOS Contact birthday & email -> emitted as memory-only contacts_change observation
      returnPendingProposal = false;
      currentContacts = [
        {
          ...currentContacts[0]!,
          providerVersion: "v3",
          emails: [
            { value: "nora@example.invalid", isPrimary: true },
            { value: "nora.personal@example.invalid", isPrimary: false },
          ],
          birthday: "1993-09-13",
        },
      ];
      const res3 = await restartedManager.syncNow();
      expect(res3.ok).toBe(true);
      expect(res3.manualChangesEmittedCount).toBe(1);
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({
        kind: "contacts_change",
        personId: "00000000-0000-4000-8000-000000000010",
        displayName: "Nora Chen",
        emails: ["nora@example.invalid", "nora.personal@example.invalid"],
        phones: ["+15552223333"],
        birthday: "1993-09-13",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed consecutive-dot or leading-dot emails in normalizeCloudContactsChangePayload", () => {
    const obs = normalizeCloudContactsChangePayload({
      itemId: "item-bad-email",
      occurredAt: "2026-12-09T10:10:00.000Z",
      payload: {
        changeType: "manual_people_edit",
        personId: "00000000-0000-4000-8000-000000000099",
        name: "Bad Email Check",
        preferredEmail: "bad..dot@example.invalid",
      },
    });
    expect(obs).toEqual({
      kind: "contacts_change",
      itemId: "item-bad-email",
      occurredAt: "2026-12-09T10:10:00.000Z",
      personId: "00000000-0000-4000-8000-000000000099",
      displayName: "Bad Email Check",
      emails: [],
      phones: [],
    });

    const patchObs = normalizeCloudContactsChangePayload({
      itemId: "item-bad-patch",
      occurredAt: "2026-12-09T10:11:00.000Z",
      payload: {
        changeType: "outbound_contact_update_executed",
        personId: "00000000-0000-4000-8000-000000000099",
        patches: [
          { field: "email", operation: "add", value: ".leading@example.invalid" },
          { field: "email", operation: "add", value: "valid.email@example.invalid" },
        ],
      },
    });
    expect(patchObs?.emails).toEqual(["valid.email@example.invalid"]);
  });

  it("starts ContactsSyncManager on configure_broker_session and wires default adapter in brain-worker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "mnevie-bw-contacts-"));
    const hostMsgs = new Set<(m: unknown) => void>();
    const workerMsgs = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
    let syncHits = 0;

    const workerPort: ParentPortLike = {
      postMessage(msg) {
        queueMicrotask(() => {
          for (const fn of hostMsgs) fn(msg);
        });
      },
      on(_ev, fn) {
        workerMsgs.add(fn);
      },
      off(_ev, fn) {
        workerMsgs.delete(fn);
      },
    };

    const nativeAdapter: ContactsSyncNativeAdapter = {
      loadFullContacts: vi.fn(async () => ({
        status: "authorized",
        contacts: [
          {
            externalContactId: "apple-bw-1",
            providerVersion: "v1",
            displayName: "Nora Worker",
            emails: [{ value: "nora.worker@example.invalid", isPrimary: true }],
            phones: [],
            addresses: [],
          },
        ],
      })),
      applyContactPatch: vi.fn(async () => ({
        status: "authorized",
        applied: true,
        conflict: false,
        currentVersion: "v1",
        errorCode: null,
      })),
    };

    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith("/api/mobile/contacts/sync")) {
        syncHits += 1;
        return new Response(
          JSON.stringify({
            syncedAt: "2026-12-09T12:10:00.000Z",
            nextSyncCursor: "apple:bw-dev:2026-12-09T12:10:00.000Z",
            matchedCount: 1,
            createdCount: 0,
            mergedMatchCandidateCount: 0,
            updatedPeople: [],
            pendingOutboundProposals: [],
            deletedExternalIds: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const controller = createBrainWorkerController(workerPort, {
      contactsSyncAdapter: nativeAdapter,
      contactsSyncPollIntervalMs: 15,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const host = new BrainWorkerHost({
      transport: {
        pid: 99999,
        postMessage(msg, ports) {
          const clonedPorts = ports ? [...ports] : undefined;
          queueMicrotask(() => {
            for (const fn of workerMsgs) fn({ data: msg, ports: clonedPorts });
          });
        },
        onMessage(fn) {
          hostMsgs.add(fn);
          return () => hostMsgs.delete(fn);
        },
        onExit() {
          return () => {};
        },
        kill() {
          controller.dispose();
          return true;
        },
      },
    });

    try {
      await host.init({
        deviceId: "bw-dev-1",
        vaultDir: tmpDir,
      });
      expect(syncHits).toBe(0);

      await host.configureBrokerSession({
        signedInUserId: "user-1",
        brokerBaseUrl: "https://api.example.invalid",
        authToken: "synthetic-bearer-token",
      });

      await vi.waitFor(
        () => {
          expect(syncHits).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2000 },
      );

      // Signing out stops periodic contacts sync cleanly
      await host.configureBrokerSession({ signedInUserId: null });
    } finally {
      controller.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loadDefaultMacOsContactsSyncAdapter passes executionLedgerPath to MacOsContactsAdapter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "mnevie-bw-ledger-"));
    try {
      const executionLedgerPath = path.join(tmpDir, "apple-contact-executions.json");
      const adapter = await loadDefaultMacOsContactsSyncAdapter({ executionLedgerPath });
      if (getPlatformKind() === "macos") {
        expect(adapter).toBeDefined();
        expect((adapter as unknown as { executionLedgerPath?: string }).executionLedgerPath).toBe(
          executionLedgerPath,
        );
      } else {
        expect(adapter).toBeUndefined();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
