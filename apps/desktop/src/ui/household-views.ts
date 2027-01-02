import type {
  AllowlistedConnectorAction,
  DaemonWebBridge,
  WebAuthStatusResponse,
  WebConnectorItem,
  WebDeviceAuthStartResponse,
  WebHostDiagnostics,
  WebMeHealthView,
  WebMeStateResponse,
  WebOrganizerHandoffResponse,
  WebPickerProfile,
  WebStagedRestoreResponse,
  WebTemperatureSensor,
  WebUrgentWarning,
} from "./web-bridge.js";

export interface HouseholdViewCallbacks {
  onNavigateDiagnostics: () => void;
  onSessionCleared: () => void;
  onRefreshRequested: () => void;
  onFeedback?: (feedback: { tone: "ok" | "error"; message: string }) => void;
}

export interface OverviewHealthSummaryModel {
  overallStatus: "healthy" | "degraded" | "critical";
  statusLabel: string;
  urgentWarnings: WebUrgentWarning[];
  updatesDiagnosticsTarget: "updates_diagnostics";
  daemonVersion: string;
  cloudStatus: string;
  lastBackupLabel: string;
}

export interface RoleScopedDiagnosticsModel {
  roleScope: "admin" | "member";
  daemonVersion: string;
  updaterVersion: string;
  updaterStatus: string;
  updaterLastFailureReport: string | null;
  cloudConnectivityStatus: string;
  tlsHostname: string | null;
  tlsCanServe: boolean;
  tlsExpiresAtIso: string | null;
  tlsRenewalStatus: string;
  cpuSummary: string;
  memorySummary: string;
  diskSummary: string;
  diskForecastSummary: string;
  temperatureSensors: Array<{
    sensorId: string;
    label: string;
    displayValue: string;
    status: "ok" | "stale" | "unavailable";
  }>;
  profiles: Array<{
    profileId: string;
    displayName: string;
    role: "admin" | "member";
    runtimeState: string;
    quarantined: boolean;
    lastBackupOutcome: string;
    lastVerifiedBackupAtIso: string | null;
  }>;
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "Unavailable";
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTemperatureSensorLabel(sensor: WebTemperatureSensor): string {
  if (sensor.status === "ok" && typeof sensor.celsius === "number" && Number.isFinite(sensor.celsius)) {
    return `${sensor.celsius.toFixed(1)} °C`;
  }
  if (sensor.status === "stale") {
    return "Stale (sensor reading outdated)";
  }
  return "Unavailable (no thermal sensor reported)";
}

export function buildOverviewHealthSummaryModel(params: {
  health: WebMeHealthView;
  adminWarnings?: WebUrgentWarning[];
}): OverviewHealthSummaryModel {
  const mergedWarnings = [...params.health.urgentWarnings];
  if (params.adminWarnings) {
    for (const w of params.adminWarnings) {
      if (!mergedWarnings.some((existing) => existing.code === w.code)) {
        mergedWarnings.push(w);
      }
    }
  }
  const overallStatus: "healthy" | "degraded" | "critical" = mergedWarnings.some(
    (w) => w.severity === "critical",
  )
    ? "critical"
    : mergedWarnings.length > 0
      ? "degraded"
      : params.health.overallStatus;

  const statusLabel =
    overallStatus === "critical"
      ? "Action Required"
      : overallStatus === "degraded"
        ? "Attention Needed"
        : "Healthy";

  const outcome = params.health.backupOutcome.lastBackupOutcome;
  const verifiedAt = params.health.backupOutcome.lastVerifiedBackupAtIso;
  const lastBackupLabel =
    outcome === "succeeded"
      ? verifiedAt
        ? `Verified (${verifiedAt})`
        : "Verified"
      : outcome === "failed"
        ? "Last backup failed"
        : outcome === "not_configured"
          ? "Not configured"
          : "Unknown";

  return {
    overallStatus,
    statusLabel,
    urgentWarnings: mergedWarnings,
    updatesDiagnosticsTarget: "updates_diagnostics",
    daemonVersion: params.health.versions.daemonVersion,
    cloudStatus: params.health.cloudConnectivity.status,
    lastBackupLabel,
  };
}

/**
 * Produces strictly role-scoped Updates & Diagnostics view-models (ADR 008 A14 / MNE-874):
 * - Members see ONLY host aggregate status + their own profile's runtime/backup status.
 * - Box Admins see host totals + coarse per-profile runtime/backup outcomes (ZERO private emails/messages/connectors/paths).
 */
export function buildRoleScopedDiagnosticsModel(params: {
  role: "admin" | "member";
  ownHealth: WebMeHealthView;
  ownProfile: { profileId: string; displayName: string; role: "admin" | "member" };
  adminDiagnostics?: WebHostDiagnostics | null;
}): RoleScopedDiagnosticsModel {
  const isAdmin = params.role === "admin" && Boolean(params.adminDiagnostics);
  const src = isAdmin && params.adminDiagnostics ? params.adminDiagnostics : null;

  const versions = src?.versions ?? params.ownHealth.versions;
  const updater = src?.updater ?? params.ownHealth.updater;
  const cloud = src?.cloudConnectivity ?? params.ownHealth.cloudConnectivity;
  const tls = src?.tlsCertificate ?? params.ownHealth.tlsCertificate;
  const res = src?.hostResources ?? params.ownHealth.hostResources;

  const diskForecastSummary = res.disk.captureFenced
    ? "Capture fenced (below safety floor)"
    : res.disk.estimatedHoursUntilFence !== null
      ? `~${Math.round(res.disk.estimatedHoursUntilFence)}h remaining at ${formatBytesCompact(res.disk.growthBytesPerHour)}/hr`
      : "Stable";

  const profiles = isAdmin && src
    ? src.profiles.map((p) => ({
        profileId: p.profileId,
        displayName: p.displayName,
        role: p.role,
        runtimeState: p.runtimeState,
        quarantined: p.quarantined,
        lastBackupOutcome: p.lastBackupOutcome,
        lastVerifiedBackupAtIso: p.lastVerifiedBackupAtIso,
      }))
    : [
        {
          profileId: params.ownProfile.profileId,
          displayName: params.ownProfile.displayName,
          role: params.ownProfile.role,
          runtimeState: params.ownHealth.profileRuntime.state,
          quarantined: params.ownHealth.profileRuntime.quarantined,
          lastBackupOutcome: params.ownHealth.backupOutcome.lastBackupOutcome,
          lastVerifiedBackupAtIso: params.ownHealth.backupOutcome.lastVerifiedBackupAtIso,
        },
      ];

  return {
    roleScope: isAdmin ? "admin" : "member",
    daemonVersion: versions.daemonVersion,
    updaterVersion: versions.updaterVersion,
    updaterStatus: updater.status,
    updaterLastFailureReport: updater.lastFailureReport,
    cloudConnectivityStatus: cloud.status,
    tlsHostname: tls.hostname,
    tlsCanServe: tls.canServe,
    tlsExpiresAtIso: tls.expiresAtIso,
    tlsRenewalStatus: tls.renewalStatus,
    cpuSummary: `${Math.round(res.cpu.loadRatio * 100)}% (${res.cpu.coreCount} cores · ${res.cpu.status})`,
    memorySummary: `${res.memory.pressure} (${formatBytesCompact(res.memory.freeBytes)} free / ${formatBytesCompact(res.memory.totalBytes)})`,
    diskSummary: `${formatBytesCompact(res.disk.freeBytes)} free (${formatBytesCompact(res.disk.totalUsedBytes)} used)`,
    diskForecastSummary,
    temperatureSensors: res.temperatureSensors.map((s) => ({
      sensorId: s.sensorId,
      label: s.label,
      displayValue: formatTemperatureSensorLabel(s),
      status: s.status,
    })),
    profiles,
  };
}

// ============================================================================
// Onboarding, Profile Picker & Auth Views (MNE-873)
// ============================================================================

export function renderOnboardingModeSetupCard(params: {
  selectedMode: "single_user" | "family";
  onModeChange: (mode: "single_user" | "family") => void;
  onClaimSubmit: (input: {
    mode: "single_user" | "family";
    credential: string;
    adminDisplayName: string;
    boundUserId: string;
  }) => void;
}): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "onboarding-mode-setup";

