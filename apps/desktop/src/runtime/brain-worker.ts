import crypto from "node:crypto";
import path from "node:path";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  VaultCaptureRequestSchema,
  type VaultCaptureLeaseStatus,
} from "@mnevie/brain-ports/ipc";
import type { JobQueueMode } from "@mnevie/brain-ports";
import {
  createInMemoryBrainPortsBundle,
  type InMemoryBrainPortsBundle,
} from "@mnevie/brain-ports/stubs";
import type { EmailDailyQuotaStatus } from "../ui/ipc-types.js";
import {
  BrainConnectionManager,
  type BrokerStreamConnector,
} from "./brain-connection-manager.js";
import {
  isMainToBrainMessage,
  isVaultCapturePortRequest,
  wrapRawMessagePort,
  type BrainInitConfig,
  type BrainToMainMessage,
  type BrainVaultStatsSnapshot,
  type MainToBrainMessage,
  type MessagePortLike,
  type ParentPortLike,
  type RawMessagePortLike,
  type VaultCapturePortRequestMessage,
  type VaultCapturePortResponseMessage,
} from "./brain-ipc-protocol.js";
import {
  LeaseStateMachine,
  type LeaseStateSnapshot,
} from "./lease-state-machine.js";
import {
  SystemResourceMonitor,
  type SystemResourceProbe,
  type SystemResourceScheduleDecision,
} from "./system-resource-monitor.js";

export interface BrainWorkerControllerDeps {
  bundleFactory?: (config: BrainInitConfig) => InMemoryBrainPortsBundle;
  fetchImpl?: typeof fetch;
  streamConnector?: BrokerStreamConnector;
  resourceProbe?: SystemResourceProbe;
  brainVersion?: string;
  now?: () => number;
}

export interface BrainWorkerController {
  getStats(): Promise<BrainVaultStatsSnapshot>;
  dispose(): void;
}

function resolvePersistStatePath(cfg: BrainInitConfig): string | undefined {
  if (cfg.persistStatePath?.trim()) {
    return cfg.persistStatePath.trim();
  }
  if (cfg.vaultDir?.trim()) {
    return path.join(cfg.vaultDir.trim(), "brain-runtime-state.json");
  }
  return undefined;
}

function computeEffectiveQueueMode(
  leaseSnap: LeaseStateSnapshot,
  sysDecision: SystemResourceScheduleDecision,
): JobQueueMode {
  if (
    leaseSnap.state === "forced_update_required" ||
    leaseSnap.lastKnownLeaseState === "confirmed_another_holder" ||
    sysDecision.forcedPauseMode === "paused_all" ||
    leaseSnap.pauseMode === "paused_all"
  ) {
    return "paused_all";
  }
  if (
    leaseSnap.pauseMode === "paused_processing" ||
    leaseSnap.state === "offline_lease_unverified" ||
    !sysDecision.allowLiveLane
  ) {
    return "paused_processing";
  }
  return "active";
}

