import { Cause, Effect, Exit, FiberHandle, Option, Predicate, Scope, Stream } from 'effect';
import { RpcClient, RpcClientError, type RpcGroup } from 'effect/rpc';
import { buildRequirements } from '@/catalog';
import type {
  CartLine,
  Listing,
  Plan,
  Product,
  ProductId,
  Progress,
  Requirement,
  Seller,
  SellerId,
  SolveInput,
  SolveOptions,
} from '@/core/domain';
import { portClientProtocol } from '@/core/port-rpc';
// Not '@/solver': its index starts the solver worker, which would pull the worker (and its inlined WebAssembly) into the background bundle.
import { warmSolverHost } from '@/solver/host';
import { evaluateCart, planToCartAdds } from '@/solver/model';
import type { SolveEvent, SolverError } from '@/solver/solve';
import { cardPrintings, cardPrintingsBatch } from '@/tcgdex';
import { TCG_PORT, TcgRpcs, collectProgress, unpackListings, unpackSellers } from '@/tcgplayer/rpcs';
import { type Event, type Session, type State, initialState, requirementQuantity, transition } from './machine';
import { Market } from './market';
import { loadOptions, loadPins, saveOptions, savePins } from './settings';

const CART_URL = 'https://www.tcgplayer.com/cart';
const LOST_CONNECTION =
  'Lost the connection to the TCGplayer tab. It was closed or reloaded, or it was opened before the extension was installed; reload it and try again.';
/** Cart API requests from any tab, including TCGplayer's own pages. */
const CART_API = '*://mpgateway.tcgplayer.com/v1/cart/*';
/** A page that edits the cart sends a burst of requests; wait for it to settle before reading the cart. */
const CART_SETTLE_MS = 500;
/** Grace window after `apply` finishes so late `webRequest.onCompleted` callbacks from our own cart writes are ignored. */
const APPLY_GRACE_MS = 250;

const cartKey = (cart: readonly CartLine[]) =>
  JSON.stringify(cart.map((l) => [l.productId, l.sellerId, l.printing, l.quantity, l.price, l.direct]).toSorted());

type TcgClient = RpcClient.RpcClient<RpcGroup.Rpcs<typeof TcgRpcs>, RpcClientError.RpcClientError>;

interface Connection {
  readonly tabId: number;
  readonly client: TcgClient;
  readonly isClosed: () => boolean;
  readonly close: Effect.Effect<void>;
}

const openConnection = (tabId: number) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const port = browser.tabs.connect(tabId, { name: TCG_PORT });
    let closed = false;
    port.onDisconnect.addListener(() => {
      closed = true;
    });
    const client = yield* RpcClient.make(TcgRpcs).pipe(
      Effect.provideServiceEffect(RpcClient.Protocol, portClientProtocol(port, LOST_CONNECTION)),
      Scope.provide(scope),
    );
    return { tabId, client, isClosed: () => closed, close: Scope.close(scope, Exit.void) } satisfies Connection;
  });

const waitForTabLoad = (tabId: number, acceptAlreadyComplete = true) =>
  Effect.callback<void>((resume) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(listener);
      resume(Effect.void);
    };
    const listener = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    browser.tabs.onUpdated.addListener(listener);
    if (acceptAlreadyComplete) {
      void browser.tabs.get(tabId).then(
        (tab) => {
          if (tab.status === 'complete') finish();
        },
        () => undefined,
      );
    }
    return Effect.sync(() => {
      done = true;
      browser.tabs.onUpdated.removeListener(listener);
    });
  });

/** A lost tab sends the user to the tab picker, because reloading the cart cannot reach it. Any other failure is shown as an error. */
function failureEvent(cause: Cause.Cause<unknown>, note = ''): Event {
  const error = Cause.squash(cause);
  if (error instanceof RpcClientError.RpcClientError) return { _tag: 'TabNeeded', reason: error.reason.message + note };
  return { _tag: 'Failed', error: (Predicate.hasProperty(error, 'message') ? String(error.message) : String(error)) + note };
}

