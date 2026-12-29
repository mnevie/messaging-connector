import { describe, expect, it } from "vitest";
import {
  createInitialDesktopOnboardingState,
  getDesktopOnboardingStepSequence,
  isLocalOnlyAllowed,
  resolveEffectiveCloudChoice,
} from "./onboarding-wizard-state.js";

describe("Desktop onboarding wizard state machine (ONB-09..11)", () => {
  it("routes Personal Computer Cloud-connected users through 8 steps", () => {
    const steps = getDesktopOnboardingStepSequence("personal", "cloud");
    expect(steps).toEqual([
      "computer_mode",
      "cloud_gate",
      "sign_in",
      "backup_password",
      "sources_and_filter",
      "cloud_organizer_and_cli",
      "cloud_mcp",
      "cloud_live",
    ]);
    expect(steps).toHaveLength(8);
  });

  it("routes Personal Computer Local-Only users through 5 steps with zero Cloud steps", () => {
    const steps = getDesktopOnboardingStepSequence("personal", "local_only");
    expect(steps).toEqual([
      "computer_mode",
      "cloud_gate",
      "sources_and_filter",
      "local_mcp",
      "local_live",
    ]);
    expect(steps).toHaveLength(5);
    expect(steps).not.toContain("sign_in");
    expect(steps).not.toContain("backup_password");
    expect(steps).not.toContain("cloud_organizer_and_cli");
    expect(steps).not.toContain("cloud_mcp");
    expect(steps).not.toContain("cloud_live");
  });

  it("disables Local-Only in Household Server mode and forces Cloud branch", () => {
    expect(isLocalOnlyAllowed("personal")).toBe(true);
    expect(isLocalOnlyAllowed("household")).toBe(false);
    expect(resolveEffectiveCloudChoice("household", "local_only")).toBe("cloud");
    expect(getDesktopOnboardingStepSequence("household", "local_only")).toHaveLength(8);
  });

  it("initializes with Personal Computer, Cloud recommended, opt_out filter, and local OCR on", () => {
    const init = createInitialDesktopOnboardingState();
    expect(init.computerMode).toBe("personal");
    expect(init.cloudChoice).toBe("cloud");
    expect(init.chatFilter).toBe("opt_out");
    expect(init.localOcrEnabled).toBe(true);
    expect(init.detectedClis.map((c) => c.id)).toEqual(["claude", "codex", "gemini", "muse"]);
  });
});
