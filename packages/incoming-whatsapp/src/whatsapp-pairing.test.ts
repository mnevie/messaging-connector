import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ConnectorPluginContext,
  NormalizedIncomingEvent,
} from "@mnevie/connector-core";
import {
  createDirectoryAppPaths,
  createInMemorySecretStore,
  createNoopNotificationAdapter,
  createNoopUpdaterAdapter,
  ensureAppDirectories,
  getPermissionSettingsUrl,
  getPlatformInfo,
} from "@mnevie/connector-kit/platform";
import type { WASocket } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it } from "vitest";
import { whatsappIncomingPlugin } from "./plugin.js";
import type { WhatsAppIncomingConfig } from "./types.js";
import { createBaileysWorkerController } from "./worker/baileys-worker.js";
import type { ParentPortLike, WorkerTransport } from "./worker/ipc-protocol.js";

class MockSocketEventEmitter {
  private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(listener);
  }

  emit(event: string, payload: unknown): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      listener(payload);
    }
  }
}

interface MockSocketHarness {
  ev: MockSocketEventEmitter;
  requestedPairingNumbers: string[];
  logoutCount: number;
  endCount: number;
  socket: WASocket;
}

function createMockSocketHarness(pairingCode = "ABCD-1234"): MockSocketHarness {
  const ev = new MockSocketEventEmitter();
  const harness: MockSocketHarness = {
    ev,
    requestedPairingNumbers: [],
    logoutCount: 0,
    endCount: 0,
    socket: null as unknown as WASocket,
  };

  harness.socket = {
    ev,
    user: undefined,
    requestPairingCode: async (digits: string) => {
      harness.requestedPairingNumbers.push(digits);
      return pairingCode;
    },
    sendPresenceUpdate: async () => {},
    resyncAppState: async () => {},
    logout: async () => {
      harness.logoutCount += 1;
    },
    end: () => {
      harness.endCount += 1;
    },
  } as unknown as WASocket;

  return harness;
}

