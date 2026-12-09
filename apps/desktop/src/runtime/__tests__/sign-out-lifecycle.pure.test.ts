import { describe, expect, it, vi } from "vitest";
import { SignOutLifecycleController } from "../sign-out-lifecycle.js";

describe("SignOutLifecycleController (pure-TS)", () => {
  it("performs shared-Mac sign-out (lock_and_keep) clearing OAuth tokens without deleting cloud account or local Vault", async () => {
    const events: string[] = [];
    const ctrl = new SignOutLifecycleController({
      clearOAuthTokens: async () => {
        events.push("clear_tokens");
      },
      disconnectSessionBroker: async () => {
        events.push("disconnect_broker");
      },
      releaseWriterLease: async () => {
        events.push("release_lease");
      },
      pauseBrain: async () => {
        events.push("pause_brain");
      },
      lockVault: async () => {
        events.push("lock_vault");
      },
      wipeLocalVaultAndDek: async () => {
        events.push("wipe_local");
      },
      deleteCloudAccount: async () => {
        events.push("delete_cloud_account");
      },
    });

    const res = await ctrl.executeSignOut({ localVaultDisposition: "lock_and_keep" });
    expect(res.ok).toBe(true);
    expect(res.tokensCleared).toBe(true);
    expect(res.brokerDisconnected).toBe(true);
    expect(res.leaseReleased).toBe(true);
    expect(res.brainPaused).toBe(true);
    expect(res.vaultLocked).toBe(true);
    expect(res.localVaultWiped).toBe(false);
    expect(res.cloudAccountDeleted).toBe(false);
    expect(events).toEqual([
      "pause_brain",
      "release_lease",
      "disconnect_broker",
      "clear_tokens",
      "lock_vault",
    ]);
    expect(events).not.toContain("delete_cloud_account");
    expect(events).not.toContain("wipe_local");
  });

  it("requires explicit confirmation to wipe local Vault copy on sign-out and still preserves cloud account", async () => {
    const deleteCloudSpy = vi.fn();
    const wipeLocalSpy = vi.fn();
    const clearTokensSpy = vi.fn();

    const ctrl = new SignOutLifecycleController({
      clearOAuthTokens: clearTokensSpy,
      disconnectSessionBroker: () => {},
      pauseBrain: () => {},
      lockVault: () => {},
      wipeLocalVaultAndDek: wipeLocalSpy,
      deleteCloudAccount: deleteCloudSpy,
    });

    await expect(
      ctrl.executeSignOut({ localVaultDisposition: "wipe_local_copy" }),
    ).rejects.toThrow(/confirmWipeLocalCopy=true/);
    expect(wipeLocalSpy).not.toHaveBeenCalled();

    const res = await ctrl.executeSignOut({
      localVaultDisposition: "wipe_local_copy",
      confirmWipeLocalCopy: true,
    });
    expect(res.localVaultWiped).toBe(true);
    expect(res.cloudAccountDeleted).toBe(false);
    expect(wipeLocalSpy).toHaveBeenCalledTimes(1);
    expect(clearTokensSpy).toHaveBeenCalledTimes(1);
    expect(deleteCloudSpy).not.toHaveBeenCalled();
  });

  it("completes offline sign-out even when lease release or broker disconnect fails", async () => {
    const clearTokensSpy = vi.fn();
    const lockVaultSpy = vi.fn();
    const ctrl = new SignOutLifecycleController({
      clearOAuthTokens: clearTokensSpy,
      disconnectSessionBroker: async () => {
        throw new Error("network_offline");
      },
      releaseWriterLease: async () => {
        throw new Error("broker_unreachable");
      },
      pauseBrain: () => {},
      lockVault: lockVaultSpy,
      wipeLocalVaultAndDek: () => {},
      deleteCloudAccount: () => {},
    });

    const res = await ctrl.executeSignOut({ localVaultDisposition: "lock_and_keep" });
    expect(res.ok).toBe(true);
    expect(res.tokensCleared).toBe(true);
    expect(res.vaultLocked).toBe(true);
    expect(res.leaseReleased).toBe(false);
    expect(res.brokerDisconnected).toBe(false);
    expect(res.warnings).toHaveLength(2);
    expect(clearTokensSpy).toHaveBeenCalledTimes(1);
    expect(lockVaultSpy).toHaveBeenCalledTimes(1);
  });

  it("executes cloud account deletion before clearing OAuth tokens and wipes local Vault & keys", async () => {
    const order: string[] = [];
    const ctrl = new SignOutLifecycleController({
      clearOAuthTokens: () => {
        order.push("clear_tokens");
      },
      disconnectSessionBroker: () => {
        order.push("disconnect_broker");
      },
      pauseBrain: () => {
        order.push("pause_brain");
      },
      lockVault: () => {
        order.push("lock_vault");
      },
      wipeLocalVaultAndDek: () => {
        order.push("wipe_local_vault_and_dek");
      },
      deleteCloudAccount: () => {
        order.push("delete_cloud_account");
      },
    });

    await expect(
      ctrl.executeAccountDeletion({
        confirmAccountDeletion: true,
        confirmationPhrase: "NOPE",
      }),
    ).rejects.toThrow(/DELETE/);

    const res = await ctrl.executeAccountDeletion({
      confirmAccountDeletion: true,
      confirmationPhrase: "DELETE",
    });
    expect(res.ok).toBe(true);
    expect(res.cloudAccountDeleted).toBe(true);
    expect(res.localVaultWiped).toBe(true);
    expect(res.secretKeysCleared).toBe(true);
    expect(order.indexOf("delete_cloud_account")).toBeLessThan(order.indexOf("clear_tokens"));
    expect(order).toContain("wipe_local_vault_and_dek");
  });
});
