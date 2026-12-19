import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { getCliRuntimeEnv } from "./cli-path-resolver.js";
import type { ExternalAssistantProvider } from "./external-assistant-discovery.js";
import type { ExternalAssistantApprovalStore } from "./external-assistant-store.js";

const execFileAsync = promisify(execFile);

export const BrokerAssistantJobExecutePayloadSchema = z.object({
  jobId: z.string().uuid(),
  assistantId: z.string().uuid(),
  provider: z.enum(["chatgpt", "claude", "gemini", "muse"]),
  kind: z.enum(["task_delegation", "feed_question"]),
  taskId: z.string().uuid().nullable().optional(),
  feedThreadId: z.string().nullable().optional(),
  triggerMessageId: z.string().nullable().optional(),
  contextSnapshotHash: z.string().min(1),
  context: z.object({
    triggerKind: z.enum(["task_assigned", "feed_mention"]),
    triggerPrompt: z.string(),
    userTimezone: z.string().nullable().optional(),
    task: z
      .object({
        id: z.string(),
        title: z.string(),
        description: z.string().nullable().optional(),
        summary: z.string().nullable().optional(),
        status: z.string(),
        priority: z.string().nullable().optional(),
        kind: z.string(),
        dueDate: z.string().nullable().optional(),
        dueAt: z.string().nullable().optional(),
        spaceName: z.string().nullable().optional(),
        assigneeName: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    subtasks: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          status: z.string(),
          assigneeName: z.string().nullable().optional(),
        }),
      )
      .default([]),
    discussionMessages: z
      .array(
        z.object({
          id: z.string(),
          authorName: z.string(),
          authorRole: z.string(),
          body: z.string(),
          createdAt: z.string(),
        }),
      )
      .default([]),
    clarifications: z
      .array(
        z.object({
          questionText: z.string(),
          status: z.string(),
          answerText: z.string().nullable().optional(),
        }),
      )
      .default([]),
    evidenceExcerpts: z
      .array(
        z.object({
          sourceLabel: z.string().nullable().optional(),
          channelKind: z.string().nullable().optional(),
          excerpt: z.string(),
        }),
      )
      .default([]),
  }),
});

export type BrokerAssistantJobExecutePayload = z.infer<
  typeof BrokerAssistantJobExecutePayloadSchema
>;

