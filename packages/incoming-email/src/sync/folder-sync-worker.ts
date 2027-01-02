import { buildLocalEmailNormalizedEvent } from "../processing/event-mapper.js";
import { parseEmailMime } from "../processing/mime-processor.js";
import { evaluateEmailPrefilter } from "../processing/prefilter.js";
import type { EmailAccountConfig, EmailFolderInfo } from "../types.js";
import type {
  ImapAuthParams,
  ImapClientAdapter,
  ImapSession,
} from "./imap-client-adapter.js";
import type {
  EmitNormalizedEventFn,
  EmailSyncStateStore,
} from "./state-store.js";

const EXCLUDED_SPECIAL_USE = new Set([
  "\\Junk",
  "\\Trash",
  "\\Sent",
  "\\Drafts",
]);

const EXCLUDED_FOLDER_NAMES = new Set([
  "spam",
  "junk",
  "junk e-mail",
  "trash",
  "deleted",
  "deleted items",
  "sent",
  "sent items",
  "sent mail",
  "drafts",
  "[gmail]/spam",
  "[gmail]/trash",
  "[gmail]/sent mail",
  "[gmail]/drafts",
]);

export function isFolderSyncEligible(folder: EmailFolderInfo): boolean {
  if (folder.specialUse && EXCLUDED_SPECIAL_USE.has(folder.specialUse)) {
    return false;
  }
  const lowerPath = folder.path.trim().toLowerCase();
  const lowerName = folder.name.trim().toLowerCase();
  if (EXCLUDED_FOLDER_NAMES.has(lowerPath) || EXCLUDED_FOLDER_NAMES.has(lowerName)) {
    return false;
  }
  return true;
}

export function resolveFoldersToSync(
  account: EmailAccountConfig,
  discoveredFolders: readonly EmailFolderInfo[],
): string[] {
  if (account.syncMode === "inbox_filtered") {
    const inbox = discoveredFolders.find(
      (f) =>
        f.specialUse === "\\Inbox" ||
        f.path.trim().toLowerCase() === "inbox",
    );
    return [inbox?.path ?? "INBOX"];
  }

  const eligiblePaths = new Set(
    discoveredFolders.filter(isFolderSyncEligible).map((f) => f.path),
  );
  const selected = account.selectedFolders.filter((p) =>
    eligiblePaths.size > 0 ? eligiblePaths.has(p) : true,
  );
  return selected;
}

function backfillStartDate(
  window: EmailAccountConfig["backfillWindow"],
  nowMs: number,
): Date | undefined {
  if (window === "24h") {
    return new Date(nowMs - 24 * 3600_000);
  }
  if (window === "7d") {
    return new Date(nowMs - 7 * 24 * 3600_000);
  }
  return undefined;
}

export interface FolderSyncResult {
  processedCount: number;
  deferredCount: number;
  skippedCount: number;
  errorCount: number;
}

