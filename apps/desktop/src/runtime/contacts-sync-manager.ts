import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface ContactsSyncDeviceEmail {
  value: string;
  type?: string | null;
  isPrimary?: boolean;
}

export interface ContactsSyncDevicePhone {
  value: string;
  canonicalE164?: string | null;
  type?: string | null;
  isPrimary?: boolean;
}

export interface ContactsSyncDeviceAddress {
  street?: string | null;
  city?: string | null;
  region?: string | null;
  postalCode?: string | null;
  country?: string | null;
  type?: string | null;
}

export interface ContactsSyncDeviceContact {
  externalContactId: string;
  providerVersion?: string | null;
  displayName?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  nicknames?: string[];
  emails?: ContactsSyncDeviceEmail[];
  phones?: ContactsSyncDevicePhone[];
  birthday?: string | null;
  organization?: { name?: string | null; title?: string | null } | null;
  addresses?: ContactsSyncDeviceAddress[];
  deleted?: boolean;
  updatedAt?: string | null;
}

export interface ContactsSyncPatchOperation {
  field: "email" | "phone" | "address" | "nickname" | "organization" | "birthday";
  operation: "add" | "update" | "remove";
  value: string;
  previousValue?: string | null;
  label?: string | null;
}

export interface OutboundAppleContactProposal {
  id: string;
  personId: string;
  personName: string;
  targetProvider: string;
  externalContactId: string;
  providerVersion: string | null;
  patchOperations: ContactsSyncPatchOperation[];
  status: string;
  executionKey?: string | null;
}

export interface ContactsSyncNativeAdapter {
  loadFullContacts(): Promise<{
    status: string;
    contacts: ContactsSyncDeviceContact[];
  }>;
  applyContactPatch(input: {
    externalContactId: string;
    executionKey?: string;
    expectedVersion?: string | null;
    patchOperations: ContactsSyncPatchOperation[];
  }): Promise<{
    status: string;
    applied: boolean;
    conflict: boolean;
    deduplicated?: boolean;
    currentVersion: string | null;
    errorCode: string | null;
  }>;
}

export interface ContactsChangeObservation {
  kind: "contacts_change";
  itemId: string;
  occurredAt: string;
  personId?: string;
  displayName: string;
  emails: string[];
  phones: string[];
  birthday?: string;
  relationshipLabel?: string;
  notes?: string;
}

interface PersistedContactsSyncState {
  version: 1;
  syncCursor: string | null;
  hashesByExternalId: Record<string, string>;
  executedKeys: Record<
    string,
    {
      proposalId: string;
      status: "executed" | "conflict" | "failed";
      executedAt: string;
    }
  >;
}

export interface ContactsSyncManagerOptions {
  deviceId: string;
  cloudBaseUrl?: string;
  authToken?: string;
  stateFilePath?: string;
  pollIntervalMs?: number;
  nativeAdapter?: ContactsSyncNativeAdapter;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onContactsChangeObservation?: (observation: ContactsChangeObservation) => Promise<void> | void;
}

export interface ContactsSyncRunResult {
  ok: boolean;
  reason?: string;
  syncedContactsCount: number;
  manualChangesEmittedCount: number;
  outboundExecutedCount: number;
  outboundDeduplicatedCount: number;
  outboundConflictCount: number;
  outboundFailedCount: number;
}

const SIMPLE_EMAIL_REGEX =
  /^(?!.*\.\.)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

/**
 * Normalizes Cloud `pending_inbox_items` payloads (`kind: "contacts_change"`, e.g. from
 * `PATCH /api/mobile/people/[id]` or executed `ContactUpdateProposal` side effects)
 * into `@mnevie/brain-memory`'s strict `ContactsChangePayloadSchema` shape.
 */
