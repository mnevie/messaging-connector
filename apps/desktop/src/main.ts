import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  autoUpdater as nativeElectronAutoUpdater,
  BrowserWindow,
  dialog,
  Menu,
  powerMonitor,
} from "electron";
import {
  VAULT_CAPTURE_IPC_CHANNEL,
  type VaultCaptureRequest,
  type VaultCaptureResponse,
} from "@mnevie/brain-ports/ipc";
import { INGESTION_SCHEMA_VERSION } from "@mnevie/ingestion-protocol";
import {
  BaileysWorkerBridge,
  EncryptedSignalStore,
  createElectronUtilityProcessTransport,
  serializeWithBufferJson,
} from "@mnevie/incoming-whatsapp";
import {
  EncryptedGoogleMessagesSessionStore,
  GoogleMessagesWorkerBridge,
  createElectronGoogleMessagesTransport,
} from "@mnevie/incoming-google-messages";
import { createContentFreeCrashReporter } from "@mnevie/connector-kit/diagnostics";
import {
  SecretStoreUnavailableError,
  configureElectronUserDataPath,
  createDirectoryAppPaths,
  createElectronAppPaths,
  createInMemorySecretStore,
  ensureAppDirectories,
  getPlatformInfo,
  getPlatformKind,
} from "@mnevie/connector-kit/platform";
import {
  createDesktopTelemetryClient,
  isTransientConnectorHttpError,
} from "./runtime/desktop-telemetry.js";
import { createPlatformSecretStore } from "./runtime/windows-dpapi-store.js";
import { EncryptedConnectorStore } from "@mnevie/connector-kit/storage";
import {
  createElectronMessageChannelPair,
  isVaultCapturePortResponse,
  toBrainRuntimeUiStatus,
  wrapRawMessagePort,
  type VaultCapturePortRequestMessage,
} from "./runtime/brain-ipc-protocol.js";
import {
  BrainWorkerHost,
  createElectronBrainWorkerTransport,
} from "./runtime/brain-worker-host.js";
import { startSplitDesktopRuntime } from "./runtime/connector-worker-host.js";
import { runEncryptedSqliteVectorFts5Probe } from "./runtime/sqlite-vector-probe.js";
import {
  DESKTOP_CONNECTOR_APP_ID,
  DESKTOP_CONNECTOR_APP_NAME,
  DESKTOP_CONNECTOR_VERSION,
  createQuitLifecycleController,
  startDesktopHostService,
  type DesktopHostServiceHandle,
} from "./runtime/desktop-host-service.js";
import { EmbeddedDaemonShellController } from "./runtime/embedded-daemon-shell.js";
import { runDaemonEntrypoint } from "./daemon/entry.js";
import { buildApplicationMenuTemplate } from "./ui/app-menu.js";
import {
  CONTROL_WINDOW_WEB_PREFERENCES,
  createControlWindowController,
  resolveControlWindowAssetPaths,
} from "./ui/control-window.js";

const smokeDebug = process.env.MNEVIE_ELECTRON_SMOKE_DEBUG === "1";
function logSmokeDebug(step: string): void {
  if (smokeDebug) {
    console.error(`[smoke-debug] ${new Date().toISOString()} ${step}`);
  }
}

function resolveElectronSmokeTimeoutMs(): number {
  const requestedTimeoutMs = Number(process.env.MNEVIE_ELECTRON_SMOKE_TIMEOUT_MS);
  return Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs >= 10_000
    ? Math.min(300_000, requestedTimeoutMs)
    : 90_000;
}

