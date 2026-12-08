import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3-multiple-ciphers";
import * as sqliteVec from "sqlite-vec";
import {
  computeRecallAtK,
  createWasmSimdVectorIndex,
  dotProductFloat32At,
  dotProductInt8At,
  normalizeFloat32,
  quantizeFloat32ToInt8Symmetric,
  scanTopKFloat32,
  scanTopKInt8,
} from "../dist/runtime/vector-math.js";
import { resolveSqliteVecLoadablePath } from "../dist/runtime/sqlite-vector-probe.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEK_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function nextRand(state) {
  let x = state >>> 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

function fillUnitClusteredVector(out, offset, dim, centroid, seed, noiseWeight) {
  let state = seed >>> 0;
  let sumSq = 0;
  for (let d = 0; d < dim; d += 1) {
    state = nextRand(state);
    const noise = (state / 0xffffffff) * 2 - 1;
    const val = centroid[d] + noise * noiseWeight;
    out[offset + d] = val;
    sumSq += val * val;
  }
  const invNorm = 1 / Math.sqrt(sumSq || 1);
  for (let d = 0; d < dim; d += 1) {
    out[offset + d] *= invNorm;
  }
}

function buildClusterCentroids(numClusters, dim) {
  const centroids = [];
  for (let c = 0; c < numClusters; c += 1) {
    let state = (0x9e3779b9 ^ (c + 1) * 2654435761) >>> 0;
    const raw = new Float32Array(dim);
    for (let d = 0; d < dim; d += 1) {
      state = nextRand(state);
      raw[d] = (state / 0xffffffff) * 2 - 1;
    }
    centroids.push(normalizeFloat32(raw));
  }
  return centroids;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(3)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    minMs: Number((sorted[0] ?? 0).toFixed(3)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  };
}

function openEncryptedDb(dbPath, readonly = false) {
  const db = new Database(dbPath, readonly ? { readonly: true } : undefined);
  db.pragma("cipher = 'chacha20'");
  db.pragma(`key = "x'${DEK_HEX}'"`);
  if (!readonly) {
    db.pragma("temp_store = MEMORY");
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
  }
  const qc = db.pragma("quick_check(1)", { simple: true });
  assert.equal(qc, "ok");
  return db;
}