function createInProcessBaileysTransport(harness: MockSocketHarness): WorkerTransport {
  const mainListeners = new Set<(message: unknown) => void>();
  const workerListeners = new Set<(ev: { data: unknown }) => void>();
  const exitListeners = new Set<(code: number) => void>();

  const parentPort: ParentPortLike = {
    postMessage(message: unknown) {
      queueMicrotask(() => {
        for (const l of [...mainListeners]) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const controller = createBaileysWorkerController(parentPort, {
    socketFactory: () => harness.socket,
  });

  return {
    postMessage(message: unknown) {
      queueMicrotask(() => {
        for (const l of [...workerListeners]) l({ data: message });
      });
    },
    onMessage(listener) {
      mainListeners.add(listener);
      return () => mainListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      controller.dispose();
      for (const l of [...exitListeners]) l(0);
      return true;
    },
  };
}

function createTestContext(
  baseDir: string,
  config: WhatsAppIncomingConfig,
): ConnectorPluginContext<WhatsAppIncomingConfig> {
  const paths = ensureAppDirectories(createDirectoryAppPaths(baseDir));
  const platformInfo = {
    ...getPlatformInfo(),
    kind: "linux" as const,
  };
  return {
    connectorId: "whatsapp",
    appName: "Mnevie Brain",
    appVersion: "0.2.17",
    platform: "linux",
    platformInfo,
    config,
    paths,
    secretStore: createInMemorySecretStore(),
    permissions: {
      getSettingsUrl: (kind) => getPermissionSettingsUrl(kind, "linux"),
      openSettings: async () => false,
    },
    notifications: createNoopNotificationAdapter(),
    updater: createNoopUpdaterAdapter(),
    openExternalUrl: async () => {},
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    onError: () => {},
  };
}

describe("WhatsApp Linux support, alphanumeric phone pairing, and dual-profile isolation (MNE-861, D14)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("declares Linux support, multi-profile family support, and headless support in manifest", () => {
    expect(whatsappIncomingPlugin.manifest.platforms).toEqual(["macos", "windows", "linux"]);
    expect(whatsappIncomingPlugin.manifest.capabilities.singleUserOnly).toBe(false);
    expect(whatsappIncomingPlugin.manifest.capabilities.headlessSupported).toBe(true);
  });

  it("supports provider-issued alphanumeric phone pairing code via pair_with_phone_code with expiry and QR fallback", async () => {
    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const harness = createMockSocketHarness("WXYZ-9876");
    const dir = makeTempDir("mnevie-wa-pair-");
    const ctx = createTestContext(dir, {
      profileId: "profile-linux-1",
      autoStartWorker: false,
      pairingCodeTtlMs: 120_000,
      now: () => nowMs,
      createWorkerTransport: () => createInProcessBaileysTransport(harness),
    });

    const instance = await whatsappIncomingPlugin.create(ctx);
    await instance.start();

    try {
      const acceptRes = await instance.invokeAction("accept_risk");
      expect(acceptRes.ok).toBe(true);

      // Declarative UI form exposes pair_with_phone_code action
      const prePairSnap = instance.getSnapshot();
      const pairingSection = prePairSnap.uiView.sections.find((s) => s.id === "pairing");
      const formBlock = pairingSection?.blocks.find((b) => b.type === "form");
      expect(formBlock && formBlock.type === "form" ? formBlock.actionId : null).toBe(
        "pair_with_phone_code",
      );

      // Rejects invalid phone number
      const invalidRes = await instance.invokeAction("pair_with_phone_code", {
        phoneNumber: "+1-55",
      });
      expect(invalidRes.ok).toBe(false);
      expect(invalidRes.errorCode).toBe("invalid_phone_number");

      // Requests alphanumeric pairing code with sanitized digits
      const pairRes = await instance.invokeAction("pair_with_phone_code", {
        phoneNumber: "+1 (555) 010-9988",
      });
      expect(pairRes.ok).toBe(true);
      expect(pairRes.data?.["code"]).toBe("WXYZ-9876");
      expect(pairRes.data?.["pairingCode"]).toBe("WXYZ-9876");
      expect(pairRes.data?.["pairingCodeExpiresAt"]).toBe(
        new Date(nowMs + 120_000).toISOString(),
      );
      expect(harness.requestedPairingNumbers).toEqual(["15550109988"]);

      const snapWithCode = instance.getSnapshot();
      expect(snapWithCode.pairingCode).toBe("WXYZ-9876");
      expect(snapWithCode.pairingCodeExpiresAt).toBe(new Date(nowMs + 120_000).toISOString());
      const codeBlock = snapWithCode.uiView.sections
        .find((s) => s.id === "pairing")
        ?.blocks.find((b) => b.type === "code");
      expect(codeBlock).toBeDefined();
      if (codeBlock && codeBlock.type === "code") {
        expect(codeBlock.value).toBe("WXYZ-9876");
        expect(codeBlock.hint).toContain(new Date(nowMs + 120_000).toISOString());
      }

      // Opening connection clears transient pairing code and marks connected
      nowMs += 5_000;
      harness.socket.user = { id: "15550109988@s.whatsapp.net", name: "Linux User" };
      harness.ev.emit("connection.update", { connection: "open" });
      await new Promise((r) => setTimeout(r, 40));

      const connectedSnap = instance.getSnapshot();
      expect(connectedSnap.status).toBe("connected");
      expect(connectedSnap.pairingCode).toBeNull();
      expect(connectedSnap.pairingCodeExpiresAt).toBeNull();
    } finally {
      await instance.stop();
    }
  });

  it("isolates two profiles linking the same WhatsApp account completely independently (D14)", async () => {
    const harnessA = createMockSocketHarness("AAAA-1111");
    const harnessB = createMockSocketHarness("BBBB-2222");
    const dirA = makeTempDir("mnevie-wa-profA-");
    const dirB = makeTempDir("mnevie-wa-profB-");

    const receivedA: NormalizedIncomingEvent[] = [];
    const receivedB: NormalizedIncomingEvent[] = [];

    const ctxA = createTestContext(dirA, {
      profileId: "profile-a",
      autoStartWorker: false,
      createWorkerTransport: () => createInProcessBaileysTransport(harnessA),
    });
    const ctxB = createTestContext(dirB, {
      profileId: "profile-b",
      autoStartWorker: false,
      createWorkerTransport: () => createInProcessBaileysTransport(harnessB),
    });

    const instanceA = await whatsappIncomingPlugin.create(ctxA);
    const instanceB = await whatsappIncomingPlugin.create(ctxB);
    instanceA.onEvents((events) => {
      receivedA.push(...events);
    });
    instanceB.onEvents((events) => {
      receivedB.push(...events);
    });

    await instanceA.start();
    await instanceB.start();

    try {
      await instanceA.invokeAction("accept_risk");
      await instanceB.invokeAction("accept_risk");

      // Both profiles pair the exact same phone number independently
      const resA = await instanceA.invokeAction("pair_with_phone_code", {
        phoneNumber: "+15550101234",
      });
      const resB = await instanceB.invokeAction("pair_with_phone_code", {
        phoneNumber: "+15550101234",
      });
      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      expect(resA.data?.["code"]).toBe("AAAA-1111");
      expect(resB.data?.["code"]).toBe("BBBB-2222");

      // Both connect as the same WhatsApp account
      harnessA.socket.user = { id: "15550101234@s.whatsapp.net", name: "Shared WA Account" };
      harnessB.socket.user = { id: "15550101234@s.whatsapp.net", name: "Shared WA Account" };
      harnessA.ev.emit("connection.update", { connection: "open" });
      harnessB.ev.emit("connection.update", { connection: "open" });
      await new Promise((r) => setTimeout(r, 50));

      expect(instanceA.getSnapshot().status).toBe("connected");
      expect(instanceB.getSnapshot().status).toBe("connected");

      // Disconnecting & unlinking profile A must NOT affect profile B's connection, keys, or delivery
      const disconnectA = await instanceA.invokeAction("disconnect");
      expect(disconnectA.ok).toBe(true);
      expect(harnessA.logoutCount).toBe(1);
      expect(harnessB.logoutCount).toBe(0);
      expect(instanceA.getSnapshot().status).toBe("disconnected");
      expect(instanceB.getSnapshot().status).toBe("connected");

      // Profile B continues receiving live messages unaffected
      const beforeCountB = receivedB.length;
      harnessB.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: {
              id: "msg-prof-b-1",
              remoteJid: "15550109999@s.whatsapp.net",
              fromMe: false,
            },
            messageTimestamp: Math.floor(Date.now() / 1000) + 10,
            message: { conversation: "Still alive on Profile B" },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(receivedB.length).toBeGreaterThan(beforeCountB);
      expect(
        receivedA.some((e) => e.event.kind === "message.created" && e.event.sourceEventId.includes("msg-prof-b-1")),
      ).toBe(false);
    } finally {
      await Promise.allSettled([instanceA.stop(), instanceB.stop()]);
    }
  });
});
