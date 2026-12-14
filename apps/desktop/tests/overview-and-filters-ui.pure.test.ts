import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type {
  AppUiState,
  ConnectorSlotState,
  DesktopNavView,
  EmailForwardingActionResult,
  EmailForwardingUiState,
  MessagingConnectorBridge,
} from "../src/ui/ipc-types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_HTML_PATH = path.resolve(__dirname, "../src/ui/app.html");

class MockClassList {
  private readonly classes = new Set<string>();
  constructor(private readonly el: MockElement) {}
  add(...tokens: string[]) {
    for (const t of tokens) this.classes.add(t);
    this.el["_className"] = [...this.classes].join(" ");
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.classes.delete(t);
    this.el["_className"] = [...this.classes].join(" ");
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.classes.has(token)) this.classes.delete(token);
      else this.classes.add(token);
    } else if (force) {
      this.classes.add(token);
    } else {
      this.classes.delete(token);
    }
    this.el["_className"] = [...this.classes].join(" ");
  }
  contains(token: string) {
    return this.classes.has(token);
  }
  syncFromClassName(val: string) {
    this.classes.clear();
    for (const part of val.split(/\s+/).filter(Boolean)) {
      this.classes.add(part);
    }
  }
}

class MockElement {
  id = "";
  private _className = "";
  get className() {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList.syncFromClassName(val);
  }
  classList = new MockClassList(this);
  children: MockElement[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  textContent = "";
  disabled = false;
  type = "";
  htmlFor = "";
  value = "";
  placeholder = "";
  required = false;
  min = "";
  max = "";
  alt = "";
  src = "";
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(
    public readonly tagName: string,
    private readonly ownerDoc?: { activeElement: MockElement | null },
  ) {}

  appendChild<T extends MockElement>(child: T): T {
    if (child.tagName === "FRAGMENT") {
      this.children.push(...child.children);
    } else {
      this.children.push(child);
    }
    return child;
  }

  append(...nodes: Array<MockElement | string>) {
    for (const node of nodes) {
      if (typeof node === "string") {
        const textNode = new MockElement("#text", this.ownerDoc);
        textNode.textContent = node;
        this.children.push(textNode);
      } else {
        this.appendChild(node);
      }
    }
  }

  replaceChildren(...nodes: MockElement[]) {
    this.children = [];
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    if (name === "class") return this.className || null;
    return this.attributes.get(name) ?? null;
  }

  addEventListener(event: string, listener: (ev?: unknown) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: string) {
    const list = this.listeners.get(event) ?? [];
    for (const listener of list) {
      listener({ preventDefault: () => {}, target: this });
    }
  }

  focus() {
    if (this.ownerDoc) {
      this.ownerDoc.activeElement = this;
    }
  }

  reportValidity() {
    return true;
  }

  querySelectorAll<T = MockElement>(selector: string): T[] {
    const out: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (
          (selector === ".chat-list" && child.classList.contains("chat-list")) ||
          (selector === "pre" && child.tagName === "PRE") ||
          (selector === "[data-focus-key]" && typeof child.dataset["focusKey"] === "string")
        ) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out as unknown as T[];
  }
}

class MockInputElement extends MockElement {
  checked = false;
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

function collectAll(root: MockElement): MockElement[] {
  const out: MockElement[] = [];
  for (const child of root.children) {
    out.push(child);
    out.push(...collectAll(child));
  }
  return out;
}

function getDeepText(el: MockElement): string {
  if (el.children.length === 0) {
    return el.textContent;
  }
  const childText = el.children.map((c) => getDeepText(c)).filter(Boolean).join(" ");
  return [el.textContent, childText].filter(Boolean).join(" ").trim();
}

function makeIncomingSlot(
  id: string,
  displayName: string,
  includedCount = 3,
): ConnectorSlotState {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "incoming",
      displayName,
      subtitle: `${displayName} subtitle`,
      platforms: ["macos", "windows"],
      capabilities: { chatFilters: true, attachments: true },
      configSchema: { type: "object" },
    },
    enabled: true,
    available: true,
    unavailableReason: null,
    snapshot: {
      status: "connected",
      statusLabel: "Connected",
      uiView: {
        overviewCard: { metrics: [] },
        sections: [
          {
            id: "main",
            title: `${displayName} Source`,
            blocks: [{ type: "metrics", items: [{ label: "State", value: "Ready" }] }],
          },
        ],
      },
    },
    filterState: {
      filterMode: "opt_out",
      includedCount,
      excludedCount: 1,
      chats: [],
    },
  };
}

