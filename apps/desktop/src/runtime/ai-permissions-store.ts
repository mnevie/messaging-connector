import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APP_CAPABILITIES,
  AppGrantRecordSchema,
  CapabilityAuthorizer,
  PersistentAppCapabilityGrantStore,
  type AppCapability,
  type AppGrantRecord,
  type AuthorizationDecision,
  type VaultAccessStateResolver,
} from "@mnevie/brain-context";
import {
  SecretStoreUnavailableError,
  isElectronRuntime,
  type SecretStore,
} from "@mnevie/connector-kit/platform";

export const AI_PERMISSIONS_ENC_FILE = "ai-permissions.enc.json" as const;
const AI_PERMISSIONS_KEY_FILE = "ai-permissions.key" as const;
const AI_PERMISSIONS_SECRET_KEY = "ai_permissions_enc_key_v1" as const;

export interface CachedCloudAiClient {
  id: string;
  name: string | null;
  scopes: string[];
}

export interface LocalAppTokenRecord {
  clientId: string;
  tokenSha256: string;
  tokenSalt: string;
  tokenPrefix: string;
  createdAt: string;
  rotatedAt: string;
  revokedAt: string | null;
}

export interface LocalAppTokenMetadata {
  clientId: string;
  tokenPrefix: string;
  createdAt: string;
  rotatedAt: string;
  revokedAt: string | null;
}

interface PersistedAiPermissionsPayload {
  version: 1;
  grants: AppGrantRecord[];
  localTokens: Record<string, LocalAppTokenRecord>;
  cloudClients: CachedCloudAiClient[];
  cloudUpdatedAtIso: string | null;
}

interface EncryptedEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface AiPermissionsStoreOptions {
  userDataDir?: string;
  filePath?: string;
  secretStore?: SecretStore;
  encryptionKeyHex?: string;
  isElectron?: () => boolean;
  loadPayload?: () => Promise<PersistedAiPermissionsPayload | null> | PersistedAiPermissionsPayload | null;
  savePayload?: (payload: PersistedAiPermissionsPayload) => Promise<void> | void;
  resolveAccessState?: VaultAccessStateResolver;
  now?: () => number;
}

export type LocalTokenVerificationResult =
  | {
      ok: true;
      clientId: string;
      grant: AppGrantRecord;
    }
  | {
      ok: false;
      status: 401 | 403;
      code: string;
      message: string;
    };

function createEmptyPayload(): PersistedAiPermissionsPayload {
  return {
    version: 1,
    grants: [],
    localTokens: {},
    cloudClients: [],
    cloudUpdatedAtIso: null,
  };
}

function normalizeLocalTokenRecord(raw: unknown): LocalAppTokenRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r["clientId"] !== "string" ||
    !r["clientId"].trim() ||
    typeof r["tokenSha256"] !== "string" ||
    !/^[0-9a-f]{64}$/i.test(r["tokenSha256"]) ||
    typeof r["tokenSalt"] !== "string" ||
    !r["tokenSalt"] ||
    typeof r["tokenPrefix"] !== "string" ||
    !r["tokenPrefix"] ||
    typeof r["createdAt"] !== "string" ||
    typeof r["rotatedAt"] !== "string"
  ) {
    return null;
  }
  const revokedAt = typeof r["revokedAt"] === "string" ? r["revokedAt"] : null;
  return {
    clientId: r["clientId"].trim(),
    tokenSha256: r["tokenSha256"].toLowerCase(),
    tokenSalt: r["tokenSalt"],
    tokenPrefix: r["tokenPrefix"],
    createdAt: r["createdAt"],
    rotatedAt: r["rotatedAt"],
    revokedAt,
  };
}

