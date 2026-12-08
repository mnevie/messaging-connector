import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformKind } from "@mnevie/connector-kit/platform";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const electronPath = require("electron");
const entryPath = path.join(root, "dist", "main.js");
const productName = "MessagingConnectorSmoke";

function runSmokeBinary(executablePath, args, extraEnv = {}) {
  const result = spawnSync(executablePath, args, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
    env: {
      ...process.env,
      MNEVIE_ELECTRON_SMOKE: "1",
      ...extraEnv,
    },
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(
    result.status,
    0,
    `Expected exit 0 from ${executablePath} ${args.join(" ")}, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout.trim();
}

function assertSmokePayload(stdout, label, expectedArch) {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("{"));
  assert.ok(line, `Expected JSON smoke payload for ${label}, got:\n${stdout}`);
  const payload = JSON.parse(line);
  assert.equal(payload.ok, true);
  assert.equal(payload.protocolVersion, "2.0");
  assert.equal(payload.signalStoreOk, true);
  assert.equal(payload.utilityProcessOk, true);
  assert.equal(payload.googleMessagesOk, true);
  assert.equal(payload.uiSandboxOk, true);
  assert.equal(payload.hostServiceOk, true);
  assert.equal(payload.sqliteEncryptionOk, true);
  assert.equal(payload.fts5Ok, true);
  assert.equal(payload.vectorBackendOk, true);
  assert.equal(payload.sqliteVecOk, true);
  assert.equal(payload.blobScanOk, true);
  assert.equal(payload.wasmSimdOk, true);
  assert.ok(typeof payload.sqliteVecVersion === "string" && payload.sqliteVecVersion.length > 0);
  if (expectedArch) {
    assert.equal(payload.arch, expectedArch);
  }
  console.log(`${label}: ${line}`);
  return payload;
}

const versionRes = spawnSync(electronPath, ["--version"], {
  cwd: root,
  encoding: "utf8",
  shell: false,
  timeout: 15_000,
});
assert.equal(versionRes.status, 0, `electron --version failed: ${versionRes.stderr}`);
assert.ok(versionRes.stdout.trim().length > 0, "Expected non-empty electron --version output");
console.log(`Electron binary version: ${versionRes.stdout.trim()}`);

assert.ok(fs.existsSync(entryPath), `Missing built smoke entrypoint: ${entryPath}`);
const devStdout = runSmokeBinary(electronPath, [entryPath, "--disable-gpu"]);
assertSmokePayload(devStdout, "Electron dist smoke passed");

const releaseSmokeDir = path.join(root, "release-smoke");
if (fs.existsSync(releaseSmokeDir)) {
  const candidates = [
    {
      label: "mac-arm64",
      binary: path.join(releaseSmokeDir, "mac-arm64", `${productName}.app`, "Contents", "MacOS", productName),
      expectedArch: "arm64",
      useRosettaIfArmHost: false,
    },
    {
      label: "mac",
      binary: path.join(releaseSmokeDir, "mac", `${productName}.app`, "Contents", "MacOS", productName),
      expectedArch: undefined,
      useRosettaIfArmHost: false,
    },
    {
      label: "mac-x64",
      binary: path.join(releaseSmokeDir, "mac-x64", `${productName}.app`, "Contents", "MacOS", productName),
      expectedArch: "x64",
      useRosettaIfArmHost: true,
    },
    {
      label: "mac-universal",
      binary: path.join(releaseSmokeDir, "mac-universal", `${productName}.app`, "Contents", "MacOS", productName),
      expectedArch: undefined,
      useRosettaIfArmHost: false,
      testUniversalDualArch: true,
    },
    {
      label: "win-unpacked",
      binary: path.join(releaseSmokeDir, "win-unpacked", `${productName}.exe`),
      expectedArch: undefined,
      useRosettaIfArmHost: false,
    },
  ];

  const found = candidates.filter((candidate) => fs.existsSync(candidate.binary));
  assert.ok(
    found.length > 0,
    `release-smoke/ exists but no packaged binary found in: ${candidates.map((c) => c.binary).join(", ")}`,
  );

  const isMacHost = getPlatformKind() === "macos";
  const isArmHost = process.arch === "arm64";

  for (const target of found) {
    const relPath = path.relative(root, target.binary);
    if (isMacHost && target.binary.endsWith(productName)) {
      const lipoRes = spawnSync("lipo", ["-archs", target.binary], {
        encoding: "utf8",
        shell: false,
        timeout: 10_000,
      });
      const archs = lipoRes.status === 0 ? lipoRes.stdout.trim().split(/\s+/) : [];
      const hasArm64 = archs.includes("arm64");
      const hasX64 = archs.includes("x86_64");
      if (hasArm64 && hasX64 && isArmHost) {
        const armOut = runSmokeBinary("arch", ["-arm64", target.binary, "--disable-gpu"], {
          MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1",
        });
        assertSmokePayload(armOut, `Packaged Electron smoke passed (${relPath} arm64 slice)`, "arm64");
        const x64Out = runSmokeBinary("arch", ["-x86_64", target.binary, "--disable-gpu"], {
          MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1",
        });
        assertSmokePayload(x64Out, `Packaged Electron smoke passed (${relPath} x64 slice)`, "x64");
        continue;
      }
      if (hasX64 && !hasArm64 && isArmHost) {
        const stdout = runSmokeBinary("arch", ["-x86_64", target.binary, "--disable-gpu"], {
          MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1",
        });
        assertSmokePayload(stdout, `Packaged Electron smoke passed (${relPath} via Rosetta x86_64)`, "x64");
        continue;
      }
      if (hasArm64) {
        const stdout = runSmokeBinary(target.binary, ["--disable-gpu"], {
          MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1",
        });
        assertSmokePayload(stdout, `Packaged Electron smoke passed (${relPath})`, "arm64");
        continue;
      }
    }
    if (isMacHost && isArmHost && target.useRosettaIfArmHost) {
      const stdout = runSmokeBinary("arch", ["-x86_64", target.binary, "--disable-gpu"]);
      assertSmokePayload(stdout, `Packaged Electron smoke passed (${relPath} via Rosetta x86_64)`, "x64");
    } else if (isMacHost && isArmHost && target.testUniversalDualArch) {
      const armOut = runSmokeBinary("arch", ["-arm64", target.binary, "--disable-gpu"]);
      assertSmokePayload(armOut, `Packaged Electron smoke passed (${relPath} arm64 slice)`, "arm64");
      const x64Out = runSmokeBinary("arch", ["-x86_64", target.binary, "--disable-gpu"]);
      assertSmokePayload(x64Out, `Packaged Electron smoke passed (${relPath} x64 slice)`, "x64");
    } else {
      const stdout = runSmokeBinary(target.binary, ["--disable-gpu"]);
      assertSmokePayload(stdout, `Packaged Electron smoke passed (${relPath})`, target.expectedArch);
    }
  }
}