function makeOutgoingSlot(
  id: string,
  displayName: string,
  status: "connected" | "disconnected" = "connected",
): ConnectorSlotState {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      direction: "outgoing",
      displayName,
      subtitle: `${displayName} subtitle`,
      platforms: ["macos", "windows"],
      capabilities: {},
      configSchema: { type: "object" },
    },
    enabled: true,
    available: true,
    unavailableReason: null,
    snapshot: {
      status,
      statusLabel: status === "connected" ? "Connected" : "Disconnected",
      uiView: { overviewCard: { metrics: [] }, sections: [] },
    },
  };
}

function makeBaseState(overrides: Partial<AppUiState> = {}): AppUiState {
  return {
    appName: "Mnevie Brain",
    appVersion: "0.2.6",
    platform: "macos",
    updaterStatus: { state: "idle" },
    incoming: [
      makeIncomingSlot("apple-messages", "Apple Messages", 5),
      makeIncomingSlot("whatsapp", "WhatsApp", 2),
      makeIncomingSlot("google-messages", "Google Messages", 4),
    ],
    outgoing: [
      makeOutgoingSlot("mnevie", "Mnevie Cloud", "connected"),
      makeOutgoingSlot("local-brain", "Local Brain Vault", "connected"),
    ],
    routes: [
      {
        incomingId: "apple-messages",
        outgoingId: "mnevie",
        enabled: true,
        queuedEvents: 0,
        droppedEvents: 0,
        deliveredEvents: 14,
        failedDeliveries: 0,
        lastError: null,
        lastDeliveredAtIso: "2026-12-11T10:15:30.000Z",
      },
      {
        incomingId: "whatsapp",
        outgoingId: "local-brain",
        enabled: false,
        queuedEvents: 2,
        droppedEvents: 0,
        deliveredEvents: 3,
        failedDeliveries: 0,
        lastError: null,
        lastDeliveredAtIso: null,
      },
    ],
    lastError: null,
    brainStatus: {
      connectionStatus: "connected",
      reconnectAttempt: 0,
      leaseState: "online_lease_held",
      holderDeviceLabel: null,
      pauseMode: "active",
      authorityMode: "cloud_legacy",
      lowDiskSpace: false,
      freeDiskBytes: 50_000_000_000,
      schedulerThrottled: false,
      onBattery: false,
      systemWarningMessage: null,
      forcedUpdate: null,
      lastProcessedAtIso: "2026-12-11T10:15:30.000Z",
      liveQueued: 1,
      backfillQueued: 0,
      emailQuota: null,
    },
    ...overrides,
  };
}

