import { Effect } from 'effect';
import type { Plan, SolveInput } from '@/core/domain';
import { EMPTY_PLAN, prepareModel } from './model';
import {
  type HostMessage,
  type PreparedPayload,
  type SolveEvent,
  SolverError,
  type WorkerRequest,
  type WorkerResponse,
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

const openHost = Effect.tryPromise({ try: ensureHost, catch: solverError });

/** Pre-opens the solver host and spawns its idle HiGHS worker while listings are being fetched. */
export function warmSolverHost(): void {
  void ensureHost()
    .then(() => {
      const port = browser.runtime.connect({ name: SOLVER_PORT });
      port.postMessage({ _tag: 'Warm' } satisfies HostMessage);
    })
    .catch(() => undefined);
}

class EarlyDisconnectError {
  readonly _tag = 'EarlyDisconnectError' as const;
}

const runInHost = (request: WorkerRequest, onEvent: (event: SolveEvent) => void) =>
  Effect.acquireUseRelease(
    openHost.pipe(Effect.map(() => browser.runtime.connect({ name: SOLVER_PORT }))),
    (port) =>
      Effect.callback<Plan, SolverError | EarlyDisconnectError>((resume) => {
        let received = false;
        const handle = handleResponse(onEvent, resume);
        port.onMessage.addListener((response: WorkerResponse) => {
          received = true;
          handle(response);
        });
        port.onDisconnect.addListener(() =>
          resume(received ? Effect.fail(new SolverError({ message: CLOSED_MESSAGE })) : Effect.fail(new EarlyDisconnectError())),
        );
        try {
          port.postMessage(request);
        } catch {
          resume(Effect.fail(new EarlyDisconnectError()));
        }
      }),
    (port) =>
      Effect.sync(() => {
        try {
          port.disconnect();
        } catch {
          // Port already disconnected.
        }
      }),
  );

/**
 * Background side. Prepares the model here, forwards it as JSON for zero-clone
 * relay through the solver host, and leaves the host warm until its own idle
 * timer closes it. Interruption disconnects the port, terminating the worker.
 */
export const solveInHost = (input: SolveInput, onEvent: (event: SolveEvent) => void): Effect.Effect<Plan, SolverError> =>
  Effect.gen(function* () {
    const prepared = yield* Effect.try({ try: () => prepareModel(input), catch: solverError });
    if (!prepared) return EMPTY_PLAN;

    const request: WorkerRequest = {
      _tag: 'PreparedJson',
      json: JSON.stringify({ prepared, timeLimitSec: input.options.timeLimitSec } satisfies PreparedPayload),
    };

    return yield* runInHost(request, onEvent).pipe(
      Effect.catchTag('EarlyDisconnectError', () =>
        // The host may have hit its idle self-close just as we connected; reopen once.
        Effect.sleep('50 millis').pipe(
          Effect.andThen(runInHost(request, onEvent)),
          Effect.catchTag('EarlyDisconnectError', () => Effect.fail(new SolverError({ message: CLOSED_MESSAGE }))),
        ),
      ),
    );
  });
