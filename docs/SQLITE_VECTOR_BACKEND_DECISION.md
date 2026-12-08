# SQLite Vector Backend Decision (`MNE-656`)

**Status:** Accepted — Binding for V1 (`@mnevie/brain-storage-sqlite`, `MNE-658`)  
**Date:** 2026-12-08  
**Hardware / Runtime:** Apple Silicon (`arm64`, macOS 25.6.0, Rosetta `x86_64` verified), Node.js `v24.18.0`, Electron `45.6.0`, `better-sqlite3-multiple-ciphers@13.2.0` (`cipher = 'chacha20'`), `sqlite-vec@0.1.9`

---

## 1. Executive Summary & Binding V1 Decision

This document records the empirical results of the MNE-656 spike evaluating vector search backends inside encrypted SQLite (`better-sqlite3-multiple-ciphers` with `chacha20` + `FTS5`) for signed, hardened-runtime macOS (`arm64` + `x64`) and Windows Electron builds.

### Binding Decision for `@mnevie/brain-storage-sqlite` (`MNE-658`)

1. **Primary V1 Vector Backend: Encrypted `Int8` BLOBs in `better-sqlite3-multiple-ciphers` + In-Process WebAssembly SIMD128 Scan (`createWasmSimdVectorIndex`) with Pure-JS Fallback.**
   - Store L2-normalized embeddings as symmetrically quantized `Int8Array` BLOBs (`scale REAL` + `vec_i8 BLOB`, 1 byte/dimension) alongside `FTS5` lexical tables in the ChaCha20-encrypted SQLite database.
   - Hydrate active vector pages into a contiguous `WebAssembly.Memory` buffer on cold open and execute top-K cosine similarity scans via the 4x-unrolled **Wasm SIMD128 (`i32x4.dot_i16x8_s`)** kernel (`apps/desktop/src/runtime/vector-math.ts`), with automatic fallback to pure-JS `scanTopKInt8` / `scanTopKFloat32` if Wasm SIMD128 is unavailable.
   - **Recommended V1 Embedding Dimension:** `768d` (Matryoshka/MRL-truncated `gemini-embedding-001`) or `1536d` up to 100k vectors:
     - **`768d` Int8** meets the **`<15 ms`** latency target at every benchmarked scale on a **single thread**: **2.95 ms p95** (50k), **6.05 ms p95** (100k), and **11.12 ms p95** (200k), using **237.3 MB peak RSS**, **187.6 MB** encrypted DB disk footprint (including `FTS5`), and achieving **0.980–0.987 `recall@10`** vs. exact Float32 brute force.
     - **`1536d` Int8** meets **`<15 ms`** on a single thread up to 100k vectors (**5.44 ms p95** @ 50k, **11.03 ms p95** @ 100k; **21.38 ms p95** @ 200k on 1 thread — reducible below 11 ms via 2-worker sharding or `FTS5`/scope pre-filtering), using **386.3 MB peak RSS**, **422.6 MB** encrypted DB disk footprint, and achieving **0.987–0.993 `recall@10`**.
2. **Why `sqlite-vec` (`vec0`) Is Rejected for V1 Primary Search:**
   - Although `sqlite-vec@0.1.9` (`vec0.dylib`) successfully loaded and executed KNN queries inside ChaCha20-encrypted `better-sqlite3-multiple-ciphers` in both `arm64` and Rosetta `x64` Electron `hardenedRuntime: true` smoke builds, `sqlite-vec` `0.1.x` performs full virtual-table SQLite page scans without an ANN index.
   - Through ChaCha20 page decryption, **`vec0` failed the `<15 ms` latency target by 12x–140x**: **178.8 ms p50** (`int8`) / **522.4 ms p50** (`float32`) at 50k × 1536d, scaling linearly to **716.3 ms p50** (`int8`) / **2,096.2 ms p50** (`float32`) at 200k × 1536d.
   - Additionally, `sqlite-vec` lacks `win32-arm64` prebuilds on npm, requires `asarUnpack` + `app.asar.unpacked` path rewriting for `dlopen()`, and requires `disable-library-validation` entitlement under macOS Hardened Runtime.
