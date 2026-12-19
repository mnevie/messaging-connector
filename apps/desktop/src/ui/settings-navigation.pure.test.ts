import { describe, expect, it, vi } from "vitest";
import type {
  AppUiState,
  DesktopNavView,
  MessagingConnectorBridge,
} from "./ipc-types.js";

class MockDomEl {
  tagName: string;
  id = "";
  className = "";
  textContent = "";
  type = "";
  checked = false;
  disabled = false;
  value = "";
  placeholder = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: MockDomEl[] = [];
  listeners = new Map<string, Array<() => void>>();

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  classList = {
    add: (cls: string) => {
      if (!this.className.split(" ").includes(cls)) {
        this.className = `${this.className} ${cls}`.trim();
      }
    },
    remove: (cls: string) => {
      this.className = this.className
        .split(" ")
        .filter((c) => c !== cls)
        .join(" ");
    },
  };

  appendChild<T extends MockDomEl>(child: T): T {
    if (child.tagName === "FRAGMENT") {
      this.children.push(...child.children);
    } else {
      this.children.push(child);
    }
    return child;
  }

  append(...nodes: Array<MockDomEl | string>): void {
    for (const n of nodes) {
      if (typeof n === "string") {
        this.textContent += n;
      } else {
        this.appendChild(n);
      }
    }
  }

  replaceChildren(...nodes: MockDomEl[]): void {
    this.children = [];
    for (const n of nodes) {
      this.appendChild(n);
    }
  }

  setAttribute(): void {}

  addEventListener(ev: string, fn: () => void): void {
    const arr = this.listeners.get(ev) ?? [];
    arr.push(fn);
    this.listeners.set(ev, arr);
  }

  click(): void {
    for (const fn of this.listeners.get("click") ?? []) {
      fn();
    }
  }

  querySelectorAll(): MockDomEl[] {
    return [];
  }

  focus(): void {}
}

function walk(n: MockDomEl): MockDomEl[] {
  return [n, ...n.children.flatMap((c) => walk(c))];
}

