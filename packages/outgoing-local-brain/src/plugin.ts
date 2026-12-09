import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import type {
  ConnectorPluginContext,
  OutgoingConnectorPlugin,
} from "@mnevie/connector-core";
import {
  LocalBrainOutgoingInstance,
  OutgoingLocalBrainConfigSchema,
  type LocalBrainOutgoingConfig,
} from "./local-brain-outgoing.js";

export { OutgoingLocalBrainConfigSchema };

export const localBrainOutgoingPlugin: OutgoingConnectorPlugin<LocalBrainOutgoingConfig> = {
  manifest: {
    apiVersion: "1.0",
    id: "local-brain",
    direction: "outgoing",
    displayName: "Local Brain",
    subtitle: "Encrypted local Vault capture over isolated IPC",
    platforms: ["macos", "windows", "linux"],
    capabilities: {
      diagnostics: true,
      perSourceInstallations: true,
    },
    configSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          title: "Vault Capture IPC Channel",
          default: VAULT_CAPTURE_IPC_CHANNEL,
        },
        batchSize: {
          type: "integer",
          title: "Capture Batch Size",
          minimum: 1,
          maximum: 100,
          default: 50,
        },
        shadowMode: {
          type: "boolean",
          title: "Dual-Run Shadow Mode",
          default: true,
        },
        shadowParityEnabled: {
          type: "boolean",
          title: "Shadow Parity Execution",
          default: true,
        },
        authorityMode: {
          type: "string",
          title: "Brain Authority Mode",
          enum: ["cloud_legacy", "desktop_primary"],
          default: "cloud_legacy",
        },
      },
      additionalProperties: true,
    },
    defaultConfig: {
      channel: VAULT_CAPTURE_IPC_CHANNEL,
      batchSize: 50,
      shadowMode: true,
      shadowParityEnabled: true,
      authorityMode: "cloud_legacy",
    },
  },

  async create(
    ctx: ConnectorPluginContext<LocalBrainOutgoingConfig>,
  ): Promise<LocalBrainOutgoingInstance> {
    return await LocalBrainOutgoingInstance.create(ctx);
  },
};

export const plugin = localBrainOutgoingPlugin;
export default localBrainOutgoingPlugin;