/** What the UI pages drive. They hold a remote copy; the engine itself runs in the background. */
export interface Optimizer {
  readonly getState: () => State;
  readonly subscribe: (listener: () => void) => () => void;
  readonly findTabs: () => Promise<Browser.tabs.Tab[]>;
  /** `reload` first reloads the tab, which injects the content script into tabs opened before install. */
  readonly connect: (tabId: number, reload: boolean) => void;
  readonly openCartTab: () => void;
  readonly reloadCart: () => void;
  readonly setPinned: (productId: ProductId, pinned: boolean) => void;
  readonly setQuantity: (requirementId: string, quantity: number) => void;
  readonly setOptions: (options: SolveOptions) => void;
  readonly excludeSeller: (seller: Seller) => void;
  readonly optimize: () => void;
  readonly cancel: () => void;
  /** Stops the solve and takes the best plan it has found so far. */
  readonly useBestPlan: () => void;
  /** Continues a solve that stopped at its time limit from the plan it found, for `seconds` more. */
  readonly keepSolving: (seconds: number) => void;
  readonly apply: (plan: Plan) => void;
  readonly showCart: () => void;
  readonly dismissError: () => void;
}

export interface Engine extends Omit<Optimizer, 'findTabs'> {
  /** A page opened. `tabId` is the TCGplayer tab it was opened over; it connects the engine if nothing is connected yet. */
  readonly attach: (tabId: number | null) => void;
  /** A job is running, so the background must stay alive. */
  readonly busy: () => boolean;
}

export type Solve = (input: SolveInput, onEvent: (event: SolveEvent) => void) => Effect.Effect<Plan, SolverError>;

/**
 * The optimizer, run in the background so work survives closing the popup.
 * Each command starts at most one job; a new job interrupts the one before
 * it. Jobs report what happens as machine events.
 */
