import { Effect, Fiber, Schedule, Schema } from 'effect';
import { HttpClientRequest } from 'effect/http';
import {
  CONDITIONS,
  type CartAddRequest,
  type CartAddResult,
  type CartLine,
  type Condition,
  type Listing,
  ProductId,
  type Progress,
  type Seller,
  SellerId,
  SellerKey,
  Sku,
} from '@/core/domain';
import { TcgError, TcgHttp, envelopeErrors } from './http';
import { RawProduct, RawSeller, toProduct, toSeller } from './mappers';

const SEARCH = 'https://mp-search-api.tcgplayer.com/v1';
const MPAPI = 'https://mpapi.tcgplayer.com/v2';
const GATEWAY = 'https://mpgateway.tcgplayer.com/v1';
const COUNTRY = 'US';
const PAGE = 50;
/** SellerKey aggregations cap at 1,000 buckets; chunk large products under that ceiling. */
const MACRO_CHUNK = 900;
const SELLER_BATCH = 250;
/** 200 products covers every printing of even heavily reprinted staples. */
const MAX_SEARCH_PAGES = 4;

type Report = (progress: Progress) => Effect.Effect<void>;

const liveListingFilters = {
  term: { sellerStatus: 'Live', channelId: 0 },
  range: { quantity: { gte: 1 } },
  exclude: { channelExclusion: 0 },
};

const post = (url: string, body: unknown) => HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body));

const cartKey = Effect.suspend(() => {
  const key = document.cookie.match(/(?:^|;\s*)StoreCart_PRODUCTION=[^;]*?CK=([0-9a-f]+)/i)?.[1];
  return key
    ? Effect.succeed(key)
    : Effect.fail(new TcgError({ message: 'No TCGplayer cart found. Open your TCGplayer cart page once, then try again.' }));
});

const SearchPage = Schema.Struct({ totalResults: Schema.Int, results: Schema.Array(RawProduct) });

export const searchProducts = Effect.fn('searchProducts')(function* (query: string) {
  const http = yield* TcgHttp;
  const url = `${SEARCH}/search/request?q=${encodeURIComponent(query)}&isList=false`;
  const fetchPage = (page: number) =>
    http.first(
      'search',
      post(url, {
        algorithm: 'sales_dismax',
        from: page * PAGE,
        size: PAGE,
        filters: { term: { productLineName: ['pokemon'] }, range: {}, match: {} },
        listingSearch: { context: { cart: {} }, filters: liveListingFilters },
        context: { cart: {}, shippingCountry: COUNTRY, userProfile: {} },
        settings: { useFuzzySearch: false, didYouMean: {} },
        sort: {},
      }),
      SearchPage,
    );
  const first = yield* fetchPage(0);
  const totalPages = Math.min(MAX_SEARCH_PAGES, Math.ceil(first.totalResults / PAGE));
  if (first.results.length < PAGE || totalPages <= 1) return first.results.map(toProduct);
  const rest = yield* Effect.forEach(
    Array.from({ length: totalPages - 1 }, (_, i) => i + 1),
    fetchPage,
    { concurrency: 'unbounded' },
  );
  return [first, ...rest].flatMap((p) => p.results.map(toProduct));
});

export const getProducts = Effect.fn('getProducts')(function* (productIds: readonly ProductId[]) {
  const http = yield* TcgHttp;
  return yield* Effect.forEach(
    new Set(productIds),
    (id) => http.json('product details', HttpClientRequest.get(`${SEARCH}/product/${id}/details`), RawProduct).pipe(Effect.map(toProduct)),
    { concurrency: 'unbounded' },
  );
});

/** One product's listings priced within [lo, hi] cents (null: unbounded), limited to `sellers` or excluding `excluded`. */
export interface ListingSlice {
  readonly lo: number | null;
  readonly hi: number | null;
  readonly sellers?: readonly string[];
  readonly excluded?: readonly string[];
}

interface Bucket<A> {
  readonly value: A;
  readonly count: number;
}

