import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ElectronSafeStorageSecretStore,
  SecretDecryptionError,
  SecretStoreUnavailableError,
} from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import {
  WINDOWS_DPAPI_SECRET_KEYS,
  WindowsDpapiSecretStore,
  createPlatformSecretStore,
  type WindowsStorageBackendLike,
} from "../windows-dpapi-store.js";

function createMockDpapiBackend(options: {
  available?: boolean;
  useSyncFallbackOnly?: boolean;
  selectedBackend?: string;
  shouldReEncrypt?: boolean;
} = {}): WindowsStorageBackendLike {
  const dpapiKey = crypto.randomBytes(32);
  const available = options.available ?? true;

  const backend: WindowsStorageBackendLike = {
    ...(options.useSyncFallbackOnly
      ? { isEncryptionAvailable: () => available }
      : { isAsyncEncryptionAvailable: async () => available }),
    ...(options.selectedBackend !== undefined
      ? { getSelectedStorageBackend: () => options.selectedBackend! }
      : {}),
    async encryptStringAsync(plainText: string): Promise<Buffer> {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", dpapiKey, iv);
      const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from("DPAPI1"), iv, tag, body]);
    },
    async decryptStringAsync(encrypted: Buffer): Promise<{
      shouldReEncrypt: boolean;
      result: string;
    }> {
      const header = encrypted.subarray(0, 6).toString("utf8");
      if (header !== "DPAPI1") {
        throw new Error("Invalid DPAPI blob header");
      }
      const iv = encrypted.subarray(6, 18);
      const tag = encrypted.subarray(18, 34);
      const body = encrypted.subarray(34);
      const decipher = crypto.createDecipheriv("aes-256-gcm", dpapiKey, iv);
      decipher.setAuthTag(tag);
      const result = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      return {
        shouldReEncrypt: options.shouldReEncrypt ?? false,
        result,
      };
    },
  };
  return backend;
}

