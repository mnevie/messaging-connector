import { describe, expect, it, vi } from "vitest";
import { BrainOrganizerHttpAdapter } from "./brain-organizer-http.js";

describe("BrainOrganizerHttpAdapter", () => {
  it("dispatches OrganizerPort requests with Bearer auth, device/version headers, and handles 409 stale generation", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, headers, body });

      if (url.endsWith("/api/mobile/brain/proposals/upsert")) {
        const reqBody = body as { writerGeneration: number; actionId?: string };
        if (reqBody.writerGeneration < 2) {
          return new Response(
            JSON.stringify({
              actionId: reqBody.actionId ?? "act-stale",
              outcome: "rejected_stale_generation",
              currentWriterGeneration: 2,
              shouldNotify: false,
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            actionId: "00000000-0000-4000-8000-000000000101",
            outcome: "created",
            currentWriterGeneration: 2,
            shouldNotify: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/proposals/withdraw")) {
        return new Response(
          JSON.stringify({
            actionId: "00000000-0000-4000-8000-000000000101",
            outcome: "withdrawn",
            currentWriterGeneration: 2,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/clarifications/submit")) {
        return new Response(
          JSON.stringify({
            questionId: "q-1",
            status: "created",
            currentWriterGeneration: 2,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/clarifications/resolve")) {
        return new Response(
          JSON.stringify({
            questionId: "q-1",
            resolutionId: "res-1",
            status: "resolved",
            currentWriterGeneration: 2,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/brain/lease")) {
        return new Response(
          JSON.stringify({
            leaseId: "lease-1",
            brainDeviceId: "desktop-device-1",
            writerGeneration: 2,
            acquiredAt: "2026-12-11T20:00:00.000Z",
            expiresAt: "2026-12-11T20:02:00.000Z",
            status: "active",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/api/mobile/spaces")) {
        return new Response(
          JSON.stringify({
            spaces: [
              {
                spaceId: "space-1",
                primaryCircleId: "circle-1",
                name: "Personal",
                visibility: "private",
                members: [],
              },
            ],
            fetchedAt: "2026-12-11T20:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/api/mobile/brain/inbox/attachments/att-missing")) {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      }

      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    };

    const onHttpStatus = vi.fn();
    const adapter = new BrainOrganizerHttpAdapter({
      getDashboardBaseUrl: () => "https://mnevie.com/",
      getAuthToken: () => "tok-123",
      getBrainVersion: () => "0.2.6",
      getDeviceId: () => "desktop-device-1",
      fetchImpl,
      onHttpStatus,
    });

    expect(adapter.isConfigured()).toBe(true);

    const created = await adapter.upsertProposal({
      requestId: "req-1",
      brainDeviceId: "desktop-device-1",
      writerGeneration: 2,
      bufferId: "buf-1",
      itemKey: "rem-1",
      bufferRevision: 1,
      extractionId: "ext-1",
      evidenceRefs: [
        {
          evidenceId: "ev-1",
          evidenceRevision: 1,
          excerpt: "Remind me to pickup SL at 3pm today",
          deviceMessageUri: "whatsapp://msg/1",
        },
      ],
      operation: {
        resource: "reminder",
        operation: "create",
        title: "Pickup SL",
        triggerAt: "2026-12-11T23:00:00.000Z",
        timeZone: "America/Los_Angeles",
        channel: "whatsapp",
      },
      notifyPolicy: "auto",
      promptVersion: "2026.12.22-cloud.1",
    });
    expect(created.outcome).toBe("created");
    expect(calls[0]?.url).toBe("https://mnevie.com/api/mobile/brain/proposals/upsert");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok-123");
    expect(calls[0]?.headers["x-mnevie-brain-version"]).toBe("0.2.6");
    expect(calls[0]?.headers["x-mnevie-device-id"]).toBe("desktop-device-1");
    expect(calls[0]?.body).toMatchObject({
      promptVersion: "2026.12.22-cloud.1",
    });

    const stale = await adapter.upsertProposal({
      requestId: "req-2",
      brainDeviceId: "desktop-device-1",
      writerGeneration: 1,
      bufferId: "buf-1",
      itemKey: "rem-1",
      bufferRevision: 1,
      extractionId: "ext-1",
      evidenceRefs: [
        {
          evidenceId: "ev-1",
          evidenceRevision: 1,
          excerpt: "Remind me to pickup SL at 3pm today",
          deviceMessageUri: "whatsapp://msg/1",
        },
      ],
      operation: {
        resource: "reminder",
        operation: "create",
        title: "Pickup SL",
        triggerAt: "2026-12-11T23:00:00.000Z",
        timeZone: "America/Los_Angeles",
        channel: "whatsapp",
      },
      notifyPolicy: "auto",
    });
    expect(stale.outcome).toBe("rejected_stale_generation");
    expect(stale.currentWriterGeneration).toBe(2);

    const withdrawn = await adapter.withdrawProposal({
      requestId: "req-w",
      brainDeviceId: "desktop-device-1",
      writerGeneration: 2,
      actionId: "00000000-0000-4000-8000-000000000101",
      reason: "cancelled",
    });
    expect(withdrawn.outcome).toBe("withdrawn");

    const clarSub = await adapter.submitClarification({
      requestId: "req-cs",
      brainDeviceId: "desktop-device-1",
      writerGeneration: 2,
      questionId: "q-1",
      bufferId: "buf-1",
      itemKey: "rem-1",
      bufferRevision: 1,
      questionText: "What time?",
      blockingFields: ["triggerAt"],
      choices: [{ id: "c1", label: "3pm", value: "15:00" }],
      evidenceRefs: [
        {
          evidenceId: "ev-1",
          evidenceRevision: 1,
          excerpt: "Remind me",
          deviceMessageUri: "whatsapp://msg/1",
        },
      ],
    });
    expect(clarSub.status).toBe("created");

    const clarRes = await adapter.resolveClarification({
      requestId: "req-cr",
      writerGeneration: 2,
      questionId: "q-1",
      bufferRevision: 1,
      resolutionId: "res-1",
      answerText: "3pm",
      selectedChoiceId: "c1",
      isCancellation: false,
    });
    expect(clarRes.status).toBe("resolved");

    const lease = await adapter.acquireLease({
      brainDeviceId: "desktop-device-1",
      ttlMs: 120_000,
    });
    expect(lease.status).toBe("active");

    const spaces = await adapter.listSpaces();
    expect(spaces).toHaveLength(1);
    expect(spaces[0]?.name).toBe("Personal");

    const missingAtt = await adapter.downloadPendingInboxAttachment({
      attachmentId: "att-missing",
    });
    expect(missingAtt).toBeNull();
  });
});
