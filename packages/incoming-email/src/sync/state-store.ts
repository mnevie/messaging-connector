import fs from "node:fs";
import path from "node:path";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import type {
  EmailAccountConfig,
  EmailDailyDispositionStats,
  EmailFolderInfo,
} from "../types.js";

export interface FolderCursorState {
  uidValidity: string;
  lastUid: number;
  updatedAtIso: string;
}

export interface DeferredEmailSpoolItem {
  spoolId: string;
  accountId: string;
  folderPath: string;
  uidValidity: string;
  uid: number;
  occurredAt: string;
  occurredUtcDay: string;
  listUnsubscribe: boolean;
  enqueuedAtIso: string;
}

export interface PersistedEmailSyncState {
  version: 1;
  accounts: EmailAccountConfig[];
  foldersByAccount: Record<string, EmailFolderInfo[]>;
  cursors: Record<string, FolderCursorState>; // key: `${accountId}::${folderPath}`
  seenMessageIds: string[];
  dailyStats: Record<string, EmailDailyDispositionStats>; // key: `${accountId}::${dateStr}`
  deferredSpool: DeferredEmailSpoolItem[];
}

const MAX_SEEN_MESSAGE_IDS = 10_000;
const STATE_FILE_NAME = "email-sync-state.json";

function emptyState(): PersistedEmailSyncState {
  return {
    version: 1,
    accounts: [],
    foldersByAccount: {},
    cursors: {},
    seenMessageIds: [],
    dailyStats: {},
    deferredSpool: [],
  };
}

function emptyDailyStats(dateStr: string): EmailDailyDispositionStats {
  return {
    dateStr,
    processedCount: 0,
    skippedSecurityCount: 0,
    skippedNewsletterCount: 0,
    skippedExcludedCount: 0,
    deferredCapCount: 0,
  };
}

export class EmailSyncStateStore {
  private readonly filePath: string;
  private state: PersistedEmailSyncState;
  private seenSet: Set<string>;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, STATE_FILE_NAME);
    this.state = this.loadFromDisk();
    this.seenSet = new Set(this.state.seenMessageIds);
  }

  private loadFromDisk(): PersistedEmailSyncState {
    if (!fs.existsSync(this.filePath)) {
      return emptyState();
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedEmailSyncState>;
      if (parsed && parsed.version === 1) {
        return {
          version: 1,
          accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
          foldersByAccount: parsed.foldersByAccount ?? {},
          cursors: parsed.cursors ?? {},
          seenMessageIds: Array.isArray(parsed.seenMessageIds)
            ? parsed.seenMessageIds
            : [],
          dailyStats: parsed.dailyStats ?? {},
          deferredSpool: Array.isArray(parsed.deferredSpool)
            ? parsed.deferredSpool
            : [],
        };
      }
    } catch {
      // Corrupt or unreadable state starts clean
    }
    return emptyState();
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }

  listAccounts(): EmailAccountConfig[] {
    return this.state.accounts.map((a) => ({
      ...a,
      selectedFolders: [...a.selectedFolders],
      excludedSenders: [...a.excludedSenders],
    }));
  }

  getAccount(accountId: string): EmailAccountConfig | null {
    const found = this.state.accounts.find((a) => a.accountId === accountId);
    if (!found) return null;
    return {
      ...found,
      selectedFolders: [...found.selectedFolders],
      excludedSenders: [...found.excludedSenders],
    };
  }

  upsertAccount(account: EmailAccountConfig): void {
    const idx = this.state.accounts.findIndex(
      (a) => a.accountId === account.accountId,
    );
    const copy: EmailAccountConfig = {
      ...account,
      selectedFolders: [...account.selectedFolders],
      excludedSenders: [...account.excludedSenders],
    };
    if (idx >= 0) {
      this.state.accounts[idx] = copy;
    } else {
      this.state.accounts.push(copy);
    }
    this.persist();
  }

  removeAccount(accountId: string): void {
    this.state.accounts = this.state.accounts.filter(
      (a) => a.accountId !== accountId,
    );
    delete this.state.foldersByAccount[accountId];
    for (const key of Object.keys(this.state.cursors)) {
      if (key.startsWith(`${accountId}::`)) {
        delete this.state.cursors[key];
      }
    }
    for (const key of Object.keys(this.state.dailyStats)) {
      if (key.startsWith(`${accountId}::`)) {
        delete this.state.dailyStats[key];
      }
    }
    this.state.deferredSpool = this.state.deferredSpool.filter(
      (item) => item.accountId !== accountId,
    );
    this.persist();
  }

  wipeAll(): void {
    this.state = emptyState();
    this.seenSet.clear();
    if (fs.existsSync(this.filePath)) {
      fs.rmSync(this.filePath, { force: true });
    }
  }

  getFolders(accountId: string): EmailFolderInfo[] {
    return (this.state.foldersByAccount[accountId] ?? []).map((f) => ({ ...f }));
  }

  setFolders(accountId: string, folders: readonly EmailFolderInfo[]): void {
    this.state.foldersByAccount[accountId] = folders.map((f) => ({ ...f }));
    this.persist();
  }

  getCursor(accountId: string, folderPath: string): FolderCursorState | null {
    const c = this.state.cursors[`${accountId}::${folderPath}`];
    return c ? { ...c } : null;
  }

  setCursor(
    accountId: string,
    folderPath: string,
    cursor: FolderCursorState,
  ): void {
    this.state.cursors[`${accountId}::${folderPath}`] = { ...cursor };
    this.persist();
  }

  hasSeenMessageKey(key: string): boolean {
    return this.seenSet.has(key);
  }

  markSeenMessageKey(key: string): void {
    if (this.seenSet.has(key)) return;
    this.seenSet.add(key);
    this.state.seenMessageIds.push(key);
    while (this.state.seenMessageIds.length > MAX_SEEN_MESSAGE_IDS) {
      const oldest = this.state.seenMessageIds.shift();
      if (oldest) this.seenSet.delete(oldest);
    }
    this.persist();
  }

  getDailyStats(accountId: string, dateStr: string): EmailDailyDispositionStats {
    const key = `${accountId}::${dateStr}`;
    return { ...(this.state.dailyStats[key] ?? emptyDailyStats(dateStr)) };
  }

  incrementDailyStat(
    accountId: string,
    dateStr: string,
    field: keyof Omit<EmailDailyDispositionStats, "dateStr">,
  ): EmailDailyDispositionStats {
    const key = `${accountId}::${dateStr}`;
    const current = this.state.dailyStats[key] ?? emptyDailyStats(dateStr);
    current[field] += 1;
    this.state.dailyStats[key] = current;
    this.persist();
    return { ...current };
  }

  enqueueDeferred(item: DeferredEmailSpoolItem): void {
    if (this.state.deferredSpool.some((x) => x.spoolId === item.spoolId)) {
      return;
    }
    this.state.deferredSpool.push({ ...item });
    this.persist();
  }

  listDeferredForAccount(accountId: string): DeferredEmailSpoolItem[] {
    return this.state.deferredSpool
      .filter((x) => x.accountId === accountId)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  removeDeferred(spoolId: string): void {
    const next = this.state.deferredSpool.filter((x) => x.spoolId !== spoolId);
    if (next.length !== this.state.deferredSpool.length) {
      this.state.deferredSpool = next;
      this.persist();
    }
  }
}

export type EmitNormalizedEventFn = (
  events: readonly NormalizedIncomingEvent[],
) => Promise<void>;
