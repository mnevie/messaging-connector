import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ConnectorAppConfig,
  IncomingConnectorInstance,
  IncomingConnectorPlugin,
  NormalizedIncomingEvent,
  OutgoingConnectorInstance,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import type { ConnectorSnapshot } from "@mnevie/connector-core/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerControlWindowIpcHandlers, type IpcMainLike } from "../../ui/control-window.js";
import type { AppUiState, DesktopNavView, MessagingConnectorBridge } from "../../ui/ipc-types.js";
import {
  createNodeMessageChannelPair,
  type ParentPortLike,
  type WorkerProcessTransport,
} from "../brain-ipc-protocol.js";
import { createBrainWorkerController } from "../brain-worker.js";
import { createConnectorWorkerController } from "../connector-worker.js";
import { startSplitDesktopRuntime } from "../connector-worker-host.js";
import { startDesktopHostService } from "../desktop-host-service.js";

function createTransportPair() {
  const hostMessageListeners = new Set<(msg: unknown) => void>();
  const hostExitListeners = new Set<(code: number) => void>();
  const workerMessageListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  let crashed = false;

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      if (crashed) return;
      queueMicrotask(() => {
        if (!crashed) {
          for (const listener of Array.from(hostMessageListeners)) listener(message);
        }
      });
    },
    on(_event, listener) {
      workerMessageListeners.add(listener);
    },
    off(_event, listener) {
      workerMessageListeners.delete(listener);
    },
  };

  const hostTransport: WorkerProcessTransport = {
    pid: 42_000,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      if (crashed) return;
      const ports = transferPorts ? [...transferPorts] : undefined;
      queueMicrotask(() => {
        if (!crashed) {
          for (const listener of Array.from(workerMessageListeners)) {
            listener({ data: message, ports });
          }
        }
      });
    },
    onMessage(listener) {
      hostMessageListeners.add(listener);
      return () => hostMessageListeners.delete(listener);
    },
    onExit(listener) {
      hostExitListeners.add(listener);
      return () => hostExitListeners.delete(listener);
    },
    kill() {
      if (!crashed) {
        crashed = true;
        for (const listener of Array.from(hostExitListeners)) listener(0);
      }
      return true;
    },
  };

  return { hostTransport, workerPort };
}

function createControllableIncomingPlugin(id: string): IncomingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName: "Controllable Incoming",
      subtitle: "Pure test incoming",
      platforms: ["macos", "windows", "linux"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    async create(): Promise<IncomingConnectorInstance> {
      let status: ConnectorSnapshot["status"] = "connected";
      const listeners = new Set<(s: ConnectorSnapshot) => void>();
      const snap = (): ConnectorSnapshot => ({
        status,
        statusLabel: status === "paused" ? "Paused" : "Connected",
        uiView: { overviewCard: { metrics: [] }, sections: [] },
      });
      const emit = () => {
        const s = snap();
        for (const fn of listeners) fn(s);
      };
      return {
        async start() {},
        async stop() {},
        getSnapshot: snap,
        onStateChanged(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onEvents: () => () => {},
        async invokeAction(actionId) {
          if (actionId === "pause") {
            status = "paused";
            emit();
            return { ok: true };
          }
          if (actionId === "resume") {
            status = "connected";
            emit();
            return { ok: true };
          }
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function createNoopOutgoingCloudPlugin(): OutgoingConnectorPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id: "mnevie",
      direction: "outgoing",
      displayName: "Mnevie Cloud",
      subtitle: "Pure stub",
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
          status: "connected",
          statusLabel: "Connected",
          uiView: { overviewCard: { metrics: [] }, sections: [] },
        }),
        onStateChanged: () => () => {},
        async invokeAction() {
          return { ok: false, errorCode: "unknown_action" };
        },
      };
    },
  };
}

function makeEvent(id: string): NormalizedIncomingEvent {
  return {
    sourceId: "synthetic-in",
    receivedAtIso: "2026-12-09T00:00:00.000Z",
    event: {
      sourceEventId: id,
      kind: "message.created",
      occurredAt: "2026-12-09T00:00:00.000Z",
      mode: "live",
      conversation: { externalId: "c1", type: "direct" },
      direction: "inbound",
      sender: {
        externalId: "+15550000222",
        displayName: "Tester",
        isSelf: false,
        identifiers: [{ type: "phone_e164", value: "+15550000222" }],
      },
      message: {
        transport: "sms",
        contentType: "text",
        text: `Test message ${id}`,
      },
    },
  };
}

