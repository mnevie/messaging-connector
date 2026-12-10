import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import * as sqliteVec from "sqlite-vec";
import { getPlatformKind } from "@mnevie/connector-kit/platform";
import {
  createWasmSimdVectorIndex,
  normalizeFloat32,
  quantizeFloat32ToInt8Symmetric,
  scanTopKFloat32,
  scanTopKInt8,
} from "./vector-math.js";

export interface SqliteVectorProbeResult {
  sqliteEncryptionOk: boolean;
  fts5Ok: boolean;
  vectorBackendOk: boolean;
  sqliteVecOk: boolean;
  blobScanOk: boolean;
  wasmSimdOk: boolean;
  sqliteVecVersion: string | null;
  arch: string;
}

/**
 * Resolves the platform-specific sqlite-vec native loadable extension path.
 * When running inside an Electron ASAR package (`asarUnpack` for `.dylib`/`.dll`/`.so`),
 * `import.meta.resolve` points inside `app.asar`, which `dlopen()` cannot load directly;
 * rewrite `app.asar` -> `app.asar.unpacked` when the unpacked file exists on disk.
 */
export function resolveSqliteVecLoadablePath(): string {
  const rawPath = sqliteVec.getLoadablePath();
  const asarSegment = `${path.sep}app.asar${path.sep}`;
  const unpackedSegment = `${path.sep}app.asar.unpacked${path.sep}`;
  if (rawPath.includes(asarSegment)) {
    const unpackedPath = rawPath.replace(asarSegment, unpackedSegment);
    if (fs.existsSync(unpackedPath)) {
      return unpackedPath;
    }
  }
  return rawPath;
}

