/**
 * Re-solves the captured 70-copy (35-requirement, 138k-listing, 13k-seller)
 * real cart snapshot in gitignored `.local-fixtures/cart70/`.
 * Run: `bun scripts/check-cart70.ts [--plans] [--direct] [--time-limit=30]`
 */
import { Console, Effect } from 'effect';
import highsLoader from 'highs';
import { readFileSync } from 'node:fs';
import {
  type CartLine,
  DEFAULT_SOLVE_OPTIONS,
  type Listing,
  ProductId,
  type Requirement,
  type Seller,
  SellerId,
  SellerKey,
  Sku,
  packageOf,
} from '../src/core/domain';
import { EMPTY_PLAN, evaluateCart, prepareModel } from '../src/solver/model';
import { solvePrepared } from '../src/solver/solve';

type CompactListing = readonly [
  listingId: number,
  productId: number,
  sku: number,
  sellerId: number,
  sellerKey: string,
  sellerName: string,
  price: number,
  quantity: number,
  printing: string,
  directStock: number,
  customListingKey: string | null,
];

const readJson = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../.local-fixtures/cart70/${name}`, import.meta.url), 'utf8')) as T;

const cart = readJson<CartLine[]>('cart.json');
const requirements = readJson<Requirement[]>('requirements.json');
const sellers = readJson<Seller[]>('sellers.json');
const listings: Listing[] = readJson<CompactListing[]>('listings.json').map((l) => ({
  listingId: l[0],
  productId: ProductId.make(l[1]),
  sku: Sku.make(l[2]),
  sellerId: SellerId.make(l[3]),
  sellerKey: SellerKey.make(l[4]),
  sellerName: l[5],
  price: l[6],
  quantity: l[7],
  condition: 'Near Mint',
  printing: l[8],
  direct: l[9] > 0,
  directStock: l[9],
  customListingKey: l[10],
}));

const includeDirect = process.argv.includes('--direct');
const timeArg = process.argv.find((a) => a.startsWith('--time-limit='));
const timeLimitSec = timeArg ? Number(timeArg.split('=')[1]) : 30;
const showPlans = process.argv.includes('--plans');

const program = Effect.gen(function* () {
  const sellerMap = new Map(sellers.map((s) => [s.sellerId, s]));
  const baselineCost = evaluateCart(cart, sellerMap);
  const baselinePkgs = new Set(cart.map(packageOf)).size;
  const options = { ...DEFAULT_SOLVE_OPTIONS, includeDirect, timeLimitSec };
  const input = { requirements, listings, sellers, options };

  const tPrep0 = performance.now();
  const prepared = prepareModel(input);
  const prepMs = Math.round(performance.now() - tPrep0);
  const keptListings = prepared ? prepared.sellers.reduce((n, s) => n + s.groups.reduce((m, g) => m + g.listings.length, 0), 0) : 0;
  const keptThresh = prepared ? prepared.sellers.filter((s) => s.seller.shipping._tag === 'Threshold').length : 0;

  yield* Console.log(
    `cart70: ${requirements.length} reqs (${requirements.reduce((s, r) => s + r.quantity, 0)} copies) | ` +
      `raw=${listings.length} listings / ${sellers.length} sellers -> ` +
      `prepared=${keptListings} listings / ${prepared?.sellers.length ?? 0} sellers (${keptThresh} thresh) in ${prepMs}ms | ` +
      `cartCost=${baselineCost ? `$${baselineCost.total.toFixed(2)}` : 'unknown'} (${baselinePkgs} pkgs) | direct=${includeDirect}`,
  );

  const highs = yield* Effect.promise(() => highsLoader());
  const started = performance.now();
  let lastLogSec = -1;
  const plan = prepared ? yield* solvePrepared(highs, prepared, timeLimitSec, (ev) => {
    if (ev._tag === 'Solving' && (ev.elapsedSec - lastLogSec >= 1 || ev.elapsedSec === 0)) {
      lastLogSec = ev.elapsedSec;
      const gap = ev.best !== null && ev.floor !== null ? `$${(ev.best - ev.floor).toFixed(2)}` : '?';
      console.log(`  [${ev.elapsedSec.toFixed(2)}s] best=${ev.best?.toFixed(2) ?? '-'} floor=${ev.floor?.toFixed(2) ?? '-'} gap=${gap}`);
    }
  }) : EMPTY_PLAN;
  const searchMs = Math.round(performance.now() - started);
  yield* Console.log(
    `${plan.status} total=$${plan.total.toFixed(2)} (items=$${plan.itemTotal.toFixed(2)} + ship=$${plan.shippingTotal.toFixed(2)}) ` +
      `packages=${plan.orders.length} shortfall=${plan.shortfall.length} search=${searchMs}ms total=${prepMs + searchMs}ms`,
  );

  if (showPlans) {
    for (const o of plan.orders) {
      yield* Console.log(`  ${o.seller.name}: $${o.subtotal.toFixed(2)} + $${o.shipping.toFixed(2)} (${o.items.reduce((s, i) => s + i.quantity, 0)} cards)`);
      for (const it of o.items) {
        yield* Console.log(`    ${it.quantity}x ${it.requirementId.slice(0, 48)} @ $${it.listing.price.toFixed(2)} (${it.listing.productId})`);
      }
    }
  }
  return plan.shortfall.length > 0;
});

process.exit((await Effect.runPromise(program)) ? 1 : 0);
