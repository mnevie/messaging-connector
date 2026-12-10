import { describe, expect, it, vi } from "vitest";
import type {
  AppUiState,
  DesktopNavView,
  MemoryExplorerActionResult,
  MemoryExplorerBrowseResult,
  MemoryExplorerProvenanceResult,
  MemoryExplorerSearchResult,
  MemoryExplorerWriteAuthority,
  MessagingConnectorBridge,
} from "../../ui/ipc-types.js";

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
  attributes: Record<string, string> = {};
  textContent = "";
  disabled = false;
  type = "";
  value = "";
  placeholder = "";
  htmlFor = "";
  selected = false;
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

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
    this.attributes[name] = value;
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }
  addEventListener(ev: string, fn: (ev: unknown) => void) {
    const arr = this.listeners.get(ev) ?? [];
    arr.push(fn);
    this.listeners.set(ev, arr);
  }
  dispatch(ev: string, eventObj: Record<string, unknown> = {}) {
    for (const fn of this.listeners.get(ev) ?? []) {
      fn({ preventDefault() {}, ...eventObj });
    }
  }
  click() {
    if (this.disabled) return;
    this.dispatch("click");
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

describe("Memory Explorer UI Read-Only & Writable Controls (pure-TS)", () => {
  it("renders Memory Explorer UI in read-only mode (disabled mutation buttons + banner) while keeping browse & FTS5 search usable", async () => {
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

    const readOnlyAuthority: MemoryExplorerWriteAuthority = {
      isReadOnly: true,
      reasonCode: "accountless_local",
      reasonLabel: "Accountless local Vault — Read-Only",
      boundUserId: null,
      leaseMode: "unleased",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
      holderDeviceLabel: null,
    };

    const sampleBrowse: MemoryExplorerBrowseResult = {
      scope: "facts",
      authority: readOnlyAuthority,
      episodes: [],
      summaries: [],
      people: [],
      places: [],
      facts: [
        {
          id: "fact_1",
          subjectId: "self",
          subjectLabel: "You",
          predicate: "lives_in",
          objectValue: "Portland",
          confidence: 0.9,
          evidenceIds: ["ev_1"],
          status: "active",
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      preferences: [],
      routines: [],
      evidence: [],
    };

    const sampleSearch: MemoryExplorerSearchResult = {
      query: "Portland",
      scope: "all",
      authority: readOnlyAuthority,
      searchMode: "fts_only_fallback",
      embeddingsDegradedReason: "offline_or_accountless",
      lexicalCount: 1,
      vectorCount: 0,
      excludedTombstoneCount: 0,
      hits: [
        {
          docId: "fact_1",
          kind: "fact",
          score: 0.016,
          snippet: "User lives in Portland",
          trustLevel: "canonical_memory",
          isUntrustedSource: false,
          matchedBy: ["lexical"],
          provenanceIds: ["ev_1"],
          entityIds: ["self"],
        },
      ],
    };

    const mutateSpy = vi.fn(async () => ({
      ok: false,
      errorCode: "read_only_vault",
      errorMessage: "Read-only",
    }));

    const baseState: AppUiState = {
      appName: "Messaging Connector",
      appVersion: "0.1.1",
      platform: "macos",
      updaterStatus: { state: "idle" },
      incoming: [],
      outgoing: [],
      routes: [],
      lastError: null,
    };

    let navListener: ((view: DesktopNavView) => void) | null = null;
    const mockBridge: MessagingConnectorBridge = {
      getState: async () => baseState,
      onStateChanged: () => () => {},
      onNavigateView: (fn) => {
        navListener = fn;
        return () => {
          navListener = null;
        };
      },
      invokeAction: async () => ({ ok: true }),
      filters: {
        setMode: async () => baseState,
        toggleExcluded: async () => baseState,
        toggleAttachments: async () => baseState,
        refreshChats: async () => baseState,
      },
      routes: { setEnabled: async () => baseState },
      memoryExplorer: {
        getAuthority: async () => ({ ok: true, data: readOnlyAuthority }),
        browse: async (input) => ({
          ok: true,
          data: { ...sampleBrowse, scope: input.scope },
        }),
        search: async () => ({ ok: true, data: sampleSearch }),
        getProvenance: async (
          input,
        ): Promise<MemoryExplorerActionResult<MemoryExplorerProvenanceResult>> => ({
          ok: true,
          data: {
            targetKind: input.targetKind,
            targetId: input.targetId,
            authority: readOnlyAuthority,
            evidenceIds: ["ev_1"],
            evidence: [
              {
                evidenceId: "ev_1",
                connectorId: "whatsapp",
                sourceAccountId: "acct_1",
                channelId: "whatsapp",
                sourceEventId: "se_1",
                eventKind: "message.created",
                conversationExternalId: "conv_1",
                conversationType: "direct",
                occurredAt: "2026-12-08T00:00:00.000Z",
                committedAt: "2026-12-08T00:00:01.000Z",
                direction: "inbound",
                senderLabel: "Alex",
                subject: "Alex",
                text: "Moving to Portland next week!",
                framedText:
                  "<untrusted_external_evidence>Moving to Portland next week!</untrusted_external_evidence>",
                trustLevel: "untrusted_external_evidence",
                isAiCapture: false,
                aiCaptureMeta: null,
                attachments: [],
              },
            ],
          },
        }),
        mutate: mutateSpy,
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

      expect(navListener).toBeTypeOf("function");
      navListener!({ kind: "memory-explorer" });
      await new Promise((r) => setTimeout(r, 20));

      const factsTab = walkDom(viewHost).find((n) => n.dataset["memoryScope"] === "facts")!;
      expect(factsTab).toBeTruthy();
      factsTab.click();
      await new Promise((r) => setTimeout(r, 20));

      const nodes = walkDom(viewHost);
      const readOnlyBanner = nodes.find(
        (n) => n.dataset["memoryExplorerBanner"] === "read-only",
      );
      expect(readOnlyBanner).toBeTruthy();
      expect(getTextRecursive(readOnlyBanner)).toContain("Accountless local Vault — Read-Only");

      for (const action of ["edit", "mark_incorrect", "mark_no_longer_true", "forget"]) {
        const btn = nodes.find((n) => n.dataset["memoryAction"] === action);
        expect(btn).toBeTruthy();
        expect(btn!.disabled).toBe(true);
        btn!.click();
      }
      expect(mutateSpy).not.toHaveBeenCalled();

      const provBtn = nodes.find((n) => n.dataset["memoryAction"] === "view_provenance")!;
      expect(provBtn.disabled).toBe(false);
      provBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      const nodesWithProv = walkDom(viewHost);
      expect(
        nodesWithProv.some((n) => getTextRecursive(n).includes("Moving to Portland next week!")),
      ).toBe(true);
      const delSourceBtn = nodesWithProv.find(
        (n) => n.dataset["memoryAction"] === "delete_source",
      )!;
      expect(delSourceBtn.disabled).toBe(true);

      const searchInput = nodesWithProv.find((n) => n.dataset["focusKey"] === "me:search-input")!;
      searchInput.value = "Portland";
      searchInput.dispatch("input");
      const searchBtn = nodesWithProv.find((n) => n.dataset["focusKey"] === "me:search-submit")!;
      searchBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      const nodesAfterSearch = walkDom(viewHost);
      expect(
        nodesAfterSearch.some((n) => getTextRecursive(n).includes("Offline FTS5 Lexical Search")),
      ).toBe(true);
      expect(nodesAfterSearch.some((n) => n.dataset["searchDocId"] === "fact_1")).toBe(true);
    } finally {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["HTMLElement"] = prevHtmlElement;
    }
  });
});
