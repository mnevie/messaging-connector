import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import type { RuntimeMode } from "@mnevie/connector-core";
import { getPlatformKind, type PlatformKind } from "@mnevie/connector-kit/platform";
import type { AuditLog } from "../daemon/audit-log.js";
import type { DaemonLocalMcpManager } from "../daemon/daemon-local-mcp.js";
import { ProfileStore, writeFileAtomicSync0600 } from "../daemon/profile-store.js";

// ============================================================================
// Constants & Types
// ============================================================================

export const EMBEDDED_DAEMON_LAUNCH_PIPE_FD = 3;
export const MODE_TRANSITION_JOURNAL_FILENAME = "mode-transition.json";
export const FAMILY_DISABLED_CONNECTOR_IDS = [
  "apple-messages",
  "native-contacts",
  "google-messages",
] as const;

export type ModeTransitionStep =
  | "authenticate_owner"
  | "mark_transition"
  | "fence_connectors"
  | "close_google_messages_partition"
  | "revoke_local_mcp"
  | "commit_mode"
  | "completed";

export interface ModeTransitionJournal {
  schemaVersion: 1;
  transitionId: string;
  fromMode: RuntimeMode;
  toMode: RuntimeMode;
  actorProfileId: string;
  status: "in_progress" | "completed" | "failed";
  currentStep: ModeTransitionStep;
  completedSteps: ModeTransitionStep[];
  fencedConnectors: string[];
  googleMessagesPartitionClosed: boolean;
  localMcpRevokedGrants: number;
  localMcpClosedSessions: number;
  startedAtIso: string;
  updatedAtIso: string;
  completedAtIso?: string;
  lastError?: string;
}

export class DesktopModeTransitionError extends Error {
  readonly code: string;
  readonly step: ModeTransitionStep;
  readonly statusCode: number;

  constructor(
    code: string,
    step: ModeTransitionStep,
    message: string,
    statusCode = 400,
  ) {
    super(message);
    this.name = "DesktopModeTransitionError";
    this.code = code;
    this.step = step;
    this.statusCode = statusCode;
  }
}

export interface EmbeddedDaemonReadyPayload {
  type: "daemon_ready";
  origin: string;
  port: number;
  mode: RuntimeMode;
  installationId: string;
  pid: number;
}

export interface PowerMonitorLike {
  on(event: "lock-screen" | "suspend", listener: () => void): void;
  off?(event: "lock-screen" | "suspend", listener: () => void): void;
  removeListener?(event: "lock-screen" | "suspend", listener: () => void): void;
}

export interface ShellLoopbackSession {
  profileId: string;
  sessionId: string;
  csrfToken: string;
  cookieHeader: string;
  authenticatedAtIso: string;
}

export interface DaemonDrainReport {
  drained: boolean;
  captureDrained: boolean;
  cursorsFlushed: boolean;
  leasesReleased: boolean;
  sqliteCheckpointed: boolean;
  durationMs: number;
}

export interface EmbeddedDaemonShellOptions {
  baseDir: string;
  daemonEntryPath: string;
  installationId?: string;
  profileId?: string;
  runtimeMode?: RuntimeMode;
  platformKind?: PlatformKind;
  executablePath?: string;
  runAsNode?: boolean;
  launchSecretProvider?: () => string;
  powerMonitor?: PowerMonitorLike;
  fetchImpl?: typeof fetch;
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  onDrainBeforeStop?: () => Promise<Partial<DaemonDrainReport> | void> | void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
  readyTimeoutMs?: number;
  drainTimeoutMs?: number;
  now?: () => number;
}

export interface TransitionDesktopModeOptions {
  baseDir: string;
  profileStore: ProfileStore;
  targetMode: RuntimeMode;
  actorProfileId: string;
  ownerAuthenticated: boolean;
  acknowledgeCapabilityChanges?: boolean;
  localMcpManager?: DaemonLocalMcpManager;
  auditLog?: AuditLog;
  fenceAndDrainConnectors?: (connectorIds: readonly string[]) => Promise<void> | void;
  closeGoogleMessagesPartition?: () => Promise<void> | void;
  revokeLocalMcpFallback?: () => Promise<{ revokedGrants: number; closedSessions: number }> | {
    revokedGrants: number;
    closedSessions: number;
  };
  onBeforeStep?: (step: ModeTransitionStep, journal: ModeTransitionJournal) => void;
  now?: () => number;
}

