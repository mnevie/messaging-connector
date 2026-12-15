import { describe, expect, it } from "vitest";
import {
  GOOGLE_MESSAGES_SESSION_PARTITION,
  resolveGoogleMessagesSessionPartition,
} from "../src/worker/electron-web-transport.js";
import { googleMessagesIncomingPlugin } from "../src/plugin.js";

describe("Google Messages ADR 008 capabilities & per-profile partition scoping (MNE-861)", () => {
  it("marks google-messages as singleUserOnly and not headlessSupported", () => {
    expect(googleMessagesIncomingPlugin.manifest.platforms).toEqual(["macos", "windows"]);
    expect(googleMessagesIncomingPlugin.manifest.capabilities.singleUserOnly).toBe(true);
    expect(googleMessagesIncomingPlugin.manifest.capabilities.headlessSupported).toBe(false);
  });

  it("scopes Electron web session partition per profileId and never reuses another profile partition", () => {
    expect(resolveGoogleMessagesSessionPartition()).toBe(GOOGLE_MESSAGES_SESSION_PARTITION);
    expect(resolveGoogleMessagesSessionPartition("   ")).toBe(GOOGLE_MESSAGES_SESSION_PARTITION);

    const p1 = resolveGoogleMessagesSessionPartition("alice");
    const p2 = resolveGoogleMessagesSessionPartition("bob");
    expect(p1).toBe("persist:mnevie-gmessages-alice");
    expect(p2).toBe("persist:mnevie-gmessages-bob");
    expect(p1).not.toBe(p2);
    expect(p1).not.toBe(GOOGLE_MESSAGES_SESSION_PARTITION);
  });
});
