import { Effect, Exit } from 'effect';
import { type MsgWorker, runMessageTeam } from './msg-team';
import {
  FOLLOWER,
  type KernelEvent,
  type SolveJob,
  SolverError,
  type StagedMessage,
  type StagedReply,
  type WorkerMessage,
  type WorkerResponse,
  handleResponse,
  solverError,
} from './solve';
import { createTeam, MAX_TEAM } from './team';

export { type CartCost, evaluateCart, planToCartAdds } from './model';

/**
 * Warm workers reused across solves: a leader, which also holds the compiled
 * HiGHS runtime, and followers, which skip HiGHS and only load the Rust kernel.
 * Cross-origin-isolated pages (Chrome MV3) coordinate via `SharedArrayBuffer`
 * (`team.ts`); other pages (Firefox MV2 desktop & mobile) coordinate via
 * staged message passing (`msg-team.ts`).
 */
let idleLeader: Worker | null = null;
const idleFollowers: Worker[] = [];
let idleTeamBuffer: SharedArrayBuffer | null = null;
let activeSolves = 0;
const MAX_POOLED_TEAM_BYTES = 32 * 1024 * 1024;

const teamSize = () => Math.max(1, Math.min(navigator.hardwareConcurrency || 1, MAX_TEAM, 8));

function adaptWorker(worker: Worker): MsgWorker {
  return {
    send(message: StagedMessage, transfer?: Transferable[]) {
      if (transfer && transfer.length > 0) worker.postMessage(message, transfer);
      else worker.postMessage(message);
    },
    setHandlers(onMessage: (reply: StagedReply) => void, onError: (message: string) => void) {
      worker.onmessage = ({ data }: MessageEvent<StagedReply>) => onMessage(data);
      worker.onerror = (event) => onError(`Solver worker crashed: ${event.message || 'unknown error'}`);
    },
    clearHandlers() {
      worker.onmessage = null;
      worker.onerror = null;
    },
  };
}

const spawnWorker = (name?: string) =>
  new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module', name });

const park = (worker: Worker, follower: boolean) => {
  if (follower ? idleFollowers.length >= teamSize() - 1 : idleLeader !== null) return worker.terminate();
  worker.onmessage = null;
  worker.onerror = () => {
    worker.terminate();
    if (idleLeader === worker) idleLeader = null;
    const at = idleFollowers.indexOf(worker);
    if (at >= 0) idleFollowers.splice(at, 1);
  };
  if (follower) idleFollowers.push(worker);
  else idleLeader = worker;
};

/** Spawns warm idle workers if none are cached or already running. */
export function warmSolverWorker(): void {
  if (activeSolves > 0) return;
  if (idleLeader === null) park(spawnWorker(), false);
  while (idleFollowers.length < teamSize() - 1) park(spawnWorker(FOLLOWER), true);
}

/** Terminates every cached idle worker (called when the solver host shuts down after idling). */
export function disposeIdleWorker(): void {
  for (const worker of [idleLeader, ...idleFollowers.splice(0)]) {
    if (!worker) continue;
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
  }
  idleLeader = null;
  idleTeamBuffer = null;
}

interface Team {
  readonly leader: Worker;
  readonly followers: Worker[];
  buffer: SharedArrayBuffer | null;
  reusable: boolean;
}

/**
 * Solves off the main thread; succeeds with whether the best reported plan is
 * optimal. Clean completions return the workers to the idle pool;
 * interruptions (`cancel` / `useBestPlan` / disconnect) and errors terminate
 * them immediately so the solver stops and corrupted state is never reused.
 */
export const solveInWorker = (request: SolveJob, onEvent: (event: KernelEvent) => void) =>
  Effect.acquireUseRelease(
    Effect.sync((): Team => {
      const leader = idleLeader ?? spawnWorker();
      idleLeader = null;
      const followers = idleFollowers.splice(0, teamSize() - 1);
      while (followers.length < teamSize() - 1) followers.push(spawnWorker(FOLLOWER));
      for (const worker of [leader, ...followers]) worker.onerror = null;
      const buffer = idleTeamBuffer;
      idleTeamBuffer = null;
      activeSolves++;
      return { leader, followers, buffer, reusable: false };
    }),
    (team) =>
      Effect.callback<boolean, SolverError>((resume) => {
        if (team.followers.length > 0 && !globalThis.crossOriginIsolated) {
          const controller = new AbortController();
          runMessageTeam(
            adaptWorker(team.leader),
            team.followers.map(adaptWorker),
            request,
            onEvent,
            { signal: controller.signal },
          ).then(
            (proven) => {
              if (controller.signal.aborted) return;
              team.reusable = true;
              resume(Effect.succeed(proven));
            },
            (err) => {
              if (controller.signal.aborted) return;
              resume(Effect.fail(solverError(err)));
            },
          );
          return Effect.sync(() => controller.abort());
        }

        // A follower's last incumbent may arrive after the leader is done:
        // settle only once every member has said it is done.
        let proven = false;
        let running = 1 + team.followers.length;
        const handle = handleResponse(onEvent, resume);
        const listen = (worker: Worker, leads: boolean) => {
          worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
            if (data._tag !== 'Done') return handle(data);
            if (leads) proven = data.proven;
            if (--running > 0) return;
            team.reusable = true;
            handle({ _tag: 'Done', proven });
          };
          worker.onerror = (event) =>
            resume(Effect.fail(new SolverError({ message: `Solver worker crashed: ${event.message || 'unknown error'}` })));
        };
        listen(team.leader, true);
        team.followers.forEach((worker) => listen(worker, false));
        let message: WorkerMessage = request;
        if (team.followers.length > 0) {
          const buffer = createTeam(request.words, team.followers.length, request.start, team.buffer);
          team.buffer = buffer;
          for (const worker of team.followers) worker.postMessage({ _tag: 'Follow', team: buffer } satisfies WorkerMessage);
          message = { ...request, team: buffer };
        }
        team.leader.postMessage(message, [request.words.buffer]);
      }),
    (team, exit) =>
      Effect.sync(() => {
        activeSolves = Math.max(0, activeSolves - 1);
        const clean = Exit.isSuccess(exit) && team.reusable;
        if (
          clean &&
          team.buffer &&
          team.buffer.byteLength <= MAX_POOLED_TEAM_BYTES &&
          (idleTeamBuffer === null || team.buffer.byteLength > idleTeamBuffer.byteLength)
        ) {
          idleTeamBuffer = team.buffer;
        }
        const members: [Worker, boolean][] = [[team.leader, false], ...team.followers.map((w): [Worker, boolean] => [w, true])];
        for (const [worker, follower] of members) {
          worker.onmessage = null;
          worker.onerror = null;
          if (clean) park(worker, follower);
          else worker.terminate();
        }
      }),
  );