async function runDesktopElectronSmoke(
  smokeTimeoutMs: number,
): Promise<{
  ok: true;
  app: typeof DESKTOP_CONNECTOR_APP_NAME;
  platform: string;
  electron: string | undefined;
  protocolVersion: typeof INGESTION_SCHEMA_VERSION;
  safeStorageAvailable: boolean;
  signalStoreOk: boolean;
  utilityProcessOk: boolean;
  googleMessagesOk: boolean;
  uiSandboxOk: boolean;
  hostServiceOk: boolean;
  brainWorkerOk: boolean;
  connectorWorkerOk: boolean;
  localBrainOk: boolean;
  dualDestinationOk: boolean;
  messageChannelOk: boolean;
  vaultDekIsolatedOk: boolean;
  sqliteEncryptionOk: boolean;
  fts5Ok: boolean;
  vectorBackendOk: boolean;
  sqliteVecOk: boolean;
  blobScanOk: boolean;
  wasmSimdOk: boolean;
  sqliteVecVersion: string | null;
  arch: string;
}> {
  logSmokeDebug("start");
  const tempDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-desktop-smoke-"));
  try {
    const paths = createDirectoryAppPaths(tempDir);
    const osSecretStore = createPlatformSecretStore({
      secretsDir: paths.secretsDir,
    });

    let safeStorageAvailable = false;
    const skipKeychain = process.env.MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN === "1";
    logSmokeDebug(`safeStorage check (skipKeychain=${String(skipKeychain)})`);
    if (!skipKeychain) {
      try {
        await osSecretStore.setSecret("desktop_smoke_key", "desktop_smoke_val");
        assert.equal(await osSecretStore.getSecret("desktop_smoke_key"), "desktop_smoke_val");
        await osSecretStore.clearAll();
        safeStorageAvailable = true;
      } catch (err) {
        if (!(err instanceof SecretStoreUnavailableError)) {
          throw err;
        }
        safeStorageAvailable = false;
      }
    }
    logSmokeDebug(`safeStorage=${String(safeStorageAvailable)}`);

    const secretStore = safeStorageAvailable ? osSecretStore : createInMemorySecretStore();
    const store = await EncryptedConnectorStore.open({
      dbPath: paths.dbPath,
      secretStore,
    });
    try {
      const signalStore = await EncryptedSignalStore.open({
        store,
        secretStore,
      });
      try {
        const batchRes = signalStore.setKeysJsonBatched([
          {
            category: "pre-key",
            id: "smoke-1",
            valueJson: serializeWithBufferJson({
              public: Buffer.from("pub-smoke"),
              private: Buffer.from("priv-smoke"),
            }),
          },
        ]);
        assert.equal(batchRes.written, 1);
      } finally {
        signalStore.close();
      }
    } finally {
      store.close();
    }

    // Verify Baileys ESM utilityProcess worker launch and ping round-trip.
    logSmokeDebug("baileys utilityProcess start");
    const bridge = new BaileysWorkerBridge({
      transport: createElectronUtilityProcessTransport({
        serviceName: "mnevie-desktop-baileys-smoke",
      }),
      handlers: {
        onKeysGet: () => ({}),
        onKeysSet: () => {},
        onCredsUpdate: () => {},
      },
    });
    try {
      await bridge.waitUntilReady(smokeTimeoutMs);
      const pingOk = await bridge.ping();
      assert.equal(pingOk, true);
    } finally {
      bridge.dispose();
    }

    // Verify EncryptedGoogleMessagesSessionStore + GoogleMessagesWorkerBridge utilityProcess round-trip.
    logSmokeDebug("gmessages utilityProcess start");
    const gmsgPaths = createDirectoryAppPaths(path.join(tempDir, "gmessages-smoke"));
    fs.mkdirSync(path.dirname(gmsgPaths.dbPath), { recursive: true, mode: 0o700 });
    const gmsgSecretStore = safeStorageAvailable
      ? createPlatformSecretStore({ secretsDir: gmsgPaths.secretsDir })
      : createInMemorySecretStore();
    const gmsgStore = await EncryptedConnectorStore.open({
      dbPath: gmsgPaths.dbPath,
      secretStore: gmsgSecretStore,
    });
    try {
      const gmsgSessionStore = await EncryptedGoogleMessagesSessionStore.open({
        store: gmsgStore,
        secretStore: gmsgSecretStore,
      });
      try {
        gmsgSessionStore.saveSession({
          pairKey: "smoke-pair-key",
          sessionToken: "smoke-session-token",
          deviceId: "smoke-device-id",
          mobileId: "smoke-mobile-id",
          pairedAtIso: "2026-12-04T00:00:00.000Z",
        });
        assert.equal(gmsgSessionStore.hasSession(), true);
        assert.equal(gmsgSessionStore.loadSession()?.deviceId, "smoke-device-id");
      } finally {
        gmsgSessionStore.close();
      }
    } finally {
      gmsgStore.close();
    }

    const gmsgBridge = new GoogleMessagesWorkerBridge({
      transport: createElectronGoogleMessagesTransport({
        serviceName: "mnevie-desktop-gmessages-smoke",
      }),
    });
    try {
      await gmsgBridge.waitUntilReady(smokeTimeoutMs);
      const gmsgPingOk = await gmsgBridge.ping();
      assert.equal(gmsgPingOk, true);
    } finally {
      gmsgBridge.dispose();
    }

    // Verify ControlWindow HTML + sandboxed preload load.
    logSmokeDebug("browserWindow start");
    const assets = resolveControlWindowAssetPaths();
    assert.equal(fs.existsSync(assets.appHtmlPath), true);
    assert.equal(fs.existsSync(assets.preloadPath), true);
    const smokeWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        ...CONTROL_WINDOW_WEB_PREFERENCES,
        preload: assets.preloadPath,
      },
    });
    try {
      await smokeWindow.loadFile(assets.appHtmlPath);
      const title = await smokeWindow.webContents.executeJavaScript("document.title");
      assert.equal(title, DESKTOP_CONNECTOR_APP_NAME);
      const bridgeType = await smokeWindow.webContents.executeJavaScript(
        "typeof window.messagingConnector",
      );
      assert.equal(bridgeType, "object");
    } finally {
      smokeWindow.destroy();
    }

    // Verify DesktopHostService boots cleanly via connectors.config.json in isolated temp dir.
    logSmokeDebug("desktopHostService start");
    const hostDir = path.join(tempDir, "host");
    const hostService = await startDesktopHostService({
      userDataDir: hostDir,
      secretStoreFactory: () => createInMemorySecretStore(),
      pluginConfigOverrides: {
        "apple-messages": {
          autoStartSync: false,
          watchChatDb: false,
        },
        whatsapp: {
          autoStartWorker: false,
        },
        "google-messages": {
          autoStartWorker: false,
          autoConnect: false,
        },
      },
    });
    try {
      assert.equal(hostService.acquired, true);
      const uiState = hostService.getUiState();
      const waSlot = uiState.incoming.find((slot) => slot.manifest.id === "whatsapp");
      const appleSlot = uiState.incoming.find((slot) => slot.manifest.id === "apple-messages");
      const gmsgSlot = uiState.incoming.find((slot) => slot.manifest.id === "google-messages");
      const mnevieSlot = uiState.outgoing.find((slot) => slot.manifest.id === "mnevie");
      const localBrainSlot = uiState.outgoing.find((slot) => slot.manifest.id === "local-brain");
      assert.equal(waSlot?.available, true);
      assert.equal(appleSlot?.available, getPlatformKind() === "macos");
      assert.equal(gmsgSlot?.available, true);
      assert.equal(gmsgSlot?.manifest.capabilities.chatFilters, true);
      assert.equal(mnevieSlot?.available, true);
      assert.equal(localBrainSlot?.available, true);
    } finally {
      await hostService.stop();
    }

    // Verify split Brain utilityProcess #1 + Connector utilityProcess #2 + MessageChannelMain IPC + dual-destination routing.
    logSmokeDebug(`split brain+connector utilityProcess start (timeoutMs=${smokeTimeoutMs})`);
    const splitHostDir = path.join(tempDir, "split-host");
    const splitRuntime = await startSplitDesktopRuntime({
      rpcTimeoutMs: smokeTimeoutMs,
      initTimeoutMs: smokeTimeoutMs,
      brainInit: { deviceId: "smoke-desktop-1" },
      connectorInit: {
        userDataDir: splitHostDir,
        platformKind: getPlatformKind(),
        enableTestDispatch: true,
        pluginConfigOverrides: {
          "apple-messages": { autoStartSync: false, watchChatDb: false },
          whatsapp: { autoStartWorker: false },
          "google-messages": { autoStartWorker: false, autoConnect: false },
        },
      },
    });
    logSmokeDebug("split brain+connector utilityProcess ready");
    try {
      assert.equal(await splitRuntime.brain.ping(), true);
      assert.equal(await splitRuntime.connector.ping(), true);
      logSmokeDebug("split brain+connector ping ok");
      const brainStatsBefore = await splitRuntime.brain.getVaultStats();
      assert.equal(brainStatsBefore.hasVaultDek, true);
      assert.equal("vaultDek" in brainStatsBefore, false);

      const splitUiBefore = await splitRuntime.connector.getUiState();
      const splitMnevieBefore = splitUiBefore.outgoing.find((s) => s.manifest.id === "mnevie");
      const splitLocalBrainBefore = splitUiBefore.outgoing.find(
        (s) => s.manifest.id === "local-brain",
      );
      assert.equal(splitMnevieBefore?.available, true);
      assert.equal(splitLocalBrainBefore?.available, true);

      const smokeNowIso = "2026-12-08T12:00:00.000Z";
      await splitRuntime.connector.dispatchTestEvents("whatsapp", [
        {
          sourceId: "whatsapp",
          receivedAtIso: smokeNowIso,
          event: {
            sourceEventId: "smoke-dual-evt-1",
            kind: "message.created",
            occurredAt: smokeNowIso,
            mode: "live",
            conversation: {
              externalId: "smoke-conv-1",
              type: "direct",
              title: "Smoke Contact",
            },
            direction: "inbound",
            sender: {
              externalId: "+15550000999",
              displayName: "Smoke Contact",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550000999" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "text",
              text: "Split utilityProcess dual-destination smoke event",
            },
          },
        },
      ]);

      const deadline = Date.now() + Math.min(30_000, smokeTimeoutMs);
      let brainStatsAfter = await splitRuntime.brain.getVaultStats();
      let splitUiAfter = await splitRuntime.connector.getUiState();
      while (Date.now() < deadline) {
        brainStatsAfter = await splitRuntime.brain.getVaultStats();
        splitUiAfter = await splitRuntime.connector.getUiState();
        const mnevieRoute = splitUiAfter.routes.find(
          (r) => r.incomingId === "whatsapp" && r.outgoingId === "mnevie",
        );
        const localBrainRoute = splitUiAfter.routes.find(
          (r) => r.incomingId === "whatsapp" && r.outgoingId === "local-brain",
        );
        const mnevieSlotNow = splitUiAfter.outgoing.find((s) => s.manifest.id === "mnevie");
        if (
          brainStatsAfter.committedEvidenceCount === 1 &&
          mnevieSlotNow?.snapshot?.queuedEvents === 1 &&
          mnevieRoute?.deliveredEvents === 1 &&
          localBrainRoute?.deliveredEvents === 1
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      assert.equal(brainStatsAfter.committedEvidenceCount, 1);
      assert.equal(
        splitUiAfter.outgoing.find((s) => s.manifest.id === "mnevie")?.snapshot?.queuedEvents,
        1,
      );
      assert.equal(
        splitUiAfter.routes.find((r) => r.incomingId === "whatsapp" && r.outgoingId === "mnevie")
          ?.deliveredEvents,
        1,
      );
      assert.equal(
        splitUiAfter.routes.find(
          (r) => r.incomingId === "whatsapp" && r.outgoingId === "local-brain",
        )?.deliveredEvents,
        1,
      );
      assert.equal(JSON.stringify(splitUiAfter).includes("vaultDek"), false);
      logSmokeDebug("split dual-destination routing verified");

      // Verify Connector crash isolation in real Electron utilityProcesses: disposing Connector leaves Brain alive & intact.
      splitRuntime.connector.dispose();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(splitRuntime.brain.isAlive(), true);
      assert.equal(await splitRuntime.brain.ping(), true);
      const statsAfterConnectorKill = await splitRuntime.brain.getVaultStats();
      assert.equal(statsAfterConnectorKill.committedEvidenceCount, 1);
      logSmokeDebug("split connector crash isolation verified");
    } finally {
      await splitRuntime.stop();
    }

    logSmokeDebug("vectorProbe start");
    const vectorProbe = runEncryptedSqliteVectorFts5Probe(
      path.join(tempDir, "vector-smoke.sqlite"),
    );
    logSmokeDebug("vectorProbe done");

    return {
      ok: true,
      app: DESKTOP_CONNECTOR_APP_NAME,
      platform: getPlatformKind(),
      electron: process.versions.electron,
      protocolVersion: INGESTION_SCHEMA_VERSION,
      safeStorageAvailable,
      signalStoreOk: true,
      utilityProcessOk: true,
      googleMessagesOk: true,
      uiSandboxOk: true,
      hostServiceOk: true,
      brainWorkerOk: true,
      connectorWorkerOk: true,
      localBrainOk: true,
      dualDestinationOk: true,
      messageChannelOk: true,
      vaultDekIsolatedOk: true,
      sqliteEncryptionOk: vectorProbe.sqliteEncryptionOk,
      fts5Ok: vectorProbe.fts5Ok,
      vectorBackendOk: vectorProbe.vectorBackendOk,
      sqliteVecOk: vectorProbe.sqliteVecOk,
      blobScanOk: vectorProbe.blobScanOk,
      wasmSimdOk: vectorProbe.wasmSimdOk,
      sqliteVecVersion: vectorProbe.sqliteVecVersion,
      arch: vectorProbe.arch,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function startInteractiveDesktopConnector(): Promise<void> {
  let serviceHandle: DesktopHostServiceHandle | null = null;
  let brainHost: BrainWorkerHost | null = null;
  let closeCapturePort: (() => void) | null = null;
  let windowController: ReturnType<typeof createControlWindowController> | null = null;
  let onBatteryListener: (() => void) | null = null;
  let onAcListener: (() => void) | null = null;
  let onBeforeQuitForUpdateNative: (() => void) | null = null;

  let cachedCloudUserId: string | null = null;
  const platformInfo = getPlatformInfo();
  const desktopTelemetry = createDesktopTelemetryClient({
    getCloudAuth: async () => {
      const auth = await serviceHandle?.getCloudAuthContext?.();
      if (!auth) return null;
      return { accessToken: auth.accessToken, baseUrl: auth.authBaseUrl };
    },
    getUserId: () => cachedCloudUserId,
    appVersion: DESKTOP_CONNECTOR_VERSION,
    platform: platformInfo.kind,
    arch: platformInfo.arch,
  });

  const crashReporter = createContentFreeCrashReporter({
    appId: DESKTOP_CONNECTOR_APP_ID,
    clientVersion: DESKTOP_CONNECTOR_VERSION,
    getContext: () => {
      const state = serviceHandle?.getUiState();
      if (!state) {
        return {};
      }
      const slots = [...state.incoming, ...state.outgoing];
      const queuedEvents = slots.reduce(
        (sum, slot) => sum + (slot.snapshot?.queuedEvents ?? 0),
        0,
      );
      const queueAgeSec = slots.reduce(
        (max, slot) => Math.max(max, slot.snapshot?.queueAgeSec ?? 0),
        0,
      );
      return {
        installationId: null,
        counters: {
          queuedEvents,
          queueAgeSec,
        },
      };
    },
    writeReport: (report) => {
      desktopTelemetry.recordCrash({
        source: "main_process",
        errorCode: report.errorCode ?? "unknown_crash",
        queuedEvents: report.counters?.queuedEvents,
        queueAgeSec: report.counters?.queueAgeSec,
      });
      void desktopTelemetry.flush().catch(() => {});
      const crashDir = serviceHandle?.adapters?.paths.crashDir;
      if (!crashDir) return;
      fs.mkdirSync(crashDir, { recursive: true, mode: 0o700 });
      const stamp = report.occurredAt.replace(/[:.]/g, "-");
      const filePath = path.join(crashDir, `crash-${stamp}.json`);
      fs.writeFileSync(filePath, JSON.stringify(report, null, 2), { mode: 0o600 });
    },
  });

  process.on("uncaughtException", (err) => {
    void crashReporter.captureException(err).catch(() => {});
  });
  process.on("unhandledRejection", (reason) => {
    void crashReporter.captureException(reason).catch(() => {});
  });

  await app.whenReady();
  app.setAppUserModelId(DESKTOP_CONNECTOR_APP_ID);

  // Preserve pre-rename (0.2.5) userData directory before setting app display name to "Mnevie Brain".
  const legacyAppPaths = createElectronAppPaths(app, "messaging-connector");
  const legacyUserDataDir = path.dirname(legacyAppPaths.baseDir);
  app.setName(DESKTOP_CONNECTOR_APP_NAME);
  configureElectronUserDataPath(legacyUserDataDir, app);

  if (typeof app.setAboutPanelOptions === "function") {
    app.setAboutPanelOptions({
      applicationName: DESKTOP_CONNECTOR_APP_NAME,
      applicationVersion: DESKTOP_CONNECTOR_VERSION,
    });
  }
  if (
    typeof Menu?.buildFromTemplate === "function" &&
    typeof Menu?.setApplicationMenu === "function"
  ) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildApplicationMenuTemplate(DESKTOP_CONNECTOR_APP_NAME, platformInfo.kind),
      ),
    );
  }

  app.on("window-all-closed", () => {
    // Keep menu bar / tray app running in the background.
  });

  let brainCloudSyncTimer: ReturnType<typeof setInterval> | null = null;
  let telemetryHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let unsubBrainStateChanged: (() => void) | null = null;
  let triggerBrainCloudSessionSync: ((options?: { forceRefresh?: boolean }) => void) | null = null;
  let lastAuthRejectedSyncAtMs = 0;

  const quitController = createQuitLifecycleController({
    cleanupTimeoutMs: 8_000,
    appQuit: () => app.quit(),
    appExit: (code) => app.exit(code),
    performCleanup: async () => {
      windowController?.closeForQuit();
      if (brainCloudSyncTimer) {
        clearInterval(brainCloudSyncTimer);
        brainCloudSyncTimer = null;
      }
      if (telemetryHeartbeatTimer) {
        clearInterval(telemetryHeartbeatTimer);
        telemetryHeartbeatTimer = null;
      }
      if (unsubBrainStateChanged) {
        unsubBrainStateChanged();
        unsubBrainStateChanged = null;
      }
      if (onBeforeQuitForUpdateNative) {
        const nativeUpdater = nativeElectronAutoUpdater as unknown as {
          off?: (event: string, listener: () => void) => void;
          removeListener?: (event: string, listener: () => void) => void;
        };
        if (typeof nativeUpdater?.off === "function") {
          nativeUpdater.off("before-quit-for-update", onBeforeQuitForUpdateNative);
        } else if (typeof nativeUpdater?.removeListener === "function") {
          nativeUpdater.removeListener("before-quit-for-update", onBeforeQuitForUpdateNative);
        }
        onBeforeQuitForUpdateNative = null;
      }
      if (onBatteryListener) {
        powerMonitor.off("on-battery", onBatteryListener);
        onBatteryListener = null;
      }
      if (onAcListener) {
        powerMonitor.off("on-ac", onAcListener);
        onAcListener = null;
      }
      await Promise.race([
        desktopTelemetry.flush().catch(() => {}),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_500);
          if (typeof (t as { unref?: () => void }).unref === "function") {
            (t as { unref: () => void }).unref();
          }
        }),
      ]);
      desktopTelemetry.dispose();
      await serviceHandle?.stop();
      closeCapturePort?.();
      await brainHost?.stop();
      windowController?.dispose();
    },
  });

  if (typeof nativeElectronAutoUpdater?.on === "function") {
    onBeforeQuitForUpdateNative = () => {
      windowController?.prepareForQuit();
    };
    nativeElectronAutoUpdater.on("before-quit-for-update", onBeforeQuitForUpdateNative);
  }

  app.on("before-quit", (event) => {
    quitController.handleBeforeQuit(event);
  });
  app.once("quit", () => {
    quitController.markQuit();
  });

  const initialOnBattery =
    typeof powerMonitor.isOnBatteryPower === "function"
      ? powerMonitor.isOnBatteryPower()
      : false;

  // Launch isolated Brain utilityProcess #1 as the sole holder of Vault DEK & Vault writes.
  const appPaths = ensureAppDirectories(createElectronAppPaths(app, "messaging-connector"));
  const vaultDir = path.join(appPaths.baseDir, "vault");
  const skipKeychain = process.env.MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN === "1";
  const vaultSecretStore = skipKeychain
    ? createInMemorySecretStore()
    : createPlatformSecretStore({ secretsDir: path.join(vaultDir, "secrets") });

  brainHost = new BrainWorkerHost({
    transport: createElectronBrainWorkerTransport(),
    secretStore: vaultSecretStore,
    handlers: {
      onBrainStatusChanged: (stats) => {
        if (serviceHandle) {
          void serviceHandle.brain
            .applyStatus(toBrainRuntimeUiStatus(stats), stats.lifecycle)
            .catch(() => {});
        }
      },
      onAuthRejected: () => {
        const nowMs = Date.now();
        if (nowMs - lastAuthRejectedSyncAtMs < 5_000) {
          return;
        }
        lastAuthRejectedSyncAtMs = nowMs;
        triggerBrainCloudSessionSync?.({ forceRefresh: true });
      },
    },
  });
  await brainHost.waitUntilReady();
  const initialStats = await brainHost.init({
    vaultDir,
    brainVersion: DESKTOP_CONNECTOR_VERSION,
    initialOnBattery,
    useSqliteVault: true,
    brokerBaseUrl: process.env.MNEVIE_BROKER_URL?.trim() || undefined,
    dashboardBaseUrl:
      process.env.MNEVIE_API_URL?.trim() ||
      process.env.MNEVIE_DASHBOARD_URL?.trim() ||
      undefined,
    authToken: process.env.MNEVIE_AUTH_TOKEN?.trim() || undefined,
  });
  const { rawPort1, rawPort2 } = createElectronMessageChannelPair();
  await brainHost.attachVaultCapturePort(rawPort1);
  const clientPort = wrapRawMessagePort(rawPort2);
  const pendingCaptures = new Map<
    string,
    {
      resolve: (res: VaultCaptureResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  clientPort.onMessage((raw) => {
    if (!isVaultCapturePortResponse(raw)) return;
    const pending = pendingCaptures.get(raw.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCaptures.delete(raw.requestId);
    if (raw.error) {
      pending.reject(Object.assign(new Error(raw.error.message), { code: raw.error.code }));
    } else if (raw.response) {
      pending.resolve(raw.response);
    } else {
      pending.reject(new Error("vault_capture_empty_response"));
    }
  });
  clientPort.onClose(() => {
    for (const [id, pending] of pendingCaptures) {
      clearTimeout(pending.timer);
      pending.reject(new Error("vault_capture_port_unavailable"));
      pendingCaptures.delete(id);
    }
  });
  clientPort.start();
  closeCapturePort = () => clientPort.close();

  const sendVaultCaptureRequest = async (
    channel: string,
    request: VaultCaptureRequest,
  ): Promise<VaultCaptureResponse> => {
    if (channel !== VAULT_CAPTURE_IPC_CHANNEL) {
      throw new Error(`Unsupported Vault Capture channel: ${channel}`);
    }
    const requestId = request.requestId || randomUUID();
    const wireMsg: VaultCapturePortRequestMessage = {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      type: "vault_capture_request",
      requestId,
      payload: request,
    };
    return await new Promise<VaultCaptureResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCaptures.delete(requestId);
        reject(new Error("vault_capture_ipc_timeout"));
      }, 15_000);
      pendingCaptures.set(requestId, { resolve, reject, timer });
      clientPort.postMessage(wireMsg);
    });
  };

  const activeBrainHost = brainHost;
  const requestedLocalMcpPort = process.env.MNEVIE_LOCAL_MCP_PORT?.trim()
    ? Number.parseInt(process.env.MNEVIE_LOCAL_MCP_PORT.trim(), 10)
    : undefined;
  serviceHandle = await startDesktopHostService({
    onBeforeQuitForUpdate: () => quitController.prepareForUpdateInstall(),
    localMcpPort:
      requestedLocalMcpPort !== undefined && Number.isFinite(requestedLocalMcpPort)
        ? requestedLocalMcpPort
        : undefined,
    localMcpDelegate: {
      listAuthorizedTools: ({ clientId, grantSnapshot }) =>
        activeBrainHost.localMcpListTools({ clientId, grantSnapshot }),
      invokeTool: ({ toolName, args, clientId, grantSnapshot }) =>
        activeBrainHost.localMcpCallTool({ toolName, args, clientId, grantSnapshot }),
    },
    onLocalAppGrantsChanged: async (grants) => {
      if (activeBrainHost.isAlive()) {
        await activeBrainHost.syncLocalAppGrants([...grants]);
      }
    },
    pluginConfigOverrides: {
      "local-brain": {
        sendVaultCaptureRequest,
      },
    },
    onPauseModeRequested: async (pauseMode) => {
      if (brainHost?.isAlive()) {
        await brainHost.setPauseMode(pauseMode);
      }
    },
    vaultLifecycleBridge: {
      getState: () => activeBrainHost.getVaultLifecycleState(),
      evaluateSignIn: (input) => activeBrainHost.evaluateSignInBinding(input),
      resolveCollision: (choice) => activeBrainHost.resolveVaultCollision(choice),
      signOut: (input) => activeBrainHost.executeSignOut(input),
      deleteAccount: (input) => activeBrainHost.executeAccountDeletion(input),
      evaluateDeviceSwitch: (input) => activeBrainHost.evaluateDeviceSwitch(input),
      confirmDeviceSwitch: (confirm) => activeBrainHost.confirmDeviceSwitch(confirm),
      acknowledgeReadOnlyMode: () => activeBrainHost.acknowledgeReadOnlyMode(),
      exportBackup: (input) => activeBrainHost.exportVaultBackup(input),
      inspectBackup: (input) => activeBrainHost.inspectVaultBackup(input),
      restoreBackup: (input) => activeBrainHost.restoreVaultBackup(input),
      exportOpenBundle: (input) => activeBrainHost.exportOpenVault(input),
      listCloudBackups: (auth) => activeBrainHost.listCloudBackups(auth),
      runCloudBackup: async (input, auth) => {
        const res = await activeBrainHost.runCloudBackup(input, auth);
        return { lifecycle: res.lifecycle, data: res.result };
      },
      rotateCloudBackupPassword: async (input, auth) => {
        const res = await activeBrainHost.rotateCloudBackupPassword(input, auth);
        return { lifecycle: res.lifecycle, data: res.result };
      },
      restoreCloudBackup: async (input, auth) => {
        const res = await activeBrainHost.restoreCloudBackup(input, auth);
        return { lifecycle: res.lifecycle, data: res.result };
      },
      downloadCloudBackup: async (input, auth) => {
        const res = await activeBrainHost.downloadCloudBackup(input, auth);
        return { lifecycle: res.lifecycle, data: res.result };
      },
      deleteCloudBackup: async (backupId, auth) => {
        const res = await activeBrainHost.deleteCloudBackup(backupId, auth);
        return { lifecycle: res.lifecycle, data: res.result };
      },
      configureCloudBackupSchedule: (input) => activeBrainHost.configureCloudBackupSchedule(input),
      pickOpenExportDir: async () => {
        const res = await dialog.showOpenDialog({
          title: "Choose Folder for Open Standard Vault Export",
          properties: ["openDirectory", "createDirectory"],
        });
        return res.canceled ? null : (res.filePaths[0] ?? null);
      },
      pickCloudBackupDownloadPath: async (defaultFilename) => {
        const res = await dialog.showSaveDialog({
          title: "Save Cloud Vault Backup Bundle",
          defaultPath: defaultFilename?.trim() || "mnevie-cloud-backup.json",
          filters: [{ name: "Mnevie Cloud Backup Bundle", extensions: ["json"] }],
        });
        return res.canceled ? null : (res.filePath ?? null);
      },
      importLegacyCloudSnapshot: async (snapshot) => {
        const res = await activeBrainHost.importLegacyCloudSnapshot(snapshot);
        return res.proof;
      },
      setAuthorityMode: async (mode) => {
        await activeBrainHost.setAuthorityMode(mode);
        triggerBrainCloudSessionSync?.();
      },
      pickBackupSavePath: async () => {
        const res = await dialog.showSaveDialog({
          title: "Export Encrypted Mnevie Vault Backup",
          defaultPath: "mnevie-vault-backup.mnevie-vault",
          filters: [{ name: "Mnevie Vault Archive", extensions: ["mnevie-vault"] }],
        });
        return res.canceled ? null : (res.filePath ?? null);
      },
      pickBackupOpenPath: async () => {
        const res = await dialog.showOpenDialog({
          title: "Select Encrypted Mnevie Vault Backup",
          properties: ["openFile"],
          filters: [{ name: "Mnevie Vault Archive", extensions: ["mnevie-vault"] }],
        });
        return res.canceled ? null : (res.filePaths[0] ?? null);
      },
    },
    brainMigrationBridge: {
      importSnapshot: async (snapshot) => {
        const res = await activeBrainHost.importLegacyCloudSnapshot(snapshot);
        return res.proof;
      },
      setAuthorityMode: async (mode) => {
        await activeBrainHost.setAuthorityMode(mode);
        triggerBrainCloudSessionSync?.();
      },
      getVaultId: async () => (await activeBrainHost.getVaultLifecycleState()).vaultId,
    },
    memoryExplorerBridge: {
      getAuthority: () => activeBrainHost.memoryExplorerGetAuthority(),
      browse: (input) => activeBrainHost.memoryExplorerBrowse(input),
      search: (input) => activeBrainHost.memoryExplorerSearch(input),
      getProvenance: (input) => activeBrainHost.memoryExplorerGetProvenance(input),
      mutate: (input) => activeBrainHost.memoryExplorerMutate(input),
    },
    evalParticipationBridge: {
      getState: () => activeBrainHost.evalParticipationGetState(),
      setEnabled: (enabled) => activeBrainHost.evalParticipationSetEnabled(enabled),
    },
    onTelemetryError: (event) => {
      desktopTelemetry.recordError(event);
    },
    onLocalMcpToolInvoked: (event) => {
      desktopTelemetry.recordLocalMcpToolCall(event);
    },
    onError: (err) => {
      if (isTransientConnectorHttpError(err)) {
        return;
      }
      void crashReporter.captureException(err).catch(() => {});
    },
  });

  if (!serviceHandle.acquired) {
    closeCapturePort?.();
    await brainHost.stop();
    app.exit(0);
    return;
  }

  let lastKnownLocalMcpRunning = false;
  let lastKnownLocalMcpClientCount = 0;

  void serviceHandle.aiPermissions
    .getState()
    .then((permState) => {
      lastKnownLocalMcpRunning = Boolean(permState.data.localMcp?.running);
      lastKnownLocalMcpClientCount = permState.data.localApps.length;
      return activeBrainHost.syncLocalAppGrants(permState.data.localApps);
    })
    .catch(() => {});

  let lastSyncedToken: string | null = null;
  let lastWasSignedIn = false;
  let lastHeartbeatSignature = "";
  let brainCloudSyncChain: Promise<void> = Promise.resolve();

  const emitUsageHeartbeat = (force = false): void => {
    if (!serviceHandle || !cachedCloudUserId || quitController.getPhase() !== "running") {
      return;
    }
    const uiState = serviceHandle.getUiState();
    const incomingEnabled = uiState.incoming
      .filter((s) => s.enabled)
      .map((s) => s.manifest.id)
      .sort();
    const incomingConnected = uiState.incoming
      .filter((s) => s.snapshot?.status === "connected")
      .map((s) => s.manifest.id)
      .sort();
    const outgoingEnabled = uiState.outgoing
      .filter((s) => s.enabled)
      .map((s) => s.manifest.id)
      .sort();
    const outgoingConnected = uiState.outgoing
      .filter((s) => s.snapshot?.status === "connected")
      .map((s) => s.manifest.id)
      .sort();
    const authorityMode = uiState.brainStatus?.authorityMode ?? "cloud_legacy";
    const localMcpRunning = lastKnownLocalMcpRunning;
    const localMcpClientCount = lastKnownLocalMcpClientCount;
    const signature = [
      authorityMode,
      incomingEnabled.join(","),
      incomingConnected.join(","),
      outgoingEnabled.join(","),
      outgoingConnected.join(","),
      String(localMcpRunning),
    ].join("|");
    if (!force && signature === lastHeartbeatSignature) {
      return;
    }
    lastHeartbeatSignature = signature;
    desktopTelemetry.recordUsageHeartbeat({
      authorityMode,
      incomingEnabled,
      incomingConnected,
      outgoingEnabled,
      outgoingConnected,
      localMcpRunning,
      localMcpClientCount,
    });
  };

  const runSyncBrainCloudSession = (options?: { forceRefresh?: boolean }): void => {
    brainCloudSyncChain = brainCloudSyncChain
      .then(async () => {
        if (quitController.getPhase() !== "running") return;
        const auth = await serviceHandle?.getCloudAuthContext?.(
          options?.forceRefresh ? { forceRefresh: true } : undefined,
        );
        if (options?.forceRefresh) {
          lastSyncedToken = null;
        }
        if (!auth) {
          cachedCloudUserId = null;
          lastSyncedToken = null;
          if (lastWasSignedIn) {
            lastWasSignedIn = false;
            await activeBrainHost.configureBrokerSession({
              signedInUserId: null,
              connect: false,
              releaseLease: true,
            });
          }
          return;
        }

        const base = auth.authBaseUrl.replace(/\/+$/, "");
        if (!cachedCloudUserId) {
          try {
            const availRes = await fetch(`${base}/api/mobile/brain/availability`, {
              method: "GET",
              headers: { Authorization: `Bearer ${auth.accessToken}` },
            });
            if (availRes.ok) {
              const json = (await availRes.json().catch(() => null)) as Record<string, unknown> | null;
              if (typeof json?.["userId"] === "string" && json["userId"].trim()) {
                cachedCloudUserId = json["userId"].trim();
              }
            }
          } catch {
            // Network offline or transient outage; keep existing cached state.
          }
        }

        const userId = cachedCloudUserId;
        if (!userId) {
          return;
        }

        const lifecycle = await activeBrainHost.getVaultLifecycleState();
        if (lifecycle.boundUserId === null) {
          await activeBrainHost.evaluateSignInBinding({ userId, cloudActiveVaultId: null });
        }

        if (!lastWasSignedIn || lastSyncedToken !== auth.accessToken) {
          lastWasSignedIn = true;
          lastSyncedToken = auth.accessToken;
          await activeBrainHost.configureBrokerSession({
            brokerBaseUrl: process.env.MNEVIE_BROKER_URL?.trim() || base,
            dashboardBaseUrl: base,
            authToken: auth.accessToken,
            signedInUserId: userId,
            connect: true,
          });
          emitUsageHeartbeat(true);
        }
      })
      .catch(() => {});
  };

  triggerBrainCloudSessionSync = runSyncBrainCloudSession;
  let lastMnevieStatus = serviceHandle
    .getUiState()
    .outgoing.find((o) => o.manifest.id === "mnevie")?.snapshot?.status;
  unsubBrainStateChanged = serviceHandle.onStateChanged((nextUiState) => {
    const nextMnevieStatus = nextUiState.outgoing.find((o) => o.manifest.id === "mnevie")?.snapshot
      ?.status;
    if (nextMnevieStatus !== lastMnevieStatus) {
      lastMnevieStatus = nextMnevieStatus;
      runSyncBrainCloudSession();
    }
    emitUsageHeartbeat(false);
  });
  brainCloudSyncTimer = setInterval(runSyncBrainCloudSession, 5 * 60 * 1000);
  brainCloudSyncTimer.unref();
  telemetryHeartbeatTimer = setInterval(() => {
    emitUsageHeartbeat(true);
  }, 6 * 60 * 60 * 1000);
  telemetryHeartbeatTimer.unref();
  runSyncBrainCloudSession();

  await serviceHandle.brain.applyStatus(
    toBrainRuntimeUiStatus(brainHost.getLatestStats() ?? initialStats),
  );

  onBatteryListener = () => {
    void brainHost?.updateSystemResources({ onBattery: true }).catch(() => {});
  };
  onAcListener = () => {
    void brainHost?.updateSystemResources({ onBattery: false }).catch(() => {});
  };
  powerMonitor.on("on-battery", onBatteryListener);
  powerMonitor.on("on-ac", onAcListener);

  windowController = createControlWindowController(serviceHandle);
  serviceHandle.setWindowOpener(async (view) => {
    await windowController?.open(view);
  });

  await windowController.open();
}