  const h2 = document.createElement("h2");
  h2.textContent = "Set Up Your Mnevie Brain Appliance";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = "Choose Single-User or Family Mode before claiming this installation.";
  card.append(h2, sub);

  let mode: "single_user" | "family" = params.selectedMode;
  let credential = "";
  let adminDisplayName = "";
  let boundUserId = "";

  const modeRow = document.createElement("div");
  modeRow.className = "row";
  modeRow.style.marginTop = "10px";

  const singleBtn = document.createElement("button");
  singleBtn.type = "button";
  singleBtn.className = mode === "single_user" ? "btn primary" : "btn";
  singleBtn.textContent = "Single-User Mode (1 Profile)";
  singleBtn.dataset["modeChoice"] = "single_user";

  const familyBtn = document.createElement("button");
  familyBtn.type = "button";
  familyBtn.className = mode === "family" ? "btn primary" : "btn";
  familyBtn.textContent = "Family Mode (Up to 10 Profiles)";
  familyBtn.dataset["modeChoice"] = "family";

  const warningBanner = document.createElement("div");
  warningBanner.className = "banner warn";
  warningBanner.style.marginTop = "10px";
  const warnTitle = document.createElement("div");
  warnTitle.className = "banner-title";
  warnTitle.textContent = "Family Mode Capability Notice";
  const warnBody = document.createElement("div");
  warnBody.className = "banner-body";
  warnBody.textContent =
    "Family Mode isolates up to 10 household profiles (WhatsApp and hosted email) and permanently disables Apple Messages, Native Contacts, Google Messages, and Local MCP.";
  warningBanner.append(warnTitle, warnBody);
  warningBanner.classList.toggle("hidden", mode !== "family");

  singleBtn.addEventListener("click", () => {
    mode = "single_user";
    singleBtn.className = "btn primary";
    familyBtn.className = "btn";
    warningBanner.classList.add("hidden");
    params.onModeChange("single_user");
  });
  familyBtn.addEventListener("click", () => {
    mode = "family";
    familyBtn.className = "btn primary";
    singleBtn.className = "btn";
    warningBanner.classList.remove("hidden");
    params.onModeChange("family");
  });
  modeRow.append(singleBtn, familyBtn);

  const form = document.createElement("div");
  form.className = "ui-form";