function fileSizeMb(dbPath) {
  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      bytes += fs.statSync(p).size;
    }
  }
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function seedDataset(workDir, count, dim, queryCount) {
  const numClusters = 64;
  const centroids = buildClusterCentroids(numClusters, dim);
  const queries = [];
  for (let q = 0; q < queryCount; q += 1) {
    const qBuf = new Float32Array(dim);
    fillUnitClusteredVector(qBuf, 0, dim, centroids[q % numClusters], 700_000 + q * 97, 0.25);
    queries.push(qBuf);
  }

  const dbBlobF32Path = path.join(workDir, "blob-f32.sqlite");
  const dbBlobI8Path = path.join(workDir, "blob-i8.sqlite");
  const dbVec0F32Path = path.join(workDir, "vec0-f32.sqlite");
  const dbVec0I8Path = path.join(workDir, "vec0-i8.sqlite");

  const dbF32 = openEncryptedDb(dbBlobF32Path);
  const dbI8 = openEncryptedDb(dbBlobI8Path);
  const dbV0F32 = openEncryptedDb(dbVec0F32Path);
  const dbV0I8 = openEncryptedDb(dbVec0I8Path);

  for (const db of [dbF32, dbI8, dbV0F32, dbV0I8]) {
    db.pragma("synchronous = OFF");
  }

  const extPath = resolveSqliteVecLoadablePath();
  dbV0F32.loadExtension(extPath);
  dbV0I8.loadExtension(extPath);

  dbF32.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, vec_f32 BLOB NOT NULL);
    CREATE VIRTUAL TABLE docs_fts USING fts5(doc_id UNINDEXED, content, tokenize = 'porter unicode61');
  `);
  dbI8.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, scale REAL NOT NULL, vec_i8 BLOB NOT NULL);
    CREATE VIRTUAL TABLE docs_fts USING fts5(doc_id UNINDEXED, content, tokenize = 'porter unicode61');
  `);
  dbV0F32.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(embedding float[${dim}] distance_metric=cosine);`);
  dbV0I8.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(embedding int8[${dim}] distance_metric=cosine);`);

  const insF32 = dbF32.prepare("INSERT INTO items (id, vec_f32) VALUES (?, ?)");
  const insFtsF32 = dbF32.prepare("INSERT INTO docs_fts (doc_id, content) VALUES (?, ?)");
  const insI8 = dbI8.prepare("INSERT INTO items (id, scale, vec_i8) VALUES (?, ?, ?)");
  const insFtsI8 = dbI8.prepare("INSERT INTO docs_fts (doc_id, content) VALUES (?, ?)");
  const insV0F32 = dbV0F32.prepare("INSERT INTO vec_items (rowid, embedding) VALUES (?, ?)");
  const insV0I8 = dbV0I8.prepare("INSERT INTO vec_items (rowid, embedding) VALUES (?, vec_int8(?))");

  const f32Row = new Float32Array(dim);
  const exactScores = queries.map(() => []);
  const keywords = [
    "dentist appointment tuesday morning",
    "quarterly budget review finance team",
    "flight itinerary san francisco tokyo",
    "grocery list oat milk espresso",
    "pediatrician vaccine clinic record",
    "mortgage refinance rate lock deadline",
  ];

  const batchSize = 2500;
  for (let start = 0; start < count; start += batchSize) {
    const end = Math.min(count, start + batchSize);
    const txF32 = dbF32.transaction(() => {
      for (let i = start; i < end; i += 1) {
        const id = i + 1;
        const clusterIdx = i % numClusters;
        fillUnitClusteredVector(f32Row, 0, dim, centroids[clusterIdx], 10_000 + i * 31, 0.45);
        for (let q = 0; q < queries.length; q += 1) {
          const score = dotProductFloat32At(f32Row, 0, queries[q], dim);
          const arr = exactScores[q];
          if (arr.length < 10) {
            arr.push({ id, score });
            if (arr.length === 10) {
              arr.sort((a, b) => b.score - a.score);
            }
          } else if (score > arr[9].score) {
            arr[9] = { id, score };
            arr.sort((a, b) => b.score - a.score);
          }
        }
        const f32Buf = Buffer.from(f32Row.buffer, f32Row.byteOffset, f32Row.byteLength);
        insF32.run(id, f32Buf);
        const body = `Memory entry ${id} cluster ${clusterIdx} ${keywords[i % keywords.length]}`;
        insFtsF32.run(id, body);
      }
    });
    txF32();

    const txI8 = dbI8.transaction(() => {
      for (let i = start; i < end; i += 1) {
        const id = i + 1;
        const clusterIdx = i % numClusters;
        fillUnitClusteredVector(f32Row, 0, dim, centroids[clusterIdx], 10_000 + i * 31, 0.45);
        const { quantized, scale } = quantizeFloat32ToInt8Symmetric(f32Row);
        const i8Buf = Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength);
        insI8.run(id, scale, i8Buf);
        const body = `Memory entry ${id} cluster ${clusterIdx} ${keywords[i % keywords.length]}`;
        insFtsI8.run(id, body);
      }
    });
    txI8();

    const txV0F32 = dbV0F32.transaction(() => {
      for (let i = start; i < end; i += 1) {
        const id = BigInt(i + 1);
        fillUnitClusteredVector(f32Row, 0, dim, centroids[i % numClusters], 10_000 + i * 31, 0.45);
        insV0F32.run(id, f32Row);
      }
    });
    txV0F32();

    const txV0I8 = dbV0I8.transaction(() => {
      for (let i = start; i < end; i += 1) {
        const id = BigInt(i + 1);
        fillUnitClusteredVector(f32Row, 0, dim, centroids[i % numClusters], 10_000 + i * 31, 0.45);
        const { quantized } = quantizeFloat32ToInt8Symmetric(f32Row);
        insV0I8.run(id, Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength));
      }
    });
    txV0I8();
  }

  for (const db of [dbF32, dbI8, dbV0F32, dbV0I8]) {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("synchronous = FULL");
    db.close();
  }

  const truth = {
    count,
    dim,
    queries: queries.map((q) => Array.from(q)),
    exactTop10Ids: exactScores.map((hits) => hits.sort((a, b) => b.score - a.score).map((h) => h.id)),
    diskMb: {
      blobF32WithFts5: fileSizeMb(dbBlobF32Path),
      blobI8WithFts5: fileSizeMb(dbBlobI8Path),
      vec0F32: fileSizeMb(dbVec0F32Path),
      vec0I8: fileSizeMb(dbVec0I8Path),
    },
  };
  fs.writeFileSync(path.join(workDir, "meta.json"), JSON.stringify(truth));
  return truth;
}

