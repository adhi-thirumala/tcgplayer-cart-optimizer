import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock, solveMarket } from './bridge';
import { type MessageTeamStats, type MsgWorker, runMessageTeam } from './msg-team';
import type { StagedMessage, StagedReply } from './solve';
import { createTeam } from './team';

// Followers run scripts/bench-follower.ts on plain Node threads: Node strips
// the types, and this resolver adds the `.ts` that Vite adds for the tests.
const follower = new URL('../../scripts/bench-follower.ts', import.meta.url).href;
const boot = `
const { registerHooks } = require('node:module');
const { existsSync } = require('node:fs');
const { fileURLToPath } = require('node:url');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {
      const url = new URL(specifier + '.ts', context.parentURL).href;
      if (existsSync(fileURLToPath(url))) return next(url, context);
    }
    return next(specifier, context);
  },
});
import(${JSON.stringify(follower)});`;

const FOLLOWERS = 3;
let followers: Worker[] = [];
let msgLeader: Worker;

function spawnNodeWorker(): Promise<Worker> {
  const { promise, resolve } = Promise.withResolvers<Worker>();
  const worker = new Worker(boot, { eval: true, execArgv: ['--no-warnings'] });
  worker.once('message', () => resolve(worker));
  return promise;
}

function adaptNodeWorker(worker: Worker): MsgWorker {
  let msgHandler: ((reply: StagedReply) => void) | null = null;
  let errHandler: ((err: Error) => void) | null = null;
  return {
    send(message: StagedMessage, transfer?: Transferable[]) {
      if (transfer && transfer.length > 0) worker.postMessage(message, transfer as unknown as ArrayBuffer[]);
      else worker.postMessage(message);
    },
    setHandlers(onMessage: (reply: StagedReply) => void, onError: (message: string) => void) {
      msgHandler = onMessage;
      errHandler = (err: Error) => onError(err.message);
      worker.on('message', msgHandler);
      worker.on('error', errHandler);
    },
    clearHandlers() {
      if (msgHandler) worker.off('message', msgHandler);
      if (errHandler) worker.off('error', errHandler);
      msgHandler = null;
      errHandler = null;
    },
  };
}

beforeAll(async () => {
  const all = await Promise.all(Array.from({ length: FOLLOWERS + 1 }, () => spawnNodeWorker()));
  msgLeader = all[0]!;
  followers = all.slice(1);
}, 60_000);

afterAll(() => Promise.all([msgLeader, ...followers].map((worker) => worker.terminate())));

/** A packed market shaped like a real cart (see `packed.rs`): most shops ship free from $5. */
function market(seed: number, reqs: number, shops: number, limit: number) {
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const rows = 20 * shops;
  const words = new Int32Array(5 + reqs + 3 * shops + 5 * rows);
  words.set([reqs, shops, limit, rows, 0]);
  let j = 5;
  for (let r = 0; r < reqs; r++) words[j++] = [1, 2, 1, 2, 4][r % 5]!;
  for (let s = 0; s < shops; s++, j += 3) words.set(random() < 0.2 ? [149, 149, 0] : [149, 0, 500], j);
  const base = Array.from({ length: reqs }, () => 5 + random() ** 4 * 225);
  const markup = Array.from({ length: shops }, () => random() ** 2);
  for (let i = 0; i < rows; i++, j += 5) {
    const req = Math.floor(reqs * random());
    const shop = i < shops ? i : Math.floor(shops * random() ** 3);
    const price = Math.round(base[req]! * (1 + markup[shop]! + random() * 0.65) + 35 * random() ** 2);
    words.set([shop, req, price, 1 + Math.floor(6 * random() ** 3), i], j);
  }
  return words;
}

/** The cost of (row, quantity) pairs in `words`. */
function cost(words: Int32Array, pairs: ArrayLike<number>) {
  const [reqs = 0, shops = 0] = words;
  const rules = 5 + reqs;
  const rows = rules + 3 * shops;
  const subtotal = new Map<number, number>();
  for (let k = 0; k < pairs.length; k += 2) {
    const at = rows + 5 * pairs[k]!;
    subtotal.set(words[at]!, (subtotal.get(words[at]!) ?? 0) + words[at + 2]! * pairs[k + 1]!);
  }
  let total = 0;
  for (const [shop, sub] of subtotal) {
    const [under = 0, over = 0, target = 0] = words.subarray(rules + 3 * shop, rules + 3 * shop + 3);
    total += sub + (target > 0 && sub >= target ? over : under);
  }
  return total;
}

function solo(words: Int32Array) {
  let best = Infinity;
  const proven = solveMarket(words, -1, Infinity, { incumbent: (p) => (best = Math.min(best, cost(words, p))), floor: () => undefined });
  return { proven, best };
}