/**
 * Price ranges covering `slice`, each holding up to `maxPerSlice` listings from
 * `buckets` where it can, and a lone price where that alone exceeds the budget.
 * `buckets` lists only the commonest prices, so a range may still overflow and
 * is split again. Empty when the buckets give nothing to split on.
 */
export function splitByPrice(slice: ListingSlice, buckets: readonly Bucket<number>[], maxPerSlice = PAGE): ListingSlice[] {
  const counts = new Map<number, number>();
  for (const { value, count } of buckets) {
    const cents = Math.round(value * 100);
    if ((slice.lo === null || cents >= slice.lo) && (slice.hi === null || cents <= slice.hi))
      counts.set(cents, (counts.get(cents) ?? 0) + count);
  }
  const prices = [...counts.keys()].toSorted((a, b) => a - b);
  if (prices.length === 0 || (slice.lo !== null && slice.lo === slice.hi)) return [];
  /** Each cut starts a range at that price. */
  const cuts = new Set<number>();
  let filled = 0;
  for (const price of prices) {
    const count = counts.get(price)!;
    if (filled > 0 && filled + count > maxPerSlice) {
      cuts.add(price);
      filled = 0;
    }
    filled += count;
    if (count > maxPerSlice) {
      cuts.add(price).add(price + 1);
      filled = 0;
    }
  }
  // The listed prices fit the budget, so unlisted ones overflow it: split off the cheapest.
  if (cuts.size === 0) cuts.add(prices[0]!).add(prices[0]! + 1);
  const slices: ListingSlice[] = [];
  let lo = slice.lo;
  const excl = slice.excluded ? { excluded: slice.excluded } : {};
  for (const cut of [...cuts].toSorted((a, b) => a - b)) {
    if ((lo !== null && cut <= lo) || (slice.hi !== null && cut > slice.hi)) continue;
    slices.push({ lo, hi: cut - 1, ...excl });
    lo = cut;
  }
  slices.push({ lo, hi: slice.hi, ...excl });
  return slices;
}

/**
 * Seller batches covering a one-price `slice`, each holding at most a page.
 * `buckets` lists only the sellers with the most listings, so the rest form one
 * more slice that excludes every listed seller. Empty when no seller is listed.
 */
export function splitBySeller(slice: ListingSlice, buckets: readonly Bucket<string>[], total: number): ListingSlice[] {
  if (buckets.length === 0) return [];
  const slices: ListingSlice[] = [];
  let batch: string[] = [];
  let filled = 0;
  let covered = 0;
  for (const { value, count } of buckets) {
    if (batch.length > 0 && filled + count > PAGE) {
      slices.push({ lo: slice.lo, hi: slice.hi, sellers: batch });
      batch = [];
      filled = 0;
    }
    batch.push(value);
    filled += count;
    covered += count;
  }
  slices.push({ lo: slice.lo, hi: slice.hi, sellers: batch });
  if (covered < total) slices.push({ ...slice, excluded: [...(slice.excluded ?? []), ...buckets.map((b) => b.value)] });
  return slices;
}

/**
 * First-Fit Decreasing bin-packing of `sellerKey` buckets into full-page (`<= PAGE`)
 * batches, skipping sellers whose listings were already completely captured in
 * `first.results` (`seenCounts`). Sellers with `count > PAGE` are returned in `overs`.
 */
export function packSellerBatches(
  slice: ListingSlice,
  buckets: readonly Bucket<string>[],
  seenCounts: ReadonlyMap<string, number>,
): { readonly batches: ListingSlice[]; readonly overs: string[] } {
  const remaining: Bucket<string>[] = [];
  for (const bucket of buckets) {
    if ((seenCounts.get(bucket.value) ?? 0) < bucket.count) remaining.push(bucket);
  }
  remaining.sort((a, b) => b.count - a.count);
  const bins: Array<{ sellers: string[]; filled: number }> = [];
  const overs: string[] = [];
  for (const { value, count } of remaining) {
    if (count > PAGE) {
      overs.push(value);
      continue;
    }
    let placed = false;
    for (const bin of bins) {
      if (bin.filled + count <= PAGE) {
        bin.sellers.push(value);
        bin.filled += count;
        placed = true;
        break;
      }
    }
    if (!placed) bins.push({ sellers: [value], filled: count });
  }
  return {
    batches: bins.map((b) => ({ lo: slice.lo, hi: slice.hi, sellers: b.sellers })),
    overs,
  };
}

