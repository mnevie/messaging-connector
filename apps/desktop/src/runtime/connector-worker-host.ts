import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import type {
  ConnectorActionResult,
  ConnectorDirection,
} from "@mnevie/connector-core/ui";
import type { SecretStore } from "@mnevie/connector-kit/platform";
import {
  BoundedCaptureRelay,
  createElectronMessageChannelPair,
  createElectronUtilityProcessTransport,
  createNodeChildProcessTransport,
  createNodeMessageChannelPair,
  getElectronMainApisOrNull,
  isConnectorToMainMessage,
  nextWorkerGeneration,
  toBrainRuntimeUiStatus,
  type BrainInitConfig,
  type ConnectorWorkerInitOptions,
  type MainToConnectorMessage,
  type NodeChildProcessTransport,
  type NodeChildProcessTransportOptions,
  type RawMessagePortLike,
  type VaultCapturePortRequestMessage,
  type VaultCapturePortResponseMessage,
  type WorkerProcessTransport,
} from "./brain-ipc-protocol.js";
import {
  BrainWorkerHost,
  createElectronBrainWorkerTransport,
  createNodeBrainWorkerTransport,
} from "./brain-worker-host.js";
import type {
  AddDestinationInput,
  AddDestinationResult,
  AppUiState,
  BrainPauseMode,
  BrainRuntimeUiStatus,
  DesktopDiagnosticsScope,
  DestinationCatalogItem,
  ExportDesktopDiagnosticsResult,
} from "../ui/ipc-types.js";

export interface CreateElectronConnectorWorkerTransportOptions {
  workerModulePath?: string;
  serviceName?: string;
  env?: Record<string, string | undefined>;
}

export function createElectronConnectorWorkerTransport(
  options: CreateElectronConnectorWorkerTransportOptions = {},
): WorkerProcessTransport {
  const workerModulePath =
    options.workerModulePath ?? fileURLToPath(new URL("./connector-worker.js", import.meta.url));
  return createElectronUtilityProcessTransport({
    workerModulePath,
    serviceName: options.serviceName ?? "mnevie-desktop-connectors",
    env: options.env,
  });
}

export interface CreateNodeConnectorWorkerTransportOptions
  extends NodeChildProcessTransportOptions {
  workerModulePath?: string;
}

export function createNodeConnectorWorkerTransport(
  options: CreateNodeConnectorWorkerTransportOptions = {},
): NodeChildProcessTransport {
  const { workerModulePath, ...transportOptions } = options;
  const resolvedPath =
    workerModulePath ?? fileURLToPath(new URL("./connector-worker.js", import.meta.url));
  return createNodeChildProcessTransport(resolvedPath, transportOptions);
}

export interface ConnectorWorkerHostHandlers {
  onUiState?: (state: AppUiState) => void;
  onBrainPauseModeRequested?: (pauseMode: BrainPauseMode) => void;
  onTunnelVaultCaptureRequest?: (message: VaultCapturePortRequestMessage) => void;
  onError?: (errorCode: string, message?: string) => void;
  onExit?: (code: number) => void;
}

export interface ConnectorWorkerHostOptions {
  transport: WorkerProcessTransport;
  handlers?: ConnectorWorkerHostHandlers;
  rpcTimeoutMs?: number;
  initTimeoutMs?: number;
}

const DEFAULT_CONNECTOR_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECTOR_INIT_TIMEOUT_MS = 90_000;

export class ConnectorWorkerHost {
  private readonly transport: WorkerProcessTransport;
  private readonly handlers: ConnectorWorkerHostHandlers;
  private readonly rpcTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly pendingRpcs = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readyPromise: Promise<{ pid: number }>;
  private resolveReady!: (value: { pid: number }) => void;
  private rejectReady!: (err: Error) => void;
  private isReady = false;
  private exited = false;
  private disposed = false;
  private workerPid: number | undefined;
  private latestUiState: AppUiState | null = null;
  private readonly stateListeners = new Set<(state: AppUiState) => void>();
  private readonly exitListeners = new Set<(code: number) => void>();
  private readonly unsubMessage: () => void;
  private readonly unsubExit: () => void;

  constructor(options: ConnectorWorkerHostOptions) {
    this.transport = options.transport;
    this.handlers = options.handlers ?? {};
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_CONNECTOR_RPC_TIMEOUT_MS;
    this.initTimeoutMs =
      options.initTimeoutMs ?? options.rpcTimeoutMs ?? DEFAULT_CONNECTOR_INIT_TIMEOUT_MS;
    this.workerPid = options.transport.pid;

    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => {});

