import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import {
  configureElectronUserDataPath,
  createElectronAppPaths,
  type ElectronAppPathProvider,
} from "@mnevie/connector-kit/platform";
import {
  DEFAULT_DESKTOP_UPDATE_FEED_URL,
  DESKTOP_CONNECTOR_APP_ID,
  DESKTOP_CONNECTOR_APP_NAME,
  DESKTOP_CONNECTOR_VERSION,
  createQuitLifecycleController,
  startDesktopHostService,
} from "../src/runtime/desktop-host-service.js";
import { buildApplicationMenuTemplate } from "../src/ui/app-menu.js";
import {
  CONTACTS_FOCUS_PROBE_COOLDOWN_MS,
  createControlWindowController,
  createWindowFocusContactsProbe,
  type BrowserWindowLike,
  type IpcMainLike,
} from "../src/ui/control-window.js";
import type { AppUiState } from "../src/ui/ipc-types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-menu-quit-"));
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

describe("R5 application menu, naming, userData continuity & version", () => {
  it("builds macOS application menu with About/Hide/Quit Mnevie Brain and standard Edit/View/Window menus", () => {
    const macMenu = buildApplicationMenuTemplate(DESKTOP_CONNECTOR_APP_NAME, "macos");
    expect(macMenu[0]?.label).toBe("Mnevie Brain");
    const appSubmenu = Array.isArray(macMenu[0]?.submenu) ? macMenu[0].submenu : [];
    const labels = appSubmenu.map((item) => item.label).filter(Boolean);
    expect(labels).toEqual(["About Mnevie Brain", "Hide Mnevie Brain", "Quit Mnevie Brain"]);
    expect(macMenu.map((m) => m.label)).toEqual([
      "Mnevie Brain",
      "File",
      "Edit",
      "View",
      "Window",
    ]);

    const editMenu = macMenu.find((m) => m.label === "Edit");
    const editRoles = (Array.isArray(editMenu?.submenu) ? editMenu.submenu : [])
      .map((i) => i.role)
      .filter(Boolean);
    expect(editRoles).toContain("copy");
    expect(editRoles).toContain("paste");
    expect(editRoles).toContain("selectAll");

    const winMenu = buildApplicationMenuTemplate(DESKTOP_CONNECTOR_APP_NAME, "windows");
    const fileMenu = winMenu.find((m) => m.label === "File");
    const fileSub = Array.isArray(fileMenu?.submenu) ? fileMenu.submenu : [];
    expect(fileSub[0]?.label).toBe("Quit Mnevie Brain");
    expect(fileSub[0]?.role).toBe("quit");
  });

  it("preserves legacy 0.2.5 userData directory when renaming Electron app to Mnevie Brain", () => {
    const root = makeTempDir();
    let appName = "@mnevie/messaging-connector";
    let customUserDataDir: string | null = null;

    const fakeApp: ElectronAppPathProvider & { setName(name: string): void } = {
      setName(name: string) {
        appName = name;
      },
      getPath(name: "userData" | "logs"): string {
        if (name === "logs") {
          return path.join(root, appName, "logs");
        }
        return customUserDataDir ?? path.join(root, appName);
      },
      setPath(name: "userData" | "logs", value: string) {
        if (name === "userData") {
          customUserDataDir = value;
        }
      },
    };

    const legacyPaths = createElectronAppPaths(fakeApp, "messaging-connector");
    const legacyUserDataDir = path.dirname(legacyPaths.baseDir);
    expect(legacyUserDataDir).toBe(path.join(root, "@mnevie/messaging-connector"));

    fakeApp.setName(DESKTOP_CONNECTOR_APP_NAME);
    configureElectronUserDataPath(legacyUserDataDir, fakeApp);

    const postRenamePaths = createElectronAppPaths(fakeApp, "messaging-connector");
    expect(appName).toBe("Mnevie Brain");
    expect(postRenamePaths.baseDir).toBe(legacyPaths.baseDir);
  });

  it("derives DESKTOP_CONNECTOR_VERSION from package.json while preserving compatibility identifiers and using Mnevie Brain in host errors", async () => {
    const desktopPkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const rootPkg = JSON.parse(
      fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { version: string };

    expect(desktopPkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(rootPkg.version).toBe(desktopPkg.version);
    expect(DESKTOP_CONNECTOR_VERSION).toBe(desktopPkg.version);
    expect(DESKTOP_CONNECTOR_APP_NAME).toBe("Mnevie Brain");
    expect(DESKTOP_CONNECTOR_APP_ID).toBe("com.mnevie.messaging-connector");
    expect(DEFAULT_DESKTOP_UPDATE_FEED_URL).toBe(
      "https://github.com/mnevie/messaging-connector/releases/latest/download",
    );

    const dir = makeTempDir();
    const handle = await startDesktopHostService({
      userDataDir: dir,
      connectorsConfig: { incoming: [], outgoing: [], routes: [] },
    });
    expect(handle.getUiState().appName).toBe("Mnevie Brain");
    expect(handle.getUiState().appVersion).toBe(desktopPkg.version);
    await handle.stop();

    const stoppedRes = await handle.invokeAction("incoming", "whatsapp", "resume");
    expect(stoppedRes.ok).toBe(false);
    expect(stoppedRes.errorMessage).toBe("Mnevie Brain host has stopped.");
  });
});

describe("R2 host emailForwardingSummary synchronization", () => {
  it("populates emailForwardingSummary when mnevie connects and clears it on signOut / deleteAccount", async () => {
    const dir = makeTempDir();
    let emitMnevieSnapshot: ((s: ConnectorSnapshot) => void) | null = null;
    let mnevieStatus: ConnectorSnapshot["status"] = "disconnected";

    const fakeMneviePlugin: OutgoingConnectorPlugin = {
      manifest: {
        apiVersion: "1.0",
        id: "mnevie",
        direction: "outgoing",
        displayName: "Mnevie Cloud",
        subtitle: "Cloud sync",
        platforms: ["macos", "windows", "linux"],
        capabilities: {},
        configSchema: { type: "object" },
      },
      async create(): Promise<OutgoingConnectorInstance> {
        return {
          async start() {},
          async stop() {},
          async ingest() {},
          getSnapshot: () => ({
            status: mnevieStatus,
            statusLabel: mnevieStatus === "connected" ? "Connected" : "Disconnected",
            uiView: { overviewCard: { metrics: [] }, sections: [] },
          }),
          onStateChanged: (fn) => {
            emitMnevieSnapshot = fn;
            return () => {
              emitMnevieSnapshot = null;
            };
          },
          async invokeAction() {
            return { ok: true };
          },
        };
      },
    };

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/connectors/email")) {
        return new Response(
          JSON.stringify({
            enabled: true,
            paused: false,
            dailyCap: 150,
            resendRetentionAcceptedAt: "2026-12-10T00:00:00.000Z",
            verifiedAccountEmail: "user@example.test",
            excludedSenders: [],
            forwardingAddress: {
              id: "ef-1",
              forwardingAddress: "inbox@in.mnevie.com",
              status: "active",
              processedCountToday: 4,
              lastEmailReceivedAt: "2026-12-11T12:00:00.000Z",
            },
            todayStats: {
              dailyCap: 150,
              processedCount: 4,
              remainingToday: 146,
              quarantinedCount: 0,
            },
            quarantineRecords: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const handle = await startDesktopHostService({
      userDataDir: dir,
      connectorsConfig: {
        incoming: [],
        outgoing: [{ id: "mnevie", package: "@mnevie/stub-mnevie", enabled: true, config: {} }],
        routes: [],
      },
      pluginOverrides: {
        "@mnevie/stub-mnevie": fakeMneviePlugin,
      },
      cloudAuthResolver: async () => ({
        authBaseUrl: "https://mnevie.test",
        accessToken: "token-123",
      }),
      fetchImpl: fetchMock,
      deleteCloudAccount: async () => {},
    });

    try {
      expect(handle.getUiState().emailForwardingSummary).toBeNull();

      // Transition mnevie -> connected triggers background summary refresh
      mnevieStatus = "connected";
      emitMnevieSnapshot!({
        status: "connected",
        statusLabel: "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      await new Promise((r) => setTimeout(r, 25));

      const connectedState = handle.getUiState();
      expect(connectedState.emailForwardingSummary).toEqual({
        signedIn: true,
        enabled: true,
        paused: false,
        status: "active",
        forwardingAddress: "inbox@in.mnevie.com",
        usedToday: 4,
        dailyCap: 150,
        lastEmailReceivedAt: "2026-12-11T12:00:00.000Z",
      });
      expect(connectedState.brainStatus?.emailQuota).toEqual({
        used: 4,
        limit: 150,
        warning: false,
        exceeded: false,
      });

      // Sign out clears summary and emailQuota
      const signOutRes = await handle.vaultLifecycle.signOut({
        localVaultDisposition: "lock_and_keep",
      });
      expect(signOutRes.ok).toBe(true);
      expect(signOutRes.state.emailForwardingSummary).toBeNull();
      expect(signOutRes.state.brainStatus?.emailQuota).toBeNull();

      // Re-populate via getState and verify deleteAccount also clears summary
      await handle.emailForwarding.getState();
      expect(handle.getUiState().emailForwardingSummary?.forwardingAddress).toBe(
        "inbox@in.mnevie.com",
      );
      const delRes = await handle.vaultLifecycle.deleteAccount({
        confirmAccountDeletion: true,
        confirmationPhrase: "DELETE",
      });
      expect(delRes.ok).toBe(true);
      expect(delRes.state.emailForwardingSummary).toBeNull();
      expect(delRes.state.brainStatus?.emailQuota).toBeNull();
    } finally {
      await handle.stop();
    }
  });
});

describe("R1 QuitPhase state machine & ControlWindowController", () => {
  it("runs cleanup once on normal quit, uses appQuit (not appExit(0)), and lets ready_to_quit pass without preventDefault", async () => {
    let releaseCleanup!: () => void;
    const cleanupCalls: number[] = [];
    const quitCalls: number[] = [];
    const exitCalls: number[] = [];

    const controller = createQuitLifecycleController({
      performCleanup: async () => {
        cleanupCalls.push(1);
        await new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        });
      },
      appQuit: () => {
        quitCalls.push(1);
      },
      appExit: (code) => {
        exitCalls.push(code);
      },
      normalQuitWatchdogMs: 0,
    });

    expect(controller.getPhase()).toBe("running");

    // 1st before-quit: prevents default, starts cleanup
    const ev1 = { preventDefault: vi.fn() };
    controller.handleBeforeQuit(ev1);
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1);
    expect(controller.getPhase()).toBe("cleaning_up");

    // 2nd before-quit while cleaning up: prevents default, does not duplicate cleanup
    const ev2 = { preventDefault: vi.fn() };
    controller.handleBeforeQuit(ev2);
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1);
    expect(cleanupCalls).toHaveLength(1);

    // Finish cleanup -> ready_to_quit + app.quit() (not app.exit(0))
    releaseCleanup();
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getPhase()).toBe("ready_to_quit");
    expect(quitCalls).toHaveLength(1);
    expect(exitCalls).toHaveLength(0);

    // Re-entrant before-quit during app.quit() -> MUST NOT call event.preventDefault()!
    const ev3 = { preventDefault: vi.fn() };
    controller.handleBeforeQuit(ev3);
    expect(ev3.preventDefault).not.toHaveBeenCalled();
  });

  it("prepareForUpdateInstall marks pendingUpdateInstall, skips watchdog exit, and allows Squirrel before-quit", async () => {
    const exitCalls: number[] = [];
    const quitCalls: number[] = [];
    const controller = createQuitLifecycleController({
      performCleanup: async () => {},
      appQuit: () => {
        quitCalls.push(1);
      },
      appExit: (code) => {
        exitCalls.push(code);
      },
      normalQuitWatchdogMs: 20,
    });

    await controller.prepareForUpdateInstall();
    expect(controller.isPendingUpdateInstall()).toBe(true);
    expect(controller.getPhase()).toBe("ready_to_quit");

    // When Squirrel.Mac calls [NSApp terminate:nil] -> before-quit passes without preventDefault
    const ev = { preventDefault: vi.fn() };
    controller.handleBeforeQuit(ev);
    expect(ev.preventDefault).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 35));
    expect(exitCalls).toHaveLength(0);
    expect(quitCalls).toHaveLength(0);
  });

  it("ControlWindowController hides on close while running, but allows close after prepareForQuit or closeForQuit", async () => {
    const dir = makeTempDir();
    const host = await startDesktopHostService({
      userDataDir: dir,
      connectorsConfig: { incoming: [], outgoing: [], routes: [] },
    });

    const closeListeners: Array<(ev: { preventDefault(): void }) => void> = [];
    const closedListeners: Array<() => void> = [];
    const focusListeners: Array<() => void> = [];
    const hideSpy = vi.fn();
    const closeSpy = vi.fn();

    const fakeWin: BrowserWindowLike = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      show: () => {},
      focus: () => {},
      hide: hideSpy,
      close: closeSpy,
      loadFile: async () => {},
      on: ((
        event: string,
        listener: ((ev: { preventDefault(): void }) => void) | (() => void),
      ) => {
        if (event === "close") closeListeners.push(listener as (ev: { preventDefault(): void }) => void);
        if (event === "closed") closedListeners.push(listener as () => void);
        if (event === "focus") focusListeners.push(listener as () => void);
      }) as BrowserWindowLike["on"],
      webContents: {
        setWindowOpenHandler: () => {},
        on: () => {},
        send: () => {},
      },
    };

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const fakeIpc: IpcMainLike = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
      on: () => {},
      removeListener: () => {},
    };

    const windowCtrl = createControlWindowController(host, {
      ipc: fakeIpc,
      windowFactory: () => fakeWin,
    });

    try {
      await windowCtrl.open();
      expect(closeListeners).toHaveLength(1);
      expect(focusListeners).toHaveLength(1);

      // Normal close hides to tray
      const closeEv1 = { preventDefault: vi.fn() };
      closeListeners[0]!(closeEv1);
      expect(closeEv1.preventDefault).toHaveBeenCalledTimes(1);
      expect(hideSpy).toHaveBeenCalledTimes(1);

      // After prepareForQuit (e.g. before-quit-for-update), close is NOT intercepted
      windowCtrl.prepareForQuit();
      const closeEv2 = { preventDefault: vi.fn() };
      closeListeners[0]!(closeEv2);
      expect(closeEv2.preventDefault).not.toHaveBeenCalled();
      expect(hideSpy).toHaveBeenCalledTimes(1);

      windowCtrl.closeForQuit();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      windowCtrl.dispose();
      await host.stop();
    }
  });
});

