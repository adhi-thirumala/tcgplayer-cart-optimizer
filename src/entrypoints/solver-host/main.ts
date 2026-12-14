import { Effect, Fiber } from 'effect';
import { disposeIdleWorker, solveInWorker, warmSolverWorker } from '@/solver';
import { SOLVER_PORT } from '@/solver/host';
import type { HostMessage, WorkerResponse } from '@/solver/solve';

/** Self-close after 60 s with no open ports so an idle MV3 offscreen document never leaks. */
const IDLE_CLOSE_MS = 60_000;

let activePorts = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const cancelIdleClose = () => {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
};

const scheduleIdleClose = () => {
  cancelIdleClose();
  if (activePorts > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (activePorts > 0) return;
    disposeIdleWorker();
    if (window.frameElement) window.frameElement.remove();
    else window.close();
  }, IDLE_CLOSE_MS);
};

scheduleIdleClose();

const safePost = (port: Browser.runtime.Port, response: WorkerResponse) => {
  try {
    port.postMessage(response);
  } catch {
    // Port already closed; onDisconnect interrupts any in-flight solve.
  }
};

// One solve per port; the background disconnecting the port interrupts it, which terminates the worker.
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== SOLVER_PORT || port.sender?.id !== browser.runtime.id) return;
  activePorts++;
  cancelIdleClose();

  let closed = false;
  let fiber: Fiber.Fiber<void, never> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activePorts = Math.max(0, activePorts - 1);
    if (fiber) {
      const running = fiber;
      fiber = null;
      Effect.runFork(Fiber.interrupt(running));
    }
    if (activePorts === 0) scheduleIdleClose();
  };

  port.onMessage.addListener((message: HostMessage) => {
    if (closed) return;
    if (message._tag === 'Warm') {
      warmSolverWorker();
      cleanup();
      try {
        port.disconnect();
      } catch {
        // Already disconnected.
      }
      return;
    }
    if (fiber) return;
    fiber = Effect.runFork(
      solveInWorker(message, (event) => safePost(port, event)).pipe(
        Effect.match({
          onSuccess: (plan): WorkerResponse => ({ _tag: 'Solved', plan }),
          onFailure: (error): WorkerResponse => ({ _tag: 'Failed', message: error.message }),
        }),
        Effect.map((response) => safePost(port, response)),
      ),
    );
  });

  port.onDisconnect.addListener(cleanup);
});