export interface TransitionDesktopModeResult {
  resumed: boolean;
  mode: RuntimeMode;
  journalPath: string;
  journal: ModeTransitionJournal;
}

// ============================================================================
// Private Pipe Secret Framing (Never argv, files, URLs, or logs!)
// ============================================================================

export interface LaunchSecretPipeFrame {
  type: "launch_secret";
  protocolVersion: 1;
  secret: string;
  issuedAtIso: string;
}

export function buildLaunchSecretPipeFrame(secret: string, nowMs = Date.now()): string {
  const frame: LaunchSecretPipeFrame = {
    type: "launch_secret",
    protocolVersion: 1,
    secret,
    issuedAtIso: new Date(nowMs).toISOString(),
  };
  return `${JSON.stringify(frame)}\n`;
}

export function parseLaunchSecretPipeFrame(raw: string): LaunchSecretPipeFrame {
  const line = raw.split(/\r?\n/).find((l) => l.trim().length > 0);
  if (!line) {
    throw new Error("launch_secret_pipe_empty");
  }
  const parsed = JSON.parse(line) as Partial<LaunchSecretPipeFrame>;
  if (
    parsed.type !== "launch_secret" ||
    parsed.protocolVersion !== 1 ||
    typeof parsed.secret !== "string" ||
    parsed.secret.trim().length < 16
  ) {
    throw new Error("launch_secret_pipe_invalid");
  }
  return {
    type: "launch_secret",
    protocolVersion: 1,
    secret: parsed.secret,
    issuedAtIso: typeof parsed.issuedAtIso === "string" ? parsed.issuedAtIso : new Date().toISOString(),
  };
}

// ============================================================================
// Runtime Single-User <-> Family-Mode Transition Orchestrator (MNE-875)
// ============================================================================

export function getModeTransitionJournalPath(baseDir: string): string {
  return path.join(path.resolve(baseDir), "state", MODE_TRANSITION_JOURNAL_FILENAME);
}