export function runEncryptedSqliteVectorFts5Probe(dbPath: string): SqliteVectorProbeResult {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const dekHex = crypto.randomBytes(32).toString("hex");
  const db = new Database(dbPath);
  try {
    db.pragma("cipher = 'chacha20'");
    db.pragma(`key = "x'${dekHex}'"`);
    const quickCheck = db.pragma("quick_check(1)", { simple: true }) as string;
    assert.equal(quickCheck, "ok", `Unexpected quick_check result: ${String(quickCheck)}`);

    // 1. Verify SQLite encryption & FTS5 lexical search
    const fts5Row = db
      .prepare<[], { fts5: number }>("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS fts5")
      .get();
    assert.equal(fts5Row?.fts5, 1, "SQLite ENABLE_FTS5 must be compiled in");

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        memory_id UNINDEXED,
        body,
        tokenize = 'porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS memory_vectors (
        id INTEGER PRIMARY KEY,
        dim INTEGER NOT NULL,
        scale REAL NOT NULL,
        vec_f32 BLOB NOT NULL,
        vec_i8 BLOB NOT NULL
      );
    `);

    const insertFts = db.prepare<[number, string]>(
      "INSERT INTO memory_fts (memory_id, body) VALUES (?, ?)",
    );
    insertFts.run(1, "Schedule dentist appointment in Palo Alto next Tuesday morning");
    insertFts.run(2, "Buy oat milk and espresso beans from neighborhood market");

    const ftsHits = db
      .prepare<[string], { memory_id: number; body: string }>(
        "SELECT memory_id, body FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm25(memory_fts) LIMIT 5",
      )
      .all("dentist");
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0]?.memory_id, 1);

    // 2. Verify sqlite-vec extension load + vec0 KNN query inside encrypted DB
    // Required on macOS; optional on Windows/Linux (ADR 006 §3.6 uses Wasm SIMD128 + BLOB scan).
    const dim = 8;
    const v1 = normalizeFloat32(new Float32Array([0.9, 0.2, 0.1, 0, 0, 0, 0, 0]));
    const v2 = normalizeFloat32(new Float32Array([0, 0, 0, 0.1, 0.9, 0.2, 0, 0]));
    const q = normalizeFloat32(new Float32Array([0.95, 0.15, 0.05, 0, 0, 0, 0, 0]));

    let sqliteVecOk = false;
    let sqliteVecVersion: string | null = null;
    try {
      const extensionPath = resolveSqliteVecLoadablePath();
      db.loadExtension(extensionPath);
      const vecVersionRow = db
        .prepare<[], { v: string }>("SELECT vec_version() AS v")
        .get();
      sqliteVecVersion = vecVersionRow?.v ?? null;
      assert.ok(sqliteVecVersion && sqliteVecVersion.length > 0, "Expected non-empty vec_version()");

      db.exec(`CREATE VIRTUAL TABLE vec_probe USING vec0(embedding float[${dim}] distance_metric=cosine);`);
      const insertVec0 = db.prepare<[bigint, Float32Array]>(
        "INSERT INTO vec_probe(rowid, embedding) VALUES (?, ?)",
      );
      insertVec0.run(1n, v1);
      insertVec0.run(2n, v2);

      const vec0Hits = db
        .prepare<[Float32Array], { rowid: number; distance: number }>(
          "SELECT rowid, distance FROM vec_probe WHERE embedding MATCH ? AND k = 2",
        )
        .all(q);
      assert.equal(vec0Hits.length, 2);
      assert.equal(vec0Hits[0]?.rowid, 1);
      sqliteVecOk = true;
    } catch (err) {
      if (getPlatformKind() === "macos") {
        throw err;
      }
      sqliteVecOk = false;
      sqliteVecVersion = null;
    }

    // 3. Verify encrypted Float32 & Int8 BLOB persistence + in-process cosine scan
    const q1 = quantizeFloat32ToInt8Symmetric(v1);
    const q2 = quantizeFloat32ToInt8Symmetric(v2);
    const insertBlob = db.prepare<[number, number, number, Buffer, Buffer]>(
      "INSERT INTO memory_vectors (id, dim, scale, vec_f32, vec_i8) VALUES (?, ?, ?, ?, ?)",
    );
    insertBlob.run(
      1,
      dim,
      q1.scale,
      Buffer.from(v1.buffer, v1.byteOffset, v1.byteLength),
      Buffer.from(q1.quantized.buffer, q1.quantized.byteOffset, q1.quantized.byteLength),
    );
    insertBlob.run(
      2,
      dim,
      q2.scale,
      Buffer.from(v2.buffer, v2.byteOffset, v2.byteLength),
      Buffer.from(q2.quantized.buffer, q2.quantized.byteOffset, q2.quantized.byteLength),
    );

    const rows = db
      .prepare<[], { id: number; scale: number; vec_f32: Buffer; vec_i8: Buffer }>(
        "SELECT id, scale, vec_f32, vec_i8 FROM memory_vectors ORDER BY id ASC",
      )
      .all();
    assert.equal(rows.length, 2);

    const f32Matrix = new Float32Array(rows.length * dim);
    const i8Matrix = new Int8Array(rows.length * dim);
    const scales = new Float32Array(rows.length);
    const ids = new Int32Array(rows.length);

    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      ids[idx] = row.id;
      scales[idx] = row.scale;
      f32Matrix.set(
        new Float32Array(
          row.vec_f32.buffer,
          row.vec_f32.byteOffset,
          row.vec_f32.byteLength / Float32Array.BYTES_PER_ELEMENT,
        ),
        idx * dim,
      );
      i8Matrix.set(
        new Int8Array(row.vec_i8.buffer, row.vec_i8.byteOffset, row.vec_i8.byteLength),
        idx * dim,
      );
    }

    const f32Hits = scanTopKFloat32({
      vectors: f32Matrix,
      dim,
      count: rows.length,
      queryUnit: q,
      k: 2,
      ids,
    });
    const i8Hits = scanTopKInt8({
      vectors: i8Matrix,
      scales,
      dim,
      count: rows.length,
      queryUnit: q,
      k: 2,
      ids,
    });

    assert.equal(f32Hits[0]?.id, 1);
    assert.equal(i8Hits[0]?.id, 1);

    // 4. Verify Wasm SIMD128 Int8 scanner works inside Electron hardenedRuntime
    const simdIndex = createWasmSimdVectorIndex({ mode: "int8", dim: 64, capacity: 4 });
    assert.equal(simdIndex.simdEnabled, true, "Expected WebAssembly SIMD128 kernel enabled");
    const simdV1 = normalizeFloat32(new Float32Array(64).fill(0).map((_, i) => (i === 0 ? 1 : 0.01)));
    const simdV2 = normalizeFloat32(new Float32Array(64).fill(0).map((_, i) => (i === 1 ? 1 : 0.01)));
    const qSimd1 = quantizeFloat32ToInt8Symmetric(simdV1);
    const qSimd2 = quantizeFloat32ToInt8Symmetric(simdV2);
    simdIndex.ids[0] = 101;
    simdIndex.ids[1] = 102;
    simdIndex.scales[0] = qSimd1.scale;
    simdIndex.scales[1] = qSimd2.scale;
    simdIndex.getInt8View().set(qSimd1.quantized, 0);
    simdIndex.getInt8View().set(qSimd2.quantized, 64);
    simdIndex.count = 2;
    const simdHits = simdIndex.scanTopKInt8(simdV1, 2);
    assert.equal(simdHits[0]?.id, 101);

    return {
      sqliteEncryptionOk: true,
      fts5Ok: true,
      vectorBackendOk: true,
      sqliteVecOk,
      blobScanOk: true,
      wasmSimdOk: true,
      sqliteVecVersion,
      arch: process.arch,
    };
  } finally {
    db.close();
  }
}
