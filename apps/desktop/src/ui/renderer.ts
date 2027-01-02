import type {
  ConnectorActionResult,
  ConnectorDirection,
  ConnectorSnapshot,
  IncomingFilterState,
  RouteStatusView,
  UiActionButton,
  UiBlock,
  UiFormField,
} from "@mnevie/connector-core/ui";
import {
  DESKTOP_APP_CAPABILITIES,
  type AiPermissionsUiState,
  type AppUiState,
  type BrainPauseMode,
  type BrainRuntimeUiStatus,
  type ConnectorSlotState,
  type DesktopAppCapability,
  type DesktopEvalParticipationUiState,
  type DesktopNavView,
  type DestinationCatalogItem,
  type EmailForwardingSummary,
  type EmailForwardingUiState,
  type ExternalAssistantsUiState,
  type IssuedLocalAppTokenView,
  type MessagingConnectorBridge,
  type VaultBackupInspectionView,
  type VaultCollisionChoice,
  type WorkspaceState,
} from "./ipc-types.js";
import { createMemoryExplorerViewController } from "./memory-explorer-view.js";
import { renderOpenExportAndCloudBackupCards } from "./vault-backup-view.js";
import {
  DaemonWebBridge,
  type WebDeviceAuthStartResponse,
  type WebStagedRestoreResponse,
} from "./web-bridge.js";
import {
  buildOverviewHealthSummaryModel,
  buildRoleScopedDiagnosticsModel,
  createBrowserHouseholdController,
  renderAuthLandingOrPickerView,
  renderBrowserOrganizerHandoffCard,
  renderHouseholdSourcesCard,
  renderOnboardingModeSetupCard,
  renderOverviewHealthSummaryCard,
  renderProfileSessionHeaderControls,
  renderStreamingVaultBackupsCard,
  renderUpdatesAndDiagnosticsPanel,
} from "./household-views.js";
import {
  createInitialDesktopOnboardingState,
  renderDesktopOnboardingWizard,
  type DesktopOnboardingWizardState,
} from "./onboarding-wizard.js";

declare global {
  interface Window {
    messagingConnector: MessagingConnectorBridge;
  }
}

const SAFE_QR_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;

const bridge = window.messagingConnector;

let currentState: AppUiState | null = null;
let currentWorkspaceState: WorkspaceState | null = null;
let activeView: DesktopNavView = { kind: "overview" };
const memoryExplorerView = createMemoryExplorerViewController({
  bridge,
  requestRender: () => {
    if (currentState) {
      render(currentState);
    }
  },
});
let lastRenderedViewKey: string | null = null;
const filterSearchByConnector = new Map<string, string>();
const formDrafts = new Map<string, Record<string, string | number | boolean>>();
const actionFeedbackByConnector = new Map<
  string,
  { tone: "ok" | "error"; message: string }
>();

interface PendingConfirmation {
  key: string;
  direction: ConnectorDirection;
  connectorId: string;
  action: UiActionButton;
}

let pendingConfirm: PendingConfirmation | null = null;
let selectedDiagScope = "all";
let lastDiagFilePath = "";
let lastDiagJson = "";
let uiTransientError: string | null = null;
let destinationCatalog: readonly DestinationCatalogItem[] | null = null;
let destinationCatalogLoading = false;
let destinationCatalogError: string | null = null;
let selectedCatalogDestinationId: string | null = null;
let addDestinationSubmitting = false;
let addDestinationError: string | null = null;
let vaultActionFeedback: { tone: "ok" | "error"; message: string } | null = null;
let mnevieAccountLoading = false;
let mnevieAccountFeedback: { tone: "ok" | "error"; message: string } | null = null;
let vaultBackupInspectResult: VaultBackupInspectionView | null = null;
let desktopOnboardingWizardState: DesktopOnboardingWizardState | null = null;
let desktopOnboardingDismissed = false;
let vaultExportPathDraft = "";
let vaultExportPasswordDraft = "";
let vaultRestorePathDraft = "";
let vaultRestorePasswordDraft = "";
let vaultRestoreConfirmOverwrite = false;
let vaultSwitchConfirmStranded = false;
let vaultSignOutDisposition: "lock_and_keep" | "wipe_local_copy" = "lock_and_keep";
let vaultSignOutConfirmWipe = false;
let vaultDeletePhraseDraft = "";
let vaultDeleteConfirmChecked = false;
let emailForwardingState: EmailForwardingUiState | null = null;
let emailForwardingLoading = false;
let emailForwardingHydrating = false;
let lastEmailForwardingHydrateFailedAt = 0;
let lastSeenEmailForwardingSummary: EmailForwardingSummary | null | undefined = undefined;
let emailForwardingFeedback: { tone: "ok" | "error"; message: string } | null = null;
let emailResendAcceptedDraft = false;
let emailExcludedSendersDraft = "";
let updaterActionInFlight = false;
let aiPermissionsState: AiPermissionsUiState | null = null;
let aiPermissionsLoading = false;
let aiPermissionsFeedback: { tone: "ok" | "error"; message: string } | null = null;
let lastIssuedLocalToken: IssuedLocalAppTokenView | null = null;
let newLocalAppClientIdDraft = "";
let newLocalAppNameDraft = "";
const newLocalAppCapsDraft = new Set<DesktopAppCapability>(["read_memories"]);
let evalParticipationState: DesktopEvalParticipationUiState | null = null;
let evalParticipationLoading = false;
let evalParticipationFeedback: { tone: "ok" | "error"; message: string } | null = null;

function reportAsyncUiError(err: unknown): void {
  uiTransientError = err instanceof Error ? err.message : String(err);
  if (currentState) {
    render(currentState);
    return;
  }
  const globalErr = document.getElementById("global-error-banner");
  if (globalErr) {
    globalErr.textContent = uiTransientError;
    globalErr.classList.remove("hidden");
  }
}

function handleBridgeStateUpdate(nextState: AppUiState): void {
  uiTransientError = null;
  render(nextState);
}

interface FocusSnapshot {
  focusKey: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

function captureFocusSnapshot(): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) {
    return null;
  }
  const focusKey = active.dataset["focusKey"];
  if (!focusKey) {
    return null;
  }
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  if (active instanceof HTMLInputElement) {
    try {
      selectionStart = active.selectionStart;
      selectionEnd = active.selectionEnd;
    } catch {
      selectionStart = null;
      selectionEnd = null;
    }
  }
  return { focusKey, selectionStart, selectionEnd };
}

function restoreFocusSnapshot(snapshot: FocusSnapshot | null): void {
  if (!snapshot) {
    return;
  }
  const allKeyed = document.querySelectorAll<HTMLElement>("[data-focus-key]");
  for (const el of allKeyed) {
    if (el.dataset["focusKey"] === snapshot.focusKey) {
      el.focus({ preventScroll: true });
      if (
        el instanceof HTMLInputElement &&
        snapshot.selectionStart !== null &&
        snapshot.selectionEnd !== null
      ) {
        try {
          el.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
        } catch {
          // Ignore selection restoration for non-text input types.
        }
      }
      break;
    }
  }
}

interface ScrollSnapshot {
  windowX: number;
  windowY: number;
  containers: Array<{ selector: string; index: number; scrollTop: number; scrollLeft: number }>;
}

function getNavViewKey(view: DesktopNavView): string {
  switch (view.kind) {
    case "connector":
      return `connector:${view.direction}:${view.id}`;
    case "filters":
      return `filters:${view.id}`;
    default:
      return view.kind;
  }
}

function captureScrollSnapshot(viewHost: HTMLElement | null): ScrollSnapshot {
  const windowX = typeof window.scrollX === "number" ? window.scrollX : 0;
  const windowY = typeof window.scrollY === "number" ? window.scrollY : 0;
  const containers: ScrollSnapshot["containers"] = [];
  if (viewHost && typeof viewHost.querySelectorAll === "function") {
    for (const selector of [".chat-list", "pre"]) {
      const nodes = viewHost.querySelectorAll<HTMLElement>(selector);
      for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index];
        if (!node) continue;
        if (node.scrollTop > 0 || node.scrollLeft > 0) {
          containers.push({
            selector,
            index,
            scrollTop: node.scrollTop,
            scrollLeft: node.scrollLeft,
          });
        }
      }
    }
  }
  return { windowX, windowY, containers };
}

function restoreScrollSnapshot(
  viewHost: HTMLElement | null,
  snapshot: ScrollSnapshot,
): void {
  if (viewHost && typeof viewHost.querySelectorAll === "function") {
    for (const entry of snapshot.containers) {
      const nodes = viewHost.querySelectorAll<HTMLElement>(entry.selector);
      const target = nodes[entry.index];
      if (target) {
        target.scrollTop = entry.scrollTop;
        target.scrollLeft = entry.scrollLeft;
      }
    }
  }
  if (typeof window.scrollTo === "function") {
    window.scrollTo(snapshot.windowX, snapshot.windowY);
  }
}

function isSameNavView(a: DesktopNavView, b: DesktopNavView): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "overview" && b.kind === "overview") {
    return true;
  }
  if (a.kind === "memory-explorer" && b.kind === "memory-explorer") {
    return true;
  }
  if (a.kind === "diagnostics" && b.kind === "diagnostics") {
    return true;
  }
  if (a.kind === "vault" && b.kind === "vault") {
    return true;
  }
  if (a.kind === "email-forwarding" && b.kind === "email-forwarding") {
    return true;
  }
  if (a.kind === "assistants" && b.kind === "assistants") {
    return true;
  }
  if (a.kind === "mcp" && b.kind === "mcp") {
    return true;
  }
  if (a.kind === "settings" && b.kind === "settings") {
    return true;
  }
  if (a.kind === "add-destination" && b.kind === "add-destination") {
    return true;
  }
  if (a.kind === "filters" && b.kind === "filters") {
    return a.id === b.id;
  }
  if (a.kind === "connector" && b.kind === "connector") {
    return a.direction === b.direction && a.id === b.id;
  }
  return false;
}

function navigateTo(view: DesktopNavView): void {
  if (view.kind === "memory-explorer") {
    activeView = view;
    pendingConfirm = null;
    uiTransientError = null;
    if (currentState) {
      render(currentState);
    }
    void memoryExplorerView.open();
    return;
  }
  if (view.kind === "add-destination") {
    void openAddDestinationView();
    return;
  }
  if (view.kind === "email-forwarding") {
    void openEmailForwardingView();
    return;
  }
  if (view.kind === "assistants") {
    void openAssistantsView();
    return;
  }
  if (view.kind === "mcp" || view.kind === "settings") {
    void openMcpView();
    return;
  }
  if (view.kind === "diagnostics") {
    void openDiagnosticsView();
    return;
  }
  if (view.kind === "vault") {
    void openVaultView();
    return;
  }
  activeView = view;
  pendingConfirm = null;
  uiTransientError = null;
  if (currentState) {
    render(currentState);
  }
}

