import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SecretStoreUnavailableError,
  getPlatformKind,
  isElectronRuntime,
  type PlatformKind,
  type SecretStore,
} from "@mnevie/connector-kit/platform";
import {
  WindowsDpapiSecretStore,
  type WindowsStorageBackendLike,
} from "./windows-dpapi-store.js";

export type KeyProviderKind =
  | "macos_keychain"
  | "windows_dpapi"
  | "linux_systemd_credential"
  | "docker_keyfile";

export interface SecretScope {
  installationId: string;
  profileId: string;
  purpose: string;
  version: number;
}

export interface WrappedSecretEnvelope {
  format: "mnevie-wrapped-v1";
  provider: KeyProviderKind;
  keyVersion: number;
  installationId: string;
  profileId: string;
  purpose: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
}

export interface RotationJournalRecord {
  version: 1;
  status: "in_progress" | "committed" | "rolled_back";
  fromVersion: number;
  toVersion: number;
  startedAtIso: string;
  verifiedAtIso?: string;
  completedAtIso?: string;
}

export interface RotateWrappingKeyOptions {
  newMasterKey: Buffer;
  newKeyVersion: number;
  journalPath: string;
  secretsDir: string;
  installationId: string;
  profileId: string;
  /** Optional hook to verify reopen (e.g. SQLite vault reopen check) before retiring old key. */
  verifyReopen?: (reopenedSecrets: ReadonlyMap<string, Buffer>) => Promise<boolean> | boolean;
  now?: () => number;
}

export interface RotateWrappingKeyResult {
  rotated: boolean;
  fromVersion: number;
  toVersion: number;
  reWrappedKeys: string[];
  journalPath: string;
}

export class KeyProviderError extends SecretStoreUnavailableError {
  readonly reasonCode: string;

