export interface Int8QuantizedVector {
  quantized: Int8Array;
  scale: number;
}

export interface VectorSearchHit {
  id: number;
  score: number;
}

export function normalizeFloat32(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  const out = new Float32Array(vec.length);
  if (sumSq === 0) {
    return out;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = (vec[i] ?? 0) * invNorm;
  }
  return out;
}

export function quantizeFloat32ToInt8Symmetric(vec: Float32Array): Int8QuantizedVector {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const abs = Math.abs(vec[i] ?? 0);
    if (abs > maxAbs) {
      maxAbs = abs;
    }
  }
  const quantized = new Int8Array(vec.length);
  if (maxAbs === 0) {
    return { quantized, scale: 1 };
  }
  const scale = maxAbs / 127;
  const invScale = 127 / maxAbs;
  for (let i = 0; i < vec.length; i += 1) {
    const scaled = Math.round((vec[i] ?? 0) * invScale);
    quantized[i] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled;
  }
  return { quantized, scale };
}

export function dotProductFloat32At(
  matrix: Float32Array,
  offset: number,
  query: Float32Array,
  dim: number,
): number {
  const effectiveDim = Math.min(dim, query.length);
  if (effectiveDim <= 0) {
    return 0;
  }
  let sum0 = 0;
  let sum1 = 0;
  let sum2 = 0;
  let sum3 = 0;
  const limit = effectiveDim - (effectiveDim % 4);
  let j = 0;
  for (; j < limit; j += 4) {
    const base = offset + j;
    sum0 += matrix[base]! * query[j]!;
    sum1 += matrix[base + 1]! * query[j + 1]!;
    sum2 += matrix[base + 2]! * query[j + 2]!;
    sum3 += matrix[base + 3]! * query[j + 3]!;
  }
  let sum = sum0 + sum1 + sum2 + sum3;
  for (; j < effectiveDim; j += 1) {
    sum += matrix[offset + j]! * query[j]!;
  }
  return sum;
}

export function dotProductInt8At(
  matrix: Int8Array,
  offset: number,
  query: Int8Array,
  dim: number,
): number {
  const effectiveDim = Math.min(dim, query.length);
  if (effectiveDim <= 0) {
    return 0;
  }
  let sum0 = 0;
  let sum1 = 0;
  let sum2 = 0;
  let sum3 = 0;
  const limit = effectiveDim - (effectiveDim % 4);
  let j = 0;
  for (; j < limit; j += 4) {
    const base = offset + j;
    sum0 += matrix[base]! * query[j]!;
    sum1 += matrix[base + 1]! * query[j + 1]!;
    sum2 += matrix[base + 2]! * query[j + 2]!;
    sum3 += matrix[base + 3]! * query[j + 3]!;
  }
  let sum = sum0 + sum1 + sum2 + sum3;
  for (; j < effectiveDim; j += 1) {
    sum += matrix[offset + j]! * query[j]!;
  }
  return sum;
}

export class FixedTopKHeap {
  private readonly ids: Int32Array;
  private readonly scores: Float64Array;
  private readonly capacity: number;
  private size = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.ids = new Int32Array(capacity);
    this.scores = new Float64Array(capacity);
  }

  get minScore(): number {
    return this.size < this.capacity ? -Infinity : this.scores[0]!;
  }

  push(id: number, score: number): void {
    if (this.capacity <= 0) {
      return;
    }
    if (this.size < this.capacity) {
      let i = this.size;
      this.ids[i] = id;
      this.scores[i] = score;
      this.size += 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (this.scores[parent]! <= this.scores[i]!) {
          break;
        }
        this.swap(i, parent);
        i = parent;
      }
      return;
    }
    if (score <= this.scores[0]!) {
      return;
    }
    this.ids[0] = id;
    this.scores[0] = score;
    let i = 0;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= this.size) {
        break;
      }
      const right = left + 1;
      let smallest = left;
      if (right < this.size && this.scores[right]! < this.scores[left]!) {
        smallest = right;
      }
      if (this.scores[i]! <= this.scores[smallest]!) {
        break;
      }
      this.swap(i, smallest);
      i = smallest;
    }
  }

  toSortedDescending(): VectorSearchHit[] {
    const out: VectorSearchHit[] = [];
    for (let i = 0; i < this.size; i += 1) {
      out.push({ id: this.ids[i]!, score: this.scores[i]! });
    }
    out.sort((a, b) => b.score - a.score || a.id - b.id);
    return out;
  }

  private swap(a: number, b: number): void {
    const tmpId = this.ids[a]!;
    const tmpScore = this.scores[a]!;
    this.ids[a] = this.ids[b]!;
    this.scores[a] = this.scores[b]!;
    this.ids[b] = tmpId;
    this.scores[b] = tmpScore;
  }
}