async function openEmailForwardingView(): Promise<void> {
  activeView = { kind: "email-forwarding" };
  pendingConfirm = null;
  uiTransientError = null;
  emailForwardingFeedback = null;
  emailForwardingLoading = true;
  if (currentState) {
    render(currentState);
  }
  try {
    const api = bridge.emailForwarding;
    if (api) {
      const res = await api.getState();
      if (res.data) {
        emailForwardingState = res.data;
        emailExcludedSendersDraft = res.data.excludedSenders.join(", ");
      }
      if (!res.ok && res.errorMessage) {
        emailForwardingFeedback = { tone: "error", message: res.errorMessage };
      }
    }
  } catch (err) {
    emailForwardingFeedback = {
      tone: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    emailForwardingLoading = false;
    if (currentState) {
      render(currentState);
    }
  }
}

async function openAssistantsView(): Promise<void> {
  activeView = { kind: "assistants" };
  pendingConfirm = null;
  uiTransientError = null;
  if (currentState) {
    render(currentState);
  }
  const api = bridge?.externalAssistants;
  if (api && !cachedExternalAssistantsState && !loadingExternalAssistantsState) {
    loadingExternalAssistantsState = true;
    if (currentState) {
      render(currentState);
    }
    try {
      cachedExternalAssistantsState = await api.getState();
    } catch {
      // ignore transient IPC errors
    } finally {
      loadingExternalAssistantsState = false;
      if (currentState) {
        render(currentState);
      }
    }
  }
}

async function openMcpView(): Promise<void> {
  activeView = { kind: "mcp" };
  pendingConfirm = null;
  uiTransientError = null;
  aiPermissionsFeedback = null;
  aiPermissionsLoading = true;
  if (currentState) {
    render(currentState);
  }
  try {
    const api = bridge.aiPermissions;
    const permsRes = api ? await api.getState() : null;
    if (permsRes) {
      aiPermissionsState = permsRes.data;
      if (!permsRes.ok && permsRes.errorMessage) {
        aiPermissionsFeedback = { tone: "error", message: permsRes.errorMessage };
      }
    }
  } catch (err) {
    aiPermissionsFeedback = {
      tone: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    aiPermissionsLoading = false;
    if (currentState) {
      render(currentState);
    }
  }
}

async function openDiagnosticsView(): Promise<void> {
  activeView = { kind: "diagnostics" };
  pendingConfirm = null;
  uiTransientError = null;
  evalParticipationFeedback = null;
  evalParticipationLoading = Boolean(bridge.evalParticipation);
  if (currentState) {
    render(currentState);
  }
  try {
    const evalApi = bridge.evalParticipation;
    const evalRes = evalApi ? await evalApi.getState() : null;
    if (evalRes) {
      if (evalRes.data) {
        evalParticipationState = evalRes.data;
      }
      if (!evalRes.ok && evalRes.errorMessage) {
        evalParticipationFeedback = { tone: "error", message: evalRes.errorMessage };
      }
    }
  } catch (err) {
    evalParticipationFeedback = {
      tone: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    evalParticipationLoading = false;
    if (currentState) {
      render(currentState);
    }
  }
}

async function openVaultView(): Promise<void> {
  activeView = { kind: "vault" };
  pendingConfirm = null;
  uiTransientError = null;
  if (currentState) {
    render(currentState);
  }
}

async function openAddDestinationView(): Promise<void> {
  activeView = { kind: "add-destination" };
  pendingConfirm = null;
  uiTransientError = null;
  addDestinationError = null;
  destinationCatalogError = null;
  destinationCatalogLoading = true;
  if (currentState) {
    render(currentState);
  }

  try {
    const listCatalog = bridge.destinations?.listCatalog;
    const catalog = typeof listCatalog === "function" ? await listCatalog() : [];
    destinationCatalog = catalog;
    destinationCatalogLoading = false;
    const stillExists = catalog.some((item) => item.id === selectedCatalogDestinationId);
    if (!stillExists) {
      const preferred = catalog.find((item) => item.available) ?? catalog[0] ?? null;
      selectedCatalogDestinationId = preferred ? preferred.id : null;
    }
  } catch (err) {
    destinationCatalogLoading = false;
    destinationCatalogError = err instanceof Error ? err.message : String(err);
  }

  if (currentState) {
    render(currentState);
  }
}

function setTextById(id: string, value: string): void {
  const el = document.getElementById(id);
  if (el) {
    el.textContent = value;
  }
}

function createBadge(status: string, label: string): HTMLElement {
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.setAttribute("data-status", status);
  badge.textContent = label;
  return badge;
}

function slotStatusText(slot: ConnectorSlotState): { status: string; label: string } {
  if (slot.snapshot) {
    return {
      status: slot.snapshot.status,
      label: slot.snapshot.statusLabel,
    };
  }
  if (!slot.enabled) {
    return { status: "disconnected", label: "Disabled" };
  }
  return { status: "unavailable", label: "Unavailable" };
}

function createActionButton(
  direction: ConnectorDirection,
  connectorId: string,
  action: UiActionButton,
  confirmContextKey: string,
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn";
  if (action.variant === "primary") {
    btn.classList.add("primary");
  } else if (action.variant === "danger") {
    btn.classList.add("danger");
  }
  btn.textContent = action.label;
  btn.disabled = Boolean(action.disabled);
  btn.dataset["focusKey"] = `action:${confirmContextKey}:${action.actionId}`;
  btn.addEventListener("click", () => {
    if (action.confirmPrompt) {
      pendingConfirm = {
        key: `${direction}:${connectorId}:${confirmContextKey}:${action.actionId}`,
        direction,
        connectorId,
        action,
      };
      if (currentState) {
        render(currentState);
      }
      return;
    }
    void executeConnectorAction(direction, connectorId, action.actionId, action.payload);
  });
  return btn;
}

async function executeConnectorAction(
  direction: ConnectorDirection,
  connectorId: string,
  actionId: string,
  payload?: Record<string, unknown>,
  clearDraftKey?: string,
): Promise<ConnectorActionResult> {
  const feedbackKey = `${direction}:${connectorId}`;
  try {
    const res = await bridge.invokeAction(direction, connectorId, actionId, payload);
    if (res.ok) {
      if (clearDraftKey) {
        formDrafts.delete(clearDraftKey);
      }
      actionFeedbackByConnector.delete(feedbackKey);
    } else {
      actionFeedbackByConnector.set(feedbackKey, {
        tone: "error",
        message: res.errorMessage ?? res.errorCode ?? "Action failed.",
      });
    }
    const nextState = await bridge.getState();
    render(nextState);
    return res;
  } catch (err) {
    actionFeedbackByConnector.set(feedbackKey, {
      tone: "error",
      message: err instanceof Error ? err.message : String(err),
    });
    if (currentState) {
      render(currentState);
    }
    return {
      ok: false,
      errorCode: "action_invoke_failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

function renderInlineConfirmationBanner(confirm: PendingConfirmation): HTMLElement {
  const banner = document.createElement("div");
  banner.className = "banner danger";
  banner.setAttribute("role", "alertdialog");
  banner.setAttribute("aria-label", "Confirm action");

  const title = document.createElement("div");
  title.className = "banner-title";
  title.textContent = `Confirm: ${confirm.action.label}`;

  const body = document.createElement("div");
  body.className = "banner-body";
  body.textContent = confirm.action.confirmPrompt ?? "Are you sure you want to continue?";

  const actions = document.createElement("div");
  actions.className = "banner-actions";

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = confirm.action.variant === "primary" ? "btn primary" : "btn danger";
  confirmBtn.textContent = confirm.action.label;
  confirmBtn.dataset["focusKey"] = `confirm-yes:${confirm.key}`;
  confirmBtn.addEventListener("click", () => {
    const target = confirm;
    pendingConfirm = null;
    void executeConnectorAction(
      target.direction,
      target.connectorId,
      target.action.actionId,
      target.action.payload,
    );
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.dataset["focusKey"] = `confirm-no:${confirm.key}`;
  cancelBtn.addEventListener("click", () => {
    pendingConfirm = null;
    if (currentState) {
      render(currentState);
    }
  });

  actions.append(confirmBtn, cancelBtn);
  banner.append(title, body, actions);
  return banner;
}

function syncEmailForwardingSummary(state: AppUiState): void {
  if (state.emailForwardingSummary === undefined) {
    return;
  }
  const nextSummary = state.emailForwardingSummary;
  if (nextSummary === null) {
    if (lastSeenEmailForwardingSummary) {
      emailForwardingState = null;
      lastEmailForwardingHydrateFailedAt = 0;
    }
    lastSeenEmailForwardingSummary = null;
    return;
  }
  const summaryChanged =
    !lastSeenEmailForwardingSummary ||
    lastSeenEmailForwardingSummary.signedIn !== nextSummary.signedIn ||
    lastSeenEmailForwardingSummary.enabled !== nextSummary.enabled ||
    lastSeenEmailForwardingSummary.paused !== nextSummary.paused ||
    lastSeenEmailForwardingSummary.status !== nextSummary.status ||
    lastSeenEmailForwardingSummary.forwardingAddress !== nextSummary.forwardingAddress ||
    lastSeenEmailForwardingSummary.usedToday !== nextSummary.usedToday ||
    lastSeenEmailForwardingSummary.dailyCap !== nextSummary.dailyCap ||
    lastSeenEmailForwardingSummary.lastEmailReceivedAt !== nextSummary.lastEmailReceivedAt;
  lastSeenEmailForwardingSummary = nextSummary;
  if (summaryChanged && emailForwardingState) {
    const prevAddr = emailForwardingState.forwardingAddress;
    emailForwardingState = {
      ...emailForwardingState,
      signedIn: nextSummary.signedIn,
      enabled: nextSummary.enabled,
      paused: nextSummary.paused,
      dailyCap: nextSummary.dailyCap,
      quotaMeter: {
        ...emailForwardingState.quotaMeter,
        used: nextSummary.usedToday,
        limit: nextSummary.dailyCap,
        remaining: Math.max(0, nextSummary.dailyCap - nextSummary.usedToday),
      },
      forwardingAddress: nextSummary.forwardingAddress
        ? {
            id: prevAddr?.id ?? "summary",
            forwardingAddress: nextSummary.forwardingAddress,
            status:
              nextSummary.status === "active"
                ? "active"
                : nextSummary.status === "paused"
                  ? "paused"
                  : "disabled",
            excludedSenders: prevAddr?.excludedSenders ?? emailForwardingState.excludedSenders,
            dailyCap: nextSummary.dailyCap,
            processedCountToday: nextSummary.usedToday,
            processedCountDate: prevAddr?.processedCountDate ?? null,
            resendRetentionAcceptedAt:
              prevAddr?.resendRetentionAcceptedAt ?? emailForwardingState.resendRetentionAcceptedAt,
            lastEmailReceivedAt: nextSummary.lastEmailReceivedAt,
            rotatedAt: prevAddr?.rotatedAt ?? null,
          }
        : null,
    };
  }
}

function maybeHydrateEmailForwarding(state: AppUiState): void {
  if (emailForwardingState !== null || emailForwardingHydrating) {
    return;
  }
  const api = bridge.emailForwarding;
  if (!api || typeof api.getState !== "function") {
    return;
  }
  const signedInLikely =
    state.mnevieAccount?.status === "authenticated" ||
    state.emailForwardingSummary?.signedIn === true;
  if (!signedInLikely) {
    return;
  }
  if (
    lastEmailForwardingHydrateFailedAt > 0 &&
    Date.now() - lastEmailForwardingHydrateFailedAt < 15_000
  ) {
    return;
  }
  emailForwardingHydrating = true;
  void api
    .getState()
    .then((res) => {
      if (res.data) {
        emailForwardingState = res.data;
        emailExcludedSendersDraft = res.data.excludedSenders.join(", ");
        lastEmailForwardingHydrateFailedAt = 0;
        if (currentState) {
          render(currentState);
        }
      } else {
        lastEmailForwardingHydrateFailedAt = Date.now();
      }
    })
    .catch(() => {
      lastEmailForwardingHydrateFailedAt = Date.now();
    })
    .finally(() => {
      emailForwardingHydrating = false;
    });
}

function renderSidebar(state: AppUiState): void {
  setTextById("brand-title", state.appName);
  setTextById("sidebar-meta", `v${state.appVersion} · ${state.platform}`);

  const navList = document.getElementById("nav-list");
  if (!navList) {
    return;
  }

  const fragment = document.createDocumentFragment();

  const overviewBtn = document.createElement("button");
  overviewBtn.type = "button";
  overviewBtn.className = "nav-item";
  overviewBtn.dataset["focusKey"] = "nav:overview";
  if (isSameNavView(activeView, { kind: "overview" })) {
    overviewBtn.classList.add("active");
  }
  overviewBtn.textContent = "Overview";
  overviewBtn.addEventListener("click", () => navigateTo({ kind: "overview" }));
  fragment.appendChild(overviewBtn);

  const memoryExplorerBtn = document.createElement("button");
  memoryExplorerBtn.type = "button";
  memoryExplorerBtn.className = "nav-item";
  memoryExplorerBtn.dataset["focusKey"] = "nav:memory-explorer";
  if (isSameNavView(activeView, { kind: "memory-explorer" })) {
    memoryExplorerBtn.classList.add("active");
  }
  memoryExplorerBtn.textContent = "Memory Explorer";
  memoryExplorerBtn.addEventListener("click", () => navigateTo({ kind: "memory-explorer" }));
  fragment.appendChild(memoryExplorerBtn);

  const appendConnectorGroup = (
    heading: string,
    direction: ConnectorDirection,
    slots: readonly ConnectorSlotState[],
    alwaysShowHeading = false,
  ): void => {
    if (slots.length === 0 && !alwaysShowHeading) {
      return;
    }
    const label = document.createElement("div");
    label.className = "nav-section-label";
    label.textContent = heading;
    fragment.appendChild(label);

    for (const slot of slots) {
      const id = slot.manifest.id;
      const view: DesktopNavView = { kind: "connector", direction, id };
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nav-item";
      btn.dataset["focusKey"] = `nav:${direction}:${id}`;
      if (isSameNavView(activeView, view)) {
        btn.classList.add("active");
      }

      const left = document.createElement("span");
      left.className = "nav-dot-wrap";
      const dot = document.createElement("span");
      dot.className = "dot";
      const st = slotStatusText(slot);
      dot.setAttribute("data-status", st.status);
      const nameSpan = document.createElement("span");
      nameSpan.className = "nav-label-text";
      nameSpan.textContent = slot.manifest.displayName;
      left.append(dot, nameSpan);
      btn.appendChild(left);

      if (!slot.available) {
        const pill = document.createElement("span");
        pill.className = "count-pill";
        pill.textContent = slot.enabled ? slot.manifest.platforms.join("/") : "off";
        btn.appendChild(pill);
      }

      btn.addEventListener("click", () => navigateTo(view));
      fragment.appendChild(btn);
    }
  };

  appendConnectorGroup("Incoming", "incoming", state.incoming);

  const emailNavBtn = document.createElement("button");
  emailNavBtn.type = "button";
  emailNavBtn.className = "nav-item";
  emailNavBtn.dataset["focusKey"] = "nav:email-forwarding";
  if (isSameNavView(activeView, { kind: "email-forwarding" })) {
    emailNavBtn.classList.add("active");
  }
  const emailLeft = document.createElement("span");
  emailLeft.className = "nav-dot-wrap";
  const emailDot = document.createElement("span");
  emailDot.className = "dot";
  const emailEnabled =
    emailForwardingState?.enabled ?? state.emailForwardingSummary?.enabled ?? false;
  const emailPaused =
    emailForwardingState?.paused ?? state.emailForwardingSummary?.paused ?? false;
  const emailDotStatus = emailEnabled
    ? emailPaused
      ? "paused"
      : "connected"
    : "disconnected";
  emailDot.setAttribute("data-status", emailDotStatus);
  const emailLabel = document.createElement("span");
  emailLabel.className = "nav-label-text";
  emailLabel.textContent = "Email Forwarding";
  emailLeft.append(emailDot, emailLabel);
  emailNavBtn.appendChild(emailLeft);
  if (state.brainStatus?.emailQuota) {
    const qPill = document.createElement("span");
    qPill.className = "count-pill";
    qPill.textContent = `${state.brainStatus.emailQuota.used}/${state.brainStatus.emailQuota.limit}`;
    emailNavBtn.appendChild(qPill);
  }
  emailNavBtn.addEventListener("click", () => navigateTo({ kind: "email-forwarding" }));
  fragment.appendChild(emailNavBtn);

  appendConnectorGroup("Outgoing", "outgoing", state.outgoing, true);

  const addDestBtn = document.createElement("button");
  addDestBtn.type = "button";
  addDestBtn.className = "nav-item nav-add-btn";
  addDestBtn.dataset["focusKey"] = "nav:add-destination";
  if (isSameNavView(activeView, { kind: "add-destination" })) {
    addDestBtn.classList.add("active");
  }
  addDestBtn.textContent = "+ Add destination";
  addDestBtn.addEventListener("click", () => {
    void openAddDestinationView();
  });
  fragment.appendChild(addDestBtn);

  const appLabel = document.createElement("div");
  appLabel.className = "nav-section-label";
  appLabel.textContent = "App";
  fragment.appendChild(appLabel);

  const vaultBtn = document.createElement("button");
  vaultBtn.type = "button";
  vaultBtn.className = "nav-item";
  vaultBtn.dataset["focusKey"] = "nav:vault";
  if (isSameNavView(activeView, { kind: "vault" })) {
    vaultBtn.classList.add("active");
  }
  vaultBtn.textContent = "Vault & Account";
  vaultBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
  fragment.appendChild(vaultBtn);

  const assistantsBtn = document.createElement("button");
  assistantsBtn.type = "button";
  assistantsBtn.className = "nav-item";
  assistantsBtn.dataset["focusKey"] = "nav:assistants";
  if (isSameNavView(activeView, { kind: "assistants" })) {
    assistantsBtn.classList.add("active");
  }
  assistantsBtn.textContent = "AI Assistants";
  assistantsBtn.addEventListener("click", () => navigateTo({ kind: "assistants" }));
  fragment.appendChild(assistantsBtn);

  const mcpBtn = document.createElement("button");
  mcpBtn.type = "button";
  mcpBtn.className = "nav-item";
  mcpBtn.dataset["focusKey"] = "nav:mcp";
  if (isSameNavView(activeView, { kind: "mcp" }) || isSameNavView(activeView, { kind: "settings" })) {
    mcpBtn.classList.add("active");
  }
  mcpBtn.textContent = "MCP";
  mcpBtn.addEventListener("click", () => navigateTo({ kind: "mcp" }));
  fragment.appendChild(mcpBtn);

  const diagBtn = document.createElement("button");
  diagBtn.type = "button";
  diagBtn.className = "nav-item";
  diagBtn.dataset["focusKey"] = "nav:diagnostics";
  if (isSameNavView(activeView, { kind: "diagnostics" })) {
    diagBtn.classList.add("active");
  }
  diagBtn.textContent = "Updates & Diagnostics";
  diagBtn.addEventListener("click", () => navigateTo({ kind: "diagnostics" }));
  fragment.appendChild(diagBtn);

  navList.replaceChildren(fragment);
}

function getRouteStatusBadge(
  route: RouteStatusView,
  state?: AppUiState,
): { status: string; label: string } {
  if (!route.enabled) {
    return { status: "paused", label: "Paused" };
  }
  const incomingSlot = state?.incoming.find((s) => s.manifest.id === route.incomingId);
  if (incomingSlot?.snapshot?.status === "paused") {
    return { status: "paused", label: "Paused" };
  }
  if (route.lastError) {
    return { status: "error", label: "Degraded" };
  }
  return { status: "ok", label: "Active" };
}

function formatShortRouteTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return iso;
  }
  return `${new Date(parsed).toISOString().slice(11, 19)} UTC`;
}

function truncateRouteError(err: string, maxLen = 48): string {
  return err.length <= maxLen ? err : `${err.slice(0, maxLen)}...`;
}

function resolveEmailForwardingRouteModel(state: AppUiState): {
  outgoingLabel: string;
  badgeStatus: string;
  badgeLabel: string;
  checked: boolean;
  provisioned: boolean;
  usedToday: number;
  dailyCap: number;
  lastEmailReceivedAt: string | null;
} {
  const ef = emailForwardingState;
  const summary = state.emailForwardingSummary;
  const outgoingLabel =
    state.brainStatus?.authorityMode === "desktop_primary"
      ? "Local Brain Vault"
      : "Mnevie Cloud";
  const forwardingAddress =
    ef?.forwardingAddress?.forwardingAddress ?? summary?.forwardingAddress ?? null;
  const provisioned = Boolean(forwardingAddress);

  let badgeStatus = "disconnected";
  let badgeLabel = "Not Configured";
  let checked = false;

  if (ef) {
    if (ef.enabled && !ef.paused) {
      badgeStatus = "ok";
      badgeLabel = "Active";
      checked = true;
    } else if (ef.enabled && ef.paused) {
      badgeStatus = "paused";
      badgeLabel = "Paused";
    } else if (provisioned) {
      badgeStatus = "disconnected";
      badgeLabel = "Disabled";
    }
  } else if (summary) {
    if (summary.status === "active" || (summary.enabled && !summary.paused)) {
      badgeStatus = "ok";
      badgeLabel = "Active";
      checked = true;
    } else if (summary.status === "paused" || (summary.enabled && summary.paused)) {
      badgeStatus = "paused";
      badgeLabel = "Paused";
    } else if (summary.status === "disabled" || provisioned) {
      badgeStatus = "disconnected";
      badgeLabel = "Disabled";
    }
  }

  const usedToday =
    ef?.quotaMeter.used ?? summary?.usedToday ?? state.brainStatus?.emailQuota?.used ?? 0;
  const dailyCap =
    ef?.quotaMeter.limit ??
    ef?.dailyCap ??
    summary?.dailyCap ??
    state.brainStatus?.emailQuota?.limit ??
    150;
  const lastEmailReceivedAt =
    ef?.forwardingAddress?.lastEmailReceivedAt ?? summary?.lastEmailReceivedAt ?? null;

  return {
    outgoingLabel,
    badgeStatus,
    badgeLabel,
    checked,
    provisioned,
    usedToday,
    dailyCap,
    lastEmailReceivedAt,
  };
}

function renderEmailForwardingRouteRow(
  state: AppUiState,
  includeOutgoingColumn: boolean,
  includeConfigureColumn: boolean,
): HTMLElement {
  const model = resolveEmailForwardingRouteModel(state);
  const tr = document.createElement("tr");

  const tdIn = document.createElement("td");
  tdIn.textContent = "Email Forwarding";
  tr.appendChild(tdIn);

  if (includeOutgoingColumn) {
    const tdOut = document.createElement("td");
    tdOut.textContent = model.outgoingLabel;
    tr.appendChild(tdOut);
  }

  const tdStatus = document.createElement("td");
  tdStatus.appendChild(createBadge(model.badgeStatus, model.badgeLabel));
  tr.appendChild(tdStatus);

  const tdQ = document.createElement("td");
  tdQ.textContent = "—";
  tr.appendChild(tdQ);

  const tdDel = document.createElement("td");
  const delMain = document.createElement("div");
  delMain.textContent = `${model.usedToday} / ${model.dailyCap} today`;
  tdDel.appendChild(delMain);
  if (model.lastEmailReceivedAt) {
    const timeMeta = document.createElement("div");
    timeMeta.className = "route-sub";
    timeMeta.textContent = `Last: ${formatShortRouteTimestamp(model.lastEmailReceivedAt)}`;
    tdDel.appendChild(timeMeta);
  }
  tr.appendChild(tdDel);

  const tdToggle = document.createElement("td");
  const label = document.createElement("label");
  label.className = "route-switch";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.setAttribute("role", "switch");
  checkbox.setAttribute("aria-label", "Enable Email Forwarding");
  checkbox.checked = model.checked;
  checkbox.dataset["focusKey"] = "route:email-forwarding:toggle";
  checkbox.addEventListener("change", () => {
    if (!model.provisioned) {
      checkbox.checked = false;
      navigateTo({ kind: "email-forwarding" });
      return;
    }
    const api = bridge.emailForwarding;
    if (!api) {
      if (currentState) {
        render(currentState);
      }
      reportAsyncUiError(new Error("Email forwarding bridge is unavailable."));
      return;
    }
    const nextStatus = checkbox.checked ? "active" : "paused";
    void api
      .update({ status: nextStatus })
      .then((res) => {
        if (res.ok && res.data) {
          emailForwardingState = res.data;
          emailExcludedSendersDraft = res.data.excludedSenders.join(", ");
          if (currentState) {
            render(currentState);
          }
          return;
        }
        if (currentState) {
          render(currentState);
        }
        reportAsyncUiError(
          new Error(
            res.errorMessage ?? res.errorCode ?? "Failed to update Email Forwarding status.",
          ),
        );
      })
      .catch((err) => {
        reportAsyncUiError(err);
      });
  });
  const stateText = document.createElement("span");
  stateText.className = "sub";
  stateText.textContent = model.checked ? "On" : "Off";
  label.append(checkbox, stateText);
  tdToggle.appendChild(label);
  tr.appendChild(tdToggle);

  if (includeConfigureColumn) {
    const tdConfig = document.createElement("td");
    const configBtn = document.createElement("button");
    configBtn.type = "button";
    configBtn.className = "btn";
    configBtn.textContent = "Configure";
    configBtn.dataset["focusKey"] = "route-configure:email-forwarding";
    configBtn.setAttribute("aria-label", "Configure Email Forwarding");
    configBtn.addEventListener("click", () => {
      navigateTo({ kind: "email-forwarding" });
    });
    tdConfig.appendChild(configBtn);
    tr.appendChild(tdConfig);
  }

  return tr;
}

function renderRoutesTable(
  routes: readonly RouteStatusView[],
  state: AppUiState,
  options: {
    includeOutgoingColumn: boolean;
    includeConfigureColumn?: boolean;
    includeEmailForwardingRow?: boolean;
    focusKeyPrefix: string;
    emptyText?: string;
  },
): HTMLElement {
  if (routes.length === 0 && !options.includeEmailForwardingRow) {
    const empty = document.createElement("div");
    empty.className = "sub";
    empty.style.marginTop = "8px";
    empty.textContent = options.emptyText ?? "No routes configured.";
    return empty;
  }

  const nameMap = new Map<string, string>();
  for (const s of state.incoming) nameMap.set(`incoming:${s.manifest.id}`, s.manifest.displayName);
  for (const s of state.outgoing) nameMap.set(`outgoing:${s.manifest.id}`, s.manifest.displayName);

  const includeConfigureColumn = Boolean(options.includeConfigureColumn);
  const table = document.createElement("table");
  table.className = "ui-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  const columns = options.includeOutgoingColumn
    ? includeConfigureColumn
      ? ["Incoming", "Outgoing", "Status", "Queue", "Delivered", "Enabled", "Configure"]
      : ["Incoming", "Outgoing", "Status", "Queue", "Delivered", "Enabled"]
    : includeConfigureColumn
      ? ["Incoming", "Status", "Queue", "Delivered", "Enabled", "Configure"]
      : ["Incoming", "Status", "Queue", "Delivered", "Enabled"];
  for (const col of columns) {
    const th = document.createElement("th");
    th.textContent = col;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  for (const route of routes) {
    const tr = document.createElement("tr");
    const inName = nameMap.get(`incoming:${route.incomingId}`) ?? route.incomingId;
    const outName = nameMap.get(`outgoing:${route.outgoingId}`) ?? route.outgoingId;

    const tdIn = document.createElement("td");
    tdIn.textContent = inName;
    tr.appendChild(tdIn);

    if (options.includeOutgoingColumn) {
      const tdOut = document.createElement("td");
      tdOut.textContent = outName;
      tr.appendChild(tdOut);
    }

    const tdStatus = document.createElement("td");
    const badgeInfo = getRouteStatusBadge(route, state);
    tdStatus.appendChild(createBadge(badgeInfo.status, badgeInfo.label));
    tr.appendChild(tdStatus);

    const tdQ = document.createElement("td");
    const qMain = document.createElement("div");
    qMain.textContent = String(route.queuedEvents);
    tdQ.appendChild(qMain);
    if (route.droppedEvents > 0 || route.failedDeliveries > 0) {
      const qMeta = document.createElement("div");
      qMeta.className = "route-sub";
      const parts: string[] = [];
      if (route.droppedEvents > 0) {
        parts.push(`${route.droppedEvents} dropped`);
      }
      if (route.failedDeliveries > 0) {
        parts.push(`${route.failedDeliveries} failed`);
      }
      qMeta.textContent = parts.join(" · ");
      tdQ.appendChild(qMeta);
    }
    tr.appendChild(tdQ);

    const tdDel = document.createElement("td");
    const delMain = document.createElement("div");
    delMain.textContent = String(route.deliveredEvents);
    tdDel.appendChild(delMain);
    if (route.lastError) {
      const errMeta = document.createElement("div");
      errMeta.className = "route-sub route-error";
      errMeta.textContent = truncateRouteError(route.lastError);
      tdDel.appendChild(errMeta);
    } else if (route.lastDeliveredAtIso) {
      const timeMeta = document.createElement("div");
      timeMeta.className = "route-sub";
      timeMeta.textContent = `Last: ${formatShortRouteTimestamp(route.lastDeliveredAtIso)}`;
      tdDel.appendChild(timeMeta);
    }
    tr.appendChild(tdDel);

    const tdToggle = document.createElement("td");
    const label = document.createElement("label");
    label.className = "route-switch";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.setAttribute("role", "switch");
    checkbox.setAttribute("aria-label", `Enable route from ${inName} to ${outName}`);
    checkbox.checked = route.enabled;
    checkbox.dataset["focusKey"] = `${options.focusKeyPrefix}:${route.incomingId}:${route.outgoingId}`;
    checkbox.addEventListener("change", () => {
      void bridge.routes
        .setEnabled(route.incomingId, route.outgoingId, checkbox.checked)
        .then(handleBridgeStateUpdate)
        .catch(reportAsyncUiError);
    });
    const stateText = document.createElement("span");
    stateText.className = "sub";
    stateText.textContent = route.enabled ? "On" : "Off";
    label.append(checkbox, stateText);
    tdToggle.appendChild(label);
    tr.appendChild(tdToggle);

    if (includeConfigureColumn) {
      const tdConfig = document.createElement("td");
      const configBtn = document.createElement("button");
      configBtn.type = "button";
      configBtn.className = "btn";
      configBtn.textContent = "Configure";
      configBtn.dataset["focusKey"] = `route-configure:${route.incomingId}:${route.outgoingId}`;
      configBtn.setAttribute("aria-label", `Configure ${inName}`);
      configBtn.addEventListener("click", () => {
        navigateTo({ kind: "connector", direction: "incoming", id: route.incomingId });
      });
      tdConfig.appendChild(configBtn);
      tr.appendChild(tdConfig);
    }

    tbody.appendChild(tr);
  }

  if (options.includeEmailForwardingRow) {
    tbody.appendChild(
      renderEmailForwardingRouteRow(
        state,
        options.includeOutgoingColumn,
        includeConfigureColumn,
      ),
    );
  }

  table.appendChild(tbody);
  return table;
}

function renderRoutesSection(
  routes: readonly RouteStatusView[],
  state: AppUiState,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";

  const h2 = document.createElement("h2");
  h2.textContent = "Routes";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = "Active message delivery paths from incoming sources to outgoing destinations.";
  card.append(h2, sub);
  card.appendChild(
    renderRoutesTable(routes, state, {
      includeOutgoingColumn: true,
      includeConfigureColumn: true,
      includeEmailForwardingRow: true,
      focusKeyPrefix: "route",
    }),
  );
  return card;
}

function renderOutgoingRoutesCard(
  state: AppUiState,
  outgoingId: string,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";

  const h2 = document.createElement("h2");
  h2.textContent = "Routing";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = "Control which incoming sources deliver messages to this destination.";
  card.append(h2, sub);

  const destRoutes = state.routes.filter((r) => r.outgoingId === outgoingId);
  card.appendChild(
    renderRoutesTable(destRoutes, state, {
      includeOutgoingColumn: false,
      focusKeyPrefix: "dest-route",
      emptyText: "No incoming sources configured for this destination.",
    }),
  );
  return card;
}

function getBrokerConnectionBadge(
  brainStatus: BrainRuntimeUiStatus,
): { status: string; label: string } {
  switch (brainStatus.connectionStatus) {
    case "connected":
      return { status: "connected", label: "Connected" };
    case "reconnecting":
      return {
        status: "reconnecting",
        label: `Reconnecting (attempt ${Math.max(1, brainStatus.reconnectAttempt)})`,
      };
    case "connecting":
      return { status: "connecting", label: "Connecting" };
    case "offline":
      return { status: "reconnecting", label: "Offline" };
    case "forced_update_required":
      return { status: "update_required", label: "Update Required (426)" };
    case "disconnected":
    default:
      return { status: "disconnected", label: "Disconnected" };
  }
}

function getLeaseStateBadge(
  brainStatus: BrainRuntimeUiStatus,
): { status: string; label: string } {
  switch (brainStatus.leaseState) {
    case "online_lease_held":
      return { status: "connected", label: "Active Writer" };
    case "offline_lease_unverified":
      return { status: "reconnecting", label: "Offline Unverified" };
    case "confirmed_another_holder":
      return { status: "takeover_displaced", label: "Another Device Holds Lease" };
    case "paused_by_user":
      if (brainStatus.lowDiskSpace) {
        return { status: "paused", label: "Paused (Low Disk)" };
      }
      return {
        status: "paused",
        label:
          brainStatus.pauseMode === "paused_all"
            ? "Paused (Everything)"
            : "Paused (Processing)",
      };
    case "forced_update_required":
      return { status: "update_required", label: "Update Required" };
    case "accountless_local":
    default:
      return { status: "ok", label: "Local Only" };
  }
}

function renderBrainGlobalBanners(brainStatus: BrainRuntimeUiStatus | undefined): HTMLElement[] {
  if (!brainStatus) {
    return [];
  }
  const banners: HTMLElement[] = [];

  if (brainStatus.forcedUpdate || brainStatus.leaseState === "forced_update_required") {
    const banner = document.createElement("div");
    banner.className = "banner danger";
    banner.setAttribute("role", "alert");
    banner.dataset["brainBanner"] = "forced-update-426";

    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = "Update Required (426)";

    const body = document.createElement("div");
    body.className = "banner-body";
    const minVer = brainStatus.forcedUpdate?.minSupportedVersion ?? "latest";
    const reason =
      brainStatus.forcedUpdate?.reason ??
      "This version of Mnevie Brain must be updated before syncing.";
    body.textContent = `Minimum supported version: ${minVer}. ${reason}`;

    const actions = document.createElement("div");
    actions.className = "banner-actions";
    const updateBtn = document.createElement("button");
    updateBtn.type = "button";
    updateBtn.className = "btn primary";
    updateBtn.textContent = "Check for Updates";
    updateBtn.dataset["focusKey"] = "brain:forced-update-check";
    updateBtn.addEventListener("click", () => {
      void bridge.checkForUpdates().then(handleBridgeStateUpdate).catch(reportAsyncUiError);
    });
    actions.appendChild(updateBtn);
    banner.append(title, body, actions);
    banners.push(banner);
  }

  if (brainStatus.leaseState === "confirmed_another_holder") {
    const banner = document.createElement("div");
    banner.className = "banner danger";
    banner.setAttribute("role", "alert");
    banner.dataset["brainBanner"] = "another-holder";

    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = "Another Device Holds the Writer Lease";

    const body = document.createElement("div");
    body.className = "banner-body";
    const holder = brainStatus.holderDeviceLabel ?? "Another device";
    body.textContent = `${holder} holds the active writer lease. Capture and processing are stopped; this Vault is read-only.`;
    banner.append(title, body);
    banners.push(banner);
  }

  if (brainStatus.lowDiskSpace) {
    const banner = document.createElement("div");
    banner.className = "banner warn";
    banner.setAttribute("role", "alert");
    banner.dataset["brainBanner"] = "low-disk-space";

    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = "Low Disk Space — Capture Paused";

    const body = document.createElement("div");
    body.className = "banner-body";
    body.textContent =
      brainStatus.systemWarningMessage ??
      "Disk space is critically low. Capture paused safely at last durable commit without deleting queued evidence.";
    banner.append(title, body);
    banners.push(banner);
  }

  if (brainStatus.emailQuota && (brainStatus.emailQuota.warning || brainStatus.emailQuota.exceeded)) {
    const banner = document.createElement("div");
    banner.className = brainStatus.emailQuota.exceeded ? "banner danger" : "banner warn";
    banner.setAttribute("role", "status");
    banner.dataset["brainBanner"] = "email-quota-warning";

    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = brainStatus.emailQuota.exceeded
      ? "Email Forwarding Daily Quota Reached"
      : "Email Forwarding Daily Quota Warning";

    const body = document.createElement("div");
    body.className = "banner-body";
    body.textContent = `Daily email forwarding usage: ${brainStatus.emailQuota.used} / ${brainStatus.emailQuota.limit}.`;
    banner.append(title, body);
    banners.push(banner);
  }

  return banners;
}

function renderBrainRuntimeCard(brainStatus: BrainRuntimeUiStatus): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["brainCard"] = "runtime-status";

  const header = document.createElement("div");
  header.className = "card-header";
  const titleWrap = document.createElement("div");
  const h2 = document.createElement("h2");
  h2.textContent = "Personal Brain Runtime";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = "Session Broker connection, writer lease authority, and pause controls.";
  titleWrap.append(h2, sub);

  const badges = document.createElement("div");
  badges.className = "row";
  const connBadgeInfo = getBrokerConnectionBadge(brainStatus);
  const connBadge = createBadge(connBadgeInfo.status, connBadgeInfo.label);
  connBadge.dataset["brainBadge"] = "connection";
  const leaseBadgeInfo = getLeaseStateBadge(brainStatus);
  const leaseBadge = createBadge(leaseBadgeInfo.status, leaseBadgeInfo.label);
  leaseBadge.dataset["brainBadge"] = "lease";
  badges.append(connBadge, leaseBadge);

  header.append(titleWrap, badges);
  card.appendChild(header);

  const grid = document.createElement("div");
  grid.className = "grid";

  const metrics: Array<{ key: string; label: string; value: string }> = [
    {
      key: "last-processed",
      label: "Last Processed",
      value: brainStatus.lastProcessedAtIso
        ? formatShortRouteTimestamp(brainStatus.lastProcessedAtIso)
        : "Never",
    },
    {
      key: "live-queued",
      label: "Live Backlog",
      value: String(brainStatus.liveQueued),
    },
    {
      key: "backfill-queued",
      label: "Backfill Backlog",
      value: String(brainStatus.backfillQueued),
    },
    {
      key: "scheduler",
      label: "Scheduler",
      value:
        brainStatus.pauseMode !== "active"
          ? brainStatus.pauseMode === "paused_all"
            ? "Paused (All)"
            : "Paused (Processing)"
          : brainStatus.schedulerThrottled
            ? brainStatus.onBattery
              ? "Throttled (Battery)"
              : "Throttled (Load)"
            : "Normal",
    },
  ];

  for (const item of metrics) {
    const metric = document.createElement("div");
    metric.className = "metric";
    metric.dataset["brainMetric"] = item.key;
    const lbl = document.createElement("div");
    lbl.className = "label";
    lbl.textContent = item.label;
    const val = document.createElement("div");
    val.className = "val";
    val.textContent = item.value;
    metric.append(lbl, val);
    grid.appendChild(metric);
  }
  card.appendChild(grid);

  if (brainStatus.systemWarningMessage && !brainStatus.lowDiskSpace) {
    const warnNote = document.createElement("div");
    warnNote.className = "sub";
    warnNote.style.marginBottom = "10px";
    warnNote.textContent = brainStatus.systemWarningMessage;
    card.appendChild(warnNote);
  }

  const actions = document.createElement("div");
  actions.className = "row";
  const controlsDisabled =
    !bridge.brain?.setPauseMode ||
    brainStatus.leaseState === "confirmed_another_holder" ||
    brainStatus.leaseState === "forced_update_required";

  const triggerPauseMode = (nextMode: BrainPauseMode) => {
    const fn = bridge.brain?.setPauseMode;
    if (typeof fn !== "function") {
      return;
    }
    void fn(nextMode).then(handleBridgeStateUpdate).catch(reportAsyncUiError);
  };

  const pauseProcBtn = document.createElement("button");
  pauseProcBtn.type = "button";
  pauseProcBtn.className =
    brainStatus.pauseMode === "paused_processing" ? "btn primary" : "btn";
  pauseProcBtn.textContent =
    brainStatus.pauseMode === "paused_processing"
      ? "Resume processing"
      : "Pause processing";
  pauseProcBtn.disabled = controlsDisabled;
  pauseProcBtn.dataset["focusKey"] = "brain:pause-processing";
  pauseProcBtn.dataset["brainAction"] = "pause-processing";
  pauseProcBtn.addEventListener("click", () => {
    triggerPauseMode(
      brainStatus.pauseMode === "paused_processing" ? "active" : "paused_processing",
    );
  });

  const pauseAllBtn = document.createElement("button");
  pauseAllBtn.type = "button";
  pauseAllBtn.className =
    brainStatus.pauseMode === "paused_all" ? "btn primary" : "btn danger";
  pauseAllBtn.textContent =
    brainStatus.pauseMode === "paused_all"
      ? "Resume everything"
      : "Pause everything";
  pauseAllBtn.disabled = controlsDisabled;
  pauseAllBtn.dataset["focusKey"] = "brain:pause-everything";
  pauseAllBtn.dataset["brainAction"] = "pause-everything";
  pauseAllBtn.addEventListener("click", () => {
    triggerPauseMode(brainStatus.pauseMode === "paused_all" ? "active" : "paused_all");
  });

  actions.append(pauseProcBtn, pauseAllBtn);
  card.appendChild(actions);
  return card;
}

function renderOverviewView(state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();

  const header = document.createElement("div");
  header.className = "page-header";
  const titleWrap = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "Overview";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = "Active message routes and Personal Brain runtime status.";
  titleWrap.append(h1, sub);
  header.appendChild(titleWrap);
  frag.appendChild(header);

  const mnevieAcct = state.mnevieAccount;
  if (mnevieAcct && mnevieAcct.status !== "authenticated") {
    const authBanner = document.createElement("div");
    authBanner.className = "banner warn";
    const authTitle = document.createElement("div");
    authTitle.className = "banner-title";
    authTitle.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? "Mnevie Account Reconnection Required"
        : "Sign in to Your Mnevie Account";
    const authBody = document.createElement("div");
    authBody.className = "banner-body";
    authBody.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? `Your Mnevie session needs to be re-authenticated (${mnevieAcct.lastError ?? "requires_reconnect"}) to sync Cloud Organizer, cloud backups, and AI inference.`
        : "Sign in with your Mnevie account to enable Cloud Organizer sync, encrypted cloud vault backups, and cloud AI inference.";
    const authActions = document.createElement("div");
    authActions.className = "banner-actions";
    const mnevieApi = bridge.mnevieAccount;
    if (mnevieApi) {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = "btn primary";
      signInBtn.textContent = mnevieAccountLoading
        ? "Signing in…"
        : mnevieAcct.status === "requires_reconnect"
          ? "Reconnect Mnevie Account"
          : "Sign in to Mnevie";
      signInBtn.disabled = mnevieAccountLoading;
      signInBtn.dataset["focusKey"] = "ov:mnevie-sign-in";
      signInBtn.addEventListener("click", () => {
        mnevieAccountLoading = true;
        mnevieAccountFeedback = null;
        if (currentState) render(currentState);
        void mnevieApi
          .signIn()
          .then((res) => {
            mnevieAccountFeedback = res.ok
              ? { tone: "ok", message: "Signed in to Mnevie." }
              : {
                  tone: "error",
                  message: res.errorMessage ?? "Failed to sign in to Mnevie.",
                };
          })
          .catch(reportAsyncUiError)
          .finally(() => {
            mnevieAccountLoading = false;
            if (currentState) render(currentState);
          });
      });
      authActions.appendChild(signInBtn);
    }
    const manageAcctBtn = document.createElement("button");
    manageAcctBtn.type = "button";
    manageAcctBtn.className = "btn";
    manageAcctBtn.textContent = "Vault & Account…";
    manageAcctBtn.dataset["focusKey"] = "ov:mnevie-account-view";
    manageAcctBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    authActions.appendChild(manageAcctBtn);
    authBanner.append(authTitle, authBody, authActions);
    frag.appendChild(authBanner);
  }

  const vl = state.vaultLifecycle;
  if (vl?.pendingCollision) {
    const colBanner = document.createElement("div");
    colBanner.className = "banner warn";
    const colTitle = document.createElement("div");
    colTitle.className = "banner-title";
    colTitle.textContent = "Vault & Account Binding Conflict Requires Your Choice";
    const colBody = document.createElement("div");
    colBody.className = "banner-body";
    colBody.textContent = vl.pendingCollision.message;
    const colActions = document.createElement("div");
    colActions.className = "banner-actions";
    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "btn primary";
    resolveBtn.textContent = "Resolve Vault Conflict…";
    resolveBtn.dataset["focusKey"] = "ov:resolve-vault-collision";
    resolveBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    colActions.appendChild(resolveBtn);
    colBanner.append(colTitle, colBody, colActions);
    frag.appendChild(colBanner);
  }

  if (!desktopOnboardingDismissed) {
    if (!desktopOnboardingWizardState) {
      desktopOnboardingWizardState = createInitialDesktopOnboardingState({
        signedIn: state.mnevieAccount?.status === "authenticated",
        anotherComputerLinked: Boolean(state.vaultLifecycle?.deviceSwitch.required),
        previousDeviceLabel: state.vaultLifecycle?.deviceSwitch.currentHolderDeviceLabel ?? null,
        connectedEmailCount: directEmailAccountsCache.length,
      });
    }
    const wizardCard = renderDesktopOnboardingWizard(
      desktopOnboardingWizardState,
      (nextState) => {
        desktopOnboardingWizardState = nextState;
        if (currentState) render(currentState);
      },
      {
        onSignIn: () => {
          void bridge.mnevieAccount?.signIn?.().catch(reportAsyncUiError);
        },
        onOpenOrganizer: () => {
          navigateTo({ kind: "overview" });
        },
        onFinish: () => {
          desktopOnboardingDismissed = true;
          if (currentState) render(currentState);
        },
      },
    );
    frag.appendChild(wizardCard);
  }
  if (vl?.deviceSwitch.required) {
    const swBanner = document.createElement("div");
    swBanner.className = "banner error";
    const swTitle = document.createElement("div");
    swTitle.className = "banner-title";
    swTitle.textContent = "Another Device Holds Active Writer Lease (Read-Only Mode)";
    const swBody = document.createElement("div");
    swBody.className = "banner-body";
    swBody.textContent =
      vl.deviceSwitch.warningMessage ??
      "Confirm switching active writer authority to this Mac or export a backup in read-only mode.";
    const swActions = document.createElement("div");
    swActions.className = "banner-actions";
    const swBtn = document.createElement("button");
    swBtn.type = "button";
    swBtn.className = "btn primary";
    swBtn.textContent = "Review Device Switch…";
    swBtn.dataset["focusKey"] = "ov:device-switch";
    swBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    swActions.appendChild(swBtn);
    swBanner.append(swTitle, swBody, swActions);
    frag.appendChild(swBanner);
  }

  const routesHeading = document.createElement("div");
  routesHeading.className = "section-heading";
  routesHeading.textContent = "Routing";
  frag.appendChild(routesHeading);
  frag.appendChild(renderRoutesSection(state.routes, state));

  if (state.brainStatus) {
    frag.appendChild(renderBrainRuntimeCard(state.brainStatus));
  }

  // Concise Overview health summary card with direct link to Updates & Diagnostics (MNE-874)
  const healthSummaryCard = document.createElement("div");
  healthSummaryCard.className = "card";
  healthSummaryCard.dataset["viewSection"] = "overview-health-link";
  const hh = document.createElement("div");
  hh.className = "card-header";
  const hh2 = document.createElement("h2");
  hh2.textContent = "Updates & Diagnostics";
  const hBtn = document.createElement("button");
  hBtn.type = "button";
  hBtn.className = "btn";
  hBtn.textContent = "Open Updates & Diagnostics →";
  hBtn.dataset["focusKey"] = "ov:open-updates-diagnostics";
  hBtn.addEventListener("click", () => navigateTo({ kind: "diagnostics" }));
  hh.append(hh2, hBtn);
  const hSub = document.createElement("div");
  hSub.className = "sub";
  hSub.textContent = `App v${state.appVersion} · Updater: ${state.updaterStatus.state}${state.brainStatus?.lowDiskSpace ? " · Low disk space warning" : ""}`;
  healthSummaryCard.append(hh, hSub);
  frag.appendChild(healthSummaryCard);

  return frag;
}

function getFormFieldDraftValue(
  formKey: string,
  field: UiFormField,
): string | number | boolean {
  const draft = formDrafts.get(formKey);
  if (draft && Object.prototype.hasOwnProperty.call(draft, field.name)) {
    return draft[field.name]!;
  }
  if (field.value !== undefined) {
    return field.value;
  }
  if (field.type === "checkbox" || field.type === "toggle") {
    return false;
  }
  if (field.type === "select" && field.options && field.options.length > 0) {
    return field.options[0]!.value;
  }
  return "";
}

function setFormFieldDraftValue(
  formKey: string,
  fieldName: string,
  value: string | number | boolean,
): void {
  let draft = formDrafts.get(formKey);
  if (!draft) {
    draft = {};
    formDrafts.set(formKey, draft);
  }
  draft[fieldName] = value;
}

function renderUiBlock(
  direction: ConnectorDirection,
  connectorId: string,
  sectionId: string,
  blockIndex: number,
  block: UiBlock,
): HTMLElement {
  const contextKey = `section:${sectionId}:block:${blockIndex}`;

  switch (block.type) {
    case "banner": {
      const banner = document.createElement("div");
      banner.className = `banner ${block.tone}`;
      const title = document.createElement("div");
      title.className = "banner-title";
      title.textContent = block.title;
      banner.appendChild(title);
      if (block.body) {
        const body = document.createElement("div");
        body.className = "banner-body";
        body.textContent = block.body;
        banner.appendChild(body);
      }
      if (block.actions && block.actions.length > 0) {
        const row = document.createElement("div");
        row.className = "banner-actions";
        for (const action of block.actions) {
          row.appendChild(createActionButton(direction, connectorId, action, contextKey));
        }
        banner.appendChild(row);
      }
      return banner;
    }

    case "metrics": {
      const grid = document.createElement("div");
      grid.className = "grid";
      for (const item of block.items) {
        const metric = document.createElement("div");
        metric.className = "metric";
        const lbl = document.createElement("div");
        lbl.className = "label";
        lbl.textContent = item.label;
        const val = document.createElement("div");
        val.className = "val";
        val.textContent = item.value;
        metric.append(lbl, val);
        grid.appendChild(metric);
      }
      return grid;
    }

    case "steps": {
      const list = document.createElement("div");
      list.className = "step-list";
      for (const step of block.items) {
        const item = document.createElement("div");
        item.className = "step-item";
        const head = document.createElement("div");
        head.className = "step-head";
        const title = document.createElement("div");
        title.className = "step-title";
        title.textContent = step.title;
        head.append(title, createBadge(step.status, step.status));
        item.appendChild(head);

        if (step.description) {
          const desc = document.createElement("div");
          desc.className = "sub";
          desc.style.marginTop = "4px";
          desc.textContent = step.description;
          item.appendChild(desc);
        }
        if (step.actions && step.actions.length > 0) {
          const row = document.createElement("div");
          row.className = "row";
          row.style.marginTop = "8px";
          for (const action of step.actions) {
            row.appendChild(
              createActionButton(direction, connectorId, action, `${contextKey}:${step.id}`),
            );
          }
          item.appendChild(row);
        }
        list.appendChild(item);
      }
      return list;
    }

    case "qr": {
      const box = document.createElement("div");
      box.className = "qr-box";
      if (SAFE_QR_DATA_URL_REGEX.test(block.dataUrl)) {
        const img = document.createElement("img");
        img.alt = block.caption ?? "Pairing QR Code";
        img.src = block.dataUrl;
        box.appendChild(img);
      } else {
        const warn = document.createElement("div");
        warn.className = "sub";
        warn.textContent = "Invalid QR image data.";
        box.appendChild(warn);
      }
      if (block.caption) {
        const caption = document.createElement("div");
        caption.className = "sub";
        caption.style.marginTop = "8px";
        caption.textContent = block.caption;
        box.appendChild(caption);
      }
      if (block.expiresAtIso) {
        const exp = document.createElement("div");
        exp.className = "sub";
        exp.textContent = `Expires: ${block.expiresAtIso}`;
        box.appendChild(exp);
      }
      return box;
    }

    case "code": {
      const wrap = document.createElement("div");
      wrap.className = "code-block";
      const lbl = document.createElement("div");
      lbl.className = "sub";
      lbl.textContent = block.label;
      const val = document.createElement("div");
      val.className = "code-value";
      val.textContent = block.value;
      wrap.append(lbl, val);
      if (block.hint) {
        const hint = document.createElement("div");
        hint.className = "sub";
        hint.style.marginTop = "6px";
        hint.textContent = block.hint;
        wrap.appendChild(hint);
      }
      return wrap;
    }

    case "form": {
      const formKey = `${direction}:${connectorId}:${sectionId}:${block.actionId}`;
      const form = document.createElement("form");
      form.className = "ui-form";

      const getCurrentPayload = (): Record<string, unknown> => {
        const payload: Record<string, unknown> = {};
        for (const field of block.fields) {
          const val = getFormFieldDraftValue(formKey, field);
          if (field.type === "number") {
            if (typeof val === "number") {
              if (Number.isFinite(val)) {
                payload[field.name] = val;
              }
            } else if (typeof val === "string") {
              const trimmed = val.trim();
              if (trimmed.length > 0) {
                const num = Number(trimmed);
                if (Number.isFinite(num)) {
                  payload[field.name] = num;
                }
              }
            }
          } else {
            payload[field.name] = val;
          }
        }
        return payload;
      };

      for (const field of block.fields) {
        const currentVal = getFormFieldDraftValue(formKey, field);
        const fieldWrap = document.createElement("div");
        const isInline = field.type === "checkbox" || field.type === "toggle";
        fieldWrap.className = isInline ? "ui-form-field inline" : "ui-form-field";
        const inputId = `field-${formKey}-${field.name}`;
        const focusKey = `form:${formKey}:${field.name}`;

        if (isInline) {
          const input = document.createElement("input");
          input.type = "checkbox";
          input.id = inputId;
          input.checked = Boolean(currentVal);
          input.dataset["focusKey"] = focusKey;
          input.addEventListener("change", () => {
            setFormFieldDraftValue(formKey, field.name, input.checked);
          });
          const label = document.createElement("label");
          label.htmlFor = inputId;
          label.className = "ui-form-label";
          label.textContent = field.label;
          fieldWrap.append(input, label);
        } else if (field.type === "select") {
          const label = document.createElement("label");
          label.htmlFor = inputId;
          label.className = "ui-form-label";
          label.textContent = field.label;

          const select = document.createElement("select");
          select.id = inputId;
          select.required = Boolean(field.required);
          select.dataset["focusKey"] = focusKey;
          for (const opt of field.options ?? []) {
            const option = document.createElement("option");
            option.value = opt.value;
            option.textContent = opt.label;
            select.appendChild(option);
          }
          select.value = String(currentVal);
          select.addEventListener("change", () => {
            setFormFieldDraftValue(formKey, field.name, select.value);
          });
          fieldWrap.append(label, select);
        } else {
          const label = document.createElement("label");
          label.htmlFor = inputId;
          label.className = "ui-form-label";
          label.textContent = field.label;

          const input = document.createElement("input");
          input.id = inputId;
          input.type = field.type;
          input.value = String(currentVal);
          if (field.placeholder) {
            input.placeholder = field.placeholder;
          }
          if (field.required) {
            input.required = true;
          }
          if (field.min !== undefined) {
            input.min = String(field.min);
          }
          if (field.max !== undefined) {
            input.max = String(field.max);
          }
          input.dataset["focusKey"] = focusKey;
          input.addEventListener("input", () => {
            setFormFieldDraftValue(formKey, field.name, input.value);
          });
          fieldWrap.append(label, input);
        }
        form.appendChild(fieldWrap);
      }

      const submitRow = document.createElement("div");
      submitRow.className = "row";
      const submitBtn = document.createElement("button");
      submitBtn.type = "submit";
      submitBtn.className = "btn primary";
      submitBtn.textContent = block.submitLabel;
      submitBtn.dataset["focusKey"] = `form-submit:${formKey}`;
      submitRow.appendChild(submitBtn);
      form.appendChild(submitRow);

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!form.reportValidity()) {
          return;
        }
        void executeConnectorAction(
          direction,
          connectorId,
          block.actionId,
          getCurrentPayload(),
          formKey,
        );
      });

      return form;
    }

    case "actions": {
      const row = document.createElement("div");
      row.className = "row";
      row.style.marginTop = "8px";
      for (const action of block.items) {
        row.appendChild(createActionButton(direction, connectorId, action, contextKey));
      }
      return row;
    }

    case "table": {
      if (block.rows.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sub";
        empty.textContent = block.emptyText ?? "No entries.";
        return empty;
      }
      const table = document.createElement("table");
      table.className = "ui-table";
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const col of block.columns) {
        const th = document.createElement("th");
        th.textContent = col;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const row of block.rows) {
        const tr = document.createElement("tr");
        for (const cell of row) {
          const td = document.createElement("td");
          td.textContent = cell;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      return table;
    }
  }
}

let directEmailProviderDraft = "gmail";
let directEmailAddressDraft = "";
let directEmailPasswordDraft = "";
let directEmailCustomHostDraft = "";
let directEmailCustomPortDraft = "993";
let directEmailProtonBridgeDraft = false;
let directEmailFeedback: { tone: "ok" | "error"; message: string } | null = null;
let directEmailAccountsCache: Array<{
  accountId: string;
  provider: string;
  authKind: string;
  email: string;
  imapHost: string;
  imapPort: number;
  syncMode: string;
  status: string;
  paused: boolean;
  lastErrorMessage?: string | null;
  todayStats?: { processedCount: number; skippedSecurityCount: number; skippedNewsletterCount: number };
  dailyCap?: number;
}> = [];
let directEmailAccountsLoaded = false;

function refreshDirectEmailAccounts(): void {
  void bridge
    .invokeAction("incoming", "email", "email_list_accounts", {})
    .then((res) => {
      directEmailAccountsLoaded = true;
      if (res.ok && res.data && Array.isArray(res.data["accounts"])) {
        directEmailAccountsCache = res.data["accounts"] as typeof directEmailAccountsCache;
      }
      if (currentState) render(currentState);
    })
    .catch(() => {});
}

function renderDirectEmailConnectorView(
  slot: ConnectorSlotState,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!directEmailAccountsLoaded) {
    refreshDirectEmailAccounts();
  }

  if (directEmailFeedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${directEmailFeedback.tone === "ok" ? "ok" : "error"}`;
    fb.textContent = directEmailFeedback.message;
    frag.appendChild(fb);
  }

  const addCard = document.createElement("div");
  addCard.className = "card";
  const h2 = document.createElement("h2");
  h2.textContent = "Add Email Account (Direct IMAP & Microsoft OAuth2)";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Connects directly from your computer or appliance over TLS 993. Works 100% Local-Only with zero Mnevie Cloud relay.";
  addCard.append(h2, sub);

  const provRow = document.createElement("div");
  provRow.className = "ui-form-field";
  provRow.style.marginTop = "12px";
  const provLbl = document.createElement("label");
  provLbl.className = "ui-form-label";
  provLbl.textContent = "Email Provider";
  const provSelect = document.createElement("select");
  provSelect.dataset["focusKey"] = "direct-email:provider";
  for (const [val, label] of [
    ["gmail", "Gmail (App Password)"],
    ["icloud", "iCloud Mail (App-Specific Password)"],
    ["microsoft", "Outlook / Microsoft 365 (Microsoft OAuth2)"],
    ["fastmail", "Fastmail (App Password)"],
    ["yahoo", "Yahoo Mail (App Password)"],
    ["proton_bridge", "Proton Mail Bridge (Local 127.0.0.1)"],
    ["custom", "Custom IMAP (TLS 993)"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    provSelect.appendChild(opt);
  }
  provSelect.value = directEmailProviderDraft;
  provSelect.addEventListener("change", () => {
    directEmailProviderDraft = provSelect.value;
    directEmailProtonBridgeDraft = provSelect.value === "proton_bridge";
    directEmailFeedback = null;
    if (currentState) render(currentState);
  });
  provRow.append(provLbl, provSelect);
  addCard.appendChild(provRow);

  if (directEmailProviderDraft === "microsoft") {
    const msInfo = document.createElement("div");
    msInfo.className = "sub";
    msInfo.style.marginTop = "8px";
    msInfo.textContent =
      "Authorizes read-only IMAP (XOAUTH2) on outlook.office365.com:993 via PKCE loopback. Tokens are sealed in your local keychain.";
    const msBtn = document.createElement("button");
    msBtn.type = "button";
    msBtn.className = "btn primary";
    msBtn.style.marginTop = "10px";
    msBtn.textContent = "Sign in with Microsoft ↗";
    msBtn.dataset["focusKey"] = "direct-email:ms-oauth";
    msBtn.addEventListener("click", () => {
      directEmailFeedback = null;
      void bridge
        .invokeAction("incoming", "email", "email_ms_oauth_start", {})
        .then((res) => {
          if (res.ok) {
            directEmailFeedback = {
              tone: "ok",
              message: "Microsoft mailbox connected via OAuth2 (XOAUTH2).",
            };
            refreshDirectEmailAccounts();
          } else {
            directEmailFeedback = {
              tone: "error",
              message: res.errorMessage ?? res.errorCode ?? "Microsoft sign-in failed.",
            };
            if (currentState) render(currentState);
          }
        })
        .catch(reportAsyncUiError);
    });
    addCard.append(msInfo, msBtn);
  } else {
    const emailRow = document.createElement("div");
    emailRow.className = "ui-form-field";
    const emailLbl = document.createElement("label");
    emailLbl.className = "ui-form-label";
    emailLbl.textContent = "Email Address";
    const emailIn = document.createElement("input");
    emailIn.type = "email";
    emailIn.placeholder = "you@example.com";
    emailIn.value = directEmailAddressDraft;
    emailIn.dataset["focusKey"] = "direct-email:address";
    emailIn.addEventListener("input", () => {
      directEmailAddressDraft = emailIn.value;
    });
    emailRow.append(emailLbl, emailIn);

    const passRow = document.createElement("div");
    passRow.className = "ui-form-field";
    const passLbl = document.createElement("label");
    passLbl.className = "ui-form-label";
    passLbl.textContent =
      directEmailProviderDraft === "icloud" ? "App-Specific Password" : "App Password";
    const passIn = document.createElement("input");
    passIn.type = "password";
    passIn.placeholder = "xxxx xxxx xxxx xxxx";
    passIn.value = directEmailPasswordDraft;
    passIn.dataset["focusKey"] = "direct-email:password";
    passIn.addEventListener("input", () => {
      directEmailPasswordDraft = passIn.value;
    });
    passRow.append(passLbl, passIn);
    addCard.append(emailRow, passRow);

    if (directEmailProviderDraft === "custom" || directEmailProviderDraft === "proton_bridge") {
      const hostRow = document.createElement("div");
      hostRow.className = "ui-form-field";
      const hostLbl = document.createElement("label");
      hostLbl.className = "ui-form-label";
      hostLbl.textContent = "IMAP Host & Port";
      const hostIn = document.createElement("input");
      hostIn.type = "text";
      hostIn.placeholder = directEmailProtonBridgeDraft ? "127.0.0.1" : "imap.example.com";
      hostIn.value = directEmailCustomHostDraft;
      hostIn.addEventListener("input", () => {
        directEmailCustomHostDraft = hostIn.value;
      });
      const portIn = document.createElement("input");
      portIn.type = "number";
      portIn.value = directEmailCustomPortDraft;
      portIn.addEventListener("input", () => {
        directEmailCustomPortDraft = portIn.value;
      });
      hostRow.append(hostLbl, hostIn, portIn);
      addCard.appendChild(hostRow);
    }

    const connectBtn = document.createElement("button");
    connectBtn.type = "button";
    connectBtn.className = "btn primary";
    connectBtn.style.marginTop = "10px";
    connectBtn.textContent = "Test & Connect Mailbox";
    connectBtn.dataset["focusKey"] = "direct-email:connect-imap";
    connectBtn.addEventListener("click", () => {
      directEmailFeedback = null;
      void bridge
        .invokeAction("incoming", "email", "email_connect_imap", {
          provider: directEmailProviderDraft,
          email: directEmailAddressDraft,
          password: directEmailPasswordDraft,
          ...(directEmailCustomHostDraft.trim()
            ? { imapHost: directEmailCustomHostDraft.trim() }
            : {}),
          ...(directEmailCustomPortDraft.trim()
            ? { imapPort: Number(directEmailCustomPortDraft) }
            : {}),
          allowLoopbackBridge: directEmailProtonBridgeDraft,
        })
        .then((res) => {
          if (res.ok) {
            directEmailPasswordDraft = "";
            directEmailFeedback = {
              tone: "ok",
              message: "Mailbox connected and sealed in local keychain.",
            };
            refreshDirectEmailAccounts();
          } else {
            directEmailFeedback = {
              tone: "error",
              message: res.errorMessage ?? res.errorCode ?? "Connection failed.",
            };
            if (currentState) render(currentState);
          }
        })
        .catch(reportAsyncUiError);
    });
    addCard.appendChild(connectBtn);
  }
  frag.appendChild(addCard);

  const acctsCard = document.createElement("div");
  acctsCard.className = "card";
  const acctsHeader = document.createElement("div");
  acctsHeader.className = "card-header";
  const acctsH2 = document.createElement("h2");
  acctsH2.textContent = `Connected Mailboxes (${directEmailAccountsCache.length})`;
  const syncAllBtn = document.createElement("button");
  syncAllBtn.type = "button";
  syncAllBtn.className = "btn";
  syncAllBtn.textContent = "Sync Now";
  syncAllBtn.dataset["focusKey"] = "direct-email:sync-now";
  syncAllBtn.disabled = directEmailAccountsCache.length === 0;
  syncAllBtn.addEventListener("click", () => {
    void bridge
      .invokeAction("incoming", "email", "email_sync_now", {})
      .then(() => {
        directEmailFeedback = { tone: "ok", message: "Email sync completed." };
        refreshDirectEmailAccounts();
      })
      .catch(reportAsyncUiError);
  });
  acctsHeader.append(acctsH2, syncAllBtn);
  acctsCard.appendChild(acctsHeader);

  if (directEmailAccountsCache.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sub";
    const statusText = slot.snapshot?.statusLabel ?? "No mailboxes connected";
    empty.textContent =
      statusText === "No mailboxes connected"
        ? "No email accounts connected yet."
        : statusText;
    acctsCard.appendChild(empty);
  } else {
    for (const acct of directEmailAccountsCache) {
      const row = document.createElement("div");
      row.className = "step-item";
      row.style.marginTop = "8px";
      const title = document.createElement("div");
      title.style.fontWeight = "600";
      title.textContent = `${acct.email} (${acct.authKind === "microsoft_oauth2" ? "Microsoft OAuth2" : "IMAP"})`;
      const meta = document.createElement("div");
      meta.className = "sub";
      meta.textContent = `${acct.status} · ${acct.syncMode} · ${acct.todayStats?.processedCount ?? 0}/${acct.dailyCap ?? 150} today`;
      const actions = document.createElement("div");
      actions.className = "row";
      actions.style.marginTop = "6px";

      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "btn";
      pauseBtn.textContent = acct.paused ? "Resume" : "Pause";
      pauseBtn.addEventListener("click", () => {
        void bridge
          .invokeAction(
            "incoming",
            "email",
            acct.paused ? "email_resume_account" : "email_pause_account",
            { accountId: acct.accountId },
          )
          .then(() => refreshDirectEmailAccounts())
          .catch(reportAsyncUiError);
      });

      const discBtn = document.createElement("button");
      discBtn.type = "button";
      discBtn.className = "btn danger";
      discBtn.textContent = "Disconnect & Wipe Key";
      discBtn.addEventListener("click", () => {
        void bridge
          .invokeAction("incoming", "email", "email_disconnect_account", {
            accountId: acct.accountId,
          })
          .then(() => {
            directEmailFeedback = {
              tone: "ok",
              message: `Disconnected ${acct.email} and wiped local credentials.`,
            };
            refreshDirectEmailAccounts();
          })
          .catch(reportAsyncUiError);
      });

      actions.append(pauseBtn, discBtn);
      row.append(title, meta, actions);
      acctsCard.appendChild(row);
    }
  }
  frag.appendChild(acctsCard);
  return frag;
}

function renderConnectorDetailView(
  state: AppUiState,
  direction: ConnectorDirection,
  connectorId: string,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const slots = direction === "incoming" ? state.incoming : state.outgoing;
  const slot = slots.find((s) => s.manifest.id === connectorId);

  if (!slot) {
    const missing = document.createElement("div");
    missing.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = "Connector Not Found";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = `No ${direction} connector with id "${connectorId}" is configured.`;
    missing.append(h2, sub);
    frag.appendChild(missing);
    return frag;
  }

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const titleRow = document.createElement("div");
  titleRow.className = "row";
  const h1 = document.createElement("h1");
  h1.textContent = slot.manifest.displayName;
  const st = slotStatusText(slot);
  titleRow.append(h1, createBadge(st.status, st.label));
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = slot.manifest.subtitle;
  left.append(titleRow, sub);
  header.appendChild(left);

  if (direction === "incoming" && slot.available && slot.manifest.capabilities.chatFilters === true) {
    const headerActions = document.createElement("div");
    headerActions.className = "row";
    const includedCount = slot.filterState?.includedCount ?? 0;
    const filtersBtn = document.createElement("button");
    filtersBtn.type = "button";
    filtersBtn.className = "btn primary btn-filters-prominent";
    filtersBtn.dataset["focusKey"] = `detail-filters:${connectorId}`;
    filtersBtn.setAttribute("aria-label", `Filters (${includedCount} included)`);
    const labelSpan = document.createElement("span");
    labelSpan.textContent = "Filters";
    const countPill = document.createElement("span");
    countPill.className = "count-pill";
    countPill.textContent = `${includedCount} included`;
    const arrowSpan = document.createElement("span");
    arrowSpan.textContent = "→";
    filtersBtn.append(labelSpan, countPill, arrowSpan);
    filtersBtn.addEventListener("click", () =>
      navigateTo({ kind: "filters", id: connectorId }),
    );
    headerActions.appendChild(filtersBtn);
    header.appendChild(headerActions);
  }
  frag.appendChild(header);

  if (direction === "incoming" && slot.manifest.id === "email" && slot.available) {
    frag.appendChild(renderDirectEmailConnectorView(slot));
    return frag;
  }

  const mnevieAcct = state.mnevieAccount;
  if (mnevieAcct && mnevieAcct.status !== "authenticated") {
    const authBanner = document.createElement("div");
    authBanner.className = "banner warn";
    const authTitle = document.createElement("div");
    authTitle.className = "banner-title";
    authTitle.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? "Mnevie Account Reconnection Required"
        : "Sign in to Your Mnevie Account";
    const authBody = document.createElement("div");
    authBody.className = "banner-body";
    authBody.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? `Your Mnevie session needs to be re-authenticated (${mnevieAcct.lastError ?? "requires_reconnect"}) to sync Cloud Organizer, cloud backups, and AI inference.`
        : "Sign in with your Mnevie account to enable Cloud Organizer sync, encrypted cloud vault backups, and cloud AI inference.";
    const authActions = document.createElement("div");
    authActions.className = "banner-actions";
    const mnevieApi = bridge.mnevieAccount;
    if (mnevieApi) {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = "btn primary";
      signInBtn.textContent = mnevieAccountLoading
        ? "Signing in…"
        : mnevieAcct.status === "requires_reconnect"
          ? "Reconnect Mnevie Account"
          : "Sign in to Mnevie";
      signInBtn.disabled = mnevieAccountLoading;
      signInBtn.dataset["focusKey"] = "ov:mnevie-sign-in";
      signInBtn.addEventListener("click", () => {
        mnevieAccountLoading = true;
        mnevieAccountFeedback = null;
        if (currentState) render(currentState);
        void mnevieApi
          .signIn()
          .then((res) => {
            mnevieAccountFeedback = res.ok
              ? { tone: "ok", message: "Signed in to Mnevie." }
              : {
                  tone: "error",
                  message: res.errorMessage ?? "Failed to sign in to Mnevie.",
                };
          })
          .catch(reportAsyncUiError)
          .finally(() => {
            mnevieAccountLoading = false;
            if (currentState) render(currentState);
          });
      });
      authActions.appendChild(signInBtn);
    }
    const manageAcctBtn = document.createElement("button");
    manageAcctBtn.type = "button";
    manageAcctBtn.className = "btn";
    manageAcctBtn.textContent = "Vault & Account…";
    manageAcctBtn.dataset["focusKey"] = "ov:mnevie-account-view";
    manageAcctBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    authActions.appendChild(manageAcctBtn);
    authBanner.append(authTitle, authBody, authActions);
    frag.appendChild(authBanner);
  }

  const vl = state.vaultLifecycle;
  if (vl?.pendingCollision) {
    const colBanner = document.createElement("div");
    colBanner.className = "banner warn";
    const colTitle = document.createElement("div");
    colTitle.className = "banner-title";
    colTitle.textContent = "Vault & Account Binding Conflict Requires Your Choice";
    const colBody = document.createElement("div");
    colBody.className = "banner-body";
    colBody.textContent = vl.pendingCollision.message;
    const colActions = document.createElement("div");
    colActions.className = "banner-actions";
    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "btn primary";
    resolveBtn.textContent = "Resolve Vault Conflict…";
    resolveBtn.dataset["focusKey"] = "ov:resolve-vault-collision";
    resolveBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    colActions.appendChild(resolveBtn);
    colBanner.append(colTitle, colBody, colActions);
    frag.appendChild(colBanner);
  }

  if (!desktopOnboardingDismissed) {
    if (!desktopOnboardingWizardState) {
      desktopOnboardingWizardState = createInitialDesktopOnboardingState({
        signedIn: state.mnevieAccount?.status === "authenticated",
        anotherComputerLinked: Boolean(state.vaultLifecycle?.deviceSwitch.required),
        previousDeviceLabel: state.vaultLifecycle?.deviceSwitch.currentHolderDeviceLabel ?? null,
        connectedEmailCount: directEmailAccountsCache.length,
      });
    }
    const wizardCard = renderDesktopOnboardingWizard(
      desktopOnboardingWizardState,
      (nextState) => {
        desktopOnboardingWizardState = nextState;
        if (currentState) render(currentState);
      },
      {
        onSignIn: () => {
          void bridge.mnevieAccount?.signIn?.().catch(reportAsyncUiError);
        },
        onOpenOrganizer: () => {
          navigateTo({ kind: "overview" });
        },
        onFinish: () => {
          desktopOnboardingDismissed = true;
          if (currentState) render(currentState);
        },
      },
    );
    frag.appendChild(wizardCard);
  }
  if (vl?.deviceSwitch.required) {
    const swBanner = document.createElement("div");
    swBanner.className = "banner error";
    const swTitle = document.createElement("div");
    swTitle.className = "banner-title";
    swTitle.textContent = "Another Device Holds Active Writer Lease (Read-Only Mode)";
    const swBody = document.createElement("div");
    swBody.className = "banner-body";
    swBody.textContent =
      vl.deviceSwitch.warningMessage ??
      "Confirm switching active writer authority to this Mac or export a backup in read-only mode.";
    const swActions = document.createElement("div");
    swActions.className = "banner-actions";
    const swBtn = document.createElement("button");
    swBtn.type = "button";
    swBtn.className = "btn primary";
    swBtn.textContent = "Review Device Switch…";
    swBtn.dataset["focusKey"] = "ov:device-switch";
    swBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    swActions.appendChild(swBtn);
    swBanner.append(swTitle, swBody, swActions);
    frag.appendChild(swBanner);
  }

  const feedback = actionFeedbackByConnector.get(`${direction}:${connectorId}`);
  if (feedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${feedback.tone}`;
    fb.textContent = feedback.message;
    frag.appendChild(fb);
  }

  if (
    pendingConfirm &&
    pendingConfirm.direction === direction &&
    pendingConfirm.connectorId === connectorId
  ) {
    frag.appendChild(renderInlineConfirmationBanner(pendingConfirm));
  }

  if (!slot.available || !slot.snapshot) {
    const card = document.createElement("div");
    card.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = slot.enabled ? "Unavailable on This Platform" : "Connector Disabled";
    const p = document.createElement("div");
    p.className = "sub";
    p.textContent = slot.unavailableReason ?? "This connector is not active.";
    card.append(h2, p);
    frag.appendChild(card);
    return frag;
  }

  const snapshot: ConnectorSnapshot = slot.snapshot;
  for (const section of snapshot.uiView.sections) {
    const card = document.createElement("div");
    card.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = section.title;
    card.appendChild(h2);

    if (section.description) {
      const desc = document.createElement("div");
      desc.className = "sub";
      desc.style.marginBottom = "10px";
      desc.textContent = section.description;
      card.appendChild(desc);
    }

    section.blocks.forEach((block, index) => {
      card.appendChild(renderUiBlock(direction, connectorId, section.id, index, block));
    });
    frag.appendChild(card);
  }

  if (direction === "outgoing") {
    frag.appendChild(renderOutgoingRoutesCard(state, connectorId));
  }

  return frag;
}

function renderFilterChatRows(
  container: HTMLElement,
  slot: ConnectorSlotState,
  filterState: IncomingFilterState,
  searchQuery: string,
): void {
  const connectorId = slot.manifest.id;
  const supportsAttachments = slot.manifest.capabilities.attachments !== false;
  const q = searchQuery.trim().toLowerCase();

  const filtered = filterState.chats.filter((chat) => {
    if (!q) {
      return true;
    }
    return (
      chat.displayName.toLowerCase().includes(q) ||
      chat.externalId.toLowerCase().includes(q)
    );
  });

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sub";
    empty.textContent = "No chats match this filter.";
    container.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const chat of filtered) {
    const row = document.createElement("div");
    row.className = `chat-item${chat.excluded ? " excluded" : ""}`;

    const meta = document.createElement("div");
    meta.className = "chat-meta";
    const title = document.createElement("div");
    title.className = "chat-title";
    title.textContent = chat.displayName || chat.externalId;
    const sub = document.createElement("div");
    sub.className = "chat-sub";
    const kindLabel = chat.isGroup ? "Group" : "Direct";
    sub.textContent = chat.lastMessageAtIso
      ? `${kindLabel} · ${chat.externalId} · ${chat.lastMessageAtIso}`
      : `${kindLabel} · ${chat.externalId}`;
    meta.append(title, sub);

    const controls = document.createElement("div");
    controls.className = "chat-controls";

    const syncLabel = document.createElement("label");
    syncLabel.className = "row";
    const syncInput = document.createElement("input");
    syncInput.type = "checkbox";
    syncInput.checked = !chat.excluded;
    syncInput.dataset["focusKey"] = `filter-sync:${connectorId}:${chat.externalId}`;
    syncInput.addEventListener("change", () => {
      void bridge.filters
        .toggleExcluded(connectorId, chat.externalId, !syncInput.checked)
        .then(handleBridgeStateUpdate)
        .catch(reportAsyncUiError);
    });
    syncLabel.append(syncInput, document.createTextNode("Sync"));
    controls.appendChild(syncLabel);

    if (supportsAttachments) {
      const attLabel = document.createElement("label");
      attLabel.className = "row";
      const attInput = document.createElement("input");
      attInput.type = "checkbox";
      attInput.checked = chat.attachmentsEnabled;
      attInput.disabled = chat.excluded;
      attInput.dataset["focusKey"] = `filter-att:${connectorId}:${chat.externalId}`;
      attInput.addEventListener("change", () => {
        void bridge.filters
          .toggleAttachments(connectorId, chat.externalId, attInput.checked)
          .then(handleBridgeStateUpdate)
          .catch(reportAsyncUiError);
      });
      attLabel.append(attInput, document.createTextNode("Attachments"));
      controls.appendChild(attLabel);
    }

    row.append(meta, controls);
    fragment.appendChild(row);
  }

  container.replaceChildren(fragment);
}

function renderFiltersView(state: AppUiState, connectorId: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const slot = state.incoming.find((s) => s.manifest.id === connectorId);

  if (!slot || !slot.available || !slot.filterState) {
    const card = document.createElement("div");
    card.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = "Filters Unavailable";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = slot
      ? slot.unavailableReason ?? "This connector does not expose chat filters."
      : `Incoming connector "${connectorId}" was not found.`;
    card.append(h2, sub);
    frag.appendChild(card);
    return frag;
  }

  const filterState = slot.filterState;
  const searchQuery = filterSearchByConnector.get(connectorId) ?? "";

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = `${slot.manifest.displayName} › Filters`;
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Excluded chats never sync message bodies or participant lists. Attachments default to OFF.";
  left.append(h1, sub);

  const headerActions = document.createElement("div");
  headerActions.className = "row";
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = "Refresh Chats";
  refreshBtn.dataset["focusKey"] = `filter-refresh:${connectorId}`;
  refreshBtn.addEventListener("click", () => {
    void bridge.filters
      .refreshChats(connectorId)
      .then(handleBridgeStateUpdate)
      .catch(reportAsyncUiError);
  });

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn";
  backBtn.textContent = `← ${slot.manifest.displayName}`;
  backBtn.dataset["focusKey"] = `filter-back:${connectorId}`;
  backBtn.addEventListener("click", () =>
    navigateTo({ kind: "connector", direction: "incoming", id: connectorId }),
  );

  headerActions.append(refreshBtn, backBtn);
  header.append(left, headerActions);
  frag.appendChild(header);

  const mnevieAcct = state.mnevieAccount;
  if (mnevieAcct && mnevieAcct.status !== "authenticated") {
    const authBanner = document.createElement("div");
    authBanner.className = "banner warn";
    const authTitle = document.createElement("div");
    authTitle.className = "banner-title";
    authTitle.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? "Mnevie Account Reconnection Required"
        : "Sign in to Your Mnevie Account";
    const authBody = document.createElement("div");
    authBody.className = "banner-body";
    authBody.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? `Your Mnevie session needs to be re-authenticated (${mnevieAcct.lastError ?? "requires_reconnect"}) to sync Cloud Organizer, cloud backups, and AI inference.`
        : "Sign in with your Mnevie account to enable Cloud Organizer sync, encrypted cloud vault backups, and cloud AI inference.";
    const authActions = document.createElement("div");
    authActions.className = "banner-actions";
    const mnevieApi = bridge.mnevieAccount;
    if (mnevieApi) {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = "btn primary";
      signInBtn.textContent = mnevieAccountLoading
        ? "Signing in…"
        : mnevieAcct.status === "requires_reconnect"
          ? "Reconnect Mnevie Account"
          : "Sign in to Mnevie";
      signInBtn.disabled = mnevieAccountLoading;
      signInBtn.dataset["focusKey"] = "ov:mnevie-sign-in";
      signInBtn.addEventListener("click", () => {
        mnevieAccountLoading = true;
        mnevieAccountFeedback = null;
        if (currentState) render(currentState);
        void mnevieApi
          .signIn()
          .then((res) => {
            mnevieAccountFeedback = res.ok
              ? { tone: "ok", message: "Signed in to Mnevie." }
              : {
                  tone: "error",
                  message: res.errorMessage ?? "Failed to sign in to Mnevie.",
                };
          })
          .catch(reportAsyncUiError)
          .finally(() => {
            mnevieAccountLoading = false;
            if (currentState) render(currentState);
          });
      });
      authActions.appendChild(signInBtn);
    }
    const manageAcctBtn = document.createElement("button");
    manageAcctBtn.type = "button";
    manageAcctBtn.className = "btn";
    manageAcctBtn.textContent = "Vault & Account…";
    manageAcctBtn.dataset["focusKey"] = "ov:mnevie-account-view";
    manageAcctBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    authActions.appendChild(manageAcctBtn);
    authBanner.append(authTitle, authBody, authActions);
    frag.appendChild(authBanner);
  }

  const vl = state.vaultLifecycle;
  if (vl?.pendingCollision) {
    const colBanner = document.createElement("div");
    colBanner.className = "banner warn";
    const colTitle = document.createElement("div");
    colTitle.className = "banner-title";
    colTitle.textContent = "Vault & Account Binding Conflict Requires Your Choice";
    const colBody = document.createElement("div");
    colBody.className = "banner-body";
    colBody.textContent = vl.pendingCollision.message;
    const colActions = document.createElement("div");
    colActions.className = "banner-actions";
    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "btn primary";
    resolveBtn.textContent = "Resolve Vault Conflict…";
    resolveBtn.dataset["focusKey"] = "ov:resolve-vault-collision";
    resolveBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    colActions.appendChild(resolveBtn);
    colBanner.append(colTitle, colBody, colActions);
    frag.appendChild(colBanner);
  }

  if (!desktopOnboardingDismissed) {
    if (!desktopOnboardingWizardState) {
      desktopOnboardingWizardState = createInitialDesktopOnboardingState({
        signedIn: state.mnevieAccount?.status === "authenticated",
        anotherComputerLinked: Boolean(state.vaultLifecycle?.deviceSwitch.required),
        previousDeviceLabel: state.vaultLifecycle?.deviceSwitch.currentHolderDeviceLabel ?? null,
        connectedEmailCount: directEmailAccountsCache.length,
      });
    }
    const wizardCard = renderDesktopOnboardingWizard(
      desktopOnboardingWizardState,
      (nextState) => {
        desktopOnboardingWizardState = nextState;
        if (currentState) render(currentState);
      },
      {
        onSignIn: () => {
          void bridge.mnevieAccount?.signIn?.().catch(reportAsyncUiError);
        },
        onOpenOrganizer: () => {
          navigateTo({ kind: "overview" });
        },
        onFinish: () => {
          desktopOnboardingDismissed = true;
          if (currentState) render(currentState);
        },
      },
    );
    frag.appendChild(wizardCard);
  }
  if (vl?.deviceSwitch.required) {
    const swBanner = document.createElement("div");
    swBanner.className = "banner error";
    const swTitle = document.createElement("div");
    swTitle.className = "banner-title";
    swTitle.textContent = "Another Device Holds Active Writer Lease (Read-Only Mode)";
    const swBody = document.createElement("div");
    swBody.className = "banner-body";
    swBody.textContent =
      vl.deviceSwitch.warningMessage ??
      "Confirm switching active writer authority to this Mac or export a backup in read-only mode.";
    const swActions = document.createElement("div");
    swActions.className = "banner-actions";
    const swBtn = document.createElement("button");
    swBtn.type = "button";
    swBtn.className = "btn primary";
    swBtn.textContent = "Review Device Switch…";
    swBtn.dataset["focusKey"] = "ov:device-switch";
    swBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    swActions.appendChild(swBtn);
    swBanner.append(swTitle, swBody, swActions);
    frag.appendChild(swBanner);
  }

  const card = document.createElement("div");
  card.className = "card";

  const toolbar = document.createElement("div");
  toolbar.className = "row";
  toolbar.style.marginBottom = "10px";

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.placeholder = `Filter ${slot.manifest.displayName} chats by title or ID…`;
  searchInput.style.flex = "1";
  searchInput.style.minWidth = "180px";
  searchInput.value = searchQuery;
  searchInput.dataset["focusKey"] = `filter-search:${connectorId}`;
  searchInput.addEventListener("input", () => {
    filterSearchByConnector.set(connectorId, searchInput.value);
    const listEl = document.getElementById(`filter-chat-list-${connectorId}`);
    if (listEl && currentState) {
      const latestSlot = currentState.incoming.find((s) => s.manifest.id === connectorId);
      if (latestSlot?.filterState) {
        renderFilterChatRows(listEl, latestSlot, latestSlot.filterState, searchInput.value);
      }
    }
  });

  const modeSelect = document.createElement("select");
  modeSelect.dataset["focusKey"] = `filter-mode:${connectorId}`;
  const optOut = document.createElement("option");
  optOut.value = "opt_out";
  optOut.textContent = "Local Mode: Opt-out (sync except excluded)";
  const optIn = document.createElement("option");
  optIn.value = "opt_in";
  optIn.textContent = "Local Mode: Opt-in (sync only included)";
  modeSelect.append(optOut, optIn);
  modeSelect.value = filterState.filterMode;
  modeSelect.addEventListener("change", () => {
    const mode = modeSelect.value === "opt_in" ? "opt_in" : "opt_out";
    void bridge.filters
      .setMode(connectorId, mode)
      .then(handleBridgeStateUpdate)
      .catch(reportAsyncUiError);
  });

  toolbar.append(searchInput, modeSelect);
  card.appendChild(toolbar);

  const countsMeta = document.createElement("div");
  countsMeta.className = "sub";
  countsMeta.textContent = `Included: ${filterState.includedCount} · Excluded: ${filterState.excludedCount}`;
  card.appendChild(countsMeta);

  const chatList = document.createElement("div");
  chatList.id = `filter-chat-list-${connectorId}`;
  chatList.className = "chat-list";
  renderFilterChatRows(chatList, slot, filterState, searchQuery);
  card.appendChild(chatList);

  frag.appendChild(card);
  return frag;
}

function renderDiagnosticsView(state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "Updates & Diagnostics";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Desktop auto-updater, redacted diagnostics export, and optional evaluation participation.";
  left.append(h1, sub);
  header.appendChild(left);
  frag.appendChild(header);

  const mnevieAcct = state.mnevieAccount;
  if (mnevieAcct && mnevieAcct.status !== "authenticated") {
    const authBanner = document.createElement("div");
    authBanner.className = "banner warn";
    const authTitle = document.createElement("div");
    authTitle.className = "banner-title";
    authTitle.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? "Mnevie Account Reconnection Required"
        : "Sign in to Your Mnevie Account";
    const authBody = document.createElement("div");
    authBody.className = "banner-body";
    authBody.textContent =
      mnevieAcct.status === "requires_reconnect"
        ? `Your Mnevie session needs to be re-authenticated (${mnevieAcct.lastError ?? "requires_reconnect"}) to sync Cloud Organizer, cloud backups, and AI inference.`
        : "Sign in with your Mnevie account to enable Cloud Organizer sync, encrypted cloud vault backups, and cloud AI inference.";
    const authActions = document.createElement("div");
    authActions.className = "banner-actions";
    const mnevieApi = bridge.mnevieAccount;
    if (mnevieApi) {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = "btn primary";
      signInBtn.textContent = mnevieAccountLoading
        ? "Signing in…"
        : mnevieAcct.status === "requires_reconnect"
          ? "Reconnect Mnevie Account"
          : "Sign in to Mnevie";
      signInBtn.disabled = mnevieAccountLoading;
      signInBtn.dataset["focusKey"] = "ov:mnevie-sign-in";
      signInBtn.addEventListener("click", () => {
        mnevieAccountLoading = true;
        mnevieAccountFeedback = null;
        if (currentState) render(currentState);
        void mnevieApi
          .signIn()
          .then((res) => {
            mnevieAccountFeedback = res.ok
              ? { tone: "ok", message: "Signed in to Mnevie." }
              : {
                  tone: "error",
                  message: res.errorMessage ?? "Failed to sign in to Mnevie.",
                };
          })
          .catch(reportAsyncUiError)
          .finally(() => {
            mnevieAccountLoading = false;
            if (currentState) render(currentState);
          });
      });
      authActions.appendChild(signInBtn);
    }
    const manageAcctBtn = document.createElement("button");
    manageAcctBtn.type = "button";
    manageAcctBtn.className = "btn";
    manageAcctBtn.textContent = "Vault & Account…";
    manageAcctBtn.dataset["focusKey"] = "ov:mnevie-account-view";
    manageAcctBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    authActions.appendChild(manageAcctBtn);
    authBanner.append(authTitle, authBody, authActions);
    frag.appendChild(authBanner);
  }

  const vl = state.vaultLifecycle;
  if (vl?.pendingCollision) {
    const colBanner = document.createElement("div");
    colBanner.className = "banner warn";
    const colTitle = document.createElement("div");
    colTitle.className = "banner-title";
    colTitle.textContent = "Vault & Account Binding Conflict Requires Your Choice";
    const colBody = document.createElement("div");
    colBody.className = "banner-body";
    colBody.textContent = vl.pendingCollision.message;
    const colActions = document.createElement("div");
    colActions.className = "banner-actions";
    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "btn primary";
    resolveBtn.textContent = "Resolve Vault Conflict…";
    resolveBtn.dataset["focusKey"] = "ov:resolve-vault-collision";
    resolveBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    colActions.appendChild(resolveBtn);
    colBanner.append(colTitle, colBody, colActions);
    frag.appendChild(colBanner);
  }

  if (!desktopOnboardingDismissed) {
    if (!desktopOnboardingWizardState) {
      desktopOnboardingWizardState = createInitialDesktopOnboardingState({
        signedIn: state.mnevieAccount?.status === "authenticated",
        anotherComputerLinked: Boolean(state.vaultLifecycle?.deviceSwitch.required),
        previousDeviceLabel: state.vaultLifecycle?.deviceSwitch.currentHolderDeviceLabel ?? null,
        connectedEmailCount: directEmailAccountsCache.length,
      });
    }
    const wizardCard = renderDesktopOnboardingWizard(
      desktopOnboardingWizardState,
      (nextState) => {
        desktopOnboardingWizardState = nextState;
        if (currentState) render(currentState);
      },
      {
        onSignIn: () => {
          void bridge.mnevieAccount?.signIn?.().catch(reportAsyncUiError);
        },
        onOpenOrganizer: () => {
          navigateTo({ kind: "overview" });
        },
        onFinish: () => {
          desktopOnboardingDismissed = true;
          if (currentState) render(currentState);
        },
      },
    );
    frag.appendChild(wizardCard);
  }
  if (vl?.deviceSwitch.required) {
    const swBanner = document.createElement("div");
    swBanner.className = "banner error";
    const swTitle = document.createElement("div");
    swTitle.className = "banner-title";
    swTitle.textContent = "Another Device Holds Active Writer Lease (Read-Only Mode)";
    const swBody = document.createElement("div");
    swBody.className = "banner-body";
    swBody.textContent =
      vl.deviceSwitch.warningMessage ??
      "Confirm switching active writer authority to this Mac or export a backup in read-only mode.";
    const swActions = document.createElement("div");
    swActions.className = "banner-actions";
    const swBtn = document.createElement("button");
    swBtn.type = "button";
    swBtn.className = "btn primary";
    swBtn.textContent = "Review Device Switch…";
    swBtn.dataset["focusKey"] = "ov:device-switch";
    swBtn.addEventListener("click", () => navigateTo({ kind: "vault" }));
    swActions.appendChild(swBtn);
    swBanner.append(swTitle, swBody, swActions);
    frag.appendChild(swBanner);
  }

  const updateCard = document.createElement("div");
  updateCard.className = "card";
  const uh2 = document.createElement("h2");
  uh2.textContent = "Software Updates";
  const uStatus = document.createElement("div");
  uStatus.className = "sub";
  uStatus.style.marginBottom = "10px";
  const verSuffix = state.updaterStatus.version ? ` (v${state.updaterStatus.version})` : "";
  const msgSuffix = state.updaterStatus.message ? ` — ${state.updaterStatus.message}` : "";
  if (state.updaterStatus.state === "downloading") {
    uStatus.textContent = `Status: Downloading update…${verSuffix}${msgSuffix}`;
  } else if (state.updaterStatus.state === "downloaded") {
    uStatus.textContent = updaterActionInFlight
      ? `Status: Installing update and restarting…${verSuffix}${msgSuffix}`
      : `Status: Update ready to install — restart to apply${verSuffix}${msgSuffix}`;
  } else {
    uStatus.textContent = `Status: ${state.updaterStatus.state}${verSuffix}${msgSuffix}`;
  }
  const uRow = document.createElement("div");
  uRow.className = "row";

  const checkBtn = document.createElement("button");
  checkBtn.type = "button";
  checkBtn.className = "btn";
  checkBtn.textContent = "Check for Updates";
  checkBtn.disabled =
    updaterActionInFlight ||
    state.updaterStatus.state === "downloading" ||
    state.updaterStatus.state === "downloaded";
  checkBtn.dataset["focusKey"] = "diag-check-updates";
  checkBtn.addEventListener("click", () => {
    void bridge.checkForUpdates().then(handleBridgeStateUpdate).catch(reportAsyncUiError);
  });
  uRow.appendChild(checkBtn);

  if (state.updaterStatus.state === "available") {
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn primary";
    dlBtn.textContent = updaterActionInFlight ? "Downloading update…" : "Download & Install";
    dlBtn.disabled = updaterActionInFlight;
    dlBtn.dataset["focusKey"] = "diag-download-update";
    dlBtn.addEventListener("click", () => {
      if (updaterActionInFlight) {
        return;
      }
      updaterActionInFlight = true;
      if (currentState) {
        render(currentState);
      }
      void bridge
        .downloadAndInstallUpdate()
        .then((nextState) => {
          if (
            nextState.updaterStatus.state !== "downloading" &&
            nextState.updaterStatus.state !== "downloaded"
          ) {
            updaterActionInFlight = false;
          }
          handleBridgeStateUpdate(nextState);
        })
        .catch((err) => {
          updaterActionInFlight = false;
          reportAsyncUiError(err);
        });
    });
    uRow.appendChild(dlBtn);
  }
  if (state.updaterStatus.state === "downloaded") {
    const quitBtn = document.createElement("button");
    quitBtn.type = "button";
    quitBtn.className = "btn primary";
    quitBtn.textContent = updaterActionInFlight
      ? "Restarting to update…"
      : "Restart to Update";
    quitBtn.disabled = updaterActionInFlight;
    quitBtn.dataset["focusKey"] = "diag-quit-install";
    quitBtn.addEventListener("click", () => {
      if (updaterActionInFlight) {
        return;
      }
      updaterActionInFlight = true;
      renderTopbarUpdateButton();
      if (currentState) {
        render(currentState);
      }
      void bridge.quitAndInstallUpdate().catch((err) => {
        updaterActionInFlight = false;
        renderTopbarUpdateButton();
        if (currentState) {
          render(currentState);
        }
        reportAsyncUiError(err);
      });
    });
    uRow.appendChild(quitBtn);
  }

  updateCard.append(uh2, uStatus, uRow);
  frag.appendChild(updateCard);

  const diagCard = document.createElement("div");
  diagCard.className = "card";
  const dHeader = document.createElement("div");
  dHeader.className = "card-header";
  const dh2 = document.createElement("h2");
  dh2.textContent = "Redacted Diagnostics Export";

  const scopeSelect = document.createElement("select");
  scopeSelect.dataset["focusKey"] = "diag-scope-select";
  const validScopes: Array<{ value: string; label: string }> = [
    { value: "all", label: "Scope: All Connectors" },
  ];
  for (const slot of state.incoming) {
    if (slot.available && slot.manifest.capabilities.diagnostics !== false) {
      validScopes.push({
        value: `incoming:${slot.manifest.id}`,
        label: `Incoming: ${slot.manifest.displayName}`,
      });
    }
  }
  for (const slot of state.outgoing) {
    if (slot.available && slot.manifest.capabilities.diagnostics !== false) {
      validScopes.push({
        value: `outgoing:${slot.manifest.id}`,
        label: `Outgoing: ${slot.manifest.displayName}`,
      });
    }
  }
  for (const optDef of validScopes) {
    const opt = document.createElement("option");
    opt.value = optDef.value;
    opt.textContent = optDef.label;
    scopeSelect.appendChild(opt);
  }
  if (!validScopes.some((s) => s.value === selectedDiagScope)) {
    selectedDiagScope = "all";
  }
  scopeSelect.value = selectedDiagScope;
  scopeSelect.addEventListener("change", () => {
    selectedDiagScope = scopeSelect.value;
  });

  dHeader.append(dh2, scopeSelect);

  const dDesc = document.createElement("p");
  dDesc.className = "sub";
  dDesc.textContent =
    "Exports sanitized counters, installation metadata, and error codes with zero phone numbers, tokens, or message content.";

  const dActions = document.createElement("div");
  dActions.className = "row";
  dActions.style.margin = "10px 0";

  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.className = "btn primary";
  exportBtn.textContent = "Export Redacted Diagnostics";
  exportBtn.dataset["focusKey"] = "diag-export-btn";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn";
  copyBtn.textContent = "Copy JSON";
  copyBtn.disabled = !lastDiagJson;
  copyBtn.dataset["focusKey"] = "diag-copy-btn";

  const filePathEl = document.createElement("div");
  filePathEl.className = "sub";
  filePathEl.textContent = lastDiagFilePath ? `Saved to: ${lastDiagFilePath}` : "";

  const previewEl = document.createElement("pre");
  previewEl.textContent =
    lastDiagJson || 'Click "Export Redacted Diagnostics" to generate a sanitized snapshot.';

  exportBtn.addEventListener("click", () => {
    void bridge
      .exportDiagnostics(selectedDiagScope)
      .then((res) => {
        uiTransientError = null;
        lastDiagFilePath = res.filePath;
        lastDiagJson = JSON.stringify(res.snapshot, null, 2);
        filePathEl.textContent = `Saved to: ${res.filePath}`;
        previewEl.textContent = lastDiagJson;
        copyBtn.disabled = false;
      })
      .catch(reportAsyncUiError);
  });

  copyBtn.addEventListener("click", () => {
    if (lastDiagJson && navigator.clipboard) {
      void navigator.clipboard.writeText(lastDiagJson).catch(reportAsyncUiError);
    }
  });

  dActions.append(exportBtn, copyBtn);
  diagCard.append(dHeader, dDesc, dActions, filePathEl, previewEl);
  frag.appendChild(diagCard);

  frag.appendChild(renderEvalParticipationPrivacyCard(state));

  return frag;
}

function renderEvalParticipationPrivacyCard(
  state: AppUiState,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["evalConsentCard"] = "true";

  const isSignedIn = Boolean(state.vaultLifecycle?.boundUserId) && !state.vaultLifecycle?.signedOutLocked;
  const effectiveState: DesktopEvalParticipationUiState = evalParticipationState ?? {
    vaultId: state.vaultLifecycle?.vaultId ?? "default-vault",
    userId: isSignedIn ? (state.vaultLifecycle?.boundUserId ?? null) : null,
    accountMode: isSignedIn ? "signed_in" : "accountless",
    explicitUserChoice: null,
    inheritedDefault: false,
    effectiveOptIn: false,
    blockedReason: isSignedIn ? "eval_consent_not_granted" : "accountless_mode_forbidden",
    policyVersion: "2026-12-10.v1",
    cohortAllowed: true,
    retentionDays: 30,
    retentionExplanation:
      "Off by default. Only when explicitly enabled on a signed-in account, redacted evaluation bundles may be retained for up to 30 days before automatic expiry.",
    redactionExplanation:
      "Telemetry sent to Dash0 is strictly content-free (zero prompts, messages, attachments, or tool payloads). Evaluation uploads scrub tokens, emails, phones, and gold answers before leaving your device.",
    deletionProcedure:
      "Toggle off here or in Web Settings -> Help improve Mnevie at any time to stop queued & future uploads immediately and purge derived evaluation bundles, or email privacy@mnevie.com.",
    lastSyncedAtIso: null,
    lastSyncError: null,
    pendingUploadCount: 0,
  };
  const isAccountless = !isSignedIn || effectiveState.accountMode === "accountless";
  const effectiveOptIn = !isAccountless && effectiveState.effectiveOptIn;

  const head = document.createElement("div");
  head.className = "card-header";
  const title = document.createElement("h2");
  title.textContent = "Help Improve Mnevie (Evaluation Opt-In)";
  const badge = createBadge(
    isAccountless ? "warn" : effectiveOptIn ? "connected" : "ok",
    isAccountless
      ? "Blocked (Accountless)"
      : effectiveOptIn
        ? "Opted In (Redacted)"
        : "Off by Default",
  );
  badge.dataset["evalConsentBadge"] = "true";
  head.append(title, badge);
  card.appendChild(head);

  if (evalParticipationFeedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${evalParticipationFeedback.tone === "ok" ? "ok" : "error"}`;
    fb.textContent = evalParticipationFeedback.message;
    card.appendChild(fb);
  }

  const desc = document.createElement("div");
  desc.className = "sub";
  desc.style.marginBottom = "10px";
  desc.textContent = isAccountless
    ? "Accountless Vaults never upload evaluation telemetry or artifacts. Sign in to manage optional redacted evaluation participation."
    : effectiveState.redactionExplanation;
  card.appendChild(desc);

  const retNote = document.createElement("div");
  retNote.className = "sub";
  retNote.style.marginBottom = "6px";
  retNote.textContent = `Retention: ${effectiveState.retentionExplanation}`;
  card.appendChild(retNote);

  const delNote = document.createElement("div");
  delNote.className = "sub";
  delNote.style.marginBottom = "10px";
  delNote.textContent = `Opt-Out & Deletion: ${effectiveState.deletionProcedure}`;
  card.appendChild(delNote);

  const row = document.createElement("div");
  row.className = "row";
  row.style.justifyContent = "space-between";

  const label = document.createElement("label");
  label.className = "route-switch";
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-label", "Help improve Mnevie with redacted evaluation uploads");
  toggle.checked = effectiveOptIn;
  toggle.disabled = isAccountless || evalParticipationLoading || !bridge.evalParticipation;
  toggle.dataset["focusKey"] = "diag:eval-opt-in";
  toggle.dataset["evalConsentToggle"] = "true";
  toggle.addEventListener("change", () => {
    const evalApi = bridge.evalParticipation;
    if (!evalApi || isAccountless) {
      toggle.checked = false;
      return;
    }
    const nextEnabled = toggle.checked;
    evalParticipationLoading = true;
    void evalApi
      .setEnabled(nextEnabled)
      .then((res) => {
        if (res.data) {
          evalParticipationState = res.data;
        }
        evalParticipationFeedback = res.ok
          ? {
              tone: "ok",
              message: nextEnabled
                ? "Evaluation participation enabled (redacted, 30-day retention)."
                : "Evaluation uploads disabled and queued uploads aborted.",
            }
          : {
              tone: "error",
              message: res.errorMessage ?? "Unable to update evaluation participation.",
            };
      })
      .catch((err) => {
        evalParticipationFeedback = {
          tone: "error",
          message: err instanceof Error ? err.message : String(err),
        };
      })
      .finally(() => {
        evalParticipationLoading = false;
        if (currentState) render(currentState);
      });
  });

  const toggleText = document.createElement("span");
  toggleText.className = "sub";
  toggleText.textContent = isAccountless
    ? "Disabled in Accountless mode"
    : effectiveOptIn
      ? "Enabled (redacted)"
      : "Disabled (default OFF)";
  label.append(toggle, toggleText);
  row.appendChild(label);

  card.appendChild(row);
  return card;
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractFormFieldsFromConfigSchema(item: DestinationCatalogItem): {
  fields: UiFormField[];
  hasSecretFields: boolean;
} {
  const schema = item.configSchema;
  const props = isPlainObjectRecord(schema["properties"]) ? schema["properties"] : null;
  if (!props) {
    return { fields: [], hasSecretFields: false };
  }

  const requiredSet = new Set<string>();
  if (Array.isArray(schema["required"])) {
    for (const req of schema["required"]) {
      if (typeof req === "string" && req.trim()) {
        requiredSet.add(req);
      }
    }
  }

  const fields: UiFormField[] = [];
  let hasSecretFields = false;

  for (const [name, rawProp] of Object.entries(props)) {
    const prop = isPlainObjectRecord(rawProp) ? rawProp : {};
    const isSecret =
      prop["type"] === "password" ||
      prop["format"] === "password" ||
      prop["secret"] === true ||
      prop["x-secret"] === true;
    if (isSecret) {
      hasSecretFields = true;
    }

    const label =
      typeof prop["title"] === "string" && prop["title"].trim() ? prop["title"].trim() : name;
    const required = requiredSet.has(name) || prop["required"] === true;
    const placeholder =
      typeof prop["placeholder"] === "string"
        ? prop["placeholder"]
        : typeof prop["description"] === "string"
          ? prop["description"]
          : undefined;

    let type: UiFormField["type"] = "text";
    let options: Array<{ label: string; value: string }> | undefined;
    let min: number | undefined;
    let max: number | undefined;

    if (isSecret) {
      type = "password";
    } else if (prop["type"] === "boolean") {
      type = "checkbox";
    } else if (prop["type"] === "number" || prop["type"] === "integer") {
      type = "number";
      if (typeof prop["minimum"] === "number") {
        min = prop["minimum"];
      }
      if (typeof prop["maximum"] === "number") {
        max = prop["maximum"];
      }
    } else if (prop["type"] === "string" && Array.isArray(prop["enum"])) {
      type = "select";
      options = prop["enum"].map((val) => ({
        label: String(val),
        value: String(val),
      }));
    }

    let initialValue: string | number | boolean | undefined;
    if (!isSecret) {
      const candidate =
        item.currentConfig[name] ?? item.defaultConfig[name] ?? prop["default"];
      if (
        typeof candidate === "string" ||
        typeof candidate === "number" ||
        typeof candidate === "boolean"
      ) {
        initialValue = candidate;
      }
    }

    fields.push({
      name,
      label: required ? `${label} *` : label,
      type,
      value: initialValue,
      placeholder,
      required,
      options,
      min,
      max,
    });
  }

  return { fields, hasSecretFields };
}

function renderAddDestinationView(_state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "Add Destination";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Discover and enable outgoing destination templates configured in connectors.config.json.";
  left.append(h1, sub);

  const headerActions = document.createElement("div");
  headerActions.className = "row";
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = "Refresh";
  refreshBtn.dataset["focusKey"] = "add-dest:refresh";
  refreshBtn.addEventListener("click", () => {
    void openAddDestinationView();
  });

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn";
  backBtn.textContent = "← Overview";
  backBtn.dataset["focusKey"] = "add-dest:back";
  backBtn.addEventListener("click", () => navigateTo({ kind: "overview" }));

  headerActions.append(refreshBtn, backBtn);
  header.append(left, headerActions);
  frag.appendChild(header);

  if (destinationCatalogError) {
    const errBanner = document.createElement("div");
    errBanner.className = "banner error";
    errBanner.textContent = destinationCatalogError;
    frag.appendChild(errBanner);
  }

  if (addDestinationError) {
    const errBanner = document.createElement("div");
    errBanner.className = "banner error";
    errBanner.textContent = addDestinationError;
    frag.appendChild(errBanner);
  }

  if (destinationCatalogLoading) {
    const loadingCard = document.createElement("div");
    loadingCard.className = "card";
    const msg = document.createElement("div");
    msg.className = "sub";
    msg.textContent = "Loading available outgoing destination templates…";
    loadingCard.appendChild(msg);
    frag.appendChild(loadingCard);
    return frag;
  }

  const catalog = destinationCatalog ?? [];
  if (catalog.length === 0) {
    const emptyCard = document.createElement("div");
    emptyCard.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = "No Additional Destinations Available";
    const body = document.createElement("div");
    body.className = "sub";
    body.textContent =
      "All outgoing destinations declared in connectors.config.json are already enabled. To register a new destination plugin (such as Muse or a custom sink), add it to connectors.config.json with enabled: false and click Refresh.";
    emptyCard.append(h2, body);
    frag.appendChild(emptyCard);
    return frag;
  }

  const catalogCard = document.createElement("div");
  catalogCard.className = "card";
  const catHeading = document.createElement("h2");
  catHeading.textContent = "Available Templates";
  catalogCard.appendChild(catHeading);

  const grid = document.createElement("div");
  grid.className = "catalog-grid";
  const selectedItem =
    catalog.find((item) => item.id === selectedCatalogDestinationId) ?? catalog[0]!;
  selectedCatalogDestinationId = selectedItem.id;

  for (const item of catalog) {
    const cardBtn = document.createElement("button");
    cardBtn.type = "button";
    cardBtn.className = "catalog-card";
    if (item.id === selectedItem.id) {
      cardBtn.classList.add("selected");
    }
    if (!item.available) {
      cardBtn.classList.add("unavailable");
    }
    cardBtn.dataset["focusKey"] = `add-dest:select:${item.id}`;

    const head = document.createElement("div");
    head.className = "card-header";
    const title = document.createElement("strong");
    title.textContent = item.displayName;
    const badge = createBadge(
      item.available ? "ok" : "unavailable",
      item.available ? "Available" : "Unavailable",
    );
    head.append(title, badge);

    const subText = document.createElement("div");
    subText.className = "sub";
    subText.textContent = item.subtitle;

    const idMeta = document.createElement("div");
    idMeta.className = "route-sub";
    idMeta.textContent = `${item.id} · ${item.platforms.join(", ")}`;

    cardBtn.append(head, subText, idMeta);
    cardBtn.addEventListener("click", () => {
      selectedCatalogDestinationId = item.id;
      addDestinationError = null;
      if (currentState) {
        render(currentState);
      }
    });
    grid.appendChild(cardBtn);
  }
  catalogCard.appendChild(grid);
  frag.appendChild(catalogCard);

  const configCard = document.createElement("div");
  configCard.className = "card";
  const cfgTitle = document.createElement("h2");
  cfgTitle.textContent = `Configure ${selectedItem.displayName}`;
  configCard.appendChild(cfgTitle);

  if (!selectedItem.available) {
    const unavail = document.createElement("div");
    unavail.className = "banner warn";
    unavail.textContent =
      selectedItem.unavailableReason ??
      `${selectedItem.displayName} is unavailable on this platform.`;
    configCard.appendChild(unavail);
    frag.appendChild(configCard);
    return frag;
  }

  const { fields, hasSecretFields } = extractFormFieldsFromConfigSchema(selectedItem);
  if (hasSecretFields) {
    const secretNotice = document.createElement("div");
    secretNotice.className = "sub";
    secretNotice.style.marginBottom = "10px";
    secretNotice.textContent =
      "Password and token fields are encrypted in OS keychain storage and are never saved in plaintext to connectors.user.json.";
    configCard.appendChild(secretNotice);
  }

  const formKey = `add-destination:${selectedItem.id}`;
  const form = document.createElement("form");
  form.className = "ui-form";

  if (fields.length === 0) {
    const noFields = document.createElement("div");
    noFields.className = "sub";
    noFields.textContent = "No additional configuration fields are required for this destination.";
    form.appendChild(noFields);
  } else {
    for (const field of fields) {
      const currentVal = getFormFieldDraftValue(formKey, field);
      const fieldWrap = document.createElement("div");
      const isInline = field.type === "checkbox" || field.type === "toggle";
      fieldWrap.className = isInline ? "ui-form-field inline" : "ui-form-field";
      const inputId = `field-${formKey}-${field.name}`;
      const focusKey = `form:${formKey}:${field.name}`;

      if (isInline) {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = inputId;
        input.checked = Boolean(currentVal);
        input.dataset["focusKey"] = focusKey;
        input.addEventListener("change", () => {
          setFormFieldDraftValue(formKey, field.name, input.checked);
        });
        const label = document.createElement("label");
        label.htmlFor = inputId;
        label.className = "ui-form-label";
        label.textContent = field.label;
        fieldWrap.append(input, label);
      } else if (field.type === "select") {
        const label = document.createElement("label");
        label.htmlFor = inputId;
        label.className = "ui-form-label";
        label.textContent = field.label;

        const select = document.createElement("select");
        select.id = inputId;
        select.required = Boolean(field.required);
        select.dataset["focusKey"] = focusKey;
        for (const opt of field.options ?? []) {
          const option = document.createElement("option");
          option.value = opt.value;
          option.textContent = opt.label;
          select.appendChild(option);
        }
        select.value = String(currentVal);
        select.addEventListener("change", () => {
          setFormFieldDraftValue(formKey, field.name, select.value);
        });
        fieldWrap.append(label, select);
      } else {
        const label = document.createElement("label");
        label.htmlFor = inputId;
        label.className = "ui-form-label";
        label.textContent = field.label;

        const input = document.createElement("input");
        input.id = inputId;
        input.type = field.type;
        input.value = String(currentVal);
        if (field.placeholder) {
          input.placeholder = field.placeholder;
        }
        if (field.required) {
          input.required = true;
        }
        if (field.min !== undefined) {
          input.min = String(field.min);
        }
        if (field.max !== undefined) {
          input.max = String(field.max);
        }
        input.dataset["focusKey"] = focusKey;
        input.addEventListener("input", () => {
          setFormFieldDraftValue(formKey, field.name, input.value);
        });
        fieldWrap.append(label, input);
      }
      form.appendChild(fieldWrap);
    }
  }

  const submitRow = document.createElement("div");
  submitRow.className = "row";
  submitRow.style.marginTop = "6px";

  const submitBtn = document.createElement("button");
  submitBtn.type = "submit";
  submitBtn.className = "btn primary";
  submitBtn.disabled = addDestinationSubmitting;
  submitBtn.textContent = addDestinationSubmitting ? "Adding…" : "Add Destination";
  submitBtn.dataset["focusKey"] = `add-dest:submit:${selectedItem.id}`;

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.dataset["focusKey"] = "add-dest:cancel";
  cancelBtn.addEventListener("click", () => {
    navigateTo({ kind: "overview" });
  });

  submitRow.append(submitBtn, cancelBtn);
  form.appendChild(submitRow);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!form.reportValidity() || addDestinationSubmitting) {
      return;
    }

    const configPayload: Record<string, unknown> = {};
    for (const field of fields) {
      const val = getFormFieldDraftValue(formKey, field);
      if (field.type === "number") {
        if (typeof val === "number") {
          if (Number.isFinite(val)) {
            configPayload[field.name] = val;
          }
        } else if (typeof val === "string") {
          const trimmed = val.trim();
          if (trimmed.length > 0) {
            const num = Number(trimmed);
            if (Number.isFinite(num)) {
              configPayload[field.name] = num;
            }
          }
        }
      } else if (field.type === "checkbox" || field.type === "toggle") {
        configPayload[field.name] = Boolean(val);
      } else {
        const str = String(val);
        if (str.length > 0 || field.required) {
          configPayload[field.name] = str;
        }
      }
    }

    const addFn = bridge.destinations?.addDestination;
    if (typeof addFn !== "function") {
      addDestinationError = "Destination catalog bridge is unavailable.";
      if (currentState) {
        render(currentState);
      }
      return;
    }

    addDestinationSubmitting = true;
    addDestinationError = null;
    if (currentState) {
      render(currentState);
    }

    void addFn({ id: selectedItem.id, config: configPayload })
      .then((res) => {
        addDestinationSubmitting = false;
        if (!res.ok) {
          addDestinationError =
            res.errorMessage ?? res.errorCode ?? "Failed to add destination.";
          render(res.state);
          return;
        }
        formDrafts.delete(formKey);
        destinationCatalog = null;
        actionFeedbackByConnector.set(`outgoing:${selectedItem.id}`, {
          tone: "ok",
          message: `${selectedItem.displayName} added and active.`,
        });
        activeView = {
          kind: "connector",
          direction: "outgoing",
          id: selectedItem.id,
        };
        render(res.state);
      })
      .catch((err) => {
        addDestinationSubmitting = false;
        addDestinationError = err instanceof Error ? err.message : String(err);
        if (currentState) {
          render(currentState);
        }
      });
  });

  configCard.appendChild(form);
  frag.appendChild(configCard);
  return frag;
}

const CAPABILITY_LABELS: Record<DesktopAppCapability, { title: string; detail: string }> = {
  read_memories: {
    title: "Read Memories",
    detail: "Search derived facts, preferences, routines, and episodes.",
  },
  read_original_evidence: {
    title: "Read Original Evidence",
    detail: "Access untrusted-framed original message excerpts and AI captures.",
  },
  contribute_memory: {
    title: "Contribute Memory",
    detail: "Submit notes/excerpts to the Vault as ai_capture evidence.",
  },
  read_organizer: {
    title: "Read Organizer",
    detail: "Read calendar events, tasks, reminders, and proposals.",
  },
  manage_organizer: {
    title: "Manage Organizer",
    detail: "Create or update tasks, reminders, and calendar actions.",
  },
  access_shared_spaces: {
    title: "Access Shared Spaces",
    detail: "Read shared household or family Space memory & plans.",
  },
};

function renderEmailForwardingView(state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();
  const emailApi = bridge.emailForwarding;

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "Email Forwarding";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Forward important emails via your private @in.mnevie.com forwarding address with zero plaintext storage in Cloud Postgres.";
  left.append(h1, sub);
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = emailForwardingLoading ? "Refreshing…" : "Refresh";
  refreshBtn.disabled = emailForwardingLoading;
  refreshBtn.dataset["focusKey"] = "email:refresh";
  refreshBtn.addEventListener("click", () => {
    void openEmailForwardingView();
  });
  header.append(left, refreshBtn);
  frag.appendChild(header);

  if (emailForwardingFeedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${emailForwardingFeedback.tone === "ok" ? "ok" : "error"}`;
    fb.textContent = emailForwardingFeedback.message;
    frag.appendChild(fb);
  }

  const disclosureBanner = document.createElement("div");
  disclosureBanner.className = "banner info";
  const dTitle = document.createElement("div");
  dTitle.className = "banner-title";
  dTitle.textContent = "Resend Retention & Processing Disclosure";
  const dBody = document.createElement("div");
  dBody.className = "banner-body";
  dBody.textContent =
    "Inbound forwarded emails are processed by Resend (up to 48-hour transient webhook delivery retention; 30-day operational metadata & quarantine review logs). Raw email bodies are sealed immediately to your Brain public key and never persisted in plaintext in Cloud Postgres.";
  disclosureBanner.append(dTitle, dBody);
  frag.appendChild(disclosureBanner);

  const ef = emailForwardingState;
  const fallbackQuota = state.brainStatus?.emailQuota;
  const quotaUsed = ef?.quotaMeter.used ?? fallbackQuota?.used ?? 0;
  const quotaLimit = ef?.quotaMeter.limit ?? fallbackQuota?.limit ?? 150;
  const quotaExceeded = ef?.quotaMeter.exceeded ?? (quotaUsed >= quotaLimit);
  const quotaWarning = ef?.quotaMeter.warning ?? (quotaUsed >= Math.ceil(quotaLimit * 0.8));

  if (!ef || !ef.forwardingAddress) {
    const setupCard = document.createElement("div");
    setupCard.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = "Activate Private Forwarding Address";
    setupCard.appendChild(h2);

    if (ef && !ef.signedIn) {
      const signInMsg = document.createElement("div");
      signInMsg.className = "sub";
      signInMsg.textContent =
        "Sign in to your Mnevie Cloud account (Outgoing → Mnevie Cloud) to provision and manage your forwarding address.";
      setupCard.appendChild(signInMsg);
    } else {
      const checkRow = document.createElement("div");
      checkRow.className = "ui-form-field inline";
      checkRow.style.margin = "10px 0";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.id = "email-resend-retention-checkbox";
      chk.checked = emailResendAcceptedDraft;
      chk.dataset["focusKey"] = "email:retention-accept";
      chk.addEventListener("change", () => {
        emailResendAcceptedDraft = chk.checked;
        if (currentState) render(currentState);
      });
      const lbl = document.createElement("label");
      lbl.htmlFor = "email-resend-retention-checkbox";
      lbl.className = "ui-form-label";
      lbl.textContent =
        "I understand and accept the Resend 48-hour transient delivery and 30-day operational retention disclosure.";
      checkRow.append(chk, lbl);
      setupCard.appendChild(checkRow);

      const enableBtn = document.createElement("button");
      enableBtn.type = "button";
      enableBtn.className = "btn primary";
      enableBtn.textContent = "Enable Email Forwarding";
      enableBtn.disabled = !emailResendAcceptedDraft || !emailApi;
      enableBtn.dataset["focusKey"] = "email:enable-btn";
      enableBtn.addEventListener("click", () => {
        if (!emailApi) return;
        void emailApi
          .enable({ resendRetentionAccepted: emailResendAcceptedDraft })
          .then((res) => {
            if (res.ok && res.data) {
              emailForwardingState = res.data;
              emailExcludedSendersDraft = res.data.excludedSenders.join(", ");
              emailForwardingFeedback = {
                tone: "ok",
                message: "Email forwarding activated.",
              };
            } else {
              emailForwardingFeedback = {
                tone: "error",
                message: res.errorMessage ?? "Failed to enable email forwarding.",
              };
            }
            if (currentState) render(currentState);
          })
          .catch(reportAsyncUiError);
      });
      setupCard.appendChild(enableBtn);
    }
    frag.appendChild(setupCard);
    return frag;
  }

  // Active / provisioned forwarding address card
  const addrCard = document.createElement("div");
  addrCard.className = "card";
  const addrHead = document.createElement("div");
  addrHead.className = "card-header";
  const addrTitle = document.createElement("h2");
  addrTitle.textContent = "Forwarding Address";
  const statusLabel =
    ef.forwardingAddress.status === "active"
      ? "Active"
      : ef.forwardingAddress.status === "paused"
        ? "Paused"
        : "Disabled";
  addrHead.append(
    addrTitle,
    createBadge(
      ef.forwardingAddress.status === "active"
        ? "connected"
        : ef.forwardingAddress.status === "paused"
          ? "paused"
          : "disconnected",
      statusLabel,
    ),
  );
  addrCard.appendChild(addrHead);

  const codeBlock = document.createElement("div");
  codeBlock.className = "code-block";
  const codeLabel = document.createElement("div");
  codeLabel.className = "sub";
  codeLabel.textContent = "Send or auto-forward emails to:";
  const codeValue = document.createElement("div");
  codeValue.className = "code-value";
  codeValue.textContent = ef.forwardingAddress.forwardingAddress;
  codeBlock.append(codeLabel, codeValue);
  addrCard.appendChild(codeBlock);

  if (ef.verifiedAccountEmail) {
    const verifiedNote = document.createElement("div");
    verifiedNote.className = "sub";
    verifiedNote.style.marginBottom = "10px";
    verifiedNote.textContent = `Verified sender account: ${ef.verifiedAccountEmail}`;
    addrCard.appendChild(verifiedNote);
  }

  const addrActions = document.createElement("div");
  addrActions.className = "row";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn primary";
  copyBtn.textContent = "Copy Address";
  copyBtn.dataset["focusKey"] = "email:copy";
  copyBtn.addEventListener("click", () => {
    const addr = ef.forwardingAddress?.forwardingAddress ?? "";
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      void navigator.clipboard.writeText(addr).then(() => {
        emailForwardingFeedback = { tone: "ok", message: "Forwarding address copied." };
        if (currentState) render(currentState);
      });
    } else {
      emailForwardingFeedback = { tone: "ok", message: `Address: ${addr}` };
      if (currentState) render(currentState);
    }
  });
  addrActions.appendChild(copyBtn);

  const pauseResumeBtn = document.createElement("button");
  pauseResumeBtn.type = "button";
  pauseResumeBtn.className = "btn";
  const isPausedOrDisabled = ef.forwardingAddress.status !== "active";
  pauseResumeBtn.textContent = isPausedOrDisabled ? "Resume Forwarding" : "Pause Forwarding";
  pauseResumeBtn.dataset["focusKey"] = "email:pause-resume";
  pauseResumeBtn.addEventListener("click", () => {
    if (!emailApi) return;
    const nextStatus = isPausedOrDisabled ? "active" : "paused";
    void emailApi
      .update({ status: nextStatus })
      .then((res) => {
        if (res.ok && res.data) {
          emailForwardingState = res.data;
          emailForwardingFeedback = {
            tone: "ok",
            message: nextStatus === "paused" ? "Email forwarding paused." : "Email forwarding resumed.",
          };
        } else {
          emailForwardingFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to update status.",
          };
        }
        if (currentState) render(currentState);
      })
      .catch(reportAsyncUiError);
  });
  addrActions.appendChild(pauseResumeBtn);

  const rotateBtn = document.createElement("button");
  rotateBtn.type = "button";
  rotateBtn.className = "btn";
  rotateBtn.textContent = "Rotate Address";
  rotateBtn.dataset["focusKey"] = "email:rotate";
  rotateBtn.addEventListener("click", () => {
    if (!emailApi) return;
    void emailApi
      .rotate()
      .then((res) => {
        if (res.ok && res.data) {
          emailForwardingState = res.data;
          emailForwardingFeedback = {
            tone: "ok",
            message: "Forwarding address rotated. Update your mail client forwarding filter.",
          };
        } else {
          emailForwardingFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to rotate address.",
          };
        }
        if (currentState) render(currentState);
      })
      .catch(reportAsyncUiError);
  });
  addrActions.appendChild(rotateBtn);

  addrCard.appendChild(addrActions);
  frag.appendChild(addrCard);

  // Daily Quota Meter card
  const quotaCard = document.createElement("div");
  quotaCard.className = "card";
  const qHead = document.createElement("div");
  qHead.className = "card-header";
  const qTitle = document.createElement("h2");
  qTitle.textContent = "Daily Email Quota";
  const qBadge = createBadge(
    quotaExceeded ? "error" : quotaWarning ? "warn" : "ok",
    quotaExceeded
      ? `Cap Reached (${quotaUsed} / ${quotaLimit})`
      : quotaWarning
        ? `High Usage (${quotaUsed} / ${quotaLimit})`
        : `${quotaUsed} / ${quotaLimit} today`,
  );
  qHead.append(qTitle, qBadge);
  quotaCard.appendChild(qHead);

  const barTrack = document.createElement("div");
  barTrack.className = "quota-bar-track";
  const barFill = document.createElement("div");
  barFill.className = `quota-bar-fill${quotaExceeded ? " exceeded" : quotaWarning ? " warn" : ""}`;
  const pct = Math.min(100, Math.round((quotaUsed / Math.max(1, quotaLimit)) * 100));
  barFill.style.width = `${pct}%`;
  barTrack.appendChild(barFill);
  quotaCard.appendChild(barTrack);

  if (quotaExceeded) {
    const capBanner = document.createElement("div");
    capBanner.className = "banner error";
    capBanner.textContent = `Daily cap of ${quotaLimit}/day reached. Additional forwarded emails are deferred until the next UTC day.`;
    quotaCard.appendChild(capBanner);
  } else if (quotaWarning) {
    const warnBanner = document.createElement("div");
    warnBanner.className = "banner warn";
    warnBanner.textContent = `Approaching daily cap (${quotaUsed} of ${quotaLimit} used — >= 80%).`;
    quotaCard.appendChild(warnBanner);
  }

  const qMeta = document.createElement("div");
  qMeta.className = "sub";
  qMeta.textContent = `Remaining today: ${Math.max(0, quotaLimit - quotaUsed)} · Quarantined items: ${ef.quarantineCount}`;
  quotaCard.appendChild(qMeta);
  frag.appendChild(quotaCard);

  // Excluded senders & Quarantine summary card
  const filterCard = document.createElement("div");
  filterCard.className = "card";
  const fTitle = document.createElement("h2");
  fTitle.textContent = "Excluded Senders & Quarantine";
  filterCard.appendChild(fTitle);

  const exclInput = document.createElement("input");
  exclInput.type = "text";
  exclInput.style.width = "100%";
  exclInput.placeholder = "newsletter@example.com, @promo.example.org";
  exclInput.value = emailExcludedSendersDraft;
  exclInput.dataset["focusKey"] = "email:excluded-senders";
  exclInput.addEventListener("input", () => {
    emailExcludedSendersDraft = exclInput.value;
  });

  const saveExclBtn = document.createElement("button");
  saveExclBtn.type = "button";
  saveExclBtn.className = "btn";
  saveExclBtn.style.marginTop = "8px";
  saveExclBtn.textContent = "Save Excluded Senders";
  saveExclBtn.dataset["focusKey"] = "email:save-excluded";
  saveExclBtn.addEventListener("click", () => {
    if (!emailApi) return;
    const entries = emailExcludedSendersDraft
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    void emailApi
      .update({ excludedSenders: entries })
      .then((res) => {
        if (res.ok && res.data) {
          emailForwardingState = res.data;
          emailExcludedSendersDraft = res.data.excludedSenders.join(", ");
          emailForwardingFeedback = { tone: "ok", message: "Excluded senders saved." };
        } else {
          emailForwardingFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to save excluded senders.",
          };
        }
        if (currentState) render(currentState);
      })
      .catch(reportAsyncUiError);
  });

  filterCard.append(exclInput, saveExclBtn);
  frag.appendChild(filterCard);

  return frag;
}

