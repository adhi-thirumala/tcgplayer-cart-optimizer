import {
  clock,
  STAGE_DONE_PROVEN,
  STAGE_DONE_UNPROVEN,
  STAGE_REFINE,
  STAGE_RESIDUAL,
  STAGE_ROUND,
} from './bridge';
import type { KernelEvent, SolveJob, StagedMessage, StagedReply } from './solve';

export interface MsgWorker {
  send(message: StagedMessage, transfer?: Transferable[]): void;
  setHandlers(onMessage: (reply: StagedReply) => void, onError: (message: string) => void): void;
  clearHandlers(): void;
}

export interface MessageTeamStats {
  stages: number;
  chunks: number;
  splits: number;
}

const f64Buf = new ArrayBuffer(8);
const f64I32 = new Int32Array(f64Buf);
const f64View = new Float64Array(f64Buf);

function readF64(words: Int32Array, offset: number): number {
  f64I32[0] = words[offset]!;
  f64I32[1] = words[offset + 1]!;
  return f64View[0]!;
}

/** Precompute cumulative minimum spend (`sum(fee + target)`) for each prefix of encoded `modes`. */
function prefixMinSpends(modes: Int32Array): number[] {
  const count = modes[0] ?? 0;
  const spends = new Array<number>(count);
  let acc = 0;
  let p = 1;
  for (let k = 0; k < count; k++) {
    // Mode layout: shop, fee, target, slopeLo, slopeHi
    acc += modes[p + 1]! + modes[p + 2]!;
    spends[k] = acc;
    p += 5;
  }
  return spends;
}

interface WorkerSlot {
  readonly worker: MsgWorker;
  waiter: {
    readonly resolve: (reply: StagedReply) => void;
    readonly reject: (err: Error) => void;
  } | null;
}

interface ChunkItem {
  readonly path: Int32Array;
  readonly part: Int32Array;
}

/**
 * Coordinates a multi-worker solve purely via message passing (no
 * `SharedArrayBuffer` or `Atomics`), enabling parallel solving on Firefox MV2
 * desktop, Firefox Android mobile, and other non-crossOriginIsolated contexts.
 */
