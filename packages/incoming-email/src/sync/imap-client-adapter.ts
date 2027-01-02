import { ImapFlow } from "imapflow";
import type { EmailFolderInfo } from "../types.js";

export type ImapAuthParams =
  | { kind: "app_password"; user: string; pass: string }
  | { kind: "microsoft_oauth2"; user: string; accessToken: string };

export interface ImapConnectionParams {
  host: string;
  port: number;
  secure: boolean;
  auth: ImapAuthParams;
  timeoutMs?: number;
}

export interface ImapFetchedMessage {
  uid: number;
  internalDateIso?: string;
  rawSource: Buffer;
}

export interface ImapFolderOpenResult {
  uidValidity: string;
  exists: number;
  uidNext: number;
}

export interface ImapSession {
  listFolders(): Promise<EmailFolderInfo[]>;
  openFolder(path: string): Promise<ImapFolderOpenResult>;
  searchUids(params: { minUid?: number; sinceDate?: Date }): Promise<number[]>;
  fetchRawMessages(uids: readonly number[]): Promise<ImapFetchedMessage[]>;
  waitForNewMail(signal: AbortSignal): Promise<"new_mail" | "timeout" | "aborted">;
  close(): Promise<void>;
}

export interface ImapClientAdapter {
  verifyAndListFolders(params: ImapConnectionParams): Promise<EmailFolderInfo[]>;
  connect(params: ImapConnectionParams): Promise<ImapSession>;
}

function createImapFlowInstance(params: ImapConnectionParams): ImapFlow {
  return new ImapFlow({
    host: params.host,
    port: params.port,
    secure: params.secure,
    ...(params.secure ? {} : { requireTLS: true }),
    auth:
      params.auth.kind === "app_password"
        ? { user: params.auth.user, pass: params.auth.pass }
        : { user: params.auth.user, accessToken: params.auth.accessToken },
    logger: false,
    connectionTimeout: params.timeoutMs ?? 15_000,
    greetingTimeout: params.timeoutMs ?? 15_000,
    socketTimeout: 60_000,
    tls: {
      rejectUnauthorized: true,
    },
  });
}

function mapListResponse(
  boxes: Awaited<ReturnType<ImapFlow["list"]>>,
): EmailFolderInfo[] {
  return boxes.map((box) => ({
    path: box.path,
    name: box.name,
    specialUse: box.specialUse ?? null,
  }));
}

export class ImapFlowClientAdapter implements ImapClientAdapter {
  async verifyAndListFolders(params: ImapConnectionParams): Promise<EmailFolderInfo[]> {
    const client = createImapFlowInstance(params);
    try {
      await client.connect();
      const boxes = await client.list();
      return mapListResponse(boxes);
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }

  async connect(params: ImapConnectionParams): Promise<ImapSession> {
    const client = createImapFlowInstance(params);
    await client.connect();

    return {
      async listFolders(): Promise<EmailFolderInfo[]> {
        const boxes = await client.list();
        return mapListResponse(boxes);
      },

      async openFolder(folderPath: string): Promise<ImapFolderOpenResult> {
        const info = await client.mailboxOpen(folderPath, { readOnly: true });
        return {
          uidValidity: String(info.uidValidity ?? "0"),
          exists: Number(info.exists ?? 0),
          uidNext: Number(info.uidNext ?? 1),
        };
      },

      async searchUids(searchParams): Promise<number[]> {
        const criteria: Record<string, unknown> = {};
        if (searchParams.minUid !== undefined && searchParams.minUid > 1) {
          criteria.uid = `${searchParams.minUid}:*`;
        }
        if (searchParams.sinceDate) {
          criteria.since = searchParams.sinceDate;
        }
        if (Object.keys(criteria).length === 0) {
          criteria.all = true;
        }
        const res = await client.search(criteria, { uid: true });
        return Array.isArray(res) ? res.filter((n) => Number.isInteger(n) && n > 0) : [];
      },

      async fetchRawMessages(uids: readonly number[]): Promise<ImapFetchedMessage[]> {
        if (uids.length === 0) return [];
        const range = uids.join(",");
        const out: ImapFetchedMessage[] = [];
        for await (const msg of client.fetch(
          range,
          { uid: true, internalDate: true, source: true },
          { uid: true },
        )) {
          if (!msg.source) continue;
          const rawSource = Buffer.isBuffer(msg.source)
            ? msg.source
            : Buffer.from(msg.source);
          const internalDateIso =
            msg.internalDate instanceof Date && Number.isFinite(msg.internalDate.getTime())
              ? msg.internalDate.toISOString()
              : undefined;
          out.push({
            uid: msg.uid,
            ...(internalDateIso ? { internalDateIso } : {}),
            rawSource,
          });
        }
        return out;
      },

      async waitForNewMail(signal: AbortSignal): Promise<"new_mail" | "timeout" | "aborted"> {
        if (signal.aborted) return "aborted";
        return new Promise<"new_mail" | "timeout" | "aborted">((resolve) => {
          let settled = false;
          const done = (result: "new_mail" | "timeout" | "aborted") => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            client.off("exists", onExists);
            signal.removeEventListener("abort", onAbort);
            resolve(result);
          };

          const onExists = () => done("new_mail");
          const onAbort = () => done("aborted");

          const timer = setTimeout(() => done("timeout"), 120_000);
          client.on("exists", onExists);
          signal.addEventListener("abort", onAbort, { once: true });

          void client.idle().catch(() => {
            done("timeout");
          });
        });
      },

      async close(): Promise<void> {
        try {
          await client.logout();
        } catch {
          client.close();
        }
      },
    };
  }
}
