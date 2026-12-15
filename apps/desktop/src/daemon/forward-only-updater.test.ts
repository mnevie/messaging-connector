import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ForwardOnlyUpdater,
  isWithinMaintenanceWindow,
  readUpdaterStatusFile,
  signReleaseManifest,
  verifySignedReleaseManifest,
  type DaemonLifecycleAdapter,
  type ReleaseManifest,
  type SignedReleaseManifest,
} from "../updater/forward-only-updater.js";

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function makeSignedRelease(params: {
  version: string;
  keyId: string;
  privateKey: crypto.KeyObject;
  os?: "linux" | "darwin" | "win32";
  arch?: "amd64" | "arm64";
  artifactBytes: Buffer;
  minCompatibleSchemaVersion?: number;
  protocolVersion?: string;
}): SignedReleaseManifest {
  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    version: params.version,
    publishedAtIso: "2026-12-15T00:00:00.000Z",
    channel: "stable",
    minCompatibleSchemaVersion: params.minCompatibleSchemaVersion ?? 1,
    protocolVersion: params.protocolVersion ?? "2.0",
    artifacts: [
      {
        os: params.os ?? "linux",
        arch: params.arch ?? "arm64",
        url: `https://releases.example.com/mnevie-brain-${params.version}.mjs`,
        sha256: sha256Of(params.artifactBytes),
        sizeBytes: params.artifactBytes.byteLength,
        format: "mjs",
      },
    ],
  };
  return signReleaseManifest({
    manifest,
    keyId: params.keyId,
    privateKey: params.privateKey,
  });
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ForwardOnlyUpdater (ADR 008 Phase 5, MNE-876)", () => {
  it("verifies Ed25519 manifest signatures and rejects unsigned, unknown-key, tampered, wrong-platform, incompatible, and downgrade releases", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const { privateKey: rogueKey } = crypto.generateKeyPairSync("ed25519");
    const trustedKeys = new Map<string, crypto.KeyObject>([["release-2026", publicKey]]);
    const payload = Buffer.from("console.log('ok');\n", "utf8");

    const validSigned = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      artifactBytes: payload,
    });
    expect(verifySignedReleaseManifest({ signed: validSigned, trustedPublicKeys: trustedKeys }).valid).toBe(true);

    const makeUpdater = (signed: SignedReleaseManifest, opts?: { downloadCorrupt?: boolean }) => {
      const baseDir = makeTempDir("mnevie-updater-verify-");
      let swapCalled = false;
      const lifecycle: DaemonLifecycleAdapter = {
        async drain() {
          return {
            drained: true,
            captureDrained: true,
            cursorsFlushed: true,
            leasesReleased: true,
            sqliteCheckpointed: true,
          };
        },
        async stop() {},
        async swapRelease({ stagedArtifactPath }) {
          swapCalled = true;
          return { activeArtifactPath: stagedArtifactPath };
        },
        async start() {},
        async healthCheck() {
          return { healthy: true };
        },
      };
      const updater = new ForwardOnlyUpdater({
        baseDir,
        currentDaemonVersion: "0.3.0",
        updaterVersion: "0.3.0",
        currentSchemaVersion: 1,
        targetOs: "linux",
        targetArch: "arm64",
        trustedPublicKeys: trustedKeys,
        fetchSignedManifest: async () => signed,
        downloadArtifact: async (_artifact, destPath) => {
          fs.writeFileSync(
            destPath,
            opts?.downloadCorrupt ? Buffer.from("CORRUPTED_BYTES!!\n", "utf8") : payload,
          );
        },
        lifecycle,
      });
      return { updater, wasSwapCalled: () => swapCalled };
    };

    // 1. Unsigned manifest rejected
    const unsigned = { ...validSigned, signatureB64Url: "" };
    const u1 = makeUpdater(unsigned);
    expect((await u1.updater.checkAndApply()).errorCode).toBe("manifest_unsigned");
    expect(u1.wasSwapCalled()).toBe(false);

    // 2. Unknown keyId rejected
    const rogueSigned = makeSignedRelease({
      version: "0.3.1",
      keyId: "rogue-key",
      privateKey: rogueKey,
      artifactBytes: payload,
    });
    const u2 = makeUpdater(rogueSigned);
    expect((await u2.updater.checkAndApply()).errorCode).toBe("untrusted_release_key");
    expect(u2.wasSwapCalled()).toBe(false);

    // 3. Tampered manifest rejected
    const tampered: SignedReleaseManifest = {
      ...validSigned,
      manifest: { ...validSigned.manifest, version: "0.9.9" },
    };
    const u3 = makeUpdater(tampered);
    expect((await u3.updater.checkAndApply()).errorCode).toBe("manifest_signature_invalid");
    expect(u3.wasSwapCalled()).toBe(false);

    // 4. Wrong platform rejected
    const wrongPlatform = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      os: "darwin",
      arch: "arm64",
      artifactBytes: payload,
    });
    const u4 = makeUpdater(wrongPlatform);
    expect((await u4.updater.checkAndApply()).errorCode).toBe("artifact_platform_mismatch");
    expect(u4.wasSwapCalled()).toBe(false);

    // 5. Incompatible schemaVersion rejected
    const incompatSchema = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      artifactBytes: payload,
      minCompatibleSchemaVersion: 2,
    });
    const u5 = makeUpdater(incompatSchema);
    expect((await u5.updater.checkAndApply()).errorCode).toBe("incompatible_schema_version");
    expect(u5.wasSwapCalled()).toBe(false);

    // 6. Incompatible protocolVersion rejected
    const incompatProto = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      artifactBytes: payload,
      protocolVersion: "3.0",
    });
    const u6 = makeUpdater(incompatProto);
    expect((await u6.updater.checkAndApply()).errorCode).toBe("incompatible_protocol_version");
    expect(u6.wasSwapCalled()).toBe(false);

    // 7. Downgrade strictly forbidden (forward-only!)
    const downgrade = makeSignedRelease({
      version: "0.2.9",
      keyId: "release-2026",
      privateKey,
      artifactBytes: payload,
    });
    const u7 = makeUpdater(downgrade);
    expect((await u7.updater.checkAndApply()).errorCode).toBe("downgrade_forbidden");
    expect(u7.wasSwapCalled()).toBe(false);

    // 8. Tampered artifact digest rejected before swap
    const u8 = makeUpdater(validSigned, { downloadCorrupt: true });
    const digestRes = await u8.updater.checkAndApply();
    expect(["artifact_digest_mismatch", "artifact_size_mismatch"]).toContain(digestRes.errorCode);
    expect(u8.wasSwapCalled()).toBe(false);
  });

  it("enforces UTC maintenance windows (including midnight wrap-around), tracks missed windows, and enforces graceful drain ordering", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const trustedKeys = new Map<string, crypto.KeyObject>([["release-2026", publicKey]]);
    const payload = Buffer.from("console.log('healthy');\n", "utf8");
    const signed = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      artifactBytes: payload,
    });

    // Verify midnight wrap-around logic: 23:00 UTC + 3h covers 23, 00, 01 UTC.
    const wrapWindow = { startHourUtc: 23, durationHours: 3, autoApply: true };
    expect(isWithinMaintenanceWindow(wrapWindow, Date.parse("2026-12-15T23:30:00Z")).allowed).toBe(true);
    expect(isWithinMaintenanceWindow(wrapWindow, Date.parse("2026-12-16T01:45:00Z")).allowed).toBe(true);
    expect(isWithinMaintenanceWindow(wrapWindow, Date.parse("2026-12-16T02:00:00Z")).allowed).toBe(false);

    const baseDir = makeTempDir("mnevie-updater-window-");
    let nowMs = Date.parse("2026-12-15T14:00:00Z"); // outside 02:00+2h UTC window
    const events: string[] = [];

    const updater = new ForwardOnlyUpdater({
      baseDir,
      currentDaemonVersion: "0.3.0",
      updaterVersion: "0.3.0",
      targetOs: "linux",
      targetArch: "arm64",
      trustedPublicKeys: trustedKeys,
      maintenanceWindow: { startHourUtc: 2, durationHours: 2, autoApply: true },
      fetchSignedManifest: async () => signed,
      downloadArtifact: async (_artifact, destPath) => {
        fs.writeFileSync(destPath, payload);
      },
      lifecycle: {
        async drain() {
          events.push("drain");
          return {
            drained: true,
            captureDrained: true,
            cursorsFlushed: true,
            leasesReleased: true,
            sqliteCheckpointed: true,
          };
        },
        async stop() {
          events.push("stop");
        },
        async swapRelease({ stagedArtifactPath }) {
          events.push("swap");
          return { activeArtifactPath: stagedArtifactPath };
        },
        async start() {
          events.push("start");
        },
        async healthCheck() {
          events.push("health");
          return { healthy: true };
        },
      },
      now: () => nowMs,
    });

    // Outside maintenance window -> deferred & counted
    const deferred = await updater.checkAndApply();
    expect(deferred.action).toBe("deferred_window");
    expect(deferred.status.missedWindowsCount).toBe(1);
    expect(deferred.status.availableVersion).toBe("0.3.1");
    expect(events).toEqual([]);

    // Inside maintenance window -> drains, stops, swaps, starts, health-checks in exact order
    nowMs = Date.parse("2026-12-16T03:15:00Z");
    const applied = await updater.checkAndApply();
    expect(applied.action).toBe("applied");
    expect(applied.status.daemonVersion).toBe("0.3.1");
    expect(applied.status.lastAppliedVersion).toBe("0.3.1");
    expect(applied.status.status).toBe("up_to_date");
    expect(events).toEqual(["drain", "stop", "swap", "start", "health"]);

    const persisted = readUpdaterStatusFile(baseDir);
    expect(persisted?.daemonVersion).toBe("0.3.1");
    expect(persisted?.missedWindowsCount).toBe(1);
  });

  it("recovers forward-only from a simulated broken daemon release without rollback (real child processes)", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const trustedKeys = new Map<string, crypto.KeyObject>([["release-2026", publicKey]]);
    const baseDir = makeTempDir("mnevie-updater-recovery-");
    const installDir = path.join(baseDir, "releases");

    // Broken release v0.3.1: exits immediately with non-zero code 42!
    const brokenScript = Buffer.from(
      `process.stderr.write("fatal: simulated regression in v0.3.1\\n"); process.exit(42);\n`,
      "utf8",
    );
    // Fixed release v0.3.2: emits ready JSON line and stays alive cleanly!
    const fixedScript = Buffer.from(
      `process.stdout.write(JSON.stringify({ ready: true, version: "0.3.2" }) + "\\n");
       const t = setInterval(() => {}, 5000);
       process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });\n`,
      "utf8",
    );

    const signedBroken = makeSignedRelease({
      version: "0.3.1",
      keyId: "release-2026",
      privateKey,
      artifactBytes: brokenScript,
    });
    const signedFixed = makeSignedRelease({
      version: "0.3.2",
      keyId: "release-2026",
      privateKey,
      artifactBytes: fixedScript,
    });

    let publishedManifest: SignedReleaseManifest = signedBroken;
    let publishedBytes: Buffer = brokenScript;
    let currentChild: ChildProcess | null = null;
    const swappedVersions: string[] = [];

    const stopCurrentChild = async () => {
      if (!currentChild || currentChild.killed || currentChild.exitCode !== null) {
        currentChild = null;
        return;
      }
      const child = currentChild;
      currentChild = null;
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      });
    };

    const lifecycle: DaemonLifecycleAdapter = {
      async drain() {
        return {
          drained: true,
          captureDrained: true,
          cursorsFlushed: true,
          leasesReleased: true,
          sqliteCheckpointed: true,
        };
      },
      async stop() {
        await stopCurrentChild();
      },
      async swapRelease({ version, stagedArtifactPath }) {
        swappedVersions.push(version);
        const targetDir = path.join(installDir, "active", version);
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        const activeArtifactPath = path.join(targetDir, "daemon.mjs");
        fs.copyFileSync(stagedArtifactPath, activeArtifactPath);
        return { activeArtifactPath };
      },
      async start({ activeArtifactPath }) {
        const child = spawn(process.execPath, [activeArtifactPath], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        spawnedChildren.push(child);
        currentChild = child;
      },
      async healthCheck() {
        const child = currentChild;
        if (!child) return { healthy: false, reason: "no_process" };
        return await new Promise<{ healthy: boolean; reason?: string }>((resolve) => {
          let settled = false;
          const finish = (res: { healthy: boolean; reason?: string }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
          };
          const timer = setTimeout(() => finish({ healthy: false, reason: "startup_timeout" }), 3_000);
          child.stdout?.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes('"ready":true')) {
              finish({ healthy: true });
            }
          });
          child.once("exit", (code) => {
            finish({ healthy: false, reason: `daemon exited with code ${String(code)}` });
          });
        });
      },
    };

    const updater = new ForwardOnlyUpdater({
      baseDir,
      installDir,
      currentDaemonVersion: "0.3.0",
      updaterVersion: "0.3.0",
      targetOs: "linux",
      targetArch: "arm64",
      trustedPublicKeys: trustedKeys,
      fetchSignedManifest: async () => publishedManifest,
      downloadArtifact: async (_artifact, destPath) => {
        fs.writeFileSync(destPath, publishedBytes, { mode: 0o600 });
      },
      lifecycle,
    });

    // Step 1: Broken release v0.3.1 is pulled & starts crashing -> updater stays healthy & records failure report (NO rollback!)
    const brokenRes = await updater.checkAndApply();
    expect(brokenRes.action).toBe("failed_startup");
    expect(brokenRes.status.brokenVersion).toBe("0.3.1");
    expect(brokenRes.status.failedDaemonStartupCount).toBe(1);
    expect(brokenRes.status.lastFailureReport).toContain("daemon_startup_failed (v0.3.1)");
    expect(brokenRes.status.lastFailureReport).toContain("42");

    // Step 2: Re-checking while still on broken v0.3.1 does NOT re-apply v0.3.1 or roll back to v0.3.0
    const retrySame = await updater.checkAndApply();
    expect(retrySame.action).toBe("rejected");
    expect(retrySame.errorCode).toBe("broken_release_not_superseded");
    expect(swappedVersions).toEqual(["0.3.1"]);

    // Step 3: Fixed release v0.3.2 is published -> updater automatically pulls, verifies, swaps, and boots healthy daemon!
    publishedManifest = signedFixed;
    publishedBytes = fixedScript;
    const recovered = await updater.checkAndApply();
    expect(recovered.action).toBe("applied");
    expect(recovered.status.daemonVersion).toBe("0.3.2");
    expect(recovered.status.lastAppliedVersion).toBe("0.3.2");
    expect(recovered.status.brokenVersion).toBeNull();
    expect(recovered.status.lastFailureReport).toBeNull();
    expect(recovered.status.status).toBe("up_to_date");
    expect(swappedVersions).toEqual(["0.3.1", "0.3.2"]);

    // Verify persisted updater-status.json matches Updates & Diagnostics contract
    const statusFile = readUpdaterStatusFile(baseDir);
    expect(statusFile?.daemonVersion).toBe("0.3.2");
    expect(statusFile?.failedDaemonStartupCount).toBe(1);
    expect(statusFile?.brokenVersion).toBeNull();

    await stopCurrentChild();
  });
});