describe("R3 window focus contacts re-probe hook", () => {
  it("probes any available incoming connector declaring a contacts refresh_contacts action with 3000ms cooldown", async () => {
    let nowMs = 10_000;
    let available = true;
    let contactsLabel = "Not Requested";
    const invokeCalls: Array<{
      direction: string;
      connectorId: string;
      actionId: string;
      payload?: Record<string, unknown>;
    }> = [];

    const service = {
      getUiState: (): AppUiState => ({
        appName: "Mnevie Brain",
        appVersion: "0.2.6",
        platform: "macos",
        updaterStatus: { state: "idle" },
        incoming: [
          {
            manifest: {
              apiVersion: "1.0",
              id: "synthetic-other-in",
              direction: "incoming",
              displayName: "Other Connector",
              subtitle: "No contacts",
              platforms: ["macos"],
              capabilities: {},
              configSchema: { type: "object" },
            },
            enabled: true,
            available: true,
            unavailableReason: null,
            snapshot: {
              status: "connected",
              statusLabel: "Connected",
              uiView: { overviewCard: { metrics: [] }, sections: [] },
            },
          },
          {
            manifest: {
              apiVersion: "1.0",
              id: "synthetic-contacts-in",
              direction: "incoming",
              displayName: "Contacts Connector",
              subtitle: "Messages",
              platforms: ["macos"],
              capabilities: {},
              configSchema: { type: "object" },
            },
            enabled: true,
            available,
            unavailableReason: null,
            snapshot: available
              ? {
                  status: "connected",
                  statusLabel: "Connected",
                  uiView: {
                    overviewCard: {
                      metrics: [{ label: "Contacts", value: contactsLabel }],
                    },
                    sections: [
                      {
                        id: "contacts",
                        title: "Contacts Enrichment",
                        blocks: [
                          {
                            type: "metrics",
                            items: [{ label: "Contacts Permission", value: contactsLabel }],
                          },
                          {
                            type: "actions",
                            items: [
                              {
                                actionId: "refresh_contacts",
                                label: "Refresh Contacts",
                                variant: "secondary",
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                }
              : null,
          },
        ],
        outgoing: [],
        routes: [],
        lastError: null,
      }),
      invokeAction: async (
        direction: "incoming" | "outgoing",
        connectorId: string,
        actionId: string,
        payload?: Record<string, unknown>,
      ) => {
        invokeCalls.push({ direction, connectorId, actionId, payload });
        return { ok: true };
      },
    };

    const probe = createWindowFocusContactsProbe(service, {
      cooldownMs: CONTACTS_FOCUS_PROBE_COOLDOWN_MS,
      now: () => nowMs,
    });

    // 1. Initial focus fires probe only for the contacts-capable connector
    probe();
    await new Promise((r) => setTimeout(r, 5));
    expect(invokeCalls).toEqual([
      {
        direction: "incoming",
        connectorId: "synthetic-contacts-in",
        actionId: "refresh_contacts",
        payload: { forceEmit: false, passive: true },
      },
    ]);

    // 2. Focus within 3000ms cooldown is throttled
    nowMs += 2_999;
    probe();
    expect(invokeCalls).toHaveLength(1);

    // 3. Focus after cooldown fires again
    nowMs += 1;
    probe();
    await new Promise((r) => setTimeout(r, 5));
    expect(invokeCalls).toHaveLength(2);

    // 4. Skipped -> does NOT probe
    nowMs += 5_000;
    contactsLabel = "Skipped (Handle-only)";
    probe();
    expect(invokeCalls).toHaveLength(2);

    // 5. Authorized -> does NOT probe
    nowMs += 5_000;
    contactsLabel = "Authorized";
    probe();
    contactsLabel = "Connected (Authorized)";
    probe();
    expect(invokeCalls).toHaveLength(2);

    // 6. Unavailable -> does NOT probe
    nowMs += 5_000;
    available = false;
    contactsLabel = "Not Requested";
    probe();
    expect(invokeCalls).toHaveLength(2);
  });
});