export function scanTopKFloat32(params: {
  vectors: Float32Array;
  dim: number;
  count: number;
  queryUnit: Float32Array;
  k: number;
  ids?: Int32Array;
}): VectorSearchHit[] {
  const { vectors, dim, count, queryUnit, k, ids } = params;
  if (k <= 0 || count <= 0 || dim <= 0) {
    return [];
  }
  const heap = new FixedTopKHeap(Math.min(k, count));
  for (let i = 0; i < count; i += 1) {
    const score = dotProductFloat32At(vectors, i * dim, queryUnit, dim);
    if (score > heap.minScore) {
      heap.push(ids ? ids[i]! : i + 1, score);
    }
  }
  return heap.toSortedDescending();
}

export function scanTopKInt8(params: {
  vectors: Int8Array;
  scales: Float32Array;
  dim: number;
  count: number;
  queryUnit: Float32Array;
  k: number;
  ids?: Int32Array;
}): VectorSearchHit[] {
  const { vectors, scales, dim, count, queryUnit, k, ids } = params;
  if (k <= 0 || count <= 0 || dim <= 0) {
    return [];
  }
  const querySlice = queryUnit.length > dim ? queryUnit.subarray(0, dim) : queryUnit;
  const { quantized: qInt8, scale: qScale } = quantizeFloat32ToInt8Symmetric(querySlice);
  const heap = new FixedTopKHeap(Math.min(k, count));
  for (let i = 0; i < count; i += 1) {
    const rawDot = dotProductInt8At(vectors, i * dim, qInt8, dim);
    const score = rawDot * qScale * scales[i]!;
    if (score > heap.minScore) {
      heap.push(ids ? ids[i]! : i + 1, score);
    }
  }
  return heap.toSortedDescending();
}

export function computeRecallAtK(expectedIds: readonly number[], actualIds: readonly number[], k: number): number {
  const topExpected = expectedIds.slice(0, k);
  if (topExpected.length === 0) {
    return 1;
  }
  const actualSet = new Set(actualIds.slice(0, k));
  let hits = 0;
  for (const id of topExpected) {
    if (actualSet.has(id)) {
      hits += 1;
    }
  }
  return hits / topExpected.length;
}

