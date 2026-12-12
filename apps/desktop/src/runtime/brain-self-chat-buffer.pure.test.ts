import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHANNEL_PROFILES,
  OpenBufferManager,
} from "@mnevie/brain-intake";
import { createInMemoryBrainPortsBundle } from "@mnevie/brain-ports/stubs";
import type { IngestEvent, MessageCreatedEvent } from "@mnevie/ingestion-protocol";
import {
  DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS,
  DEFAULT_SELF_CHAT_IDLE_GAP_MS,
  SelfChatAwareBoundaryDetector,
  extractOwnIdentifiersFromAccountProfile,
  isSelfChatMessageEvent,
} from "./brain-self-chat-buffer.js";

const WA_TEST_DOMAIN = "s.whatsapp.net";
const WA_LID_DOMAIN = "lid";
const WA_GROUP_DOMAIN = "g.us";
const SELF_CHAT_ID = `15555550101@${WA_TEST_DOMAIN}`;
const OTHER_CHAT_ID = `15555550199@${WA_TEST_DOMAIN}`;
const GROUP_CHAT_ID = `120363000001234567@${WA_GROUP_DOMAIN}`;

function makeMessageEvent(overrides: {
  sourceEventId?: string;
  occurredAt?: string;
  conversationExternalId?: string;
  conversationType?: "direct" | "group" | "broadcast" | "email_thread";
  senderExternalId?: string;
  senderIsSelf?: boolean;
  senderIdentifiers?: Array<{ type: string; value: string }>;
  text?: string;
}): MessageCreatedEvent {
  return {
    sourceEventId: overrides.sourceEventId ?? "wa_msg_1",
    kind: "message.created",
    occurredAt: overrides.occurredAt ?? "2026-12-11T15:00:00.000Z",
    mode: "live",
    conversation: {
      externalId: overrides.conversationExternalId ?? SELF_CHAT_ID,
      type: overrides.conversationType ?? "direct",
    },
    direction: overrides.senderIsSelf === false ? "inbound" : "outbound",
    sender: {
      externalId: overrides.senderExternalId ?? SELF_CHAT_ID,
      isSelf: overrides.senderIsSelf ?? true,
      identifiers: (overrides.senderIdentifiers ?? [
        { type: "phone_e164", value: "+15555550101" },
      ]) as never,
    },
    message: {
      transport: "whatsapp",
      contentType: "text",
      text: overrides.text ?? "Remind me to pickup SL at 3pm today",
    },
  };
}

