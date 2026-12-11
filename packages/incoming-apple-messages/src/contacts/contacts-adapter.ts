import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getPermissionSettingsUrl, getPlatformKind } from "@mnevie/connector-kit/platform";
import type { TextingContactRecord } from "../mapper/texting-to-ingest.js";
import type { ContactsPermissionStatus } from "../types.js";

export type { ContactsPermissionStatus };

export interface ContactsLoadResult {
  status: ContactsPermissionStatus;
  contacts: TextingContactRecord[];
}

export interface FullDeviceContactEmail {
  value: string;
  type: string | null;
  isPrimary: boolean;
}

export interface FullDeviceContactPhone {
  value: string;
  canonicalE164: string | null;
  type: string | null;
  isPrimary: boolean;
}

export interface FullDeviceContactOrganization {
  name: string | null;
  title: string | null;
}

export interface FullDeviceContactAddress {
  street: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
  type: string | null;
}

export interface FullDeviceContactRecord {
  externalContactId: string;
  providerVersion: string | null;
  displayName: string | null;
  givenName: string | null;
  familyName: string | null;
  nicknames: string[];
  emails: FullDeviceContactEmail[];
  phones: FullDeviceContactPhone[];
  birthday: string | null;
  organization: FullDeviceContactOrganization | null;
  addresses: FullDeviceContactAddress[];
}

export interface FullContactsLoadResult {
  status: ContactsPermissionStatus;
  contacts: FullDeviceContactRecord[];
}

export interface AppleContactPatchOperation {
  field: "email" | "phone" | "address" | "nickname" | "organization" | "birthday";
  operation: "add" | "update" | "remove";
  value: string;
  previousValue?: string | null;
  label?: string | null;
}

export interface ApplyContactPatchInput {
  externalContactId: string;
  executionKey?: string;
  expectedVersion?: string | null;
  patchOperations: AppleContactPatchOperation[];
}

export interface ApplyContactPatchResult {
  status: ContactsPermissionStatus;
  applied: boolean;
  conflict: boolean;
  deduplicated: boolean;
  currentVersion: string | null;
  errorCode: string | null;
}

export interface ContactsLookupPort {
  getAuthorizationStatus(): Promise<ContactsPermissionStatus>;
  requestAccess(): Promise<ContactsPermissionStatus>;
  loadContacts(): Promise<ContactsLoadResult>;
  getSettingsUrl(): string | null;
  getLastErrorDetail?(): string | null;
}

export type ContactsErrorDetail =
  | "platform_unsupported"
  | "helper_missing"
  | "helper_timeout"
  | "helper_crashed"
  | "helper_invalid_json"
  | "helper_exec_failed";

export type ContactsHelperFlag =
  | "--status"
  | "--request"
  | "--fetch"
  | "--fetch-full"
  | "--apply-patch";

export type ContactsCommandRunner = (
  binaryPath: string,
  args: readonly ContactsHelperFlag[],
  timeoutMs: number,
  stdinJson?: string,
) => Promise<{ stdout: string; stderr: string }>;

const E164_MIN_7_DIGITS_REGEX = /^\+[1-9]\d{6,14}$/;
const DEFAULT_STATUS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_PATCH_TIMEOUT_MS = 15_000;

const HelperContactSchema = z
  .object({
    externalId: z.string().min(1),
    displayName: z.string().nullable().optional(),
    phones: z.array(z.string()).default([]),
    emails: z.array(z.string()).default([]),
  })
  .strict();

const HelperFullEmailSchema = z
  .object({
    value: z.string(),
    type: z.string().nullable().optional(),
    isPrimary: z.boolean().default(false),
  })
  .strict();

const HelperFullPhoneSchema = z
  .object({
    value: z.string(),
    type: z.string().nullable().optional(),
    isPrimary: z.boolean().default(false),
  })
  .strict();

const HelperFullOrganizationSchema = z
  .object({
    name: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
  })
  .strict();

const HelperFullAddressSchema = z
  .object({
    street: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
    region: z.string().nullable().optional(),
    postalCode: z.string().nullable().optional(),
    country: z.string().nullable().optional(),
    type: z.string().nullable().optional(),
  })
  .strict();

