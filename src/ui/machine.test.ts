import { describe, expect, it } from '@/effect-test';
import { Option, Schema } from 'effect';
import {
  type CartAddResult,
  DEFAULT_SOLVE_OPTIONS,
  type Plan,
  ProductId,
  type Progress,
  type Requirement,
  SellerId,
  SellerKey,
  Sku,
  SolveOptions,
  type SolveProgress,
} from '@/core/domain';
import { type Event, type Session, type State, initialState, requirementQuantity, transition } from './machine';

const pid1 = ProductId.make(101);
const pid2 = ProductId.make(202);

const reqA: Requirement = {
  id: 'card:a',
  label: 'Card A',
  quantity: 2,
  candidates: [pid1],
  pinned: false,
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    cart: [
      {
        productId: pid1,
        sellerId: SellerId.make(1),
        printing: 'Normal',
        quantity: 2,
        price: 1.5,
        direct: false,
      },
    ],
    cost: { itemTotal: 3, shippingTotal: 1.49, total: 4.49 },
    catalog: {
      products: new Map(),
      requirements: [reqA],
    },
    quantities: new Map(),
    pins: new Set([pid1]),
    options: DEFAULT_SOLVE_OPTIONS,
    ...overrides,
  };
}

const samplePlan: Plan = {
  status: 'feasible',
  orders: [],
  itemTotal: 3,
  shippingTotal: 0,
  total: 3,
  shortfall: [],
};

const cartProgress: Progress = { _tag: 'Progress', phase: 'cart', done: 1, total: 3 };
const listingsProgress: Progress = { _tag: 'Progress', phase: 'listings', done: 2, total: 5 };
const solveProgress: SolveProgress = {
  _tag: 'Solving',
  elapsedSec: 1.5,
  reportedAt: 1_700_000_000_000,
  timeLimitSec: 150,
  best: 12.34,
  floor: 11.0,
};

const addResult: CartAddResult = {
  _tag: 'Added',
  request: {
    sku: Sku.make(1001),
    sellerId: SellerId.make(1),
    sellerKey: SellerKey.make('k1'),
    customListingKey: null,
    price: 1.5,
    quantity: 2,
    direct: false,
  },
  quantityInCart: 2,
  currentPrice: 1.5,
};

