import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getPlatformKind, type PlatformKind } from "@mnevie/connector-kit/platform";

const execFileAsync = promisify(execFile);

let cachedLoginShellPath: string | null | undefined;
let loginShellPathInflight: Promise<string | null> | null = null;

function splitPathEntries(rawPath: string | undefined, delimiter: string): string[] {
  if (!rawPath) return [];
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function getStandardCliDirs(homeDir: string, platform: PlatformKind): string[] {
  if (platform === "windows") {
    const appData = process.env["APPDATA"]?.trim();
    return [
      ...(appData ? [path.win32.join(appData, "npm")] : []),
      path.win32.join(homeDir, ".local", "bin"),
      path.win32.join(homeDir, ".gemini", "bin"),
      path.win32.join(homeDir, ".volta", "bin"),
      path.win32.join(homeDir, ".bun", "bin"),
    ];
  }

  return [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    path.posix.join(homeDir, ".local", "bin"),
    path.posix.join(homeDir, ".gemini", "bin"),
    path.posix.join(homeDir, ".npm-global", "bin"),
    path.posix.join(homeDir, "Library", "pnpm"),
    path.posix.join(homeDir, ".local", "share", "pnpm"),
    path.posix.join(homeDir, ".volta", "bin"),
    path.posix.join(homeDir, ".bun", "bin"),
    path.posix.join(homeDir, ".asdf", "shims"),
    path.posix.join(homeDir, ".local", "share", "mise", "shims"),
    path.posix.join(homeDir, ".nvm", "current", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
}

/**
 * Builds a deduplicated PATH string preserving `basePath` entries first,
 * followed by `extraDirs` and standard user/package-manager binary directories.
 */
export function buildAugmentedCliPath(options?: {
  basePath?: string;
  homeDir?: string;
  platform?: PlatformKind;
  extraDirs?: string[];
}): string {
  const platform = options?.platform ?? getPlatformKind();
  const delimiter = platform === "windows" ? ";" : ":";
  const homeDir = options?.homeDir ?? homedir();

  const seen = new Set<string>();
  const ordered: string[] = [];

  const appendEntries = (entries: string[]) => {
    for (const entry of entries) {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      ordered.push(trimmed);
    }
  };

  appendEntries(splitPathEntries(options?.basePath, delimiter));
  if (options?.extraDirs) {
    for (const extra of options.extraDirs) {
      appendEntries(splitPathEntries(extra, delimiter));
    }
  }
  appendEntries(getStandardCliDirs(homeDir, platform));

  return ordered.join(delimiter);
}

/**
 * Resolves the user's login-shell PATH on POSIX systems and caches the result
 * for the lifetime of the process. Returns null on Windows or if probing fails.
 */
export async function resolveLoginShellPath(options?: {
  shell?: string;
  timeoutMs?: number;
  platform?: PlatformKind;
}): Promise<string | null> {
  const platform = options?.platform ?? getPlatformKind();
  if (platform === "windows") return null;

  if (cachedLoginShellPath !== undefined) {
    return cachedLoginShellPath;
  }
  if (loginShellPathInflight) {
    return loginShellPathInflight;
  }

  const shell =
    options?.shell?.trim() ||
    process.env["SHELL"]?.trim() ||
    (platform === "macos" ? "/bin/zsh" : "/bin/sh");
  const timeoutMs = options?.timeoutMs ?? 1500;

  loginShellPathInflight = (async () => {
    try {
      const { stdout } = await execFileAsync(shell, ["-lc", 'printf \'%s\' "$PATH"'], {
        timeout: timeoutMs,
        encoding: "utf8",
      });
      const resolved = stdout.trim();
      cachedLoginShellPath = resolved.length > 0 ? resolved : null;
    } catch {
      cachedLoginShellPath = null;
    } finally {
      loginShellPathInflight = null;
    }
    return cachedLoginShellPath;
  })();

  return loginShellPathInflight;
}

/**
 * Returns a process environment with an augmented PATH suitable for locating
 * and executing user-installed AI CLIs from packaged GUI apps.
 */
export async function getCliRuntimeEnv(options?: {
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: PlatformKind;
  loginShellPath?: string | null;
}): Promise<NodeJS.ProcessEnv> {
  const baseEnv = options?.baseEnv ?? process.env;
  const platform = options?.platform ?? getPlatformKind();
  const loginShellPath =
    options?.loginShellPath !== undefined
      ? options.loginShellPath
      : await resolveLoginShellPath({ platform });

  const mergedPath = buildAugmentedCliPath({
    basePath: baseEnv["PATH"],
    homeDir: options?.homeDir,
    platform,
    extraDirs: loginShellPath ? [loginShellPath] : undefined,
  });

  return {
    ...baseEnv,
    PATH: mergedPath,
  };
}

export function resetCachedLoginShellPathForTests(): void {
  cachedLoginShellPath = undefined;
  loginShellPathInflight = null;
}