  const credInput = document.createElement("input");
  credInput.type = "text";
  credInput.placeholder = "Setup code or local launch credential";
  credInput.addEventListener("input", () => {
    credential = credInput.value;
  });

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "Box Admin display name";
  nameInput.addEventListener("input", () => {
    adminDisplayName = nameInput.value;
  });

  const userInput = document.createElement("input");
  userInput.type = "text";
  userInput.placeholder = "Bound Mnevie Cloud user ID";
  userInput.addEventListener("input", () => {
    boundUserId = userInput.value;
  });

  const claimBtn = document.createElement("button");
  claimBtn.type = "button";
  claimBtn.className = "btn primary";
  claimBtn.textContent = "Claim Installation";
  claimBtn.addEventListener("click", () => {
    params.onClaimSubmit({ mode, credential, adminDisplayName, boundUserId });
  });

  form.append(credInput, nameInput, userInput, claimBtn);
  card.append(modeRow, warningBanner, form);
  return card;
}

export function renderAuthLandingOrPickerView(params: {
  authStatus: WebAuthStatusResponse;
  pendingDeviceAuth: WebDeviceAuthStartResponse | null;
  onStartSignIn: (profileId?: string) => void;
  onCompleteSignInPoll: () => void;
  onRedeemInvitation: (input: { inviteToken: string; displayName: string }) => void;
}): DocumentFragment {
  const frag = document.createDocumentFragment();
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] =
    params.authStatus.pickerProfiles.length > 0 ? "profile-picker" : "unpaired-landing";

  const h1 = document.createElement("h1");
  const sub = document.createElement("div");
  sub.className = "sub";

  if (params.authStatus.pickerProfiles.length === 0) {
    // Unpaired browser: ZERO profile enumeration or disclosure!
    h1.textContent = "Sign in with Mnevie";
    sub.textContent =
      "This browser is not yet paired with a profile on this Mnevie Brain. Sign in with your Mnevie account to continue.";
    card.append(h1, sub);

    const actions = document.createElement("div");
    actions.className = "row";
    actions.style.marginTop = "12px";
    const signInBtn = document.createElement("button");
    signInBtn.type = "button";
    signInBtn.className = "btn primary";
    signInBtn.textContent = "Sign in with Mnevie";
    signInBtn.dataset["action"] = "unpaired-sign-in";
    signInBtn.addEventListener("click", () => params.onStartSignIn(undefined));
    actions.appendChild(signInBtn);
    card.appendChild(actions);
  } else {
    // Remembered browser: show ONLY remembered names & avatars!
    h1.textContent = "Choose Your Profile";
    sub.textContent =
      "Select a remembered profile on this browser and verify with Mnevie Cloud to unlock your private workspace.";
    card.append(h1, sub);

    const grid = document.createElement("div");
    grid.className = "catalog-grid";
    grid.style.marginTop = "12px";
    for (const profile of params.authStatus.pickerProfiles) {
      const tile = renderPickerTile(profile, () => params.onStartSignIn(profile.profileId));
      grid.appendChild(tile);
    }
    card.appendChild(grid);

    const otherBtn = document.createElement("button");
    otherBtn.type = "button";
    otherBtn.className = "btn";
    otherBtn.textContent = "Sign in with Another Mnevie Account";
    otherBtn.addEventListener("click", () => params.onStartSignIn(undefined));
    card.appendChild(otherBtn);
  }

  // Same-browser RFC 8628 visual user_code verification box
  if (params.pendingDeviceAuth) {
    const authBox = document.createElement("div");
    authBox.className = "code-block";
    authBox.dataset["viewSection"] = "rfc8628-user-code";

    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = "Confirm Code in Mnevie Cloud";

    const desc = document.createElement("div");
    desc.className = "sub";
    desc.textContent =
      "Open Mnevie Cloud in a new tab in this same browser and verify the code below matches exactly:";

    const codeVal = document.createElement("div");
    codeVal.className = "code-value";
    codeVal.textContent = params.pendingDeviceAuth.userCode;

    const row = document.createElement("div");
    row.className = "row";
    row.style.marginTop = "10px";

    const link = document.createElement("a");
    link.href = params.pendingDeviceAuth.verificationUriComplete;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "btn primary";
    link.textContent = "Continue in Mnevie Cloud ↗";

    const pollBtn = document.createElement("button");
    pollBtn.type = "button";
    pollBtn.className = "btn";
    pollBtn.textContent = "I Approved — Finish Sign In";
    pollBtn.addEventListener("click", () => params.onCompleteSignInPoll());

    row.append(link, pollBtn);
    authBox.append(title, desc, codeVal, row);
    card.appendChild(authBox);
  }

  // Invitation redemption section (family mode)
  if (params.authStatus.mode === "family") {
    const inviteSection = document.createElement("div");
    inviteSection.style.marginTop = "16px";
    const invHead = document.createElement("div");
    invHead.className = "section-heading";
    invHead.textContent = "Join Household With Invitation";

    let inviteToken = "";
    let displayName = "";
    const invForm = document.createElement("div");
    invForm.className = "ui-form";

    const tokInput = document.createElement("input");
    tokInput.type = "text";
    tokInput.placeholder = "Single-use invitation code";
    tokInput.addEventListener("input", () => {
      inviteToken = tokInput.value;
    });

    const dnInput = document.createElement("input");
    dnInput.type = "text";
    dnInput.placeholder = "Your display name";
    dnInput.addEventListener("input", () => {
      displayName = dnInput.value;
    });

    const redeemBtn = document.createElement("button");
    redeemBtn.type = "button";
    redeemBtn.className = "btn";
    redeemBtn.textContent = "Redeem Invitation & Enroll Profile";
    redeemBtn.addEventListener("click", () =>
      params.onRedeemInvitation({ inviteToken, displayName }),
    );

    invForm.append(tokInput, dnInput, redeemBtn);
    inviteSection.append(invHead, invForm);
    card.appendChild(inviteSection);
  }

  frag.appendChild(card);
  return frag;
}

