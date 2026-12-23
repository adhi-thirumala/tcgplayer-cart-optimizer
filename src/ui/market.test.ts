import { expect, it } from '@/effect-test';
import { DEFAULT_SOLVE_OPTIONS as options, type Listing, ProductId, SellerId, SellerKey, Sku } from '@/core/domain';
import { Market } from './market';

const a = ProductId.make(1);
const b = ProductId.make(2);
const row: Listing = {
  listingId: 1,
  productId: a,
  sku: Sku.make(1),
  sellerId: SellerId.make(1),
  sellerKey: SellerKey.make('shop'),
  sellerName: 'Shop',
  price: 1,
  quantity: 1,
  condition: 'Near Mint',
  printing: 'Normal',
  direct: false,
  directStock: 0,
  customListingKey: null,
};

it('narrows a snapshot without requests and refetches only uncovered products', () => {
  const market = new Market();
  const conditions = ['Near Mint', 'Damaged'] as const;
  const damaged = { ...row, listingId: 2, condition: 'Damaged' } as const;
  market.store([a], conditions, [row, damaged]);
  market.store([b], options.conditions, []);
  expect(market.missing([a, b], options.conditions)).toEqual([]);
  expect(market.missing([a, b], conditions)).toEqual([b]);
  const result = market.select([a], options);
  expect(result.listings).toEqual([row]);
  expect(market.select([a], { ...options, maxPackages: 2 })).toBe(result);
  expect(market.select([a], { ...options, conditions }).listings).toEqual([row, damaged]);
  market.store([a], conditions, []);
  expect(market.select([a], { ...options, conditions }).listings).toEqual([]);
});

it('refreshes seller selection without losing Direct stock', () => {
  const market = new Market();
  const direct = { ...row, listingId: 2, direct: true, directStock: 1 };
  market.store([a, b], options.conditions, [row, direct]);
  expect(market.select([a], options).neededSellerIds).toEqual([row.sellerId]);
  const result = market.select([a], { ...options, includeDirect: true, excludedSellers: [{ key: row.sellerKey, name: 'Shop' }] });
  expect(result.listings).toEqual([row, direct]);
  expect(result.neededSellerIds).toEqual([]);
  expect(market.select([b], options).listings).toEqual([]);
});
