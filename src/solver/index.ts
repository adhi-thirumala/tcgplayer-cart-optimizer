import { Effect } from 'effect';
import type { Plan, SolveInput } from '@/core/domain';
import { type SolveEvent, SolverError, type WorkerResponse, handleResponse } from './solve';

export { type CartCost, evaluateCart, planToCartAdds } from './model';

/** Solves off the main thread. HiGHS runs synchronously, so interruption terminates the worker. */
export const solveInWorker = (input: SolveInput, onEvent: (event: SolveEvent) => void) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module' })),
    (worker) =>
      Effect.callback<Plan, SolverError>((resume) => {
        const handle = handleResponse(onEvent, resume);
        worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => handle(data);
        worker.onerror = (event) => resume(Effect.fail(new SolverError({ message: `Solver worker crashed: ${event.message || 'unknown error'}` })));
        worker.postMessage(input);
      }),
    (worker) => Effect.sync(() => worker.terminate()),
  );
