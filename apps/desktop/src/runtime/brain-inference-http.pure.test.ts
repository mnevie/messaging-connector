import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  BrainInferenceHttpAdapter,
  BrainInferenceHttpError,
  zodSchemaToJsonSchema,
} from "./brain-inference-http.js";
import type { WorkerProcessTransport } from "./brain-ipc-protocol.js";
import { BrainWorkerHost } from "./brain-worker-host.js";

describe("BrainInferenceHttpAdapter & BrainWorkerHost auth recovery (MNE-714)", () => {
  it("preserves toolCalls, name, and structuredPlanning in runAgentTurn payloads", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          requestId: "req_1",
          kind: "agent_turn",
          text: "Done",
          toolCalls: [],
          finishReason: "stop",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 120,
            costUsd: 0.0001,
            latencyMs: 150,
            model: "gemini-2.5-flash",
            provider: "vertex",
          },
          estimatedCostMicroUsd: 100,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.com",
      getAuthToken: () => "token-123",
      getVaultId: () => "vault-1",
      fetchImpl,
    });

    const res = await adapter.runAgentTurn({
      structuredPlanning: true,
      messages: [
        { role: "system", content: "System rules" },
        { role: "user", content: "Remind me at 7:00 p.m. to go buy the paint" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              callId: "vertex_2_0",
              toolName: "actions.find",
              arguments: { query: "paint" },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "vertex_2_0",
          name: "actions.find",
          content: JSON.stringify({ items: [] }),
        },
      ],
      tools: [
        {
          name: "actions.find",
          description: "Find actions",
          parametersJsonSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
    });

    expect(res.finishReason).toBe("stop");
    expect(capturedBodies).toHaveLength(1);
    const body = capturedBodies[0]!;
    expect(body["structuredPlanning"]).toBe(true);
    const messages = body["messages"] as Array<Record<string, unknown>>;
    expect(messages[2]?.["toolCalls"]).toEqual([
      {
        callId: "vertex_2_0",
        toolName: "actions.find",
        arguments: { query: "paint" },
      },
    ]);
    expect(messages[3]?.["name"]).toBe("actions.find");
    expect(messages[3]?.["toolCallId"]).toBe("vertex_2_0");
  });

  it("invokes onAuthRejected on 401 responses", async () => {
    const onAuthRejected = vi.fn();
    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.com",
      getAuthToken: () => "expired-token",
      getVaultId: () => "vault-1",
      onAuthRejected,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: "unauthorized", message: "Token expired" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
    });

    await expect(
      adapter.runAgentTurn({
        messages: [{ role: "user", content: "Hello" }],
      }),
    ).rejects.toThrow(BrainInferenceHttpError);

    expect(onAuthRejected).toHaveBeenCalledTimes(1);
    expect(onAuthRejected).toHaveBeenCalledWith(401, "unauthorized");
  });

  it("dispatches onAuthRejected in BrainWorkerHost when worker emits auth_rejected", () => {
    let messageListener: ((message: unknown) => void) | null = null;
    const transport: WorkerProcessTransport = {
      pid: 1234,
      postMessage: vi.fn(),
      onMessage: (listener) => {
        messageListener = listener;
        return () => {
          messageListener = null;
        };
      },
      onExit: () => () => {},
      kill: () => true,
    };

    const onAuthRejected = vi.fn();
    const host = new BrainWorkerHost({
      transport,
      handlers: { onAuthRejected },
    });

    (messageListener as ((message: unknown) => void) | null)?.({
      type: "auth_rejected",
      status: 401,
      code: "unauthorized",
    });
    expect(onAuthRejected).toHaveBeenCalledTimes(1);
    expect(onAuthRejected).toHaveBeenCalledWith({ status: 401, code: "unauthorized" });
    void host.dispose();
  });

  it("zodSchemaToJsonSchema converts ZodLiteral, ZodRecord, and empty ZodObject to Vertex-compatible schemas", () => {
    const schema = z.object({
      kind: z.literal("reminder"),
      count: z.literal(1),
      flag: z.literal(true),
      metadata: z.record(z.unknown()),
      emptyObj: z.object({}),
    });

    const jsonSchema = zodSchemaToJsonSchema(schema) as {
      type: string;
      properties: Record<string, unknown>;
    };
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties["kind"]).toEqual({ type: "string", enum: ["reminder"] });
    expect(jsonSchema.properties["count"]).toEqual({ type: "number", enum: [1] });
    expect(jsonSchema.properties["flag"]).toEqual({ type: "boolean", enum: [true] });
    expect(jsonSchema.properties["metadata"]).toEqual({ type: "string" });
    expect(jsonSchema.properties["emptyObj"]).toEqual({ type: "string" });
  });

  it("embedBatch chunks >64 texts into batches of at most 64 and preserves order (MNE-764)", async () => {
    const batchSizes: number[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { texts?: string[] };
      const texts = body.texts ?? [];
      batchSizes.push(texts.length);
      return new Response(
        JSON.stringify({
          requestId: "req_1",
          model: "gemini-embedding-001",
          dimensions: 4,
          embeddings: texts.map((t) => {
            const idx = Number(t.replace("item_", ""));
            return [idx, 0, 0, 1];
          }),
          promptTokens: texts.length,
          estimatedCostMicroUsd: 0,
          latencyMs: 5,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const adapter = new BrainInferenceHttpAdapter({
      getDashboardBaseUrl: () => "https://example.invalid",
      getAuthToken: () => "tok_test",
      getVaultId: () => "vault_test",
      fetchImpl,
    });

    const input = Array.from({ length: 130 }, (_, i) => `item_${i}`);
    const vectors = await adapter.embedBatch(input);

    expect(batchSizes).toEqual([64, 64, 2]);
    expect(vectors).toHaveLength(130);
    expect(vectors[0]?.[0]).toBe(0);
    expect(vectors[63]?.[0]).toBe(63);
    expect(vectors[64]?.[0]).toBe(64);
    expect(vectors[129]?.[0]).toBe(129);
  });
});
