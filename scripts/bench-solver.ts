/**
 * Synthetic marketplace, sized like check-cart70.ts. No network, browser or cart snapshot needed.
 * bun scripts/bench-solver.ts [--size=35] [--sellers=13000] [--seed=42] [--seconds=2] [--prices=bulk|mixed|rare] [--packages=3]
 *   [--threads=1] [--repeats=1]
 * Like the extension's warm workers, every thread solves a small market first. `--threads=N` adds N - 1
 * follower threads (bench-follower.ts); `--repeats` solves the same packed market again and reports each time.
 */
import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import highsLoader from 'highs';
import {
  DEFAULT_SOLVE_OPTIONS,
  type Listing,
  type Plan,
  ProductId,
  type Requirement,
  type Seller,
  SellerId,
  SellerKey,
  Sku,
} from '../src/core/domain';
import { warmKernel } from '../src/solver/bridge';
import { cents, type PackedMarket, packMarket, shippingFor } from '../src/solver/model';
import { runJob, type SolveEvent, tracker } from '../src/solver/solve';
import { createTeam } from '../src/solver/team';

const args = new URLSearchParams(
  process.argv
    .slice(2)
    .map((s) => s.replace(/^--/, ''))
    .join('&'),
);
const size = Number(args.get('size') ?? 35);
const shops = Number(args.get('sellers') ?? 13000);
const seconds = Number(args.get('seconds') ?? 2);
const prices = args.get('prices') ?? 'mixed';
const maxPackages = args.has('packages') ? Number(args.get('packages')) : null;
const threads = Number(args.get('threads') ?? 1);
const repeats = Number(args.get('repeats') ?? 1);
let seed = Number(args.get('seed') ?? 42);
assert(Number.isInteger(size) && size > 0 && Number.isInteger(shops) && shops > 0 && seconds > 0);
assert(Number.isInteger(threads) && threads > 0 && Number.isInteger(repeats) && repeats > 0);
assert(['bulk', 'mixed', 'rare'].includes(prices));
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;

const requirements = Array.from({ length: size }, (_, k): Requirement => ({
  id: `r${k}`,
  label: `Card ${k}`,
  quantity: [1, 2, 1, 2, 4][k % 5]!,
  pinned: false,
  candidates: [ProductId.make(3 * k + 1), ProductId.make(3 * k + 2), ProductId.make(3 * k + 3)],
}));
const sellers = Array.from({ length: shops }, (_, i): Seller => ({
  sellerId: SellerId.make(i + 1),
  sellerKey: SellerKey.make(`k${i}`),
  name: `Shop ${i}`,
  rating: 100,
  sales: '1000+',
  shipping: random() < 0.2 ? { _tag: 'Flat', price: 1.49 } : { _tag: 'Threshold', under: 1.49, over: 0, threshold: 5 },
}));
// Many small shops, a few deep inventories. Price depends on the card, shop and printing.
const markup = sellers.map(() => random() ** 2);
const base = requirements.map(() =>
  Math.round(prices === 'bulk' ? 3 + random() * 22 : prices === 'rare' ? 120 + random() * 650 : 5 + random() ** 4 * 225),
);
const listings: Listing[] = [];
const count = Math.round(138000 * (shops / 13000) * (size / 35));
for (let i = 0; i < count; i++) {
  const s = i < shops ? i : Math.floor(shops * random() ** 3);
  const seller = sellers[s]!;
  const k = Math.floor(size * random());
  const printing = Math.floor(3 * random() ** 2);
  const productId = requirements[k]!.candidates[printing]!;
  const price = Math.round(base[k]! * (1 + markup[s]! + random() * 0.65) + 8 * printing + 35 * random() ** 2) / 100;
  listings.push({
    listingId: i + 1,
    productId,
    sku: Sku.make(productId),
    sellerId: seller.sellerId,
    sellerKey: seller.sellerKey,
    sellerName: seller.name,
    price,
    quantity: 1 + Math.floor(6 * random() ** 3),
    condition: 'Near Mint',
    printing: 'Normal',
    direct: false,
    directStock: 0,
    customListingKey: null,
  });
}