function renderPickerTile(profile: WebPickerProfile, onSelect: () => void): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "catalog-card";
  btn.dataset["profileId"] = profile.profileId;

  const avatar = document.createElement("div");
  avatar.className = "badge";
  avatar.textContent = profile.avatarId;

  const name = document.createElement("div");
  name.style.fontWeight = "700";
  name.style.marginTop = "6px";
  name.textContent = profile.displayName;

  btn.append(avatar, name);
  btn.addEventListener("click", onSelect);
  return btn;
}

export function renderProfileSessionHeaderControls(params: {
  displayName: string;
  role: "admin" | "member";
  onLock: () => void;
  onSwitchProfile: () => void;
}): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "row";
  wrap.dataset["viewSection"] = "profile-session-controls";

  const label = document.createElement("span");
  label.className = "badge";
  label.textContent = `${params.displayName} · ${params.role === "admin" ? "Box Admin" : "Member"}`;

  const lockBtn = document.createElement("button");
  lockBtn.type = "button";
  lockBtn.className = "workspace-action-btn";
  lockBtn.textContent = "Lock";
  lockBtn.dataset["action"] = "lock-profile";
  lockBtn.addEventListener("click", params.onLock);

  const switchBtn = document.createElement("button");
  switchBtn.type = "button";
  switchBtn.className = "workspace-action-btn";
  switchBtn.textContent = "Switch Profile";
  switchBtn.dataset["action"] = "switch-profile";
  switchBtn.addEventListener("click", params.onSwitchProfile);

  wrap.append(label, lockBtn, switchBtn);
  return wrap;
}

// ============================================================================
// Sources View (Capability Matrix Grayed Out + WhatsApp Phone Code Pairing)
// ============================================================================

