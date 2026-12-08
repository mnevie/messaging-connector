import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runEncryptedSqliteVectorFts5Probe } from "../src/runtime/sqlite-vector-probe.js";

describe("sqlite-vec + FTS5 + better-sqlite3-multiple-ciphers spike", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("opens a ChaCha20 encrypted DB, runs FTS5 MATCH, loads sqlite-vec vec0, and scans Float32/Int8 BLOBs", () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-vec-spike-test-"));
    tempDirs.push(dir);
    const result = runEncryptedSqliteVectorFts5Probe(path.join(dir, "spike.sqlite"));
    expect(result.sqliteEncryptionOk).toBe(true);
    expect(result.fts5Ok).toBe(true);
    expect(result.vectorBackendOk).toBe(true);
    expect(result.sqliteVecOk).toBe(true);
    expect(result.blobScanOk).toBe(true);
    expect(result.wasmSimdOk).toBe(true);
    expect(typeof result.sqliteVecVersion).toBe("string");
  });
});