export function createOptimizer(solve: Solve, warm: () => void = warmSolverHost): Engine {
  let state = initialState;
  const listeners = new Set<() => void>();
  /** The running solve's best plan so far, which `useBestPlan` takes. */
  let incumbent: Plan | null = null;
  const dispatch = (event: Event) =>
    Effect.sync(() => {
      const prev = state;
      const next = transition(state, event);
      if (next === state) return;
      if (
        event._tag === 'OptimizeStarted' ||
        event._tag === 'PlanReady' ||
        event._tag === 'Cancelled' ||
        (prev._tag === 'Optimizing' && next._tag !== 'Optimizing')
      ) {
        incumbent = null;
      }
      state = next;
      for (const listener of listeners) listener();
      if (cartDirty && sessionOf(state)) scheduleCartCheck();
    });

  const jobs = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(Effect.runSync(Scope.make()))));
  /** Before the first job, `Connecting` means no page has attached yet. */
  let started = false;
  const run = (job: Effect.Effect<void, unknown>) => {
    started = true;
    return Effect.runFork(
      FiberHandle.run(
        jobs,
        job.pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : dispatch(failureEvent(cause))))),
      ),
    );
  };

  let connection: Connection | null = null;
  /** The live client. Any tcgplayer.com page serves the API, so a tab that navigated gets a fresh connection. */
  const tcg: Effect.Effect<TcgClient> = Effect.suspend(() => {
    if (!connection) return Effect.die('Not connected to a TCGplayer tab.');
    if (!connection.isClosed()) return Effect.succeed(connection.client);
    const { tabId } = connection;
    return connection.close.pipe(
      Effect.andThen(openConnection(tabId)),
      Effect.map((fresh) => {
        connection = fresh;
        return fresh.client;
      }),
    );
  });

  const sellers = new Map<SellerId, Seller>();
  const productCache = new Map<ProductId, Product>();
  const searchCache = new Map<string, readonly Product[]>();
  let market = new Market();
  const reportProgress = (progress: Progress) => dispatch({ _tag: 'ProgressMade', progress });

  const ensureSellers = (sellerIds: readonly SellerId[], onProgress: (progress: Progress) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const missing = [...new Set(sellerIds)].filter((id) => !sellers.has(id));
      if (missing.length === 0) return;
      const client = yield* tcg;
      for (const seller of yield* collectProgress(client.FetchSellers({ sellerIds: missing }), onProgress))
        sellers.set(seller.sellerId, seller);
    });

  const getProductsCached = (client: TcgClient, productIds: readonly ProductId[]) =>
    Effect.gen(function* () {
      const missing = [...new Set(productIds)].filter((id) => !productCache.has(id));
      if (missing.length > 0) {
        const fetched = yield* client.GetProducts({ productIds: missing });
        for (const p of fetched) productCache.set(p.productId, p);
      }
      const out: Product[] = [];
      for (const id of new Set(productIds)) {
        const p = productCache.get(id);
        if (p) out.push(p);
      }
      return out;
    });

  const searchProductsCached = (client: TcgClient, query: string) => {
    const cached = searchCache.get(query);
    if (cached) return Effect.succeed(cached);
    return client.SearchProducts({ query }).pipe(
      Effect.tap((results) =>
        Effect.sync(() => {
          searchCache.set(query, results);
        }),
      ),
    );
  };

  const catalogFor = (session: Pick<Session, 'cart' | 'pins'>) =>
    Effect.gen(function* () {
      const client = yield* tcg;
      return yield* buildRequirements(
        session.cart,
        {
          getProducts: (productIds) => getProductsCached(client, productIds),
          searchProducts: (query) => searchProductsCached(client, query),
          cardPrintings,
          cardPrintingsBatch,
        },
        session.pins,
      );
    });

  const loadSession = (cart: readonly CartLine[], preloaded?: readonly [ReadonlySet<ProductId>, SolveOptions]) =>
    Effect.gen(function* () {
      const [pins, options] = preloaded ?? (yield* Effect.all([loadPins, loadOptions], { concurrency: 'unbounded' }));
      yield* dispatch({ _tag: 'LoadStarted', message: 'Finding interchangeable printings…' });
      const [, catalog] = yield* Effect.all(
        [
          ensureSellers(
            cart.filter((l) => !l.direct).map((l) => l.sellerId),
            () => Effect.void,
          ),
          catalogFor({ cart, pins }),
        ],
        { concurrency: 'unbounded' },
      );
      yield* dispatch({
        _tag: 'Loaded',
        session: { cart, cost: cart.length > 0 ? evaluateCart(cart, sellers) : null, catalog, quantities: new Map(), pins, options },
      });
    });

  const loadCart = Effect.gen(function* () {
    cartDirty = false;
    searchCache.clear();
    yield* dispatch({ _tag: 'LoadStarted', message: 'Reading your cart…' });
    const client = yield* tcg;
    const [cart, pins, options] = yield* Effect.all([client.ReadCart(), loadPins, loadOptions], { concurrency: 'unbounded' });
    yield* loadSession(cart, [pins, options]);
  });

  const connect = (tabId: number, reload: boolean) =>
    Effect.gen(function* () {
      yield* dispatch({ _tag: 'ConnectStarted' });
      if (connection) yield* connection.close;
      connection = null;
      if (reload)
        yield* Effect.all([waitForTabLoad(tabId, false), Effect.promise(() => browser.tabs.reload(tabId))], { concurrency: 'unbounded' });
      connection = yield* openConnection(tabId);
      yield* loadCart;
    });

  const sessionOf = (s: State) => (s._tag === 'Editing' || s._tag === 'Planned' ? s.session : null);

  /** `resume` continues from a plan an earlier solve found before its time limit, for `timeLimitSec` more. */
  const optimize = (session: Session, resume?: { readonly start: Plan; readonly timeLimitSec: number }) =>
    Effect.gen(function* () {
      const options = resume ? { ...session.options, timeLimitSec: resume.timeLimitSec } : session.options;
      const requirements = session.catalog.requirements.flatMap((r): Requirement[] => {
        const quantity = requirementQuantity(session, r);
        return quantity > 0 ? [{ ...r, quantity }] : [];
      });
      yield* dispatch({ _tag: 'OptimizeStarted' });
      if (requirements.length > 0) warm();

      const productIds = [...new Set(requirements.flatMap((r) => r.candidates))];
      const missing = market.missing(productIds, options.conditions);
      if (missing.length > 0) {
        const client = yield* tcg;
        const fetchedListings: Listing[] = [];
        let completed = false;
        yield* client
          .FetchMarket({
            productIds: missing,
            conditions: options.conditions,
            knownSellerIds: [...sellers.keys()],
            excludedSellerKeys: options.excludedSellers.map((s) => s.key),
          })
          .pipe(
            Stream.runForEach((event) => {
              switch (event._tag) {
                case 'Progress':
                  return reportProgress(event);
                case 'ProductListings':
                  return Effect.sync(() => {
                    for (const row of unpackListings(event.rows)) fetchedListings.push(row);
                  });
                case 'SellerBatch':
                  return Effect.sync(() => {
                    for (const seller of unpackSellers(event.rows)) sellers.set(seller.sellerId, seller);
                  });
                case 'Done':
                  return Effect.sync(() => {
                    completed = true;
                  });
              }
            }),
          );
        if (!completed) return yield* Effect.die('market stream ended without a result');
        market.store(missing, options.conditions, fetchedListings);
      }
      const { listings, neededSellerIds } = market.select(productIds, options);
      yield* ensureSellers(neededSellerIds, reportProgress);

      // The plan resumed from stays takeable until the solver finds a better one.
      incumbent = resume?.start ?? null;
      const startTotal = resume && resume.start.shortfall.length === 0 ? resume.start.total : null;
      yield* dispatch({
        _tag: 'ProgressMade',
        progress: {
          _tag: 'Solving',
          elapsedSec: 0,
          reportedAt: Date.now(),
          timeLimitSec: options.timeLimitSec,
          best: startTotal,
          floor: null,
        },
      });
      const inputSellerIds = new Set(neededSellerIds);
      if (resume) {
        for (const order of resume.start.orders) inputSellerIds.add(order.seller.sellerId);
      }
      const inputSellers: Seller[] = [];
      for (const id of inputSellerIds) {
        const seller = sellers.get(id);
        if (seller) inputSellers.push(seller);
      }
      const input = { requirements, listings, sellers: inputSellers, options, ...(resume && { start: resume.start }) };
      const plan = yield* solve(input, (event) => {
        if (event._tag === 'Incumbent') incumbent = event.plan;
        else Effect.runSync(dispatch({ _tag: 'ProgressMade', progress: event }));
      });
      yield* dispatch({ _tag: 'PlanReady', plan });
    });

  const setOptions = (options: SolveOptions) => {
    Effect.runSync(dispatch({ _tag: 'OptionsChanged', options }));
    Effect.runFork(saveOptions(options));
  };

  /**
   * Cart edits made on TCGplayer reload the cart once the session is idle
   * (`Editing` or `Planned`). An edit during a load or an optimize waits for
   * it to finish; the extension's own writes while applying are ignored.
   */
  let cartDirty = false;
  let applyFinishedAt = 0;
  let cartTimer: ReturnType<typeof setTimeout> | undefined;
  const checkCart = () => {
    if (!cartDirty || !connection || !sessionOf(state)) return;
    run(
      Effect.gen(function* () {
        const client = yield* tcg;
        // A lost tab is reported when the user next acts, not by a background check.
        const cart = yield* client.ReadCart().pipe(Effect.option);
        if (Option.isNone(cart)) return;
        cartDirty = false;
        const session = sessionOf(state);
        if (!session || cartKey(cart.value) === cartKey(session.cart)) return;
        yield* dispatch({ _tag: 'LoadStarted', message: 'Your cart changed on TCGplayer. Reloading…' });
        yield* loadSession(cart.value);
      }),
    );
  };
  const scheduleCartCheck = () => {
    clearTimeout(cartTimer);
    cartTimer = setTimeout(checkCart, CART_SETTLE_MS);
  };
  browser.webRequest.onCompleted.addListener(
    (request) => {
      // `validatecart?` (what `ReadCart` sends) and summary GETs only read the cart.
      if (
        state._tag === 'Applying' ||
        Date.now() - applyFinishedAt < APPLY_GRACE_MS ||
        request.method === 'GET' ||
        request.statusCode >= 400 ||
        /\/validatecart\?/.test(request.url)
      ) {
        return;
      }
      cartDirty = true;
      if (sessionOf(state)) scheduleCartCheck();
    },
    { urls: [CART_API] },
  );

  const optimizer: Engine = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach: (tabId) => {
      if (state._tag === 'Connecting' ? started : state._tag !== 'ChoosingTab') return;
      if (tabId !== null) optimizer.connect(tabId, false);
      else if (state._tag === 'Connecting')
        Effect.runSync(dispatch({ _tag: 'TabNeeded', reason: 'Choose the TCGplayer tab whose cart to optimize.' }));
    },
    busy: () =>
      state._tag === 'Loading' || state._tag === 'Optimizing' || state._tag === 'Applying' || (state._tag === 'Connecting' && started),
    connect: (tabId, reload) => run(connect(tabId, reload)),
    openCartTab: () => {
      started = true;
      Effect.runSync(dispatch({ _tag: 'ConnectStarted' }));
      run(
        Effect.gen(function* () {
          const tab = yield* Effect.promise(() => browser.tabs.create({ url: CART_URL, active: false }));
          if (tab.id === undefined) {
            yield* dispatch({ _tag: 'Failed', error: 'Could not open a TCGplayer cart tab.' });
            return;
          }
          yield* waitForTabLoad(tab.id);
          yield* connect(tab.id, false);
        }),
      );
    },
    reloadCart: () => run(loadCart),
    setPinned: (productId, pinned) => {
      const session = sessionOf(state);
      if (!session) return;
      const pins = new Set(session.pins);
      if (pinned) pins.add(productId);
      else pins.delete(productId);
      run(
        Effect.gen(function* () {
          yield* dispatch({ _tag: 'PinsChanged', pins });
          const catalog = yield* catalogFor({ cart: session.cart, pins });
          yield* savePins(pins);
          yield* dispatch({ _tag: 'Loaded', session: { ...session, pins, catalog, quantities: new Map() } });
        }),
      );
    },
    setQuantity: (requirementId, quantity) => Effect.runSync(dispatch({ _tag: 'QuantityChanged', requirementId, quantity })),
    setOptions,
    excludeSeller: (seller) => {
      const session = sessionOf(state);
      if (!session || session.options.excludedSellers.some((s) => s.key === seller.sellerKey)) return;
      setOptions({
        ...session.options,
        excludedSellers: [...session.options.excludedSellers, { key: seller.sellerKey, name: seller.name }],
      });
      optimizer.optimize();
    },
    optimize: () => {
      const session = sessionOf(state);
      if (session) run(optimize(session));
    },
    keepSolving: (seconds) => {
      if (state._tag !== 'Planned' || state.plan.status !== 'feasible' || !Number.isFinite(seconds)) return;
      run(optimize(state.session, { start: state.plan, timeLimitSec: Math.max(1, Math.round(seconds)) }));
    },
    cancel: () => {
      incumbent = null;
      Effect.runFork(FiberHandle.clear(jobs).pipe(Effect.andThen(dispatch({ _tag: 'Cancelled' }))));
    },
    useBestPlan: () => {
      const plan = incumbent;
      if (state._tag !== 'Optimizing' || !plan) return;
      incumbent = null;
      Effect.runFork(FiberHandle.clear(jobs).pipe(Effect.andThen(dispatch({ _tag: 'PlanReady', plan }))));
    },
    apply: (plan) => {
      if (state._tag !== 'Planned') return;
      run(
        Effect.gen(function* () {
          yield* dispatch({ _tag: 'ApplyStarted', plan });
          const client = yield* tcg;
          yield* client.ClearCart();
          const results = yield* collectProgress(client.AddToCart({ items: planToCartAdds(plan) }), reportProgress);
          const cart = yield* client.ReadCart();
          yield* ensureSellers(
            cart.filter((l) => !l.direct).map((l) => l.sellerId),
            () => Effect.void,
          );
          // The cart now holds those listings, so their quantities and prices have moved.
          market = new Market();
          yield* dispatch({ _tag: 'CartReplaced', results, cost: cart.length > 0 ? evaluateCart(cart, sellers) : null });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : dispatch(failureEvent(cause, ' Your cart may be partially updated; reload it on TCGplayer to check.')),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              applyFinishedAt = Date.now();
            }),
          ),
        ),
      );
    },
    showCart: () => {
      if (connection) void browser.tabs.update(connection.tabId, { active: true, url: CART_URL });
    },
    dismissError: () => Effect.runSync(dispatch({ _tag: 'ErrorDismissed' })),
  };
  return optimizer;
}
