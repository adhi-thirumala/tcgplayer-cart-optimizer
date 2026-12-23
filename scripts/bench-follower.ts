/** A worker thread for `bench-solver.ts --threads=N` and `team.test.ts`.
 * Handles both SAB `SharedArrayBuffer` follows and non-SAB `StagedMessage` steps. */
import { parentPort } from 'node:worker_threads';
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
} from '../src/solver/bridge';
import type { StagedMessage, StagedReply } from '../src/solver/solve';

const port = parentPort!;
warmKernel();

const ignore = () => undefined;
const post = (reply: StagedReply, transfer?: ArrayBuffer[]) => {
  if (transfer && transfer.length > 0) port.postMessage(reply, transfer);
  else port.postMessage(reply);
};

function callbacks(reportFloor: boolean): KernelCallbacks {
  return {
    incumbent: (pairs, cost) => post({ _tag: 'Pairs', pairs: Array.from(pairs), cost }),
    floor: reportFloor ? (cents) => post({ _tag: 'Floor', cents }) : ignore,
  };
}

function handleStaged(message: StagedMessage): void {
  try {
    switch (message._tag) {
      case 'StageStart': {
        const res = stageStart(message.words, message.start, message.deadline, message.workers, callbacks(true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageRefine': {
        stageRefine(message.deadline, callbacks(true));
        post({ _tag: 'RefineDone' });
        return;
      }
      case 'StageAfterRefine': {
        const res = stageAfterRefine(message.best, message.deadline, callbacks(true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageStartResidual': {
        const res = stageStartResidual(message.best, message.deadline, callbacks(true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageAfterEarly': {
        const res = stageAfterEarly(message.best, message.deadline, callbacks(true));
        post({ _tag: 'Stage', status: res.status, out: res.out }, res.out.byteLength > 0 ? [res.out.buffer] : undefined);
        return;
      }
      case 'StageFinishMip': {
        const proven = stageFinishMip(message.best, message.deadline, callbacks(true));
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
        const best = workerRound(message.k, message.best, message.deadline, callbacks(false));
        post({ _tag: 'RoundDone', best });
        return;
      }
      case 'RunChunk': {
        const res = workerChunk(message.input, message.best, message.deadline, message.quantumMs, callbacks(false));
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

port.on('message', (message: SharedArrayBuffer | StagedMessage) => {
  if (message instanceof SharedArrayBuffer) {
    followMarket(message, { incumbent: (pairs) => port.postMessage(Array.from(pairs)), floor: ignore });
    port.postMessage('done');
    return;
  }
  handleStaged(message);
});
port.postMessage('ready');
