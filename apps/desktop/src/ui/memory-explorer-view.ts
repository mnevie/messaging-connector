import type {
  AppUiState,
  MemoryExplorerActionResult,
  MemoryExplorerBrowseFilters,
  MemoryExplorerBrowseResult,
  MemoryExplorerConversationalPreview,
  MemoryExplorerDecisionTraceView,
  MemoryExplorerEditPatch,
  MemoryExplorerEditableTargetKind,
  MemoryExplorerEvidenceView,
  MemoryExplorerKnowledgeEntryView,
  MemoryExplorerLinkMemoryKind,
  MemoryExplorerLinkRole,
  MemoryExplorerMutateInput,
  MemoryExplorerMutateResult,
  MemoryExplorerOrganizerItemType,
  MemoryExplorerOrganizerLinkView,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
  MemoryExplorerRevisionView,
  MemoryExplorerScope,
  MemoryExplorerSearchResult,
  MemoryExplorerWriteAuthority,
  MessagingConnectorBridge,
} from "./ipc-types.js";

const EXPLORER_SCOPES: ReadonlyArray<{ id: MemoryExplorerScope; label: string }> = [
  { id: "timeline", label: "Timeline" },
  { id: "decisions", label: "Decisions & Trace" },
  { id: "goals", label: "Goals & Commitments" },
  { id: "links", label: "Organizer Links" },
  { id: "people", label: "People" },
  { id: "places", label: "Places" },
  { id: "facts", label: "Facts" },
  { id: "preferences", label: "Preferences" },
  { id: "routines", label: "Routines" },
  { id: "evidence", label: "Source Evidence" },
];

const KIND_FILTER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "all", label: "All Kinds" },
  { value: "decision", label: "Decisions" },
  { value: "rationale", label: "Rationale" },
  { value: "alternative", label: "Alternatives" },
  { value: "outcome", label: "Outcomes" },
  { value: "goal", label: "Goals" },
  { value: "constraint", label: "Constraints" },
  { value: "commitment", label: "Commitments" },
  { value: "open_question", label: "Open Questions" },
  { value: "fact", label: "Facts" },
  { value: "preference", label: "Preferences" },
  { value: "routine", label: "Routines" },
  { value: "episode", label: "Episodes" },
  { value: "summary", label: "Summaries" },
];

const PAGE_SIZE = 50;

const ORGANIZER_ITEM_TYPES: ReadonlyArray<MemoryExplorerOrganizerItemType> = [
  "task",
  "subtask",
  "event",
  "list",
  "list_item",
  "reminder",
];

const LINK_ROLES: ReadonlyArray<MemoryExplorerLinkRole> = [
  "research",
  "origin",
  "decision_context",
  "constraint",
  "outcome",
];

type PendingMutationModal =
  | {
      kind: "edit";
      targetKind: MemoryExplorerEditableTargetKind;
      targetId: string;
      label: string;
      patch: MemoryExplorerEditPatch;
    }
  | {
      kind: "confirm";
      action: "mark_incorrect" | "mark_no_longer_true" | "forget";
      targetKind: MemoryExplorerEditableTargetKind | "relationship";
      targetId: string;
      label: string;
      claimText: string;
    }
  | {
      kind: "confirm_delete_source";
      evidenceId: string;
      label: string;
    }
  | {
      kind: "merge";
      targetKind: MemoryExplorerEditableTargetKind;
      primaryId: string;
      primaryLabel: string;
      secondaryId: string;
      candidates: Array<{ id: string; label: string }>;
    }
  | {
      kind: "link_organizer";
      memoryKind: MemoryExplorerLinkMemoryKind;
      memoryId: string;
      memoryLabel: string;
      organizerItemType: MemoryExplorerOrganizerItemType;
      organizerItemId: string;
      organizerItemTitle: string;
      linkRole: MemoryExplorerLinkRole;
    }
  | {
      kind: "retarget_link";
      linkId: string;
      memoryLabel: string;
      organizerItemType: MemoryExplorerOrganizerItemType;
      organizerItemId: string;
      organizerItemTitle: string;
      linkRole: MemoryExplorerLinkRole;
    }
  | {
      kind: "conversational_edit";
      targetKind: MemoryExplorerEditableTargetKind;
      targetId: string;
      label: string;
      instruction: string;
      preview: MemoryExplorerConversationalPreview | null;
    };

export interface MemoryExplorerViewController {
  open(): Promise<void>;
  refresh(): Promise<void>;
  render(state: AppUiState): DocumentFragment;
  getSelectedScope(): MemoryExplorerScope;
}

