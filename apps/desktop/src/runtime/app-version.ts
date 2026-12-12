import fs from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Reads the desktop application version from `apps/desktop/package.json`.
 * Works from `src/runtime/`, compiled `dist/runtime/`, and packaged `app.asar/dist/runtime/`.
 */
export function readDesktopPackageVersion(): string {
  const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
  const raw = fs.readFileSync(pkgPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || parsed.version.trim().length === 0) {
    throw new Error(`Invalid or missing version in ${pkgPath}`);
  }
  return parsed.version.trim();
}

export const DESKTOP_CONNECTOR_VERSION: string = readDesktopPackageVersion();
