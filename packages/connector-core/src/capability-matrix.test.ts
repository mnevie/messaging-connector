import { describe, expect, it } from "vitest";
import {
  ConnectorCapabilitiesSchema,
  PluginLoader,
  evaluateConnectorCapabilityMatrix,
  type HostRuntimeKind,
  type RuntimeMode,
} from "./plugin-loader.js";
import type { ConnectorPluginManifest, PlatformKind } from "./ui-types.js";

const PLATFORMS: readonly PlatformKind[] = ["macos", "windows", "linux"];
const HOST_KINDS: readonly HostRuntimeKind[] = ["desktop", "headless"];
const RUNTIME_MODES: readonly RuntimeMode[] = ["single_user", "family"];

const APPLE_MESSAGES_MANIFEST: ConnectorPluginManifest = {
  apiVersion: "1.0",
  id: "apple-messages",
  direction: "incoming",
  displayName: "Apple Messages",
  subtitle: "iMessage, SMS & RCS via local Messages database",
  platforms: ["macos"],
  capabilities: {
    chatFilters: true,
    attachments: true,
    syncWindow: true,
    diagnostics: true,
    singleUserOnly: true,
    headlessSupported: false,
  },
  configSchema: { type: "object" },
};

const GOOGLE_MESSAGES_MANIFEST: ConnectorPluginManifest = {
  apiVersion: "1.0",
  id: "google-messages",
  direction: "incoming",
  displayName: "Google Messages",
  subtitle: "Android SMS, MMS & RCS via Google Messages for Web",
  platforms: ["macos", "windows"],
  capabilities: {
    chatFilters: true,
    attachments: true,
    syncWindow: true,
    diagnostics: true,
    singleUserOnly: true,
    headlessSupported: false,
  },
  configSchema: { type: "object" },
};

const WHATSAPP_MANIFEST: ConnectorPluginManifest = {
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
  configSchema: { type: "object" },
};

const HOSTED_EMAIL_MANIFEST: ConnectorPluginManifest = {
  apiVersion: "1.0",
  id: "hosted-email",
  direction: "incoming",
  displayName: "Hosted Email",
  subtitle: "Encrypted pending inbox email forwarding",
  platforms: ["macos", "windows", "linux"],
  capabilities: {
    attachments: true,
    diagnostics: true,
    singleUserOnly: false,
    headlessSupported: true,
  },
  configSchema: { type: "object" },
};

