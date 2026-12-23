import { Effect, Schema } from 'effect';
import { HttpClientRequest } from 'effect/http';
import {
  type CartAddRequest,
  type CartAddResult,
  type CartLine,
  type Condition,
  type Listing,
  type Product,
  ProductId,
  type Progress,
  type Seller,
  SellerId,
  SellerKey,
  Sku,
} from '@/core/domain';
import { TcgError, TcgHttp, envelopeErrors } from './http';
import { RawListing, RawProduct, RawSeller, toListing, toProduct, toSeller } from './mappers';

const SEARCH = 'https://mp-search-api.tcgplayer.com/v1';
const MPAPI = 'https://mpapi.tcgplayer.com/v2';
const GATEWAY = 'https://mpgateway.tcgplayer.com/v1';
const COUNTRY = 'US';
const PAGE = 50;
const SELLER_BATCH = 100;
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
const Buckets = <S extends Schema.Top>(value: S) => Schema.optional(Schema.Array(Schema.Struct({ value, count: Schema.Int })));
const ListingPage = Schema.Struct({
  totalResults: Schema.Int,
  results: Schema.Array(RawListing),
  aggregations: Schema.optional(Schema.Struct({ price: Buckets(Schema.Number), sellerKey: Buckets(Schema.String) })),
});