function encU32(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

function encS32(n: number): number[] {
  const out: number[] = [];
  let v = n | 0;
  while (true) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function wasmSection(id: number, body: number[]): number[] {
  return [id, ...encU32(body.length), ...body];
}

function wasmStr(s: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(s));
  return [...encU32(bytes.length), ...bytes];
}

function buildSimdDotModuleBytes(): Uint8Array {
  const i32 = 0x7f;
  const v128 = 0x7b;
  const localGet = (idx: number) => [0x20, ...encU32(idx)];
  const localSet = (idx: number) => [0x21, ...encU32(idx)];
  const localTee = (idx: number) => [0x22, ...encU32(idx)];
  const i32Const = (n: number) => [0x41, ...encS32(n)];
  const i32Add = [0x6a];
  const i32Mul = [0x6c];
  const i32LtU = [0x49];
  const simd = (op: number) => [0xfd, ...encU32(op)];
  const v128Load = (offset = 0) => [0xfd, 0x00, 0x02, ...encU32(offset)];
  const f32Store = [0x38, 0x02, 0x00];
  const i32Store = [0x36, 0x02, 0x00];
  const v128Zero = [0xfd, 0x0c, ...new Array<number>(16).fill(0)];

  // batch_dot_f32(matrixPtr=0, queryPtr=1, count=2, dim=3, outPtr=4) — dim must be multiple of 4 (16 bytes/iter)
  const bodyF32 = [
    ...encU32(2),
    ...encU32(5),
    i32,
    ...encU32(1),
    v128,
    ...localGet(3),
    ...i32Const(4),
    ...i32Mul,
    ...localSet(9),
    ...i32Const(0),
    ...localSet(5),
    0x02,
    0x40,
    0x03,
    0x40,
    ...localGet(5),
    ...localGet(2),
    ...i32LtU,
    0x45,
    0x0d,
    0x01,
    ...v128Zero,
    ...localSet(10),
    ...localGet(0),
    ...localGet(5),
    ...localGet(9),
    ...i32Mul,
    ...i32Add,
    ...localSet(7),
    ...i32Const(0),
    ...localSet(6),
    0x02,
    0x40,
    0x03,
    0x40,
    ...localGet(6),
    ...localGet(9),
    ...i32LtU,
    0x45,
    0x0d,
    0x01,
    ...localGet(10),
    ...localGet(7),
    ...localGet(6),
    ...i32Add,
    ...v128Load(0),
    ...localGet(1),
    ...localGet(6),
    ...i32Add,
    ...v128Load(0),
    ...simd(0xe6), // f32x4.mul
    ...simd(0xe4), // f32x4.add
    ...localSet(10),
    ...localGet(6),
    ...i32Const(16),
    ...i32Add,
    ...localSet(6),
    0x0c,
    0x00,
    0x0b,
    0x0b,
    ...localGet(4),
    ...localGet(5),
    ...i32Const(4),
    ...i32Mul,
    ...i32Add,
    ...localGet(10),
    ...localGet(10),
    ...localGet(10),
    0xfd,
    0x0d,
    8,
    9,
    10,
    11,
    12,
    13,
    14,
    15,
    0,
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    ...simd(0xe4),
    ...localTee(10),
    ...simd(0x1f),
    0x00,
    ...localGet(10),
    ...simd(0x1f),
    0x01,
    0x92,
    ...f32Store,
    ...localGet(5),
    ...i32Const(1),
    ...i32Add,
    ...localSet(5),
    0x0c,
    0x00,
    0x0b,
    0x0b,
    0x0b,
  ];

  // 4x unrolled (64 bytes/iter) batch_dot_i8_64(matrixPtr=0, queryPtr=1, count=2, dim=3, outPtr=4)
  const step16 = (off: number, accIdx: number) => [
    ...localGet(9),
    ...v128Load(off),
    ...localSet(12),
    ...localGet(8),
    ...v128Load(off),
    ...localSet(13),
    ...localGet(accIdx),
    ...localGet(12),
    ...simd(0x87),
    ...localGet(13),
    ...simd(0x87),
    ...simd(0xba),
    ...simd(0xae),
    ...localGet(12),
    ...simd(0x88), // i16x8.extend_high_i8x16_s
    ...localGet(13),
    ...simd(0x88), // i16x8.extend_high_i8x16_s
    ...simd(0xba),
    ...simd(0xae),
    ...localSet(accIdx),
  ];

  const bodyI8_64 = [
    ...encU32(2),
    ...encU32(5),
    i32,
    ...encU32(4),
    v128,
    ...i32Const(0),
    ...localSet(5),
    0x02,
    0x40,
    0x03,
    0x40,
    ...localGet(5),
    ...localGet(2),
    ...i32LtU,
    0x45,
    0x0d,
    0x01,
    ...v128Zero,
    ...localSet(10),
    ...v128Zero,
    ...localSet(11),
    ...localGet(0),
    ...localGet(5),
    ...localGet(3),
    ...i32Mul,
    ...i32Add,
    ...localSet(7),
    ...i32Const(0),
    ...localSet(6),
    0x02,
    0x40,
    0x03,
    0x40,
    ...localGet(6),
    ...localGet(3),
    ...i32LtU,
    0x45,
    0x0d,
    0x01,
    ...localGet(7),
    ...localGet(6),
    ...i32Add,
    ...localSet(9),
    ...localGet(1),
    ...localGet(6),
    ...i32Add,
    ...localSet(8),
    ...step16(0, 10),
    ...step16(16, 11),
    ...step16(32, 10),
    ...step16(48, 11),
    ...localGet(6),
    ...i32Const(64),
    ...i32Add,
    ...localSet(6),
    0x0c,
    0x00,
    0x0b,
    0x0b,
    ...localGet(10),
    ...localGet(11),
    ...simd(0xae),
    ...localSet(10),
    ...localGet(4),
    ...localGet(5),
    ...i32Const(4),
    ...i32Mul,
    ...i32Add,
    ...localGet(10),
    ...simd(0x1b),
    0x00,
    ...localGet(10),
    ...simd(0x1b),
    0x01,
    ...i32Add,
    ...localGet(10),
    ...simd(0x1b),
    0x02,
    ...i32Add,
    ...localGet(10),
    ...simd(0x1b),
    0x03,
    ...i32Add,
    ...i32Store,
    ...localGet(5),
    ...i32Const(1),
    ...i32Add,
    ...localSet(5),
    0x0c,
    0x00,
    0x0b,
    0x0b,
    0x0b,
  ];

  const typeSec = wasmSection(1, [1, 0x60, 5, i32, i32, i32, i32, i32, 0]);
  const importSec = wasmSection(2, [
    1,
    ...wasmStr("env"),
    ...wasmStr("memory"),
    0x02,
    0x00,
    ...encU32(1),
  ]);
  const funcSec = wasmSection(3, [2, 0, 0]);
  const exportSec = wasmSection(7, [
    2,
    ...wasmStr("batch_dot_f32"),
    0x00,
    0,
    ...wasmStr("batch_dot_i8_64"),
    0x00,
    1,
  ]);
  const codeSec = wasmSection(10, [
    2,
    ...encU32(bodyF32.length),
    ...bodyF32,
    ...encU32(bodyI8_64.length),
    ...bodyI8_64,
  ]);
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...exportSec,
    ...codeSec,
  ]);
}

