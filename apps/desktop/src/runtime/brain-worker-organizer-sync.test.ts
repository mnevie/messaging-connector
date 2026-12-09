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
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import type { ParentPortLike, WorkerProcessTransport } from "./brain-ipc-protocol.js";
import type { BrokerStreamConnector } from "./brain-connection-manager.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import { createBrainWorkerController } from "./brain-worker.js";
import {
  OrganizerProfileSyncManager,
  decryptSealedPendingInboxPayload,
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
    encryptionAlgorithm: "rsa-oaep-256-aes-256-gcm",
    encryptedPayload: combined.toString("base64"),
    ephemeralPublicKey: null,
    wrappedDek: wrappedDek.toString("base64"),
    nonce: nonce.toString("base64"),
    payloadSha256: crypto.createHash("sha256").update(combined).digest("hex"),
  };
}

function sealWithCloudEcdhAlgorithm(params: {
  keyType: "x25519" | "ec";
  publicKeyPem: string;
  payload: Record<string, unknown>;
  omitTopLevelEpk?: boolean;
}) {
  const pubKey = crypto.createPublicKey(params.publicKeyPem);
  const dek = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
  const pt = Buffer.from(JSON.stringify(params.payload), "utf8");
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([ct, tag]);

  const eph =
    params.keyType === "x25519"
      ? crypto.generateKeyPairSync("x25519")
      : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const shared = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: pubKey,
  });
  const kek = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      shared,
      Buffer.alloc(0),
      Buffer.from("mnevie:pending-inbox:payload:v1", "utf8"),
      32,
    ),
  );
  const wrapNonce = crypto.randomBytes(12);
  const wrapCipher = crypto.createCipheriv("aes-256-gcm", kek, wrapNonce);
  const wrapped = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
  const wrapTag = wrapCipher.getAuthTag();
  const ephPem = eph.publicKey.export({ type: "spki", format: "pem" }).toString();
  const wrappedDek = Buffer.from(
    JSON.stringify({
      epk: ephPem,
      iv: wrapNonce.toString("base64"),
      ct: Buffer.concat([wrapped, wrapTag]).toString("base64"),
    }),
    "utf8",
  ).toString("base64");

  return {
    encryptionAlgorithm:
      params.keyType === "x25519"
        ? "x25519-hkdf-sha256-aes-256-gcm"
        : "ecdh-p256-hkdf-sha256-aes-256-gcm",
    ciphertextB64: combined.toString("base64"),
    ephemeralPublicKey: params.omitTopLevelEpk ? null : ephPem,
    wrappedDek,
    nonce: nonce.toString("base64"),
    payloadSha256: crypto.createHash("sha256").update(combined).digest("hex"),
  };
}

