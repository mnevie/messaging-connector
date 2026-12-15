import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HostRuntimeKind, RuntimeMode } from "@mnevie/connector-core";
import { DESKTOP_CONNECTOR_VERSION } from "../runtime/app-version.js";
import { startHeadlessDaemon, type HeadlessDaemonHandle } from "./daemon-core.js";
import type { DeploymentProviderPreference } from "../runtime/key-providers.js";

export interface DaemonCliOptions {
  baseDir: string;
  installationId: string;
  profileId: string;
  runtimeMode: RuntimeMode;
  hostKind: HostRuntimeKind;
  keyProviderPreference: DeploymentProviderPreference;
  keyfilePath?: string;
  trustedOrigin?: string;
  printVersion?: boolean;
  embeddedDaemon?: boolean;
  launchSecretPipeFd?: number;
}

export function readLaunchSecretFromPipeFd(fd: number): string | null {
  if (!Number.isInteger(fd) || fd < 3) {
    return null;
  }
  try {
    const raw = fs.readFileSync(fd, "utf8");
    const line = raw.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (!line) return null;
    const parsed = JSON.parse(line) as { type?: unknown; protocolVersion?: unknown; secret?: unknown };
    if (
      parsed.type === "launch_secret" &&
      parsed.protocolVersion === 1 &&
      typeof parsed.secret === "string" &&
      parsed.secret.trim().length >= 16
    ) {
      return parsed.secret.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export function parseDaemonCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): DaemonCliOptions {
  let baseDir = env["MNEVIE_DATA_DIR"]?.trim() || path.resolve(process.cwd(), ".mnevie-daemon");
  let installationId = env["MNEVIE_INSTALLATION_ID"]?.trim() || "default-installation";
  let profileId = env["MNEVIE_PROFILE_ID"]?.trim() || "default";
  let runtimeMode: RuntimeMode =
    env["MNEVIE_RUNTIME_MODE"] === "family" ? "family" : "single_user";
  let hostKind: HostRuntimeKind =
    env["MNEVIE_HOST_KIND"] === "desktop" ? "desktop" : "headless";
  let keyProviderPreference: DeploymentProviderPreference = "auto";
  let keyfilePath = env["MNEVIE_KEYFILE_PATH"]?.trim() || undefined;
  let trustedOrigin = env["MNEVIE_TRUSTED_ORIGIN"]?.trim() || undefined;
  let printVersion = false;
  const embeddedDaemon = env["MNEVIE_EMBEDDED_DAEMON"] === "1";
  const rawPipeFd = env["MNEVIE_LAUNCH_SECRET_FD"]?.trim();
  const parsedPipeFd = rawPipeFd ? Number.parseInt(rawPipeFd, 10) : Number.NaN;
  const launchSecretPipeFd =
    Number.isInteger(parsedPipeFd) && parsedPipeFd >= 3 ? parsedPipeFd : undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--data-dir" && next) {
      baseDir = path.resolve(next);
      i += 1;
    } else if (arg === "--installation-id" && next) {
      installationId = next;
      i += 1;
    } else if (arg === "--profile-id" && next) {
      profileId = next;
      i += 1;
    } else if (arg === "--runtime-mode" && (next === "single_user" || next === "family")) {
      runtimeMode = next;
      i += 1;
    } else if (arg === "--host-kind" && (next === "desktop" || next === "headless")) {
      hostKind = next;
      i += 1;
    } else if (
      arg === "--key-provider" &&
      (next === "auto" ||
        next === "macos_keychain" ||
        next === "windows_dpapi" ||
        next === "linux_systemd_credential" ||
        next === "docker_keyfile")
    ) {
      keyProviderPreference = next;
      i += 1;
    } else if (arg === "--keyfile" && next) {
      keyfilePath = path.resolve(next);
      i += 1;
    } else if (arg === "--trusted-origin" && next) {
      trustedOrigin = next;
      i += 1;
    } else if (arg === "--version") {
      printVersion = true;
    }
  }

  return {
    baseDir,
    installationId,
    profileId,
    runtimeMode,
    hostKind,
    keyProviderPreference,
    ...(keyfilePath ? { keyfilePath } : {}),
    ...(trustedOrigin ? { trustedOrigin } : {}),
    ...(printVersion ? { printVersion } : {}),
    ...(embeddedDaemon ? { embeddedDaemon } : {}),
    ...(launchSecretPipeFd !== undefined ? { launchSecretPipeFd } : {}),
  };
}

export async function runDaemonEntrypoint(
  argv: readonly string[] = process.argv.slice(2),
): Promise<HeadlessDaemonHandle> {
  const cli = parseDaemonCliArgs(argv);
  const daemon = await startHeadlessDaemon({
    baseDir: cli.baseDir,
    installationId: cli.installationId,
    profileId: cli.profileId,
    runtimeMode: cli.runtimeMode,
    hostKind: cli.hostKind,
    keyProviderPreference: cli.keyProviderPreference,
    keyfilePath: cli.keyfilePath,
    brainInit: {
      useSqliteVault: true,
    },
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[mnevie-daemon] received ${signal}, shutting down cleanly...\n`);
    void daemon.stop().finally(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return daemon;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliPreview = parseDaemonCliArgs(process.argv.slice(2));
  if (cliPreview.printVersion) {
    process.stdout.write(`mnevie-brain-headless ${DESKTOP_CONNECTOR_VERSION}\n`);
    process.exit(0);
  }
  void runDaemonEntrypoint().catch((err) => {
    process.stderr.write(
      `[mnevie-daemon] fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
