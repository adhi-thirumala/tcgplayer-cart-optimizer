import type { Highs } from 'highs';
import binary from './binary';
import { Crew } from './team';

interface Kernel {
  memory: WebAssembly.Memory;
  allocate(n: number): number;
  release(ptr: number, n: number): void;
  solve(ptr: number, n: number, start: number, deadline: number): number;
  follow(): void;
  stage_start(ptr: number, n: number, start: number, deadline: number, workers: number): number;
  stage_refine(deadline: number): number;
  stage_after_refine(best: number, deadline: number): number;
  stage_start_residual(best: number, deadline: number): number;
  stage_after_early(best: number, deadline: number): number;
  stage_finish_mip(best: number, deadline: number): number;
  worker_load_market(ptr: number, n: number): void;
  worker_load_modes(ptr: number, n: number): void;
  worker_load_tree(ptr: number, n: number): void;
  worker_round(k: number, best: number, deadline: number): number;
  worker_chunk(ptr: number, n: number, best: number, deadline: number, quantumMs: number): number;
  worker_clear(): void;
  out_ptr(): number;
  out_len(): number;
}

export interface KernelCallbacks {
  /** The general model's solver; without it, a solve that needs the model ends unproven. */
  readonly highs?: Highs;
  /** A better plan as (listing index, quantity) pairs. The view is valid only during the call. */
  readonly incumbent: (pairs: ArrayLike<number>, cost?: number) => void;
  /** A proven lower bound on the optimum, in cents. */
  readonly floor: (cents: number) => void;
}

// One synchronous instance per thread. Rust only lends typed views to the
// host during a callback; never retain a view across a growing allocation.
let instance: Kernel | undefined;
let current: KernelCallbacks | undefined;
/** The team of the running call, if any. */
let crew: Crew | undefined;

/** Milliseconds on a clock every worker shares: team members compare deadlines. */
export const clock = () => performance.timeOrigin + performance.now();

export function kernel(): Kernel {
  if (instance) return instance;
  const bytes = Uint8Array.from(atob(binary), (c) => c.charCodeAt(0));
  const host = {
    clock,
    progress: (floor: number) => current!.floor(floor),
    // Team members forward only plans that beat the whole team's.
    incumbent: (ptr: number, n: number, cost: number) => {
      if (!crew || crew.improve(cost)) current!.incumbent(new Uint32Array(instance!.memory.buffer, ptr, n), cost);
    },
    milp,
    shared: () => crew?.best() ?? 0x7fffffff,
    followers: () => crew?.followers ?? 0,
    post_market: (ptr: number, len: number) => crew!.introduce(ptr, len),
    market_len: () => crew!.marketLength(),
    read_market: (ptr: number) => crew!.readMarket(ptr),
    publish: (ptr: number, len: number, paths: number, size: number, slopes: number, sellers: number) =>
      crew!.publish(ptr, len, paths, size, slopes, sellers),
    join: () => crew!.join(),
    next: () => crew!.next(),
    fetch: (ptr: number) => crew!.fetch(ptr),
    finish: () => crew!.finish(),
    starving: () => crew!.starving(),
    donate: (path: number, len: number, slopes: number, sellers: number, part: number, size: number) =>
      crew!.donate(path, len, slopes, sellers, part, size),
    steal: (path: number, slopes: number, part: number) => crew!.steal(path, slopes, part),
    resolve: (done: number) => crew!.resolve(done),
  };
  instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { host }).exports as unknown as Kernel;
  return instance;
}

/** Prepare and solve a packed market in one call. `start` is the cost in cents
 * of a complete plan the caller already holds, or -1; `deadline` is on `clock`.
 * With a `team` (see `createTeam`) this thread leads it and releases its
 * followers when done. True when proven optimal. */
export function solveMarket(
  words: Int32Array,
  start: number,
  deadline: number,
  callbacks: KernelCallbacks,
  team?: SharedArrayBuffer,
): boolean {
  const k = kernel();
  const ptr = k.allocate(words.length);
  const lead = team && new Crew(team, () => k.memory.buffer);
  try {
    new Int32Array(k.memory.buffer, ptr, words.length).set(words);
    current = callbacks;
    // Exact sub-cent prices are checked per plan on this thread (`solver/src/rounded.rs`).
    crew = words[4] ? undefined : lead;
    return k.solve(ptr, words.length, start, deadline) === 1;
  } finally {
    lead?.stop();
    crew = undefined;
    current = undefined;
    k.release(ptr, words.length);
  }
}