function renderAssistantsView(state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "AI Assistants";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Discover and approve local AI CLI subscriptions on this device so they can be used in the Organizer for task delegation and Q&A.";
  left.append(h1, sub);

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = loadingExternalAssistantsState ? "Scanning…" : "Refresh";
  refreshBtn.disabled = loadingExternalAssistantsState || !bridge.externalAssistants;
  refreshBtn.dataset["focusKey"] = "assistants:refresh";
  refreshBtn.addEventListener("click", () => {
    const api = bridge.externalAssistants;
    if (!api) return;
    loadingExternalAssistantsState = true;
    render(state);
    void api
      .discover()
      .then((next) => {
        cachedExternalAssistantsState = next;
      })
      .finally(() => {
        loadingExternalAssistantsState = false;
        if (currentState) render(currentState);
      });
  });

  header.append(left, refreshBtn);
  frag.appendChild(header);
  frag.appendChild(renderExternalAssistantsCard());
  return frag;
}

function renderMcpView(): DocumentFragment {
  const frag = document.createDocumentFragment();
  const permsApi = bridge.aiPermissions;

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "MCP";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Configure Local MCP loopback access for offline AI apps on this device, and review or revoke Cloud MCP authorizations.";
  left.append(h1, sub);

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.textContent = aiPermissionsLoading ? "Refreshing…" : "Refresh";
  refreshBtn.disabled = aiPermissionsLoading;
  refreshBtn.dataset["focusKey"] = "mcp:refresh";
  refreshBtn.addEventListener("click", () => {
    void openMcpView();
  });
  header.append(left, refreshBtn);
  frag.appendChild(header);

  if (aiPermissionsFeedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${aiPermissionsFeedback.tone === "ok" ? "ok" : "error"}`;
    fb.textContent = aiPermissionsFeedback.message;
    frag.appendChild(fb);
  }

  const ap = aiPermissionsState;

  // Section 1: Local MCP (Always editable offline, no Cloud account required)
  const localCard = document.createElement("div");
  localCard.className = "card";
  const lHead = document.createElement("div");
  lHead.className = "card-header";
  const lTitle = document.createElement("h2");
  lTitle.textContent = "Local MCP (Offline-Capable)";
  lHead.append(lTitle, createBadge("ok", "Works Offline"));
  localCard.appendChild(lHead);

  const localSub = document.createElement("div");
  localSub.className = "sub";
  localSub.style.marginBottom = "10px";
  localSub.textContent =
    "Changes persist locally in encrypted storage and take effect on the very next request—even offline without a Cloud account.";
  localCard.appendChild(localSub);

  const localMcpInfo = ap?.localMcp;
  if (localMcpInfo) {
    const endpointBanner = document.createElement("div");
    endpointBanner.className = `banner ${localMcpInfo.running ? "ok" : "warn"}`;
    endpointBanner.style.marginBottom = "10px";
    endpointBanner.textContent = localMcpInfo.running && localMcpInfo.mcpUrl
      ? `Local MCP Loopback Active: ${localMcpInfo.mcpUrl} (127.0.0.1 only, offline & accountless read-only supported)`
      : "Local MCP Loopback server is currently inactive.";
    localCard.appendChild(endpointBanner);
  }

  if (lastIssuedLocalToken) {
    const issued = lastIssuedLocalToken;
    const tokenBox = document.createElement("div");
    tokenBox.className = "step-item";
    tokenBox.style.marginBottom = "12px";

    const tokHead = document.createElement("div");
    tokHead.className = "step-head";
    const tokTitle = document.createElement("div");
    tokTitle.className = "step-title";
    tokTitle.textContent = `One-Time Local MCP Token for ${issued.clientId} (copy now — not stored in plaintext)`;
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.addEventListener("click", () => {
      lastIssuedLocalToken = null;
      if (currentState) render(currentState);
    });
    tokHead.append(tokTitle, dismissBtn);
    tokenBox.appendChild(tokHead);

    const tokCode = document.createElement("pre");
    tokCode.style.whiteSpace = "pre-wrap";
    tokCode.style.wordBreak = "break-all";
    tokCode.style.fontSize = "12px";
    tokCode.style.margin = "8px 0";
    tokCode.textContent = issued.token;
    tokenBox.appendChild(tokCode);

    const mcpUrl = localMcpInfo?.mcpUrl ?? "http://127.0.0.1:39175/mcp";
    const portStr = String(localMcpInfo?.port ?? 39175);
    const stdioScript = localMcpInfo?.stdioScriptPath ?? "dist/runtime/local-mcp-stdio.js";
    const nodeCmd = localMcpInfo?.nodeCommand ?? "node";

    const httpSnippet = JSON.stringify(
      {
        mcpServers: {
          "mnevie-local": {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${issued.token}`,
            },
          },
        },
      },
      null,
      2,
    );

    const stdioSnippet = JSON.stringify(
      {
        mcpServers: {
          "mnevie-local": {
            command: nodeCmd,
            args: [stdioScript, "--port", portStr, "--client-id", issued.clientId],
            env: {
              MNEVIE_LOCAL_MCP_TOKEN: issued.token,
            },
          },
        },
      },
      null,
      2,
    );

    const copyRow = document.createElement("div");
    copyRow.className = "row";

    const copyText = (label: string, value: string) => {
      void navigator.clipboard?.writeText(value).then(() => {
        aiPermissionsFeedback = { tone: "ok", message: `Copied ${label} to clipboard.` };
        if (currentState) render(currentState);
      });
    };

    const copyTokBtn = document.createElement("button");
    copyTokBtn.type = "button";
    copyTokBtn.className = "btn";
    copyTokBtn.textContent = "Copy Token";
    copyTokBtn.dataset["focusKey"] = `settings:copy-token:${issued.clientId}`;
    copyTokBtn.addEventListener("click", () => copyText("Bearer token", issued.token));

    const copyHttpBtn = document.createElement("button");
    copyHttpBtn.type = "button";
    copyHttpBtn.className = "btn";
    copyHttpBtn.textContent = "Copy 127.0.0.1 Config";
    copyHttpBtn.dataset["focusKey"] = `settings:copy-http-config:${issued.clientId}`;
    copyHttpBtn.addEventListener("click", () => copyText("127.0.0.1 HTTP config", httpSnippet));

    const copyStdioBtn = document.createElement("button");
    copyStdioBtn.type = "button";
    copyStdioBtn.className = "btn";
    copyStdioBtn.textContent = "Copy stdio Config";
    copyStdioBtn.dataset["focusKey"] = `settings:copy-stdio-config:${issued.clientId}`;
    copyStdioBtn.addEventListener("click", () => copyText("stdio bridge config", stdioSnippet));

    copyRow.append(copyTokBtn, copyHttpBtn, copyStdioBtn);
    tokenBox.appendChild(copyRow);
    localCard.appendChild(tokenBox);
  }

  // Add/register local AI app form
  const addForm = document.createElement("div");
  addForm.className = "ui-form";
  const inputRow = document.createElement("div");
  inputRow.className = "row";

  const cidInput = document.createElement("input");
  cidInput.type = "text";
  cidInput.placeholder = "Client ID (e.g. claude-desktop)";
  cidInput.value = newLocalAppClientIdDraft;
  cidInput.dataset["focusKey"] = "settings:new-client-id";
  cidInput.addEventListener("input", () => {
    newLocalAppClientIdDraft = cidInput.value;
  });

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "App Name (e.g. Claude Desktop)";
  nameInput.value = newLocalAppNameDraft;
  nameInput.dataset["focusKey"] = "settings:new-app-name";
  nameInput.addEventListener("input", () => {
    newLocalAppNameDraft = nameInput.value;
  });

  inputRow.append(cidInput, nameInput);
  addForm.appendChild(inputRow);

  const newCapsGrid = document.createElement("div");
  newCapsGrid.className = "cap-grid";
  for (const cap of DESKTOP_APP_CAPABILITIES) {
    const lbl = document.createElement("label");
    lbl.className = "cap-toggle";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = newLocalAppCapsDraft.has(cap);
    chk.dataset["focusKey"] = `settings:new-cap:${cap}`;
    chk.addEventListener("change", () => {
      if (chk.checked) newLocalAppCapsDraft.add(cap);
      else newLocalAppCapsDraft.delete(cap);
    });
    const span = document.createElement("span");
    span.textContent = CAPABILITY_LABELS[cap].title;
    lbl.append(chk, span);
    newCapsGrid.appendChild(lbl);
  }
  addForm.appendChild(newCapsGrid);

  const grantBtn = document.createElement("button");
  grantBtn.type = "button";
  grantBtn.className = "btn primary";
  grantBtn.textContent = "Grant Local MCP Client";
  grantBtn.disabled = !permsApi;
  grantBtn.dataset["focusKey"] = "settings:grant-local";
  grantBtn.addEventListener("click", () => {
    if (!permsApi) return;
    if (!newLocalAppClientIdDraft.trim() || !newLocalAppNameDraft.trim()) {
      aiPermissionsFeedback = {
        tone: "error",
        message: "Both Client ID and App Name are required.",
      };
      if (currentState) render(currentState);
      return;
    }
    void permsApi
      .grantLocalApp({
        clientId: newLocalAppClientIdDraft.trim(),
        appName: newLocalAppNameDraft.trim(),
        capabilities: Array.from(newLocalAppCapsDraft),
      })
      .then((res) => {
        aiPermissionsState = res.data;
        if (res.issuedToken) {
          lastIssuedLocalToken = res.issuedToken;
        }
        newLocalAppClientIdDraft = "";
        newLocalAppNameDraft = "";
        aiPermissionsFeedback = { tone: "ok", message: "Local AI app permissions saved." };
        if (currentState) render(currentState);
      })
      .catch(reportAsyncUiError);
  });
  addForm.appendChild(grantBtn);
  localCard.appendChild(addForm);

  // List existing local AI apps
  const localApps = ap?.localApps ?? [];
  if (localApps.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sub";
    empty.style.marginTop = "12px";
    empty.textContent = "No local AI apps registered yet.";
    localCard.appendChild(empty);
  } else {
    for (const appGrant of localApps) {
      const appBox = document.createElement("div");
      appBox.className = "step-item";
      appBox.style.marginTop = "10px";

      const head = document.createElement("div");
      head.className = "step-head";
      const titleWrap = document.createElement("div");
      const title = document.createElement("span");
      title.className = "step-title";
      title.textContent = `${appGrant.appName} `;
      const idSub = document.createElement("span");
      idSub.className = "sub";
      idSub.textContent = `(${appGrant.clientId})`;
      titleWrap.append(title, idSub);

      const rightControls = document.createElement("div");
      rightControls.className = "row";
      if (appGrant.tokenPrefix) {
        const tokMeta = document.createElement("span");
        tokMeta.className = "sub";
        tokMeta.textContent = `Token ${appGrant.tokenPrefix}…`;
        rightControls.appendChild(tokMeta);
      }
      const statusBadge = createBadge(
        appGrant.revokedAt ? "error" : "ok",
        appGrant.revokedAt ? "Revoked" : "Active",
      );
      rightControls.appendChild(statusBadge);

      if (!appGrant.revokedAt) {
        const rotateBtn = document.createElement("button");
        rotateBtn.type = "button";
        rotateBtn.className = "btn";
        rotateBtn.textContent = "Rotate Token";
        rotateBtn.dataset["focusKey"] = `settings:rotate-local:${appGrant.clientId}`;
        rotateBtn.addEventListener("click", () => {
          if (!permsApi) return;
          void permsApi
            .rotateLocalAppToken(appGrant.clientId)
            .then((res) => {
              aiPermissionsState = res.data;
              if (res.issuedToken) {
                lastIssuedLocalToken = res.issuedToken;
              }
              aiPermissionsFeedback = {
                tone: "ok",
                message: `Rotated local MCP token for ${appGrant.appName}. Copy the new one-time token above.`,
              };
              if (currentState) render(currentState);
            })
            .catch(reportAsyncUiError);
        });
        rightControls.appendChild(rotateBtn);

        const revokeBtn = document.createElement("button");
        revokeBtn.type = "button";
        revokeBtn.className = "btn danger";
        revokeBtn.textContent = "Revoke Immediately";
        revokeBtn.dataset["focusKey"] = `settings:revoke-local:${appGrant.clientId}`;
        revokeBtn.addEventListener("click", () => {
          if (!permsApi) return;
          void permsApi
            .revokeLocalApp(appGrant.clientId)
            .then((res) => {
              aiPermissionsState = res.data;
              if (lastIssuedLocalToken?.clientId === appGrant.clientId) {
                lastIssuedLocalToken = null;
              }
              aiPermissionsFeedback = {
                tone: "ok",
                message: `Revoked ${appGrant.appName} immediately offline.`,
              };
              if (currentState) render(currentState);
            })
            .catch(reportAsyncUiError);
        });
        rightControls.appendChild(revokeBtn);
      }

      head.append(titleWrap, rightControls);
      appBox.appendChild(head);

      const capsGrid = document.createElement("div");
      capsGrid.className = "cap-grid";
      for (const cap of DESKTOP_APP_CAPABILITIES) {
        const lbl = document.createElement("label");
        lbl.className = "cap-toggle";
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.checked = !appGrant.revokedAt && appGrant.capabilities.includes(cap);
        chk.dataset["focusKey"] = `settings:cap:${appGrant.clientId}:${cap}`;
        chk.addEventListener("change", () => {
          if (!permsApi) return;
          void permsApi
            .toggleLocalCapability({
              clientId: appGrant.clientId,
              appName: appGrant.appName,
              capability: cap,
              enabled: chk.checked,
            })
            .then((res) => {
              aiPermissionsState = res.data;
              if (currentState) render(currentState);
            })
            .catch(reportAsyncUiError);
        });
        const span = document.createElement("span");
        span.textContent = CAPABILITY_LABELS[cap].title;
        lbl.append(chk, span);
        capsGrid.appendChild(lbl);
      }
      appBox.appendChild(capsGrid);
      localCard.appendChild(appBox);
    }
  }
  frag.appendChild(localCard);

  // Section 2: Cloud MCP
  const cloudCard = document.createElement("div");
  cloudCard.className = "card";
  const cHead = document.createElement("div");
  cHead.className = "card-header";
  const cTitle = document.createElement("h2");
  cTitle.textContent = "Cloud MCP";
  const isCloudOffline = !ap || ap.cloudOffline || !ap.signedIn;
  cHead.append(
    cTitle,
    createBadge(
      isCloudOffline ? "warn" : "connected",
      isCloudOffline ? "Offline — local apps remain editable" : "Online",
    ),
  );
  cloudCard.appendChild(cHead);

  if (isCloudOffline) {
    const offBanner = document.createElement("div");
    offBanner.className = "banner warn";
    offBanner.textContent =
      "Offline or not signed in to Mnevie Cloud. Cached Cloud AI app authorizations are read-only until reconnected; local AI apps above remain editable and revocable.";
    cloudCard.appendChild(offBanner);
  }

  const cloudApps = ap?.cloudApps ?? [];
  if (cloudApps.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sub";
    empty.textContent = "No authorized Cloud AI apps found.";
    cloudCard.appendChild(empty);
  } else {
    for (const client of cloudApps) {
      const box = document.createElement("div");
      box.className = "step-item";
      box.style.marginTop = "8px";
      const head = document.createElement("div");
      head.className = "step-head";

      const info = document.createElement("div");
      const nameEl = document.createElement("div");
      nameEl.className = "step-title";
      nameEl.textContent = `${client.name ?? client.id} (${client.id})`;
      const scopesRow = document.createElement("div");
      scopesRow.className = "scope-pill-row";
      for (const scope of client.scopes) {
        const pill = document.createElement("span");
        pill.className = "scope-pill";
        pill.textContent = scope;
        scopesRow.appendChild(pill);
      }
      info.append(nameEl, scopesRow);

      const revokeBtn = document.createElement("button");
      revokeBtn.type = "button";
      revokeBtn.className = "btn danger";
      revokeBtn.textContent = "Revoke";
      revokeBtn.disabled = isCloudOffline || !permsApi;
      revokeBtn.dataset["focusKey"] = `settings:revoke-cloud:${client.id}`;
      revokeBtn.addEventListener("click", () => {
        if (!permsApi) return;
        void permsApi
          .revokeCloudApp(client.id)
          .then((res) => {
            aiPermissionsState = res.data;
            aiPermissionsFeedback = res.ok
              ? { tone: "ok", message: `Revoked Cloud AI app ${client.name ?? client.id}.` }
              : { tone: "error", message: res.errorMessage ?? "Failed to revoke Cloud AI app." };
            if (currentState) render(currentState);
          })
          .catch(reportAsyncUiError);
      });

      head.append(info, revokeBtn);
      box.appendChild(head);
      cloudCard.appendChild(box);
    }
  }

  frag.appendChild(cloudCard);
  return frag;
}

