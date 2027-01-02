import {
  getDesktopOnboardingStepSequence,
  isLocalOnlyAllowed,
  type DesktopChatFilterChoice,
  type DesktopOnboardingWizardState,
} from "./onboarding-wizard-state.js";

export {
  createInitialDesktopOnboardingState,
  getDesktopOnboardingStepSequence,
  isLocalOnlyAllowed,
  resolveEffectiveCloudChoice,
  type DesktopChatFilterChoice,
  type DesktopCloudChoice,
  type DesktopComputerMode,
  type DesktopOnboardingStepId,
  type DesktopOnboardingWizardState,
} from "./onboarding-wizard-state.js";

export interface DesktopOnboardingCallbacks {
  onSignIn?: () => void;
  onSwitchComputer?: () => void;
  onRestoreVault?: () => void;
  onSaveBackupPassword?: (password: string) => void;
  onSelectChatFilter?: (mode: DesktopChatFilterChoice) => void;
  onToggleLocalOcr?: (enabled: boolean) => void;
  onToggleCliApproval?: (cliId: string, approved: boolean) => void;
  onOpenOrganizer?: () => void;
  onFinish?: () => void;
}

export function renderDesktopOnboardingWizard(
  state: DesktopOnboardingWizardState,
  onStateChange: (next: DesktopOnboardingWizardState) => void,
  callbacks: DesktopOnboardingCallbacks = {},
): HTMLElement {
  const steps = getDesktopOnboardingStepSequence(state.computerMode, state.cloudChoice);
  const safeIndex = Math.min(Math.max(state.stepIndex, 0), steps.length - 1);
  const currentStep = steps[safeIndex] ?? "computer_mode";

  const card = document.createElement("div");
  card.className = "card";
  card.dataset["viewSection"] = "desktop-onboarding-wizard";

  const header = document.createElement("div");
  header.className = "card-header";
  const titleWrap = document.createElement("div");
  const h2 = document.createElement("h2");
  h2.textContent = "Set Up Mnevie Brain";
  const stepLabel = document.createElement("div");
  stepLabel.className = "sub";
  stepLabel.textContent = `Step ${safeIndex + 1} of ${steps.length}`;
  titleWrap.append(h2, stepLabel);
  header.appendChild(titleWrap);
  card.appendChild(header);

  const body = document.createElement("div");
  body.className = "step-list";

  if (currentStep === "computer_mode") {
    const title = document.createElement("h3");
    title.textContent = "Choose Computer Mode";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent =
      "Select how this computer runs Mnevie Brain, or restore from an existing .mnevie-vault backup.";

    const personalBtn = document.createElement("button");
    personalBtn.type = "button";
    personalBtn.className = state.computerMode === "personal" ? "btn primary" : "btn";
    personalBtn.textContent = "Personal Computer (Recommended)";
    personalBtn.addEventListener("click", () => {
      onStateChange({ ...state, computerMode: "personal" });
    });

    const householdBtn = document.createElement("button");
    householdBtn.type = "button";
    householdBtn.className = state.computerMode === "household" ? "btn primary" : "btn";
    householdBtn.textContent = "Household Server (Up to 10 isolated accounts — requires Mnevie Cloud)";
    householdBtn.addEventListener("click", () => {
      onStateChange({ ...state, computerMode: "household", cloudChoice: "cloud" });
    });

    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "btn";
    restoreBtn.textContent = "Restore from .mnevie-vault";
    restoreBtn.addEventListener("click", () => {
      callbacks.onRestoreVault?.();
      onStateChange({ ...state, restoreVaultRequested: true });
    });

    body.append(title, sub, personalBtn, householdBtn, restoreBtn);
  } else if (currentStep === "cloud_gate") {
    const title = document.createElement("h3");
    title.textContent = "Connect to Mnevie Cloud?";
    const localAllowed = isLocalOnlyAllowed(state.computerMode);

    const cloudBtn = document.createElement("button");
    cloudBtn.type = "button";
    cloudBtn.className = state.cloudChoice === "cloud" ? "btn primary" : "btn";
    cloudBtn.textContent = "Connect to a Mnevie Account (Recommended)";
    cloudBtn.addEventListener("click", () => {
      onStateChange({ ...state, cloudChoice: "cloud" });
    });

    const cloudBenefits = document.createElement("div");
    cloudBenefits.className = "sub";
    cloudBenefits.textContent =
      "Includes secured zero-knowledge cloud backups, Cloud MCP proxy, leverage AI tools on your laptop to work on tasks, and Cloud Organizer, Email Forwarding & Google Calendar / Contacts sync.";

    const localBtn = document.createElement("button");
    localBtn.type = "button";
    localBtn.className = state.cloudChoice === "local_only" ? "btn primary" : "btn";
    localBtn.textContent = "Skip — Stay Local-Only (No Mnevie Account)";
    localBtn.disabled = !localAllowed;
    localBtn.addEventListener("click", () => {
      if (!localAllowed) return;
      onStateChange({ ...state, cloudChoice: "local_only" });
    });

    body.append(title, cloudBtn, cloudBenefits, localBtn);
    if (!localAllowed) {
      const note = document.createElement("div");
      note.className = "banner warn";
      note.textContent =
        "Household Server mode requires Mnevie Cloud so up to 10 isolated family accounts can sign in.";
      body.appendChild(note);
    }
  } else if (currentStep === "sign_in") {
    const title = document.createElement("h3");
    title.textContent = "Sign In to Mnevie";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = state.signedIn
      ? "Signed In ✓"
      : "Sign in with your Mnevie account to connect Cloud Organizer and encrypted backups.";

    const signInBtn = document.createElement("button");
    signInBtn.type = "button";
    signInBtn.className = "btn primary";
    signInBtn.textContent = state.signedIn ? "Signed In ✓" : "Sign In to Mnevie";
    signInBtn.addEventListener("click", () => {
      callbacks.onSignIn?.();
      onStateChange({ ...state, signedIn: true });
    });
    body.append(title, sub, signInBtn);

    if (state.anotherComputerLinked) {
      const switchCard = document.createElement("div");
      switchCard.className = "banner warn";
      const switchTitle = document.createElement("div");
      switchTitle.className = "banner-title";
      switchTitle.textContent = "Switch your Brain to this computer?";
      const switchBody = document.createElement("div");
      switchBody.className = "banner-body";
      switchBody.textContent = `${state.previousDeviceLabel ?? "Your previous computer"} will shift to read-only.`;
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "btn primary";
      switchBtn.textContent = "Switch your Brain to this computer";
      switchBtn.addEventListener("click", () => {
        callbacks.onSwitchComputer?.();
        onStateChange({ ...state, anotherComputerLinked: false });
      });
      switchCard.append(switchTitle, switchBody, switchBtn);
      body.appendChild(switchCard);
    }
  } else if (currentStep === "backup_password") {
    const title = document.createElement("h3");
    title.textContent = "Vault Cloud Backup Password";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent =
      "Your local memory is already encrypted automatically via OS Keychain / DPAPI. Set a zero-knowledge password to back up your .mnevie-vault to Mnevie Cloud.";

    const pwInput = document.createElement("input");
    pwInput.type = "password";
    pwInput.placeholder = "Backup password";
    let pw = "";
    pwInput.addEventListener("input", () => {
      pw = pwInput.value;
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn primary";
    saveBtn.textContent = state.backupPasswordSet ? "Backup Password Saved ✓" : "Save Backup Password";
    saveBtn.addEventListener("click", () => {
      callbacks.onSaveBackupPassword?.(pw);
      onStateChange({ ...state, backupPasswordSet: true, backupDeferred: false });
    });

    const deferBtn = document.createElement("button");
    deferBtn.type = "button";
    deferBtn.className = "btn";
    deferBtn.textContent = "Set up later";
    deferBtn.addEventListener("click", () => {
      onStateChange({ ...state, backupDeferred: true });
    });

    body.append(title, sub, pwInput, saveBtn, deferBtn);
  } else if (currentStep === "sources_and_filter") {
    const title = document.createElement("h3");
    title.textContent = "Connect Sources & Choose Privacy Filter";

    const sourcesGrid = document.createElement("div");
    sourcesGrid.className = "grid";

    const appleCard = document.createElement("div");
    appleCard.className = "step-item";
    appleCard.textContent = state.appleMessagesFdaGranted
      ? "Apple Messages (macOS — iMessage, SMS & RCS): Full Disk Access granted ✓ (Enable iPhone Text Message Forwarding for SMS/RCS)"
      : "Apple Messages (macOS — iMessage, SMS & RCS): Grant Full Disk Access + enable iPhone Text Message Forwarding";

    const waCard = document.createElement("div");
    waCard.className = "step-item";
    waCard.textContent = "WhatsApp (macOS & Windows): Scan QR code to pair";

    const gmCard = document.createElement("div");
    gmCard.className = "step-item";
    gmCard.textContent = "Google Messages (macOS & Windows — Android SMS, MMS & RCS): Scan QR code to pair";

    const emailCard = document.createElement("div");
    emailCard.className = "step-item";
    emailCard.textContent =
      state.connectedEmailCount > 0
        ? `Email (Direct IMAP & Outlook): ${state.connectedEmailCount} mailbox(es) connected ✓`
        : "Email (Direct IMAP & Outlook): Connect Gmail, iCloud, Outlook/M365, Fastmail, or custom IMAP locally (Local-Only Ready)";

    sourcesGrid.append(appleCard, waCard, gmCard, emailCard);

    const filterHeading = document.createElement("h4");
    filterHeading.textContent = "Which conversations should Mnevie read?";

    const optOutBtn = document.createElement("button");
    optOutBtn.type = "button";
    optOutBtn.className = state.chatFilter === "opt_out" ? "btn primary" : "btn";
    optOutBtn.textContent =
      "Read all my chats, except ones I block (Default) — Mnevie learns across your chats automatically; block noisy, work, or private chats anytime.";
    optOutBtn.addEventListener("click", () => {
      callbacks.onSelectChatFilter?.("opt_out");
      onStateChange({ ...state, chatFilter: "opt_out" });
    });

    const optInBtn = document.createElement("button");
    optInBtn.type = "button";
    optInBtn.className = state.chatFilter === "opt_in" ? "btn primary" : "btn";
    optInBtn.textContent =
      "Only read specific chats I pick (Strictest privacy) — Mnevie ignores everything by default and only reads the exact people or groups you select.";
    optInBtn.addEventListener("click", () => {
      callbacks.onSelectChatFilter?.("opt_in");
      onStateChange({ ...state, chatFilter: "opt_in" });
    });

    const ocrBtn = document.createElement("button");
    ocrBtn.type = "button";
    ocrBtn.className = state.localOcrEnabled ? "btn primary" : "btn";
    ocrBtn.textContent = state.localOcrEnabled
      ? "Local OS OCR for images & PDFs: ON"
      : "Local OS OCR for images & PDFs: OFF";
    ocrBtn.addEventListener("click", () => {
      const next = !state.localOcrEnabled;
      callbacks.onToggleLocalOcr?.(next);
      onStateChange({ ...state, localOcrEnabled: next });
    });

    body.append(title, sourcesGrid, filterHeading, optOutBtn, optInBtn, ocrBtn);
  } else if (currentStep === "cloud_organizer_and_cli") {
    const title = document.createElement("h3");
    title.textContent = "Cloud Organizer & Laptop AI Task Assistants";
    const contactsNote = document.createElement("div");
    contactsNote.className = "sub";
    contactsNote.textContent =
      "Google Calendar & Google Contacts: Helps coordinate more effectively with other people and provides a richer, more accurate experience.";
    body.append(title, contactsNote);

    for (const cli of state.detectedClis) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = cli.approved ? "btn primary" : "btn";
      btn.textContent = `${cli.label}: ${cli.approved ? "Approved ✓" : "Approve"}`;
      btn.addEventListener("click", () => {
        const nextApproved = !cli.approved;
        callbacks.onToggleCliApproval?.(cli.id, nextApproved);
        onStateChange({
          ...state,
          detectedClis: state.detectedClis.map((c) =>
            c.id === cli.id ? { ...c, approved: nextApproved } : c,
          ),
        });
      });
      body.appendChild(btn);
    }
  } else if (currentStep === "cloud_mcp") {
    const title = document.createElement("h3");
    title.textContent = "Set Up Cloud MCP";
    const urlBox = document.createElement("div");
    urlBox.className = "step-item";
    urlBox.textContent = `Server URL: ${state.cloudMcpUrl} — Read scopes ON by default; Write scopes opt-in.`;
    body.append(title, urlBox);
  } else if (currentStep === "cloud_live") {
    const title = document.createElement("h3");
    title.textContent = "You're Live";
    const summary = document.createElement("div");
    summary.className = "sub";
    summary.textContent =
      "Mnevie Brain is syncing on your computer. Scan the Mobile App QR code to check Today plans on your phone.";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn primary";
    openBtn.textContent = "Open Mnevie Organizer";
    openBtn.addEventListener("click", () => callbacks.onOpenOrganizer?.());
    body.append(title, summary, openBtn);
  } else if (currentStep === "local_mcp") {
    const title = document.createElement("h3");
    title.textContent = "On-Device AI (Local MCP)";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = `Optional loopback MCP (${state.localMcpUrl} / stdio) granting read-only access to local memory for apps on this computer only.`;
    body.append(title, sub);
  } else if (currentStep === "local_live") {
    const title = document.createElement("h3");
    title.textContent = "Your Local Brain Is Live";
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent =
      "Your local memory is encrypted automatically via OS Keychain / DPAPI and syncing with your chosen chat filter. Zero Cloud account required — you can connect Mnevie Cloud anytime in Settings.";
    body.append(title, sub);
  }

  card.appendChild(body);

  const footer = document.createElement("div");
  footer.className = "row";
  footer.style.marginTop = "12px";

  if (safeIndex > 0) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn";
    backBtn.textContent = "← Back";
    backBtn.addEventListener("click", () => {
      onStateChange({ ...state, stepIndex: safeIndex - 1 });
    });
    footer.appendChild(backBtn);
  }

  if (safeIndex + 1 < steps.length) {
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn primary";
    nextBtn.textContent = "Continue →";
    nextBtn.addEventListener("click", () => {
      onStateChange({ ...state, stepIndex: safeIndex + 1 });
    });
    footer.appendChild(nextBtn);
  } else {
    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "btn primary";
    doneBtn.textContent = "Done";
    doneBtn.addEventListener("click", () => callbacks.onFinish?.());
    footer.appendChild(doneBtn);
  }

  card.appendChild(footer);
  return card;
}
