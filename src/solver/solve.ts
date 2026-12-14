import { Effect, Schema } from 'effect';
import type { Highs } from 'highs';
import type { Plan, SolveInput, SolveProgress } from '@/core/domain';
import { solveBranchAndPrice } from './bnp';
import { EMPTY_PLAN, type PreparedModel, prepareModel } from './model';

export class SolverError extends Schema.TaggedError<SolverError>()('SolverError', { message: Schema.String }) {}

export const solverError = (cause: unknown) => new SolverError({ message: cause instanceof Error ? cause.message : String(cause) });

/** What a running solve reports: its bounds, and each better plan it finds. */
export type SolveEvent = SolveProgress | { readonly _tag: 'Incumbent'; readonly plan: Plan };

/** Solve payload sent to the solver worker (either raw `SolveInput` or JSON-encoded `PreparedPayload`). */
export type WorkerRequest =
  | { readonly _tag: 'SolveInput'; readonly input: SolveInput }
  | { readonly _tag: 'PreparedJson'; readonly json: string };

/** Messages accepted by the solver host page over `SOLVER_PORT`. */
export type HostMessage = WorkerRequest | { readonly _tag: 'Warm' };

/** JSON shape carried inside `PreparedJson.json` for zero-clone forwarding through the solver host. */
export interface PreparedPayload {
  readonly prepared: PreparedModel;
  readonly timeLimitSec: number;
}

export type WorkerResponse = SolveEvent | { readonly _tag: 'Solved'; readonly plan: Plan } | { readonly _tag: 'Failed'; readonly message: string };

/** Settles a solve from a worker response; progress events go to `onEvent`. */
export const handleResponse =
  (onEvent: (event: SolveEvent) => void, resume: (result: Effect.Effect<Plan, SolverError>) => void) => (response: WorkerResponse) => {
    switch (response._tag) {
      case 'Solved':
        return resume(Effect.succeed(response.plan));
      case 'Failed':
        return resume(Effect.fail(new SolverError({ message: response.message })));
      default:
        return onEvent(response);
    }
  };

export const solvePrepared = Effect.fn('solvePrepared')(function* (
  highs: Highs,
  prepared: PreparedModel,
  timeLimitSec: number,
  onEvent: (event: SolveEvent) => void = () => undefined,
) {
  const outcome = yield* Effect.try({
    try: () =>
      solveBranchAndPrice(highs, prepared, timeLimitSec, {
        onProgress: (elapsedSec, best, floor) =>
          onEvent({
            _tag: 'Solving',
            elapsedSec,
            reportedAt: Date.now(),
            timeLimitSec,
            best,
            floor,
          }),
        onIncumbent: (plan) => onEvent({ _tag: 'Incumbent', plan }),
      }),
    catch: solverError,
  });

  switch (outcome._tag) {
    case 'Plan':
      return outcome.plan;
    case 'NoPlan':
      return yield* new SolverError({ message: 'Solver hit the time limit before finding any plan.' });
  }
});

export const solveWith = Effect.fn('solveWith')(function* (
  highs: Highs,
  input: SolveInput,
  onEvent: (event: SolveEvent) => void = () => undefined,
) {
  const prepared = yield* Effect.try({ try: () => prepareModel(input), catch: solverError });
  if (!prepared) return EMPTY_PLAN;
  return yield* solvePrepared(highs, prepared, input.options.timeLimitSec, onEvent);
});