export function createMemoryExplorerViewController(options: {
  bridge: MessagingConnectorBridge;
  requestRender: () => void;
}): MemoryExplorerViewController {
  let activeScope: MemoryExplorerScope = "timeline";
  let browseResult: MemoryExplorerBrowseResult | null = null;
  let searchQueryDraft = "";
  let searchScopeDraft: MemoryExplorerScope | "all" = "all";
  let searchResult: MemoryExplorerSearchResult | null = null;
  let provenanceResult: MemoryExplorerProvenanceResult | null = null;
  let decisionTraceResult: MemoryExplorerDecisionTraceView | null = null;
  let authoritySnapshot: MemoryExplorerWriteAuthority | null = null;
  let highlightedEvidenceId: string | null = null;
  let revisionDrawerOpen = false;
  let loading = false;
  let mutating = false;
  let pageOffset = 0;
  let feedback: { tone: "ok" | "error"; message: string } | null = null;
  let pendingModal: PendingMutationModal | null = null;

  let filterKindDraft = "all";
  let filterConfirmDraft: "all" | "confirmed" | "unconfirmed" = "all";
  let filterFromDraft = "";
  let filterUntilDraft = "";
  let filterIncludeSuperseded = false;
  let filterOrganizerItemIdDraft = "";

  function buildActiveFilters(): MemoryExplorerBrowseFilters | undefined {
    const out: MemoryExplorerBrowseFilters = {};
    if (filterKindDraft !== "all") {
      out.kind = filterKindDraft as MemoryExplorerBrowseFilters["kind"];
    }
    if (filterConfirmDraft !== "all") {
      out.confirmationStatus = filterConfirmDraft;
    }
    if (filterFromDraft.trim()) {
      out.effectiveFrom = filterFromDraft.trim();
    }
    if (filterUntilDraft.trim()) {
      out.effectiveUntil = filterUntilDraft.trim();
    }
    if (filterIncludeSuperseded) {
      out.includeSuperseded = true;
    }
    if (filterOrganizerItemIdDraft.trim()) {
      out.organizerItemId = filterOrganizerItemIdDraft.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  function deriveFallbackAuthority(state: AppUiState): MemoryExplorerWriteAuthority {
    const lifecycle = state.vaultLifecycle;
    const brain = state.brainStatus;
    const boundUserId = lifecycle?.boundUserId ?? null;
    const leaseMode = lifecycle?.leaseMode ?? "unleased";
    const vaultLocked = lifecycle?.vaultLocked ?? false;
    const signedOutLocked = lifecycle?.signedOutLocked ?? false;
    const deviceSwitchReadOnly = lifecycle?.deviceSwitch?.readOnlyMode ?? false;
    const hasCollision = Boolean(lifecycle?.pendingCollision);
    const isReadOnly =
      boundUserId === null ||
      leaseMode !== "active_self" ||
      vaultLocked ||
      signedOutLocked ||
      deviceSwitchReadOnly ||
      hasCollision;

    let reasonCode: MemoryExplorerWriteAuthority["reasonCode"] = "writable";
    let reasonLabel = "Active writer lease — edits enabled";
    if (vaultLocked) {
      reasonCode = "vault_locked";
      reasonLabel = "Vault Locked — Read-Only";
    } else if (signedOutLocked) {
      reasonCode = "signed_out_locked";
      reasonLabel = "Signed Out & Locked — Read-Only";
    } else if (hasCollision) {
      reasonCode = "pending_collision";
      reasonLabel = "Vault Account Collision Pending — Read-Only";
    } else if (boundUserId === null) {
      reasonCode = "accountless_local";
      reasonLabel = "Accountless local Vault — Read-Only";
    } else if (deviceSwitchReadOnly || leaseMode === "superseded_other") {
      reasonCode = deviceSwitchReadOnly ? "device_switch_read_only" : "superseded_other";
      reasonLabel = "Another device holds the writer lease — Read-Only";
    } else if (leaseMode !== "active_self") {
      reasonCode = "unleased";
      reasonLabel = "Unleased / Offline — Read-Only";
    }

    return {
      isReadOnly,
      reasonCode,
      reasonLabel,
      boundUserId,
      leaseMode,
      vaultLocked,
      signedOutLocked,
      deviceSwitchReadOnly,
      holderDeviceLabel:
        lifecycle?.deviceSwitch?.currentHolderDeviceLabel ??
        brain?.holderDeviceLabel ??
        null,
    };
  }

  function resolveAuthority(state: AppUiState): MemoryExplorerWriteAuthority {
    return (
      browseResult?.authority ??
      searchResult?.authority ??
      authoritySnapshot ??
      deriveFallbackAuthority(state)
    );
  }

  async function loadBrowse(scope: MemoryExplorerScope, retriedClamp = false): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) {
      feedback = {
        tone: "error",
        message: "Memory Explorer bridge is unavailable in this environment.",
      };
      options.requestRender();
      return;
    }
    loading = true;
    options.requestRender();
    try {
      const filters = buildActiveFilters();
      const res = await api.browse({
        scope,
        limit: PAGE_SIZE,
        offset: pageOffset,
        ...(filters ? { filters } : {}),
      });
      if (res.ok && res.data) {
        const pg = res.data.pagination;
        if (!retriedClamp && pg && pg.totalCount > 0 && pageOffset >= pg.totalCount) {
          pageOffset = Math.max(0, Math.floor((pg.totalCount - 1) / PAGE_SIZE) * PAGE_SIZE);
          loading = false;
          await loadBrowse(scope, true);
          return;
        }
        browseResult = res.data;
        authoritySnapshot = res.data.authority;
        if (feedback?.tone === "error") {
          feedback = null;
        }
      } else {
        feedback = {
          tone: "error",
          message: res.errorMessage ?? res.errorCode ?? "Failed to load memories.",
        };
      }
    } catch (err) {
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      loading = false;
      options.requestRender();
    }
  }

  async function runSearch(): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) return;
    const trimmed = searchQueryDraft.trim();
    if (!trimmed) {
      searchResult = null;
      options.requestRender();
      return;
    }
    loading = true;
    options.requestRender();
    try {
      const filters = buildActiveFilters();
      const res = await api.search({
        query: trimmed,
        scope: searchScopeDraft,
        limit: 30,
        ...(filters ? { filters } : {}),
      });
      if (res.ok && res.data) {
        searchResult = res.data;
        authoritySnapshot = res.data.authority;
        if (feedback?.tone === "error") {
          feedback = null;
        }
      } else {
        feedback = {
          tone: "error",
          message: res.errorMessage ?? res.errorCode ?? "Search failed.",
        };
      }
    } catch (err) {
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      loading = false;
      options.requestRender();
    }
  }

  async function openProvenance(input: MemoryExplorerProvenanceInput): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) return;
    try {
      const res = await api.getProvenance(input);
      if (res.ok && res.data) {
        provenanceResult = res.data;
        authoritySnapshot = res.data.authority;
      } else {
        feedback = {
          tone: "error",
          message: res.errorMessage ?? res.errorCode ?? "Failed to load source provenance.",
        };
      }
    } catch (err) {
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      options.requestRender();
    }
  }

  async function openDecisionTrace(decisionId: string): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) return;
    try {
      let trace: MemoryExplorerDecisionTraceView | null = null;
      if (api.getDecisionTrace) {
        const res = await api.getDecisionTrace(decisionId);
        if (res.ok && res.data) trace = res.data;
        else {
          feedback = {
            tone: "error",
            message: res.errorMessage ?? res.errorCode ?? "Failed to load decision trace.",
          };
        }
      } else {
        const res = await api.mutate({ action: "get_decision_trace", decisionId });
        if (res.ok && res.data?.decisionTrace) {
          trace = res.data.decisionTrace;
          authoritySnapshot = res.data.authority;
        } else if (!res.ok) {
          feedback = {
            tone: "error",
            message: res.errorMessage ?? res.errorCode ?? "Failed to load decision trace.",
          };
        }
      }
      if (trace) {
        decisionTraceResult = trace;
      }
    } catch (err) {
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      options.requestRender();
    }
  }

  async function jumpToSourceEvidence(evidenceId: string): Promise<void> {
    highlightedEvidenceId = evidenceId;
    activeScope = "evidence";
    pageOffset = 0;
    pendingModal = null;
    await loadBrowse("evidence");
  }

  async function previewConversationalEdit(
    modal: Extract<PendingMutationModal, { kind: "conversational_edit" }>,
  ): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api || !modal.instruction.trim()) return;
    mutating = true;
    options.requestRender();
    try {
      const res = await api.mutate({
        action: "conversational_edit",
        targetKind: modal.targetKind,
        targetId: modal.targetId,
        instruction: modal.instruction.trim(),
        confirmed: false,
      });
      if (res.ok && res.data?.conversationalPreview) {
        if (pendingModal?.kind === "conversational_edit") {
          pendingModal.preview = res.data.conversationalPreview;
        }
      } else {
        feedback = {
          tone: "error",
          message:
            res.errorCode === "read_only_vault" || res.errorCode === "writer_lease_required"
              ? `Blocked (${res.errorCode}): ${res.errorMessage ?? "Vault is read-only."}`
              : (res.errorMessage ?? res.errorCode ?? "Failed to preview conversational edit."),
        };
      }
    } catch (err) {
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      mutating = false;
      options.requestRender();
    }
  }

  function describeMutationSuccess(input: MemoryExplorerMutateInput, data?: MemoryExplorerMutateResult): string {
    switch (input.action) {
      case "edit":
        return "Memory updated, revision recorded, and search re-indexed.";
      case "confirm":
        return "Memory confirmation status updated.";
      case "merge":
        return `Merged ${data?.mergedSecondaryId ?? input.secondaryId} into ${data?.mergedPrimaryId ?? input.primaryId}.`;
      case "link_organizer_item":
        return "Organizer item linked privately in local Vault.";
      case "unlink_organizer_item":
        return "Organizer link removed (Vault memory preserved).";
      case "retarget_organizer_link":
        return "Organizer link retargeted.";
      case "conversational_edit":
        return "Conversational edit applied and revision recorded.";
      case "undo_revision":
        return `Revision ${data?.undoneRevisionId ?? ""} undone and search re-indexed.`;
      case "delete_source":
        return "Source evidence deleted and derived memories reassessed.";
      default:
        return "Memory suppressed with persistent tombstone.";
    }
  }

  async function executeMutation(input: MemoryExplorerMutateInput): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) return;
    mutating = true;
    options.requestRender();
    try {
      const res: MemoryExplorerActionResult<MemoryExplorerMutateResult> = await api.mutate(input);
      if (res.ok) {
        pendingModal = null;
        if (input.action === "delete_source") {
          provenanceResult = null;
        }
        feedback = {
          tone: "ok",
          message: describeMutationSuccess(input, res.data),
        };
        await loadBrowse(activeScope);
        if (searchQueryDraft.trim()) {
          await runSearch();
        }
      } else {
        pendingModal = null;
        feedback = {
          tone: "error",
          message:
            res.errorCode === "read_only_vault" || res.errorCode === "writer_lease_required"
              ? `Blocked (${res.errorCode}): ${res.errorMessage ?? "Vault is read-only."}`
              : (res.errorMessage ?? res.errorCode ?? "Mutation failed."),
        };
      }
    } catch (err) {
      pendingModal = null;
      feedback = {
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      mutating = false;
      options.requestRender();
    }
  }

  function createButton(
    label: string,
    opts: {
      variant?: "default" | "primary" | "danger";
      disabled?: boolean;
      focusKey?: string;
      ariaLabel?: string;
      dataset?: Record<string, string>;
      onClick: () => void;
    },
  ): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    if (opts.variant === "primary") btn.classList.add("primary");
    if (opts.variant === "danger") btn.classList.add("danger");
    btn.textContent = label;
    btn.disabled = Boolean(opts.disabled);
    if (opts.disabled) {
      btn.setAttribute("aria-disabled", "true");
    }
    if (opts.ariaLabel) {
      btn.setAttribute("aria-label", opts.ariaLabel);
    }
    if (opts.focusKey) {
      btn.dataset["focusKey"] = opts.focusKey;
    }
    if (opts.dataset) {
      for (const [k, v] of Object.entries(opts.dataset)) {
        btn.dataset[k] = v;
      }
    }
    btn.addEventListener("click", opts.onClick);
    return btn;
  }

  function renderOrganizerLinksRow(
    links: ReadonlyArray<MemoryExplorerOrganizerLinkView> | undefined,
    memoryLabel: string,
    isReadOnly: boolean,
  ): HTMLElement | null {
    if (!links || links.length === 0) return null;
    const wrap = document.createElement("div");
    wrap.className = "scope-pill-row";
    wrap.dataset["memoryOrganizerLinks"] = "true";

    for (const link of links) {
      const pill = document.createElement("span");
      pill.className = "me-link-pill";
      pill.dataset["linkId"] = link.linkId;
      const textSpan = document.createElement("span");
      textSpan.textContent = `${link.organizerItemType}:${link.organizerItemTitle ?? link.organizerItemId} (${link.linkRole})`;
      pill.appendChild(textSpan);

      const retargetBtn = createButton("Retarget", {
        disabled: isReadOnly || mutating,
        ariaLabel: `Retarget link ${link.organizerItemId}`,
        focusKey: `me:retarget-link:${link.linkId}`,
        dataset: { memoryAction: "retarget_organizer_link", linkId: link.linkId },
        onClick: () => {
          if (isReadOnly) return;
          pendingModal = {
            kind: "retarget_link",
            linkId: link.linkId,
            memoryLabel,
            organizerItemType: link.organizerItemType,
            organizerItemId: link.organizerItemId,
            organizerItemTitle: link.organizerItemTitle ?? "",
            linkRole: link.linkRole,
          };
          options.requestRender();
        },
      });
      const unlinkBtn = createButton("Unlink", {
        disabled: isReadOnly || mutating,
        ariaLabel: `Unlink ${link.organizerItemId}`,
        focusKey: `me:unlink:${link.linkId}`,
        dataset: { memoryAction: "unlink_organizer_item", linkId: link.linkId },
        onClick: () => {
          if (isReadOnly) return;
          void executeMutation({
            action: "unlink_organizer_item",
            linkId: link.linkId,
            targetId: link.linkId,
          });
        },
      });
      pill.append(retargetBtn, unlinkBtn);
      wrap.appendChild(pill);
    }
    return wrap;
  }

  function renderEvidenceCard(
    ev: MemoryExplorerEvidenceView,
    isReadOnly: boolean,
    opts: { showDelete?: boolean; showJump?: boolean } = {},
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = "step-item";
    card.dataset["evidenceId"] = ev.evidenceId;
    if (highlightedEvidenceId === ev.evidenceId) {
      card.style.borderColor = "#1d4ed8";
      card.style.boxShadow = "0 0 0 2px rgba(29, 78, 216, 0.2)";
    }

    const head = document.createElement("div");
    head.className = "step-head";

    const title = document.createElement("div");
    title.className = "step-title";
    title.textContent =
      ev.subject ??
      (ev.isAiCapture ? `AI Capture (${ev.aiCaptureMeta?.clientName ?? "MCP"})` : `${ev.connectorId} · ${ev.channelId}`);

    const metaBadge = document.createElement("span");
    metaBadge.className = "badge";
    metaBadge.setAttribute("data-status", "warn");
    metaBadge.textContent = "Untrusted External Evidence";

    head.append(title, metaBadge);
    card.appendChild(head);

    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = `${ev.occurredAt} · ${ev.connectorId} · ${ev.senderLabel ?? ev.sourceAccountId} · id: ${ev.evidenceId}`;
    card.appendChild(sub);

    const body = document.createElement("div");
    body.style.marginTop = "6px";
    body.textContent = ev.text || "(no text content)";
    card.appendChild(body);

    if (ev.attachments.length > 0) {
      const attWrap = document.createElement("div");
      attWrap.className = "scope-pill-row";
      for (const att of ev.attachments) {
        const pill = document.createElement("span");
        pill.className = "scope-pill";
        pill.textContent = `${att.fileName ?? att.attachmentId} (${att.mimeType ?? "binary"}, ${att.byteSize} B)`;
        attWrap.appendChild(pill);
      }
      card.appendChild(attWrap);
    }

    const linksRow = renderOrganizerLinksRow(ev.organizerLinks, ev.subject ?? ev.evidenceId, isReadOnly);
    if (linksRow) {
      card.appendChild(linksRow);
    }

    if (opts.showDelete || opts.showJump) {
      const actions = document.createElement("div");
      actions.className = "row";
      actions.style.marginTop = "8px";
      if (opts.showJump) {
        actions.appendChild(
          createButton("Jump to Source", {
            focusKey: `me:jump-source:${ev.evidenceId}`,
            dataset: { memoryAction: "jump_to_source", targetId: ev.evidenceId },
            onClick: () => {
              void jumpToSourceEvidence(ev.evidenceId);
            },
          }),
        );
      }
      if (opts.showDelete) {
        actions.appendChild(
          createButton("Delete Source Information", {
            variant: "danger",
            disabled: isReadOnly || mutating,
            focusKey: `me:delete-source:${ev.evidenceId}`,
            dataset: {
              memoryAction: "delete_source",
              targetId: ev.evidenceId,
            },
            onClick: () => {
              if (isReadOnly) return;
              pendingModal = {
                kind: "confirm_delete_source",
                evidenceId: ev.evidenceId,
                label: ev.subject ?? ev.evidenceId,
              };
              options.requestRender();
            },
          }),
        );
      }
      card.appendChild(actions);
    }

    if (
      !isReadOnly &&
      pendingModal?.kind === "confirm_delete_source" &&
      pendingModal.evidenceId === ev.evidenceId
    ) {
      const confirmEl = renderModalBox(pendingModal);
      confirmEl.style.marginTop = "8px";
      card.appendChild(confirmEl);
    }

    return card;
  }

  function renderMutationRow(params: {
    isReadOnly: boolean;
    targetKind: MemoryExplorerEditableTargetKind | "relationship";
    targetId: string;
    label: string;
    claimText: string;
    evidenceIds: readonly string[];
    editPatch?: MemoryExplorerEditPatch;
    mergeCandidates?: Array<{ id: string; label: string }>;
    canConfirm?: boolean;
    decisionTraceId?: string | null;
    linkMemoryKind?: MemoryExplorerLinkMemoryKind;
  }): HTMLElement {
    const row = document.createElement("div");
    row.className = "row";
    row.style.marginTop = "8px";

    if (params.evidenceIds.length > 0) {
      row.appendChild(
        createButton(`View Source (${params.evidenceIds.length})`, {
          focusKey: `me:prov:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: "view_provenance",
            targetId: params.targetId,
          },
          onClick: () => {
            void openProvenance({
              targetKind: params.targetKind,
              targetId: params.targetId,
              evidenceIds: [...params.evidenceIds],
            });
          },
        }),
      );
    }

    if (params.decisionTraceId) {
      const traceId = params.decisionTraceId;
      row.appendChild(
        createButton("Decision Trace", {
          focusKey: `me:trace:${params.targetId}`,
          dataset: {
            memoryAction: "decision_trace",
            targetId: traceId,
          },
          onClick: () => {
            void openDecisionTrace(traceId);
          },
        }),
      );
    }

    if (params.canConfirm && params.targetKind !== "relationship") {
      const kKind = params.targetKind as Exclude<
        MemoryExplorerEditableTargetKind,
        "fact" | "preference" | "routine" | "episode"
      >;
      row.appendChild(
        createButton("Confirm", {
          disabled: params.isReadOnly || mutating,
          focusKey: `me:confirm:${params.targetId}`,
          dataset: {
            memoryAction: "confirm",
            targetKind: params.targetKind,
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            void executeMutation({
              action: "confirm",
              targetKind: kKind,
              targetId: params.targetId,
              confirmed: true,
            });
          },
        }),
      );
    }

    if (params.editPatch && params.targetKind !== "relationship") {
      const editableKind = params.targetKind;
      const patch = params.editPatch;
      row.appendChild(
        createButton("Edit", {
          disabled: params.isReadOnly || mutating,
          focusKey: `me:edit:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: "edit",
            targetKind: params.targetKind,
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            pendingModal = {
              kind: "edit",
              targetKind: editableKind,
              targetId: params.targetId,
              label: params.label,
              patch: { ...patch },
            };
            options.requestRender();
          },
        }),
      );

      row.appendChild(
        createButton("Conversational Edit", {
          disabled: params.isReadOnly || mutating,
          focusKey: `me:conv-edit:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: "conversational_edit",
            targetKind: params.targetKind,
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            pendingModal = {
              kind: "conversational_edit",
              targetKind: editableKind,
              targetId: params.targetId,
              label: params.label,
              instruction: "",
              preview: null,
            };
            options.requestRender();
          },
        }),
      );
    }

    if (
      params.mergeCandidates &&
      params.mergeCandidates.length > 0 &&
      params.targetKind !== "relationship"
    ) {
      const editableKind = params.targetKind;
      const candidates = params.mergeCandidates;
      row.appendChild(
        createButton("Merge Duplicate", {
          disabled: params.isReadOnly || mutating,
          focusKey: `me:merge:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: "merge",
            targetKind: params.targetKind,
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            pendingModal = {
              kind: "merge",
              targetKind: editableKind,
              primaryId: params.targetId,
              primaryLabel: params.label,
              secondaryId: candidates[0]!.id,
              candidates,
            };
            options.requestRender();
          },
        }),
      );
    }

    if (params.linkMemoryKind) {
      const mKind = params.linkMemoryKind;
      row.appendChild(
        createButton("Link Organizer Item", {
          disabled: params.isReadOnly || mutating,
          focusKey: `me:link:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: "link_organizer_item",
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            pendingModal = {
              kind: "link_organizer",
              memoryKind: mKind,
              memoryId: params.targetId,
              memoryLabel: params.label,
              organizerItemType: "task",
              organizerItemId: "",
              organizerItemTitle: "",
              linkRole: "research",
            };
            options.requestRender();
          },
        }),
      );
    }

    const suppressActions: Array<{
      action: "mark_incorrect" | "mark_no_longer_true" | "forget";
      label: string;
      variant?: "danger";
    }> = [
      { action: "mark_incorrect", label: "Incorrect" },
      { action: "mark_no_longer_true", label: "No longer true" },
      { action: "forget", label: "Forget", variant: "danger" },
    ];

    for (const item of suppressActions) {
      row.appendChild(
        createButton(item.label, {
          variant: item.variant,
          disabled: params.isReadOnly || mutating,
          focusKey: `me:${item.action}:${params.targetKind}:${params.targetId}`,
          dataset: {
            memoryAction: item.action,
            targetKind: params.targetKind,
            targetId: params.targetId,
          },
          onClick: () => {
            if (params.isReadOnly) return;
            pendingModal = {
              kind: "confirm",
              action: item.action,
              targetKind: params.targetKind,
              targetId: params.targetId,
              label: params.label,
              claimText: params.claimText,
            };
            options.requestRender();
          },
        }),
      );
    }

    if (
      !params.isReadOnly &&
      pendingModal?.kind === "confirm" &&
      pendingModal.targetKind === params.targetKind &&
      pendingModal.targetId === params.targetId
    ) {
      const wrap = document.createElement("div");
      const confirmEl = renderModalBox(pendingModal);
      confirmEl.style.marginTop = "8px";
      wrap.append(row, confirmEl);
      return wrap;
    }

    return row;
  }

  function renderModalSection(isReadOnly: boolean): HTMLElement | null {
    if (
      !pendingModal ||
      isReadOnly ||
      pendingModal.kind === "confirm" ||
      pendingModal.kind === "confirm_delete_source"
    ) {
      return null;
    }
    return renderModalBox(pendingModal);
  }

  function renderModalBox(modal: PendingMutationModal): HTMLElement {
    const container = document.createElement("div");
    container.className = "banner info";
    container.setAttribute("role", "alertdialog");
    container.setAttribute("aria-labelledby", "me-modal-title");
    container.dataset["memoryExplorerModal"] = modal.kind;
    container.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        pendingModal = null;
        options.requestRender();
      }
    });

    const title = document.createElement("div");
    title.id = "me-modal-title";
    title.className = "banner-title";

    const body = document.createElement("div");
    body.className = "banner-body";

    const actions = document.createElement("div");
    actions.className = "banner-actions";

    const addInputField = (
      form: HTMLElement,
      fieldId: string,
      fieldLabel: string,
      initialValue: string,
      onChange: (val: string) => void,
      focusSuffix: string,
      inputType = "text",
      placeholder = "",
    ) => {
      const wrap = document.createElement("div");
      wrap.className = "ui-form-field";
      const lbl = document.createElement("label");
      lbl.htmlFor = fieldId;
      lbl.className = "ui-form-label";
      lbl.textContent = fieldLabel;
      const input = document.createElement("input");
      input.id = fieldId;
      input.type = inputType;
      input.value = initialValue;
      if (placeholder) input.placeholder = placeholder;
      input.dataset["focusKey"] = `me:modal:${focusSuffix}`;
      input.addEventListener("input", () => onChange(input.value));
      wrap.append(lbl, input);
      form.appendChild(wrap);
    };

    if (modal.kind === "edit") {
      title.textContent = `Edit ${modal.targetKind}: ${modal.label}`;
      const form = document.createElement("div");
      form.className = "ui-form";

      if (modal.targetKind === "fact") {
        addInputField(form, "me-edit-predicate", "Predicate", modal.patch.predicate ?? "", (v) => {
          modal.patch.predicate = v;
        }, "predicate");
        addInputField(form, "me-edit-obj", "Value", modal.patch.objectValue ?? "", (v) => {
          modal.patch.objectValue = v;
        }, "objectValue");
      } else if (modal.targetKind === "preference") {
        addInputField(form, "me-edit-cat", "Category", modal.patch.category ?? "", (v) => {
          modal.patch.category = v;
        }, "category");
        addInputField(form, "me-edit-key", "Key", modal.patch.key ?? "", (v) => {
          modal.patch.key = v;
        }, "key");
        addInputField(form, "me-edit-val", "Value", modal.patch.value ?? "", (v) => {
          modal.patch.value = v;
        }, "value");
      } else if (modal.targetKind === "routine") {
        addInputField(form, "me-edit-title", "Title", modal.patch.title ?? "", (v) => {
          modal.patch.title = v;
        }, "title");
        addInputField(form, "me-edit-cadence", "Cadence", modal.patch.cadence ?? "", (v) => {
          modal.patch.cadence = v;
        }, "cadence");
      } else if (modal.targetKind === "episode") {
        addInputField(form, "me-edit-title", "Title", modal.patch.title ?? "", (v) => {
          modal.patch.title = v;
        }, "title");
        addInputField(form, "me-edit-summary", "Summary", modal.patch.summary ?? "", (v) => {
          modal.patch.summary = v;
        }, "summary");
      } else {
        addInputField(form, "me-edit-title", "Title", modal.patch.title ?? "", (v) => {
          modal.patch.title = v;
        }, "title");
        addInputField(form, "me-edit-content", "Content", modal.patch.content ?? "", (v) => {
          modal.patch.content = v;
        }, "content");
        addInputField(
          form,
          "me-edit-effective-from",
          "Effective From (ISO-8601)",
          modal.patch.effectiveFrom ?? "",
          (v) => {
            modal.patch.effectiveFrom = v.trim() || null;
          },
          "effectiveFrom",
        );
        addInputField(
          form,
          "me-edit-effective-until",
          "Effective Until (ISO-8601)",
          modal.patch.effectiveUntil ?? "",
          (v) => {
            modal.patch.effectiveUntil = v.trim() || null;
          },
          "effectiveUntil",
        );
        const statusWrap = document.createElement("div");
        statusWrap.className = "ui-form-field";
        const statusLbl = document.createElement("label");
        statusLbl.htmlFor = "me-edit-status";
        statusLbl.className = "ui-form-label";
        statusLbl.textContent = "Status";
        const statusSel = document.createElement("select");
        statusSel.id = "me-edit-status";
        statusSel.dataset["focusKey"] = "me:modal:status";
        for (const st of ["active", "superseded", "resolved", "completed", "abandoned", "retracted"] as const) {
          const opt = document.createElement("option");
          opt.value = st;
          opt.textContent = st;
          opt.selected = (modal.patch.status ?? "active") === st;
          statusSel.appendChild(opt);
        }
        statusSel.addEventListener("change", () => {
          modal.patch.status = statusSel.value as MemoryExplorerEditPatch["status"];
        });
        statusWrap.append(statusLbl, statusSel);
        form.appendChild(statusWrap);
      }

      body.appendChild(form);
      actions.append(
        createButton("Save Changes", {
          variant: "primary",
          disabled: mutating,
          focusKey: "me:modal:save",
          onClick: () => {
            void executeMutation({
              action: "edit",
              targetKind: modal.targetKind,
              targetId: modal.targetId,
              patch: modal.patch,
            });
          },
        }),
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
      );
    } else if (modal.kind === "merge") {
      title.textContent = `Merge Duplicate into: ${modal.primaryLabel}`;
      const form = document.createElement("div");
      form.className = "ui-form";
      const note = document.createElement("div");
      note.className = "sub";
      note.textContent =
        "Combines source evidence provenance and Organizer links onto the primary entry, marks the duplicate as superseded, and records an undoable revision.";
      const selWrap = document.createElement("div");
      selWrap.className = "ui-form-field";
      const lbl = document.createElement("label");
      lbl.htmlFor = "me-merge-secondary";
      lbl.className = "ui-form-label";
      lbl.textContent = "Secondary Duplicate Entry";
      const sel = document.createElement("select");
      sel.id = "me-merge-secondary";
      sel.dataset["focusKey"] = "me:modal:merge-secondary";
      for (const c of modal.candidates) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = `${c.label} (${c.id})`;
        opt.selected = modal.secondaryId === c.id;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", () => {
        modal.secondaryId = sel.value;
      });
      selWrap.append(lbl, sel);
      form.append(note, selWrap);
      body.appendChild(form);
      actions.append(
        createButton("Confirm Merge", {
          variant: "primary",
          disabled: mutating,
          focusKey: "me:modal:confirm-merge",
          onClick: () => {
            void executeMutation({
              action: "merge",
              targetKind: modal.targetKind,
              primaryId: modal.primaryId,
              secondaryId: modal.secondaryId,
            });
          },
        }),
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
      );
    } else if (modal.kind === "link_organizer" || modal.kind === "retarget_link") {
      title.textContent =
        modal.kind === "link_organizer"
          ? `Link Organizer Item to: ${modal.memoryLabel}`
          : `Retarget Organizer Link for: ${modal.memoryLabel}`;
      const form = document.createElement("div");
      form.className = "ui-form";
      const privacyNote = document.createElement("div");
      privacyNote.className = "sub";
      privacyNote.textContent =
        "Local Vault link only — linking research to an Organizer item never publishes private memories to Cloud shared spaces, and completing/deleting the Organizer item preserves your Vault memory.";
      form.appendChild(privacyNote);

      const typeWrap = document.createElement("div");
      typeWrap.className = "ui-form-field";
      const typeLbl = document.createElement("label");
      typeLbl.htmlFor = "me-link-type";
      typeLbl.className = "ui-form-label";
      typeLbl.textContent = "Organizer Item Type";
      const typeSel = document.createElement("select");
      typeSel.id = "me-link-type";
      typeSel.dataset["focusKey"] = "me:modal:link-type";
      for (const t of ORGANIZER_ITEM_TYPES) {
        const opt = document.createElement("option");
        opt.value = t;
        opt.textContent = t;
        opt.selected = modal.organizerItemType === t;
        typeSel.appendChild(opt);
      }
      typeSel.addEventListener("change", () => {
        modal.organizerItemType = typeSel.value as MemoryExplorerOrganizerItemType;
      });
      typeWrap.append(typeLbl, typeSel);
      form.appendChild(typeWrap);

      addInputField(
        form,
        "me-link-item-id",
        "Organizer Item ID",
        modal.organizerItemId,
        (v) => {
          modal.organizerItemId = v;
        },
        "link-item-id",
        "text",
        "e.g. task_123",
      );
      addInputField(
        form,
        "me-link-item-title",
        "Organizer Item Title (optional display hint)",
        modal.organizerItemTitle,
        (v) => {
          modal.organizerItemTitle = v;
        },
        "link-item-title",
      );

      const roleWrap = document.createElement("div");
      roleWrap.className = "ui-form-field";
      const roleLbl = document.createElement("label");
      roleLbl.htmlFor = "me-link-role";
      roleLbl.className = "ui-form-label";
      roleLbl.textContent = "Link Role";
      const roleSel = document.createElement("select");
      roleSel.id = "me-link-role";
      roleSel.dataset["focusKey"] = "me:modal:link-role";
      for (const r of LINK_ROLES) {
        const opt = document.createElement("option");
        opt.value = r;
        opt.textContent = r;
        opt.selected = modal.linkRole === r;
        roleSel.appendChild(opt);
      }
      roleSel.addEventListener("change", () => {
        modal.linkRole = roleSel.value as MemoryExplorerLinkRole;
      });
      roleWrap.append(roleLbl, roleSel);
      form.appendChild(roleWrap);

      body.appendChild(form);
      actions.append(
        createButton(modal.kind === "link_organizer" ? "Create Private Link" : "Update Link", {
          variant: "primary",
          disabled: mutating,
          focusKey: "me:modal:save-link",
          onClick: () => {
            if (!modal.organizerItemId.trim()) return;
            if (modal.kind === "link_organizer") {
              void executeMutation({
                action: "link_organizer_item",
                memoryKind: modal.memoryKind,
                memoryId: modal.memoryId,
                organizerItemType: modal.organizerItemType,
                organizerItemId: modal.organizerItemId.trim(),
                organizerItemTitle: modal.organizerItemTitle.trim() || null,
                linkRole: modal.linkRole,
              });
            } else {
              void executeMutation({
                action: "retarget_organizer_link",
                linkId: modal.linkId,
                organizerItemType: modal.organizerItemType,
                organizerItemId: modal.organizerItemId.trim(),
                organizerItemTitle: modal.organizerItemTitle.trim() || null,
                linkRole: modal.linkRole,
              });
            }
          },
        }),
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
      );
    } else if (modal.kind === "conversational_edit") {
      title.textContent = `Conversational Edit: ${modal.label}`;
      const form = document.createElement("div");
      form.className = "ui-form";
      addInputField(
        form,
        "me-conv-instruction",
        "Describe the correction in natural language",
        modal.instruction,
        (v) => {
          if (modal.instruction !== v) {
            modal.instruction = v;
            modal.preview = null;
          }
        },
        "conv-instruction",
        "text",
        "e.g. Change effective date to next Monday and confirm",
      );
      if (modal.preview) {
        const diffBox = document.createElement("div");
        diffBox.className = "me-diff-box";
        diffBox.dataset["conversationalPreview"] = "true";
        const exp = document.createElement("div");
        exp.textContent = `Proposed (${modal.preview.operation}, ${(modal.preview.confidence * 100).toFixed(0)}%): ${modal.preview.explanation}`;
        const beforeEl = document.createElement("div");
        beforeEl.className = "sub";
        beforeEl.textContent = `Before: ${modal.preview.beforeSummary}`;
        const afterEl = document.createElement("div");
        afterEl.style.marginTop = "4px";
        afterEl.textContent = `After: ${modal.preview.afterSummary}`;
        diffBox.append(exp, beforeEl, afterEl);
        form.appendChild(diffBox);
      }
      body.appendChild(form);
      actions.append(
        createButton("Preview Change", {
          disabled: mutating,
          focusKey: "me:modal:conv-preview",
          onClick: () => {
            void previewConversationalEdit(modal);
          },
        }),
        ...(modal.preview
          ? [
              createButton("Confirm & Apply", {
                variant: "primary",
                disabled: mutating,
                focusKey: "me:modal:conv-apply",
                onClick: () => {
                  const preview = modal.preview!;
                  void executeMutation({
                    action: "conversational_edit",
                    targetKind: modal.targetKind,
                    targetId: modal.targetId,
                    instruction: modal.instruction,
                    confirmed: true,
                    proposedOperation: preview.operation,
                    proposedPatch: preview.proposedPatch,
                  });
                },
              }),
            ]
          : []),
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
      );
    } else if (modal.kind === "confirm") {
      const actionTitle =
        modal.action === "mark_incorrect"
          ? "Mark as Incorrect"
          : modal.action === "mark_no_longer_true"
            ? "Mark as No Longer True"
            : "Forget Memory";
      title.textContent = `${actionTitle}: ${modal.label}`;
      body.textContent =
        "This records an encrypted tombstone so the memory is removed from derived memory, summaries, and search while preserving your original source messages.";
      actions.append(
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
        createButton(`Confirm ${actionTitle}`, {
          variant: "danger",
          disabled: mutating,
          focusKey: "me:modal:confirm",
          onClick: () => {
            void executeMutation({
              action: modal.action,
              targetKind: modal.targetKind,
              targetId: modal.targetId,
              claimText: modal.claimText,
            });
          },
        }),
      );
    } else {
      title.textContent = `Delete Source Information: ${modal.label}`;
      body.textContent =
        "This permanently deletes the selected source message/attachment from your local Vault, cascades removal of derived claims backed solely by it, and writes a source_deleted tombstone to prevent re-ingestion.";
      actions.append(
        createButton("Cancel", {
          focusKey: "me:modal:cancel",
          onClick: () => {
            pendingModal = null;
            options.requestRender();
          },
        }),
        createButton("Delete Permanently", {
          variant: "danger",
          disabled: mutating,
          focusKey: "me:modal:confirm-delete",
          onClick: () => {
            void executeMutation({
              action: "delete_source",
              targetKind: "evidence",
              targetId: modal.evidenceId,
              evidenceId: modal.evidenceId,
            });
          },
        }),
      );
    }

    container.append(title, body, actions);
    return container;
  }

  function renderKnowledgeCard(
    entry: MemoryExplorerKnowledgeEntryView,
    allScopeEntries: ReadonlyArray<MemoryExplorerKnowledgeEntryView>,
    isReadOnly: boolean,
  ): HTMLElement {
    const item = document.createElement("div");
    item.className = entry.status === "superseded" ? "step-item me-superseded" : "step-item";
    item.dataset["knowledgeId"] = entry.id;
    item.dataset["knowledgeKind"] = entry.kind;

    const h = document.createElement("div");
    h.className = "step-head";

    const t = document.createElement("div");
    t.className = "step-title";
    t.textContent = `${entry.kind.replace(/_/g, " ").toUpperCase()} · ${entry.title}`;

    const badgeRow = document.createElement("div");
    badgeRow.className = "row";

    const statusBadge = document.createElement("span");
    statusBadge.className = "badge";
    statusBadge.setAttribute(
      "data-status",
      entry.status === "active" || entry.status === "completed" ? "ok" : "warn",
    );
    statusBadge.textContent = `${entry.status} (${Math.round(entry.confidence * 100)}%)`;

    const confirmBadge = document.createElement("span");
    confirmBadge.className = "badge";
    confirmBadge.setAttribute("data-status", entry.confirmedByUser ? "ok" : "paused");
    confirmBadge.textContent = entry.confirmedByUser ? "Confirmed" : "Unconfirmed";

    badgeRow.append(statusBadge, confirmBadge);
    h.append(t, badgeRow);
    item.appendChild(h);

    const metaParts: string[] = [`Subject: ${entry.subjectLabel}`];
    if (entry.authoredBy) metaParts.push(`Authored by: ${entry.authoredBy}`);
    if (entry.effectiveFrom || entry.effectiveUntil) {
      metaParts.push(
        `Effective: ${entry.effectiveFrom ?? "…"} → ${entry.effectiveUntil ?? "open"}`,
      );
    }
    if (entry.supersedesId) metaParts.push(`Supersedes: ${entry.supersedesId}`);
    if (entry.supersededById) metaParts.push(`Superseded by: ${entry.supersededById}`);
    if (entry.decisionId) metaParts.push(`Decision: ${entry.decisionId}`);

    const metaSub = document.createElement("div");
    metaSub.className = "sub";
    metaSub.textContent = metaParts.join(" · ");
    item.appendChild(metaSub);

    const contentEl = document.createElement("div");
    contentEl.style.marginTop = "6px";
    contentEl.textContent = entry.content;
    item.appendChild(contentEl);

    const linksRow = renderOrganizerLinksRow(entry.organizerLinks, entry.title, isReadOnly);
    if (linksRow) {
      item.appendChild(linksRow);
    }

    const mergeCandidates = allScopeEntries
      .filter((other) => other.id !== entry.id && other.status !== "superseded")
      .map((other) => ({ id: other.id, label: other.title }));

    item.appendChild(
      renderMutationRow({
        isReadOnly,
        targetKind: entry.kind,
        targetId: entry.id,
        label: entry.title,
        claimText: `${entry.title}: ${entry.content}`,
        evidenceIds: entry.evidenceIds,
        editPatch: {
          title: entry.title,
          content: entry.content,
          status: entry.status,
          effectiveFrom: entry.effectiveFrom,
          effectiveUntil: entry.effectiveUntil,
          confirmedByUser: entry.confirmedByUser,
        },
        mergeCandidates,
        canConfirm: !entry.confirmedByUser,
        decisionTraceId:
          entry.kind === "decision" ? entry.id : entry.decisionId,
        linkMemoryKind: entry.kind,
      }),
    );

    return item;
  }

  function renderDecisionTraceDrawer(trace: MemoryExplorerDecisionTraceView): HTMLElement {
    const card = document.createElement("div");
    card.className = "card";
    card.dataset["memoryExplorerDecisionTrace"] = trace.decisionId;

    const head = document.createElement("div");
    head.className = "card-header";
    const h2 = document.createElement("h2");
    h2.textContent = `Decision Trace: ${trace.whatWasDecided?.title ?? trace.decisionId}`;
    head.append(
      h2,
      createButton("Close Trace", {
        focusKey: "me:trace:close",
        onClick: () => {
          decisionTraceResult = null;
          options.requestRender();
        },
      }),
    );
    card.appendChild(head);

    const grid = document.createElement("div");
    grid.className = "me-trace-grid";

    const addTraceBox = (heading: string, lines: string[], emptyText: string) => {
      const box = document.createElement("div");
      box.className = "me-trace-box";
      const bTitle = document.createElement("div");
      bTitle.className = "section-heading";
      bTitle.style.marginTop = "0";
      bTitle.textContent = heading;
      box.appendChild(bTitle);
      if (lines.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = emptyText;
        box.appendChild(empty);
      } else {
        for (const line of lines) {
          const p = document.createElement("div");
          p.style.marginTop = "4px";
          p.textContent = line;
          box.appendChild(p);
        }
      }
      grid.appendChild(box);
    };

    const decided = trace.whatWasDecided;
    addTraceBox(
      "What Was Decided",
      decided
        ? [
            `${decided.title}: ${decided.content}`,
            `Status: ${decided.status} · Confirmed: ${decided.confirmedByUser ? "Yes" : "No"}`,
            ...(decided.effectiveFrom
              ? [`Effective: ${decided.effectiveFrom} → ${decided.effectiveUntil ?? "open"}`]
              : []),
          ]
        : [],
      "No decision record resolved.",
    );

    addTraceBox(
      "Why (Rationale, Constraints & Alternatives)",
      [
        ...trace.why.rationale.map((r) => `Rationale: ${r.title} — ${r.content}`),
        ...trace.why.constraints.map((c) => `Constraint: ${c.title} — ${c.content}`),
        ...trace.why.alternatives.map((a) => `Alternative: ${a.title} — ${a.content}`),
      ],
      "No rationale, constraints, or alternatives linked.",
    );

    addTraceBox(
      "What Replaced It (Supersession Chain)",
      [
        ...trace.whatReplacedIt.replaces.map((r) => `Replaces: ${r.title} (${r.id})`),
        ...trace.whatReplacedIt.replacedBy.map((r) => `Replaced by: ${r.title} (${r.id})`),
        ...trace.outcomes.map((o) => `Outcome: ${o.title} — ${o.content}`),
      ],
      "Current active decision (not superseded).",
    );

    addTraceBox(
      "What Remains Undone",
      [
        ...trace.whatRemainsUndone.openQuestions.map((q) => `Open Question: ${q.title}`),
        ...trace.whatRemainsUndone.unresolvedCommitments.map((c) => `Commitment: ${c.title}`),
        ...trace.whatRemainsUndone.unresolvedGoals.map((g) => `Goal: ${g.title}`),
        ...trace.linkedOrganizerItems.map(
          (l) => `Organizer ${l.organizerItemType}: ${l.organizerItemTitle ?? l.organizerItemId}`,
        ),
      ],
      "No open questions or unresolved items.",
    );

    card.appendChild(grid);
    return card;
  }

  function renderUndoBar(
    revisions: ReadonlyArray<MemoryExplorerRevisionView>,
    isReadOnly: boolean,
  ): HTMLElement | null {
    if (revisions.length === 0) return null;
    const undoable = revisions.filter((r) => !r.undoneAt);
    const bar = document.createElement("div");
    bar.className = "me-undo-bar";
    bar.dataset["memoryExplorerUndoBar"] = "true";

    const info = document.createElement("div");
    info.className = "sub";
    const latest = undoable[0];
    info.textContent = latest
      ? `Undo Stack: ${undoable.length} undoable revision(s) · Latest: ${latest.operation} on ${latest.targetKind} (${latest.targetId})`
      : `Revision History: ${revisions.length} recorded (all latest undone)`;

    const btnRow = document.createElement("div");
    btnRow.className = "row";
    btnRow.appendChild(
      createButton("Undo Last Change", {
        disabled: isReadOnly || mutating || undoable.length === 0,
        focusKey: "me:undo-last",
        dataset: { memoryAction: "undo_last_revision" },
        onClick: () => {
          if (isReadOnly || undoable.length === 0) return;
          void executeMutation({ action: "undo_revision" });
        },
      }),
    );
    btnRow.appendChild(
      createButton(revisionDrawerOpen ? "Hide Revisions" : `Revisions (${revisions.length})`, {
        focusKey: "me:revisions-toggle",
        onClick: () => {
          revisionDrawerOpen = !revisionDrawerOpen;
          options.requestRender();
        },
      }),
    );

    bar.append(info, btnRow);

    if (revisionDrawerOpen) {
      const wrap = document.createElement("div");
      wrap.appendChild(bar);
      const listCard = document.createElement("div");
      listCard.className = "card";
      listCard.dataset["memoryExplorerRevisions"] = "true";
      const revList = document.createElement("div");
      revList.className = "step-list";
      for (const rev of revisions.slice(0, 15)) {
        const row = document.createElement("div");
        row.className = "step-item";
        row.dataset["revisionId"] = rev.revisionId;
        const head = document.createElement("div");
        head.className = "step-head";
        const t = document.createElement("div");
        t.className = "step-title";
        t.textContent = `${rev.operation.toUpperCase()} · ${rev.targetKind} (${rev.targetId})`;
        const right = document.createElement("div");
        right.className = "row";
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.setAttribute("data-status", rev.undoneAt ? "paused" : "ok");
        badge.textContent = rev.undoneAt ? `Undone at ${rev.undoneAt}` : rev.createdAt;
        right.appendChild(badge);
        if (!rev.undoneAt) {
          right.appendChild(
            createButton("Undo", {
              disabled: isReadOnly || mutating,
              focusKey: `me:undo:${rev.revisionId}`,
              dataset: { memoryAction: "undo_revision", revisionId: rev.revisionId },
              onClick: () => {
                if (isReadOnly) return;
                void executeMutation({ action: "undo_revision", revisionId: rev.revisionId });
              },
            }),
          );
        }
        head.append(t, right);
        row.appendChild(head);
        revList.appendChild(row);
      }
      listCard.appendChild(revList);
      wrap.appendChild(listCard);
      return wrap;
    }

    return bar;
  }

  function renderScopeItems(
    data: MemoryExplorerBrowseResult,
    isReadOnly: boolean,
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "tabpanel");

    const list = document.createElement("div");
    list.className = "step-list";

    if (activeScope === "timeline") {
      const summariesTotal = data.pagination?.summariesTotalCount ?? data.summaries.length;
      const episodesTotal = data.pagination?.episodesTotalCount ?? data.episodes.length;
      if (data.summaries.length > 0) {
        const sh = document.createElement("div");
        sh.className = "section-heading";
        sh.textContent =
          summariesTotal > data.summaries.length
            ? `Summaries (${data.summaries.length} of ${summariesTotal})`
            : `Summaries (${summariesTotal})`;
        list.appendChild(sh);
        for (const sum of data.summaries) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = sum.title ?? `${sum.granularity} · ${sum.periodKey}`;
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = sum.granularity;
          h.append(t, b);
          const p = document.createElement("div");
          p.style.marginTop = "4px";
          p.textContent = sum.content;
          item.append(h, p);
          list.appendChild(item);
        }
      }

      const eh = document.createElement("div");
      eh.className = "section-heading";
      eh.textContent =
        episodesTotal > data.episodes.length
          ? `Episodes (${data.episodes.length} of ${episodesTotal})`
          : `Episodes (${episodesTotal})`;
      list.appendChild(eh);
      if (data.episodes.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No memory episodes recorded yet.";
        list.appendChild(empty);
      } else {
        for (const ep of data.episodes) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = ep.title;
          const dt = document.createElement("span");
          dt.className = "sub";
          dt.textContent = ep.occurredAt;
          h.append(t, dt);
          const body = document.createElement("div");
          body.style.marginTop = "4px";
          body.textContent = ep.summary;
          item.append(h, body);
          if (ep.participantLabels.length > 0) {
            const sub = document.createElement("div");
            sub.className = "sub";
            sub.style.marginTop = "4px";
            sub.textContent = `Participants: ${ep.participantLabels.join(", ")}`;
            item.appendChild(sub);
          }
          const linksRow = renderOrganizerLinksRow(ep.organizerLinks, ep.title, isReadOnly);
          if (linksRow) item.appendChild(linksRow);
          item.appendChild(
            renderMutationRow({
              isReadOnly,
              targetKind: "episode",
              targetId: ep.id,
              label: ep.title,
              claimText: `${ep.title}: ${ep.summary}`,
              evidenceIds: ep.evidenceIds,
              editPatch: { title: ep.title, summary: ep.summary },
              mergeCandidates: data.episodes
                .filter((o) => o.id !== ep.id)
                .map((o) => ({ id: o.id, label: o.title })),
              linkMemoryKind: "episode",
            }),
          );
          list.appendChild(item);
        }
      }
    } else if (activeScope === "decisions" || activeScope === "goals") {
      const entries = data.knowledgeEntries ?? [];
      if (entries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent =
          activeScope === "decisions"
            ? "No decisions, rationale, alternatives, or outcomes recorded yet."
            : "No goals, constraints, commitments, or open questions recorded yet.";
        list.appendChild(empty);
      } else {
        for (const entry of entries) {
          list.appendChild(renderKnowledgeCard(entry, entries, isReadOnly));
        }
      }
    } else if (activeScope === "links") {
      const links = data.links ?? [];
      if (links.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No Vault-to-Organizer links recorded yet.";
        list.appendChild(empty);
      } else {
        for (const link of links) {
          const item = document.createElement("div");
          item.className = "step-item";
          item.dataset["linkId"] = link.linkId;
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = `${link.memoryKind}:${link.memoryId} ↔ ${link.organizerItemType}:${link.organizerItemTitle ?? link.organizerItemId}`;
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = `${link.linkRole} · ${link.createdBy}`;
          h.append(t, b);
          item.appendChild(h);

          const sub = document.createElement("div");
          sub.className = "sub";
          sub.textContent =
            "Private Vault research link — completing/deleting the Organizer item preserves your Vault memory.";
          item.appendChild(sub);

          const row = document.createElement("div");
          row.className = "row";
          row.style.marginTop = "6px";
          row.append(
            createButton("View Source", {
              focusKey: `me:link-prov:${link.linkId}`,
              onClick: () => {
                void openProvenance({
                  targetKind: link.memoryKind === "summary" ? "search_hit" : link.memoryKind,
                  targetId: link.memoryId,
                });
              },
            }),
            createButton("Retarget Link", {
              disabled: isReadOnly || mutating,
              focusKey: `me:retarget:${link.linkId}`,
              dataset: { memoryAction: "retarget_organizer_link", linkId: link.linkId },
              onClick: () => {
                if (isReadOnly) return;
                pendingModal = {
                  kind: "retarget_link",
                  linkId: link.linkId,
                  memoryLabel: `${link.memoryKind}:${link.memoryId}`,
                  organizerItemType: link.organizerItemType,
                  organizerItemId: link.organizerItemId,
                  organizerItemTitle: link.organizerItemTitle ?? "",
                  linkRole: link.linkRole,
                };
                options.requestRender();
              },
            }),
            createButton("Unlink", {
              variant: "danger",
              disabled: isReadOnly || mutating,
              focusKey: `me:unlink:${link.linkId}`,
              dataset: { memoryAction: "unlink_organizer_item", linkId: link.linkId },
              onClick: () => {
                if (isReadOnly) return;
                void executeMutation({
                  action: "unlink_organizer_item",
                  linkId: link.linkId,
                  targetId: link.linkId,
                });
              },
            }),
          );
          item.appendChild(row);
          list.appendChild(item);
        }
      }
    } else if (activeScope === "people") {
      if (data.people.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No people recorded in your Vault yet.";
        list.appendChild(empty);
      } else {
        for (const person of data.people) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = person.displayName;
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = person.relationshipLabel ?? `${person.factCount} facts`;
          h.append(t, b);
          item.appendChild(h);

          const contactParts = [
            ...person.emails,
            ...person.phones,
            ...(person.birthday ? [`Birthday: ${person.birthday}`] : []),
          ];
          if (contactParts.length > 0) {
            const sub = document.createElement("div");
            sub.className = "sub";
            sub.textContent = contactParts.join(" · ");
            item.appendChild(sub);
          }

          for (const rel of person.relationships) {
            const relRow = document.createElement("div");
            relRow.style.marginTop = "6px";
            const relLabel = document.createElement("div");
            relLabel.className = "sub";
            relLabel.textContent = `Relationship: ${rel.relationType} (closeness ${(rel.closenessScore * 100).toFixed(0)}%)`;
            relRow.appendChild(relLabel);
            relRow.appendChild(
              renderMutationRow({
                isReadOnly,
                targetKind: "relationship",
                targetId: rel.id,
                label: `${person.displayName} (${rel.relationType})`,
                claimText: `${person.id} has relationship ${rel.relationType} with user`,
                evidenceIds: rel.evidenceIds,
              }),
            );
            item.appendChild(relRow);
          }
          list.appendChild(item);
        }
      }
    } else if (activeScope === "places") {
      if (data.places.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No places recorded in your Vault yet.";
        list.appendChild(empty);
      } else {
        for (const place of data.places) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = place.name;
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = place.relationTypes.join(", ") || "place";
          h.append(t, b);
          item.appendChild(h);

          if (place.relatedEntityLabels.length > 0) {
            const sub = document.createElement("div");
            sub.className = "sub";
            sub.textContent = `Connected to: ${place.relatedEntityLabels.join(", ")}`;
            item.appendChild(sub);
          }
          if (place.evidenceIds.length > 0) {
            const row = document.createElement("div");
            row.className = "row";
            row.style.marginTop = "6px";
            row.appendChild(
              createButton(`View Source (${place.evidenceIds.length})`, {
                focusKey: `me:prov:place:${place.entityId}`,
                onClick: () => {
                  void openProvenance({
                    targetKind: "evidence",
                    targetId: place.evidenceIds[0]!,
                    evidenceIds: place.evidenceIds,
                  });
                },
              }),
            );
            item.appendChild(row);
          }
          list.appendChild(item);
        }
      }
    } else if (activeScope === "facts") {
      if (data.facts.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No facts stored yet.";
        list.appendChild(empty);
      } else {
        for (const fact of data.facts) {
          const item = document.createElement("div");
          item.className = fact.status === "superseded" ? "step-item me-superseded" : "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = `${fact.subjectLabel} · ${fact.predicate.replace(/_/g, " ")}: ${fact.objectValue}`;
          const b = document.createElement("span");
          b.className = "badge";
          b.setAttribute("data-status", fact.status === "active" ? "ok" : "warn");
          b.textContent = `${fact.status} (${Math.round(fact.confidence * 100)}%)`;
          h.append(t, b);
          item.appendChild(h);

          const linksRow = renderOrganizerLinksRow(
            fact.organizerLinks,
            `${fact.predicate}: ${fact.objectValue}`,
            isReadOnly,
          );
          if (linksRow) item.appendChild(linksRow);

          item.appendChild(
            renderMutationRow({
              isReadOnly,
              targetKind: "fact",
              targetId: fact.id,
              label: `${fact.predicate}: ${fact.objectValue}`,
              claimText: `${fact.subjectId === "self" ? "User" : fact.subjectId} ${fact.predicate.replace(/_/g, " ")} ${fact.objectValue}`,
              evidenceIds: fact.evidenceIds,
              editPatch: {
                subjectId: fact.subjectId,
                predicate: fact.predicate,
                objectValue: fact.objectValue,
              },
              mergeCandidates: data.facts
                .filter((o) => o.id !== fact.id && o.status !== "superseded")
                .map((o) => ({ id: o.id, label: `${o.predicate}: ${o.objectValue}` })),
              linkMemoryKind: "fact",
            }),
          );
          list.appendChild(item);
        }
      }
    } else if (activeScope === "preferences") {
      if (data.preferences.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No preferences stored yet.";
        list.appendChild(empty);
      } else {
        for (const pref of data.preferences) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = `${pref.category} · ${pref.key}: ${pref.value}`;
          const b = document.createElement("span");
          b.className = "badge";
          b.textContent = pref.explicit ? "explicit" : "inferred";
          h.append(t, b);
          item.appendChild(h);

          const linksRow = renderOrganizerLinksRow(
            pref.organizerLinks,
            `${pref.category}: ${pref.key}`,
            isReadOnly,
          );
          if (linksRow) item.appendChild(linksRow);

          item.appendChild(
            renderMutationRow({
              isReadOnly,
              targetKind: "preference",
              targetId: pref.id,
              label: `${pref.category}: ${pref.key}`,
              claimText: `User prefers ${pref.category} ${pref.key.replace(/_/g, " ")} ${pref.value}`,
              evidenceIds: pref.evidenceIds,
              editPatch: {
                category: pref.category,
                key: pref.key,
                value: pref.value,
              },
              linkMemoryKind: "preference",
            }),
          );
          list.appendChild(item);
        }
      }
    } else if (activeScope === "routines") {
      if (data.routines.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No routines stored yet.";
        list.appendChild(empty);
      } else {
        for (const routine of data.routines) {
          const item = document.createElement("div");
          item.className = "step-item";
          const h = document.createElement("div");
          h.className = "step-head";
          const t = document.createElement("div");
          t.className = "step-title";
          t.textContent = routine.title;
          const b = document.createElement("span");
          b.className = "badge";
          b.setAttribute("data-status", routine.active ? "ok" : "paused");
          b.textContent = `${routine.cadence} · ${routine.active ? "active" : "inactive"}`;
          h.append(t, b);
          item.appendChild(h);

          const linksRow = renderOrganizerLinksRow(routine.organizerLinks, routine.title, isReadOnly);
          if (linksRow) item.appendChild(linksRow);

          item.appendChild(
            renderMutationRow({
              isReadOnly,
              targetKind: "routine",
              targetId: routine.id,
              label: routine.title,
              claimText: `User routine: ${routine.title} (${routine.cadence})`,
              evidenceIds: routine.evidenceIds,
              editPatch: {
                title: routine.title,
                cadence: routine.cadence,
                active: routine.active,
              },
              linkMemoryKind: "routine",
            }),
          );
          list.appendChild(item);
        }
      }
    } else if (activeScope === "evidence") {
      if (data.evidence.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = "No original source evidence recorded yet.";
        list.appendChild(empty);
      } else {
        for (const ev of data.evidence) {
          list.appendChild(renderEvidenceCard(ev, isReadOnly, { showDelete: true }));
        }
      }
    }

    card.appendChild(list);

    if (data.pagination && data.pagination.totalCount > 0) {
      const pg = data.pagination;
      const currentPage = Math.floor(pg.offset / pg.limit) + 1;
      const totalPages = Math.max(1, Math.ceil(pg.totalCount / pg.limit));
      const rangeStart = pg.offset + 1;
      const rangeEnd = Math.min(pg.offset + pg.limit, pg.totalCount);

      const pgBar = document.createElement("div");
      pgBar.className = "me-pagination-bar";
      pgBar.dataset["memoryExplorerPagination"] = "true";

      const pgSummary = document.createElement("span");
      pgSummary.className = "sub";
      pgSummary.textContent = `Showing ${rangeStart}–${rangeEnd} of ${pg.totalCount} · Page ${currentPage} of ${totalPages}`;

      const pgControls = document.createElement("div");
      pgControls.className = "row";
      pgControls.append(
        createButton("Previous", {
          disabled: loading || pg.offset <= 0,
          focusKey: "me:page-prev",
          dataset: { memoryPagination: "prev" },
          onClick: () => {
            pageOffset = Math.max(0, pg.offset - pg.limit);
            void loadBrowse(activeScope);
          },
        }),
        createButton("Next", {
          disabled: loading || !pg.hasMore,
          focusKey: "me:page-next",
          dataset: { memoryPagination: "next" },
          onClick: () => {
            pageOffset = pg.offset + pg.limit;
            void loadBrowse(activeScope);
          },
        }),
      );

      pgBar.append(pgSummary, pgControls);
      card.appendChild(pgBar);
    }

    return card;
  }

  return {
    getSelectedScope: () => activeScope,
    async open() {
      pendingModal = null;
      provenanceResult = null;
      decisionTraceResult = null;
      pageOffset = 0;
      await loadBrowse(activeScope);
    },
    async refresh() {
      await loadBrowse(activeScope);
      if (searchQueryDraft.trim()) {
        await runSearch();
      }
    },
    render(state: AppUiState): DocumentFragment {
      const frag = document.createDocumentFragment();
      const authority = resolveAuthority(state);
      const isReadOnly = authority.isReadOnly;

      // Header
      const header = document.createElement("div");
      header.className = "page-header";
      const left = document.createElement("div");
      const h1 = document.createElement("h1");
      h1.textContent = "Memory Explorer";
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent =
        "Browse decisions, goals, Organizer links, timeline, people, places, facts, preferences, routines, and source evidence locally.";
      left.append(h1, sub);
      const refreshBtn = createButton(loading ? "Loading…" : "Refresh", {
        disabled: loading,
        focusKey: "me:refresh",
        onClick: () => {
          void loadBrowse(activeScope);
        },
      });
      header.append(left, refreshBtn);
      frag.appendChild(header);

      // Authority / Read-only banner
      const authBanner = document.createElement("div");
      authBanner.className = isReadOnly ? "banner warn" : "banner ok";
      authBanner.dataset["memoryExplorerBanner"] = isReadOnly ? "read-only" : "writable";
      authBanner.dataset["readOnlyReason"] = authority.reasonCode;

      const authTitle = document.createElement("div");
      authTitle.className = "banner-title";
      authTitle.textContent = authority.reasonLabel;
      const authBody = document.createElement("div");
      authBody.className = "banner-body";
      authBody.textContent = isReadOnly
        ? "Browse and offline FTS5 search are fully available. Edit, Merge, Link, Conversational Edit, Undo, Tombstone, and Delete source controls are disabled until you sign in and hold an active writer lease."
        : "This device holds the active writer lease. Edits, merges, Organizer links, conversational edits, undo, tombstones, and source deletions are enabled.";
      authBanner.append(authTitle, authBody);
      frag.appendChild(authBanner);

      if (feedback) {
        const fb = document.createElement("div");
        fb.className = `banner ${feedback.tone === "ok" ? "ok" : "error"}`;
        fb.setAttribute("aria-live", "polite");
        fb.dataset["memoryExplorerFeedback"] = feedback.tone;
        fb.textContent = feedback.message;
        frag.appendChild(fb);
      }

      if (browseResult?.revisions) {
        const undoBar = renderUndoBar(browseResult.revisions, isReadOnly);
        if (undoBar) frag.appendChild(undoBar);
      }

      const modalEl = renderModalSection(isReadOnly);
      if (modalEl) {
        frag.appendChild(modalEl);
      }

      // FTS5 Offline Search + Filter Card
      const searchCard = document.createElement("div");
      searchCard.className = "card";
      const searchForm = document.createElement("form");
      searchForm.className = "row";
      searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        void runSearch();
      });

      const searchLabel = document.createElement("label");
      searchLabel.htmlFor = "me-search-input";
      searchLabel.className = "ui-form-label";
      searchLabel.textContent = "Search Vault";

      const searchInput = document.createElement("input");
      searchInput.id = "me-search-input";
      searchInput.type = "search";
      searchInput.placeholder = "Search memories, decisions, goals & evidence (works offline via FTS5)…";
      searchInput.value = searchQueryDraft;
      searchInput.style.flex = "1";
      searchInput.style.minWidth = "220px";
      searchInput.dataset["focusKey"] = "me:search-input";
      searchInput.addEventListener("input", () => {
        searchQueryDraft = searchInput.value;
      });
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          if (e.isComposing || e.keyCode === 229) {
            return;
          }
          e.preventDefault();
          void runSearch();
        }
      });

      const scopeSelect = document.createElement("select");
      scopeSelect.setAttribute("aria-label", "Search scope");
      scopeSelect.dataset["focusKey"] = "me:search-scope";
      const scopeOptions: Array<{ value: MemoryExplorerScope | "all"; label: string }> = [
        { value: "all", label: "All Scopes" },
        ...EXPLORER_SCOPES.map((s) => ({ value: s.id, label: s.label })),
      ];
      for (const opt of scopeOptions) {
        const optionEl = document.createElement("option");
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        optionEl.selected = searchScopeDraft === opt.value;
        scopeSelect.appendChild(optionEl);
      }
      scopeSelect.addEventListener("change", () => {
        searchScopeDraft = scopeSelect.value as MemoryExplorerScope | "all";
      });

      const searchSubmitBtn = document.createElement("button");
      searchSubmitBtn.type = "submit";
      searchSubmitBtn.className = "btn primary";
      searchSubmitBtn.textContent = "Search";
      searchSubmitBtn.dataset["focusKey"] = "me:search-submit";
      searchSubmitBtn.addEventListener("click", (e) => {
        e.preventDefault();
        void runSearch();
      });

      searchForm.append(searchLabel, searchInput, scopeSelect, searchSubmitBtn);
      if (searchResult || searchQueryDraft) {
        searchForm.appendChild(
          createButton("Clear", {
            focusKey: "me:search-clear",
            onClick: () => {
              searchQueryDraft = "";
              searchResult = null;
              options.requestRender();
            },
          }),
        );
      }
      searchCard.appendChild(searchForm);

      // Filter Toolbar
      const filterBar = document.createElement("div");
      filterBar.className = "me-filter-bar";
      filterBar.dataset["memoryExplorerFilters"] = "true";

      const addFilterSelect = (
        id: string,
        labelText: string,
        opts: ReadonlyArray<{ value: string; label: string }>,
        currentVal: string,
        focusKey: string,
        onChange: (val: string) => void,
      ) => {
        const wrap = document.createElement("div");
        wrap.className = "me-filter-field";
        const lbl = document.createElement("label");
        lbl.htmlFor = id;
        lbl.textContent = labelText;
        const sel = document.createElement("select");
        sel.id = id;
        sel.dataset["focusKey"] = focusKey;
        for (const o of opts) {
          const optEl = document.createElement("option");
          optEl.value = o.value;
          optEl.textContent = o.label;
          optEl.selected = currentVal === o.value;
          sel.appendChild(optEl);
        }
        sel.addEventListener("change", () => onChange(sel.value));
        wrap.append(lbl, sel);
        filterBar.appendChild(wrap);
      };

      addFilterSelect("me-filter-kind", "Kind", KIND_FILTER_OPTIONS, filterKindDraft, "me:filter-kind", (v) => {
        filterKindDraft = v;
      });
      addFilterSelect(
        "me-filter-confirm",
        "Confirmation",
        [
          { value: "all", label: "All" },
          { value: "confirmed", label: "Confirmed" },
          { value: "unconfirmed", label: "Unconfirmed" },
        ],
        filterConfirmDraft,
        "me:filter-confirm",
        (v) => {
          filterConfirmDraft = v as "all" | "confirmed" | "unconfirmed";
        },
      );

      const addFilterInput = (
        id: string,
        labelText: string,
        val: string,
        placeholder: string,
        focusKey: string,
        onInput: (v: string) => void,
      ) => {
        const wrap = document.createElement("div");
        wrap.className = "me-filter-field";
        const lbl = document.createElement("label");
        lbl.htmlFor = id;
        lbl.textContent = labelText;
        const inp = document.createElement("input");
        inp.id = id;
        inp.type = "text";
        inp.placeholder = placeholder;
        inp.value = val;
        inp.dataset["focusKey"] = focusKey;
        inp.addEventListener("input", () => onInput(inp.value));
        wrap.append(lbl, inp);
        filterBar.appendChild(wrap);
      };

      addFilterInput(
        "me-filter-from",
        "Effective From",
        filterFromDraft,
        "YYYY-MM-DD",
        "me:filter-from",
        (v) => {
          filterFromDraft = v;
        },
      );
      addFilterInput(
        "me-filter-until",
        "Effective Until",
        filterUntilDraft,
        "YYYY-MM-DD",
        "me:filter-until",
        (v) => {
          filterUntilDraft = v;
        },
      );
      addFilterInput(
        "me-filter-org-id",
        "Organizer Item ID",
        filterOrganizerItemIdDraft,
        "task_...",
        "me:filter-org-id",
        (v) => {
          filterOrganizerItemIdDraft = v;
        },
      );

      const supWrap = document.createElement("div");
      supWrap.className = "ui-form-field inline";
      const supCb = document.createElement("input");
      supCb.id = "me-filter-superseded";
      supCb.type = "checkbox";
      supCb.checked = filterIncludeSuperseded;
      supCb.dataset["focusKey"] = "me:filter-superseded";
      supCb.addEventListener("change", () => {
        filterIncludeSuperseded = supCb.checked;
      });
      const supLbl = document.createElement("label");
      supLbl.htmlFor = "me-filter-superseded";
      supLbl.className = "ui-form-label";
      supLbl.textContent = "Show Superseded";
      supWrap.append(supCb, supLbl);
      filterBar.appendChild(supWrap);

      filterBar.append(
        createButton("Apply Filters", {
          focusKey: "me:filter-apply",
          onClick: () => {
            pageOffset = 0;
            void loadBrowse(activeScope);
            if (searchQueryDraft.trim()) {
              void runSearch();
            }
          },
        }),
        createButton("Reset Filters", {
          focusKey: "me:filter-reset",
          onClick: () => {
            filterKindDraft = "all";
            filterConfirmDraft = "all";
            filterFromDraft = "";
            filterUntilDraft = "";
            filterIncludeSuperseded = false;
            filterOrganizerItemIdDraft = "";
            pageOffset = 0;
            void loadBrowse(activeScope);
          },
        }),
      );
      searchCard.appendChild(filterBar);

      if (searchResult) {
        const modeBar = document.createElement("div");
        modeBar.className = "row";
        modeBar.style.marginTop = "10px";
        const modeBadge = document.createElement("span");
        modeBadge.className = "badge";
        modeBadge.setAttribute(
          "data-status",
          searchResult.searchMode === "hybrid" ? "connected" : "warn",
        );
        modeBadge.textContent =
          searchResult.searchMode === "hybrid"
            ? "Hybrid Search (FTS5 + Vector)"
            : "Offline FTS5 Lexical Search";
        const countSub = document.createElement("span");
        countSub.className = "sub";
        countSub.textContent = `${searchResult.hits.length} hit(s)${
          searchResult.excludedTombstoneCount > 0
            ? ` · ${searchResult.excludedTombstoneCount} suppressed by tombstones`
            : ""
        }`;
        modeBar.append(modeBadge, countSub);
        searchCard.appendChild(modeBar);

        const hitsList = document.createElement("div");
        hitsList.className = "step-list";
        if (searchResult.hits.length === 0) {
          const emptyHit = document.createElement("div");
          emptyHit.className = "sub";
          emptyHit.textContent = `No matches found for "${searchResult.query}".`;
          hitsList.appendChild(emptyHit);
        } else {
          for (const hit of searchResult.hits) {
            const hitItem = document.createElement("div");
            hitItem.className = "step-item";
            hitItem.dataset["searchDocId"] = hit.docId;

            const h = document.createElement("div");
            h.className = "step-head";
            const t = document.createElement("div");
            t.className = "step-title";
            t.textContent = `${hit.kind.toUpperCase()} · ${hit.docId}`;
            const badgeWrap = document.createElement("div");
            badgeWrap.className = "row";
            if (hit.isUntrustedSource) {
              const untrusted = document.createElement("span");
              untrusted.className = "badge";
              untrusted.setAttribute("data-status", "warn");
              untrusted.textContent = "Untrusted External Evidence";
              badgeWrap.appendChild(untrusted);
            }
            const scoreBadge = document.createElement("span");
            scoreBadge.className = "badge";
            scoreBadge.textContent = `${hit.matchedBy.join("+")} (${hit.score.toFixed(3)})`;
            badgeWrap.appendChild(scoreBadge);
            if (hit.occurredAt) {
              const dt = document.createElement("span");
              dt.className = "sub";
              dt.textContent = hit.occurredAt;
              badgeWrap.appendChild(dt);
            }
            h.append(t, badgeWrap);

            const snip = document.createElement("div");
            snip.style.marginTop = "4px";
            snip.textContent = hit.snippet;

            hitItem.append(h, snip);
            if (hit.provenanceIds.length > 0 || hit.kind === "decision") {
              const provRow = document.createElement("div");
              provRow.className = "row";
              provRow.style.marginTop = "6px";
              if (hit.provenanceIds.length > 0) {
                provRow.appendChild(
                  createButton(`View Source (${hit.provenanceIds.length})`, {
                    focusKey: `me:hit-prov:${hit.docId}`,
                    onClick: () => {
                      void openProvenance({
                        targetKind: "search_hit",
                        targetId: hit.docId,
                        evidenceIds: hit.provenanceIds,
                      });
                    },
                  }),
                );
              }
              if (hit.kind === "decision") {
                provRow.appendChild(
                  createButton("Decision Trace", {
                    focusKey: `me:hit-trace:${hit.docId}`,
                    onClick: () => {
                      void openDecisionTrace(hit.docId);
                    },
                  }),
                );
              }
              hitItem.appendChild(provRow);
            }
            hitsList.appendChild(hitItem);
          }
        }
        searchCard.appendChild(hitsList);
      }

      frag.appendChild(searchCard);

      if (decisionTraceResult) {
        frag.appendChild(renderDecisionTraceDrawer(decisionTraceResult));
      }

      // Provenance Drawer Card
      if (provenanceResult) {
        const provCard = document.createElement("div");
        provCard.className = "card";
        provCard.dataset["memoryExplorerProvenance"] = provenanceResult.targetId;
        const pHead = document.createElement("div");
        pHead.className = "card-header";
        const ph2 = document.createElement("h2");
        ph2.textContent = `Source Provenance (${provenanceResult.evidence.length})`;
        const closeBtn = createButton("Close", {
          focusKey: "me:prov:close",
          onClick: () => {
            provenanceResult = null;
            options.requestRender();
          },
        });
        pHead.append(ph2, closeBtn);
        provCard.appendChild(pHead);

        if (provenanceResult.evidence.length === 0) {
          const none = document.createElement("div");
          none.className = "sub";
          none.textContent = "Original source evidence was deleted or is unavailable.";
          provCard.appendChild(none);
        } else {
          const pList = document.createElement("div");
          pList.className = "step-list";
          for (const ev of provenanceResult.evidence) {
            pList.appendChild(renderEvidenceCard(ev, isReadOnly, { showDelete: true, showJump: true }));
          }
          provCard.appendChild(pList);
        }
        frag.appendChild(provCard);
      }

      // Scope Tabs
      const tablist = document.createElement("div");
      tablist.className = "me-tablist";
      tablist.setAttribute("role", "tablist");
      tablist.setAttribute("aria-label", "Memory Explorer Scopes");

      for (const scopeDef of EXPLORER_SCOPES) {
        const tabBtn = document.createElement("button");
        tabBtn.type = "button";
        tabBtn.className = "me-tab";
        tabBtn.setAttribute("role", "tab");
        const selected = activeScope === scopeDef.id;
        tabBtn.setAttribute("aria-selected", selected ? "true" : "false");
        tabBtn.textContent = scopeDef.label;
        tabBtn.dataset["focusKey"] = `me:tab:${scopeDef.id}`;
        tabBtn.dataset["memoryScope"] = scopeDef.id;
        tabBtn.addEventListener("click", () => {
          if (activeScope !== scopeDef.id) {
            activeScope = scopeDef.id;
            pageOffset = 0;
            pendingModal = null;
            void loadBrowse(scopeDef.id);
          }
        });
        tabBtn.addEventListener("keydown", (e) => {
          const idx = EXPLORER_SCOPES.findIndex((s) => s.id === scopeDef.id);
          if (e.key === "ArrowRight") {
            const next = EXPLORER_SCOPES[(idx + 1) % EXPLORER_SCOPES.length]!;
            activeScope = next.id;
            pageOffset = 0;
            pendingModal = null;
            void loadBrowse(next.id);
          } else if (e.key === "ArrowLeft") {
            const prev = EXPLORER_SCOPES[(idx - 1 + EXPLORER_SCOPES.length) % EXPLORER_SCOPES.length]!;
            activeScope = prev.id;
            pageOffset = 0;
            pendingModal = null;
            void loadBrowse(prev.id);
          }
        });
        tablist.appendChild(tabBtn);
      }
      frag.appendChild(tablist);

      if (browseResult && browseResult.scope === activeScope) {
        frag.appendChild(renderScopeItems(browseResult, isReadOnly));
      } else {
        const loadingCard = document.createElement("div");
        loadingCard.className = "card";
        loadingCard.textContent = loading ? "Loading Vault memories…" : "Select a scope to browse.";
        frag.appendChild(loadingCard);
      }

      return frag;
    },
  };
}
