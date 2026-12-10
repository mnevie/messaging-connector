import type {
  AppUiState,
  MemoryExplorerActionResult,
  MemoryExplorerBrowseResult,
  MemoryExplorerEditPatch,
  MemoryExplorerEvidenceView,
  MemoryExplorerMutateInput,
  MemoryExplorerProvenanceInput,
  MemoryExplorerProvenanceResult,
  MemoryExplorerScope,
  MemoryExplorerSearchResult,
  MemoryExplorerWriteAuthority,
  MessagingConnectorBridge,
} from "./ipc-types.js";

const EXPLORER_SCOPES: ReadonlyArray<{ id: MemoryExplorerScope; label: string }> = [
  { id: "timeline", label: "Timeline" },
  { id: "people", label: "People" },
  { id: "places", label: "Places" },
  { id: "facts", label: "Facts" },
  { id: "preferences", label: "Preferences" },
  { id: "routines", label: "Routines" },
  { id: "evidence", label: "Source Evidence" },
];

type PendingMutationModal =
  | {
      kind: "edit";
      targetKind: "fact" | "preference" | "routine" | "episode";
      targetId: string;
      label: string;
      patch: MemoryExplorerEditPatch;
    }
  | {
      kind: "confirm";
      action: "mark_incorrect" | "mark_no_longer_true" | "forget";
      targetKind: "fact" | "preference" | "routine" | "relationship" | "episode";
      targetId: string;
      label: string;
      claimText: string;
    }
  | {
      kind: "confirm_delete_source";
      evidenceId: string;
      label: string;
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
  let authoritySnapshot: MemoryExplorerWriteAuthority | null = null;
  let loading = false;
  let mutating = false;
  let feedback: { tone: "ok" | "error"; message: string } | null = null;
  let pendingModal: PendingMutationModal | null = null;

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

  async function loadBrowse(scope: MemoryExplorerScope): Promise<void> {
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
      const res = await api.browse({ scope, limit: 100 });
      if (res.ok && res.data) {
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
      const res = await api.search({
        query: trimmed,
        scope: searchScopeDraft,
        limit: 30,
      });
      if (res.ok && res.data) {
        searchResult = res.data;
        authoritySnapshot = res.data.authority;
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

  async function executeMutation(input: MemoryExplorerMutateInput): Promise<void> {
    const api = options.bridge.memoryExplorer;
    if (!api) return;
    mutating = true;
    options.requestRender();
    try {
      const res: MemoryExplorerActionResult = await api.mutate(input);
      if (res.ok) {
        pendingModal = null;
        if (input.action === "delete_source") {
          provenanceResult = null;
        }
        feedback = {
          tone: "ok",
          message:
            input.action === "edit"
              ? "Memory updated and re-indexed."
              : input.action === "delete_source"
                ? "Source evidence deleted and derived memories reassessed."
                : "Memory suppressed with persistent tombstone.",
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

  function renderEvidenceCard(
    ev: MemoryExplorerEvidenceView,
    isReadOnly: boolean,
    opts: { showDelete?: boolean } = {},
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = "step-item";
    card.dataset["evidenceId"] = ev.evidenceId;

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
    sub.textContent = `${ev.occurredAt} · ${ev.connectorId} · ${ev.senderLabel ?? ev.sourceAccountId}`;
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

    if (opts.showDelete) {
      const actions = document.createElement("div");
      actions.className = "row";
      actions.style.marginTop = "8px";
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
      card.appendChild(actions);
    }

    return card;
  }

  function renderMutationRow(params: {
    isReadOnly: boolean;
    targetKind: "fact" | "preference" | "routine" | "episode" | "relationship";
    targetId: string;
    label: string;
    claimText: string;
    evidenceIds: readonly string[];
    editPatch?: MemoryExplorerEditPatch;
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

    return row;
  }

  function renderModalSection(isReadOnly: boolean): HTMLElement | null {
    if (!pendingModal || isReadOnly) {
      return null;
    }
    const modal = pendingModal;
    const container = document.createElement("div");
    container.className = "banner info";
    container.setAttribute("role", "alertdialog");
    container.setAttribute("aria-labelledby", "me-modal-title");
    container.dataset["memoryExplorerModal"] = modal.kind;

    const title = document.createElement("div");
    title.id = "me-modal-title";
    title.className = "banner-title";

    const body = document.createElement("div");
    body.className = "banner-body";

    const actions = document.createElement("div");
    actions.className = "banner-actions";

    if (modal.kind === "edit") {
      title.textContent = `Edit ${modal.targetKind}: ${modal.label}`;
      const form = document.createElement("div");
      form.className = "ui-form";

      const addInputField = (
        fieldLabel: string,
        initialValue: string,
        onChange: (val: string) => void,
        focusSuffix: string,
      ) => {
        const wrap = document.createElement("div");
        wrap.className = "ui-form-field";
        const lbl = document.createElement("label");
        lbl.className = "ui-form-label";
        lbl.textContent = fieldLabel;
        const input = document.createElement("input");
        input.type = "text";
        input.value = initialValue;
        input.dataset["focusKey"] = `me:modal:${focusSuffix}`;
        input.addEventListener("input", () => onChange(input.value));
        wrap.append(lbl, input);
        form.appendChild(wrap);
      };

      if (modal.targetKind === "fact") {
        addInputField("Predicate", modal.patch.predicate ?? "", (v) => {
          modal.patch.predicate = v;
        }, "predicate");
        addInputField("Value", modal.patch.objectValue ?? "", (v) => {
          modal.patch.objectValue = v;
        }, "objectValue");
      } else if (modal.targetKind === "preference") {
        addInputField("Category", modal.patch.category ?? "", (v) => {
          modal.patch.category = v;
        }, "category");
        addInputField("Key", modal.patch.key ?? "", (v) => {
          modal.patch.key = v;
        }, "key");
        addInputField("Value", modal.patch.value ?? "", (v) => {
          modal.patch.value = v;
        }, "value");
      } else if (modal.targetKind === "routine") {
        addInputField("Title", modal.patch.title ?? "", (v) => {
          modal.patch.title = v;
        }, "title");
        addInputField("Cadence", modal.patch.cadence ?? "", (v) => {
          modal.patch.cadence = v;
        }, "cadence");
      } else if (modal.targetKind === "episode") {
        addInputField("Title", modal.patch.title ?? "", (v) => {
          modal.patch.title = v;
        }, "title");
        addInputField("Summary", modal.patch.summary ?? "", (v) => {
          modal.patch.summary = v;
        }, "summary");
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
      if (data.summaries.length > 0) {
        const sh = document.createElement("div");
        sh.className = "section-heading";
        sh.textContent = `Summaries (${data.summaries.length})`;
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
      eh.textContent = `Episodes (${data.episodes.length})`;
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
          item.appendChild(
            renderMutationRow({
              isReadOnly,
              targetKind: "episode",
              targetId: ep.id,
              label: ep.title,
              claimText: `${ep.title}: ${ep.summary}`,
              evidenceIds: ep.evidenceIds,
              editPatch: { title: ep.title, summary: ep.summary },
            }),
          );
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
          item.className = "step-item";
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
    return card;
  }

  return {
    getSelectedScope: () => activeScope,
    async open() {
      pendingModal = null;
      provenanceResult = null;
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
        "Browse timeline, people, places, facts, preferences, routines, and source evidence locally.";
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
        ? "Browse and offline FTS5 search are fully available. Edit, Incorrect, No longer true, Forget, and Delete source controls are disabled until you sign in and hold an active writer lease."
        : "This device holds the active writer lease. Edits, tombstones, and source deletions are enabled.";
      authBanner.append(authTitle, authBody);
      frag.appendChild(authBanner);

      if (feedback) {
        const fb = document.createElement("div");
        fb.className = `banner ${feedback.tone === "ok" ? "ok" : "error"}`;
        fb.dataset["memoryExplorerFeedback"] = feedback.tone;
        fb.textContent = feedback.message;
        frag.appendChild(fb);
      }

      const modalEl = renderModalSection(isReadOnly);
      if (modalEl) {
        frag.appendChild(modalEl);
      }

      // FTS5 Offline Search Card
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
      searchInput.placeholder = "Search memories & evidence (works offline via FTS5)…";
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
            h.append(t, badgeWrap);

            const snip = document.createElement("div");
            snip.style.marginTop = "4px";
            snip.textContent = hit.snippet;

            hitItem.append(h, snip);
            if (hit.provenanceIds.length > 0) {
              const provRow = document.createElement("div");
              provRow.className = "row";
              provRow.style.marginTop = "6px";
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
              hitItem.appendChild(provRow);
            }
            hitsList.appendChild(hitItem);
          }
        }
        searchCard.appendChild(hitsList);
      }

      frag.appendChild(searchCard);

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
            pList.appendChild(renderEvidenceCard(ev, isReadOnly, { showDelete: true }));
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
            pendingModal = null;
            void loadBrowse(scopeDef.id);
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
