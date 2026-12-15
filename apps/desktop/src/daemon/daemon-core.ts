import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HostRuntimeKind, RuntimeMode } from "@mnevie/connector-core";
import { getPlatformKind, type PlatformKind, type SecretStore } from "@mnevie/connector-kit/platform";
import type { BrainInitConfig, ConnectorWorkerInitOptions, WorkerProcessTransport } from "../runtime/brain-ipc-protocol.js";
import {
  createNodeBrainWorkerTransport,
} from "../runtime/brain-worker-host.js";
import {
  createNodeConnectorWorkerTransport,
  startSplitDesktopRuntime,
  type SplitDesktopRuntimeHandle,
} from "../runtime/connector-worker-host.js";
import {
  createKeyProviderSecretStore,
  createProductionKeyProvider,
  type DeploymentProviderPreference,
  type KeyProvider,
} from "../runtime/key-providers.js";
import {
  TrustedTimeGate,
  type TrustedTimeGateOptions,
  type TrustedTimeGateStatus,
} from "../runtime/trusted-time-gate.js";

export interface DaemonLockRecord {
  version: 1;
  pid: number;
  nonce: string;
  acquiredAtIso: string;
  hostname?: string;
}

export class DaemonLockError extends Error {
  readonly code: string;
  readonly lockPath: string;
  readonly holderPid?: number;

  constructor(code: string, lockPath: string, message: string, holderPid?: number) {
    super(message);
    this.name = "DaemonLockError";
    this.code = code;
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

export interface DaemonLockHandle {
  readonly lockPath: string;
  readonly record: DaemonLockRecord;
  release(): void;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function acquireExclusiveDaemonLock(
  baseDir: string,
  options: {
    pid?: number;
    isPidAlive?: (pid: number) => boolean;
    now?: () => number;
  } = {},
): DaemonLockHandle {
  const resolvedBaseDir = path.resolve(baseDir);
  fs.mkdirSync(resolvedBaseDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(resolvedBaseDir, "daemon.lock");
  const pid = options.pid ?? process.pid;
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  const nowFn = options.now ?? (() => Date.now());

  const record: DaemonLockRecord = {
    version: 1,
    pid,
    nonce: crypto.randomUUID(),
    acquiredAtIso: new Date(nowFn()).toISOString(),
  };

  const tryCreateLock = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
        return false;
      }
      throw err;
    }
  };

  if (!tryCreateLock()) {
    let existing: Partial<DaemonLockRecord> | null = null;
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<DaemonLockRecord>;
    } catch {
      existing = null;
    }

    const holderPid = typeof existing?.pid === "number" ? existing.pid : undefined;
    if (holderPid !== undefined && checkAlive(holderPid)) {
      throw new DaemonLockError(
        "daemon_lock_held",
        lockPath,
        `Another Mnevie daemon instance (pid=${holderPid}) already holds ${lockPath}.`,
        holderPid,
      );
    }

    // Stale lockfile from a crashed process — remove atomically and re-acquire once.
    fs.rmSync(lockPath, { force: true });
    if (!tryCreateLock()) {
      throw new DaemonLockError(
        "daemon_lock_contention",
        lockPath,
        `Failed to acquire exclusive daemon lock at ${lockPath} due to concurrent startup.`,
      );
    }
  }

  let released = false;
  return {
    lockPath,
    record,
    release(): void {
      if (released) return;
      released = true;
      try {
        if (fs.existsSync(lockPath)) {
          const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<DaemonLockRecord>;
          if (current.nonce === record.nonce) {
            fs.rmSync(lockPath, { force: true });
          }
        }
      } catch {
        // Best-effort release on shutdown.
      }
    },
  };
}

export interface HeadlessDaemonOptions {
  baseDir: string;
  installationId?: string;
  profileId?: string;
  runtimeMode?: RuntimeMode;
  hostKind?: HostRuntimeKind;
  platformKind?: PlatformKind;
  keyProvider?: KeyProvider;
  keyProviderPreference?: DeploymentProviderPreference;
  keyfilePath?: string;
  credentialsDirectory?: string;
  secretStore?: SecretStore;
  trustedTimeGate?: TrustedTimeGate;
  trustedTimeOptions?: TrustedTimeGateOptions;
  brainInit?: BrainInitConfig;
  connectorInit?: ConnectorWorkerInitOptions;
  brainWorkerModulePath?: string;
  connectorWorkerModulePath?: string;
  brainTransportFactory?: () => WorkerProcessTransport;
  connectorTransportFactory?: () => WorkerProcessTransport;
  maxCaptureOutstandingRequests?: number;
  maxCaptureOutstandingBytes?: number;
  captureRelayTimeoutMs?: number;
  rpcTimeoutMs?: number;
  initTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}

export interface HeadlessDaemonHandle {
  readonly baseDir: string;
  readonly installationId: string;
  readonly profileId: string;
  readonly runtimeMode: RuntimeMode;
  readonly hostKind: HostRuntimeKind;
  readonly lock: DaemonLockHandle;
  readonly keyProvider: KeyProvider | null;
  readonly trustedTimeGate: TrustedTimeGate;
  readonly initialTimeStatus: TrustedTimeGateStatus;
  readonly runtime: SplitDesktopRuntimeHandle;
  stop(): Promise<void>;
}

