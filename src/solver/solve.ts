import { Effect, Schema } from 'effect';
import type { Highs } from 'highs';
import type { Plan, SolveInput, SolveProgress } from '@/core/domain';
import { clock, solveMarket } from './bridge';
import { cents, EMPTY_PLAN, materializer, type PackedMarket, packMarket } from './model';

export class SolverError extends Schema.TaggedError<SolverError>()('SolverError', { message: Schema.String }) {}

export const solverError = (cause: unknown) => new SolverError({ message: cause instanceof Error ? cause.message : String(cause) });

/** What a running solve reports: its bounds, and each better plan it finds. */
export type SolveEvent = SolveProgress | { readonly _tag: 'Incumbent'; readonly plan: Plan };

/** Ownership of the packed words passes to the host and then the leader.
 * The listing records stay with the background for materializing plans. */
export interface SolveJob {
  readonly _tag: 'Solve';
  readonly words: Int32Array<ArrayBuffer>;
  /** Cents of a complete plan the caller already holds, or -1. */
  readonly start: number;
  readonly timeLimitSec: number;
}

/** What the solver reports while running a job. */
export type KernelEvent =
  | { readonly _tag: 'Pairs'; readonly pairs: readonly number[] }
  | { readonly _tag: 'Floor'; readonly cents: number };

/** The runtime port establishes one persistent MessagePort per warm host;
 * solves, cancellations, and binary events then multiplex directly over it. */
export type HostMessage = { readonly _tag: 'Connect'; readonly id: string; readonly warm?: boolean };
export type SolverReady = { readonly _tag: 'SolverReady'; readonly id: string };

export type ChannelRequest =
  | { readonly _tag: 'Solve'; readonly id: string; readonly job: SolveJob }
  | { readonly _tag: 'Cancel'; readonly id: string };

export interface ChannelResponse {
  readonly id: string;
  readonly response: WorkerResponse;
}

/** The `name` of a worker that only follows (see `team.ts`); it never loads HiGHS. */
export const FOLLOWER = 'follower';

/** What a solver worker runs: a job, leading `team` if given, help for another
 * worker's SAB job, or one step of the non-SAB message-passing team protocol. */
export type StagedMessage =
  | {
      readonly _tag: 'StageStart';
      readonly words: Int32Array<ArrayBuffer>;
      readonly start: number;
      readonly deadline: number;
      readonly workers: number;
    }
  | { readonly _tag: 'StageRefine'; readonly deadline: number }
  | { readonly _tag: 'StageAfterRefine'; readonly best: number; readonly deadline: number }
  | { readonly _tag: 'StageStartResidual'; readonly best: number; readonly deadline: number }
  | { readonly _tag: 'StageAfterEarly'; readonly best: number; readonly deadline: number }
  | { readonly _tag: 'StageFinishMip'; readonly best: number; readonly deadline: number }
  | {
      readonly _tag: 'LoadMarket';
      readonly market: Int32Array<ArrayBuffer>;
      readonly modes?: Int32Array<ArrayBuffer>;
      readonly tree?: Int32Array<ArrayBuffer>;
    }
  | { readonly _tag: 'LoadModes'; readonly modes: Int32Array<ArrayBuffer> }
  | { readonly _tag: 'LoadTree'; readonly tree: Int32Array<ArrayBuffer> }
  | { readonly _tag: 'RunRound'; readonly k: number; readonly best: number; readonly deadline: number }
  | {
      readonly _tag: 'RunChunk';
      readonly input: Int32Array<ArrayBuffer>;
      readonly best: number;
      readonly deadline: number;
      readonly quantumMs: number;
    }
  | { readonly _tag: 'Clear' };

export type WorkerMessage =
  | (SolveJob & { readonly team?: SharedArrayBuffer })
  | { readonly _tag: 'Follow'; readonly team: SharedArrayBuffer }
  | StagedMessage;

export type WorkerResponse =
  | KernelEvent
  | { readonly _tag: 'Done'; readonly proven: boolean }
  | { readonly _tag: 'Failed'; readonly message: string };

