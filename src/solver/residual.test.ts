import { expect, it } from '@effect/vitest';
import highsLoader from 'highs';
import { type Listing, ProductId, type Requirement, SellerId, SellerKey, Sku } from '@/core/domain';
import type { PreparedModel, PreparedSeller } from './model';
import { searchResidual } from './residual';

it('certifies the same optimum as exhaustive assignment under different threshold multipliers', async () => {
  const highs = await highsLoader();
  let seed = 62453;
  const draw = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * max);
  };
  const requirements = Array.from({ length: 5 }, (_, r): Requirement => ({
    id: String(r), label: String(r), quantity: r === 0 ? 2 : 1, candidates: [ProductId.make(r + 1)], pinned: false,
  }));
  const copies = requirements.flatMap((r, k) => Array<number>(r.quantity).fill(k));
  for (let trial = 0; trial < 32; trial++) {
    const maxPackages = 2 + (trial % 2);
    const sellers = Array.from({ length: 3 }, (_, s): PreparedSeller => {
      const sellerId = SellerId.make(s + 1);
      const sellerKey = SellerKey.make(`shop${s}`);
      const seller = {
        sellerId, sellerKey, name: String(s), rating: 100, sales: '1000+',
        shipping: { _tag: 'Threshold', threshold: 5, under: 1.49, over: 0 } as const,
      };
      const groups = requirements.map((r, k) => {
        const listing: Listing = {
          listingId: 10 * s + k, productId: r.candidates[0], sku: Sku.make(k + 1), sellerId, sellerKey,
          sellerName: seller.name, price: (50 + draw(300)) / 100, quantity: s === 0 ? 1 : r.quantity, condition: 'Near Mint',
          printing: 'Normal', direct: false, directStock: 0, customListingKey: null,
        };
        return { reqIdx: k, listings: [listing] };
      });
      return { seller, groups };
    });
    const model: PreparedModel = {
      requirements, need: requirements.map((r) => r.quantity), sellers, fixedShortfall: [], allowShortfall: true,
      maxPackages, penalty: 1000, startPlan: null,
    };
    let optimum = Infinity;
    for (let code = 0; code < 3 ** copies.length; code++) {
      // The first two choices buy the same card. Shop zero only has one.
      if (code % 9 === 0) continue;
      const subtotals = [0, 0, 0];
      let rest = code;
      for (const k of copies) {
        const s = rest % 3;
        rest = Math.floor(rest / 3);
        subtotals[s] = subtotals[s]! + Math.round(100 * sellers[s]!.groups[k]!.listings[0]!.price);
      }
      if (subtotals.filter(Boolean).length > maxPackages) continue;
      const cost = subtotals.reduce((sum, sub) => sum + sub + (sub > 0 && sub < 500 ? 149 : 0), 0);
      optimum = Math.min(optimum, cost);
    }
    // Vary the card credits and threshold multipliers independently. A
    // seller taking every profitable copy for free shipping is a valid bound.
    const pi = Float64Array.from(requirements, () => draw(1000) / 333);
    const deltas = Float64Array.from(sellers, (s) => s.groups.reduce((sum, g) => {
      const l = g.listings[0]!;
      return sum + l.quantity * Math.min(0, l.price - pi[g.reqIdx]!);
    }, 0));
    // Leave exactly one cent for the optimal plan to survive all cuts.
    let best = (optimum + 1) / 100;
    const proved = searchResidual(highs, model, [0, 1, 2], deltas, pi, 0, maxPackages,
      (s) => ({ lb: deltas[s]!, slope: ((s + trial) % 5) / 4 }), best, Infinity,
      (plan) => { best = plan.total; }, trial % 2 ? new Map([[0, 0.6]]) : undefined);
    expect(proved).toBe(true);
    expect(best).toBe(optimum / 100);
  }
});
