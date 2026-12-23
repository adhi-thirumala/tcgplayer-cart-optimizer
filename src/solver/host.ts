import { Effect } from 'effect';
import type { Plan, SolveInput } from '@/core/domain';
import { EMPTY_PLAN, packMarket } from './model';
import {
  type ChannelRequest,
  type ChannelResponse,
  type HostMessage,
  type KernelEvent,
  type SolveEvent,
  type SolveJob,
  SolverError,
  type SolverReady,
  tracker,
  handleResponse,
  solverError,
} from './solve';

/**
 * The background cannot start the solver worker itself: Chrome's service
 * worker has no `Worker`, and bundling the worker into the background script
 * would inline the 4 MB WebAssembly. It solves in the solver host page instead:
 * an offscreen document in Chrome, a hidden iframe in Firefox's background page.
 */
export const SOLVER_PORT = 'solver';
const SOLVER_PAGE = '/solver-host.html';
const CLOSED_MESSAGE = 'The solver page closed before it finished.';

let opening: Promise<void> | null = null;

/** Serialized host creation so concurrent `warmSolverHost` and `solveInHost` calls share one open attempt. */
function ensureHost(): Promise<void> {
  if (opening) return opening;
  opening = (async () => {
    /** Undefined in Firefox, whose typings are Chrome's. */
    const offscreen: typeof browser.offscreen | undefined = browser.offscreen;
    if (offscreen) {
      if (await offscreen.hasDocument()) return;
      try {
        await offscreen.createDocument({
          url: SOLVER_PAGE,
          reasons: ['WORKERS'],
          justification: 'Runs the HiGHS WebAssembly solver in a Web Worker.',
        });
      } catch (error) {
        if (!(await offscreen.hasDocument())) throw error;
      }
    } else if (!document.querySelector('iframe.solver-host')) {
      const frame = document.createElement('iframe');
      frame.className = 'solver-host';
      frame.src = browser.runtime.getURL(SOLVER_PAGE);
      const { promise, resolve } = Promise.withResolvers<void>();
      frame.onload = () => resolve();
      document.body.append(frame);
      await promise;
    }
  })().finally(() => {
    opening = null;
  });
  return opening;
}

interface InflightJob {
  readonly onEvent: (event: KernelEvent) => void;
  readonly resume: (result: Effect.Effect<boolean, SolverError | EarlyDisconnectError>) => void;
  started: boolean;
}

interface HostSession {
  readonly control: Browser.runtime.Port;
  readonly channel: MessagePort;
  readonly inflight: Map<string, InflightJob>;
  closed: boolean;
}

let session: HostSession | null = null;
let connecting: Promise<HostSession> | null = null;
let nextJobId = 0;

function closeSession(target: HostSession, message?: string): void {
  if (target.closed) return;
  target.closed = true;
  if (session === target) session = null;
  target.channel.onmessage = null;
  target.channel.onmessageerror = null;
  target.channel.close();
  try {
    target.control.disconnect();
  } catch {
    // Already disconnected.
  }
  const error = new SolverError({ message: message ?? CLOSED_MESSAGE });
  for (const job of target.inflight.values()) {
    job.resume(Effect.fail(!message && !job.started ? new EarlyDisconnectError() : error));
  }
  target.inflight.clear();
}

