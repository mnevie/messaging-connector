import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAiPermissionsStore } from "../runtime/ai-permissions-store.js";
import {
  EmbeddedDaemonShellController,
  buildLaunchSecretPipeFrame,
  parseLaunchSecretPipeFrame,
  readModeTransitionJournal,
  resumeInterruptedModeTransition,
  transitionDesktopMode,
  type PowerMonitorLike,
} from "../runtime/embedded-daemon-shell.js";
import { DockerExternalKeyfileProvider } from "../runtime/key-providers.js";
import { AdminGovernanceManager } from "./admin-governance.js";
import { AuditLog } from "./audit-log.js";
import { ApplianceClaimManager } from "./claim-manager.js";
import { DaemonLocalMcpManager } from "./daemon-local-mcp.js";
import { DesktopLaunchSecretBroker } from "./local-os-auth.js";
import { ProfileRuntimeManager } from "./profile-runtime-manager.js";
import { ProfileStore } from "./profile-store.js";
import {
  DaemonSessionManager,
  UiCloudAuthCoordinator,
  createEd25519UiProofVerifier,
} from "./session-manager.js";
import { DaemonWebApiServer } from "./web-api-server.js";

const tempDirs: string[] = [];
const activeCleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeKeyProvider(dataDir: string): DockerExternalKeyfileProvider {
  const keyDir = makeTempDir("mnevie-shell-key-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  fs.chmodSync(keyfilePath, 0o600);
  return new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
}

class FakePowerMonitor implements PowerMonitorLike {
  private readonly listeners = new Map<string, Set<() => void>>();

  on(event: "lock-screen" | "suspend", listener: () => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  off(event: "lock-screen" | "suspend", listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: "lock-screen" | "suspend"): void {
    for (const fn of Array.from(this.listeners.get(event) ?? [])) {
      fn();
    }
  }
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) {
      await fn().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function writeRealPipeHelperScript(dir: string, targetOrigin: string, mode: "single_user" | "family"): string {
  const scriptPath = path.join(dir, "mock-embedded-daemon.mjs");
  const port = new URL(targetOrigin).port;
  const code = `
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const fd = Number(process.env.MNEVIE_LAUNCH_SECRET_FD || "3");
const raw = fs.readFileSync(fd, "utf8");
const parsed = JSON.parse(raw.trim());
if (parsed.type !== "launch_secret" || parsed.protocolVersion !== 1 || !parsed.secret) {
  process.stderr.write("invalid pipe frame\\n");
  process.exit(2);
}
const hash = crypto.createHash("sha256").update(parsed.secret).digest("hex");
fs.writeFileSync(path.join(process.cwd(), "pipe-received-sha256.txt"), hash, "utf8");

process.stdout.write(JSON.stringify({
  type: "daemon_ready",
  origin: ${JSON.stringify(targetOrigin)},
  port: ${Number(port)},
  mode: ${JSON.stringify(mode)},
  installationId: "inst-shell-test",
  pid: process.pid
}) + "\\n");

const keepAlive = setInterval(() => {}, 5000);
process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });
`;
  fs.writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

async function createLoopbackServer(mode: "single_user" | "family") {
  const baseDir = makeTempDir("mnevie-shell-srv-");
  const auditLog = new AuditLog({ baseDir });
  const profileStore = new ProfileStore({ baseDir, defaultMode: mode, auditLog });
  const claimManager = new ApplianceClaimManager({ profileStore });
  const lanCode = await claimManager.issueLanSetupCode();
  const claimed = await claimManager.claimInstallation({
    path: "lan_setup_code",
    credential: lanCode.code,
    adminDisplayName: "Owner",
    boundUserId: "user-owner",
    mode,
  });
  const owner = claimed.adminProfile;

  const sessionManager = new DaemonSessionManager({ baseDir, profileStore });
  const launchSecretBroker = new DesktopLaunchSecretBroker({
    sessionManager,
    profileId: owner.profileId,
    boundUserId: owner.boundUserId,
  });

  const keyProvider = makeKeyProvider(baseDir);
  const runtimeManager = new ProfileRuntimeManager({
    profileStore,
    keyProvider,
    hostKind: "desktop",
  });
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const cloudAuth = new UiCloudAuthCoordinator({
    authBaseUrl: "https://auth.example.com",
    clientId: "mnevie-appliance-ui",
    installationId: "inst-shell-test",
    audience: "mnevie-appliance:inst-shell-test",
    verifyProofToken: createEd25519UiProofVerifier(publicKey),
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const adminGovernance = new AdminGovernanceManager({
    profileStore,
    runtimeManager,
    sessionManager,
    cloudAuth,
  });

  const server = new DaemonWebApiServer({
    profileStore,
    runtimeManager,
    sessionManager,
    claimManager,
    adminGovernance,
    cloudAuth,
    launchSecretBroker,
    auditLog,
    listenerKind: "loopback_http",
    bindHost: "127.0.0.1",
    port: 0,
    hostKind: "desktop",
  });

  const started = await server.start();
  activeCleanups.push(() => server.stop());

  return {
    baseDir,
    owner,
    profileStore,
    sessionManager,
    launchSecretBroker,
    server,
    origin: started.origin,
  };
}

describe("EmbeddedDaemonShellController & Mode Transition (ADR 008 Phase 5, MNE-875)", () => {
  it("passes per-boot launch secret exclusively via private pipe fd 3, authenticates single-user loopback, locks on powerMonitor lock/suspend, and drains before update", async () => {
    const srv = await createLoopbackServer("single_user");
    const fixedSecret = `launch_${crypto.randomBytes(24).toString("base64url")}`;
    srv.launchSecretBroker.registerLaunchSecretFromPipe(fixedSecret);

    const helperScript = writeRealPipeHelperScript(srv.baseDir, srv.origin, "single_user");
    const powerMonitor = new FakePowerMonitor();
    const logs: string[] = [];
    let drainHookCalled = false;

    const controller = new EmbeddedDaemonShellController({
      baseDir: srv.baseDir,
      daemonEntryPath: helperScript,
      runtimeMode: "single_user",
      executablePath: process.execPath,
      runAsNode: false,
      launchSecretProvider: () => fixedSecret,
      powerMonitor,
      onDrainBeforeStop: async () => {
        drainHookCalled = true;
        return {
          drained: true,
          captureDrained: true,
          cursorsFlushed: true,
          leasesReleased: true,
          sqliteCheckpointed: true,
        };
      },
      onLog: (_level, msg) => logs.push(msg),
    });
    activeCleanups.push(() => controller.stop());

    const startRes = await controller.start();
    expect(startRes.requiresCloudSignIn).toBe(false);
    expect(startRes.session?.profileId).toBe(srv.owner.profileId);

    // Verify secret NEVER appeared in argv, env keys, URLs, or logs, and WAS received via fd 3!
    const status = controller.getStatus();
    expect(status.lastSpawnInspection?.usedPrivatePipeFd).toBe(3);
    expect(status.lastSpawnInspection?.argv.join(" ")).not.toContain(fixedSecret);
    expect(status.lastSpawnInspection?.envKeys.join(" ")).not.toContain("SECRET_VALUE");
    expect(logs.join("\n")).not.toContain(fixedSecret);
    expect(startRes.ready.origin).not.toContain(fixedSecret);

    const pipeHash = fs.readFileSync(path.join(srv.baseDir, "pipe-received-sha256.txt"), "utf8").trim();
    expect(pipeHash).toBe(crypto.createHash("sha256").update(fixedSecret).digest("hex"));

    // Verify single-use launch secret cannot be replayed
    const replayRes = await fetch(`${srv.origin}/api/v1/auth/desktop-loopback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.origin },
      body: JSON.stringify({ secret: fixedSecret }),
    });
    expect(replayRes.status).toBe(401);

    // Verify authenticated session works before lock
    const activeSession = controller.getActiveSession()!;
    const meBeforeLock = await fetch(`${srv.origin}/api/v1/me/state`, {
      headers: { Cookie: activeSession.cookieHeader },
    });
    expect(meBeforeLock.status).toBe(200);

    // Trigger OS powerMonitor lock-screen -> calls /api/v1/auth/lock & invalidates session!
    powerMonitor.emit("lock-screen");
    await new Promise((r) => setTimeout(r, 120));

    expect(controller.getActiveSession()).toBeNull();
    const meAfterLock = await fetch(`${srv.origin}/api/v1/me/state`, {
      headers: { Cookie: activeSession.cookieHeader },
    });
    expect(meAfterLock.status).toBe(401);

    // Verify graceful drain before electron-updater quitAndInstall
    const drainReport = await controller.prepareForUpdateQuitAndInstall();
    expect(drainHookCalled).toBe(true);
    expect(drainReport.drained).toBe(true);
    expect(drainReport.sqliteCheckpointed).toBe(true);
    expect(controller.getStatus().running).toBe(false);
  });

  it("refuses automatic loopback shell auth in family mode and requires Mnevie Cloud sign-in", async () => {
    const srv = await createLoopbackServer("family");
    const fixedSecret = `launch_${crypto.randomBytes(24).toString("base64url")}`;
    srv.launchSecretBroker.registerLaunchSecretFromPipe(fixedSecret);

    const helperScript = writeRealPipeHelperScript(srv.baseDir, srv.origin, "family");
    const controller = new EmbeddedDaemonShellController({
      baseDir: srv.baseDir,
      daemonEntryPath: helperScript,
      runtimeMode: "family",
      executablePath: process.execPath,
      runAsNode: false,
      launchSecretProvider: () => fixedSecret,
    });
    activeCleanups.push(() => controller.stop());

    const startRes = await controller.start();
    expect(startRes.requiresCloudSignIn).toBe(true);
    expect(startRes.session).toBeNull();

    // Direct call to /api/v1/auth/desktop-loopback is also strictly rejected in family mode
    const res = await fetch(`${srv.origin}/api/v1/auth/desktop-loopback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.origin },
      body: JSON.stringify({ secret: fixedSecret }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe("family_mode_cloud_login_required");
  });

  it("orchestrates single_user -> family mode transition (fencing connectors, closing Google Messages partition, revoking Local MCP) and resumes interrupted transitions on boot", async () => {
    const baseDir = makeTempDir("mnevie-mode-transition-");
    const auditLog = new AuditLog({ baseDir });
    const profileStore = new ProfileStore({ baseDir, defaultMode: "single_user", auditLog });
    const owner = await profileStore.createProfile({
      displayName: "Owner",
      role: "admin",
      boundUserId: "user-owner",
    });

    const aiPermissionsStore = createAiPermissionsStore({
      userDataDir: path.join(baseDir, "ai-permissions"),
    });
    await aiPermissionsStore.grantLocalApp({
      clientId: "claude-desktop",
      appName: "Claude Desktop",
      capabilities: ["read_memories"],
    });
    const localMcpManager = new DaemonLocalMcpManager({
      baseDir,
      runtimeMode: "single_user",
      aiPermissionsStore,
      delegate: {
        listAuthorizedTools: async () => [],
        invokeTool: async () => ({
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            data: {},
            degraded: { graph: false, embeddings: false },
            truncated: false,
          },
        }),
      },
      auditLog,
      port: 0,
    });
    await localMcpManager.issueClientToken("claude-desktop");
    await localMcpManager.start();
    expect(localMcpManager.getStatus().running).toBe(true);

    // Reject unauthenticated or unacknowledged transition
    await expect(
      transitionDesktopMode({
        baseDir,
        profileStore,
        targetMode: "family",
        actorProfileId: owner.profileId,
        ownerAuthenticated: false,
        acknowledgeCapabilityChanges: true,
      }),
    ).rejects.toThrow(/Owner authentication is required/);

    await expect(
      transitionDesktopMode({
        baseDir,
        profileStore,
        targetMode: "family",
        actorProfileId: owner.profileId,
        ownerAuthenticated: true,
        acknowledgeCapabilityChanges: false,
      }),
    ).rejects.toThrow(/Explicit acknowledgement/);

    // Simulate a crash right before `revoke_local_mcp`
    const fenced: string[] = [];
    let gmPartitionClosed = 0;
    await expect(
      transitionDesktopMode({
        baseDir,
        profileStore,
        targetMode: "family",
        actorProfileId: owner.profileId,
        ownerAuthenticated: true,
        acknowledgeCapabilityChanges: true,
        localMcpManager,
        auditLog,
        fenceAndDrainConnectors: (ids) => {
          fenced.push(...ids);
        },
        closeGoogleMessagesPartition: () => {
          gmPartitionClosed += 1;
        },
        onBeforeStep: (step) => {
          if (step === "revoke_local_mcp") {
            throw new Error("simulated_power_loss_mid_transition");
          }
        },
      }),
    ).rejects.toThrow("simulated_power_loss_mid_transition");

    // Durable journal is in_progress after crash
    const midJournal = readModeTransitionJournal(baseDir);
    expect(midJournal?.status).toBe("in_progress");
    expect(midJournal?.completedSteps).toContain("fence_connectors");
    expect(midJournal?.completedSteps).toContain("close_google_messages_partition");
    expect(midJournal?.completedSteps).not.toContain("commit_mode");
    expect(fenced).toEqual(["apple-messages", "native-contacts", "google-messages", "local-mcp"]);
    expect(gmPartitionClosed).toBe(1);

    // On reboot, resumeInterruptedModeTransition finishes remaining steps idempotently!
    const resumed = await resumeInterruptedModeTransition({
      baseDir,
      profileStore,
      localMcpManager,
      auditLog,
      fenceAndDrainConnectors: () => {
        throw new Error("Should not re-run already completed fence_connectors step");
      },
      closeGoogleMessagesPartition: () => {
        throw new Error("Should not re-run already completed close_google_messages_partition step");
      },
    });
    expect(resumed?.resumed).toBe(true);
    expect(resumed?.mode).toBe("family");
    expect(resumed?.journal.status).toBe("completed");
    expect(resumed?.journal.localMcpRevokedGrants).toBeGreaterThanOrEqual(1);
    expect(profileStore.loadRegistry().mode).toBe("family");
    expect(localMcpManager.getStatus().running).toBe(false);

    // Verify pipe frame round-trip helper
    const frame = buildLaunchSecretPipeFrame("secret_0123456789abcdef");
    expect(parseLaunchSecretPipeFrame(frame).secret).toBe("secret_0123456789abcdef");
  });
});