let cachedExternalAssistantsState: ExternalAssistantsUiState | null = null;
let loadingExternalAssistantsState = false;

function renderExternalAssistantsCard(): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["externalAssistantsCard"] = "true";

  const headRow = document.createElement("div");
  headRow.className = "card-header";
  const title = document.createElement("h2");
  title.textContent = "Local AI CLI Subscriptions";
  headRow.append(title);

  const desc = document.createElement("p");
  desc.className = "sub";
  desc.textContent =
    "Mnevie discovers local AI CLIs (Claude, ChatGPT Codex, Gemini, Muse) strictly on this device. Only assistants you explicitly approve below become visible in the Organizer.";
  card.append(headRow, desc);

  const api = bridge.externalAssistants;
  if (!api) {
    return card;
  }

  if (!cachedExternalAssistantsState && !loadingExternalAssistantsState) {
    loadingExternalAssistantsState = true;
    void api
      .getState()
      .then((next) => {
        cachedExternalAssistantsState = next;
      })
      .finally(() => {
        loadingExternalAssistantsState = false;
        if (currentState) render(currentState);
      });
  }

  if (!cachedExternalAssistantsState) {
    const loadingEl = document.createElement("div");
    loadingEl.className = "muted";
    loadingEl.textContent = "Discovering local AI CLIs…";
    card.appendChild(loadingEl);
    return card;
  }

  const list = document.createElement("div");
  list.style.display = "grid";
  list.style.gap = "8px";
  list.style.marginTop = "10px";

  for (const item of cachedExternalAssistantsState.assistants) {
    const row = document.createElement("div");
    row.style.border = "1px solid var(--border)";
    row.style.borderRadius = "8px";
    row.style.padding = "10px 12px";

    const top = document.createElement("div");
    top.style.display = "flex";
    top.style.justifyContent = "space-between";
    top.style.alignItems = "center";
    top.style.gap = "8px";

    const info = document.createElement("div");
    const nameEl = document.createElement("strong");
    nameEl.textContent = `${item.displayName} (${item.cliBinary})`;
    const statusEl = document.createElement("div");
    statusEl.className = "muted";
    statusEl.style.fontSize = "12px";
    statusEl.textContent = `${item.statusLabel}${item.cliVersion ? ` · ${item.cliVersion}` : ""}${item.accountLabel ? ` · ${item.accountLabel}` : ""}`;
    info.append(nameEl, statusEl);

    const approveLabel = document.createElement("label");
    approveLabel.style.display = "inline-flex";
    approveLabel.style.alignItems = "center";
    approveLabel.style.gap = "6px";
    const approveCb = document.createElement("input");
    approveCb.type = "checkbox";
    approveCb.checked = item.approved;
    approveCb.disabled = !item.installed;
    approveCb.addEventListener("change", () => {
      void api
        .setApproval({ provider: item.provider, approved: approveCb.checked })
        .then((next) => {
          cachedExternalAssistantsState = next;
          if (currentState) render(currentState);
        });
    });
    const approveText = document.createElement("span");
    approveText.textContent = "Approve for Organizer";
    approveLabel.append(approveCb, approveText);

    top.append(info, approveLabel);
    row.appendChild(top);

    if (item.approved) {
      const caps = document.createElement("div");
      caps.style.display = "flex";
      caps.style.gap = "14px";
      caps.style.marginTop = "8px";
      caps.style.fontSize = "12.5px";

      const makeCap = (
        labelText: string,
        checked: boolean,
        onToggle: (val: boolean) => void,
      ) => {
        const lbl = document.createElement("label");
        lbl.style.display = "inline-flex";
        lbl.style.alignItems = "center";
        lbl.style.gap = "5px";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = checked;
        cb.addEventListener("change", () => onToggle(cb.checked));
        const txt = document.createElement("span");
        txt.textContent = labelText;
        lbl.append(cb, txt);
        return lbl;
      };

      caps.append(
        makeCap("Allow Task Delegation", item.canTaskDelegation, (val) => {
          void api
            .setApproval({ provider: item.provider, canTaskDelegation: val })
            .then((next) => {
              cachedExternalAssistantsState = next;
              if (currentState) render(currentState);
            });
        }),
        makeCap("Allow Feed Q&A", item.canFeedQa, (val) => {
          void api
            .setApproval({ provider: item.provider, canFeedQa: val })
            .then((next) => {
              cachedExternalAssistantsState = next;
              if (currentState) render(currentState);
            });
        }),
      );
      row.appendChild(caps);
    }

    list.appendChild(row);
  }

  card.appendChild(list);

  if (cachedExternalAssistantsState.syncError) {
    const errEl = document.createElement("div");
    errEl.className = "muted";
    errEl.style.marginTop = "8px";
    errEl.textContent = `Sync status: ${cachedExternalAssistantsState.syncError}`;
    card.appendChild(errEl);
  }
  return card;
}