/** Whole cents sit between half-cent bounds, whatever float rounding the index applied. */
const priceRange = ({ lo, hi }: ListingSlice) =>
  lo === null && hi === null
    ? {}
    : { price: { ...(lo !== null && { gte: (lo - 0.5) / 100 }), ...(hi !== null && { lte: (hi + 0.5) / 100 }) } };

interface ParsedListingPage {
  readonly totalResults: number;
  readonly results: Listing[];
  readonly priceBuckets: readonly Bucket<number>[];
  readonly sellerBuckets: readonly Bucket<string>[];
}

function normalizeCondition(label: string): Condition | null {
  for (let i = 0; i < CONDITIONS.length; i++) {
    const c = CONDITIONS[i]!;
    if (label === c || label.startsWith(`${c} `)) return c;
  }
  return null;
}

function parseBuckets<T>(raw: unknown, isValue: (v: unknown) => v is T): Bucket<T>[] {
  if (!Array.isArray(raw)) return [];
  const out: Bucket<T>[] = [];
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i] as { value?: unknown; count?: unknown } | null;
    if (b && isValue(b.value) && typeof b.count === 'number' && Number.isFinite(b.count)) {
      out.push({ value: b.value, count: Math.round(b.count) });
    }
  }
  return out;
}

/** Fast validated parser for `/listings` pages, avoiding Effect Schema overhead across ~80k rows. */
function parseListingPage(raw: unknown): Effect.Effect<ParsedListingPage, TcgError> {
  if (!raw || typeof raw !== 'object') {
    return Effect.fail(new TcgError({ message: 'TCGplayer listings failed: expected page object' }));
  }
  const page = raw as { totalResults?: unknown; results?: unknown; aggregations?: { price?: unknown; sellerKey?: unknown } | null };
  if (typeof page.totalResults !== 'number' || !Number.isInteger(page.totalResults) || !Array.isArray(page.results)) {
    return Effect.fail(new TcgError({ message: 'TCGplayer listings failed: invalid listing page shape' }));
  }
  const rows = page.results;
  const results = new Array<Listing>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') {
      return Effect.fail(new TcgError({ message: 'TCGplayer listings failed: invalid listing row' }));
    }
    const listingId = r.listingId;
    const productId = r.productId;
    const sku = r.productConditionId;
    const rawSellerId = r.sellerId;
    const sellerId =
      typeof rawSellerId === 'number' ? rawSellerId : typeof rawSellerId === 'string' && rawSellerId !== '' ? Number(rawSellerId) : NaN;
    const sellerKey = r.sellerKey;
    const sellerName = r.sellerName;
    const price = r.price;
    const quantity = r.quantity;
    const rawCondition = r.condition;
    const condition = typeof rawCondition === 'string' ? normalizeCondition(rawCondition) : null;
    const printing = r.printing;
    if (
      typeof listingId !== 'number' ||
      !Number.isFinite(listingId) ||
      typeof productId !== 'number' ||
      !Number.isInteger(productId) ||
      typeof sku !== 'number' ||
      !Number.isInteger(sku) ||
      !Number.isInteger(sellerId) ||
      typeof sellerKey !== 'string' ||
      typeof sellerName !== 'string' ||
      typeof price !== 'number' ||
      !Number.isFinite(price) ||
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      condition === null ||
      typeof printing !== 'string'
    ) {
      return Effect.fail(new TcgError({ message: `TCGplayer listings failed: invalid listing fields at row ${i}` }));
    }
    const directStock =
      r.directListing === true && typeof r.directInventory === 'number' && Number.isInteger(r.directInventory) ? r.directInventory : 0;
    const customData = r.customData as { linkId?: unknown } | null | undefined;
    const customListingKey = r.listingType === 'custom' && typeof customData?.linkId === 'string' ? customData.linkId : null;
    results[i] = {
      listingId,
      productId: ProductId.make(productId),
      sku: Sku.make(sku),
      sellerId: SellerId.make(sellerId),
      sellerKey: SellerKey.make(sellerKey),
      sellerName,
      price,
      quantity,
      condition,
      printing,
      direct: directStock > 0,
      directStock,
      customListingKey,
    };
  }
  const aggs = page.aggregations;
  return Effect.succeed({
    totalResults: page.totalResults,
    results,
    priceBuckets: parseBuckets(aggs?.price, (v): v is number => typeof v === 'number' && Number.isFinite(v)),
    sellerBuckets: parseBuckets(aggs?.sellerKey, (v): v is string => typeof v === 'string'),
  });
}