export async function syncEmailAccountOnce(params: {
  account: EmailAccountConfig;
  auth: ImapAuthParams;
  adapter: ImapClientAdapter;
  stateStore: EmailSyncStateStore;
  emitEvents: EmitNormalizedEventFn;
  now?: () => number;
  onItemError?: (err: unknown) => void;
}): Promise<FolderSyncResult> {
  const now = params.now ?? (() => Date.now());
  const result: FolderSyncResult = {
    processedCount: 0,
    deferredCount: 0,
    skippedCount: 0,
    errorCount: 0,
  };

  let session: ImapSession | null = null;
  try {
    session = await params.adapter.connect({
      host: params.account.imapHost,
      port: params.account.imapPort,
      secure: params.account.secure,
      auth: params.auth,
    });

    const folders = await session.listFolders();
    params.stateStore.setFolders(params.account.accountId, folders);

    // 1. Drain any previously deferred D23 spool items chronologically first
    await drainDeferredSpoolForAccount({
      account: params.account,
      session,
      stateStore: params.stateStore,
      emitEvents: params.emitEvents,
      now,
      result,
    });

    const targetFolders = resolveFoldersToSync(params.account, folders);

    for (const folderPath of targetFolders) {
      const openInfo = await session.openFolder(folderPath);
      const prevCursor = params.stateStore.getCursor(
        params.account.accountId,
        folderPath,
      );

      let uids: number[];
      if (!prevCursor || prevCursor.uidValidity !== openInfo.uidValidity) {
        if (params.account.backfillWindow === "live_only" && !prevCursor) {
          // Initialize cursor at current tip without fetching historical messages
          const tipUid = Math.max(0, openInfo.uidNext - 1);
          params.stateStore.setCursor(params.account.accountId, folderPath, {
            uidValidity: openInfo.uidValidity,
            lastUid: tipUid,
            updatedAtIso: new Date(now()).toISOString(),
          });
          continue;
        }
        const sinceDate = backfillStartDate(params.account.backfillWindow, now());
        uids = await session.searchUids({ sinceDate });
      } else {
        uids = await session.searchUids({ minUid: prevCursor.lastUid + 1 });
      }

      uids.sort((a, b) => a - b);
      if (uids.length === 0) {
        if (!prevCursor) {
          params.stateStore.setCursor(params.account.accountId, folderPath, {
            uidValidity: openInfo.uidValidity,
            lastUid: Math.max(0, openInfo.uidNext - 1),
            updatedAtIso: new Date(now()).toISOString(),
          });
        }
        continue;
      }

      const fetched = await session.fetchRawMessages(uids);
      fetched.sort((a, b) => a.uid - b.uid);

      let highestProcessedUid = prevCursor?.uidValidity === openInfo.uidValidity
        ? prevCursor.lastUid
        : 0;

      for (const msg of fetched) {
        try {
          const parsed = await parseEmailMime(msg.rawSource, {
            selfEmails: [params.account.email],
            fallbackOccurredAt: msg.internalDateIso ?? new Date(now()).toISOString(),
            includeAttachments: params.account.attachmentsEnabled,
          });

          const dedupKey = parsed.messageId
            ? `${params.account.accountId}:mid:${parsed.messageId}`
            : `${params.account.accountId}:uid:${folderPath}:${openInfo.uidValidity}:${msg.uid}`;

          if (params.stateStore.hasSeenMessageKey(dedupKey)) {
            highestProcessedUid = Math.max(highestProcessedUid, msg.uid);
            continue;
          }

          const senderEmail = parsed.from?.email ?? params.account.email;
          const prefilter = evaluateEmailPrefilter({
            headers: parsed.headersMap,
            fromEmail: senderEmail,
            subject: parsed.subject,
            text: parsed.textBody,
            excludedSenders: params.account.excludedSenders,
            hasCalendarAttachment: parsed.hasCalendarAttachment,
            dropSecurityMail: params.account.dropSecurityMail,
            dropNewsletters: params.account.dropNewsletters,
          });

          const utcDay = parsed.occurredAt.slice(0, 10);

          if (prefilter.decision === "skip") {
            const statField =
              prefilter.disposition === "skipped_security"
                ? "skippedSecurityCount"
                : prefilter.disposition === "skipped_newsletter"
                  ? "skippedNewsletterCount"
                  : "skippedExcludedCount";
            params.stateStore.incrementDailyStat(
              params.account.accountId,
              utcDay,
              statField,
            );
            params.stateStore.markSeenMessageKey(dedupKey);
            result.skippedCount += 1;
            highestProcessedUid = Math.max(highestProcessedUid, msg.uid);
            continue;
          }

          const dayStats = params.stateStore.getDailyStats(
            params.account.accountId,
            utcDay,
          );
          if (dayStats.processedCount >= params.account.dailyCap) {
            params.stateStore.enqueueDeferred({
              spoolId: `${params.account.accountId}:${folderPath}:${openInfo.uidValidity}:${msg.uid}`,
              accountId: params.account.accountId,
              folderPath,
              uidValidity: openInfo.uidValidity,
              uid: msg.uid,
              occurredAt: parsed.occurredAt,
              occurredUtcDay: utcDay,
              listUnsubscribe: prefilter.listUnsubscribe,
              enqueuedAtIso: new Date(now()).toISOString(),
            });
            params.stateStore.incrementDailyStat(
              params.account.accountId,
              utcDay,
              "deferredCapCount",
            );
            params.stateStore.markSeenMessageKey(dedupKey);
            result.deferredCount += 1;
            highestProcessedUid = Math.max(highestProcessedUid, msg.uid);
            continue;
          }

          const event = buildLocalEmailNormalizedEvent({
            accountId: params.account.accountId,
            folderPath,
            uidValidity: openInfo.uidValidity,
            uid: msg.uid,
            parsed,
            listUnsubscribe: prefilter.listUnsubscribe,
            selfEmails: [params.account.email],
            nowMs: now(),
          });

          await params.emitEvents([event]);
          params.stateStore.incrementDailyStat(
            params.account.accountId,
            utcDay,
            "processedCount",
          );
          params.stateStore.markSeenMessageKey(dedupKey);
          result.processedCount += 1;
          highestProcessedUid = Math.max(highestProcessedUid, msg.uid);
        } catch (itemErr) {
          // Rule 10: Isolate per-message parse/processing errors without halting folder sync
          result.errorCount += 1;
          params.onItemError?.(itemErr);
          highestProcessedUid = Math.max(highestProcessedUid, msg.uid);
        }
      }

      params.stateStore.setCursor(params.account.accountId, folderPath, {
        uidValidity: openInfo.uidValidity,
        lastUid: highestProcessedUid,
        updatedAtIso: new Date(now()).toISOString(),
      });
    }

    return result;
  } finally {
    if (session) {
      await session.close().catch(() => {});
    }
  }
}

