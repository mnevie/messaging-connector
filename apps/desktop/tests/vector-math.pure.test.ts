import { describe, expect, it } from "vitest";
import {
  computeRecallAtK,
  createWasmSimdVectorIndex,
  dotProductFloat32At,
  dotProductInt8At,
  normalizeFloat32,
  quantizeFloat32ToInt8Symmetric,
  scanTopKFloat32,
  scanTopKInt8,
} from "../src/runtime/vector-math.js";

function makeDeterministicUnitVector(dim: number, seed: number): Float32Array {
  let state = seed >>> 0;
  const raw = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    raw[i] = ((state >>> 0) / 0xffffffff) * 2 - 1;
  }
  return normalizeFloat32(raw);
}

describe("vector-math (pure TS)", () => {
  it("normalizes vectors to unit L2 norm and handles zero vectors safely", () => {
    const unit = normalizeFloat32(new Float32Array([3, 4, 0, 0]));
    expect(unit[0]).toBeCloseTo(0.6, 5);
    expect(unit[1]).toBeCloseTo(0.8, 5);
    expect(dotProductFloat32At(unit, 0, unit, 4)).toBeCloseTo(1, 5);

    const zero = normalizeFloat32(new Float32Array([0, 0, 0, 0]));
    expect(Array.from(zero)).toEqual([0, 0, 0, 0]);
  });

  it("quantizes unit vectors symmetrically to Int8 and preserves high dot-product correlation", () => {
    const dim = 1536;
    const v1 = makeDeterministicUnitVector(dim, 101);
    const v2 = makeDeterministicUnitVector(dim, 202);
    const q1 = quantizeFloat32ToInt8Symmetric(v1);
    const q2 = quantizeFloat32ToInt8Symmetric(v2);

    expect(q1.quantized.length).toBe(dim);
    expect(q1.scale).toBeGreaterThan(0);

    const exactDot = dotProductFloat32At(v1, 0, v2, dim);
    const int8Dot = dotProductInt8At(q1.quantized, 0, q2.quantized, dim) * q1.scale * q2.scale;
    expect(Math.abs(exactDot - int8Dot)).toBeLessThan(0.01);
  });

  it("returns matching top-K hits between Float32 brute force and Int8 quantized scan", () => {
    const dim = 768;
    const count = 500;
    const query = makeDeterministicUnitVector(dim, 999_999);

    const f32Matrix = new Float32Array(count * dim);
    const i8Matrix = new Int8Array(count * dim);
    const scales = new Float32Array(count);
    const ids = new Int32Array(count);

    for (let i = 0; i < count; i += 1) {
      ids[i] = 1000 + i;
      let vec = makeDeterministicUnitVector(dim, i + 1);
      if (i % 50 === 0) {
        // Plant clear near-neighbors blended toward query
        const blended = new Float32Array(dim);
        for (let d = 0; d < dim; d += 1) {
          blended[d] = query[d]! * (0.9 - i / 1000) + vec[d]! * 0.2;
        }
        vec = normalizeFloat32(blended);
      }
      f32Matrix.set(vec, i * dim);
      const q = quantizeFloat32ToInt8Symmetric(vec);
      i8Matrix.set(q.quantized, i * dim);
      scales[i] = q.scale;
    }

    const f32Top = scanTopKFloat32({ vectors: f32Matrix, dim, count, queryUnit: query, k: 10, ids });
    const i8Top = scanTopKInt8({
      vectors: i8Matrix,
      scales,
      dim,
      count,
      queryUnit: query,
      k: 10,
      ids,
    });

    expect(f32Top).toHaveLength(10);
    expect(i8Top).toHaveLength(10);
    expect(f32Top[0]?.id).toBe(1000);
    expect(i8Top[0]?.id).toBe(1000);
    const recall = computeRecallAtK(
      f32Top.map((h) => h.id),
      i8Top.map((h) => h.id),
      10,
    );
    expect(recall).toBeGreaterThanOrEqual(0.9);
  });

  it("executes Wasm SIMD128 Int8 and Float32 scans with exact parity against JS scalar scan", () => {
    const dim = 768;
    const count = 256;
    const query = makeDeterministicUnitVector(dim, 424_242);

    const f32Index = createWasmSimdVectorIndex({ mode: "float32", dim, capacity: count });
    const i8Index = createWasmSimdVectorIndex({ mode: "int8", dim, capacity: count });
    expect(f32Index.simdEnabled).toBe(true);
    expect(i8Index.simdEnabled).toBe(true);

    const f32Mat = f32Index.getFloat32View();
    const i8Mat = i8Index.getInt8View();

    for (let i = 0; i < count; i += 1) {
      let vec = makeDeterministicUnitVector(dim, i + 77);
      if (i % 32 === 0) {
        const blended = new Float32Array(dim);
        for (let d = 0; d < dim; d += 1) {
          blended[d] = query[d]! * (0.85 - i / 1000) + vec[d]! * 0.25;
        }
        vec = normalizeFloat32(blended);
      }
      const id = 5000 + i;
      f32Index.ids[i] = id;
      i8Index.ids[i] = id;
      f32Mat.set(vec, i * dim);

      const q = quantizeFloat32ToInt8Symmetric(vec);
      i8Mat.set(q.quantized, i * dim);
      i8Index.scales[i] = q.scale;
    }
    f32Index.count = count;
    i8Index.count = count;

    const jsF32 = scanTopKFloat32({ vectors: f32Mat, dim, count, queryUnit: query, k: 10, ids: f32Index.ids });
    const wasmF32 = f32Index.scanTopKFloat32(query, 10);
    expect(wasmF32.map((h) => h.id)).toEqual(jsF32.map((h) => h.id));
    for (let i = 0; i < 10; i += 1) {
      expect(wasmF32[i]!.score).toBeCloseTo(jsF32[i]!.score, 5);
    }

    const jsI8 = scanTopKInt8({
      vectors: i8Mat,
      scales: i8Index.scales,
      dim,
      count,
      queryUnit: query,
      k: 10,
      ids: i8Index.ids,
    });
    const wasmI8 = i8Index.scanTopKInt8(query, 10);
    expect(wasmI8.map((h) => h.id)).toEqual(jsI8.map((h) => h.id));
    for (let i = 0; i < 10; i += 1) {
      expect(wasmI8[i]!.score).toBeCloseTo(jsI8[i]!.score, 6);
    }
  });

  it("handles dim <= 0 and capacity <= 0 safely with simdEnabled=false and empty results", () => {
    for (const mode of ["int8", "float32"] as const) {
      for (const [dim, capacity] of [
        [0, 8],
        [-64, 8],
        [64, 0],
        [64, -4],
        [-64, -4],
      ] as const) {
        const idx = createWasmSimdVectorIndex({ mode, dim, capacity });
        expect(idx.simdEnabled).toBe(false);
        const query = new Float32Array([1, 0, 0, 0]);
        expect(idx.scanTopKInt8(query, 5)).toEqual([]);
        expect(idx.scanTopKFloat32(query, 5)).toEqual([]);
      }
    }
  });

  it("zero-fills short queries and truncates over-long queries with exact JS scalar parity", () => {
    const dim = 64;
    const count = 4;

    const f32Index = createWasmSimdVectorIndex({ mode: "float32", dim, capacity: count });
    const i8Index = createWasmSimdVectorIndex({ mode: "int8", dim, capacity: count });
    expect(f32Index.simdEnabled).toBe(true);
    expect(i8Index.simdEnabled).toBe(true);

    const f32Mat = f32Index.getFloat32View();
    const i8Mat = i8Index.getInt8View();

    for (let i = 0; i < count; i += 1) {
      const vec = makeDeterministicUnitVector(dim, 300 + i);
      const id = 100 + i;
      f32Index.ids[i] = id;
      i8Index.ids[i] = id;
      f32Mat.set(vec, i * dim);

      const q = quantizeFloat32ToInt8Symmetric(vec);
      i8Mat.set(q.quantized, i * dim);
      i8Index.scales[i] = q.scale;
    }
    f32Index.count = count;
    i8Index.count = count;

    // 1. Run a full dim-length query first to populate all bytes in Wasm linear memory query buffer.
    const fullQuery = new Float32Array(dim).fill(0.5);
    f32Index.scanTopKFloat32(fullQuery, 4);
    i8Index.scanTopKInt8(fullQuery, 4);

    // 2. Run a short query (length 8 < 64): trailing bytes 8..63 MUST be zero, not stale 0.5 values.
    const shortQuery = new Float32Array([0.9, -0.4, 0.2, 0.1, -0.3, 0.7, -0.1, 0.5]);
    const expectedShortF32 = scanTopKFloat32({
      vectors: f32Mat,
      dim,
      count,
      queryUnit: shortQuery,
      k: 4,
      ids: f32Index.ids,
    });
    const actualShortF32 = f32Index.scanTopKFloat32(shortQuery, 4);
    expect(actualShortF32.map((h) => h.id)).toEqual(expectedShortF32.map((h) => h.id));
    for (let i = 0; i < 4; i += 1) {
      expect(actualShortF32[i]!.score).toBeCloseTo(expectedShortF32[i]!.score, 5);
    }

    const expectedShortI8 = scanTopKInt8({
      vectors: i8Mat,
      scales: i8Index.scales,
      dim,
      count,
      queryUnit: shortQuery,
      k: 4,
      ids: i8Index.ids,
    });
    const actualShortI8 = i8Index.scanTopKInt8(shortQuery, 4);
    expect(actualShortI8.map((h) => h.id)).toEqual(expectedShortI8.map((h) => h.id));
    for (let i = 0; i < 4; i += 1) {
      expect(actualShortI8[i]!.score).toBeCloseTo(expectedShortI8[i]!.score, 6);
    }

    // 3. Run an over-long query (length 96 > 64 with huge values past dim) -> must truncate cleanly.
    const longQuery = new Float32Array(96);
    longQuery.set(shortQuery, 0);
    longQuery.fill(1000, 64);

    const actualLongF32 = f32Index.scanTopKFloat32(longQuery, 4);
    expect(actualLongF32.map((h) => h.id)).toEqual(expectedShortF32.map((h) => h.id));
    for (let i = 0; i < 4; i += 1) {
      expect(actualLongF32[i]!.score).toBeCloseTo(expectedShortF32[i]!.score, 5);
    }

    const actualLongI8 = i8Index.scanTopKInt8(longQuery, 4);
    expect(actualLongI8.map((h) => h.id)).toEqual(expectedShortI8.map((h) => h.id));
    for (let i = 0; i < 4; i += 1) {
      expect(actualLongI8[i]!.score).toBeCloseTo(expectedShortI8[i]!.score, 6);
    }
  });

  it("throws RangeError when handle.count exceeds index capacity across Wasm and fallback paths", () => {
    const query = new Float32Array(64).fill(0.1);
    for (const [mode, dim] of [
      ["int8", 64],
      ["float32", 64],
      ["int8", 24], // non-multiple of 64 -> scalar fallback path
      ["float32", 10], // non-multiple of 4 -> scalar fallback path
    ] as const) {
      const idx = createWasmSimdVectorIndex({ mode, dim, capacity: 4 });
      idx.count = 5;
      expect(() => idx.scanTopKInt8(query, 2)).toThrow(RangeError);
      expect(() => idx.scanTopKFloat32(query, 2)).toThrow(RangeError);
    }
  });
});
