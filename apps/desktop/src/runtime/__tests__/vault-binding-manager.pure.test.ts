import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceSwitchController } from "../device-switch-controller.js";
import { VaultBindingManager } from "../vault-binding-manager.js";

describe("VaultBindingManager & DeviceSwitchController (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-vault-bind-"));
    tempDirs.push(dir);
    return dir;
  }

  it("binds an accountless vault 1:1 when account has no conflicting cloud vault and persists to disk", () => {
    const dir = makeTempDir();
    const bindingFilePath = path.join(dir, "vault-binding.json");
    const mgr = new VaultBindingManager({
      bindingFilePath,
      initialVaultId: "vault_local_1",
    });

    expect(mgr.canAccessCurrentVault(null)).toBe(true);
    const res1 = mgr.evaluateSignIn({
      userId: "user_a",
      userLabel: "alice@example.test",
      cloudActiveVaultId: null,
      cloudWriterGeneration: 2,
    });
    expect(res1.status).toBe("bound");
    if (res1.status === "bound") {
      expect(res1.action).toBe("claimed_accountless");
      expect(res1.record.boundUserId).toBe("user_a");
      expect(res1.record.vaultId).toBe("vault_local_1");
      expect(res1.record.writerGeneration).toBe(2);
    }

    // Reload from disk and verify 1:1 binding persists
    const reloaded = new VaultBindingManager({ bindingFilePath });
    expect(reloaded.canAccessCurrentVault("user_a")).toBe(true);
    expect(reloaded.canAccessCurrentVault("user_b")).toBe(false);
    expect(reloaded.canAccessCurrentVault(null)).toBe(false);

    const res2 = reloaded.evaluateSignIn({
      userId: "user_a",
      cloudActiveVaultId: "vault_local_1",
    });
    expect(res2.status).toBe("bound");
    if (res2.status === "bound") {
      expect(res2.action).toBe("already_bound");
    }
  });

  it("detects Case B collision (accountless local vault vs existing cloud vault) and handles all explicit choices", async () => {
    const mgr = new VaultBindingManager({ initialVaultId: "vault_local_anon" });
    const evalRes = mgr.evaluateSignIn({
      userId: "user_a",
      userLabel: "alice@example.test",
      cloudActiveVaultId: "vault_cloud_existing",
    });
    expect(evalRes.status).toBe("collision");
    if (evalRes.status !== "collision") return;

    expect(evalRes.collision.collisionKind).toBe("accountless_with_existing_cloud_vault");
    expect(evalRes.collision.allowedChoices).toEqual([
      "merge_into_account",
      "archive_and_create_new",
      "switch_to_cloud_device",
      "cancel",
    ]);
    expect(mgr.canAccessCurrentVault("user_a")).toBe(false);

    // Cancel leaves vault unbound and unlocked for Case B (accountless local vault)
    const cancelRes = await mgr.resolveCollision("cancel");
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.record.boundUserId).toBeNull();
    expect(cancelRes.record.vaultLocked).toBe(false);
    expect(cancelRes.record.vaultId).toBe("vault_local_anon");

    // Re-evaluate and test merge_into_account
    mgr.evaluateSignIn({
      userId: "user_a",
      cloudActiveVaultId: "vault_cloud_existing",
    });
    const mergeRes = await mgr.resolveCollision("merge_into_account");
    expect(mergeRes.resolved).toBe(true);
    expect(mergeRes.record.boundUserId).toBe("user_a");
    expect(mergeRes.record.pendingMergeUpload).toBe(true);
    expect(mergeRes.record.vaultId).toBe("vault_local_anon");

    // Fresh accountless manager testing switch_to_cloud_device archives local vault without deleting
    const mgr2 = new VaultBindingManager({ initialVaultId: "vault_anon_2" });
    mgr2.evaluateSignIn({
      userId: "user_a",
      cloudActiveVaultId: "vault_cloud_existing",
    });
    const switchRes = await mgr2.resolveCollision("switch_to_cloud_device");
    expect(switchRes.resolved).toBe(true);
    expect(switchRes.record.vaultId).toBe("vault_cloud_existing");
    expect(switchRes.record.boundUserId).toBe("user_a");
    expect(switchRes.archivedProfile?.vaultId).toBe("vault_anon_2");
    expect(switchRes.archivedProfile?.reason).toBe("device_switch");
  });

  it("blocks Account B from opening Account A bound vault (Case C) and supports safe profile archiving", async () => {
    const dir = makeTempDir();
    const bindingFilePath = path.join(dir, "vault-binding.json");
    const archivedCalls: string[] = [];

    const mgr = new VaultBindingManager({
      bindingFilePath,
      initialVaultId: "vault_alice",
      archiveLocalVaultFiles: async ({ vaultId, archiveId }) => {
        archivedCalls.push(`${vaultId}:${archiveId}`);
        return path.join(dir, "archived-vaults", `${vaultId}-${archiveId}`);
      },
    });
    mgr.evaluateSignIn({
      userId: "user_alice",
      userLabel: "alice@example.test",
      cloudActiveVaultId: null,
    });

    // User Bob signs into the shared Mac
    const bobEval = mgr.evaluateSignIn({
      userId: "user_bob",
      userLabel: "bob@example.test",
      cloudActiveVaultId: null,
    });
    expect(bobEval.status).toBe("collision");
    if (bobEval.status !== "collision") return;

    expect(bobEval.collision.collisionKind).toBe("bound_to_different_account");
    expect(bobEval.collision.allowedChoices).toEqual(["archive_and_create_new", "cancel"]);
    expect(mgr.canAccessCurrentVault("user_bob")).toBe(false);
    expect(mgr.canAccessCurrentVault("user_alice")).toBe(false);

    // Merging Account A into Account B is strictly rejected
    await expect(mgr.resolveCollision("merge_into_account")).rejects.toThrow(/not permitted/);

    // Archiving Account A vault and creating fresh vault for Bob succeeds cleanly
    const resolved = await mgr.resolveCollision("archive_and_create_new");
    expect(resolved.resolved).toBe(true);
    expect(resolved.record.boundUserId).toBe("user_bob");
    expect(resolved.record.vaultId).not.toBe("vault_alice");
    expect(resolved.archivedProfile?.previousBoundUserId).toBe("user_alice");
    expect(archivedCalls).toHaveLength(1);
    expect(mgr.canAccessCurrentVault("user_bob")).toBe(true);
  });

  it("enforces guided second-device switch with read-only lock, stranded evidence warning, and writerGeneration bump", async () => {
    let acquiredGen = 0;
    const ctrl = new DeviceSwitchController({
      acquireCloudAuthorityAndLease: async ({ expectedMinGeneration }) => {
        acquiredGen = expectedMinGeneration;
        return { writerGeneration: expectedMinGeneration };
      },
    });

    const prompt = ctrl.evaluate({
      leaseStatus: "superseded_other",
      localVaultId: "vault_mac_2",
      localWriterGeneration: 3,
      cloudActiveVaultId: "vault_mac_1",
      cloudWriterGeneration: 5,
      currentHolderDeviceLabel: "MacBook Pro (Work)",
      currentHolderLastActiveAtIso: "2026-12-08T10:00:00.000Z",
      strandedOfflineEvidenceCount: 14,
    });

    expect(prompt.required).toBe(true);
    expect(prompt.readOnlyMode).toBe(true);
    expect(prompt.reason).toBe("confirmed_another_holder");
    expect(prompt.strandedOfflineEvidenceCount).toBe(14);
    expect(prompt.warningMessage).toContain("14 local message(s)");
    expect(prompt.warningMessage).toContain("MacBook Pro (Work)");

    // Cannot switch without explicit confirmation of stranded evidence warning
    await expect(
      ctrl.confirmSwitchToThisDevice({
        localVaultId: "vault_mac_2",
        confirmStrandedEvidenceWarning: false,
      }),
    ).rejects.toThrow(/confirmStrandedEvidenceWarning=true/);

    const switched = await ctrl.confirmSwitchToThisDevice({
      localVaultId: "vault_mac_2",
      confirmStrandedEvidenceWarning: true,
    });
    expect(switched.switched).toBe(true);
    expect(switched.newWriterGeneration).toBe(6);
    expect(acquiredGen).toBe(6);
    expect(switched.readOnlyMode).toBe(false);
    expect(switched.strandedEvidenceNote).toContain("14 stranded offline item(s)");
  });
});
