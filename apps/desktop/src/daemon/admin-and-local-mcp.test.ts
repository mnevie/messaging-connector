import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAiPermissionsStore } from "../runtime/ai-permissions-store.js";
import { DockerExternalKeyfileProvider } from "../runtime/key-providers.js";
import { SystemResourceMonitor } from "../runtime/system-resource-monitor.js";
import {
  AdminGovernanceManager,
  acquireLocalConsoleCapability,
  authorizeProfileAction,
  type LocalConsoleCapability,
  type PrivateMemberAction,
} from "./admin-governance.js";
import { ApplianceIdentityKeyStore } from "./appliance-tls.js";
import { DaemonLocalMcpManager } from "./daemon-local-mcp.js";
import {
  ProfileRuntimeManager,
  RUNTIME_STATE_MATRIX,
  getRuntimeStateCapabilities,
  type ProfileRuntimeState,
} from "./profile-runtime-manager.js";
import { MAX_FAMILY_PROFILES, ProfileStore } from "./profile-store.js";
import {
  HIGH_RAM_BACKFILL_THRESHOLD_BYTES,
  HouseholdResourceCoordinator,
} from "./resource-coordinator.js";
import {
  DaemonSessionManager,
  UiCloudAuthCoordinator,
  computeOperationDigest,
  createEd25519UiProofVerifier,
  signUiAuthProofToken,
} from "./session-manager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestKeyProvider(dataDir: string): DockerExternalKeyfileProvider {
  const keyDir = createTempDir("mnevie-gov-key-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(keyfilePath, 0o600);
  return new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 3: Box Admin Governance, §4.3 Role Isolation, Console Succession & D11 Immediate Removal (A2, A3, MNE-871)", () => {
  it("enforces §4.3 Role Matrix: Box Admin cannot access any private data of another member", () => {
    const admin = { profileId: "prof_admin", role: "admin" as const, status: "active" as const };
    const member = { profileId: "prof_bob", role: "member" as const, status: "active" as const };

    const privateActions: PrivateMemberAction[] = [
      "read_memories",
      "read_messages",
      "read_contacts",
      "manage_connectors",
      "manage_ai_grants",
      "export_vault",
      "restore_vault",
      "read_private_diagnostics",
      "run_manual_backup",
    ];

    for (const action of privateActions) {
      // Admin denied on Bob's private resources!
      const adminOnBob = authorizeProfileAction({
        actorProfile: admin,
        action,
        targetProfileId: member.profileId,
      });
      expect(adminOnBob.allowed).toBe(false);
      expect(adminOnBob.code).toBe("admin_private_access_forbidden");

      // Admin allowed on own private resources.
      expect(
        authorizeProfileAction({
          actorProfile: admin,
          action,
          targetProfileId: admin.profileId,
        }).allowed,
      ).toBe(true);

      // Member denied on Admin's private resources.
      expect(
        authorizeProfileAction({
          actorProfile: member,
          action,
          targetProfileId: admin.profileId,
        }).allowed,
      ).toBe(false);
    }

    // Admin allowed for host & coarse governance ops; member denied.
    expect(
      authorizeProfileAction({ actorProfile: admin, action: "view_coarse_profile_state" }).allowed,
    ).toBe(true);
    expect(
      authorizeProfileAction({ actorProfile: member, action: "view_coarse_profile_state" }).allowed,
    ).toBe(false);
    expect(
      authorizeProfileAction({
        actorProfile: member,
        action: "remove_profile",
        targetProfileId: admin.profileId,
      }).allowed,
    ).toBe(false);
  });

  it("supports invitations, last-admin protection, two-step role transfer, and local console-only succession", async () => {
    const baseDir = createTempDir("mnevie-gov-roles-");
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const audience = "https://box-gov.mnevie.direct";

    const store = new ProfileStore({ baseDir, defaultMode: "family", now: () => nowMs });
    const keyProvider = createTestKeyProvider(baseDir);
    const runtimeManager = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider,
      workerFactory: async (ctx) => ({
        profileId: ctx.profile.profileId,
        deviceId: ctx.profile.deviceId,
        directories: ctx.directories,
        workerEnvKeys: Object.keys(ctx.workerEnv),
        async stop() {},
      }),
    });
    const sessionManager = new DaemonSessionManager({ baseDir, profileStore: store, now: () => nowMs });
    const cloudAuth = new UiCloudAuthCoordinator({
      authBaseUrl: "https://auth.mnevie.test",
      clientId: "mnevie-desktop",
      installationId: store.loadRegistry().installationId,
      audience,
      verifyProofToken: createEd25519UiProofVerifier(publicKey),
      now: () => nowMs,
    });
    const gov = new AdminGovernanceManager({
      profileStore: store,
      runtimeManager,
      sessionManager,
      cloudAuth,
      now: () => nowMs,
    });

    const admin = await store.createProfile({
      displayName: "Alice",
      role: "admin",
      boundUserId: "user-alice",
    });

    // Create single-use invitation with step-up proof & redeem into slot.
    const inviteProof = signUiAuthProofToken(
      {
        purpose: "ui_step_up",
        canonicalUserId: "user-alice",
        nonce: "n-inv",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        operationDigest: computeOperationDigest("invite_member", { role: "member" }),
      },
      privateKey,
    );
    const inv = await gov.createInvitation({
      actorProfileId: admin.profileId,
      stepUpProofToken: inviteProof,
      role: "member",
    });

    const bob = await gov.redeemInvitation({
      inviteToken: inv.inviteToken,
      displayName: "Bob",
      boundUserId: "user-bob",
    });
    expect(bob.role).toBe("member");

    // Reusing invitation rejected!
    await expect(
      gov.redeemInvitation({
        inviteToken: inv.inviteToken,
        displayName: "Bob Replay",
        boundUserId: "user-bob-2",
      }),
    ).rejects.toMatchObject({ code: "invitation_already_used" });

    // Last-admin protection blocks demoting or removing sole admin.
    const demoteProof = signUiAuthProofToken(
      {
        purpose: "ui_step_up",
        canonicalUserId: "user-alice",
        nonce: "n-demote",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        targetProfileId: admin.profileId,
        operationDigest: computeOperationDigest("demote_admin", { targetProfileId: admin.profileId }),
      },
      privateKey,
    );
    await expect(
      gov.demoteAdmin({
        actorProfileId: admin.profileId,
        targetProfileId: admin.profileId,
        stepUpProofToken: demoteProof,
      }),
    ).rejects.toMatchObject({ code: "last_admin_protected" });

    // Two-step role transfer requires step-up + explicit recipient acceptance.
    const transferProof = signUiAuthProofToken(
      {
        purpose: "ui_step_up",
        canonicalUserId: "user-alice",
        nonce: "n-transfer",
        audience,
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        targetProfileId: bob.profileId,
        operationDigest: computeOperationDigest("transfer_admin", { targetProfileId: bob.profileId }),
      },
      privateKey,
    );
    const transfer = await gov.initiateAdminRoleTransfer({
      actorProfileId: admin.profileId,
      targetMemberProfileId: bob.profileId,
      stepUpProofToken: transferProof,
    });
    const accepted = await gov.acceptAdminRoleTransfer({
      transferId: transfer.transferId,
      recipientProfileId: bob.profileId,
      acceptanceToken: transfer.acceptanceToken,
      demotePreviousAdmin: true,
    });
    expect(accepted.newAdmin.role).toBe("admin");
    expect(accepted.previousAdmin.role).toBe("member");

    // Console-only last-admin succession rejects forged non-console objects!
    await expect(
      gov.consoleRecoverLastAdmin({
        consoleCapability: { baseDir } as unknown as LocalConsoleCapability,
        oldAdminProfileId: bob.profileId,
        replacementProfileId: admin.profileId,
      }),
    ).rejects.toMatchObject({ code: "local_console_only" });

    // Create unbound member & recover via real local console capability -> suspends old admin until cloud binding!
    const carol = await store.createProfile({
      displayName: "Carol",
      role: "member",
      boundUserId: null,
    });
    const bobSession = sessionManager.createSession({
      profileId: bob.profileId,
      boundUserId: bob.boundUserId,
      browserChannelId: "b-bob",
      listenerKind: "lan_direct",
      authSource: "cloud_ui_login",
    });

    const cap = acquireLocalConsoleCapability(baseDir);
    const recovery = await gov.consoleRecoverLastAdmin({
      consoleCapability: cap,
      oldAdminProfileId: bob.profileId,
      replacementProfileId: carol.profileId,
    });
    expect(recovery.suspendedOldAdmin.status).toBe("stopped");
    expect(gov.isAdminSuspendedForSuccession(bob.profileId)).toBe(true);
    // Bob's stale session invalidated immediately!
    expect(() =>
      sessionManager.authenticateSession({ rawToken: bobSession.sessionToken, listenerKind: "lan_direct" }),
    ).toThrowError();

    // Completing cloud binding promotes Carol and demotes Bob.
    const finished = await gov.completeConsoleSuccessionCloudBinding({
      oldAdminProfileId: bob.profileId,
      replacementProfileId: carol.profileId,
      boundUserId: "user-carol",
    });
    expect(finished.newAdmin.role).toBe("admin");
    expect(finished.formerAdmin.role).toBe("member");
    expect(gov.isAdminSuspendedForSuccession(bob.profileId)).toBe(false);
  });

  it("D11: executes immediate profile removal with final backup, immediate erasure & slot release, offline removal-notice retry, and startup crash recovery", async () => {
    const baseDir = createTempDir("mnevie-d11-");
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const audience = "https://box-d11.mnevie.direct";

    const store = new ProfileStore({ baseDir, defaultMode: "family", now: () => nowMs });
    await store.updateLanConfig({ enabled: true, applianceId: "box-d11", directHostname: "box-d11.mnevie.direct" });
    const keyProvider = createTestKeyProvider(baseDir);
    const keyStore = new ApplianceIdentityKeyStore({
      baseDir,
      installationId: store.loadRegistry().installationId,
      keyProvider,
    });

    const lifecycleLog: string[] = [];
    const runtimeManager = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider,
      workerFactory: async (ctx) => ({
        profileId: ctx.profile.profileId,
        deviceId: ctx.profile.deviceId,
        directories: ctx.directories,
        workerEnvKeys: Object.keys(ctx.workerEnv),
        async setPauseMode(mode) {
          lifecycleLog.push(`pause:${ctx.profile.profileId}:${mode}`);
        },
        async stopConnectors() {
          lifecycleLog.push(`stopConnectors:${ctx.profile.profileId}`);
        },
        async releaseWriterLease() {
          lifecycleLog.push(`releaseLease:${ctx.profile.profileId}`);
        },
        async checkpointVault() {
          lifecycleLog.push(`checkpoint:${ctx.profile.profileId}`);
        },
        async runFinalManagedBackup() {
          lifecycleLog.push(`finalBackup:${ctx.profile.profileId}`);
          return "succeeded";
        },
        async stop() {
          lifecycleLog.push(`stopBrain:${ctx.profile.profileId}`);
        },
      }),
    });

    let cloudOnline = false;
    const deliveredNotices: Array<Record<string, unknown>> = [];
    const sessionManager = new DaemonSessionManager({ baseDir, profileStore: store, now: () => nowMs });
    const cloudAuth = new UiCloudAuthCoordinator({
      authBaseUrl: "https://auth.mnevie.test",
      clientId: "mnevie-desktop",
      installationId: store.loadRegistry().installationId,
      audience,
      verifyProofToken: createEd25519UiProofVerifier(publicKey),
      now: () => nowMs,
    });

    const gov = new AdminGovernanceManager({
      profileStore: store,
      runtimeManager,
      sessionManager,
      cloudAuth,
      keyStore,
      dnsClient: {
        async sendRemovalNotice(_id, notice) {
          if (!cloudOnline) {
            throw new Error("offline");
          }
          deliveredNotices.push(notice);
          return { ok: true };
        },
      },
      now: () => nowMs,
    });

    // Fill all 10 family slots!
    const admin = await store.createProfile({
      displayName: "Admin",
      role: "admin",
      boundUserId: "user-1",
    });
    const members = [];
    for (let i = 2; i <= MAX_FAMILY_PROFILES; i += 1) {
      members.push(
        await store.createProfile({
          displayName: `Member ${i}`,
          role: "member",
          boundUserId: `user-${i}`,
        }),
      );
    }
    expect(store.listProfiles()).toHaveLength(10);

    const target = members[0]!;
    await runtimeManager.startProfile(target.profileId);
    const targetDirs = store.getProfileDirectories(target.profileId);
    fs.writeFileSync(path.join(targetDirs.vaultDir, "data.bin"), "private-data");
    fs.writeFileSync(path.join(targetDirs.tempExportsDir, "exp.zip"), "temp-export");
    fs.writeFileSync(path.join(targetDirs.organizerPartitionDir, "org.bin"), "org-data");
    const brainSecrets = runtimeManager.getSecretStoreForWorker(target.profileId, "brain");
    await brainSecrets.setSecret("vault_dek_v1", "f".repeat(64));

    const makeRemoveProof = (profileId: string, displayName: string, nonce: string) =>
      signUiAuthProofToken(
        {
          purpose: "ui_step_up",
          canonicalUserId: "user-1",
          nonce,
          audience,
          issuedAtMs: nowMs,
          expiresAtMs: nowMs + 60_000,
          targetProfileId: profileId,
          operationDigest: computeOperationDigest("remove_profile", {
            targetProfileId: profileId,
            displayName,
          }),
        },
        privateKey,
      );

    // Wrong typed name confirmation rejected!
    await expect(
      gov.removeProfileImmediately({
        actorProfileId: admin.profileId,
        targetProfileId: target.profileId,
        stepUpProofToken: makeRemoveProof(target.profileId, target.displayName, "n-bad-name"),
        typedProfileNameConfirmation: "Wrong Name",
      }),
    ).rejects.toMatchObject({ code: "confirmation_name_mismatch" });

    // Execute D11 removal while offline!
    const result = await gov.removeProfileImmediately({
      actorProfileId: admin.profileId,
      targetProfileId: target.profileId,
      stepUpProofToken: makeRemoveProof(target.profileId, target.displayName, "n-remove-1"),
      typedProfileNameConfirmation: target.displayName,
    });

    expect(result.removed).toBe(true);
    expect(result.finalBackupOutcome).toBe("succeeded");
    expect(result.slotReleasedImmediately).toBe(true);
    expect(result.removalNoticeDelivered).toBe(false);

    // Final backup ran BEFORE stopping Brain!
    expect(lifecycleLog.indexOf(`finalBackup:${target.profileId}`)).toBeLessThan(
      lifecycleLog.indexOf(`stopBrain:${target.profileId}`),
    );
    expect(lifecycleLog).toContain(`checkpoint:${target.profileId}`);
    expect(lifecycleLog).toContain(`releaseLease:${target.profileId}`);

    // Local profile dir, keys, temp exports, organizer partition immediately erased!
    expect(fs.existsSync(targetDirs.profileRoot)).toBe(false);
    expect(store.isProfileDeleted(target.profileId)).toBe(true);

    // 10-profile slot IMMEDIATELY freed (9 active, new 10th member admitted immediately)!
    expect(store.listProfiles()).toHaveLength(9);
    const replacement = await store.createProfile({
      displayName: "New Member 10",
      role: "member",
      boundUserId: "user-replacement",
    });
    expect(store.listProfiles()).toHaveLength(10);

    // Minimal removal notice stored OUTSIDE erased profile with ZERO member credentials, retries when back online!
    expect(gov.listPendingRemovalNotices()).toHaveLength(1);
    const rawNotice = JSON.stringify(gov.listPendingRemovalNotices()[0]);
    expect(rawNotice).not.toContain("user-2");
    expect(rawNotice).not.toContain("private-data");

    cloudOnline = true;
    const flushed = await gov.flushPendingRemovalNotices();
    expect(flushed).toEqual({ attempted: 1, delivered: 1 });
    expect(deliveredNotices).toHaveLength(1);
    expect(gov.listPendingRemovalNotices()).toHaveLength(0);

    // Simulate crash mid-flight during removal of `replacement` -> startup `resumeInterruptedProfileDeletions()` finishes erasure BEFORE autostart!
    await expect(
      gov.removeProfileImmediately({
        actorProfileId: admin.profileId,
        targetProfileId: replacement.profileId,
        stepUpProofToken: makeRemoveProof(replacement.profileId, replacement.displayName, "n-crash"),
        typedProfileNameConfirmation: replacement.displayName,
        onAfterMarkerCommitted: () => {
          throw new Error("Simulated power loss mid-deletion");
        },
      }),
    ).rejects.toThrow(/Simulated power loss/);

    expect(store.getProfile(replacement.profileId)?.status).toBe("deleting");
    const resumed = await gov.resumeInterruptedProfileDeletions();
    expect(resumed).toEqual([replacement.profileId]);
    expect(store.getProfile(replacement.profileId)).toBeNull();
    expect(store.listProfiles()).toHaveLength(9);
    expect(fs.existsSync(store.getProfileDirectories(replacement.profileId).profileRoot)).toBe(false);
  });
});

