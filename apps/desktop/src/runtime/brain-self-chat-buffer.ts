import {
  DeterministicBoundaryDetector,
  type BoundaryDecision,
  type BoundaryDetector,
  type BoundaryEvaluationContext,
} from "@mnevie/brain-intake";
import type { BrainStoragePort } from "@mnevie/brain-ports";
import type { IngestEvent } from "@mnevie/ingestion-protocol";

export const DEFAULT_SELF_CHAT_IDLE_GAP_MS = 15_000;
export const DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS = 60_000;

function normalizeIdentifier(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Expands a single raw identifier (provider ID, phone E.164, or prefixed provider ID)
 * into normalized equivalent forms so cross-format comparisons (e.g. phone JID
 * vs `+15555550101` vs `whatsapp_jid:...`, or LID address vs `whatsapp_lid:...`)
 * match reliably without hardcoding transport-specific JID domains in desktop runtime.
 */
function expandIdentifierAliases(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const norm = normalizeIdentifier(raw);
  if (!norm) return [];

  const aliases = new Set<string>([norm]);

  if (norm.startsWith("whatsapp_jid:")) {
    const inner = norm.slice("whatsapp_jid:".length);
    if (inner) {
      for (const derived of expandIdentifierAliases(inner)) {
        aliases.add(derived);
      }
    }
  } else if (norm.startsWith("whatsapp_lid:")) {
    const lidUser = norm.slice("whatsapp_lid:".length).replace(/:\d+$/, "");
    if (lidUser) {
      aliases.add(`lid_user:${lidUser}`);
    }
  }

  const atIndex = norm.indexOf("@");
  if (atIndex > 0) {
    const rawUser = norm.slice(0, atIndex).replace(/:\d+$/, "");
    const domain = norm.slice(atIndex + 1);
    if (rawUser) {
      aliases.add(`${rawUser}@${domain}`);
      if (domain === "lid") {
        aliases.add(`lid_user:${rawUser}`);
        aliases.add(`whatsapp_lid:${rawUser}`);
      } else if (/^\d+$/.test(rawUser)) {
        aliases.add(`+${rawUser}`);
        aliases.add(`phone_digits:${rawUser}`);
      }
    }
  } else if (/^\+\d+$/.test(norm)) {
    const digits = norm.slice(1);
    aliases.add(`phone_digits:${digits}`);
  }

  return Array.from(aliases);
}

/**
 * Extracts normalized own-identity aliases from an `account.profile` ingest event.
 */
export function extractOwnIdentifiersFromAccountProfile(event: IngestEvent): string[] {
  if (event.kind !== "account.profile") {
    return [];
  }
  const aliases = new Set<string>();
  for (const candidate of expandIdentifierAliases(event.account.externalId)) {
    aliases.add(candidate);
  }
  for (const identifier of event.account.identifiers ?? []) {
    for (const candidate of expandIdentifierAliases(identifier.value)) {
      aliases.add(candidate);
    }
  }
  return Array.from(aliases);
}

/**
 * Returns `true` only when `event` is a `message.created` in a `direct` conversation
 * sent by self (`sender.isSelf === true`) to a conversation whose `externalId` matches
 * the user's own identity (direct match, sender identifier aliases, or `account.profile`
 * `ownIdentifiers`).
 */
export function isSelfChatMessageEvent(
  event: IngestEvent,
  ownIdentifiers?: ReadonlySet<string>,
): boolean {
  if (event.kind !== "message.created") {
    return false;
  }
  if (event.conversation.type !== "direct") {
    return false;
  }
  if (event.sender.isSelf !== true) {
    return false;
  }

  const conversationAliases = expandIdentifierAliases(event.conversation.externalId);
  if (conversationAliases.length === 0) {
    return false;
  }

  const selfAliases = new Set<string>(expandIdentifierAliases(event.sender.externalId));
  for (const identifier of event.sender.identifiers ?? []) {
    for (const alias of expandIdentifierAliases(identifier.value)) {
      selfAliases.add(alias);
    }
  }
  if (ownIdentifiers) {
    for (const ownId of ownIdentifiers) {
      for (const alias of expandIdentifierAliases(ownId)) {
        selfAliases.add(alias);
      }
    }
  }

  return conversationAliases.some((alias) => selfAliases.has(alias));
}

export interface SelfChatAwareBoundaryDetectorOptions {
  storage: BrainStoragePort;
  baseDetector?: BoundaryDetector;
  isKnownSelfChat: (
    sourceAccountId: string,
    channelId: string,
    conversationExternalId: string,
  ) => boolean | undefined;
  markSelfChat: (
    sourceAccountId: string,
    channelId: string,
    conversationExternalId: string,
    isSelf: boolean,
  ) => void;
  getOwnIdentifiers?: (sourceAccountId: string, channelId: string) => ReadonlySet<string> | undefined;
  selfChatIdleGapMs?: number;
  selfChatCloseAfterSettleMs?: number;
}

/**
 * Boundary detector wrapper that fast-tracks self-chat ("Message Yourself") direct
 * conversations to a short idle gap (default 15s) while preserving standard `direct_chat`,
 * `group_chat`, and `email_thread` limits for all other conversations.
 */
export class SelfChatAwareBoundaryDetector implements BoundaryDetector {
  private readonly storage: BrainStoragePort;
  private readonly baseDetector: BoundaryDetector;
  private readonly isKnownSelfChat: SelfChatAwareBoundaryDetectorOptions["isKnownSelfChat"];
  private readonly markSelfChat: SelfChatAwareBoundaryDetectorOptions["markSelfChat"];
  private readonly getOwnIdentifiers?: SelfChatAwareBoundaryDetectorOptions["getOwnIdentifiers"];
  private readonly selfChatIdleGapMs: number;
  private readonly selfChatCloseAfterSettleMs: number;

  constructor(options: SelfChatAwareBoundaryDetectorOptions) {
    this.storage = options.storage;
    this.baseDetector = options.baseDetector ?? new DeterministicBoundaryDetector();
    this.isKnownSelfChat = options.isKnownSelfChat;
    this.markSelfChat = options.markSelfChat;
    this.getOwnIdentifiers = options.getOwnIdentifiers;
    this.selfChatIdleGapMs = options.selfChatIdleGapMs ?? DEFAULT_SELF_CHAT_IDLE_GAP_MS;
    this.selfChatCloseAfterSettleMs =
      options.selfChatCloseAfterSettleMs ?? DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS;
  }

  async evaluate(ctx: BoundaryEvaluationContext): Promise<BoundaryDecision> {
    const { buffer, incomingEvent } = ctx;
    if (buffer.conversationType !== "direct") {
      return this.baseDetector.evaluate(ctx);
    }

    const ownIds = this.getOwnIdentifiers?.(buffer.sourceAccountId, buffer.channelId);

    if (incomingEvent?.kind === "message.created") {
      if (incomingEvent.sender.isSelf !== true) {
        this.markSelfChat(
          buffer.sourceAccountId,
          buffer.channelId,
          buffer.conversationExternalId,
          false,
        );
        return this.baseDetector.evaluate(ctx);
      }
      if (isSelfChatMessageEvent(incomingEvent, ownIds)) {
        this.markSelfChat(
          buffer.sourceAccountId,
          buffer.channelId,
          buffer.conversationExternalId,
          true,
        );
      }
    }

    let isSelfChat = this.isKnownSelfChat(
      buffer.sourceAccountId,
      buffer.channelId,
      buffer.conversationExternalId,
    );

    if (isSelfChat === undefined && buffer.evidenceIds.length > 0) {
      let detected = false;
      for (const evId of buffer.evidenceIds) {
        const ev = await this.storage.getEvidence(evId);
        if (!ev) continue;
        try {
          const parsed = JSON.parse(ev.payloadJson) as IngestEvent;
          if (parsed.kind === "message.created") {
            if (parsed.sender.isSelf !== true) {
              detected = false;
              break;
            }
            if (isSelfChatMessageEvent(parsed, ownIds)) {
              detected = true;
            }
          }
        } catch {
          // ignore malformed payloadJson
        }
      }
      isSelfChat = detected;
      this.markSelfChat(
        buffer.sourceAccountId,
        buffer.channelId,
        buffer.conversationExternalId,
        detected,
      );
    }

    if (isSelfChat === true) {
      return this.baseDetector.evaluate({
        ...ctx,
        limits: {
          ...ctx.limits,
          idleGapMs: Math.min(ctx.limits.idleGapMs, this.selfChatIdleGapMs),
          closeAfterSettleMs: Math.min(
            ctx.limits.closeAfterSettleMs,
            this.selfChatCloseAfterSettleMs,
          ),
        },
      });
    }

    return this.baseDetector.evaluate(ctx);
  }
}
