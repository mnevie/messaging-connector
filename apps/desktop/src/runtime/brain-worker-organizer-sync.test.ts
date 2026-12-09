import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findForbiddenOrganizerProfileField,
  type OrganizerProfileStateOutput,
  type PendingInboxItemOutput,
} from "@mnevie/brain-ports";
import { MemoryGuardPipeline } from "@mnevie/brain-memory";
import { StubInferencePort } from "@mnevie/brain-ports/stubs";
import { SqliteBrainStorage } from "@mnevie/brain-storage-sqlite";
import {
  OrganizerProfileSyncManager,
  type OrganizerProfilePutApiResponse,
} from "./organizer-profile-sync.js";

function sealForPendingInbox(publicKeyPem: string, payload: Record<string, unknown>) {
  const dek = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
  const pt = Buffer.from(JSON.stringify(payload), "utf8");
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([ct, tag]);
  const wrappedDek = crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    dek,
  );
  return {
    encryptionAlgorithm: "rsa-oaep-sha256+aes-256-gcm",
    encryptedPayload: combined.toString("base64"),
    ephemeralPublicKey: null,
    wrappedDek: wrappedDek.toString("base64"),
    nonce: nonce.toString("base64"),
    payloadSha256: crypto.createHash("sha256").update(combined).digest("hex"),
  };
}