3. **Fallback & Cold-Start Invariant:**
   - `@mnevie/brain-storage-sqlite` MUST NOT require `sqlite-vec` (`vec0`) native `.dylib`/`.dll`/`.so` extensions at runtime.
   - If the in-memory Wasm SIMD128 index has not yet hydrated (or in low-memory mode), query-time SQLite streaming (`stmt.iterate()` over encrypted `vec_i8` BLOBs + `dotProductInt8At`) provides an allocation-bounded fallback (**252–1,001 ms** at 50k–200k × 1536d).
   - Lexical search uses SQLite built-in `FTS5` (`ENABLE_FTS5 = 1` verified in `better-sqlite3-multiple-ciphers@13.2.0`), achieving **2.28–9.54 ms p50** across 50k–200k encrypted documents.

---

## 2. Reproducible 3-Phase Benchmark Methodology

Run via:
```bash
pnpm --filter @mnevie/messaging-connector run bench:vector
```
(`apps/desktop/scripts/vector-benchmark.mjs`)

- **Dataset:** Deterministic unit-normalized clustered vectors (64 cluster centroids + Gaussian-like perturbation) so `recall@10` genuinely stresses quantization fidelity rather than degenerate uniform noise.
- **Database Isolation:** Separate ChaCha20-encrypted SQLite files per backend (`blob-f32.sqlite`, `blob-i8.sqlite`, `vec0-f32.sqlite`, `vec0-i8.sqlite`, `WAL`, `synchronous = FULL`, `quick_check(1) = ok`) so disk footprint and page-cache effects are strictly isolated.
- **Process Isolation:** Each `(dim, count, backend)` measurement runs in a fresh `node --expose-gc` subprocess so cold-open decryption timings and `process.memoryUsage().rss` peak RSS are uncontaminated.
- **Phases Measured:**
  - **Phase 1 (Cold Open & Hydration):** `new Database` + `cipher = 'chacha20'` + `PRAGMA key` + `quick_check(1)` + either full BLOB hydration into `WebAssembly.Memory` (`blob-*`) or `loadExtension(vec0)` + initial cold query (`vec0-*`), plus peak RSS.
  - **Phase 2 (Steady-State In-Memory Scan):** 50 pre-warmed queries comparing pure-JS scalar (`scanTopKFloat32` / `scanTopKInt8`) vs. 4x-unrolled Wasm SIMD128 (`createWasmSimdVectorIndex`), plus 20 `FTS5` `bm25()` queries.
  - **Phase 3 (SQLite Query-Time Latency, Disk Size & `recall@10`):** Query-time SQLite streaming BLOB scan (`stmt.iterate()`) vs. `vec0` KNN (`WHERE embedding MATCH ... AND k = 10`), encrypted DB size on disk, and `recall@10` against exact Float32 brute-force ground truth.

---

## 3. Quantitative Benchmark Results

### 3.1 `1536d` (`gemini-embedding-001` Full Dimension)

#### Disk Footprint & Phase 1 (Cold Open, Hydration & Peak RSS)

| Scale | Backend | Disk (MB) | DB Open (ms) | Hydrate / Ext+1stQ (ms) | Cold Ready (ms) | Peak RSS (MB) |
|---:|---|---:|---:|---:|---:|---:|
| 50,000 | `blob-f32` (+FTS5) | 398.68 | 2,297.51 | 760.64 | 3,058.15 | 397.41 |
| 50,000 | `blob-i8` (+FTS5) | 105.47 | 1,000.75 | 202.68 | 1,203.43 | 171.22 |
| 50,000 | `vec0-f32` | 297.77 | 511.52 | 1.10 + 502.90 | 1,015.52 | 82.89 |
| 50,000 | `vec0-i8` | 75.27 | 167.08 | 1.10 + 158.54 | 326.73 | 78.88 |
| 100,000 | `blob-f32` (+FTS5) | 798.25 | 4,956.90 | 1,530.17 | 6,487.07 | 685.50 |
| 100,000 | `blob-i8` (+FTS5) | 211.82 | 2,063.77 | 394.22 | 2,457.99 | 238.77 |
| 100,000 | `vec0-f32` | 595.53 | 1,029.20 | 2.09 + 1,032.84 | 2,064.14 | 82.91 |
| 100,000 | `vec0-i8` | 150.51 | 331.10 | 1.24 + 341.71 | 674.06 | 78.86 |
| 200,000 | `blob-f32` (+FTS5) | 1,595.44 | 12,796.72 | 3,086.55 | 15,883.27 | 1,272.19 |
| 200,000 | `blob-i8` (+FTS5) | 422.57 | 4,201.32 | 793.15 | 4,994.47 | 386.30 |
| 200,000 | `vec0-f32` | 1,191.12 | 2,047.71 | 1.74 + 2,075.41 | 4,124.86 | 82.89 |
| 200,000 | `vec0-i8` | 301.08 | 656.00 | 1.21 + 699.15 | 1,356.36 | 78.67 |