export function createBrainWorkerController(
  port: ParentPortLike,
  deps: BrainWorkerControllerDeps = {},
): BrainWorkerController {
  const nowFn = deps.now ?? (() => Date.now());
  const defaultBrainVersion = deps.brainVersion ?? "0.1.1";

  let disposed = false;
  let initialized = false;
  let deviceId = "desktop-device-1";
  let vaultId = `vault-${crypto.randomUUID()}`;
  // Vault DEK is generated and retained strictly inside Brain utilityProcess memory; never serialized over IPC.
  let vaultDek: Buffer | null = crypto.randomBytes(32);
  let vaultLocked = false;
  let leaseMode: VaultCaptureLeaseStatus = "unleased";
  let liveQueued = 0;
  let backfillQueued = 0;
  let emailQuota: EmailDailyQuotaStatus | null = null;

  let bundle: InMemoryBrainPortsBundle = (
    deps.bundleFactory ??
    ((cfg) =>
      createInMemoryBrainPortsBundle({
        deviceId: cfg.deviceId ?? deviceId,
        now: deps.now,
      }))
  )({ deviceId });

  const trackedCursors = new Map<string, string>();
  const seenEvidenceIds = new Set<string>();

  let capturePort: MessagePortLike | null = null;
  let unsubCapturePortMsg: (() => void) | null = null;
  let unsubCapturePortClose: (() => void) | null = null;

  let leaseStateMachine = new LeaseStateMachine({
    deviceId,
    currentBrainVersion: defaultBrainVersion,
    now: nowFn,
  });
  let systemResourceMonitor = new SystemResourceMonitor({
    probe: deps.resourceProbe,
    pollIntervalMs: 0,
    now: nowFn,
  });
  let connectionManager = new BrainConnectionManager(
    {
      deviceId,
      brainVersion: defaultBrainVersion,
    },
    {
      leaseStateMachine,
      fetchImpl: deps.fetchImpl,
      streamConnector: deps.streamConnector,
      now: nowFn,
    },
  );
  let unsubLease: (() => void) | null = null;
  let unsubSys: (() => void) | null = null;
  let unsubConn: (() => void) | null = null;

  function post(message: BrainToMainMessage): void {
    if (!disposed) {
      port.postMessage(message);
    }
  }

  async function syncRuntimeModes(): Promise<JobQueueMode> {
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();
    if (leaseSnap.lowDiskSpace !== sysDecision.lowDiskSpace) {
      leaseStateMachine.setLowDiskSpace(sysDecision.lowDiskSpace);
    }
    const updatedLeaseSnap = leaseStateMachine.getSnapshot();
    leaseMode = updatedLeaseSnap.vaultCaptureLeaseStatus;
    bundle.vaultCapture.setDiskLow(sysDecision.lowDiskSpace);
    const effectiveMode = computeEffectiveQueueMode(updatedLeaseSnap, sysDecision);
    await bundle.jobQueue.setMode(effectiveMode);
    return effectiveMode;
  }

  async function buildStats(): Promise<BrainVaultStatsSnapshot> {
    const effectiveQueueMode = await syncRuntimeModes();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();
    const connSnap = connectionManager.getStatus();
    const activeLease = bundle.organizer.getActiveLeaseSnapshot();

    const cursors: Record<string, string> = {};
    for (const [k, v] of trackedCursors.entries()) {
      cursors[k] = v;
    }

    return {
      initialized,
      vaultId,
      hasVaultDek: Boolean(vaultDek && vaultDek.byteLength === 32),
      vaultLocked,
      leaseMode,
      writerGeneration: Math.max(
        leaseSnap.writerGeneration,
        activeLease?.writerGeneration ?? bundle.organizer.getCurrentWriterGeneration(),
      ),
      committedEvidenceCount: seenEvidenceIds.size,
      captureCursors: cursors,
      connectionStatus: connSnap.status,
      reconnectAttempt: connSnap.reconnectAttempt,
      leaseState: leaseSnap.state,
      holderDeviceLabel: leaseSnap.holderDeviceLabel,
      pauseMode: leaseSnap.pauseMode,
      effectiveQueueMode,
      lowDiskSpace: sysDecision.lowDiskSpace,
      freeDiskBytes: Number.isFinite(sysDecision.sample.freeDiskBytes)
        ? sysDecision.sample.freeDiskBytes
        : null,
      schedulerThrottled: sysDecision.schedulerThrottled,
      onBattery: sysDecision.sample.onBattery,
      systemWarningMessage: sysDecision.warningMessage,
      forcedUpdate: leaseSnap.forcedUpdate
        ? {
            minSupportedVersion: leaseSnap.forcedUpdate.minSupportedVersion,
            reason: leaseSnap.forcedUpdate.reason,
            ...(leaseSnap.forcedUpdate.upgradeUrl
              ? { upgradeUrl: leaseSnap.forcedUpdate.upgradeUrl }
              : {}),
          }
        : null,
      lastProcessedAtIso: leaseSnap.lastProcessedAtIso,
      liveQueued,
      backfillQueued,
      emailQuota: emailQuota ? { ...emailQuota } : null,
    };
  }

  function publishStatusChanged(): void {
    if (!initialized || disposed) {
      return;
    }
    void buildStats()
      .then((stats) => {
        if (!disposed) {
          post({ type: "brain_status_changed", stats });
        }
      })
      .catch(() => {});
  }

  function bindManagers(cfg: BrainInitConfig): void {
    unsubLease?.();
    unsubSys?.();
    unsubConn?.();
    connectionManager.dispose();
    systemResourceMonitor.stop();

    const brainVersion = cfg.brainVersion?.trim() || defaultBrainVersion;
    const persistPath = resolvePersistStatePath(cfg);

    leaseStateMachine = new LeaseStateMachine({
      deviceId,
      currentBrainVersion: brainVersion,
      persistPath,
      now: nowFn,
    });
    if (cfg.signedInUserId) {
      leaseStateMachine.onSignedIn({ userId: cfg.signedInUserId });
    } else if (cfg.signedInUserId === null) {
      leaseStateMachine.onSignedOut();
    }

    systemResourceMonitor = new SystemResourceMonitor({
      vaultDir: cfg.vaultDir,
      thresholds:
        cfg.minCaptureDiskBytes !== undefined
          ? { minCaptureDiskBytes: cfg.minCaptureDiskBytes }
          : undefined,
      probe: deps.resourceProbe,
      initialOnBattery: cfg.initialOnBattery,
      pollIntervalMs: cfg.vaultDir ? 30_000 : 0,
      now: nowFn,
    });

    connectionManager = new BrainConnectionManager(
      {
        deviceId,
        brainVersion,
        protocolVersion: cfg.protocolVersion,
        brokerBaseUrl: cfg.brokerBaseUrl,
        authToken: cfg.authToken,
        upgradeUrl: cfg.upgradeUrl,
      },
      {
        leaseStateMachine,
        fetchImpl: deps.fetchImpl,
        streamConnector: deps.streamConnector,
        now: nowFn,
      },
    );

    unsubLease = leaseStateMachine.onChange(() => {
      publishStatusChanged();
    });
    unsubSys = systemResourceMonitor.onDecisionChanged((decision) => {
      leaseStateMachine.setLowDiskSpace(decision.lowDiskSpace);
      publishStatusChanged();
    });
    unsubConn = connectionManager.onStatusChanged(() => {
      publishStatusChanged();
    });

    leaseStateMachine.setLowDiskSpace(systemResourceMonitor.getDecision().lowDiskSpace);
    if (cfg.vaultDir) {
      systemResourceMonitor.start();
    }
  }

  function detachCapturePort(): void {
    unsubCapturePortMsg?.();
    unsubCapturePortMsg = null;
    unsubCapturePortClose?.();
    unsubCapturePortClose = null;
    try {
      capturePort?.close();
    } catch {
      // Best-effort port close
    }
    capturePort = null;
  }

  async function processCaptureRequestMessage(
    reqMsg: VaultCapturePortRequestMessage,
  ): Promise<VaultCapturePortResponseMessage> {
    const parsed = VaultCaptureRequestSchema.safeParse(reqMsg.payload);
    if (!parsed.success) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: reqMsg.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: "invalid",
          leaseStatus: leaseMode,
          errorCode: "invalid_event",
        },
      };
    }

    const effectiveMode = await syncRuntimeModes();
    const leaseSnap = leaseStateMachine.getSnapshot();
    const sysDecision = systemResourceMonitor.getDecision();

    if (vaultLocked) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "vault_locked",
        },
      };
    }

    if (sysDecision.lowDiskSpace) {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "disk_low",
        },
      };
    }

    if (leaseSnap.lastKnownLeaseState === "confirmed_another_holder") {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: "superseded_other",
          errorCode: "lease_superseded",
        },
      };
    }

    if (effectiveMode === "paused_all") {
      return {
        channel: VAULT_CAPTURE_IPC_CHANNEL,
        type: "vault_capture_response",
        requestId: reqMsg.requestId,
        response: {
          ok: false,
          requestId: parsed.data.requestId,
          committedEvidenceIds: [],
          deduplicatedCount: 0,
          cursorCheckpoint: parsed.data.cursorCheckpoint,
          leaseStatus: leaseSnap.vaultCaptureLeaseStatus,
          errorCode: "paused_all",
        },
      };
    }

    const res = await bundle.vaultCapture.handleCapture(parsed.data);
    if (res.leaseStatus === "superseded_other" || res.errorCode === "lease_superseded") {
      leaseStateMachine.onAnotherHolderConfirmed({
        writerGeneration: parsed.data.observedLeaseGeneration,
      });
    }
    leaseMode = leaseStateMachine.getSnapshot().vaultCaptureLeaseStatus;

    if (res.ok) {
      for (const id of res.committedEvidenceIds) {
        seenEvidenceIds.add(id);
      }
      trackedCursors.set(
        `${parsed.data.sourceAccountId}:${parsed.data.channelId}`,
        res.cursorCheckpoint,
      );
      if (res.committedEvidenceIds.length > 0) {
        if (effectiveMode === "paused_processing" || !leaseSnap.capabilities.canProcess) {
          let newBackfill = 0;
          for (const ev of parsed.data.events) {
            if (ev.mode === "backfill") newBackfill += 1;
          }
          // Bound queued delta to newly committed items
          const totalCommitted = res.committedEvidenceIds.length;
          const bf = Math.min(totalCommitted, newBackfill);
          const lv = Math.max(0, totalCommitted - bf);
          backfillQueued += bf;
          liveQueued += lv;
        } else {
          leaseStateMachine.recordProcessedAt(new Date(nowFn()).toISOString());
        }
        publishStatusChanged();
      }
    }

    return {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      type: "vault_capture_response",
      requestId: reqMsg.requestId,
      response: {
        ...res,
        leaseStatus: leaseStateMachine.getSnapshot().vaultCaptureLeaseStatus,
      },
    };
  }

  function attachCapturePort(rawPort: RawMessagePortLike): void {
    detachCapturePort();
    const wrapped = wrapRawMessagePort(rawPort);
    capturePort = wrapped;

    unsubCapturePortMsg = wrapped.onMessage((raw) => {
      if (disposed || !isVaultCapturePortRequest(raw)) {
        return;
      }
      void processCaptureRequestMessage(raw)
        .then((reply) => {
          if (!disposed && capturePort === wrapped) {
            wrapped.postMessage(reply);
          }
        })
        .catch((err) => {
          if (!disposed && capturePort === wrapped) {
            wrapped.postMessage({
              channel: VAULT_CAPTURE_IPC_CHANNEL,
              type: "vault_capture_response",
              requestId: raw.requestId,
              error: {
                code: "brain_capture_internal_error",
                message: err instanceof Error ? err.message : "Vault capture failed",
              },
            } satisfies VaultCapturePortResponseMessage);
          }
        });
    });

    unsubCapturePortClose = wrapped.onClose(() => {
      if (capturePort === wrapped) {
        capturePort = null;
        unsubCapturePortMsg = null;
        unsubCapturePortClose = null;
      }
    });

    wrapped.start();
  }

  async function handleCommand(
    msg: MainToBrainMessage,
    ports?: readonly unknown[],
  ): Promise<void> {
    switch (msg.type) {
      case "ping": {
        post({ type: "pong", requestId: msg.requestId });
        return;
      }

      case "init": {
        deviceId = msg.config.deviceId?.trim() || deviceId;
        if (msg.config.vaultId?.trim()) {
          vaultId = msg.config.vaultId.trim();
        }
        if (!vaultDek) {
          vaultDek = crypto.randomBytes(32);
        }
        bundle = (
          deps.bundleFactory ??
          ((cfg) =>
            createInMemoryBrainPortsBundle({
              deviceId: cfg.deviceId ?? deviceId,
              now: deps.now,
            }))
        )({ ...msg.config, deviceId });
        bundle.vaultCapture.setVaultLocked(vaultLocked);
        bindManagers(msg.config);

        if (msg.config.brokerBaseUrl && msg.config.authToken) {
          void connectionManager.start().catch(() => {});
        }

        initialized = true;
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "attach_vault_capture_port": {
        const rawPort = ports?.[0] as RawMessagePortLike | undefined;
        if (!rawPort || typeof rawPort.postMessage !== "function") {
          post({
            type: "rpc_error",
            requestId: msg.requestId,
            errorCode: "missing_message_port",
            message: "attach_vault_capture_port requires a transferred MessagePort.",
          });
          return;
        }
        attachCapturePort(rawPort);
        post({ type: "rpc_result", requestId: msg.requestId, data: { attached: true } });
        return;
      }

      case "get_vault_stats": {
        post({ type: "rpc_result", requestId: msg.requestId, data: await buildStats() });
        return;
      }

      case "set_vault_locked": {
        vaultLocked = msg.locked;
        bundle.vaultCapture.setVaultLocked(msg.locked);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "set_lease_mode": {
        if (msg.mode === "unleased") {
          const active = bundle.organizer.getActiveLeaseSnapshot();
          if (active && active.status === "active") {
            await bundle.organizer.releaseLease({
              leaseId: active.leaseId,
              brainDeviceId: active.brainDeviceId,
              writerGeneration: active.writerGeneration,
            });
          }
          leaseStateMachine.onLeaseReleased();
          leaseMode = "unleased";
        } else if (msg.mode === "active_self") {
          const acquired = await bundle.organizer.acquireLease({
            brainDeviceId: deviceId,
            takeover: true,
          });
          leaseStateMachine.onTakeoverConfirmed({
            leaseId: acquired.leaseId,
            writerGeneration: msg.writerGeneration ?? acquired.writerGeneration,
            expiresAtIso: acquired.expiresAt,
          });
          leaseMode = "active_self";
        } else if (msg.mode === "superseded_other") {
          const displaced = await bundle.organizer.acquireLease({
            brainDeviceId: "other-displacing-device",
            takeover: true,
          });
          leaseStateMachine.onAnotherHolderConfirmed({
            holderDeviceId: displaced.brainDeviceId,
            holderDeviceLabel: "Another device",
            writerGeneration: msg.writerGeneration ?? displaced.writerGeneration,
          });
          leaseMode = "superseded_other";
        }
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "set_pause_mode": {
        leaseStateMachine.setPauseMode(msg.pauseMode);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "update_system_resources": {
        systemResourceMonitor.applySampleOverride(msg.sample);
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "configure_broker_session": {
        if (msg.signedInUserId === null) {
          await connectionManager.disconnect({ releaseLease: Boolean(msg.releaseLease) });
          leaseStateMachine.onSignedOut();
        } else {
          if (msg.signedInUserId) {
            leaseStateMachine.onSignedIn({ userId: msg.signedInUserId });
          }
          connectionManager.configure({
            brokerBaseUrl: msg.brokerBaseUrl,
            authToken: msg.authToken,
          });
          if (msg.connect) {
            await connectionManager.start({ takeover: Boolean(msg.takeover) });
          } else if (msg.connect === false) {
            await connectionManager.disconnect({ releaseLease: Boolean(msg.releaseLease) });
          }
        }
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "set_email_quota_status": {
        emailQuota = msg.quota ? { ...msg.quota } : null;
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        post({ type: "brain_status_changed", stats });
        return;
      }

      case "record_processed_event": {
        if (msg.liveQueued !== undefined) {
          liveQueued = Math.max(0, msg.liveQueued);
        }
        if (msg.backfillQueued !== undefined) {
          backfillQueued = Math.max(0, msg.backfillQueued);
        }
        leaseStateMachine.recordProcessedAt(
          msg.processedAtIso ?? new Date(nowFn()).toISOString(),
        );
        const stats = await buildStats();
        post({ type: "rpc_result", requestId: msg.requestId, data: stats });
        return;
      }

      case "tunnel_vault_capture_request": {
        const reply = await processCaptureRequestMessage(msg.message);
        post({ type: "tunnel_vault_capture_response", message: reply });
        return;
      }

      case "stop": {
        detachCapturePort();
        unsubLease?.();
        unsubSys?.();
        unsubConn?.();
        await connectionManager.disconnect({ releaseLease: false }).catch(() => {});
        connectionManager.dispose();
        systemResourceMonitor.stop();
        if (vaultDek) {
          vaultDek.fill(0);
          vaultDek = null;
        }
        post({ type: "rpc_result", requestId: msg.requestId, data: { stopped: true } });
        return;
      }
    }
  }

  const onMessage = (ev: { data: unknown; ports?: unknown[] }): void => {
    const msg = ev.data;
    if (!isMainToBrainMessage(msg)) {
      return;
    }
    void handleCommand(msg, ev.ports).catch((err) => {
      if ("requestId" in msg && typeof msg.requestId === "string") {
        post({
          type: "rpc_error",
          requestId: msg.requestId,
          errorCode: "brain_worker_command_failed",
          message: err instanceof Error ? err.message : "Brain worker command failed",
        });
      } else {
        post({
          type: "error",
          errorCode: "brain_worker_command_failed",
          message: err instanceof Error ? err.message : "Brain worker command failed",
        });
      }
    });
  };

  port.on("message", onMessage);
  post({ type: "ready", pid: process.pid });

  return {
    getStats: buildStats,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      port.off?.("message", onMessage);
      port.removeListener?.("message", onMessage);
      detachCapturePort();
      unsubLease?.();
      unsubSys?.();
      unsubConn?.();
      connectionManager.dispose();
      systemResourceMonitor.stop();
      if (vaultDek) {
        vaultDek.fill(0);
        vaultDek = null;
      }
    },
  };
}

if (typeof process.parentPort !== "undefined" && process.parentPort !== null) {
  createBrainWorkerController(process.parentPort as ParentPortLike);
} else if (process.env.MNEVIE_WORKER_CHILD_IPC === "1" && typeof process.send === "function") {
  const childPort: ParentPortLike = {
    postMessage(message: unknown) {
      process.send?.(message);
    },
    on(_event, listener) {
      const wrapped = (data: unknown) => listener({ data });
      process.on("message", wrapped);
      (listener as { __wrapped?: (d: unknown) => void }).__wrapped = wrapped;
    },
    off(_event, listener) {
      const wrapped = (listener as { __wrapped?: (d: unknown) => void }).__wrapped;
      if (wrapped) {
        process.off("message", wrapped);
      }
    },
  };
  createBrainWorkerController(childPort);
}