const fetchSellerBatch = (http: TcgHttp['Service'], batch: readonly SellerId[]) =>
  http
    .first(
      'seller shipping',
      post(
        `${MPAPI}/seller/shippinginfo?countryCode=${COUNTRY}`,
        batch.map((sellerId) => ({ sellerId, largestShippingCategoryId: 1 })),
      ),
      Schema.Array(RawSeller),
    )
    .pipe(
      Effect.map((rows) =>
        rows.flatMap((raw): Seller[] => {
          const seller = toSeller(raw);
          return seller ? [seller] : [];
        }),
      ),
    );

export interface FetchMarketRequest {
  readonly productIds: readonly ProductId[];
  readonly conditions: readonly Condition[];
  readonly knownSellerIds: readonly SellerId[];
  readonly excludedSellerKeys: readonly SellerKey[];
  readonly onProgress: Report;
  readonly onProductListings: (productId: ProductId, listings: readonly Listing[]) => Effect.Effect<void>;
  readonly onSellerBatch: (sellers: readonly Seller[]) => Effect.Effect<void>;
}

/**
 * Core lossless market fetcher:
 * 1. Requests `sellerKey` + `price` aggregations on splitting slices (omitting unused `listingType`)
 *    and keeps every `first.results` page instead of discarding it.
 * 2. When `sellerKey` covers the slice (`<= 1,000` sellers), bins remaining sellers into full
 *    50-listing batches via FFD (`packSellerBatches`), skipping sellers already complete on page 0.
 * 3. For `> 1,000`-seller products, splits by price into ~900-listing macro-chunks rather than
 *    50-listing ranges, eliminating depth-2/3 single-price probes and packing fragmentation.
 * 4. When `pipelineSellers` is enabled, dispatches 250-seller `shippinginfo` batches concurrently
 *    on `mpapi`'s separate host pool as soon as listing pages reveal new sellers.
 */