async function drainDeferredSpoolForAccount(params: {
  account: EmailAccountConfig;
  session: ImapSession;
  stateStore: EmailSyncStateStore;
  emitEvents: EmitNormalizedEventFn;
  now: () => number;
  result: FolderSyncResult;
}): Promise<void> {
  const deferred = params.stateStore.listDeferredForAccount(
    params.account.accountId,
  );
  if (deferred.length === 0) return;

  const byFolder = new Map<string, typeof deferred>();
  for (const item of deferred) {
    const list = byFolder.get(item.folderPath) ?? [];
    list.push(item);
    byFolder.set(item.folderPath, list);
  }

  for (const [folderPath, items] of byFolder.entries()) {
    const openInfo = await params.session.openFolder(folderPath);
    for (const item of items) {
      if (openInfo.uidValidity !== item.uidValidity) {
        // UIDs are invalid across UIDVALIDITY resets; drop stale spool entry so normal sync re-evaluates
        params.stateStore.removeDeferred(item.spoolId);
        continue;
      }
      const dayStats = params.stateStore.getDailyStats(
        params.account.accountId,
        item.occurredUtcDay,
      );
      if (dayStats.processedCount >= params.account.dailyCap) {
        continue;
      }
      try {
        const fetched = await params.session.fetchRawMessages([item.uid]);
        const msg = fetched.find((m) => m.uid === item.uid);
        if (!msg) {
          params.stateStore.removeDeferred(item.spoolId);
          continue;
        }
        const parsed = await parseEmailMime(msg.rawSource, {
          selfEmails: [params.account.email],
          fallbackOccurredAt: item.occurredAt,
          includeAttachments: params.account.attachmentsEnabled,
        });
        const event = buildLocalEmailNormalizedEvent({
          accountId: params.account.accountId,
          folderPath: item.folderPath,
          uidValidity: item.uidValidity,
          uid: item.uid,
          parsed,
          listUnsubscribe: item.listUnsubscribe,
          selfEmails: [params.account.email],
          nowMs: params.now(),
        });
        await params.emitEvents([event]);
        params.stateStore.incrementDailyStat(
          params.account.accountId,
          item.occurredUtcDay,
          "processedCount",
        );
        params.stateStore.removeDeferred(item.spoolId);
        params.result.processedCount += 1;
      } catch {
        params.stateStore.removeDeferred(item.spoolId);
        params.result.errorCount += 1;
      }
    }
  }
}
