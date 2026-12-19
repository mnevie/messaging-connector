import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getCliRuntimeEnv } from "./cli-path-resolver.js";

const execFileAsync = promisify(execFile);

export type ExternalAssistantProvider = "chatgpt" | "claude" | "gemini" | "muse";

export interface DiscoveredLocalAssistant {
  provider: ExternalAssistantProvider;
  displayName: string;
  cliBinary: string;
  installed: boolean;
  signedIn: boolean;
  statusLabel: string;
  cliVersion: string | null;
  accountLabel: string | null;
  checkedAtIso: string;
}

export type LocalCommandRunner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

async function defaultCommandRunner(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const env = await getCliRuntimeEnv();
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      encoding: "utf8",
      env,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

interface CliCandidateSpec {
  cliBinary: string;
  versionArgs: string[];
  authCheckArgs: string[] | null;
}

const PROVIDER_SPECS: ReadonlyArray<{
  provider: ExternalAssistantProvider;
  displayName: string;
  candidates: ReadonlyArray<CliCandidateSpec>;
}> = [
  {
    provider: "claude",
    displayName: "Claude",
    candidates: [
      {
        cliBinary: "claude",
        versionArgs: ["--version"],
        authCheckArgs: ["auth", "status"],
      },
    ],
  },
  {
    provider: "chatgpt",
    displayName: "ChatGPT",
    candidates: [
      {
        cliBinary: "codex",
        versionArgs: ["--version"],
        authCheckArgs: ["login", "status"],
      },
    ],
  },
  {
    provider: "gemini",
    displayName: "Gemini",
    candidates: [
      {
        cliBinary: "agy",
        versionArgs: ["--version"],
        authCheckArgs: ["login", "--status"],
      },
      {
        cliBinary: "gemini",
        versionArgs: ["--version"],
        authCheckArgs: null,
      },
    ],
  },
  {
    provider: "muse",
    displayName: "Muse",
    candidates: [
      {
        cliBinary: "muse",
        versionArgs: ["--version"],
        authCheckArgs: null,
      },
    ],
  },
];

/**
 * Probes local official CLIs (`claude`, `codex`, `agy` / `gemini`, `muse`) strictly on-device.
 * Discovery results are NEVER uploaded to Mnevie Cloud automatically;
 * only providers explicitly approved by the user in Desktop Settings are synced.
 */
export class AssistantDiscoveryService {
  private readonly runCmd: LocalCommandRunner;
  private readonly timeoutMs: number;

  constructor(options?: { runCmd?: LocalCommandRunner; timeoutMs?: number }) {
    this.runCmd = options?.runCmd ?? defaultCommandRunner;
    this.timeoutMs = options?.timeoutMs ?? 3000;
  }

  async discoverAll(): Promise<DiscoveredLocalAssistant[]> {
    const results: DiscoveredLocalAssistant[] = [];
    const nowIso = new Date().toISOString();

    for (const spec of PROVIDER_SPECS) {
      let matchedCandidate: CliCandidateSpec | null = null;
      for (const candidate of spec.candidates) {
        const whichRes = await this.runCmd("which", [candidate.cliBinary], this.timeoutMs);
        if (whichRes.ok && whichRes.stdout.trim()) {
          matchedCandidate = candidate;
          break;
        }
      }

      if (!matchedCandidate) {
        results.push({
          provider: spec.provider,
          displayName: spec.displayName,
          cliBinary: spec.candidates[0]!.cliBinary,
          installed: false,
          signedIn: false,
          statusLabel: "Not installed",
          cliVersion: null,
          accountLabel: null,
          checkedAtIso: nowIso,
        });
        continue;
      }

      const verRes = await this.runCmd(
        matchedCandidate.cliBinary,
        matchedCandidate.versionArgs,
        this.timeoutMs,
      );
      const cliVersion = verRes.ok
        ? verRes.stdout.trim().split(/\r?\n/)[0]?.slice(0, 80) || null
        : null;

      let signedIn = false;
      let accountLabel: string | null = null;
      if (matchedCandidate.authCheckArgs === null) {
        // Legacy Gemini CLI has no dedicated `auth status` subcommand across all versions;
        // presence of the binary + version check indicates it is available locally.
        signedIn = verRes.ok;
      } else {
        const authRes = await this.runCmd(
          matchedCandidate.cliBinary,
          matchedCandidate.authCheckArgs,
          this.timeoutMs,
        );
        const combined = `${authRes.stdout}\n${authRes.stderr}`.toLowerCase();
        signedIn =
          authRes.ok &&
          !combined.includes("not logged in") &&
          !combined.includes("not signed in") &&
          !combined.includes("unauthenticated") &&
          !combined.includes("logged out") &&
          !combined.includes('"loggedin":false') &&
          !combined.includes('"loggedin": false');
        const emailMatch = `${authRes.stdout}\n${authRes.stderr}`.match(
          /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
        );
        if (emailMatch) {
          accountLabel = emailMatch[0];
        }
      }

      results.push({
        provider: spec.provider,
        displayName: spec.displayName,
        cliBinary: matchedCandidate.cliBinary,
        installed: true,
        signedIn,
        statusLabel: signedIn ? "Signed in" : "Not signed in",
        cliVersion,
        accountLabel,
        checkedAtIso: nowIso,
      });
    }

    return results;
  }
}