async function mountRenderer(
  initialState: AppUiState,
  overrides: {
    emailForwarding?: MessagingConnectorBridge["emailForwarding"];
    downloadAndInstallUpdate?: () => Promise<AppUiState>;
    quitAndInstallUpdate?: () => Promise<void>;
  } = {},
) {
  const docState = { activeElement: null as MockElement | null };
  const brandTitle = new MockElement("DIV", docState);
  brandTitle.id = "brand-title";
  const sidebarMeta = new MockElement("DIV", docState);
  sidebarMeta.id = "sidebar-meta";
  const navList = new MockElement("NAV", docState);
  navList.id = "nav-list";
  const globalErr = new MockElement("DIV", docState);
  globalErr.id = "global-error-banner";
  const brainBanners = new MockElement("DIV", docState);
  brainBanners.id = "brain-global-banners";
  const viewHost = new MockElement("DIV", docState);
  viewHost.id = "view-host";
  const tabOrganizer = new MockElement("BUTTON", docState);
  tabOrganizer.id = "tab-organizer";
  const tabBrain = new MockElement("BUTTON", docState);
  tabBrain.id = "tab-brain";
  const brainShell = new MockElement("DIV", docState);
  brainShell.id = "brain-app-shell";
  const restartUpdateBtn = new MockElement("BUTTON", docState);
  restartUpdateBtn.id = "btn-restart-to-update";
  restartUpdateBtn.className = "workspace-update-btn hidden";
  const restartUpdateLabel = new MockElement("SPAN", docState);
  restartUpdateLabel.id = "btn-restart-to-update-label";
  restartUpdateLabel.textContent = "Restart to update";
  restartUpdateBtn.appendChild(restartUpdateLabel);

  const byId = new Map<string, MockElement>([
    ["brand-title", brandTitle],
    ["sidebar-meta", sidebarMeta],
    ["nav-list", navList],
    ["global-error-banner", globalErr],
    ["brain-global-banners", brainBanners],
    ["view-host", viewHost],
    ["tab-organizer", tabOrganizer],
    ["tab-brain", tabBrain],
    ["brain-app-shell", brainShell],
    ["btn-restart-to-update", restartUpdateBtn],
    ["btn-restart-to-update-label", restartUpdateLabel],
  ]);

  const mockDocument = {
    get activeElement() {
      return docState.activeElement;
    },
    getElementById: (id: string) =>
      byId.get(id) ?? collectAll(viewHost).find((el) => el.id === id) ?? null,
    createElement: (tag: string) => {
      const upper = tag.toUpperCase();
      if (upper === "INPUT") return new MockInputElement(upper, docState);
      return new MockElement(upper, docState);
    },
    createDocumentFragment: () => new MockElement("FRAGMENT", docState),
    createTextNode: (text: string) => {
      const node = new MockElement("#text", docState);
      node.textContent = text;
      return node;
    },
    querySelectorAll: (selector: string) =>
      selector === "[data-focus-key]"
        ? [...collectAll(navList), ...collectAll(viewHost)].filter((el) =>
            Boolean(el.dataset["focusKey"]),
          )
        : viewHost.querySelectorAll(selector),
  };

  let stateListener: ((state: AppUiState) => void) | null = null;
  let navListener: ((view: DesktopNavView) => void) | null = null;
  let state = initialState;

  const bridge: MessagingConnectorBridge = {
    getState: async () => state,
    onStateChanged: (listener) => {
      stateListener = listener;
      return () => {
        stateListener = null;
      };
    },
    onNavigateView: (listener) => {
      navListener = listener;
      return () => {
        navListener = null;
      };
    },
    invokeAction: async () => ({ ok: true }),
    filters: {
      setMode: async () => state,
      toggleExcluded: async () => state,
      toggleAttachments: async () => state,
      refreshChats: async () => state,
    },
    routes: {
      setEnabled: async (incomingId, outgoingId, enabled) => {
        state = {
          ...state,
          routes: state.routes.map((r) =>
            r.incomingId === incomingId && r.outgoingId === outgoingId
              ? { ...r, enabled }
              : r,
          ),
        };
        return state;
      },
    },
    emailForwarding: overrides.emailForwarding,
    checkForUpdates: async () => state,
    downloadAndInstallUpdate: overrides.downloadAndInstallUpdate ?? (async () => state),
    quitAndInstallUpdate: overrides.quitAndInstallUpdate ?? (async () => {}),
    exportDiagnostics: async () => {
      throw new Error("unused");
    },
  };

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g["window"];
  const prevDocument = g["document"];
  const prevHtmlElement = g["HTMLElement"];
  const prevHtmlInputElement = g["HTMLInputElement"];

  vi.resetModules();
  g["HTMLElement"] = MockElement;
  g["HTMLInputElement"] = MockInputElement;
  g["document"] = mockDocument;
  g["window"] = {
    messagingConnector: bridge,
    scrollX: 0,
    scrollY: 0,
    scrollTo: () => {},
  };

  const rendererModulePath = "../src/ui/renderer.js";
  await import(rendererModulePath);
  await new Promise((r) => setTimeout(r, 20));

  return {
    viewHost,
    navList,
    globalErr,
    restartUpdateBtn,
    restartUpdateLabel,
    emitState: (next: AppUiState) => {
      state = next;
      stateListener?.(next);
    },
    navigate: (view: DesktopNavView) => {
      navListener?.(view);
    },
    cleanup: () => {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["HTMLElement"] = prevHtmlElement;
      g["HTMLInputElement"] = prevHtmlInputElement;
    },
  };
}

