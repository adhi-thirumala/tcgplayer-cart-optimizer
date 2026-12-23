import { Effect, Layer, Queue, Stream } from 'effect';
import { RpcServer } from 'effect/rpc';
import { portServerProtocol } from '@/core/port-rpc';
import { addToCart, clearCart, fetchListings, fetchMarket, fetchSellers, getProducts, readCart, searchProducts } from './api';
import { type TcgError, TcgHttp } from './http';
import { type MarketEvent, TCG_PORT, TcgRpcs, packListings, packSellers, streamProgress } from './rpcs';

const handlers = TcgRpcs.toLayer({
  ReadCart: () => readCart,
  SearchProducts: ({ query }) => searchProducts(query),
  GetProducts: ({ productIds }) => getProducts(productIds),
  FetchListings: ({ productIds, conditions }) => streamProgress((report) => fetchListings(productIds, conditions, report)),
  FetchMarket: ({ productIds, conditions, knownSellerIds, excludedSellerKeys }) =>
    Stream.callback<MarketEvent, TcgError, TcgHttp>((queue) =>
      fetchMarket({
        productIds,
        conditions,
        knownSellerIds,
        excludedSellerKeys,
        onProgress: (progress) => Queue.offer(queue, progress).pipe(Effect.asVoid),
        onProductListings: (productId, rows) =>
          Queue.offer(queue, { _tag: 'ProductListings', productId, rows: packListings(rows) }).pipe(Effect.asVoid),
        onSellerBatch: (rows) => Queue.offer(queue, { _tag: 'SellerBatch', rows: packSellers(rows) }).pipe(Effect.asVoid),
      }).pipe(
        Effect.andThen(Queue.offer(queue, { _tag: 'Done' })),
        Effect.andThen(Queue.end(queue)),
        Effect.catch((error) => Queue.fail(queue, error)),
      ),
    ),
  FetchSellers: ({ sellerIds }) => streamProgress((report) => fetchSellers(sellerIds, report)),
  ClearCart: () => clearCart,
  AddToCart: ({ items }) => streamProgress((report) => addToCart(items, report)),
});

/** Serves `TcgRpcs` to extension pages that connect to this tab. */
export const TcgServer = RpcServer.layer(TcgRpcs).pipe(
  Layer.provide(handlers),
  Layer.provide(Layer.effect(RpcServer.Protocol)(portServerProtocol(TCG_PORT))),
  Layer.provide(TcgHttp.layer),
);
