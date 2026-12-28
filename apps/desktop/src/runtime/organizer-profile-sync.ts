import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  privateDecrypt,
  randomUUID,
  constants as cryptoConstants,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import {
  AckPendingInboxRequestSchema,
  BoundedPersonPreferenceSchema,
  DerivedProfileSnapshotSchema,
  FORBIDDEN_ORGANIZER_PROFILE_FIELDS,
  MemoryCorrectionInboxPayloadSchema,
  OrganizerProfileStateSchema,
  PendingInboxAttachmentDescriptorSchema,
  PendingInboxBatchSchema,
  ProfileCorrectionPayloadSchema,
  ResearchLinkInboxPayloadSchema,
  findForbiddenOrganizerProfileField,
  type BoundedPersonPreferenceOutput,
  type BrainStoragePort,
  type DerivedProfileSnapshotOutput,
  type EmbeddingPort,
  type InferencePort,
  type MemoryCorrectionInboxPayloadOutput,
  type OrganizerPort,
  type OrganizerProfileStateOutput,
  type PendingInboxAttachmentDescriptor,
  type PendingInboxItemOutput,
  type ProfileCorrectionPayloadOutput,
  type ResearchLinkInboxPayloadOutput,
  type SearchIndexPort,
  type VaultFact,
  type VaultPerson,
  type VaultPreference,
  type VaultRelationship,
} from "@mnevie/brain-ports";
import { MemoryOnlyInboxLearner } from "@mnevie/brain-memory";
import { StubInferencePort } from "@mnevie/brain-ports/stubs";

const CloudPendingInboxReplayItemSchema = z.object({
  itemId: z.string().min(1),
  organizerEventSeq: z.number().int().positive(),
  kind: z.enum([
    "ai_capture",
    "email_forward",
    "organizer_activity",
    "calendar_change",
    "contacts_change",
    "profile_correction",
    "memory_correction",
    "research_link",
  ]),
  sourceDomain: z.string().min(1).optional(),
  encryptionAlgorithm: z.string().min(1),
  ciphertextB64: z.string().min(1).optional(),
  encryptedPayload: z.string().min(1).optional(),
  ephemeralPublicKey: z.string().min(1).nullable().optional(),
  wrappedDek: z.string().min(1).nullable().optional(),
  nonce: z.string().min(1).nullable().optional(),
  payloadSha256: z.string().min(1).nullable().optional(),
  recipientKeyFingerprint: z.string().nullable().optional(),
  attachments: z.array(z.unknown()).optional(),
  attachmentBlobRefs: z.array(z.string()).optional(),
  occurredAt: z.string().min(1),
  receivedAt: z.string().min(1),
  deliveredAt: z.string().nullable().optional(),
  firstAckedAt: z.string().nullable().optional(),
  retainUntil: z.string().nullable().optional(),
});

const CloudPendingInboxReplayResponseSchema = z.object({
  items: z.array(CloudPendingInboxReplayItemSchema),
  afterSeq: z.number().int().nonnegative().optional(),
  latestSeq: z.number().int().nonnegative().optional(),
  highestAckedSeq: z.number().int().nonnegative().optional(),
  backupWatermarkSeq: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().default(false),
  nextAfterSeq: z.number().int().nonnegative().nullable().optional(),
  nextCursor: z.string().min(1).nullable().optional(),
});
type CloudPendingInboxReplayItem = z.infer<typeof CloudPendingInboxReplayItemSchema>;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HKDF_INFO_PAYLOAD = Buffer.from("mnevie:pending-inbox:payload:v1", "utf8");
const HKDF_INFO_ATTACHMENT = Buffer.from("mnevie:pending-inbox:attachment:v1", "utf8");
const LEGACY_HKDF_INFO_PAYLOAD = Buffer.from("mnevie-pending-inbox-payload-v1", "utf8");
const GCM_TAG_BYTES = 16;
const DEK_BYTES = 32;

const FORBIDDEN_FIELD_SET = new Set<string>(
  FORBIDDEN_ORGANIZER_PROFILE_FIELDS.map((field) => field.toLowerCase()),
);

export interface OrganizerProfilePutApiResponse {
  accepted: boolean;
  currentRevision: number;
  currentDerivedRevision?: number;
  personResults?: Array<{
    personId: string;
    accepted: boolean;
    currentRevision: number;
  }>;
  rejectedReason?: "stale_profile_revision" | "stale_projection_revision" | "stale_writer_generation";
  currentWriterGeneration?: number;
  profile?: OrganizerProfileStateOutput;
}

export interface OrganizerProfileSyncConfig {
  deviceId: string;
  apiBaseUrl?: string;
  debounceMs?: number;
}

export interface OrganizerProfileSyncDeps {
  storage: BrainStoragePort;
  searchIndex?: SearchIndexPort;
  embeddings?: EmbeddingPort;
  inference?: InferencePort;
  organizerPort?: OrganizerPort;
  learner?: MemoryOnlyInboxLearner;
  onMemoryCorrection?: (payload: MemoryCorrectionInboxPayloadOutput) => Promise<void> | void;
  onResearchLink?: (
    payload: ResearchLinkInboxPayloadOutput,
    itemMeta: { itemId: string; occurredAt: string },
  ) => Promise<void> | void;
  downloadPendingInboxAttachment?: (params: {
    attachmentId: string;
  }) => Promise<Buffer | Uint8Array | { ciphertextB64: string } | null>;
  fetchImpl?: typeof fetch;
  getAuthToken?: () => string | null | undefined;
  getWriterGeneration?: () => number | undefined;
  getInboxPrivateKeyPem?: () => string | null | undefined;
  getVaultId?: () => string;
  getLastInboxSeq?: () => number;
  onInboxSeqAcked?: (seq: number) => void;
  now?: () => number;
  onError?: (err: unknown) => void;
  onProfileSynced?: (state: OrganizerProfileStateOutput) => void;
}

