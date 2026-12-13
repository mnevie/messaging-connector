import {
  ElectronSafeStorageSecretStore,
  SecretStoreUnavailableError,
  getPlatformKind,
  isElectronRuntime,
  type PlatformKind,
  type SafeStorageLike,
  type SecretStore,
} from "@mnevie/connector-kit/platform";

export const WINDOWS_DPAPI_SECRET_KEYS = [
  "vault_dek_v1",
  "vault_inbox_keys_v1",
  "vault_cloud_backup_password_v1",
  "ai_permissions_enc_key_v1",
] as const;

export interface WindowsStorageBackendLike {
  isAsyncEncryptionAvailable?: () => Promise<boolean> | boolean;
  isEncryptionAvailable?: () => boolean;
  getSelectedStorageBackend?: () => string;
  encryptStringAsync: (plainText: string) => Promise<Buffer>;
  decryptStringAsync: (encrypted: Buffer) => Promise<{
    shouldReEncrypt: boolean;
    result: string;
  }>;
}

export interface WindowsDpapiSecretStoreOptions {
  secretsDir: string;
  platform?: string;
  backend?: WindowsStorageBackendLike;
}

export interface CreatePlatformSecretStoreOptions {
  secretsDir: string;
  platform?: string;
  backend?: WindowsStorageBackendLike;
}

export function normalizePlatformKind(platform?: string): PlatformKind {
  switch (platform) {
    case "win32":
    case "windows":
      return "windows";
    case "darwin":
    case "macos":
      return "macos";
    case "linux":
      return "linux";
    default:
      return platform ? "linux" : getPlatformKind();
  }
}

function adaptBackendToSafeStorageLike(backend: WindowsStorageBackendLike): SafeStorageLike {
  return {
    isAsyncEncryptionAvailable: async () => {
      if (typeof backend.isAsyncEncryptionAvailable === "function") {
        return Boolean(await backend.isAsyncEncryptionAvailable());
      }
      if (typeof backend.isEncryptionAvailable === "function") {
        return Boolean(backend.isEncryptionAvailable());
      }
      return false;
    },
    encryptStringAsync: (plainText: string) => backend.encryptStringAsync(plainText),
    decryptStringAsync: (encrypted: Buffer) => backend.decryptStringAsync(encrypted),
    ...(typeof backend.getSelectedStorageBackend === "function"
      ? { getSelectedStorageBackend: () => backend.getSelectedStorageBackend!() }
      : {}),
  };
}

/**
 * Windows DPAPI key protection adapter wrapping ElectronSafeStorageSecretStore.
 * Enforces Windows platform + strong DPAPI backend verification and refuses any
 * plaintext fallback.
 */
export class WindowsDpapiSecretStore implements SecretStore {
  private readonly platform: PlatformKind;
  private readonly backend?: WindowsStorageBackendLike;
  private readonly inner: ElectronSafeStorageSecretStore;

  constructor(options: WindowsDpapiSecretStoreOptions) {
    this.platform = normalizePlatformKind(options.platform);
    this.backend = options.backend;
    this.inner = new ElectronSafeStorageSecretStore({
      secretsDir: options.secretsDir,
      ...(options.backend ? { safeStorage: adaptBackendToSafeStorageLike(options.backend) } : {}),
    });
  }

  async verifyDpapiAvailable(): Promise<void> {
    if (this.platform !== "windows") {
      throw new SecretStoreUnavailableError(
        `Windows DPAPI secret store requires Windows (received "${this.platform}"); refusing plaintext fallback.`,
      );
    }

    if (this.backend) {
      const available =
        typeof this.backend.isAsyncEncryptionAvailable === "function"
          ? Boolean(await this.backend.isAsyncEncryptionAvailable())
          : typeof this.backend.isEncryptionAvailable === "function"
            ? Boolean(this.backend.isEncryptionAvailable())
            : false;

      if (!available) {
        throw new SecretStoreUnavailableError(
          "Windows DPAPI encryption is unavailable; refusing plaintext secret storage.",
        );
      }

      if (typeof this.backend.getSelectedStorageBackend === "function") {
        const selected = this.backend.getSelectedStorageBackend();
        if (selected === "basic_text" || selected === "unknown") {
          throw new SecretStoreUnavailableError(
            `Windows secret backend "${selected}" does not provide DPAPI encryption; refusing plaintext fallback.`,
          );
        }
      }
      return;
    }

    if (!isElectronRuntime()) {
      throw new SecretStoreUnavailableError(
        "Windows DPAPI secret store requires an Electron runtime; refusing plaintext fallback.",
      );
    }
  }

  filePathFor(key: string): string {
    return (this.inner as unknown as { filePathFor(k: string): string }).filePathFor(key);
  }

  async hasSecret(key: string): Promise<boolean> {
    return await this.inner.hasSecret(key);
  }

  async setSecret(key: string, value: string): Promise<void> {
    await this.verifyDpapiAvailable();
    await this.inner.setSecret(key, value);
  }

  async getSecret(key: string): Promise<string | null> {
    await this.verifyDpapiAvailable();
    return await this.inner.getSecret(key);
  }

  async deleteSecret(key: string): Promise<void> {
    await this.inner.deleteSecret(key);
  }

  async clearAll(): Promise<void> {
    await this.inner.clearAll();
  }
}

export function createPlatformSecretStore(options: CreatePlatformSecretStoreOptions): SecretStore {
  const platform = normalizePlatformKind(options.platform);
  if (platform === "windows") {
    return new WindowsDpapiSecretStore({
      secretsDir: options.secretsDir,
      platform,
      backend: options.backend,
    });
  }
  return new ElectronSafeStorageSecretStore({
    secretsDir: options.secretsDir,
    ...(options.backend ? { safeStorage: adaptBackendToSafeStorageLike(options.backend) } : {}),
  });
}