interface WasmModuleLike {
  readonly __brand?: "WasmModule";
}

interface WasmMemoryLike {
  readonly buffer: ArrayBuffer;
}

interface WasmInstanceLike {
  readonly exports: Record<string, unknown>;
}

interface WasmNamespaceLike {
  validate(bytes: Uint8Array): boolean;
  Module: new (bytes: Uint8Array) => WasmModuleLike;
  Memory: new (descriptor: { initial: number; maximum?: number }) => WasmMemoryLike;
  Instance: new (
    module: WasmModuleLike,
    importObject?: Record<string, Record<string, unknown>>,
  ) => WasmInstanceLike;
}

function getWebAssemblyNamespace(): WasmNamespaceLike | null {
  const ns = (globalThis as { WebAssembly?: WasmNamespaceLike }).WebAssembly;
  if (!ns || typeof ns.validate !== "function" || typeof ns.Module !== "function") {
    return null;
  }
  return ns;
}

let cachedWasmModule: WasmModuleLike | null | undefined;

export function getWasmSimdModule(): WasmModuleLike | null {
  if (cachedWasmModule !== undefined) {
    return cachedWasmModule;
  }
  const wasm = getWebAssemblyNamespace();
  if (!wasm) {
    cachedWasmModule = null;
    return null;
  }
  try {
    const bytes = buildSimdDotModuleBytes();
    if (!wasm.validate(bytes)) {
      cachedWasmModule = null;
      return null;
    }
    const mod = new wasm.Module(bytes);
    cachedWasmModule = mod;
    return mod;
  } catch {
    cachedWasmModule = null;
    return null;
  }
}

export interface WasmSimdScannerHandle {
  readonly simdEnabled: boolean;
  readonly memoryBytes: number;
  readonly dim: number;
  readonly capacity: number;
  count: number;
  readonly ids: Int32Array;
  readonly scales: Float32Array;
  getInt8View(): Int8Array;
  getFloat32View(): Float32Array;
  scanTopKInt8(queryUnit: Float32Array, k: number): VectorSearchHit[];
  scanTopKFloat32(queryUnit: Float32Array, k: number): VectorSearchHit[];
}