describe("R2 & R4 Overview, Email Forwarding row, Configure buttons, and Filters UI", () => {
  it("renders Routing at top above Personal Brain Runtime, removes Incoming/Outgoing cards, and keeps Routing visible when routes are empty", async () => {
    const emptyRoutesState = makeBaseState({ routes: [] });
    const ctx = await mountRenderer(emptyRoutesState);
    try {
      const topChildren = ctx.viewHost.children;
      const routingHeadingIdx = topChildren.findIndex(
        (el) => el.classList.contains("section-heading") && el.textContent === "Routing",
      );
      const brainCardIdx = topChildren.findIndex(
        (el) => el.dataset["brainCard"] === "runtime-status",
      );
      expect(routingHeadingIdx).toBeGreaterThanOrEqual(0);
      expect(brainCardIdx).toBeGreaterThan(routingHeadingIdx);

      // Routing card immediately follows the Routing heading and contains the table with Email Forwarding even when routes=[]
      const routingCard = topChildren[routingHeadingIdx + 1]!;
      expect(routingCard.classList.contains("card")).toBe(true);
      const table = collectAll(routingCard).find((el) => el.tagName === "TABLE");
      expect(table).toBeDefined();
      expect(getDeepText(table!)).toContain("Email Forwarding");

      // Incoming and Outgoing overview sections and cards are removed completely
      const allOverviewEls = collectAll(ctx.viewHost);
      expect(
        allOverviewEls.some(
          (el) =>
            el.classList.contains("section-heading") &&
            (el.textContent === "Incoming" || el.textContent === "Outgoing"),
        ),
      ).toBe(false);
      expect(
        allOverviewEls.some(
          (el) =>
            el.dataset["focusKey"]?.startsWith("ov-config:") ||
            el.dataset["focusKey"]?.startsWith("ov-filters:") ||
            el.dataset["focusKey"] === "ov:add-destination",
        ),
      ).toBe(false);

      // + Add destination stays in left navigation sidebar
      const navAddDest = collectAll(ctx.navList).find(
        (el) => el.dataset["focusKey"] === "nav:add-destination",
      );
      expect(navAddDest).toBeDefined();
    } finally {
      ctx.cleanup();
    }
  });

  it("adds Configure as the 7th/last column in Overview Routing table and navigates to channel detail page on click", async () => {
    const state = makeBaseState();
    const ctx = await mountRenderer(state);
    try {
      const table = collectAll(ctx.viewHost).find((el) => el.tagName === "TABLE")!;
      const headerRow = collectAll(table).find((el) => el.tagName === "TR")!;
      const headerTexts = headerRow.children.map((th) => th.textContent);
      expect(headerTexts).toEqual([
        "Incoming",
        "Outgoing",
        "Status",
        "Queue",
        "Delivered",
        "Enabled",
        "Configure",
      ]);

      const tbody = table.children.find((el) => el.tagName === "TBODY")!;
      expect(tbody.children.length).toBe(3); // 2 connector routes + Email Forwarding

      // Verify Configure button is in the last <td> of every row
      for (const row of tbody.children) {
        expect(row.children.length).toBe(7);
        const lastCell = row.children[6]!;
        const btn = lastCell.children.find((el) => el.tagName === "BUTTON");
        expect(btn).toBeDefined();
        expect(btn!.textContent).toBe("Configure");
      }

      const appleCfgBtn = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route-configure:apple-messages:mnevie",
      );
      expect(appleCfgBtn).toBeDefined();
      expect(appleCfgBtn!.getAttribute("aria-label")).toBe("Configure Apple Messages");

      appleCfgBtn!.dispatchEvent("click");
      await new Promise((r) => setTimeout(r, 10));

      const detailText = getDeepText(ctx.viewHost);
      expect(detailText).toContain("Apple Messages");
      expect(detailText).toContain("Apple Messages Source");
    } finally {
      ctx.cleanup();
    }
  });

  it("hydrates Email Forwarding in background when mnevie connects after launch, supports toggle/error-revert/configure, and clears on sign-out", async () => {
    const provisionedEf: EmailForwardingUiState = {
      signedIn: true,
      offline: false,
      enabled: true,
      paused: false,
      resendRetentionAcceptedAt: "2026-12-10T00:00:00.000Z",
      forwardingAddress: {
        id: "ef-1",
        forwardingAddress: "u123@in.mnevie.com",
        status: "active",
        excludedSenders: [],
        dailyCap: 150,
        processedCountToday: 12,
        processedCountDate: "2026-12-11",
        resendRetentionAcceptedAt: "2026-12-10T00:00:00.000Z",
        lastEmailReceivedAt: "2026-12-11T09:30:00.000Z",
        rotatedAt: null,
      },
      verifiedAccountEmail: "user@example.com",
      excludedSenders: [],
      dailyCap: 150,
      quotaMeter: { used: 12, limit: 150, remaining: 138, warning: false, exceeded: false },
      quarantineCount: 0,
      quarantineRecords: [],
    };

    let getStateCalls = 0;
    let updateResult: EmailForwardingActionResult = {
      ok: true,
      data: {
        ...provisionedEf,
        paused: true,
        forwardingAddress: { ...provisionedEf.forwardingAddress!, status: "paused" },
      },
    };
    const updateCalls: Array<{ status?: string }> = [];

    // Start disconnected on launch -> no permanent lockout
    const disconnectedState = makeBaseState({
      outgoing: [
        makeOutgoingSlot("mnevie", "Mnevie Cloud", "disconnected"),
        makeOutgoingSlot("local-brain", "Local Brain Vault", "connected"),
      ],
      brainStatus: {
        ...makeBaseState().brainStatus!,
        authorityMode: "desktop_primary",
      },
    });

    const ctx = await mountRenderer(disconnectedState, {
      emailForwarding: {
        getState: async () => {
          getStateCalls += 1;
          return { ok: true, data: provisionedEf };
        },
        enable: async () => ({ ok: true, data: provisionedEf }),
        rotate: async () => ({ ok: true, data: provisionedEf }),
        update: async (input) => {
          updateCalls.push(input);
          return updateResult;
        },
      },
    });

    try {
      expect(getStateCalls).toBe(0);
      expect(getDeepText(ctx.viewHost)).toContain("Not Configured");
      expect(getDeepText(ctx.viewHost)).toContain("Local Brain Vault");

      // User signs in after launch -> mnevie transitions to connected -> background hydration fires
      ctx.emitState(
        makeBaseState({
          outgoing: [
            makeOutgoingSlot("mnevie", "Mnevie Cloud", "connected"),
            makeOutgoingSlot("local-brain", "Local Brain Vault", "connected"),
          ],
          emailForwardingSummary: {
            signedIn: true,
            enabled: true,
            paused: false,
            status: "active",
            forwardingAddress: "u123@in.mnevie.com",
            usedToday: 12,
            dailyCap: 150,
            lastEmailReceivedAt: "2026-12-11T09:30:00.000Z",
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(getStateCalls).toBe(1);

      const hydratedText = getDeepText(ctx.viewHost);
      expect(hydratedText).toContain("Email Forwarding");
      expect(hydratedText).toContain("Active");
      expect(hydratedText).toContain("12 / 150 today");
      expect(hydratedText).toContain("Last: 09:30:00 UTC");

      // Pause via switch -> succeeds
      const efToggle = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route:email-forwarding:toggle",
      ) as MockInputElement;
      expect(efToggle).toBeDefined();
      expect(efToggle.getAttribute("role")).toBe("switch");
      expect(efToggle.getAttribute("aria-label")).toBe("Enable Email Forwarding");
      expect(efToggle.checked).toBe(true);

      efToggle.checked = false;
      efToggle.dispatchEvent("change");
      await new Promise((r) => setTimeout(r, 20));
      expect(updateCalls[0]).toEqual({ status: "paused" });

      const pausedToggle = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route:email-forwarding:toggle",
      ) as MockInputElement;
      expect(pausedToggle.checked).toBe(false);
      expect(getDeepText(ctx.viewHost)).toContain("Paused");

      // Resume via switch fails (!res.ok) -> DOM switch MUST revert to false and show error
      updateResult = {
        ok: false,
        errorCode: "network_error",
        errorMessage: "Cloud unreachable",
      };
      pausedToggle.checked = true;
      pausedToggle.dispatchEvent("change");
      await new Promise((r) => setTimeout(r, 20));
      expect(updateCalls[1]).toEqual({ status: "active" });

      const revertedToggle = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route:email-forwarding:toggle",
      ) as MockInputElement;
      expect(revertedToggle.checked).toBe(false);
      expect(ctx.globalErr.textContent).toContain("Cloud unreachable");

      // Sign out clears summary and resets Email Forwarding row back to Not Configured
      ctx.emitState(
        makeBaseState({
          outgoing: [makeOutgoingSlot("mnevie", "Mnevie Cloud", "disconnected")],
          emailForwardingSummary: null,
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(getDeepText(ctx.viewHost)).toContain("Not Configured");

      // Configure button navigates to Email Forwarding view
      const efConfigBtn = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route-configure:email-forwarding",
      );
      expect(efConfigBtn).toBeDefined();
      expect(efConfigBtn!.getAttribute("aria-label")).toBe("Configure Email Forwarding");
      efConfigBtn!.dispatchEvent("click");
      await new Promise((r) => setTimeout(r, 20));
      expect(getDeepText(ctx.viewHost)).toContain("Resend Retention & Processing Disclosure");
    } finally {
      ctx.cleanup();
    }
  });

  it("navigates to Email Forwarding disclosure view when toggling an unprovisioned Email Forwarding switch", async () => {
    const unprovisionedState = makeBaseState({
      emailForwardingSummary: {
        signedIn: true,
        enabled: false,
        paused: false,
        status: "not_configured",
        forwardingAddress: null,
        usedToday: 0,
        dailyCap: 150,
        lastEmailReceivedAt: null,
      },
    });
    const unprovisionedEf: EmailForwardingUiState = {
      signedIn: true,
      offline: false,
      enabled: false,
      paused: false,
      resendRetentionAcceptedAt: null,
      forwardingAddress: null,
      verifiedAccountEmail: "user@example.com",
      excludedSenders: [],
      dailyCap: 150,
      quotaMeter: { used: 0, limit: 150, remaining: 150, warning: false, exceeded: false },
      quarantineCount: 0,
      quarantineRecords: [],
    };
    const updateSpy = vi.fn();

    const ctx = await mountRenderer(unprovisionedState, {
      emailForwarding: {
        getState: async () => ({ ok: true, data: unprovisionedEf }),
        enable: async () => ({ ok: true, data: unprovisionedEf }),
        rotate: async () => ({ ok: true, data: unprovisionedEf }),
        update: async (input) => {
          updateSpy(input);
          return { ok: true, data: unprovisionedEf };
        },
      },
    });

    try {
      const efToggle = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "route:email-forwarding:toggle",
      ) as MockInputElement;
      expect(efToggle.checked).toBe(false);
      efToggle.checked = true;
      efToggle.dispatchEvent("change");
      await new Promise((r) => setTimeout(r, 20));

      expect(updateSpy).not.toHaveBeenCalled();
      expect(efToggle.checked).toBe(false);
      expect(getDeepText(ctx.viewHost)).toContain("Activate Private Forwarding Address");
      expect(getDeepText(ctx.viewHost)).toContain("Resend Retention & Processing Disclosure");
    } finally {
      ctx.cleanup();
    }
  });

  it("removes Filters from sidebar nav and renders prominent Filters button with count on all incoming channel detail views", async () => {
    const state = makeBaseState();
    const ctx = await mountRenderer(state);
    try {
      const navButtons = collectAll(ctx.navList);
      expect(navButtons.some((el) => el.dataset["focusKey"]?.startsWith("nav:filters:"))).toBe(false);
      expect(navButtons.some((el) => el.textContent === "Filters")).toBe(false);

      for (const [id, name, expectedCount] of [
        ["apple-messages", "Apple Messages", 5],
        ["whatsapp", "WhatsApp", 2],
        ["google-messages", "Google Messages", 4],
      ] as const) {
        ctx.navigate({ kind: "connector", direction: "incoming", id });
        await new Promise((r) => setTimeout(r, 15));

        const filtersBtn = collectAll(ctx.viewHost).find(
          (el) => el.dataset["focusKey"] === `detail-filters:${id}`,
        );
        expect(filtersBtn).toBeDefined();
        expect(filtersBtn!.classList.contains("btn")).toBe(true);
        expect(filtersBtn!.classList.contains("primary")).toBe(true);
        expect(filtersBtn!.classList.contains("btn-filters-prominent")).toBe(true);
        expect(getDeepText(filtersBtn!)).toContain("Filters");
        expect(getDeepText(filtersBtn!)).toContain(`${expectedCount} included`);

        filtersBtn!.dispatchEvent("click");
        await new Promise((r) => setTimeout(r, 15));
        expect(getDeepText(ctx.viewHost)).toContain(`${name} › Filters`);
      }

      // Verify CSS definition in app.html
      const appHtml = fs.readFileSync(APP_HTML_PATH, "utf8");
      expect(appHtml).toContain(".btn-filters-prominent");
      expect(appHtml).toContain("min-block-size: 36px");
      expect(appHtml).toContain(".btn-filters-prominent .count-pill");
    } finally {
      ctx.cleanup();
    }
  });

  it("displays clear R1 updater status text for downloading/downloaded and disables install buttons while in-flight", async () => {
    let rejectQuit!: (err: Error) => void;
    const state = makeBaseState({
      updaterStatus: { state: "downloading", version: "0.2.6", message: "50%" },
    });

    const ctx = await mountRenderer(state, {
      quitAndInstallUpdate: () =>
        new Promise<void>((_resolve, reject) => {
          rejectQuit = reject;
        }),
    });

    try {
      ctx.navigate({ kind: "diagnostics" });
      await new Promise((r) => setTimeout(r, 15));

      expect(getDeepText(ctx.viewHost)).toContain("Downloading update… (v0.2.6) — 50%");
      const checkBtn = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "diag-check-updates",
      );
      expect(checkBtn?.disabled).toBe(true);

      // Transition to downloaded
      ctx.emitState(
        makeBaseState({
          updaterStatus: { state: "downloaded", version: "0.2.6" },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));

      expect(getDeepText(ctx.viewHost)).toContain(
        "Update ready to install — restart to apply (v0.2.6)",
      );
      const quitBtn = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "diag-quit-install",
      )!;
      expect(quitBtn.disabled).toBe(false);

      // Click Restart to Update -> disables immediately while in-flight
      quitBtn.dispatchEvent("click");
      await new Promise((r) => setTimeout(r, 10));
      expect(getDeepText(ctx.viewHost)).toContain("Installing update and restarting… (v0.2.6)");
      const quitBtnInFlight = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "diag-quit-install",
      )!;
      expect(quitBtnInFlight.disabled).toBe(true);

      // Rejection restores button and surfaces error
      rejectQuit(new Error("Squirrel helper failed"));
      await new Promise((r) => setTimeout(r, 15));
      const quitBtnAfterErr = collectAll(ctx.viewHost).find(
        (el) => el.dataset["focusKey"] === "diag-quit-install",
      )!;
      expect(quitBtnAfterErr.disabled).toBe(false);
      expect(ctx.globalErr.textContent).toContain("Squirrel helper failed");
    } finally {
      ctx.cleanup();
    }
  });

  it("shows Paused badge on Overview route when the incoming connector is paused (MNE-749)", async () => {
    const pausedIncoming = makeIncomingSlot("apple-messages", "Apple Messages", 5);
    pausedIncoming.snapshot = {
      ...pausedIncoming.snapshot!,
      status: "paused",
      statusLabel: "Paused",
    };

    const state = makeBaseState({
      incoming: [
        pausedIncoming,
        makeIncomingSlot("whatsapp", "WhatsApp", 2),
        makeIncomingSlot("google-messages", "Google Messages", 4),
      ],
      routes: [
        {
          incomingId: "apple-messages",
          outgoingId: "local-brain",
          enabled: true,
          queuedEvents: 0,
          droppedEvents: 0,
          deliveredEvents: 10,
          failedDeliveries: 0,
          lastError: null,
          lastDeliveredAtIso: "2026-12-11T10:15:30.000Z",
        },
      ],
    });

    const ctx = await mountRenderer(state);
    try {
      await new Promise((r) => setTimeout(r, 15));
      const badges = collectAll(ctx.viewHost).filter((el) => el.className === "badge");
      const routeRowBadge = badges.find(
        (b) => b.dataset["status"] === "paused" && getDeepText(b) === "Paused",
      );
      expect(routeRowBadge).toBeDefined();
      const activeRouteBadge = badges.find(
        (b) => b.dataset["status"] === "ok" && getDeepText(b) === "Active",
      );
      expect(activeRouteBadge).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it("shows topbar Restart to update button only when an update is downloaded and restarts on click (MNE-817)", async () => {
    let rejectQuit!: (err: Error) => void;
    const quitSpy = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectQuit = reject;
        }),
    );

    const ctx = await mountRenderer(
      makeBaseState({
        updaterStatus: { state: "downloading", version: "0.2.16" },
      }),
      {
        quitAndInstallUpdate: quitSpy,
      },
    );

    try {
      await new Promise((r) => setTimeout(r, 15));
      // Hidden while downloading
      expect(ctx.restartUpdateBtn.classList.contains("hidden")).toBe(true);

      // Visible once downloaded & staged
      ctx.emitState(
        makeBaseState({
          updaterStatus: { state: "downloaded", version: "0.2.16" },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));

      expect(ctx.restartUpdateBtn.classList.contains("hidden")).toBe(false);
      expect(ctx.restartUpdateBtn.disabled).toBe(false);
      expect(ctx.restartUpdateLabel.textContent).toBe("Restart to update");
      expect(ctx.restartUpdateBtn.attributes.get("aria-label")).toBe(
        "Restart to update to version 0.2.16",
      );

      // Clicking triggers quitAndInstallUpdate and prevents double clicks
      ctx.restartUpdateBtn.dispatchEvent("click");
      ctx.restartUpdateBtn.dispatchEvent("click");
      await new Promise((r) => setTimeout(r, 10));
      expect(quitSpy).toHaveBeenCalledTimes(1);
      expect(ctx.restartUpdateBtn.disabled).toBe(true);
      expect(ctx.restartUpdateLabel.textContent).toBe("Restarting…");

      // Rejection re-enables button cleanly
      rejectQuit(new Error("Restart failed"));
      await new Promise((r) => setTimeout(r, 15));
      expect(ctx.restartUpdateBtn.disabled).toBe(false);
      expect(ctx.restartUpdateLabel.textContent).toBe("Restart to update");
      expect(ctx.globalErr.textContent).toContain("Restart failed");
    } finally {
      ctx.cleanup();
    }
  });
});
