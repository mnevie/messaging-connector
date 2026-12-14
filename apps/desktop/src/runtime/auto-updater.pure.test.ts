import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  getPlatformInfo,
  type ElectronUpdaterLike,
  type PlatformAdapters,
  type UpdaterStatusEvent,
} from "@mnevie/connector-kit/platform";
import type {
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import {
  createDesktopAutoUpdaterAdapter,
  loadElectronAutoUpdater,
  startDesktopHostService,
  wrapUpdaterWithBeforeQuitHook,
} from "./desktop-host-service.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-updater-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Desktop auto-updater (MNE-704)", () => {
  it("resolves default.autoUpdater when ESM dynamic import returns a CJS default wrapper", async () => {
    const fakeUpdater = {
      autoDownload: true,
      allowDowngrade: false,
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      downloadUpdate: async () => [],
      quitAndInstall: () => {},
    };

    const resolved = await loadElectronAutoUpdater(async () => ({
      default: { autoUpdater: fakeUpdater },
    }));
    expect(resolved).toBe(fakeUpdater);
  });

  it("transitions updaterStatus from checking to error when checkForUpdates throws", async () => {
    const dir = makeTempDir();
    const statusListeners = new Set<(event: UpdaterStatusEvent) => void>();

    const adapters: PlatformAdapters = {
      info: getPlatformInfo(),
      paths: createDirectoryAppPaths(dir),
      secretStore: createInMemorySecretStore(),
      tray: {
        setTooltip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        onActivate: () => {},
        getBounds: () => null,
        destroy: () => {},
      },
      loginItem: {
        isLoginItemEnabled: async () => false,
        setLoginItemEnabled: async () => {},
      },
      notifications: {
        isSupported: () => false,
        show: () => {},
      },
      permissions: {
        getSettingsUrl: () => null,
        openSettings: async () => false,
      },
      updater: {
        onStatus(listener) {
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
        },
        async checkForUpdates() {
          for (const listener of statusListeners) {
            listener({ state: "checking" });
          }
          throw new TypeError("Simulated autoUpdater failure");
        },
        async downloadAndInstall() {
          for (const listener of statusListeners) {
            listener({ state: "downloading" });
          }
          throw new Error("Simulated download failure");
        },
        quitAndInstall() {},
      },
      openExternalUrl: async () => {},
      acquireSingleInstanceLock: () => ({ acquired: true, release: () => {} }),
    };

    const fakeIncomingPlugin: IncomingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "synthetic-in",
        direction: "incoming",
        displayName: "Synthetic In",
        subtitle: "Test",
        platforms: ["macos", "windows"],
        capabilities: {},
        configSchema: { type: "object" },
      },
      async create(): Promise<IncomingConnectorInstance> {
        return {
          async start() {},
          async stop() {},
          getSnapshot: () => ({
            status: "connected",
            statusLabel: "Connected",
            uiView: { overviewCard: { metrics: [] }, sections: [] },
          }),
          onStateChanged: () => () => {},
          onEvents: () => () => {},
          async invokeAction() {
            return { ok: true };
          },
        };
      },
    };

    const fakeOutgoingPlugin: OutgoingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "mnevie",
        direction: "outgoing",
        displayName: "Mnevie Cloud",
        subtitle: "Test",
        platforms: ["macos", "windows"],
        capabilities: {},
        configSchema: { type: "object" },
      },
      async create(): Promise<OutgoingConnectorInstance> {
        return {
          async start() {},
          async stop() {},
          async ingest() {},
          getSnapshot: () => ({
            status: "connected",
            statusLabel: "Connected",
            uiView: { overviewCard: { metrics: [] }, sections: [] },
          }),
          onStateChanged: () => () => {},
          async invokeAction() {
            return { ok: true };
          },
        };
      },
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      adapters,
      connectorsConfig: {
        incoming: [{ id: "synthetic-in", package: "@mnevie/stub-in", enabled: false, config: {} }],
        outgoing: [{ id: "mnevie", package: "@mnevie/stub-mnevie", enabled: false, config: {} }],
        routes: [],
      },
      pluginOverrides: {
        "@mnevie/stub-in": fakeIncomingPlugin,
        "@mnevie/stub-mnevie": fakeOutgoingPlugin,
      },
    });

    try {
      const afterCheck = await handle.checkForUpdates();
      expect(afterCheck.updaterStatus.state).toBe("error");
      expect(afterCheck.updaterStatus.message).toContain("Simulated autoUpdater failure");

      const afterDownload = await handle.downloadAndInstallUpdate();
      expect(afterDownload.updaterStatus.state).toBe("error");
      expect(afterDownload.updaterStatus.message).toContain("Simulated download failure");
    } finally {
      await handle.stop();
    }
  });

  it("runs onBeforeQuitForUpdate before origQuitAndInstall on Windows/generic updaters and deduplicates double-clicks", async () => {
    const order: string[] = [];
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });

    const rawUpdater: ElectronUpdaterLike = {
      autoDownload: false,
      allowDowngrade: false,
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      downloadUpdate: async () => [],
      quitAndInstall: () => {
        order.push("origQuitAndInstall");
      },
    };

    const wrapped = wrapUpdaterWithBeforeQuitHook(rawUpdater, async () => {
      order.push("cleanup:start");
      await cleanupGate;
      order.push("cleanup:done");
    });

    const p1 = wrapped.quitAndInstall();
    const p2 = wrapped.quitAndInstall();
    expect(p2).toBe(p1);
    expect(order).toEqual(["cleanup:start"]);

    releaseCleanup();
    await p1;
    expect(order).toEqual(["cleanup:start", "cleanup:done", "origQuitAndInstall"]);
  });

  it("defers teardown on MacUpdater until nativeUpdater emits update-downloaded when squirrelDownloadedUpdate is false", async () => {
    const nativeUpdater = new EventEmitter() as EventEmitter & { checkForUpdates: () => void };
    const checkCalls: number[] = [];
    nativeUpdater.checkForUpdates = () => {
      checkCalls.push(1);
    };

    const order: string[] = [];
    const macUpdater = {
      autoDownload: false,
      allowDowngrade: false,
      autoInstallOnAppQuit: false,
      squirrelDownloadedUpdate: false,
      nativeUpdater,
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      downloadUpdate: async () => [],
      quitAndInstall: () => {
        order.push("macQuitAndInstall");
      },
    };

    const wrapped = wrapUpdaterWithBeforeQuitHook(macUpdater, async () => {
      order.push("onBeforeQuitForUpdate");
    });

    const installPromise = wrapped.quitAndInstall();
    await new Promise((r) => setTimeout(r, 10));
    // Window & services must remain alive until Squirrel finishes unzipping/verifying.
    expect(order).toEqual([]);
    expect(checkCalls).toHaveLength(1);

    macUpdater.squirrelDownloadedUpdate = true;
    nativeUpdater.emit("update-downloaded");
    await installPromise;

    expect(order).toEqual(["onBeforeQuitForUpdate", "macQuitAndInstall"]);
  });

  it("keeps app alive, surfaces error, and allows retry when MacUpdater nativeUpdater emits error", async () => {
    const nativeUpdater = new EventEmitter() as EventEmitter & { checkForUpdates: () => void };
    nativeUpdater.checkForUpdates = () => {};

    const onBeforeQuit = vi.fn(async () => {});
    const onInstallError = vi.fn();
    const origQuitAndInstall = vi.fn();

    const macUpdater = {
      autoDownload: false,
      allowDowngrade: false,
      autoInstallOnAppQuit: true,
      squirrelDownloadedUpdate: false,
      nativeUpdater,
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      downloadUpdate: async () => [],
      quitAndInstall: origQuitAndInstall,
    };

    const wrapped = wrapUpdaterWithBeforeQuitHook(macUpdater, onBeforeQuit, onInstallError);

    const firstAttempt = wrapped.quitAndInstall();
    await new Promise((r) => setTimeout(r, 10));
    nativeUpdater.emit("error", new Error("Code signature verification failed"));

    await expect(firstAttempt).rejects.toThrow("Code signature verification failed");
    expect(onBeforeQuit).not.toHaveBeenCalled();
    expect(origQuitAndInstall).not.toHaveBeenCalled();
    expect(onInstallError).toHaveBeenCalledTimes(1);
    expect(nativeUpdater.listenerCount("update-downloaded")).toBe(0);
    expect(nativeUpdater.listenerCount("error")).toBe(0);

    // Retry succeeds once Squirrel completes download.
    macUpdater.squirrelDownloadedUpdate = true;
    await wrapped.quitAndInstall();
    expect(onBeforeQuit).toHaveBeenCalledTimes(1);
    expect(origQuitAndInstall).toHaveBeenCalledTimes(1);
  });

  it("awaits createDesktopAutoUpdaterAdapter quitAndInstall and reports MacUpdater errors over quitAndInstallUpdate", async () => {
    const dir = makeTempDir();
    const nativeUpdater = new EventEmitter() as EventEmitter & { checkForUpdates: () => void };
    nativeUpdater.checkForUpdates = () => {};

    const onBeforeQuit = vi.fn(async () => {});
    let installErrorSeen: unknown = null;

    const macUpdater = {
      autoDownload: false,
      allowDowngrade: false,
      autoInstallOnAppQuit: true,
      squirrelDownloadedUpdate: false,
      nativeUpdater,
      checkForUpdates: async () => ({
        isUpdateAvailable: true,
        updateInfo: {
          version: "0.2.7",
          sha512: "a".repeat(64),
          signatureStatus: "valid" as const,
        },
      }),
      downloadUpdate: async () => ["/tmp/update.zip"],
      quitAndInstall: vi.fn(),
    };

    const adapter = createDesktopAutoUpdaterAdapter({
      currentVersion: "0.2.6",
      feedUrl: "https://updates.example.test/download",
      updaterLoader: async () => macUpdater,
      onBeforeQuitForUpdate: onBeforeQuit,
      onInstallError: (err) => {
        installErrorSeen = err;
      },
    });

    const baseAdapters: PlatformAdapters = {
      info: getPlatformInfo(),
      paths: createDirectoryAppPaths(dir),
      secretStore: createInMemorySecretStore(),
      tray: {
        setTooltip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        onActivate: () => {},
        getBounds: () => null,
        destroy: () => {},
      },
      loginItem: {
        isLoginItemEnabled: async () => false,
        setLoginItemEnabled: async () => {},
      },
      notifications: {
        isSupported: () => false,
        show: () => {},
      },
      permissions: {
        getSettingsUrl: () => null,
        openSettings: async () => false,
      },
      updater: adapter,
      openExternalUrl: async () => {},
      acquireSingleInstanceLock: () => ({ acquired: true, release: () => {} }),
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      adapters: baseAdapters,
      connectorsConfig: { incoming: [], outgoing: [], routes: [] },
    });

    try {
      await handle.checkForUpdates();
      const downloadPromise = handle.downloadAndInstallUpdate();
      await new Promise((r) => setTimeout(r, 10));
      nativeUpdater.emit("error", new Error("Squirrel unzip error"));

      const afterFailedInstall = await downloadPromise;
      expect(afterFailedInstall.updaterStatus.state).toBe("error");
      expect(afterFailedInstall.updaterStatus.message).toContain("Squirrel unzip error");
      expect(installErrorSeen).toBeInstanceOf(Error);
      expect(onBeforeQuit).not.toHaveBeenCalled();

      // Explicit quitAndInstallUpdate awaits and completes once Squirrel reports downloaded.
      macUpdater.squirrelDownloadedUpdate = true;
      await handle.quitAndInstallUpdate();
      expect(onBeforeQuit).toHaveBeenCalledTimes(1);
      expect(macUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      await handle.stop();
    }
  });

  it("downloadUpdate stages macOS update without restarting and emits downloaded only after Squirrel finishes (MNE-817)", async () => {
    const nativeUpdater = new EventEmitter() as EventEmitter & { checkForUpdates: () => void };
    nativeUpdater.checkForUpdates = () => {};
    const onBeforeQuit = vi.fn(async () => {});
    const origQuitAndInstall = vi.fn();

    const macUpdater = {
      autoDownload: false,
      allowDowngrade: false,
      autoInstallOnAppQuit: true,
      squirrelDownloadedUpdate: false,
      nativeUpdater,
      checkForUpdates: async () => ({
        isUpdateAvailable: true,
        updateInfo: {
          version: "0.2.16",
          sha512: "b".repeat(64),
          signatureStatus: "valid" as const,
        },
      }),
      downloadUpdate: async () => ["/tmp/update.zip"],
      quitAndInstall: origQuitAndInstall,
    };

    const adapter = createDesktopAutoUpdaterAdapter({
      currentVersion: "0.2.15",
      feedUrl: "https://updates.example.test/download",
      updaterLoader: async () => macUpdater,
      onBeforeQuitForUpdate: onBeforeQuit,
      macDownloadTimeoutMs: 500,
    });

    const events: UpdaterStatusEvent[] = [];
    adapter.onStatus((evt) => {
      events.push(evt);
    });

    const checkResult = await adapter.checkForUpdates();
    expect(checkResult).toEqual({ trusted: true, reason: "verified" });

    const stagePromise = adapter.downloadUpdate();
    await new Promise((r) => setTimeout(r, 15));

    // Must still be downloading until Squirrel finishes extracting & verifying, and must not restart.
    expect(events.map((e) => e.state)).toEqual(["checking", "available", "downloading"]);
    expect(events[events.length - 1]?.version).toBe("0.2.16");
    expect(onBeforeQuit).not.toHaveBeenCalled();
    expect(origQuitAndInstall).not.toHaveBeenCalled();

    macUpdater.squirrelDownloadedUpdate = true;
    nativeUpdater.emit("update-downloaded");
    await stagePromise;

    expect(events[events.length - 1]).toEqual({ state: "downloaded", version: "0.2.16" });
    expect(onBeforeQuit).not.toHaveBeenCalled();
    expect(origQuitAndInstall).not.toHaveBeenCalled();

    // User explicitly clicks Restart to update -> runs cleanup and restarts.
    await adapter.quitAndInstall();
    expect(onBeforeQuit).toHaveBeenCalledTimes(1);
    expect(origQuitAndInstall).toHaveBeenCalledTimes(1);
  });

  it("automatically checks and downloads updates in background without restarting, then applies on quitAndInstallUpdate (MNE-817)", async () => {
    const dir = makeTempDir();
    const onBeforeQuit = vi.fn(async () => {});
    const origQuitAndInstall = vi.fn();
    let checkCount = 0;
    let downloadCount = 0;

    const rawUpdater: ElectronUpdaterLike = {
      autoDownload: false,
      allowDowngrade: false,
      checkForUpdates: async () => {
        checkCount += 1;
        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: "0.2.16",
            sha512: "c".repeat(64),
            signatureStatus: "valid" as const,
          },
        };
      },
      downloadUpdate: async () => {
        downloadCount += 1;
        return ["/tmp/Mnevie-Brain-Setup-0.2.16.exe"];
      },
      quitAndInstall: origQuitAndInstall,
    };

    const adapter = createDesktopAutoUpdaterAdapter({
      currentVersion: "0.2.15",
      feedUrl: "https://updates.example.test/download",
      updaterLoader: async () => rawUpdater,
      onBeforeQuitForUpdate: onBeforeQuit,
    });

    const baseAdapters: PlatformAdapters = {
      info: getPlatformInfo(),
      paths: createDirectoryAppPaths(dir),
      secretStore: createInMemorySecretStore(),
      tray: {
        setTooltip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        onActivate: () => {},
        getBounds: () => null,
        destroy: () => {},
      },
      loginItem: {
        isLoginItemEnabled: async () => false,
        setLoginItemEnabled: async () => {},
      },
      notifications: {
        isSupported: () => false,
        show: () => {},
      },
      permissions: {
        getSettingsUrl: () => null,
        openSettings: async () => false,
      },
      updater: adapter,
      openExternalUrl: async () => {},
      acquireSingleInstanceLock: () => ({ acquired: true, release: () => {} }),
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      adapters: baseAdapters,
      autoUpdate: {
        enabled: true,
        initialDelayMs: 10,
        intervalMs: 1_000,
      },
      connectorsConfig: { incoming: [], outgoing: [], routes: [] },
    });

    try {
      await vi.waitFor(() => {
        expect(handle.getUiState().updaterStatus).toEqual({
          state: "downloaded",
          version: "0.2.16",
        });
      });

      expect(checkCount).toBe(1);
      expect(downloadCount).toBe(1);
      expect(onBeforeQuit).not.toHaveBeenCalled();
      expect(origQuitAndInstall).not.toHaveBeenCalled();
      expect(handle.getUiState().lastError).toBeNull();

      // Subsequent manual check must not clobber the already-staged update.
      const afterManualCheck = await handle.checkForUpdates();
      expect(afterManualCheck.updaterStatus).toEqual({
        state: "downloaded",
        version: "0.2.16",
      });
      expect(checkCount).toBe(1);
      expect(downloadCount).toBe(1);

      // User clicks topbar Restart to update button.
      await handle.quitAndInstallUpdate();
      expect(onBeforeQuit).toHaveBeenCalledTimes(1);
      expect(origQuitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      await handle.stop();
    }
  });

  it("keeps transient background auto-update check failures quiet without setting lastError (MNE-817)", async () => {
    const dir = makeTempDir();
    let checkCalls = 0;

    const rawUpdater: ElectronUpdaterLike = {
      autoDownload: false,
      allowDowngrade: false,
      checkForUpdates: async () => {
        checkCalls += 1;
        throw new Error("ENOTFOUND github.com");
      },
      downloadUpdate: async () => [],
      quitAndInstall: vi.fn(),
    };

    const adapter = createDesktopAutoUpdaterAdapter({
      currentVersion: "0.2.15",
      feedUrl: "https://updates.example.test/download",
      updaterLoader: async () => rawUpdater,
    });

    const telemetryErrors: Array<{ connectorId: string; action: string; errorCode: string }> = [];
    const baseAdapters: PlatformAdapters = {
      info: getPlatformInfo(),
      paths: createDirectoryAppPaths(dir),
      secretStore: createInMemorySecretStore(),
      tray: {
        setTooltip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        onActivate: () => {},
        getBounds: () => null,
        destroy: () => {},
      },
      loginItem: {
        isLoginItemEnabled: async () => false,
        setLoginItemEnabled: async () => {},
      },
      notifications: {
        isSupported: () => false,
        show: () => {},
      },
      permissions: {
        getSettingsUrl: () => null,
        openSettings: async () => false,
      },
      updater: adapter,
      openExternalUrl: async () => {},
      acquireSingleInstanceLock: () => ({ acquired: true, release: () => {} }),
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      adapters: baseAdapters,
      autoUpdate: {
        enabled: true,
        initialDelayMs: 10,
        intervalMs: 60_000,
      },
      onTelemetryError: (evt) => {
        telemetryErrors.push(evt);
      },
      connectorsConfig: { incoming: [], outgoing: [], routes: [] },
    });

    try {
      await vi.waitFor(() => {
        expect(checkCalls).toBe(1);
        expect(telemetryErrors.length).toBe(1);
      });
      expect(handle.getUiState().lastError).toBeNull();
      expect(handle.getUiState().updaterStatus.state).toBe("idle");
      expect(telemetryErrors[0]?.action).toBe("auto_update_check");
    } finally {
      await handle.stop();
    }
  });
});