function normalizePayload(raw: unknown): PersistedAiPermissionsPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyPayload();
  }
  const obj = raw as Record<string, unknown>;
  const grants: AppGrantRecord[] = [];
  if (Array.isArray(obj["grants"])) {
    for (const item of obj["grants"]) {
      const parsed = AppGrantRecordSchema.safeParse(item);
      if (parsed.success) {
        grants.push(parsed.data);
      }
    }
  }
  const localTokens: Record<string, LocalAppTokenRecord> = {};
  if (obj["localTokens"] && typeof obj["localTokens"] === "object" && !Array.isArray(obj["localTokens"])) {
    for (const [key, val] of Object.entries(obj["localTokens"] as Record<string, unknown>)) {
      const parsedTok = normalizeLocalTokenRecord(val);
      if (parsedTok) {
        localTokens[key] = parsedTok;
      }
    }
  }
  const cloudClients: CachedCloudAiClient[] = [];
  if (Array.isArray(obj["cloudClients"])) {
    for (const item of obj["cloudClients"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      if (typeof c["id"] === "string" && c["id"].trim().length > 0) {
        cloudClients.push({
          id: c["id"].trim(),
          name: typeof c["name"] === "string" ? c["name"] : null,
          scopes: Array.isArray(c["scopes"])
            ? c["scopes"].filter((s): s is string => typeof s === "string")
            : [],
        });
      }
    }
  }
  const cloudUpdatedAtIso =
    typeof obj["cloudUpdatedAtIso"] === "string" ? obj["cloudUpdatedAtIso"] : null;
  return {
    version: 1,
    grants,
    localTokens,
    cloudClients,
    cloudUpdatedAtIso,
  };
}

function hashLocalBearerToken(rawToken: string, saltHex: string): string {
  return crypto
    .createHash("sha256")
    .update(`${saltHex}:${rawToken}`, "utf8")
    .digest("hex");
}