export function renderHouseholdSourcesCard(params: {
  connectors: readonly WebConnectorItem[];
  onConnectorAction: (
    connectorId: string,
    action: AllowlistedConnectorAction,
    payload?: Record<string, unknown>,
  ) => void;
}): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "household-sources";

  const h2 = document.createElement("h2");
  h2.textContent = "Message Sources";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Each profile connects its own independent messaging accounts. Connectors unavailable in this runtime mode are disabled below.";
  card.append(h2, sub);

  for (const item of params.connectors) {
    const row = document.createElement("div");
    row.className = item.available ? "step-item" : "step-item catalog-card unavailable";
    row.dataset["connectorId"] = item.manifest.id;
    row.dataset["available"] = item.available ? "true" : "false";

    const head = document.createElement("div");
    head.className = "step-head";

    const title = document.createElement("div");
    title.className = "step-title";
    title.textContent = item.manifest.displayName;

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.setAttribute("data-status", item.available ? item.status : "blocked");
    badge.textContent = item.available ? item.statusLabel : "Unavailable";

    head.append(title, badge);
    row.appendChild(head);

    if (!item.available) {
      const reason = document.createElement("div");
      reason.className = "sub";
      reason.style.marginTop = "6px";
      reason.dataset["disabledReason"] = item.manifest.id;
      reason.textContent =
        item.unavailableReason ?? "Disabled by host or runtime mode capability matrix.";
      row.appendChild(reason);
    } else {
      const subtitle = document.createElement("div");
      subtitle.className = "sub";
      subtitle.textContent = item.manifest.subtitle;
      row.appendChild(subtitle);

      const btnRow = document.createElement("div");
      btnRow.className = "row";
      btnRow.style.marginTop = "8px";

      if (item.manifest.id === "whatsapp") {
        const qrBtn = document.createElement("button");
        qrBtn.type = "button";
        qrBtn.className = "btn primary";
        qrBtn.textContent = "Pair with QR Code";
        qrBtn.dataset["action"] = "whatsapp-pair-qr";
        qrBtn.addEventListener("click", () => params.onConnectorAction("whatsapp", "pair_qr", {}));
        btnRow.appendChild(qrBtn);

        let phoneDraft = "";
        const phoneInput = document.createElement("input");
        phoneInput.type = "tel";
        phoneInput.placeholder = "Phone number (e.g. +15550100)";
        phoneInput.dataset["input"] = "whatsapp-phone-number";
        phoneInput.addEventListener("input", () => {
          phoneDraft = phoneInput.value;
        });

        const phonePairBtn = document.createElement("button");
        phonePairBtn.type = "button";
        phonePairBtn.className = "btn";
        phonePairBtn.textContent = "Pair with Phone Code";
        phonePairBtn.dataset["action"] = "whatsapp-pair-phone";
        phonePairBtn.addEventListener("click", () =>
          params.onConnectorAction("whatsapp", "pair_with_phone_code", { phoneNumber: phoneDraft }),
        );

        btnRow.append(phoneInput, phonePairBtn);

        if (item.pairingState?.phonePairingCode) {
          const codeBox = document.createElement("div");
          codeBox.className = "code-block";
          codeBox.dataset["pairingCodeBox"] = "whatsapp";
          const lbl = document.createElement("div");
          lbl.className = "sub";
          lbl.textContent = "Enter this single-phone pairing code in WhatsApp → Linked Devices:";
          const codeVal = document.createElement("div");
          codeVal.className = "code-value";
          codeVal.textContent = item.pairingState.phonePairingCode;
          codeBox.append(lbl, codeVal);
          row.appendChild(codeBox);
        }
      } else if (item.manifest.id === "email") {
        let emailDraft = "";
        let passDraft = "";
        let providerDraft = "gmail";

        const providerSelect = document.createElement("select");
        providerSelect.dataset["input"] = "email-provider";
        for (const [val, label] of [
          ["gmail", "Gmail (App Password)"],
          ["icloud", "iCloud Mail (App-Specific Password)"],
          ["fastmail", "Fastmail (App Password)"],
          ["custom", "Custom IMAP (TLS 993)"],
        ] as const) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = label;
          providerSelect.appendChild(opt);
        }
        providerSelect.addEventListener("change", () => {
          providerDraft = providerSelect.value;
        });

        const emailInput = document.createElement("input");
        emailInput.type = "email";
        emailInput.placeholder = "you@example.com";
        emailInput.dataset["input"] = "email-address";
        emailInput.addEventListener("input", () => {
          emailDraft = emailInput.value;
        });

        const passInput = document.createElement("input");
        passInput.type = "password";
        passInput.placeholder = "App Password";
        passInput.dataset["input"] = "email-app-password";
        passInput.addEventListener("input", () => {
          passDraft = passInput.value;
        });

        const connectImapBtn = document.createElement("button");
        connectImapBtn.type = "button";
        connectImapBtn.className = "btn primary";
        connectImapBtn.textContent = "Connect IMAP";
        connectImapBtn.dataset["action"] = "email-connect-imap";
        connectImapBtn.addEventListener("click", () =>
          params.onConnectorAction("email", "email_connect_imap", {
            provider: providerDraft,
            email: emailDraft,
            password: passDraft,
          }),
        );

        const msDeviceBtn = document.createElement("button");
        msDeviceBtn.type = "button";
        msDeviceBtn.className = "btn";
        msDeviceBtn.textContent = "Microsoft OAuth2 (Device Code)";
        msDeviceBtn.dataset["action"] = "email-ms-oauth-start";
        msDeviceBtn.addEventListener("click", () =>
          params.onConnectorAction("email", "email_ms_oauth_start", {
            mode: "device_code",
            headless: true,
          }),
        );

        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "btn";
        syncBtn.textContent = "Sync Now";
        syncBtn.dataset["action"] = "email-sync-now";
        syncBtn.addEventListener("click", () =>
          params.onConnectorAction("email", "sync_now", {}),
        );

        btnRow.append(
          providerSelect,
          emailInput,
          passInput,
          connectImapBtn,
          msDeviceBtn,
          syncBtn,
        );
      } else {
        const startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "btn";
        startBtn.textContent = item.status === "connected" ? "Sync Now" : "Start";
        startBtn.addEventListener("click", () =>
          params.onConnectorAction(
            item.manifest.id,
            item.status === "connected" ? "sync_now" : "start",
            {},
          ),
        );
        btnRow.appendChild(startBtn);
      }

      const disconnectBtn = document.createElement("button");
      disconnectBtn.type = "button";
      disconnectBtn.className = "btn";
      disconnectBtn.textContent = "Disconnect";
      disconnectBtn.addEventListener("click", () =>
        params.onConnectorAction(item.manifest.id, "disconnect", {}),
      );
      btnRow.appendChild(disconnectBtn);
      row.appendChild(btnRow);
    }

    card.appendChild(row);
  }

  return card;
}

// ============================================================================
// Streaming Backups & §6.2 Device-Switch Restore Card (MNE-873)
// ============================================================================