#### Phase 2 (Steady-State In-Memory & FTS5) & Phase 3 (SQLite Query-Time & `recall@10`)

| Scale | Backend | JS Scalar p50 / p95 (ms) | Wasm SIMD128 p50 / p95 (ms) | `<15 ms` Target | SQLite Query-Time p50 / p95 (ms) | `FTS5` p50 / p95 (ms) | `recall@10` |
|---:|---|---:|---:|:---:|---:|---:|---:|
| 50,000 | `blob-f32` | 48.43 / 48.93 | 14.17 / 14.32 | Pass (SIMD) | 716.64 / 717.26 | 2.28 / 2.46 | 1.0000 |
| 50,000 | `blob-i8` | 54.77 / 55.29 | **5.30 / 5.44** | **Pass (SIMD)** | 252.05 / 253.89 | — | 0.9933 |
| 50,000 | `vec0-f32` | N/A | N/A | Fail | 522.43 / 524.61 | — | 1.0000 |
| 50,000 | `vec0-i8` | N/A | N/A | Fail | 178.78 / 181.74 | — | 0.9933 |
| 100,000 | `blob-f32` | 96.84 / 98.15 | 28.35 / 28.73 | Fail (1-thread) | 1,430.43 / 1,433.39 | 4.61 / 4.91 | 1.0000 |
| 100,000 | `blob-i8` | 109.36 / 110.22 | **10.52 / 11.03** | **Pass (SIMD)** | 494.08 / 504.16 | — | 0.9867 |
| 100,000 | `vec0-f32` | N/A | N/A | Fail | 1,048.56 / 1,052.71 | — | 1.0000 |
| 100,000 | `vec0-i8` | N/A | N/A | Fail | 357.96 / 359.16 | — | 0.9867 |
| 200,000 | `blob-f32` | 193.58 / 198.47 | 56.76 / 57.65 | Fail (1-thread) | 2,880.53 / 2,919.40 | 9.54 / 9.95 | 1.0000 |
| 200,000 | `blob-i8` | 219.22 / 220.10 | **21.07 / 21.38** | 21.4ms (1-thread)* | 1,000.80 / 1,005.59 | — | 0.9933 |
| 200,000 | `vec0-f32` | N/A | N/A | Fail | 2,096.20 / 2,106.87 | — | 1.0000 |
| 200,000 | `vec0-i8` | N/A | N/A | Fail | 716.30 / 722.60 | — | 0.9933 |

*\*At 200k × 1536d Int8, single-threaded Wasm SIMD128 is 21.07 ms p50 (21.38 ms p95); 2–4 worker-thread sharding or MRL `768d` brings 200k well below `<15 ms`.*

---

### 3.2 `768d` (MRL-Truncated Comparison)

#### Disk Footprint & Phase 1 (Cold Open, Hydration & Peak RSS)

