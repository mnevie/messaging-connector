import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "../..");

const ADDRESSBOOK_ENTITLEMENT_PATTERN =
  /<key>com\.apple\.security\.personal-information\.addressbook<\/key>\s*<true\/>/;

function assertValidPlistStructure(content: string): void {
  expect(content).toContain('<?xml version="1.0" encoding="UTF-8"?>');
  expect(content).toContain("<plist version=\"1.0\">");
  expect(content).toContain("<dict>");
  expect(content).toContain("</dict>");
  expect(content).toContain("</plist>");
}

describe("macOS Hardened Runtime Contacts entitlements", () => {
  it("declares com.apple.security.personal-information.addressbook in both macOS entitlement plists", () => {
    for (const relPath of [
      "build/entitlements.mac.plist",
      "build/entitlements.mac.inherit.plist",
    ]) {
      const fullPath = path.join(desktopRoot, relPath);
      const content = fs.readFileSync(fullPath, "utf8");
      assertValidPlistStructure(content);
      expect(content, `${relPath} must enable addressbook entitlement`).toMatch(
        ADDRESSBOOK_ENTITLEMENT_PATTERN,
      );
    }
  });

  it("wires entitlement plists and NSContactsUsageDescription in both electron-builder configs", () => {
    for (const configName of ["electron-builder.release.yml", "electron-builder.smoke.yml"]) {
      const content = fs.readFileSync(path.join(desktopRoot, configName), "utf8");
      expect(content).toContain("entitlements: build/entitlements.mac.plist");
      expect(content).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");
      expect(content).toContain("NSContactsUsageDescription:");
    }
  });

  it("embeds NSContactsUsageDescription in mnevie-contacts-helper Info.plist", () => {
    const helperInfoPlist = path.join(
      repoRoot,
      "packages/incoming-apple-messages/native/contacts-helper/Info.plist",
    );
    const content = fs.readFileSync(helperInfoPlist, "utf8");
    assertValidPlistStructure(content);
    expect(content).toMatch(/<key>NSContactsUsageDescription<\/key>\s*<string>[^<]+<\/string>/);
  });
});
