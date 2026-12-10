import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformKind } from "@mnevie/connector-kit/platform";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = path.join(root, "release");
const productName = "Messaging Connector";
const args = process.argv.slice(2);
const requireSignature =
  args.includes("--require-signature") ||
  Boolean(process.env.WIN_CSC_LINK?.trim() && process.env.WIN_CSC_KEY_PASSWORD?.trim()) ||
  Boolean(process.env.CSC_LINK?.trim() && process.env.CSC_KEY_PASSWORD?.trim());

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

function assertWinSmokeJson(stdout, label) {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("{"));
  assert.ok(line, `Expected JSON smoke output for ${label}, got:\n${stdout}`);
  const payload = JSON.parse(line);
  assert.equal(payload.ok, true);
  assert.equal(payload.platform, "windows");
  assert.equal(typeof payload.safeStorageAvailable, "boolean");
  assert.equal(payload.vaultDekIsolatedOk, true);
  assert.equal(payload.sqliteEncryptionOk, true);
  assert.equal(payload.fts5Ok, true);
  assert.equal(payload.vectorBackendOk, true);
  assert.equal(payload.blobScanOk, true);
  assert.equal(payload.wasmSimdOk, true);
  assert.equal(typeof payload.sqliteVecOk, "boolean");
  console.log(`Windows release smoke passed (${label}): ${line}`);
}

function verifyAuthenticodeSignature(filePath) {
  const relPath = path.relative(root, filePath);
  const psScript = `
    $sig = Get-AuthenticodeSignature -FilePath '${filePath.replace(/'/g, "''")}'
    @{
      Status = [string]$sig.Status
      StatusMessage = [string]$sig.StatusMessage
      Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { $null }
    } | ConvertTo-Json -Compress
  `.trim();
  const res = runCmd(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {},
    30_000,
  );
  assertOk(res, `Get-AuthenticodeSignature ${relPath}`);
  const parsed = JSON.parse(res.stdout.trim());
  if (requireSignature) {
    assert.equal(
      parsed.Status,
      "Valid",
      `Expected Valid Authenticode signature on ${relPath}, got ${parsed.Status}: ${parsed.StatusMessage}`,
    );
    console.log(`Authenticode signature verified (${relPath}): ${parsed.Subject ?? "Valid"}`);
  } else {
    console.log(
      `Authenticode signature status (${relPath}, unsigned build allowed): ${parsed.Status}`,
    );
  }
}

assert.equal(
  getPlatformKind(),
  "windows",
  "verify-win-release.mjs must be executed on Windows.",
);
assert.ok(fs.existsSync(releaseDir), `Missing release directory: ${releaseDir}`);

const unpackedExe = path.join(releaseDir, "win-unpacked", `${productName}.exe`);
assert.ok(fs.existsSync(unpackedExe), `Missing unpacked Windows binary: ${unpackedExe}`);

const nsisInstallers = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".exe"))
  .map((entry) => path.join(releaseDir, entry.name));

assert.ok(
  nsisInstallers.length > 0,
  `No NSIS installer .exe artifacts found under ${releaseDir}`,
);

if (!requireSignature) {
  console.warn(
    "Notice: WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD not configured; verifying unsigned Windows artifacts.",
  );
}

for (const installerPath of nsisInstallers) {
  verifyAuthenticodeSignature(installerPath);
}
verifyAuthenticodeSignature(unpackedExe);

const smokeRes = runCmd(
  unpackedExe,
  ["--disable-gpu"],
  {
    MNEVIE_ELECTRON_SMOKE: "1",
    MNEVIE_ELECTRON_SMOKE_DEBUG: "1",
  },
  180_000,
);
if (smokeRes.stderr.trim()) {
  console.log(`[win-unpacked stderr]\n${smokeRes.stderr.trim()}`);
}
assertOk(smokeRes, `smoke ${path.relative(root, unpackedExe)}`);
assertWinSmokeJson(smokeRes.stdout, path.relative(root, unpackedExe));
console.log("All Windows release artifacts verified.");
