import { randomUUID } from "node:crypto";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  type VaultCaptureRequest,
  type VaultCaptureResponse,
} from "@mnevie/brain-ports/ipc";
import { deepMergeRecords } from "@mnevie/connector-core";
import {
  isMainToConnectorMessage,
  isVaultCapturePortResponse,
  wrapRawMessagePort,
  type ConnectorToMainMessage,
  type MainToConnectorMessage,
  type MessagePortLike,
  type ParentPortLike,
  type RawMessagePortLike,
  type VaultCapturePortRequestMessage,
  type VaultCapturePortResponseMessage,
} from "./brain-ipc-protocol.js";
import {
  startDesktopHostService,
  type DesktopHostServiceHandle,
  type DesktopHostServiceOptions,
} from "./desktop-host-service.js";

export interface ConnectorWorkerControllerDeps {
  captureTimeoutMs?: number;
  hostServiceStarter?: (
    options: DesktopHostServiceOptions,
  ) => Promise<DesktopHostServiceHandle>;
}

export interface ConnectorWorkerController {
  getHostService(): DesktopHostServiceHandle | null;
  dispose(): void;
}

export function createConnectorWorkerController(
  port: ParentPortLike,
  deps: ConnectorWorkerControllerDeps = {},
): ConnectorWorkerController {
  const captureTimeoutMs = deps.captureTimeoutMs ?? 15_000;
  const startHost = deps.hostServiceStarter ?? startDesktopHostService;

  let disposed = false;
  let hostService: DesktopHostServiceHandle | null = null;
  let unsubHostState: (() => void) | null = null;
  let useTunnelMode = false;

  let capturePort: MessagePortLike | null = null;
  let unsubCapturePortMsg: (() => void) | null = null;
  let unsubCapturePortClose: (() => void) | null = null;

  const pendingCaptures = new Map<
    string,
    {
      resolve: (res: VaultCaptureResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function post(message: ConnectorToMainMessage): void {
    if (!disposed) {
      port.postMessage(message);
    }
  }

  function rejectAllPendingCaptures(err: Error): void {
    for (const [id, pending] of pendingCaptures) {
      clearTimeout(pending.timer);
      pending.reject(err);
      pendingCaptures.delete(id);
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
      // Best-effort close
    }
    capturePort = null;
    rejectAllPendingCaptures(
      Object.assign(new Error("vault_capture_port_unavailable"), {
        code: "vault_capture_port_unavailable",
      }),
    );
  }

  function handlePortResponseMessage(msg: VaultCapturePortResponseMessage): void {
    const pending = pendingCaptures.get(msg.requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    pendingCaptures.delete(msg.requestId);
    if (msg.error) {
      pending.reject(
        Object.assign(new Error(msg.error.message), {
          code: msg.error.code,
        }),
      );
      return;
    }
    if (!msg.response) {
      pending.reject(
        Object.assign(new Error("vault_capture_empty_response"), {
          code: "vault_capture_empty_response",
        }),
      );
      return;
    }
    pending.resolve(msg.response);
  }

  function attachCapturePort(rawPort: RawMessagePortLike): void {
    detachCapturePort();
    const wrapped = wrapRawMessagePort(rawPort);
    capturePort = wrapped;

    unsubCapturePortMsg = wrapped.onMessage((raw) => {
      if (disposed || !isVaultCapturePortResponse(raw)) {
        return;
      }
      handlePortResponseMessage(raw);
    });

    unsubCapturePortClose = wrapped.onClose(() => {
      if (capturePort === wrapped) {
        capturePort = null;
        unsubCapturePortMsg = null;
        unsubCapturePortClose = null;
        rejectAllPendingCaptures(
          Object.assign(new Error("vault_capture_port_unavailable"), {
            code: "vault_capture_port_unavailable",
          }),
        );
      }
    });

    wrapped.start();
    if (hostService) {
      void hostService.invokeAction("outgoing", "local-brain", "drain_now").catch(() => {});
    }
  }

  async function sendVaultCaptureRequest(
    channel: string,
    request: VaultCaptureRequest,
  ): Promise<VaultCaptureResponse> {
    if (disposed) {
      throw Object.assign(new Error("connector_worker_disposed"), {
        code: "connector_worker_disposed",
      });
    }
    if (channel !== VAULT_CAPTURE_IPC_CHANNEL) {
      throw Object.assign(new Error(`Unsupported Vault Capture channel: ${channel}`), {
        code: "unsupported_capture_channel",
      });
    }

    const requestId = request.requestId || randomUUID();
    const wireMsg: VaultCapturePortRequestMessage = {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      type: "vault_capture_request",
      requestId,
      payload: request,
    };

    if (capturePort) {
      const activePort = capturePort;
      return await new Promise<VaultCaptureResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCaptures.delete(requestId);
          reject(
            Object.assign(new Error("vault_capture_ipc_timeout"), {
              code: "vault_capture_ipc_timeout",
            }),
          );
        }, captureTimeoutMs);
        pendingCaptures.set(requestId, { resolve, reject, timer });
        try {
          activePort.postMessage(wireMsg);
        } catch (err) {
          clearTimeout(timer);
          pendingCaptures.delete(requestId);
          reject(
            Object.assign(
              new Error(err instanceof Error ? err.message : "vault_capture_port_post_failed"),
              { code: "vault_capture_port_unavailable" },
            ),
          );
        }
      });
    }

    if (useTunnelMode) {
      return await new Promise<VaultCaptureResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCaptures.delete(requestId);
          reject(
            Object.assign(new Error("vault_capture_ipc_timeout"), {
              code: "vault_capture_ipc_timeout",
            }),
          );
        }, captureTimeoutMs);
        pendingCaptures.set(requestId, { resolve, reject, timer });
        post({ type: "tunnel_vault_capture_request", message: wireMsg });
      });
    }

    throw Object.assign(new Error("vault_capture_port_unavailable"), {
      code: "vault_capture_port_unavailable",
    });
  }

  function requireHost(): DesktopHostServiceHandle {
    if (!hostService) {
      throw Object.assign(new Error("Connector host service is not initialized."), {
        code: "connector_host_not_initialized",
      });
    }
    return hostService;
  }

  async function handleCommand(
    msg: MainToConnectorMessage,
    ports?: readonly unknown[],
  ): Promise<void> {
    switch (msg.type) {
      case "ping": {
        post({ type: "pong", requestId: msg.requestId });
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

      case "tunnel_vault_capture_response": {
        if (msg.disconnected) {
          rejectAllPendingCaptures(
            Object.assign(new Error("vault_capture_port_unavailable"), {
              code: "vault_capture_port_unavailable",
            }),
          );
          if (msg.message.requestId === "disconnected") {
            return;
          }
        }
        handlePortResponseMessage(msg.message);
        return;
      }

      case "init": {
        if (hostService) {
          unsubHostState?.();
          unsubHostState = null;
          await hostService.stop();
          hostService = null;
        }
        useTunnelMode = Boolean(msg.options.useTunnelForVaultCapture);
        const existingLocalBrainOverride =
          msg.options.pluginConfigOverrides?.["local-brain"] ?? {};
        const mergedOverrides: Record<string, Record<string, unknown>> = {
          ...(msg.options.pluginConfigOverrides ?? {}),
          "local-brain": deepMergeRecords(existingLocalBrainOverride, {
            sendVaultCaptureRequest,
          }),
        };

        hostService = await startHost({
          appName: msg.options.appName,
          appVersion: msg.options.appVersion,
          userDataDir: msg.options.userDataDir,
          platformKind: msg.options.platformKind,
          runtimeMode: msg.options.runtimeMode,
          hostKind: msg.options.hostKind,
          connectorsConfig: msg.options.connectorsConfig,
          connectorsConfigPath: msg.options.connectorsConfigPath,
          pluginConfigOverrides: mergedOverrides,
          shutdownTimeoutMs: msg.options.shutdownTimeoutMs,
          enableTestDispatch: msg.options.enableTestDispatch,
          onPauseModeRequested: (pauseMode) => {
            post({ type: "brain_pause_mode_requested", pauseMode });
          },
          onError: (err) => {
            post({
              type: "error",
              errorCode: "connector_host_error",
              message: err instanceof Error ? err.message : String(err),
            });
          },
        });
        unsubHostState = hostService.onStateChanged((state) => {
          post({ type: "ui_state", state });
        });
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: hostService.getUiState(),
        });
        return;
      }

      case "get_ui_state": {
        post({
          type: "rpc_result",
          requestId: msg.requestId,
          data: requireHost().getUiState(),
        });
        return;
      }

      case "invoke_action": {
        const res = await requireHost().invokeAction(
          msg.direction,
          msg.connectorId,
          msg.actionId,
          msg.payload,
        );
        post({ type: "rpc_result", requestId: msg.requestId, data: res });
        return;
      }

      case "filters_set_mode": {
        const state = await requireHost().filters.setMode(msg.connectorId, msg.mode);
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "filters_toggle_excluded": {
        const state = await requireHost().filters.toggleExcluded(
          msg.connectorId,
          msg.externalId,
          msg.excluded,
        );
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "filters_toggle_attachments": {
        const state = await requireHost().filters.toggleAttachments(
          msg.connectorId,
          msg.externalId,
          msg.enabled,
        );
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "filters_refresh_chats": {
        const state = await requireHost().filters.refreshChats(msg.connectorId);
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "routes_set_enabled": {
        const state = await requireHost().routes.setEnabled(
          msg.incomingId,
          msg.outgoingId,
          msg.enabled,
        );
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "destinations_list_catalog": {
        const catalog = await requireHost().destinations.listCatalog();
        post({ type: "rpc_result", requestId: msg.requestId, data: catalog });
        return;
      }

      case "destinations_add": {
        const res = await requireHost().destinations.addDestination(msg.input);
        post({ type: "rpc_result", requestId: msg.requestId, data: res });
        return;
      }

      case "export_diagnostics": {
        const res = await requireHost().exportDiagnostics(msg.scope);
        post({ type: "rpc_result", requestId: msg.requestId, data: res });
        return;
      }

      case "dispatch_test_events": {
        const host = requireHost();
        if (!host.dispatchTestEvents) {
          post({
            type: "rpc_error",
            requestId: msg.requestId,
            errorCode: "test_dispatch_disabled",
            message: "Test event dispatch is disabled on this connector worker.",
          });
          return;
        }
        host.dispatchTestEvents(msg.incomingId, msg.events);
        post({ type: "rpc_result", requestId: msg.requestId, data: { dispatched: msg.events.length } });
        return;
      }

      case "set_brain_status": {
        const state = await requireHost().brain.applyStatus(msg.brainStatus);
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "set_brain_pause_mode": {
        const state = await requireHost().brain.setPauseMode(msg.pauseMode);
        post({ type: "rpc_result", requestId: msg.requestId, data: state });
        return;
      }

      case "stop": {
        detachCapturePort();
        if (hostService) {
          unsubHostState?.();
          unsubHostState = null;
          await hostService.stop();
          hostService = null;
        }
        post({ type: "rpc_result", requestId: msg.requestId, data: { stopped: true } });
        return;
      }
    }
  }

  const onMessage = (ev: { data: unknown; ports?: unknown[] }): void => {
    const msg = ev.data;
    if (!isMainToConnectorMessage(msg)) {
      return;
    }
    void handleCommand(msg, ev.ports).catch((err) => {
      if ("requestId" in msg && typeof msg.requestId === "string") {
        post({
          type: "rpc_error",
          requestId: msg.requestId,
          errorCode: "connector_worker_command_failed",
          message: err instanceof Error ? err.message : "Connector worker command failed",
        });
      } else {
        post({
          type: "error",
          errorCode: "connector_worker_command_failed",
          message: err instanceof Error ? err.message : "Connector worker command failed",
        });
      }
    });
  };

  port.on("message", onMessage);
  post({ type: "ready", pid: process.pid });

  return {
    getHostService: () => hostService,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      port.off?.("message", onMessage);
      port.removeListener?.("message", onMessage);
      detachCapturePort();
      unsubHostState?.();
      unsubHostState = null;
      void hostService?.stop().catch(() => {});
      hostService = null;
    },
  };
}

if (typeof process.parentPort !== "undefined" && process.parentPort !== null) {
  createConnectorWorkerController(process.parentPort as ParentPortLike);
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
  createConnectorWorkerController(childPort);
}