/** Like `solveInWorker`: the result counts once every follower is done. */
async function team(words: Int32Array, deadline: number) {
  let best = Infinity;
  const buffer = createTeam(words, FOLLOWERS, -1);
  const done = Promise.all(followers.map((worker) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const listen = (data: number[] | 'done') => {
      if (data !== 'done') return void (best = Math.min(best, cost(words, data)));
      worker.off('message', listen);
      resolve();
    };
    worker.on('message', listen);
    worker.postMessage(buffer);
    return promise;
  }));
  const proven = solveMarket(words, -1, deadline, { incumbent: (p) => (best = Math.min(best, cost(words, p))), floor: () => undefined }, buffer);
  await done;
  // Header field 1 (team.ts NEWS) is four times the posts: the market, each job, the stop.
  return { proven, best, shared: new Int32Array(buffer, 0, 2)[1]! >> 2 > 2 };
}

describe('solver team', () => {
  it('proves the same optimum as one thread, and never a worse plan when cut short', async () => {
    let shared = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const words = market(seed, 50 + 5 * (seed % 4), 120 + 40 * (seed % 3), seed % 4 === 0 ? 6 : 0x7fffffff);
      const alone = solo(words);
      const together = await team(words, Infinity);
      expect(together.proven, `seed ${seed}`).toBe(alone.proven);
      if (alone.proven) expect(together.best, `seed ${seed}`).toBe(alone.best);
      if (together.shared) shared++;
      for (const ms of [1, 5, 15]) {
        const cut = await team(words, clock() + ms);
        if (cut.proven && alone.proven) expect(cut.best, `seed ${seed} after ${ms} ms`).toBe(alone.best);
      }
    }
    // Large markets go to the team; the rest is solved by the leader alone.
    expect(shared).toBeGreaterThan(0);
  }, 120_000);

  it('message-passing team (non-SAB / Firefox path) proves exact optima across seeds, tight deadlines, forced splits, and cancellation', async () => {
    const stats: MessageTeamStats = { stages: 0, chunks: 0, splits: 0 };
    const runMsg = async (words: Int32Array<ArrayBuffer>, deadline: number, quantumMs?: number, signal?: AbortSignal) => {
      let best = Infinity;
      const copy = words.slice();
      const proven = await runMessageTeam(
        adaptNodeWorker(msgLeader),
        followers.map(adaptNodeWorker),
        { _tag: 'Solve', words: copy, start: -1, timeLimitSec: 60 },
        (ev) => {
          if (ev._tag === 'Pairs') best = Math.min(best, cost(words, ev.pairs));
        },
        { deadline, quantumMs, signal, stats },
      );
      return { proven, best };
    };

    for (let seed = 1; seed <= 8; seed++) {
      const words = market(seed, 50 + 5 * (seed % 4), 120 + 40 * (seed % 3), seed % 4 === 0 ? 6 : 0x7fffffff);
      const alone = solo(words);
      // Default adaptive quantum
      const together = await runMsg(words, Infinity);
      expect(together.proven, `msg seed ${seed}`).toBe(alone.proven);
      if (alone.proven) expect(together.best, `msg seed ${seed}`).toBe(alone.best);
      // Aggressive tiny quantum to exercise multi-level chunk & leaf splitting
      if (seed <= 3) {
        const splitRun = await runMsg(words, Infinity, 0.1);
        expect(splitRun.proven, `msg split seed ${seed}`).toBe(alone.proven);
        if (alone.proven) expect(splitRun.best, `msg split seed ${seed}`).toBe(alone.best);
      }
      // Tight deadlines must never claim a worse optimum
      for (const ms of [1, 5, 15]) {
        const cut = await runMsg(words, clock() + ms);
        if (cut.proven && alone.proven) expect(cut.best, `msg seed ${seed} after ${ms} ms`).toBe(alone.best);
      }
    }
    expect(stats.stages).toBeGreaterThan(0);
    expect(stats.chunks).toBeGreaterThan(0);
    expect(stats.splits).toBeGreaterThan(0);

    // Mid-solve cancellation must reject promptly with zero late events.
    const abortable = await Promise.all(Array.from({ length: 2 }, () => spawnNodeWorker()));
    try {
      const words = market(1, 65, 200, 0x7fffffff);
      const controller = new AbortController();
      let late = 0;
      let abortedAt = false;
      const promise = runMessageTeam(
        adaptNodeWorker(abortable[0]!),
        [adaptNodeWorker(abortable[1]!)],
        { _tag: 'Solve', words: words.slice(), start: -1, timeLimitSec: 60 },
        () => {
          if (abortedAt) {
            late++;
            return;
          }
          abortedAt = true;
          controller.abort();
        },
        { signal: controller.signal, quantumMs: 0.2 },
      );
      await expect(promise).rejects.toThrow('Aborted');
      await Promise.all(abortable.map((w) => w.terminate()));
      expect(abortedAt).toBe(true);
      expect(late).toBe(0);
    } finally {
      await Promise.all(abortable.map((w) => w.terminate()));
    }
  }, 120_000);
});
