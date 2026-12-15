import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type AuditAction =
  | "appliance.claim_attempt"
  | "appliance.claimed"
  | "appliance.claim_rejected"
  | "appliance.setup_code_issued"
  | "appliance.setup_code_revoked"
  | "appliance.lan_config_updated"
  | "appliance.tls_certificate_issued"
  | "appliance.tls_certificate_renewed"
  | "appliance.tls_certificate_failed"
  | "appliance.update_applied"
  | "profile.slot_reserved"
  | "profile.created"
  | "profile.role_changed"
  | "profile.admin_transferred"
  | "profile.last_admin_console_recovered"
  | "profile.invitation_created"
  | "profile.invitation_redeemed"
  | "profile.invitation_revoked"
  | "profile.removal_started"
  | "profile.removed"
  | "profile.runtime_stopped"
  | "profile.runtime_restarted"
  | "profile.runtime_quarantined"
  | "migration.started"
  | "migration.committed"
  | "migration.rolled_back"
  | "local_mcp.suspended"
  | "local_mcp.resumed"
  | "local_mcp.revoked"
  | "local_mcp.shutdown_family_mode";

export type AuditOutcome = "success" | "denied" | "failed";

export type AuditMetadataPrimitive = string | number | boolean | null;
export type AuditMetadata = Record<string, AuditMetadataPrimitive>;

export interface AuditLogEntry {
  schemaVersion: 1;
  id: string;
  timestamp: string;
  actorProfileId: string;
  targetProfileId?: string;
  action: AuditAction | string;
  outcome: AuditOutcome;
  metadata: AuditMetadata;
}

export interface AppendAuditEntryInput {
  actorProfileId: string;
  targetProfileId?: string;
  action: AuditAction | string;
  outcome: AuditOutcome;
  metadata?: Record<string, unknown>;
}

export interface ReadAuditEntriesOptions {
  limit?: number;
  action?: string;
  actorProfileId?: string;
  targetProfileId?: string;
}

export interface AuditLogOptions {
  baseDir: string;
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

export const DEFAULT_AUDIT_MAX_ENTRIES = 5_000;
export const DEFAULT_AUDIT_MAX_BYTES = 4 * 1024 * 1024;

const FORBIDDEN_METADATA_KEY_RE =
  /(password|passwd|secret|token|cookie|credential|private.?key|dek|passphrase|auth.?header|authorization|bearer|user.?code|device.?code|setup.?code|proof|email|phone|message|body|content|text|filename|file.?name|file.?path|filepath|path|subject|contact)/i;

const EMAIL_VALUE_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PATH_VALUE_RE = /(?:^|[\s"'`])(?:\/(?:Users|home|var|etc|tmp|Volumes|mnt|opt|srv)\/|[A-Za-z]:\\)/;
const JWT_OR_SECRET_RE = /(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|Bearer\s+\S+)/i;

function sanitizeMetadataValue(key: string, value: unknown): AuditMetadataPrimitive | undefined {
  if (FORBIDDEN_METADATA_KEY_RE.test(key)) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      EMAIL_VALUE_RE.test(trimmed) ||
      PATH_VALUE_RE.test(trimmed) ||
      JWT_OR_SECRET_RE.test(trimmed)
    ) {
      return "[redacted]";
    }
    // Bound arbitrary metadata strings to keep entries compact and content-free.
    return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
  }
  return undefined;
}

/**
 * Strips any sensitive keys or content-bearing values (credentials, emails,
 * message content, private filenames/paths) from audit metadata so the audit
 * log remains strictly content-free (ADR 008).
 */
export function sanitizeAuditMetadata(raw?: Record<string, unknown>): AuditMetadata {
  if (!raw) {
    return {};
  }
  const clean: AuditMetadata = {};
  for (const [key, value] of Object.entries(raw)) {
    const safeVal = sanitizeMetadataValue(key, value);
    if (safeVal !== undefined) {
      clean[key] = safeVal;
    }
  }
  return clean;
}

function writeFileAtomicFsync0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore secondary close failure.
      }
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * Bounded, 0600 JSONL audit log at `<baseDir>/audit/audit.jsonl`.
 * Strictly content-free: never persists credentials, message content, private
 * filenames, or email addresses.
 */
export class AuditLog {
  readonly filePath: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(options: AuditLogOptions) {
    const auditDir = path.join(path.resolve(options.baseDir), "audit");
    this.filePath = path.join(auditDir, "audit.jsonl");
    this.maxEntries = Math.max(10, options.maxEntries ?? DEFAULT_AUDIT_MAX_ENTRIES);
    this.maxBytes = Math.max(4096, options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES);
    this.now = options.now ?? (() => Date.now());
  }

  append(input: AppendAuditEntryInput): AuditLogEntry {
    const entry: AuditLogEntry = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      timestamp: new Date(this.now()).toISOString(),
      actorProfileId: input.actorProfileId.trim() || "system",
      ...(input.targetProfileId ? { targetProfileId: input.targetProfileId.trim() } : {}),
      action: input.action,
      outcome: input.outcome,
      metadata: sanitizeAuditMetadata(input.metadata),
    };

    const existingLines = this.readRawLines();
    existingLines.push(JSON.stringify(entry));

    // Enforce bounded entry count and byte ceiling, preserving newest records.
    while (existingLines.length > this.maxEntries) {
      existingLines.shift();
    }
    let payload = `${existingLines.join("\n")}\n`;
    while (Buffer.byteLength(payload, "utf8") > this.maxBytes && existingLines.length > 1) {
      existingLines.shift();
      payload = `${existingLines.join("\n")}\n`;
    }

    writeFileAtomicFsync0600(this.filePath, payload);
    return entry;
  }

  readEntries(options: ReadAuditEntriesOptions = {}): AuditLogEntry[] {
    const lines = this.readRawLines();
    const entries: AuditLogEntry[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Partial<AuditLogEntry>;
        if (
          parsed &&
          parsed.schemaVersion === 1 &&
          typeof parsed.timestamp === "string" &&
          typeof parsed.actorProfileId === "string" &&
          typeof parsed.action === "string" &&
          (parsed.outcome === "success" ||
            parsed.outcome === "denied" ||
            parsed.outcome === "failed")
        ) {
          if (options.action && parsed.action !== options.action) continue;
          if (options.actorProfileId && parsed.actorProfileId !== options.actorProfileId) continue;
          if (options.targetProfileId && parsed.targetProfileId !== options.targetProfileId) continue;
          entries.push({
            schemaVersion: 1,
            id: typeof parsed.id === "string" ? parsed.id : "",
            timestamp: parsed.timestamp,
            actorProfileId: parsed.actorProfileId,
            ...(typeof parsed.targetProfileId === "string"
              ? { targetProfileId: parsed.targetProfileId }
              : {}),
            action: parsed.action,
            outcome: parsed.outcome,
            metadata:
              parsed.metadata && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
                ? (parsed.metadata as AuditMetadata)
                : {},
          });
        }
      } catch {
        // Ignore malformed tail lines.
      }
    }
    if (options.limit !== undefined && options.limit > 0 && entries.length > options.limit) {
      return entries.slice(entries.length - options.limit);
    }
    return entries;
  }

  private readRawLines(): string[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
}
