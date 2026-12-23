import type { Highs } from 'highs';
import highsLoader from 'highs';
import wasmUrl from 'highs/runtime?url';
import {
  followMarket,
  type KernelCallbacks,
  stageAfterEarly,
  stageAfterRefine,
  stageFinishMip,
  stageRefine,
  stageStart,
  stageStartResidual,
  warmKernel,
  workerChunk,
  workerClear,
  workerLoadMarket,
  workerLoadModes,
  workerLoadTree,
  workerRound,
} from './bridge';
import { FOLLOWER, runJob, type StagedReply, type WorkerMessage, type WorkerResponse } from './solve';

// Every request waits for the warm-up. If it fails, each request fails, so
// the pool terminates this worker instead of reusing a broken instance.
// Followers never build the general model, so they skip HiGHS.
let resolvedHighs: Highs | undefined;
let isReady = false;
let initError: unknown;

const ready = (async () => {
  const highs = self.name === FOLLOWER ? undefined : highsLoader({ locateFile: () => wasmUrl });
  warmKernel();
  resolvedHighs = highs && (await highs);
  isReady = true;
})().catch((err) => {
  initError = err;
  isReady = true;
});

const post = (response: WorkerResponse | StagedReply, transfer?: Transferable[]) => {
  if (transfer && transfer.length > 0) self.postMessage(response, { transfer });
  else self.postMessage(response);
};

const ignore = () => undefined;

function callbacks(highs: Highs | undefined, reportFloor: boolean): KernelCallbacks {
  return {
    highs,
    incumbent: (pairs, cost) => post({ _tag: 'Pairs', pairs: Array.from(pairs), cost }),
    floor: reportFloor ? (cents) => post({ _tag: 'Floor', cents }) : ignore,
  };
}

function dispatch(message: WorkerMessage, highs: Highs | undefined): void {
  try {
    switch (message._tag) {
      case 'Solve': {
        const proven = runJob(highs, message, (event) => post(event), message.team);
        post({ _tag: 'Done', proven });
        return;
      }
      case 'Follow': {
        followMarket(message.team, {
          incumbent: (pairs) => post({ _tag: 'Pairs', pairs: Array.from(pairs) }),
          floor: ignore,
        });
        post({ _tag: 'Done', proven: false });
        return;
      }
      case 'StageStart': {
        const res = stageStart(message.words, message.start, message.deadline, message.workers, callbacks(highs, true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageRefine': {
        stageRefine(message.deadline, callbacks(highs, true));
        post({ _tag: 'RefineDone' });
        return;
      }
      case 'StageAfterRefine': {
        const res = stageAfterRefine(message.best, message.deadline, callbacks(highs, true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageStartResidual': {
        const res = stageStartResidual(message.best, message.deadline, callbacks(highs, true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageAfterEarly': {
        const res = stageAfterEarly(message.best, message.deadline, callbacks(highs, true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageFinishMip': {
        const proven = stageFinishMip(message.best, message.deadline, callbacks(highs, true));
        post({ _tag: 'MipDone', proven });
        return;
      }
      case 'LoadMarket': {
        workerLoadMarket(message.market);
        if (message.modes) workerLoadModes(message.modes);
        if (message.tree) workerLoadTree(message.tree);
        return;
      }
      case 'LoadModes': {
        workerLoadModes(message.modes);
        return;
      }
      case 'LoadTree': {
        workerLoadTree(message.tree);
        return;
      }
      case 'RunRound': {
        const best = workerRound(message.k, message.best, message.deadline, callbacks(undefined, false));
        post({ _tag: 'RoundDone', best });
        return;
      }
      case 'RunChunk': {
        const res = workerChunk(message.input, message.best, message.deadline, message.quantumMs, callbacks(undefined, false));
        post({ _tag: 'ChunkDone', ok: res.ok, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'Clear': {
        workerClear();
        return;
      }
    }
  } catch (err) {
    post({ _tag: 'Failed', message: err instanceof Error ? err.message : String(err) });
  }
}

// Preserve strict FIFO ordering while cold startup is still completing,
// then execute messages synchronously on warm workers with zero Promise overhead.
let bootQueue: Promise<void> = ready;

self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const message = event.data;
  if (isReady) {
    if (initError) {
      post({ _tag: 'Failed', message: initError instanceof Error ? initError.message : String(initError) });
      return;
    }
    dispatch(message, resolvedHighs);
    return;
  }
  bootQueue = bootQueue.then(() => {
    if (initError) {
      post({ _tag: 'Failed', message: initError instanceof Error ? initError.message : String(initError) });
      return;
    }
    dispatch(message, resolvedHighs);
  });
};