export function renderStreamingVaultBackupsCard(params: {
  stagedRestore: WebStagedRestoreResponse | null;
  onExportEncrypted: (password: string) => void;
  onStageRestore: (file: Blob, filename: string, password: string) => void;
  onCommitRestore: (input: {
    stagingHandle: string;
    confirmPointInTimeOverwrite: boolean;
    confirmDeviceSwitchHandoff: boolean;
    confirmStrandedEvidenceWarning: boolean;
  }) => void;
}): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "streaming-vault-backups";

  const h2 = document.createElement("h2");
  h2.textContent = "Encrypted .mnevie-vault Backup & Restore";
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent =
    "Download password-encrypted vault backups directly over streaming HTTPS or restore from an uploaded .mnevie-vault archive.";
  card.append(h2, sub);

  // Export section
  let exportPassword = "";
  const exportForm = document.createElement("div");
  exportForm.className = "row";
  exportForm.style.marginTop = "10px";

  const expPw = document.createElement("input");
  expPw.type = "password";
  expPw.placeholder = "Backup encryption password (min 8 chars)";
  expPw.addEventListener("input", () => {
    exportPassword = expPw.value;
  });

  const expBtn = document.createElement("button");
  expBtn.type = "button";
  expBtn.className = "btn primary";
  expBtn.textContent = "Download Encrypted Backup (.mnevie-vault)";
  expBtn.dataset["action"] = "export-streaming-backup";
  expBtn.addEventListener("click", () => params.onExportEncrypted(exportPassword));
  exportForm.append(expPw, expBtn);
  card.appendChild(exportForm);

  // Restore staging section
  const stageHead = document.createElement("div");
  stageHead.className = "section-heading";
  stageHead.textContent = "Restore From .mnevie-vault Archive";
  card.appendChild(stageHead);

  let restorePassword = "";
  const stageRow = document.createElement("div");
  stageRow.className = "row";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".mnevie-vault";

  const resPw = document.createElement("input");
  resPw.type = "password";
  resPw.placeholder = "Archive password";
  resPw.addEventListener("input", () => {
    restorePassword = resPw.value;
  });

  const stageBtn = document.createElement("button");
  stageBtn.type = "button";
  stageBtn.className = "btn";
  stageBtn.textContent = "Upload & Inspect Archive";
  stageBtn.dataset["action"] = "stage-restore-archive";
  stageBtn.addEventListener("click", () => {
    const file = fileInput.files?.[0];
    if (file) {
      params.onStageRestore(file, file.name, restorePassword);
    }
  });
  stageRow.append(fileInput, resPw, stageBtn);
  card.appendChild(stageRow);

  // Inspected archive verification + §6.2 device-switch handoff confirmation
  if (params.stagedRestore) {
    const ins = params.stagedRestore.inspection;
    const summaryBox = document.createElement("div");
    summaryBox.className = ins.verified ? "banner warn" : "banner error";
    summaryBox.style.marginTop = "12px";
    summaryBox.dataset["viewSection"] = "staged-restore-summary";

    const stTitle = document.createElement("div");
    stTitle.className = "banner-title";
    stTitle.textContent = ins.verified
      ? `Verified Archive (${ins.vaultId} · v${ins.archiveFormatVersion} · ${ins.evidenceCount} evidence items)`
      : "Archive Verification Failed";

    const stBody = document.createElement("div");
    stBody.className = "banner-body";
    stBody.textContent = `${ins.overwriteWarning} Free space: ${formatBytesCompact(ins.freeDiskBytes)} (required: ${formatBytesCompact(ins.requiredDiskBytes)}).`;
    summaryBox.append(stTitle, stBody);

    let confirmOverwrite = false;
    let confirmDeviceSwitch = false;
    let confirmStranded = false;

    const owWrap = document.createElement("div");
    owWrap.className = "ui-form-field inline";
    const owCb = document.createElement("input");
    owCb.type = "checkbox";
    owCb.addEventListener("change", () => {
      confirmOverwrite = owCb.checked;
    });
    const owLbl = document.createElement("label");
    owLbl.textContent = "Confirm point-in-time overwrite of this profile's vault";
    owWrap.append(owCb, owLbl);
    summaryBox.appendChild(owWrap);

    if (ins.incumbentDeviceSwitchRequired) {
      const dsNote = document.createElement("div");
      dsNote.className = "sub";
      dsNote.dataset["deviceSwitchNotice"] = "true";
      dsNote.textContent = `Incumbent device "${ins.incumbentDeviceLabel ?? "existing device"}" holds active writer authority. Confirm handoff before ${ins.stagedConsentExpiresAtIso ?? "12h staged consent expiry"}.`;
      summaryBox.appendChild(dsNote);

      const dsWrap = document.createElement("div");
      dsWrap.className = "ui-form-field inline";
      const dsCb = document.createElement("input");
      dsCb.type = "checkbox";
      dsCb.addEventListener("change", () => {
        confirmDeviceSwitch = dsCb.checked;
      });
      const dsLbl = document.createElement("label");
      dsLbl.textContent = "Confirm §6.2 incumbent device-switch handoff";
      dsWrap.append(dsCb, dsLbl);

      const strWrap = document.createElement("div");
      strWrap.className = "ui-form-field inline";
      const strCb = document.createElement("input");
      strCb.type = "checkbox";
      strCb.addEventListener("change", () => {
        confirmStranded = strCb.checked;
      });
      const strLbl = document.createElement("label");
      strLbl.textContent = "Acknowledge any unsynced offline evidence on the old device";
      strWrap.append(strCb, strLbl);

      summaryBox.append(dsWrap, strWrap);
    }

    const commitBtn = document.createElement("button");
    commitBtn.type = "button";
    commitBtn.className = "btn danger";
    commitBtn.textContent = "Commit Restore";
    commitBtn.dataset["action"] = "commit-restore-archive";
    commitBtn.addEventListener("click", () => {
      params.onCommitRestore({
        stagingHandle: params.stagedRestore!.stagingHandle,
        confirmPointInTimeOverwrite: confirmOverwrite,
        confirmDeviceSwitchHandoff: confirmDeviceSwitch,
        confirmStrandedEvidenceWarning: confirmStranded,
      });
    });
    summaryBox.appendChild(commitBtn);
    card.appendChild(summaryBox);
  }

  return card;
}

// ============================================================================
// Browser Account-Checked Organizer Handoff Card (MNE-873)
// ============================================================================