const isSmokeMode =
  process.env.MNEVIE_ELECTRON_SMOKE === "1" || process.argv.includes("--smoke");
const isEmbeddedDaemonHelper =
  process.env.MNEVIE_EMBEDDED_DAEMON === "1" && !isSmokeMode;
const isDaemonShellMode =
  process.env.MNEVIE_DAEMON_MODE === "1" && !isSmokeMode && !isEmbeddedDaemonHelper;

async function startEmbeddedDaemonShellDesktop(): Promise<void> {
  await app.whenReady();
  app.setAppUserModelId(DESKTOP_CONNECTOR_APP_ID);
  const appPaths = ensureAppDirectories(createElectronAppPaths(app, "messaging-connector"));
  const daemonEntryPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "daemon",
    "entry.js",
  );
  const runtimeMode = process.env.MNEVIE_RUNTIME_MODE === "family" ? "family" : "single_user";

  const shellController = new EmbeddedDaemonShellController({
    baseDir: appPaths.baseDir,
    daemonEntryPath,
    runtimeMode,
    platformKind: getPlatformKind(),
    powerMonitor,
    runAsNode: true,
  });

  const quitController = createQuitLifecycleController({
    cleanupTimeoutMs: 8_000,
    appQuit: () => app.quit(),
    appExit: (code) => app.exit(code),
    performCleanup: async () => {
      await shellController.prepareForUpdateQuitAndInstall();
    },
  });

  if (typeof nativeElectronAutoUpdater?.on === "function") {
    nativeElectronAutoUpdater.on("before-quit-for-update", () => {
      void shellController.prepareForUpdateQuitAndInstall().catch(() => {});
    });
  }

  app.on("before-quit", (event) => {
    quitController.handleBeforeQuit(event);
  });
  app.once("quit", () => {
    quitController.markQuit();
  });

  await shellController.start();
}

