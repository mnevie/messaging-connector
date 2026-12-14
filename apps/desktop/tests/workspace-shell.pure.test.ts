import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZER_BASE_URL,
  ORGANIZER_VIEW_WEB_PREFERENCES,
  WORKSPACE_TOPBAR_HEIGHT_PX,
  isAllowedOrganizerNavigation,
  resolveOrganizerUrl,
} from "../src/ui/control-window.js";

describe("Desktop Organizer WebContentsView & Workspace Shell", () => {
  it("resolves default and custom organizer URLs with embedded=desktop", () => {
    expect(resolveOrganizerUrl()).toBe(`${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`);
    expect(resolveOrganizerUrl("")).toBe(`${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`);
    expect(resolveOrganizerUrl("https://staging.example.com/")).toBe(
      "https://staging.example.com/?embedded=desktop",
    );
    expect(resolveOrganizerUrl("http://localhost:3000")).toBe(
      "http://localhost:3000/?embedded=desktop",
    );
    expect(resolveOrganizerUrl("javascript:alert(1)")).toBe(
      `${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`,
    );
    expect(resolveOrganizerUrl("file:///etc/passwd")).toBe(
      `${DEFAULT_ORGANIZER_BASE_URL}/?embedded=desktop`,
    );
  });

  it("restricts organizer WebContentsView navigation to same origin and trusted OAuth hosts", () => {
    const base = "https://mnevie.com/?embedded=desktop";
    expect(isAllowedOrganizerNavigation("https://mnevie.com/tasks", base)).toBe(true);
    expect(isAllowedOrganizerNavigation("https://accounts.google.com/o/oauth2/v2/auth", base)).toBe(
      true,
    );
    expect(isAllowedOrganizerNavigation("https://appleid.apple.com/auth/authorize", base)).toBe(
      true,
    );
    expect(isAllowedOrganizerNavigation("https://evil.example.com/phish", base)).toBe(false);
    expect(isAllowedOrganizerNavigation("file:///etc/passwd", base)).toBe(false);
    expect(isAllowedOrganizerNavigation("javascript:alert(1)", base)).toBe(false);
  });

  it("enforces isolated sandboxed webPreferences on Organizer WebContentsView", () => {
    expect(WORKSPACE_TOPBAR_HEIGHT_PX).toBe(44);
    expect(ORGANIZER_VIEW_WEB_PREFERENCES).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      partition: "persist:mnevie-organizer",
    });
  });

  it("renders horizontal icon-left Organizer and Brain tabs in app.html", () => {
    const htmlPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../src/ui/app.html",
    );
    const html = fs.readFileSync(htmlPath, "utf8");
    expect(html).toContain('id="tab-organizer"');
    expect(html).toContain('id="tab-brain"');
    expect(html).toContain("<span>Organizer</span>");
    expect(html).toContain("<span>Brain</span>");
    expect(html).toContain("← Back to Organizer");
    expect(html).not.toContain("<span>Org</span>");

    // Restart to update button sits in the topbar immediately next to Organizer & Brain tabs, initially hidden.
    expect(html).toContain('id="btn-restart-to-update"');
    expect(html).toContain("Restart to update");
    const tabsEndIdx = html.indexOf("</div>", html.indexOf('id="tab-brain"'));
    const restartBtnIdx = html.indexOf('id="btn-restart-to-update"');
    const actionsIdx = html.indexOf('class="workspace-actions"');
    expect(tabsEndIdx).toBeGreaterThan(0);
    expect(restartBtnIdx).toBeGreaterThan(tabsEndIdx);
    expect(restartBtnIdx).toBeLessThan(actionsIdx);
  });
});
