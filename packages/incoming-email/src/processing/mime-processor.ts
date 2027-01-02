import crypto from "node:crypto";
import { simpleParser, type AddressObject } from "mailparser";
import type { AttachmentKind, EmailRecipient } from "@mnevie/ingestion-protocol";

export interface EligibleEmailAttachment {
  kind: AttachmentKind;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ParsedEmailContent {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  subject: string | null;
  occurredAt: string;
  from: { email: string; displayName?: string } | null;
  recipients: EmailRecipient[];
  textBody: string;
  htmlBody: string | null;
  userNote: string | null;
  quotedTextRemoved: boolean;
  isManualForward: boolean;
  attachments: EligibleEmailAttachment[];
  hasCalendarAttachment: boolean;
  headersMap: Map<string, string>;
}

export const MAX_EMAIL_ATTACHMENTS = 50;
export const DEFAULT_MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const ALLOWED_EMAIL_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "text/calendar",
]);

function normalizeMimeType(rawMime: string, fileName?: string): string {
  const base = (rawMime.split(";")[0] ?? "").trim().toLowerCase();
  if (base === "image/heif") return "image/heic";
  if (base === "application/ics") return "text/calendar";
  if (
    (!base || base === "application/octet-stream") &&
    fileName?.toLowerCase().endsWith(".ics")
  ) {
    return "text/calendar";
  }
  if (
    (!base || base === "application/octet-stream") &&
    fileName?.toLowerCase().endsWith(".pdf")
  ) {
    return "application/pdf";
  }
  return base;
}

function classifyEmailAttachmentKind(mimeType: string): AttachmentKind {
  if (mimeType === "text/calendar") return "calendar_invite";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType === "application/pdf") return "document";
  return "other";
}

export function htmlToPlainText(html: string): string {
  let out = html
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");

  const innermostBlockquote =
    /<blockquote\b[^>]*>((?:(?!<blockquote\b)[\s\S])*?)<\/blockquote>/gi;
  while (innermostBlockquote.test(out)) {
    innermostBlockquote.lastIndex = 0;
    out = out.replace(innermostBlockquote, (_, inner: string) => {
      const innerText = htmlToPlainText(inner);
      if (!innerText) return "\n";
      const quoted = innerText
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n");
      return `\n${quoted}\n`;
    });
  }

  out = out
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "");

  out = out
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number.parseInt(num, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });

  return out
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const FORWARD_MARKERS = [
  /^-{5,}\s*Forwarded message\s*-{5,}$/im,
  /^-{3,}\s*Forwarded message\s*-{3,}$/im,
  /^Begin forwarded message:\s*$/im,
  /^-{5,}\s*Original Message\s*-{5,}$/im,
];

export function extractManualForwardUserNote(params: {
  text: string;
  subject?: string | null;
}): {
  userNote: string | null;
  bodyText: string;
  isManualForward: boolean;
} {
  const normalized = params.text.replace(/\r\n/g, "\n");
  const subjectIsForward = Boolean(
    params.subject && /^\s*(?:fwd|fw)\s*:/i.test(params.subject),
  );

  let earliestIdx = -1;
  let markerLength = 0;

  for (const regex of FORWARD_MARKERS) {
    const match = regex.exec(normalized);
    if (match && (earliestIdx === -1 || match.index < earliestIdx)) {
      if (/Original Message/i.test(match[0]) && !subjectIsForward) {
        continue;
      }
      earliestIdx = match.index;
      markerLength = match[0].length;
    }
  }

  if (earliestIdx >= 0) {
    const preamble = normalized.slice(0, earliestIdx).trim();
    const forwardedBody = normalized.slice(earliestIdx + markerLength).trim();
    return {
      userNote: preamble.length > 0 ? preamble.slice(0, 20000) : null,
      bodyText: forwardedBody || normalized.trim(),
      isManualForward: true,
    };
  }

  return {
    userNote: null,
    bodyText: normalized.trim(),
    isManualForward: subjectIsForward,
  };
}

