export type PrefilterDecision =
  | { decision: "keep"; listUnsubscribe: boolean }
  | {
      decision: "skip";
      disposition: "skipped_security" | "skipped_newsletter" | "skipped_excluded";
      reason: string;
    };

const SECURITY_SUBJECT_PATTERNS = [
  /\b(?:verification|security|login|sign[- ]?in|auth(?:entication)?|2fa|two[- ]factor|multi[- ]factor|mfa|one[- ]time|otp)\s+(?:code|passcode|pin|token)\b/i,
  /\byour\s+(?:[a-z0-9_-]+\s+){0,3}(?:verification|security|login|sign[- ]?in|otp|2fa|one[- ]time)\s+code\b/i,
  /\b(?:one[- ]time\s+(?:passcode|password|pin|code|sign[- ]?in\s+link))\b/i,
  /\b(?:reset\s+your\s+password|password\s+reset|forgot(?:ten)?\s+password)\b/i,
  /\b(?:security\s+alert|new\s+(?:sign[- ]?in|login)\s+(?:from|on|detected)|suspicious\s+(?:sign[- ]?in|login|activity)|unrecognized\s+(?:login|device)|new\s+device\s+signed\s+in)\b/i,
  /\b(?:magic\s+(?:sign[- ]?in|login)\s+link|2-step\s+verification)\b/i,
];

const SECURITY_BODY_PATTERNS = [
  /\b(?:your\s+(?:one[- ]time|verification|security|login|2fa|mfa)\s+(?:code|passcode|otp)\s*(?:is|:))\s*\d{4,8}\b/i,
  /\b(?:enter\s+this\s+(?:code|otp|passcode)\s+to\s+(?:sign\s+in|log\s+in|verify))\b/i,
  /\b(?:click\s+(?:here|the\s+link\s+below)\s+to\s+reset\s+your\s+password)\b/i,
  /\b(?:someone\s+(?:just\s+)?(?:signed|logged)\s+in\s+to\s+your\s+account|if\s+this\s+wasn't\s+you,?\s+(?:secure|reset|change)\s+your\s+(?:account|password))\b/i,
];

const MARKETING_ESP_HEADERS = [
  "x-campaign-id",
  "x-mc-user",
  "x-mailchimp-id",
  "x-mj-mid",
  "x-hubspot-mid",
  "x-marketo-id",
  "x-klaviyo-cid",
  "x-campaignid",
  "x-rpcampaign",
];

export function isSenderExcluded(
  fromEmail: string,
  excludedSenders: readonly string[],
): boolean {
  const normalizedSender = fromEmail.trim().toLowerCase();
  const atIdx = normalizedSender.indexOf("@");
  if (atIdx <= 0) return false;
  const senderDomain = normalizedSender.slice(atIdx + 1);

  for (const rawEntry of excludedSenders) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("@")) {
      if (entry.startsWith("@")) {
        const domain = entry.slice(1);
        if (senderDomain === domain) return true;
      } else if (normalizedSender === entry) {
        return true;
      }
    } else if (senderDomain === entry) {
      return true;
    }
  }
  return false;
}

export function evaluateEmailPrefilter(params: {
  headers: ReadonlyMap<string, string>;
  fromEmail: string;
  subject?: string | null;
  text?: string | null;
  excludedSenders: readonly string[];
  hasCalendarAttachment?: boolean;
  dropSecurityMail?: boolean;
  dropNewsletters?: boolean;
}): PrefilterDecision {
  const subject = (params.subject ?? "").trim();
  const bodySample = (params.text ?? "").slice(0, 4000);
  const dropSecurityMail = params.dropSecurityMail ?? true;
  const dropNewsletters = params.dropNewsletters ?? true;

  // 1. T10 Rule-based Security / 2FA / OTP / Password Reset / Login Alerts
  if (dropSecurityMail) {
    for (const regex of SECURITY_SUBJECT_PATTERNS) {
      if (regex.test(subject)) {
        return {
          decision: "skip",
          disposition: "skipped_security",
          reason: "security_subject_match",
        };
      }
    }
    for (const regex of SECURITY_BODY_PATTERNS) {
      if (regex.test(bodySample)) {
        return {
          decision: "skip",
          disposition: "skipped_security",
          reason: "security_body_match",
        };
      }
    }
  }

  // 2. User-configured excluded senders / domains
  if (isSenderExcluded(params.fromEmail, params.excludedSenders)) {
    return {
      decision: "skip",
      disposition: "skipped_excluded",
      reason: "excluded_sender_match",
    };
  }

  // 3. T10 Rule-based Bulk Newsletters & Marketing (preserve .ics calendar invites)
  const hasListUnsubscribe =
    params.headers.has("list-unsubscribe") ||
    params.headers.has("list-unsubscribe-post");

  if (dropNewsletters && !params.hasCalendarAttachment) {
    if (hasListUnsubscribe) {
      return {
        decision: "skip",
        disposition: "skipped_newsletter",
        reason: "list_unsubscribe_header",
      };
    }

    const precedence = (params.headers.get("precedence") ?? "").trim().toLowerCase();
    if (precedence === "bulk" || precedence === "list" || precedence === "junk") {
      return {
        decision: "skip",
        disposition: "skipped_newsletter",
        reason: `precedence_${precedence}`,
      };
    }

    const autoSubmitted = (params.headers.get("auto-submitted") ?? "")
      .trim()
      .toLowerCase();
    if (autoSubmitted === "auto-generated" && params.headers.has("list-id")) {
      return {
        decision: "skip",
        disposition: "skipped_newsletter",
        reason: "auto_submitted_list",
      };
    }

    for (const espHeader of MARKETING_ESP_HEADERS) {
      if (params.headers.has(espHeader)) {
        return {
          decision: "skip",
          disposition: "skipped_newsletter",
          reason: `marketing_header_${espHeader}`,
        };
      }
    }
  }

  return {
    decision: "keep",
    listUnsubscribe: hasListUnsubscribe,
  };
}
