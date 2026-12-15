import type {
  ConnectorPluginContext,
  IncomingConnectorPlugin,
} from "@mnevie/connector-core";
import { WhatsAppIncomingInstance } from "./runtime/whatsapp-connector.js";
import type { WhatsAppIncomingConfig } from "./types.js";

export const whatsappIncomingPlugin: IncomingConnectorPlugin<WhatsAppIncomingConfig> = {
  manifest: {
    apiVersion: "1.0",
    id: "whatsapp",
    direction: "incoming",
    displayName: "WhatsApp",
    subtitle: "Linked WhatsApp device (QR or phone pairing)",
    platforms: ["macos", "windows", "linux"],
    capabilities: {
      chatFilters: true,
      attachments: true,
      syncWindow: true,
      diagnostics: true,
      singleUserOnly: false,
      headlessSupported: true,
    },
    configSchema: {
      type: "object",
      properties: {
        profileId: {
          type: "string",
          title: "Profile ID (optional isolation scope)",
        },
        autoStartWorker: {
          type: "boolean",
          title: "Auto-start WhatsApp worker",
          default: true,
        },
        syncMode: {
          type: "string",
          title: "Initial sync mode",
          enum: ["live", "backfill"],
          default: "live",
        },
        backfillDays: {
          type: "integer",
          title: "Backfill window (days)",
          minimum: 1,
          maximum: 7,
          default: 7,
        },
        mediaDownloadTimeoutMs: {
          type: "integer",
          title: "Media download timeout (ms)",
          minimum: 1000,
          default: 30000,
        },
      },
      additionalProperties: true,
    },
    defaultConfig: {
      autoStartWorker: true,
    },
  },

  async create(
    ctx: ConnectorPluginContext<WhatsAppIncomingConfig>,
  ): Promise<WhatsAppIncomingInstance> {
    return await WhatsAppIncomingInstance.create(ctx);
  },
};

export const plugin = whatsappIncomingPlugin;
export default whatsappIncomingPlugin;
