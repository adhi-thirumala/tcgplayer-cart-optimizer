import { Effect, Exit } from 'effect';
import type { Plan, SolveInput } from '@/core/domain';
import { type SolveEvent, SolverError, type WorkerRequest, type WorkerResponse, handleResponse } from './solve';

export { type CartCost, evaluateCart, planToCartAdds } from './model';

/** 1-slot warm worker pool so consecutive solves reuse the compiled HiGHS WebAssembly instance. */
let idleWorker: Worker | null = null;
let activeWorkers = 0;

const spawnWorker = () => new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module' });

const parkIdle = (worker: Worker) => {
  idleWorker = worker;
  worker.onmessage = null;
  worker.onerror = () => {
    if (idleWorker === worker) {
      idleWorker = null;
      worker.terminate();
    }
  };
};

/** Spawns a warm idle worker if none is cached or already running. */
export function warmSolverWorker(): void {
  if (idleWorker !== null || activeWorkers > 0) return;
  parkIdle(spawnWorker());
}

/** Terminates any cached idle worker (called when the solver host shuts down after idling). */
export function disposeIdleWorker(): void {
  if (!idleWorker) return;
  const worker = idleWorker;
  idleWorker = null;
  worker.onmessage = null;
  worker.onerror = null;
  worker.terminate();
}

const toWorkerRequest = (input: WorkerRequest | SolveInput): WorkerRequest => ('_tag' in input ? input : { _tag: 'SolveInput', input });

/**
 * Solves off the main thread. Clean completions return the worker to the 1-slot
 * idle pool; interruptions (`cancel` / `useBestPlan` / disconnect) and errors
 * terminate it immediately so HiGHS stops and corrupted state is never reused.
 */
export const solveInWorker = (input: WorkerRequest | SolveInput, onEvent: (event: SolveEvent) => void) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      let worker: Worker;
      if (idleWorker !== null) {
        worker = idleWorker;
        idleWorker = null;
        worker.onerror = null;
      } else {
        worker = spawnWorker();
      }
      activeWorkers++;
      return { worker, reusable: false };
    }),
    (slot) =>
      Effect.callback<Plan, SolverError>((resume) => {
        const { worker } = slot;
        const handle = handleResponse(onEvent, resume);
        worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
          if (data._tag === 'Solved') slot.reusable = true;
          handle(data);
        };
        worker.onerror = (event) => {
          slot.reusable = false;
          resume(Effect.fail(new SolverError({ message: `Solver worker crashed: ${event.message || 'unknown error'}` })));
        };
        worker.postMessage(toWorkerRequest(input));
      }),
    (slot, exit) =>
      Effect.sync(() => {
        activeWorkers = Math.max(0, activeWorkers - 1);
        const { worker } = slot;
        worker.onmessage = null;
        worker.onerror = null;
        if (Exit.isSuccess(exit) && slot.reusable && idleWorker === null) {
          parkIdle(worker);
        } else {
          worker.terminate();
        }
      }),
  );
