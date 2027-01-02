import { describe, expect, it } from "vitest";
import { ALLOWLISTED_CONNECTOR_ACTIONS } from "../src/daemon/web-api-server.js";
import { createInitialDesktopOnboardingState } from "../src/ui/onboarding-wizard-state.js";

describe("Direct Email UI & Web API Allowlist (pure)", () => {
  it("exposes allowlisted email_* actions in the headless daemon Web API", () => {
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_list_accounts");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_connect_imap");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_ms_oauth_start");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_ms_oauth_poll");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_ms_oauth_cancel");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_update_settings");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_pause_account");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_resume_account");
    expect(ALLOWLISTED_CONNECTOR_ACTIONS).toContain("email_disconnect_account");
  });

  it("initializes onboarding wizard with direct email count instead of cloud forwarding address", () => {
    const state = createInitialDesktopOnboardingState({ cloudChoice: "local_only" });
    expect(state.connectedEmailCount).toBe(0);
    expect("emailForwardingAddress" in state).toBe(false);
  });
});