describe("Phase 3 & 2: Daemon Local MCP (D10, A5) & Runtime State Matrix / Resource Coordinator", () => {
  it("D10: hosts loopback Local MCP in single-user mode, persists suspension across restart, enforces token revocation & writer lease, and shuts down on family mode", async () => {
    const baseDir = createTempDir("mnevie-local-mcp-");
    const aiStore = createAiPermissionsStore({ userDataDir: path.join(baseDir, "ai-perms") });
    await aiStore.grantLocalApp({
      clientId: "claude-desktop",
      appName: "Claude Desktop",
      capabilities: ["read_memories", "contribute_memory"],
    });

    let hasWriterLease = true;
    const createManager = (mode: "single_user" | "family") =>
      new DaemonLocalMcpManager({
        baseDir,
        runtimeMode: mode,
        aiPermissionsStore: aiStore,
        port: 0,
        resolveVaultAccessState: () => ({
          accountStatus: "signed_in",
          leaseStatus: hasWriterLease ? "active_self" : "superseded_other",
          canWrite: hasWriterLease,
          readOnly: !hasWriterLease,
          captureEnabled: true,
        }),
        delegate: {
          async listAuthorizedTools() {
            return ["memory.search"];
          },
          async invokeTool({ toolName }) {
            return {
              content: [{ type: "text", text: `ok:${String(toolName)}` }],
              structuredContent: {
                data: { ok: true, toolName: String(toolName) },
                degraded: { graph: false, embeddings: false },
                truncated: false,
              },
            };
          },
        },
      });

    const mgr1 = createManager("single_user");
    const handle = await mgr1.start();
    expect(handle.host).toBe("127.0.0.1");

    const { token } = await mgr1.issueClientToken("claude-desktop");
    const authOk = await mgr1.authenticateBearerToken(token);
    expect(authOk.ok).toBe(true);
    if (authOk.ok) {
      expect(authOk.indexedHit).toBe(true);
    }

    // Per-call writer lease recheck blocks write tool when lease lost.
    hasWriterLease = false;
    await expect(
      mgr1.authorizeToolCall({
        clientId: "claude-desktop",
        toolName: "memory.capture" as never,
      }),
    ).rejects.toMatchObject({ code: "writer_lease_required" });
    hasWriterLease = true;

    // Owner suspension closes active sessions AND survives daemon restart!
    let closedSession = false;
    mgr1.registerActiveSession({
      sessionId: "mcp-s1",
      clientId: "claude-desktop",
      close: () => {
        closedSession = true;
      },
    });
    await mgr1.suspendLocalMcp("owner_clicked_pause");
    expect(closedSession).toBe(true);
    expect((await mgr1.authenticateBearerToken(token)).ok).toBe(false);
    await mgr1.stop();

    // New daemon instance loads persisted suspended state!
    const mgr2 = createManager("single_user");
    expect(mgr2.getStatus().suspended).toBe(true);
    expect((await mgr2.authenticateBearerToken(token)).ok).toBe(false);

    // Resume, then test immediate individual token revocation.
    await mgr2.resumeLocalMcp();
    expect((await mgr2.authenticateBearerToken(token)).ok).toBe(true);
    await mgr2.revokeClientToken("claude-desktop");
    expect((await mgr2.authenticateBearerToken(token)).ok).toBe(false);

    // Re-grant & start server, then switch to family mode -> immediate shutdown + grant revocation + blocked start!
    await aiStore.grantLocalApp({
      clientId: "cursor-app",
      appName: "Cursor",
      capabilities: ["read_memories"],
    });
    await mgr2.issueClientToken("cursor-app");
    await mgr2.start();
    expect(mgr2.getStatus().running).toBe(true);

    const switched = await mgr2.onRuntimeModeChanged("family", "prof_admin");
    expect(switched.listenerStopped).toBe(true);
    expect(switched.revokedGrants).toBeGreaterThanOrEqual(1);
    expect(mgr2.getStatus().running).toBe(false);
    expect((await aiStore.getLocalApp("cursor-app"))?.revokedAt).not.toBeNull();
    await expect(mgr2.start()).rejects.toMatchObject({
      code: "local_mcp_forbidden_in_family_mode",
    });
  });

  it("enforces key-unwrap isolation, §5.4 Runtime State Matrix, backfill cap, disk fencing, and isolated crash quarantine", async () => {
    const baseDir = createTempDir("mnevie-runtime-mgr-");
    const store = new ProfileStore({ baseDir, defaultMode: "family" });
    const keyProvider = createTestKeyProvider(baseDir);

    const pA = await store.createProfile({ displayName: "Alice", role: "admin", boundUserId: "u-a" });
    const pB = await store.createProfile({ displayName: "Bob", role: "member", boundUserId: "u-b" });

    // Key-unwrap isolation: Brain A cannot unwrap Profile B's secrets; Connector cannot access vault DEK!
    const coordinator = new HouseholdResourceCoordinator({
      monitor: new SystemResourceMonitor({
        probe: () => ({
          onBattery: false,
          cpuLoadRatio: 0.2,
          memoryPressure: "nominal",
          freeDiskBytes: 20 * 1024 * 1024 * 1024,
        }),
      }),
      totalMemoryBytes: HIGH_RAM_BACKFILL_THRESHOLD_BYTES,
      highRamBackfillOptIn: false,
      maxRestartsPerWindow: 2,
      random: () => 0.5,
    });

    const mgr = new ProfileRuntimeManager({
      profileStore: store,
      keyProvider,
      resourceCoordinator: coordinator,
      workerFactory: async (ctx) => ({
        profileId: ctx.profile.profileId,
        deviceId: ctx.profile.deviceId,
        directories: ctx.directories,
        workerEnvKeys: Object.keys(ctx.workerEnv),
        async stop() {},
      }),
    });

    const brainA = mgr.getSecretStoreForWorker(pA.profileId, "brain");
    const brainB = mgr.getSecretStoreForWorker(pB.profileId, "brain");
    const connA = mgr.getSecretStoreForWorker(pA.profileId, "connector");

    await brainA.setSecret("vault_dek_v1", "1".repeat(64));
    await brainB.setSecret("vault_dek_v1", "2".repeat(64));
    expect(await brainA.getSecret("vault_dek_v1")).toBe("1".repeat(64));
    expect(await brainB.getSecret("vault_dek_v1")).toBe("2".repeat(64));

    // Copying Profile B's wrapped envelope into Profile A's secrets dir fails AAD scope check!
    const dirsA = store.getProfileDirectories(pA.profileId);
    const dirsB = store.getProfileDirectories(pB.profileId);
    fs.copyFileSync(
      path.join(dirsB.secretsDir, "vault_dek_v1.wrapped.json"),
      path.join(dirsA.secretsDir, "stolen.wrapped.json"),
    );
    await expect(brainA.getSecret("stolen")).rejects.toThrowError(/scope mismatch/i);

    // Connector can NEVER unwrap vault DEK!
    await expect(connA.getSecret("vault_dek_v1")).rejects.toMatchObject({
      reasonCode: "connector_dek_access_forbidden",
    });

    // Verify all 9 states in §5.4 Runtime State Matrix are defined cleanly.
    const allStates: ProfileRuntimeState[] = [
      "running",
      "ui_locked",
      "paused_processing",
      "paused_all",
      "offline",
      "superseded_other",
      "stopped",
      "recovery_required",
      "deleting",
    ];
    for (const s of allStates) {
      expect(RUNTIME_STATE_MATRIX[s].state).toBe(s);
    }
    expect(getRuntimeStateCapabilities("ui_locked").workersRunning).toBe(true);
    expect(getRuntimeStateCapabilities("ui_locked").uiAccessible).toBe(false);
    expect(getRuntimeStateCapabilities("superseded_other").writesAllowed).toBe(false);

    // Backfill concurrency cap: 1 default, 2 on >= 16 GiB RAM when opted in.
    expect(coordinator.getMaxConcurrentBackfills()).toBe(1);
    expect(coordinator.tryAcquireBackfillSlot(pA.profileId)).toBe(true);
    expect(coordinator.tryAcquireBackfillSlot(pB.profileId)).toBe(false);
    coordinator.setHighRamBackfillOptIn(true);
    expect(coordinator.getMaxConcurrentBackfills()).toBe(2);
    expect(coordinator.tryAcquireBackfillSlot(pB.profileId)).toBe(true);

    // Fair round-robin queue alternates profiles.
    coordinator.enqueueWork(pA.profileId, "live", "a1");
    coordinator.enqueueWork(pA.profileId, "live", "a2");
    coordinator.enqueueWork(pB.profileId, "live", "b1");
    expect(coordinator.dequeueNextWork("live")?.payload).toBe("a1");
    expect(coordinator.dequeueNextWork("live")?.payload).toBe("b1");
    expect(coordinator.dequeueNextWork("live")?.payload).toBe("a2");

    // Start both profiles, crash pB past restart budget -> pB quarantined while pA keeps running!
    await mgr.startProfile(pA.profileId);
    await mgr.startProfile(pB.profileId);
    expect((await mgr.handleWorkerCrash(pB.profileId, "brain")).quarantined).toBe(false);
    expect((await mgr.handleWorkerCrash(pB.profileId, "brain")).quarantined).toBe(false);
    expect((await mgr.handleWorkerCrash(pB.profileId, "brain")).quarantined).toBe(true);
    expect(mgr.getSnapshot(pB.profileId).quarantined).toBe(true);
    expect(mgr.getSnapshot(pB.profileId).state).toBe("recovery_required");
    expect(mgr.getSnapshot(pA.profileId).state).toBe("running");

    // Disk < 1 GiB fences capture WITHOUT advancing cursors!
    const fenced = coordinator.evaluateDiskBudget({
      freeDiskBytes: 512 * 1024 * 1024,
      vaultBytes: 2 * 1024 * 1024 * 1024,
      walBytes: 64 * 1024 * 1024,
      attachmentsBytes: 128 * 1024 * 1024,
    });
    expect(fenced.captureFenced).toBe(true);
    expect(fenced.advanceCursorsAllowed).toBe(false);
    expect(mgr.getSnapshot(pA.profileId).captureFenced).toBe(true);
    expect(mgr.getSnapshot(pA.profileId).advanceCursorsAllowed).toBe(false);

    await mgr.stopAll();
  });
});
