import { describe, expect, it } from '@/effect-test';
import { Effect } from 'effect';
import highsLoader from 'highs';
import {
  type CartLine,
  DEFAULT_SOLVE_OPTIONS,
  DIRECT_SELLER,
  type Listing,
  ProductId,
  type Requirement,
  type Seller,
  SellerId,
  SellerKey,
  Sku,
  type SolveOptions,
} from '@/core/domain';
import { evaluateCart, packMarket, planToCartAdds, shippingFor } from './model';
import { runJob, type SolveEvent, solveWith, tracker } from './solve';

const highs = await highsLoader();

let nextListingId = 1;
function listing(sellerId: number, productId: number, price: number, quantity = 1, extra: Partial<Listing> = {}): Listing {
  return {
    listingId: nextListingId++,
    productId: ProductId.make(productId),
    sku: Sku.make(productId * 10),
    sellerId: SellerId.make(sellerId),
    sellerKey: SellerKey.make(`k${sellerId}`),
    sellerName: `Seller ${sellerId}`,
    price,
    quantity,
    condition: 'Near Mint',
    printing: 'Normal',
    direct: false,
    directStock: 0,
    customListingKey: null,
    ...extra,
  };
}
function seller(sellerId: number, extra: Partial<Seller> = {}): Seller {
  return {
    sellerId: SellerId.make(sellerId),
    sellerKey: SellerKey.make(`k${sellerId}`),
    name: `Seller ${sellerId}`,
    rating: 100,
    sales: '1000+',
    shipping: { _tag: 'Threshold', under: 1.49, over: 0, threshold: 5 },
    ...extra,
  };
}
function req(id: string, quantity: number, [first, ...rest]: [number, ...number[]]): Requirement {
  return { id, label: id, quantity, candidates: [ProductId.make(first), ...rest.map((p) => ProductId.make(p))], pinned: false };
}
function solve(requirements: Requirement[], listings: Listing[], sellers: Seller[], options: Partial<SolveOptions> = {}) {
  return solveWith(highs, { requirements, listings, sellers, options: { ...DEFAULT_SOLVE_OPTIONS, timeLimitSec: 30, ...options } });
}

