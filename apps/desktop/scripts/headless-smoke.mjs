import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const daemonEntry = path.join(desktopRoot, "dist", "daemon", "entry.js");
const updaterEntry = path.join(desktopRoot, "dist", "updater", "entry.js");

assert.ok(fs.existsSync(daemonEntry), `Missing built daemon entry: ${daemonEntry}`);
assert.ok(fs.existsSync(updaterEntry), `Missing built updater entry: ${updaterEntry}`);

// 1. Verify compiled daemon & updater directories contain zero Electron references.
for (const subDir of ["daemon", "updater"]) {
  const fullDir = path.join(desktopRoot, "dist", subDir);
  for (const entry of fs.readdirSync(fullDir)) {
    if (!entry.endsWith(".js")) continue;
    const text = fs.readFileSync(path.join(fullDir, entry), "utf8");
    assert.ok(
      !/from\s+["']electron(?:-updater)?["']|require\(["']electron(?:-updater)?["']\)/.test(text),
      `Unexpected Electron reference in dist/${subDir}/${entry}`,
    );
  }
}

// 2. Verify daemon CLI prints version under pure Node.js (no Electron).
const daemonVer = spawnSync(process.execPath, [daemonEntry, "--version"], {
  encoding: "utf8",
  timeout: 15_000,
});
assert.equal(daemonVer.status, 0, `daemon --version failed: ${daemonVer.stderr}`);
assert.match(daemonVer.stdout.trim(), /^mnevie-brain-headless \d+\.\d+\.\d+$/);

// 3. Verify updater CLI prints version and reads status under pure Node.js (no Electron).
const updaterVer = spawnSync(process.execPath, [updaterEntry, "--version"], {
  encoding: "utf8",
  timeout: 15_000,
});
assert.equal(updaterVer.status, 0, `updater --version failed: ${updaterVer.stderr}`);
assert.match(updaterVer.stdout.trim(), /^mnevie-brain-updater \d+\.\d+\.\d+$/);

const tempDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-headless-smoke-"));
try {
  const statusRes = spawnSync(process.execPath, [updaterEntry, "--status", "--data-dir", tempDir], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(statusRes.status, 0, `updater --status failed: ${statusRes.stderr}`);
  const parsedStatus = JSON.parse(statusRes.stdout.trim());
  assert.equal(parsedStatus.status, "uninitialized");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log(
  JSON.stringify({
    ok: true,
    daemonVersion: daemonVer.stdout.trim(),
    updaterVersion: updaterVer.stdout.trim(),
    electronFreeVerified: true,
    nodeVersion: process.version,
    arch: process.arch,
  }),
);
