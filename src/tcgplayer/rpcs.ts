import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { Rpc, RpcGroup } from 'effect/rpc';
import {
  CONDITIONS,
  CartAddRequest,
  CartAddResult,
  CartLine,
  Condition,
  Listing,
  Product,
  ProductId,
  Progress,
  Seller,
  SellerId,
  SellerKey,
  Sku,
} from '@/core/domain';
import { TcgError } from './http';

/** A long-running call streams progress, then its result. */
const WithProgress = <S extends Schema.Top>(value: S) => Schema.Union([Progress, Schema.TaggedStruct('Done', { value })]);
type WithProgress<A> = Progress | { readonly _tag: 'Done'; readonly value: A };

/** Compact wire tuples for internal extension port streaming (~3x smaller and ~4x faster than Listing structs). */
export type CompactListing = readonly [
  listingId: number,
  productId: ProductId,
  sku: Sku,
  sellerId: SellerId,
  sellerKey: SellerKey,
  sellerName: string,
  price: number,
  quantity: number,
  conditionIndex: number,
  printing: string,
  directStock: number,
  customListingKey: string | null,
];

export type CompactSeller = readonly [
  sellerId: SellerId,
  sellerKey: SellerKey,
  name: string,
  rating: number | null,
  sales: string,
  under: number,
  over: number,
  threshold: number | null,
];

export function packListings(rows: readonly Listing[]): CompactListing[] {
  const out = new Array<CompactListing>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const l = rows[i]!;
    out[i] = [
      l.listingId,
      l.productId,
      l.sku,
      l.sellerId,
      l.sellerKey,
      l.sellerName,
      l.price,
      l.quantity,
      CONDITIONS.indexOf(l.condition),
      l.printing,
      l.directStock,
      l.customListingKey,
    ];
  }
  return out;
}

export function unpackListings(raw: unknown): Listing[] {
  const rows = raw as readonly CompactListing[];
  const out = new Array<Listing>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const directStock = r[10];
    out[i] = {
      listingId: r[0],
      productId: r[1],
      sku: r[2],
      sellerId: r[3],
      sellerKey: r[4],
      sellerName: r[5],
      price: r[6],
      quantity: r[7],
      condition: CONDITIONS[r[8]]!,
      printing: r[9],
      direct: directStock > 0,
      directStock,
      customListingKey: r[11],
    };
  }
  return out;
}

export function packSellers(rows: readonly Seller[]): CompactSeller[] {
  const out = new Array<CompactSeller>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const s = rows[i]!;
    const sh = s.shipping;
    out[i] =
      sh._tag === 'Flat'
        ? [s.sellerId, s.sellerKey, s.name, s.rating, s.sales, sh.price, sh.price, null]
        : [s.sellerId, s.sellerKey, s.name, s.rating, s.sales, sh.under, sh.over, sh.threshold];
  }
  return out;
}

export function unpackSellers(raw: unknown): Seller[] {
  const rows = raw as readonly CompactSeller[];
  const out = new Array<Seller>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    out[i] = {
      sellerId: r[0],
      sellerKey: r[1],
      name: r[2],
      rating: r[3],
      sales: r[4],
      shipping: r[7] === null ? { _tag: 'Flat', price: r[5] } : { _tag: 'Threshold', under: r[5], over: r[6], threshold: r[7] },
    };
  }
  return out;
}

export const MarketEvent = Schema.Union([
  Progress,
  Schema.TaggedStruct('ProductListings', { productId: ProductId, rows: Schema.Unknown }),
  Schema.TaggedStruct('SellerBatch', { rows: Schema.Unknown }),
  Schema.TaggedStruct('Done', {}),
]);
export type MarketEvent = typeof MarketEvent.Type;

/** Everything the extension asks of TCGplayer, served by the content script to extension pages. */
export class TcgRpcs extends RpcGroup.make(
  Rpc.make('ReadCart', { success: Schema.Array(CartLine), error: TcgError }),
  Rpc.make('SearchProducts', { payload: { query: Schema.String }, success: Schema.Array(Product), error: TcgError }),
  Rpc.make('GetProducts', { payload: { productIds: Schema.Array(ProductId) }, success: Schema.Array(Product), error: TcgError }),
  Rpc.make('FetchListings', {
    payload: { productIds: Schema.Array(ProductId), conditions: Schema.Array(Condition) },
    success: WithProgress(Schema.Array(Listing)),
    error: TcgError,
    stream: true,
  }),
  Rpc.make('FetchMarket', {
    payload: {
      productIds: Schema.Array(ProductId),
      conditions: Schema.Array(Condition),
      knownSellerIds: Schema.Array(SellerId),
      excludedSellerKeys: Schema.Array(SellerKey),
    },
    success: MarketEvent,
    error: TcgError,
    stream: true,
  }),
  Rpc.make('FetchSellers', {
    payload: { sellerIds: Schema.Array(SellerId) },
    success: WithProgress(Schema.Array(Seller)),
    error: TcgError,
    stream: true,
  }),
  /** Empties the cart; saved-for-later items stay. */
  Rpc.make('ClearCart', { error: TcgError }),
  Rpc.make('AddToCart', {
    payload: { items: Schema.Array(CartAddRequest) },
    success: WithProgress(Schema.Array(CartAddResult)),
    error: TcgError,
    stream: true,
  }),
) {}

/** Server side: run `task`, streaming each progress report and then its result. */
export const streamProgress = <A, E, R>(task: (report: (progress: Progress) => Effect.Effect<void>) => Effect.Effect<A, E, R>) =>
  Stream.callback<WithProgress<A>, E, R>((queue) =>
    task((progress) => Queue.offer(queue, progress).pipe(Effect.asVoid)).pipe(
      Effect.flatMap((value) => Queue.offer(queue, { _tag: 'Done', value })),
      Effect.andThen(Queue.end(queue)),
      Effect.catch((error) => Queue.fail(queue, error)),
    ),
  );

/** Client side: pass progress to `onProgress` and return the result. */
export const collectProgress = <A, E, R>(
  stream: Stream.Stream<WithProgress<A>, E, R>,
  onProgress: (progress: Progress) => Effect.Effect<void>,
) =>
  stream.pipe(
    Stream.tap((event) => (event._tag === 'Progress' ? onProgress(event) : Effect.void)),
    Stream.filter((event) => event._tag === 'Done'),
    Stream.runHead,
    Effect.flatMap(
      Option.match({ onNone: () => Effect.die('stream ended without a result'), onSome: (done) => Effect.succeed(done.value) }),
    ),
  );

export const TCG_PORT = 'tcg-api';
