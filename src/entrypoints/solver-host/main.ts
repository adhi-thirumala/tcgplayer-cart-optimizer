import { Cause, Effect, Fiber } from 'effect';
import { disposeIdleWorker, solveInWorker, warmSolverWorker } from '@/solver';
import { SOLVER_PORT } from '@/solver/host';
import type { ChannelRequest, ChannelResponse, HostMessage, SolverReady, WorkerResponse } from '@/solver/solve';

/** Self-close after 60 s with no active solves so an idle MV3 offscreen document never leaks. */
const IDLE_CLOSE_MS = 60_000;

let activeSolves = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const cleanups = new Set<() => void>();

const cancelIdleClose = () => {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
};

const scheduleIdleClose = () => {
  cancelIdleClose();
  if (activeSolves > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (activeSolves > 0) return;
    for (const close of [...cleanups]) close();
    disposeIdleWorker();
    if (window.frameElement) window.frameElement.remove();
    else window.close();
  }, IDLE_CLOSE_MS);
};

scheduleIdleClose();

// The runtime port is JSON-only on Chrome. Return the session's channel to
// the background that requested it, with its nonce, before it sends data.
async function sendChannel(id: string, channel: MessagePort, cancelled: () => boolean) {
  const message = { _tag: 'SolverReady', id } satisfies SolverReady;
  if (window.parent !== window) {
    if (cancelled()) {
      channel.close();
      return;
    }
    window.parent.postMessage(message, location.origin, [channel]);
  } else {
    // An offscreen document opened during activation may be uncontrolled.
    const worker = navigator.serviceWorker.controller ?? (await navigator.serviceWorker.ready).active;
    if (cancelled()) {
      channel.close();
      return;
    }
    if (!worker) throw new Error('No active background worker for the solver.');
    worker.postMessage(message, [channel]);
  }
}

// One persistent multiplexed MessagePort per background connection.
// Disconnecting the control port interrupts all in-flight solves on it.
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== SOLVER_PORT || port.sender?.id !== browser.runtime.id) return;

  let closed = false;
  let connected = false;
  let channel: MessagePort | null = null;
  const fibers = new Map<string, Fiber.Fiber<void, never>>();

  const reply = (id: string, response: WorkerResponse) => {
    if (closed || !channel) return;
    try {
      channel.postMessage({ id, response } satisfies ChannelResponse);
    } catch {
      // Channel closed; cleanup interrupts any remaining fibers.
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    cleanups.delete(cleanup);
    if (channel) {
      channel.onmessage = null;
      channel.onmessageerror = null;
      channel.close();
      channel = null;
    }
    try {
      port.disconnect();
    } catch {
      // Already disconnected.
    }
    for (const running of fibers.values()) Effect.runFork(Fiber.interrupt(running));
    fibers.clear();
    if (activeSolves === 0) scheduleIdleClose();
  };
  cleanups.add(cleanup);

  const onRequest = ({ data }: MessageEvent<ChannelRequest>) => {
    if (closed) return;
    if (data._tag === 'Cancel') {
      const running = fibers.get(data.id);
      if (running) {
        fibers.delete(data.id);
        Effect.runFork(Fiber.interrupt(running));
      }
      return;
    }
    const { id, job } = data;
    if (fibers.has(id)) return;
    activeSolves++;
    cancelIdleClose();
    const fiber = Effect.runFork(
      solveInWorker(job, (event) => reply(id, event)).pipe(
        // Defects too: an unanswered request would leave the background waiting forever.
        Effect.matchCause({
          onSuccess: (proven): WorkerResponse => ({ _tag: 'Done', proven }),
          onFailure: (cause): WorkerResponse => ({ _tag: 'Failed', message: Cause.pretty(cause) }),
        }),
        Effect.map((response) => reply(id, response)),
        Effect.ensuring(
          Effect.sync(() => {
            fibers.delete(id);
            activeSolves = Math.max(0, activeSolves - 1);
            if (activeSolves === 0) scheduleIdleClose();
          }),
        ),
      ),
    );
    fibers.set(id, fiber);
  };

  port.onMessage.addListener((message: HostMessage) => {
    if (closed || connected) return;
    connected = true;
    if (message.warm) warmSolverWorker();
    scheduleIdleClose();
    const { port1, port2 } = new MessageChannel();
    channel = port1;
    channel.onmessage = onRequest;
    channel.onmessageerror = cleanup;
    sendChannel(message.id, port2, () => closed).catch(() => {
      port2.close();
      cleanup();
    });
  });

  port.onDisconnect.addListener(cleanup);
});