export function renderBrowserOrganizerHandoffCard(
  handoff: WebOrganizerHandoffResponse,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "browser-organizer-handoff";

  const h2 = document.createElement("h2");
  h2.textContent = "Open Mnevie Organizer";

  const expected = document.createElement("div");
  expected.className = "sub";
  expected.dataset["expectedAccount"] = handoff.expectedCanonicalUserId ?? "";
  expected.textContent = `Expected Mnevie Cloud account: ${handoff.expectedDisplayName}${handoff.expectedCanonicalUserId ? ` (${handoff.expectedCanonicalUserId})` : ""}`;

  const guidance = document.createElement("div");
  guidance.className = "banner info";
  guidance.style.marginTop = "10px";
  const gTitle = document.createElement("div");
  gTitle.className = "banner-title";
  gTitle.textContent = "Shared-Browser Account Check";
  const gBody = document.createElement("div");
  gBody.className = "banner-body";
  gBody.textContent = handoff.sharedBrowserSignOutHint;
  guidance.append(gTitle, gBody);

  const openLink = document.createElement("a");
  openLink.href = handoff.organizerUrl;
  openLink.target = "_blank";
  openLink.rel = "noopener noreferrer";
  openLink.className = "btn primary";
  openLink.textContent = "Open Organizer in New Tab ↗";

  card.append(h2, expected, guidance, openLink);
  return card;
}

// ============================================================================
// Overview Health Summary & Role-Scoped Updates & Diagnostics (MNE-874)
// ============================================================================

export function renderOverviewHealthSummaryCard(params: {
  model: OverviewHealthSummaryModel;
  onOpenUpdatesDiagnostics: () => void;
}): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "overview-health-summary";

  const head = document.createElement("div");
  head.className = "card-header";
  const h2 = document.createElement("h2");
  h2.textContent = "System Health";
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.setAttribute(
    "data-status",
    params.model.overallStatus === "critical"
      ? "error"
      : params.model.overallStatus === "degraded"
        ? "warn"
        : "ok",
  );
  badge.textContent = params.model.statusLabel;
  head.append(h2, badge);
  card.appendChild(head);

  const grid = document.createElement("div");
  grid.className = "grid";
  const metrics = [
    { label: "Daemon Version", value: `v${params.model.daemonVersion}` },
    { label: "Cloud Connectivity", value: params.model.cloudStatus },
    { label: "Last Verified Backup", value: params.model.lastBackupLabel },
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
  card.appendChild(grid);

  for (const w of params.model.urgentWarnings) {
    const banner = document.createElement("div");
    banner.className = w.severity === "critical" ? "banner error" : "banner warn";
    banner.dataset["warningCode"] = w.code;
    const wt = document.createElement("div");
    wt.className = "banner-title";
    wt.textContent = w.title;
    const wb = document.createElement("div");
    wb.className = "banner-body";
    wb.textContent = w.summary;
    banner.append(wt, wb);
    card.appendChild(banner);
  }

  const linkBtn = document.createElement("button");
  linkBtn.type = "button";
  linkBtn.className = "btn primary";
  linkBtn.textContent = "Updates & Diagnostics →";
  linkBtn.dataset["action"] = "open-updates-diagnostics";
  linkBtn.addEventListener("click", params.onOpenUpdatesDiagnostics);
  card.appendChild(linkBtn);

  return card;
}

