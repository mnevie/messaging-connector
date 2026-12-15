import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPlatformKind, type PlatformKind } from "@mnevie/connector-kit/platform";
import { writeFileAtomicSync0600 } from "../daemon/profile-store.js";
import { DESKTOP_CONNECTOR_VERSION } from "../runtime/app-version.js";

// ============================================================================
// Constants & Types (Pure Node.js — ZERO Electron imports!)
// ============================================================================

export const UPDATER_STATUS_FILENAME = "updater-status.json";
export const UPDATE_WINDOW_FILENAME = "update-window.json";
export const ACTIVE_RELEASE_POINTER_FILENAME = "active-release.json";
export const SUPPORTED_UPDATER_PROTOCOL_VERSION = "2.0";

export type ReleasePlatformOs = "linux" | "darwin" | "win32";
export type ReleasePlatformArch = "amd64" | "arm64";
export type ReleaseArtifactFormat = "tar.gz" | "oci" | "binary" | "mjs";

export interface ReleaseArtifactEntry {
  os: ReleasePlatformOs;
  arch: ReleasePlatformArch;
  url: string;
  sha256: string;
  sizeBytes: number;
  format: ReleaseArtifactFormat;
}

export interface ReleaseManifest {
  schemaVersion: 1;
  version: string;
  publishedAtIso: string;
  channel: "stable" | "beta";
  minCompatibleSchemaVersion: number;
  protocolVersion: string;
  artifacts: ReleaseArtifactEntry[];
  notesSummary?: string;
}

export interface SignedReleaseManifest {
  manifest: ReleaseManifest;
  keyId: string;
  signatureB64Url: string;
}

export interface MaintenanceWindowConfig {
  startHourUtc: number;
  durationHours: number;
  autoApply: boolean;
  updatedAtIso?: string;
}

export type UpdaterLifecycleStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  | "applying"
  | "up_to_date"
  | "deferred_window"
  | "error";

export interface UpdaterStatusRecord {
  schemaVersion: 1;
  daemonVersion: string;
  updaterVersion: string;
  status: UpdaterLifecycleStatus;
  availableVersion: string | null;
  lastCheckAtIso: string | null;
  lastAppliedVersion: string | null;
  lastAppliedAtIso: string | null;
  missedWindowsCount: number;
  lastMissedWindowAtIso: string | null;
  failedDaemonStartupCount: number;
  brokenVersion: string | null;
  lastFailureReport: string | null;
  updatedAtIso: string;
}

export interface ActiveReleasePointer {
  schemaVersion: 1;
  version: string;
  artifactPath: string;
  sha256: string;
  appliedAtIso: string;
}

export interface DrainDaemonResult {
  drained: boolean;
  captureDrained: boolean;
  cursorsFlushed: boolean;
  leasesReleased: boolean;
  sqliteCheckpointed: boolean;
}

export interface DaemonLifecycleAdapter {
  drain(): Promise<DrainDaemonResult>;
  stop(): Promise<void>;
  swapRelease(params: {
    version: string;
    stagedArtifactPath: string;
    sha256: string;
    format: ReleaseArtifactFormat;
  }): Promise<{ activeArtifactPath: string }>;
  start(params: { version: string; activeArtifactPath: string }): Promise<void>;
  healthCheck(params: {
    version: string;
    activeArtifactPath: string;
  }): Promise<{ healthy: boolean; reason?: string }>;
}

export class ForwardOnlyUpdaterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ForwardOnlyUpdaterError";
    this.code = code;
  }
}

// ============================================================================
// Pure Semver, Platform, Canonical Signing & Maintenance Window Helpers
// ============================================================================