describe('transition', () => {
  it('transitions Planned -> Editing on OptionsChanged and clears error', () => {
    const session = makeSession();
    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: 'previous error' };
    const nextOptions: SolveOptions = { ...DEFAULT_SOLVE_OPTIONS, includeDirect: true, minSellerRating: 99 };

    const next = transition(planned, { _tag: 'OptionsChanged', options: nextOptions });
    expect(next).toEqual({
      _tag: 'Editing',
      session: { ...session, options: nextOptions },
      error: null,
    });
  });

  it('updates options in Editing and ignores OptionsChanged in non-editable states', () => {
    const session = makeSession();
    const nextOptions: SolveOptions = { ...DEFAULT_SOLVE_OPTIONS, maxPackages: 2 };

    const editing: State = { _tag: 'Editing', session, error: 'old error' };
    expect(transition(editing, { _tag: 'OptionsChanged', options: nextOptions })).toEqual({
      _tag: 'Editing',
      session: { ...session, options: nextOptions },
      error: null,
    });

    const nonEditable: State[] = [
      initialState,
      { _tag: 'ChoosingTab', reason: 'pick one' },
      { _tag: 'Loading', message: 'Loading…', session },
      { _tag: 'LoadFailed', error: 'boom' },
      { _tag: 'Optimizing', session, progress: null },
      { _tag: 'Applying', session, plan: samplePlan, progress: null },
      { _tag: 'Applied', session, plan: samplePlan, results: [addResult], cost: session.cost },
    ];
    for (const state of nonEditable) {
      expect(transition(state, { _tag: 'OptionsChanged', options: nextOptions })).toBe(state);
    }
  });

  it('preserves old pins on PinsChanged while Loading so Failed never desyncs pins from catalog', () => {
    const session = makeSession({ pins: new Set([pid1]) });
    const nextPins = new Set([pid1, pid2]);

    for (const start of [
      { _tag: 'Editing', session, error: null } as const,
      { _tag: 'Planned', session, plan: samplePlan, error: null } as const,
    ]) {
      const loading = transition(start, { _tag: 'PinsChanged', pins: nextPins });
      expect(loading._tag).toBe('Loading');
      if (loading._tag !== 'Loading') throw new Error('expected Loading');
      expect(loading.session).toBe(session);
      expect(loading.session?.pins).toEqual(new Set([pid1]));

      const afterFail = transition(loading, { _tag: 'Failed', error: 'Catalog fetch failed' });
      expect(afterFail).toEqual({
        _tag: 'Editing',
        session,
        error: 'Catalog fetch failed',
      });
      if (afterFail._tag === 'Editing') {
        expect(afterFail.session.pins).toEqual(new Set([pid1]));
      }
    }
  });

  it('commits new pins and catalog only when Loaded arrives from Loading', () => {
    const oldSession = makeSession({ pins: new Set([pid1]) });
    const newSession = makeSession({ pins: new Set([pid1, pid2]) });
    const loading = transition({ _tag: 'Editing', session: oldSession, error: null }, { _tag: 'PinsChanged', pins: newSession.pins });
    const loaded = transition(loading, { _tag: 'Loaded', session: newSession });

    expect(loaded).toEqual({ _tag: 'Editing', session: newSession, error: null });
    // Loaded is ignored outside Loading.
    expect(transition(loaded, { _tag: 'Loaded', session: oldSession })).toBe(loaded);
  });

  it('accepts ApplyStarted only in Planned and ignores it in every other state', () => {
    const session = makeSession();
    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: null };
    const applying = transition(planned, { _tag: 'ApplyStarted', plan: samplePlan });
    expect(applying).toEqual({ _tag: 'Applying', session, plan: samplePlan, progress: null });

    const otherStates: State[] = [
      initialState,
      { _tag: 'ChoosingTab', reason: 'pick one' },
      { _tag: 'Loading', message: 'Loading…', session: null },
      { _tag: 'Loading', message: 'Loading…', session },
      { _tag: 'LoadFailed', error: 'boom' },
      { _tag: 'Editing', session, error: null },
      { _tag: 'Optimizing', session, progress: solveProgress },
      { _tag: 'Applying', session, plan: samplePlan, progress: cartProgress },
      { _tag: 'Applied', session, plan: samplePlan, results: [addResult], cost: session.cost },
    ];
    for (const state of otherStates) {
      expect(transition(state, { _tag: 'ApplyStarted', plan: samplePlan })).toBe(state);
    }
  });

  it('handles Cancelled and PlanReady only in Optimizing', () => {
    const session = makeSession();
    const optimizing: State = { _tag: 'Optimizing', session, progress: solveProgress };

    expect(transition(optimizing, { _tag: 'Cancelled' })).toEqual({ _tag: 'Editing', session, error: null });
    expect(transition(optimizing, { _tag: 'PlanReady', plan: samplePlan })).toEqual({
      _tag: 'Planned',
      session,
      plan: samplePlan,
      error: null,
    });

    const editing: State = { _tag: 'Editing', session, error: null };
    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: null };
    const applying: State = { _tag: 'Applying', session, plan: samplePlan, progress: null };
    for (const state of [initialState, editing, planned, applying]) {
      expect(transition(state, { _tag: 'Cancelled' })).toBe(state);
      expect(transition(state, { _tag: 'PlanReady', plan: samplePlan })).toBe(state);
    }
  });

  it('handles ProgressMade in Optimizing and Applying while rejecting Solving progress in Applying', () => {
    const session = makeSession();
    const optimizing: State = { _tag: 'Optimizing', session, progress: null };
    const optListings = transition(optimizing, { _tag: 'ProgressMade', progress: listingsProgress });
    expect(optListings).toEqual({ _tag: 'Optimizing', session, progress: listingsProgress });
    if (optListings._tag === 'Optimizing') expect(optListings.session).toBe(session);

    const optSolving = transition(optListings, { _tag: 'ProgressMade', progress: solveProgress });
    expect(optSolving).toEqual({ _tag: 'Optimizing', session, progress: solveProgress });
    if (optSolving._tag === 'Optimizing') expect(optSolving.session).toBe(session);

    const applying: State = { _tag: 'Applying', session, plan: samplePlan, progress: null };
    const appProgress = transition(applying, { _tag: 'ProgressMade', progress: cartProgress });
    expect(appProgress).toEqual({ _tag: 'Applying', session, plan: samplePlan, progress: cartProgress });
    if (appProgress._tag === 'Applying') {
      expect(appProgress.session).toBe(session);
      expect(appProgress.plan).toBe(samplePlan);
    }

    // Solving progress must not overwrite Applying progress.
    expect(transition(appProgress, { _tag: 'ProgressMade', progress: solveProgress })).toBe(appProgress);

    // Ignored outside Optimizing / Applying.
    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: null };
    expect(transition(planned, { _tag: 'ProgressMade', progress: listingsProgress })).toBe(planned);
  });

  it('handles CartReplaced only in Applying', () => {
    const session = makeSession();
    const newCost = { itemTotal: 3, shippingTotal: 0, total: 3 };
    const applying: State = { _tag: 'Applying', session, plan: samplePlan, progress: cartProgress };

    expect(transition(applying, { _tag: 'CartReplaced', results: [addResult], cost: newCost })).toEqual({
      _tag: 'Applied',
      session,
      plan: samplePlan,
      results: [addResult],
      cost: newCost,
    });

    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: null };
    expect(transition(planned, { _tag: 'CartReplaced', results: [addResult], cost: newCost })).toBe(planned);
  });

  it('handles ErrorDismissed only in Editing and Planned', () => {
    const session = makeSession();
    const editingErr: State = { _tag: 'Editing', session, error: 'failed' };
    const plannedErr: State = { _tag: 'Planned', session, plan: samplePlan, error: 'apply failed' };

    expect(transition(editingErr, { _tag: 'ErrorDismissed' })).toEqual({ _tag: 'Editing', session, error: null });
    expect(transition(plannedErr, { _tag: 'ErrorDismissed' })).toEqual({ _tag: 'Planned', session, plan: samplePlan, error: null });

    const loadFailed: State = { _tag: 'LoadFailed', error: 'fatal' };
    expect(transition(loadFailed, { _tag: 'ErrorDismissed' })).toBe(loadFailed);
  });

  it('handles Failed transitions across Connecting, Loading, Optimizing, and Applying', () => {
    const session = makeSession();
    expect(transition(initialState, { _tag: 'Failed', error: 'no tab' })).toEqual({ _tag: 'LoadFailed', error: 'no tab' });
    expect(transition({ _tag: 'Loading', message: 'Reading…', session: null }, { _tag: 'Failed', error: 'net' })).toEqual({
      _tag: 'LoadFailed',
      error: 'net',
    });
    expect(transition({ _tag: 'Loading', message: 'Reloading…', session }, { _tag: 'Failed', error: 'net' })).toEqual({
      _tag: 'Editing',
      session,
      error: 'net',
    });
    expect(transition({ _tag: 'Optimizing', session, progress: solveProgress }, { _tag: 'Failed', error: 'solver' })).toEqual({
      _tag: 'Editing',
      session,
      error: 'solver',
    });
    expect(
      transition({ _tag: 'Applying', session, plan: samplePlan, progress: cartProgress }, { _tag: 'Failed', error: 'partial' }),
    ).toEqual({
      _tag: 'Planned',
      session,
      plan: samplePlan,
      error: 'partial',
    });
  });

  it('handles QuantityChanged, OptimizeStarted, LoadStarted, ConnectStarted, TabNeeded, and requirementQuantity', () => {
    const session = makeSession();
    expect(requirementQuantity(session, reqA)).toBe(2);

    const planned: State = { _tag: 'Planned', session, plan: samplePlan, error: null };
    const edited = transition(planned, { _tag: 'QuantityChanged', requirementId: reqA.id, quantity: 4 });
    expect(edited._tag).toBe('Editing');
    if (edited._tag !== 'Editing') throw new Error('expected Editing');
    expect(requirementQuantity(edited.session, reqA)).toBe(4);
    // Original quantities map is not mutated.
    expect(session.quantities.has(reqA.id)).toBe(false);

    const optimizing = transition(edited, { _tag: 'OptimizeStarted' });
    expect(optimizing).toEqual({ _tag: 'Optimizing', session: edited.session, progress: null });

    const tabNeeded = transition(optimizing, { _tag: 'TabNeeded', reason: 'tab closed' });
    expect(tabNeeded).toEqual({ _tag: 'ChoosingTab', reason: 'tab closed' });
    expect(transition(tabNeeded, { _tag: 'ConnectStarted' })).toEqual({ _tag: 'Connecting' });

    const loadingFresh = transition(initialState, { _tag: 'LoadStarted', message: 'Reading…' });
    expect(loadingFresh).toEqual({ _tag: 'Loading', message: 'Reading…', session: null });
    expect(transition(loadingFresh, { _tag: 'LoadStarted', message: 'Finding…' })).toEqual({
      _tag: 'Loading',
      message: 'Finding…',
      session: null,
    });
    const ignoredInOpt: Event = { _tag: 'LoadStarted', message: 'ignored' };
    expect(transition(optimizing, ignoredInOpt)).toBe(optimizing);
  });
});

describe('SolveOptions defaults', () => {
  it('defaults includeDirect to false and decodes legacy stored options without includeDirect', () => {
    expect(DEFAULT_SOLVE_OPTIONS.includeDirect).toBe(false);

    const legacy = {
      minSellerRating: 99,
      conditions: ['Near Mint', 'Lightly Played'],
      excludedSellers: [],
      maxPackages: 3,
    };
    const decoded = Schema.decodeUnknownOption(SolveOptions)(legacy);
    expect(Option.isSome(decoded)).toBe(true);
    if (Option.isSome(decoded)) {
      expect(decoded.value.includeDirect).toBe(false);
      expect(decoded.value.timeLimitSec).toBe(150);
      expect(decoded.value.minSellerRating).toBe(99);
    }
  });
});