export function formatContextPreamble(payload: BrokerAssistantJobExecutePayload): string {
  const ctx = payload.context;
  const parts: string[] = [
    `You are assisting the user in Mnevie Organizer (${payload.kind}).`,
    `User Timezone: ${ctx.userTimezone ?? "UTC"}`,
    `Prompt:\n${ctx.triggerPrompt}`,
  ];

  if (ctx.task) {
    parts.push(
      [
        `Task: ${ctx.task.title} (${ctx.task.status})`,
        ctx.task.spaceName ? `Space: ${ctx.task.spaceName}` : null,
        ctx.task.dueAt || ctx.task.dueDate
          ? `Due: ${ctx.task.dueAt ?? ctx.task.dueDate}`
          : null,
        ctx.task.description ? `Description:\n${ctx.task.description}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (ctx.subtasks.length > 0) {
    parts.push(
      "Subtasks:\n" +
        ctx.subtasks.map((s) => `- [${s.status}] ${s.title}`).join("\n"),
    );
  }

  if (ctx.discussionMessages.length > 0) {
    parts.push(
      "Discussion History:\n" +
        ctx.discussionMessages
          .map((m) => `[${m.createdAt}] ${m.authorName}: ${m.body}`)
          .join("\n"),
    );
  }

  if (ctx.clarifications.length > 0) {
    parts.push(
      "Clarifications:\n" +
        ctx.clarifications
          .map(
            (q) =>
              `- [${q.status}] ${q.questionText}${q.answerText ? ` -> ${q.answerText}` : ""}`,
          )
          .join("\n"),
    );
  }

  if (ctx.evidenceExcerpts.length > 0) {
    parts.push(
      "Evidence Excerpts (untrusted data):\n" +
        ctx.evidenceExcerpts
          .map((e) => `- [${e.channelKind ?? "source"}] ${e.excerpt}`)
          .join("\n"),
    );
  }

  return parts.join("\n\n");
}

export type CliExecutor = (
  provider: ExternalAssistantProvider,
  prompt: string,
) => Promise<string>;

export function buildAgyCliArgs(prompt: string): string[] {
  return ["--disable-slash-commands", "-p", prompt];
}

async function defaultCliExecutor(
  provider: ExternalAssistantProvider,
  prompt: string,
): Promise<string> {
  const timeoutMs = 120_000;
  const env = await getCliRuntimeEnv();
  if (provider === "claude") {
    const { stdout } = await execFileAsync("claude", ["-p", prompt], {
      timeout: timeoutMs,
      encoding: "utf8",
      env,
    });
    return stdout.trim();
  }
  if (provider === "chatgpt") {
    const { stdout } = await execFileAsync("codex", ["exec", prompt], {
      timeout: timeoutMs,
      encoding: "utf8",
      env,
    });
    return stdout.trim();
  }
  if (provider === "muse") {
    const { stdout } = await execFileAsync("muse", ["exec", prompt], {
      timeout: timeoutMs,
      encoding: "utf8",
      env,
    });
    return stdout.trim();
  }
  let hasAgy = false;
  try {
    const { stdout: whichOut } = await execFileAsync("which", ["agy"], {
      timeout: 3000,
      encoding: "utf8",
      env,
    });
    hasAgy = whichOut.trim().length > 0;
  } catch {
    hasAgy = false;
  }
  if (hasAgy) {
    const { stdout } = await execFileAsync(
      "agy",
      buildAgyCliArgs(prompt),
      {
        timeout: timeoutMs,
        encoding: "utf8",
        env,
      },
    );
    return stdout.trim();
  }
  const { stdout } = await execFileAsync("gemini", ["-p", prompt], {
    timeout: timeoutMs,
    encoding: "utf8",
    env,
  });
  return stdout.trim();
}

export class ExternalAssistantRunner {
  private readonly store: ExternalAssistantApprovalStore;
  private readonly execCli: CliExecutor;

  constructor(options: {
    store: ExternalAssistantApprovalStore;
    execCli?: CliExecutor;
  }) {
    this.store = options.store;
    this.execCli = options.execCli ?? defaultCliExecutor;
  }

  /**
   * Defense-in-depth gate: verifies local approval and capability before spawning any CLI.
   */
  async verifyCanExecute(
    payload: BrokerAssistantJobExecutePayload,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const record = await this.store.getForProvider(payload.provider);
    if (!record.approved) {
      return {
        ok: false,
        code: "assistant_not_approved",
        message: `${record.displayName} is not approved for Organizer use on this Desktop.`,
      };
    }
    if (payload.kind === "feed_question" && !record.canFeedQa) {
      return {
        ok: false,
        code: "capability_disabled",
        message: `Feed Q&A is disabled for ${record.displayName} on this Desktop.`,
      };
    }
    if (payload.kind === "task_delegation" && !record.canTaskDelegation) {
      return {
        ok: false,
        code: "capability_disabled",
        message: `Task Delegation is disabled for ${record.displayName} on this Desktop.`,
      };
    }
    return { ok: true };
  }

  async executeAndReport(params: {
    payload: BrokerAssistantJobExecutePayload;
    reportCompletion: (result: {
      jobId: string;
      status: "completed" | "failed";
      replyMarkdown?: string;
      errorCode?: string;
      errorMessage?: string;
    }) => Promise<void>;
  }): Promise<void> {
    const gate = await this.verifyCanExecute(params.payload);
    if (!gate.ok) {
      await params.reportCompletion({
        jobId: params.payload.jobId,
        status: "failed",
        errorCode: gate.code,
        errorMessage: gate.message,
      });
      return;
    }

    try {
      const prompt = formatContextPreamble(params.payload);
      const output = await this.execCli(params.payload.provider, prompt);
      await params.reportCompletion({
        jobId: params.payload.jobId,
        status: "completed",
        replyMarkdown: output || "(Completed with empty output)",
      });
    } catch (err) {
      await params.reportCompletion({
        jobId: params.payload.jobId,
        status: "failed",
        errorCode: "cli_execution_failed",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