if (isEmbeddedDaemonHelper) {
  void runDaemonEntrypoint(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `[mnevie-embedded-daemon] fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
} else if (isSmokeMode) {
  const exitAfterFlush = (stream: NodeJS.WriteStream, text: string, code: number): void => {
    setTimeout(() => process.exit(code), 500).unref();
    stream.write(text, () => {
      process.exit(code);
    });
  };

  let smokeElectronUserDataDir: string | null = null;
  const cleanupSmokeUserData = () => {
    if (!smokeElectronUserDataDir) {
      return;
    }
    try {
      fs.rmSync(smokeElectronUserDataDir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort cleanup errors.
    }
  };

  try {
    smokeElectronUserDataDir = fs.mkdtempSync(
      path.join(tmpdir(), "mnevie-electron-smoke-userdata-"),
    );
    app.setPath("userData", smokeElectronUserDataDir);

    app.on("window-all-closed", () => {
      // Keep smoke process alive after temporary BrowserWindow disposal until smoke checks complete.
    });

    const smokeTimeoutMs = resolveElectronSmokeTimeoutMs();

    const timeout = setTimeout(() => {
      cleanupSmokeUserData();
      exitAfterFlush(
        process.stderr,
        `Electron smoke timed out after ${smokeTimeoutMs}ms waiting for app.whenReady() / checks\n`,
        1,
      );
    }, smokeTimeoutMs);

    logSmokeDebug("waiting for app.whenReady");
    void app
      .whenReady()
      .then(() => {
        logSmokeDebug("app.whenReady resolved");
        return runDesktopElectronSmoke(smokeTimeoutMs);
      })
      .then((result) => {
        clearTimeout(timeout);
        cleanupSmokeUserData();
        exitAfterFlush(process.stdout, `${JSON.stringify(result)}\n`, 0);
      })
      .catch((err) => {
        clearTimeout(timeout);
        cleanupSmokeUserData();
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
        exitAfterFlush(process.stderr, `Electron smoke failed: ${detail}\n`, 1);
      });
  } catch (err) {
    cleanupSmokeUserData();
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    exitAfterFlush(process.stderr, `Electron smoke initialization failed: ${detail}\n`, 1);
  }
} else if (isDaemonShellMode) {
  void startEmbeddedDaemonShellDesktop().catch((err) => {
    console.error(err);
    app.exit(1);
  });
} else {
  void startInteractiveDesktopConnector().catch((err) => {
    console.error(err);
    app.exit(1);
  });
}