describe("OrganizerProfileSyncManager & Encrypted SQLite Vault Reconciliation (O1 / MNE-679)", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function openTempVault() {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-org-sync-"));
    tmpDirs.push(dir);
    return SqliteBrainStorage.open({
      dbPath: path.join(dir, "vault.sqlite"),
      encryptionKeyHexOrBuffer: Buffer.alloc(32, 0x3b),
    });
  }

  it("debounces bounded profile pushes, excludes forbidden analytics/raw quotes, and fences stale revisions", async () => {
    const storage = await openTempVault();
    try {
      const personAlice = crypto.randomUUID();
      const nowIso = "2026-12-09T12:00:00.000Z";

      await storage.preferences.upsert({
        id: "pref-focus",
        category: "scheduling",
        key: "morningFocus",
        value: "08:00-11:00",
        explicit: false,
        confidence: 0.9,
        evidenceIds: ["ev-1"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await storage.preferences.upsert({
        id: "pref-forbidden",
        category: "scheduling",
        key: "rawQuotes",
        value: "Never send raw quotes",
        explicit: false,
        confidence: 0.9,
        evidenceIds: ["ev-2"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await storage.people.upsert({
        id: personAlice,
        displayName: "Alice",
        emails: ["alice@example.com"],
        phones: [],
        relationshipLabel: "team \"lead\"\ninternal",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await storage.relationships.upsert({
        id: "rel-alice",
        personId: personAlice,
        relationType: "colleague",
        closenessScore: 0.94,
        evidenceIds: ["ev-3"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await storage.facts.upsert({
        id: "fact-diet",
        subjectId: personAlice,
        predicate: "dietary_preference",
        objectValue: "vegetarian",
        confidence: 0.92,
        evidenceIds: ["ev-4"],
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const putPayloads: Array<Record<string, unknown>> = [];
      let respondStaleOnce = false;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/mobile/brain/organizer-profile") && init?.method === "PUT") {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          putPayloads.push(parsed);
          if (respondStaleOnce) {
            respondStaleOnce = false;
            const staleRes: OrganizerProfilePutApiResponse = {
              accepted: false,
              currentRevision: 5,
              currentDerivedRevision: 5,
              rejectedReason: "stale_profile_revision",
              personResults: [{ personId: personAlice, accepted: false, currentRevision: 4 }],
            };
            return new Response(JSON.stringify(staleRes), { status: 200 });
          }
          const okRes: OrganizerProfilePutApiResponse = {
            accepted: true,
            currentRevision: 1,
            currentDerivedRevision: 1,
            personResults: [{ personId: personAlice, accepted: true, currentRevision: 1 }],
          };
          return new Response(JSON.stringify(okRes), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const sync = new OrganizerProfileSyncManager(
        {
          deviceId: "mac-1",
          apiBaseUrl: "http://localhost:3000",
          debounceMs: 30,
        },
        {
          storage,
          fetchImpl: mockFetch,
          getAuthToken: () => "tok-1",
          getWriterGeneration: () => 2,
        },
      );

      // Coalesce multiple rapid triggers into a single debounced PUT
      sync.schedulePush();
      sync.schedulePush();
      sync.schedulePush();
      await new Promise((r) => setTimeout(r, 80));

      expect(putPayloads).toHaveLength(1);
      expect(findForbiddenOrganizerProfileField(putPayloads[0])).toBeNull();
      const firstBody = putPayloads[0] as {
        derivedSnapshot: {
          profileRevision: number;
          schedulingPreferences: Record<string, string>;
        };
        personPreferences: Array<{
          personId: string;
          relationshipLabel: string | null;
          dietaryPreferences: string[];
          projectionRevision: number;
        }>;
      };
      expect(firstBody.derivedSnapshot.profileRevision).toBe(1);
      expect(firstBody.derivedSnapshot.schedulingPreferences).toEqual({
        morningFocus: "08:00-11:00",
      });
      expect(firstBody.personPreferences[0]?.personId).toBe(personAlice);
      expect(firstBody.personPreferences[0]?.relationshipLabel).toBe("team leadinternal");
      expect(firstBody.personPreferences[0]?.dietaryPreferences).toEqual(["vegetarian"]);

      // Now simulate stale revision rejection from Cloud (currentRevision=5, person=4)
      respondStaleOnce = true;
      const staleResult = await sync.flushPush();
      expect(staleResult?.accepted).toBe(false);

      // Local watermarks must advance cleanly to 5 / 4 so the next push sends 6 / 5!
      const wm = await storage.getOrganizerProfileWatermark();
      const pwm = await storage.listPersonPreferenceWatermarks();
      expect(wm?.lastPushedProfileRevision).toBe(5);
      expect(pwm.find((p) => p.personId === personAlice)?.lastPushedRevision).toBe(4);

      await sync.flushPush();
      const thirdBody = putPayloads[2] as typeof firstBody;
      expect(thirdBody.derivedSnapshot.profileRevision).toBe(6);
      expect(thirdBody.personPreferences[0]?.projectionRevision).toBe(5);

      sync.dispose();
    } finally {
      storage.close();
    }
  });

  it("reconciles offline Cloud forget/edit via sealed pending inbox + GET suppressedKeys into UserCorrectionPolicyChecker tombstones", async () => {
    const storage = await openTempVault();
    try {
      const nowIso = "2026-12-09T12:15:00.000Z";
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      await storage.preferences.upsert({
        id: "pref-fridays",
        category: "scheduling",
        key: "noFridays",
        value: "User prefers no meetings on Fridays",
        explicit: false,
        confidence: 0.9,
        evidenceIds: ["ev-10"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await storage.preferences.upsert({
        id: "pref-focus",
        category: "scheduling",
        key: "morningFocus",
        value: "08:00-10:00",
        explicit: false,
        confidence: 0.9,
        evidenceIds: ["ev-11"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const sealed = sealForPendingInbox(publicKey, {
        kind: "profile_correction",
        itemId: "corr-1",
        occurredAt: nowIso,
        reason: "incorrect",
        targetKind: "preference",
        category: "scheduling",
        preferenceKey: "morningFocus",
        preferenceValue: "10:00-12:00",
        claimText: "User prefers morningFocus 08:00-10:00",
      });

      const inboxItem: PendingInboxItemOutput = {
        itemId: "corr-1",
        organizerEventSeq: 1,
        kind: "profile_correction",
        sourceDomain: "Actions & Coordination",
        ...sealed,
        attachmentBlobRefs: [],
        occurredAt: nowIso,
        receivedAt: nowIso,
      };

      const cloudState: OrganizerProfileStateOutput = {
        explicitSettings: {
          timeZone: "America/Los_Angeles",
          notificationsEnabled: true,
          userOverrides: { morningFocus: "10:00-12:00" },
          settingsRevision: 3,
          updatedAt: nowIso,
        },
        derivedSnapshot: {
          profileRevision: 2,
          schedulingPreferences: {},
          suppressedPreferenceKeys: ["noFridays", "morningFocus"],
          updatedAt: nowIso,
        },
        personPreferences: [],
      };

      const sync = new OrganizerProfileSyncManager(
        {
          deviceId: "mac-1",
          apiBaseUrl: "http://localhost:3000",
          debounceMs: 50,
        },
        {
          storage,
          getAuthToken: () => "tok-1",
          getInboxPrivateKeyPem: () => privateKey,
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.endsWith("/api/mobile/brain/organizer-profile") && init?.method === "GET") {
              return new Response(JSON.stringify(cloudState), { status: 200 });
            }
            return new Response("Not Found", { status: 404 });
          },
        },
      );

      const consumed = await sync.consumePendingInboxItems([inboxItem]);
      expect(consumed.consumedCount).toBe(1);

      const reconciled = await sync.reconcileOnReconnect();
      expect(reconciled.appliedSuppressionCount).toBe(1); // "noFridays" wasn't in inboxItem

      // Verify tombstones persisted in encrypted SQLite Vault block re-extraction!
      const tombstones = await storage.tombstones.list();
      expect(tombstones.length).toBeGreaterThanOrEqual(2);

      const guard = new MemoryGuardPipeline({
        storage,
        inference: new StubInferencePort(),
      });
      const reextractAttempt = await guard.validateCandidate({
        claimText: "User prefers scheduling noFridays noFridays",
        sourceText: "User prefers no meetings on Fridays",
        evidenceIds: ["ev-new"],
      });
      expect(reextractAttempt.allowed).toBe(false);
      expect(reextractAttempt.stage).toBe("policy_tombstone");

      // And user-asserted replacement preference ("10:00-12:00") persisted!
      const prefsAfter = await storage.preferences.list();
      expect(prefsAfter.some((p) => p.key === "morningFocus" && p.value === "10:00-12:00")).toBe(
        true,
      );

      sync.dispose();
    } finally {
      storage.close();
    }
  });
});