function renderVaultView(state: AppUiState): DocumentFragment {
  const frag = document.createDocumentFragment();

  const header = document.createElement("div");
  header.className = "page-header";
  const left = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = "Vault & Account Safety";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "1:1 Vault-to-account binding, guided second-device switch, shared-Mac sign-out, and password-encrypted .mnevie-vault backups.";
  left.append(h1, sub);
  header.appendChild(left);
  frag.appendChild(header);

  if (vaultActionFeedback) {
    const fb = document.createElement("div");
    fb.className = `banner ${vaultActionFeedback.tone === "ok" ? "ok" : "error"}`;
    fb.textContent = vaultActionFeedback.message;
    frag.appendChild(fb);
  }

  const vl = state.vaultLifecycle;
  const vaultApi = bridge.vault;
  const mnevieAcct = state.mnevieAccount;
  const mnevieApi = bridge.mnevieAccount;

  // 0. Mnevie Account Connection
  if (mnevieAcct) {
    const acctCard = document.createElement("div");
    acctCard.className = "card";
    const acctHdr = document.createElement("div");
    acctHdr.className = "card-header";
    const acctTitle = document.createElement("h2");
    acctTitle.textContent = "Mnevie Account";
    acctHdr.appendChild(acctTitle);
    acctCard.appendChild(acctHdr);

    if (mnevieAccountFeedback) {
      const afb = document.createElement("div");
      afb.className = `banner ${mnevieAccountFeedback.tone === "ok" ? "ok" : "error"}`;
      afb.textContent = mnevieAccountFeedback.message;
      acctCard.appendChild(afb);
    }

    const acctGrid = document.createElement("div");
    acctGrid.className = "grid";
    const acctStatusLabel =
      mnevieAcct.status === "authenticated"
        ? "Connected"
        : mnevieAcct.status === "requires_reconnect"
          ? "Reconnect Required"
          : "Signed Out";
    const acctMetrics: Array<{ label: string; value: string }> = [
      { label: "Status", value: acctStatusLabel },
      { label: "Cloud Endpoint", value: mnevieAcct.authBaseUrl },
      ...(mnevieAcct.lastError ? [{ label: "Last Error", value: mnevieAcct.lastError }] : []),
    ];
    for (const m of acctMetrics) {
      const box = document.createElement("div");
      box.className = "metric";
      const lbl = document.createElement("div");
      lbl.className = "label";
      lbl.textContent = m.label;
      const val = document.createElement("div");
      val.className = "val";
      val.textContent = m.value;
      box.append(lbl, val);
      acctGrid.appendChild(box);
    }
    acctCard.appendChild(acctGrid);

    if (mnevieApi) {
      const acctBtnRow = document.createElement("div");
      acctBtnRow.className = "row";
      if (mnevieAcct.status !== "authenticated") {
        const signInBtn = document.createElement("button");
        signInBtn.type = "button";
        signInBtn.className = "btn primary";
        signInBtn.textContent = mnevieAccountLoading
          ? "Signing in…"
          : mnevieAcct.status === "requires_reconnect"
            ? "Reconnect Mnevie Account"
            : "Sign in to Mnevie";
        signInBtn.disabled = mnevieAccountLoading;
        signInBtn.dataset["focusKey"] = "vault:mnevie-sign-in";
        signInBtn.addEventListener("click", () => {
          mnevieAccountLoading = true;
          mnevieAccountFeedback = null;
          if (currentState) render(currentState);
          void mnevieApi
            .signIn()
            .then((res) => {
              mnevieAccountFeedback = res.ok
                ? { tone: "ok", message: "Signed in to Mnevie." }
                : {
                    tone: "error",
                    message: res.errorMessage ?? "Failed to sign in to Mnevie.",
                  };
            })
            .catch(reportAsyncUiError)
            .finally(() => {
              mnevieAccountLoading = false;
              if (currentState) render(currentState);
            });
        });
        acctBtnRow.appendChild(signInBtn);
      } else {
        const signOutBtn = document.createElement("button");
        signOutBtn.type = "button";
        signOutBtn.className = "btn";
        signOutBtn.textContent = mnevieAccountLoading ? "Signing out…" : "Sign out of Mnevie";
        signOutBtn.disabled = mnevieAccountLoading;
        signOutBtn.dataset["focusKey"] = "vault:mnevie-sign-out";
        signOutBtn.addEventListener("click", () => {
          mnevieAccountLoading = true;
          mnevieAccountFeedback = null;
          if (currentState) render(currentState);
          void mnevieApi
            .signOut()
            .then((res) => {
              mnevieAccountFeedback = res.ok
                ? { tone: "ok", message: "Signed out of Mnevie." }
                : {
                    tone: "error",
                    message: res.errorMessage ?? "Failed to sign out of Mnevie.",
                  };
            })
            .catch(reportAsyncUiError)
            .finally(() => {
              mnevieAccountLoading = false;
              if (currentState) render(currentState);
            });
        });
        acctBtnRow.appendChild(signOutBtn);
      }
      acctCard.appendChild(acctBtnRow);
    }
    frag.appendChild(acctCard);
  }

  // 1. Vault Binding Summary
  const summaryCard = document.createElement("div");
  summaryCard.className = "card";
  const sh2 = document.createElement("h2");
  sh2.textContent = "Local Vault Status";
  summaryCard.appendChild(sh2);

  if (!vl) {
    const missing = document.createElement("div");
    missing.className = "sub";
    missing.textContent = "Vault lifecycle status is initializing…";
    summaryCard.appendChild(missing);
    frag.appendChild(summaryCard);
    return frag;
  }

  const grid = document.createElement("div");
  grid.className = "grid";
  const metrics: Array<{ label: string; value: string }> = [
    { label: "Vault ID", value: vl.vaultId },
    {
      label: "Bound Account",
      value: vl.boundUserId
        ? `${vl.boundUserLabel ?? vl.boundUserId} (${vl.boundUserId})`
        : "Local-only (unbound)",
    },
    { label: "Writer Lease", value: `${vl.leaseMode} (gen ${vl.writerGeneration})` },
    {
      label: "Vault Keys",
      value: `${vl.hasVaultDek ? "DEK Isolated" : "No DEK"} · ${vl.hasInboxKeypair ? "Inbox Keypair" : "No Inbox Key"}`,
    },
    { label: "Organizer Seq", value: String(vl.lastOrganizerEventSeq) },
    { label: "Archived Profiles", value: String(vl.archivedProfilesCount) },
  ];
  for (const m of metrics) {
    const box = document.createElement("div");
    box.className = "metric";
    const lbl = document.createElement("div");
    lbl.className = "label";
    lbl.textContent = m.label;
    const val = document.createElement("div");
    val.className = "val";
    val.textContent = m.value;
    box.append(lbl, val);
    grid.appendChild(box);
  }
  summaryCard.appendChild(grid);
  frag.appendChild(summaryCard);

  // 2. 1:1 Vault Binding Collision Resolution Card
  if (vl.pendingCollision) {
    const collision = vl.pendingCollision;
    const colCard = document.createElement("div");
    colCard.className = "card";
    const banner = document.createElement("div");
    banner.className = "banner warn";
    const bTitle = document.createElement("div");
    bTitle.className = "banner-title";
    bTitle.textContent =
      collision.collisionKind === "bound_to_different_account"
        ? "Account Mismatch: Vault Bound to Different Mnevie Account"
        : "Local Vault vs Existing Cloud Vault";
    const bBody = document.createElement("div");
    bBody.className = "banner-body";
    bBody.textContent = collision.message;
    banner.append(bTitle, bBody);
    colCard.appendChild(banner);

    const choiceLabels: Record<VaultCollisionChoice, { label: string; variant: string }> = {
      archive_and_create_new: {
        label: "Archive Existing Vault & Start Fresh Vault",
        variant: "primary",
      },
      merge_into_account: {
        label: "Merge Local Accountless Data into Account",
        variant: "primary",
      },
      switch_to_cloud_device: {
        label: "Archive Local & Switch to Existing Cloud Vault",
        variant: "",
      },
      cancel: {
        label: "Cancel Sign-In",
        variant: "",
      },
    };

    const row = document.createElement("div");
    row.className = "row";
    for (const choice of collision.allowedChoices) {
      const def = choiceLabels[choice];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = def.variant ? `btn ${def.variant}` : "btn";
      btn.textContent = def.label;
      btn.dataset["focusKey"] = `vault:collision:${choice}`;
      btn.addEventListener("click", () => {
        if (!vaultApi) return;
        void vaultApi
          .resolveCollision(choice)
          .then((res) => {
            vaultActionFeedback = res.ok
              ? { tone: "ok", message: `Vault conflict resolved (${choice}).` }
              : { tone: "error", message: res.errorMessage ?? "Failed to resolve conflict." };
            render(res.state);
          })
          .catch(reportAsyncUiError);
      });
      row.appendChild(btn);
    }
    colCard.appendChild(row);
    frag.appendChild(colCard);
  }

  // 3. Guided Second-Device Switch Card
  if (vl.deviceSwitch.required || vl.deviceSwitch.readOnlyMode) {
    const swCard = document.createElement("div");
    swCard.className = "card";
    const swTitle = document.createElement("h2");
    swTitle.textContent = "Second-Device Writer Authority";
    swCard.appendChild(swTitle);

    const warnBanner = document.createElement("div");
    warnBanner.className = "banner warn";
    const wbTitle = document.createElement("div");
    wbTitle.className = "banner-title";
    wbTitle.textContent = `Active Writer: ${vl.deviceSwitch.currentHolderDeviceLabel ?? "Another Device"} (Gen ${vl.deviceSwitch.cloudWriterGeneration})`;
    const wbBody = document.createElement("div");
    wbBody.className = "banner-body";
    wbBody.textContent =
      vl.deviceSwitch.warningMessage ??
      "This device is currently in read-only mode to prevent split-brain Vault writes.";
    warnBanner.append(wbTitle, wbBody);
    swCard.appendChild(warnBanner);

    const checkWrap = document.createElement("div");
    checkWrap.className = "ui-form-field inline";
    checkWrap.style.marginBottom = "10px";
    const swCheck = document.createElement("input");
    swCheck.type = "checkbox";
    swCheck.id = "vault-switch-confirm";
    swCheck.checked = vaultSwitchConfirmStranded;
    swCheck.dataset["focusKey"] = "vault:switch-confirm";
    swCheck.addEventListener("change", () => {
      vaultSwitchConfirmStranded = swCheck.checked;
    });
    const swLabel = document.createElement("label");
    swLabel.htmlFor = "vault-switch-confirm";
    swLabel.className = "ui-form-label";
    swLabel.textContent =
      "I understand un-synced offline evidence on the previous device remains read-only and will not delta-merge automatically.";
    checkWrap.append(swCheck, swLabel);
    swCard.appendChild(checkWrap);

    const swActions = document.createElement("div");
    swActions.className = "row";

    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "btn primary";
    switchBtn.textContent = "Switch Active Writer to This Mac";
    switchBtn.dataset["focusKey"] = "vault:confirm-device-switch";
    switchBtn.addEventListener("click", () => {
      if (!vaultApi) return;
      void vaultApi
        .confirmDeviceSwitch(vaultSwitchConfirmStranded)
        .then((res) => {
          vaultActionFeedback = res.ok
            ? { tone: "ok", message: "This Mac is now the active Brain writer." }
            : { tone: "error", message: res.errorMessage ?? "Device switch failed." };
          render(res.state);
        })
        .catch(reportAsyncUiError);
    });

    const stayRoBtn = document.createElement("button");
    stayRoBtn.type = "button";
    stayRoBtn.className = "btn";
    stayRoBtn.textContent = "Stay Read-Only (Export Backup Below)";
    stayRoBtn.dataset["focusKey"] = "vault:stay-readonly";
    stayRoBtn.addEventListener("click", () => {
      if (!vaultApi) return;
      void vaultApi
        .acknowledgeReadOnlyMode()
        .then((res) => {
          vaultActionFeedback = {
            tone: "ok",
            message: "Read-only mode confirmed. You can still inspect or export a .mnevie-vault backup.",
          };
          render(res.state);
        })
        .catch(reportAsyncUiError);
    });

    swActions.append(switchBtn, stayRoBtn);
    swCard.appendChild(swActions);
    frag.appendChild(swCard);
  }

  // 4. Local Encrypted .mnevie-vault Backup & Restore
  const backupCard = document.createElement("div");
  backupCard.className = "card";
  const bh2 = document.createElement("h2");
  bh2.textContent = "Encrypted .mnevie-vault Backup & Restore";
  const bSub = document.createElement("div");
  bSub.className = "sub";
  bSub.style.marginBottom = "10px";
  bSub.textContent =
    "Password-only cross-platform encrypted archive (works on a brand-new Mac without OS keychain or login) and preserves inbox_private_key_pem.";
  backupCard.append(bh2, bSub);

  // Export section
  const expForm = document.createElement("div");
  expForm.className = "ui-form";

  const expPathRow = document.createElement("div");
  expPathRow.className = "row";
  const expPathInput = document.createElement("input");
  expPathInput.type = "text";
  expPathInput.placeholder = "/path/to/mnevie-vault-backup.mnevie-vault";
  expPathInput.style.flex = "1";
  expPathInput.value = vaultExportPathDraft;
  expPathInput.dataset["focusKey"] = "vault:export-path";
  expPathInput.addEventListener("input", () => {
    vaultExportPathDraft = expPathInput.value;
  });
  const expBrowseBtn = document.createElement("button");
  expBrowseBtn.type = "button";
  expBrowseBtn.className = "btn";
  expBrowseBtn.textContent = "Choose Destination…";
  expBrowseBtn.dataset["focusKey"] = "vault:export-browse";
  expBrowseBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .pickBackupSavePath()
      .then((picked) => {
        if (picked) {
          vaultExportPathDraft = picked;
          if (currentState) render(currentState);
        }
      })
      .catch(reportAsyncUiError);
  });
  expPathRow.append(expPathInput, expBrowseBtn);

  const expPwInput = document.createElement("input");
  expPwInput.type = "password";
  expPwInput.placeholder = "Backup encryption password (required)";
  expPwInput.value = vaultExportPasswordDraft;
  expPwInput.dataset["focusKey"] = "vault:export-password";
  expPwInput.addEventListener("input", () => {
    vaultExportPasswordDraft = expPwInput.value;
  });

  const expBtn = document.createElement("button");
  expBtn.type = "button";
  expBtn.className = "btn primary";
  expBtn.textContent = "Export Encrypted Backup (.mnevie-vault)";
  expBtn.dataset["focusKey"] = "vault:export-submit";
  expBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .exportBackup({ destPath: vaultExportPathDraft, password: vaultExportPasswordDraft })
      .then((res) => {
        if (res.ok) {
          vaultExportPasswordDraft = "";
          vaultActionFeedback = {
            tone: "ok",
            message: `Encrypted backup exported to ${res.state.vaultLifecycle?.lastBackupPath ?? vaultExportPathDraft}.`,
          };
        } else {
          vaultActionFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Backup export failed.",
          };
        }
        render(res.state);
      })
      .catch(reportAsyncUiError);
  });

  expForm.append(expPathRow, expPwInput, expBtn);
  backupCard.appendChild(expForm);

  // Restore section
  const resHeading = document.createElement("div");
  resHeading.className = "section-heading";
  resHeading.textContent = "Restore From .mnevie-vault Archive";
  backupCard.appendChild(resHeading);

  const resForm = document.createElement("div");
  resForm.className = "ui-form";

  const resPathRow = document.createElement("div");
  resPathRow.className = "row";
  const resPathInput = document.createElement("input");
  resPathInput.type = "text";
  resPathInput.placeholder = "/path/to/backup.mnevie-vault";
  resPathInput.style.flex = "1";
  resPathInput.value = vaultRestorePathDraft;
  resPathInput.dataset["focusKey"] = "vault:restore-path";
  resPathInput.addEventListener("input", () => {
    vaultRestorePathDraft = resPathInput.value;
  });
  const resBrowseBtn = document.createElement("button");
  resBrowseBtn.type = "button";
  resBrowseBtn.className = "btn";
  resBrowseBtn.textContent = "Select Archive…";
  resBrowseBtn.dataset["focusKey"] = "vault:restore-browse";
  resBrowseBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .pickBackupOpenPath()
      .then((picked) => {
        if (picked) {
          vaultRestorePathDraft = picked;
          vaultBackupInspectResult = null;
          if (currentState) render(currentState);
        }
      })
      .catch(reportAsyncUiError);
  });
  resPathRow.append(resPathInput, resBrowseBtn);

  const resPwInput = document.createElement("input");
  resPwInput.type = "password";
  resPwInput.placeholder = "Backup password";
  resPwInput.value = vaultRestorePasswordDraft;
  resPwInput.dataset["focusKey"] = "vault:restore-password";
  resPwInput.addEventListener("input", () => {
    vaultRestorePasswordDraft = resPwInput.value;
  });

  const inspectBtn = document.createElement("button");
  inspectBtn.type = "button";
  inspectBtn.className = "btn";
  inspectBtn.textContent = "Inspect Backup Before Restoring";
  inspectBtn.dataset["focusKey"] = "vault:restore-inspect";
  inspectBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .inspectBackup({
        archivePath: vaultRestorePathDraft,
        password: vaultRestorePasswordDraft,
      })
      .then((res) => {
        if (res.ok && res.data) {
          vaultBackupInspectResult = res.data;
          vaultActionFeedback = null;
        } else {
          vaultBackupInspectResult = null;
          vaultActionFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Failed to decrypt or inspect backup archive.",
          };
        }
        render(res.state);
      })
      .catch(reportAsyncUiError);
  });

  resForm.append(resPathRow, resPwInput, inspectBtn);

  const pitBanner = document.createElement("div");
  pitBanner.className = "banner warn";
  const pitTitle = document.createElement("div");
  pitTitle.className = "banner-title";
  pitTitle.textContent = "Point-in-Time Restore Warning";
  const pitBody = document.createElement("div");
  pitBody.className = "banner-body";
  pitBody.textContent =
    vaultBackupInspectResult?.pointInTimeWarning ??
    "Restoring replaces your current local Vault with the archive snapshot. Messages captured after the backup date outside the 30-day Pending Inbox window may require connector re-ingestion.";
  pitBanner.append(pitTitle, pitBody);
  resForm.appendChild(pitBanner);

  const confirmWrap = document.createElement("div");
  confirmWrap.className = "ui-form-field inline";
  const resConfirm = document.createElement("input");
  resConfirm.type = "checkbox";
  resConfirm.id = "vault-restore-confirm";
  resConfirm.checked = vaultRestoreConfirmOverwrite;
  resConfirm.dataset["focusKey"] = "vault:restore-confirm";
  resConfirm.addEventListener("change", () => {
    vaultRestoreConfirmOverwrite = resConfirm.checked;
  });
  const resConfirmLbl = document.createElement("label");
  resConfirmLbl.htmlFor = "vault-restore-confirm";
  resConfirmLbl.className = "ui-form-label";
  resConfirmLbl.textContent =
    "I understand this is a point-in-time restore that replaces my current local Vault.";
  confirmWrap.append(resConfirm, resConfirmLbl);
  resForm.appendChild(confirmWrap);

  const restoreBtn = document.createElement("button");
  restoreBtn.type = "button";
  restoreBtn.className = "btn danger";
  restoreBtn.textContent = "Restore Vault From Backup";
  restoreBtn.dataset["focusKey"] = "vault:restore-submit";
  restoreBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .restoreBackup({
        archivePath: vaultRestorePathDraft,
        password: vaultRestorePasswordDraft,
        confirmPointInTimeOverwrite: vaultRestoreConfirmOverwrite,
      })
      .then((res) => {
        if (res.ok) {
          vaultRestorePasswordDraft = "";
          vaultRestoreConfirmOverwrite = false;
          vaultBackupInspectResult = null;
          vaultActionFeedback = {
            tone: "ok",
            message: "Vault restored cleanly (inbox private key restored & replay triggered if signed in).",
          };
        } else {
          vaultActionFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Vault restore failed.",
          };
        }
        render(res.state);
      })
      .catch(reportAsyncUiError);
  });
  resForm.appendChild(restoreBtn);
  backupCard.appendChild(resForm);
  frag.appendChild(backupCard);

  renderOpenExportAndCloudBackupCards(frag, vaultApi, {
    getCurrentState: () => currentState,
    setFeedback: (fb) => {
      vaultActionFeedback = fb;
    },
    renderState: (st) => render(st),
    reportAsyncError: reportAsyncUiError,
  });

  // 5. Shared-Mac Sign-Out vs Explicit Account Deletion
  const signOutCard = document.createElement("div");
  signOutCard.className = "card";
  const soh2 = document.createElement("h2");
  soh2.textContent = "Shared-Mac Sign-Out";
  const soSub = document.createElement("div");
  soSub.className = "sub";
  soSub.style.marginBottom = "10px";
  soSub.textContent =
    "Signing out clears local OAuth/Bearer tokens and pauses Brain without deleting your Mnevie Cloud account.";
  signOutCard.append(soh2, soSub);

  const dispSelect = document.createElement("select");
  dispSelect.dataset["focusKey"] = "vault:signout-disposition";
  const optKeep = document.createElement("option");
  optKeep.value = "lock_and_keep";
  optKeep.textContent = "Lock & keep encrypted local Vault on this Mac (Recommended)";
  const optWipe = document.createElement("option");
  optWipe.value = "wipe_local_copy";
  optWipe.textContent = "Wipe local Vault copy on this Mac (Cloud account stays intact)";
  dispSelect.append(optKeep, optWipe);
  dispSelect.value = vaultSignOutDisposition;
  dispSelect.addEventListener("change", () => {
    vaultSignOutDisposition =
      dispSelect.value === "wipe_local_copy" ? "wipe_local_copy" : "lock_and_keep";
    if (currentState) render(currentState);
  });
  signOutCard.appendChild(dispSelect);

  if (vaultSignOutDisposition === "wipe_local_copy") {
    const wipeConfirmWrap = document.createElement("div");
    wipeConfirmWrap.className = "ui-form-field inline";
    wipeConfirmWrap.style.marginTop = "8px";
    const wipeChk = document.createElement("input");
    wipeChk.type = "checkbox";
    wipeChk.id = "vault-signout-wipe-confirm";
    wipeChk.checked = vaultSignOutConfirmWipe;
    wipeChk.dataset["focusKey"] = "vault:signout-wipe-confirm";
    wipeChk.addEventListener("change", () => {
      vaultSignOutConfirmWipe = wipeChk.checked;
    });
    const wipeLbl = document.createElement("label");
    wipeLbl.htmlFor = "vault-signout-wipe-confirm";
    wipeLbl.className = "ui-form-label";
    wipeLbl.textContent =
      "Confirm wiping local encrypted Vault & DEK from this Mac (cloud account is NOT deleted).";
    wipeConfirmWrap.append(wipeChk, wipeLbl);
    signOutCard.appendChild(wipeConfirmWrap);
  }

  const soActions = document.createElement("div");
  soActions.className = "row";
  soActions.style.marginTop = "10px";
  const signOutBtn = document.createElement("button");
  signOutBtn.type = "button";
  signOutBtn.className = "btn primary";
  signOutBtn.textContent = "Sign Out Safely";
  signOutBtn.dataset["focusKey"] = "vault:signout-submit";
  signOutBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .signOut({
        localVaultDisposition: vaultSignOutDisposition,
        confirmWipeLocalCopy: vaultSignOutConfirmWipe,
      })
      .then((res) => {
        vaultActionFeedback = res.ok
          ? {
              tone: "ok",
              message:
                vaultSignOutDisposition === "wipe_local_copy"
                  ? "Signed out and wiped local Vault copy (Mnevie Cloud account preserved)."
                  : "Signed out and locked encrypted local Vault.",
            }
          : { tone: "error", message: res.errorMessage ?? "Sign-out failed." };
        render(res.state);
      })
      .catch(reportAsyncUiError);
  });
  soActions.appendChild(signOutBtn);
  signOutCard.appendChild(soActions);
  frag.appendChild(signOutCard);

  // Explicit Account Deletion (Danger Zone)
  const delCard = document.createElement("div");
  delCard.className = "card";
  const dh2 = document.createElement("h2");
  dh2.textContent = "Delete Mnevie Account & Local Vault";
  const dBanner = document.createElement("div");
  dBanner.className = "banner error";
  dBanner.textContent =
    "Permanent action: deletes your Mnevie cloud account and wipes local SQLite Vault files, snapshots, and encryption keys.";
  delCard.append(dh2, dBanner);

  const delForm = document.createElement("div");
  delForm.className = "ui-form";
  const phraseInput = document.createElement("input");
  phraseInput.type = "text";
  phraseInput.placeholder = 'Type "DELETE" to confirm account deletion';
  phraseInput.value = vaultDeletePhraseDraft;
  phraseInput.dataset["focusKey"] = "vault:delete-phrase";
  phraseInput.addEventListener("input", () => {
    vaultDeletePhraseDraft = phraseInput.value;
  });

  const delCheckWrap = document.createElement("div");
  delCheckWrap.className = "ui-form-field inline";
  const delChk = document.createElement("input");
  delChk.type = "checkbox";
  delChk.id = "vault-delete-confirm";
  delChk.checked = vaultDeleteConfirmChecked;
  delChk.dataset["focusKey"] = "vault:delete-confirm";
  delChk.addEventListener("change", () => {
    vaultDeleteConfirmChecked = delChk.checked;
  });
  const delLbl = document.createElement("label");
  delLbl.htmlFor = "vault-delete-confirm";
  delLbl.className = "ui-form-label";
  delLbl.textContent = "Permanently delete cloud account and local Vault.";
  delCheckWrap.append(delChk, delLbl);

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "btn danger";
  delBtn.textContent = "Delete Account & Wipe Local Vault";
  delBtn.dataset["focusKey"] = "vault:delete-submit";
  delBtn.addEventListener("click", () => {
    if (!vaultApi) return;
    void vaultApi
      .deleteAccount({
        confirmAccountDeletion: vaultDeleteConfirmChecked,
        confirmationPhrase: vaultDeletePhraseDraft,
      })
      .then((res) => {
        if (res.ok) {
          vaultDeletePhraseDraft = "";
          vaultDeleteConfirmChecked = false;
          vaultActionFeedback = {
            tone: "ok",
            message: "Account deleted and local Vault/keys wiped.",
          };
        } else {
          vaultActionFeedback = {
            tone: "error",
            message: res.errorMessage ?? "Account deletion failed.",
          };
        }
        render(res.state);
      })
      .catch(reportAsyncUiError);
  });

  delForm.append(phraseInput, delCheckWrap, delBtn);
  delCard.appendChild(delForm);
  frag.appendChild(delCard);

  return frag;
}