describe('solveWith', () => {
  it.effect('consolidates at one seller when crossing the free-shipping threshold beats cheaper splits', () =>
    Effect.gen(function* () {
      // Seller 1 has both cards for 2.60 + 2.50 = 5.10 (free shipping).
      // Splitting the cheapest copies costs 2.00 + 2.00 + 1.49 + 1.49 = 6.98.
      const plan = yield* solve(
        [req('a', 1, [1]), req('b', 1, [2])],
        [listing(1, 1, 2.6), listing(1, 2, 2.5), listing(2, 1, 2.0), listing(3, 2, 2.0)],
        [seller(1), seller(2), seller(3)],
      );
      expect(plan.status).toBe('optimal');
      expect(plan.total).toBe(5.1);
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([1]);
    }),
  );

  it.effect('overpays for a pricier copy from the same seller when that reaches free shipping', () =>
    Effect.gen(function* () {
      // Seller 1: card a at 4.00 or 4.60, card b at 0.50. 4.60 + 0.50 = 5.10 free beats 4.50 + 1.49.
      const plan = yield* solve(
        [req('a', 1, [1]), req('b', 1, [2])],
        [listing(1, 1, 4.0), listing(1, 1, 4.6), listing(1, 2, 0.5)],
        [seller(1)],
      );
      expect(plan.total).toBe(5.1);
      expect(plan.shippingTotal).toBe(0);
    }),
  );

  it.effect('never grants free shipping to a flat-rate seller', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 1, [1])], [listing(1, 1, 6)], [seller(1, { shipping: { _tag: 'Flat', price: 1.49 } })]);
      expect(plan.shippingTotal).toBe(1.49);
      expect(plan.total).toBe(7.49);
    }),
  );

  it.effect('respects listing quantity caps and splits across sellers when one runs out', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 3, [1])], [listing(1, 1, 2, 2), listing(2, 1, 2.5, 1)], [seller(1), seller(2)]);
      const units = plan.orders.flatMap((o) => o.items.map((i) => [o.seller.sellerId, i.quantity]));
      expect(units.sort()).toEqual([
        [1, 2],
        [2, 1],
      ]);
      expect(plan.total).toBe(2 * 2 + 1.49 + 2.5 + 1.49);
    }),
  );

  it.effect('resumes from a start plan, which HiGHS accepts before searching', () =>
    Effect.gen(function* () {
      const requirements = [req('a', 1, [1]), req('b', 1, [2])];
      const listings = [listing(1, 1, 2.6), listing(1, 2, 2.5), listing(2, 1, 2.0), listing(3, 2, 2.0)];
      const sellers = [seller(1), seller(2), seller(3)];
      const start = yield* solve(requirements, listings, sellers);
      // With no time to search, the only plan HiGHS can return is the start.
      const resumed = yield* solveWith(highs, {
        requirements,
        listings,
        sellers,
        options: { ...DEFAULT_SOLVE_OPTIONS, timeLimitSec: 0 },
        start,
      });
      expect(resumed.total).toBe(start.total);
      expect(resumed.orders.map((o) => Number(o.seller.sellerId))).toEqual([1]);
    }),
  );

  it.effect('mixes interchangeable printings within one requirement', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 2, [1, 2])], [listing(1, 1, 3), listing(1, 2, 3)], [seller(1)]);
      expect(plan.total).toBe(6);
      expect(plan.orders[0]!.items.map((i) => Number(i.listing.productId)).sort()).toEqual([1, 2]);
    }),
  );

  it.effect('filters sellers by rating, exclusion and listing condition', () =>
    Effect.gen(function* () {
      const listings = [
        listing(1, 1, 0.1),
        listing(2, 1, 0.2),
        listing(3, 1, 0.3, 1, { condition: 'Lightly Played' }),
        listing(4, 1, 0.4),
        listing(5, 1, 0.5),
      ];
      const sellers = [seller(1, { rating: 97 }), seller(2, { rating: null }), seller(3), seller(4), seller(5)];
      const plan = yield* solve([req('a', 1, [1])], listings, sellers, {
        minSellerRating: 98,
        excludedSellers: [{ key: SellerKey.make('k4'), name: 'Seller 4' }],
      });
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([5]);
    }),
  );

  it.effect('honours maxPackages even when more packages would be cheaper', () =>
    Effect.gen(function* () {
      const listings = [listing(1, 1, 1), listing(2, 2, 1), listing(3, 1, 3), listing(3, 2, 3)];
      const sellers = [seller(1), seller(2), seller(3)];
      const free = yield* solve([req('a', 1, [1]), req('b', 1, [2])], listings, sellers);
      expect(free.orders).toHaveLength(2);
      const capped = yield* solve([req('a', 1, [1]), req('b', 1, [2])], listings, sellers, { maxPackages: 1 });
      expect(capped.orders.map((o) => Number(o.seller.sellerId))).toEqual([3]);
      expect(capped.total).toBe(6);
    }),
  );

  it.effect('reports a shortfall and still buys what exists', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 4, [1]), req('b', 1, [2])], [listing(1, 1, 1, 3), listing(1, 2, 1)], [seller(1)]);
      expect(plan.shortfall).toEqual([{ requirementId: 'a', missing: 1 }]);
      expect(plan.itemTotal).toBe(4);
    }),
  );

  it.effect('skips sellers it has no shipping rule for', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 1, [1])], [listing(1, 1, 0.1), listing(2, 1, 1)], [seller(2)]);
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([2]);
    }),
  );

  it.effect('returns an empty plan when nothing is needed', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 0, [1])], [listing(1, 1, 1)], [seller(1)]);
      expect(plan).toMatchObject({ status: 'optimal', orders: [], total: 0 });
    }),
  );

  it.effect('rejects requirements that share a product', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(solve([req('a', 1, [1]), req('b', 1, [1])], [listing(1, 1, 1)], [seller(1)]));
      expect(error.message).toMatch(/more than one/);
    }),
  );

  it.effect('ships Direct listings from different sellers as one package under Direct’s rule', () =>
    Effect.gen(function* () {
      // Direct: 30 + 25 reaches $50, so shipping is free: 55.
      // Marketplace: 29 + 24 + 1.49 + 1.49 = 55.98.
      const flat = { shipping: { _tag: 'Flat', price: 1.49 } } as const;
      const direct = { direct: true, directStock: 5 };
      const plan = yield* solve(
        [req('a', 1, [1]), req('b', 1, [2])],
        [listing(1, 1, 30, 1, direct), listing(2, 2, 25, 1, direct), listing(3, 1, 29), listing(4, 2, 24)],
        [seller(3, flat), seller(4, flat)],
        { includeDirect: true },
      );
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([Number(DIRECT_SELLER.sellerId)]);
      expect(plan.total).toBe(55);
      expect(planToCartAdds(plan).map((a) => [String(a.sellerKey), a.direct])).toEqual([
        ['k1', true],
        ['k2', true],
      ]);
    }),
  );

  it.effect('excludes Direct listings by default unless includeDirect is enabled', () =>
    Effect.gen(function* () {
      const flat = { shipping: { _tag: 'Flat', price: 1.49 } } as const;
      const direct = { direct: true, directStock: 5 };
      const plan = yield* solve(
        [req('a', 1, [1]), req('b', 1, [2])],
        [listing(1, 1, 30, 1, direct), listing(2, 2, 25, 1, direct), listing(3, 1, 29), listing(4, 2, 24)],
        [seller(3, flat), seller(4, flat)],
      );
      expect(plan.orders.map((o) => o.seller.sellerId)).not.toContain(DIRECT_SELLER.sellerId);
      expect(plan.total).toBe(55.98);
    }),
  );

  it.effect('keeps per-seller exact-cent pricing when one unrelated seller has a fractional-cent listing', () =>
    Effect.gen(function* () {
      const thresh = { shipping: { _tag: 'Threshold', under: 1.31, over: 0, threshold: 5 } } as const;
      const plan = yield* solve(
        [req('a', 2, [1]), req('b', 1, [2])],
        [
          // Seller 1 has a fractional-cent listing ($2.005) while Seller 2 is exact-cent and crosses $5 free shipping.
          listing(1, 1, 2.005, 2),
          listing(2, 1, 2.5, 2),
          listing(2, 2, 0.5, 1),
        ],
        [seller(1, thresh), seller(2, thresh)],
      );
      expect(plan.status).toBe('optimal');
      expect(plan.total).toBe(5.5);
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([2]);
    }),
  );

  it('proves a market with a stray sub-cent listing without the general model', () => {
    const requirements = [req('a', 1, [1]), req('b', 4, [2])];
    // Rounded per order, $0.289 costs 29 cents a copy up to four copies.
    const listings = [listing(1, 1, 0.125, 2), listing(2, 2, 0.289, 39), listing(3, 1, 0.2), listing(3, 2, 0.3, 4)];
    const packed = packMarket({ requirements, listings, sellers: [seller(1), seller(2), seller(3)], options: DEFAULT_SOLVE_OPTIONS })!;
    const track = tracker(packed, 30, () => undefined);
    const plan = track.finish(runJob(undefined, track.job, track.accept));
    expect(plan).toMatchObject({ status: 'optimal', total: 2.89 });
  });

  it.effect('rounds an order of sub-cent copies once, not per copy', () =>
    Effect.gen(function* () {
      // Seller 1: two copies at 12.5 cents are 25 cents, one is 13. Seller 2 charges 12 and 14.
      const market = [listing(1, 1, 0.125, 2), listing(2, 1, 0.12), listing(2, 1, 0.14)];
      const sellers = [seller(1), seller(2)];
      const two = yield* solve([req('a', 2, [1])], market, sellers);
      expect(two).toMatchObject({ status: 'optimal', total: 1.74 });
      // Two sub-cent rows of one seller: 12.5 + 10.5 is 23 cents, though each alone rounds up.
      const mixed = yield* solve([req('a', 1, [1]), req('b', 1, [2])], [listing(1, 1, 0.125), listing(1, 2, 0.105)], [seller(1)]);
      expect(mixed).toMatchObject({ status: 'optimal', total: 1.72 });
    }),
  );

  it.effect('buys no more Direct copies of a SKU than Direct holds, across sellers', () =>
    Effect.gen(function* () {
      const direct = { direct: true, directStock: 2 };
      const plan = yield* solve([req('a', 3, [1])], [listing(1, 1, 0.4, 2, direct), listing(2, 1, 0.4, 2, direct)], [], {
        includeDirect: true,
      });
      expect(plan.orders.flatMap((o) => o.items).reduce((n, i) => n + i.quantity, 0)).toBe(2);
      expect(plan.shortfall).toEqual([{ requirementId: 'a', missing: 1 }]);
    }),
  );

  it.effect('minimizes shortfall then cost when maxPackages prevents full coverage', () =>
    Effect.gen(function* () {
      // Seller 1 has 1 copy of a ($1); Seller 2 has 2 copies of b ($2 each). With maxPackages=1, buying 2 copies from Seller 2 beats 1 from Seller 1.
      const plan = yield* solve([req('a', 1, [1]), req('b', 2, [2])], [listing(1, 1, 1, 1), listing(2, 2, 2, 2)], [seller(1), seller(2)], {
        maxPackages: 1,
      });
      expect(plan.status).toBe('optimal');
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([2]);
      expect(plan.shortfall).toEqual([{ requirementId: 'a', missing: 1 }]);
      expect(plan.total).toBe(5.49);
    }),
  );

  it.effect('returns pure shortfall when no allowed listings exist or maxPackages is 0', () =>
    Effect.gen(function* () {
      const emptySupply = yield* solve([req('a', 2, [1])], [], []);
      expect(emptySupply.status).toBe('optimal');
      expect(emptySupply.orders).toEqual([]);
      expect(emptySupply.shortfall).toEqual([{ requirementId: 'a', missing: 2 }]);

      const zeroPkgs = yield* solve([req('a', 2, [1])], [listing(1, 1, 1, 2)], [seller(1)], { maxPackages: 0 });
      expect(zeroPkgs.status).toBe('optimal');
      expect(zeroPkgs.orders).toEqual([]);
      expect(zeroPkgs.shortfall).toEqual([{ requirementId: 'a', missing: 2 }]);
    }),
  );

  it.effect('proves the integer optimum without a time limit when the LP can use fractional packages', () =>
    Effect.gen(function* () {
      // Half of each two-card order covers all three cards in the relaxation.
      // A real plan needs two packages, not one and a half.
      const plan = yield* solve(
        [req('a', 1, [1]), req('b', 1, [2]), req('c', 1, [3])],
        [listing(1, 1, 0.5), listing(1, 2, 0.5), listing(2, 2, 0.5), listing(2, 3, 0.5), listing(3, 3, 0.5), listing(3, 1, 0.5)],
        [seller(1), seller(2), seller(3)],
        { timeLimitSec: Infinity },
      );
      expect(plan).toMatchObject({ status: 'optimal', total: 4.48, shippingTotal: 2.98, shortfall: [] });
      expect(plan.orders).toHaveLength(2);
    }),
  );

  it.effect('emits progress and incumbent events during solving', () =>
    Effect.gen(function* () {
      const events: SolveEvent[] = [];
      const plan = yield* solveWith(
        highs,
        {
          requirements: [req('a', 1, [1]), req('b', 1, [2])],
          listings: [listing(1, 1, 2.6), listing(1, 2, 2.5), listing(2, 1, 2.0), listing(3, 2, 2.0)],
          sellers: [seller(1), seller(2), seller(3)],
          options: { ...DEFAULT_SOLVE_OPTIONS, timeLimitSec: 30 },
        },
        (e) => events.push(e),
      );
      expect(plan.total).toBe(5.1);
      expect(events.some((e) => e._tag === 'Incumbent')).toBe(true);
      expect(events.some((e) => e._tag === 'Solving' && e.floor !== null)).toBe(true);
    }),
  );

  it.effect('keeps the penny-exact threshold upgrade in a 70-copy cart after both buffer transfers', () =>
    Effect.sync(() => {
      const requirements = Array.from({ length: 35 }, (_, i) => req(`r${i}`, 2, [i + 1]));
      const listings = requirements.map((_, k) => listing(1, k + 1, 0.07, 2));
      listings.push(listing(1, 1, 0.16), listing(1, 2, 0.17), listing(1, 3, 0.18));
      const sellers = [seller(1)];
      // The cheap shops can never reach free shipping. Any split costs
      // at least 70 * .06 + 1.49, while the full basket can hit $5 exactly.
      for (let s = 2; s <= 140; s++) {
        sellers.push(seller(s));
        for (let i = 0; i < 9; i++) listings.push(listing(s, ((s + i) % 35) + 1, 0.06, 2));
      }
      const track = tracker(packMarket({ requirements, listings, sellers, options: DEFAULT_SOLVE_OPTIONS })!, Infinity, () => undefined);
      const host = structuredClone(track.job, { transfer: [track.job.words.buffer] });
      const request = structuredClone(host, { transfer: [host.words.buffer] });
      const plan = track.finish(runJob(highs, request, track.accept));
      expect(plan).toMatchObject({ status: 'optimal', total: 5, shippingTotal: 0, shortfall: [] });
      const items = plan.orders.flatMap((o) => o.items);
      expect(items.reduce((n, item) => n + item.quantity, 0)).toBe(70);
      expect(items.filter((i) => i.listing.price !== 0.07).map((i) => i.listing.price)).toEqual([0.17]);
    }),
  );

  it.effect('breaks maximum-coverage ties by delivered price, not by raw item price', () =>
    Effect.gen(function* () {
      const plan = yield* solve(
        [req('a', 2, [1]), req('b', 1, [2]), req('c', 1, [3])],
        [listing(1, 1, 1.5, 2), listing(1, 2, 1), listing(2, 1, 1.6, 2), listing(2, 3, 1.5), listing(2, 3, 1.8), listing(3, 1, 0.01, 2)],
        [seller(1), seller(2), seller(3)],
        { maxPackages: 1 },
      );
      expect(plan).toMatchObject({ status: 'optimal', total: 5, shortfall: [{ requirementId: 'b', missing: 1 }] });
      expect(plan.orders.map((o) => Number(o.seller.sellerId))).toEqual([2]);
    }),
  );

  it.effect('matches an independent monolithic MILP oracle across 40 randomized instances', () =>
    Effect.gen(function* () {
      // Deterministic PRNG so failures are reproducible.
      let seed = 0x5eed1234;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

      // Independent brute-force monolithic MILP in CPLEX LP format (no reductions, no DW).
      const solveOracle = (
        requirements: Requirement[],
        listings: Listing[],
        sellers: Seller[],
        maxPackages: number | null,
      ): { total: number; missing: number } => {
        const reqOfPid = new Map<number, number>();
        requirements.forEach((r, k) => r.candidates.forEach((p) => reqOfPid.set(p, k)));
        const sellerMap = new Map<SellerId, Seller>(sellers.map((s) => [s.sellerId, s]));
        sellerMap.set(DIRECT_SELLER.sellerId, DIRECT_SELLER);
        const activeSellers = new Map<SellerId, Seller>();
        const activeListings: Array<{ l: Listing; k: number; sid: SellerId }> = [];
        for (const l of listings) {
          const k = reqOfPid.get(l.productId);
          if (k === undefined) continue;
          const sid = l.direct ? DIRECT_SELLER.sellerId : l.sellerId;
          const s = sellerMap.get(sid);
          if (!s) continue;
          activeSellers.set(sid, s);
          activeListings.push({ l, k, sid });
        }
        const sList = [...activeSellers.values()];
        const sIdx = new Map(sList.map((s, j) => [s.sellerId, j]));
        const PEN = 10000;
        const objTerms: string[] = [];
        const rows: string[] = [];
        const bounds: string[] = [];
        const gens: string[] = [];
        const bins: string[] = [];
        const byReq: string[][] = requirements.map(() => []);
        const bySeller: string[][] = sList.map(() => []);
        const directSkuListings = new Map<number, Array<{ i: number; stock: number }>>();

        activeListings.forEach(({ l, k, sid }, i) => {
          const j = sIdx.get(sid)!;
          const cap = Math.min(l.quantity, requirements[k]!.quantity);
          objTerms.push(`+ ${l.price} x${i}`);
          byReq[k]!.push(`+ x${i}`);
          bySeller[j]!.push(`+ ${l.price} x${i}`);
          rows.push(` link${i}: x${i} - ${cap} y${j} <= 0`);
          bounds.push(` 0 <= x${i} <= ${cap}`);
          gens.push(`x${i}`);
          if (l.direct) {
            let arr = directSkuListings.get(l.sku);
            if (!arr) directSkuListings.set(l.sku, (arr = []));
            arr.push({ i, stock: l.directStock });
          }
        });
        let dsIdx = 0;
        for (const arr of directSkuListings.values()) {
          rows.push(` dsku${dsIdx++}: ${arr.map((a) => `+ x${a.i}`).join(' ')} <= ${arr[0]!.stock}`);
        }
        sList.forEach((s, j) => {
          const under = s.shipping._tag === 'Flat' ? s.shipping.price : s.shipping.under;
          objTerms.push(`+ ${under} y${j}`);
          bins.push(`y${j}`);
          if (s.shipping._tag === 'Threshold') {
            objTerms.push(`- ${Number((s.shipping.under - s.shipping.over).toFixed(6))} z${j}`);
            bins.push(`z${j}`);
            rows.push(` free${j}: ${bySeller[j]!.join(' ')} - ${s.shipping.threshold} z${j} >= 0`);
            rows.push(` ship${j}: z${j} - y${j} <= 0`);
          }
        });
        requirements.forEach((r, k) => {
          objTerms.push(`+ ${PEN} m${k}`);
          gens.push(`m${k}`);
          rows.push(` need${k}: ${[...byReq[k]!, `+ m${k}`].join(' ')} = ${r.quantity}`);
        });
        if (maxPackages !== null && sList.length > 0) {
          rows.push(` pkgs: ${sList.map((_, j) => `+ y${j}`).join(' ')} <= ${maxPackages}`);
        }
        const lp = [
          'Minimize',
          ` obj: ${objTerms.join(' ')}`,
          'Subject To',
          ...rows,
          'Bounds',
          ...bounds,
          'General',
          ` ${gens.join(' ')}`,
          ...(bins.length ? ['Binary', ` ${bins.join(' ')}`] : []),
          'End',
          '',
        ].join('\n');
        const res = highs.solve(lp, { output_flag: false, mip_rel_gap: 0, mip_abs_gap: 1e-5 });
        if (res.Status !== 'Optimal') throw new Error(`Oracle failed: ${res.Status}`);
        let missing = 0;
        for (let k = 0; k < requirements.length; k++) missing += Math.round(res.Columns[`m${k}`]?.Primal ?? 0);
        const total = Math.round((res.ObjectiveValue - missing * PEN) * 100) / 100;
        return { total, missing };
      };

      for (let trial = 0; trial < 40; trial++) {
        const nReqs = randInt(2, 5);
        const nSellers = randInt(3, 8);
        const requirements: Requirement[] = [];
        let pid = 100;
        for (let k = 0; k < nReqs; k++) {
          const nCands = randInt(1, 2);
          const cands: [number, ...number[]] = [pid++];
          for (let c = 1; c < nCands; c++) cands.push(pid++);
          requirements.push(req(`r${k}`, randInt(1, 3), cands));
        }

        const sellers: Seller[] = [];
        for (let j = 1; j <= nSellers; j++) {
          const isFlat = rand() < 0.35;
          const under = [0.99, 1.49, 1.99, 2.99][randInt(0, 3)]!;
          const over = [0, 0, 0.49][randInt(0, 2)]!;
          const threshold = [3, 5, 8][randInt(0, 2)]!;
          sellers.push(
            seller(j, {
              shipping: isFlat ? { _tag: 'Flat', price: under } : { _tag: 'Threshold', under, over, threshold },
            }),
          );
        }

        const listings: Listing[] = [];
        for (let j = 1; j <= nSellers; j++) {
          for (const r of requirements) {
            if (rand() < 0.4) continue;
            const nCopies = randInt(1, 3);
            for (let c = 0; c < nCopies; c++) {
              const p = r.candidates[randInt(0, r.candidates.length - 1)]!;
              const price = Math.round((0.1 + rand() * 4.5) * 100) / 100;
              listings.push(listing(j, p, price, randInt(1, 3)));
            }
          }
        }
        // Occasionally add TCGplayer Direct listings too (tests MIP pricer for $50 threshold).
        if (trial % 4 === 0) {
          for (const r of requirements) {
            const p = r.candidates[0]!;
            listings.push(listing(99, p, Math.round((10 + rand() * 25) * 100) / 100, 2, { direct: true, directStock: 2 }));
          }
        }

        const maxPackages = trial % 3 === 0 ? randInt(1, 3) : null;
        const oracle = solveOracle(requirements, listings, sellers, maxPackages);
        const plan = yield* solve(requirements, listings, sellers, { maxPackages, includeDirect: true });

        expect(plan.status).toBe('optimal');
        const planMissing = plan.shortfall.reduce((s, f) => s + f.missing, 0);
        expect(planMissing).toBe(oracle.missing);
        expect(plan.total).toBeCloseTo(oracle.total, 2);
        if (maxPackages !== null) expect(plan.orders.length).toBeLessThanOrEqual(maxPackages);

        // Adding expensive stock cannot improve a complete solution. Replay
        // small oracle cases at market depth to exercise the large-cart cuts.
        if (trial < 12 && !oracle.missing && maxPackages !== 1) {
          const extra = Array.from({ length: Math.ceil(1000 / nReqs) }, (_, i) => seller(1000 + i));
          const expensive = extra.flatMap((s) =>
            requirements.map((r) => listing(s.sellerId, r.candidates[0], oracle.total + 1, r.quantity)),
          );
          const deep = yield* solve(requirements, [...listings, ...expensive], [...sellers, ...extra], {
            maxPackages,
            includeDirect: true,
          });
          expect(deep).toMatchObject({ status: 'optimal', total: oracle.total, shortfall: [] });
        }

        // Verify self-consistency of every order's subtotal and shipping.
        let checkTotal = 0;
        for (const o of plan.orders) {
          const sub = Math.round(o.items.reduce((s, it) => s + it.listing.price * it.quantity, 0) * 100) / 100;
          expect(o.subtotal).toBe(sub);
          expect(o.shipping).toBe(shippingFor(o.seller.shipping, sub));
          checkTotal += o.subtotal + o.shipping;
        }
        expect(Math.round(checkTotal * 100) / 100).toBe(plan.total);
      }
    }),
  );
});

