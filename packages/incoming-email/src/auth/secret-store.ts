import type { SecretStore } from "@mnevie/connector-kit/platform";
import { z } from "zod";

export const MAX_EMAIL_ACCOUNTS_PER_VAULT = 5;

const AppPasswordSecretSchema = z.object({
  kind: z.literal("app_password"),
  password: z.string().min(1),
});

const MicrosoftOAuthSecretSchema = z.object({
  kind: z.literal("microsoft_oauth2"),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAtMs: z.number().finite(),
  accountEmail: z.string().email(),
  tenantId: z.string().optional(),
});

export const StoredEmailAccountSecretSchema = z.discriminatedUnion("kind", [
  AppPasswordSecretSchema,
  MicrosoftOAuthSecretSchema,
]);

export type AppPasswordSecret = z.infer<typeof AppPasswordSecretSchema>;
export type MicrosoftOAuthSecret = z.infer<typeof MicrosoftOAuthSecretSchema>;
export type StoredEmailAccountSecret = z.infer<typeof StoredEmailAccountSecretSchema>;

const ACCOUNT_INDEX_KEY = "email:account-ids";

function accountSecretKey(accountId: string): string {
  return `email:acct:${accountId}`;
}

export class EmailSecretStore {
  constructor(private readonly secretStore: SecretStore) {}

  async listStoredAccountIds(): Promise<string[]> {
    const raw = await this.secretStore.getSecret(ACCOUNT_INDEX_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
      }
    } catch {
      return [];
    }
    return [];
  }

  private async saveStoredAccountIds(ids: readonly string[]): Promise<void> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) {
      await this.secretStore.deleteSecret(ACCOUNT_INDEX_KEY);
      return;
    }
    await this.secretStore.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify(unique));
  }

  async getAccountSecret(accountId: string): Promise<StoredEmailAccountSecret | null> {
    const raw = await this.secretStore.getSecret(accountSecretKey(accountId));
    if (!raw) return null;
    try {
      const parsed = StoredEmailAccountSecretSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async setAccountSecret(
    accountId: string,
    secret: StoredEmailAccountSecret,
  ): Promise<void> {
    const validated = StoredEmailAccountSecretSchema.parse(secret);
    const existingIds = await this.listStoredAccountIds();
    if (!existingIds.includes(accountId) && existingIds.length >= MAX_EMAIL_ACCOUNTS_PER_VAULT) {
      throw new Error(
        `Maximum of ${MAX_EMAIL_ACCOUNTS_PER_VAULT} email accounts per vault reached.`,
      );
    }
    await this.secretStore.setSecret(accountSecretKey(accountId), JSON.stringify(validated));
    if (!existingIds.includes(accountId)) {
      await this.saveStoredAccountIds([...existingIds, accountId]);
    }
  }

  async deleteAccountSecret(accountId: string): Promise<void> {
    await this.secretStore.deleteSecret(accountSecretKey(accountId));
    const existingIds = await this.listStoredAccountIds();
    await this.saveStoredAccountIds(existingIds.filter((id) => id !== accountId));
  }

  async wipeAllAccountSecrets(): Promise<void> {
    const existingIds = await this.listStoredAccountIds();
    for (const id of existingIds) {
      await this.secretStore.deleteSecret(accountSecretKey(id));
    }
    await this.secretStore.deleteSecret(ACCOUNT_INDEX_KEY);
  }
}