function formatGlobalBannerMessage(code: string): string {
  switch (code) {
    case "network_error":
      return "Network connection interrupted. Retrying automatically.";
    case "typeerror":
      return "An unexpected client error occurred.";
    default:
      return code;
  }
}

function render(state: AppUiState): void {
  const focusSnapshot = captureFocusSnapshot();
  currentState = state;
  syncEmailForwardingSummary(state);
  if (
    state.updaterStatus.state !== "downloading" &&
    state.updaterStatus.state !== "downloaded" &&
    state.updaterStatus.state !== "available"
  ) {
    updaterActionInFlight = false;
  }
  renderTopbarUpdateButton();
  maybeHydrateEmailForwarding(state);

  const globalErr = document.getElementById("global-error-banner");
  if (globalErr) {
    const rawBannerMessage = uiTransientError ?? state.lastError ?? "";
    const bannerMessage = rawBannerMessage ? formatGlobalBannerMessage(rawBannerMessage) : "";
    if (bannerMessage) {
      globalErr.style.display = "flex";
      globalErr.style.alignItems = "center";
      globalErr.style.justifyContent = "space-between";
      globalErr.style.gap = "12px";
      globalErr.textContent = bannerMessage;
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "btn";
      dismissBtn.textContent = "Dismiss";
      dismissBtn.dataset["focusKey"] = "global-error-dismiss";
      dismissBtn.addEventListener("click", () => {
        uiTransientError = null;
        globalErr.classList.add("hidden");
        void bridge.dismissLastError?.().then(handleBridgeStateUpdate).catch(() => {});
      });
      globalErr.append(dismissBtn);
      globalErr.classList.remove("hidden");
    } else {
      globalErr.textContent = "";
      globalErr.classList.add("hidden");
    }
  }

  const brainBannersHost = document.getElementById("brain-global-banners");
  if (brainBannersHost) {
    brainBannersHost.replaceChildren(...renderBrainGlobalBanners(state.brainStatus));
  }

  renderSidebar(state);

  const viewHost = document.getElementById("view-host");
  const viewKey = getNavViewKey(activeView);
  const sameView = lastRenderedViewKey === viewKey;
  const scrollSnapshot = sameView ? captureScrollSnapshot(viewHost) : null;

  if (viewHost) {
    let fragment: DocumentFragment;
    switch (activeView.kind) {
      case "overview":
        fragment = renderOverviewView(state);
        break;
      case "memory-explorer":
        fragment = memoryExplorerView.render(state);
        break;
      case "connector":
        fragment = renderConnectorDetailView(state, activeView.direction, activeView.id);
        break;
      case "filters":
        fragment = renderFiltersView(state, activeView.id);
        break;
      case "add-destination":
        fragment = renderAddDestinationView(state);
        break;
      case "email-forwarding":
        fragment = renderEmailForwardingView(state);
        break;
      case "vault":
        fragment = renderVaultView(state);
        break;
      case "assistants":
        fragment = renderAssistantsView(state);
        break;
      case "mcp":
      case "settings":
        fragment = renderMcpView();
        break;
      case "diagnostics":
        fragment = renderDiagnosticsView(state);
        break;
    }
    viewHost.replaceChildren(fragment);
  }

  restoreFocusSnapshot(focusSnapshot);
  lastRenderedViewKey = viewKey;
  if (sameView && scrollSnapshot) {
    restoreScrollSnapshot(viewHost, scrollSnapshot);
  } else if (!sameView && typeof window.scrollTo === "function") {
    window.scrollTo(0, 0);
  }
}