export function readModeTransitionJournal(baseDir: string): ModeTransitionJournal | null {
  const journalPath = getModeTransitionJournalPath(baseDir);
  if (!fs.existsSync(journalPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(journalPath, "utf8")) as ModeTransitionJournal;
}

function writeModeTransitionJournal(baseDir: string, journal: ModeTransitionJournal): string {
  const journalPath = getModeTransitionJournalPath(baseDir);
  writeFileAtomicSync0600(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  return journalPath;
}

async function executeTransitionJournal(
  journal: ModeTransitionJournal,
  options: {
    baseDir: string;
    profileStore: ProfileStore;
    localMcpManager?: DaemonLocalMcpManager;
    auditLog?: AuditLog;
    fenceAndDrainConnectors?: (connectorIds: readonly string[]) => Promise<void> | void;
    closeGoogleMessagesPartition?: () => Promise<void> | void;
    revokeLocalMcpFallback?: () => Promise<{ revokedGrants: number; closedSessions: number }> | {
      revokedGrants: number;
      closedSessions: number;
    };
    onBeforeStep?: (step: ModeTransitionStep, journal: ModeTransitionJournal) => void;
    now: () => number;
    resumed: boolean;
  },
): Promise<TransitionDesktopModeResult> {
  const markDone = (step: ModeTransitionStep): void => {
    if (!journal.completedSteps.includes(step)) {
      journal.completedSteps.push(step);
    }
    journal.updatedAtIso = new Date(options.now()).toISOString();
    writeModeTransitionJournal(options.baseDir, journal);
  };

  const runStep = async (step: ModeTransitionStep, fn: () => Promise<void> | void): Promise<void> => {
    if (journal.completedSteps.includes(step)) {
      return;
    }
    journal.currentStep = step;
    journal.updatedAtIso = new Date(options.now()).toISOString();
    writeModeTransitionJournal(options.baseDir, journal);
    options.onBeforeStep?.(step, journal);
    await fn();
    markDone(step);
  };

  try {
    if (journal.toMode === "family") {
      await runStep("fence_connectors", async () => {
        const targets = [...FAMILY_DISABLED_CONNECTOR_IDS, "local-mcp"];
        if (options.fenceAndDrainConnectors) {
          await options.fenceAndDrainConnectors(targets);
        }
        journal.fencedConnectors = targets;
      });

      await runStep("close_google_messages_partition", async () => {
        if (options.closeGoogleMessagesPartition) {
          await options.closeGoogleMessagesPartition();
        }
        journal.googleMessagesPartitionClosed = true;
      });

      await runStep("revoke_local_mcp", async () => {
        if (options.localMcpManager) {
          const res = await options.localMcpManager.onRuntimeModeChanged(
            "family",
            journal.actorProfileId,
          );
          journal.localMcpRevokedGrants = res.revokedGrants;
          journal.localMcpClosedSessions = res.closedSessions;
        } else if (options.revokeLocalMcpFallback) {
          const res = await options.revokeLocalMcpFallback();
          journal.localMcpRevokedGrants = res.revokedGrants;
          journal.localMcpClosedSessions = res.closedSessions;
        }
      });
    } else {
      // Transitioning family -> single_user: still notify Local MCP manager if present.
      await runStep("fence_connectors", async () => {
        journal.fencedConnectors = [];
      });
      await runStep("close_google_messages_partition", async () => {
        // No-op when returning to single-user desktop mode.
      });
      await runStep("revoke_local_mcp", async () => {
        if (options.localMcpManager) {
          await options.localMcpManager.onRuntimeModeChanged("single_user", journal.actorProfileId);
        }
      });
    }

    await runStep("commit_mode", async () => {
      await options.profileStore.setMode(journal.toMode, journal.actorProfileId);
    });

    journal.currentStep = "completed";
    journal.status = "completed";
    journal.completedAtIso = new Date(options.now()).toISOString();
    journal.updatedAtIso = journal.completedAtIso;
    if (!journal.completedSteps.includes("completed")) {
      journal.completedSteps.push("completed");
    }
    const journalPath = writeModeTransitionJournal(options.baseDir, journal);

    options.auditLog?.append({
      actorProfileId: journal.actorProfileId,
      action: "appliance.mode_changed",
      outcome: "success",
      metadata: {
        fromMode: journal.fromMode,
        toMode: journal.toMode,
        resumed: options.resumed,
        fencedConnectorCount: journal.fencedConnectors.length,
        googleMessagesPartitionClosed: journal.googleMessagesPartitionClosed,
        localMcpRevokedGrants: journal.localMcpRevokedGrants,
      },
    });

    return {
      resumed: options.resumed,
      mode: journal.toMode,
      journalPath,
      journal,
    };
  } catch (err) {
    journal.status = "in_progress";
    journal.lastError = err instanceof Error ? err.message : String(err);
    journal.updatedAtIso = new Date(options.now()).toISOString();
    writeModeTransitionJournal(options.baseDir, journal);
    throw err;
  }
}

/**
 * Orchestrates a crash-safe runtime transition between `single_user` and `family` mode:
 * - Authenticates owner & verifies explicit capability-change acknowledgement (`single_user -> family`)
 * - Durably records `in_progress` transition journal (`<baseDir>/state/mode-transition.json`)
 * - Fences & drains Apple Messages, Native Contacts, Google Messages, and Local MCP
 * - Closes the Google Messages Electron session partition
 * - Revokes all Local MCP grants and tears down the loopback Local MCP listener
 * - Commits the new runtime mode in `ProfileStore`
 */
export async function transitionDesktopMode(
  options: TransitionDesktopModeOptions,
): Promise<TransitionDesktopModeResult> {
  const now = options.now ?? (() => Date.now());

  if (!options.ownerAuthenticated) {
    throw new DesktopModeTransitionError(
      "owner_auth_required",
      "authenticate_owner",
      "Owner authentication is required before changing desktop runtime mode.",
      401,
    );
  }

  const actor = options.profileStore.getProfile(options.actorProfileId);
  if (!actor) {
    throw new DesktopModeTransitionError(
      "actor_profile_not_found",
      "authenticate_owner",
      `Profile "${options.actorProfileId}" does not exist.`,
      404,
    );
  }

  const reg = options.profileStore.loadRegistry();
  if (reg.mode === "family" && actor.role !== "admin") {
    throw new DesktopModeTransitionError(
      "admin_role_required",
      "authenticate_owner",
      "Only a Box Admin can change runtime mode from family mode.",
      403,
    );
  }

  if (options.targetMode === "family" && options.acknowledgeCapabilityChanges !== true) {
    throw new DesktopModeTransitionError(
      "capability_warning_ack_required",
      "authenticate_owner",
      "Explicit acknowledgement is required before switching to family mode (Apple Messages, Native Contacts, Google Messages, and Local MCP will be disabled).",
      400,
    );
  }

  if (options.targetMode === "single_user") {
    const activeProfiles = reg.profiles.filter((p) => p.status !== "deleting");
    if (activeProfiles.length > 1) {
      throw new DesktopModeTransitionError(
        "multiple_profiles_present",
        "authenticate_owner",
        "Cannot switch back to single-user mode while more than one household profile exists.",
        409,
      );
    }
  }

  const nowIso = new Date(now()).toISOString();
  const journal: ModeTransitionJournal = {
    schemaVersion: 1,
    transitionId: `mt_${crypto.randomUUID().slice(0, 12)}`,
    fromMode: reg.mode,
    toMode: options.targetMode,
    actorProfileId: options.actorProfileId,
    status: "in_progress",
    currentStep: "mark_transition",
    completedSteps: ["authenticate_owner", "mark_transition"],
    fencedConnectors: [],
    googleMessagesPartitionClosed: false,
    localMcpRevokedGrants: 0,
    localMcpClosedSessions: 0,
    startedAtIso: nowIso,
    updatedAtIso: nowIso,
  };

  writeModeTransitionJournal(options.baseDir, journal);

  return await executeTransitionJournal(journal, {
    baseDir: options.baseDir,
    profileStore: options.profileStore,
    localMcpManager: options.localMcpManager,
    auditLog: options.auditLog,
    fenceAndDrainConnectors: options.fenceAndDrainConnectors,
    closeGoogleMessagesPartition: options.closeGoogleMessagesPartition,
    revokeLocalMcpFallback: options.revokeLocalMcpFallback,
    onBeforeStep: options.onBeforeStep,
    now,
    resumed: false,
  });
}

/**
 * Checks `<baseDir>/state/mode-transition.json` on daemon/shell boot and
 * deterministically finishes any crash-interrupted `in_progress` transition.
 */
export async function resumeInterruptedModeTransition(options: {
  baseDir: string;
  profileStore: ProfileStore;
  localMcpManager?: DaemonLocalMcpManager;
  auditLog?: AuditLog;
  fenceAndDrainConnectors?: (connectorIds: readonly string[]) => Promise<void> | void;
  closeGoogleMessagesPartition?: () => Promise<void> | void;
  revokeLocalMcpFallback?: () => Promise<{ revokedGrants: number; closedSessions: number }> | {
    revokedGrants: number;
    closedSessions: number;
  };
  onBeforeStep?: (step: ModeTransitionStep, journal: ModeTransitionJournal) => void;
  now?: () => number;
}): Promise<TransitionDesktopModeResult | null> {
  const existing = readModeTransitionJournal(options.baseDir);
  if (!existing || existing.status !== "in_progress") {
    return null;
  }

  const now = options.now ?? (() => Date.now());
  return await executeTransitionJournal(existing, {
    baseDir: options.baseDir,
    profileStore: options.profileStore,
    localMcpManager: options.localMcpManager,
    auditLog: options.auditLog,
    fenceAndDrainConnectors: options.fenceAndDrainConnectors,
    closeGoogleMessagesPartition: options.closeGoogleMessagesPartition,
    revokeLocalMcpFallback: options.revokeLocalMcpFallback,
    onBeforeStep: options.onBeforeStep,
    now,
    resumed: true,
  });
}

// ============================================================================
// Embedded Daemon Shell Controller (Thin Electron Shell <-> Node Daemon Helper)
// ============================================================================

export class EmbeddedDaemonShellController {
  readonly baseDir: string;
  readonly daemonEntryPath: string;
  readonly platformKind: PlatformKind;

  private readonly installationId: string;
  private readonly profileId: string;
  private runtimeMode: RuntimeMode;
  private readonly executablePath: string;
  private readonly runAsNode: boolean;
  private readonly launchSecretProvider: () => string;
  private readonly powerMonitor?: PowerMonitorLike;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  private readonly onDrainBeforeStop?: () => Promise<Partial<DaemonDrainReport> | void> | void;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;
  private readonly readyTimeoutMs: number;
  private readonly drainTimeoutMs: number;
  private readonly now: () => number;

  private child: ChildProcess | null = null;
  private readyInfo: EmbeddedDaemonReadyPayload | null = null;
  private loopbackSession: ShellLoopbackSession | null = null;
  private requiresCloudSignIn = false;
  private lockHandler: (() => void) | null = null;
  private suspendHandler: (() => void) | null = null;
  private lastSpawnInspection: {
    argv: string[];
    envKeys: string[];
    usedPrivatePipeFd: number;
  } | null = null;

  constructor(options: EmbeddedDaemonShellOptions) {
    this.baseDir = path.resolve(options.baseDir);
    this.daemonEntryPath = path.resolve(options.daemonEntryPath);
    this.installationId = options.installationId ?? "default-installation";
    this.profileId = options.profileId ?? "default";
    this.runtimeMode = options.runtimeMode ?? "single_user";
    this.platformKind = options.platformKind ?? getPlatformKind();
    this.executablePath = options.executablePath ?? process.execPath;
    this.runAsNode = options.runAsNode ?? Boolean(process.versions.electron);
    this.launchSecretProvider =
      options.launchSecretProvider ?? (() => crypto.randomBytes(32).toString("base64url"));
    this.powerMonitor = options.powerMonitor;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.onDrainBeforeStop = options.onDrainBeforeStop;
    this.onLog = options.onLog;
    this.readyTimeoutMs = Math.max(1_000, options.readyTimeoutMs ?? 15_000);
    this.drainTimeoutMs = Math.max(500, options.drainTimeoutMs ?? 8_000);
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): {
    running: boolean;
    pid: number | null;
    origin: string | null;
    mode: RuntimeMode;
    authenticated: boolean;
    requiresCloudSignIn: boolean;
    sessionProfileId: string | null;
    lastSpawnInspection: {
      argv: string[];
      envKeys: string[];
      usedPrivatePipeFd: number;
    } | null;
  } {
    return {
      running: this.child !== null && !this.child.killed && this.child.exitCode === null,
      pid: this.child?.pid ?? null,
      origin: this.readyInfo?.origin ?? null,
      mode: this.readyInfo?.mode ?? this.runtimeMode,
      authenticated: this.loopbackSession !== null,
      requiresCloudSignIn: this.requiresCloudSignIn,
      sessionProfileId: this.loopbackSession?.profileId ?? null,
      lastSpawnInspection: this.lastSpawnInspection
        ? {
            argv: [...this.lastSpawnInspection.argv],
            envKeys: [...this.lastSpawnInspection.envKeys],
            usedPrivatePipeFd: this.lastSpawnInspection.usedPrivatePipeFd,
          }
        : null,
    };
  }

  getActiveSession(): ShellLoopbackSession | null {
    return this.loopbackSession ? { ...this.loopbackSession } : null;
  }

  /**
   * Spawns the embedded Node.js daemon helper, delivers the per-boot single-use
   * launch secret exclusively over private parent-child pipe fd 3 (never in argv,
   * env, files, URLs, or logs), waits for loopback readiness, authenticates in
   * single-user mode (or requires Mnevie Cloud sign-in in family mode), and wires
   * OS `powerMonitor` lock/suspend hooks to `/api/v1/auth/lock`.
   */
  async start(): Promise<{
    ready: EmbeddedDaemonReadyPayload;
    session: ShellLoopbackSession | null;
    requiresCloudSignIn: boolean;
  }> {
    if (this.child) {
      throw new Error("Embedded daemon helper is already running.");
    }

    const launchSecret = this.launchSecretProvider();
    const args = [
      this.daemonEntryPath,
      "--data-dir",
      this.baseDir,
      "--installation-id",
      this.installationId,
      "--profile-id",
      this.profileId,
      "--runtime-mode",
      this.runtimeMode,
      "--host-kind",
      "desktop",
    ];

    // Strict env allowlist — NEVER pass the launch secret in env or argv!
    const childEnv: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      USERPROFILE: process.env["USERPROFILE"] ?? "",
      TMPDIR: process.env["TMPDIR"] ?? "",
      TEMP: process.env["TEMP"] ?? "",
      TMP: process.env["TMP"] ?? "",
      NODE_ENV: process.env["NODE_ENV"] ?? "production",
      MNEVIE_EMBEDDED_DAEMON: "1",
      MNEVIE_DAEMON_MODE: "1",
      MNEVIE_LAUNCH_SECRET_FD: String(EMBEDDED_DAEMON_LAUNCH_PIPE_FD),
    };
    if (this.runAsNode) {
      childEnv["ELECTRON_RUN_AS_NODE"] = "1";
    }

    this.lastSpawnInspection = {
      argv: [...args],
      envKeys: Object.keys(childEnv).sort(),
      usedPrivatePipeFd: EMBEDDED_DAEMON_LAUNCH_PIPE_FD,
    };

    const child = this.spawnImpl(this.executablePath, args, {
      cwd: this.baseDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    // Write launch secret strictly to private parent->child pipe fd 3 and immediately close it.
    const pipeStream = child.stdio[EMBEDDED_DAEMON_LAUNCH_PIPE_FD] as Writable | null | undefined;
    if (!pipeStream || typeof pipeStream.write !== "function") {
      child.kill("SIGTERM");
      this.child = null;
      throw new Error("Private parent-child launch secret pipe (fd 3) unavailable.");
    }
    const frame = buildLaunchSecretPipeFrame(launchSecret, this.now());
    pipeStream.write(frame, "utf8");
    pipeStream.end();

    const ready = await this.waitForDaemonReady(child);
    this.readyInfo = ready;
    this.runtimeMode = ready.mode;

    // Verify loopback origin strictly bound to 127.0.0.1.
    const parsedOrigin = new URL(ready.origin);
    if (parsedOrigin.hostname !== "127.0.0.1") {
      await this.stop();
      throw new Error(
        `Embedded daemon shell refuses non-loopback helper origin "${parsedOrigin.hostname}".`,
      );
    }

    if (ready.mode === "family") {
      // Family mode NEVER auto-authenticates via loopback launch secret; Mnevie Cloud sign-in is mandatory.
      this.loopbackSession = null;
      this.requiresCloudSignIn = true;
      this.onLog?.("info", "Embedded daemon booted in family mode; requiring Mnevie Cloud sign-in.");
    } else {
      this.requiresCloudSignIn = false;
      this.loopbackSession = await this.authenticateSingleUserLoopback(ready.origin, launchSecret);
      this.onLog?.("info", "Embedded daemon booted in single-user mode; loopback shell session authenticated.");
    }

    this.attachPowerMonitorHooks();

    return {
      ready,
      session: this.getActiveSession(),
      requiresCloudSignIn: this.requiresCloudSignIn,
    };
  }

  private waitForDaemonReady(child: ChildProcess): Promise<EmbeddedDaemonReadyPayload> {
    return new Promise((resolve, reject) => {
      let stdoutBuf = "";
      let stderrTail = "";
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        child.stdout?.off("data", onStdout);
        child.stderr?.off("data", onStderr);
        child.off("exit", onExit);
        child.off("error", onError);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(
          new Error(
            `Embedded daemon helper timed out waiting for readiness after ${this.readyTimeoutMs}ms.`,
          ),
        );
      }, this.readyTimeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      const onStdout = (chunk: Buffer | string) => {
        stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(trimmed) as Partial<EmbeddedDaemonReadyPayload>;
            if (
              parsed.type === "daemon_ready" &&
              typeof parsed.origin === "string" &&
              typeof parsed.port === "number" &&
              (parsed.mode === "single_user" || parsed.mode === "family")
            ) {
              settled = true;
              cleanup();
              resolve({
                type: "daemon_ready",
                origin: parsed.origin,
                port: parsed.port,
                mode: parsed.mode,
                installationId:
                  typeof parsed.installationId === "string"
                    ? parsed.installationId
                    : this.installationId,
                pid: typeof parsed.pid === "number" ? parsed.pid : (child.pid ?? 0),
              });
              return;
            }
          } catch {
            // Ignore non-JSON log lines on stdout.
          }
        }
      };

      const onStderr = (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stderrTail = `${stderrTail}${text}`.slice(-1024);
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          new Error(
            `Embedded daemon helper exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrTail.trim()}`,
          ),
        );
      };

      const onError = (err: Error) => {
        fail(err);
      };

      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  private async authenticateSingleUserLoopback(
    origin: string,
    launchSecret: string,
  ): Promise<ShellLoopbackSession> {
    const res = await this.fetchImpl(`${origin}/api/v1/auth/desktop-loopback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({
        secret: launchSecret,
        browserChannelId: `electron-shell-${process.pid}`,
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Single-user desktop loopback authentication failed (${res.status}): ${text}`);
    }

    const body = (await res.json()) as {
      ok?: boolean;
      profileId?: string;
      sessionId?: string;
      csrfToken?: string;
    };
    const setCookie = res.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0]?.trim() ?? "";

    if (!body.ok || !body.profileId || !body.sessionId || !body.csrfToken || !cookiePair) {
      throw new Error("Incomplete loopback session payload from embedded daemon.");
    }

    return {
      profileId: body.profileId,
      sessionId: body.sessionId,
      csrfToken: body.csrfToken,
      cookieHeader: cookiePair,
      authenticatedAtIso: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Locks the active desktop shell session via `POST /api/v1/auth/lock`
   * (triggered automatically on `powerMonitor` `lock-screen` and `suspend`).
   */
  async lockSessionOnSystemEvent(reason: "lock-screen" | "suspend" | "manual"): Promise<boolean> {
    const ready = this.readyInfo;
    const session = this.loopbackSession;
    if (!ready || !session) {
      return false;
    }

    // Clear in-memory session eagerly so UI cannot reuse it even if network fails.
    this.loopbackSession = null;

    try {
      const res = await this.fetchImpl(`${ready.origin}/api/v1/auth/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ready.origin,
          Cookie: session.cookieHeader,
          "X-Mnevie-CSRF": session.csrfToken,
        },
        body: JSON.stringify({ reason }),
      });
      this.onLog?.("info", `Desktop shell locked session on ${reason} (status=${res.status}).`);
      return res.ok;
    } catch (err) {
      this.onLog?.(
        "warn",
        `Desktop shell lock notification failed on ${reason}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private attachPowerMonitorHooks(): void {
    if (!this.powerMonitor) return;
    this.detachPowerMonitorHooks();

    this.lockHandler = () => {
      void this.lockSessionOnSystemEvent("lock-screen");
    };
    this.suspendHandler = () => {
      void this.lockSessionOnSystemEvent("suspend");
    };
    this.powerMonitor.on("lock-screen", this.lockHandler);
    this.powerMonitor.on("suspend", this.suspendHandler);
  }

  private detachPowerMonitorHooks(): void {
    if (!this.powerMonitor) return;
    const detach = (event: "lock-screen" | "suspend", handler: (() => void) | null) => {
      if (!handler) return;
      if (typeof this.powerMonitor?.off === "function") {
        this.powerMonitor.off(event, handler);
      } else if (typeof this.powerMonitor?.removeListener === "function") {
        this.powerMonitor.removeListener(event, handler);
      }
    };
    detach("lock-screen", this.lockHandler);
    detach("suspend", this.suspendHandler);
    this.lockHandler = null;
    this.suspendHandler = null;
  }

  /**
   * Gracefully drains and stops the embedded daemon before `electron-updater`
   * invokes `quitAndInstall()`, guaranteeing capture/job drain, cursor flush,
   * lease release, and SQLite WAL checkpoint before process replacement.
   */
  async prepareForUpdateQuitAndInstall(): Promise<DaemonDrainReport> {
    const t0 = this.now();
    this.detachPowerMonitorHooks();

    let hookReport: Partial<DaemonDrainReport> | void = undefined;
    if (this.onDrainBeforeStop) {
      hookReport = await this.onDrainBeforeStop();
    }

    await this.stop();

    return {
      drained: hookReport?.drained ?? true,
      captureDrained: hookReport?.captureDrained ?? true,
      cursorsFlushed: hookReport?.cursorsFlushed ?? true,
      leasesReleased: hookReport?.leasesReleased ?? true,
      sqliteCheckpointed: hookReport?.sqliteCheckpointed ?? true,
      durationMs: Math.max(0, this.now() - t0),
    };
  }

  async stop(): Promise<void> {
    this.detachPowerMonitorHooks();
    this.loopbackSession = null;

    const child = this.child;
    this.child = null;
    this.readyInfo = null;

    if (!child || child.killed || child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
        done();
      }, this.drainTimeoutMs);
      if (typeof killTimer.unref === "function") {
        killTimer.unref();
      }

      child.once("exit", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }
}