export function renderUpdatesAndDiagnosticsPanel(params: {
  model: RoleScopedDiagnosticsModel;
  exportUrl?: string;
  onStopProfile?: (profileId: string) => void;
  onRestartProfile?: (profileId: string) => void;
}): HTMLElement {
  const wrap = document.createElement("div");
  wrap.dataset["viewSection"] = "updates-and-diagnostics-panel";
  wrap.dataset["roleScope"] = params.model.roleScope;

  const hostCard = document.createElement("div");
  hostCard.className = "card";
  const h2 = document.createElement("h2");
  h2.textContent =
    params.model.roleScope === "admin"
      ? "Host Updates, TLS & Resource Diagnostics (Box Admin)"
      : "System Updates, TLS & Personal Runtime Diagnostics";
  hostCard.appendChild(h2);

  const grid = document.createElement("div");
  grid.className = "grid";
  const items = [
    { label: "Daemon Version", value: `v${params.model.daemonVersion}` },
    { label: "Updater Version", value: `v${params.model.updaterVersion}` },
    { label: "Update Status", value: params.model.updaterStatus },
    { label: "Cloud Connectivity", value: params.model.cloudConnectivityStatus },
    {
      label: "Direct TLS Certificate",
      value: params.model.tlsHostname
        ? `${params.model.tlsHostname} · ${params.model.tlsRenewalStatus}${params.model.tlsExpiresAtIso ? ` (exp ${params.model.tlsExpiresAtIso})` : ""}`
        : "Not configured",
    },
    { label: "CPU", value: params.model.cpuSummary },
    { label: "Memory", value: params.model.memorySummary },
    { label: "Disk", value: params.model.diskSummary },
    { label: "Disk Forecast", value: params.model.diskForecastSummary },
  ];
  for (const item of items) {
    const m = document.createElement("div");
    m.className = "metric";
    const lbl = document.createElement("div");
    lbl.className = "label";
    lbl.textContent = item.label;
    const val = document.createElement("div");
    val.className = "val";
    val.textContent = item.value;
    m.append(lbl, val);
    grid.appendChild(m);
  }
  hostCard.appendChild(grid);

  if (params.model.updaterLastFailureReport) {
    const failBanner = document.createElement("div");
    failBanner.className = "banner warn";
    const ft = document.createElement("div");
    ft.className = "banner-title";
    ft.textContent = "Last Updater Failure Report";
    const fb = document.createElement("div");
    fb.className = "banner-body";
    fb.textContent = params.model.updaterLastFailureReport;
    failBanner.append(ft, fb);
    hostCard.appendChild(failBanner);
  }

  // Temperature sensors (explicitly labeling stale or unavailable sensors!)
  const tempHeading = document.createElement("div");
  tempHeading.className = "section-heading";
  tempHeading.textContent = "Thermal Sensors";
  hostCard.appendChild(tempHeading);

  const tempList = document.createElement("div");
  tempList.className = "grid";
  for (const sensor of params.model.temperatureSensors) {
    const m = document.createElement("div");
    m.className = "metric";
    m.dataset["sensorStatus"] = sensor.status;
    const lbl = document.createElement("div");
    lbl.className = "label";
    lbl.textContent = sensor.label;
    const val = document.createElement("div");
    val.className = "val";
    val.textContent = sensor.displayValue;
    m.append(lbl, val);
    tempList.appendChild(m);
  }
  hostCard.appendChild(tempList);

  if (params.exportUrl) {
    const expLink = document.createElement("a");
    expLink.href = params.exportUrl;
    expLink.className = "btn";
    expLink.textContent =
      params.model.roleScope === "admin"
        ? "Export Redacted Host Diagnostics (JSON)"
        : "Export Profile Diagnostics (JSON)";
    hostCard.appendChild(expLink);
  }

  wrap.appendChild(hostCard);

  // Coarse per-profile runtime & backup status table
  const profCard = document.createElement("div");
  profCard.className = "card";
  const ph2 = document.createElement("h2");
  ph2.textContent =
    params.model.roleScope === "admin"
      ? "Household Profiles (Coarse Runtime & Backup Status Only)"
      : "Your Profile Runtime & Backup Status";
  profCard.appendChild(ph2);

  for (const p of params.model.profiles) {
    const row = document.createElement("div");
    row.className = "step-item";
    row.dataset["profileRow"] = p.profileId;

    const head = document.createElement("div");
    head.className = "step-head";
    const title = document.createElement("div");
    title.className = "step-title";
    title.textContent = `${p.displayName} (${p.role === "admin" ? "Box Admin" : "Member"})`;
    const st = document.createElement("span");
    st.className = "badge";
    st.textContent = p.quarantined ? `${p.runtimeState} (quarantined)` : p.runtimeState;
    head.append(title, st);

    const meta = document.createElement("div");
    meta.className = "sub";
    meta.textContent = `Backup outcome: ${p.lastBackupOutcome}${p.lastVerifiedBackupAtIso ? ` · Verified ${p.lastVerifiedBackupAtIso}` : ""}`;
    row.append(head, meta);

    if (params.model.roleScope === "admin" && (params.onStopProfile || params.onRestartProfile)) {
      const actions = document.createElement("div");
      actions.className = "row";
      actions.style.marginTop = "8px";
      if (params.onStopProfile) {
        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "btn";
        stopBtn.textContent = "Stop Runtime";
        stopBtn.addEventListener("click", () => params.onStopProfile!(p.profileId));
        actions.appendChild(stopBtn);
      }
      if (params.onRestartProfile) {
        const restartBtn = document.createElement("button");
        restartBtn.type = "button";
        restartBtn.className = "btn";
        restartBtn.textContent = "Restart Runtime";
        restartBtn.addEventListener("click", () => params.onRestartProfile!(p.profileId));
        actions.appendChild(restartBtn);
      }
      row.appendChild(actions);
    }

    profCard.appendChild(row);
  }

  wrap.appendChild(profCard);
  return wrap;
}

/**
 * Convenience controller wiring `DaemonWebBridge` SSE hints + bfcache clearing
 * into any browser management UI host container.
 */
export function createBrowserHouseholdController(params: {
  bridge: DaemonWebBridge;
  callbacks: HouseholdViewCallbacks;
}): {
  refreshAll: () => Promise<{
    authStatus: WebAuthStatusResponse;
    meState: WebMeStateResponse | null;
    adminDiagnostics: WebHostDiagnostics | null;
    organizerHandoff: WebOrganizerHandoffResponse | null;
  }>;
  dispose: () => void;
} {
  const unsubBfcache = params.bridge.attachBfcacheGuard(() => {
    params.callbacks.onSessionCleared();
  });
  const unsubInvalid = params.bridge.onSessionInvalidated(() => {
    params.callbacks.onSessionCleared();
  });
  const unsubHints = params.bridge.onEventHint(() => {
    params.callbacks.onRefreshRequested();
  });

  return {
    async refreshAll() {
      const authStatus = await params.bridge.getAuthStatus();
      if (!authStatus.session) {
        return {
          authStatus,
          meState: null,
          adminDiagnostics: null,
          organizerHandoff: null,
        };
      }
      const [meState, organizerHandoff] = await Promise.all([
        params.bridge.getMeState(),
        params.bridge.getOrganizerHandoff(),
      ]);
      const adminDiagnostics =
        authStatus.session.role === "admin"
          ? (await params.bridge.getAdminDiagnostics()).diagnostics
          : null;
      return { authStatus, meState, adminDiagnostics, organizerHandoff };
    },
    dispose() {
      unsubBfcache();
      unsubInvalid();
      unsubHints();
      params.bridge.disconnectEventStream();
    },
  };
}
