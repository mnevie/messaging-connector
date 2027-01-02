import crypto from "node:crypto";
import type { LocalAttachmentHandle, NormalizedIncomingEvent } from "@mnevie/connector-core";
import { IngestEventSchema, type MessageAttachment } from "@mnevie/ingestion-protocol";
import {
  MAX_EMAIL_ATTACHMENTS,
  cleanThreadTitle,
  computeThreadExternalId,
  isLikelyAutomatedSender,
  type ParsedEmailContent,
} from "./mime-processor.js";

export const LATE_ARRIVAL_BACKFILL_THRESHOLD_SEC = 21600; // 6 hours (D12 / T08)

function extractIcsSummary(bytes: Buffer): string | null {
  const raw = bytes.toString("utf8").slice(0, 64_000).replace(/\r\n[ \t]/g, "");
  const lines = raw.split(/\r?\n/);
  let summary = "";
  let dtStart = "";
  let dtEnd = "";
  let location = "";
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).split(";")[0]?.trim().toUpperCase();
    const val = line.slice(colon + 1).trim();
    if (!val) continue;
    if (key === "SUMMARY" && !summary) summary = val.slice(0, 200);
    else if (key === "DTSTART" && !dtStart) dtStart = val.slice(0, 64);
    else if (key === "DTEND" && !dtEnd) dtEnd = val.slice(0, 64);
    else if (key === "LOCATION" && !location) location = val.slice(0, 200);
  }
  const parts = [
    summary ? `Summary: ${summary}` : "",
    dtStart ? `Start: ${dtStart}` : "",
    dtEnd ? `End: ${dtEnd}` : "",
    location ? `Location: ${location}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? `[Calendar Invite: ${parts.join(" | ")}]` : null;
}

export function buildLocalEmailNormalizedEvent(params: {
  accountId: string;
  folderPath: string;
  uidValidity: string;
  uid: number;
  parsed: ParsedEmailContent;
  listUnsubscribe: boolean;
  selfEmails: readonly string[];
  modeOverride?: "live" | "backfill";
  nowMs?: number;
}): NormalizedIncomingEvent {
  const { parsed } = params;
  const selfSet = new Set(params.selfEmails.map((e) => e.trim().toLowerCase()));
  const nowMs = params.nowMs ?? Date.now();
  const receivedAtIso = new Date(nowMs).toISOString();

  const sourceEventId =
    parsed.messageId ??
    `imap:${params.accountId}:${params.folderPath}:${params.uidValidity}:${params.uid}`;
  const conversationExternalId = computeThreadExternalId({
    references: parsed.references,
    inReplyTo: parsed.inReplyTo,
    messageId: parsed.messageId,
    fallbackId: sourceEventId,
  });

  const senderEmail =
    parsed.from?.email ??
    selfSet.values().next().value ??
    "unknown@invalid.local";
  const isSelf = selfSet.has(senderEmail);

  const occurredMs = Date.parse(parsed.occurredAt);
  const ageSec = Number.isFinite(occurredMs) ? (nowMs - occurredMs) / 1000 : 0;
  const mode: "live" | "backfill" =
    params.modeOverride ??
    (ageSec > LATE_ARRIVAL_BACKFILL_THRESHOLD_SEC ? "backfill" : "live");

  const attachments: LocalAttachmentHandle[] = [];
  const protocolAttachments: MessageAttachment[] = [];

  for (const [index, att] of parsed.attachments
    .slice(0, MAX_EMAIL_ATTACHMENTS)
    .entries()) {
    const attDigest = crypto
      .createHash("sha256")
      .update(att.bytes)
      .digest("hex");
    const attachmentId = `email_att_${attDigest.slice(0, 24)}_${index}`;
    const bytesCopy = new Uint8Array(att.bytes);

    attachments.push({
      attachmentId,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.bytes.byteLength,
      readBytes: async () => bytesCopy,
    });

    protocolAttachments.push({
      kind: att.kind,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.bytes.byteLength,
      sha256: attDigest,
      uploaded: true,
      mediaRef: `local://email/${attachmentId}`,
    });
  }

  const rawTextValue = parsed.textBody.trim().slice(0, 100000);
  const icsSummaries: string[] = [];
  for (const att of parsed.attachments) {
    if (att.mimeType !== "text/calendar") continue;
    const summary = extractIcsSummary(att.bytes);
    if (summary) {
      icsSummaries.push(summary);
    }
  }
  const combinedText = [rawTextValue, ...icsSummaries]
    .filter((s) => s.length > 0)
    .join("\n\n")
    .slice(0, 100000);
  const textValue =
    combinedText.length > 0 || parsed.userNote || protocolAttachments.length > 0
      ? combinedText
      : parsed.subject?.trim().slice(0, 1000) || "(empty email body)";
  const title = cleanThreadTitle(parsed.subject);

  const event = IngestEventSchema.parse({
    sourceEventId,
    kind: "message.created",
    occurredAt: parsed.occurredAt,
    mode,
    conversation: {
      externalId: conversationExternalId,
      type: "email_thread",
      ...(title ? { title } : {}),
    },
    direction: isSelf ? "outbound" : "inbound",
    sender: {
      externalId: `email:${senderEmail}`,
      ...(parsed.from?.displayName ? { displayName: parsed.from.displayName } : {}),
      ...(isSelf ? { isSelf: true } : {}),
      ...(isLikelyAutomatedSender(senderEmail) ? { isAutomated: true } : {}),
      identifiers: [{ type: "email", value: senderEmail }],
    },
    ...(parsed.recipients.length > 0 ? { recipients: parsed.recipients } : {}),
    message: {
      transport: "email",
      contentType: "email",
      ...(parsed.subject ? { subject: parsed.subject.slice(0, 1000) } : {}),
      ...(textValue.length > 0 ? { text: textValue } : {}),
      ...(parsed.userNote ? { userNote: parsed.userNote } : {}),
      ...(parsed.quotedTextRemoved ? { quotedTextRemoved: true } : {}),
      ...(parsed.inReplyTo ? { replyToSourceEventId: parsed.inReplyTo } : {}),
      email: {
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        forwarding: parsed.isManualForward || parsed.userNote ? "manual" : "auto",
        listUnsubscribe: params.listUnsubscribe,
      },
      ...(protocolAttachments.length > 0
        ? { attachments: protocolAttachments }
        : {}),
    },
  });

  return {
    sourceId: "email",
    event,
    ...(attachments.length > 0 ? { attachments } : {}),
    receivedAtIso,
  };
}
