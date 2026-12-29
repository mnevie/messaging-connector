export type DesktopComputerMode = "personal" | "household";
export type DesktopCloudChoice = "cloud" | "local_only";
export type DesktopChatFilterChoice = "opt_out" | "opt_in";

export type DesktopOnboardingStepId =
  | "computer_mode"
  | "cloud_gate"
  | "sign_in"
  | "backup_password"
  | "sources_and_filter"
  | "cloud_organizer_and_cli"
  | "cloud_mcp"
  | "cloud_live"
  | "local_mcp"
  | "local_live";

export interface DesktopOnboardingWizardState {
  computerMode: DesktopComputerMode;
  cloudChoice: DesktopCloudChoice;
  restoreVaultRequested: boolean;
  signedIn: boolean;
  anotherComputerLinked: boolean;
  previousDeviceLabel: string | null;
  backupPasswordSet: boolean;
  backupDeferred: boolean;
  appleMessagesFdaGranted: boolean;
  emailForwardingAddress: string | null;
  chatFilter: DesktopChatFilterChoice;
  localOcrEnabled: boolean;
  calendarConnected: boolean;
  contactsConnected: boolean;
  detectedClis: Array<{ id: string; label: string; approved: boolean }>;
  cloudMcpUrl: string;
  localMcpUrl: string;
  stepIndex: number;
}

export function createInitialDesktopOnboardingState(
  overrides: Partial<DesktopOnboardingWizardState> = {},
): DesktopOnboardingWizardState {
  return {
    computerMode: "personal",
    cloudChoice: "cloud",
    restoreVaultRequested: false,
    signedIn: false,
    anotherComputerLinked: false,
    previousDeviceLabel: null,
    backupPasswordSet: false,
    backupDeferred: false,
    appleMessagesFdaGranted: false,
    emailForwardingAddress: "inbox+setup@in.mnevie.com",
    chatFilter: "opt_out",
    localOcrEnabled: true,
    calendarConnected: false,
    contactsConnected: false,
    detectedClis: [
      { id: "claude", label: "Claude Code CLI", approved: false },
      { id: "codex", label: "Codex CLI", approved: false },
      { id: "gemini", label: "Gemini CLI", approved: false },
      { id: "muse", label: "Muse CLI", approved: false },
    ],
    cloudMcpUrl: "https://mcp.mnevie.com/mcp",
    localMcpUrl: "http://127.0.0.1:39175/mcp",
    stepIndex: 0,
    ...overrides,
  };
}

export function isLocalOnlyAllowed(computerMode: DesktopComputerMode): boolean {
  return computerMode === "personal";
}

export function resolveEffectiveCloudChoice(
  computerMode: DesktopComputerMode,
  requested: DesktopCloudChoice,
): DesktopCloudChoice {
  return isLocalOnlyAllowed(computerMode) ? requested : "cloud";
}

export function getDesktopOnboardingStepSequence(
  computerMode: DesktopComputerMode,
  cloudChoice: DesktopCloudChoice,
): DesktopOnboardingStepId[] {
  const effectiveCloudChoice = resolveEffectiveCloudChoice(computerMode, cloudChoice);
  if (effectiveCloudChoice === "local_only") {
    // 5-step Local-Only branch
    return [
      "computer_mode",
      "cloud_gate",
      "sources_and_filter",
      "local_mcp",
      "local_live",
    ];
  }
  // 8-step Cloud-connected branch
  return [
    "computer_mode",
    "cloud_gate",
    "sign_in",
    "backup_password",
    "sources_and_filter",
    "cloud_organizer_and_cli",
    "cloud_mcp",
    "cloud_live",
  ];
}