describe("brain-self-chat-buffer", () => {
  it("detects exact JID self-chat and LID/account.profile alias self-chat", () => {
    const exactSelf = makeMessageEvent({});
    expect(isSelfChatMessageEvent(exactSelf)).toBe(true);

    const lidSelf = makeMessageEvent({
      conversationExternalId: `9988776655@${WA_LID_DOMAIN}`,
      senderExternalId: SELF_CHAT_ID,
      senderIdentifiers: [
        { type: "phone_e164", value: "+15555550101" },
        { type: "provider_user_id", value: "whatsapp_lid:9988776655" },
      ],
    });
    expect(isSelfChatMessageEvent(lidSelf)).toBe(true);

    const profileEvent: IngestEvent = {
      sourceEventId: "wa_acct:1",
      kind: "account.profile",
      occurredAt: "2026-12-11T15:00:00.000Z",
      mode: "live",
      transport: "whatsapp",
      account: {
        externalId: SELF_CHAT_ID,
        identifiers: [{ type: "provider_user_id", value: "whatsapp_lid:11223344" }] as never,
      },
    };
    const ownIds = new Set(extractOwnIdentifiersFromAccountProfile(profileEvent));
    const lidFromProfile = makeMessageEvent({
      conversationExternalId: `11223344@${WA_LID_DOMAIN}`,
      senderExternalId: SELF_CHAT_ID,
      senderIdentifiers: [{ type: "phone_e164", value: "+15555550101" }],
    });
    expect(isSelfChatMessageEvent(lidFromProfile, ownIds)).toBe(true);
  });

  it("returns false for outbound to another contact, inbound, and group chats", () => {
    expect(
      isSelfChatMessageEvent(
        makeMessageEvent({
          conversationExternalId: OTHER_CHAT_ID,
          senderExternalId: SELF_CHAT_ID,
          senderIsSelf: true,
        }),
      ),
    ).toBe(false);

    expect(
      isSelfChatMessageEvent(
        makeMessageEvent({
          conversationExternalId: SELF_CHAT_ID,
          senderExternalId: SELF_CHAT_ID,
          senderIsSelf: false,
        }),
      ),
    ).toBe(false);

    expect(
      isSelfChatMessageEvent(
        makeMessageEvent({
          conversationExternalId: GROUP_CHAT_ID,
          conversationType: "group",
          senderExternalId: SELF_CHAT_ID,
          senderIsSelf: true,
        }),
      ),
    ).toBe(false);
  });

  it("settles self-chat at 15s, coalesces rapid self-messages, and keeps 5m for other 1:1 chats", async () => {
    let nowMs = Date.parse("2026-12-11T15:00:00.000Z");
    const bundle = createInMemoryBrainPortsBundle({ now: () => nowMs });
    const known = new Map<string, boolean>();

    const detector = new SelfChatAwareBoundaryDetector({
      storage: bundle.storage,
      isKnownSelfChat: (sa, ch, cid) => known.get(`${sa}::${ch}::${cid}`),
      markSelfChat: (sa, ch, cid, val) => {
        known.set(`${sa}::${ch}::${cid}`, val);
      },
    });

    const manager = new OpenBufferManager({
      storage: bundle.storage,
      detector,
      now: () => nowMs,
    });

    // 1. Self-chat message #1 at t=0
    const ev1 = makeMessageEvent({
      sourceEventId: "self_1",
      occurredAt: new Date(nowMs).toISOString(),
      text: "Remind me to pickup SL at 3pm today",
    });
    const commit1 = await bundle.storage.commitVaultCaptureBatch({
      connectorId: "wa",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      events: [ev1],
      cursorCheckpoint: "cur_1",
    });
    const stored1 = (await bundle.storage.getEvidence(commit1.committedEvidenceIds[0]!))!;
    await manager.ingestEvidence({ evidence: stored1, event: ev1, nowMs });

    // 2. Rapid follow-up self-chat message #2 at t=5s -> should NOT settle yet, resets 15s timer
    nowMs += 5_000;
    const ev2 = makeMessageEvent({
      sourceEventId: "self_2",
      occurredAt: new Date(nowMs).toISOString(),
      text: "Actually make it 3:30pm",
    });
    const commit2 = await bundle.storage.commitVaultCaptureBatch({
      connectorId: "wa",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      events: [ev2],
      cursorCheckpoint: "cur_2",
    });
    const stored2 = (await bundle.storage.getEvidence(commit2.committedEvidenceIds[0]!))!;
    const ingest2 = await manager.ingestEvidence({ evidence: stored2, event: ev2, nowMs });
    expect(ingest2.settledEvents).toHaveLength(0);

    // 3. Also send a normal 1:1 outbound message to someone else at t=5s
    const otherEv = makeMessageEvent({
      sourceEventId: "other_1",
      occurredAt: new Date(nowMs).toISOString(),
      conversationExternalId: OTHER_CHAT_ID,
      senderExternalId: SELF_CHAT_ID,
      senderIsSelf: true,
      text: "Hey let's meet at 4pm",
    });
    const commitOther = await bundle.storage.commitVaultCaptureBatch({
      connectorId: "wa",
      sourceAccountId: "acct-1",
      channelId: "whatsapp",
      events: [otherEv],
      cursorCheckpoint: "cur_3",
    });
    const storedOther = (await bundle.storage.getEvidence(commitOther.committedEvidenceIds[0]!))!;
    await manager.ingestEvidence({ evidence: storedOther, event: otherEv, nowMs });

    // 4. Sweep at t=16s (only 11s after self_2) -> neither should settle yet
    nowMs += 11_000;
    const sweepTooEarly = await manager.sweepExpiredBuffers(nowMs);
    expect(sweepTooEarly.settled).toHaveLength(0);

    // 5. Simulate cold cache (e.g. worker restart) and sweep at t=20s (15s after self_2)
    known.clear();
    nowMs += 4_000;
    const sweepAt15s = await manager.sweepExpiredBuffers(nowMs);
    expect(sweepAt15s.settled).toHaveLength(1);
    expect(sweepAt15s.settled[0]?.conversationExternalId).toBe(SELF_CHAT_ID);
    expect(sweepAt15s.settled[0]?.evidenceIds).toHaveLength(2);

    // 6. Self-chat settled buffer closes after DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS (60s)
    //    while normal 1:1 chat still has NOT settled
    const closeSweep = await manager.sweepExpiredBuffers(
      nowMs + DEFAULT_SELF_CHAT_CLOSE_AFTER_SETTLE_MS,
    );
    expect(closeSweep.settled).toHaveLength(0);
    expect(
      closeSweep.closed.some((c) => c.conversationExternalId === SELF_CHAT_ID),
    ).toBe(true);

    // 7. Normal 1:1 chat still waits 5 minutes (DEFAULT_CHANNEL_PROFILES.direct_chat.idleGapMs)
    const sweepAt4Min = await manager.sweepExpiredBuffers(
      Date.parse(otherEv.occurredAt) + DEFAULT_SELF_CHAT_IDLE_GAP_MS * 4,
    );
    expect(sweepAt4Min.settled).toHaveLength(0);

    const sweepAt5Min = await manager.sweepExpiredBuffers(
      Date.parse(otherEv.occurredAt) + DEFAULT_CHANNEL_PROFILES.direct_chat.idleGapMs,
    );
    expect(sweepAt5Min.settled).toHaveLength(1);
    expect(sweepAt5Min.settled[0]?.conversationExternalId).toBe(OTHER_CHAT_ID);
  });
});