function renderTopbarUpdateButton(): void {
  const btn = document.getElementById("btn-restart-to-update") as HTMLButtonElement | null;
  if (!btn) {
    return;
  }
  const status = currentState?.updaterStatus;
  const isReadyToRestart = status?.state === "downloaded";
  btn.classList.toggle("hidden", !isReadyToRestart);
  if (!isReadyToRestart) {
    btn.disabled = false;
    return;
  }
  const version = status?.version?.trim();
  const visibleLabel = updaterActionInFlight ? "Restarting…" : "Restart to update";
  const labelEl = document.getElementById("btn-restart-to-update-label");
  if (labelEl) {
    labelEl.textContent = visibleLabel;
  } else {
    btn.textContent = visibleLabel;
  }
  const accessibleName = updaterActionInFlight
    ? "Restarting to apply update"
    : version
      ? `Restart to update to version ${version}`
      : "Restart to update";
  btn.setAttribute("aria-label", accessibleName);
  btn.title = version
    ? `Restart Mnevie Brain to apply update v${version}`
    : "Restart Mnevie Brain to apply the downloaded update";
  btn.disabled = updaterActionInFlight;
}

function renderWorkspaceChrome(): void {
  renderTopbarUpdateButton();
  const tabOrganizer = document.getElementById("tab-organizer");
  const tabBrain = document.getElementById("tab-brain");
  const organizerBadge = document.getElementById("tab-organizer-badge");
  const brainDot = document.getElementById("tab-brain-dot");
  const btnBackToOrganizer = document.getElementById("btn-back-to-organizer");
  const btnReload = document.getElementById("btn-organizer-reload");
  const btnExternal = document.getElementById("btn-organizer-external");
  const fallbackHost = document.getElementById("organizer-fallback-host");
  const fallbackTitle = document.getElementById("organizer-fallback-title");
  const fallbackDesc = document.getElementById("organizer-fallback-desc");
  const btnRetry = document.getElementById("btn-fallback-retry");
  const brainShell = document.getElementById("brain-app-shell");

  if (!tabOrganizer || !tabBrain || !brainShell) {
    return;
  }

  const ws = currentWorkspaceState;
  const activeTab = ws?.activeTab ?? "brain";
  const orgStatus = ws?.organizer.status ?? "idle";
  const unread = ws?.organizer.unreadCount ?? 0;

  const isOrganizer = activeTab === "organizer";
  tabOrganizer.classList.toggle("active", isOrganizer);
  tabOrganizer.setAttribute("aria-selected", isOrganizer ? "true" : "false");
  tabBrain.classList.toggle("active", !isOrganizer);
  tabBrain.setAttribute("aria-selected", !isOrganizer ? "true" : "false");

  if (organizerBadge) {
    if (unread > 0) {
      organizerBadge.textContent = String(unread);
      organizerBadge.classList.remove("hidden");
    } else {
      organizerBadge.classList.add("hidden");
    }
  }

  if (brainDot && currentState?.brainStatus) {
    const conn = currentState.brainStatus.connectionStatus;
    const dotStatus =
      conn === "connected"
        ? "connected"
        : conn === "forced_update_required"
          ? "update_required"
          : "paused";
    brainDot.setAttribute("data-status", dotStatus);
  }

  if (btnBackToOrganizer) {
    btnBackToOrganizer.classList.toggle("hidden", isOrganizer);
    const label = ws?.returnLabel ? `← Back to ${ws.returnLabel}` : "← Back to Organizer";
    btnBackToOrganizer.textContent = label;
  }
  btnReload?.classList.toggle("hidden", !isOrganizer);
  btnExternal?.classList.toggle("hidden", !isOrganizer);

  if (isOrganizer) {
    brainShell.classList.add("hidden");
    if (fallbackHost) {
      const showFallback = orgStatus === "offline" || orgStatus === "loading" || orgStatus === "idle";
      fallbackHost.classList.toggle("hidden", !showFallback);
      if (orgStatus === "offline") {
        if (fallbackTitle) fallbackTitle.textContent = "Mnevie Organizer is Offline";
        if (fallbackDesc) {
          const detail = ws?.organizer.errorDescription ? ` (${ws.organizer.errorDescription})` : "";
          fallbackDesc.textContent = `Could not reach Cloud Organizer${detail}. Your Local Brain Vault remains available offline.`;
        }
        btnRetry?.classList.remove("hidden");
      } else {
        if (fallbackTitle) fallbackTitle.textContent = "Loading Mnevie Organizer…";
        if (fallbackDesc) {
          fallbackDesc.textContent = "Connecting to your Cloud Organizer workspace.";
        }
        btnRetry?.classList.add("hidden");
      }
    }
  } else {
    brainShell.classList.remove("hidden");
    fallbackHost?.classList.add("hidden");
  }
}