export function createWasmSimdVectorIndex(params: {
  mode: "int8" | "float32";
  dim: number;
  capacity: number;
}): WasmSimdScannerHandle {
  const { mode, dim, capacity } = params;
  const safeDim = dim > 0 ? dim : 0;
  const safeCapacity = capacity > 0 ? capacity : 0;
  const wasmModule = getWasmSimdModule();
  const canUseWasm =
    wasmModule !== null &&
    safeDim > 0 &&
    safeCapacity > 0 &&
    ((mode === "int8" && safeDim % 64 === 0) || (mode === "float32" && safeDim % 4 === 0));

  const ids = new Int32Array(safeCapacity);
  const scales = new Float32Array(safeCapacity);

  if (!canUseWasm) {
    const fallbackF32 =
      mode === "float32" ? new Float32Array(safeCapacity * safeDim) : new Float32Array(0);
    const fallbackI8 = mode === "int8" ? new Int8Array(safeCapacity * safeDim) : new Int8Array(0);
    const handle: WasmSimdScannerHandle = {
      simdEnabled: false,
      memoryBytes: fallbackF32.byteLength + fallbackI8.byteLength,
      dim: safeDim,
      capacity: safeCapacity,
      count: 0,
      ids,
      scales,
      getInt8View: () => fallbackI8,
      getFloat32View: () => fallbackF32,
      scanTopKInt8(queryUnit, k) {
        if (handle.count > safeCapacity) {
          throw new RangeError(
            `Vector count (${handle.count}) exceeds index capacity (${safeCapacity}).`,
          );
        }
        if (safeDim <= 0 || handle.count <= 0 || k <= 0) {
          return [];
        }
        return scanTopKInt8({
          vectors: fallbackI8,
          scales,
          dim: safeDim,
          count: handle.count,
          queryUnit,
          k,
          ids,
        });
      },
      scanTopKFloat32(queryUnit, k) {
        if (handle.count > safeCapacity) {
          throw new RangeError(
            `Vector count (${handle.count}) exceeds index capacity (${safeCapacity}).`,
          );
        }
        if (safeDim <= 0 || handle.count <= 0 || k <= 0) {
          return [];
        }
        return scanTopKFloat32({
          vectors: fallbackF32,
          dim: safeDim,
          count: handle.count,
          queryUnit,
          k,
          ids,
        });
      },
    };
    return handle;
  }

  const queryBytes = Math.max(64, safeDim * 4);
  const outOffset = Math.ceil(queryBytes / 64) * 64;
  const outBytes = Math.max(64, safeCapacity * 4);
  const matrixOffset = Math.ceil((outOffset + outBytes) / 64) * 64;
  const matrixBytes = safeCapacity * safeDim * (mode === "float32" ? 4 : 1);
  const totalBytes = matrixOffset + matrixBytes;
  const pages = Math.max(1, Math.ceil(totalBytes / 65_536));

  const wasm = getWebAssemblyNamespace();
  const memory = new wasm!.Memory({ initial: pages, maximum: Math.max(pages, 65_536) });
  const instance = new wasm!.Instance(wasmModule, { env: { memory } });
  const batchDotF32 = instance.exports.batch_dot_f32 as (
    matPtr: number,
    qPtr: number,
    count: number,
    dim: number,
    outPtr: number,
  ) => void;
  const batchDotI8 = instance.exports.batch_dot_i8_64 as (
    matPtr: number,
    qPtr: number,
    count: number,
    dim: number,
    outPtr: number,
  ) => void;

  const queryF32View = new Float32Array(memory.buffer, 0, safeDim);
  const queryI8View = new Int8Array(memory.buffer, 0, safeDim);
  const outF32View = new Float32Array(memory.buffer, outOffset, safeCapacity);
  const outI32View = new Int32Array(memory.buffer, outOffset, safeCapacity);
  const matrixI8View =
    mode === "int8"
      ? new Int8Array(memory.buffer, matrixOffset, safeCapacity * safeDim)
      : new Int8Array(0);
  const matrixF32View =
    mode === "float32"
      ? new Float32Array(memory.buffer, matrixOffset, safeCapacity * safeDim)
      : new Float32Array(0);

  const handle: WasmSimdScannerHandle = {
    simdEnabled: true,
    memoryBytes: memory.buffer.byteLength,
    dim: safeDim,
    capacity: safeCapacity,
    count: 0,
    ids,
    scales,
    getInt8View: () => matrixI8View,
    getFloat32View: () => matrixF32View,
    scanTopKInt8(queryUnit, k) {
      if (handle.count > safeCapacity) {
        throw new RangeError(
          `Vector count (${handle.count}) exceeds index capacity (${safeCapacity}).`,
        );
      }
      if (safeDim <= 0 || handle.count <= 0 || k <= 0) {
        return [];
      }
      const querySlice = queryUnit.length > safeDim ? queryUnit.subarray(0, safeDim) : queryUnit;
      const { quantized: qInt8, scale: qScale } = quantizeFloat32ToInt8Symmetric(querySlice);
      queryI8View.fill(0);
      queryI8View.set(qInt8);
      batchDotI8(matrixOffset, 0, handle.count, safeDim, outOffset);
      const heap = new FixedTopKHeap(Math.min(k, handle.count));
      const count = handle.count;
      for (let i = 0; i < count; i += 1) {
        const score = outI32View[i]! * qScale * scales[i]!;
        if (score > heap.minScore) {
          heap.push(ids[i]!, score);
        }
      }
      return heap.toSortedDescending();
    },
    scanTopKFloat32(queryUnit, k) {
      if (handle.count > safeCapacity) {
        throw new RangeError(
          `Vector count (${handle.count}) exceeds index capacity (${safeCapacity}).`,
        );
      }
      if (safeDim <= 0 || handle.count <= 0 || k <= 0) {
        return [];
      }
      const querySlice = queryUnit.length > safeDim ? queryUnit.subarray(0, safeDim) : queryUnit;
      queryF32View.fill(0);
      queryF32View.set(querySlice);
      batchDotF32(matrixOffset, 0, handle.count, safeDim, outOffset);
      const heap = new FixedTopKHeap(Math.min(k, handle.count));
      const count = handle.count;
      for (let i = 0; i < count; i += 1) {
        const score = outF32View[i]!;
        if (score > heap.minScore) {
          heap.push(ids[i]!, score);
        }
      }
      return heap.toSortedDescending();
    },
  };
  return handle;
}
