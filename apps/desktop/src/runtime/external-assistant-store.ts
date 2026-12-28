import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SecretStore } from "@mnevie/connector-kit/platform";
import type { ExternalAssistantProvider } from "./external-assistant-discovery.js";

export const EXTERNAL_ASSISTANTS_ENC_FILE = "external-assistants.enc.json" as const;
const EXTERNAL_ASSISTANTS_SECRET_KEY = "external_assistants_enc_key_v1" as const;

export interface ExternalAssistantApprovalRecord {
  provider: ExternalAssistantProvider;
  displayName: string;
  approved: boolean;
  canFeedQa: boolean;
  canTaskDelegation: boolean;
  updatedAtIso: string;
}

interface PersistedApprovalsPayload {
  version: 1;
  records: Record<ExternalAssistantProvider, ExternalAssistantApprovalRecord>;
}

interface EncryptedEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

function createDefaultRecord(
  provider: ExternalAssistantProvider,
  displayName: string,
): ExternalAssistantApprovalRecord {
  return {
    provider,
    displayName,
    approved: false,
    canFeedQa: true,
    canTaskDelegation: true,
    updatedAtIso: new Date(0).toISOString(),
  };
}

function createEmptyPayload(): PersistedApprovalsPayload {
  return {
    version: 1,
    records: {
      claude: createDefaultRecord("claude", "Claude"),
      chatgpt: createDefaultRecord("chatgpt", "ChatGPT"),
      gemini: createDefaultRecord("gemini", "Gemini"),
      muse: createDefaultRecord("muse", "Muse"),
    },
  };
}

export class ExternalAssistantApprovalStore {
  private readonly getFilePathFn: () => string;
  private readonly secretStore?: SecretStore;
  private readonly explicitKeyHex?: string;
  private fallbackKeyBuf: Buffer | null = null;

  constructor(options: {
    userDataDir?: string;
    filePath?: string;
    getFilePath?: () => string;
    secretStore?: SecretStore;
    encryptionKeyHex?: string;
  }) {
    this.getFilePathFn =
      options.getFilePath ??
      (() =>
        options.filePath ??
        path.join(options.userDataDir ?? ".", EXTERNAL_ASSISTANTS_ENC_FILE));
    this.secretStore = options.secretStore;
    this.explicitKeyHex = options.encryptionKeyHex;
  }

  private async getOrCreateKey(): Promise<Buffer> {
    if (this.explicitKeyHex) {
      return Buffer.from(this.explicitKeyHex, "hex");
    }
    if (this.secretStore) {
      const existing = await this.secretStore.getSecret(EXTERNAL_ASSISTANTS_SECRET_KEY);
      if (existing && /^[0-9a-f]{64}$/i.test(existing.trim())) {
        return Buffer.from(existing.trim(), "hex");
      }
      const generated = crypto.randomBytes(32);
      await this.secretStore.setSecret(
        EXTERNAL_ASSISTANTS_SECRET_KEY,
        generated.toString("hex"),
      );
      return generated;
    }
    if (!this.fallbackKeyBuf) {
      this.fallbackKeyBuf = crypto.createHash("sha256").update(this.getFilePathFn()).digest();
    }
    return this.fallbackKeyBuf;
  }

  private async loadPayload(): Promise<PersistedApprovalsPayload> {
    const filePath = this.getFilePathFn();
    if (!fs.existsSync(filePath)) {
      return createEmptyPayload();
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const envelope = JSON.parse(raw) as EncryptedEnvelope;
      if (envelope.v !== 1 || envelope.alg !== "aes-256-gcm") {
        return createEmptyPayload();
      }
      const key = await this.getOrCreateKey();
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(envelope.iv, "base64"),
        { authTagLength: 16 },
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const parsed = JSON.parse(decrypted) as PersistedApprovalsPayload;
      const base = createEmptyPayload();
      return {
        version: 1,
        records: {
          claude: parsed.records?.claude ?? base.records.claude,
          chatgpt: parsed.records?.chatgpt ?? base.records.chatgpt,
          gemini: parsed.records?.gemini ?? base.records.gemini,
          muse: parsed.records?.muse ?? base.records.muse,
        },
      };
    } catch {
      return createEmptyPayload();
    }
  }

  private async savePayload(payload: PersistedApprovalsPayload): Promise<void> {
    const filePath = this.getFilePathFn();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const key = await this.getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelope = {
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  async getAll(): Promise<ExternalAssistantApprovalRecord[]> {
    const payload = await this.loadPayload();
    return Object.values(payload.records);
  }

  async getForProvider(
    provider: ExternalAssistantProvider,
  ): Promise<ExternalAssistantApprovalRecord> {
    const payload = await this.loadPayload();
    return payload.records[provider];
  }

  async setApproval(input: {
    provider: ExternalAssistantProvider;
    approved?: boolean;
    canFeedQa?: boolean;
    canTaskDelegation?: boolean;
  }): Promise<ExternalAssistantApprovalRecord> {
    const payload = await this.loadPayload();
    const current = payload.records[input.provider];
    const next: ExternalAssistantApprovalRecord = {
      ...current,
      approved: input.approved !== undefined ? input.approved : current.approved,
      canFeedQa: input.canFeedQa !== undefined ? input.canFeedQa : current.canFeedQa,
      canTaskDelegation:
        input.canTaskDelegation !== undefined
          ? input.canTaskDelegation
          : current.canTaskDelegation,
      updatedAtIso: new Date().toISOString(),
    };
    payload.records[input.provider] = next;
    await this.savePayload(payload);
    return next;
  }
}
