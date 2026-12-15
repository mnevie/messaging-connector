import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import {
  DaemonLockError,
  acquireExclusiveDaemonLock,
  startHeadlessDaemon,
} from "../daemon/daemon-core.js";
import type {
  MainToBrainMessage,
  ParentPortLike,
  VaultCapturePortRequestMessage,
  VaultCapturePortResponseMessage,
  WorkerProcessTransport,
} from "./brain-ipc-protocol.js";
import {
  createBrainWorkerController,
  loadDefaultMacOsContactsSyncAdapter,
  shouldEnableMacOsContactsSync,
} from "./brain-worker.js";
import { BrainWorkerHost } from "./brain-worker-host.js";
import {
  DockerExternalKeyfileProvider,
  KeyProviderError,
  LinuxSystemdCredentialKeyProvider,
  MacOsKeychainKeyProvider,
  WindowsDpapiKeyProvider,
  createKeyProviderSecretStore,
  createProductionKeyProvider,
} from "./key-providers.js";
import type {
  CloudBackupClient,
  CreateCloudBackupPayload,
} from "./vault-backup-manager-cloud.js";
import {
  BoundedCaptureRelay,
  buildAllowlistedWorkerEnv,
  createNodeChildProcessTransport,
} from "./node-child-transport.js";

const RUNTIME_DIST_DIR = fileURLToPath(new URL("../../dist/runtime/", import.meta.url));

function createInProcessBrainHarness(
  deps?: Parameters<typeof createBrainWorkerController>[1],
): {
  host: BrainWorkerHost;
  controller: ReturnType<typeof createBrainWorkerController>;
} {
  const hostListeners = new Set<(message: unknown) => void>();
  const workerListeners = new Set<(ev: { data: unknown; ports?: unknown[] }) => void>();
  const exitListeners = new Set<(code: number) => void>();

  const workerPort: ParentPortLike = {
    postMessage(message: unknown) {
      queueMicrotask(() => {
        for (const l of [...hostListeners]) l(message);
      });
    },
    on(_event, listener) {
      workerListeners.add(listener);
    },
    off(_event, listener) {
      workerListeners.delete(listener);
    },
  };

  const transport: WorkerProcessTransport = {
    pid: process.pid,
    postMessage(message: unknown, transferPorts?: readonly unknown[]) {
      queueMicrotask(() => {
        for (const l of [...workerListeners]) {
          l({ data: message, ports: transferPorts ? [...transferPorts] : undefined });
        }
      });
    },
    onMessage(listener) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    kill() {
      for (const l of [...exitListeners]) l(0);
      return true;
    },
  };

  const host = new BrainWorkerHost({
    transport,
    secretStore: deps?.secretStore ?? createInMemorySecretStore(),
  });
  const controller = createBrainWorkerController(workerPort, deps);

  return { host, controller };
}

function makeDummyCaptureRequest(requestId: string, paddingBytes = 0): VaultCapturePortRequestMessage {
  return {
    channel: VAULT_CAPTURE_IPC_CHANNEL,
    type: "vault_capture_request",
    requestId,
    payload: {
      requestId,
      connectorId: "whatsapp",
      sourceAccountId: "wa-1",
      channelId: "whatsapp",
      cursorCheckpoint: `cur-${requestId}`,
      events: [
        {
          sourceEventId: `evt-${requestId}`,
          kind: "message.created",
          occurredAt: "2026-12-15T10:00:00.000Z",
          mode: "live",
          conversation: { externalId: "conv-1", type: "direct", title: "Test" },
          direction: "inbound",
          sender: {
            externalId: "+15550000111",
            displayName: "Test",
            isSelf: false,
            identifiers: [{ type: "phone_e164", value: "+15550000111" }],
          },
          message: {
            transport: "whatsapp",
            contentType: "text",
            text: paddingBytes > 0 ? "x".repeat(paddingBytes) : "hello",
          },
        },
      ],
    },
  };
}