export const searchProducts = Effect.fn('searchProducts')(function* (query: string) {
  const http = yield* TcgHttp;
  const url = `${SEARCH}/search/request?q=${encodeURIComponent(query)}&isList=false`;
  const products: Product[] = [];
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const result = yield* http.first(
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
    products.push(...result.results.map(toProduct));
    if (result.results.length < PAGE || products.length >= result.totalResults) break;
  }
  return products;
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
 * Price ranges covering `slice`, each holding a page of the prices in
 * `buckets` where it can, and a lone price where that alone fills a page.
 * `buckets` lists only the commonest prices, so a range may still overflow and
 * is split again. Empty when the buckets give nothing to split on.
 */
export function splitByPrice(slice: ListingSlice, buckets: readonly Bucket<number>[]): ListingSlice[] {
  const counts = new Map<number, number>();
  for (const { value, count } of buckets) {
    const cents = Math.round(value * 100);
    if ((slice.lo === null || cents >= slice.lo) && (slice.hi === null || cents <= slice.hi)) counts.set(cents, (counts.get(cents) ?? 0) + count);
  }
  const prices = [...counts.keys()].toSorted((a, b) => a - b);
  if (prices.length === 0 || (slice.lo !== null && slice.lo === slice.hi)) return [];
  /** Each cut starts a range at that price. */
  const cuts = new Set<number>();
  let filled = 0;
  for (const price of prices) {
    const count = counts.get(price)!;
    if (filled > 0 && filled + count > PAGE) {
      cuts.add(price);
      filled = 0;
    }
    filled += count;
    if (count > PAGE) {
      cuts.add(price).add(price + 1);
      filled = 0;
    }
  }
  // The listed prices fit one page, so unlisted ones overflow it: split off the cheapest.
  if (cuts.size === 0) cuts.add(prices[0]!).add(prices[0]! + 1);
  const slices: ListingSlice[] = [];
  let lo = slice.lo;
  for (const cut of [...cuts].toSorted((a, b) => a - b)) {
    if ((lo !== null && cut <= lo) || (slice.hi !== null && cut > slice.hi)) continue;
    slices.push({ lo, hi: cut - 1 });
    lo = cut;
  }
  slices.push({ lo, hi: slice.hi });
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

/** Whole cents sit between half-cent bounds, whatever float rounding the index applied. */
const priceRange = ({ lo, hi }: ListingSlice) =>
  lo === null && hi === null ? {} : { price: { ...(lo !== null && { gte: (lo - 0.5) / 100 }), ...(hi !== null && { lte: (hi + 0.5) / 100 }) } };

/**
 * Every listing of the given products. Pages hold at most 50 listings, and
 * the API orders listings of equal price arbitrarily on each request, so
 * paging through thousands of them repeats some and skips others. Instead each
 * product is split, by the price and seller counts the API aggregates, into
 * slices of at most one page, which are read whole.
 */
export const fetchListings = Effect.fn('fetchListings')(function* (
  productIds: readonly ProductId[],
  conditions: readonly Condition[],
  report: Report,
) {
  const http = yield* TcgHttp;
  /**
   * Under load the API now and then answers 200 with no listings and
   * `totalResults: 0`; read whole, that slice would silently vanish. A short
   * page is retried, so only a slice that stays empty is taken as empty.
   */
  const listingPage = (productId: ProductId, slice: ListingSlice, from: number, aggregations: readonly string[]) =>
    http
      .first(
        'listings',
        post(`${SEARCH}/product/${productId}/listings`, {
          filters: {
            term: { ...liveListingFilters.term, language: ['English'], condition: conditions, ...(slice.sellers && { sellerKey: slice.sellers }) },
            range: { ...liveListingFilters.range, ...priceRange(slice) },
            exclude: { ...liveListingFilters.exclude, ...(slice.excluded && { sellerKey: slice.excluded }) },
          },
          from,
          size: PAGE,
          sort: { field: 'price+shipping', order: 'asc' },
          context: { shippingCountry: COUNTRY, cart: {} },
          aggregations: ['listingType', ...aggregations],
        }),
        ListingPage,
      )
      .pipe(Effect.repeat({ times: 2, while: (page) => page.totalResults === 0 || page.results.length < Math.min(PAGE, page.totalResults - from) }));

  const ids = [...new Set(productIds)];
  let done = 0;
  let total = ids.length;
  const advance = (requests: number) =>
    Effect.suspend(() => {
      done++;
      total += requests;
      return report({ _tag: 'Progress', phase: 'listings', done, total });
    });

  const readSlice = (productId: ProductId, slice: ListingSlice): Effect.Effect<ReadonlyArray<typeof RawListing.Type>, TcgError> =>
    Effect.gen(function* () {
      const by = slice.sellers ? null : slice.lo !== null && slice.lo === slice.hi ? 'sellerKey' : 'price';
      const first = yield* listingPage(productId, slice, 0, by ? [by] : []);
      if (first.totalResults <= PAGE) {
        yield* advance(0);
        return first.results;
      }
      const parts =
        by === 'price'
          ? splitByPrice(slice, first.aggregations?.price ?? [])
          : by === 'sellerKey'
            ? splitBySeller(slice, first.aggregations?.sellerKey ?? [], first.totalResults)
            : [];
      if (parts.length > 0) {
        yield* advance(parts.length);
        const read = yield* Effect.forEach(parts, (part) => readSlice(productId, part), { concurrency: 'unbounded' });
        return read.flat();
      }
      // Nothing left to split on: page through it and accept what the unstable order skips.
      const more = Math.ceil(first.totalResults / PAGE) - 1;
      yield* advance(more);
      const rest = yield* Effect.forEach(
        Array.from({ length: more }, (_, i) => (i + 1) * PAGE),
        (from) => listingPage(productId, slice, from, []).pipe(Effect.tap(() => advance(0))),
        { concurrency: 'unbounded' },
      );
      return [first, ...rest].flatMap((page) => page.results);
    });

  yield* report({ _tag: 'Progress', phase: 'listings', done, total });
  const perProduct = yield* Effect.forEach(ids, (id) => readSlice(id, { lo: null, hi: null }), { concurrency: 'unbounded' });
  // A listing whose price changes between two slices' reads can land in both; keep it once.
  const unique = new Map<number, typeof RawListing.Type>();
  for (const rows of perProduct) {
    for (const raw of rows) unique.set(raw.listingId, raw);
  }
  return Array.from(unique.values(), toListing) satisfies Listing[];
});

export const fetchSellers = Effect.fn('fetchSellers')(function* (sellerIds: readonly SellerId[], report: Report) {
  const http = yield* TcgHttp;
  const ids = [...new Set(sellerIds)];
  const batches = Array.from({ length: Math.ceil(ids.length / SELLER_BATCH) }, (_, i) => ids.slice(i * SELLER_BATCH, (i + 1) * SELLER_BATCH));
  let done = 0;
  yield* report({ _tag: 'Progress', phase: 'sellers', done, total: ids.length });
  const perBatch = yield* Effect.forEach(
    batches,
    (batch) =>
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
          Effect.tap(() => {
            done += batch.length;
            return report({ _tag: 'Progress', phase: 'sellers', done, total: ids.length });
          }),
        ),
    { concurrency: 'unbounded' },
  );
  return perBatch.flat().flatMap((raw): Seller[] => {
    const seller = toSeller(raw);
    return seller ? [seller] : [];
  });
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
              return { errors, result: raw && { itemQuantityInCart: raw.itemQuantityInCart, currentPrice: raw.currentItemPrice, status: 0 } };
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