const runMarketFetch = (
  req: Omit<FetchMarketRequest, 'onProductListings' | 'onSellerBatch'> & {
    readonly pipelineSellers: boolean;
    readonly onProductListings?: (productId: ProductId, listings: readonly Listing[]) => Effect.Effect<void>;
    readonly onSellerBatch?: (sellers: readonly Seller[]) => Effect.Effect<void>;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const http = yield* TcgHttp;
      const ids = [...new Set(req.productIds)];
      const excludedKeys = new Set(req.excludedSellerKeys);
      const seenSellers = new Set<SellerId>(req.knownSellerIds);
      const pendingSellers: SellerId[] = [];
      const sellerFibers: Array<Fiber.Fiber<void, TcgError>> = [];
      let sellersTotal = 0;
      let sellersDone = 0;
      let activeSellerBatches = 0;
      let listingsFinished = false;
      const IDLE_TAIL_BATCH = 64;

      const flushSellers = (force: boolean) =>
        Effect.gen(function* () {
          if (!req.pipelineSellers) return;
          while (
            pendingSellers.length >= SELLER_BATCH ||
            (force && pendingSellers.length > 0) ||
            (!force && activeSellerBatches === 0 && done >= ids.length && pendingSellers.length >= IDLE_TAIL_BATCH)
          ) {
            const batch = pendingSellers.splice(0, SELLER_BATCH);
            sellersTotal += batch.length;
            activeSellerBatches++;
            const fiber = yield* Effect.forkIn(
              fetchSellerBatch(http, batch).pipe(
                Effect.tap((fetched) => (req.onSellerBatch && fetched.length > 0 ? req.onSellerBatch(fetched) : Effect.void)),
                Effect.ensuring(
                  Effect.sync(() => {
                    activeSellerBatches--;
                  }),
                ),
                Effect.tap(() => {
                  sellersDone += batch.length;
                  return listingsFinished
                    ? req.onProgress({ _tag: 'Progress', phase: 'sellers', done: sellersDone, total: sellersTotal })
                    : Effect.void;
                }),
                Effect.asVoid,
              ),
              scope,
            );
            sellerFibers.push(fiber);
          }
        });

      /**
       * Under load the API now and then answers 200 with no listings and
       * `totalResults: 0`; a short or empty page is retried after a brief pause.
       */
      const emptyRetrySchedule = Schedule.spaced('150 millis');
      const listingPage = (productId: ProductId, slice: ListingSlice, from: number, aggregations: readonly string[], isRoot: boolean) =>
        http
          .firstRaw(
            'listings',
            post(`${SEARCH}/product/${productId}/listings`, {
              filters: {
                term: {
                  ...liveListingFilters.term,
                  language: ['English'],
                  condition: req.conditions,
                  ...(slice.sellers && { sellerKey: slice.sellers }),
                },
                range: { ...liveListingFilters.range, ...priceRange(slice) },
                exclude: { ...liveListingFilters.exclude, ...(slice.excluded && { sellerKey: slice.excluded }) },
              },
              from,
              size: PAGE,
              sort: { field: 'price+shipping', order: 'asc' },
              context: { shippingCountry: COUNTRY, cart: {} },
              aggregations,
            }),
          )
          .pipe(
            Effect.flatMap(parseListingPage),
            Effect.repeat({
              schedule: emptyRetrySchedule,
              times: isRoot ? 1 : 2,
              while: (page) => page.totalResults === 0 || page.results.length < Math.min(PAGE, page.totalResults - from),
            }),
          );

      let done = 0;
      let total = ids.length;
      const advance = (requests: number) =>
        Effect.suspend(() => {
          done++;
          total += requests;
          return req.onProgress({ _tag: 'Progress', phase: 'listings', done, total });
        });

      const fetchProduct = (productId: ProductId) =>
        Effect.gen(function* () {
          const unique = new Map<number, Listing>();
          const ingest = (rows: readonly Listing[]) =>
            Effect.gen(function* () {
              for (let i = 0; i < rows.length; i++) {
                const row = rows[i]!;
                unique.set(row.listingId, row);
                if (req.pipelineSellers && !row.direct && !excludedKeys.has(row.sellerKey) && !seenSellers.has(row.sellerId)) {
                  seenSellers.add(row.sellerId);
                  pendingSellers.push(row.sellerId);
                }
              }
              if (
                pendingSellers.length >= SELLER_BATCH ||
                (activeSellerBatches === 0 && done >= ids.length && pendingSellers.length >= IDLE_TAIL_BATCH)
              ) {
                yield* flushSellers(false);
              }
            });

          const readBatch = (slice: ListingSlice): Effect.Effect<void, TcgError> =>
            Effect.gen(function* () {
              const first = yield* listingPage(productId, slice, 0, [], false);
              yield* ingest(first.results);
              if (first.totalResults <= PAGE) {
                yield* advance(0);
                return;
              }
              // Rare live-inventory growth pushed a packed batch past PAGE: read overflow pages.
              const more = Math.ceil(first.totalResults / PAGE) - 1;
              yield* advance(more);
              yield* Effect.forEach(
                Array.from({ length: more }, (_, i) => (i + 1) * PAGE),
                (from) =>
                  listingPage(productId, slice, from, [], false).pipe(
                    Effect.tap((p) => ingest(p.results)),
                    Effect.tap(() => advance(0)),
                  ),
                { concurrency: 'unbounded' },
              );
            });

          const readSlice = (slice: ListingSlice, isRoot: boolean): Effect.Effect<void, TcgError> =>
            Effect.gen(function* () {
              const singlePrice = slice.lo !== null && slice.lo === slice.hi;
              const aggs = slice.sellers ? [] : singlePrice ? ['sellerKey'] : ['price', 'sellerKey'];
              const first = yield* listingPage(productId, slice, 0, aggs, isRoot);
              yield* ingest(first.results);
              if (first.totalResults <= PAGE) {
                yield* advance(0);
                return;
              }

              const sellerBuckets = first.sellerBuckets;
              let sellerSum = 0;
              for (let i = 0; i < sellerBuckets.length; i++) sellerSum += sellerBuckets[i]!.count;

              // Fast path: sellerKey aggregation covers the entire slice (<= 1,000 sellers).
              if (sellerBuckets.length > 0 && sellerSum >= first.totalResults) {
                const seenCounts = new Map<string, number>();
                for (const row of first.results) seenCounts.set(row.sellerKey, (seenCounts.get(row.sellerKey) ?? 0) + 1);
                const { batches, overs } = packSellerBatches(slice, sellerBuckets, seenCounts);
                const tasks: ListingSlice[] = [...batches, ...overs.map((sk) => ({ lo: slice.lo, hi: slice.hi, sellers: [sk] }))];
                yield* advance(tasks.length);
                if (tasks.length > 0) {
                  yield* Effect.forEach(tasks, readBatch, { concurrency: 'unbounded' });
                }
                return;
              }

              // Large slice (> 1,000 sellers): split by price into macro-chunks under the sellerKey cap.
              if (!singlePrice) {
                let chunks = splitByPrice(slice, first.priceBuckets, MACRO_CHUNK);
                if (chunks.length <= 1) chunks = splitByPrice(slice, first.priceBuckets, PAGE);
                if (chunks.length > 1) {
                  yield* advance(chunks.length);
                  yield* Effect.forEach(chunks, (chunk) => readSlice(chunk, false), { concurrency: 'unbounded' });
                  return;
                }
              }

              // Single price with > 1,000 sellers: dispatch packed top-1000 batches in parallel with excluded remainder.
              if (sellerBuckets.length > 0) {
                const seenCounts = new Map<string, number>();
                for (const row of first.results) seenCounts.set(row.sellerKey, (seenCounts.get(row.sellerKey) ?? 0) + 1);
                const { batches, overs } = packSellerBatches(slice, sellerBuckets, seenCounts);
                const batchSlices: ListingSlice[] = [...batches, ...overs.map((sk) => ({ lo: slice.lo, hi: slice.hi, sellers: [sk] }))];
                const remainder: ListingSlice | null =
                  sellerSum < first.totalResults
                    ? { ...slice, excluded: [...(slice.excluded ?? []), ...sellerBuckets.map((b) => b.value)] }
                    : null;
                yield* advance(batchSlices.length + (remainder ? 1 : 0));
                const work: Array<Effect.Effect<void, TcgError>> = batchSlices.map(readBatch);
                if (remainder) work.push(readSlice(remainder, false));
                yield* Effect.all(work, { concurrency: 'unbounded' });
                return;
              }

              // Ultimate fallback: page through it.
              const more = Math.ceil(first.totalResults / PAGE) - 1;
              yield* advance(more);
              yield* Effect.forEach(
                Array.from({ length: more }, (_, i) => (i + 1) * PAGE),
                (from) =>
                  listingPage(productId, slice, from, [], false).pipe(
                    Effect.tap((p) => ingest(p.results)),
                    Effect.tap(() => advance(0)),
                  ),
                { concurrency: 'unbounded' },
              );
            });

          yield* readSlice({ lo: null, hi: null }, true);
          const rows = Array.from(unique.values());
          if (req.onProductListings) yield* req.onProductListings(productId, rows);
          return rows;
        });

      yield* req.onProgress({ _tag: 'Progress', phase: 'listings', done, total });
      const perProduct = yield* Effect.forEach(ids, fetchProduct, { concurrency: 'unbounded' });
      listingsFinished = true;
      yield* flushSellers(true);
      if (sellersDone < sellersTotal) {
        yield* req.onProgress({ _tag: 'Progress', phase: 'sellers', done: sellersDone, total: sellersTotal });
      }
      if (sellerFibers.length > 0) {
        yield* Effect.forEach(sellerFibers, Fiber.join, { concurrency: 'unbounded' });
      }
      return perProduct.flat();
    }),
  );

