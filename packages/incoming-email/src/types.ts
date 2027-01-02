import type { ConnectorPluginContext } from "@mnevie/connector-core";

export type EmailProviderId =
  | "gmail"
  | "icloud"
  | "microsoft"
  | "fastmail"
  | "yahoo"
  | "proton_bridge"
  | "custom";

export type EmailAuthKind = "app_password" | "microsoft_oauth2";

export type EmailSyncMode = "selected_folders" | "inbox_filtered";

export type EmailBackfillWindow = "live_only" | "24h" | "7d";

export type EmailAccountStatus =
  | "connected"
  | "syncing"
  | "paused"
  | "requires_reconnect"
  | "error";

export interface EmailFolderInfo {
  path: string;
  name: string;
  specialUse?: string | null;
  totalMessages?: number;
  uidValidity?: string | null;
}

export interface EmailAccountConfig {
  accountId: string;
  provider: EmailProviderId;
  authKind: EmailAuthKind;
  email: string;
  imapHost: string;
  imapPort: number;
  secure: boolean;
  allowLoopbackBridge: boolean;
  syncMode: EmailSyncMode;
  selectedFolders: string[];
  excludedSenders: string[];
  backfillWindow: EmailBackfillWindow;
  attachmentsEnabled: boolean;
  dropSecurityMail: boolean;
  dropNewsletters: boolean;
  dailyCap: number;
  paused: boolean;
  status: EmailAccountStatus;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastSyncAtIso?: string | null;
  createdAtIso: string;
}

export interface EmailIncomingConfig {
  microsoftClientId?: string;
  pollIntervalMs?: number;
  idleEnabled?: boolean;
  maxAccounts?: number;
  defaultDailyCap?: number;
}

export interface EmailDailyDispositionStats {
  dateStr: string;
  processedCount: number;
  skippedSecurityCount: number;
  skippedNewsletterCount: number;
  skippedExcludedCount: number;
  deferredCapCount: number;
}

export interface EmailPendingDeviceCodeFlow {
  flowId: string;
  accountId?: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAtIso: string;
  intervalSec: number;
  status: "pending" | "authorized" | "expired" | "denied" | "cancelled" | "error";
  errorMessage?: string;
}

export interface EmailAccountPublicView extends EmailAccountConfig {
  todayStats: EmailDailyDispositionStats;
  deferredCount: number;
  availableFolders: EmailFolderInfo[];
}

export type EmailPluginContext = ConnectorPluginContext<EmailIncomingConfig>;