export async function runMessageTeam(
  leaderWorker: MsgWorker,
  followerWorkers: readonly MsgWorker[],
  job: SolveJob,
  onEvent: (event: KernelEvent) => void,
  options?: {
    readonly signal?: AbortSignal;
    readonly quantumMs?: number;
    readonly deadline?: number;
    readonly stats?: MessageTeamStats;
  },
): Promise<boolean> {
  const allWorkers = [leaderWorker, ...followerWorkers];
  const deadline = options?.deadline ?? clock() + 1000 * job.timeLimitSec;
  const fixedQuantum = options?.quantumMs;
  const stats = options?.stats;
  let globalBest = job.start < 0 ? 0x7fffffff : job.start;
  let failed: Error | null = null;
  let aborted = options?.signal?.aborted ?? false;
  let followersUsed = false;

  const slots: WorkerSlot[] = allWorkers.map((worker) => ({ worker, waiter: null }));
  const leaderSlot = slots[0]!;
  const followerSlots = slots.slice(1);

  const failAll = (err: Error) => {
    if (failed) return;
    failed = err;
    for (const slot of slots) {
      const w = slot.waiter;
      slot.waiter = null;
      w?.reject(err);
    }
  };

  const onAbort = () => {
    aborted = true;
    failAll(new Error('Aborted'));
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });

  for (const slot of slots) {
    slot.worker.setHandlers(
      (reply) => {
        if (failed || aborted) return;
        if (reply._tag === 'Pairs') {
          if (reply.cost === undefined || reply.cost < globalBest) {
            if (reply.cost !== undefined) globalBest = reply.cost;
            onEvent({ _tag: 'Pairs', pairs: reply.pairs });
          }
          return;
        }
        if (reply._tag === 'Floor') {
          onEvent(reply);
          return;
        }
        if (reply._tag === 'Failed') {
          failAll(new Error(reply.message));
          return;
        }
        const waiter = slot.waiter;
        slot.waiter = null;
        waiter?.resolve(reply);
      },
      (message) => failAll(new Error(message)),
    );
  }

  const ask = <Tag extends StagedReply['_tag']>(
    slot: WorkerSlot,
    message: StagedMessage,
    tag: Tag,
    transfer?: Transferable[],
  ): Promise<Extract<StagedReply, { readonly _tag: Tag }>> => {
    if (failed) return Promise.reject(failed);
    if (aborted) return Promise.reject(new Error('Aborted'));
    const { promise, resolve, reject } = Promise.withResolvers<Extract<StagedReply, { readonly _tag: Tag }>>();
    slot.waiter = {
      resolve: (reply) => {
        if (reply._tag !== tag) reject(new Error(`Expected ${tag} from worker, got ${reply._tag}`));
        else resolve(reply as Extract<StagedReply, { readonly _tag: Tag }>);
      },
      reject,
    };
    slot.worker.send(message, transfer);
    return promise;
  };

  const runRoundPool = async (pool: readonly WorkerSlot[], modes: Int32Array, roundDeadline: number): Promise<void> => {
    const spends = prefixMinSpends(modes);
    let nextK = spends.length - 1;
    let inFlight = 0;
    const { promise, resolve, reject } = Promise.withResolvers<void>();

    const pump = (slot: WorkerSlot) => {
      while (nextK >= 0 && (spends[nextK]! >= globalBest || clock() >= roundDeadline)) {
        nextK--;
      }
      if (nextK < 0 || failed || aborted) {
        if (inFlight === 0) resolve();
        return;
      }
      const k = nextK--;
      inFlight++;
      ask(slot, { _tag: 'RunRound', k, best: globalBest, deadline: roundDeadline }, 'RoundDone').then(
        (res) => {
          inFlight--;
          if (res.best < globalBest) globalBest = res.best;
          pump(slot);
        },
        (err) => {
          inFlight--;
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    };

    for (const slot of pool) pump(slot);
    if (inFlight === 0) resolve();
    await promise;
  };

  const runResidualPool = async (
    pool: readonly WorkerSlot[],
    seeds: ChunkItem[],
    initialSlopes: Int32Array,
    residualDeadline: number,
  ): Promise<boolean> => {
    const partsQueue: ChunkItem[] = [];
    const pathsQueue: ChunkItem[] = [];
    for (const s of seeds) {
      if (s.part.length > 0) partsQueue.push(s);
      else pathsQueue.push(s);
    }
    let pathsHead = 0;
    let latestSlopes = initialSlopes;
    let inFlight = 0;
    let allOk = true;
    const idle: WorkerSlot[] = [];
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();

    const pendingCount = () => partsQueue.length + (pathsQueue.length - pathsHead);
    const popChunk = (): ChunkItem | undefined => {
      if (partsQueue.length > 0) return partsQueue.pop();
      if (pathsHead < pathsQueue.length) {
        const item = pathsQueue[pathsHead++]!;
        if (pathsHead > 64 && pathsHead * 2 >= pathsQueue.length) {
          pathsQueue.splice(0, pathsHead);
          pathsHead = 0;
        }
        return item;
      }
      return undefined;
    };

    const dispatch = () => {
      while (idle.length > 0 && allOk && !failed && !aborted) {
        const item = popChunk();
        if (!item) break;
        if (clock() >= residualDeadline) {
          allOk = false;
          break;
        }
        const slot = idle.pop()!;
        const rem = pendingCount();
        // Split aggressively only when the queue is running dry so stragglers feed idle workers;
        // while plenty of seeds remain, use an 8 ms quantum to avoid premature stack teardown
        // while still refreshing `globalBest` regularly on deep trees.
        const quantumMs =
          fixedQuantum !== undefined ? fixedQuantum : rem === 0 ? 2.5 : rem < pool.length ? 4 : 8;
        const slopesWords = latestSlopes.length;
        const input = new Int32Array(3 + item.path.length + slopesWords + item.part.length);
        let o = 0;
        input[o++] = item.path.length;
        input.set(item.path, o);
        o += item.path.length;
        input[o++] = slopesWords >> 1;
        input.set(latestSlopes, o);
        o += slopesWords;
        input[o++] = item.part.length;
        input.set(item.part, o);

        inFlight++;
        if (stats) stats.chunks++;
        ask(
          slot,
          { _tag: 'RunChunk', input, best: globalBest, deadline: residualDeadline, quantumMs },
          'ChunkDone',
          [input.buffer],
        ).then(
          (res) => {
            inFlight--;
            if (!res.ok) {
              allOk = false;
            } else {
              const out = res.out;
              let q = 0;
              const bestOut = out[q++]!;
              if (bestOut < globalBest) globalBest = bestOut;
              const slen = out[q++]!;
              if (slen > 0) {
                latestSlopes = out.slice(q, q + 2 * slen);
                q += 2 * slen;
              }
              const chunksN = out[q++]!;
              if (chunksN > 0 && stats) stats.splits += chunksN;
              for (let c = 0; c < chunksN; c++) {
                const plen = out[q++]!;
                const path = out.slice(q, q + plen);
                q += plen;
                const ptlen = out[q++]!;
                const part = ptlen > 0 ? out.slice(q, q + ptlen) : new Int32Array(0);
                q += ptlen;
                if (ptlen > 0) partsQueue.push({ path, part });
                else pathsQueue.push({ path, part });
              }
            }
            idle.push(slot);
            if (!allOk || failed || aborted) {
              if (inFlight === 0) resolve(false);
              return;
            }
            dispatch();
            if (inFlight === 0 && pendingCount() === 0) resolve(allOk);
          },
          (err) => {
            inFlight--;
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      }
      if (inFlight === 0 && (!allOk || pendingCount() === 0)) {
        resolve(allOk);
      }
    };

    // Push in reverse so `idle.pop()` assigns seed #0 to the warm leader first
    // (leader already has `market`, `tree`, and `work.cache` hot and finds incumbents earliest).
    for (let i = pool.length - 1; i >= 0; i--) idle.push(pool[i]!);
    dispatch();
    return await promise;
  };

  try {
    let stage = await ask(
      leaderSlot,
      {
        _tag: 'StageStart',
        words: job.words,
        start: job.start,
        deadline,
        workers: allWorkers.length,
      },
      'Stage',
      [job.words.buffer],
    );

    while (true) {
      if (stage.status === STAGE_DONE_PROVEN) return true;
      if (stage.status === STAGE_DONE_UNPROVEN) return false;
      if (stats) stats.stages++;

      const out = stage.out;
      if (stage.status === STAGE_REFINE) {
        let p = 0;
        const b = out[p++]!;
        if (b < globalBest) globalBest = b;
        const mlen = out[p++]!;
        const market = out.slice(p, p + mlen);
        p += mlen;
        const rlen = out[p++]!;
        const modes = out.slice(p, p + rlen);

        followersUsed = true;
        for (const f of followerSlots) {
          f.worker.send({ _tag: 'LoadMarket', market, modes });
        }
        await Promise.all([
          ask(leaderSlot, { _tag: 'StageRefine', deadline }, 'RefineDone'),
          runRoundPool(followerSlots, modes, deadline),
        ]);
        stage = await ask(leaderSlot, { _tag: 'StageAfterRefine', best: globalBest, deadline }, 'Stage');
        continue;
      }

      if (stage.status === STAGE_ROUND) {
        let p = 0;
        const b = out[p++]!;
        if (b < globalBest) globalBest = b;
        const hasMarket = out[p++]! !== 0;
        let market: Int32Array<ArrayBuffer> | undefined;
        if (hasMarket) {
          const mlen = out[p++]!;
          market = out.slice(p, p + mlen);
          p += mlen;
        }
        const rlen = out[p++]!;
        const modes = out.slice(p, p + rlen);

        followersUsed = true;
        for (const f of followerSlots) {
          if (market) f.worker.send({ _tag: 'LoadMarket', market, modes });
          else f.worker.send({ _tag: 'LoadModes', modes });
        }
        await runRoundPool(slots, modes, deadline);
        stage = await ask(leaderSlot, { _tag: 'StageStartResidual', best: globalBest, deadline }, 'Stage');
        continue;
      }

      if (stage.status === STAGE_RESIDUAL) {
        let p = 0;
        const isEarly = out[p++]! !== 0;
        const b = out[p++]!;
        if (b < globalBest) globalBest = b;
        const residualDeadline = readF64(out, p);
        p += 2;
        const hasMarket = out[p++]! !== 0;
        let market: Int32Array<ArrayBuffer> | undefined;
        if (hasMarket) {
          const mlen = out[p++]!;
          market = out.slice(p, p + mlen);
          p += mlen;
        }
        const tlen = out[p++]!;
        const tree = out.slice(p, p + tlen);
        p += tlen;
        const slen = out[p++]!;
        const slopes = out.slice(p, p + 2 * slen);
        p += 2 * slen;
        const seedsCount = out[p++]!;
        const seeds: ChunkItem[] = [];
        for (let i = 0; i < seedsCount; i++) {
          const plen = out[p++]!;
          const path = out.slice(p, p + plen);
          p += plen;
          const ptlen = out[p++]!;
          const part = ptlen > 0 ? out.slice(p, p + ptlen) : new Int32Array(0);
          p += ptlen;
          seeds.push({ path, part });
        }

        followersUsed = true;
        for (const f of followerSlots) {
          if (market) f.worker.send({ _tag: 'LoadMarket', market, tree });
          else f.worker.send({ _tag: 'LoadTree', tree });
        }

        const proved = await runResidualPool(slots, seeds, slopes, residualDeadline);
        if (proved) return true;
        if (isEarly) {
          stage = await ask(leaderSlot, { _tag: 'StageAfterEarly', best: globalBest, deadline }, 'Stage');
          continue;
        }
        const mip = await ask(leaderSlot, { _tag: 'StageFinishMip', best: globalBest, deadline }, 'MipDone');
        return mip.proven;
      }

      throw new Error(`Unknown solver stage status ${stage.status}`);
    }
  } finally {
    options?.signal?.removeEventListener('abort', onAbort);
    if (!failed && !aborted && followersUsed) {
      for (const slot of slots) slot.worker.send({ _tag: 'Clear' });
    }
    for (const slot of slots) slot.worker.clearHandlers();
  }
}
