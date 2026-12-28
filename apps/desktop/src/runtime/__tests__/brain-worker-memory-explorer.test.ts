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
      appName: "Mnevie Brain",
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

  it("renders expanded MNE-692 scopes (decisions, goals, links), filters, Decision Trace, Conversational Edit preview/confirm, Link management, Undo stack, and Source jump", async () => {
    const viewHost = new MockDomElement("DIV");
    viewHost.id = "view-host";
    const byId = new Map<string, MockDomElement>([["view-host", viewHost]]);

    const writableAuthority: MemoryExplorerWriteAuthority = {
      isReadOnly: false,
      reasonCode: "writable",
      reasonLabel: "Active writer lease — edits enabled",
      boundUserId: "user_1",
      leaseMode: "active_self",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
      holderDeviceLabel: "MacBook Pro",
    };

    const sampleDecision = {
      id: "dec_1",
      kind: "decision" as const,
      title: "Use SQLite Vault v4",
      content: "Store ontology nodes locally in encrypted SQLite.",
      subjectId: "self",
      subjectLabel: "You",
      status: "active" as const,
      effectiveFrom: "2026-12-01",
      effectiveUntil: null,
      authoredBy: "self",
      confirmedByUser: false,
      confirmedAt: null,
      supersededById: null,
      supersedesId: null,
      decisionId: null,
      confidence: 0.92,
      participantIds: [],
      participantLabels: [],
      evidenceIds: ["ev_10"],
      metadata: {},
      organizerLinks: [
        {
          linkId: "link_1",
          memoryKind: "decision" as const,
          memoryId: "dec_1",
          organizerItemType: "task" as const,
          organizerItemId: "task_1",
          organizerItemTitle: "Ship Vault v4",
          linkRole: "research" as const,
          createdBy: "user" as const,
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
      ],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };

    const browseCalls: Array<Record<string, unknown>> = [];
    const mutateCalls: Array<Record<string, unknown>> = [];

    const baseState: AppUiState = {
      appName: "Mnevie Brain",
      appVersion: "0.1.3",
      platform: "macos",
      updaterStatus: { state: "idle" },
      incoming: [],
      outgoing: [],
      routes: [],
      lastError: null,
    };

    const mockBridge: MessagingConnectorBridge = {
      getState: async () => baseState,
      onStateChanged: () => () => {},
      onNavigateView: () => () => {},
      invokeAction: async () => ({ ok: true }),
      filters: {
        setMode: async () => baseState,
        toggleExcluded: async () => baseState,
        toggleAttachments: async () => baseState,
        refreshChats: async () => baseState,
      },
      routes: { setEnabled: async () => baseState },
      memoryExplorer: {
        getAuthority: async () => ({ ok: true, data: writableAuthority }),
        browse: async (input) => {
          browseCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            data: {
              scope: input.scope,
              authority: writableAuthority,
              episodes: [],
              summaries: [],
              people: [],
              places: [],
              facts: [],
              preferences: [],
              routines: [],
              evidence:
                input.scope === "evidence"
                  ? [
                      {
                        evidenceId: "ev_10",
                        connectorId: "whatsapp",
                        sourceAccountId: "acct_1",
                        channelId: "whatsapp",
                        sourceEventId: "se_10",
                        eventKind: "message.created",
                        conversationExternalId: "conv_10",
                        conversationType: "direct",
                        occurredAt: "2026-12-01T00:00:00.000Z",
                        committedAt: "2026-12-01T00:00:01.000Z",
                        direction: "outbound",
                        senderLabel: "You",
                        subject: "Architecture chat",
                        text: "Let's use SQLite Vault v4 for local decisions.",
                        framedText:
                          "<untrusted_external_evidence>Let's use SQLite Vault v4 for local decisions.</untrusted_external_evidence>",
                        trustLevel: "untrusted_external_evidence",
                        isAiCapture: false,
                        aiCaptureMeta: null,
                        attachments: [],
                      },
                    ]
                  : [],
              knowledgeEntries: input.scope === "decisions" ? [sampleDecision] : [],
              links: sampleDecision.organizerLinks,
              revisions: [
                {
                  revisionId: "rev_1",
                  targetKind: "decision",
                  targetId: "dec_1",
                  operation: "edit",
                  beforeSnapshotJson: "{}",
                  afterSnapshotJson: "{}",
                  undoneAt: null,
                  createdAt: "2026-12-09T01:00:00.000Z",
                },
              ],
            },
          };
        },
        search: async () => ({
          ok: true,
          data: {
            query: "SQLite",
            scope: "decisions",
            authority: writableAuthority,
            searchMode: "fts_only_fallback",
            lexicalCount: 1,
            vectorCount: 0,
            excludedTombstoneCount: 0,
            hits: [],
          },
        }),
        getProvenance: async (input) => ({
          ok: true,
          data: {
            targetKind: input.targetKind,
            targetId: input.targetId,
            authority: writableAuthority,
            evidenceIds: ["ev_10"],
            evidence: [
              {
                evidenceId: "ev_10",
                connectorId: "whatsapp",
                sourceAccountId: "acct_1",
                channelId: "whatsapp",
                sourceEventId: "se_10",
                eventKind: "message.created",
                conversationExternalId: "conv_10",
                conversationType: "direct",
                occurredAt: "2026-12-01T00:00:00.000Z",
                committedAt: "2026-12-01T00:00:01.000Z",
                direction: "outbound",
                senderLabel: "You",
                subject: "Architecture chat",
                text: "Let's use SQLite Vault v4 for local decisions.",
                framedText:
                  "<untrusted_external_evidence>Let's use SQLite Vault v4 for local decisions.</untrusted_external_evidence>",
                trustLevel: "untrusted_external_evidence",
                isAiCapture: false,
                aiCaptureMeta: null,
                attachments: [],
              },
            ],
          },
        }),
        mutate: async (input) => {
          mutateCalls.push(input as unknown as Record<string, unknown>);
          if (input.action === "get_decision_trace") {
            return {
              ok: true,
              data: {
                action: "get_decision_trace",
                targetId: input.decisionId,
                authority: writableAuthority,
                decisionTrace: {
                  decisionId: "dec_1",
                  whatWasDecided: sampleDecision,
                  why: { rationale: [], constraints: [], alternatives: [] },
                  outcomes: [],
                  whatReplacedIt: { replaces: [], replacedBy: [], chain: [sampleDecision] },
                  whatRemainsUndone: {
                    openQuestions: [],
                    unresolvedCommitments: [],
                    unresolvedGoals: [],
                  },
                  linkedOrganizerItems: sampleDecision.organizerLinks,
                  evidenceIds: ["ev_10"],
                },
              },
            };
          }
          if (input.action === "conversational_edit" && !input.confirmed) {
            return {
              ok: true,
              data: {
                action: "conversational_edit",
                targetId: input.targetId,
                authority: writableAuthority,
                conversationalPreview: {
                  requiresConfirmation: true,
                  targetKind: input.targetKind,
                  targetId: input.targetId,
                  operation: "confirm",
                  explanation: "Mark decision confirmed by user.",
                  confidence: 0.96,
                  beforeSummary: "Use SQLite Vault v4 (unconfirmed)",
                  afterSummary: "Confirm memory (Use SQLite Vault v4)",
                  proposedPatch: { confirmedByUser: true },
                },
              },
            };
          }
          return {
            ok: true,
            data: {
              action: input.action,
              targetId: "dec_1",
              revisionId: "rev_2",
              undoneRevisionId: input.action === "undo_revision" ? "rev_1" : undefined,
              authority: writableAuthority,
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

      const explorerViewPath = "../../ui/memory-explorer-view.js";
      const { createMemoryExplorerViewController } = (await import(explorerViewPath)) as {
        createMemoryExplorerViewController: (opts: {
          bridge: MessagingConnectorBridge;
          requestRender: () => void;
        }) => {
          open(): Promise<void>;
          render(state: AppUiState): MockDomElement;
          getSelectedScope(): string;
        };
      };
      const renderIntoHost = () => {
        viewHost.replaceChildren(controller.render(baseState));
      };
      const controller = createMemoryExplorerViewController({
        bridge: mockBridge,
        requestRender: renderIntoHost,
      });

      await controller.open();
      renderIntoHost();

      // Verify all 10 scope tabs exist
      const tabs = walkDom(viewHost).filter((n) => n.dataset["memoryScope"]);
      expect(tabs.map((t) => t.dataset["memoryScope"])).toEqual([
        "timeline",
        "decisions",
        "goals",
        "links",
        "people",
        "places",
        "facts",
        "preferences",
        "routines",
        "evidence",
      ]);

      // Switch to Decisions & Trace scope
      tabs.find((t) => t.dataset["memoryScope"] === "decisions")!.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(getTextRecursive(viewHost)).toContain("Use SQLite Vault v4");
      expect(getTextRecursive(viewHost)).toContain("Ship Vault v4");

      // Open Decision Trace
      walkDom(viewHost)
        .find((n) => n.dataset["memoryAction"] === "decision_trace")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(
        walkDom(viewHost).some((n) => n.dataset["memoryExplorerDecisionTrace"] === "dec_1"),
      ).toBe(true);

      // Conversational Edit preview -> Confirm & Apply
      walkDom(viewHost)
        .find((n) => n.dataset["memoryAction"] === "conversational_edit")!
        .click();
      const convInput = walkDom(viewHost).find(
        (n) => n.dataset["focusKey"] === "me:modal:conv-instruction",
      )!;
      convInput.value = "Confirm this decision";
      convInput.dispatch("input");
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:modal:conv-preview")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(
        walkDom(viewHost).some((n) => n.dataset["conversationalPreview"] === "true"),
      ).toBe(true);
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:modal:conv-apply")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(
        mutateCalls.some(
          (c) => c["action"] === "conversational_edit" && c["confirmed"] === true,
        ),
      ).toBe(true);

      // Undo Last Change button
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:undo-last")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(mutateCalls.some((c) => c["action"] === "undo_revision")).toBe(true);

      // Filters propagate to browse()
      const supCheckbox = walkDom(viewHost).find(
        (n) => n.dataset["focusKey"] === "me:filter-superseded",
      )! as MockDomElement & { checked?: boolean };
      supCheckbox.checked = true;
      supCheckbox.dispatch("change");
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:filter-apply")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(
        browseCalls.some(
          (c) =>
            (c["filters"] as Record<string, unknown> | undefined)?.["includeSuperseded"] === true,
        ),
      ).toBe(true);

      // Source Navigation: View Source -> Jump to Source
      walkDom(viewHost)
        .find((n) => n.dataset["memoryAction"] === "view_provenance")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      walkDom(viewHost)
        .find((n) => n.dataset["memoryAction"] === "jump_to_source")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(controller.getSelectedScope()).toBe("evidence");
      expect(
        walkDom(viewHost).some((n) =>
          getTextRecursive(n).includes("Let's use SQLite Vault v4 for local decisions."),
        ),
      ).toBe(true);
    } finally {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["HTMLElement"] = prevHtmlElement;
    }
  });

  it("supports pagination controls (Next / Previous) and resets offset on filter apply and scope tab switch", async () => {
    const viewHost = new MockDomElement("DIV");
    viewHost.id = "view-host";
    const byId = new Map<string, MockDomElement>([["view-host", viewHost]]);

    const readOnlyAuthority: MemoryExplorerWriteAuthority = {
      isReadOnly: true,
      reasonCode: "unleased",
      reasonLabel: "Unleased / Offline — Read-Only",
      boundUserId: null,
      leaseMode: "unleased",
      vaultLocked: false,
      signedOutLocked: false,
      deviceSwitchReadOnly: false,
      holderDeviceLabel: null,
    };

    const browseCalls: Array<{ scope: string; limit?: number; offset?: number }> = [];
    const bridge = {
      memoryExplorer: {
        getAuthority: async () => ({ ok: true as const, data: readOnlyAuthority }),
        browse: async (input: { scope: string; limit?: number; offset?: number }) => {
          browseCalls.push(input);
          const offset = input.offset ?? 0;
          const limit = input.limit ?? 50;
          return {
            ok: true as const,
            data: {
              scope: input.scope as "timeline" | "facts",
              authority: readOnlyAuthority,
              episodes: [],
              summaries: [],
              people: [],
              places: [],
              facts: [],
              preferences: [],
              routines: [],
              evidence: [],
              pagination: {
                limit,
                offset,
                totalCount: 120,
                hasMore: offset + limit < 120,
                summariesTotalCount: 0,
                episodesTotalCount: 120,
              },
            },
          };
        },
        search: async () => ({
          ok: true as const,
          data: {
            query: "",
            scope: "all" as const,
            searchMode: "offline_fts5" as const,
            authority: readOnlyAuthority,
            hits: [],
            excludedTombstoneCount: 0,
          },
        }),
        getProvenance: async () => ({
          ok: true as const,
          data: {
            targetKind: "episode" as const,
            targetId: "ep_1",
            authority: readOnlyAuthority,
            evidence: [],
          },
        }),
        mutate: async () => ({
          ok: true as const,
          data: { ok: true, action: "edit", targetKind: "episode", targetId: "ep_1", authority: readOnlyAuthority },
        }),
      },
    } as unknown as MessagingConnectorBridge;

    const g = globalThis as unknown as Record<string, unknown>;
    const prevWindow = g["window"];
    const prevDocument = g["document"];
    const prevHtmlElement = g["HTMLElement"];
    g["HTMLElement"] = MockDomElement;
    g["window"] = {};
    g["document"] = {
      createElement: (tag: string) => new MockDomElement(tag),
      createDocumentFragment: () => new MockDomElement("FRAGMENT"),
      getElementById: (id: string) => byId.get(id) ?? null,
    };

    let controller!: {
      open: () => Promise<void>;
      render: (state: AppUiState) => MockDomElement;
      getSelectedScope: () => string;
    };
    const requestRender = () => {
      viewHost.children = [];
      viewHost.appendChild(
        controller.render({
          vaultLifecycle: {
            boundUserId: null,
            leaseMode: "unleased",
            vaultLocked: false,
            signedOutLocked: false,
            pendingCollision: null,
            deviceSwitch: { readOnlyMode: false },
          },
        } as unknown as AppUiState),
      );
    };

    try {
      const explorerViewPath = new URL("../../ui/memory-explorer-view.ts", import.meta.url).href;
      const { createMemoryExplorerViewController } = (await import(explorerViewPath)) as {
        createMemoryExplorerViewController: (opts: {
          bridge: MessagingConnectorBridge;
          requestRender: () => void;
        }) => typeof controller;
      };
      controller = createMemoryExplorerViewController({ bridge, requestRender });
      await controller.open();

      expect(browseCalls[0]).toMatchObject({ scope: "timeline", limit: 50, offset: 0 });
      const prevBtn = walkDom(viewHost).find((n) => n.dataset["focusKey"] === "me:page-prev")!;
      const nextBtn = walkDom(viewHost).find((n) => n.dataset["focusKey"] === "me:page-next")!;
      expect(prevBtn.disabled).toBe(true);
      expect(nextBtn.disabled).toBe(false);
      expect(
        walkDom(viewHost).some((n) => getTextRecursive(n).includes("Showing 1–50 of 120 · Page 1 of 3")),
      ).toBe(true);

      // Click Next -> offset 50
      nextBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(browseCalls[1]).toMatchObject({ scope: "timeline", limit: 50, offset: 50 });
      expect(
        walkDom(viewHost).some((n) => getTextRecursive(n).includes("Showing 51–100 of 120 · Page 2 of 3")),
      ).toBe(true);

      // Click Apply Filters -> resets offset to 0
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:filter-apply")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(browseCalls[2]).toMatchObject({ scope: "timeline", limit: 50, offset: 0 });

      // Advance to page 2 again, then switch tab -> resets offset to 0
      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:page-next")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(browseCalls[3]).toMatchObject({ scope: "timeline", limit: 50, offset: 50 });

      walkDom(viewHost)
        .find((n) => n.dataset["focusKey"] === "me:tab:facts")!
        .click();
      await new Promise((r) => setTimeout(r, 20));
      expect(browseCalls[4]).toMatchObject({ scope: "facts", limit: 50, offset: 0 });
    } finally {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["HTMLElement"] = prevHtmlElement;
    }
  });
});