export type StagedReply =
  | { readonly _tag: 'Pairs'; readonly pairs: readonly number[]; readonly cost?: number }
  | { readonly _tag: 'Floor'; readonly cents: number }
  | { readonly _tag: 'Stage'; readonly status: number; readonly out: Int32Array<ArrayBuffer> }
  | { readonly _tag: 'RefineDone' }
  | { readonly _tag: 'RoundDone'; readonly best: number }
  | { readonly _tag: 'ChunkDone'; readonly ok: boolean; readonly out: Int32Array<ArrayBuffer> }
  | { readonly _tag: 'MipDone'; readonly proven: boolean }
  | { readonly _tag: 'Failed'; readonly message: string };

/** Settles a job from a worker response; solver reports go to `onEvent`. */
export const handleResponse =
  (onEvent: (event: KernelEvent) => void, resume: (result: Effect.Effect<boolean, SolverError>) => void) => (response: WorkerResponse) => {
    switch (response._tag) {
      case 'Done':
        return resume(Effect.succeed(response.proven));
      case 'Failed':
        return resume(Effect.fail(new SolverError({ message: response.message })));
      default:
        return onEvent(response);
    }
  };

/** Runs a job synchronously on this thread's solver instance, leading `team`
 * if given (see `createTeam`). True when proven optimal. */
export function runJob(highs: Highs | undefined, job: SolveJob, onEvent: (event: KernelEvent) => void, team?: SharedArrayBuffer): boolean {
  const deadline = clock() + 1000 * job.timeLimitSec;
  return solveMarket(
    job.words,
    job.start,
    deadline,
    {
      highs,
      incumbent: (pairs) => onEvent({ _tag: 'Pairs', pairs: Array.from(pairs) }),
      floor: (value) => onEvent({ _tag: 'Floor', cents: value }),
    },
    team,
  );
}

/** Turns solver reports for a packed market into solve events and the final plan. */
export function tracker(packed: PackedMarket, timeLimitSec: number, onEvent: (event: SolveEvent) => void) {
  const begin = performance.now();
  const decode = materializer(packed);
  let best: Plan | null = null;
  let missing = Infinity;
  let floor = 0;
  const report = () =>
    onEvent({
      _tag: 'Solving',
      elapsedSec: (performance.now() - begin) / 1000,
      reportedAt: Date.now(),
      timeLimitSec,
      best: best?.total ?? null,
      floor: floor / 100,
    });
  const publish = (plan: Plan) => {
    const n = plan.shortfall.reduce((sum, x) => sum + x.missing, 0);
    if (n > missing || (n === missing && best && plan.total >= best.total)) return;
    best = plan;
    missing = n;
    onEvent({ _tag: 'Incumbent', plan });
    report();
  };
  const { startPlan } = packed;
  if (startPlan) publish(startPlan);
  return {
    job: {
      _tag: 'Solve',
      words: packed.words,
      start: startPlan?.shortfall.length === 0 ? cents(startPlan.total) : -1,
      timeLimitSec,
    } satisfies SolveJob,
    accept: (event: KernelEvent) => {
      if (event._tag === 'Pairs') publish(decode(event.pairs));
      else if (event.cents > floor) {
        floor = event.cents;
        report();
      }
    },
    finish: (proven: boolean): Plan => {
      const result = best as Plan | null;
      if (!result) throw new Error('Solver hit the time limit before finding any plan.');
      if (proven) floor = cents(result.total);
      report();
      return proven ? { ...result, status: 'optimal' } : result;
    },
  };
}

/** Solves a packed market and materializes its plans on the calling thread. */
export function solvePacked(
  highs: Highs,
  packed: PackedMarket,
  timeLimitSec: number,
  onEvent: (event: SolveEvent) => void = () => undefined,
) {
  const track = tracker(packed, timeLimitSec, onEvent);
  return track.finish(runJob(highs, track.job, track.accept));
}

export const solveWith = Effect.fn('solveWith')(function* (
  highs: Highs,
  input: SolveInput,
  onEvent: (event: SolveEvent) => void = () => undefined,
) {
  return yield* Effect.try({
    try: () => {
      const packed = packMarket(input);
      return packed ? solvePacked(highs, packed, input.options.timeLimitSec, onEvent) : EMPTY_PLAN;
    },
    catch: solverError,
  });
});