| Scale | Backend | Disk (MB) | DB Open (ms) | Hydrate / Ext+1stQ (ms) | Cold Ready (ms) | Peak RSS (MB) |
|---:|---|---:|---:|---:|---:|---:|
| 50,000 | `blob-f32` (+FTS5) | 203.37 | 666.53 | 367.84 | 1,034.36 | 252.73 |
| 50,000 | `blob-i8` (+FTS5) | 46.73 | 194.39 | 99.81 | 294.21 | 129.42 |
| 50,000 | `vec0-f32` | 149.43 | 230.47 | 1.57 + 241.27 | 473.31 | 79.22 |
| 50,000 | `vec0-i8` | 38.23 | 62.94 | 0.87 + 68.02 | 131.83 | 76.83 |
| 100,000 | `blob-f32` (+FTS5) | 407.63 | 1,383.89 | 742.35 | 2,126.24 | 399.72 |
| 100,000 | `blob-i8` (+FTS5) | 94.35 | 564.11 | 198.29 | 762.40 | 166.69 |
| 100,000 | `vec0-f32` | 298.85 | 492.93 | 1.03 + 502.11 | 996.07 | 79.23 |
| 100,000 | `vec0-i8` | 76.44 | 154.28 | 0.88 + 158.55 | 313.71 | 77.03 |
| 200,000 | `blob-f32` (+FTS5) | 814.19 | 5,092.70 | 1,576.87 | 6,669.57 | 677.72 |
| 200,000 | `blob-i8` (+FTS5) | 187.61 | 1,967.06 | 394.18 | 2,361.24 | 237.33 |
| 200,000 | `vec0-f32` | 597.76 | 1,125.37 | 2.19 + 1,028.98 | 2,156.55 | 79.14 |
| 200,000 | `vec0-i8` | 152.93 | 430.86 | 1.22 + 340.35 | 772.42 | 77.59 |

#### Phase 2 (Steady-State In-Memory & FTS5) & Phase 3 (SQLite Query-Time & `recall@10`)

| Scale | Backend | JS Scalar p50 / p95 (ms) | Wasm SIMD128 p50 / p95 (ms) | `<15 ms` Target | SQLite Query-Time p50 / p95 (ms) | `FTS5` p50 / p95 (ms) | `recall@10` |
|---:|---|---:|---:|:---:|---:|---:|---:|
| 50,000 | `blob-f32` | 24.42 / 24.75 | 6.03 / 6.30 | Pass (SIMD) | 369.36 / 370.09 | 2.25 / 2.52 | 1.0000 |
| 50,000 | `blob-i8` | 27.77 / 28.06 | **2.69 / 2.95** | **Pass (SIMD)** | 122.56 / 123.52 | — | 0.9867 |
| 50,000 | `vec0-f32` | N/A | N/A | Fail | 260.11 / 267.85 | — | 1.0000 |
| 50,000 | `vec0-i8` | N/A | N/A | Fail | 88.75 / 109.73 | — | 0.9867 |
| 100,000 | `blob-f32` | 48.87 / 49.66 | 12.07 / 12.56 | Pass (SIMD) | 740.99 / 743.82 | 4.50 / 4.89 | 1.0000 |
| 100,000 | `blob-i8` | 55.50 / 56.30 | **5.52 / 6.05** | **Pass (SIMD)** | 246.32 / 247.86 | — | 0.9867 |
| 100,000 | `vec0-f32` | N/A | N/A | Fail | 522.01 / 524.71 | — | 1.0000 |
| 100,000 | `vec0-i8` | N/A | N/A | Fail | 177.01 / 177.84 | — | 0.9867 |
| 200,000 | `blob-f32` | 97.55 / 98.20 | 24.29 / 24.50 | Fail (1-thread) | 1,487.81 / 1,520.17 | 9.48 / 9.86 | 1.0000 |
| 200,000 | `blob-i8` | 110.61 / 111.27 | **11.01 / 11.12** | **Pass (SIMD)** | 492.01 / 492.77 | — | 0.9800 |
| 200,000 | `vec0-f32` | N/A | N/A | Fail | 1,045.14 / 1,050.94 | — | 1.0000 |
| 200,000 | `vec0-i8` | N/A | N/A | Fail | 355.09 / 356.05 | — | 0.9800 |

---

## 4. macOS Hardened Runtime, Universal / Dual-Arch & Notarization Findings

1. **Dual-Arch Packaging (`arm64` + `x64`):**
   - `electron-builder` builds separate `release/mac-arm64/Messaging Connector.app` (`arm64`) and `release/mac/Messaging Connector.app` (`x86_64`) bundles (`dmg` + `zip`) cleanly without `@electron/universal` `lipo` collisions across per-arch native `.node` prebuilds and `sqlite-vec` platform `.dylib`s.
   - Because `sqlite-vec` splits native extensions into `os`/`cpu` `optionalDependencies`, `pnpm-workspace.yaml` configures `supportedArchitectures: { os: ["current"], cpu: ["current", "x64", "arm64"] }` so `arm64` macOS hosts/CI runners install both `sqlite-vec-darwin-arm64` and `sqlite-vec-darwin-x64`.