/** Help the leader of `team` until it finishes its solve. Only incumbents are reported. */
export function followMarket(team: SharedArrayBuffer, callbacks: KernelCallbacks): void {
  const k = kernel();
  try {
    current = callbacks;
    crew = new Crew(team, () => k.memory.buffer);
    k.follow();
  } finally {
    crew = undefined;
    current = undefined;
  }
}

function readOut(k: Kernel): Int32Array<ArrayBuffer> {
  const len = k.out_len();
  if (len === 0) return new Int32Array(0);
  return new Int32Array(k.memory.buffer, k.out_ptr(), len).slice();
}

function withWords<T>(k: Kernel, words: Int32Array, fn: (ptr: number, len: number) => T): T {
  const ptr = k.allocate(words.length);
  try {
    new Int32Array(k.memory.buffer, ptr, words.length).set(words);
    return fn(ptr, words.length);
  } finally {
    k.release(ptr, words.length);
  }
}

export const STAGE_DONE_UNPROVEN = 0;
export const STAGE_DONE_PROVEN = 1;
export const STAGE_REFINE = 2;
export const STAGE_ROUND = 3;
export const STAGE_RESIDUAL = 4;

export function stageStart(
  words: Int32Array,
  start: number,
  deadline: number,
  workers: number,
  callbacks: KernelCallbacks,
): { readonly status: number; readonly out: Int32Array<ArrayBuffer> } {
  const k = kernel();
  return withWords(k, words, (ptr, len) => {
    try {
      current = callbacks;
      const status = k.stage_start(ptr, len, start, deadline, workers);
      return { status, out: status >= STAGE_REFINE ? readOut(k) : new Int32Array(0) };
    } finally {
      current = undefined;
    }
  });
}

export function stageRefine(deadline: number, callbacks: KernelCallbacks): number {
  const k = kernel();
  try {
    current = callbacks;
    return k.stage_refine(deadline);
  } finally {
    current = undefined;
  }
}

export function stageAfterRefine(
  best: number,
  deadline: number,
  callbacks: KernelCallbacks,
): { readonly status: number; readonly out: Int32Array<ArrayBuffer> } {
  const k = kernel();
  try {
    current = callbacks;
    const status = k.stage_after_refine(best, deadline);
    return { status, out: status >= STAGE_REFINE ? readOut(k) : new Int32Array(0) };
  } finally {
    current = undefined;
  }
}

export function stageStartResidual(
  best: number,
  deadline: number,
  callbacks: KernelCallbacks,
): { readonly status: number; readonly out: Int32Array<ArrayBuffer> } {
  const k = kernel();
  try {
    current = callbacks;
    const status = k.stage_start_residual(best, deadline);
    return { status, out: status >= STAGE_REFINE ? readOut(k) : new Int32Array(0) };
  } finally {
    current = undefined;
  }
}

export function stageAfterEarly(
  best: number,
  deadline: number,
  callbacks: KernelCallbacks,
): { readonly status: number; readonly out: Int32Array<ArrayBuffer> } {
  const k = kernel();
  try {
    current = callbacks;
    const status = k.stage_after_early(best, deadline);
    return { status, out: status >= STAGE_REFINE ? readOut(k) : new Int32Array(0) };
  } finally {
    current = undefined;
  }
}

export function stageFinishMip(best: number, deadline: number, callbacks: KernelCallbacks): boolean {
  const k = kernel();
  try {
    current = callbacks;
    return k.stage_finish_mip(best, deadline) === 1;
  } finally {
    current = undefined;
  }
}

export function workerLoadMarket(words: Int32Array): void {
  const k = kernel();
  withWords(k, words, (ptr, len) => k.worker_load_market(ptr, len));
}

export function workerLoadModes(words: Int32Array): void {
  const k = kernel();
  withWords(k, words, (ptr, len) => k.worker_load_modes(ptr, len));
}

export function workerLoadTree(words: Int32Array): void {
  const k = kernel();
  withWords(k, words, (ptr, len) => k.worker_load_tree(ptr, len));
}

export function workerRound(kIndex: number, best: number, deadline: number, callbacks: KernelCallbacks): number {
  const k = kernel();
  try {
    current = callbacks;
    return k.worker_round(kIndex, best, deadline);
  } finally {
    current = undefined;
  }
}

export function workerChunk(
  input: Int32Array,
  best: number,
  deadline: number,
  quantumMs: number,
  callbacks: KernelCallbacks,
): { readonly ok: boolean; readonly out: Int32Array<ArrayBuffer> } {
  const k = kernel();
  return withWords(k, input, (ptr, len) => {
    try {
      current = callbacks;
      const ok = k.worker_chunk(ptr, len, best, deadline, quantumMs) === 1;
      return { ok, out: readOut(k) };
    } finally {
      current = undefined;
    }
  });
}