const HelperFullContactSchema = z
  .object({
    externalContactId: z.string().min(1),
    providerVersion: z.string().nullable().optional(),
    displayName: z.string().nullable().optional(),
    givenName: z.string().nullable().optional(),
    familyName: z.string().nullable().optional(),
    nicknames: z.array(z.string()).default([]),
    emails: z.array(HelperFullEmailSchema).default([]),
    phones: z.array(HelperFullPhoneSchema).default([]),
    birthday: z.string().nullable().optional(),
    organization: HelperFullOrganizationSchema.nullable().optional(),
    addresses: z.array(HelperFullAddressSchema).default([]),
  })
  .strict();

const HelperOutputSchema = z
  .object({
    status: z.enum(["authorized", "denied", "restricted", "not_determined"]),
    contacts: z.array(HelperContactSchema).optional(),
    fullContacts: z.array(HelperFullContactSchema).optional(),
  })
  .strict();

const HelperPatchOutputSchema = z
  .object({
    status: z.enum(["authorized", "denied", "restricted", "not_determined", "unavailable"]),
    applied: z.boolean(),
    conflict: z.boolean(),
    currentVersion: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export function normalizeContactPhone(
  rawPhone: string,
  defaultCountryCode: string | null = "1",
): string | null {
  let cleaned = rawPhone.trim();
  if (!cleaned) return null;
  if (cleaned.toLowerCase().startsWith("tel:")) {
    cleaned = cleaned.slice(4).trim();
  }
  const hasPlus = cleaned.startsWith("+");
  let digits = cleaned.replace(/\D/g, "");
  if (!digits) return null;

  if (!hasPlus && cleaned.startsWith("00") && digits.length > 2) {
    digits = digits.slice(2);
    const candidate = `+${digits}`;
    return E164_MIN_7_DIGITS_REGEX.test(candidate) ? candidate : null;
  }

  if (hasPlus) {
    const candidate = `+${digits}`;
    return E164_MIN_7_DIGITS_REGEX.test(candidate) ? candidate : null;
  }

  if (defaultCountryCode === "1") {
    if (digits.length === 10 && /^[2-9]\d{9}$/.test(digits)) {
      const candidate = `+1${digits}`;
      return E164_MIN_7_DIGITS_REGEX.test(candidate) ? candidate : null;
    }
    if (digits.length === 11 && /^1[2-9]\d{9}$/.test(digits)) {
      const candidate = `+${digits}`;
      return E164_MIN_7_DIGITS_REGEX.test(candidate) ? candidate : null;
    }
  } else if (defaultCountryCode && /^[1-9]\d{0,2}$/.test(defaultCountryCode)) {
    const candidate = `+${defaultCountryCode}${digits}`;
    return E164_MIN_7_DIGITS_REGEX.test(candidate) ? candidate : null;
  }

  return null;
}

function normalizeContactEmail(rawEmail: string): string | null {
  const trimmed = rawEmail.trim().toLowerCase();
  if (!trimmed || !trimmed.includes("@") || /\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizeHelperContacts(
  rawContacts: ReadonlyArray<z.infer<typeof HelperContactSchema>>,
  defaultCountryCode: string | null,
): TextingContactRecord[] {
  const out: TextingContactRecord[] = [];
  for (const item of rawContacts) {
    const phonesSet = new Set<string>();
    for (const phone of item.phones) {
      const normalized = normalizeContactPhone(phone, defaultCountryCode);
      if (normalized) {
        phonesSet.add(normalized);
      }
    }
    const emailsSet = new Set<string>();
    for (const email of item.emails) {
      const normalized = normalizeContactEmail(email);
      if (normalized) {
        emailsSet.add(normalized);
      }
    }
    if (phonesSet.size === 0 && emailsSet.size === 0) {
      continue;
    }
    const cleanName = item.displayName?.trim();
    out.push({
      externalId: item.externalId.trim(),
      ...(cleanName ? { displayName: cleanName } : {}),
      phones: [...phonesSet],
      emails: [...emailsSet],
    });
  }
  return out;
}

function normalizeFullHelperContacts(
  rawContacts: ReadonlyArray<z.infer<typeof HelperFullContactSchema>>,
  defaultCountryCode: string | null,
): FullDeviceContactRecord[] {
  const out: FullDeviceContactRecord[] = [];
  for (const item of rawContacts) {
    const seenEmails = new Set<string>();
    const emails: FullDeviceContactEmail[] = [];
    for (const e of item.emails) {
      const norm = normalizeContactEmail(e.value);
      if (!norm || seenEmails.has(norm)) continue;
      seenEmails.add(norm);
      emails.push({
        value: norm,
        type: e.type?.trim() || null,
        isPrimary: e.isPrimary,
      });
    }

    const seenPhones = new Set<string>();
    const phones: FullDeviceContactPhone[] = [];
    for (const p of item.phones) {
      const rawVal = p.value.trim();
      if (!rawVal) continue;
      const canonical = normalizeContactPhone(rawVal, defaultCountryCode);
      const dedupeKey = canonical ?? rawVal;
      if (seenPhones.has(dedupeKey)) continue;
      seenPhones.add(dedupeKey);
      phones.push({
        value: rawVal,
        canonicalE164: canonical,
        type: p.type?.trim() || null,
        isPrimary: p.isPrimary,
      });
    }

    const nicknames = Array.from(
      new Set(item.nicknames.map((n) => n.trim()).filter((n) => n.length > 0)),
    );

    const org =
      item.organization && (item.organization.name?.trim() || item.organization.title?.trim())
        ? {
            name: item.organization.name?.trim() || null,
            title: item.organization.title?.trim() || null,
          }
        : null;

    const addresses: FullDeviceContactAddress[] = item.addresses.map((a) => ({
      street: a.street?.trim() || null,
      city: a.city?.trim() || null,
      region: a.region?.trim() || null,
      postalCode: a.postalCode?.trim() || null,
      country: a.country?.trim() || null,
      type: a.type?.trim() || null,
    }));

    // Retain contacts even when phones AND emails are both empty (e.g., name + birthday).
    out.push({
      externalContactId: item.externalContactId.trim(),
      providerVersion: item.providerVersion?.trim() || null,
      displayName: item.displayName?.trim() || null,
      givenName: item.givenName?.trim() || null,
      familyName: item.familyName?.trim() || null,
      nicknames,
      emails,
      phones,
      birthday: item.birthday?.trim() || null,
      organization: org,
      addresses,
    });
  }
  return out;
}

export function resolveContactsHelperPath(options: {
  explicitPath?: string;
  resourcesPath?: string | null;
} = {}): string | null {
  if (options.explicitPath) {
    return fs.existsSync(options.explicitPath) ? options.explicitPath : null;
  }

  const resourcesPath =
    options.resourcesPath !== undefined
      ? options.resourcesPath
      : (process as { resourcesPath?: string }).resourcesPath;

  const candidates: string[] = [];
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    candidates.push(path.join(resourcesPath, "native", "mnevie-contacts-helper"));
  }
  candidates.push(
    fileURLToPath(new URL("../../dist/native/mnevie-contacts-helper", import.meta.url)),
    fileURLToPath(new URL("../native/mnevie-contacts-helper", import.meta.url)),
    path.resolve("dist", "native", "mnevie-contacts-helper"),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function defaultContactsCommandRunner(
  binaryPath: string,
  args: readonly ContactsHelperFlag[],
  timeoutMs: number,
  stdinJson?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binaryPath,
      [...args],
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
    if (stdinJson !== undefined && child.stdin) {
      child.stdin.write(stdinJson);
      child.stdin.end();
    }
  });
}

export interface MacOsContactsAdapterOptions {
  helperPath?: string;
  resourcesPath?: string | null;
  platformKind?: string;
  defaultCountryCode?: string | null;
  runHelper?: ContactsCommandRunner;
  statusTimeoutMs?: number;
  requestTimeoutMs?: number;
  fetchTimeoutMs?: number;
  patchTimeoutMs?: number;
  executionLedgerPath?: string;
}

function classifyHelperExecError(err: unknown): ContactsErrorDetail {
  if (err && typeof err === "object") {
    const rec = err as { killed?: unknown; signal?: unknown; code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? rec.code : "";
    const signal = typeof rec.signal === "string" ? rec.signal : "";
    const message = typeof rec.message === "string" ? rec.message : "";
    if (rec.killed === true || code === "ETIMEDOUT" || /timed?\s*out/i.test(message)) {
      return "helper_timeout";
    }
    if (signal.length > 0 || /SIGABRT|SIGSEGV|SIGKILL|abort|crash/i.test(message)) {
      return "helper_crashed";
    }
    if (code === "ENOENT") {
      return "helper_missing";
    }
  } else if (typeof err === "string") {
    if (/timed?\s*out/i.test(err)) {
      return "helper_timeout";
    }
    if (/SIGABRT|SIGSEGV|SIGKILL|abort|crash/i.test(err)) {
      return "helper_crashed";
    }
  }
  return "helper_exec_failed";
}

export class MacOsContactsAdapter implements ContactsLookupPort {
  private readonly explicitHelperPath?: string;
  private readonly resourcesPath?: string | null;
  private readonly platformKind?: string;
  private readonly defaultCountryCode: string | null;
  private readonly runHelper: ContactsCommandRunner;
  private readonly hasCustomRunner: boolean;
  private readonly statusTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly patchTimeoutMs: number;
  private readonly executionLedgerPath?: string;
  private readonly executedKeys = new Map<string, { currentVersion: string | null }>();
  private lastErrorDetail: ContactsErrorDetail | null = null;

  constructor(options: MacOsContactsAdapterOptions = {}) {
    this.explicitHelperPath = options.helperPath;
    this.resourcesPath = options.resourcesPath;
    this.platformKind = options.platformKind;
    this.defaultCountryCode =
      options.defaultCountryCode === undefined ? "1" : options.defaultCountryCode;
    this.hasCustomRunner = Boolean(options.runHelper);
    this.runHelper = options.runHelper ?? defaultContactsCommandRunner;
    this.statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.patchTimeoutMs = options.patchTimeoutMs ?? DEFAULT_PATCH_TIMEOUT_MS;
    this.executionLedgerPath = options.executionLedgerPath;
    this.loadExecutionLedger();
  }

  private loadExecutionLedger(): void {
    if (!this.executionLedgerPath || !fs.existsSync(this.executionLedgerPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.executionLedgerPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === "object" && "currentVersion" in v) {
            const ver = (v as { currentVersion?: unknown }).currentVersion;
            this.executedKeys.set(k, { currentVersion: typeof ver === "string" ? ver : null });
          }
        }
      }
    } catch {
      // Corrupt ledger falls back to empty map
    }
  }

  private persistExecutionKey(executionKey: string, currentVersion: string | null): void {
    this.executedKeys.set(executionKey, { currentVersion });
    if (!this.executionLedgerPath) return;
    const obj: Record<string, { currentVersion: string | null }> = {};
    for (const [k, v] of this.executedKeys.entries()) {
      obj[k] = v;
    }
    fs.mkdirSync(path.dirname(this.executionLedgerPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.executionLedgerPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.executionLedgerPath);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  private getEffectivePlatform(): string {
    return this.platformKind ?? getPlatformKind();
  }

  getSettingsUrl(): string | null {
    return getPermissionSettingsUrl("contacts", "macos");
  }

  getLastErrorDetail(): string | null {
    return this.lastErrorDetail;
  }

  private resolveBinary(): string | null {
    if (this.getEffectivePlatform() !== "macos") {
      this.lastErrorDetail = "platform_unsupported";
      return null;
    }
    if (this.explicitHelperPath) {
      if (this.hasCustomRunner) {
        return this.explicitHelperPath;
      }
      if (fs.existsSync(this.explicitHelperPath)) {
        return this.explicitHelperPath;
      }
      this.lastErrorDetail = "helper_missing";
      return null;
    }
    const resolved = resolveContactsHelperPath({
      resourcesPath: this.resourcesPath,
    });
    if (!resolved) {
      this.lastErrorDetail = "helper_missing";
    }
    return resolved;
  }

  private async invokeHelper(
    flag: ContactsHelperFlag,
    timeoutMs: number,
  ): Promise<z.infer<typeof HelperOutputSchema> | null> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return null;
    }
    try {
      const { stdout } = await this.runHelper(binaryPath, [flag], timeoutMs);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stdout);
      } catch {
        this.lastErrorDetail = "helper_invalid_json";
        return null;
      }
      const validated = HelperOutputSchema.safeParse(parsedJson);
      if (!validated.success) {
        this.lastErrorDetail = "helper_invalid_json";
        return null;
      }
      this.lastErrorDetail = null;
      return validated.data;
    } catch (err) {
      this.lastErrorDetail = classifyHelperExecError(err);
      return null;
    }
  }

  async getAuthorizationStatus(): Promise<ContactsPermissionStatus> {
    const output = await this.invokeHelper("--status", this.statusTimeoutMs);
    return output ? output.status : "unavailable";
  }

  async requestAccess(): Promise<ContactsPermissionStatus> {
    const output = await this.invokeHelper("--request", this.requestTimeoutMs);
    return output ? output.status : "unavailable";
  }

  async loadContacts(): Promise<ContactsLoadResult> {
    const status = await this.getAuthorizationStatus();
    if (status !== "authorized") {
      return { status, contacts: [] };
    }
    const output = await this.invokeHelper("--fetch", this.fetchTimeoutMs);
    if (!output) {
      return { status: "unavailable", contacts: [] };
    }
    if (output.status !== "authorized") {
      return { status: output.status, contacts: [] };
    }
    const normalized = normalizeHelperContacts(
      output.contacts ?? [],
      this.defaultCountryCode,
    );
    return {
      status: "authorized",
      contacts: normalized,
    };
  }

  async loadFullContacts(): Promise<FullContactsLoadResult> {
    const status = await this.getAuthorizationStatus();
    if (status !== "authorized") {
      return { status, contacts: [] };
    }
    const output = await this.invokeHelper("--fetch-full", this.fetchTimeoutMs);
    if (!output) {
      return { status: "unavailable", contacts: [] };
    }
    if (output.status !== "authorized") {
      return { status: output.status, contacts: [] };
    }
    const normalized = normalizeFullHelperContacts(
      output.fullContacts ?? [],
      this.defaultCountryCode,
    );
    return {
      status: "authorized",
      contacts: normalized,
    };
  }

  async applyContactPatch(input: ApplyContactPatchInput): Promise<ApplyContactPatchResult> {
    const execKey = input.executionKey?.trim();
    if (execKey && this.executedKeys.has(execKey)) {
      const cached = this.executedKeys.get(execKey)!;
      return {
        status: "authorized",
        applied: true,
        conflict: false,
        deduplicated: true,
        currentVersion: cached.currentVersion,
        errorCode: null,
      };
    }

    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return {
        status: "unavailable",
        applied: false,
        conflict: false,
        deduplicated: false,
        currentVersion: null,
        errorCode: "helper_unavailable",
      };
    }

    try {
      const { stdout } = await this.runHelper(
        binaryPath,
        ["--apply-patch"],
        this.patchTimeoutMs,
        JSON.stringify(input),
      );
      const parsedJson = JSON.parse(stdout) as unknown;
      const validated = HelperPatchOutputSchema.safeParse(parsedJson);
      if (!validated.success) {
        return {
          status: "unavailable",
          applied: false,
          conflict: false,
          deduplicated: false,
          currentVersion: null,
          errorCode: "invalid_helper_response",
        };
      }

      const data = validated.data;
      if (data.applied && execKey) {
        this.persistExecutionKey(execKey, data.currentVersion ?? null);
      }

      return {
        status: data.status,
        applied: data.applied,
        conflict: data.conflict,
        deduplicated: false,
        currentVersion: data.currentVersion ?? null,
        errorCode: data.errorCode ?? null,
      };
    } catch {
      return {
        status: "unavailable",
        applied: false,
        conflict: false,
        deduplicated: false,
        currentVersion: null,
        errorCode: "helper_exec_failed",
      };
    }
  }
}