describe("ADR 008 §3.5 Connector Capability Matrix (MNE-861)", () => {
  it("applies safe defaults on ConnectorCapabilitiesSchema", () => {
    const parsed = ConnectorCapabilitiesSchema.parse({});
    expect(parsed.singleUserOnly).toBe(false);
    expect(parsed.headlessSupported).toBe(true);
  });

  it("evaluates every cell of the 3x2x2 matrix for apple-messages", () => {
    for (const platform of PLATFORMS) {
      for (const hostKind of HOST_KINDS) {
        for (const runtimeMode of RUNTIME_MODES) {
          const res = evaluateConnectorCapabilityMatrix({
            manifest: APPLE_MESSAGES_MANIFEST,
            platform,
            hostKind,
            runtimeMode,
          });
          const expectedAvailable =
            platform === "macos" && hostKind === "desktop" && runtimeMode === "single_user";
          expect(res.available, `apple-messages ${platform}/${hostKind}/${runtimeMode}`).toBe(
            expectedAvailable,
          );
          if (expectedAvailable) {
            expect(res.unavailableReason).toBeNull();
          } else {
            expect(res.unavailableReason).toBeTruthy();
          }
        }
      }
    }
  });

  it("evaluates every cell of the 3x2x2 matrix for google-messages", () => {
    for (const platform of PLATFORMS) {
      for (const hostKind of HOST_KINDS) {
        for (const runtimeMode of RUNTIME_MODES) {
          const res = evaluateConnectorCapabilityMatrix({
            manifest: GOOGLE_MESSAGES_MANIFEST,
            platform,
            hostKind,
            runtimeMode,
          });
          const expectedAvailable =
            (platform === "macos" || platform === "windows") &&
            hostKind === "desktop" &&
            runtimeMode === "single_user";
          expect(res.available, `google-messages ${platform}/${hostKind}/${runtimeMode}`).toBe(
            expectedAvailable,
          );
          if (expectedAvailable) {
            expect(res.unavailableReason).toBeNull();
          } else {
            expect(res.unavailableReason).toBeTruthy();
          }
        }
      }
    }
  });

  it("evaluates every cell of the 3x2x2 matrix for whatsapp (all 12 combinations allowed)", () => {
    for (const platform of PLATFORMS) {
      for (const hostKind of HOST_KINDS) {
        for (const runtimeMode of RUNTIME_MODES) {
          const res = evaluateConnectorCapabilityMatrix({
            manifest: WHATSAPP_MANIFEST,
            platform,
            hostKind,
            runtimeMode,
          });
          expect(res.available, `whatsapp ${platform}/${hostKind}/${runtimeMode}`).toBe(true);
          expect(res.unavailableReason).toBeNull();
        }
      }
    }
  });

  it("evaluates every cell of the 3x2x2 matrix for hosted-email (all 12 combinations allowed)", () => {
    for (const platform of PLATFORMS) {
      for (const hostKind of HOST_KINDS) {
        for (const runtimeMode of RUNTIME_MODES) {
          const res = evaluateConnectorCapabilityMatrix({
            manifest: HOSTED_EMAIL_MANIFEST,
            platform,
            hostKind,
            runtimeMode,
          });
          expect(res.available, `hosted-email ${platform}/${hostKind}/${runtimeMode}`).toBe(true);
          expect(res.unavailableReason).toBeNull();
        }
      }
    }
  });

  it("enforces runtimeMode and hostKind gating in PluginLoader during discovery", async () => {
    const overrides = {
      "apple-messages": { manifest: APPLE_MESSAGES_MANIFEST, create: async () => ({}) },
      "google-messages": { manifest: GOOGLE_MESSAGES_MANIFEST, create: async () => ({}) },
      whatsapp: { manifest: WHATSAPP_MANIFEST, create: async () => ({}) },
    };

    const config = {
      version: "1" as const,
      incoming: [
        { id: "apple-messages", package: "@mnevie/incoming-apple-messages", enabled: true, config: {} },
        { id: "google-messages", package: "@mnevie/incoming-google-messages", enabled: true, config: {} },
        { id: "whatsapp", package: "@mnevie/incoming-whatsapp", enabled: true, config: {} },
      ],
      outgoing: [],
      routes: [],
    };

    const familyLoader = new PluginLoader({
      importer: async () => {
        throw new Error("should use override");
      },
      overrides,
      runtimeMode: "family",
      hostKind: "desktop",
    });

    const macFamily = await familyLoader.loadConfiguredPlugins(config, "macos");
    const byId = new Map(macFamily.incoming.map((d) => [d.manifest.id, d]));

    expect(byId.get("apple-messages")?.available).toBe(false);
    expect(byId.get("apple-messages")?.unavailableReason).toContain("single-user");
    expect(byId.get("google-messages")?.available).toBe(false);
    expect(byId.get("google-messages")?.unavailableReason).toContain("single-user");
    expect(byId.get("whatsapp")?.available).toBe(true);
    expect(byId.get("whatsapp")?.unavailableReason).toBeNull();

    const headlessLoader = new PluginLoader({
      importer: async () => {
        throw new Error("should use override");
      },
      overrides,
      runtimeMode: "single_user",
      hostKind: "headless",
    });

    const macHeadless = await headlessLoader.loadConfiguredPlugins(config, "macos");
    const headlessById = new Map(macHeadless.incoming.map((d) => [d.manifest.id, d]));
    expect(headlessById.get("apple-messages")?.available).toBe(false);
    expect(headlessById.get("apple-messages")?.unavailableReason).toContain("headless");
    expect(headlessById.get("google-messages")?.available).toBe(false);
    expect(headlessById.get("google-messages")?.unavailableReason).toContain("headless");
    expect(headlessById.get("whatsapp")?.available).toBe(true);

    const linuxHeadless = await headlessLoader.loadConfiguredPlugins(config, "linux");
    const linuxById = new Map(linuxHeadless.incoming.map((d) => [d.manifest.id, d]));
    expect(linuxById.get("whatsapp")?.available).toBe(true);
    expect(linuxById.get("apple-messages")?.available).toBe(false);
    expect(linuxById.get("google-messages")?.available).toBe(false);
  });
});
