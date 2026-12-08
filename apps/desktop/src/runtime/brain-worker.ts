import crypto from "node:crypto";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  VaultCaptureRequestSchema,
  type VaultCaptureLeaseStatus,
} from "@mnevie/brain-ports/ipc";
import {
  createInMemoryBrainPortsBundle,
  type InMemoryBrainPortsBundle,
} from "@mnevie/brain-ports/stubs";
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

export interface BrainWorkerControllerDeps {
  bundleFactory?: (config: BrainInitConfig) => InMemoryBrainPortsBundle;
  now?: () => number;
}

export interface BrainWorkerController {
  getStats(): Promise<BrainVaultStatsSnapshot>;
  dispose(): void;
}

export function createBrainWorkerController(
  port: ParentPortLike,
  deps: BrainWorkerControllerDeps = {},
): BrainWorkerController {
  let disposed = false;
  let initialized = false;
  let deviceId = "desktop-device-1";
  let vaultId = `vault-${crypto.randomUUID()}`;
  // Vault DEK is generated and retained strictly inside Brain utilityProcess memory; never serialized over IPC.
  let vaultDek: Buffer | null = crypto.randomBytes(32);
  let vaultLocked = false;
  let leaseMode: VaultCaptureLeaseStatus = "unleased";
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

  function post(message: BrainToMainMessage): void {
    if (!disposed) {
      port.postMessage(message);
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

    const res = await bundle.vaultCapture.handleCapture(parsed.data);
    leaseMode = res.leaseStatus;
    if (res.ok) {
      for (const id of res.committedEvidenceIds) {
        seenEvidenceIds.add(id);
      }
      trackedCursors.set(
        `${parsed.data.sourceAccountId}:${parsed.data.channelId}`,
        res.cursorCheckpoint,
      );
    }

    return {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      type: "vault_capture_response",
      requestId: reqMsg.requestId,
      response: res,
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

  async function buildStats(): Promise<BrainVaultStatsSnapshot> {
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
      writerGeneration: activeLease?.writerGeneration ?? bundle.organizer.getCurrentWriterGeneration(),
      committedEvidenceCount: seenEvidenceIds.size,
      captureCursors: cursors,
    };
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
        initialized = true;
        post({ type: "rpc_result", requestId: msg.requestId, data: await buildStats() });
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
        post({ type: "rpc_result", requestId: msg.requestId, data: await buildStats() });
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
          leaseMode = "unleased";
        } else if (msg.mode === "active_self") {
          await bundle.organizer.acquireLease({
            brainDeviceId: deviceId,
            takeover: true,
          });
          leaseMode = "active_self";
        } else if (msg.mode === "superseded_other") {
          await bundle.organizer.acquireLease({
            brainDeviceId: "other-displacing-device",
            takeover: true,
          });
          leaseMode = "superseded_other";
        }
        post({ type: "rpc_result", requestId: msg.requestId, data: await buildStats() });
        return;
      }

      case "tunnel_vault_capture_request": {
        const reply = await processCaptureRequestMessage(msg.message);
        post({ type: "tunnel_vault_capture_response", message: reply });
        return;
      }

      case "stop": {
        detachCapturePort();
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