describe('evaluateCart', () => {
  const line = (sellerId: number, price: number, quantity: number, direct = false): CartLine => ({
    productId: ProductId.make(1),
    sellerId: SellerId.make(sellerId),
    printing: 'Normal',
    quantity,
    price,
    direct,
  });
  const sellers = (...list: Seller[]) => new Map(list.map((s) => [s.sellerId, s]));

  it('applies each seller’s threshold to that seller’s subtotal, at exactly the threshold too', () => {
    const cost = evaluateCart([line(1, 2.5, 2), line(2, 1.1, 1)], sellers(seller(1), seller(2)));
    expect(cost).toEqual({ itemTotal: 6.1, shippingTotal: 1.49, total: 7.59 });
  });

  it('handles float subtotals that land on the threshold', () => {
    // 0.1 * 50 accumulates to 5.000000000000002 / 4.999999999999 depending on order.
    const lines = Array.from({ length: 50 }, () => line(1, 0.1, 1));
    expect(evaluateCart(lines, sellers(seller(1)))?.shippingTotal).toBe(0);
  });

  it('cannot price a cart with a seller that has no shipping rule', () => {
    expect(evaluateCart([line(9, 1, 1)], sellers())).toBeNull();
  });

  it('ships every Direct line in one package under Direct’s rule, not its seller’s', () => {
    // Sellers 1 and 2 have no shipping rule loaded: Direct lines must not need one.
    expect(evaluateCart([line(1, 10, 2, true), line(2, 5, 1, true)], sellers())).toEqual({
      itemTotal: 25,
      shippingTotal: 3.99,
      total: 28.99,
    });
    expect(evaluateCart([line(1, 30, 1, true), line(2, 20, 1, true), line(3, 1, 1)], sellers(seller(3)))?.shippingTotal).toBe(1.49);
  });
});

describe('planToCartAdds', () => {
  it.effect('merges units of the same SKU from the same seller', () =>
    Effect.gen(function* () {
      const plan = yield* solve([req('a', 3, [1])], [listing(1, 1, 2, 2), listing(1, 1, 2.1, 2)], [seller(1)]);
      expect(planToCartAdds(plan)).toEqual([
        {
          sku: Sku.make(10),
          sellerId: SellerId.make(1),
          sellerKey: SellerKey.make('k1'),
          customListingKey: null,
          price: 2,
          quantity: 3,
          direct: false,
        },
      ]);
    }),
  );
});