/** Every listing of the given products, lossless across arbitrary equal-price tie order. */
export const fetchListings = Effect.fn('fetchListings')(function* (
  productIds: readonly ProductId[],
  conditions: readonly Condition[],
  report: Report,
) {
  return yield* runMarketFetch({
    productIds,
    conditions,
    knownSellerIds: [],
    excludedSellerKeys: [],
    pipelineSellers: false,
    onProgress: report,
  });
});

/** Streams per-product listings and pipelined seller shipping rules concurrently. */
export const fetchMarket = Effect.fn('fetchMarket')(function* (request: FetchMarketRequest) {
  yield* runMarketFetch({ ...request, pipelineSellers: true });
});

export const fetchSellers = Effect.fn('fetchSellers')(function* (sellerIds: readonly SellerId[], report: Report) {
  const http = yield* TcgHttp;
  const ids = [...new Set(sellerIds)];
  const batches = Array.from({ length: Math.ceil(ids.length / SELLER_BATCH) }, (_, i) =>
    ids.slice(i * SELLER_BATCH, (i + 1) * SELLER_BATCH),
  );
  let done = 0;
  yield* report({ _tag: 'Progress', phase: 'sellers', done, total: ids.length });
  const perBatch = yield* Effect.forEach(
    batches,
    (batch) =>
      fetchSellerBatch(http, batch).pipe(
        Effect.tap(() => {
          done += batch.length;
          return report({ _tag: 'Progress', phase: 'sellers', done, total: ids.length });
        }),
      ),
    { concurrency: 'unbounded' },
  );
  return perBatch.flat();
});

