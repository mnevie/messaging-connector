import { describe, expect, it } from "vitest";
import { resolveDesktopActionTimeZoneContext } from "../brain-worker.js";

describe("resolveDesktopActionTimeZoneContext (MNE-893)", () => {
  it("uses Cloud synced clientTimeZone on headless home appliances when the user is traveling", () => {
    const ctx = resolveDesktopActionTimeZoneContext({
      hostKind: "headless",
      hostTimeZone: "America/Los_Angeles",
      syncedHomeTimeZone: "America/Los_Angeles",
      syncedClientTimeZone: "Europe/Paris",
      syncedClientTimeZoneUpdatedAt: "2026-12-15T20:00:00.000Z",
    });

    expect(ctx).toEqual({
      timeZone: "Europe/Paris",
      homeTimeZone: "America/Los_Angeles",
      clientTimeZone: "Europe/Paris",
      clientTimeZoneObservedAt: "2026-12-15T20:00:00.000Z",
    });
  });

  it("uses live host OS timezone on desktop laptops while preserving synced homeTimeZone", () => {
    const ctx = resolveDesktopActionTimeZoneContext({
      hostKind: "desktop",
      hostTimeZone: "Europe/Paris",
      syncedHomeTimeZone: "America/Los_Angeles",
    });

    expect(ctx).toEqual({
      timeZone: "Europe/Paris",
      homeTimeZone: "America/Los_Angeles",
      clientTimeZone: "Europe/Paris",
    });
  });

  it("self-heals UTC syncedHomeTimeZone using host timezone", () => {
    const ctx = resolveDesktopActionTimeZoneContext({
      hostKind: "desktop",
      hostTimeZone: "America/Los_Angeles",
      syncedHomeTimeZone: "UTC",
    });

    expect(ctx).toEqual({
      timeZone: "America/Los_Angeles",
      homeTimeZone: "America/Los_Angeles",
      clientTimeZone: "America/Los_Angeles",
    });
  });

  it("falls back to homeTimeZone on headless appliances when no clientTimeZone is synced", () => {
    const ctx = resolveDesktopActionTimeZoneContext({
      hostKind: "headless",
      hostTimeZone: "America/Los_Angeles",
      syncedHomeTimeZone: "America/Los_Angeles",
    });

    expect(ctx).toEqual({
      timeZone: "America/Los_Angeles",
      homeTimeZone: "America/Los_Angeles",
    });
  });
});