2. **ASAR Unpack & Hardened Runtime (`hardenedRuntime: true`):**
   - Both `electron-builder.release.yml` and `electron-builder.smoke.yml` specify `asarUnpack: ["**/*.node", "**/*.dylib", "**/*.dll", "**/*.so"]` and `build/entitlements.mac*.plist` (`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`).
   - `sqlite-vec`'s `getLoadablePath()` resolves via `import.meta.resolve(...)` inside `app.asar`, which POSIX `dlopen()` cannot open directly; `resolveSqliteVecLoadablePath()` rewrites `app.asar` -> `app.asar.unpacked` when present.
   - `better-sqlite3-multiple-ciphers` requires `BigInt` (`1n`) for `vec0` `rowid` bindings (`SQLITE_INTEGER` strictness).
   - **Packaged Smoke Verification (`arm64` + Rosetta `x64`):** Both `release-smoke/mac-arm64/MessagingConnectorSmoke.app` (`arm64`) and `release-smoke/mac/MessagingConnectorSmoke.app` (`x64` via `arch -x86_64`) booted under `hardenedRuntime: true`, opened ChaCha20-encrypted SQLite, executed `FTS5` queries, loaded `sqlite-vec@0.1.9`, ran Float32/Int8 BLOB scans, and executed Wasm SIMD128 scans cleanly (`ok: true`, `sqliteEncryptionOk: true`, `fts5Ok: true`, `vectorBackendOk: true`, `wasmSimdOk: true`).
3. **Keychain ACL Behavior During Multi-Arch Automated Smoke:**
   - Calling `safeStorage.encryptString()` sequentially from two different unsigned/ad-hoc `.app` bundles sharing the same `productName` (`MessagingConnectorSmoke`) triggers a blocking macOS Keychain ACL dialog on the second binary. `electron-smoke.mjs` and `verify-mac-release.mjs` set `MNEVIE_ELECTRON_SMOKE_SKIP_KEYCHAIN=1` for automated headless/Rosetta smoke verification so Keychain modal prompts cannot stall CI.
4. **Local Signing & Notarization Credential Status:**
   - Local keychain contains `"Developer ID Application: Pierre-Alexandre Masse (KF2DV386L2)"` (`B68120AE966FEA065CE4A761DF37D45719C7595D`), whose private key requires interactive GUI keychain authorization (stalls `codesign --sign` in headless non-interactive shells) and no `CSC_LINK` / `APPLE_API_KEY` / `APPLE_API_KEY_ID` / `APPLE_API_ISSUER` credentials exist in the local environment.
   - Full Developer ID signing + Apple notarization (`electron-builder --mac --config electron-builder.release.yml -c.mac.notarize=true`) + `verify-mac-release.mjs --require-notarization` (`codesign --verify --deep --strict`, `xcrun stapler validate`, `spctl --assess --type execute`, and dual-arch smoke execution) is configured in `.github/workflows/release.yml` using GitHub Actions secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`).

---

## 5. Cross-OS Parity Verification (macOS + Windows)

- **Portable Pure-TS Core:** `apps/desktop/src/runtime/vector-math.ts` (symmetric Int8 quantization, Float32/Int8 dot-product top-K heap, and 443-byte Wasm SIMD128 kernel with scalar fallback) uses zero OS-specific or native `.node`/`.dylib` APIs and runs identically across macOS (`arm64`/`x64`) and Windows (`windows-latest`).
- **Windows Pure-TS CI:**
  - `mnevie/messaging-connector/.github/workflows/ci.yml` splits `verify-macos` (`macos-latest`, full native + Electron smoke suite) from `windows-pure-ts` (`windows-latest`, running `pnpm run lint`, `pnpm run build`, `pnpm run typecheck`, `pnpm run test:pure`).
  - `mnevie/app/.github/workflows/windows-pure-ts.yml` validates `@mnevie/contracts`, `@mnevie/ingestion-protocol`, and `./packages/brain-*` on `windows-latest` (`typecheck` + `test:pure`).