export function normalizeCloudContactsChangePayload(raw: {
  itemId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}): ContactsChangeObservation | null {
  const p = raw.payload;
  const itemId = raw.itemId.trim();
  const occurredAt =
    typeof p["occurredAt"] === "string" && p["occurredAt"].trim()
      ? p["occurredAt"].trim()
      : raw.occurredAt;

  if (!itemId || !occurredAt) {
    return null;
  }

  const rawPersonId =
    typeof p["personId"] === "string" && p["personId"].trim()
      ? p["personId"].trim()
      : undefined;

  if (p["kind"] === "contacts_change" && typeof p["displayName"] === "string" && p["displayName"].trim()) {
    const emails = Array.isArray(p["emails"])
      ? p["emails"]
          .filter((e): e is string => typeof e === "string")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => SIMPLE_EMAIL_REGEX.test(e))
      : [];
    const phones = Array.isArray(p["phones"])
      ? p["phones"]
          .filter((ph): ph is string => typeof ph === "string")
          .map((ph) => ph.trim())
          .filter(Boolean)
      : [];
    return {
      kind: "contacts_change",
      itemId,
      occurredAt,
      ...(rawPersonId ? { personId: rawPersonId } : {}),
      displayName: p["displayName"].trim(),
      emails,
      phones,
      ...(typeof p["birthday"] === "string" && p["birthday"].trim()
        ? { birthday: p["birthday"].trim() }
        : {}),
      ...(typeof p["relationshipLabel"] === "string" && p["relationshipLabel"].trim()
        ? { relationshipLabel: p["relationshipLabel"].trim() }
        : {}),
      ...(typeof p["notes"] === "string" && p["notes"].trim()
        ? { notes: p["notes"].trim() }
        : {}),
    };
  }

  if (p["changeType"] === "manual_people_edit") {
    const preferredEmail =
      typeof p["preferredEmail"] === "string" && SIMPLE_EMAIL_REGEX.test(p["preferredEmail"].trim())
        ? p["preferredEmail"].trim().toLowerCase()
        : null;
    const nameCandidate =
      (typeof p["name"] === "string" && p["name"].trim()) ||
      (typeof p["nickname"] === "string" && p["nickname"].trim()) ||
      preferredEmail ||
      (rawPersonId ? `Person ${rawPersonId.slice(0, 8)}` : "Updated Contact");
    const birthday =
      typeof p["birthday"] === "string" && p["birthday"].trim()
        ? p["birthday"].trim()
        : undefined;

    return {
      kind: "contacts_change",
      itemId,
      occurredAt,
      ...(rawPersonId ? { personId: rawPersonId } : {}),
      displayName: nameCandidate,
      emails: preferredEmail ? [preferredEmail] : [],
      phones: [],
      ...(birthday ? { birthday } : {}),
    };
  }

  if (p["changeType"] === "outbound_contact_update_executed") {
    const patches = Array.isArray(p["patches"])
      ? (p["patches"] as Array<Record<string, unknown>>)
      : [];
    const emails: string[] = [];
    const phones: string[] = [];
    let birthday: string | undefined;
    for (const patch of patches) {
      if (patch["operation"] === "remove") continue;
      const val = typeof patch["value"] === "string" ? patch["value"].trim() : "";
      if (!val) continue;
      if (patch["field"] === "email" && SIMPLE_EMAIL_REGEX.test(val)) {
        emails.push(val.toLowerCase());
      } else if (patch["field"] === "phone") {
        phones.push(val);
      } else if (patch["field"] === "birthday") {
        birthday = val;
      }
    }
    const displayName =
      (typeof p["personName"] === "string" && p["personName"].trim()) ||
      emails[0] ||
      phones[0] ||
      (rawPersonId ? `Person ${rawPersonId.slice(0, 8)}` : "Updated Contact");

    return {
      kind: "contacts_change",
      itemId,
      occurredAt,
      ...(rawPersonId ? { personId: rawPersonId } : {}),
      displayName,
      emails: Array.from(new Set(emails)),
      phones: Array.from(new Set(phones)),
      ...(birthday ? { birthday } : {}),
    };
  }

  return null;
}