function createInMemoryWorkerTransportPair() {
  const hostListeners = new Set<(message: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let closed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of hostListeners) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (closed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (closed) return;
        for (const l of workerListeners) l({ data: message, ports });
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      if (!closed) {
        closed = true;
        for (const l of exitListeners) l(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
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

  it("preserves userOverrides across flushPush & consumeProfileCorrectionPayload and drains + ACKs sealed inbox batches", async () => {
    const storage = await openTempVault();
    try {
      const nowIso = "2026-12-09T12:20:00.000Z";
      const personAlice = crypto.randomUUID();
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      await storage.facts.upsert({
        id: "fact-alice-diet",
        subjectId: personAlice,
        predicate: "dietary_preference",
        objectValue: "vegetarian",
        confidence: 0.9,
        evidenceIds: ["ev-1"],
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await storage.upsertOrganizerProfileWatermark({
        lastPushedProfileRevision: 1,
        lastKnownSettingsRevision: 2,
        suppressedKeys: [],
        userOverrides: { morningFocus: "10:00-12:00" },
        updatedAt: nowIso,
      });

      const sealedPersonForget = sealForPendingInbox(publicKey, {
        kind: "profile_correction",
        itemId: "corr-person-1",
        occurredAt: nowIso,
        reason: "forgotten",
        targetKind: "preference",
        subjectId: personAlice,
        preferenceKey: "vegetarian",
      });

      const ackedSeqs: number[] = [];
      const ackPayloads: Array<Record<string, unknown>> = [];

      const sync = new OrganizerProfileSyncManager(
        {
          deviceId: "mac-1",
          apiBaseUrl: "http://localhost:3000",
          debounceMs: 50,
        },
        {
          storage,
          getAuthToken: () => "tok-1",
          getWriterGeneration: () => 2,
          getVaultId: () => "vault-1",
          getInboxPrivateKeyPem: () => privateKey,
          onInboxSeqAcked: (seq) => ackedSeqs.push(seq),
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.includes("/api/mobile/brain/inbox?afterSeq=") && init?.method === "GET") {
              return new Response(
                JSON.stringify({
                  items: [
                    {
                      itemId: crypto.randomUUID(),
                      organizerEventSeq: 4,
                      kind: "profile_correction",
                      sourceDomain: "Actions & Coordination",
                      encryptionAlgorithm: sealedPersonForget.encryptionAlgorithm,
                      ciphertextB64: sealedPersonForget.encryptedPayload,
                      ephemeralPublicKey: sealedPersonForget.ephemeralPublicKey,
                      wrappedDek: sealedPersonForget.wrappedDek,
                      nonce: sealedPersonForget.nonce,
                      payloadSha256: sealedPersonForget.payloadSha256,
                      recipientKeyFingerprint: "fp-test-1",
                      attachments: [],
                      occurredAt: nowIso,
                      receivedAt: nowIso,
                      deliveredAt: nowIso,
                      firstAckedAt: null,
                      retainUntil: null,
                    },
                  ],
                  afterSeq: 0,
                  latestSeq: 4,
                  highestAckedSeq: 0,
                  backupWatermarkSeq: 0,
                  hasMore: false,
                  nextAfterSeq: null,
                }),
                { status: 200 },
              );
            }
            if (url.endsWith("/api/mobile/brain/inbox/ack") && init?.method === "POST") {
              ackPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
              return new Response(
                JSON.stringify({
                  acknowledgedItemIds: ["corr-person-1"],
                  rejectedStaleGeneration: false,
                  currentWriterGeneration: 2,
                  highestAckedSeq: 4,
                }),
                { status: 200 },
              );
            }
            if (url.endsWith("/api/mobile/brain/organizer-profile") && init?.method === "PUT") {
              return new Response(
                JSON.stringify({
                  accepted: true,
                  currentRevision: 2,
                  currentDerivedRevision: 2,
                  personResults: [],
                }),
                { status: 200 },
              );
            }
            return new Response("Not Found", { status: 404 });
          },
        },
      );

      const drained = await sync.drainPendingInbox({ afterSeq: 0 });
      expect(drained).toEqual({
        fetchedCount: 1,
        consumedCount: 1,
        highestSeq: 4,
        acked: true,
      });
      expect(ackedSeqs).toEqual([4]);
      expect(ackPayloads[0]?.upToSeq).toBe(4);
      expect(await storage.facts.get("fact-alice-diet")).toBeNull();

      // Prior userOverrides must survive both drainPendingInbox AND flushPush!
      await sync.flushPush();
      const wm = await storage.getOrganizerProfileWatermark();
      expect(wm?.userOverrides).toEqual({ morningFocus: "10:00-12:00" });
      expect(wm?.suppressedKeys).toContain(`${personAlice}:vegetarian`);

      sync.dispose();
    } finally {
      storage.close();
    }
  });

  it("wires live BrainWorker with useSqliteVault=true, configure_broker_session, and SSE pending_inbox_available into persistent vault.sqlite", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-worker-o1-"));
    tmpDirs.push(dir);
    const dek = Buffer.alloc(32, 0x5c);
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const secretStore = createInMemorySecretStore();
    await secretStore.setSecret("vault_dek_v1", dek.toString("hex"));
    await secretStore.setSecret(
      "vault_inbox_keys_v1",
      JSON.stringify({ publicKeyPem: publicKey, privateKeyPem: privateKey }),
    );

    const nowIso = "2026-12-09T12:30:00.000Z";
    const personBob = crypto.randomUUID();
    const sealed = sealForPendingInbox(publicKey, {
      kind: "profile_correction",
      itemId: "corr-live-1",
      occurredAt: nowIso,
      reason: "incorrect",
      targetKind: "preference",
      category: "scheduling",
      preferenceKey: "lateCalls",
      preferenceValue: "before_17_00",
      claimText: "User prefers scheduling lateCalls after 19:00",
    });

    let emitSseEvent: ((evt: { event: string; data: unknown }) => void) | undefined;
    const requestedUrls: string[] = [];
    const ackBodies: Array<Record<string, unknown>> = [];

    const streamConnector: BrokerStreamConnector = async ({ onEvent }) => {
      emitSseEvent = onEvent;
      onEvent({ event: "connected", data: { sessionId: "sess-1" } });
      return { close: () => {} };
    };
    const triggerSseEvent = (evt: { event: string; data: unknown }) => {
      emitSseEvent?.(evt);
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/brain/handshake")) {
        return new Response(
          JSON.stringify({ ok: true, upgradeRequired: false, minSupportedBrainVersion: "0.1.0" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/brain/lease/acquire")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease-1",
            brainDeviceId: "mac-live-1",
            writerGeneration: 2,
            acquiredAt: nowIso,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            status: "active",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/sessions/register")) {
        return new Response(JSON.stringify({ sessionId: "sess-1" }), { status: 200 });
      }
      if (url.includes("/api/mobile/brain/inbox?afterSeq=")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                itemId: "11111111-1111-4111-8111-111111111199",
                organizerEventSeq: 2,
                kind: "profile_correction",
                sourceDomain: "Actions & Coordination",
                encryptionAlgorithm: sealed.encryptionAlgorithm,
                ciphertextB64: sealed.encryptedPayload,
                ephemeralPublicKey: sealed.ephemeralPublicKey,
                wrappedDek: sealed.wrappedDek,
                nonce: sealed.nonce,
                payloadSha256: sealed.payloadSha256,
                recipientKeyFingerprint: "fp-live-1",
                attachments: [],
                occurredAt: nowIso,
                receivedAt: nowIso,
                deliveredAt: nowIso,
                firstAckedAt: null,
                retainUntil: null,
              },
            ],
            afterSeq: 0,
            latestSeq: 2,
            highestAckedSeq: 0,
            backupWatermarkSeq: 0,
            hasMore: false,
            nextAfterSeq: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/mobile/brain/inbox/ack")) {
        ackBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            acknowledgedCount: 1,
            acknowledgedItemIds: ["11111111-1111-4111-8111-111111111199"],
            rejectedStaleGeneration: false,
            currentWriterGeneration: 2,
            highestAckedSeq: 2,
            firstAckedAt: nowIso,
            retainUntil: nowIso,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/mobile/brain/organizer-profile") && init?.method === "GET") {
        const state: OrganizerProfileStateOutput = {
          explicitSettings: {
            timeZone: "America/Chicago",
            notificationsEnabled: true,
            userOverrides: { lateCalls: "before_17_00" },
            settingsRevision: 4,
            updatedAt: nowIso,
          },
          derivedSnapshot: {
            profileRevision: 3,
            schedulingPreferences: {},
            suppressedPreferenceKeys: ["noFridays", "lateCalls"],
            updatedAt: nowIso,
          },
          personPreferences: [
            {
              personId: personBob,
              relationshipLabel: "partner",
              dietaryPreferences: [],
              schedulingPreferences: [],
              logisticsPreferences: [],
              suppressedKeys: ["nut_free"],
              projectionRevision: 2,
              updatedAt: nowIso,
            },
          ],
        };
        return new Response(JSON.stringify(state), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const { hostTransport, workerPort } = createInMemoryWorkerTransportPair();
    const controller = createBrainWorkerController(workerPort, {
      secretStore,
      fetchImpl,
      streamConnector,
    });
    const host = new BrainWorkerHost({
      transport: hostTransport,
      secretStore,
    });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-live-1",
        vaultDir: dir,
        vaultId: "vault-live-1",
        useSqliteVault: true,
      });

      await host.configureBrokerSession({
        signedInUserId: "user-1",
        brokerBaseUrl: "http://broker.local",
        dashboardBaseUrl: "http://cloud.local",
        authToken: "tok-live",
        connect: true,
      });

      // Wait for initial connect drain+reconcile, then also emit pending_inbox_available SSE wakeup
      await new Promise((r) => setTimeout(r, 120));
      triggerSseEvent({ event: "pending_inbox_available", data: { latestSeq: 2 } });
      await new Promise((r) => setTimeout(r, 120));

      expect(requestedUrls.some((u) => u.includes("GET http://cloud.local/api/mobile/brain/inbox"))).toBe(true);
      expect(requestedUrls.some((u) => u.includes("POST http://cloud.local/api/mobile/brain/inbox/ack"))).toBe(true);
      expect(requestedUrls.some((u) => u.includes("GET http://cloud.local/api/mobile/brain/organizer-profile"))).toBe(true);
      // Verify Bug 2 fix: live writerGeneration=2 from /v1/brain/lease/acquire is sent on ACK (not stale 1)
      expect(ackBodies[0]?.writerGeneration).toBe(2);
      expect(ackBodies[0]?.upToSeq).toBe(2);
    } finally {
      await host.stop().catch(() => {});
      controller.dispose();
    }

    // Reopen vault.sqlite from disk and assert tombstones + v3 watermarks + userOverrides survived stop()!
    const reopened = await SqliteBrainStorage.open({
      dbPath: path.join(dir, "vault.sqlite"),
      encryptionKeyHexOrBuffer: dek,
    });
    try {
      const tombstones = await reopened.tombstones.list();
      expect(tombstones.some((t) => t.claimText.includes("noFridays"))).toBe(true);
      expect(tombstones.some((t) => t.claimText.includes("lateCalls"))).toBe(true);

      const wm = await reopened.getOrganizerProfileWatermark();
      expect(wm?.lastKnownSettingsRevision).toBe(4);
      expect(wm?.suppressedKeys).toContain("noFridays");
      expect(wm?.suppressedKeys).toContain("lateCalls");
      expect(wm?.userOverrides).toEqual({ lateCalls: "before_17_00" });

      const pwms = await reopened.listPersonPreferenceWatermarks();
      expect(pwms.find((p) => p.personId === personBob)?.lastPushedRevision).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it("rebinds sqliteStorage & organizerProfileSync across resolve_vault_collision archive_and_create_new rotation", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-worker-collision-"));
    tmpDirs.push(dir);
    const oldDek = Buffer.alloc(32, 0x6a);
    const secretStore = createInMemorySecretStore();
    await secretStore.setSecret("vault_dek_v1", oldDek.toString("hex"));

    const nowIso = "2026-12-09T13:00:00.000Z";
    const streamConnector: BrokerStreamConnector = async ({ onEvent }) => {
      onEvent({ event: "connected", data: { sessionId: "sess-col-1" } });
      return { close: () => {} };
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/brain/handshake")) {
        return new Response(
          JSON.stringify({ ok: true, upgradeRequired: false, minSupportedBrainVersion: "0.1.0" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/brain/lease/acquire")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease-col-1",
            brainDeviceId: "mac-col-1",
            writerGeneration: 3,
            acquiredAt: nowIso,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            status: "active",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/sessions/register")) {
        return new Response(JSON.stringify({ sessionId: "sess-col-1" }), { status: 200 });
      }
      if (url.includes("/api/mobile/brain/inbox?afterSeq=")) {
        return new Response(
          JSON.stringify({
            items: [],
            afterSeq: 0,
            latestSeq: 0,
            highestAckedSeq: 0,
            backupWatermarkSeq: 0,
            hasMore: false,
            nextAfterSeq: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/mobile/brain/organizer-profile") && init?.method === "GET") {
        const state: OrganizerProfileStateOutput = {
          explicitSettings: {
            timeZone: "UTC",
            notificationsEnabled: true,
            userOverrides: { focusBlock: "13:00-15:00" },
            settingsRevision: 5,
            updatedAt: nowIso,
          },
          derivedSnapshot: {
            profileRevision: 2,
            schedulingPreferences: {},
            suppressedPreferenceKeys: ["rotatedKey"],
            updatedAt: nowIso,
          },
          personPreferences: [],
        };
        return new Response(JSON.stringify(state), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const { hostTransport, workerPort } = createInMemoryWorkerTransportPair();
    const controller = createBrainWorkerController(workerPort, {
      secretStore,
      fetchImpl,
      streamConnector,
    });
    const host = new BrainWorkerHost({
      transport: hostTransport,
      secretStore,
    });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "mac-col-1",
        vaultDir: dir,
        vaultId: "vault-old-1",
        useSqliteVault: true,
      });

      const evalRes = await host.evaluateSignInBinding({
        userId: "user-col-1",
        userLabel: "User",
        cloudActiveVaultId: "vault-cloud-other",
        cloudWriterGeneration: 3,
      });
      expect(evalRes.evaluation.status).toBe("collision");

      const resolved = await host.resolveVaultCollision("archive_and_create_new");
      expect(resolved.result.resolved).toBe(true);
      expect(resolved.result.record.vaultId).not.toBe("vault-old-1");

      await host.configureBrokerSession({
        signedInUserId: "user-col-1",
        brokerBaseUrl: "http://broker.local",
        dashboardBaseUrl: "http://cloud.local",
        authToken: "tok-col",
        connect: true,
      });

      await new Promise((r) => setTimeout(r, 120));
    } finally {
      await host.stop().catch(() => {});
      controller.dispose();
    }

    // Reopen newly rotated vault.sqlite using the new rotated DEK from secretStore
    const rotatedDekHex = await secretStore.getSecret("vault_dek_v1");
    expect(rotatedDekHex).toBeTruthy();
    expect(rotatedDekHex).not.toBe(oldDek.toString("hex"));

    const reopenedNew = await SqliteBrainStorage.open({
      dbPath: path.join(dir, "vault.sqlite"),
      encryptionKeyHexOrBuffer: rotatedDekHex!,
    });
    try {
      const wm = await reopenedNew.getOrganizerProfileWatermark();
      expect(wm?.lastKnownSettingsRevision).toBe(5);
      expect(wm?.suppressedKeys).toContain("rotatedKey");
      expect(wm?.userOverrides).toEqual({ focusBlock: "13:00-15:00" });
    } finally {
      reopenedNew.close();
    }
  });

  it("decrypts all canonical sealPendingInboxPayload() wire algorithms (rsa-oaep-256, x25519-hkdf-sha256 with wrapped epk, ecdh-p256-hkdf-sha256)", async () => {
    const nowIso = "2026-12-09T14:00:00.000Z";
    const samplePayload = {
      kind: "profile_correction",
      itemId: "corr-vec-1",
      occurredAt: nowIso,
      reason: "incorrect",
      targetKind: "preference",
      preferenceKey: "morningFocus",
      preferenceValue: "09:00-11:00",
    };

    // 1. Canonical RSA-OAEP-256
    const rsaKeys = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const rsaSealed = sealForPendingInbox(rsaKeys.publicKey, samplePayload);
    expect(rsaSealed.encryptionAlgorithm).toBe("rsa-oaep-256-aes-256-gcm");
    expect(
      decryptSealedPendingInboxPayload({
        item: { ...rsaSealed, ciphertextB64: rsaSealed.encryptedPayload },
        recipientPrivateKeyPem: rsaKeys.privateKey,
      }),
    ).toEqual(samplePayload);

    // 2. Canonical X25519-HKDF-SHA256 with epk embedded inside wrappedDek (ephemeralPublicKey: null)
    const x25519Keys = crypto.generateKeyPairSync("x25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const xSealed = sealWithCloudEcdhAlgorithm({
      keyType: "x25519",
      publicKeyPem: x25519Keys.publicKey,
      payload: samplePayload,
      omitTopLevelEpk: true,
    });
    expect(xSealed.ephemeralPublicKey).toBeNull();
    expect(
      decryptSealedPendingInboxPayload({
        item: xSealed,
        recipientPrivateKeyPem: x25519Keys.privateKey,
      }),
    ).toEqual(samplePayload);

    // 3. Canonical ECDH-P256-HKDF-SHA256
    const ecKeys = crypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const ecSealed = sealWithCloudEcdhAlgorithm({
      keyType: "ec",
      publicKeyPem: ecKeys.publicKey,
      payload: samplePayload,
    });
    expect(
      decryptSealedPendingInboxPayload({
        item: ecSealed,
        recipientPrivateKeyPem: ecKeys.privateKey,
      }),
    ).toEqual(samplePayload);
  });
});
