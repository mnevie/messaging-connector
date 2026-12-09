import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LeaseStateMachine,
  loadPersistedLeaseState,
} from "../lease-state-machine.js";

describe("LeaseStateMachine (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeStatePath(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-lease-sm-"));
    tempDirs.push(dir);
    return path.join(dir, "brain-runtime-state.json");
  }

  it("enforces capabilities across accountless_local, online_lease_held, offline_lease_unverified, and confirmed_another_holder", () => {
    const sm = new LeaseStateMachine({ deviceId: "mac-1" });

    // 1. Accountless local mode
    let snap = sm.getSnapshot();
    expect(snap.state).toBe("accountless_local");
    expect(snap.capabilities).toEqual({
      canCapture: true,
      canProcess: true,
      canEditCloud: false,
      canSubmitProposals: false,
      canRead: true,
    });
    expect(snap.vaultCaptureLeaseStatus).toBe("unleased");

    // 2. Signed in before lease verified -> offline_lease_unverified (capture continues, processing pauses)
    snap = sm.onSignedIn({ userId: "user-1" });
    expect(snap.state).toBe("offline_lease_unverified");
    expect(snap.capabilities).toEqual({
      canCapture: true,
      canProcess: false,
      canEditCloud: false,
      canSubmitProposals: false,
      canRead: true,
    });

    // 3. Online lease acquired -> full read/write + organizer capabilities
    snap = sm.onLeaseAcquired({
      leaseId: "lease-1",
      writerGeneration: 3,
      expiresAtIso: "2026-12-09T00:01:00.000Z",
    });
    expect(snap.state).toBe("online_lease_held");
    expect(snap.capabilities).toEqual({
      canCapture: true,
      canProcess: true,
      canEditCloud: true,
      canSubmitProposals: true,
      canRead: true,
    });
    expect(snap.vaultCaptureLeaseStatus).toBe("active_self");

    // 4. Broker goes offline -> offline_lease_unverified (capture continues, processing pauses)
    snap = sm.onBrokerOffline();
    expect(snap.state).toBe("offline_lease_unverified");
    expect(snap.capabilities.canCapture).toBe(true);
    expect(snap.capabilities.canProcess).toBe(false);

    // 5. Confirmed another holder -> BOTH capture and processing stop immediately; read-only
    snap = sm.onAnotherHolderConfirmed({
      holderDeviceId: "mac-2",
      holderDeviceLabel: "Work MacBook",
      writerGeneration: 4,
    });
    expect(snap.state).toBe("confirmed_another_holder");
    expect(snap.holderDeviceLabel).toBe("Work MacBook");
    expect(snap.writerGeneration).toBe(4);
    expect(snap.vaultCaptureLeaseStatus).toBe("superseded_other");
    expect(snap.capabilities).toEqual({
      canCapture: false,
      canProcess: false,
      canEditCloud: false,
      canSubmitProposals: false,
      canRead: true,
    });

    // Subsequent offline notification NEVER clears confirmed_another_holder
    snap = sm.onBrokerOffline();
    expect(snap.state).toBe("confirmed_another_holder");
    expect(snap.capabilities.canCapture).toBe(false);
  });

  it("persists confirmed_another_holder, pause modes, and forced_update across restarts", () => {
    const persistPath = makeStatePath();

    const sm1 = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    sm1.onSignedIn({ userId: "user-1" });
    sm1.onLeaseAcquired({
      leaseId: "lease-10",
      writerGeneration: 5,
      expiresAtIso: "2026-12-09T01:00:00.000Z",
    });
    sm1.setPauseMode("paused_processing");
    sm1.recordProcessedAt("2026-12-09T00:30:00.000Z");

    // Restart 1: online lease is unverified on boot, paused_processing persists
    const sm2 = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    let snap2 = sm2.getSnapshot();
    expect(snap2.pauseMode).toBe("paused_processing");
    expect(snap2.state).toBe("paused_by_user");
    expect(snap2.capabilities.canCapture).toBe(true);
    expect(snap2.capabilities.canProcess).toBe(false);
    expect(snap2.lastProcessedAtIso).toBe("2026-12-09T00:30:00.000Z");

    // Unpause while still offline -> drops to offline_lease_unverified (never optimistically online_lease_held)
    snap2 = sm2.setPauseMode("active");
    expect(snap2.state).toBe("offline_lease_unverified");

    // Confirm another holder + paused_all and restart
    sm2.onAnotherHolderConfirmed({
      holderDeviceId: "mac-2",
      holderDeviceLabel: "Second Mac",
      writerGeneration: 9,
    });
    sm2.setPauseMode("paused_all");

    const sm3 = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    const snap3 = sm3.getSnapshot();
    expect(snap3.state).toBe("confirmed_another_holder");
    expect(snap3.pauseMode).toBe("paused_all");
    expect(snap3.writerGeneration).toBe(9);
    expect(snap3.holderDeviceLabel).toBe("Second Mac");
    expect(snap3.capabilities.canCapture).toBe(false);
    expect(snap3.capabilities.canProcess).toBe(false);

    // Forced update 426 persists across restarts until binary upgrades >= minSupportedVersion
    sm3.onForcedUpdateRequired({
      minSupportedVersion: "0.2.0",
      reason: "Schema migration requires v0.2.0",
    });
    const sm4Old = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.1.1",
      persistPath,
    });
    expect(sm4Old.getSnapshot().state).toBe("forced_update_required");
    expect(sm4Old.getSnapshot().capabilities.canCapture).toBe(false);

    const sm5Upgraded = new LeaseStateMachine({
      deviceId: "mac-1",
      currentBrainVersion: "0.2.0",
      persistPath,
    });
    expect(sm5Upgraded.getSnapshot().forcedUpdate).toBeNull();
    expect(sm5Upgraded.getSnapshot().state).toBe("confirmed_another_holder");
    expect(loadPersistedLeaseState(persistPath)?.forcedUpdate).toBeNull();
  });
});
