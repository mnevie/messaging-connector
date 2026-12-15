import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_CONNECTOR_VERSION } from "../runtime/app-version.js";
import {
  ForwardOnlyUpdater,
  readUpdaterStatusFile,
  type DaemonLifecycleAdapter,
  type SignedReleaseManifest,
} from "./forward-only-updater.js";

export interface UpdaterCliOptions {
  baseDir: string;
  installDir: string;
  manifestUrl?: string;
  trustedKeysPath?: string;
  once: boolean;
  showStatus: boolean;
  showVersion: boolean;
  checkIntervalSec: number;
  forceApply: boolean;
}

export function parseUpdaterCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): UpdaterCliOptions {
  let baseDir = env["MNEVIE_DATA_DIR"]?.trim() || path.resolve(process.cwd(), ".mnevie-daemon");
  let installDir = env["MNEVIE_INSTALL_DIR"]?.trim() || path.join(baseDir, "releases");
  let manifestUrl = env["MNEVIE_UPDATE_MANIFEST_URL"]?.trim() || undefined;
  let trustedKeysPath = env["MNEVIE_UPDATE_TRUSTED_KEYS"]?.trim() || undefined;
  let once = false;
  let showStatus = false;
  let showVersion = false;
  let checkIntervalSec = Number(env["MNEVIE_UPDATE_CHECK_INTERVAL_SEC"] ?? "3600") || 3600;
  let forceApply = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--data-dir" && next) {
      baseDir = path.resolve(next);
      i += 1;
    } else if (arg === "--install-dir" && next) {
      installDir = path.resolve(next);
      i += 1;
    } else if (arg === "--manifest-url" && next) {
      manifestUrl = next;
      i += 1;
    } else if (arg === "--trusted-keys" && next) {
      trustedKeysPath = path.resolve(next);
      i += 1;
    } else if (arg === "--check-interval-sec" && next) {
      checkIntervalSec = Math.max(30, Number.parseInt(next, 10) || 3600);
      i += 1;
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--status") {
      showStatus = true;
    } else if (arg === "--version") {
      showVersion = true;
    } else if (arg === "--force") {
      forceApply = true;
    }
  }

  return {
    baseDir,
    installDir,
    ...(manifestUrl ? { manifestUrl } : {}),
    ...(trustedKeysPath ? { trustedKeysPath } : {}),
    once,
    showStatus,
    showVersion,
    checkIntervalSec,
    forceApply,
  };
}

function loadTrustedKeysMap(keysPath: string): Map<string, string> {
  const raw = JSON.parse(fs.readFileSync(keysPath, "utf8")) as Record<string, string>;
  const map = new Map<string, string>();
  for (const [keyId, pem] of Object.entries(raw)) {
    if (typeof pem === "string" && pem.trim().length > 0) {
      map.set(keyId, pem);
    }
  }
  return map;
}

export async function runUpdaterEntrypoint(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const cli = parseUpdaterCliArgs(argv);

  if (cli.showVersion) {
    process.stdout.write(`mnevie-brain-updater ${DESKTOP_CONNECTOR_VERSION}\n`);
    return;
  }

  if (cli.showStatus) {
    const status = readUpdaterStatusFile(cli.baseDir);
    process.stdout.write(`${JSON.stringify(status ?? { status: "uninitialized" }, null, 2)}\n`);
    return;
  }

  if (!cli.manifestUrl || !cli.trustedKeysPath) {
    throw new Error(
      "mnevie-brain-updater requires --manifest-url and --trusted-keys (or MNEVIE_UPDATE_MANIFEST_URL & MNEVIE_UPDATE_TRUSTED_KEYS).",
    );
  }

  const trustedPublicKeys = loadTrustedKeysMap(cli.trustedKeysPath);
  const manifestUrl = cli.manifestUrl;

  const lifecycle: DaemonLifecycleAdapter = {
    async drain() {
      return {
        drained: true,
        captureDrained: true,
        cursorsFlushed: true,
        leasesReleased: true,
        sqliteCheckpointed: true,
      };
    },
    async stop() {
      // Managed by host service manager (systemd / launchd / host docker updater).
    },
    async swapRelease({ version, stagedArtifactPath }) {
      const targetDir = path.join(cli.installDir, "active", version);
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
      const activeArtifactPath = path.join(targetDir, path.basename(stagedArtifactPath));
      fs.copyFileSync(stagedArtifactPath, activeArtifactPath);
      return { activeArtifactPath };
    },
    async start() {
      // Managed by host service manager (systemd / launchd / host docker updater).
    },
    async healthCheck({ activeArtifactPath }) {
      return { healthy: fs.existsSync(activeArtifactPath) };
    },
  };

  const updater = new ForwardOnlyUpdater({
    baseDir: cli.baseDir,
    installDir: cli.installDir,
    currentDaemonVersion: DESKTOP_CONNECTOR_VERSION,
    updaterVersion: DESKTOP_CONNECTOR_VERSION,
    trustedPublicKeys,
    lifecycle,
    fetchSignedManifest: async () => {
      const res = await fetch(manifestUrl);
      if (!res.ok) {
        throw new Error(`Manifest fetch returned HTTP ${res.status}`);
      }
      return (await res.json()) as SignedReleaseManifest;
    },
    downloadArtifact: async (artifact, destPath) => {
      const res = await fetch(artifact.url);
      if (!res.ok) {
        throw new Error(`Artifact download returned HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf, { mode: 0o600 });
    },
  });

  const runOnce = async () => {
    const result = await updater.checkAndApply({ forceApply: cli.forceApply });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  };

  await runOnce();
  if (cli.once) {
    return;
  }

  let stopped = false;
  const timer = setInterval(() => {
    if (!stopped) {
      void runOnce().catch((err) => {
        process.stderr.write(
          `[mnevie-brain-updater] check cycle failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }
  }, cli.checkIntervalSec * 1_000);

  const shutdown = () => {
    stopped = true;
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runUpdaterEntrypoint().catch((err) => {
    process.stderr.write(
      `[mnevie-brain-updater] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