    this.unsubMessage = this.transport.onMessage((raw) => {
      this.handleWorkerMessage(raw);
    });
    this.unsubExit = this.transport.onExit((code) => {
      this.exited = true;
      this.rejectAllPending(new Error(`Connector worker exited with code ${code}`));
      this.handlers.onExit?.(code);
      for (const listener of Array.from(this.exitListeners)) {
        listener(code);
      }
    });
  }

  get pid(): number | undefined {
    return this.workerPid ?? this.transport.pid;
  }

  isAlive(): boolean {
    return !this.exited && !this.disposed;
  }

  getCachedUiState(): AppUiState | null {
    return this.latestUiState;
  }

  onStateChanged(listener: (state: AppUiState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onExit(listener: (code: number) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  private rejectAllPending(err: Error): void {
    if (!this.isReady) {
      this.isReady = true;
      this.rejectReady(err);
    }
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private callRpc<T>(
    buildMessage: (requestId: string) => MainToConnectorMessage,
    transferPorts?: readonly unknown[],
    timeoutMsOverride?: number,
  ): Promise<T> {
    if (this.disposed || this.exited) {
      return Promise.reject(new Error("ConnectorWorkerHost is unavailable."));
    }
    const requestId = randomUUID();
    const timeoutMs = timeoutMsOverride ?? this.rpcTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(
          Object.assign(new Error(`Connector worker RPC timed out (${requestId})`), {
            code: "connector_worker_rpc_timeout",
          }),
        );
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.transport.postMessage(buildMessage(requestId), transferPorts);
    });
  }

  private handleWorkerMessage(raw: unknown): void {
    if (!isConnectorToMainMessage(raw)) {
      return;
    }
    switch (raw.type) {
      case "ready": {
        this.workerPid = raw.pid;
        if (!this.isReady) {
          this.isReady = true;
          this.resolveReady({ pid: raw.pid });
        }
        return;
      }
      case "pong": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve({ ok: true });
        return;
      }
      case "rpc_result": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.resolve(raw.data);
        return;
      }
      case "rpc_error": {
        const pending = this.pendingRpcs.get(raw.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(raw.requestId);
        pending.reject(
          Object.assign(new Error(`${raw.errorCode}: ${raw.message}`), {
            code: raw.errorCode,
          }),
        );
        return;
      }
      case "ui_state": {
        this.latestUiState = raw.state;
        this.handlers.onUiState?.(raw.state);
        for (const listener of Array.from(this.stateListeners)) {
          listener(raw.state);
        }
        return;
      }
      case "brain_pause_mode_requested": {
        this.handlers.onBrainPauseModeRequested?.(raw.pauseMode);
        return;
      }
      case "tunnel_vault_capture_request": {
        this.handlers.onTunnelVaultCaptureRequest?.(raw.message);
        return;
      }
      case "error": {
        this.handlers.onError?.(raw.errorCode, raw.message);
        return;
      }
    }
  }

  async waitUntilReady(timeoutMs = this.initTimeoutMs): Promise<{ pid: number }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for Connector worker ready")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async ping(): Promise<boolean> {
    await this.callRpc<{ ok: true }>((requestId) => ({ type: "ping", requestId }));
    return true;
  }

  async init(options: ConnectorWorkerInitOptions = {}): Promise<AppUiState> {
    const state = await this.callRpc<AppUiState>(
      (requestId) => ({
        type: "init",
        requestId,
        options,
      }),
      undefined,
      this.initTimeoutMs,
    );
    this.latestUiState = state;
    return state;
  }

  async attachVaultCapturePort(port2: RawMessagePortLike): Promise<void> {
    await this.callRpc<{ attached: boolean }>(
      (requestId) => ({ type: "attach_vault_capture_port", requestId }),
      [port2],
    );
  }

  forwardTunnelCaptureResponse(
    message: VaultCapturePortResponseMessage,
    disconnected = false,
  ): void {
    if (this.disposed || this.exited) {
      return;
    }
    this.transport.postMessage({
      type: "tunnel_vault_capture_response",
      message,
      ...(disconnected ? { disconnected: true } : {}),
    } satisfies MainToConnectorMessage);
  }

  async getUiState(): Promise<AppUiState> {
    const state = await this.callRpc<AppUiState>((requestId) => ({
      type: "get_ui_state",
      requestId,
    }));
    this.latestUiState = state;
    return state;
  }

  async invokeAction(
    direction: ConnectorDirection,
    connectorId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ConnectorActionResult> {
    return await this.callRpc<ConnectorActionResult>((requestId) => ({
      type: "invoke_action",
      requestId,
      direction,
      connectorId,
      actionId,
      ...(payload ? { payload } : {}),
    }));
  }

  readonly filters = {
    setMode: async (connectorId: string, mode: "opt_out" | "opt_in"): Promise<AppUiState> =>
      await this.callRpc<AppUiState>((requestId) => ({
        type: "filters_set_mode",
        requestId,
        connectorId,
        mode,
      })),
    toggleExcluded: async (
      connectorId: string,
      externalId: string,
      excluded: boolean,
    ): Promise<AppUiState> =>
      await this.callRpc<AppUiState>((requestId) => ({
        type: "filters_toggle_excluded",
        requestId,
        connectorId,
        externalId,
        excluded,
      })),
    toggleAttachments: async (
      connectorId: string,
      externalId: string,
      enabled: boolean,
    ): Promise<AppUiState> =>
      await this.callRpc<AppUiState>((requestId) => ({
        type: "filters_toggle_attachments",
        requestId,
        connectorId,
        externalId,
        enabled,
      })),
    refreshChats: async (connectorId: string): Promise<AppUiState> =>
      await this.callRpc<AppUiState>((requestId) => ({
        type: "filters_refresh_chats",
        requestId,
        connectorId,
      })),
  };

  readonly routes = {
    setEnabled: async (
      incomingId: string,
      outgoingId: string,
      enabled: boolean,
    ): Promise<AppUiState> =>
      await this.callRpc<AppUiState>((requestId) => ({
        type: "routes_set_enabled",
        requestId,
        incomingId,
        outgoingId,
        enabled,
      })),
  };

  readonly destinations = {
    listCatalog: async (): Promise<readonly DestinationCatalogItem[]> =>
      await this.callRpc<readonly DestinationCatalogItem[]>((requestId) => ({
        type: "destinations_list_catalog",
        requestId,
      })),
    addDestination: async (input: AddDestinationInput): Promise<AddDestinationResult> =>
      await this.callRpc<AddDestinationResult>((requestId) => ({
        type: "destinations_add",
        requestId,
        input,
      })),
  };

  async exportDiagnostics(
    scope?: DesktopDiagnosticsScope,
  ): Promise<ExportDesktopDiagnosticsResult> {
    return await this.callRpc<ExportDesktopDiagnosticsResult>((requestId) => ({
      type: "export_diagnostics",
      requestId,
      ...(scope !== undefined ? { scope } : {}),
    }));
  }

  async setBrainStatus(brainStatus: BrainRuntimeUiStatus): Promise<AppUiState> {
    const state = await this.callRpc<AppUiState>((requestId) => ({
      type: "set_brain_status",
      requestId,
      brainStatus,
    }));
    this.latestUiState = state;
    return state;
  }

  async setBrainPauseMode(pauseMode: BrainPauseMode): Promise<AppUiState> {
    const state = await this.callRpc<AppUiState>((requestId) => ({
      type: "set_brain_pause_mode",
      requestId,
      pauseMode,
    }));
    this.latestUiState = state;
    return state;
  }

  async dispatchTestEvents(
    incomingId: string,
    events: readonly NormalizedIncomingEvent[],
  ): Promise<void> {
    await this.callRpc<{ dispatched: number }>((requestId) => ({
      type: "dispatch_test_events",
      requestId,
      incomingId,
      events,
    }));
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    if (!this.exited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.callRpc<{ stopped: boolean }>(
            (requestId) => ({ type: "stop", requestId }),
            undefined,
            timeoutMs,
          ).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubMessage();
    this.unsubExit();
    this.rejectAllPending(new Error("ConnectorWorkerHost disposed"));
    this.transport.kill();
  }
}

export interface SplitDesktopRuntimeOptions {
  profileId?: string;
  brainInit?: BrainInitConfig;
  connectorInit?: ConnectorWorkerInitOptions;
  brainTransportFactory?: () => WorkerProcessTransport;
  connectorTransportFactory?: () => WorkerProcessTransport;
  channelPairFactory?: () => {
    rawPort1: RawMessagePortLike;
    rawPort2: RawMessagePortLike;
  };
  useTunnelForVaultCapture?: boolean;
  maxCaptureOutstandingRequests?: number;
  maxCaptureOutstandingBytes?: number;
  captureRelayTimeoutMs?: number;
  secretStore?: SecretStore;
  rpcTimeoutMs?: number;
  initTimeoutMs?: number;
}

export interface SplitDesktopRuntimeHandle {
  readonly brain: BrainWorkerHost;
  readonly connector: ConnectorWorkerHost;
  readonly captureRelay: BoundedCaptureRelay | null;
  rebridgeVaultCaptureChannel(): Promise<void>;
  respawnBrain(initConfig?: BrainInitConfig): Promise<BrainWorkerHost>;
  respawnConnector(initOptions?: ConnectorWorkerInitOptions): Promise<ConnectorWorkerHost>;
  stop(): Promise<void>;
}

export async function startSplitDesktopRuntime(
  options: SplitDesktopRuntimeOptions = {},
): Promise<SplitDesktopRuntimeHandle> {
  const electronApis = getElectronMainApisOrNull();
  const profileId = options.profileId ?? "default";
  const createBrainTransport =
    options.brainTransportFactory ??
    (electronApis
      ? () => createElectronBrainWorkerTransport()
      : () =>
          createNodeBrainWorkerTransport({
            profileId,
            cwd: options.brainInit?.vaultDir,
          }));
  const createConnectorTransport =
    options.connectorTransportFactory ??
    (electronApis
      ? () => createElectronConnectorWorkerTransport()
      : () =>
          createNodeConnectorWorkerTransport({
            profileId,
            cwd: options.connectorInit?.userDataDir,
          }));
  const createChannelPair =
    options.channelPairFactory ??
    (electronApis
      ? () => createElectronMessageChannelPair()
      : () => createNodeMessageChannelPair());

  const useTunnel =
    options.useTunnelForVaultCapture !== undefined
      ? Boolean(options.useTunnelForVaultCapture)
      : !electronApis && !options.channelPairFactory;

  let currentBrain: BrainWorkerHost | undefined;
  let currentConnector: ConnectorWorkerHost | undefined;
  let currentBrainGen = 0;
  let currentConnectorGen = 0;

  const captureRelay = useTunnel
    ? new BoundedCaptureRelay({
        profileId,
        brainGeneration: 0,
        connectorGeneration: 0,
        maxOutstandingRequests: options.maxCaptureOutstandingRequests,
        maxOutstandingBytes: options.maxCaptureOutstandingBytes,
        requestTimeoutMs: options.captureRelayTimeoutMs,
        sendToBrain: (message, brainGen) => {
          if (brainGen !== currentBrainGen || !currentBrain?.isAlive()) {
            return false;
          }
          currentBrain.forwardTunnelCaptureRequest(message);
          return true;
        },
        sendToConnector: (message, connectorGen, disconnected) => {
          if (connectorGen !== currentConnectorGen || !currentConnector?.isAlive()) {
            return;
          }
          currentConnector.forwardTunnelCaptureResponse(message, disconnected);
        },
      })
    : null;

  const spawnBrain = async (initCfg?: BrainInitConfig): Promise<BrainWorkerHost> => {
    const transport = createBrainTransport();
    const brainGen =
      typeof (transport as Partial<NodeChildProcessTransport>).generation === "number"
        ? (transport as NodeChildProcessTransport).generation
        : nextWorkerGeneration();
    currentBrainGen = brainGen;
    captureRelay?.rebind({ brainGeneration: brainGen });

    const host = new BrainWorkerHost({
      transport,
      secretStore: options.secretStore,
      rpcTimeoutMs: options.rpcTimeoutMs,
      initTimeoutMs: options.initTimeoutMs,
      handlers: {
        onBrainStatusChanged: (stats) => {
          if (brainGen === currentBrainGen && currentConnector?.isAlive()) {
            void currentConnector.setBrainStatus(toBrainRuntimeUiStatus(stats)).catch(() => {});
          }
        },
        onTunnelVaultCaptureResponse: (message) => {
          if (captureRelay) {
            captureRelay.forwardResponseFromBrain(message, brainGen);
          } else if (brainGen === currentBrainGen && currentConnector?.isAlive()) {
            currentConnector.forwardTunnelCaptureResponse(message, false);
          }
        },
        onExit: () => {
          if (captureRelay) {
            captureRelay.onBrainExited(brainGen);
          } else if (useTunnel && brainGen === currentBrainGen && currentConnector?.isAlive()) {
            currentConnector.forwardTunnelCaptureResponse(
              {
                channel: VAULT_CAPTURE_IPC_CHANNEL,
                type: "vault_capture_response",
                requestId: "disconnected",
              },
              true,
            );
          }
        },
      },
    });
    try {
      await host.waitUntilReady();
      await host.init(initCfg ?? options.brainInit ?? {});
      return host;
    } catch (err) {
      host.dispose();
      throw err;
    }
  };

  const spawnConnector = async (
    initOpts?: ConnectorWorkerInitOptions,
  ): Promise<ConnectorWorkerHost> => {
    const transport = createConnectorTransport();
    const connectorGen =
      typeof (transport as Partial<NodeChildProcessTransport>).generation === "number"
        ? (transport as NodeChildProcessTransport).generation
        : nextWorkerGeneration();
    currentConnectorGen = connectorGen;
    captureRelay?.rebind({ connectorGeneration: connectorGen });

    const host = new ConnectorWorkerHost({
      transport,
      rpcTimeoutMs: options.rpcTimeoutMs,
      initTimeoutMs: options.initTimeoutMs,
      handlers: {
        onBrainPauseModeRequested: (pauseMode) => {
          if (connectorGen === currentConnectorGen && currentBrain?.isAlive()) {
            void currentBrain.setPauseMode(pauseMode).catch(() => {});
          }
        },
        onTunnelVaultCaptureRequest: (message) => {
          if (captureRelay) {
            captureRelay.forwardRequestFromConnector(message, connectorGen);
          } else if (currentBrain?.isAlive()) {
            currentBrain.forwardTunnelCaptureRequest(message);
          } else {
            host.forwardTunnelCaptureResponse(
              {
                channel: VAULT_CAPTURE_IPC_CHANNEL,
                type: "vault_capture_response",
                requestId: message.requestId,
                error: {
                  code: "vault_capture_port_unavailable",
                  message: "Brain worker is unavailable.",
                },
              },
              true,
            );
          }
        },
        onExit: () => {
          captureRelay?.onConnectorExited(connectorGen);
        },
      },
    });
    try {
      await host.waitUntilReady();
      await host.init({
        ...(initOpts ?? options.connectorInit ?? {}),
        useTunnelForVaultCapture: useTunnel,
      });
      return host;
    } catch (err) {
      host.dispose();
      throw err;
    }
  };

  const bridgeChannel = async (): Promise<void> => {
    if (useTunnel || !currentBrain || !currentConnector) {
      return;
    }
    const { rawPort1, rawPort2 } = createChannelPair();
    await currentBrain.attachVaultCapturePort(rawPort1);
    await currentConnector.attachVaultCapturePort(rawPort2);
  };

  try {
    currentBrain = await spawnBrain();
    currentConnector = await spawnConnector();
    await bridgeChannel();
    const initialStats = currentBrain.getLatestStats();
    if (initialStats) {
      await currentConnector.setBrainStatus(toBrainRuntimeUiStatus(initialStats));
    }
  } catch (err) {
    captureRelay?.dispose();
    await Promise.allSettled([currentConnector?.stop(), currentBrain?.stop()]);
    throw err;
  }

  return {
    get brain() {
      return currentBrain!;
    },
    get connector() {
      return currentConnector!;
    },
    get captureRelay() {
      return captureRelay;
    },
    rebridgeVaultCaptureChannel: bridgeChannel,
    async respawnBrain(initConfig?: BrainInitConfig): Promise<BrainWorkerHost> {
      const nextBrain = await spawnBrain(initConfig);
      currentBrain = nextBrain;
      await bridgeChannel();
      return nextBrain;
    },
    async respawnConnector(
      initOptions?: ConnectorWorkerInitOptions,
    ): Promise<ConnectorWorkerHost> {
      const nextConnector = await spawnConnector(initOptions);
      currentConnector = nextConnector;
      await bridgeChannel();
      return nextConnector;
    },
    async stop(): Promise<void> {
      captureRelay?.dispose();
      await Promise.allSettled([currentConnector?.stop(), currentBrain?.stop()]);
    },
  };
}