function runWorker(mode, workDir) {
  const meta = JSON.parse(fs.readFileSync(path.join(workDir, "meta.json"), "utf8"));
  const { count, dim, queries: rawQueries, exactTop10Ids } = meta;
  const queries = rawQueries.map((arr) => new Float32Array(arr));
  let peakRssBytes = process.memoryUsage().rss;
  const sampleRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > peakRssBytes) peakRssBytes = rss;
  };
  const toMb = (b) => Number((b / (1024 * 1024)).toFixed(2));

  if (mode === "blob-f32") {
    const dbPath = path.join(workDir, "blob-f32.sqlite");
    const tOpen0 = performance.now();
    const db = openEncryptedDb(dbPath, true);
    const dbOpenMs = performance.now() - tOpen0;
    sampleRss();

    const tHydrate0 = performance.now();
    const simdIndex = createWasmSimdVectorIndex({ mode: "float32", dim, capacity: count });
    const matrix = simdIndex.getFloat32View();
    const ids = simdIndex.ids;
    let idx = 0;
    for (const row of db.prepare("SELECT id, vec_f32 FROM items ORDER BY id ASC").iterate()) {
      ids[idx] = row.id;
      const buf = row.vec_f32;
      matrix.set(new Float32Array(buf.buffer, buf.byteOffset, dim), idx * dim);
      idx += 1;
    }
    simdIndex.count = idx;
    const hydrateMs = performance.now() - tHydrate0;
    sampleRss();

    // Warmup
    scanTopKFloat32({ vectors: matrix, dim, count, queryUnit: queries[0], k: 10, ids });
    simdIndex.scanTopKFloat32(queries[0], 10);
    const scanTimes = [];
    const simdScanTimes = [];
    const recalls = [];
    for (let q = 0; q < queries.length; q += 1) {
      const t0 = performance.now();
      const hits = scanTopKFloat32({ vectors: matrix, dim, count, queryUnit: queries[q], k: 10, ids });
      scanTimes.push(performance.now() - t0);
      const t1 = performance.now();
      const simdHits = simdIndex.scanTopKFloat32(queries[q], 10);
      simdScanTimes.push(performance.now() - t1);
      assert.deepEqual(simdHits.map((h) => h.id), hits.map((h) => h.id));
      recalls.push(computeRecallAtK(exactTop10Ids[q], hits.map((h) => h.id), 10));
    }
    // Repeat queries to collect 50 samples for steady-state latency
    while (scanTimes.length < 50) {
      const q = scanTimes.length % queries.length;
      const t0 = performance.now();
      scanTopKFloat32({ vectors: matrix, dim, count, queryUnit: queries[q], k: 10, ids });
      scanTimes.push(performance.now() - t0);
      const t1 = performance.now();
      simdIndex.scanTopKFloat32(queries[q], 10);
      simdScanTimes.push(performance.now() - t1);
    }

    // FTS5 lexical query timing
    const ftsStmt = db.prepare("SELECT doc_id FROM docs_fts WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts) LIMIT 10");
    const ftsTimes = [];
    const ftsTerms = ["dentist", "budget", "flight", "espresso", "vaccine", "mortgage"];
    for (let i = 0; i < 20; i += 1) {
      const term = ftsTerms[i % ftsTerms.length];
      const t0 = performance.now();
      const rows = ftsStmt.all(term);
      ftsTimes.push(performance.now() - t0);
      assert.ok(rows.length > 0);
    }

    // Phase 3: query-time streaming SQLite BLOB scan (without keeping resident matrix in query loop)
    const streamTimes = [];
    const streamStmt = db.prepare("SELECT id, vec_f32 FROM items");
    const streamQueries = Math.min(5, queries.length);
    for (let q = 0; q < streamQueries; q += 1) {
      const query = queries[q];
      const t0 = performance.now();
      const top = [];
      for (const row of streamStmt.iterate()) {
        const buf = row.vec_f32;
        const vec = new Float32Array(buf.buffer, buf.byteOffset, dim);
        const score = dotProductFloat32At(vec, 0, query, dim);
        if (top.length < 10) {
          top.push({ id: row.id, score });
          if (top.length === 10) top.sort((a, b) => a.score - b.score);
        } else if (score > top[0].score) {
          top[0] = { id: row.id, score };
          top.sort((a, b) => a.score - b.score);
        }
      }
      streamTimes.push(performance.now() - t0);
    }

    sampleRss();
    db.close();
    return {
      mode,
      phase1: {
        dbOpenMs: Number(dbOpenMs.toFixed(2)),
        hydrateMs: Number(hydrateMs.toFixed(2)),
        coldReadyMs: Number((dbOpenMs + hydrateMs).toFixed(2)),
        peakRssMb: toMb(peakRssBytes),
      },
      phase2: {
        inMemoryScan: summarizeLatencies(scanTimes),
        wasmSimdScan: summarizeLatencies(simdScanTimes),
        fts5Query: summarizeLatencies(ftsTimes),
      },
      phase3: {
        sqliteQueryTimeScan: summarizeLatencies(streamTimes),
        recallAt10Mean: Number((recalls.reduce((a, b) => a + b, 0) / recalls.length).toFixed(4)),
      },
    };
  }

  if (mode === "blob-i8") {
    const dbPath = path.join(workDir, "blob-i8.sqlite");
    const tOpen0 = performance.now();
    const db = openEncryptedDb(dbPath, true);
    const dbOpenMs = performance.now() - tOpen0;
    sampleRss();

    const tHydrate0 = performance.now();
    const simdIndex = createWasmSimdVectorIndex({ mode: "int8", dim, capacity: count });
    const matrix = simdIndex.getInt8View();
    const scales = simdIndex.scales;
    const ids = simdIndex.ids;
    let idx = 0;
    for (const row of db.prepare("SELECT id, scale, vec_i8 FROM items ORDER BY id ASC").iterate()) {
      ids[idx] = row.id;
      scales[idx] = row.scale;
      const buf = row.vec_i8;
      matrix.set(new Int8Array(buf.buffer, buf.byteOffset, dim), idx * dim);
      idx += 1;
    }
    simdIndex.count = idx;
    const hydrateMs = performance.now() - tHydrate0;
    sampleRss();

    scanTopKInt8({ vectors: matrix, scales, dim, count, queryUnit: queries[0], k: 10, ids });
    simdIndex.scanTopKInt8(queries[0], 10);
    const scanTimes = [];
    const simdScanTimes = [];
    const recalls = [];
    for (let q = 0; q < queries.length; q += 1) {
      const t0 = performance.now();
      const hits = scanTopKInt8({ vectors: matrix, scales, dim, count, queryUnit: queries[q], k: 10, ids });
      scanTimes.push(performance.now() - t0);
      const t1 = performance.now();
      const simdHits = simdIndex.scanTopKInt8(queries[q], 10);
      simdScanTimes.push(performance.now() - t1);
      assert.deepEqual(simdHits.map((h) => h.id), hits.map((h) => h.id));
      recalls.push(computeRecallAtK(exactTop10Ids[q], hits.map((h) => h.id), 10));
    }
    while (scanTimes.length < 50) {
      const q = scanTimes.length % queries.length;
      const t0 = performance.now();
      scanTopKInt8({ vectors: matrix, scales, dim, count, queryUnit: queries[q], k: 10, ids });
      scanTimes.push(performance.now() - t0);
      const t1 = performance.now();
      simdIndex.scanTopKInt8(queries[q], 10);
      simdScanTimes.push(performance.now() - t1);
    }

    const streamTimes = [];
    const streamStmt = db.prepare("SELECT id, scale, vec_i8 FROM items");
    const streamQueries = Math.min(5, queries.length);
    for (let q = 0; q < streamQueries; q += 1) {
      const { quantized: qInt8, scale: qScale } = quantizeFloat32ToInt8Symmetric(queries[q]);
      const t0 = performance.now();
      const top = [];
      for (const row of streamStmt.iterate()) {
        const buf = row.vec_i8;
        const vec = new Int8Array(buf.buffer, buf.byteOffset, dim);
        const score = dotProductInt8At(vec, 0, qInt8, dim) * qScale * row.scale;
        if (top.length < 10) {
          top.push({ id: row.id, score });
          if (top.length === 10) top.sort((a, b) => a.score - b.score);
        } else if (score > top[0].score) {
          top[0] = { id: row.id, score };
          top.sort((a, b) => a.score - b.score);
        }
      }
      streamTimes.push(performance.now() - t0);
    }

    sampleRss();
    db.close();
    return {
      mode,
      phase1: {
        dbOpenMs: Number(dbOpenMs.toFixed(2)),
        hydrateMs: Number(hydrateMs.toFixed(2)),
        coldReadyMs: Number((dbOpenMs + hydrateMs).toFixed(2)),
        peakRssMb: toMb(peakRssBytes),
      },
      phase2: {
        inMemoryScan: summarizeLatencies(scanTimes),
        wasmSimdScan: summarizeLatencies(simdScanTimes),
      },
      phase3: {
        sqliteQueryTimeScan: summarizeLatencies(streamTimes),
        recallAt10Mean: Number((recalls.reduce((a, b) => a + b, 0) / recalls.length).toFixed(4)),
      },
    };
  }

  if (mode === "vec0-f32" || mode === "vec0-i8") {
    const isInt8 = mode === "vec0-i8";
    const dbPath = path.join(workDir, isInt8 ? "vec0-i8.sqlite" : "vec0-f32.sqlite");
    const tOpen0 = performance.now();
    const db = openEncryptedDb(dbPath, true);
    const dbOpenMs = performance.now() - tOpen0;

    const tExt0 = performance.now();
    db.loadExtension(resolveSqliteVecLoadablePath());
    const extLoadMs = performance.now() - tExt0;
    sampleRss();

    const stmt = isInt8
      ? db.prepare("SELECT rowid, distance FROM vec_items WHERE embedding MATCH vec_int8(?) AND k = 10")
      : db.prepare("SELECT rowid, distance FROM vec_items WHERE embedding MATCH ? AND k = 10");

    const bindArg = (qVec) => {
      if (!isInt8) return qVec;
      const { quantized } = quantizeFloat32ToInt8Symmetric(qVec);
      return Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength);
    };

    const tCold0 = performance.now();
    const coldHits = stmt.all(bindArg(queries[0]));
    const firstQueryMs = performance.now() - tCold0;
    assert.equal(coldHits.length, 10);
    sampleRss();

    const queryTimes = [];
    const recalls = [];
    for (let q = 0; q < queries.length; q += 1) {
      const arg = bindArg(queries[q]);
      const t0 = performance.now();
      const rows = stmt.all(arg);
      queryTimes.push(performance.now() - t0);
      recalls.push(computeRecallAtK(exactTop10Ids[q], rows.map((r) => r.rowid), 10));
    }
    sampleRss();
    db.close();
    return {
      mode,
      phase1: {
        dbOpenMs: Number(dbOpenMs.toFixed(2)),
        extLoadMs: Number(extLoadMs.toFixed(2)),
        firstQueryMs: Number(firstQueryMs.toFixed(2)),
        coldReadyMs: Number((dbOpenMs + extLoadMs + firstQueryMs).toFixed(2)),
        peakRssMb: toMb(peakRssBytes),
      },
      phase3: {
        vec0Query: summarizeLatencies(queryTimes),
        recallAt10Mean: Number((recalls.reduce((a, b) => a + b, 0) / recalls.length).toFixed(4)),
      },
    };
  }

  throw new Error(`Unknown worker mode: ${mode}`);
}

