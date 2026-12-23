import { describe, expect, it } from '@/effect-test';
import { Deferred, Effect, Fiber, Layer } from 'effect';
import { HttpClientRequest } from 'effect/http';
import { type Listing, ProductId, type Progress, type Seller, SellerId, SellerKey, Sku } from '@/core/domain';
import { type ListingSlice, fetchMarket, packSellerBatches, searchProducts, splitByPrice, splitBySeller } from './api';
import { ConcurrencyPool, TcgHttp } from './http';
import { packListings, packSellers, unpackListings, unpackSellers } from './rpcs';

/** Slices must tile the parent range exactly: adjacent, non-overlapping, same outer bounds. */
function expectTiles(parent: ListingSlice, slices: readonly ListingSlice[]) {
  expect(slices.length).toBeGreaterThan(1);
  expect(slices[0]!.lo).toBe(parent.lo);
  expect(slices.at(-1)!.hi).toBe(parent.hi);
  for (let i = 1; i < slices.length; i++) expect(slices[i]!.lo).toBe(slices[i - 1]!.hi! + 1);
  for (const s of slices) if (s.lo !== null && s.hi !== null) expect(s.lo).toBeLessThanOrEqual(s.hi);
}

describe('splitByPrice', () => {
  it('groups prices into page-sized ranges and isolates a price that fills a page alone', () => {
    // Float32 values as the API aggregates them.
    const buckets = [
      { value: 0.25, count: 664 },
      { value: 0.20000000298023224, count: 30 },
      { value: 0.30000001192092896, count: 30 },
      { value: 0.10000000149011612, count: 15 },
    ];
    const slices = splitByPrice({ lo: null, hi: null }, buckets);
    expectTiles({ lo: null, hi: null }, slices);
    expect(slices).toContainEqual({ lo: 25, hi: 25 });
    expect(slices).toContainEqual({ lo: null, hi: 24 });
  });

  it('splits a range whose listed prices fit a page, since unlisted prices must overflow it', () => {
    const parent = { lo: 10, hi: 40 };
    const slices = splitByPrice(parent, [
      { value: 0.2, count: 10 },
      { value: 0.3, count: 10 },
    ]);
    expectTiles(parent, slices);
  });

  it('ignores prices outside the slice and gives up on a single price', () => {
    expect(splitByPrice({ lo: 10, hi: 20 }, [{ value: 0.5, count: 100 }])).toEqual([]);
    expect(splitByPrice({ lo: 25, hi: 25 }, [{ value: 0.25, count: 100 }])).toEqual([]);
  });
});

describe('splitBySeller', () => {
  it('batches sellers into pages and excludes them all from a remainder slice', () => {
    const buckets = Array.from({ length: 30 }, (_, i) => ({ value: `s${i}`, count: 2 }));
    const slices = splitBySeller({ lo: 25, hi: 25 }, buckets, 100);
    const batches = slices.filter((s) => s.sellers);
    expect(batches.flatMap((s) => s.sellers)).toEqual(buckets.map((b) => b.value));
    expect(batches.map((s) => s.sellers!.length)).toEqual([25, 5]);
    expect(slices.at(-1)).toEqual({ lo: 25, hi: 25, excluded: buckets.map((b) => b.value) });
  });

  it('adds no remainder when the listed sellers cover the slice', () => {
    const slices = splitBySeller({ lo: 25, hi: 25 }, [{ value: 'a', count: 60 }], 60);
    expect(slices).toEqual([{ lo: 25, hi: 25, sellers: ['a'] }]);
  });
});

describe('packSellerBatches', () => {
  it('skips sellers fully seen on page 0, keeps partial sellers, FFD-packs <= 50, and separates > 50 overs', () => {
    const buckets = [
      { value: 'mega', count: 60 },
      { value: 'done1', count: 1 },
      { value: 'done2', count: 2 },
      { value: 'partial', count: 3 },
      { value: 'b30', count: 30 },
      { value: 'b20', count: 20 },
      { value: 'b18', count: 18 },
      { value: 'b29', count: 29 },
    ];
    const seen = new Map([
      ['done1', 1],
      ['done2', 2],
      ['partial', 1],
    ]);
    const { batches, overs } = packSellerBatches({ lo: 10, hi: 50 }, buckets, seen);
    expect(overs).toEqual(['mega']);
    // 30 + 20 = 50 in bin 1; 29 + 18 + 3 = 50 in bin 2 -> exactly 2 full batches!
    expect(batches).toHaveLength(2);
    expect(batches.flatMap((b) => b.sellers!).toSorted()).toEqual(['b18', 'b20', 'b29', 'b30', 'partial']);
    for (const b of batches) expect({ lo: b.lo, hi: b.hi }).toEqual({ lo: 10, hi: 50 });
  });
});

