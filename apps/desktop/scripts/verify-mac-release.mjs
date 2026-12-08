import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = path.join(root, "release");
const productName = "Messaging Connector";
const args = process.argv.slice(2);
const requireNotarization = args.includes("--require-notarization");
const allowUnnotarizedSpctl = args.includes("--allow-unnotarized-spctl");

function runCmd(cmd, cmdArgs, extraEnv = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
  if (res.error) {
    throw res.error;
  }
  return res;
}

function assertOk(res, label) {
  assert.equal(
    res.status,
    0,
    `${label} failed (exit ${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
}

function assertSmokeJson(stdout, label, expectedArch) {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("{"));
  assert.ok(line, `Expected JSON smoke output for ${label}, got:\n${stdout}`);
  const payload = JSON.parse(line);
  assert.equal(payload.ok, true);
  assert.equal(payload.sqliteEncryptionOk, true);
  assert.equal(payload.fts5Ok, true);
  assert.equal(payload.vectorBackendOk, true);
  assert.equal(payload.sqliteVecOk, true);
  assert.equal(payload.blobScanOk, true);
  assert.equal(payload.wasmSimdOk, true);
  if (expectedArch) {
    assert.equal(payload.arch, expectedArch);
  }
  console.log(`Release smoke passed (${label}): ${line}`);
}

assert.ok(fs.existsSync(releaseDir), `Missing release directory: ${releaseDir}`);
const macDirs = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("mac"))
  .map((entry) => path.join(releaseDir, entry.name))
  .sort();

const appBundles = macDirs
  .map((dir) => path.join(dir, `${productName}.app`))
  .filter((appPath) => fs.existsSync(appPath));

assert.ok(
  appBundles.length > 0,
  `No ${productName}.app bundles found under ${releaseDir}/mac*`,
);

const verifiedArchs = new Set();
const isArmHost = process.arch === "arm64";

for (const appPath of appBundles) {
  const relApp = path.relative(root, appPath);
  const binPath = path.join(appPath, "Contents", "MacOS", productName);
  assert.ok(fs.existsSync(binPath), `Missing executable inside bundle: ${binPath}`);

  const codesignRes = runCmd("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  assertOk(codesignRes, `codesign --verify ${relApp}`);
  console.log(`codesign verified: ${relApp}`);

  if (requireNotarization) {
    const staplerRes = runCmd("xcrun", ["stapler", "validate", appPath]);
    assertOk(staplerRes, `xcrun stapler validate ${relApp}`);
    console.log(`stapler validated: ${relApp}`);
  }

  const spctlRes = runCmd("spctl", ["--assess", "--type", "execute", "--verbose=4", appPath]);
  if (requireNotarization || !allowUnnotarizedSpctl) {
    assertOk(spctlRes, `spctl --assess ${relApp}`);
    console.log(`spctl assessed: ${relApp}`);
  } else {
    console.log(
      `spctl assessment (${relApp}, unnotarized local check exit=${spctlRes.status}): ${(spctlRes.stderr || spctlRes.stdout).trim()}`,
    );
  }

  const lipoRes = runCmd("lipo", ["-archs", binPath]);
  assertOk(lipoRes, `lipo -archs ${relApp}`);
  const archs = lipoRes.stdout.trim().split(/\s+/).filter(Boolean);

  if (archs.includes("arm64") && isArmHost) {
    const smokeRes = runCmd(
      binPath,
      ["--disable-gpu"],
      { MNEVIE_ELECTRON_SMOKE: "1", MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1" },
    );
    assertOk(smokeRes, `smoke arm64 ${relApp}`);
    assertSmokeJson(smokeRes.stdout, `${relApp} (arm64)`, "arm64");
    verifiedArchs.add("arm64");
  }

  if (archs.includes("x86_64")) {
    const smokeRes = isArmHost
      ? runCmd(
          "arch",
          ["-x86_64", binPath, "--disable-gpu"],
          { MNEVIE_ELECTRON_SMOKE: "1", MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1" },
        )
      : runCmd(
          binPath,
          ["--disable-gpu"],
          { MNEVIE_ELECTRON_SMOKE: "1", MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1" },
        );
    assertOk(smokeRes, `smoke x64 ${relApp}`);
    assertSmokeJson(smokeRes.stdout, `${relApp} (x64)`, "x64");
    verifiedArchs.add("x64");
  }
}

assert.ok(verifiedArchs.has("arm64") || !isArmHost, "Expected arm64 release bundle verification");
assert.ok(verifiedArchs.has("x64"), "Expected x64 release bundle verification");
console.log(`All macOS release bundles verified (${Array.from(verifiedArchs).join(", ")}).`);
