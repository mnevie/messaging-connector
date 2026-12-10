import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { createInMemoryBrainPortsBundle } from "@mnevie/brain-ports/stubs";
import { OrganizerProfileSyncManager } from "../organizer-profile-sync.js";

function sealPayloadRsa(publicKeyPem: string, payload: Record<string, unknown>) {
  const dek = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
  const pt = Buffer.from(JSON.stringify(payload), "utf8");
  const combined = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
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
    ciphertextB64: combined.toString("base64"),
    ephemeralPublicKey: null,
    wrappedDek: wrappedDek.toString("base64"),
    nonce: nonce.toString("base64"),
    payloadSha256: crypto.createHash("sha256").update(combined).digest("hex"),
  };
}

function sealAttachmentRsa(params: {
  publicKeyPem: string;
  plaintext: Buffer;
}) {
  const dek = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
  const combined = Buffer.concat([
    cipher.update(params.plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const wrappedObjectKey = crypto.publicEncrypt(
    {
      key: params.publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    dek,
  );
  return {
    ciphertext: combined,
    byteLength: combined.byteLength,
    ciphertextSha256: crypto.createHash("sha256").update(combined).digest("hex"),
    wrappedObjectKey: wrappedObjectKey.toString("base64"),
    keyWrapAlgorithm: "rsa-oaep-256-aes-256-gcm",
    nonce: nonce.toString("base64"),
  };
}

describe("MNE-691 OrganizerProfileSyncManager encrypted attachment download & reconciliation", () => {
  it("downloads, verifies, unseals, and persists attachments for remember (ai_capture) and remember_and_organize (organizer_activity) with memory_organizer_links and zero duplicate proposals", async () => {
    const bundle = createInMemoryBrainPortsBundle({
      now: () => Date.parse("2026-12-10T12:00:00.000Z"),
    });
    const storage = bundle.storage;
    const searchIndex = bundle.searchIndex;

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const item1Id = crypto.randomUUID();
    const att1Id = crypto.randomUUID();
    const att1Plaintext = Buffer.from("JPEG-RECEIPT-RAW-BYTES-12345", "utf8");
    const sealedAtt1 = sealAttachmentRsa({ publicKeyPem: pubPem, plaintext: att1Plaintext });
    const sealedPayload1 = sealPayloadRsa(pubPem, {
      kind: "ai_capture",
      itemId: item1Id,
      occurredAt: "2026-12-10T11:50:00.000Z",
      clientId: "mobile_capture",
      title: "Passport renewal receipt",
      content: "Saved photo of passport renewal receipt",
      links: ["https://example.com/passport"],
      attachmentMetadata: [
        {
          attachmentId: att1Id,
          mimeType: "image/jpeg",
          fileName: "receipt.jpg",
          byteLength: att1Plaintext.byteLength,
        },
      ],
    });

    const item2Id = crypto.randomUUID();
    const att2Id = crypto.randomUUID();
    const requestId2 = crypto.randomUUID();
    const organizerItemId2 = "task-cloud-691-1";
    const att2Plaintext = Buffer.from("M4A-VOICE-NOTE-BYTES-67890", "utf8");
    const sealedAtt2 = sealAttachmentRsa({ publicKeyPem: pubPem, plaintext: att2Plaintext });
    const sealedPayload2 = sealPayloadRsa(pubPem, {
      kind: "organizer_activity",
      itemId: requestId2,
      activityType: "direct_organize",
      title: "Book dentist appointment",
      summary: "task create: Book dentist appointment",
      organizerItemId: organizerItemId2,
      createdItemIds: [organizerItemId2],
      requestId: requestId2,
      mode: "remember_and_organize",
      source: "mobile",
      commandText: "Book dentist appointment next Tuesday",
      links: ["https://example.com/dentist"],
      operations: [
        {
          operationId: "op-1",
          toolName: "task",
          status: "executed",
          entityType: "task",
          entityId: organizerItemId2,
          title: "Book dentist appointment",
        },
      ],
      attachmentMetadata: [
        {
          attachmentId: att2Id,
          originalAttachmentId: "local-voice-1",
          mimeType: "audio/m4a",
          fileName: "voice-memo.m4a",
          byteLength: att2Plaintext.byteLength,
        },
      ],
      occurredAt: "2026-12-10T11:55:00.000Z",
    });

    const replayItems = [
      {
        itemId: item1Id,
        organizerEventSeq: 1,
        kind: "ai_capture",
        sourceDomain: "Communication",
        ...sealedPayload1,
        attachments: [
          {
            attachmentId: att1Id,
            itemId: item1Id,
            mimeType: "image/jpeg",
            byteLength: sealedAtt1.byteLength,
            ciphertextSha256: sealedAtt1.ciphertextSha256,
            wrappedObjectKey: sealedAtt1.wrappedObjectKey,
            keyWrapAlgorithm: sealedAtt1.keyWrapAlgorithm,
            nonce: sealedAtt1.nonce,
          },
        ],
        occurredAt: "2026-12-10T11:50:00.000Z",
        receivedAt: "2026-12-10T11:50:01.000Z",
        deliveredAt: null,
        firstAckedAt: null,
        retainUntil: null,
      },
      {
        itemId: item2Id,
        organizerEventSeq: 2,
        kind: "organizer_activity",
        sourceDomain: "Actions & Coordination",
        ...sealedPayload2,
        attachments: [
          {
            attachmentId: att2Id,
            itemId: item2Id,
            mimeType: "audio/m4a",
            byteLength: sealedAtt2.byteLength,
            ciphertextSha256: sealedAtt2.ciphertextSha256,
            wrappedObjectKey: sealedAtt2.wrappedObjectKey,
            keyWrapAlgorithm: sealedAtt2.keyWrapAlgorithm,
            nonce: sealedAtt2.nonce,
          },
        ],
        occurredAt: "2026-12-10T11:55:00.000Z",
        receivedAt: "2026-12-10T11:55:01.000Z",
        deliveredAt: null,
        firstAckedAt: null,
        retainUntil: null,
      },
    ];

    const attachmentDownloadCalls: string[] = [];
    const ackBodies: Array<Record<string, unknown>> = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/mobile/brain/inbox/attachments/")) {
        const id = decodeURIComponent(url.split("/").pop() ?? "");
        attachmentDownloadCalls.push(id);
        if (id === att1Id) {
          return new Response(new Uint8Array(sealedAtt1.ciphertext), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (id === att2Id) {
          return new Response(
            JSON.stringify({
              attachmentId: att2Id,
              itemId: item2Id,
              mimeType: "audio/m4a",
              byteLength: sealedAtt2.byteLength,
              ciphertextSha256: sealedAtt2.ciphertextSha256,
              wrappedObjectKey: sealedAtt2.wrappedObjectKey,
              keyWrapAlgorithm: sealedAtt2.keyWrapAlgorithm,
              nonce: sealedAtt2.nonce,
              ciphertextB64: sealedAtt2.ciphertext.toString("base64"),
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response("Not found", { status: 404 });
      }
      if (url.includes("/api/mobile/brain/inbox/ack")) {
        ackBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ acknowledgedCount: 2 }), { status: 200 });
      }
      if (url.includes("/api/mobile/brain/inbox?")) {
        return new Response(
          JSON.stringify({
            items: replayItems,
            afterSeq: 0,
            latestSeq: 2,
            highestAckedSeq: 0,
            backupWatermarkSeq: 0,
            hasMore: false,
            nextAfterSeq: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const sync = new OrganizerProfileSyncManager(
      {
        deviceId: "mac-691",
        apiBaseUrl: "https://app.mnevie.test",
      },
      {
        storage,
        searchIndex,
        organizerPort: bundle.organizer,
        fetchImpl: fetchMock,
        getAuthToken: () => "tok-691",
        getWriterGeneration: () => 4,
        getInboxPrivateKeyPem: () => privPem,
        getVaultId: () => "vault-691-test",
        getLastInboxSeq: () => 0,
        now: () => Date.parse("2026-12-10T12:00:00.000Z"),
      },
    );

    const drainRes = await sync.drainPendingInbox();
    expect(drainRes.fetchedCount).toBe(2);
    expect(drainRes.consumedCount).toBe(2);
    expect(drainRes.highestSeq).toBe(2);
    expect(drainRes.acked).toBe(true);
    expect(attachmentDownloadCalls).toEqual([att1Id, att2Id]);
    expect(ackBodies).toHaveLength(1);
    expect(ackBodies[0]?.upToSeq).toBe(2);

    // 1. Both unsealed attachments stored in evidence_attachments with recovered filenames
    const savedAtt1 = await storage.getEvidenceAttachment(att1Id);
    expect(savedAtt1).not.toBeNull();
    expect(savedAtt1?.fileName).toBe("receipt.jpg");
    expect(savedAtt1?.mimeType).toBe("image/jpeg");
    expect(Buffer.from(savedAtt1!.data).toString("utf8")).toBe("JPEG-RECEIPT-RAW-BYTES-12345");

    const savedAtt2 = await storage.getEvidenceAttachment(att2Id);
    expect(savedAtt2).not.toBeNull();
    expect(savedAtt2?.fileName).toBe("voice-memo.m4a");
    expect(savedAtt2?.mimeType).toBe("audio/m4a");
    expect(Buffer.from(savedAtt2!.data).toString("utf8")).toBe("M4A-VOICE-NOTE-BYTES-67890");

    // 2. Evidence rows exist for both attachments
    expect(await storage.getEvidence(savedAtt1!.evidenceId)).not.toBeNull();
    expect(await storage.getEvidence(savedAtt2!.evidenceId)).not.toBeNull();

    // 3. Organizer item linked in memory_organizer_links & local_proposal_refs (approved)
    const links = await storage.memoryOrganizerLinks.list({
      organizerItemId: organizerItemId2,
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.memoryKind).toBe("episode");
    expect(links[0]?.memoryId).toBe(`ep_org_${requestId2}`);
    expect(links[0]?.linkRole).toBe("origin");

    const proposalRef = await storage.getProposalByActionId(organizerItemId2);
    expect(proposalRef?.status).toBe("approved");

    // 4. Zero duplicate proposals emitted to Cloud Organizer
    const scoped = await bundle.organizer.searchScopedOrganizerState({});
    expect(scoped.pendingProposals).toHaveLength(0);

    // 5. Idempotent re-consume skips re-downloading already persisted attachments
    await sync.consumePendingInboxItems(replayItems);
    expect(attachmentDownloadCalls).toEqual([att1Id, att2Id]);
  });
});