describe("ADR 008 Phase 1 Runtime, Key Providers, Bounded Relay, Daemon & MNE-866", () => {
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

  it("enforces HKDF/AES-256-GCM scope isolation and atomic key rotation journal across key providers", async () => {
    const dataDir = makeTempDir("mnevie-kp-data-");
    const extDir = makeTempDir("mnevie-kp-ext-");
    const secretsDir = path.join(dataDir, "secrets");
    const keyfilePath = path.join(extDir, "master.key");
    const keyV1 = crypto.randomBytes(32);
    fs.writeFileSync(keyfilePath, `${keyV1.toString("hex")}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(keyfilePath, 0o600);

    const provider = new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
    expect(await provider.isAvailable()).toBe(true);

    // Scope isolation: wrapped under profile-a cannot unwrap under profile-b or different purpose
    const scopeA = {
      installationId: "inst-1",
      profileId: "profile-a",
      purpose: "vault_dek_v1",
      version: 1,
    };
    const scopeB = { ...scopeA, profileId: "profile-b" };
    const wrapped = await provider.wrapSecret(scopeA, "super-secret-dek-hex");
    expect((await provider.unwrapSecret(scopeA, wrapped)).toString("utf8")).toBe(
      "super-secret-dek-hex",
    );
    await expect(provider.unwrapSecret(scopeB, wrapped)).rejects.toBeInstanceOf(KeyProviderError);

    // SecretStore backed by KeyProvider stores only wrapped envelopes on disk
    const store = createKeyProviderSecretStore({
      provider,
      installationId: "inst-1",
      profileId: "profile-a",
      secretsDir,
    });
    const dekHex = crypto.randomBytes(32).toString("hex");
    await store.setSecret("vault_dek_v1", dekHex);
    const rawDisk = fs.readFileSync(path.join(secretsDir, "vault_dek_v1.wrapped.json"), "utf8");
    expect(rawDisk).not.toContain(dekHex);
    expect(await store.getSecret("vault_dek_v1")).toBe(dekHex);

    // Failed rotation verification rolls back cleanly without retiring old wrapping
    const journalPath = path.join(dataDir, "rotation-journal.json");
    const keyV2 = crypto.randomBytes(32);
    await expect(
      provider.rotateWrappingKey({
        newMasterKey: keyV2,
        newKeyVersion: 2,
        journalPath,
        secretsDir,
        installationId: "inst-1",
        profileId: "profile-a",
        verifyReopen: () => false,
      }),
    ).rejects.toThrow(/rolling back/i);
    expect(provider.keyVersion).toBe(1);
    expect(JSON.parse(fs.readFileSync(journalPath, "utf8")).status).toBe("rolled_back");
    expect(await store.getSecret("vault_dek_v1")).toBe(dekHex);

    // Successful rotation verifies reopen before committing and unwraps cleanly under v2
    let verifiedCount = 0;
    const rotRes = await provider.rotateWrappingKey({
      newMasterKey: keyV2,
      newKeyVersion: 2,
      journalPath,
      secretsDir,
      installationId: "inst-1",
      profileId: "profile-a",
      verifyReopen: (reopened) => {
        verifiedCount = reopened.size;
        return reopened.get("vault_dek_v1")?.toString("utf8") === dekHex;
      },
    });
    expect(rotRes.rotated).toBe(true);
    expect(rotRes.toVersion).toBe(2);
    expect(verifiedCount).toBe(1);
    expect(provider.keyVersion).toBe(2);
    expect(JSON.parse(fs.readFileSync(journalPath, "utf8")).status).toBe("committed");
    expect(await store.getSecret("vault_dek_v1")).toBe(dekHex);

    // Reject keyfile inside dataDir
    const insideKeyfile = path.join(dataDir, "bad-inside.key");
    fs.writeFileSync(insideKeyfile, `${keyV1.toString("hex")}\n`, { encoding: "utf8", mode: 0o600 });
    const badProvider = new DockerExternalKeyfileProvider({ keyfilePath: insideKeyfile, dataDir });
    await expect(badProvider.wrapSecret(scopeA, "test")).rejects.toThrow(/outside dataDir/i);
  });

  it("supports macOS Keychain, Windows DPAPI, and Linux systemd credentials while excluding production plaintext fallbacks", async () => {
    const dir = makeTempDir("mnevie-kp-os-");

    // 1. macOS Keychain provider (mocked /usr/bin/security)
    const keychainMap = new Map<string, string>();
    const macProvider = new MacOsKeychainKeyProvider({
      platform: "macos",
      allowProvisionNewKey: true,
      execSecurity: (args) => {
        if (args[0] === "default-keychain") return '"login.keychain-db"';
        if (args[0] === "add-generic-password") {
          const acc = args[args.indexOf("-a") + 1]!;
          const val = args[args.indexOf("-w") + 1]!;
          keychainMap.set(acc, val);
          return "";
        }
        if (args[0] === "find-generic-password") {
          const acc = args[args.indexOf("-a") + 1]!;
          const found = keychainMap.get(acc);
          if (!found) throw new Error("SecKeychainSearchCopyNext: item not found");
          return found;
        }
        throw new Error(`Unexpected security arg: ${args.join(" ")}`);
      },
    });
    expect(await macProvider.isAvailable()).toBe(true);
    const macScope = { installationId: "i", profileId: "p", purpose: "dek", version: 1 };
    const macEnv = await macProvider.wrapSecret(macScope, "mac-secret");
    expect((await macProvider.unwrapSecret(macScope, macEnv)).toString("utf8")).toBe("mac-secret");

    // 2. Windows DPAPI provider (mocked ProtectedData runner)
    const winProvider = new WindowsDpapiKeyProvider({
      secretsDir: path.join(dir, "win-dpapi"),
      platform: "windows",
      allowProvisionNewKey: true,
      execDpapi: (op, inputB64) => {
        if (op === "protect") return Buffer.from(`dpapi:${inputB64}`, "utf8").toString("base64");
        const decoded = Buffer.from(inputB64, "base64").toString("utf8");
        if (!decoded.startsWith("dpapi:")) throw new Error("invalid dpapi blob");
        return decoded.slice("dpapi:".length);
      },
    });
    expect(await winProvider.isAvailable()).toBe(true);
    const winEnv = await winProvider.wrapSecret(macScope, "win-secret");
    expect((await winProvider.unwrapSecret(macScope, winEnv)).toString("utf8")).toBe("win-secret");

    // 3. Linux systemd LoadCredentialEncrypted provider
    const credsDir = path.join(dir, "systemd-creds");
    fs.mkdirSync(credsDir, { recursive: true, mode: 0o700 });
    const credPath = path.join(credsDir, "mnevie-master-key");
    fs.writeFileSync(credPath, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o400 });
    fs.chmodSync(credPath, 0o400);

    const systemdProvider = new LinuxSystemdCredentialKeyProvider({
      credentialsDirectory: credsDir,
      platform: "linux",
    });
    expect(await systemdProvider.isAvailable()).toBe(true);
    const linEnv = await systemdProvider.wrapSecret(macScope, "linux-secret");
    expect((await systemdProvider.unwrapSecret(macScope, linEnv)).toString("utf8")).toBe(
      "linux-secret",
    );

    // Reject insecure 0644 systemd credential
    fs.chmodSync(credPath, 0o644);
    expect(await systemdProvider.isAvailable()).toBe(false);
    await expect(systemdProvider.wrapSecret(macScope, "fail")).rejects.toThrow(/permissive mode/i);

    // 4. createProductionKeyProvider refuses plaintext/test fallbacks on unconfigured Linux in production
    expect(() =>
      createProductionKeyProvider({
        dataDir: dir,
        platform: "linux",
        env: { NODE_ENV: "production" },
      }),
    ).toThrow(/production/i);
  });

  it("strips non-allowlisted host env secrets in createNodeChildProcessTransport and enforces BoundedCaptureRelay limits", () => {
    const built = buildAllowlistedWorkerEnv({
      generation: 7,
      profileId: "prof-7",
      baseEnv: {
        NODE_ENV: "production",
        PATH: "/usr/bin",
        UNSAFE_HOST_SECRET: "must-not-leak",
        MNEVIE_KEYFILE_PATH: "/etc/mnevie/master.key",
        CUSTOM_DB_CREDENTIAL: "must-not-leak-2",
      },
    });
    expect(built["NODE_ENV"]).toBe("production");
    expect(built["PATH"]).toBe("/usr/bin");
    expect(built["MNEVIE_WORKER_CHILD_IPC"]).toBe("1");
    expect(built["MNEVIE_WORKER_GENERATION"]).toBe("7");
    expect(built["MNEVIE_PROFILE_ID"]).toBe("prof-7");
    expect(built["UNSAFE_HOST_SECRET"]).toBeUndefined();
    expect(built["MNEVIE_KEYFILE_PATH"]).toBeUndefined();
    expect(built["CUSTOM_DB_CREDENTIAL"]).toBeUndefined();

    // BoundedCaptureRelay backpressure, byte cap, stale-reply rejection, and exit cleanup
    const brainReceived: VaultCapturePortRequestMessage[] = [];
    const connectorReceived: Array<{ msg: VaultCapturePortResponseMessage; disconnected: boolean }> =
      [];

    const relay = new BoundedCaptureRelay({
      profileId: "prof-relay",
      brainGeneration: 10,
      connectorGeneration: 20,
      maxOutstandingRequests: 2,
      maxOutstandingBytes: 4096,
      sendToBrain: (msg) => {
        brainReceived.push(msg);
        return true;
      },
      sendToConnector: (msg, _gen, disconnected) => {
        connectorReceived.push({ msg, disconnected });
      },
    });

    // Forward 2 requests up to cap
    expect(relay.forwardRequestFromConnector(makeDummyCaptureRequest("r1"), 20)).toBe(true);
    expect(relay.forwardRequestFromConnector(makeDummyCaptureRequest("r2"), 20)).toBe(true);
    // 3rd request hits maxOutstandingRequests -> 429 backpressure without forwarding to Brain
    expect(relay.forwardRequestFromConnector(makeDummyCaptureRequest("r3"), 20)).toBe(false);
    expect(brainReceived).toHaveLength(2);
    expect(connectorReceived[0]?.msg.error?.code).toBe("vault_capture_backpressure");
    expect(connectorReceived[0]?.msg.error?.message).toContain("429");
    expect(relay.getStats().rejectedBackpressureCount).toBe(1);

    // Stale generation request rejected
    expect(relay.forwardRequestFromConnector(makeDummyCaptureRequest("r-stale"), 19)).toBe(false);
    expect(relay.getStats().rejectedStaleRequestsCount).toBe(1);

    // Stale Brain reply rejected
    expect(
      relay.forwardResponseFromBrain(
        { channel: VAULT_CAPTURE_IPC_CHANNEL, type: "vault_capture_response", requestId: "r1" },
        9,
      ),
    ).toBe(false);
    expect(relay.getStats().droppedStaleRepliesCount).toBe(1);

    // Brain exit clears all pending requests and notifies connector
    relay.onBrainExited(10);
    expect(relay.getStats().outstandingRequests).toBe(0);
    expect(relay.getStats().outstandingBytes).toBe(0);
    expect(connectorReceived.filter((c) => c.disconnected)).toHaveLength(2);

    // Rebind to new generation and verify byte-cap enforcement
    relay.rebind({ brainGeneration: 11 });
    expect(relay.forwardRequestFromConnector(makeDummyCaptureRequest("r-big", 5000), 20)).toBe(
      false,
    );
    expect(connectorReceived.at(-1)?.msg.error?.code).toBe("vault_capture_backpressure");
    relay.dispose();
  });

  it("enforces exclusive daemon.lock with stale-lock recovery and runs startHeadlessDaemon without Electron", async () => {
    const baseDir = makeTempDir("mnevie-daemon-base-");
    const extDir = makeTempDir("mnevie-daemon-key-");
    const keyfilePath = path.join(extDir, "daemon.key");
    fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    fs.chmodSync(keyfilePath, 0o600);

    // Exclusive lock rejects second concurrent holder with alive PID
    const lock1 = acquireExclusiveDaemonLock(baseDir, { pid: 11111, isPidAlive: () => true });
    expect(() =>
      acquireExclusiveDaemonLock(baseDir, { pid: 22222, isPidAlive: () => true }),
    ).toThrow(DaemonLockError);

    // Reclaims stale lock when holder PID is dead
    const lock2 = acquireExclusiveDaemonLock(baseDir, { pid: 22222, isPidAlive: () => false });
    expect(lock2.record.pid).toBe(22222);
    // Releasing old lock1 does not delete lock2's lockfile (nonce-checked)
    lock1.release();
    expect(fs.existsSync(lock2.lockPath)).toBe(true);
    lock2.release();
    expect(fs.existsSync(lock2.lockPath)).toBe(false);

    // Boot pure Node.js headless daemon using built workers
    const daemon = await startHeadlessDaemon({
      baseDir,
      installationId: "daemon-inst-1",
      profileId: "family-member-1",
      runtimeMode: "family",
      hostKind: "headless",
      platformKind: "linux",
      keyfilePath,
      brainWorkerModulePath: path.join(RUNTIME_DIST_DIR, "brain-worker.js"),
      connectorWorkerModulePath: path.join(RUNTIME_DIST_DIR, "connector-worker.js"),
      brainInit: { deviceId: "headless-node-1", useSqliteVault: true },
      connectorInit: {
        pluginConfigOverrides: {
          "apple-messages": { autoStartSync: false, watchChatDb: false },
          whatsapp: { autoStartWorker: false },
          "google-messages": { autoStartWorker: false, autoConnect: false },
        },
      },
    });
    try {
      expect(fs.existsSync(daemon.lock.lockPath)).toBe(true);
      expect(await daemon.runtime.brain.ping()).toBe(true);
      expect(await daemon.runtime.connector.ping()).toBe(true);
      const stats = await daemon.runtime.brain.getVaultStats();
      expect(stats.initialized).toBe(true);
      expect(stats.ocrAvailable).toBe(false);
      expect(stats.ocrUnavailableReason).toContain("Linux");

      // In headless family mode on Linux, apple-messages and google-messages are unavailable while whatsapp is available
      const ui = await daemon.runtime.connector.getUiState();
      const slots = new Map(ui.incoming.map((s) => [s.manifest.id, s]));
      expect(slots.get("apple-messages")?.available).toBe(false);
      expect(slots.get("google-messages")?.available).toBe(false);
      expect(slots.get("whatsapp")?.available).toBe(true);
    } finally {
      await daemon.stop();
    }
    expect(fs.existsSync(daemon.lock.lockPath)).toBe(false);
  }, 30_000);

  it("MNE-866: never calls takeover: true during local or managed cloud backup restore replay", async () => {
    const vaultDir = makeTempDir("mnevie-mne866-vault-");
    const backupFile = path.join(makeTempDir("mnevie-mne866-bak-"), "vault.mvbak");
    const leaseRequests: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/lease/acquire")) {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        leaseRequests.push(body);
        return new Response(
          JSON.stringify({
            leaseId: "lease-1",
            brainDeviceId: "dev-restore-1",
            writerGeneration: 2,
            status: "active",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/lease/release")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // In-memory typed CloudBackupClient for verifying managed cloud restore never calls takeover: true
    let savedPayload: CreateCloudBackupPayload | null = null;
    const savedHealth = {
      healthStatus: "healthy" as const,
      lastVerifiedAt: "2026-12-15T10:00:00.000Z",
      latestSequenceNumber: 1,
      latestBackupWatermarkSeq: 0,
      totalStoredBytes: 1024,
      versionCount: 1,
      lastBackupId: "cloud-bak-1",
    };
    const buildDescriptor = (p: CreateCloudBackupPayload) => ({
      backupId: "cloud-bak-1",
      vaultId: p.vaultId,
      deviceId: p.deviceId,
      parentBackupId: p.parentBackupId,
      sequenceNumber: p.sequenceNumber,
      isIncremental: p.isIncremental,
      backupWatermarkSeq: p.backupWatermarkSeq,
      payloadSha256: p.snapshotSha256,
      payloadByteLength: p.snapshotByteLength,
      totalVaultBytes: p.totalVaultBytes,
      evidenceCount: p.evidenceCount,
      attachmentCount: p.attachmentCount,
      createdAt: "2026-12-15T10:00:00.000Z",
      verifiedAt: "2026-12-15T10:00:00.000Z",
      status: "verified" as const,
    });
    const cloudBackupClient: CloudBackupClient = {
      listBackups: async () => ({
        backups: savedPayload ? [buildDescriptor(savedPayload)] : [],
        health: savedHealth,
        knownObjectSha256s: [],
      }),
      createBackup: async (payload) => {
        savedPayload = payload;
        return {
          backup: buildDescriptor(payload),
          uploadedBlobCount: 1 + payload.attachments.length,
          deduplicatedSha256s: [],
          missingSha256s: [],
        };
      },
      verifyBackup: async () => {
        if (!savedPayload) throw new Error("No backup stored");
        return { ok: true, backup: buildDescriptor(savedPayload), health: savedHealth };
      },
      downloadBackup: async () => {
        if (!savedPayload) throw new Error("No backup stored");
        return {
          backup: buildDescriptor(savedPayload),
          manifestCiphertextB64: savedPayload.manifestCiphertextB64,
          manifestNonce: savedPayload.manifestNonce,
          manifestSalt: savedPayload.manifestSalt,
          snapshotCiphertextB64: savedPayload.snapshotCiphertextB64,
          snapshotSha256: savedPayload.snapshotSha256,
          attachments: savedPayload.attachments.map((a) => ({
            contentSha256: a.contentSha256,
            byteLength: a.byteLength,
            ciphertextB64: a.ciphertextB64,
          })),
        };
      },
      deleteBackup: async (backupId) => ({
        ok: true,
        backupId,
        deletedSnapshotBlob: true,
        deletedAttachmentBlobCount: 0,
        retainedSharedBlobCount: 0,
      }),
      reportBackupWatermark: async (input) => ({
        accepted: true,
        purgedCount: 0,
        backupWatermarkSeq: input.backupWatermarkSeq,
        highestAckedSeq: input.backupWatermarkSeq,
      }),
    };

    const { host, controller } = createInProcessBrainHarness({
      fetchImpl,
      cloudBackupClient,
      streamConnector: async () => ({
        close: () => {},
        send: () => {},
      }),
    });

    try {
      await host.waitUntilReady();
      await host.init({
        deviceId: "dev-restore-1",
        vaultDir,
        useSqliteVault: true,
        brokerBaseUrl: "https://broker.example.test",
        authToken: "test-token",
      });
      await host.evaluateSignInBinding({ userId: "user-restore-1", cloudActiveVaultId: null });

      // Clear initial startup acquire call so we isolate restore calls
      leaseRequests.length = 0;

      // 1. Export and restore local backup (signedIn = true triggers onReplayPendingInbox)
      await host.exportVaultBackup({ destPath: backupFile, password: "correct-horse-battery-staple" });
      await host.restoreVaultBackup({
        archivePath: backupFile,
        password: "correct-horse-battery-staple",
        confirmPointInTimeOverwrite: true,
      });

      // Verify local restore callback triggered lease acquire without takeover: true
      expect(leaseRequests.length).toBeGreaterThanOrEqual(1);
      for (const req of leaseRequests) {
        expect(req["takeover"]).not.toBe(true);
      }

      // 2. Run and restore managed cloud backup and verify replay never passes takeover: true
      leaseRequests.length = 0;
      await host.runCloudBackup({ password: "correct-horse-battery-staple" });
      await host.restoreCloudBackup({
        backupId: "cloud-bak-1",
        password: "correct-horse-battery-staple",
        confirmPointInTimeOverwrite: true,
      });
      expect(leaseRequests.length).toBeGreaterThanOrEqual(1);
      for (const req of leaseRequests) {
        expect(req["takeover"]).not.toBe(true);
      }

      // Also verify brain-worker.ts source itself has zero takeover: true inside restore callbacks
      const brainWorkerSrc = fs.readFileSync(
        fileURLToPath(new URL("./brain-worker.ts", import.meta.url)),
        "utf8",
      );
      const localRestoreBlock = brainWorkerSrc.slice(
        brainWorkerSrc.indexOf('case "restore_vault_backup"'),
        brainWorkerSrc.indexOf('case "export_open_vault"'),
      );
      const cloudRestoreBlock = brainWorkerSrc.slice(
        brainWorkerSrc.indexOf('case "restore_cloud_backup"'),
        brainWorkerSrc.indexOf('case "download_cloud_backup"'),
      );
      expect(localRestoreBlock).not.toContain("takeover: true");
      expect(cloudRestoreBlock).not.toContain("takeover: true");
    } finally {
      controller.dispose();
      await host.stop();
    }
  });

  it("MNE-861: gates macOS Contacts sync to macOS + single_user + desktop and reports unavailable OCR on Linux without cloud upload", async () => {
    expect(
      shouldEnableMacOsContactsSync({
        platform: "macos",
        runtimeMode: "single_user",
        hostKind: "desktop",
      }),
    ).toBe(true);
    expect(
      shouldEnableMacOsContactsSync({
        platform: "macos",
        runtimeMode: "family",
        hostKind: "desktop",
      }),
    ).toBe(false);
    expect(
      shouldEnableMacOsContactsSync({
        platform: "macos",
        runtimeMode: "single_user",
        hostKind: "headless",
      }),
    ).toBe(false);
    expect(
      shouldEnableMacOsContactsSync({
        platform: "linux",
        runtimeMode: "single_user",
        hostKind: "desktop",
      }),
    ).toBe(false);
    expect(
      shouldEnableMacOsContactsSync({
        platform: "windows",
        runtimeMode: "single_user",
        hostKind: "desktop",
      }),
    ).toBe(false);

    expect(
      await loadDefaultMacOsContactsSyncAdapter({
        platform: "macos",
        runtimeMode: "family",
        hostKind: "desktop",
      }),
    ).toBeUndefined();
    expect(
      await loadDefaultMacOsContactsSyncAdapter({
        platform: "macos",
        runtimeMode: "single_user",
        hostKind: "headless",
      }),
    ).toBeUndefined();

    // Linux OCR unavailable reporting: retains attachment strictly locally without cloud OCR fallback
    const { host, controller } = createInProcessBrainHarness({
      platformKind: "linux",
      runtimeMode: "family",
      hostKind: "headless",
    });
    try {
      await host.waitUntilReady();
      const stats = await host.init({
        deviceId: "linux-ocr-1",
        platformKind: "linux",
        runtimeMode: "family",
        hostKind: "headless",
      });
      expect(stats.ocrAvailable).toBe(false);
      expect(stats.ocrUnavailableReason).toContain("Linux");

      const captureRes = await controller.captureWithAttachments({
        requestId: "req-linux-att-1",
        connectorId: "whatsapp",
        sourceAccountId: "wa-1",
        channelId: "whatsapp",
        cursorCheckpoint: "cur-1",
        events: [
          {
            sourceEventId: "evt-linux-att-1",
            kind: "message.created",
            occurredAt: "2026-12-15T10:00:00.000Z",
            mode: "live",
            conversation: { externalId: "conv-lin-1", type: "direct", title: "Linux Chat" },
            direction: "inbound",
            sender: {
              externalId: "+15550000222",
              displayName: "Linux Sender",
              isSelf: false,
              identifiers: [{ type: "phone_e164", value: "+15550000222" }],
            },
            message: {
              transport: "whatsapp",
              contentType: "image",
              text: "Receipt photo",
              attachments: [
                {
                  kind: "image",
                  uploaded: false,
                  mimeType: "image/png",
                  fileName: "receipt.png",
                  sizeBytes: 5,
                },
              ],
            },
          },
        ],
        attachmentPayloads: {
          "evt-linux-att-1:0": {
            attachmentId: "att_linux_1",
            mimeType: "image/png",
            fileName: "receipt.png",
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]),
          },
        },
        runOcr: true,
      });

      expect(captureRes.response.ok).toBe(true);
      const retention = controller.getAttachmentRetention("att_linux_1");
      expect(retention).toMatchObject({
        attachmentId: "att_linux_1",
        localOnly: true,
        shouldUploadRawToCloud: false,
        ocrStatus: "unavailable",
      });
    } finally {
      controller.dispose();
      await host.stop();
    }
  });

  it("refuses createNodeChildProcessTransport when worker module does not exist", () => {
    expect(() =>
      createNodeChildProcessTransport(path.join(tmpdir(), "nonexistent-worker-xyz.js")),
    ).toThrow(/not found/i);
  });

  // Keep MainToBrainMessage type referenced cleanly
  it("supports typed protocol messages without Electron", () => {
    const pingMsg: MainToBrainMessage = { type: "ping", requestId: "p1" };
    expect(pingMsg.type).toBe("ping");
  });
});