describe('splitByPrice macro chunks', () => {
  it('groups prices into custom macro-chunk sizes while tiling outer bounds', () => {
    const buckets = [
      { value: 0.1, count: 400 },
      { value: 0.2, count: 450 },
      { value: 0.25, count: 950 },
      { value: 0.3, count: 300 },
      { value: 0.4, count: 400 },
    ];
    const slices = splitByPrice({ lo: null, hi: null }, buckets, 900);
    expectTiles({ lo: null, hi: null }, slices);
    expect(slices).toEqual([
      { lo: null, hi: 24 },
      { lo: 25, hi: 25 },
      { lo: 26, hi: null },
    ]);
  });
});

describe('ConcurrencyPool', () => {
  it.live('enforces max limit, halves on throttle, recovers on successes, and releases on interrupt', () =>
    Effect.gen(function* () {
      const pool = new ConcurrencyPool(4, 2);
      expect(pool.currentLimit).toBe(4);
      pool.onThrottle();
      expect(pool.currentLimit).toBe(2);
      pool.onThrottle();
      expect(pool.currentLimit).toBe(2); // floor
      for (let i = 0; i < 8; i++) pool.onSuccess();
      expect(pool.currentLimit).toBe(3);

      // Interrupt a queued waiter and confirm permits are not leaked.
      const gate = yield* Deferred.make<void>();
      const hold = pool.withPermit(Deferred.await(gate));
      const f1 = yield* Effect.forkChild(hold);
      const f2 = yield* Effect.forkChild(hold);
      const f3 = yield* Effect.forkChild(hold);
      const queued = yield* Effect.forkChild(pool.withPermit(Effect.succeed('late')));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(queued);
      yield* Deferred.succeed(gate, undefined);
      yield* Effect.forEach([f1, f2, f3], Fiber.join, { concurrency: 'unbounded' });
      expect(yield* pool.withPermit(Effect.succeed('ok'))).toBe('ok');

      // Cooldown pauses new dispatches without leaking timers on completion or interrupt.
      pool.onThrottle(30);
      const t0 = Date.now();
      expect(yield* pool.withPermit(Effect.succeed('cooled'))).toBe('cooled');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(20);
    }),
  );

  it.live('TcgHttp retries HTTP 429 and 200-wrapped 500 envelope errors transiently', () =>
    Effect.gen(function* () {
      let calls = 0;
      const fakeFetch = (async () => {
        calls++;
        if (calls === 1) return new Response('{"status":429}', { status: 429 });
        if (calls === 2) {
          return new Response(
            JSON.stringify({
              errors: ['An exceptional case occurred and the request could not be completed.\n\nStatus: 500\nResponse: '],
              results: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ errors: [], results: [{ ok: true }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      const layer = TcgHttp.layerWithFetch(fakeFetch);
      const result = yield* Effect.gen(function* () {
        const http = yield* TcgHttp;
        return yield* http.firstRaw('listings', HttpClientRequest.get('https://mp-search-api.tcgplayer.com/v1/product/1/listings'));
      }).pipe(Effect.provide(layer));
      expect(result).toEqual({ ok: true });
      expect(calls).toBe(3);
    }),
  );
});

describe('compact RPC packing', () => {
  it('round-trips Listing and Seller fields losslessly', () => {
    const listings: Listing[] = [
      {
        listingId: 101,
        productId: ProductId.make(550174),
        sku: Sku.make(7911211),
        sellerId: SellerId.make(42),
        sellerKey: SellerKey.make('abc'),
        sellerName: 'Shop A',
        price: 1.25,
        quantity: 3,
        condition: 'Near Mint',
        printing: 'Holofoil',
        direct: false,
        directStock: 0,
        customListingKey: null,
      },
      {
        listingId: 102,
        productId: ProductId.make(550174),
        sku: Sku.make(7911212),
        sellerId: SellerId.make(99),
        sellerKey: SellerKey.make('def'),
        sellerName: 'Shop B',
        price: 2.5,
        quantity: 1,
        condition: 'Damaged',
        printing: 'Reverse Holofoil',
        direct: true,
        directStock: 4,
        customListingKey: 'nu-123',
      },
    ];
    expect(unpackListings(JSON.parse(JSON.stringify(packListings(listings))))).toEqual(listings);

    const sellers: Seller[] = [
      {
        sellerId: SellerId.make(1),
        sellerKey: SellerKey.make('s1'),
        name: 'Flat Shop',
        rating: null,
        sales: '10+',
        shipping: { _tag: 'Flat', price: 1.49 },
      },
      {
        sellerId: SellerId.make(2),
        sellerKey: SellerKey.make('s2'),
        name: 'Free Over 5',
        rating: 99.8,
        sales: '5000+',
        shipping: { _tag: 'Threshold', under: 1.49, over: 0, threshold: 5 },
      },
    ];
    expect(unpackSellers(JSON.parse(JSON.stringify(packSellers(sellers))))).toEqual(sellers);
  });
});

function readJsonBody<T>(body: unknown): T {
  if (typeof body === 'object' && body !== null && 'body' in body && body.body instanceof Uint8Array) {
    return JSON.parse(new TextDecoder().decode(body.body)) as T;
  }
  throw new Error('expected Uint8Array request body');
}

describe('fetchMarket & searchProducts', () => {
  it.live('fetches search pages 1..N in parallel after page 0', () =>
    Effect.gen(function* () {
      const seenFroms: number[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const mockHttp = Layer.succeed(
        TcgHttp,
        TcgHttp.of({
          json: () => Effect.die('unused'),
          envelope: () => Effect.die('unused'),
          firstRaw: () => Effect.die('unused'),
          send: () => Effect.die('unused'),
          first: (_ep, req) =>
            Effect.gen(function* () {
              const body = readJsonBody<{ from: number }>(req.body);
              seenFroms.push(body.from);
              inFlight++;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              yield* Effect.sleep('15 millis');
              inFlight--;
              return {
                totalResults: 120,
                results: Array.from({ length: body.from === 100 ? 20 : 50 }, (_, i) => ({
                  productId: ProductId.make(body.from + i + 1),
                  productName: `Card ${body.from + i + 1}`,
                  setName: 'Set',
                })),
              } as never;
            }),
        }),
      );
      const products = yield* searchProducts('Ultra Ball').pipe(Effect.provide(mockHttp));
      expect(products).toHaveLength(120);
      expect(seenFroms[0]).toBe(0);
      expect(seenFroms.slice(1).toSorted((a, b) => a - b)).toEqual([50, 100]);
      expect(maxInFlight).toBe(2);
    }),
  );

  it.live('pipelines seller fetches while keeping first.results and skipping known/excluded/direct sellers', () =>
    Effect.gen(function* () {
      // 300 listings on one product across 300 distinct sellers -> triggers sellerKey-first + 1 pipelined seller batch of 250 + tail!
      const pid = ProductId.make(550174);
      const allRows = Array.from({ length: 300 }, (_, i) => ({
        listingId: i + 1,
        productId: 550174,
        productConditionId: 7911211,
        sellerId: String(i + 1),
        sellerKey: `sk${i + 1}`,
        sellerName: `Seller ${i + 1}`,
        price: 0.25 + Math.floor(i / 20) * 0.05,
        quantity: 1,
        condition: 'Near Mint Foil',
        printing: 'Holofoil',
        directListing: i === 0,
        directInventory: i === 0 ? 2 : 0,
      }));
      const sellerBatchesFetched: number[][] = [];
      let listingReqs = 0;

      const mockHttp = Layer.succeed(
        TcgHttp,
        TcgHttp.of({
          json: () => Effect.die('unused'),
          envelope: () => Effect.die('unused'),
          send: () => Effect.die('unused'),
          first: (_ep, req) =>
            Effect.sync(() => {
              const payload = readJsonBody<Array<{ sellerId: number }>>(req.body);
              sellerBatchesFetched.push(payload.map((p) => p.sellerId));
              return payload.map((p) => ({
                sellerId: SellerId.make(p.sellerId),
                sellerKey: SellerKey.make(`sk${p.sellerId}`),
                displayName: `Seller ${p.sellerId}`,
                rating: 99.5,
                completedSalesRank: '100+',
                sellerShippingOptions: [
                  {
                    shippingMethodCode: 'TCGFIRSTCLASS',
                    thresholdPrice: 5,
                    shippingPriceUnderThreshold: 1.49,
                    shippingPriceOverThreshold: 0,
                  },
                ],
              })) as never;
            }),
          firstRaw: (_ep, req) =>
            Effect.sync(() => {
              listingReqs++;
              const body = readJsonBody<{
                filters: { term: { sellerKey?: string[] } };
                aggregations: string[];
              }>(req.body);
              const filterSellers = body.filters.term.sellerKey ? new Set(body.filters.term.sellerKey) : null;
              const matched = filterSellers ? allRows.filter((r) => filterSellers.has(r.sellerKey)) : allRows;
              const sellerCounts = new Map<string, number>();
              for (const r of matched) sellerCounts.set(r.sellerKey, (sellerCounts.get(r.sellerKey) ?? 0) + 1);
              return {
                totalResults: matched.length,
                results: matched.slice(0, 50),
                aggregations: body.aggregations.includes('sellerKey')
                  ? { sellerKey: [...sellerCounts.entries()].map(([value, count]) => ({ value, count })) }
                  : undefined,
              };
            }),
        }),
      );

      const streamedListings: Listing[] = [];
      const streamedSellers: Seller[] = [];
      const progressLog: Progress[] = [];
      yield* fetchMarket({
        productIds: [pid],
        conditions: ['Near Mint'],
        knownSellerIds: [SellerId.make(2)],
        excludedSellerKeys: [SellerKey.make('sk3')],
        onProgress: (p) => Effect.sync(() => void progressLog.push(p)),
        onProductListings: (_id, rows) => Effect.sync(() => void streamedListings.push(...rows)),
        onSellerBatch: (rows) => Effect.sync(() => void streamedSellers.push(...rows)),
      }).pipe(Effect.provide(mockHttp));

      // Root (50 kept) + 5 full-50 batches = 6 requests exact (vs 1 + 6+ in old splitter)!
      expect(listingReqs).toBe(6);
      expect(streamedListings).toHaveLength(300);
      // 300 sellers minus seller 1 (direct), seller 2 (known), seller 3 (excluded) = 297 fetched in <= 2 pipelined batches
      const fetchedIds = sellerBatchesFetched.flat();
      expect(fetchedIds).toHaveLength(297);
      expect(fetchedIds).not.toContain(1);
      expect(fetchedIds).not.toContain(2);
      expect(fetchedIds).not.toContain(3);
      expect(sellerBatchesFetched.length).toBeLessThanOrEqual(2);
      for (const b of sellerBatchesFetched) expect(b.length).toBeLessThanOrEqual(250);
      expect(streamedSellers).toHaveLength(297);
      const lastListingProgress = progressLog.filter((p) => p.phase === 'listings').at(-1);
      expect(lastListingProgress).toEqual({ _tag: 'Progress', phase: 'listings', done: 6, total: 6 });
    }),
  );

  it.live('macro-chunks >1,000-seller products losslessly and cancels in-flight seller fibers on interrupt', () =>
    Effect.gen(function* () {
      // 1,250 distinct sellers across 3 price points ($0.10: 450, $0.20: 400, $0.30: 400).
      // Root sellerKey agg caps at 1,000 (< 1,250), forcing macro-price-chunking into 2 chunks (<= 900 each).
      const pid = ProductId.make(610426);
      const prices = [0.1, 0.2, 0.3] as const;
      const allRows = Array.from({ length: 1250 }, (_, i) => ({
        listingId: i + 1,
        productId: 610426,
        productConditionId: 8000001,
        sellerId: String(i + 1),
        sellerKey: `s${i + 1}`,
        sellerName: `Seller ${i + 1}`,
        price: i < 450 ? prices[0] : i < 850 ? prices[1] : prices[2],
        quantity: 1,
        condition: 'Near Mint',
        printing: 'Normal',
        directListing: false,
        directInventory: 0,
      }));
      let listingReqs = 0;
      const makeMock = (hangSellers?: { started: Deferred.Deferred<void>; interrupted: Deferred.Deferred<void> }) =>
        Layer.succeed(
          TcgHttp,
          TcgHttp.of({
            json: () => Effect.die('unused'),
            envelope: () => Effect.die('unused'),
            send: () => Effect.die('unused'),
            first: (_ep, req) => {
              if (hangSellers) {
                return Deferred.succeed(hangSellers.started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(hangSellers.interrupted, undefined)),
                ) as never;
              }
              return Effect.sync(() => {
                const payload = readJsonBody<Array<{ sellerId: number }>>(req.body);
                return payload.map((p) => ({
                  sellerId: SellerId.make(p.sellerId),
                  sellerKey: SellerKey.make(`s${p.sellerId}`),
                  displayName: `Seller ${p.sellerId}`,
                  rating: 99,
                  completedSalesRank: '500+',
                  sellerShippingOptions: [
                    {
                      shippingMethodCode: 'TCGFIRSTCLASS',
                      thresholdPrice: 5,
                      shippingPriceUnderThreshold: 1.49,
                      shippingPriceOverThreshold: 0,
                    },
                  ],
                })) as never;
              });
            },
            firstRaw: (_ep, req) =>
              Effect.sync(() => {
                listingReqs++;
                const body = readJsonBody<{
                  filters: { term: { sellerKey?: string[] }; range: { price?: { gte?: number; lte?: number } } };
                  aggregations: string[];
                }>(req.body);
                const filterSellers = body.filters.term.sellerKey ? new Set(body.filters.term.sellerKey) : null;
                const pr = body.filters.range.price;
                const matched = allRows.filter(
                  (r) =>
                    (!filterSellers || filterSellers.has(r.sellerKey)) &&
                    (pr?.gte === undefined || r.price >= pr.gte) &&
                    (pr?.lte === undefined || r.price <= pr.lte),
                );
                const sellerCounts = new Map<string, number>();
                const priceCounts = new Map<number, number>();
                for (const r of matched) {
                  sellerCounts.set(r.sellerKey, (sellerCounts.get(r.sellerKey) ?? 0) + 1);
                  priceCounts.set(r.price, (priceCounts.get(r.price) ?? 0) + 1);
                }
                const aggs: Record<string, unknown> = {};
                if (body.aggregations.includes('sellerKey')) {
                  // Simulate TCGplayer's 1,000-bucket sellerKey cap.
                  aggs.sellerKey = [...sellerCounts.entries()].slice(0, 1000).map(([value, count]) => ({ value, count }));
                }
                if (body.aggregations.includes('price')) {
                  aggs.price = [...priceCounts.entries()].map(([value, count]) => ({ value, count }));
                }
                return { totalResults: matched.length, results: matched.slice(0, 50), aggregations: aggs };
              }),
          }),
        );

      // 1. Lossless macro-chunking check
      const gotListings = new Map<number, Listing>();
      const gotSellers = new Map<number, Seller>();
      yield* fetchMarket({
        productIds: [pid],
        conditions: ['Near Mint'],
        knownSellerIds: [],
        excludedSellerKeys: [],
        onProgress: () => Effect.void,
        onProductListings: (_id, rows) =>
          Effect.sync(() => {
            for (const r of rows) gotListings.set(r.listingId, r);
          }),
        onSellerBatch: (rows) =>
          Effect.sync(() => {
            for (const s of rows) gotSellers.set(s.sellerId, s);
          }),
      }).pipe(Effect.provide(makeMock()));
      expect(gotListings.size).toBe(1250);
      expect(gotSellers.size).toBe(1250);
      // 1 root + 2 macro chunks (850 & 400 -> 16 + 7 seller batches after keeping first 50 each) = 26 reqs exact!
      expect(listingReqs).toBe(26);

      // 2. Interrupting fetchMarket cancels forked seller fibers via scope
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        fetchMarket({
          productIds: [pid],
          conditions: ['Near Mint'],
          knownSellerIds: [],
          excludedSellerKeys: [],
          onProgress: () => Effect.void,
          onProductListings: () => Effect.void,
          onSellerBatch: () => Effect.void,
        }).pipe(Effect.provide(makeMock({ started, interrupted }))),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(interrupted);
    }),
  );
});