  constructor(reasonCode: string, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "KeyProviderError";
    this.reasonCode = reasonCode;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface KeyProvider {
  readonly kind: KeyProviderKind;
  readonly keyVersion: number;
  isAvailable(): Promise<boolean>;
  wrapSecret(scope: SecretScope, plaintext: Buffer | string): Promise<WrappedSecretEnvelope>;
  unwrapSecret(scope: SecretScope, envelope: WrappedSecretEnvelope): Promise<Buffer>;
  rotateWrappingKey(options: RotateWrappingKeyOptions): Promise<RotateWrappingKeyResult>;
}

function buildScopeAad(scope: SecretScope): Buffer {
  return Buffer.from(
    JSON.stringify([
      "mnevie-key-wrap-v1",
      scope.installationId,
      scope.profileId,
      scope.purpose,
      scope.version,
    ]),
    "utf8",
  );
}

function deriveScopedWrappingKey(masterKey: Buffer, scope: SecretScope, keyVersion: number): Buffer {
  const salt = Buffer.from(`mnevie-salt-v1:${scope.installationId}:${keyVersion}`, "utf8");
  const info = Buffer.from(
    `mnevie-hkdf-v1:${scope.installationId}:${scope.profileId}:${scope.purpose}:${scope.version}:kv${keyVersion}`,
    "utf8",
  );
  const derived = crypto.hkdfSync("sha256", masterKey, salt, info, 32);
  return Buffer.from(derived);
}

function wrapWithMasterKey(
  provider: KeyProviderKind,
  masterKey: Buffer,
  keyVersion: number,
  scope: SecretScope,
  plaintext: Buffer | string,
): WrappedSecretEnvelope {
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
  const subKey = deriveScopedWrappingKey(masterKey, scope, keyVersion);
  try {
    const iv = crypto.randomBytes(12);
    const aad = buildScopeAad(scope);
    const cipher = crypto.createCipheriv("aes-256-gcm", subKey, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      format: "mnevie-wrapped-v1",
      provider,
      keyVersion,
      installationId: scope.installationId,
      profileId: scope.profileId,
      purpose: scope.purpose,
      ivB64: iv.toString("base64"),
      authTagB64: authTag.toString("base64"),
      ciphertextB64: encrypted.toString("base64"),
    };
  } finally {
    subKey.fill(0);
  }
}

function unwrapWithMasterKey(
  masterKey: Buffer,
  scope: SecretScope,
  envelope: WrappedSecretEnvelope,
): Buffer {
  if (envelope.format !== "mnevie-wrapped-v1") {
    throw new KeyProviderError("invalid_envelope_format", "Unsupported wrapped secret format.");
  }
  if (
    envelope.installationId !== scope.installationId ||
    envelope.profileId !== scope.profileId ||
    envelope.purpose !== scope.purpose
  ) {
    throw new KeyProviderError(
      "secret_scope_mismatch",
      `Wrapped secret scope mismatch for profile "${scope.profileId}" / purpose "${scope.purpose}".`,
    );
  }
  const subKey = deriveScopedWrappingKey(masterKey, scope, envelope.keyVersion);
  try {
    const iv = Buffer.from(envelope.ivB64, "base64");
    const authTag = Buffer.from(envelope.authTagB64, "base64");
    const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", subKey, iv, { authTagLength: 16 });
    decipher.setAAD(buildScopeAad(scope));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw new KeyProviderError(
      "secret_unwrap_failed",
      `Failed to unwrap secret for "${scope.purpose}": authentication tag or key mismatch.`,
      { cause: err },
    );
  } finally {
    subKey.fill(0);
  }
}

function writeFileAtomic0600(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.writeFileSync(tmp, contents, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function parseMasterKeyMaterial(raw: string, sourceLabel: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const asB64 = Buffer.from(trimmed, "base64");
  if (asB64.byteLength >= 32 && asB64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return asB64.subarray(0, 32);
  }
  if (Buffer.byteLength(trimmed, "utf8") >= 32) {
    return crypto.createHash("sha256").update(trimmed, "utf8").digest();
  }
  throw new KeyProviderError(
    "invalid_master_key_material",
    `Master key material from ${sourceLabel} must be at least 32 bytes (64 hex chars or 32-byte base64).`,
  );
}

abstract class BaseMasterKeyProvider implements KeyProvider {
  abstract readonly kind: KeyProviderKind;
  protected currentKeyVersion: number;

  constructor(initialKeyVersion = 1) {
    this.currentKeyVersion = Math.max(1, initialKeyVersion);
  }

  get keyVersion(): number {
    return this.currentKeyVersion;
  }

  abstract isAvailable(): Promise<boolean>;
  protected abstract loadMasterKey(version?: number): Promise<Buffer>;
  protected abstract persistMasterKey(newKey: Buffer, newVersion: number): Promise<void>;

  async wrapSecret(scope: SecretScope, plaintext: Buffer | string): Promise<WrappedSecretEnvelope> {
    const masterKey = await this.loadMasterKey(this.currentKeyVersion);
    try {
      return wrapWithMasterKey(this.kind, masterKey, this.currentKeyVersion, scope, plaintext);
    } finally {
      masterKey.fill(0);
    }
  }

  async unwrapSecret(scope: SecretScope, envelope: WrappedSecretEnvelope): Promise<Buffer> {
    const masterKey = await this.loadMasterKey(envelope.keyVersion);
    try {
      return unwrapWithMasterKey(masterKey, scope, envelope);
    } finally {
      masterKey.fill(0);
    }
  }

  async rotateWrappingKey(options: RotateWrappingKeyOptions): Promise<RotateWrappingKeyResult> {
    const nowFn = options.now ?? (() => Date.now());
    if (options.newMasterKey.byteLength < 32) {
      throw new KeyProviderError(
        "invalid_master_key_material",
        "New master key must be at least 32 bytes.",
      );
    }
    if (options.newKeyVersion <= this.currentKeyVersion) {
      throw new KeyProviderError(
        "invalid_key_rotation_version",
        `New key version (${options.newKeyVersion}) must exceed current version (${this.currentKeyVersion}).`,
      );
    }

    const fromVersion = this.currentKeyVersion;
    const toVersion = options.newKeyVersion;
    const journal: RotationJournalRecord = {
      version: 1,
      status: "in_progress",
      fromVersion,
      toVersion,
      startedAtIso: new Date(nowFn()).toISOString(),
    };
    writeFileAtomic0600(options.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

    const oldMasterKey = await this.loadMasterKey(fromVersion);
    const reWrappedEntries = new Map<string, { filePath: string; envelope: WrappedSecretEnvelope }>();
    const reopenedPlaintexts = new Map<string, Buffer>();

    try {
      if (fs.existsSync(options.secretsDir)) {
        for (const entry of fs.readdirSync(options.secretsDir)) {
          if (!entry.endsWith(".wrapped.json")) continue;
          const filePath = path.join(options.secretsDir, entry);
          const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as WrappedSecretEnvelope;
          const scope: SecretScope = {
            installationId: options.installationId,
            profileId: options.profileId,
            purpose: raw.purpose,
            version: 1,
          };
          const plaintext = unwrapWithMasterKey(oldMasterKey, scope, raw);
          const nextEnvelope = wrapWithMasterKey(
            this.kind,
            options.newMasterKey,
            toVersion,
            scope,
            plaintext,
          );
          // Verify immediate unwrap under the new master key before committing anything.
          const verified = unwrapWithMasterKey(options.newMasterKey, scope, nextEnvelope);
          if (!crypto.timingSafeEqual(plaintext, verified)) {
            verified.fill(0);
            plaintext.fill(0);
            throw new KeyProviderError(
              "key_rotation_verification_failed",
              `Re-wrapped secret "${raw.purpose}" failed verification before commit.`,
            );
          }
          verified.fill(0);
          reopenedPlaintexts.set(raw.purpose, plaintext);
          reWrappedEntries.set(raw.purpose, { filePath, envelope: nextEnvelope });
        }
      }

      if (options.verifyReopen) {
        const ok = await options.verifyReopen(reopenedPlaintexts);
        if (!ok) {
          throw new KeyProviderError(
            "key_rotation_reopen_failed",
            "Vault reopen verification failed under rotated wrapping key; rolling back.",
          );
        }
      }

      journal.verifiedAtIso = new Date(nowFn()).toISOString();
      writeFileAtomic0600(options.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

      // Persist new master key and atomically replace wrapped secret files only AFTER verification passes.
      await this.persistMasterKey(options.newMasterKey, toVersion);
      for (const { filePath, envelope } of reWrappedEntries.values()) {
        writeFileAtomic0600(filePath, `${JSON.stringify(envelope, null, 2)}\n`);
      }

      this.currentKeyVersion = toVersion;
      journal.status = "committed";
      journal.completedAtIso = new Date(nowFn()).toISOString();
      writeFileAtomic0600(options.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

      return {
        rotated: true,
        fromVersion,
        toVersion,
        reWrappedKeys: Array.from(reWrappedEntries.keys()).sort(),
        journalPath: options.journalPath,
      };
    } catch (err) {
      journal.status = "rolled_back";
      journal.completedAtIso = new Date(nowFn()).toISOString();
      writeFileAtomic0600(options.journalPath, `${JSON.stringify(journal, null, 2)}\n`);
      throw err;
    } finally {
      oldMasterKey.fill(0);
      for (const buf of reopenedPlaintexts.values()) {
        buf.fill(0);
      }
    }
  }
}

// ============================================================================
// 1. macOS Keychain Provider (launchd / desktop daemon)
// ============================================================================

export type SecurityCliRunner = (args: readonly string[]) => string;

export interface MacOsKeychainKeyProviderOptions {
  serviceName?: string;
  accountName?: string;
  platform?: PlatformKind;
  allowProvisionNewKey?: boolean;
  existingVaultDataPaths?: readonly string[];
  execSecurity?: SecurityCliRunner;
}

export class MacOsKeychainKeyProvider extends BaseMasterKeyProvider {
  readonly kind: KeyProviderKind = "macos_keychain";
  private readonly serviceName: string;
  private readonly accountName: string;
  private readonly platform: PlatformKind;
  private readonly allowProvisionNewKey: boolean;
  private readonly existingVaultDataPaths: readonly string[];
  private readonly execSecurity: SecurityCliRunner;

  constructor(options: MacOsKeychainKeyProviderOptions = {}) {
    super(1);
    this.serviceName = options.serviceName ?? "com.mnevie.brain.master-key";
    this.accountName = options.accountName ?? "default";
    this.platform = options.platform ?? getPlatformKind();
    this.allowProvisionNewKey = options.allowProvisionNewKey ?? false;
    this.existingVaultDataPaths = options.existingVaultDataPaths ?? [];
    this.execSecurity =
      options.execSecurity ??
      ((args) =>
        execFileSync("/usr/bin/security", [...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }));
  }

  private hasExistingData(): boolean {
    return this.existingVaultDataPaths.some((p) => fs.existsSync(p));
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== "macos") {
      return false;
    }
    try {
      this.execSecurity(["default-keychain"]);
      return true;
    } catch {
      return false;
    }
  }

  protected async loadMasterKey(version = this.currentKeyVersion): Promise<Buffer> {
    if (this.platform !== "macos") {
      throw new KeyProviderError(
        "macos_keychain_unsupported_platform",
        `macOS Keychain provider is unavailable on platform "${this.platform}".`,
      );
    }
    const account = version === 1 ? this.accountName : `${this.accountName}:v${version}`;
    try {
      const raw = this.execSecurity([
        "find-generic-password",
        "-s",
        this.serviceName,
        "-a",
        account,
        "-w",
      ]);
      return parseMasterKeyMaterial(raw, `macOS Keychain (${this.serviceName}/${account})`);
    } catch (err) {
      if (this.allowProvisionNewKey && version === this.currentKeyVersion && !this.hasExistingData()) {
        const fresh = crypto.randomBytes(32);
        await this.persistMasterKey(fresh, version);
        return fresh;
      }
      throw new KeyProviderError(
        "macos_keychain_unavailable",
        `macOS Keychain item "${this.serviceName}/${account}" is missing or locked; refusing plaintext fallback or replacement key generation.`,
        { cause: err },
      );
    }
  }

  protected async persistMasterKey(newKey: Buffer, newVersion: number): Promise<void> {
    const account = newVersion === 1 ? this.accountName : `${this.accountName}:v${newVersion}`;
    this.execSecurity([
      "add-generic-password",
      "-U",
      "-s",
      this.serviceName,
      "-a",
      account,
      "-w",
      newKey.toString("hex"),
    ]);
  }
}

// ============================================================================
// 2. Windows DPAPI Provider (Service / Interactive Context)
// ============================================================================

export type WindowsDpapiRunner = (op: "protect" | "unprotect", inputBase64: string, scope: "CurrentUser" | "LocalMachine") => string;

export interface WindowsDpapiKeyProviderOptions {
  secretsDir: string;
  platform?: PlatformKind;
  dpapiScope?: "CurrentUser" | "LocalMachine";
  allowProvisionNewKey?: boolean;
  existingVaultDataPaths?: readonly string[];
  electronBackend?: WindowsStorageBackendLike;
  execDpapi?: WindowsDpapiRunner;
}

export class WindowsDpapiKeyProvider extends BaseMasterKeyProvider {
  readonly kind: KeyProviderKind = "windows_dpapi";
  private readonly secretsDir: string;
  private readonly platform: PlatformKind;
  private readonly dpapiScope: "CurrentUser" | "LocalMachine";
  private readonly allowProvisionNewKey: boolean;
  private readonly existingVaultDataPaths: readonly string[];
  private readonly electronStore: WindowsDpapiSecretStore | null;
  private readonly execDpapi?: WindowsDpapiRunner;

  constructor(options: WindowsDpapiKeyProviderOptions) {
    super(1);
    this.secretsDir = path.resolve(options.secretsDir);
    this.platform = options.platform ?? getPlatformKind();
    this.dpapiScope = options.dpapiScope ?? "CurrentUser";
    this.allowProvisionNewKey = options.allowProvisionNewKey ?? false;
    this.existingVaultDataPaths = options.existingVaultDataPaths ?? [];
    this.execDpapi = options.execDpapi;
    this.electronStore =
      options.electronBackend || isElectronRuntime()
        ? new WindowsDpapiSecretStore({
            secretsDir: this.secretsDir,
            platform: this.platform,
            backend: options.electronBackend,
          })
        : null;
  }

  private hasExistingData(): boolean {
    return this.existingVaultDataPaths.some((p) => fs.existsSync(p));
  }

  private blobPathForVersion(version: number): string {
    return path.join(this.secretsDir, `master-key-v${version}.dpapi`);
  }

  private runPowerShellDpapi(op: "protect" | "unprotect", inputB64: string): string {
    if (this.execDpapi) {
      return this.execDpapi(op, inputB64, this.dpapiScope);
    }
    const method = op === "protect" ? "Protect" : "Unprotect";
    const script = [
      "Add-Type -AssemblyName System.Security;",
      `$inBytes = [Convert]::FromBase64String($env:MNEVIE_DPAPI_INPUT);`,
      `$outBytes = [System.Security.Cryptography.ProtectedData]::${method}($inBytes, $null, [System.Security.Cryptography.DataProtectionScope]::${this.dpapiScope});`,
      "[Convert]::ToBase64String($outBytes)",
    ].join(" ");
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, MNEVIE_DPAPI_INPUT: inputB64 },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== "windows") {
      return false;
    }
    if (this.electronStore) {
      try {
        await this.electronStore.verifyDpapiAvailable();
        return true;
      } catch {
        return false;
      }
    }
    return Boolean(this.execDpapi || getPlatformKind() === "windows");
  }

  protected async loadMasterKey(version = this.currentKeyVersion): Promise<Buffer> {
    if (this.platform !== "windows") {
      throw new KeyProviderError(
        "windows_dpapi_unsupported_platform",
        `Windows DPAPI provider requires Windows (received "${this.platform}"); refusing plaintext fallback.`,
      );
    }

    if (this.electronStore) {
      await this.electronStore.verifyDpapiAvailable();
      const keyName = `mnevie_master_key_v${version}`;
      const existing = await this.electronStore.getSecret(keyName);
      if (existing) {
        return parseMasterKeyMaterial(existing, `Windows DPAPI (${keyName})`);
      }
      if (this.allowProvisionNewKey && version === this.currentKeyVersion && !this.hasExistingData()) {
        const fresh = crypto.randomBytes(32);
        await this.electronStore.setSecret(keyName, fresh.toString("hex"));
        return fresh;
      }
      throw new KeyProviderError(
        "windows_dpapi_key_missing",
        `Windows DPAPI master key "${keyName}" is missing; refusing to generate replacement key over existing data.`,
      );
    }

    const blobPath = this.blobPathForVersion(version);
    if (!fs.existsSync(blobPath)) {
      if (this.allowProvisionNewKey && version === this.currentKeyVersion && !this.hasExistingData()) {
        const fresh = crypto.randomBytes(32);
        await this.persistMasterKey(fresh, version);
        return fresh;
      }
      throw new KeyProviderError(
        "windows_dpapi_key_missing",
        `Windows DPAPI master key blob "${blobPath}" is missing; refusing plaintext fallback.`,
      );
    }

    const protectedB64 = fs.readFileSync(blobPath, "utf8").trim();
    const unprotectedB64 = this.runPowerShellDpapi("unprotect", protectedB64);
    const keyBuf = Buffer.from(unprotectedB64, "base64");
    if (keyBuf.byteLength < 32) {
      throw new KeyProviderError(
        "invalid_master_key_material",
        "Unprotected Windows DPAPI master key is shorter than 32 bytes.",
      );
    }
    return keyBuf.subarray(0, 32);
  }

  protected async persistMasterKey(newKey: Buffer, newVersion: number): Promise<void> {
    if (this.electronStore) {
      await this.electronStore.verifyDpapiAvailable();
      await this.electronStore.setSecret(`mnevie_master_key_v${newVersion}`, newKey.toString("hex"));
      return;
    }
    const protectedB64 = this.runPowerShellDpapi("protect", newKey.toString("base64"));
    writeFileAtomic0600(this.blobPathForVersion(newVersion), `${protectedB64}\n`);
  }
}

// ============================================================================
// 3. Linux systemd LoadCredentialEncrypted Provider
// ============================================================================

export interface LinuxSystemdCredentialKeyProviderOptions {
  credentialsDirectory?: string;
  credentialName?: string;
  expectedUid?: number;
  platform?: PlatformKind;
}

export class LinuxSystemdCredentialKeyProvider extends BaseMasterKeyProvider {
  readonly kind: KeyProviderKind = "linux_systemd_credential";
  private readonly credentialsDirectory: string | null;
  private readonly credentialName: string;
  private readonly expectedUid: number | undefined;
  private readonly platform: PlatformKind;
  private readonly rotatedKeys = new Map<number, Buffer>();

  constructor(options: LinuxSystemdCredentialKeyProviderOptions = {}) {
    super(1);
    const dir = options.credentialsDirectory ?? process.env["CREDENTIALS_DIRECTORY"]?.trim();
    this.credentialsDirectory = dir ? path.resolve(dir) : null;
    this.credentialName = options.credentialName ?? "mnevie-master-key";
    this.expectedUid =
      options.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    this.platform = options.platform ?? getPlatformKind();
  }

  private getCredentialPath(version: number): string {
    if (!this.credentialsDirectory) {
      throw new KeyProviderError(
        "systemd_credentials_dir_missing",
        "CREDENTIALS_DIRECTORY is not configured (systemd LoadCredentialEncrypted required).",
      );
    }
    const name = version === 1 ? this.credentialName : `${this.credentialName}-v${version}`;
    return path.join(this.credentialsDirectory, name);
  }

  private validateCredentialFile(filePath: string): void {
    if (!fs.existsSync(filePath)) {
      throw new KeyProviderError(
        "systemd_credential_missing",
        `systemd encrypted credential "${filePath}" does not exist.`,
      );
    }
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new KeyProviderError(
        "systemd_credential_invalid_type",
        `systemd credential "${filePath}" must be a regular file.`,
      );
    }
    if ((lstat.mode & 0o077) !== 0) {
      throw new KeyProviderError(
        "systemd_credential_insecure_mode",
        `systemd credential "${filePath}" has overly permissive mode 0${(lstat.mode & 0o777).toString(8)}; expected 0400 or 0600.`,
      );
    }
    if (
      this.expectedUid !== undefined &&
      lstat.uid !== 0 &&
      lstat.uid !== this.expectedUid
    ) {
      throw new KeyProviderError(
        "systemd_credential_invalid_owner",
        `systemd credential "${filePath}" owner uid=${lstat.uid} is neither root nor service uid=${this.expectedUid}.`,
      );
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== "linux" || !this.credentialsDirectory) {
      return false;
    }
    try {
      this.validateCredentialFile(this.getCredentialPath(this.currentKeyVersion));
      return true;
    } catch {
      return false;
    }
  }

  protected async loadMasterKey(version = this.currentKeyVersion): Promise<Buffer> {
    if (this.platform !== "linux") {
      throw new KeyProviderError(
        "systemd_unsupported_platform",
        `Linux systemd credential provider is unavailable on platform "${this.platform}".`,
      );
    }
    const cachedRotated = this.rotatedKeys.get(version);
    if (cachedRotated) {
      return Buffer.from(cachedRotated);
    }
    const filePath = this.getCredentialPath(version);
    this.validateCredentialFile(filePath);
    const raw = fs.readFileSync(filePath, "utf8");
    return parseMasterKeyMaterial(raw, `systemd credential (${filePath})`);
  }

  protected async persistMasterKey(newKey: Buffer, newVersion: number): Promise<void> {
    // systemd $CREDENTIALS_DIRECTORY is typically read-only tmpfs managed by systemd-creds;
    // keep rotated key version in-process for active rotation verification, and persist if writable.
    this.rotatedKeys.set(newVersion, Buffer.from(newKey));
    if (this.credentialsDirectory) {
      const target = this.getCredentialPath(newVersion);
      try {
        writeFileAtomic0600(target, `${newKey.toString("hex")}\n`);
      } catch {
        // Read-only systemd credential mount; operator provisions next credential file via systemd-creds encrypt.
      }
    }
  }
}

// ============================================================================
// 4. Docker / Container External 0600 Keyfile Provider
// ============================================================================

export interface DockerExternalKeyfileProviderOptions {
  keyfilePath?: string;
  dataDir: string;
  /** Optional list of paths whose presence indicates existing encrypted data. */
  existingVaultDataPaths?: readonly string[];
  /**
   * When true AND no existing encrypted data exists, allows initializing a fresh
   * external 0600 keyfile. NEVER generates a replacement key if existing data is present.
   */
  allowInitializeNewKeyfile?: boolean;
}

export function isPathInsideDirectory(candidatePath: string, containerDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedContainer = path.resolve(containerDir);
  const rel = path.relative(resolvedContainer, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class DockerExternalKeyfileProvider extends BaseMasterKeyProvider {
  readonly kind: KeyProviderKind = "docker_keyfile";
  private readonly keyfilePath: string | null;
  private readonly dataDir: string;
  private readonly existingVaultDataPaths: readonly string[];
  private readonly allowInitializeNewKeyfile: boolean;

  constructor(options: DockerExternalKeyfileProviderOptions) {
    super(1);
    const rawPath = options.keyfilePath ?? process.env["MNEVIE_KEYFILE_PATH"]?.trim();
    this.keyfilePath = rawPath ? path.resolve(rawPath) : null;
    this.dataDir = path.resolve(options.dataDir);
    this.existingVaultDataPaths = options.existingVaultDataPaths ?? [];
    this.allowInitializeNewKeyfile = options.allowInitializeNewKeyfile ?? false;
  }

  private hasExistingEncryptedData(): boolean {
    for (const p of this.existingVaultDataPaths) {
      if (fs.existsSync(p)) {
        return true;
      }
    }
    const defaultVaultPath = path.join(this.dataDir, "vault.sqlite");
    if (fs.existsSync(defaultVaultPath)) {
      return true;
    }
    const secretsDir = path.join(this.dataDir, "secrets");
    if (fs.existsSync(secretsDir)) {
      const entries = fs.readdirSync(secretsDir);
      if (entries.some((e) => e.endsWith(".wrapped.json"))) {
        return true;
      }
    }
    return false;
  }

  private resolveAndValidateKeyfilePath(version: number): string {
    if (!this.keyfilePath) {
      throw new KeyProviderError(
        "keyfile_missing",
        "External keyfile path is not configured (set MNEVIE_KEYFILE_PATH to a 0600/0400 file outside dataDir).",
      );
    }
    const targetPath =
      version === 1 ? this.keyfilePath : `${this.keyfilePath}.v${version}`;
    if (isPathInsideDirectory(targetPath, this.dataDir)) {
      throw new KeyProviderError(
        "keyfile_inside_data_dir",
        `External keyfile "${targetPath}" MUST be located outside dataDir "${this.dataDir}".`,
      );
    }
    return targetPath;
  }

  private validateKeyfilePermissions(targetPath: string): void {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new KeyProviderError(
        "keyfile_invalid_type",
        `External keyfile "${targetPath}" must be a regular file (symlinks/directories rejected).`,
      );
    }
    if (getPlatformKind() !== "windows") {
      const modeBits = lstat.mode & 0o777;
      if ((modeBits & 0o077) !== 0) {
        throw new KeyProviderError(
          "keyfile_insecure_permissions",
          `External keyfile "${targetPath}" has insecure mode 0${modeBits.toString(8)}; mode 0600 or 0400 is required.`,
        );
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      const targetPath = this.resolveAndValidateKeyfilePath(this.currentKeyVersion);
      if (!fs.existsSync(targetPath)) {
        return this.allowInitializeNewKeyfile && !this.hasExistingEncryptedData();
      }
      this.validateKeyfilePermissions(targetPath);
      const raw = fs.readFileSync(targetPath, "utf8");
      const key = parseMasterKeyMaterial(raw, targetPath);
      key.fill(0);
      return true;
    } catch {
      return false;
    }
  }

  protected async loadMasterKey(version = this.currentKeyVersion): Promise<Buffer> {
    const targetPath = this.resolveAndValidateKeyfilePath(version);
    if (!fs.existsSync(targetPath)) {
      if (
        this.allowInitializeNewKeyfile &&
        version === 1 &&
        !this.hasExistingEncryptedData()
      ) {
        const fresh = crypto.randomBytes(32);
        writeFileAtomic0600(targetPath, `${fresh.toString("hex")}\n`);
        return fresh;
      }
      throw new KeyProviderError(
        "keyfile_missing",
        `External keyfile "${targetPath}" is missing or unreadable; refusing to generate a replacement key over existing vault data.`,
      );
    }

    this.validateKeyfilePermissions(targetPath);
    const raw = fs.readFileSync(targetPath, "utf8");
    return parseMasterKeyMaterial(raw, targetPath);
  }

  protected async persistMasterKey(newKey: Buffer, newVersion: number): Promise<void> {
    const targetPath = this.resolveAndValidateKeyfilePath(newVersion);
    writeFileAtomic0600(targetPath, `${newKey.toString("hex")}\n`);
  }
}

// ============================================================================
// SecretStore Adapter Backed by a Production KeyProvider
// ============================================================================

export interface KeyProviderSecretStoreOptions {
  provider: KeyProvider;
  installationId: string;
  profileId: string;
  secretsDir: string;
  /**
   * Optional list of existing encrypted vault paths (e.g. `<vaultDir>/vault.sqlite`).
   * Used to prevent silent regeneration when key material is unexpectedly absent.
   */
  existingVaultDataPaths?: readonly string[];
}

function sanitizeSecretKeyFilename(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned) {
    throw new Error("Secret key must not be empty.");
  }
  return `${cleaned}.wrapped.json`;
}

export function createKeyProviderSecretStore(options: KeyProviderSecretStoreOptions): SecretStore {
  const secretsDir = path.resolve(options.secretsDir);

  const filePathFor = (key: string): string =>
    path.join(secretsDir, sanitizeSecretKeyFilename(key));

  const scopeFor = (key: string): SecretScope => ({
    installationId: options.installationId,
    profileId: options.profileId,
    purpose: key,
    version: 1,
  });

  return {
    async getSecret(key: string): Promise<string | null> {
      const target = filePathFor(key);
      if (!fs.existsSync(target)) {
        // Still validate key provider availability so missing/insecure keyfile fails closed immediately!
        const available = await options.provider.isAvailable();
        if (!available) {
          throw new KeyProviderError(
            "key_provider_unavailable",
            `Production key provider "${options.provider.kind}" is unavailable; cannot access secret "${key}".`,
          );
        }
        return null;
      }
      const envelope = JSON.parse(fs.readFileSync(target, "utf8")) as WrappedSecretEnvelope;
      const plainBuf = await options.provider.unwrapSecret(scopeFor(key), envelope);
      try {
        return plainBuf.toString("utf8");
      } finally {
        plainBuf.fill(0);
      }
    },

    async setSecret(key: string, value: string): Promise<void> {
      const target = filePathFor(key);
      if (
        !fs.existsSync(target) &&
        key === "vault_dek_v1" &&
        options.existingVaultDataPaths?.some((p) => fs.existsSync(p))
      ) {
        throw new KeyProviderError(
          "refusing_overwrite_existing_vault_dek",
          `Refusing to provision a replacement DEK when existing encrypted vault data is present on disk.`,
        );
      }
      const envelope = await options.provider.wrapSecret(scopeFor(key), value);
      writeFileAtomic0600(target, `${JSON.stringify(envelope, null, 2)}\n`);
    },

    async deleteSecret(key: string): Promise<void> {
      const target = filePathFor(key);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
      }
    },

    async hasSecret(key: string): Promise<boolean> {
      return fs.existsSync(filePathFor(key));
    },

    async clearAll(): Promise<void> {
      if (!fs.existsSync(secretsDir)) {
        return;
      }
      for (const entry of fs.readdirSync(secretsDir)) {
        if (entry.endsWith(".wrapped.json")) {
          fs.rmSync(path.join(secretsDir, entry), { force: true });
        }
      }
    },
  };
}

// ============================================================================
// Production Key Provider Factory (Explicitly Excludes Plaintext / Test Stores)
// ============================================================================

export type DeploymentProviderPreference =
  | "auto"
  | "macos_keychain"
  | "windows_dpapi"
  | "linux_systemd_credential"
  | "docker_keyfile";

export interface CreateProductionKeyProviderOptions {
  dataDir: string;
  platform?: PlatformKind;
  preference?: DeploymentProviderPreference;
  env?: Readonly<Record<string, string | undefined>>;
  keyfilePath?: string;
  credentialsDirectory?: string;
  keychainServiceName?: string;
  keychainAccountName?: string;
  dpapiScope?: "CurrentUser" | "LocalMachine";
  electronBackend?: WindowsStorageBackendLike;
  execSecurity?: SecurityCliRunner;
  execDpapi?: WindowsDpapiRunner;
  existingVaultDataPaths?: readonly string[];
  allowProvisionNewKey?: boolean;
  /**
   * Explicitly blocked in production (`NODE_ENV === "production"`).
   * Even when `allowTestFallback` is false/omitted, plaintext or ephemeral fallbacks are never returned.
   */
  allowTestFallback?: boolean;
}

export function assertNoProductionTestFallback(options: {
  env?: Readonly<Record<string, string | undefined>>;
  allowTestFallback?: boolean;
  requestedFallbackName?: string;
}): void {
  const nodeEnv = options.env?.["NODE_ENV"] ?? process.env["NODE_ENV"];
  if (nodeEnv === "production" || options.allowTestFallback !== true) {
    throw new KeyProviderError(
      "production_fallback_forbidden",
      `Refusing insecure fallback (${options.requestedFallbackName ?? "plaintext/test secret store"}) in production mode (NODE_ENV=${nodeEnv ?? "unset"}). Configure a supported platform key provider.`,
    );
  }
}

export function createProductionKeyProvider(
  options: CreateProductionKeyProviderOptions,
): KeyProvider {
  const env = options.env ?? process.env;
  const platform = options.platform ?? getPlatformKind();
  const preference = options.preference ?? "auto";

  const keyfilePath = options.keyfilePath ?? env["MNEVIE_KEYFILE_PATH"]?.trim();
  const credentialsDir = options.credentialsDirectory ?? env["CREDENTIALS_DIRECTORY"]?.trim();

  if (preference === "docker_keyfile" || (preference === "auto" && Boolean(keyfilePath))) {
    return new DockerExternalKeyfileProvider({
      keyfilePath,
      dataDir: options.dataDir,
      existingVaultDataPaths: options.existingVaultDataPaths,
      allowInitializeNewKeyfile: options.allowProvisionNewKey,
    });
  }

  if (
    preference === "linux_systemd_credential" ||
    (preference === "auto" && platform === "linux" && Boolean(credentialsDir))
  ) {
    return new LinuxSystemdCredentialKeyProvider({
      credentialsDirectory: credentialsDir,
      platform,
    });
  }

  if (preference === "macos_keychain" || (preference === "auto" && platform === "macos")) {
    return new MacOsKeychainKeyProvider({
      serviceName: options.keychainServiceName,
      accountName: options.keychainAccountName,
      platform,
      allowProvisionNewKey: options.allowProvisionNewKey,
      existingVaultDataPaths: options.existingVaultDataPaths,
      execSecurity: options.execSecurity,
    });
  }

  if (preference === "windows_dpapi" || (preference === "auto" && platform === "windows")) {
    return new WindowsDpapiKeyProvider({
      secretsDir: path.join(options.dataDir, "dpapi-master"),
      platform,
      dpapiScope: options.dpapiScope,
      allowProvisionNewKey: options.allowProvisionNewKey,
      existingVaultDataPaths: options.existingVaultDataPaths,
      electronBackend: options.electronBackend,
      execDpapi: options.execDpapi,
    });
  }

  assertNoProductionTestFallback({
    env,
    allowTestFallback: false,
    requestedFallbackName: "createNodeTestFileSecretStore / ephemeral fallback",
  });

  // Unreachable because assertNoProductionTestFallback always throws when allowTestFallback is false.
  throw new KeyProviderError(
    "no_production_key_provider",
    `No production key provider configured for platform "${platform}". Configure systemd LoadCredentialEncrypted (CREDENTIALS_DIRECTORY) or an external 0600 keyfile (MNEVIE_KEYFILE_PATH).`,
  );
}