describe("Mnevie Brain settings navigation separation", () => {
  it("separates AI Assistants and MCP in sidebar/views, puts Help Improve Mnevie in Updates & Diagnostics, and aliases legacy settings to MCP", async () => {
    const viewHost = new MockDomEl("DIV");
    viewHost.id = "view-host";
    const navList = new MockDomEl("DIV");
    navList.id = "nav-list";
    const globalErr = new MockDomEl("DIV");
    globalErr.id = "global-error-banner";
    const brainBanners = new MockDomEl("DIV");
    brainBanners.id = "brain-global-banners";
    const byId = new Map<string, MockDomEl>([
      ["view-host", viewHost],
      ["nav-list", navList],
      ["global-error-banner", globalErr],
      ["brain-global-banners", brainBanners],
    ]);

    const uiState: AppUiState = {
      appName: "Mnevie Brain",
      appVersion: "0.3.4",
      platform: "macos",
      updaterStatus: { state: "idle" },
      incoming: [],
      outgoing: [],
      routes: [],
      lastError: null,
      vaultLifecycle: {
        vaultId: "vault-ui-1",
        boundUserId: "user-alice",
        boundUserLabel: "alice@example.com",
        hasVaultDek: true,
        hasInboxKeypair: true,
        vaultLocked: false,
        leaseMode: "unleased",
        writerGeneration: 1,
        lastOrganizerEventSeq: 0,
        committedEvidenceCount: 0,
        archivedProfilesCount: 0,
        pendingMergeUpload: false,
        signedOutLocked: false,
        pendingCollision: null,
        deviceSwitch: {
          required: false,
          reason: "none",
          readOnlyMode: false,
          currentHolderDeviceLabel: null,
          currentHolderVaultId: null,
          currentHolderLastActiveAtIso: null,
          cloudWriterGeneration: 1,
          localWriterGeneration: 1,
          strandedOfflineEvidenceCount: 0,
          readOnlyExportAvailable: false,
          warningMessage: null,
        },
        lastBackupAtIso: null,
        lastBackupPath: null,
      },
    };

    let navListener: ((view: DesktopNavView) => void) | null = null;
    let evalGetStateCalls = 0;

    const mockBridge = {
      getState: async () => uiState,
      onStateChanged: () => () => {},
      onNavigateView: (fn: (view: DesktopNavView) => void) => {
        navListener = fn;
        return () => {};
      },
      aiPermissions: {
        getState: async () => ({
          ok: true,
          data: {
            signedIn: true,
            cloudOffline: false,
            localApps: [],
            cloudApps: [],
            localMcp: {
              running: true,
              port: 39175,
              mcpUrl: "http://127.0.0.1:39175/mcp",
            },
          },
        }),
      },
      externalAssistants: {
        getState: async () => ({
          assistants: [],
          syncError: null,
        }),
        discover: async () => ({
          assistants: [],
          syncError: null,
        }),
        setApproval: async () => ({
          assistants: [],
          syncError: null,
        }),
      },
      evalParticipation: {
        getState: async () => {
          evalGetStateCalls += 1;
          return {
            ok: true,
            data: {
              vaultId: "vault-ui-1",
              userId: "user-alice",
              accountMode: "signed_in",
              explicitUserChoice: false,
              inheritedDefault: false,
              effectiveOptIn: false,
              retentionDays: 30,
              retentionExplanation: "30 days retention",
              redactionExplanation: "Scrubbed before upload",
              deletionProcedure: "Turn off to delete",
            },
          };
        },
        setEnabled: async () => {
          throw new Error("unused");
        },
      },
      checkForUpdates: async () => uiState,
      downloadAndInstallUpdate: async () => uiState,
      quitAndInstallUpdate: async () => {},
      exportDiagnostics: async () => {
        throw new Error("unused");
      },
    } as unknown as MessagingConnectorBridge;

    const g = globalThis as Record<string, unknown>;
    const prevW = g["window"];
    const prevD = g["document"];
    const prevH = g["HTMLElement"];

    try {
      vi.resetModules();
      g["HTMLElement"] = MockDomEl;
      g["document"] = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new MockDomEl(tag.toUpperCase()),
        createDocumentFragment: () => new MockDomEl("FRAGMENT"),
        querySelectorAll: () => [],
        activeElement: null,
      };
      g["window"] = {
        messagingConnector: mockBridge,
        scrollX: 0,
        scrollY: 0,
        scrollTo: () => {},
      };

      const rendererPath = "./renderer.js";
      await import(rendererPath);
      await new Promise((r) => setTimeout(r, 15));

      const navButtons = walk(navList);
      expect(navButtons.some((n) => n.dataset["focusKey"] === "nav:assistants" && n.textContent === "AI Assistants")).toBe(true);
      expect(navButtons.some((n) => n.dataset["focusKey"] === "nav:mcp" && n.textContent === "MCP")).toBe(true);
      expect(navButtons.some((n) => n.dataset["focusKey"] === "nav:diagnostics" && n.textContent === "Updates & Diagnostics")).toBe(true);
      expect(navButtons.some((n) => n.dataset["focusKey"] === "nav:settings" || n.textContent === "AI Permissions")).toBe(false);

      // 1. AI Assistants view
      navButtons.find((n) => n.dataset["focusKey"] === "nav:assistants")!.click();
      await new Promise((r) => setTimeout(r, 20));
      const assistantsNodes = walk(viewHost);
      expect(assistantsNodes.some((n) => n.tagName === "H1" && n.textContent === "AI Assistants")).toBe(true);
      expect(assistantsNodes.some((n) => n.dataset["externalAssistantsCard"] === "true")).toBe(true);
      expect(assistantsNodes.some((n) => n.dataset["evalConsentCard"] === "true")).toBe(false);
      expect(assistantsNodes.some((n) => n.tagName === "H2" && n.textContent === "Local MCP (Offline-Capable)")).toBe(false);

      // 2. MCP view
      walk(navList).find((n) => n.dataset["focusKey"] === "nav:mcp")!.click();
      await new Promise((r) => setTimeout(r, 20));
      const mcpNodes = walk(viewHost);
      expect(mcpNodes.some((n) => n.tagName === "H1" && n.textContent === "MCP")).toBe(true);
      expect(mcpNodes.some((n) => n.tagName === "H2" && n.textContent === "Local MCP (Offline-Capable)")).toBe(true);
      expect(mcpNodes.some((n) => n.tagName === "H2" && n.textContent === "Cloud MCP")).toBe(true);
      expect(mcpNodes.some((n) => n.dataset["externalAssistantsCard"] === "true")).toBe(false);
      expect(mcpNodes.some((n) => n.dataset["evalConsentCard"] === "true")).toBe(false);

      // 3. Updates & Diagnostics view
      walk(navList).find((n) => n.dataset["focusKey"] === "nav:diagnostics")!.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(evalGetStateCalls).toBe(1);
      const diagNodes = walk(viewHost);
      expect(diagNodes.some((n) => n.tagName === "H1" && n.textContent === "Updates & Diagnostics")).toBe(true);
      expect(diagNodes.some((n) => n.dataset["evalConsentCard"] === "true")).toBe(true);
      expect(diagNodes.some((n) => n.dataset["focusKey"] === "diag:open-eval-settings")).toBe(false);

      // 4. Legacy onNavigateView({ kind: "settings" }) routes to MCP view
      expect(navListener).not.toBeNull();
      navListener!({ kind: "settings" });
      await new Promise((r) => setTimeout(r, 20));
      const legacyNodes = walk(viewHost);
      expect(legacyNodes.some((n) => n.tagName === "H1" && n.textContent === "MCP")).toBe(true);
      expect(legacyNodes.some((n) => n.tagName === "H2" && n.textContent === "Local MCP (Offline-Capable)")).toBe(true);
    } finally {
      g["window"] = prevW;
      g["document"] = prevD;
      g["HTMLElement"] = prevH;
    }
  });
});
