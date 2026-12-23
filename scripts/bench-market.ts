// bun scripts/bench-market.ts — synthetic dimensions from check-cart70.ts, not a live cart.
import { strict as assert } from 'node:assert';
import type { Listing, ProductId, SolveOptions } from '../src/core/domain';
import { Market } from '../src/ui/market.ts';

const ids = Array.from({ length: 35 }, (_, i) => i + 1) as ProductId[];
const rows = Array.from({ length: 138000 }, (_, i) => ({
  productId: ids[i % ids.length],
  sellerId: i % 13000,
  sellerKey: String(i % 13000),
  direct: i % 7 === 0,
  condition: 'Near Mint',
})) as Listing[];
const options = { includeDirect: false, conditions: ['Near Mint'], excludedSellers: [] } as unknown as SolveOptions;
const buckets = new Map(ids.map((id) => [id, [] as Listing[]]));
for (const row of rows) buckets.get(row.productId)!.push(row);
const market = new Market();
market.store(ids, options.conditions, rows);
function baseline() {
  const listings = ids.flatMap((id) => buckets.get(id)!).filter((row) => !row.direct);
  const excluded = new Set(options.excludedSellers.map((s) => s.key));
  const sellers = new Set<number>();
  for (const row of listings) if (!row.direct && !excluded.has(row.sellerKey)) sellers.add(row.sellerId);
  return { listings, neededSellerIds: [...sellers] };
}
const expected = baseline();
const actual = market.select(ids, options);
assert.deepEqual(actual.neededSellerIds, expected.neededSellerIds);
assert.equal(actual.listings.length, expected.listings.length);
assert(actual.listings.every((row, i) => row === expected.listings[i]));
function measure(name: string, runs: number, fn: () => typeof expected) {
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < runs; i++) assert.equal(fn().listings.length, expected.listings.length);
  const ms = (performance.now() - start) / runs;
  const { user, system } = process.cpuUsage(cpu);
  console.log(name, { ms, cpuUs: (user + system) / runs });
}
measure('original', 8, baseline);
const reversed = ids.toReversed();
let reverse = false;
measure('changed product order', 8, () => {
  reverse = !reverse;
  return market.select(reverse ? reversed : ids, options);
});
measure('repeat', 10000, () => market.select(ids, options));