export function workerClear(): void {
  kernel().worker_clear();
}

/**
 * Browsers compile WebAssembly lazily and optimize only code that has run for
 * a while, so a cold first solve takes about twice as long. Solving a small
 * deterministic market shaped like a real cart (40 cards, 300 shops, free
 * shipping at $5) while the listings are still downloading pays that cost early.
 */
export function warmKernel(): void {
  const reqs = 40;
  const shops = 300;
  const rows = 3600;
  let seed = 7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const words = new Int32Array(5 + reqs + 3 * shops + 5 * rows);
  words.set([reqs, shops, 0x7fffffff, rows, 0]);
  let j = 5;
  for (let r = 0; r < reqs; r++) words[j++] = [1, 2, 1, 2, 4][r % 5]!;
  for (let s = 0; s < shops; s++, j += 3) words.set(random() < 0.2 ? [149, 149, 0] : [149, 0, 500], j);
  const base = Array.from({ length: reqs }, () => 5 + random() ** 4 * 225);
  for (let i = 0; i < rows; i++, j += 5) {
    const req = Math.floor(reqs * random());
    const shop = i < shops ? i : Math.floor(shops * random() ** 3);
    words.set([shop, req, Math.round(base[req]! * (1 + random() ** 2 + random() * 0.65)), 1 + Math.floor(6 * random() ** 3), i], j);
  }
  const ignore = () => undefined;
  for (let i = 0; i < 3; i++) solveMarket(words, -1, clock() + 500, { incumbent: ignore, floor: ignore });
}

// Compact fallback: Rust constructs the complete integer model; this adapter
// supplies the existing WebAssembly HiGHS runtime, including live incumbents.
function milp(
  numCols: number,
  numRows: number,
  nnz: number,
  costs: number,
  caps: number,
  lo: number,
  hi: number,
  starts: number,
  indices: number,
  values: number,
  bought: number,
  takes: number,
  most: number,
  seconds: number,
): number {
  const { highs, incumbent, floor } = current!;
  if (!highs) return NaN;
  const { objectiveSense, variableType, modelStatus, solutionStatus, callbackType } = highs.constants;
  const buffer = instance!.memory.buffer;
  const ends = new Int32Array(buffer, bought, numCols + 1);
  const bundle = new Int32Array(buffer, takes, 2 * ends[numCols]!);
  const candidate = (solution: Float64Array) => {
    const pairs: number[] = [];
    for (let j = 0; j < numCols; j++) {
      const units = Math.round(solution[j]!);
      if (units > 0) for (let k = 2 * ends[j]!; k < 2 * ends[j + 1]!; k += 2) pairs.push(bundle[k]!, units * bundle[k + 1]!);
    }
    if (pairs.length > 0) incumbent(pairs);
  };
  return highs.withModel(
    {
      numCols,
      numRows,
      sense: objectiveSense.minimize,
      offset: 0,
      colCost: new Float64Array(buffer, costs, numCols),
      colLower: new Float64Array(numCols),
      colUpper: new Float64Array(buffer, caps, numCols),
      rowLower: new Float64Array(buffer, lo, numRows),
      rowUpper: new Float64Array(buffer, hi, numRows),
      matrix: {
        format: 'csc',
        numCols,
        numRows,
        starts: new Int32Array(buffer, starts, numCols + 1),
        indices: new Int32Array(buffer, indices, nnz),
        values: new Float64Array(buffer, values, nnz),
      },
      integrality: new Int32Array(numCols).fill(variableType.integer),
    },
    (model) => {
      model.options.set({ output_flag: false, mip_rel_gap: 0, mip_abs_gap: 0 });
      if (Number.isFinite(seconds)) model.options.set('time_limit', seconds);
      const result = model.run({
        [callbackType.mipImprovingSolution]: ({ data }) => {
          if (data.mip_solution) candidate(data.mip_solution);
        },
        [callbackType.mipLogging]: ({ data }) => {
          const bound = data.mip_dual_bound;
          if (bound !== undefined && bound >= 0 && bound <= most) floor(bound);
        },
      });
      if (model.info.get('primal_solution_status') === solutionStatus.feasible) candidate(model.getSolution().colValue);
      return result.modelStatus === modelStatus.optimal ? Number(model.info.get('objective_function_value')) : NaN;
    },
  );
}