export function stripQuotedReplyHistory(bodyText: string): {
  cleanedText: string;
  quotedTextRemoved: boolean;
} {
  const normalized = bodyText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let cutIndex = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const nextLine = lines[i + 1] ?? "";

    if (
      /^On\s+.+\s+wrote:\s*$/i.test(line.trim()) &&
      (nextLine.trim().startsWith(">") || nextLine.trim() === "")
    ) {
      cutIndex = i;
      break;
    }

    if (/^-{5,}\s*Original Message\s*-{5,}$/i.test(line.trim())) {
      cutIndex = i;
      break;
    }
    if (
      /^From:\s+.+$/i.test(line.trim()) &&
      /^Sent:\s+.+$/i.test(nextLine.trim()) &&
      i > 0
    ) {
      cutIndex = i;
      break;
    }
  }

  let kept = lines.slice(0, cutIndex);

  let trailingQuoteStart = kept.length;
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    const trimmed = (kept[i] ?? "").trim();
    if (trimmed === "" || trimmed.startsWith(">")) {
      if (trimmed.startsWith(">")) {
        trailingQuoteStart = i;
      }
      continue;
    }
    break;
  }
  if (trailingQuoteStart < kept.length) {
    kept = kept.slice(0, trailingQuoteStart);
  }

  const candidate = kept.join("\n").trim();
  const originalTrimmed = normalized.trim();
  const quotedTextRemoved =
    candidate.length < originalTrimmed.length &&
    (cutIndex < lines.length || trailingQuoteStart < lines.length);

  if (!candidate && originalTrimmed.length > 0) {
    return { cleanedText: originalTrimmed, quotedTextRemoved: false };
  }

  return {
    cleanedText: candidate,
    quotedTextRemoved,
  };
}

function normalizeMessageIdToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const angleMatch = /<([^<>\s]+)>/.exec(trimmed);
  const val = angleMatch ? `<${angleMatch[1]}>` : trimmed;
  return val.slice(0, 512);
}

export function normalizeReferencesList(
  references: string | string[] | undefined,
): string[] {
  if (!references) return [];
  const rawList = Array.isArray(references) ? references : [references];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of rawList) {
    for (const token of item.split(/\s+/)) {
      const normalized = normalizeMessageIdToken(token);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
        if (out.length >= 200) return out;
      }
    }
  }
  return out;
}

export function computeThreadExternalId(params: {
  references: readonly string[];
  inReplyTo: string | null;
  messageId: string | null;
  fallbackId: string;
}): string {
  const rootId =
    params.references[0] ??
    params.inReplyTo ??
    params.messageId ??
    params.fallbackId;
  const digest = crypto
    .createHash("sha256")
    .update(rootId.trim().toLowerCase())
    .digest("hex")
    .slice(0, 32);
  return `thread:${digest}`;
}

export function cleanThreadTitle(subject: string | null): string | undefined {
  if (!subject) return undefined;
  const stripped = subject
    .replace(/^(?:\s*(?:re|fwd|fw)\s*:\s*)+/i, "")
    .trim();
  const value = stripped || subject.trim();
  return value ? value.slice(0, 512) : undefined;
}

function extractAddressEntries(
  addrObj: AddressObject | AddressObject[] | undefined,
): Array<{ email: string; displayName?: string }> {
  if (!addrObj) return [];
  const list = Array.isArray(addrObj) ? addrObj : [addrObj];
  const out: Array<{ email: string; displayName?: string }> = [];
  for (const item of list) {
    for (const val of item.value ?? []) {
      const email = val.address?.trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const displayName = val.name?.trim();
      out.push({
        email,
        ...(displayName ? { displayName: displayName.slice(0, 256) } : {}),
      });
    }
  }
  return out;
}

export function isLikelyAutomatedSender(email: string): boolean {
  const local = email.split("@")[0]?.toLowerCase() ?? "";
  return /^(?:no-?reply|donotreply|do-not-reply|mailer-daemon|notifications?|bounce|automated)/.test(
    local,
  );
}

