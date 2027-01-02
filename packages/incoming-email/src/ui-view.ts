import type { ConnectorSnapshot, ConnectorStatus } from "@mnevie/connector-core/ui";
import type { EmailAccountPublicView, EmailPendingDeviceCodeFlow } from "./types.js";

export function buildEmailConnectorSnapshot(params: {
  started: boolean;
  accounts: readonly EmailAccountPublicView[];
  pendingDeviceFlow: EmailPendingDeviceCodeFlow | null;
  lastError: string | null;
  lastSyncAtIso: string | null;
}): ConnectorSnapshot {
  const { started, accounts, pendingDeviceFlow, lastError, lastSyncAtIso } = params;

  let status: ConnectorStatus = "disconnected";
  let statusLabel = "Not connected";

  if (!started) {
    status = "disconnected";
    statusLabel = "Stopped";
  } else if (accounts.length === 0) {
    status = pendingDeviceFlow?.status === "pending" ? "connecting" : "disconnected";
    statusLabel =
      pendingDeviceFlow?.status === "pending"
        ? "Awaiting Microsoft sign-in"
        : "No mailboxes connected";
  } else if (accounts.some((a) => a.status === "requires_reconnect")) {
    status = "requires_reconnect";
    statusLabel = "Reconnect required";
  } else if (accounts.every((a) => a.paused || a.status === "paused")) {
    status = "paused";
    statusLabel = "Paused";
  } else if (accounts.some((a) => a.status === "error")) {
    status = "reconnecting";
    statusLabel = "Reconnecting";
  } else {
    status = "connected";
    statusLabel =
      accounts.length === 1
        ? "Connected"
        : `${accounts.length} mailboxes connected`;
  }

  const totalProcessedToday = accounts.reduce(
    (sum, a) => sum + a.todayStats.processedCount,
    0,
  );
  const totalDeferred = accounts.reduce((sum, a) => sum + a.deferredCount, 0);

  const rows = accounts.map((a) => [
    a.email,
    a.authKind === "microsoft_oauth2" ? "Microsoft OAuth2" : "IMAP + App Password",
    a.syncMode === "selected_folders"
      ? `${a.selectedFolders.length} folder(s)`
      : "Inbox (T10 Filtered)",
    a.status,
    `${a.todayStats.processedCount}/${a.dailyCap}`,
  ]);

  return {
    status,
    statusLabel,
    queuedEvents: totalDeferred,
    lastSeenAtIso: lastSyncAtIso,
    unavailableReason: lastError,
    uiView: {
      overviewCard: {
        metrics: [
          { label: "Mailboxes", value: String(accounts.length) },
          { label: "Today", value: String(totalProcessedToday) },
          { label: "Deferred", value: String(totalDeferred) },
        ],
        primaryAction: {
          actionId: "sync_now",
          label: "Sync Now",
          variant: "secondary",
          disabled: accounts.length === 0,
        },
      },
      sections: [
        {
          id: "email-accounts",
          title: "Connected Email Accounts",
          description:
            "Direct TLS IMAP & Microsoft OAuth2 mailboxes synced locally without Mnevie Cloud.",
          blocks: [
            {
              type: "table",
              columns: ["Mailbox", "Auth", "Scope", "Status", "Today"],
              rows,
              emptyText: "No email accounts connected yet.",
            },
          ],
        },
      ],
    },
  };
}
