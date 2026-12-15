import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VAULT_CAPTURE_IPC_CHANNEL } from "@mnevie/brain-ports/ipc";
import type { NormalizedIncomingEvent } from "@mnevie/connector-core";
import { afterEach, describe, expect, it } from "vitest";
import { BrainWorkerHost, createNodeBrainWorkerTransport } from "./brain-worker-host.js";
import {
  createNodeConnectorWorkerTransport,
  startSplitDesktopRuntime,
} from "./connector-worker-host.js";
import {
  DockerExternalKeyfileProvider,
  createKeyProviderSecretStore,
} from "./key-providers.js";
import { TrustedTimeError, TrustedTimeGate } from "./trusted-time-gate.js";

const RUNTIME_DIST_DIR = fileURLToPath(new URL("../../dist/runtime/", import.meta.url));

function makeTestEvent(sourceEventId: string, text: string): NormalizedIncomingEvent {
  const nowIso = "2026-12-15T09:00:00.000Z";
  return {
    sourceId: "whatsapp",
    receivedAtIso: nowIso,
    event: {
      sourceEventId,
      kind: "message.created",
      occurredAt: nowIso,
      mode: "live",
      conversation: { externalId: "phase0-conv-1", type: "direct", title: "Phase 0 Contact" },
      direction: "inbound",
      sender: {
        externalId: "+15550000855",
        displayName: "Phase 0 Contact",
        isSelf: false,
        identifiers: [{ type: "phone_e164", value: "+15550000855" }],
      },
      message: {
        transport: "whatsapp",
        contentType: "text",
        text,
      },
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("ADR 008 Phase 0 Feasibility Verification (MNE-855, MNE-856, MNE-859)", () => {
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

  it("opens real ChaCha20-encrypted SQLite vault via 0600 external keyfile across cold boot and fails closed on 0644/missing keyfile", async () => {
    const brainScript = path.join(RUNTIME_DIST_DIR, "brain-worker.js");
    const connectorScript = path.join(RUNTIME_DIST_DIR, "connector-worker.js");
    expect(fs.existsSync(brainScript)).toBe(true);
    expect(fs.existsSync(connectorScript)).toBe(true);

    const dataDir = makeTempDir("mnevie-p0-data-");
    const externalSecretDir = makeTempDir("mnevie-p0-keyfile-");
    const keyfilePath = path.join(externalSecretDir, "master.key");
    const vaultDir = path.join(dataDir, "vault");
    const connectorDir = path.join(dataDir, "connector");
    const secretsDir = path.join(dataDir, "secrets");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(connectorDir, { recursive: true, mode: 0o700 });

    const masterKeyHex = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(keyfilePath, `${masterKeyHex}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(keyfilePath, 0o600);

    const makeSecretStore = () => {
      const provider = new DockerExternalKeyfileProvider({
        keyfilePath,
        dataDir,
        existingVaultDataPaths: [path.join(vaultDir, "vault.sqlite")],
      });
      return createKeyProviderSecretStore({
        provider,
        installationId: "install-p0",
        profileId: "profile-p0",
        secretsDir,
        existingVaultDataPaths: [path.join(vaultDir, "vault.sqlite")],
      });
    };

    // 1. Initial boot: provision wrapped DEK, open encrypted SQLite vault, commit evidence over child_process.fork
    const runtime1 = await startSplitDesktopRuntime({
      profileId: "profile-p0",
      useTunnelForVaultCapture: true,
      secretStore: makeSecretStore(),
      brainInit: {
        deviceId: "p0-headless-1",
        vaultDir,
        useSqliteVault: true,
        runtimeMode: "family",
        hostKind: "headless",
        allowTestSecretStoreFallback: false,
      },
      connectorInit: {
        userDataDir: connectorDir,
        runtimeMode: "family",
        hostKind: "headless",
        enableTestDispatch: true,
        pluginConfigOverrides: {
          "apple-messages": { autoStartSync: false, watchChatDb: false },
          whatsapp: { autoStartWorker: false },
          "google-messages": { autoStartWorker: false, autoConnect: false },
        },
      },
      brainTransportFactory: () =>
        createNodeBrainWorkerTransport({
          workerModulePath: brainScript,
          profileId: "profile-p0",
          cwd: vaultDir,
        }),
      connectorTransportFactory: () =>
        createNodeConnectorWorkerTransport({
          workerModulePath: connectorScript,
          profileId: "profile-p0",
          cwd: connectorDir,
        }),
    });

    let initialVaultId = "";
    try {
      await runtime1.connector.dispatchTestEvents("whatsapp", [
        makeTestEvent("p0-coldboot-evt-1", "Encrypted cold-boot evidence payload"),
      ]);
      await waitFor(async () => (await runtime1.brain.getVaultStats()).committedEvidenceCount === 1);
      const stats1 = await runtime1.brain.getVaultStats();
      initialVaultId = stats1.vaultId;
      expect(stats1.hasVaultDek).toBe(true);
    } finally {
      await runtime1.stop();
    }

    // Verify vault.sqlite exists and is encrypted (does NOT start with plaintext "SQLite format 3")
    const vaultFile = path.join(vaultDir, "vault.sqlite");
    expect(fs.existsSync(vaultFile)).toBe(true);
    const header = fs.readFileSync(vaultFile).subarray(0, 16).toString("utf8");
    expect(header.startsWith("SQLite format 3")).toBe(false);
    const wrappedDekBefore = fs.readFileSync(path.join(secretsDir, "vault_dek_v1.wrapped.json"), "utf8");

    // 2. Reject 0644 keyfile after cold boot without modifying wrapped DEK or vault
    fs.chmodSync(keyfilePath, 0o644);
    const hostInsecure = new BrainWorkerHost({
      transport: createNodeBrainWorkerTransport({
        workerModulePath: brainScript,
        profileId: "profile-p0",
        cwd: vaultDir,
      }),
      secretStore: makeSecretStore(),
    });
    try {
      await hostInsecure.waitUntilReady();
      await expect(
        hostInsecure.init({
          deviceId: "p0-headless-1",
          vaultDir,
          useSqliteVault: true,
          allowTestSecretStoreFallback: false,
        }),
      ).rejects.toThrow(/0600|insecure|unavailable/i);
    } finally {
      await hostInsecure.stop();
    }

    // 3. Reject missing keyfile over existing encrypted data WITHOUT generating replacement key
    fs.rmSync(keyfilePath, { force: true });
    const hostMissing = new BrainWorkerHost({
      transport: createNodeBrainWorkerTransport({
        workerModulePath: brainScript,
        profileId: "profile-p0",
        cwd: vaultDir,
      }),
      secretStore: makeSecretStore(),
    });
    try {
      await hostMissing.waitUntilReady();
      await expect(
        hostMissing.init({
          deviceId: "p0-headless-1",
          vaultDir,
          useSqliteVault: true,
          allowTestSecretStoreFallback: false,
        }),
      ).rejects.toThrow(/missing|unreadable|unavailable/i);
    } finally {
      await hostMissing.stop();
    }

    // Confirm replacement keyfile was NOT generated and wrapped DEK was NOT altered
    expect(fs.existsSync(keyfilePath)).toBe(false);
    expect(fs.readFileSync(path.join(secretsDir, "vault_dek_v1.wrapped.json"), "utf8")).toBe(
      wrappedDekBefore,
    );

    // 4. Restore 0600 external keyfile and verify simulated cold boot reopens ChaCha20 vault cleanly
    fs.writeFileSync(keyfilePath, `${masterKeyHex}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(keyfilePath, 0o600);

    const hostColdBoot = new BrainWorkerHost({
      transport: createNodeBrainWorkerTransport({
        workerModulePath: brainScript,
        profileId: "profile-p0",
        cwd: vaultDir,
      }),
      secretStore: makeSecretStore(),
    });
    try {
      await hostColdBoot.waitUntilReady();
      const reopenedStats = await hostColdBoot.init({
        deviceId: "p0-headless-1",
        vaultDir,
        useSqliteVault: true,
        allowTestSecretStoreFallback: false,
      });
      expect(reopenedStats.initialized).toBe(true);
      expect(reopenedStats.hasVaultDek).toBe(true);
      expect(reopenedStats.vaultId).toBe(initialVaultId);
    } finally {
      await hostColdBoot.stop();
    }
  }, 30_000);

  it("executes real child_process.fork Vault Capture with cursor commit semantics and generation fencing", async () => {
    const brainScript = path.join(RUNTIME_DIST_DIR, "brain-worker.js");
    const connectorScript = path.join(RUNTIME_DIST_DIR, "connector-worker.js");
    const dir = makeTempDir("mnevie-p0-fork-");
    const vaultDir = path.join(dir, "vault");
    const connectorDir = path.join(dir, "connector");

    const runtime = await startSplitDesktopRuntime({
      profileId: "profile-fork-p0",
      useTunnelForVaultCapture: true,
      brainInit: { deviceId: "p0-fork-1", vaultDir },
      connectorInit: {
        userDataDir: connectorDir,
        enableTestDispatch: true,
        pluginConfigOverrides: {
          "apple-messages": { autoStartSync: false, watchChatDb: false },
          whatsapp: { autoStartWorker: false },
          "google-messages": { autoStartWorker: false, autoConnect: false },
        },
      },
      brainTransportFactory: () =>
        createNodeBrainWorkerTransport({
          workerModulePath: brainScript,
          profileId: "profile-fork-p0",
          cwd: vaultDir,
        }),
      connectorTransportFactory: () =>
        createNodeConnectorWorkerTransport({
          workerModulePath: connectorScript,
          profileId: "profile-fork-p0",
          cwd: connectorDir,
        }),
    });

    try {
      expect(runtime.captureRelay).not.toBeNull();
      const gens1 = runtime.captureRelay!.getActiveGenerations();
      expect(gens1.brainGeneration).toBeGreaterThan(0);
      expect(gens1.connectorGeneration).toBeGreaterThan(0);

      // Commit 1st event across real Node child processes
      await runtime.connector.dispatchTestEvents("whatsapp", [
        makeTestEvent("p0-fork-evt-1", "First forked capture event"),
      ]);
      await waitFor(async () => (await runtime.brain.getVaultStats()).committedEvidenceCount === 1);

      const relayStatsAfterFirst = runtime.captureRelay!.getStats();
      expect(relayStatsAfterFirst.totalForwarded).toBeGreaterThanOrEqual(1);
      expect(relayStatsAfterFirst.totalCompleted).toBeGreaterThanOrEqual(1);
      expect(relayStatsAfterFirst.outstandingRequests).toBe(0);

      // Stale reply from old Brain generation is strictly dropped by generation fencing
      const staleAccepted = runtime.captureRelay!.forwardResponseFromBrain(
        {
          channel: VAULT_CAPTURE_IPC_CHANNEL,
          type: "vault_capture_response",
          requestId: "stale-req-1",
        },
        gens1.brainGeneration - 1,
      );
      expect(staleAccepted).toBe(false);
      expect(runtime.captureRelay!.getStats().droppedStaleRepliesCount).toBe(1);

      // Kill Brain process -> Connector preserves cursor while Brain is down, then drains on respawn
      const brainPid1 = runtime.brain.pid!;
      const brainExit = new Promise<number>((resolve) => {
        runtime.brain.onExit((code) => resolve(code));
      });
      process.kill(brainPid1, "SIGKILL");
      await brainExit;

      await runtime.connector.dispatchTestEvents("whatsapp", [
        makeTestEvent("p0-fork-evt-2", "Queued while Brain down"),
      ]);
      await waitFor(async () => {
        const ui = await runtime.connector.getUiState();
        const lb = ui.outgoing.find((s) => s.manifest.id === "local-brain");
        return (lb?.snapshot?.queuedEvents ?? 0) === 1;
      });

      await runtime.respawnBrain();
      const gens2 = runtime.captureRelay!.getActiveGenerations();
      expect(gens2.brainGeneration).toBeGreaterThan(gens1.brainGeneration);

      const drain = await runtime.connector.invokeAction("outgoing", "local-brain", "drain_now");
      expect(drain.ok).toBe(true);
      await waitFor(async () => (await runtime.brain.getVaultStats()).committedEvidenceCount === 1);
    } finally {
      await runtime.stop();
    }
  }, 30_000);

  it("blocks TLS, cert changes, and writer leases on stale cold-boot clocks until time recovers while preserving local console recovery", async () => {
    let clockMs = Date.UTC(1970, 0, 1, 0, 0, 30); // Unsynced Raspberry Pi epoch boot
    let ntpSynced = false;
    let ntpRefMs = Date.UTC(2026, 11, 15, 12, 0, 0);

    const gate = new TrustedTimeGate({
      buildFloorMs: Date.UTC(2026, 0, 1, 0, 0, 0),
      maxSkewMs: 60_000,
      now: () => clockMs,
      timeSyncProbe: async () =>
        ntpSynced
          ? { synced: true, referenceTimeMs: ntpRefMs, source: "ntp" }
          : { synced: false, source: "ntp", reason: "NTP not synchronized yet" },
    });

    // 1. 1970 clock rejected for tls/cert_change/writer_lease, but local_console_recovery remains available
    await expect(gate.assertOperationAllowed("tls")).rejects.toBeInstanceOf(TrustedTimeError);
    await expect(gate.assertOperationAllowed("cert_change")).rejects.toBeInstanceOf(
      TrustedTimeError,
    );
    await expect(gate.assertOperationAllowed("writer_lease")).rejects.toBeInstanceOf(
      TrustedTimeError,
    );
    const recovery1 = await gate.canRunOperation("local_console_recovery");
    expect(recovery1.allowed).toBe(true);
    expect(recovery1.status.trusted).toBe(false);

    // 2. Year 2020 clock still before floor -> rejected
    clockMs = Date.UTC(2020, 5, 1, 0, 0, 0);
    expect((await gate.canRunOperation("writer_lease")).allowed).toBe(false);

    // 3. Past floor, but NTP sync still failing -> rejected
    clockMs = Date.UTC(2026, 11, 15, 12, 0, 0);
    expect((await gate.canRunOperation("tls")).allowed).toBe(false);
    expect((await gate.canRunOperation("local_console_recovery")).allowed).toBe(true);

    // 4. NTP reports synced, but local clock skew exceeds 60s -> rejected
    ntpSynced = true;
    ntpRefMs = Date.UTC(2026, 11, 15, 12, 5, 0);
    expect((await gate.canRunOperation("writer_lease")).allowed).toBe(false);

    // 5. Clock recovers within tolerance -> all gated operations allowed
    clockMs = Date.UTC(2026, 11, 15, 12, 5, 2);
    expect((await gate.assertOperationAllowed("tls")).trusted).toBe(true);
    expect((await gate.assertOperationAllowed("cert_change")).trusted).toBe(true);
    expect((await gate.assertOperationAllowed("writer_lease")).trusted).toBe(true);
  });
});