export function parseSemver(raw: string): { major: number; minor: number; patch: number } {
  const match = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    throw new ForwardOnlyUpdaterError("invalid_semver", `Invalid semantic version "${raw}".`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

export function mapPlatformToReleaseOs(platform: PlatformKind = getPlatformKind()): ReleasePlatformOs {
  if (platform === "macos") return "darwin";
  if (platform === "windows") return "win32";
  return "linux";
}

export function mapArchToReleaseArch(arch: string = process.arch): ReleasePlatformArch {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "amd64";
  throw new ForwardOnlyUpdaterError(
    "unsupported_architecture",
    `Architecture "${arch}" is unsupported by forward-only updater (only amd64 and arm64 are supported).`,
  );
}

/**
 * Deterministic canonical JSON encoder (sorted object keys recursively)
 * used for Ed25519 signing and verification of release manifests.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(v)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function signReleaseManifest(params: {
  manifest: ReleaseManifest;
  keyId: string;
  privateKey: crypto.KeyObject | string | Buffer;
}): SignedReleaseManifest {
  const payload = Buffer.from(canonicalizeJson(params.manifest), "utf8");
  const keyObj =
    typeof params.privateKey === "string" || Buffer.isBuffer(params.privateKey)
      ? crypto.createPrivateKey(params.privateKey)
      : params.privateKey;
  const sig = crypto.sign(null, payload, keyObj);
  return {
    manifest: params.manifest,
    keyId: params.keyId,
    signatureB64Url: sig.toString("base64url"),
  };
}

export function verifySignedReleaseManifest(params: {
  signed: SignedReleaseManifest;
  trustedPublicKeys: ReadonlyMap<string, crypto.KeyObject | string | Buffer>;
}): { valid: true; manifest: ReleaseManifest } {
  const { signed, trustedPublicKeys } = params;
  if (
    !signed ||
    typeof signed !== "object" ||
    !signed.manifest ||
    typeof signed.keyId !== "string" ||
    !signed.keyId.trim() ||
    typeof signed.signatureB64Url !== "string" ||
    !signed.signatureB64Url.trim()
  ) {
    throw new ForwardOnlyUpdaterError(
      "manifest_unsigned",
      "Release manifest is missing required Ed25519 signature or keyId.",
    );
  }

  const rawPub = trustedPublicKeys.get(signed.keyId);
  if (!rawPub) {
    throw new ForwardOnlyUpdaterError(
      "untrusted_release_key",
      `Release signing key "${signed.keyId}" is not in the pinned trusted keyset.`,
    );
  }

  const pubKeyObj =
    typeof rawPub === "string" || Buffer.isBuffer(rawPub)
      ? crypto.createPublicKey(rawPub)
      : rawPub;

  const payload = Buffer.from(canonicalizeJson(signed.manifest), "utf8");
  const sigBuf = Buffer.from(signed.signatureB64Url, "base64url");
  const ok = crypto.verify(null, payload, pubKeyObj, sigBuf);
  if (!ok) {
    throw new ForwardOnlyUpdaterError(
      "manifest_signature_invalid",
      "Release manifest Ed25519 signature verification failed (manifest may be tampered).",
    );
  }

  return { valid: true, manifest: signed.manifest };
}

/**
 * Evaluates whether `nowMs` falls within an admin-configured UTC maintenance
 * window, properly handling midnight UTC wrap-around (e.g., 22:00 UTC + 4h).
 */
export function isWithinMaintenanceWindow(
  windowConfig: MaintenanceWindowConfig | null | undefined,
  nowMs: number = Date.now(),
): { allowed: boolean; reason: string } {
  if (!windowConfig) {
    return { allowed: true, reason: "no_window_configured" };
  }
  if (!windowConfig.autoApply) {
    return { allowed: false, reason: "auto_apply_disabled" };
  }
  const hourUtc = new Date(nowMs).getUTCHours();
  const start = ((Math.floor(windowConfig.startHourUtc) % 24) + 24) % 24;
  const duration = Math.max(1, Math.min(24, Math.floor(windowConfig.durationHours)));

  for (let offset = 0; offset < duration; offset += 1) {
    if ((start + offset) % 24 === hourUtc) {
      return { allowed: true, reason: "within_window" };
    }
  }
  return {
    allowed: false,
    reason: `outside_maintenance_window (currentHourUtc=${hourUtc}, window=${start}:00+${duration}h UTC)`,
  };
}

function sanitizeUpdaterError(raw: string): string {
  const firstLine = (raw.split(/\r?\n/)[0] ?? "").trim();
  const scrubbed = firstLine
    .replace(/(?:\/(?:Users|home|var|etc|tmp|private|opt|srv|root)\/[^\s"'`,;)}\]]+|[A-Za-z]:\\[^\s"'`,;)}\]]+)/g, "[REDACTED_PATH]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 237)}...` : scrubbed || "Updater error";
}

// ============================================================================
// Status File Helpers (`<baseDir>/state/updater-status.json`)
// ============================================================================

export function getUpdaterStatusPath(baseDir: string): string {
  return path.join(path.resolve(baseDir), "state", UPDATER_STATUS_FILENAME);
}

export function readUpdaterStatusFile(baseDir: string): UpdaterStatusRecord | null {
  const statusPath = getUpdaterStatusPath(baseDir);
  if (!fs.existsSync(statusPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(statusPath, "utf8")) as UpdaterStatusRecord;
  } catch {
    return null;
  }
}

export function readMaintenanceWindowFile(baseDir: string): MaintenanceWindowConfig | null {
  const windowPath = path.join(path.resolve(baseDir), "state", UPDATE_WINDOW_FILENAME);
  if (!fs.existsSync(windowPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(windowPath, "utf8")) as MaintenanceWindowConfig;
  } catch {
    return null;
  }
}

// ============================================================================
// Forward-Only Independent Updater Service (ADR 008 Phase 5, MNE-876)
// ============================================================================

export interface ForwardOnlyUpdaterOptions {
  baseDir: string;
  installDir?: string;
  currentDaemonVersion: string;
  updaterVersion?: string;
  currentSchemaVersion?: number;
  supportedProtocolVersion?: string;
  targetOs?: ReleasePlatformOs;
  targetArch?: ReleasePlatformArch;
  trustedPublicKeys: ReadonlyMap<string, crypto.KeyObject | string | Buffer>;
  fetchSignedManifest: () => Promise<SignedReleaseManifest>;
  downloadArtifact: (artifact: ReleaseArtifactEntry, destinationPath: string) => Promise<void>;
  lifecycle: DaemonLifecycleAdapter;
  maintenanceWindow?: MaintenanceWindowConfig | null;
  allowEmergencyRecoveryOutsideWindow?: boolean;
  now?: () => number;
}

export interface UpdaterCheckAndApplyResult {
  action: "up_to_date" | "applied" | "deferred_window" | "rejected" | "failed_startup";
  version: string;
  status: UpdaterStatusRecord;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Independent, minimal, pure-Node.js forward-only updater (ADR 008 D07, MNE-876):
 * - Runs completely separately from the Brain daemon so a crashing daemon never
 *   impairs update retrieval or application.
 * - ZERO rollback or downgrade state machines: only advances strictly forward
 *   (`candidate > current` and `candidate > brokenVersion`).
 * - Verifies pinned Ed25519 manifest signature, SHA-256 artifact digest, target
 *   OS/arch, and additive schema/protocol compatibility before touching active state.
 * - Respects admin-configured UTC maintenance windows (recording missed windows).
 * - Gracefully drains & stops the daemon before swapping and health-checking the
 *   new build; records sanitized diagnostics to `<baseDir>/state/updater-status.json`.
 */
export class ForwardOnlyUpdater {
  readonly baseDir: string;
  readonly installDir: string;
  readonly statusPath: string;
  readonly activePointerPath: string;

  private readonly updaterVersion: string;
  private readonly currentSchemaVersion: number;
  private readonly supportedProtocolVersion: string;
  private readonly targetOs: ReleasePlatformOs;
  private readonly targetArch: ReleasePlatformArch;
  private readonly trustedPublicKeys: ReadonlyMap<string, crypto.KeyObject | string | Buffer>;
  private readonly fetchSignedManifest: () => Promise<SignedReleaseManifest>;
  private readonly downloadArtifact: (
    artifact: ReleaseArtifactEntry,
    destinationPath: string,
  ) => Promise<void>;
  private readonly lifecycle: DaemonLifecycleAdapter;
  private readonly explicitMaintenanceWindow?: MaintenanceWindowConfig | null;
  private readonly allowEmergencyRecoveryOutsideWindow: boolean;
  private readonly now: () => number;

  private status: UpdaterStatusRecord;

  constructor(options: ForwardOnlyUpdaterOptions) {
    this.baseDir = path.resolve(options.baseDir);
    this.installDir = path.resolve(options.installDir ?? path.join(this.baseDir, "releases"));
    this.statusPath = getUpdaterStatusPath(this.baseDir);
    this.activePointerPath = path.join(this.installDir, ACTIVE_RELEASE_POINTER_FILENAME);

    this.updaterVersion = options.updaterVersion ?? DESKTOP_CONNECTOR_VERSION;
    this.currentSchemaVersion = options.currentSchemaVersion ?? 1;
    this.supportedProtocolVersion =
      options.supportedProtocolVersion ?? SUPPORTED_UPDATER_PROTOCOL_VERSION;
    this.targetOs = options.targetOs ?? mapPlatformToReleaseOs();
    this.targetArch = options.targetArch ?? mapArchToReleaseArch();
    this.trustedPublicKeys = options.trustedPublicKeys;
    this.fetchSignedManifest = options.fetchSignedManifest;
    this.downloadArtifact = options.downloadArtifact;
    this.lifecycle = options.lifecycle;
    this.explicitMaintenanceWindow = options.maintenanceWindow;
    this.allowEmergencyRecoveryOutsideWindow =
      options.allowEmergencyRecoveryOutsideWindow ?? true;
    this.now = options.now ?? (() => Date.now());

    const existing = readUpdaterStatusFile(this.baseDir);
    const nowIso = new Date(this.now()).toISOString();
    this.status = existing
      ? {
          ...existing,
          updaterVersion: this.updaterVersion,
        }
      : {
          schemaVersion: 1,
          daemonVersion: options.currentDaemonVersion,
          updaterVersion: this.updaterVersion,
          status: "idle",
          availableVersion: null,
          lastCheckAtIso: null,
          lastAppliedVersion: null,
          lastAppliedAtIso: null,
          missedWindowsCount: 0,
          lastMissedWindowAtIso: null,
          failedDaemonStartupCount: 0,
          brokenVersion: null,
          lastFailureReport: null,
          updatedAtIso: nowIso,
        };
    this.persistStatus();
  }

  getStatus(): UpdaterStatusRecord {
    return { ...this.status };
  }

  private persistStatus(): void {
    this.status.updatedAtIso = new Date(this.now()).toISOString();
    writeFileAtomicSync0600(this.statusPath, `${JSON.stringify(this.status, null, 2)}\n`);
  }

  private getEffectiveMaintenanceWindow(): MaintenanceWindowConfig | null {
    if (this.explicitMaintenanceWindow !== undefined) {
      return this.explicitMaintenanceWindow;
    }
    return readMaintenanceWindowFile(this.baseDir);
  }

  /**
   * Executes one full check -> verify -> window-gate -> download -> digest-check
   * -> graceful-drain -> atomic-swap -> boot -> health-check cycle.
   */
  async checkAndApply(options: { forceApply?: boolean } = {}): Promise<UpdaterCheckAndApplyResult> {
    const checkIso = new Date(this.now()).toISOString();
    this.status.status = "checking";
    this.status.lastCheckAtIso = checkIso;
    this.persistStatus();

    let manifest: ReleaseManifest;
    try {
      const signed = await this.fetchSignedManifest();
      const verified = verifySignedReleaseManifest({
        signed,
        trustedPublicKeys: this.trustedPublicKeys,
      });
      manifest = verified.manifest;
    } catch (err) {
      const code = err instanceof ForwardOnlyUpdaterError ? err.code : "manifest_fetch_failed";
      const msg = sanitizeUpdaterError(err instanceof Error ? err.message : String(err));
      this.status.status = "error";
      this.status.lastFailureReport = `${code}: ${msg}`;
      this.persistStatus();
      return {
        action: "rejected",
        version: this.status.daemonVersion,
        status: this.getStatus(),
        errorCode: code,
        errorMessage: msg,
      };
    }

    // 1. Strict forward-only semver check (NO downgrades or rollbacks!)
    try {
      const cmpCurrent = compareSemver(manifest.version, this.status.daemonVersion);
      if (cmpCurrent < 0) {
        throw new ForwardOnlyUpdaterError(
          "downgrade_forbidden",
          `Forward-only policy rejects downgrade from ${this.status.daemonVersion} to ${manifest.version}.`,
        );
      }
      if (this.status.brokenVersion) {
        const cmpBroken = compareSemver(manifest.version, this.status.brokenVersion);
        if (cmpBroken <= 0) {
          throw new ForwardOnlyUpdaterError(
            "broken_release_not_superseded",
            `Release ${manifest.version} does not strictly supersede broken daemon release ${this.status.brokenVersion}.`,
          );
        }
      } else if (cmpCurrent === 0) {
        this.status.status = "up_to_date";
        this.status.availableVersion = null;
        this.persistStatus();
        return {
          action: "up_to_date",
          version: this.status.daemonVersion,
          status: this.getStatus(),
        };
      }

      // 2. Additive schema & protocol compatibility check
      if (manifest.protocolVersion !== this.supportedProtocolVersion) {
        throw new ForwardOnlyUpdaterError(
          "incompatible_protocol_version",
          `Release protocolVersion "${manifest.protocolVersion}" does not match supported "${this.supportedProtocolVersion}".`,
        );
      }
      if (manifest.minCompatibleSchemaVersion > this.currentSchemaVersion) {
        throw new ForwardOnlyUpdaterError(
          "incompatible_schema_version",
          `Release requires schemaVersion >= ${manifest.minCompatibleSchemaVersion}, host has ${this.currentSchemaVersion}.`,
        );
      }
    } catch (err) {
      const code = err instanceof ForwardOnlyUpdaterError ? err.code : "compatibility_rejected";
      const msg = sanitizeUpdaterError(err instanceof Error ? err.message : String(err));
      this.status.status = "error";
      this.status.lastFailureReport = `${code}: ${msg}`;
      this.persistStatus();
      return {
        action: "rejected",
        version: manifest.version,
        status: this.getStatus(),
        errorCode: code,
        errorMessage: msg,
      };
    }

    // 3. Target OS / arch artifact lookup
    const artifact = manifest.artifacts.find(
      (a) => a.os === this.targetOs && a.arch === this.targetArch,
    );
    if (!artifact) {
      const msg = `No matching release artifact for ${this.targetOs}/${this.targetArch} in v${manifest.version}.`;
      this.status.status = "error";
      this.status.lastFailureReport = `artifact_platform_mismatch: ${msg}`;
      this.persistStatus();
      return {
        action: "rejected",
        version: manifest.version,
        status: this.getStatus(),
        errorCode: "artifact_platform_mismatch",
        errorMessage: msg,
      };
    }

    this.status.availableVersion = manifest.version;
    this.status.status = "available";
    this.persistStatus();

    // 4. Maintenance window check (with emergency recovery override when daemon is broken)
    const isEmergencyRecovery =
      Boolean(this.status.brokenVersion) && this.allowEmergencyRecoveryOutsideWindow;
    if (!options.forceApply && !isEmergencyRecovery) {
      const windowCheck = isWithinMaintenanceWindow(this.getEffectiveMaintenanceWindow(), this.now());
      if (!windowCheck.allowed) {
        this.status.status = "deferred_window";
        this.status.missedWindowsCount += 1;
        this.status.lastMissedWindowAtIso = new Date(this.now()).toISOString();
        this.persistStatus();
        return {
          action: "deferred_window",
          version: manifest.version,
          status: this.getStatus(),
          errorCode: "outside_maintenance_window",
          errorMessage: windowCheck.reason,
        };
      }
    }

    // 5. Download & verify SHA-256 artifact digest + size before touching live daemon
    const stagingDir = path.join(this.installDir, "staging", manifest.version);
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const stagedArtifactPath = path.join(
      stagingDir,
      `mnevie-brain-${manifest.version}-${artifact.os}-${artifact.arch}.${artifact.format}`,
    );

    try {
      this.status.status = "downloading";
      this.persistStatus();
      await this.downloadArtifact(artifact, stagedArtifactPath);

      const bytes = fs.readFileSync(stagedArtifactPath);
      if (bytes.byteLength !== artifact.sizeBytes) {
        throw new ForwardOnlyUpdaterError(
          "artifact_size_mismatch",
          `Downloaded artifact size (${bytes.byteLength}) does not match signed manifest (${artifact.sizeBytes}).`,
        );
      }
      const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      if (actualSha256.toLowerCase() !== artifact.sha256.toLowerCase()) {
        throw new ForwardOnlyUpdaterError(
          "artifact_digest_mismatch",
          "Downloaded artifact SHA-256 digest does not match signed release manifest.",
        );
      }

      this.status.status = "downloaded";
      this.persistStatus();
    } catch (err) {
      fs.rmSync(stagedArtifactPath, { force: true });
      const code = err instanceof ForwardOnlyUpdaterError ? err.code : "artifact_download_failed";
      const msg = sanitizeUpdaterError(err instanceof Error ? err.message : String(err));
      this.status.status = "error";
      this.status.lastFailureReport = `${code}: ${msg}`;
      this.persistStatus();
      return {
        action: "rejected",
        version: manifest.version,
        status: this.getStatus(),
        errorCode: code,
        errorMessage: msg,
      };
    }

    // 6. Graceful drain -> stop -> atomic swap -> start -> health check
    this.status.status = "applying";
    this.persistStatus();

    const drainRes = await this.lifecycle.drain();
    if (!drainRes.drained || !drainRes.sqliteCheckpointed) {
      const msg = "Graceful daemon drain/checkpoint did not complete cleanly; aborting swap.";
      this.status.status = "error";
      this.status.lastFailureReport = `drain_incomplete: ${msg}`;
      this.persistStatus();
      return {
        action: "rejected",
        version: manifest.version,
        status: this.getStatus(),
        errorCode: "drain_incomplete",
        errorMessage: msg,
      };
    }

    await this.lifecycle.stop();

    const swapped = await this.lifecycle.swapRelease({
      version: manifest.version,
      stagedArtifactPath,
      sha256: artifact.sha256,
      format: artifact.format,
    });

    const pointer: ActiveReleasePointer = {
      schemaVersion: 1,
      version: manifest.version,
      artifactPath: swapped.activeArtifactPath,
      sha256: artifact.sha256,
      appliedAtIso: new Date(this.now()).toISOString(),
    };
    writeFileAtomicSync0600(this.activePointerPath, `${JSON.stringify(pointer, null, 2)}\n`);

    let healthResult: { healthy: boolean; reason?: string };
    try {
      await this.lifecycle.start({
        version: manifest.version,
        activeArtifactPath: swapped.activeArtifactPath,
      });
      healthResult = await this.lifecycle.healthCheck({
        version: manifest.version,
        activeArtifactPath: swapped.activeArtifactPath,
      });
    } catch (err) {
      healthResult = {
        healthy: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (!healthResult.healthy) {
      // Forward-only failure handling: DO NOT roll back! Record brokenVersion & failure report
      // so the independent updater stays healthy and automatically pulls the next fixed release.
      const reason = sanitizeUpdaterError(
        healthResult.reason ?? `Daemon v${manifest.version} failed post-update health check.`,
      );
      this.status.daemonVersion = manifest.version;
      this.status.brokenVersion = manifest.version;
      this.status.failedDaemonStartupCount += 1;
      this.status.status = "error";
      this.status.lastFailureReport = `daemon_startup_failed (v${manifest.version}): ${reason}`;
      this.persistStatus();
      return {
        action: "failed_startup",
        version: manifest.version,
        status: this.getStatus(),
        errorCode: "daemon_startup_failed",
        errorMessage: reason,
      };
    }

    const appliedIso = new Date(this.now()).toISOString();
    this.status.daemonVersion = manifest.version;
    this.status.lastAppliedVersion = manifest.version;
    this.status.lastAppliedAtIso = appliedIso;
    this.status.availableVersion = null;
    this.status.brokenVersion = null;
    this.status.lastFailureReport = null;
    this.status.status = "up_to_date";
    this.persistStatus();

    return {
      action: "applied",
      version: manifest.version,
      status: this.getStatus(),
    };
  }
}