/**
 * Pure Node.js, Electron-independent headless daemon core (ADR 008 Phase 1, MNE-860).
 *
 * Acquires the exclusive installation lock (`<baseDir>/daemon.lock`), evaluates the
 * trusted time gate, binds a production KeyProvider, and supervises isolated Brain +
 * Connector child processes over bounded, generation-fenced Node IPC tunnels.
 */
export async function startHeadlessDaemon(
  options: HeadlessDaemonOptions,
): Promise<HeadlessDaemonHandle> {
  const baseDir = path.resolve(options.baseDir);
  const installationId = options.installationId ?? "default-installation";
  const profileId = options.profileId ?? "default";
  const runtimeMode: RuntimeMode = options.runtimeMode ?? "single_user";
  const hostKind: HostRuntimeKind = options.hostKind ?? "headless";
  const platformKind: PlatformKind = options.platformKind ?? getPlatformKind();

  const lock = acquireExclusiveDaemonLock(baseDir, { now: options.now });

  const profileDir = path.join(baseDir, "profiles", profileId);
  const vaultDir = options.brainInit?.vaultDir ?? path.join(profileDir, "vault");
  const connectorDir = options.connectorInit?.userDataDir ?? path.join(profileDir, "connector");
  const secretsDir = path.join(profileDir, "secrets");
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(connectorDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });

  const trustedTimeGate =
    options.trustedTimeGate ??
    new TrustedTimeGate({
      ...(options.trustedTimeOptions ?? {}),
      ...(options.now ? { now: options.now } : {}),
    });

  let runtime: SplitDesktopRuntimeHandle | null = null;
  try {
    const initialTimeStatus = await trustedTimeGate.evaluate();

    let keyProvider: KeyProvider | null = options.keyProvider ?? null;
    let secretStore: SecretStore | undefined = options.secretStore;

    if (!secretStore) {
      keyProvider ??= createProductionKeyProvider({
        dataDir: baseDir,
        platform: platformKind,
        preference: options.keyProviderPreference,
        env: options.env,
        keyfilePath: options.keyfilePath,
        credentialsDirectory: options.credentialsDirectory,
        existingVaultDataPaths: [path.join(vaultDir, "vault.sqlite")],
      });
      secretStore = createKeyProviderSecretStore({
        provider: keyProvider,
        installationId,
        profileId,
        secretsDir,
        existingVaultDataPaths: [path.join(vaultDir, "vault.sqlite")],
      });
    }

    const brainInit: BrainInitConfig = {
      ...(options.brainInit ?? {}),
      vaultDir,
      runtimeMode,
      hostKind,
      platformKind,
      allowTestSecretStoreFallback: false,
      // When host clock is untrusted (e.g., RTC-less cold boot before NTP sync),
      // block cloud broker connection / writer lease acquisition until time recovers.
      ...(!initialTimeStatus.trusted
        ? { brokerBaseUrl: undefined, authToken: undefined }
        : {}),
    };

    const connectorInit: ConnectorWorkerInitOptions = {
      ...(options.connectorInit ?? {}),
      userDataDir: connectorDir,
      platformKind,
      runtimeMode,
      hostKind,
      useTunnelForVaultCapture: true,
    };

    runtime = await startSplitDesktopRuntime({
      profileId,
      brainInit,
      connectorInit,
      secretStore,
      useTunnelForVaultCapture: true,
      maxCaptureOutstandingRequests: options.maxCaptureOutstandingRequests,
      maxCaptureOutstandingBytes: options.maxCaptureOutstandingBytes,
      captureRelayTimeoutMs: options.captureRelayTimeoutMs,
      rpcTimeoutMs: options.rpcTimeoutMs,
      initTimeoutMs: options.initTimeoutMs,
      brainTransportFactory:
        options.brainTransportFactory ??
        (() =>
          createNodeBrainWorkerTransport({
            workerModulePath: options.brainWorkerModulePath,
            profileId,
            cwd: vaultDir,
            baseEnv: options.env,
          })),
      connectorTransportFactory:
        options.connectorTransportFactory ??
        (() =>
          createNodeConnectorWorkerTransport({
            workerModulePath: options.connectorWorkerModulePath,
            profileId,
            cwd: connectorDir,
            baseEnv: options.env,
          })),
    });

    let stopped = false;
    return {
      baseDir,
      installationId,
      profileId,
      runtimeMode,
      hostKind,
      lock,
      keyProvider,
      trustedTimeGate,
      initialTimeStatus,
      runtime,
      async stop(): Promise<void> {
        if (stopped) return;
        stopped = true;
        try {
          await runtime?.stop();
        } finally {
          lock.release();
        }
      },
    };
  } catch (err) {
    if (runtime) {
      await runtime.stop().catch(() => {});
    }
    lock.release();
    throw err;
  }
}