function normalizeStringList(values: Iterable<string>, maxLen: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim().slice(0, 64);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeRelationshipLabel(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\r\n"'`“”‘’]/g, "").trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function isPreferenceSuppressed(
  suppressedSet: Set<string>,
  key: string,
  value?: string,
  personId?: string,
): boolean {
  if (suppressedSet.has(key)) return true;
  if (value && suppressedSet.has(value)) return true;
  if (personId) {
    if (
      suppressedSet.has(`${personId}:${key}`) ||
      (value && suppressedSet.has(`${personId}:${value}`))
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeDerivedSnapshotForUpload(params: {
  preferences: readonly VaultPreference[];
  suppressedKeys: readonly string[];
  nextRevision: number;
  updatedAtIso: string;
}): DerivedProfileSnapshotOutput {
  const suppressedSet = new Set(params.suppressedKeys);
  const schedulingPreferences: Record<string, string> = {};
  let preferredMeetingDurationMin: number | undefined;

  for (const pref of params.preferences) {
    if (FORBIDDEN_FIELD_SET.has(pref.key.toLowerCase())) continue;
    if (FORBIDDEN_FIELD_SET.has(pref.category.toLowerCase())) continue;
    if (isPreferenceSuppressed(suppressedSet, pref.key, pref.value)) continue;

    if (pref.key === "preferredMeetingDurationMin" && !suppressedSet.has("preferredMeetingDurationMin")) {
      const parsedMin = Number.parseInt(pref.value, 10);
      if (Number.isInteger(parsedMin) && parsedMin > 0 && parsedMin <= 480) {
        preferredMeetingDurationMin = parsedMin;
      }
      continue;
    }

    if (
      (pref.category === "scheduling" || pref.category === "calendar" || pref.category === "meeting") &&
      Object.keys(schedulingPreferences).length < 200
    ) {
      const safeKey = pref.key.trim().slice(0, 128);
      const safeVal = pref.value.trim().slice(0, 128);
      if (safeKey && safeVal && !FORBIDDEN_FIELD_SET.has(safeKey.toLowerCase())) {
        schedulingPreferences[safeKey] = safeVal;
      }
    }
  }

  return DerivedProfileSnapshotSchema.parse({
    profileRevision: Math.max(1, params.nextRevision),
    ...(preferredMeetingDurationMin !== undefined ? { preferredMeetingDurationMin } : {}),
    schedulingPreferences,
    suppressedPreferenceKeys: [...suppressedSet].slice(0, 200),
    updatedAt: params.updatedAtIso,
  });
}

export function sanitizeBoundedPersonPreferencesForUpload(params: {
  persons: readonly VaultPerson[];
  relationships: readonly VaultRelationship[];
  facts: readonly VaultFact[];
  preferences: readonly VaultPreference[];
  suppressedKeys: readonly string[];
  existingRevisionByPersonId: ReadonlyMap<string, number>;
  updatedAtIso: string;
}): BoundedPersonPreferenceOutput[] {
  const globalSuppressed = new Set(params.suppressedKeys);
  const byPersonId = new Map<
    string,
    {
      relationshipLabel: string | null;
      dietary: string[];
      scheduling: string[];
      logistics: string[];
      suppressed: string[];
    }
  >();

  const getBucket = (personId: string) => {
    let bucket = byPersonId.get(personId);
    if (!bucket) {
      bucket = {
        relationshipLabel: null,
        dietary: [],
        scheduling: [],
        logistics: [],
        suppressed: [],
      };
      byPersonId.set(personId, bucket);
    }
    return bucket;
  };

  for (const person of params.persons) {
    if (!UUID_REGEX.test(person.id)) continue;
    const bucket = getBucket(person.id);
    if (!isPreferenceSuppressed(globalSuppressed, "relationshipLabel", undefined, person.id)) {
      bucket.relationshipLabel = sanitizeRelationshipLabel(person.relationshipLabel);
    }
  }

  for (const rel of params.relationships) {
    if (!UUID_REGEX.test(rel.personId)) continue;
    const bucket = getBucket(rel.personId);
    if (
      !bucket.relationshipLabel &&
      !isPreferenceSuppressed(globalSuppressed, "relationshipLabel", rel.relationType, rel.personId)
    ) {
      bucket.relationshipLabel = sanitizeRelationshipLabel(rel.relationType);
    }
  }

  for (const fact of params.facts) {
    if (fact.status !== "active" || !UUID_REGEX.test(fact.subjectId)) continue;
    const bucket = getBucket(fact.subjectId);
    const pred = fact.predicate.toLowerCase();
    const val = fact.objectValue.trim().slice(0, 64);
    if (!val) continue;
    if (FORBIDDEN_FIELD_SET.has(pred)) continue;
    if (isPreferenceSuppressed(globalSuppressed, pred, val, fact.subjectId)) continue;

    if (pred.includes("diet") || pred.includes("allergy") || pred.includes("food")) {
      bucket.dietary.push(val);
    } else if (pred.includes("schedul") || pred.includes("meeting_time")) {
      bucket.scheduling.push(val);
    } else if (pred.includes("logistic") || pred.includes("location") || pred.includes("video")) {
      bucket.logistics.push(val);
    }
  }

  // Also include person-scoped preferences whose key begins with "<personUuid>:"
  for (const pref of params.preferences) {
    const colonIdx = pref.key.indexOf(":");
    if (colonIdx <= 0) continue;
    const maybePersonId = pref.key.slice(0, colonIdx);
    const subKey = pref.key.slice(colonIdx + 1);
    if (!UUID_REGEX.test(maybePersonId)) continue;
    if (FORBIDDEN_FIELD_SET.has(subKey.toLowerCase())) continue;
    if (isPreferenceSuppressed(globalSuppressed, subKey, pref.value, maybePersonId)) continue;

    const bucket = getBucket(maybePersonId);
    if (pref.category === "dietary") bucket.dietary.push(pref.value);
    else if (pref.category === "scheduling") bucket.scheduling.push(pref.value);
    else if (pref.category === "logistics") bucket.logistics.push(pref.value);
    else if (subKey === "relationshipLabel") {
      bucket.relationshipLabel = sanitizeRelationshipLabel(pref.value);
    }
  }

  const out: BoundedPersonPreferenceOutput[] = [];
  for (const [personId, bucket] of byPersonId.entries()) {
    const personSuppressed = [...globalSuppressed].filter(
      (k) => k === personId || k.startsWith(`${personId}:`),
    );
    const prevRev = params.existingRevisionByPersonId.get(personId) ?? 0;
    const candidate = BoundedPersonPreferenceSchema.parse({
      personId,
      relationshipLabel: bucket.relationshipLabel,
      dietaryPreferences: normalizeStringList(bucket.dietary, 10),
      schedulingPreferences: normalizeStringList(bucket.scheduling, 10),
      logisticsPreferences: normalizeStringList(bucket.logistics, 10),
      suppressedKeys: personSuppressed.slice(0, 100),
      projectionRevision: prevRev + 1,
      updatedAt: params.updatedAtIso,
    });
    const forbidden = findForbiddenOrganizerProfileField(candidate);
    if (!forbidden) {
      out.push(candidate);
    }
  }
  return out.slice(0, 200);
}

function unwrapDekWithPrivateKey(params: {
  wrappedDek: string;
  ephemeralPublicKey?: string | null;
  algorithm: string;
  recipientPrivateKey: KeyObject;
  hkdfInfo?: Buffer;
}): Buffer {
  if (
    params.algorithm.startsWith("rsa-oaep-256") ||
    params.algorithm === "rsa-oaep-sha256+aes-256-gcm"
  ) {
    return privateDecrypt(
      {
        key: params.recipientPrivateKey,
        padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(params.wrappedDek, "base64"),
    );
  }

  if (
    params.algorithm.startsWith("x25519-hkdf-sha256") ||
    params.algorithm.startsWith("ecdh-p256-hkdf-sha256") ||
    params.algorithm === "ecdh-es+hkdf-sha256+aes-256-gcm"
  ) {
    const parsed = JSON.parse(Buffer.from(params.wrappedDek, "base64").toString("utf8")) as {
      epk?: string;
      iv: string;
      ct: string;
    };
    const ephPem = params.ephemeralPublicKey ?? parsed.epk;
    if (!ephPem) {
      throw new Error("Missing ephemeralPublicKey for ECDH encrypted pending inbox item");
    }
    const shared = diffieHellman({
      privateKey: params.recipientPrivateKey,
      publicKey: createPublicKey(ephPem),
    });
    const hkdfInfo =
      params.hkdfInfo ??
      (params.algorithm === "ecdh-es+hkdf-sha256+aes-256-gcm"
        ? LEGACY_HKDF_INFO_PAYLOAD
        : HKDF_INFO_PAYLOAD);
    const kek = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), hkdfInfo, DEK_BYTES));
    const wrapNonce = Buffer.from(parsed.iv, "base64");
    const ctWithTag = Buffer.from(parsed.ct, "base64");
    const ct = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
    const tag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", kek, wrapNonce, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }

  throw new Error(`Unsupported pending inbox encryptionAlgorithm: ${params.algorithm}`);
}

export function unsealAttachmentWithPrivateKey(params: {
  ciphertext: Buffer;
  nonce: string;
  wrappedObjectKey: string;
  keyWrapAlgorithm: string;
  recipientPrivateKeyPem: string;
}): Buffer {
  const privKey = createPrivateKey(params.recipientPrivateKeyPem);
  const dek = unwrapDekWithPrivateKey({
    wrappedDek: params.wrappedObjectKey,
    algorithm: params.keyWrapAlgorithm,
    recipientPrivateKey: privKey,
    hkdfInfo: HKDF_INFO_ATTACHMENT,
  });
  const ct = params.ciphertext.subarray(0, params.ciphertext.length - GCM_TAG_BYTES);
  const tag = params.ciphertext.subarray(params.ciphertext.length - GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(params.nonce, "base64"), {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function decryptSealedPendingInboxPayload(params: {
  item: {
    ciphertextB64?: string | null;
    encryptedPayload?: string | null;
    wrappedDek?: string | null;
    ephemeralPublicKey?: string | null;
    nonce?: string | null;
    encryptionAlgorithm?: string | null;
    payloadSha256?: string | null;
  };
  recipientPrivateKeyPem: string;
}): Record<string, unknown> {
  const payloadB64 = params.item.ciphertextB64 ?? params.item.encryptedPayload;
  if (!payloadB64) {
    throw new Error("Pending inbox item is missing ciphertextB64 / encryptedPayload");
  }
  const combined = Buffer.from(payloadB64, "base64");
  if (params.item.payloadSha256) {
    const actualSha = createHash("sha256").update(combined).digest("hex");
    if (actualSha !== params.item.payloadSha256) {
      throw new Error("Pending inbox payload SHA-256 mismatch");
    }
  }
  const privKey = createPrivateKey(params.recipientPrivateKeyPem);
  const dek = unwrapDekWithPrivateKey({
    wrappedDek: params.item.wrappedDek ?? "",
    ephemeralPublicKey: params.item.ephemeralPublicKey,
    algorithm: params.item.encryptionAlgorithm ?? "rsa-oaep-256-aes-256-gcm",
    recipientPrivateKey: privKey,
  });
  const nonce = Buffer.from(params.item.nonce ?? "", "base64");
  const ct = combined.subarray(0, combined.length - GCM_TAG_BYTES);
  const tag = combined.subarray(combined.length - GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", dek, nonce, {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext) as Record<string, unknown>;
}

export class OrganizerProfileSyncManager {
  private config: Required<Pick<OrganizerProfileSyncConfig, "deviceId" | "debounceMs">> & {
    apiBaseUrl?: string;
  };
  private readonly deps: OrganizerProfileSyncDeps;
  private readonly learner: MemoryOnlyInboxLearner;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  private authTokenOverride: string | null | undefined = undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private flushingPromise: Promise<OrganizerProfilePutApiResponse | null> | null = null;
  private drainingPromise: Promise<{
    fetchedCount: number;
    consumedCount: number;
    highestSeq: number;
    acked: boolean;
  }> | null = null;
  private dirtyAfterFlush = false;
  private disposed = false;

  constructor(config: OrganizerProfileSyncConfig, deps: OrganizerProfileSyncDeps) {
    this.config = {
      deviceId: config.deviceId,
      apiBaseUrl: config.apiBaseUrl?.replace(/\/+$/, ""),
      debounceMs: config.debounceMs ?? 2000,
    };
    this.deps = deps;
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.nowFn = deps.now ?? (() => Date.now());
    this.learner =
      deps.learner ??
      new MemoryOnlyInboxLearner({
        storage: deps.storage,
        searchIndex: deps.searchIndex,
        embeddings: deps.embeddings,
        inference: deps.inference ?? new StubInferencePort(),
        organizer: deps.organizerPort,
        now: this.nowFn,
      });
  }

  updateConfig(update: {
    apiBaseUrl?: string | null;
    authToken?: string | null;
    deviceId?: string;
  }): void {
    if (update.apiBaseUrl !== undefined) {
      this.config.apiBaseUrl = update.apiBaseUrl
        ? update.apiBaseUrl.trim().replace(/\/+$/, "") || undefined
        : undefined;
    }
    if (update.authToken !== undefined) {
      this.authTokenOverride = update.authToken;
    }
    if (update.deviceId !== undefined && update.deviceId.trim()) {
      this.config.deviceId = update.deviceId.trim();
    }
  }

  private resolveAuthToken(): string | null | undefined {
    if (this.authTokenOverride !== undefined) {
      return this.authTokenOverride;
    }
    return this.deps.getAuthToken?.();
  }

  schedulePush(): void {
    if (this.disposed) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flushPush().catch((err) => {
        this.deps.onError?.(err);
      });
    }, this.config.debounceMs);
  }

  async flushPush(): Promise<OrganizerProfilePutApiResponse | null> {
    if (this.disposed) return null;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.flushingPromise) {
      this.dirtyAfterFlush = true;
      return this.flushingPromise;
    }

    const run = async (): Promise<OrganizerProfilePutApiResponse | null> => {
      try {
        const nowIso = new Date(this.nowFn()).toISOString();
        const [watermark, personWatermarks, preferences, relationships, persons, facts] =
          await Promise.all([
            this.deps.storage.getOrganizerProfileWatermark?.() ?? Promise.resolve(null),
            this.deps.storage.listPersonPreferenceWatermarks?.() ?? Promise.resolve([]),
            this.deps.storage.preferences.list(),
            this.deps.storage.relationships.list(),
            this.deps.storage.people.list(),
            this.deps.storage.facts.list(),
          ]);

        const existingPersonRev = new Map<string, number>();
        const suppressedSet = new Set<string>(watermark?.suppressedKeys ?? []);
        for (const pw of personWatermarks) {
          existingPersonRev.set(pw.personId, pw.lastPushedRevision);
          for (const k of pw.suppressedKeys) {
            suppressedSet.add(k);
          }
        }

        const nextProfileRevision = (watermark?.lastPushedProfileRevision ?? 0) + 1;
        const derivedSnapshot = sanitizeDerivedSnapshotForUpload({
          preferences,
          suppressedKeys: [...suppressedSet],
          nextRevision: nextProfileRevision,
          updatedAtIso: nowIso,
        });
        const personPreferences = sanitizeBoundedPersonPreferencesForUpload({
          persons,
          relationships,
          facts,
          preferences,
          suppressedKeys: [...suppressedSet],
          existingRevisionByPersonId: existingPersonRev,
          updatedAtIso: nowIso,
        });

        const writerGeneration = this.deps.getWriterGeneration?.();

        let apiRes: OrganizerProfilePutApiResponse;
        if (this.config.apiBaseUrl) {
          const token = this.resolveAuthToken();
          const headers: Record<string, string> = {
            "content-type": "application/json",
          };
          if (token) {
            headers.authorization = `Bearer ${token}`;
          }
          const response = await this.fetchFn(
            `${this.config.apiBaseUrl}/api/mobile/brain/organizer-profile`,
            {
              method: "PUT",
              headers,
              body: JSON.stringify({
                brainDeviceId: this.config.deviceId,
                ...(writerGeneration !== undefined ? { writerGeneration } : {}),
                derivedSnapshot,
                personPreferences,
              }),
            },
          );
          if (!response.ok && response.status !== 409) {
            throw new Error(`PUT /api/mobile/brain/organizer-profile failed (${response.status})`);
          }
          apiRes = (await response.json()) as OrganizerProfilePutApiResponse;
        } else if (this.deps.organizerPort?.pushBoundedPersonPreferences) {
          const snapshotPush = await this.deps.organizerPort.pushDerivedProfileSnapshot(
            derivedSnapshot,
          );
          const prefPush = await this.deps.organizerPort.pushBoundedPersonPreferences(
            personPreferences,
          );
          apiRes = {
            accepted: snapshotPush.accepted && prefPush.accepted,
            currentRevision: snapshotPush.profileRevision,
            currentDerivedRevision: snapshotPush.profileRevision,
            personResults: prefPush.personResults ?? [],
          };
        } else if (this.deps.organizerPort) {
          const snapshotPush = await this.deps.organizerPort.pushDerivedProfileSnapshot(
            derivedSnapshot,
          );
          apiRes = {
            accepted: snapshotPush.accepted,
            currentRevision: snapshotPush.profileRevision,
            currentDerivedRevision: snapshotPush.profileRevision,
            personResults: [],
          };
        } else {
          return null;
        }

        // Persist updated watermarks or fence cleanly to Cloud's authoritative currentRevision
        const acceptedProfileRev = apiRes.accepted
          ? derivedSnapshot.profileRevision
          : Math.max(
              watermark?.lastPushedProfileRevision ?? 0,
              apiRes.currentDerivedRevision ?? apiRes.currentRevision ?? 0,
            );

        await this.deps.storage.upsertOrganizerProfileWatermark?.({
          lastPushedProfileRevision: acceptedProfileRev,
          lastKnownSettingsRevision: watermark?.lastKnownSettingsRevision ?? 0,
          suppressedKeys: [...suppressedSet],
          userOverrides: watermark?.userOverrides ?? {},
          lastPushedAt: nowIso,
          updatedAt: nowIso,
        });

        for (const pRes of apiRes.personResults ?? []) {
          const prev = existingPersonRev.get(pRes.personId) ?? 0;
          const nextRev = pRes.accepted ? pRes.currentRevision : Math.max(prev, pRes.currentRevision);
          await this.deps.storage.upsertPersonPreferenceWatermark?.({
            personId: pRes.personId,
            lastPushedRevision: nextRev,
            suppressedKeys: [...suppressedSet].filter(
              (k) => k === pRes.personId || k.startsWith(`${pRes.personId}:`),
            ),
            updatedAt: nowIso,
          });
        }

        if (apiRes.profile) {
          this.deps.onProfileSynced?.(apiRes.profile);
        }

        return apiRes;
      } finally {
        this.flushingPromise = null;
      }
    };

    this.flushingPromise = run();
    const res = await this.flushingPromise;
    if (this.dirtyAfterFlush && !this.disposed) {
      this.dirtyAfterFlush = false;
      return this.flushPush();
    }
    return res;
  }

  async consumeProfileCorrectionPayload(payload: ProfileCorrectionPayloadOutput): Promise<void> {
    const parsed = ProfileCorrectionPayloadSchema.parse(payload);
    await this.learner.ingestMemoryOnlyInboxItem(parsed);

    const watermark = await this.deps.storage.getOrganizerProfileWatermark?.();
    const existingSuppressed = new Set(watermark?.suppressedKeys ?? []);
    if (parsed.preferenceKey) {
      existingSuppressed.add(parsed.preferenceKey);
    }
    if (parsed.subjectId && parsed.preferenceKey) {
      existingSuppressed.add(
        parsed.preferenceKey.startsWith(`${parsed.subjectId}:`)
          ? parsed.preferenceKey
          : `${parsed.subjectId}:${parsed.preferenceKey}`,
      );
    }
    const watermarkNowIso = new Date(this.nowFn()).toISOString();
    const nextOverrides: Record<string, string | boolean | null> = {
      ...(watermark?.userOverrides ?? {}),
    };
    if (
      parsed.preferenceKey &&
      parsed.preferenceValue &&
      (parsed.reason === "incorrect" || parsed.reason === "no_longer_true")
    ) {
      nextOverrides[parsed.preferenceKey] = parsed.preferenceValue;
    }
    await this.deps.storage.upsertOrganizerProfileWatermark?.({
      lastPushedProfileRevision: watermark?.lastPushedProfileRevision ?? 0,
      lastKnownSettingsRevision: watermark?.lastKnownSettingsRevision ?? 0,
      suppressedKeys: [...existingSuppressed],
      userOverrides: nextOverrides,
      lastPushedAt: watermark?.lastPushedAt,
      updatedAt: watermarkNowIso,
    });
  }

  async drainPendingInbox(params?: {
    afterSeq?: number;
    vaultId?: string;
    limit?: number;
  }): Promise<{
    fetchedCount: number;
    consumedCount: number;
    highestSeq: number;
    acked: boolean;
  }> {
    if (this.disposed || !this.config.apiBaseUrl) {
      return {
        fetchedCount: 0,
        consumedCount: 0,
        highestSeq: params?.afterSeq ?? 0,
        acked: false,
      };
    }
    if (this.drainingPromise) {
      return this.drainingPromise;
    }

    const run = async () => {
      const baseSeq = params?.afterSeq ?? this.deps.getLastInboxSeq?.() ?? 0;
      const limit = params?.limit ?? 50;
      const token = this.resolveAuthToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
      const res = await this.fetchFn(
        `${this.config.apiBaseUrl}/api/mobile/brain/inbox?afterSeq=${baseSeq}&limit=${limit}`,
        { method: "GET", headers },
      );
      if (!res.ok) {
        throw new Error(`GET /api/mobile/brain/inbox failed (${res.status})`);
      }
      const batchJson: unknown = await res.json();
      const cloudParsed = CloudPendingInboxReplayResponseSchema.safeParse(batchJson);
      const items: ReadonlyArray<CloudPendingInboxReplayItem | PendingInboxItemOutput> =
        cloudParsed.success
          ? cloudParsed.data.items
          : PendingInboxBatchSchema.parse(batchJson).items;
      const { consumedCount } = await this.consumePendingInboxItems(items);

      let maxSeq = baseSeq;
      for (const item of items) {
        if (typeof item.organizerEventSeq === "number" && item.organizerEventSeq > maxSeq) {
          maxSeq = item.organizerEventSeq;
        }
      }

      let acked = false;
      if (items.length > 0 && maxSeq > baseSeq) {
        const ackPayload = AckPendingInboxRequestSchema.parse({
          deviceId: this.config.deviceId,
          vaultId: params?.vaultId ?? this.deps.getVaultId?.() ?? "default-vault",
          writerGeneration: this.deps.getWriterGeneration?.() ?? 1,
          upToSeq: maxSeq,
        });
        const ackHeaders: Record<string, string> = {
          "content-type": "application/json",
        };
        if (token) {
          ackHeaders.authorization = `Bearer ${token}`;
        }
        const ackRes = await this.fetchFn(`${this.config.apiBaseUrl}/api/mobile/brain/inbox/ack`, {
          method: "POST",
          headers: ackHeaders,
          body: JSON.stringify(ackPayload),
        });
        if (ackRes.ok) {
          acked = true;
          this.deps.onInboxSeqAcked?.(maxSeq);
        }
      }

      return {
        fetchedCount: items.length,
        consumedCount,
        highestSeq: maxSeq,
        acked,
      };
    };

    this.drainingPromise = run().finally(() => {
      this.drainingPromise = null;
    });
    return this.drainingPromise;
  }

  private async syncItemAttachments(params: {
    rawItem: CloudPendingInboxReplayItem | PendingInboxItemOutput | Record<string, unknown>;
    decryptedPayload?: Record<string, unknown>;
    evidenceId?: string;
    itemId: string;
    occurredAt: string;
    privPem?: string | null;
  }): Promise<void> {
    const rawList =
      "attachments" in params.rawItem && Array.isArray(params.rawItem.attachments)
        ? params.rawItem.attachments
        : [];
    if (rawList.length === 0) return;

    const descriptors: PendingInboxAttachmentDescriptor[] = [];
    for (const entry of rawList) {
      const parsedDesc = PendingInboxAttachmentDescriptorSchema.safeParse(entry);
      if (parsedDesc.success) {
        descriptors.push(parsedDesc.data);
      }
    }
    if (descriptors.length === 0) return;

    if (!params.privPem) {
      throw new Error(
        "Cannot unseal pending inbox attachment without inboxPrivateKeyPem",
      );
    }

    // Ensure a parent evidence row exists in SQLite before inserting evidence_attachments (FK)
    let resolvedEvidenceId = params.evidenceId;
    if (resolvedEvidenceId && !(await this.deps.storage.getEvidence(resolvedEvidenceId))) {
      resolvedEvidenceId = undefined;
    }
    if (!resolvedEvidenceId) {
      const batch = await this.deps.storage.commitVaultCaptureBatch({
        connectorId: "pending_inbox",
        sourceAccountId: "pending_inbox",
        channelId: "pending_inbox",
        cursorCheckpoint: `pending_inbox:${params.itemId}`,
        events: [
          {
            sourceEventId: `pending_inbox_att_${params.itemId}`,
            kind: "message.created",
            occurredAt: params.occurredAt,
            mode: "live",
            conversation: {
              externalId: `pending_inbox:${params.itemId}`,
              type: "direct",
            },
            direction: "inbound",
            sender: {
              externalId: "mobile_capture",
              displayName: "Me",
              isAutomated: false,
              identifiers: [{ type: "provider_user_id", value: "pending_inbox:mobile_capture" }],
            },
            message: {
              transport: "imessage",
              contentType: "text",
              text: "Captured attachment",
            },
            revision: 1,
          },
        ],
      });
      resolvedEvidenceId = batch.committedEvidenceIds[0]!;
    }

    const metaList = Array.isArray(params.decryptedPayload?.attachmentMetadata)
      ? (params.decryptedPayload.attachmentMetadata as Array<Record<string, unknown>>)
      : [];
    const fileNameByAttachmentId = new Map<string, string>();
    for (const meta of metaList) {
      if (typeof meta.attachmentId === "string" && typeof meta.fileName === "string") {
        fileNameByAttachmentId.set(meta.attachmentId, meta.fileName);
      }
    }

    const token = this.resolveAuthToken();
    for (const attDesc of descriptors) {
      const existing = await this.deps.storage.getEvidenceAttachment(attDesc.attachmentId);
      if (existing) {
        continue;
      }

      let ciphertextBuf: Buffer | null = null;
      if (this.deps.downloadPendingInboxAttachment) {
        const downloaded = await this.deps.downloadPendingInboxAttachment({
          attachmentId: attDesc.attachmentId,
        });
        if (downloaded instanceof Uint8Array) {
          ciphertextBuf = Buffer.from(downloaded);
        } else if (downloaded && typeof downloaded.ciphertextB64 === "string") {
          ciphertextBuf = Buffer.from(downloaded.ciphertextB64, "base64");
        }
      } else if (this.config.apiBaseUrl) {
        const headers: Record<string, string> = {};
        if (token) {
          headers.authorization = `Bearer ${token}`;
        }
        const attRes = await this.fetchFn(
          `${this.config.apiBaseUrl}/api/mobile/brain/inbox/attachments/${encodeURIComponent(attDesc.attachmentId)}`,
          { method: "GET", headers },
        );
        if (!attRes.ok) {
          throw new Error(
            `GET /api/mobile/brain/inbox/attachments/${attDesc.attachmentId} failed (${attRes.status})`,
          );
        }
        const contentType = attRes.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const jsonBody = (await attRes.json()) as { ciphertextB64?: string };
          if (typeof jsonBody.ciphertextB64 === "string") {
            ciphertextBuf = Buffer.from(jsonBody.ciphertextB64, "base64");
          }
        } else {
          ciphertextBuf = Buffer.from(await attRes.arrayBuffer());
        }
      } else {
        throw new Error(
          `Cannot download pending inbox attachment ${attDesc.attachmentId} without apiBaseUrl or downloadPendingInboxAttachment`,
        );
      }

      if (!ciphertextBuf || ciphertextBuf.byteLength === 0) {
        throw new Error(`Pending inbox attachment ${attDesc.attachmentId} returned empty ciphertext`);
      }

      if (/^[a-f0-9]{64}$/i.test(attDesc.ciphertextSha256)) {
        const actualSha = createHash("sha256").update(ciphertextBuf).digest("hex").toLowerCase();
        if (actualSha !== attDesc.ciphertextSha256.toLowerCase()) {
          throw new Error(`Pending inbox attachment ${attDesc.attachmentId} SHA-256 mismatch`);
        }
      }

      const plaintextBuf = unsealAttachmentWithPrivateKey({
        ciphertext: ciphertextBuf,
        nonce: attDesc.nonce,
        wrappedObjectKey: attDesc.wrappedObjectKey,
        keyWrapAlgorithm: attDesc.keyWrapAlgorithm,
        recipientPrivateKeyPem: params.privPem,
      });

      await this.deps.storage.saveEvidenceAttachment({
        attachmentId: attDesc.attachmentId,
        evidenceId: resolvedEvidenceId,
        fileName: fileNameByAttachmentId.get(attDesc.attachmentId) ?? null,
        mimeType: attDesc.mimeType,
        data: plaintextBuf,
        createdAt: params.occurredAt,
      });
    }
  }

  async consumePendingInboxItems(
    items: ReadonlyArray<CloudPendingInboxReplayItem | PendingInboxItemOutput | Record<string, unknown>>,
  ): Promise<{ consumedCount: number }> {
    let consumedCount = 0;
    const privPem = this.deps.getInboxPrivateKeyPem?.();

    for (const raw of items) {
      const outerItemId = "itemId" in raw && typeof raw.itemId === "string" ? raw.itemId : undefined;
      const outerOccurredAt =
        "occurredAt" in raw && typeof raw.occurredAt === "string"
          ? raw.occurredAt
          : new Date(this.nowFn()).toISOString();
      const hasSealedCiphertext =
        ("ciphertextB64" in raw && typeof raw.ciphertextB64 === "string") ||
        ("encryptedPayload" in raw && typeof raw.encryptedPayload === "string");

      if ("kind" in raw && raw.kind === "profile_correction" && !hasSealedCiphertext) {
        const parsed = ProfileCorrectionPayloadSchema.parse(raw);
        await this.consumeProfileCorrectionPayload(parsed);
        consumedCount += 1;
        continue;
      }

      if (hasSealedCiphertext && raw.kind === "profile_correction") {
        if (!privPem) {
          throw new Error(
            "Cannot decrypt sealed profile_correction pending inbox item without inboxPrivateKeyPem",
          );
        }
        const decrypted = decryptSealedPendingInboxPayload({
          item: raw as CloudPendingInboxReplayItem,
          recipientPrivateKeyPem: privPem,
        });
        const parsed = ProfileCorrectionPayloadSchema.parse(decrypted);
        await this.consumeProfileCorrectionPayload(parsed);
        consumedCount += 1;
        continue;
      }

      if (
        "kind" in raw &&
        (raw.kind === "ai_capture" ||
          raw.kind === "organizer_activity" ||
          raw.kind === "calendar_change" ||
          raw.kind === "contacts_change")
      ) {
        const itemKind: "ai_capture" | "organizer_activity" | "calendar_change" | "contacts_change" =
          raw.kind;
        const replayContext = {
          ...(outerItemId ? { itemId: outerItemId } : {}),
          occurredAt: outerOccurredAt,
          kind: itemKind,
        };
        if (!hasSealedCiphertext) {
          const ingestRes = await this.learner.ingestMemoryOnlyInboxItem(raw, replayContext);
          await this.syncItemAttachments({
            rawItem: raw,
            decryptedPayload: raw as Record<string, unknown>,
            evidenceId: ingestRes.episodes[0]?.evidenceIds[0],
            itemId: ingestRes.itemId,
            occurredAt: outerOccurredAt,
            privPem,
          });
          consumedCount += 1;
          continue;
        }
        if (!privPem) {
          throw new Error(
            `Cannot decrypt sealed ${String(raw.kind)} pending inbox item without inboxPrivateKeyPem`,
          );
        }
        const decrypted = decryptSealedPendingInboxPayload({
          item: raw as CloudPendingInboxReplayItem,
          recipientPrivateKeyPem: privPem,
        });
        const ingestRes = await this.learner.ingestMemoryOnlyInboxItem(decrypted, replayContext);
        await this.syncItemAttachments({
          rawItem: raw,
          decryptedPayload: decrypted,
          evidenceId: ingestRes.episodes[0]?.evidenceIds[0],
          itemId: ingestRes.itemId,
          occurredAt: outerOccurredAt,
          privPem,
        });
        consumedCount += 1;
        continue;
      }

      if ("kind" in raw && (raw.kind === "memory_correction" || raw.kind === "research_link")) {
        let payloadObj: Record<string, unknown>;
        if (hasSealedCiphertext) {
          if (!privPem) {
            throw new Error(
              `Cannot decrypt sealed ${raw.kind} pending inbox item without inboxPrivateKeyPem`,
            );
          }
          payloadObj = decryptSealedPendingInboxPayload({
            item: raw as CloudPendingInboxReplayItem,
            recipientPrivateKeyPem: privPem,
          }) as Record<string, unknown>;
        } else {
          payloadObj = raw as Record<string, unknown>;
        }

        if (raw.kind === "memory_correction") {
          const itemId =
            typeof payloadObj.itemId === "string" && payloadObj.itemId.length > 0
              ? payloadObj.itemId
              : "itemId" in raw && typeof raw.itemId === "string"
                ? raw.itemId
                : `mem_${randomUUID()}`;
          const occurredAt =
            typeof payloadObj.occurredAt === "string"
              ? payloadObj.occurredAt
              : typeof payloadObj.correctedAt === "string"
                ? payloadObj.correctedAt
                : "occurredAt" in raw && typeof raw.occurredAt === "string"
                  ? raw.occurredAt
                  : new Date(this.nowFn()).toISOString();
          const rawAction = typeof payloadObj.action === "string" ? payloadObj.action : "edit";
          const normalizedAction =
            rawAction === "forget" || rawAction === "delete_source"
              ? "forget"
              : rawAction === "incorrect" || rawAction === "mark_incorrect" || rawAction === "suppress"
                ? "incorrect"
                : rawAction === "no_longer_true" || rawAction === "mark_no_longer_true"
                  ? "no_longer_true"
                  : "edit";
          let targetKind =
            typeof payloadObj.targetKind === "string"
              ? payloadObj.targetKind
              : typeof payloadObj.targetType === "string"
                ? payloadObj.targetType
                : "episode";
          const targetId = typeof payloadObj.targetId === "string" ? payloadObj.targetId : "";
          if (targetKind === "memory" || targetKind === "evidence" || targetKind === "summary") {
            if (targetId && (await this.deps.storage.facts.get(targetId))) targetKind = "fact";
            else if (targetId && (await this.deps.storage.preferences.get(targetId))) targetKind = "preference";
            else if (targetId && (await this.deps.storage.routines.get(targetId))) targetKind = "routine";
            else targetKind = "episode";
          }
          const parsed = MemoryCorrectionInboxPayloadSchema.parse({
            kind: "memory_correction",
            itemId,
            occurredAt,
            action: normalizedAction,
            targetKind,
            targetId,
            ...(typeof payloadObj.claimText === "string" ? { claimText: payloadObj.claimText } : {}),
            ...(typeof payloadObj.updatedText === "string"
              ? { updatedText: payloadObj.updatedText }
              : typeof payloadObj.summary === "string" && targetKind === "episode"
                ? { updatedText: payloadObj.summary }
                : {}),
            ...(typeof payloadObj.subjectId === "string" ? { subjectId: payloadObj.subjectId } : {}),
            ...(typeof payloadObj.predicate === "string" ? { predicate: payloadObj.predicate } : {}),
            ...(typeof payloadObj.objectValue === "string"
              ? { objectValue: payloadObj.objectValue }
              : typeof payloadObj.value === "string" && targetKind === "fact"
                ? { objectValue: payloadObj.value }
                : {}),
            ...(typeof payloadObj.preferenceKey === "string"
              ? { preferenceKey: payloadObj.preferenceKey }
              : typeof payloadObj.predicate === "string" && targetKind === "preference"
                ? { preferenceKey: payloadObj.predicate }
                : {}),
            ...(typeof payloadObj.preferenceValue === "string"
              ? { preferenceValue: payloadObj.preferenceValue }
              : typeof payloadObj.value === "string" && targetKind === "preference"
                ? { preferenceValue: payloadObj.value }
                : {}),
            ...(typeof payloadObj.title === "string" ? { title: payloadObj.title } : {}),
            ...(typeof payloadObj.summary === "string" ? { summary: payloadObj.summary } : {}),
            ...(Array.isArray(payloadObj.evidenceIds)
              ? { evidenceIds: payloadObj.evidenceIds }
              : typeof payloadObj.evidenceId === "string"
                ? { evidenceIds: [payloadObj.evidenceId] }
                : {}),
          });
          if (this.deps.onMemoryCorrection) {
            await this.deps.onMemoryCorrection(parsed);
          } else {
            await this.learner.ingestMemoryOnlyInboxItem(parsed);
          }
          consumedCount += 1;
          continue;
        }

        if (raw.kind === "research_link") {
          const itemId =
            typeof payloadObj.itemId === "string" && payloadObj.itemId.length > 0
              ? payloadObj.itemId
              : "itemId" in raw && typeof raw.itemId === "string"
                ? raw.itemId
                : `res_${randomUUID()}`;
          const occurredAt =
            typeof payloadObj.occurredAt === "string"
              ? payloadObj.occurredAt
              : typeof payloadObj.submittedAt === "string"
                ? payloadObj.submittedAt
                : typeof payloadObj.capturedAt === "string"
                  ? payloadObj.capturedAt
                  : "occurredAt" in raw && typeof raw.occurredAt === "string"
                    ? raw.occurredAt
                    : new Date(this.nowFn()).toISOString();
          const parsed = ResearchLinkInboxPayloadSchema.parse({
            kind: "research_link",
            itemId,
            occurredAt,
            url: payloadObj.url,
            ...(typeof payloadObj.title === "string" ? { title: payloadObj.title } : {}),
            ...(typeof payloadObj.note === "string" ? { note: payloadObj.note } : {}),
            ...(Array.isArray(payloadObj.tags) ? { tags: payloadObj.tags } : {}),
            ...(typeof payloadObj.clientId === "string"
              ? { clientId: payloadObj.clientId }
              : typeof payloadObj.source === "string"
                ? { clientId: payloadObj.source }
                : {}),
          });
          if (this.deps.onResearchLink) {
            await this.deps.onResearchLink(parsed, { itemId, occurredAt });
          } else {
            await this.learner.ingestMemoryOnlyInboxItem(parsed);
          }
          consumedCount += 1;
        }
      }
    }

    return { consumedCount };
  }

  async reconcileOnReconnect(): Promise<{ appliedSuppressionCount: number }> {
    if (this.disposed) return { appliedSuppressionCount: 0 };
    let cloudState: OrganizerProfileStateOutput | null = null;

    if (this.config.apiBaseUrl) {
      const token = this.resolveAuthToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
      const res = await this.fetchFn(
        `${this.config.apiBaseUrl}/api/mobile/brain/organizer-profile`,
        { method: "GET", headers },
      );
      if (!res.ok) {
        throw new Error(`GET /api/mobile/brain/organizer-profile failed (${res.status})`);
      }
      cloudState = OrganizerProfileStateSchema.parse(await res.json());
    } else if (this.deps.organizerPort) {
      cloudState = OrganizerProfileStateSchema.parse(
        await this.deps.organizerPort.getOrganizerProfile(),
      );
    }

    if (!cloudState) {
      return { appliedSuppressionCount: 0 };
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const watermark = await this.deps.storage.getOrganizerProfileWatermark?.();
    const knownSuppressed = new Set(watermark?.suppressedKeys ?? []);
    const allCloudSuppressed = new Set<string>(
      cloudState.derivedSnapshot?.suppressedPreferenceKeys ?? [],
    );

    const correctionsToApply: ProfileCorrectionPayloadOutput[] = [];

    for (const key of allCloudSuppressed) {
      if (!knownSuppressed.has(key)) {
        const overrideVal = cloudState.explicitSettings.userOverrides[key];
        correctionsToApply.push(
          ProfileCorrectionPayloadSchema.parse({
            kind: "profile_correction",
            itemId: `reconcile-${randomUUID()}`,
            occurredAt: nowIso,
            reason:
              typeof overrideVal === "string" && overrideVal.length > 0
                ? "incorrect"
                : "forgotten",
            targetKind: "preference",
            preferenceKey: key,
            ...(typeof overrideVal === "string" && overrideVal.length > 0
              ? { preferenceValue: overrideVal }
              : {}),
          }),
        );
        knownSuppressed.add(key);
      }
    }

    for (const [overrideKey, overrideVal] of Object.entries(
      cloudState.explicitSettings.userOverrides,
    )) {
      if (overrideVal === null && !knownSuppressed.has(overrideKey)) {
        correctionsToApply.push(
          ProfileCorrectionPayloadSchema.parse({
            kind: "profile_correction",
            itemId: `reconcile-${randomUUID()}`,
            occurredAt: nowIso,
            reason: "forgotten",
            targetKind: "preference",
            preferenceKey: overrideKey,
          }),
        );
        knownSuppressed.add(overrideKey);
      }
    }

    for (const personPref of cloudState.personPreferences) {
      for (const sk of personPref.suppressedKeys) {
        const scopedKey = sk.startsWith(`${personPref.personId}:`)
          ? sk
          : `${personPref.personId}:${sk}`;
        if (!knownSuppressed.has(scopedKey) && !knownSuppressed.has(sk)) {
          correctionsToApply.push(
            ProfileCorrectionPayloadSchema.parse({
              kind: "profile_correction",
              itemId: `reconcile-${randomUUID()}`,
              occurredAt: nowIso,
              reason: "forgotten",
              targetKind: "preference",
              subjectId: personPref.personId,
              preferenceKey: sk,
            }),
          );
          knownSuppressed.add(scopedKey);
        }
      }

      await this.deps.storage.upsertPersonPreferenceWatermark?.({
        personId: personPref.personId,
        lastPushedRevision: personPref.projectionRevision,
        suppressedKeys: [...personPref.suppressedKeys],
        updatedAt: nowIso,
      });
    }

    for (const correction of correctionsToApply) {
      await this.learner.ingestMemoryOnlyInboxItem(correction);
    }

    await this.deps.storage.upsertOrganizerProfileWatermark?.({
      lastPushedProfileRevision: Math.max(
        watermark?.lastPushedProfileRevision ?? 0,
        cloudState.derivedSnapshot?.profileRevision ?? 0,
      ),
      lastKnownSettingsRevision: Math.max(
        watermark?.lastKnownSettingsRevision ?? 0,
        cloudState.explicitSettings.settingsRevision,
      ),
      suppressedKeys: [...knownSuppressed],
      userOverrides: {
        ...(watermark?.userOverrides ?? {}),
        ...cloudState.explicitSettings.userOverrides,
      },
      lastPushedAt: watermark?.lastPushedAt ?? nowIso,
      updatedAt: nowIso,
    });

    this.deps.onProfileSynced?.(cloudState);
    return { appliedSuppressionCount: correctionsToApply.length };
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}
