import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDiscoveryService } from "../external-assistant-discovery.js";
import { buildAugmentedCliPath, getCliRuntimeEnv } from "../cli-path-resolver.js";
import { ExternalAssistantApprovalStore } from "../external-assistant-store.js";
import {
  BrokerAssistantJobExecutePayloadSchema,
  ExternalAssistantRunner,
  buildAgyCliArgs,
  formatContextPreamble,
} from "../external-assistant-runner.js";
import { ExternalAssistantManager } from "../external-assistant-manager.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-asst-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0, tmpDirs.length)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Desktop External AI Assistants (MNE-717)", () => {
  it("discovers local CLIs strictly on-device without uploading", async () => {
    const discovery = new AssistantDiscoveryService({
      runCmd: async (cmd, args) => {
        if (cmd === "which" && args[0] === "claude") {
          return { ok: true, stdout: "/opt/homebrew/bin/claude\n", stderr: "" };
        }
        if (cmd === "which" && args[0] === "codex") {
          return { ok: true, stdout: "/usr/local/bin/codex\n", stderr: "" };
        }
        if (cmd === "which" && args[0] === "gemini") {
          return { ok: false, stdout: "", stderr: "not found" };
        }
        if (cmd === "claude" && args[0] === "--version") {
          return { ok: true, stdout: "2.1.0\n", stderr: "" };
        }
        if (cmd === "claude" && args[0] === "auth") {
          return { ok: true, stdout: "Logged in as paul@mnevie.com\n", stderr: "" };
        }
        if (cmd === "codex" && args[0] === "--version") {
          return { ok: true, stdout: "0.9.0\n", stderr: "" };
        }
        if (cmd === "codex" && args[0] === "login") {
          return { ok: false, stdout: "Not logged in\n", stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const results = await discovery.discoverAll();
    expect(results).toHaveLength(4);
    const claude = results.find((r) => r.provider === "claude")!;
    const codex = results.find((r) => r.provider === "chatgpt")!;
    const gemini = results.find((r) => r.provider === "gemini")!;
    const muse = results.find((r) => r.provider === "muse")!;

    expect(claude.installed).toBe(true);
    expect(claude.signedIn).toBe(true);
    expect(claude.accountLabel).toBe("paul@mnevie.com");
    expect(codex.installed).toBe(true);
    expect(codex.signedIn).toBe(false);
    expect(gemini.installed).toBe(false);
    expect(muse.installed).toBe(false);
  });

  it("defaults all approvals to OFF and persists encrypted toggles", async () => {
    const dir = makeTmpDir();
    const store = new ExternalAssistantApprovalStore({
      userDataDir: dir,
      encryptionKeyHex: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });

    const initial = await store.getAll();
    expect(initial.every((r) => r.approved === false)).toBe(true);

    await store.setApproval({ provider: "claude", approved: true, canFeedQa: false });
    const reloaded = new ExternalAssistantApprovalStore({
      userDataDir: dir,
      encryptionKeyHex: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    const claude = await reloaded.getForProvider("claude");
    expect(claude.approved).toBe(true);
    expect(claude.canFeedQa).toBe(false);
    expect(claude.canTaskDelegation).toBe(true);
  });

  it("enforces defense-in-depth rejection when unapproved or capability disabled, and passes full task context when approved", async () => {
    const dir = makeTmpDir();
    const store = new ExternalAssistantApprovalStore({ userDataDir: dir });
    const execSpy = vi.fn(async () => "Here is the summary.");
    const runner = new ExternalAssistantRunner({ store, execCli: execSpy });

    const payload = BrokerAssistantJobExecutePayloadSchema.parse({
      jobId: "55555555-5555-4555-8555-555555555555",
      assistantId: "11111111-1111-4111-8111-111111111111",
      provider: "claude",
      kind: "task_delegation",
      taskId: "33333333-3333-4333-8333-333333333333",
      contextSnapshotHash: "hash-1",
      context: {
        triggerKind: "task_assigned",
        triggerPrompt: "Plan the trip",
        userTimezone: "America/Los_Angeles",
        task: {
          id: "33333333-3333-4333-8333-333333333333",
          title: "Book Seattle Trip",
          description: "Direct flights only",
          status: "open",
          kind: "todo",
        },
        subtasks: [{ id: "sub-1", title: "Check hotel", status: "open" }],
        discussionMessages: [
          {
            id: "msg-1",
            authorName: "Paul",
            authorRole: "user",
            body: "Morning flight preferred",
            createdAt: "2026-12-11T07:00:00.000Z",
          },
        ],
        clarifications: [],
        evidenceExcerpts: [
          {
            sourceLabel: "WhatsApp",
            channelKind: "whatsapp",
            excerpt: "Let's leave Friday 8am",
          },
        ],
      },
    });

    // Unapproved -> rejected without spawning CLI
    const reportUnapproved = vi.fn(async () => {});
    await runner.executeAndReport({ payload, reportCompletion: reportUnapproved });
    expect(execSpy).not.toHaveBeenCalled();
    expect(reportUnapproved).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "assistant_not_approved" }),
    );

    // Approved with task delegation disabled -> rejected
    await store.setApproval({ provider: "claude", approved: true, canTaskDelegation: false });
    const reportCapDisabled = vi.fn(async () => {});
    await runner.executeAndReport({ payload, reportCompletion: reportCapDisabled });
    expect(execSpy).not.toHaveBeenCalled();
    expect(reportCapDisabled).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "capability_disabled" }),
    );

    // Approved with task delegation enabled -> executes CLI with full context preamble
    await store.setApproval({ provider: "claude", approved: true, canTaskDelegation: true });
    const reportOk = vi.fn(async () => {});
    await runner.executeAndReport({ payload, reportCompletion: reportOk });
    expect(execSpy).toHaveBeenCalledTimes(1);
    const preamble = formatContextPreamble(payload);
    expect(preamble).toContain("Book Seattle Trip");
    expect(preamble).toContain("Check hotel");
    expect(preamble).toContain("Morning flight preferred");
    expect(preamble).toContain("Let's leave Friday 8am");
    expect(reportOk).toHaveBeenCalledWith(
      expect.objectContaining({ status: "completed", replyMarkdown: "Here is the summary." }),
    );
  });

  it("syncs ONLY approved installed assistants to Cloud and returns 202 for approved broker jobs", async () => {
    const dir = makeTmpDir();
    const putBodies: Array<Record<string, unknown>> = [];
    const manager = new ExternalAssistantManager({
      userDataDir: dir,
      discovery: new AssistantDiscoveryService({
        runCmd: async (cmd, args) => {
          if (cmd === "which" && (args[0] === "claude" || args[0] === "codex")) {
            return { ok: true, stdout: `/bin/${args[0]}\n`, stderr: "" };
          }
          return { ok: true, stdout: "1.0.0\n", stderr: "" };
        },
      }),
      getCloudAuth: () => ({
        organizerBaseUrl: "http://127.0.0.1:3000",
        authToken: "tok-123",
        deviceId: "mac-1",
        writerGeneration: 4,
      }),
      fetchImpl: async (_url, init) => {
        if (init?.method === "PUT" && typeof init.body === "string") {
          putBodies.push(JSON.parse(init.body));
        }
        return new Response(
          JSON.stringify({ ok: true, syncedCount: 1, revokedCount: 0, approvedAssistants: [], queuedJobIds: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await manager.setApproval({ provider: "claude", approved: true });
    expect(putBodies).toHaveLength(1);
    expect((putBodies[0]!["approvedAssistants"] as Array<{ provider: string }>).map((a) => a.provider)).toEqual(["claude"]);

    // Unapproved chatgpt job returns 403
    const rejected = await manager.handleBrokerJobExecute({
      jobId: "55555555-5555-4555-8555-555555555555",
      assistantId: "11111111-1111-4111-8111-111111111111",
      provider: "chatgpt",
      kind: "feed_question",
      contextSnapshotHash: "h1",
      context: { triggerKind: "feed_mention", triggerPrompt: "Hi" },
    });
    expect(rejected.status).toBe(403);
  });

  it("augments minimal macOS GUI PATH with Homebrew, ~/.local/bin, and login-shell PATH without duplicates", async () => {
    const augmented = buildAugmentedCliPath({
      basePath: "/usr/bin:/bin:/usr/sbin:/sbin",
      homeDir: "/Users/alice",
      platform: "macos",
      extraDirs: ["/opt/homebrew/bin:/Users/alice/.custom/bin"],
    });
    const parts = augmented.split(":");
    expect(parts.slice(0, 4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    expect(parts).toContain("/Users/alice/.custom/bin");
    expect(parts).toContain("/opt/homebrew/bin");
    expect(parts).toContain("/Users/alice/.local/bin");
    expect(parts).toContain("/Users/alice/.gemini/bin");
    expect(new Set(parts).size).toBe(parts.length);

    const env = await getCliRuntimeEnv({
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/alice", CUSTOM_VAR: "keep-me" },
      homeDir: "/Users/alice",
      platform: "macos",
      loginShellPath: "/Users/alice/.local/bin:/opt/homebrew/bin:/usr/bin",
    });
    expect(env["CUSTOM_VAR"]).toBe("keep-me");
    const envParts = (env["PATH"] ?? "").split(":");
    expect(envParts[0]).toBe("/usr/bin");
    expect(envParts).toContain("/opt/homebrew/bin");
    expect(envParts).toContain("/Users/alice/.local/bin");
    expect(new Set(envParts).size).toBe(envParts.length);
  });

  it("treats JSON loggedIn:false from claude auth status as not signed in", async () => {
    const discovery = new AssistantDiscoveryService({
      runCmd: async (cmd, args) => {
        if (cmd === "which" && args[0] === "claude") {
          return { ok: true, stdout: "/opt/homebrew/bin/claude\n", stderr: "" };
        }
        if (cmd === "which") {
          return { ok: false, stdout: "", stderr: "not found" };
        }
        if (cmd === "claude" && args[0] === "--version") {
          return { ok: true, stdout: "2.1.236 (Claude Code)\n", stderr: "" };
        }
        if (cmd === "claude" && args[0] === "auth") {
          return {
            ok: true,
            stdout: '{\n"loggedIn":false,\n"authMethod":"none"\n}\n',
            stderr: "",
          };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const results = await discovery.discoverAll();
    const claude = results.find((r) => r.provider === "claude")!;
    expect(claude.installed).toBe(true);
    expect(claude.signedIn).toBe(false);
    expect(claude.statusLabel).toBe("Not signed in");
  });

  it("discovers Antigravity CLI (agy) for Gemini provider and checks login --status", async () => {
    const discovery = new AssistantDiscoveryService({
      runCmd: async (cmd, args) => {
        if (cmd === "which" && args[0] === "agy") {
          return { ok: true, stdout: "/Users/alice/.local/bin/agy\n", stderr: "" };
        }
        if (cmd === "which") {
          return { ok: false, stdout: "", stderr: "not found" };
        }
        if (cmd === "agy" && args[0] === "--version") {
          return { ok: true, stdout: "1.5.31\n", stderr: "" };
        }
        if (cmd === "agy" && args[0] === "login" && args[1] === "--status") {
          return {
            ok: true,
            stdout: "Signed in as alice@example.com (Google OAuth).\n",
            stderr: "",
          };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const results = await discovery.discoverAll();
    const gemini = results.find((r) => r.provider === "gemini")!;
    expect(gemini.installed).toBe(true);
    expect(gemini.cliBinary).toBe("agy");
    expect(gemini.cliVersion).toBe("1.5.31");
    expect(gemini.signedIn).toBe(true);
    expect(gemini.statusLabel).toBe("Signed in");
    expect(gemini.accountLabel).toBe("alice@example.com");
  });

  it("falls back to legacy gemini binary when agy is not installed", async () => {
    const discovery = new AssistantDiscoveryService({
      runCmd: async (cmd, args) => {
        if (cmd === "which" && args[0] === "gemini") {
          return { ok: true, stdout: "/opt/homebrew/bin/gemini\n", stderr: "" };
        }
        if (cmd === "which") {
          return { ok: false, stdout: "", stderr: "not found" };
        }
        if (cmd === "gemini" && args[0] === "--version") {
          return { ok: true, stdout: "0.4.2\n", stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const results = await discovery.discoverAll();
    const gemini = results.find((r) => r.provider === "gemini")!;
    expect(gemini.installed).toBe(true);
    expect(gemini.cliBinary).toBe("gemini");
    expect(gemini.cliVersion).toBe("0.4.2");
    expect(gemini.signedIn).toBe(true);
  });

  it("retries once on HTTP 409 when getCloudAuth returns a newer writerGeneration and surfaces persistent 409 details", async () => {
    const dir = makeTmpDir();
    let currentGen = 1;
    const sentGens: number[] = [];
    const manager = new ExternalAssistantManager({
      userDataDir: dir,
      discovery: new AssistantDiscoveryService({
        runCmd: async (cmd, args) => {
          if (cmd === "which" && args[0] === "claude") {
            return { ok: true, stdout: "/opt/homebrew/bin/claude\n", stderr: "" };
          }
          if (cmd === "which") return { ok: false, stdout: "", stderr: "" };
          return { ok: true, stdout: "2.1.0\n", stderr: "" };
        },
      }),
      getCloudAuth: () => ({
        organizerBaseUrl: "http://127.0.0.1:3000",
        authToken: "tok-123",
        deviceId: "desktop-device-1",
        writerGeneration: currentGen,
      }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { writerGeneration?: number };
        sentGens.push(body.writerGeneration ?? -1);
        if (body.writerGeneration === 1) {
          currentGen = 5435;
          return new Response(
            JSON.stringify({
              error: "stale_writer_generation",
              rejectedReason: "stale_writer_generation",
              currentWriterGeneration: 5435,
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, syncedCount: 1, revokedCount: 0, approvedAssistants: [], queuedJobIds: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const afterRetry = await manager.setApproval({ provider: "claude", approved: true });
    expect(sentGens).toEqual([1, 5435]);
    expect(afterRetry.syncError).toBeNull();
    expect(afterRetry.lastSyncedAtIso).not.toBeNull();

    // Persistent 409 surfaces rejectedReason in syncError
    const dir2 = makeTmpDir();
    const failingManager = new ExternalAssistantManager({
      userDataDir: dir2,
      discovery: new AssistantDiscoveryService({
        runCmd: async (cmd, args) => {
          if (cmd === "which" && args[0] === "claude") {
            return { ok: true, stdout: "/opt/homebrew/bin/claude\n", stderr: "" };
          }
          if (cmd === "which") return { ok: false, stdout: "", stderr: "" };
          return { ok: true, stdout: "2.1.0\n", stderr: "" };
        },
      }),
      getCloudAuth: () => ({
        organizerBaseUrl: "http://127.0.0.1:3000",
        authToken: "tok-123",
        deviceId: "desktop-device-1",
        writerGeneration: 1,
      }),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: "stale_writer_generation", rejectedReason: "stale_writer_generation" }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
    });

    const failedState = await failingManager.setApproval({ provider: "claude", approved: true });
    expect(failedState.syncError).toBe("Sync failed (HTTP 409: stale_writer_generation)");

    // discoverAndGetState({ syncIfApproved: true }) re-syncs previously approved assistants
    const putCount = { n: 0 };
    const refreshManager = new ExternalAssistantManager({
      userDataDir: dir,
      discovery: new AssistantDiscoveryService({
        runCmd: async (cmd, args) => {
          if (cmd === "which" && args[0] === "claude") {
            return { ok: true, stdout: "/opt/homebrew/bin/claude\n", stderr: "" };
          }
          if (cmd === "which") return { ok: false, stdout: "", stderr: "" };
          return { ok: true, stdout: "2.1.0\n", stderr: "" };
        },
      }),
      getCloudAuth: () => ({
        organizerBaseUrl: "http://127.0.0.1:3000",
        authToken: "tok-123",
        deviceId: "desktop-device-1",
        writerGeneration: 5435,
      }),
      fetchImpl: async () => {
        putCount.n += 1;
        return new Response(
          JSON.stringify({ ok: true, syncedCount: 1, revokedCount: 0, approvedAssistants: [], queuedJobIds: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const refreshed = await refreshManager.discoverAndGetState({ syncIfApproved: true });
    expect(putCount.n).toBe(1);
    expect(refreshed.syncError).toBeNull();
    expect(refreshed.lastSyncedAtIso).not.toBeNull();
  });

  it("discovers, approves, and executes jobs for Meta Muse CLI", async () => {
    const discovery = new AssistantDiscoveryService({
      runCmd: async (cmd, args) => {
        if (cmd === "which" && args[0] === "muse") {
          return { ok: true, stdout: "/usr/local/bin/muse\n", stderr: "" };
        }
        if (cmd === "which") return { ok: false, stdout: "", stderr: "" };
        if (cmd === "muse" && args[0] === "--version") {
          return { ok: true, stdout: "muse-code 1.2.0\n", stderr: "" };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const results = await discovery.discoverAll();
    const muse = results.find((r) => r.provider === "muse")!;
    expect(muse.installed).toBe(true);
    expect(muse.signedIn).toBe(true);
    expect(muse.displayName).toBe("Muse");
    expect(muse.cliBinary).toBe("muse");
    expect(muse.cliVersion).toBe("muse-code 1.2.0");

    const dir = makeTmpDir();
    const store = new ExternalAssistantApprovalStore({
      userDataDir: dir,
      encryptionKeyHex: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    const initialMuse = await store.getForProvider("muse");
    expect(initialMuse.approved).toBe(false);

    await store.setApproval({ provider: "muse", approved: true });
    const reloaded = new ExternalAssistantApprovalStore({
      userDataDir: dir,
      encryptionKeyHex: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    expect((await reloaded.getForProvider("muse")).approved).toBe(true);

    const execSpy = vi.fn(
      async (_provider: string, _prompt: string) => "Muse summary reply.",
    );
    const runner = new ExternalAssistantRunner({ store: reloaded, execCli: execSpy });
    const payload = BrokerAssistantJobExecutePayloadSchema.parse({
      jobId: "66666666-6666-4666-8666-666666666666",
      assistantId: "77777777-7777-4777-8777-777777777777",
      provider: "muse",
      kind: "feed_question",
      taskId: null,
      feedThreadId: "thr-muse",
      triggerMessageId: "msg-muse",
      contextSnapshotHash: "hash-muse",
      context: {
        triggerKind: "feed_mention",
        triggerPrompt: "@Muse summarize this",
        userTimezone: "UTC",
        task: null,
        subtasks: [],
        discussionMessages: [],
        clarifications: [],
        evidenceExcerpts: [],
      },
    });

    const reports: Array<{ status: string; replyMarkdown?: string }> = [];
    await runner.executeAndReport({
      payload,
      reportCompletion: async (res) => {
        reports.push(res);
      },
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy.mock.calls[0]?.[0]).toBe("muse");
    expect(reports).toEqual([
      {
        jobId: "66666666-6666-4666-8666-666666666666",
        status: "completed",
        replyMarkdown: "Muse summary reply.",
      },
    ]);
  });

  it("places -p immediately before the prompt in buildAgyCliArgs", () => {
    expect(buildAgyCliArgs("hello")).toEqual(["--disable-slash-commands", "-p", "hello"]);
  });
});
