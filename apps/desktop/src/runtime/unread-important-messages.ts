import type { StoredEvidenceRecord } from "@mnevie/brain-ports";

export type UnreadImportantChannel =
  | "whatsapp"
  | "imessage"
  | "sms"
  | "google_messages"
  | "email"
  | "other";

export interface UnreadImportantMessageItem {
  evidenceId: string;
  conversationExternalId: string;
  conversationTitle: string | null;
  senderLabel: string | null;
  channel: UnreadImportantChannel;
  occurredAt: string;
  preview: string;
  unreadCount: number;
  importanceScore: number;
  reasons: string[];
  trustLevel: "untrusted_external_evidence";
}

export interface DetectUnreadImportantMessagesInput {
  evidence: readonly StoredEvidenceRecord[];
  knownPersonNames?: readonly string[];
  now?: Date;
  windowHours?: number;
  limit?: number;
}

export interface DetectUnreadImportantMessagesResult {
  messages: UnreadImportantMessageItem[];
  scannedCount: number;
  generatedAt: string;
}

interface ParsedMessageEvidence {
  evidenceId: string;
  conversationExternalId: string;
  conversationTitle: string | null;
  conversationType: string;
  channel: UnreadImportantChannel;
  occurredAt: string;
  occurredMs: number;
  direction: "inbound" | "outbound" | "unknown";
  senderLabel: string | null;
  text: string;
  isExplicitlyRead: boolean;
}

const OTP_OR_CODE_REGEX =
  /\b(?:verification code|one[- ]time (?:password|passcode|code)|passcode|security code|2fa|otp|login code)\b/i;
const SIX_DIGIT_CODE_REGEX = /\b\d{4,8}\b/;
const AUTOMATED_OR_MARKETING_REGEX =
  /\b(?:unsubscribe|no-?reply|do not reply|automated message|auto-?generated|opt out|reply stop)\b/i;
const TRIVIAL_ACK_REGEX =
  /^(?:ok|okay|k|kk|yes|yep|yeah|no|nope|nah|thanks|thank you|thx|ty|cool|great|nice|got it|sounds good|lol|haha|hehe|👍|❤️|🙏|👌|😂)[.!]*$/i;

const QUESTION_PHRASE_REGEX =
  /(?:\?|\b(?:can you|could you|would you|are you|will you|did you|do you|have you|let me know|please confirm|rsvp|what time|when can|where are)\b)/i;
const URGENCY_REGEX =
  /\b(?:urgent|asap|right away|immediately|today|tonight|tomorrow|deadline|emergency|cancel(?:led)?|reschedule|running late|waiting for|call me|need you)\b/i;
const ACTION_LOGISTICS_REGEX =
  /\b(?:confirm|approve|sign|pay|payment|invoice|flight|boarding|appointment|pick ?up|drop ?off|school|doctor|prescription|tuition|meeting|schedule)\b/i;

function normalizeChannel(connectorId: string, channelId: string, transport?: string): UnreadImportantChannel {
  const combined = `${connectorId} ${channelId} ${transport ?? ""}`.toLowerCase();
  if (combined.includes("whatsapp")) return "whatsapp";
  if (combined.includes("imessage")) return "imessage";
  if (combined.includes("google_messages") || combined.includes("gmessages")) return "google_messages";
  if (combined.includes("email") || combined.includes("gmail") || combined.includes("imap")) return "email";
  if (combined.includes("sms") || combined.includes("apple_messages") || combined.includes("texting")) return "sms";
  return "other";
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function parseEvidenceRecord(ev: StoredEvidenceRecord): ParsedMessageEvidence | null {
  if (ev.deletedAt) return null;
  const occurredMs = Date.parse(ev.occurredAt);
  if (!Number.isFinite(occurredMs)) return null;

  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(ev.payloadJson) as unknown;
    parsed = asRecord(raw) ?? {};
  } catch {
    return null;
  }

  const messageObj = asRecord(parsed.message);
  const senderObj = asRecord(parsed.sender);
  const conversationObj = asRecord(parsed.conversation);
  const metadataObj = asRecord(parsed.metadata);

  const rawKind = nonEmptyString(parsed.kind) ?? ev.eventKind;
  if (rawKind && !rawKind.includes("message") && !messageObj && !nonEmptyString(parsed.text) && !nonEmptyString(parsed.body)) {
    return null;
  }

  const text =
    nonEmptyString(messageObj?.text) ??
    nonEmptyString(parsed.text) ??
    nonEmptyString(parsed.body) ??
    nonEmptyString(messageObj?.subject) ??
    nonEmptyString(parsed.subject) ??
    "";

  const rawDirection = nonEmptyString(parsed.direction);
  const isSelf = senderObj?.isSelf === true || parsed.isFromMe === true || parsed.isSelf === true;
  const direction: ParsedMessageEvidence["direction"] =
    rawDirection === "outbound" || isSelf
      ? "outbound"
      : rawDirection === "inbound"
        ? "inbound"
        : "unknown";

  const senderLabel =
    nonEmptyString(senderObj?.displayName) ??
    nonEmptyString(senderObj?.handle) ??
    nonEmptyString(senderObj?.externalId) ??
    nonEmptyString(parsed.senderLabel) ??
    (typeof parsed.sender === "string" ? nonEmptyString(parsed.sender) : null) ??
    null;

  const conversationTitle =
    nonEmptyString(conversationObj?.title) ??
    nonEmptyString(parsed.conversationTitle) ??
    senderLabel;

  const transport = nonEmptyString(messageObj?.transport) ?? undefined;
  const isExplicitlyRead =
    metadataObj?.isRead === true ||
    parsed.isRead === true ||
    (typeof parsed.dateReadCocoa === "number" && parsed.dateReadCocoa > 0);

  return {
    evidenceId: ev.evidenceId,
    conversationExternalId: ev.conversationExternalId,
    conversationTitle,
    conversationType: nonEmptyString(conversationObj?.type) ?? ev.conversationType,
    channel: normalizeChannel(ev.connectorId, ev.channelId, transport),
    occurredAt: ev.occurredAt,
    occurredMs,
    direction,
    senderLabel,
    text,
    isExplicitlyRead,
  };
}