class MockDomClassList {
  private readonly set = new Set<string>();
  constructor(private readonly el: MockDomElement) {}
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
    this.el.className = [...this.set].join(" ");
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
    this.el.className = [...this.set].join(" ");
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) this.set.delete(token);
      else this.set.add(token);
    } else if (force) {
      this.set.add(token);
    } else {
      this.set.delete(token);
    }
    this.el.className = [...this.set].join(" ");
  }
  contains(token: string) {
    return this.set.has(token);
  }
  sync(val: string) {
    this.set.clear();
    for (const p of val.split(/\s+/).filter(Boolean)) this.set.add(p);
  }
}

class MockDomElement {
  id = "";
  private _className = "";
  get className() {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList.sync(val);
  }
  classList = new MockDomClassList(this);
  children: MockDomElement[] = [];
  dataset: Record<string, string> = {};
  textContent = "";
  disabled = false;
  type = "";
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  private listeners = new Map<string, Array<() => void>>();

  constructor(public readonly tagName: string) {}

  appendChild<T extends MockDomElement>(child: T): T {
    if (child.tagName === "FRAGMENT") {
      this.children.push(...child.children);
    } else {
      this.children.push(child);
    }
    return child;
  }
  append(...nodes: Array<MockDomElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") this.textContent += n;
      else this.appendChild(n);
    }
  }
  replaceChildren(...nodes: MockDomElement[]) {
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  setAttribute(name: string, value: string) {
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }
  addEventListener(ev: string, fn: () => void) {
    const arr = this.listeners.get(ev) ?? [];
    arr.push(fn);
    this.listeners.set(ev, arr);
  }
  click() {
    for (const fn of this.listeners.get("click") ?? []) fn();
  }
  focus() {}
  querySelectorAll<T = MockDomElement>(_selector: string): T[] {
    return [];
  }
}

function walkDom(root: MockDomElement): MockDomElement[] {
  const out: MockDomElement[] = [];
  for (const c of root.children) {
    out.push(c, ...walkDom(c));
  }
  return out;
}

function getTextRecursive(node: MockDomElement | undefined): string {
  if (!node) return "";
  return [node.textContent, ...node.children.map((c) => getTextRecursive(c))].join(" ");
}