function toTokenMetadata(rec: LocalAppTokenRecord): LocalAppTokenMetadata {
  return {
    clientId: rec.clientId,
    tokenPrefix: rec.tokenPrefix,
    createdAt: rec.createdAt,
    rotatedAt: rec.rotatedAt,
    revokedAt: rec.revokedAt,
  };
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function encryptJson(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: EncryptedEnvelope = {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

function decryptJson(key: Buffer, raw: string): string {
  const parsed = JSON.parse(raw) as Partial<EncryptedEnvelope>;
  if (
    parsed.v !== 1 ||
    parsed.alg !== "aes-256-gcm" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.tag !== "string" ||
    typeof parsed.ciphertext !== "string"
  ) {
    throw new Error("Invalid encrypted AI permissions envelope");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(parsed.iv, "base64"),
    { authTagLength: 16 },
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export class AiPermissionsStore {
  public readonly filePath: string | null;
  public readonly grantStore: PersistentAppCapabilityGrantStore;
  public readonly authorizer: CapabilityAuthorizer;

  private readonly secretStore?: SecretStore;
  private readonly explicitKey: Buffer | null;
  private readonly keyFilePath: string | null;
  private readonly checkElectronRuntime: () => boolean;
  private readonly nowFn: () => number;
  private readonly customLoad?: AiPermissionsStoreOptions["loadPayload"];
  private readonly customSave?: AiPermissionsStoreOptions["savePayload"];
  private memoryFallbackPayload: PersistedAiPermissionsPayload = createEmptyPayload();
  private ioChain: Promise<void> = Promise.resolve();
  private cachedKey: Buffer | null = null;

  constructor(options: AiPermissionsStoreOptions = {}) {
    this.secretStore = options.secretStore;
    this.customLoad = options.loadPayload;
    this.customSave = options.savePayload;
    this.checkElectronRuntime = options.isElectron ?? isElectronRuntime;
    this.nowFn = options.now ?? (() => Date.now());

    if (options.encryptionKeyHex?.trim()) {
      const hex = options.encryptionKeyHex.trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw new Error("encryptionKeyHex must be a 64-character hex string");
      }
      this.explicitKey = Buffer.from(hex, "hex");
    } else {
      this.explicitKey = null;
    }

    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.keyFilePath = path.join(path.dirname(this.filePath), AI_PERMISSIONS_KEY_FILE);
    } else if (options.userDataDir?.trim()) {
      const dir = path.resolve(options.userDataDir.trim());
      this.filePath = path.join(dir, AI_PERMISSIONS_ENC_FILE);
      this.keyFilePath = path.join(dir, AI_PERMISSIONS_KEY_FILE);
    } else {
      this.filePath = null;
      this.keyFilePath = null;
    }

    this.grantStore = new PersistentAppCapabilityGrantStore({
      now: this.nowFn,
      loadGrants: async () => {
        const payload = await this.readPayload();
        return payload.grants;
      },
      saveGrants: async (grants) => {
        await this.withIoLock(async () => {
          const current = await this.readPayloadUnlocked();
          await this.writePayloadUnlocked({
            ...current,
            grants: grants.map((g) => structuredClone(g)),
          });
        });
      },
    });

    this.authorizer = new CapabilityAuthorizer({
      store: this.grantStore,
      resolveAccessState:
        options.resolveAccessState ??
        (() => ({
          accountStatus: "accountless",
          leaseStatus: "unleased",
          canWrite: false,
          readOnly: true,
          captureEnabled: true,
        })),
    });
  }

  private withIoLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.ioChain.then(fn, fn);
    this.ioChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async resolveEncryptionKey(): Promise<Buffer> {
    if (this.explicitKey) {
      return this.explicitKey;
    }
    if (this.cachedKey) {
      return this.cachedKey;
    }
    if (this.secretStore) {
      const existingHex = await this.secretStore.getSecret(AI_PERMISSIONS_SECRET_KEY);
      if (existingHex && /^[0-9a-f]{64}$/i.test(existingHex.trim())) {
        this.cachedKey = Buffer.from(existingHex.trim(), "hex");
        return this.cachedKey;
      }
      const generated = crypto.randomBytes(32);
      await this.secretStore.setSecret(AI_PERMISSIONS_SECRET_KEY, generated.toString("hex"));
      this.cachedKey = generated;
      return generated;
    }

    // Fail closed inside Electron runtime: never fall back to plaintext ai-permissions.key!
    if (this.checkElectronRuntime()) {
      throw new SecretStoreUnavailableError(
        "OS key protection (Electron safeStorage) is unavailable; refusing plaintext AI permissions key fallback.",
      );
    }

    if (this.keyFilePath) {
      if (fs.existsSync(this.keyFilePath)) {
        const raw = fs.readFileSync(this.keyFilePath, "utf8").trim();
        if (/^[0-9a-f]{64}$/i.test(raw)) {
          this.cachedKey = Buffer.from(raw, "hex");
          return this.cachedKey;
        }
      }
      const generated = crypto.randomBytes(32);
      writeFileAtomic(this.keyFilePath, `${generated.toString("hex")}\n`);
      this.cachedKey = generated;
      return generated;
    }
    this.cachedKey = crypto.randomBytes(32);
    return this.cachedKey;
  }

  private async readPayloadUnlocked(): Promise<PersistedAiPermissionsPayload> {
    if (this.customLoad) {
      return normalizePayload(await this.customLoad());
    }
    if (!this.filePath) {
      return structuredClone(this.memoryFallbackPayload);
    }
    if (!fs.existsSync(this.filePath)) {
      return createEmptyPayload();
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    if (!raw.trim()) {
      return createEmptyPayload();
    }
    const key = await this.resolveEncryptionKey();
    const jsonText = decryptJson(key, raw);
    return normalizePayload(JSON.parse(jsonText));
  }

  private async writePayloadUnlocked(payload: PersistedAiPermissionsPayload): Promise<void> {
    const normalized = normalizePayload(payload);
    if (this.customSave) {
      await this.customSave(normalized);
      return;
    }
    if (!this.filePath) {
      this.memoryFallbackPayload = structuredClone(normalized);
      return;
    }
    const key = await this.resolveEncryptionKey();
    const encrypted = encryptJson(key, JSON.stringify(normalized));
    writeFileAtomic(this.filePath, encrypted);
  }

  private async readPayload(): Promise<PersistedAiPermissionsPayload> {
    await this.ioChain;
    return await this.readPayloadUnlocked();
  }

  async listLocalApps(): Promise<AppGrantRecord[]> {
    return await this.grantStore.listGrants();
  }

  async getLocalApp(clientId: string): Promise<AppGrantRecord | null> {
    return await this.grantStore.getGrant(clientId);
  }

  async grantLocalApp(params: {
    clientId: string;
    appName: string;
    capabilities: readonly AppCapability[];
  }): Promise<AppGrantRecord> {
    return await this.grantStore.grantCapabilities(params);
  }

  async toggleLocalCapability(params: {
    clientId: string;
    appName?: string;
    capability: AppCapability;
    enabled: boolean;
  }): Promise<AppGrantRecord> {
    if (!APP_CAPABILITIES.includes(params.capability)) {
      throw new Error(`Unsupported capability: ${String(params.capability)}`);
    }
    const existing = await this.grantStore.getGrant(params.clientId);
    if (params.enabled) {
      const nextCaps = new Set<AppCapability>(existing?.capabilities ?? []);
      nextCaps.add(params.capability);
      return await this.grantStore.grantCapabilities({
        clientId: params.clientId,
        appName: params.appName?.trim() || existing?.appName || params.clientId,
        capabilities: Array.from(nextCaps),
      });
    }
    if (!existing) {
      return await this.grantStore.grantCapabilities({
        clientId: params.clientId,
        appName: params.appName?.trim() || params.clientId,
        capabilities: [],
      });
    }
    const updated = await this.grantStore.revokeCapabilities(params.clientId, [params.capability]);
    if (!updated) {
      throw new Error(`Local AI app '${params.clientId}' not found`);
    }
    return updated;
  }

  async revokeLocalApp(clientId: string): Promise<AppGrantRecord | null> {
    const normalizedId = clientId.trim();
    const revokedGrant = await this.grantStore.revokeClient(normalizedId);
    await this.withIoLock(async () => {
      const current = await this.readPayloadUnlocked();
      const existingToken = current.localTokens[normalizedId];
      if (existingToken && existingToken.revokedAt === null) {
        const nowIso = new Date(this.nowFn()).toISOString();
        current.localTokens[normalizedId] = {
          ...existingToken,
          revokedAt: nowIso,
        };
        await this.writePayloadUnlocked(current);
      }
    });
    return revokedGrant;
  }

  /**
   * Issues or rotates a one-time local MCP Bearer token for `clientId`.
   * Only the salted SHA-256 digest and prefix are stored at rest; the plaintext
   * token is returned once and never persisted.
   */
  async issueLocalAppToken(clientId: string): Promise<{
    token: string;
    metadata: LocalAppTokenMetadata;
  }> {
    const normalizedId = clientId.trim();
    if (!normalizedId) {
      throw new Error("clientId must be a non-empty string");
    }

    return await this.withIoLock(async () => {
      const current = await this.readPayloadUnlocked();
      const grant = current.grants.find((g) => g.clientId === normalizedId);
      if (!grant) {
        throw new Error(`Local AI app '${normalizedId}' is not registered`);
      }
      if (grant.revokedAt !== null) {
        throw new Error(`Local AI app '${normalizedId}' is revoked`);
      }

      const rawToken = `mnevie_loc_${crypto.randomBytes(24).toString("base64url")}`;
      const tokenSalt = crypto.randomBytes(16).toString("hex");
      const tokenSha256 = hashLocalBearerToken(rawToken, tokenSalt);
      const tokenPrefix = rawToken.slice(0, 18);
      const nowIso = new Date(this.nowFn()).toISOString();
      const prev = current.localTokens[normalizedId];

      const nextRecord: LocalAppTokenRecord = {
        clientId: normalizedId,
        tokenSha256,
        tokenSalt,
        tokenPrefix,
        createdAt: prev?.createdAt ?? nowIso,
        rotatedAt: nowIso,
        revokedAt: null,
      };
      current.localTokens[normalizedId] = nextRecord;
      await this.writePayloadUnlocked(current);

      return {
        token: rawToken,
        metadata: toTokenMetadata(nextRecord),
      };
    });
  }

  async getLocalTokenMetadata(clientId: string): Promise<LocalAppTokenMetadata | null> {
    const payload = await this.readPayload();
    const rec = payload.localTokens[clientId.trim()];
    return rec ? toTokenMetadata(rec) : null;
  }

  async listLocalTokenMetadata(): Promise<Record<string, LocalAppTokenMetadata>> {
    const payload = await this.readPayload();
    const out: Record<string, LocalAppTokenMetadata> = {};
    for (const [cid, rec] of Object.entries(payload.localTokens)) {
      out[cid] = toTokenMetadata(rec);
    }
    return out;
  }

  /**
   * Constant-time live verification of a Bearer token against encrypted disk state.
   * Zero caching: any token rotation or revocation takes effect on the very next request.
   */
  async verifyLocalAppBearerToken(rawToken: string): Promise<LocalTokenVerificationResult> {
    const trimmed = rawToken.trim();
    if (!trimmed) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Bearer token required",
      };
    }

    const payload = await this.readPayload();
    let matched: LocalAppTokenRecord | null = null;

    for (const record of Object.values(payload.localTokens)) {
      const candidateHex = hashLocalBearerToken(trimmed, record.tokenSalt);
      const candidateBuf = Buffer.from(candidateHex, "hex");
      const expectedBuf = Buffer.from(record.tokenSha256, "hex");
      if (
        candidateBuf.byteLength === expectedBuf.byteLength &&
        crypto.timingSafeEqual(candidateBuf, expectedBuf)
      ) {
        matched = record;
      }
    }

    if (!matched) {
      return {
        ok: false,
        status: 401,
        code: "invalid_token",
        message: "Invalid local MCP Bearer token",
      };
    }

    if (matched.revokedAt !== null) {
      return {
        ok: false,
        status: 403,
        code: "token_revoked",
        message: `Local MCP token for '${matched.clientId}' was revoked`,
      };
    }

    const grant = payload.grants.find((g) => g.clientId === matched.clientId);
    if (!grant) {
      return {
        ok: false,
        status: 403,
        code: "capability_denied",
        message: `Application '${matched.clientId}' has no capability grant`,
      };
    }
    if (grant.revokedAt !== null) {
      return {
        ok: false,
        status: 403,
        code: "capability_revoked",
        message: `Capability grant for application '${matched.clientId}' was revoked`,
      };
    }

    return {
      ok: true,
      clientId: matched.clientId,
      grant: structuredClone(grant),
    };
  }

  async checkAuthorization(params: {
    clientId: string;
    requiredCapabilities: readonly AppCapability[];
    requiresWrite?: boolean;
  }): Promise<AuthorizationDecision> {
    return await this.authorizer.check(params);
  }

  async getCachedCloudApps(): Promise<{
    clients: CachedCloudAiClient[];
    updatedAtIso: string | null;
  }> {
    const payload = await this.readPayload();
    return {
      clients: payload.cloudClients.map((c) => ({ ...c, scopes: [...c.scopes] })),
      updatedAtIso: payload.cloudUpdatedAtIso,
    };
  }

  async setCachedCloudApps(
    clients: readonly CachedCloudAiClient[],
    updatedAtIso: string | null,
  ): Promise<void> {
    await this.withIoLock(async () => {
      const current = await this.readPayloadUnlocked();
      await this.writePayloadUnlocked({
        ...current,
        cloudClients: clients.map((c) => ({
          id: c.id,
          name: c.name,
          scopes: [...c.scopes],
        })),
        cloudUpdatedAtIso: updatedAtIso,
      });
    });
  }

  async removeCachedCloudApp(clientId: string): Promise<void> {
    await this.withIoLock(async () => {
      const current = await this.readPayloadUnlocked();
      await this.writePayloadUnlocked({
        ...current,
        cloudClients: current.cloudClients.filter((c) => c.id !== clientId),
      });
    });
  }
}

export function createAiPermissionsStore(options: AiPermissionsStoreOptions = {}): AiPermissionsStore {
  return new AiPermissionsStore(options);
}