export async function parseEmailMime(
  rawMime: Buffer,
  options: {
    selfEmails?: readonly string[];
    maxAttachmentBytes?: number;
    fallbackOccurredAt?: string;
    includeAttachments?: boolean;
  } = {},
): Promise<ParsedEmailContent> {
  const parsed = await simpleParser(rawMime);
  const selfSet = new Set(
    (options.selfEmails ?? []).map((e) => e.trim().toLowerCase()),
  );
  const maxAttachmentBytes =
    options.maxAttachmentBytes ?? DEFAULT_MAX_EMAIL_ATTACHMENT_BYTES;
  const includeAttachments = options.includeAttachments ?? true;

  const headersMap = new Map<string, string>();
  for (const h of parsed.headerLines ?? []) {
    const lowerKey = h.key.trim().toLowerCase();
    if (!lowerKey) continue;
    const colonIdx = h.line.indexOf(":");
    const rawVal = colonIdx >= 0 ? h.line.slice(colonIdx + 1).trim() : h.line.trim();
    if (!headersMap.has(lowerKey)) {
      headersMap.set(lowerKey, rawVal);
    } else {
      headersMap.set(lowerKey, `${headersMap.get(lowerKey)}, ${rawVal}`);
    }
  }

  const messageId = normalizeMessageIdToken(parsed.messageId ?? "");
  const inReplyTo = normalizeMessageIdToken(parsed.inReplyTo ?? "");
  const references = normalizeReferencesList(parsed.references);
  const subject = parsed.subject?.trim() ? parsed.subject.trim() : null;
  const occurredAt =
    parsed.date instanceof Date && Number.isFinite(parsed.date.getTime())
      ? parsed.date.toISOString()
      : (options.fallbackOccurredAt ?? new Date().toISOString());

  const fromEntries = extractAddressEntries(parsed.from);
  const from = fromEntries[0] ?? null;

  const recipients: EmailRecipient[] = [];
  const mapRecipients = (
    addrObj: AddressObject | AddressObject[] | undefined,
    role: "to" | "cc" | "bcc",
  ) => {
    for (const entry of extractAddressEntries(addrObj)) {
      if (recipients.length >= 500) break;
      recipients.push({
        role,
        ...(entry.displayName ? { displayName: entry.displayName } : {}),
        ...(selfSet.has(entry.email) ? { isSelf: true } : {}),
        identifiers: [{ type: "email", value: entry.email }],
      });
    }
  };
  mapRecipients(parsed.to, "to");
  mapRecipients(parsed.cc, "cc");
  mapRecipients(parsed.bcc, "bcc");

  const htmlBody =
    typeof parsed.html === "string" && parsed.html.trim() ? parsed.html : null;
  const rawText =
    typeof parsed.text === "string" && parsed.text.trim()
      ? parsed.text
      : htmlBody
        ? htmlToPlainText(htmlBody)
        : "";

  const forwardSplit = extractManualForwardUserNote({
    text: rawText,
    subject,
  });

  const stripResult = stripQuotedReplyHistory(forwardSplit.bodyText);

  const attachments: EligibleEmailAttachment[] = [];
  let hasCalendarAttachment = false;

  for (const att of parsed.attachments ?? []) {
    const fileName =
      att.filename?.trim() ||
      (att.contentType?.toLowerCase().includes("calendar") ? "invite.ics" : "attachment");
    const mimeType = normalizeMimeType(att.contentType ?? "", fileName);
    if (mimeType === "text/calendar") {
      hasCalendarAttachment = true;
    }
    if (!includeAttachments) {
      continue;
    }
    if (attachments.length >= MAX_EMAIL_ATTACHMENTS) {
      continue;
    }
    if (!ALLOWED_EMAIL_MIME_TYPES.has(mimeType)) {
      continue;
    }
    const bytes = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(att.content);
    if (bytes.byteLength <= 0 || bytes.byteLength > maxAttachmentBytes) {
      continue;
    }
    attachments.push({
      kind: classifyEmailAttachmentKind(mimeType),
      fileName: fileName.slice(0, 256),
      mimeType,
      bytes,
    });
  }

  return {
    messageId,
    inReplyTo,
    references,
    subject,
    occurredAt,
    from,
    recipients,
    textBody: stripResult.cleanedText,
    htmlBody,
    userNote: forwardSplit.userNote,
    quotedTextRemoved: stripResult.quotedTextRemoved,
    isManualForward: forwardSplit.isManualForward,
    attachments,
    hasCalendarAttachment,
    headersMap,
  };
}