function spawnWorker(mode, workDir) {
  const res = spawnSync(
    process.execPath,
    ["--expose-gc", SCRIPT_PATH, "--worker", mode, workDir],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (res.status !== 0) {
    throw new Error(`Worker ${mode} failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  const lines = res.stdout.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]);
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--worker") {
    const result = runWorker(args[1], args[2]);
    console.log(JSON.stringify(result));
    return;
  }

  const scalesArg = args.find((a) => a.startsWith("--scales="));
  const dimsArg = args.find((a) => a.startsWith("--dims="));
  const outArg = args.find((a) => a.startsWith("--out="));

  const scales = scalesArg
    ? scalesArg.slice("--scales=".length).split(",").map(Number)
    : [50_000, 100_000, 200_000];
  const dims = dimsArg
    ? dimsArg.slice("--dims=".length).split(",").map(Number)
    : [1536, 768];
  const queryCount = 15;

  const tempRoot = fs.mkdtempSync(path.join(tmpdir(), "mnevie-vec-bench-"));
  const report = {
    generatedAt: new Date().toISOString(),
    arch: process.arch,
    nodeVersion: process.version,
    cipher: "chacha20",
    sqliteVecLoadedCheck: Boolean(sqliteVec.getLoadablePath()),
    runs: [],
  };

  try {
    for (const dim of dims) {
      for (const count of scales) {
        const workDir = path.join(tempRoot, `d${dim}-n${count}`);
        fs.mkdirSync(workDir, { recursive: true });
        console.error(`[bench] Seeding dim=${dim} count=${count}...`);
        const tSeed = performance.now();
        const truth = seedDataset(workDir, count, dim, queryCount);
        console.error(`[bench] Seeded dim=${dim} count=${count} in ${((performance.now() - tSeed) / 1000).toFixed(1)}s`);

        const blobF32 = spawnWorker("blob-f32", workDir);
        const blobI8 = spawnWorker("blob-i8", workDir);
        const vec0F32 = spawnWorker("vec0-f32", workDir);
        const vec0I8 = spawnWorker("vec0-i8", workDir);

        report.runs.push({
          dim,
          count,
          diskMb: truth.diskMb,
          blobF32,
          blobI8,
          vec0F32,
          vec0I8,
        });

        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  const json = JSON.stringify(report, null, 2);
  if (outArg) {
    fs.writeFileSync(outArg.slice("--out=".length), json);
  }
  console.log(json);
}

main();