const RawCart = Schema.Struct({
  cartItems: Schema.Array(
    Schema.Struct({
      sku: Sku,
      /** What the cart can hold now; 0 for a listing TCGplayer's cart page moves to saved-for-later. */
      resultingQuantity: Schema.Int,
      currentPrice: Schema.Number,
      sellerId: SellerId,
      sellerKey: SellerKey,
      isDirect: Schema.Boolean,
    }),
  ),
});
const RawSkuProduct = Schema.Struct({ sku: Sku, productId: ProductId, printing: Schema.String });

export const readCart = Effect.gen(function* () {
  const http = yield* TcgHttp;
  const key = yield* cartKey;
  const { cartItems: allItems } = yield* http.first(
    'cart',
    HttpClientRequest.post(`${GATEWAY}/cart/${key}/validatecart?validateForCheckout=false&countryCode=${COUNTRY}`),
    RawCart,
  );
  const cartItems = allItems.filter((i) => i.resultingQuantity > 0);
  if (cartItems.length === 0) return [];
  const skus = yield* http.first(
    'cart products',
    post(`${SEARCH}/product/getProductForSkus`, [...new Set(cartItems.map((i) => i.sku))]),
    Schema.Array(RawSkuProduct),
  );
  const bySku = new Map(skus.map((p) => [p.sku, p]));
  return yield* Effect.forEach(cartItems, (item) => {
    const product = bySku.get(item.sku);
    return product
      ? Effect.succeed<CartLine>({
          productId: product.productId,
          sellerId: item.sellerId,
          printing: product.printing,
          quantity: item.resultingQuantity,
          price: item.currentPrice,
          direct: item.isDirect,
        })
      : Effect.fail(new TcgError({ message: `TCGplayer cart products failed: no product for SKU ${item.sku}` }));
  });
}).pipe(Effect.withSpan('readCart'));

