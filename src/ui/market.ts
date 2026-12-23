import type { Condition, Listing, ProductId, SellerId, SolveOptions } from '@/core/domain';

type Selection = {
  key: string;
  listings: Listing[];
  neededSellerIds: SellerId[];
};

/** Keep one snapshot per product, including successful empty responses. */
export class Market {
  private readonly products = new Map<ProductId, { conditions: readonly Condition[]; rows: Listing[] }>();
  private last?: Selection;

  missing(ids: readonly ProductId[], conditions: readonly Condition[]) {
    return ids.filter((id) => {
      const entry = this.products.get(id);
      return !entry || !conditions.every((c) => entry.conditions.includes(c));
    });
  }

  store(ids: readonly ProductId[], conditions: readonly Condition[], rows: readonly Listing[]) {
    this.last = undefined;
    const batch = new Map<ProductId, Listing[]>();
    for (const id of ids) {
      const bucket: Listing[] = [];
      batch.set(id, bucket);
      this.products.set(id, { conditions, rows: bucket });
    }
    for (const row of rows) batch.get(row.productId)?.push(row);
  }

  select(ids: readonly ProductId[], options: SolveOptions): Selection {
    const { conditions, includeDirect, excludedSellers } = options;
    const keys = excludedSellers.map((s) => s.key);
    const key = JSON.stringify([ids, conditions, includeDirect, keys]);
    if (this.last?.key === key) return this.last;

    const excluded = new Set(keys);
    const sellers = new Set<SellerId>();
    const listings: Listing[] = [];
    for (const id of ids) {
      const entry = this.products.get(id)!;
      const allConditions = entry.conditions.every((c) => conditions.includes(c));
      for (const row of entry.rows) {
        if ((!includeDirect && row.direct) || (!allConditions && !conditions.includes(row.condition))) continue;
        listings.push(row);
        if (!row.direct && !excluded.has(row.sellerKey)) sellers.add(row.sellerId);
      }
    }
    return (this.last = { key, listings, neededSellerIds: [...sellers] });
  }
}