describe("WindowsDpapiSecretStore & createPlatformSecretStore (pure-TS)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "mnevie-win-dpapi-"): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("round-trips vault_dek_v1, vault_inbox_keys_v1, and ai_permissions_enc_key_v1 encrypted on disk with atomic writes and zeroed-shred deletion", async () => {
    const secretsDir = path.join(makeTempDir(), "secrets");
    const backend = createMockDpapiBackend({
      available: true,
      selectedBackend: "dpapi",
    });
    const store = createPlatformSecretStore({
      secretsDir,
      platform: "win32",
      backend,
    });
    expect(store).toBeInstanceOf(WindowsDpapiSecretStore);

    const testValues: Record<(typeof WINDOWS_DPAPI_SECRET_KEYS)[number], string> = {
      vault_dek_v1: "a".repeat(64),
      vault_inbox_keys_v1: JSON.stringify({
        privateKeyPem: "MOCK-PRIVATE-PEM",
        publicKeyPem: "MOCK-PUBLIC-PEM",
      }),
      vault_cloud_backup_password_v1: "mock-cloud-backup-passphrase",
      ai_permissions_enc_key_v1: "b".repeat(64),
    };

    for (const key of WINDOWS_DPAPI_SECRET_KEYS) {
      const value = testValues[key];
      await store.setSecret(key, value);
      expect(await store.hasSecret(key)).toBe(true);
      expect(await store.getSecret(key)).toBe(value);

      // Verify ciphertext on disk contains no plaintext and no lingering .tmp files remain.
      const files = fs.readdirSync(secretsDir);
      expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
      const targetPath = (store as WindowsDpapiSecretStore).filePathFor(key);
      const rawBytes = fs.readFileSync(targetPath);
      expect(rawBytes.toString("utf8")).not.toContain(value);
      expect(rawBytes.subarray(0, 6).toString("utf8")).toBe("DPAPI1");
    }

    // Zeroed-shred deletion removes the single secret cleanly.
    await store.deleteSecret("ai_permissions_enc_key_v1");
    expect(await store.hasSecret("ai_permissions_enc_key_v1")).toBe(false);
    expect(await store.getSecret("ai_permissions_enc_key_v1")).toBeNull();
    expect(await store.hasSecret("vault_dek_v1")).toBe(true);

    // clearAll shreds and removes all remaining secret files.
    await store.clearAll();
    expect(await store.hasSecret("vault_dek_v1")).toBe(false);
    expect(await store.hasSecret("vault_inbox_keys_v1")).toBe(false);
    expect(fs.readdirSync(secretsDir)).toEqual([]);
  });

  it("supports isEncryptionAvailable() sync fallback check when isAsyncEncryptionAvailable() is absent", async () => {
    const secretsDir = path.join(makeTempDir(), "secrets");
    const store = new WindowsDpapiSecretStore({
      secretsDir,
      platform: "win32",
      backend: createMockDpapiBackend({
        available: true,
        useSyncFallbackOnly: true,
      }),
    });

    await store.setSecret("vault_dek_v1", "c".repeat(64));
    expect(await store.getSecret("vault_dek_v1")).toBe("c".repeat(64));
  });

  it("refuses plaintext fallback when DPAPI is unavailable, platform is non-Windows, or backend is basic_text/unknown", async () => {
    const secretsDir = path.join(makeTempDir(), "secrets");

    // 1. Unavailable DPAPI
    const unavailableStore = new WindowsDpapiSecretStore({
      secretsDir,
      platform: "win32",
      backend: createMockDpapiBackend({ available: false }),
    });
    await expect(unavailableStore.setSecret("vault_dek_v1", "d".repeat(64))).rejects.toBeInstanceOf(
      SecretStoreUnavailableError,
    );
    expect(fs.existsSync(secretsDir)).toBe(false);

    // 2. Weak/unknown backend names rejected
    for (const badBackend of ["basic_text", "unknown"] as const) {
      const weakStore = new WindowsDpapiSecretStore({
        secretsDir,
        platform: "win32",
        backend: createMockDpapiBackend({ available: true, selectedBackend: badBackend }),
      });
      await expect(weakStore.setSecret("vault_dek_v1", "d".repeat(64))).rejects.toBeInstanceOf(
        SecretStoreUnavailableError,
      );
    }

    // 3. Non-Windows platform rejected by WindowsDpapiSecretStore
    const nonWinStore = new WindowsDpapiSecretStore({
      secretsDir,
      platform: "darwin",
      backend: createMockDpapiBackend({ available: true }),
    });
    await expect(nonWinStore.setSecret("vault_dek_v1", "d".repeat(64))).rejects.toBeInstanceOf(
      SecretStoreUnavailableError,
    );

    // 4. Without Electron or backend override on Windows, refuses plaintext fallback
    const headlessNoElectronStore = createPlatformSecretStore({
      secretsDir,
      platform: "win32",
    });
    await expect(
      headlessNoElectronStore.setSecret("vault_dek_v1", "d".repeat(64)),
    ).rejects.toBeInstanceOf(SecretStoreUnavailableError);
  });

  it("re-encrypts when shouldReEncrypt=true and surfaces SecretDecryptionError on tampered ciphertext", async () => {
    const secretsDir = path.join(makeTempDir(), "secrets");
    let encryptCount = 0;
    const baseBackend = createMockDpapiBackend({
      available: true,
      shouldReEncrypt: true,
    });
    const countingBackend: WindowsStorageBackendLike = {
      ...baseBackend,
      async encryptStringAsync(plainText: string) {
        encryptCount += 1;
        return await baseBackend.encryptStringAsync(plainText);
      },
    };

    const store = new WindowsDpapiSecretStore({
      secretsDir,
      platform: "win32",
      backend: countingBackend,
    });

    await store.setSecret("vault_dek_v1", "e".repeat(64));
    expect(encryptCount).toBe(1);
    expect(await store.getSecret("vault_dek_v1")).toBe("e".repeat(64));
    expect(encryptCount).toBe(2);

    // Tamper ciphertext on disk -> SecretDecryptionError
    const filePath = store.filePathFor("vault_dek_v1");
    fs.writeFileSync(filePath, Buffer.from("corrupted-bytes"));
    await expect(store.getSecret("vault_dek_v1")).rejects.toBeInstanceOf(SecretDecryptionError);
  });

  it("createPlatformSecretStore returns ElectronSafeStorageSecretStore on macOS/Linux", () => {
    const secretsDir = path.join(makeTempDir(), "secrets");
    const macStore = createPlatformSecretStore({
      secretsDir,
      platform: "darwin",
      backend: createMockDpapiBackend({ available: true }),
    });
    expect(macStore).toBeInstanceOf(ElectronSafeStorageSecretStore);
  });
});
