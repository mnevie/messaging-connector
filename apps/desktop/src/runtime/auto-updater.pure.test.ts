import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  getPlatformInfo,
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
  loadElectronAutoUpdater,
  startDesktopHostService,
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
});