function initWorkspaceChromeEvents(): void {
  const tabOrganizer = document.getElementById("tab-organizer");
  const tabBrain = document.getElementById("tab-brain");
  const btnBackToOrganizer = document.getElementById("btn-back-to-organizer");
  const btnReload = document.getElementById("btn-organizer-reload");
  const btnExternal = document.getElementById("btn-organizer-external");
  const btnRetry = document.getElementById("btn-fallback-retry");
  const btnFallbackBrain = document.getElementById("btn-fallback-brain");
  const btnRestartToUpdate = document.getElementById("btn-restart-to-update");

  btnRestartToUpdate?.addEventListener("click", () => {
    if (updaterActionInFlight || currentState?.updaterStatus.state !== "downloaded") {
      return;
    }
    updaterActionInFlight = true;
    renderTopbarUpdateButton();
    if (currentState) {
      render(currentState);
    }
    void bridge.quitAndInstallUpdate().catch((err) => {
      updaterActionInFlight = false;
      renderTopbarUpdateButton();
      if (currentState) {
        render(currentState);
      }
      reportAsyncUiError(err);
    });
  });

  tabOrganizer?.addEventListener("click", () => {
    void bridge.workspace?.setActiveTab("organizer").then((ws) => {
      currentWorkspaceState = ws;
      renderWorkspaceChrome();
    }).catch(() => {});
  });

  tabBrain?.addEventListener("click", () => {
    void bridge.workspace?.setActiveTab("brain").then((ws) => {
      currentWorkspaceState = ws;
      renderWorkspaceChrome();
    }).catch(() => {});
  });

  btnBackToOrganizer?.addEventListener("click", () => {
    void bridge.workspace?.setActiveTab("organizer").then((ws) => {
      currentWorkspaceState = ws;
      renderWorkspaceChrome();
    }).catch(() => {});
  });

  btnReload?.addEventListener("click", () => {
    void bridge.workspace?.reloadOrganizer().catch(() => {});
  });

  btnRetry?.addEventListener("click", () => {
    void bridge.workspace?.reloadOrganizer().catch(() => {});
  });

  btnExternal?.addEventListener("click", () => {
    void bridge.workspace?.openOrganizerExternal().catch(() => {});
  });

  btnFallbackBrain?.addEventListener("click", () => {
    void bridge.workspace?.setActiveTab("brain").then((ws) => {
      currentWorkspaceState = ws;
      renderWorkspaceChrome();
    }).catch(() => {});
  });

  if (typeof window.addEventListener === "function") {
    window.addEventListener("keydown", (event: KeyboardEvent) => {
      const target = event.target as { tagName?: string } | null;
      const tag = target?.tagName?.toLowerCase() ?? "";
      if (tag === "input" || tag === "textarea" || tag === "select") {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "1") {
        event.preventDefault();
        void bridge.workspace?.setActiveTab("organizer").then((ws) => {
          currentWorkspaceState = ws;
          renderWorkspaceChrome();
        }).catch(() => {});
      } else if ((event.metaKey || event.ctrlKey) && event.key === "2") {
        event.preventDefault();
        void bridge.workspace?.setActiveTab("brain").then((ws) => {
          currentWorkspaceState = ws;
          renderWorkspaceChrome();
        }).catch(() => {});
      }
    });
  }
}

function bootBrowserHouseholdMode(): void {
  const webBridge = new DaemonWebBridge();
  const viewHost = document.getElementById("view-host");
  const navList = document.getElementById("nav-list");
  const sessionControlsHost = document.getElementById("household-session-controls");
  const brainShell = document.getElementById("brain-app-shell");
  brainShell?.classList.remove("hidden");

  let selectedMode: "single_user" | "family" = "single_user";
  let pendingDeviceAuth: WebDeviceAuthStartResponse | null = null;
  let stagedRestore: WebStagedRestoreResponse | null = null;
  let activeBrowserSection: "overview" | "sources" | "backups" | "organizer" | "diagnostics" =
    "overview";

  const clearPrivateDom = (): void => {
    pendingDeviceAuth = null;
    stagedRestore = null;
    if (sessionControlsHost) {
      sessionControlsHost.replaceChildren();
      sessionControlsHost.classList.add("hidden");
    }
    if (viewHost) {
      viewHost.replaceChildren();
    }
  };

  const renderBrowserUi = async (): Promise<void> => {
    if (!viewHost) return;
    const data = await controller.refreshAll();
    const { authStatus, meState, adminDiagnostics, organizerHandoff } = data;

    if (authStatus.setupState === "unclaimed") {
      clearPrivateDom();
      const card = renderOnboardingModeSetupCard({
        selectedMode,
        onModeChange: (m) => {
          selectedMode = m;
        },
        onClaimSubmit: (input) => {
          void webBridge
            .claimLan(input)
            .then(() => renderBrowserUi())
            .catch(reportAsyncUiError);
        },
      });
      viewHost.replaceChildren(card);
      return;
    }

    if (!authStatus.session || !meState) {
      if (sessionControlsHost) {
        sessionControlsHost.replaceChildren();
        sessionControlsHost.classList.add("hidden");
      }
      const frag = renderAuthLandingOrPickerView({
        authStatus,
        pendingDeviceAuth,
        onStartSignIn: (profileId) => {
          void webBridge
            .startLogin({ profileId })
            .then((started) => {
              pendingDeviceAuth = started;
              return renderBrowserUi();
            })
            .catch(reportAsyncUiError);
        },
        onCompleteSignInPoll: () => {
          if (!pendingDeviceAuth) return;
          void webBridge
            .pollLogin({
              flowId: pendingDeviceAuth.flowId,
              browserChallenge: pendingDeviceAuth.browserChallenge,
              rememberBrowser: true,
            })
            .then(() => {
              pendingDeviceAuth = null;
              return renderBrowserUi();
            })
            .catch(reportAsyncUiError);
        },
        onRedeemInvitation: ({ inviteToken, displayName }) => {
          void webBridge
            .startInvitationEnroll()
            .then((started) =>
              webBridge.redeemInvitation({
                inviteToken,
                displayName,
                enrollFlowId: started.flowId,
                browserChallenge: started.browserChallenge,
              }),
            )
            .then(() => renderBrowserUi())
            .catch(reportAsyncUiError);
        },
      });
      viewHost.replaceChildren(frag);
      return;
    }

    if (sessionControlsHost) {
      const controls = renderProfileSessionHeaderControls({
        displayName: meState.profile.displayName,
        role: meState.profile.role,
        onLock: () => {
          clearPrivateDom();
          void webBridge
            .lock()
            .then(() => renderBrowserUi())
            .catch(reportAsyncUiError);
        },
        onSwitchProfile: () => {
          clearPrivateDom();
          void webBridge
            .switchProfile()
            .then(() => renderBrowserUi())
            .catch(reportAsyncUiError);
        },
      });
      sessionControlsHost.replaceChildren(controls);
      sessionControlsHost.classList.remove("hidden");
    }

    if (navList) {
      const navFrag = document.createDocumentFragment();
      const tabs: Array<{ id: typeof activeBrowserSection; label: string }> = [
        { id: "overview", label: "Overview" },
        { id: "sources", label: "Sources" },
        { id: "backups", label: "Backups" },
        { id: "organizer", label: "Organizer" },
        { id: "diagnostics", label: "Updates & Diagnostics" },
      ];
      for (const tab of tabs) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = activeBrowserSection === tab.id ? "nav-item active" : "nav-item";
        b.textContent = tab.label;
        b.addEventListener("click", () => {
          activeBrowserSection = tab.id;
          void renderBrowserUi();
        });
        navFrag.appendChild(b);
      }
      navList.replaceChildren(navFrag);
    }

    const frag = document.createDocumentFragment();
    if (activeBrowserSection === "overview") {
      const summaryModel = buildOverviewHealthSummaryModel({ health: meState.health });
      frag.appendChild(
        renderOverviewHealthSummaryCard({
          model: summaryModel,
          onOpenUpdatesDiagnostics: () => {
            activeBrowserSection = "diagnostics";
            void renderBrowserUi();
          },
        }),
      );
    } else if (activeBrowserSection === "sources") {
      frag.appendChild(
        renderHouseholdSourcesCard({
          connectors: meState.connectors,
          onConnectorAction: (connectorId, action, payload) => {
            void webBridge
              .executeConnectorAction(connectorId, action, payload)
              .then(() => renderBrowserUi())
              .catch(reportAsyncUiError);
          },
        }),
      );
    } else if (activeBrowserSection === "backups") {
      frag.appendChild(
        renderStreamingVaultBackupsCard({
          stagedRestore,
          onExportEncrypted: (password) => {
            void webBridge
              .prepareVaultExport({ password })
              .then((res) => {
                if (typeof window.open === "function") {
                  window.open(webBridge.getVaultExportDownloadUrl(res.exportHandle), "_blank", "noopener");
                }
              })
              .catch(reportAsyncUiError);
          },
          onStageRestore: (file, filename, password) => {
            void webBridge
              .stageVaultRestore(file, filename, password)
              .then((res) => {
                stagedRestore = res;
                return renderBrowserUi();
              })
              .catch(reportAsyncUiError);
          },
          onCommitRestore: (input) => {
            void webBridge
              .commitVaultRestore(input)
              .then(() => {
                stagedRestore = null;
                return renderBrowserUi();
              })
              .catch(reportAsyncUiError);
          },
        }),
      );
    } else if (activeBrowserSection === "organizer" && organizerHandoff) {
      frag.appendChild(renderBrowserOrganizerHandoffCard(organizerHandoff));
    } else if (activeBrowserSection === "diagnostics") {
      const diagModel = buildRoleScopedDiagnosticsModel({
        role: meState.profile.role,
        ownHealth: meState.health,
        ownProfile: meState.profile,
        adminDiagnostics,
      });
      frag.appendChild(
        renderUpdatesAndDiagnosticsPanel({
          model: diagModel,
          exportUrl:
            meState.profile.role === "admin"
              ? webBridge.getAdminDiagnosticsExportUrl()
              : webBridge.getMeDiagnosticsExportUrl(),
          onStopProfile:
            meState.profile.role === "admin"
              ? (pid) => {
                  void webBridge.adminStopProfile(pid).then(() => renderBrowserUi()).catch(reportAsyncUiError);
                }
              : undefined,
          onRestartProfile:
            meState.profile.role === "admin"
              ? (pid) => {
                  void webBridge.adminRestartProfile(pid).then(() => renderBrowserUi()).catch(reportAsyncUiError);
                }
              : undefined,
        }),
      );
    }
    viewHost.replaceChildren(frag);
  };

  const controller = createBrowserHouseholdController({
    bridge: webBridge,
    callbacks: {
      onNavigateDiagnostics: () => {
        activeBrowserSection = "diagnostics";
        void renderBrowserUi();
      },
      onSessionCleared: () => {
        clearPrivateDom();
        void renderBrowserUi();
      },
      onRefreshRequested: () => {
        void renderBrowserUi();
      },
    },
  });

  void renderBrowserUi().catch(reportAsyncUiError);
}

if (bridge) {
  bridge.onStateChanged((nextState) => {
    render(nextState);
    renderWorkspaceChrome();
  });
  bridge.onNavigateView((view) => {
    navigateTo(view);
  });
  bridge.workspace?.onStateChanged((ws) => {
    currentWorkspaceState = ws;
    renderWorkspaceChrome();
  });
  initWorkspaceChromeEvents();
  void bridge.workspace?.getState().then((ws) => {
    currentWorkspaceState = ws;
    renderWorkspaceChrome();
  }).catch(() => {});
  void bridge.getState().then((s) => {
    render(s);
    renderWorkspaceChrome();
  }).catch(() => {});
} else {
  bootBrowserHouseholdMode();
}
