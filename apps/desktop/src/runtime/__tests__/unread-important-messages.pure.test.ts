import { describe, expect, it } from "vitest";
import type { StoredEvidenceRecord } from "@mnevie/brain-ports";
import { detectUnreadImportantMessages } from "../unread-important-messages.js";

function makeEvidence(overrides: {
  evidenceId: string;
  conversationExternalId?: string;
  conversationType?: string;
  connectorId?: string;
  channelId?: string;
  occurredAt: string;
  direction?: "inbound" | "outbound";
  senderName?: string;
  text: string;
  isRead?: boolean;
  deletedAt?: string | null;
}): StoredEvidenceRecord {
  return {
    evidenceId: overrides.evidenceId,
    localIngestionSeq: 1,
    connectorId: overrides.connectorId ?? "incoming-whatsapp",
    sourceAccountId: "acct-1",
    channelId: overrides.channelId ?? "whatsapp",
    sourceEventId: `src-${overrides.evidenceId}`,
    evidenceRevision: "1",
    eventKind: "message.created",
    conversationExternalId: overrides.conversationExternalId ?? "conv-1",
    conversationType: overrides.conversationType ?? "direct",
    occurredAt: overrides.occurredAt,
    committedAt: overrides.occurredAt,
    deletedAt: overrides.deletedAt ?? null,
    payloadJson: JSON.stringify({
      kind: "message.created",
      direction: overrides.direction ?? "inbound",
      sender: {
        displayName: overrides.senderName ?? "Alice",
        isSelf: overrides.direction === "outbound",
      },
      conversation: {
        type: overrides.conversationType ?? "direct",
        title: overrides.senderName ?? "Alice",
      },
      message: {
        text: overrides.text,
      },
      ...(overrides.isRead !== undefined ? { isRead: overrides.isRead } : {}),
    }),
  };
}

describe("detectUnreadImportantMessages", () => {
  const now = new Date("2026-12-27T10:00:00.000Z");

  it("flags unanswered inbound questions/urgent messages and ignores answered conversations", () => {
    const result = detectUnreadImportantMessages({
      now,
      knownPersonNames: ["Alice"],
      evidence: [
        // Answered conversation -> excluded
        makeEvidence({
          evidenceId: "ev-1",
          conversationExternalId: "conv-answered",
          occurredAt: "2026-12-27T08:00:00.000Z",
          direction: "inbound",
          senderName: "Bob",
          text: "Can you confirm the flight time tomorrow?",
        }),
        makeEvidence({
          evidenceId: "ev-2",
          conversationExternalId: "conv-answered",
          occurredAt: "2026-12-27T08:05:00.000Z",
          direction: "outbound",
          senderName: "Me",
          text: "Yes, 9am!",
        }),
        // Unanswered direct question from known contact -> included
        makeEvidence({
          evidenceId: "ev-3",
          conversationExternalId: "conv-alice",
          occurredAt: "2026-12-27T09:00:00.000Z",
          direction: "inbound",
          senderName: "Alice",
          text: "Are you picking up Leo from school today?",
        }),
        makeEvidence({
          evidenceId: "ev-4",
          conversationExternalId: "conv-alice",
          occurredAt: "2026-12-27T09:10:00.000Z",
          direction: "inbound",
          senderName: "Alice",
          text: "Please let me know ASAP.",
        }),
      ],
    });

    expect(result.messages).toHaveLength(1);
    const item = result.messages[0]!;
    expect(item.conversationExternalId).toBe("conv-alice");
    expect(item.unreadCount).toBe(2);
    expect(item.channel).toBe("whatsapp");
    expect(item.reasons).toContain("Direct message");
    expect(item.reasons).toContain("Asks a question");
    expect(item.reasons).toContain("Time-sensitive");
    expect(item.reasons).toContain("Known contact");
    expect(item.trustLevel).toBe("untrusted_external_evidence");
  });

  it("filters out OTP codes, automated messages, trivial acks, and explicitly read messages", () => {
    const result = detectUnreadImportantMessages({
      now,
      evidence: [
        makeEvidence({
          evidenceId: "ev-otp",
          conversationExternalId: "conv-otp",
          occurredAt: "2026-12-27T09:30:00.000Z",
          senderName: "Bank",
          text: "Your verification code is 482910. Do not share it.",
        }),
        makeEvidence({
          evidenceId: "ev-ack",
          conversationExternalId: "conv-ack",
          occurredAt: "2026-12-27T09:31:00.000Z",
          senderName: "Carl",
          text: "Thanks!",
        }),
        makeEvidence({
          evidenceId: "ev-read",
          conversationExternalId: "conv-read",
          occurredAt: "2026-12-27T09:32:00.000Z",
          senderName: "Dana",
          text: "Urgent: can you approve the invoice today?",
          isRead: true,
        }),
        makeEvidence({
          evidenceId: "ev-mkt",
          conversationExternalId: "conv-mkt",
          occurredAt: "2026-12-27T09:33:00.000Z",
          senderName: "noreply@example.com",
          text: "Confirm your subscription or click unsubscribe.",
        }),
      ],
    });

    expect(result.messages).toHaveLength(0);
  });
});
