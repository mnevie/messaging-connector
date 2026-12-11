import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = path.join(root, "release");
const productName = "Mnevie Brain";
const args = process.argv.slice(2);
const requireNotarization = args.includes("--require-notarization");
const allowUnnotarizedSpctl = args.includes("--allow-unnotarized-spctl");

function runCmd(cmd, cmdArgs, extraEnv = {}, timeoutMs = 120_000) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    timeout: timeoutMs,
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
  if (res.error) {
    throw new Error(
      `Command ${cmd} ${cmdArgs.join(" ")} failed (${res.error.message})\nstdout:\n${res.stdout ?? ""}\nstderr:\n${res.stderr ?? ""}`,
      { cause: res.error },
    );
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

function macDirSortOrder(name) {
  if (name === "mac-arm64") return 0;
  if (name === "mac-universal") return 1;
  if (name === "mac-x64") return 2;
  if (name === "mac") return 3;
  return 4;
}

assert.ok(fs.existsSync(releaseDir), `Missing release directory: ${releaseDir}`);
const macDirs = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("mac"))
  .sort((a, b) => macDirSortOrder(a.name) - macDirSortOrder(b.name) || a.name.localeCompare(b.name))
  .map((entry) => path.join(releaseDir, entry.name));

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

  const contactsHelperPath = path.join(
    appPath,
    "Contents",
    "Resources",
    "native",
    "mnevie-contacts-helper",
  );
  assert.ok(fs.existsSync(contactsHelperPath), `Missing Contacts helper binary: ${contactsHelperPath}`);

  for (const [targetLabel, targetPath] of [
    [relApp, appPath],
    [`${relApp}/Contents/Resources/native/mnevie-contacts-helper`, contactsHelperPath],
  ]) {
    const entRes = runCmd("codesign", ["-d", "--entitlements", ":-", targetPath]);
    assertOk(entRes, `codesign --entitlements ${targetLabel}`);
    const entText = `${entRes.stdout}\n${entRes.stderr}`;
    assert.ok(
      entText.includes("com.apple.security.personal-information.addressbook"),
      `Missing com.apple.security.personal-information.addressbook entitlement on ${targetLabel}`,
    );
  }
  console.log(`addressbook entitlements verified: ${relApp} + mnevie-contacts-helper`);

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
  assert.deepEqual(
    archs,
    ["arm64"],
    `Expected arm64-only macOS executable for ${relApp}, got: ${archs.join(", ")}`,
  );

  const unpackedNodeModules = path.join(
    appPath,
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
  );
  assert.ok(
    !fs.existsSync(path.join(unpackedNodeModules, "sqlite-vec-darwin-x64")),
    `Unexpected Intel sqlite-vec-darwin-x64 in ${relApp}`,
  );
  assert.ok(
    !fs.existsSync(
      path.join(unpackedNodeModules, "better-sqlite3-multiple-ciphers", "prebuilds", "darwin-x64.node"),
    ),
    `Unexpected Intel darwin-x64.node in ${relApp}`,
  );

  if (archs.includes("arm64") && isArmHost) {
    const smokeRes = runCmd(
      binPath,
      ["--disable-gpu"],
      {
        MNEVIE_ELECTRON_SMOKE: "1",
        MNEVIE_ELECTRON_SMOKE_DEBUG: "1",
        MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN: "1",
      },
      120_000,
    );
    if (smokeRes.stderr.trim()) {
      console.log(`[${relApp} arm64 stderr]\n${smokeRes.stderr.trim()}`);
    }
    assertOk(smokeRes, `smoke arm64 ${relApp}`);
    assertSmokeJson(smokeRes.stdout, `${relApp} (arm64)`, "arm64");
    verifiedArchs.add("arm64");
  }
}

assert.ok(verifiedArchs.has("arm64") || !isArmHost, "Expected arm64 release bundle verification");
console.log(`All macOS release bundles verified (${Array.from(verifiedArchs).join(", ")}).`);