describe("Persisted Pause Controls & Desktop UI Status (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-pause-ui-"));
    tempDirs.push(dir);
    return dir;
  }

  it("persists pauseMode across restarts, halts capture on paused_all & confirmed_another_holder, and wires IPC", async () => {
    const userDataDir = makeTempDir();
    const vaultDir = makeTempDir();
    const channels: Array<ReturnType<typeof createNodeMessageChannelPair>> = [];

    const pureConfig: ConnectorAppConfig = {
      incoming: [
        { id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} },
      ],
      outgoing: [
        { id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} },
        { id: "local-brain", package: "@mnevie/outgoing-local-brain", enabled: true, config: {} },
      ],
      routes: [
        { incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true },
        { incomingId: "synthetic-in", outgoingId: "local-brain", enabled: true },
      ],
    };

    const startRuntime = () =>
      startSplitDesktopRuntime({
        brainInit: { deviceId: "mac-pause-1", vaultDir },
        connectorInit: {
          userDataDir,
          connectorsConfig: pureConfig,
          enableTestDispatch: true,
        },
        brainTransportFactory: () => {
          const pair = createTransportPair();
          createBrainWorkerController(pair.workerPort);
          return pair.hostTransport;
        },
        connectorTransportFactory: () => {
          const pair = createTransportPair();
          createConnectorWorkerController(pair.workerPort, {
            hostServiceStarter: (opts) =>
              startDesktopHostService({
                ...opts,
                pluginOverrides: {
                  "@mnevie/synthetic-in": createControllableIncomingPlugin("synthetic-in"),
                  "@mnevie/synthetic-mnevie": createNoopOutgoingCloudPlugin(),
                },
              }),
          });
          return pair.hostTransport;
        },
        channelPairFactory: () => {
          const ch = createNodeMessageChannelPair();
          channels.push(ch);
          return { rawPort1: ch.rawPort1, rawPort2: ch.rawPort2 };
        },
      });

    const rt1 = await startRuntime();
    try {
      // 1. Pause processing -> incoming stays connected, capture continues, backlog increments
      await rt1.connector.setBrainPauseMode("paused_processing");
      await new Promise((r) => setTimeout(r, 40));

      const statsPausedProc = await rt1.brain.getVaultStats();
      expect(statsPausedProc.pauseMode).toBe("paused_processing");
      expect(statsPausedProc.effectiveQueueMode).toBe("paused_processing");

      await rt1.connector.dispatchTestEvents("synthetic-in", [makeEvent("pause-proc-1")]);
      await new Promise((r) => setTimeout(r, 80));

      const statsAfterCapture = await rt1.brain.getVaultStats();
      expect(statsAfterCapture.committedEvidenceCount).toBe(1);
      expect(statsAfterCapture.liveQueued).toBe(1);
      const uiAfterCapture = await rt1.connector.getUiState();
      expect(uiAfterCapture.incoming[0]?.snapshot?.status).toBe("connected");
      expect(uiAfterCapture.brainStatus?.pauseMode).toBe("paused_processing");

      // 2. Pause everything -> incoming pauses AND local-brain pauses
      await rt1.connector.setBrainPauseMode("paused_all");
      await new Promise((r) => setTimeout(r, 50));

      const uiPausedAll = await rt1.connector.getUiState();
      expect(uiPausedAll.brainStatus?.pauseMode).toBe("paused_all");
      expect(uiPausedAll.incoming[0]?.snapshot?.status).toBe("paused");
      expect(uiPausedAll.outgoing.find((o) => o.manifest.id === "local-brain")?.snapshot?.status).toBe(
        "paused",
      );
    } finally {
      await rt1.stop();
    }

    // 3. Restart runtime -> paused_all persists across restart!
    const rt2 = await startRuntime();
    try {
      await new Promise((r) => setTimeout(r, 50));
      const restartedStats = await rt2.brain.getVaultStats();
      expect(restartedStats.pauseMode).toBe("paused_all");
      expect(restartedStats.effectiveQueueMode).toBe("paused_all");
      const restartedUi = await rt2.connector.getUiState();
      expect(restartedUi.brainStatus?.pauseMode).toBe("paused_all");
      expect(restartedUi.incoming[0]?.snapshot?.status).toBe("paused");

      // Resume -> incoming and local-brain become connected again
      await rt2.connector.setBrainPauseMode("active");
      await new Promise((r) => setTimeout(r, 50));
      const resumedUi = await rt2.connector.getUiState();
      expect(resumedUi.brainStatus?.pauseMode).toBe("active");
      expect(resumedUi.incoming[0]?.snapshot?.status).toBe("connected");
      expect(
        resumedUi.outgoing.find((o) => o.manifest.id === "local-brain")?.snapshot?.status,
      ).toBe("connected");

      // 4. confirmed_another_holder -> halts both incoming and local-brain immediately
      await rt2.brain.setLeaseMode("superseded_other", 99);
      await new Promise((r) => setTimeout(r, 50));
      const displacedUi = await rt2.connector.getUiState();
      expect(displacedUi.brainStatus?.leaseState).toBe("confirmed_another_holder");
      expect(displacedUi.incoming[0]?.snapshot?.status).toBe("paused");
      expect(
        displacedUi.outgoing.find((o) => o.manifest.id === "local-brain")?.snapshot?.status,
      ).toBe("takeover_displaced");
    } finally {
      for (const ch of channels) {
        ch.port1.close();
        ch.port2.close();
      }
      await rt2.stop();
    }

    // 5. Verify control-window IPC handler rejects invalid pause mode and invokes valid mode
    const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>();
    const ipc: IpcMainLike = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    };
    const host = await startDesktopHostService({
      userDataDir: makeTempDir(),
      connectorsConfig: pureConfig,
      pluginOverrides: {
        "@mnevie/synthetic-in": createControllableIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createNoopOutgoingCloudPlugin(),
      },
    });
    const disposeIpc = registerControlWindowIpcHandlers(host, ipc);
    try {
      const handler = handlers.get("mc:brain:set-pause-mode")!;
      expect(handler).toBeTypeOf("function");
      await expect(handler(null, "invalid_mode")).rejects.toThrow(/Invalid IPC argument/);
      const stateAfterIpc = (await handler(null, "paused_processing")) as AppUiState;
      expect(stateAfterIpc.brainStatus?.pauseMode).toBe("paused_processing");
    } finally {
      disposeIpc();
      await host.stop();
    }
  });

  it("renders status badges, 426 banner, email quota warning, backlog metrics, and pause buttons in renderer.ts", async () => {
    const viewHost = new MockDomElement("DIV");
    viewHost.id = "view-host";
    const navList = new MockDomElement("DIV");
    navList.id = "nav-list";
    const globalErr = new MockDomElement("DIV");
    globalErr.id = "global-error-banner";
    const brainBanners = new MockDomElement("DIV");
    brainBanners.id = "brain-global-banners";

    const byId = new Map<string, MockDomElement>([
      ["view-host", viewHost],
      ["nav-list", navList],
      ["global-error-banner", globalErr],
      ["brain-global-banners", brainBanners],
    ]);

    const pauseCalls: string[] = [];
    const baseState: AppUiState = {
      appName: "Mnevie Brain",
      appVersion: "0.1.1",
      platform: "macos",
      updaterStatus: { state: "idle" },
      incoming: [],
      outgoing: [],
      routes: [],
      lastError: null,
      brainStatus: {
        connectionStatus: "reconnecting",
        reconnectAttempt: 3,
        leaseState: "forced_update_required",
        holderDeviceLabel: null,
        pauseMode: "active",
        lowDiskSpace: true,
        freeDiskBytes: 512_000,
        schedulerThrottled: true,
        onBattery: true,
        systemWarningMessage: "Disk space low",
        forcedUpdate: {
          minSupportedVersion: "0.2.0",
          reason: "Upgrade required for protocol v2",
        },
        lastProcessedAtIso: "2026-12-09T01:02:03.000Z",
        liveQueued: 14,
        backfillQueued: 87,
        emailQuota: {
          used: 145,
          limit: 150,
          warning: true,
          exceeded: false,
        },
      },
    };

    const mockBridge: MessagingConnectorBridge = {
      getState: async () => baseState,
      onStateChanged: () => () => {},
      onNavigateView: (_fn: (v: DesktopNavView) => void) => () => {},
      invokeAction: async () => ({ ok: true }),
      filters: {
        setMode: async () => baseState,
        toggleExcluded: async () => baseState,
        toggleAttachments: async () => baseState,
        refreshChats: async () => baseState,
      },
      routes: { setEnabled: async () => baseState },
      brain: {
        setPauseMode: async (mode) => {
          pauseCalls.push(mode);
          return {
            ...baseState,
            brainStatus: {
              ...baseState.brainStatus!,
              leaseState: "paused_by_user",
              forcedUpdate: null,
              lowDiskSpace: false,
              pauseMode: mode,
            },
          };
        },
      },
      checkForUpdates: async () => baseState,
      downloadAndInstallUpdate: async () => baseState,
      quitAndInstallUpdate: async () => {},
      exportDiagnostics: async () => {
        throw new Error("unused");
      },
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g["window"];
    const prevDocument = g["document"];
    const prevHtmlElement = g["HTMLElement"];

    try {
      vi.resetModules();
      g["HTMLElement"] = MockDomElement;
      g["document"] = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new MockDomElement(tag.toUpperCase()),
        createDocumentFragment: () => new MockDomElement("FRAGMENT"),
        querySelectorAll: () => [],
        activeElement: null,
      };
      g["window"] = {
        messagingConnector: mockBridge,
        scrollX: 0,
        scrollY: 0,
        scrollTo: () => {},
      };

      const rendererPath = "../../ui/renderer.js";
      await import(rendererPath);
      await new Promise((r) => setTimeout(r, 15));

      const bannerNodes = walkDom(brainBanners);
      expect(bannerNodes.some((n) => n.dataset["brainBanner"] === "forced-update-426")).toBe(true);
      expect(bannerNodes.some((n) => n.dataset["brainBanner"] === "low-disk-space")).toBe(true);
      expect(bannerNodes.some((n) => n.dataset["brainBanner"] === "email-quota-warning")).toBe(true);
      expect(bannerNodes.some((n) => getTextRecursive(n).includes("145 / 150"))).toBe(true);

      const viewNodes = walkDom(viewHost);
      expect(
        viewNodes.find((n) => n.dataset["brainBadge"] === "connection")?.textContent,
      ).toBe("Reconnecting (attempt 3)");
      expect(
        viewNodes.find((n) => n.dataset["brainBadge"] === "lease")?.textContent,
      ).toBe("Update Required");
      expect(
        getTextRecursive(viewNodes.find((n) => n.dataset["brainMetric"] === "live-queued")),
      ).toContain("14");
      expect(
        getTextRecursive(viewNodes.find((n) => n.dataset["brainMetric"] === "backfill-queued")),
      ).toContain("87");
      expect(
        getTextRecursive(viewNodes.find((n) => n.dataset["brainMetric"] === "last-processed")),
      ).toContain("01:02:03 UTC");

      // While forcedUpdate is active, pause buttons are disabled; verify buttons exist and work when active
      const pauseProcBtn = viewNodes.find((n) => n.dataset["brainAction"] === "pause-processing")!;
      const pauseAllBtn = viewNodes.find((n) => n.dataset["brainAction"] === "pause-everything")!;
      expect(pauseProcBtn.disabled).toBe(true);
      expect(pauseAllBtn.disabled).toBe(true);

      // Click buttons directly on an unlocked state by dispatching state update
      const stateCb = vi.fn();
      mockBridge.onStateChanged(stateCb);
      const unlockedState: AppUiState = {
        ...baseState,
        brainStatus: {
          ...baseState.brainStatus!,
          connectionStatus: "connected",
          leaseState: "online_lease_held",
          forcedUpdate: null,
          lowDiskSpace: false,
        },
      };
      // Re-import with unlocked state to test button clicks cleanly
      vi.resetModules();
      mockBridge.getState = async () => unlockedState;
      await import(rendererPath);
      await new Promise((r) => setTimeout(r, 15));

      const unlockedNodes = walkDom(viewHost);
      const activePauseProc = unlockedNodes.find(
        (n) => n.dataset["brainAction"] === "pause-processing",
      )!;
      const activePauseAll = unlockedNodes.find(
        (n) => n.dataset["brainAction"] === "pause-everything",
      )!;
      expect(activePauseProc.disabled).toBe(false);
      expect(activePauseAll.disabled).toBe(false);

      activePauseProc.click();
      await new Promise((r) => setTimeout(r, 15));
      expect(pauseCalls).toContain("paused_processing");
    } finally {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["HTMLElement"] = prevHtmlElement;
    }
  });

  it("persists autoPausedIncomingIds across restarts and resumes incoming connectors when halt clears (MNE-749)", async () => {
    const userDataDir = makeTempDir();
    const cfg: ConnectorAppConfig = {
      incoming: [{ id: "synthetic-in", package: "@mnevie/synthetic-in", enabled: true, config: {} }],
      outgoing: [{ id: "mnevie", package: "@mnevie/synthetic-mnevie", enabled: true, config: {} }],
      routes: [{ incomingId: "synthetic-in", outgoingId: "mnevie", enabled: true }],
    };

    const host1 = await startDesktopHostService({
      userDataDir,
      connectorsConfig: cfg,
      pluginOverrides: {
        "@mnevie/synthetic-in": createControllableIncomingPlugin("synthetic-in"),
        "@mnevie/synthetic-mnevie": createNoopOutgoingCloudPlugin(),
      },
    });
    try {
      await host1.brain.setPauseMode("paused_all");
      expect(host1.getUiState().incoming[0]?.snapshot?.status).toBe("paused");
    } finally {
      await host1.stop();
    }

    // Verify autoPausedIncomingIds persisted in brain-pause-state.json
    const pauseFile = path.join(userDataDir, "brain-pause-state.json");
    const persisted = JSON.parse(fs.readFileSync(pauseFile, "utf8")) as {
      pauseMode: string;
      autoPausedIncomingIds?: string[];
    };
    expect(persisted.pauseMode).toBe("paused_all");
    expect(persisted.autoPausedIncomingIds).toContain("synthetic-in");

    // Simulate a restart where the incoming plugin starts paused (e.g. persisted pause in connector DB)
    const basePlugin = createControllableIncomingPlugin("synthetic-in");
    const restartPlugin: IncomingConnectorPlugin = {
      ...basePlugin,
      create: async (ctx) => {
        const inst = await basePlugin.create(ctx);
        await inst.invokeAction("pause");
        return inst;
      },
    };
    const host2 = await startDesktopHostService({
      userDataDir,
      connectorsConfig: cfg,
      pluginOverrides: {
        "@mnevie/synthetic-in": restartPlugin,
        "@mnevie/synthetic-mnevie": createNoopOutgoingCloudPlugin(),
      },
    });
    try {
      expect(host2.getUiState().incoming[0]?.snapshot?.status).toBe("paused");
      await host2.brain.setPauseMode("active");
      expect(host2.getUiState().incoming[0]?.snapshot?.status).toBe("connected");
    } finally {
      await host2.stop();
    }
  });
});