/** Establish (or reuse) the persistent MessagePort connected to the warm solver host. */
function connectHost(warm: boolean): Promise<HostSession> {
  if (session && !session.closed) return Promise.resolve(session);
  if (connecting) return connecting;
  const pending = (async (): Promise<HostSession> => {
    await ensureHost();
    const { promise, resolve, reject } = Promise.withResolvers<HostSession>();
    const id = crypto.randomUUID();
    const waiting = new AbortController();
    const control = browser.runtime.connect({ name: SOLVER_PORT });
    let established: HostSession | null = null;

    const failHandshake = (err: unknown) => {
      waiting.abort();
      try {
        control.disconnect();
      } catch {
        // Already disconnected.
      }
      reject(err);
    };

    self.addEventListener(
      'message',
      (event: MessageEvent<SolverReady>) => {
        if (event.origin !== location.origin || event.data?._tag !== 'SolverReady' || event.data.id !== id) return;
        const channel = event.ports[0];
        if (!channel) return;
        waiting.abort();
        const active: HostSession = {
          control,
          channel,
          inflight: new Map(),
          closed: false,
        };
        established = active;
        channel.onmessage = ({ data }: MessageEvent<ChannelResponse>) => {
          const entry = active.inflight.get(data.id);
          if (!entry) return;
          entry.started = true;
          if (data.response._tag === 'Done' || data.response._tag === 'Failed') {
            active.inflight.delete(data.id);
          }
          handleResponse(entry.onEvent, entry.resume)(data.response);
        };
        channel.onmessageerror = () => closeSession(active, 'Lost the solver channel.');
        session = active;
        resolve(active);
      },
      { signal: waiting.signal },
    );

    control.onDisconnect.addListener(() => {
      if (established) closeSession(established);
      else failHandshake(new EarlyDisconnectError());
    });

    try {
      control.postMessage({ _tag: 'Connect', id, warm } satisfies HostMessage);
    } catch (err) {
      failHandshake(err);
    }
    return await promise;
  })().finally(() => {
    if (connecting === pending) connecting = null;
  });
  connecting = pending;
  return pending;
}

/** Pre-opens the solver host, spawns its idle workers, and establishes its persistent channel. */
export function warmSolverHost(): void {
  void connectHost(true).catch(() => undefined);
}

class EarlyDisconnectError {
  readonly _tag = 'EarlyDisconnectError' as const;
}

const acquireSession = Effect.suspend(() =>
  session && !session.closed
    ? Effect.succeed(session)
    : Effect.tryPromise({
        try: () => connectHost(false),
        catch: (err) => (err instanceof EarlyDisconnectError ? err : solverError(err)),
      }),
);

const runInHost = (job: SolveJob, onEvent: (event: KernelEvent) => void) =>
  Effect.flatMap(acquireSession, (active) =>
    Effect.callback<boolean, SolverError | EarlyDisconnectError>((resume) => {
      if (active.closed) {
        resume(Effect.fail(new EarlyDisconnectError()));
        return;
      }
      const id = String(++nextJobId);
      active.inflight.set(id, { onEvent, resume, started: false });
      try {
        active.channel.postMessage({ _tag: 'Solve', id, job } satisfies ChannelRequest, [job.words.buffer]);
      } catch (error) {
        active.inflight.delete(id);
        resume(Effect.fail(active.closed ? new EarlyDisconnectError() : solverError(error)));
        return;
      }
      return Effect.sync(() => {
        // Removing from `inflight` first guarantees zero late callbacks after cancel.
        if (!active.inflight.delete(id)) return;
        if (!active.closed) {
          try {
            active.channel.postMessage({ _tag: 'Cancel', id } satisfies ChannelRequest);
          } catch {
            // Channel already closed; host cleans up on disconnect.
          }
        }
      });
    }),
  );

/**
 * Background side. Packs the market here and transfers its buffer over the
 * persistent channel to the solver host. Plans come back as listing indices
 * and are materialized here. The host stays warm until its own idle timer
 * closes it. Interruption cancels that job on the host, terminating its worker.
 */
export const solveInHost = (input: SolveInput, onEvent: (event: SolveEvent) => void): Effect.Effect<Plan, SolverError> => {
  const attempt = Effect.gen(function* () {
    const packed = yield* Effect.try({ try: () => packMarket(input), catch: solverError });
    if (!packed) return EMPTY_PLAN;
    const track = tracker(packed, input.options.timeLimitSec, onEvent);
    const proven = yield* runInHost(track.job, track.accept);
    return yield* Effect.try({ try: () => track.finish(proven), catch: solverError });
  });
  return attempt.pipe(
    Effect.catchTag('EarlyDisconnectError', () =>
      // The host may have hit its idle self-close just as we connected; reopen once with a fresh buffer.
      Effect.sleep('50 millis').pipe(
        Effect.andThen(attempt),
        Effect.catchTag('EarlyDisconnectError', () => Effect.fail(new SolverError({ message: CLOSED_MESSAGE }))),
      ),
    ),
  );
};
