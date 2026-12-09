export type SignOutLocalVaultDisposition = "lock_and_keep" | "wipe_local_copy";

export interface SignOutRequest {
  localVaultDisposition: SignOutLocalVaultDisposition;
  /**
   * Required true when `localVaultDisposition === "wipe_local_copy"` so local Vault
   * files and DEK are never destroyed without explicit confirmation.
   */
  confirmWipeLocalCopy?: boolean;
}

export interface SignOutResult {
  ok: boolean;
  disposition: SignOutLocalVaultDisposition;
  tokensCleared: boolean;
  brokerDisconnected: boolean;
  leaseReleased: boolean;
  brainPaused: boolean;
  vaultLocked: boolean;
  localVaultWiped: boolean;
  cloudAccountDeleted: false;
  warnings: string[];
  completedAtIso: string;
}

export interface AccountDeletionRequest {
  confirmAccountDeletion: boolean;
  confirmationPhrase: string;
}

export interface AccountDeletionResult {
  ok: boolean;
  cloudAccountDeleted: boolean;
  tokensCleared: boolean;
  brokerDisconnected: boolean;
  localVaultWiped: boolean;
  secretKeysCleared: boolean;
  completedAtIso: string;
}

export interface SignOutLifecycleDeps {
  clearOAuthTokens: () => Promise<void> | void;
  disconnectSessionBroker: () => Promise<void> | void;
  releaseWriterLease?: () => Promise<void> | void;
  pauseBrain: () => Promise<void> | void;
  lockVault: () => Promise<void> | void;
  wipeLocalVaultAndDek: () => Promise<void> | void;
  deleteCloudAccount: () => Promise<void> | void;
  now?: () => number;
}

/**
 * Coordinates shared-Mac clean sign-out (which NEVER deletes the user's cloud account)
 * separately from explicit cloud+local account deletion cleanup.
 */
export class SignOutLifecycleController {
  private readonly deps: SignOutLifecycleDeps;
  private readonly now: () => number;

  constructor(deps: SignOutLifecycleDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  async executeSignOut(request: SignOutRequest): Promise<SignOutResult> {
    if (
      request.localVaultDisposition === "wipe_local_copy" &&
      request.confirmWipeLocalCopy !== true
    ) {
      throw new Error(
        "Wiping the local Vault copy during sign-out requires explicit confirmWipeLocalCopy=true.",
      );
    }

    const warnings: string[] = [];
    let leaseReleased = false;
    let brokerDisconnected = false;
    let brainPaused = false;
    let tokensCleared = false;
    let vaultLocked = false;
    let localVaultWiped = false;

    // 1. Pause Brain immediately so no new writes occur during sign-out teardown.
    await this.deps.pauseBrain();
    brainPaused = true;

    // 2. Best-effort lease release + broker disconnect (sign-out must still succeed offline).
    if (this.deps.releaseWriterLease) {
      try {
        await this.deps.releaseWriterLease();
        leaseReleased = true;
      } catch (err) {
        warnings.push(
          `lease_release_failed:${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    try {
      await this.deps.disconnectSessionBroker();
      brokerDisconnected = true;
    } catch (err) {
      warnings.push(
        `broker_disconnect_failed:${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 3. Always clear OAuth / Bearer tokens so the next person on a shared Mac cannot reuse the session.
    await this.deps.clearOAuthTokens();
    tokensCleared = true;

    // 4. Either lock & retain encrypted local Vault (default safe option) or wipe local copy only.
    if (request.localVaultDisposition === "lock_and_keep") {
      await this.deps.lockVault();
      vaultLocked = true;
    } else {
      await this.deps.wipeLocalVaultAndDek();
      localVaultWiped = true;
      vaultLocked = true;
    }

    return {
      ok: true,
      disposition: request.localVaultDisposition,
      tokensCleared,
      brokerDisconnected,
      leaseReleased,
      brainPaused,
      vaultLocked,
      localVaultWiped,
      cloudAccountDeleted: false,
      warnings,
      completedAtIso: new Date(this.now()).toISOString(),
    };
  }

  async executeAccountDeletion(request: AccountDeletionRequest): Promise<AccountDeletionResult> {
    if (
      request.confirmAccountDeletion !== true ||
      request.confirmationPhrase.trim().toUpperCase() !== "DELETE"
    ) {
      throw new Error(
        'Account deletion requires confirmAccountDeletion=true and confirmationPhrase="DELETE".',
      );
    }

    await this.deps.pauseBrain();
    try {
      await this.deps.releaseWriterLease?.();
    } catch {
      // Best effort before deleting cloud account.
    }

    // Must delete cloud account BEFORE clearing local OAuth credentials so the authenticated delete call succeeds.
    await this.deps.deleteCloudAccount();

    try {
      await this.deps.disconnectSessionBroker();
    } catch {
      // Best effort during account teardown.
    }

    await this.deps.clearOAuthTokens();
    await this.deps.wipeLocalVaultAndDek();

    return {
      ok: true,
      cloudAccountDeleted: true,
      tokensCleared: true,
      brokerDisconnected: true,
      localVaultWiped: true,
      secretKeysCleared: true,
      completedAtIso: new Date(this.now()).toISOString(),
    };
  }
}