export function computeDeviceContactHash(contact: ContactsSyncDeviceContact): string {
  const canonical = {
    displayName: contact.displayName ?? null,
    givenName: contact.givenName ?? null,
    familyName: contact.familyName ?? null,
    nicknames: [...(contact.nicknames ?? [])].sort(),
    emails: [...(contact.emails ?? [])]
      .map((e) => e.value.trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    phones: [...(contact.phones ?? [])]
      .map((p) => p.canonicalE164 ?? p.value.trim())
      .filter(Boolean)
      .sort(),
    birthday: contact.birthday ?? null,
    organization: contact.organization ?? null,
    addresses: contact.addresses ?? [],
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export class ContactsSyncManager {
  private readonly deviceId: string;
  private cloudBaseUrl: string | undefined;
  private authToken: string | undefined;
  private readonly stateFilePath: string | undefined;
  private readonly pollIntervalMs: number;
  private nativeAdapter: ContactsSyncNativeAdapter | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onContactsChangeObservation?: (
    observation: ContactsChangeObservation,
  ) => Promise<void> | void;

  private state: PersistedContactsSyncState = {
    version: 1,
    syncCursor: null,
    hashesByExternalId: {},
    executedKeys: {},
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ContactsSyncRunResult> | null = null;
  private disposed = false;

  constructor(options: ContactsSyncManagerOptions) {
    this.deviceId = options.deviceId;
    this.cloudBaseUrl = options.cloudBaseUrl?.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.stateFilePath = options.stateFilePath;
    this.pollIntervalMs = options.pollIntervalMs ?? 5 * 60_000;
    this.nativeAdapter = options.nativeAdapter;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.onContactsChangeObservation = options.onContactsChangeObservation;
    this.loadState();
  }

  configure(params: {
    cloudBaseUrl?: string | null;
    authToken?: string | null;
    nativeAdapter?: ContactsSyncNativeAdapter;
  }): void {
    if (params.cloudBaseUrl !== undefined) {
      this.cloudBaseUrl = params.cloudBaseUrl?.replace(/\/+$/, "") || undefined;
    }
    if (params.authToken !== undefined) {
      this.authToken = params.authToken || undefined;
    }
    if (params.nativeAdapter !== undefined) {
      this.nativeAdapter = params.nativeAdapter;
    }
  }

  private loadState(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) {
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, "utf8")) as Partial<PersistedContactsSyncState>;
      if (parsed && parsed.version === 1) {
        this.state = {
          version: 1,
          syncCursor: typeof parsed.syncCursor === "string" ? parsed.syncCursor : null,
          hashesByExternalId:
            parsed.hashesByExternalId && typeof parsed.hashesByExternalId === "object"
              ? { ...parsed.hashesByExternalId }
              : {},
          executedKeys:
            parsed.executedKeys && typeof parsed.executedKeys === "object"
              ? { ...parsed.executedKeys }
              : {},
        };
      }
    } catch {
      // Corrupt state falls back cleanly
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFilePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, this.stateFilePath);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  start(): void {
    if (this.disposed || this.timer || this.pollIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.syncNow().catch(() => {});
    }, this.pollIntervalMs);
  }

  isRunning(): boolean {
    return this.timer !== null && !this.disposed;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  onReconnect(): Promise<ContactsSyncRunResult> {
    return this.syncNow();
  }

  async syncNow(): Promise<ContactsSyncRunResult> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const run = this.executeSync().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async executeSync(): Promise<ContactsSyncRunResult> {
    if (this.disposed) {
      return {
        ok: false,
        reason: "disposed",
        syncedContactsCount: 0,
        manualChangesEmittedCount: 0,
        outboundExecutedCount: 0,
        outboundDeduplicatedCount: 0,
        outboundConflictCount: 0,
        outboundFailedCount: 0,
      };
    }

    if (!this.nativeAdapter) {
      return {
        ok: false,
        reason: "native_adapter_unconfigured",
        syncedContactsCount: 0,
        manualChangesEmittedCount: 0,
        outboundExecutedCount: 0,
        outboundDeduplicatedCount: 0,
        outboundConflictCount: 0,
        outboundFailedCount: 0,
      };
    }

    if (!this.cloudBaseUrl || !this.authToken) {
      return {
        ok: false,
        reason: "cloud_session_unconfigured",
        syncedContactsCount: 0,
        manualChangesEmittedCount: 0,
        outboundExecutedCount: 0,
        outboundDeduplicatedCount: 0,
        outboundConflictCount: 0,
        outboundFailedCount: 0,
      };
    }

    const loaded = await this.nativeAdapter.loadFullContacts();
    if (loaded.status !== "authorized") {
      return {
        ok: false,
        reason: `contacts_permission_${loaded.status}`,
        syncedContactsCount: 0,
        manualChangesEmittedCount: 0,
        outboundExecutedCount: 0,
        outboundDeduplicatedCount: 0,
        outboundConflictCount: 0,
        outboundFailedCount: 0,
      };
    }

    const nowIso = new Date(this.now()).toISOString();
    const hadPriorBaseline = Object.keys(this.state.hashesByExternalId).length > 0;
    const nextHashes: Record<string, string> = {};
    const changedContactsForObservation: Array<{
      contact: ContactsSyncDeviceContact;
      hash: string;
    }> = [];

    for (const contact of loaded.contacts) {
      const hash = computeDeviceContactHash(contact);
      nextHashes[contact.externalContactId] = hash;
      const prevHash = this.state.hashesByExternalId[contact.externalContactId];
      if (hadPriorBaseline && prevHash !== undefined && prevHash !== hash) {
        changedContactsForObservation.push({ contact, hash });
      }
    }

    const syncUrl = `${this.cloudBaseUrl}/api/mobile/contacts/sync`;
    const syncRes = await this.fetchImpl(syncUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.authToken}`,
      },
      body: JSON.stringify({
        provider: "apple_contacts",
        deviceId: this.deviceId,
        platform: "macos",
        syncCursor: this.state.syncCursor,
        fullSync: !hadPriorBaseline,
        contacts: loaded.contacts.map((c) => ({
          externalContactId: c.externalContactId,
          providerVersion: c.providerVersion ?? null,
          displayName: c.displayName ?? null,
          givenName: c.givenName ?? null,
          familyName: c.familyName ?? null,
          nicknames: c.nicknames ?? [],
          emails: (c.emails ?? []).map((e) => ({
            value: e.value,
            type: e.type ?? null,
            isPrimary: Boolean(e.isPrimary),
          })),
          phones: (c.phones ?? []).map((p) => ({
            value: p.value,
            canonicalE164: p.canonicalE164 ?? null,
            type: p.type ?? null,
            isPrimary: Boolean(p.isPrimary),
          })),
          birthday: c.birthday ?? null,
          organization: c.organization ?? null,
          addresses: c.addresses ?? [],
          deleted: Boolean(c.deleted),
          updatedAt: c.updatedAt ?? nowIso,
        })),
      }),
    });

    if (!syncRes.ok) {
      return {
        ok: false,
        reason: `cloud_sync_http_${syncRes.status}`,
        syncedContactsCount: 0,
        manualChangesEmittedCount: 0,
        outboundExecutedCount: 0,
        outboundDeduplicatedCount: 0,
        outboundConflictCount: 0,
        outboundFailedCount: 0,
      };
    }

    const syncData = (await syncRes.json()) as {
      nextSyncCursor?: string;
      updatedPeople?: Array<{ personId: string; externalContactId: string }>;
      pendingOutboundProposals?: OutboundAppleContactProposal[];
    };

    const personIdByExternalId = new Map<string, string>();
    for (const p of syncData.updatedPeople ?? []) {
      personIdByExternalId.set(p.externalContactId, p.personId);
    }

    let manualChangesEmittedCount = 0;
    if (this.onContactsChangeObservation) {
      for (const { contact, hash } of changedContactsForObservation) {
        const displayName =
          contact.displayName?.trim() ||
          [contact.givenName, contact.familyName].filter(Boolean).join(" ").trim() ||
          contact.nicknames?.[0]?.trim() ||
          contact.organization?.name?.trim() ||
          "Contact";
        const emails = (contact.emails ?? [])
          .map((e) => e.value.trim().toLowerCase())
          .filter((e) => SIMPLE_EMAIL_REGEX.test(e));
        const phones = (contact.phones ?? [])
          .map((p) => (p.canonicalE164 ?? p.value).trim())
          .filter(Boolean);
        const personId = personIdByExternalId.get(contact.externalContactId);
        await this.onContactsChangeObservation({
          kind: "contacts_change",
          itemId: `apple_contacts_edit:${contact.externalContactId}:${hash.slice(0, 12)}`,
          occurredAt: nowIso,
          ...(personId ? { personId } : {}),
          displayName,
          emails,
          phones,
          ...(contact.birthday ? { birthday: contact.birthday } : {}),
        });
        manualChangesEmittedCount += 1;
      }
    }

    this.state.hashesByExternalId = nextHashes;
    if (syncData.nextSyncCursor) {
      this.state.syncCursor = syncData.nextSyncCursor;
    }

    let outboundExecutedCount = 0;
    let outboundDeduplicatedCount = 0;
    let outboundConflictCount = 0;
    let outboundFailedCount = 0;

    for (const proposal of syncData.pendingOutboundProposals ?? []) {
      if (proposal.targetProvider !== "apple_contacts") continue;
      const execKey =
        proposal.executionKey?.trim() || `contact_update:${proposal.id}:apple_contacts`;
      const prior = this.state.executedKeys[execKey];

      let resultStatus: "executed" | "conflict" | "failed";
      let currentVersion: string | null = null;
      let errorCode: string | null = null;

      if (prior?.status === "executed") {
        resultStatus = "executed";
        outboundDeduplicatedCount += 1;
      } else {
        const patchResult = await this.nativeAdapter.applyContactPatch({
          externalContactId: proposal.externalContactId,
          executionKey: execKey,
          expectedVersion: proposal.providerVersion,
          patchOperations: proposal.patchOperations,
        });
        currentVersion = patchResult.currentVersion;
        errorCode = patchResult.errorCode;
        if (patchResult.applied) {
          resultStatus = "executed";
          if (patchResult.deduplicated) {
            outboundDeduplicatedCount += 1;
          } else {
            outboundExecutedCount += 1;
          }
          this.state.executedKeys[execKey] = {
            proposalId: proposal.id,
            status: "executed",
            executedAt: nowIso,
          };
        } else if (patchResult.conflict) {
          resultStatus = "conflict";
          outboundConflictCount += 1;
        } else {
          resultStatus = "failed";
          outboundFailedCount += 1;
        }
      }

      // Report outcome back to Cloud Organizer with executionKey for idempotent reconciliation.
      await this.fetchImpl(
        `${this.cloudBaseUrl}/api/mobile/contacts/proposals/${proposal.id}/native-result`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.authToken}`,
          },
          body: JSON.stringify({
            status: resultStatus,
            executionKey: execKey,
            ...(currentVersion ? { receipt: { providerVersion: currentVersion } } : {}),
            ...(errorCode ? { errorMessage: errorCode } : {}),
          }),
        },
      ).catch(() => {});
    }

    // Refresh hashes if any outbound patches mutated macOS Contacts so next poll doesn't treat our own patch as a manual edit.
    if (outboundExecutedCount > 0) {
      const refreshed = await this.nativeAdapter.loadFullContacts().catch(() => null);
      if (refreshed && refreshed.status === "authorized") {
        for (const c of refreshed.contacts) {
          this.state.hashesByExternalId[c.externalContactId] = computeDeviceContactHash(c);
        }
      }
    }

    this.persistState();

    return {
      ok: true,
      syncedContactsCount: loaded.contacts.length,
      manualChangesEmittedCount,
      outboundExecutedCount,
      outboundDeduplicatedCount,
      outboundConflictCount,
      outboundFailedCount,
    };
  }
}
