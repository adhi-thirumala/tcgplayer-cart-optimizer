import type { Progress, SolveProgress } from '@/core/domain';
import type { Engine, Optimizer } from './optimizer';
import { type State, initialState } from './machine';

const OPTIMIZER_PORT = 'optimizer';
const TCGPLAYER_TABS = '*://*.tcgplayer.com/*';
/** How long finished results stay in the background after the last page closes. */
const RETAIN_MS = 10 * 60_000;
/** Chrome stops an idle service worker after 30 s; any extension API call resets that timer. */
const HEARTBEAT_MS = 20_000;
/** Coalescing interval for high-frequency progress updates sent to open UI pages. */
const PROGRESS_COALESCE_MS = 64;

/** Engine methods a page may call. Every one returns nothing, so calls are one-way messages. */
const COMMANDS = [
  'attach',
  'connect',
  'openCartTab',
  'reloadCart',
  'setPinned',
  'setQuantity',
  'setOptions',
  'excludeSeller',
  'optimize',
  'cancel',
  'useBestPlan',
  'keepSolving',
  'apply',
  'showCart',
  'dismissError',
] as const satisfies readonly (keyof Engine)[];
type CommandName = (typeof COMMANDS)[number];
type Command = { [K in CommandName]: { readonly method: K; readonly args: Parameters<Engine[K]> } }[CommandName];
type ProgressPatch = { readonly _tag: 'ProgressPatch'; readonly progress: Progress | SolveProgress | null };
type RemoteMessage = State | ProgressPatch;

/** Ports carry JSON; the state holds Maps and Sets, so they are tagged on the way through. */
const encode = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => (v instanceof Map ? { $map: [...v] } : v instanceof Set ? { $set: [...v] } : v));
const decode = <A>(text: string): A =>
  JSON.parse(text, (_, v: unknown) =>
    v !== null && typeof v === 'object' && '$map' in v
      ? new Map(v.$map as [])
      : v !== null && typeof v === 'object' && '$set' in v
        ? new Set(v.$set as [])
        : v,
  );

/** Background side: mirrors the engine's state to every open page and runs their commands. */
export function serveOptimizer(engine: Engine) {
  const ports = new Set<Browser.runtime.Port>();
  let lastActive = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let prevState = engine.getState();
  let hasPendingProgress = false;
  let pendingProgress: Progress | SolveProgress | null = null;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;

  const beat = () => {
    if (ports.size > 0 || engine.busy()) lastActive = Date.now();
    else if (Date.now() - lastActive > RETAIN_MS) {
      clearInterval(heartbeat);
      heartbeat = undefined;
      return;
    }
    void browser.runtime.getPlatformInfo();
  };
  const touch = () => {
    lastActive = Date.now();
    heartbeat ??= setInterval(beat, HEARTBEAT_MS);
  };

  const sendTo = (port: Browser.runtime.Port, message: string) => {
    try {
      port.postMessage(message);
    } catch {
      ports.delete(port);
    }
  };
  const broadcast = (message: string) => {
    for (const port of [...ports]) sendTo(port, message);
  };

  const clearPendingProgress = () => {
    if (progressTimer !== undefined) {
      clearTimeout(progressTimer);
      progressTimer = undefined;
    }
    hasPendingProgress = false;
    pendingProgress = null;
  };
  const flushProgress = () => {
    progressTimer = undefined;
    if (!hasPendingProgress) return;
    const progress = pendingProgress;
    hasPendingProgress = false;
    pendingProgress = null;
    if (ports.size === 0) return;
    broadcast(encode({ _tag: 'ProgressPatch', progress } satisfies ProgressPatch));
  };

  engine.subscribe(() => {
    const next = engine.getState();
    const prev = prevState;
    prevState = next;
    touch();
    if (ports.size === 0) {
      clearPendingProgress();
      return;
    }
    const isProgressOnly =
      (prev._tag === 'Optimizing' && next._tag === 'Optimizing' && prev.session === next.session) ||
      (prev._tag === 'Applying' && next._tag === 'Applying' && prev.session === next.session && prev.plan === next.plan);
    if (isProgressOnly) {
      pendingProgress = next.progress;
      hasPendingProgress = true;
      progressTimer ??= setTimeout(flushProgress, PROGRESS_COALESCE_MS);
      return;
    }
    clearPendingProgress();
    broadcast(encode(next));
  });

  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== OPTIMIZER_PORT || port.sender?.id !== browser.runtime.id) return;
    ports.add(port);
    touch();
    port.onMessage.addListener((message: string) => {
      const { method, args } = decode<Command>(message);
      if (!COMMANDS.includes(method)) return;
      (engine[method] as (...args: unknown[]) => void)(...args);
    });
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      if (ports.size === 0) clearPendingProgress();
      touch();
    });
    sendTo(port, encode(engine.getState()));
  });
}

/**
 * Page side: an `Optimizer` backed by the background engine. `tabId` is the
 * TCGplayer tab the page was opened over, if any.
 */
export function connectOptimizer(tabId: number | null): Optimizer {
  let state: State = initialState;
  const listeners = new Set<() => void>();
  let port: Browser.runtime.Port;

  const send = (command: Command) => port.postMessage(encode(command));
  const open = () => {
    port = browser.runtime.connect({ name: OPTIMIZER_PORT });
    let live = false;
    port.onMessage.addListener((message: string) => {
      live = true;
      const decoded = decode<RemoteMessage>(message);
      if (decoded._tag === 'ProgressPatch') {
        if (state._tag === 'Optimizing') {
          state = { ...state, progress: decoded.progress };
        } else if (state._tag === 'Applying' && decoded.progress?._tag !== 'Solving') {
          state = { ...state, progress: decoded.progress };
        } else {
          return;
        }
      } else {
        state = decoded;
      }
      for (const listener of listeners) listener();
    });
    // A Firefox extension reload or a crashed service worker drops the port; reconnect unless it never worked.
    port.onDisconnect.addListener(() => live && open());
    send({ method: 'attach', args: [tabId] });
  };
  open();

  const command =
    <K extends CommandName>(method: K) =>
    (...args: Parameters<Engine[K]>) =>
      send({ method, args } as Command);
  /** Takes no arguments, so it can be an `onClick` directly: the React event it would get cannot be serialized. */
  const nullary =
    <K extends CommandName>(method: K & (Parameters<Engine[K]> extends [] ? K : never)) =>
    () =>
      send({ method, args: [] } as Command);

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    findTabs: () => browser.tabs.query({ url: TCGPLAYER_TABS }),
    connect: command('connect'),
    openCartTab: nullary('openCartTab'),
    reloadCart: nullary('reloadCart'),
    setPinned: command('setPinned'),
    setQuantity: command('setQuantity'),
    setOptions: command('setOptions'),
    excludeSeller: command('excludeSeller'),
    optimize: nullary('optimize'),
    cancel: nullary('cancel'),
    useBestPlan: nullary('useBestPlan'),
    keepSolving: command('keepSolving'),
    apply: command('apply'),
    showCart: nullary('showCart'),
    dismissError: nullary('dismissError'),
  };
}