export const clearCart = Effect.gen(function* () {
  const http = yield* TcgHttp;
  const key = yield* cartKey;
  yield* http.send('clear cart', HttpClientRequest.delete(`${GATEWAY}/cart/${key}/items/all`));
}).pipe(Effect.withSpan('clearCart'));

const RawAddResult = Schema.Struct({ itemQuantityInCart: Schema.Int, currentPrice: Schema.Number, status: Schema.Int });
/** `listo/add` reports no status: a result without errors is a success. */
const RawCustomAddResult = Schema.Struct({ itemQuantityInCart: Schema.Int, currentItemPrice: Schema.Number });

export const addToCart = Effect.fn('addToCart')(function* (items: readonly CartAddRequest[], report: Report) {
  const http = yield* TcgHttp;
  const key = yield* cartKey;
  // Custom listings (a seller's own photos and title) have their own endpoint; `item/add` answers ProductNotFound for them.
  const send = (request: CartAddRequest) =>
    request.customListingKey === null
      ? http
          .envelope(
            'add to cart',
            post(`${GATEWAY}/cart/${key}/item/add`, {
              sku: request.sku,
              sellerKey: request.sellerKey,
              channelId: 0,
              requestedQuantity: request.quantity,
              price: request.price,
              isDirect: request.direct,
              countryCode: COUNTRY,
            }),
            RawAddResult,
          )
          .pipe(Effect.map(({ errors, results }) => ({ errors, result: results?.[0] })))
      : http
          .envelope(
            'add to cart',
            post(`${GATEWAY}/cart/${key}/listo/add`, {
              sku: request.sku,
              customListingKey: request.customListingKey,
              sellerId: request.sellerId,
              channelId: 0,
              quantityToBuy: request.quantity,
              priceAtAdd: request.price,
              isDirect: request.direct,
              countryCode: COUNTRY,
            }),
            RawCustomAddResult,
          )
          .pipe(
            Effect.map(({ errors, results }) => {
              const raw = results?.[0];
              return {
                errors,
                result: raw && { itemQuantityInCart: raw.itemQuantityInCart, currentPrice: raw.currentItemPrice, status: 0 },
              };
            }),
          );

  const addOne = (request: CartAddRequest) =>
    send(request).pipe(
      Effect.map(({ errors, result }): CartAddResult => {
        const reason = envelopeErrors(errors) ?? (result?.status === 0 ? null : `status ${result?.status ?? 'missing'}`);
        return reason === null && result
          ? {
              _tag: 'Added',
              request,
              quantityInCart: result.itemQuantityInCart,
              currentPrice: result.currentPrice > 0 ? result.currentPrice : request.price,
            }
          : { _tag: 'Rejected', request, reason: reason ?? 'no result' };
      }),
      Effect.catch((error) => Effect.succeed<CartAddResult>({ _tag: 'Rejected', request, reason: error.message })),
    );

  yield* report({ _tag: 'Progress', phase: 'cart', done: 0, total: items.length });
  // One at a time: concurrent adds to one cart race on TCGplayer's side.
  return yield* Effect.forEach(items, (request, i) =>
    addOne(request).pipe(Effect.tap(() => report({ _tag: 'Progress', phase: 'cart', done: i + 1, total: items.length }))),
  );
});