function validate(plan: Plan) {
  const remaining = new Map(requirements.map((r) => [r.id, r.quantity]));
  const seen = new Set<number>();
  let total = 0;
  assert(maxPackages === null || plan.orders.length <= maxPackages);
  assert.equal(new Set(plan.orders.map((o) => o.seller.sellerId)).size, plan.orders.length);
  for (const order of plan.orders) {
    const shop = sellers[order.seller.sellerId - 1]!;
    let sub = 0;
    for (const item of order.items) {
      const row = listings[item.listing.listingId - 1]!;
      assert(!seen.has(row.listingId));
      seen.add(row.listingId);
      assert.equal(row.sellerId, shop.sellerId);
      assert.equal(item.requirementId, requirements[Math.floor((row.productId - 1) / 3)]!.id);
      assert(Number.isInteger(item.quantity) && item.quantity > 0 && item.quantity <= row.quantity);
      remaining.set(item.requirementId, remaining.get(item.requirementId)! - item.quantity);
      sub += item.quantity * cents(row.price);
    }
    assert.equal(cents(order.subtotal), sub);
    assert.equal(order.shipping, shippingFor(shop.shipping, sub / 100));
    total += sub + cents(order.shipping);
  }
  for (const miss of plan.shortfall) remaining.set(miss.requirementId, remaining.get(miss.requirementId)! - miss.missing);
  for (const left of remaining.values()) assert.equal(left, 0);
  assert.equal(total, cents(plan.total));
}

const highs = await highsLoader();
const followers = await Promise.all(
  Array.from({ length: threads - 1 }, () => {
    const { promise, resolve } = Promise.withResolvers<Worker>();
    const worker = new Worker(new URL('./bench-follower.ts', import.meta.url));
    worker.once('message', () => resolve(worker));
    return promise;
  }),
);
warmKernel();

/** Solves like the extension: followers' incumbents count once every member is done. */
function solve(packed: PackedMarket, onEvent: (event: SolveEvent) => void) {
  const track = tracker(packed, seconds, onEvent);
  if (followers.length === 0) return Promise.resolve(track.finish(runJob(highs, track.job, track.accept)));
  const team = createTeam(packed.words, followers.length, track.job.start);
  const done = Promise.all(
    followers.map((worker) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const listen = (data: number[] | 'done') => {
        if (data !== 'done') return track.accept({ _tag: 'Pairs', pairs: data });
        worker.off('message', listen);
        resolve();
      };
      worker.on('message', listen);
      return promise;
    }),
  );
  for (const worker of followers) worker.postMessage(team);
  const proven = runJob(highs, track.job, track.accept, team);
  return done.then(() => track.finish(proven));
}

for (let run = 0; run < repeats; run++) {
  const cpu = process.cpuUsage();
  const start = performance.now();
  const packed = packMarket({
    requirements,
    listings,
    sellers,
    options: { ...DEFAULT_SOLVE_OPTIONS, timeLimitSec: seconds, maxPackages },
  })!;
  const ready = performance.now();
  // The native harness (solver/examples/bench.rs) replays this exact input.
  if (args.has('dump')) writeFileSync(args.get('dump')!, packed.words);
  const improvements: [number, number][] = [];
  let floor: number | null = null;
  const plan = await solve(packed, (e) => {
    if (e._tag === 'Incumbent') improvements.push([Math.round(performance.now() - ready), e.plan.total]);
    else floor = e.floor;
  });
  const end = performance.now();
  const { user, system } = process.cpuUsage(cpu);
  const peakMiB = Math.round(process.resourceUsage().maxRSS / 1024);
  validate(plan);
  console.log(
    JSON.stringify({
      prices,
      copies: requirements.reduce((s, r) => s + r.quantity, 0),
      listings: count,
      shops,
      threads,
      packMs: Math.round(ready - start),
      solveMs: Math.round(end - ready),
      cpuMs: Math.round((user + system) / 1000),
      peakMiB,
      improvements,
      floor,
      total: plan.total,
      status: plan.status,
      missing: plan.shortfall.length,
      packages: plan.orders.length,
    }),
  );
}
for (const worker of followers) worker.terminate();
