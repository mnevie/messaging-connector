import { describe, expect, it } from "vitest";
import { buildLocalEmailNormalizedEvent } from "../src/processing/event-mapper.js";
import { parseEmailMime } from "../src/processing/mime-processor.js";
import { evaluateEmailPrefilter } from "../src/processing/prefilter.js";

function buildRawMime(params: {
  from: string;
  to: string;
  subject: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  extraHeaders?: string[];
  body: string;
  icsAttachment?: string;
}): Buffer {
  const boundary = "----=_Part_12345";
  const headers = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${params.subject}`,
    `Date: Wed, 10 Dec 2026 14:30:00 +0000`,
    `Message-ID: ${params.messageId ?? "<msg-1@example.com>"}`,
    ...(params.inReplyTo ? [`In-Reply-To: ${params.inReplyTo}`] : []),
    ...(params.references ? [`References: ${params.references}`] : []),
    ...(params.extraHeaders ?? []),
  ];

  if (!params.icsAttachment) {
    return Buffer.from(
      [...headers, "Content-Type: text/plain; charset=utf-8", "", params.body].join("\r\n"),
      "utf8",
    );
  }

  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      params.body,
      `--${boundary}`,
      'Content-Type: text/calendar; name="invite.ics"',
      'Content-Disposition: attachment; filename="invite.ics"',
      "",
      params.icsAttachment,
      `--${boundary}--`,
    ].join("\r\n"),
    "utf8",
  );
}

describe("@mnevie/incoming-email MIME processor & T10 prefilter (pure)", () => {
  it("drops 2FA/OTP security codes and bulk newsletters before Vault, while preserving .ics invites", async () => {
    const otpMime = buildRawMime({
      from: "security@service.example.com",
      to: "alex@example.com",
      subject: "Your verification code",
      body: "Your one-time verification code is 482910.",
    });
    const parsedOtp = await parseEmailMime(otpMime, { selfEmails: ["alex@example.com"] });
    expect(
      evaluateEmailPrefilter({
        headers: parsedOtp.headersMap,
        fromEmail: parsedOtp.from!.email,
        subject: parsedOtp.subject,
        text: parsedOtp.textBody,
        excludedSenders: [],
      }),
    ).toMatchObject({ decision: "skip", disposition: "skipped_security" });

    const newsMime = buildRawMime({
      from: "digest@newsletter.example.com",
      to: "alex@example.com",
      subject: "Weekly Tech Digest",
      extraHeaders: ["List-Unsubscribe: <https://newsletter.example.com/unsub>"],
      body: "Top stories this week.",
    });
    const parsedNews = await parseEmailMime(newsMime);
    expect(
      evaluateEmailPrefilter({
        headers: parsedNews.headersMap,
        fromEmail: parsedNews.from!.email,
        subject: parsedNews.subject,
        text: parsedNews.textBody,
        excludedSenders: [],
      }),
    ).toMatchObject({ decision: "skip", disposition: "skipped_newsletter" });

    // Calendar .ics invite bypasses newsletter skip even with List-Unsubscribe
    const icsNewsMime = buildRawMime({
      from: "events@school.example.com",
      to: "alex@example.com",
      subject: "School Science Fair",
      extraHeaders: ["List-Unsubscribe: <https://school.example.com/unsub>"],
      body: "Join us Friday at 5pm.",
      icsAttachment: "BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR",
    });
    const parsedIcs = await parseEmailMime(icsNewsMime);
    expect(parsedIcs.hasCalendarAttachment).toBe(true);
    expect(parsedIcs.attachments).toHaveLength(1);
    expect(
      evaluateEmailPrefilter({
        headers: parsedIcs.headersMap,
        fromEmail: parsedIcs.from!.email,
        subject: parsedIcs.subject,
        text: parsedIcs.textBody,
        excludedSenders: [],
        hasCalendarAttachment: parsedIcs.hasCalendarAttachment,
      }),
    ).toMatchObject({ decision: "keep", listUnsubscribe: true });
  });

  it("enforces excluded senders/domains and strips quoted reply history while preserving References threading", async () => {
    const replyMime = buildRawMime({
      from: "Jordan <jordan@example.com>",
      to: "alex@example.com",
      subject: "Re: Cabin trip dates",
      messageId: "<reply-2@example.com>",
      inReplyTo: "<root-1@example.com>",
      references: "<root-1@example.com>",
      body: [
        "Confirmed for Saturday morning!",
        "",
        "On Wed, Dec 10, 2026 at 10:00 AM Alex wrote:",
        "> Does Saturday morning work?",
      ].join("\n"),
    });

    const parsed = await parseEmailMime(replyMime, { selfEmails: ["alex@example.com"] });
    expect(parsed.textBody).toBe("Confirmed for Saturday morning!");
    expect(parsed.quotedTextRemoved).toBe(true);

    expect(
      evaluateEmailPrefilter({
        headers: parsed.headersMap,
        fromEmail: "jordan@example.com",
        excludedSenders: ["@example.com"],
      }),
    ).toMatchObject({ decision: "skip", disposition: "skipped_excluded" });

    const normalized = buildLocalEmailNormalizedEvent({
      accountId: "acct-1",
      folderPath: "INBOX",
      uidValidity: "100",
      uid: 42,
      parsed,
      listUnsubscribe: false,
      selfEmails: ["alex@example.com"],
      nowMs: Date.parse("2026-12-10T14:35:00.000Z"),
    });

    expect(normalized.sourceId).toBe("email");
    if (normalized.event.kind !== "message.created") throw new Error("expected message.created");
    expect(normalized.event.conversation.type).toBe("email_thread");
    expect(normalized.event.conversation.title).toBe("Cabin trip dates");
    expect(normalized.event.message.transport).toBe("email");
    expect(normalized.event.mode).toBe("live");
  });
});
