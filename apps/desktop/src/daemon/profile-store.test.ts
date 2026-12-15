import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInMemorySecretStore } from "@mnevie/connector-kit/platform";
import { afterEach, describe, expect, it } from "vitest";
import { DockerExternalKeyfileProvider } from "../runtime/key-providers.js";
import { AuditLog } from "./audit-log.js";
import {
  LEGACY_MIGRATION_STEPS,
  resumeOrRollbackLegacyMigration,
  runLegacySingleUserMigration,
} from "./legacy-migration.js";
import {
  MAX_FAMILY_PROFILES,
  ProfileStore,
  ProfileStoreError,
  assertPathInsideProfileRoot,
} from "./profile-store.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestKeyProvider(dataDir: string): DockerExternalKeyfileProvider {
  const keyDir = createTempDir("mnevie-keyfile-");
  const keyfilePath = path.join(keyDir, "master.key");
  fs.writeFileSync(keyfilePath, `${crypto.randomBytes(32).toString("hex")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(keyfilePath, 0o600);
  return new DockerExternalKeyfileProvider({ keyfilePath, dataDir });
}

function seedLegacySingleUserRoot(baseDir: string): void {
  fs.mkdirSync(path.join(baseDir, "vault"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(baseDir, "ai-permissions"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(baseDir, "incoming", "whatsapp"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(baseDir, "outgoing", "mnevie"), { recursive: true, mode: 0o700 });

  fs.writeFileSync(
    path.join(baseDir, "vault", "binding.json"),
    JSON.stringify({ boundUserId: "user-legacy-1" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(baseDir, "vault", "snapshot.bin"),
    Buffer.from("encrypted-vault-payload-v1"),
  );
  fs.writeFileSync(
    path.join(baseDir, "connectors.user.json"),
    JSON.stringify({ version: 1, incoming: ["whatsapp"] }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(baseDir, "ai-permissions", "ai-permissions.enc.json"),
    JSON.stringify({ v: 1, ciphertext: "abc" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(baseDir, "incoming", "whatsapp", "checkpoint.json"),
    JSON.stringify({ cursor: "cur-42" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(baseDir, "outgoing", "mnevie", "state.json"),
    JSON.stringify({ ok: true }),
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 2: ProfileStore, capacity reservations, symlink containment & AuditLog (MNE-867)", () => {
  it("A15: racing two concurrent reservations for the 10th family slot admits exactly one and rejects the 11th", async () => {
    const baseDir = createTempDir("mnevie-pstore-");
    let nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const store = new ProfileStore({
      baseDir,
      defaultMode: "family",
      reservationTtlMs: 60_000,
      now: () => nowMs,
    });

    // Seed 9 profiles (1 admin + 8 members).
    for (let i = 1; i <= MAX_FAMILY_PROFILES - 1; i += 1) {
      await store.createProfile({
        displayName: `Member ${i}`,
        role: i === 1 ? "admin" : "member",
        boundUserId: `user-${i}`,
      });
    }
    expect(store.listProfiles()).toHaveLength(9);

    // Race two concurrent redemptions for the 10th slot BEFORE enrollment commits.
    const [r1, r2] = await Promise.allSettled([
      store.reserveProfileSlot({ role: "member", reason: "invite-A" }),
      store.reserveProfileSlot({ role: "member", reason: "invite-B" }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ProfileStoreError);
    expect(((rejected[0] as PromiseRejectedResult).reason as ProfileStoreError).code).toBe(
      "profile_limit_reached",
    );

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<ProfileStore["reserveProfileSlot"]>>>).value;
    const committed10 = await store.commitProfileReservation(winner.reservationId, {
      displayName: "Member 10",
      boundUserId: "user-10",
    });
    expect(store.listProfiles()).toHaveLength(10);

    // 11th attempt is rejected.
    await expect(
      store.reserveProfileSlot({ role: "member" }),
    ).rejects.toMatchObject({ code: "profile_limit_reached" });

    // Immediate slot release once deletion commits!
    await store.markProfileDeleting(committed10.profileId, "admin-1");
    await store.finalizeProfileDeletion(committed10.profileId, "not_configured");
    expect(store.listProfiles()).toHaveLength(9);
    expect(store.isProfileDeleted(committed10.profileId)).toBe(true);

    // Next reservation immediately succeeds into the freed 10th slot.
    const freedSlot = await store.reserveProfileSlot({ role: "member" });
    expect(freedSlot.profileId).toBeTruthy();

    // Abandoned reservation expires after TTL and releases the slot.
    nowMs += 61_000;
    expect(store.getActiveReservationCount()).toBe(0);
    const reacquired = await store.reserveProfileSlot({ role: "member" });
    expect(reacquired.reservationId).not.toBe(freedSlot.reservationId);
  });

  it("enforces single-user 1-profile ceiling, boundUserId uniqueness, and immutable account binding", async () => {
    const baseDir = createTempDir("mnevie-pstore-single-");
    const store = new ProfileStore({ baseDir, defaultMode: "single_user" });

    const p1 = await store.createProfile({
      displayName: "Owner",
      role: "admin",
      boundUserId: "user-owner",
    });
    expect(p1.deviceId).toMatch(/^[0-9a-f-]{36}$/i);

    await expect(
      store.createProfile({ displayName: "Second", role: "member", boundUserId: "user-2" }),
    ).rejects.toMatchObject({ code: "profile_limit_reached" });

    // Switch to family mode and enforce boundUserId uniqueness + immutability.
    await store.setMode("family", p1.profileId);
    await expect(
      store.createProfile({
        displayName: "Duplicate User",
        role: "member",
        boundUserId: "user-owner",
      }),
    ).rejects.toMatchObject({ code: "bound_user_already_exists" });

    expect(() => store.assertCanonicalUserBinding(p1.profileId, "user-other")).toThrowError(
      /bound to a different Mnevie account/i,
    );
    await expect(
      store.updateProfile(p1.profileId, { boundUserId: "user-other" }),
    ).rejects.toMatchObject({ code: "bound_user_immutable" });
  });

  it("rejects path traversal and symlink escapes out of profile root", async () => {
    const baseDir = createTempDir("mnevie-symlink-");
    const outsideDir = createTempDir("mnevie-outside-");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");

    const store = new ProfileStore({ baseDir });
    const dirs = store.ensureProfileDirectories("prof_alpha");

    // Path traversal via ..
    expect(() =>
      assertPathInsideProfileRoot(baseDir, "prof_alpha", path.join(dirs.vaultDir, "..", "..", "profiles.json")),
    ).toThrowError(/escapes allowed/i);

    // Symlink inside profile pointing outside
    const evilLink = path.join(dirs.vaultDir, "escape-link");
    fs.symlinkSync(outsideDir, evilLink);
    expect(() =>
      assertPathInsideProfileRoot(baseDir, "prof_alpha", path.join(evilLink, "secret.txt")),
    ).toThrowError(/Symbolic link forbidden/i);

    // Dangling symlink inside profile
    const danglingLink = path.join(dirs.vaultDir, "dangling");
    fs.symlinkSync(path.join(outsideDir, "missing.txt"), danglingLink);
    expect(() =>
      assertPathInsideProfileRoot(baseDir, "prof_alpha", danglingLink),
    ).toThrowError(/Symbolic link forbidden/i);
  });

  it("writes bounded, 0600, strictly content-free audit log entries", () => {
    const baseDir = createTempDir("mnevie-audit-");
    const audit = new AuditLog({ baseDir, maxEntries: 15 });

    for (let i = 0; i < 20; i += 1) {
      audit.append({
        actorProfileId: "prof_admin",
        targetProfileId: `prof_${i}`,
        action: "profile.created",
        outcome: "success",
        metadata: {
          seq: i,
          password: "super-secret-password",
          bearerToken: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
          email: "alice@example.com",
          privateFilePath: "/Users/alice/private/diary.txt",
          messageBody: "Hello private message",
          summary: "contact bob@example.com",
          safeFlag: true,
        },
      });
    }

    const entries = audit.readEntries();
    expect(entries).toHaveLength(15);
    const last = entries[entries.length - 1]!;
    expect(last.metadata["seq"]).toBe(19);
    expect(last.metadata["safeFlag"]).toBe(true);
    expect(last.metadata["password"]).toBeUndefined();
    expect(last.metadata["bearerToken"]).toBeUndefined();
    expect(last.metadata["email"]).toBeUndefined();
    expect(last.metadata["privateFilePath"]).toBeUndefined();
    expect(last.metadata["messageBody"]).toBeUndefined();
    expect(last.metadata["summary"]).toBe("[redacted]");

    const stat = fs.statSync(audit.filePath);
    expect(stat.mode & 0o777).toBe(0o600);
  });
});

describe("Phase 2: Crash-safe journaled legacy single-user migration (A7, MNE-867)", () => {
  it("migrates legacy single-user root into profiles/<id>/ with secrets rewrapped and LAN OFF", async () => {
    const baseDir = createTempDir("mnevie-migrate-ok-");
    seedLegacySingleUserRoot(baseDir);
    const legacySecrets = createInMemorySecretStore();
    await legacySecrets.setSecret("vault_dek_v1", "a".repeat(64));
    await legacySecrets.setSecret("mnevie_oauth_credentials", JSON.stringify({ refresh: "tok-1" }));

    const keyProvider = createTestKeyProvider(baseDir);

    const res = await runLegacySingleUserMigration({
      baseDir,
      installationId: "inst-migrate-1",
      defaultProfileId: "default",
      legacySecretStore: legacySecrets,
      newKeyProvider: keyProvider,
      probeFreeDisk: () => 5 * 1024 * 1024 * 1024,
    });

    expect(res.status).toBe("migrated");
    expect(res.profileId).toBe("default");
    expect(res.rewrappedSecretKeys).toContain("vault_dek_v1");
    expect(res.verifiedFileCount).toBeGreaterThanOrEqual(6);

    const store = new ProfileStore({ baseDir });
    const reg = store.loadRegistry();
    expect(reg.setupState).toBe("claimed");
    expect(reg.mode).toBe("single_user");
    expect(reg.lanConfig.enabled).toBe(false);
    expect(reg.profiles).toHaveLength(1);
    expect(reg.profiles[0]!.boundUserId).toBe("user-legacy-1");

    // Verify migrated files exist under profiles/default/
    expect(
      fs.readFileSync(path.join(baseDir, "profiles", "default", "vault", "snapshot.bin"), "utf8"),
    ).toBe("encrypted-vault-payload-v1");

    // Re-running is idempotent.
    const second = await runLegacySingleUserMigration({
      baseDir,
      installationId: "inst-migrate-1",
      legacySecretStore: legacySecrets,
      newKeyProvider: keyProvider,
    });
    expect(second.status).toBe("already_migrated");
  });

  it("recovers deterministically after a crash at EVERY migration step (both resume and rollback)", async () => {
    for (const failStep of LEGACY_MIGRATION_STEPS) {
      // 1. Test crash + RESUME to clean completion
      const resumeDir = createTempDir(`mnevie-mig-resume-${failStep}-`);
      seedLegacySingleUserRoot(resumeDir);
      const legacySecrets = createInMemorySecretStore();
      await legacySecrets.setSecret("vault_dek_v1", "b".repeat(64));
      const keyProvider = createTestKeyProvider(resumeDir);

      await expect(
        runLegacySingleUserMigration({
          baseDir: resumeDir,
          installationId: `inst-${failStep}`,
          legacySecretStore: legacySecrets,
          newKeyProvider: keyProvider,
          probeFreeDisk: () => 5 * 1024 * 1024 * 1024,
          onBeforeStep: (step) => {
            if (step === failStep) {
              throw new Error(`Simulated crash before ${step}`);
            }
          },
        }),
      ).rejects.toThrow(`Simulated crash before ${failStep}`);

      // Incomplete migration must NEVER look like a clean install!
      const storeDuringCrash = new ProfileStore({ baseDir: resumeDir });
      expect(storeDuringCrash.hasExistingUnmanagedData()).toBe(true);

      // Resume cleanly without data loss.
      const resumed = await resumeOrRollbackLegacyMigration({
        baseDir: resumeDir,
        installationId: `inst-${failStep}`,
        legacySecretStore: legacySecrets,
        newKeyProvider: keyProvider,
        probeFreeDisk: () => 5 * 1024 * 1024 * 1024,
        strategy: "resume",
      });
      expect(resumed.status).toBe("migrated");
      const reg = storeDuringCrash.loadRegistry();
      expect(reg.mode).toBe("single_user");
      expect(reg.lanConfig.enabled).toBe(false);
      expect(
        fs.readFileSync(path.join(resumeDir, "profiles", "default", "vault", "snapshot.bin"), "utf8"),
      ).toBe("encrypted-vault-payload-v1");

      // 2. Test crash + ROLLBACK preserves legacy files intact
      const rollbackDir = createTempDir(`mnevie-mig-rollback-${failStep}-`);
      seedLegacySingleUserRoot(rollbackDir);
      const rollbackProvider = createTestKeyProvider(rollbackDir);
      await expect(
        runLegacySingleUserMigration({
          baseDir: rollbackDir,
          installationId: `inst-rb-${failStep}`,
          legacySecretStore: legacySecrets,
          newKeyProvider: rollbackProvider,
          probeFreeDisk: () => 5 * 1024 * 1024 * 1024,
          onBeforeStep: (step) => {
            if (step === failStep) {
              throw new Error(`Simulated crash before ${step}`);
            }
          },
        }),
      ).rejects.toThrow();

      const rolled = await resumeOrRollbackLegacyMigration({
        baseDir: rollbackDir,
        installationId: `inst-rb-${failStep}`,
        legacySecretStore: legacySecrets,
        newKeyProvider: rollbackProvider,
        strategy: "rollback",
      });
      expect(rolled.status).toBe("rolled_back");
      expect(
        fs.readFileSync(path.join(rollbackDir, "vault", "snapshot.bin"), "utf8"),
      ).toBe("encrypted-vault-payload-v1");
      expect(fs.existsSync(path.join(rollbackDir, "profiles.json"))).toBe(false);
    }
  });
});
