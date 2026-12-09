import { describe, expect, it, vi } from "vitest";
import {
  BrainConnectionManager,
  computeReconnectDelayMs,
  type BrokerStreamEvent,
} from "../brain-connection-manager.js";
import { LeaseStateMachine } from "../lease-state-machine.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("BrainConnectionManager (pure-TS)", () => {
  it("computes bounded exponential backoff with +/-25% jitter", () => {
    expect(computeReconnectDelayMs(0, { random: () => 0.5 })).toBe(1000);
    expect(computeReconnectDelayMs(0, { random: () => 0 })).toBe(750);
    expect(computeReconnectDelayMs(0, { random: () => 1 })).toBe(1250);
    expect(computeReconnectDelayMs(1, { random: () => 0.5 })).toBe(2000);
    expect(computeReconnectDelayMs(10, { random: () => 0.5 })).toBe(60_000);
    expect(computeReconnectDelayMs(10, { random: () => 0 })).toBe(45_000);
    expect(computeReconnectDelayMs(10, { random: () => 1 })).toBe(75_000);
  });

  it("completes handshake, lease acquire, session register, SSE stream, heartbeats, and disconnect", async () => {
    const calls: Array<{ path: string; body?: unknown }> = [];
    const receivedEvents: BrokerStreamEvent[] = [];
    let streamClosed = false;

    const leaseStateMachine = new LeaseStateMachine({ deviceId: "mac-1" });
    leaseStateMachine.onSignedIn({ userId: "user-1" });

    const manager = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "bearer-test-token",
        deviceId: "mac-1",
        brainVersion: "0.1.1",
        sessionHeartbeatMs: 0,
        leaseHeartbeatMs: 0,
      },
      {
        leaseStateMachine,
        onBrokerRequest: (payload) => receivedEvents.push({ event: "request", data: payload }),
        onPendingInboxWakeup: (payload) =>
          receivedEvents.push({ event: "pending_inbox_available", data: payload }),
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({ path: url.pathname, body: parsedBody });
          switch (url.pathname) {
            case "/v1/brain/handshake":
              return jsonResponse(200, {
                status: "ok",
                serverProtocolVersion: "1.0.0",
                minSupportedBrainVersion: "0.1.0",
                brainAuthorityMode: "desktop_primary",
              });
            case "/v1/brain/lease/acquire":
              return jsonResponse(200, {
                leaseId: "lease-1",
                brainDeviceId: "mac-1",
                writerGeneration: 7,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:01:00.000Z",
                status: "active",
              });
            case "/v1/sessions/register":
              return jsonResponse(200, {
                registered: true,
                writerGeneration: 7,
              });
            case "/v1/sessions/heartbeat":
              return jsonResponse(200, {
                ok: true,
                writerGeneration: 7,
              });
            case "/v1/brain/lease/heartbeat":
              return jsonResponse(200, {
                leaseId: "lease-1",
                brainDeviceId: "mac-1",
                writerGeneration: 7,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:02:00.000Z",
                status: "active",
              });
            case "/v1/sessions/disconnect":
              return jsonResponse(200, { ok: true, deletedCount: 1 });
            case "/v1/brain/lease/release":
              return jsonResponse(200, {
                leaseId: "lease-1",
                brainDeviceId: "mac-1",
                writerGeneration: 7,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:00:30.000Z",
                status: "released",
              });
            default:
              return jsonResponse(404, { error: "not_found" });
          }
        },
        streamConnector: async ({ onEvent }) => {
          onEvent({ event: "connected", data: { writerGeneration: 7 } });
          onEvent({ event: "request", data: { requestId: "req-1", method: "organizer.query" } });
          onEvent({ event: "pending_inbox_available", data: { latestSeq: 42 } });
          return {
            close: () => {
              streamClosed = true;
            },
          };
        },
      },
    );

    await manager.start();
    expect(manager.getStatus().status).toBe("connected");
    expect(leaseStateMachine.getSnapshot().state).toBe("online_lease_held");
    expect(leaseStateMachine.getSnapshot().writerGeneration).toBe(7);
    expect(receivedEvents).toEqual([
      { event: "request", data: { requestId: "req-1", method: "organizer.query" } },
      { event: "pending_inbox_available", data: { latestSeq: 42 } },
    ]);

    expect(await manager.sendSessionHeartbeat()).toBe(true);
    expect(await manager.sendLeaseHeartbeat()).toBe(true);

    await manager.disconnect({ releaseLease: true });
    expect(streamClosed).toBe(true);
    expect(manager.getStatus().status).toBe("disconnected");
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/brain/handshake",
      "/v1/brain/lease/acquire",
      "/v1/sessions/register",
      "/v1/sessions/heartbeat",
      "/v1/brain/lease/heartbeat",
      "/v1/sessions/disconnect",
      "/v1/brain/lease/release",
    ]);
    manager.dispose();
  });

  it("stops reconnect loop immediately on 426 Upgrade Required and transitions to forced_update_required", async () => {
    vi.useFakeTimers();
    try {
      let handshakeCalls = 0;
      const leaseStateMachine = new LeaseStateMachine({ deviceId: "mac-1" });
      leaseStateMachine.onSignedIn({ userId: "user-1" });

      const manager = new BrainConnectionManager(
        {
          brokerBaseUrl: "https://broker.example.test",
          authToken: "bearer-test-token",
          deviceId: "mac-1",
          brainVersion: "0.1.0",
          upgradeUrl: "https://mnevie.com/download",
          reconnectBaseDelayMs: 500,
          reconnectMaxDelayMs: 5_000,
        },
        {
          leaseStateMachine,
          fetchImpl: async () => {
            handshakeCalls += 1;
            return jsonResponse(426, {
              status: "upgrade_required",
              httpStatus: 426,
              code: "brain_upgrade_required",
              minSupportedBrainVersion: "0.3.0",
              killSwitchReason: "Critical protocol upgrade required",
            });
          },
        },
      );

      await manager.start();
      expect(handshakeCalls).toBe(1);
      expect(manager.getStatus().status).toBe("forced_update_required");
      expect(manager.getStatus().nextReconnectDelayMs).toBeNull();
      expect(leaseStateMachine.getSnapshot().state).toBe("forced_update_required");
      expect(leaseStateMachine.getSnapshot().forcedUpdate).toMatchObject({
        minSupportedVersion: "0.3.0",
        reason: "Critical protocol upgrade required",
        upgradeUrl: "https://mnevie.com/download",
      });

      // Advance fake timers well past max reconnect delay -> zero additional calls
      await vi.advanceTimersByTimeAsync(120_000);
      expect(handshakeCalls).toBe(1);

      // Even explicit start() remains blocked while forced_update_required is active
      await manager.start();
      expect(handshakeCalls).toBe(1);
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("transitions to confirmed_another_holder on 409 lease conflict and halts reconnects", async () => {
    const leaseStateMachine = new LeaseStateMachine({ deviceId: "mac-1" });
    leaseStateMachine.onSignedIn({ userId: "user-1" });

    const manager = new BrainConnectionManager(
      {
        brokerBaseUrl: "https://broker.example.test",
        authToken: "bearer-test-token",
        deviceId: "mac-1",
        brainVersion: "0.1.1",
      },
      {
        leaseStateMachine,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/brain/handshake") {
            return jsonResponse(200, {
              status: "ok",
              serverProtocolVersion: "1.0.0",
              minSupportedBrainVersion: "0.1.0",
              brainAuthorityMode: "desktop_primary",
            });
          }
          if (url.pathname === "/v1/brain/lease/acquire") {
            return jsonResponse(409, {
              error: "lease_held_by_other",
              currentWriterGeneration: 12,
              activeLease: {
                leaseId: "lease-other",
                brainDeviceId: "mac-studio-2",
                writerGeneration: 12,
              },
            });
          }
          return jsonResponse(500, { error: "unexpected" });
        },
      },
    );

    await manager.start();
    const snap = leaseStateMachine.getSnapshot();
    expect(snap.state).toBe("confirmed_another_holder");
    expect(snap.holderDeviceId).toBe("mac-studio-2");
    expect(snap.writerGeneration).toBe(12);
    expect(snap.capabilities.canCapture).toBe(false);
    expect(snap.capabilities.canProcess).toBe(false);
    manager.dispose();
  });

  it("retries transient failures with exponential backoff and transitions offline_lease_unverified", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const leaseStateMachine = new LeaseStateMachine({ deviceId: "mac-1" });
      leaseStateMachine.onSignedIn({ userId: "user-1" });
      leaseStateMachine.onLeaseAcquired({
        leaseId: "lease-1",
        writerGeneration: 2,
        expiresAtIso: "2026-12-09T00:01:00.000Z",
      });

      const manager = new BrainConnectionManager(
        {
          brokerBaseUrl: "https://broker.example.test",
          authToken: "bearer-test-token",
          deviceId: "mac-1",
          brainVersion: "0.1.1",
          reconnectBaseDelayMs: 1_000,
          reconnectMaxDelayMs: 4_000,
          sessionHeartbeatMs: 0,
          leaseHeartbeatMs: 0,
        },
        {
          leaseStateMachine,
          random: () => 0.5, // exact exponential delay without jitter noise
          fetchImpl: async (input) => {
            const url = new URL(String(input));
            if (url.pathname === "/v1/brain/handshake") {
              attempt += 1;
              if (attempt < 3) {
                throw new Error("network_unreachable");
              }
              return jsonResponse(200, {
                status: "ok",
                serverProtocolVersion: "1.0.0",
                minSupportedBrainVersion: "0.1.0",
                brainAuthorityMode: "desktop_primary",
              });
            }
            if (url.pathname === "/v1/brain/lease/acquire") {
              return jsonResponse(200, {
                leaseId: "lease-2",
                brainDeviceId: "mac-1",
                writerGeneration: 3,
                acquiredAt: "2026-12-09T00:00:00.000Z",
                expiresAt: "2026-12-09T00:01:00.000Z",
                status: "active",
              });
            }
            if (url.pathname === "/v1/sessions/register") {
              return jsonResponse(200, { registered: true, writerGeneration: 3 });
            }
            return jsonResponse(404, {});
          },
          streamConnector: async () => ({ close: () => {} }),
        },
      );

      await manager.start();
      expect(attempt).toBe(1);
      expect(manager.getStatus().status).toBe("offline");
      expect(manager.getStatus().nextReconnectDelayMs).toBe(1000);
      expect(leaseStateMachine.getSnapshot().state).toBe("offline_lease_unverified");
      expect(leaseStateMachine.getSnapshot().capabilities.canCapture).toBe(true);
      expect(leaseStateMachine.getSnapshot().capabilities.canProcess).toBe(false);

      await vi.advanceTimersByTimeAsync(1000);
      expect(attempt).toBe(2);
      expect(manager.getStatus().status).toBe("reconnecting");
      expect(manager.getStatus().nextReconnectDelayMs).toBe(2000);

      await vi.advanceTimersByTimeAsync(2000);
      expect(attempt).toBe(3);
      expect(manager.getStatus().status).toBe("connected");
      expect(leaseStateMachine.getSnapshot().state).toBe("online_lease_held");
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