function isNoiseMessage(msg: ParsedMessageEvidence): boolean {
  const trimmed = msg.text.trim();
  if (!trimmed) return true;
  if (TRIVIAL_ACK_REGEX.test(trimmed)) return true;
  if (trimmed.length < 6 && !trimmed.includes("?")) return true;
  if (OTP_OR_CODE_REGEX.test(trimmed) && SIX_DIGIT_CODE_REGEX.test(trimmed)) return true;
  if (AUTOMATED_OR_MARKETING_REGEX.test(trimmed)) return true;
  if (msg.senderLabel && /\b(?:noreply|no-reply|donotreply)\b/i.test(msg.senderLabel)) return true;
  return false;
}

function scoreMessage(
  msg: ParsedMessageEvidence,
  knownPersonNamesLower: readonly string[],
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  if (msg.conversationType === "direct") {
    score += 25;
    reasons.push("Direct message");
  }
  if (QUESTION_PHRASE_REGEX.test(msg.text)) {
    score += 30;
    reasons.push("Asks a question");
  }
  if (URGENCY_REGEX.test(msg.text)) {
    score += 30;
    reasons.push("Time-sensitive");
  }
  if (ACTION_LOGISTICS_REGEX.test(msg.text)) {
    score += 20;
    reasons.push("Action needed");
  }

  const senderLower = msg.senderLabel?.toLowerCase() ?? "";
  if (
    senderLower &&
    knownPersonNamesLower.some(
      (name) => name.length >= 3 && (senderLower.includes(name) || name.includes(senderLower)),
    )
  ) {
    score += 15;
    reasons.push("Known contact");
  }

  return { score, reasons };
}

/**
 * Deterministically identifies seemingly important unread/unanswered external
 * messages from local Desktop Vault evidence without any LLM calls or cloud storage.
 */
export function detectUnreadImportantMessages(
  input: DetectUnreadImportantMessagesInput,
): DetectUnreadImportantMessagesResult {
  const now = input.now ?? new Date();
  const windowHours = Math.max(1, Math.min(input.windowHours ?? 72, 168));
  const limit = Math.max(1, Math.min(input.limit ?? 8, 20));
  const minMs = now.getTime() - windowHours * 60 * 60_000;
  const knownNamesLower = (input.knownPersonNames ?? [])
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 3);

  const byConversation = new Map<string, ParsedMessageEvidence[]>();
  let scannedCount = 0;

  for (const rawEv of input.evidence) {
    const parsed = parseEvidenceRecord(rawEv);
    if (!parsed || parsed.occurredMs < minMs) continue;
    scannedCount += 1;
    const list = byConversation.get(parsed.conversationExternalId) ?? [];
    list.push(parsed);
    byConversation.set(parsed.conversationExternalId, list);
  }

  const candidates: UnreadImportantMessageItem[] = [];

  for (const [conversationExternalId, msgs] of byConversation.entries()) {
    msgs.sort((a, b) => a.occurredMs - b.occurredMs);
    let latestOutboundMs = -Infinity;
    for (const m of msgs) {
      if (m.direction === "outbound" && m.occurredMs > latestOutboundMs) {
        latestOutboundMs = m.occurredMs;
      }
    }

    const unreadInbound = msgs.filter(
      (m) =>
        m.direction === "inbound" &&
        !m.isExplicitlyRead &&
        m.occurredMs > latestOutboundMs &&
        !isNoiseMessage(m),
    );
    if (unreadInbound.length === 0) continue;

    let bestMsg = unreadInbound[unreadInbound.length - 1]!;
    let bestScore = -1;
    let bestReasons: string[] = [];

    for (const m of unreadInbound) {
      const { score, reasons } = scoreMessage(m, knownNamesLower);
      if (score > bestScore || (score === bestScore && m.occurredMs > bestMsg.occurredMs)) {
        bestScore = score;
        bestReasons = reasons;
        bestMsg = m;
      }
    }

    const hasSignal = bestReasons.some((r) => r !== "Direct message" && r !== "Known contact");
    const passesThreshold =
      bestScore >= 40 || (bestMsg.conversationType === "direct" && hasSignal && bestScore >= 30);
    if (!passesThreshold) continue;

    const latestUnread = unreadInbound[unreadInbound.length - 1]!;
    const preview = bestMsg.text.replace(/\s+/g, " ").trim().slice(0, 220);

    candidates.push({
      evidenceId: latestUnread.evidenceId,
      conversationExternalId,
      conversationTitle: latestUnread.conversationTitle,
      senderLabel: latestUnread.senderLabel,
      channel: latestUnread.channel,
      occurredAt: latestUnread.occurredAt,
      preview,
      unreadCount: unreadInbound.length,
      importanceScore: bestScore,
      reasons: bestReasons,
      trustLevel: "untrusted_external_evidence",
    });
  }

  candidates.sort((a, b) => {
    if (b.importanceScore !== a.importanceScore) {
      return b.importanceScore - a.importanceScore;
    }
    return Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
  });

  return {
    messages: candidates.slice(0, limit),
    scannedCount,
    generatedAt: now.toISOString(),
  };
}
