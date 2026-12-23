import {
  type CartAddRequest,
  type CartLine,
  DIRECT_SELLER,
  type Listing,
  type Plan,
  type PlanItem,
  type PlanOrder,
  type ProductId,
  type Requirement,
  type Seller,
  type SellerId,
  type ShippingRule,
  type Shortfall,
  type Sku,
  type SolveInput,
  packageOf,
} from '@/core/domain';

export interface PreparedGroup {
  /** Index into `PreparedModel.requirements`. */
  readonly reqIdx: number;
  /** Kept listings for `(seller, requirement)`, sorted ascending by price. */
  readonly listings: readonly Listing[];
}

export interface PreparedSeller {
  readonly seller: Seller;
  readonly groups: readonly PreparedGroup[];
}

export interface PreparedModel {
  /** Feasible basket and demand prices discovered while screening deep markets. */
  readonly seed?: { readonly sellers: readonly SellerId[]; readonly prices: readonly number[]; readonly cost: number };
  /** Active requirements with positive solvable demand. */
  readonly requirements: readonly Requirement[];
  /** Units of each active requirement to source (`<= r.quantity`; strictly coverable when `maxPackages === null`). */
  readonly need: readonly number[];
  /** Shortfalls already forced by total supply when `maxPackages === null`. */
  readonly fixedShortfall: readonly Shortfall[];
  /** Surviving sellers and their pruned listing groups after exact dominance reductions. */
  readonly sellers: readonly PreparedSeller[];
  /** Whether shortfall `m_r` is a live decision variable (only when `maxPackages !== null`). */
  readonly allowShortfall: boolean;
  /** Maximum packages allowed, or null if unconstrained. */
  readonly maxPackages: number | null;
  /** Objective penalty per unsourced copy; exceeds any achievable full-plan cost. */
  readonly penalty: number;
  /** Validated start plan from `input.start` (if feasible under this input's options and listings). */
  readonly startPlan: Plan | null;
}

const EPS = 1e-6;

export const cents = (amount: number) => Math.round(amount * 100);
export const money = (amount: number) => cents(amount) / 100;

const isExactCent = (v: number) => Math.abs(v * 100 - cents(v)) < EPS;

export function isSellerExactCents(seller: Seller, groups: readonly Pick<PreparedGroup, 'listings'>[]): boolean {
  const sh = seller.shipping;
  if (sh._tag === 'Flat') {
    if (!isExactCent(sh.price)) return false;
  } else if (!isExactCent(sh.under) || !isExactCent(sh.over) || !isExactCent(sh.threshold)) {
    return false;
  }
  for (const g of groups) {
    for (const l of g.listings) if (!isExactCent(l.price)) return false;
  }
  return true;
}

/** Shipping a seller charges for an order with this item subtotal. */
export function shippingFor(rule: ShippingRule, subtotal: number): number {
  switch (rule._tag) {
    case 'Flat':
      return rule.price;
    case 'Threshold':
      return cents(subtotal) >= cents(rule.threshold) ? rule.over : rule.under;
  }
}

/** Shipping below any threshold: the price of a package. */
function packagePrice(rule: ShippingRule): number {
  return rule._tag === 'Flat' ? rule.price : rule.under;
}

function discount(rule: ShippingRule): number {
  return rule._tag === 'Flat' ? 0 : rule.under - rule.over;
}

function normalizeSeller(seller: Seller): Seller {
  const { shipping } = seller;
  if (shipping._tag === 'Flat') return seller;
  if (cents(shipping.threshold) <= 0) return { ...seller, shipping: { _tag: 'Flat', price: shipping.over } };
  if (shipping.over >= shipping.under - EPS) return { ...seller, shipping: { _tag: 'Flat', price: shipping.under } };
  return seller;
}

interface RawGroup {
  readonly k: number;
  seller: Seller;
  /** Ascending by price. */
  listings: Listing[];
}

interface Group extends RawGroup {
  /** Cheapest prefix through demand. Reductions only remove tail copies. */
  readonly prefix: number[];
}

/**
 * Direct ships at most `directStock` copies of a SKU however many sellers list
 * it, so each SKU keeps only its cheapest `directStock` copies. A plan that
 * buys dearer Direct copies of a SKU only to reach the $50 threshold is lost;
 * every other plan keeps its cost.
 */
function capDirectStock(listings: readonly Listing[]): Listing[] {
  const left = new Map<Sku, number>();
  return listings.flatMap((l) => {
    const room = left.get(l.sku) ?? l.directStock;
    const quantity = Math.min(l.quantity, room);
    left.set(l.sku, room - quantity);
    return quantity > 0 ? [{ ...l, quantity }] : [];
  });
}

/** Prefix costs `costs[u - 1]` = cheapest total for `u` copies, `1 <= u <= min(maxUnits, stock)` in O(q). */
function cheapestPrefix(listings: readonly Listing[], maxUnits: number): number[] {
  const costs: number[] = [];
  let total = 0;
  for (const l of listings) {
    const take = Math.min(l.quantity, maxUnits - costs.length);
    for (let i = 0; i < take; i++) {
      total += l.price;
      costs.push(total);
    }
    if (costs.length === maxUnits) break;
  }
  return costs;
}

/** Dearest total for up to `units` copies from price-sorted listings (zero-allocation reverse scan). */
function dearestUnits(listings: readonly Listing[], units: number): number {
  let total = 0;
  let left = units;
  for (let i = listings.length - 1; i >= 0 && left > 0; i--) {
    const l = listings[i]!;
    const take = Math.min(left, l.quantity);
    total += take * l.price;
    left -= take;
  }
  return total;
}

/**
 * Listings the optimum could use within one (seller, requirement) group.
 * Keeps the cheapest prefix covering `quantity` (up to `baseEnd` at `basePrice`).
 * For Flat sellers (or when `basePrice >= threshold`), nothing beyond `baseEnd` is ever needed.
 * For Threshold sellers with `basePrice < threshold`, keeps overpay listings strictly below
 * `basePrice + discount` (non-chaining), capping the first listing `>= threshold` at 1 copy and stopping.
 */
function prune(listings: Listing[], shipping: ShippingRule, quantity: number): Listing[] {
  if (listings.length <= 1) return listings;
  let covered = 0;
  let baseEnd = -1;
  for (let i = 0; i < listings.length; i++) {
    const l = listings[i]!;
    covered += l.quantity;
    if (covered >= quantity) {
      baseEnd = i;
      break;
    }
  }
  if (baseEnd < 0) return listings;

  const basePrice = listings[baseEnd]!.price;
  let end = baseEnd + 1;
  if (shipping._tag === 'Threshold' && basePrice < shipping.threshold - EPS) {
    const ceiling = basePrice + (shipping.under - shipping.over);
    while (end < listings.length) {
      const l = listings[end]!;
      if (l.price >= ceiling - EPS) break;
      end++;
      if (l.price >= shipping.threshold - EPS) {
        if (l.quantity > 1) listings[end - 1] = { ...l, quantity: 1 };
        break;
      }
    }
  }
  listings.length = end;
  return listings;
}

function trimTail(g: Group, keep: number) {
  g.listings.length = keep;
  let stock = 0;
  for (const l of g.listings) {
    stock += l.quantity;
    if (stock >= g.prefix.length) return;
  }
  g.prefix.length = stock;
}

/** Demotes a seller's groups to `Flat(under)` and re-prunes overpay listings. */
function demoteSellerToFlat(list: readonly Group[], need: readonly number[]): Seller {
  const first = list[0]!.seller;
  const flat: Seller =
    first.shipping._tag === 'Flat' ? first : { ...first, shipping: { _tag: 'Flat', price: first.shipping.under } };
  for (const g of list) {
    g.seller = flat;
    g.listings = prune(g.listings, flat.shipping, need[g.k]!);
  }
  return flat;
}

/** Demotes threshold sellers whose entire kept stock cannot reach their threshold, re-pruning overpay listings. */
function demoteUnreachable(groups: readonly Group[], need: readonly number[]): boolean {
  const bySeller = Map.groupBy(groups, (g) => g.seller.sellerId);
  let changed = false;
  for (const list of bySeller.values()) {
    const { shipping } = list[0]!.seller;
    if (shipping._tag === 'Flat') continue;
    let reachable = 0;
    for (const g of list) reachable += dearestUnits(g.listings, need[g.k]!);
    if (cents(reachable) < cents(shipping.threshold)) {
      demoteSellerToFlat(list, need);
      changed = true;
    }
  }
  return changed;
}

/** Inserts `val` into ascending-sorted `top` capped at length `cap`. */
function insertTopVal(top: number[], val: number, cap: number): void {
  const len = top.length;
  if (len === cap && val >= top[len - 1]!) return;
  let pos = len < cap ? len : cap - 1;
  if (len < cap) top.push(val);
  while (pos > 0 && top[pos - 1]! > val) {
    top[pos] = top[pos - 1]!;
    pos--;
  }
  top[pos] = val;
}

/** Inserts `(val, sid)` into ascending-sorted parallel arrays capped at length `cap`. */
function insertTopPair(vals: number[], sids: SellerId[], val: number, sid: SellerId, cap: number): void {
  const len = vals.length;
  if (len === cap && val >= vals[len - 1]!) return;
  let pos = len < cap ? len : cap - 1;
  if (len < cap) {
    vals.push(val);
    sids.push(sid);
  }
  while (pos > 0 && vals[pos - 1]! > val) {
    vals[pos] = vals[pos - 1]!;
    sids[pos] = sids[pos - 1]!;
    pos--;
  }
  vals[pos] = val;
  sids[pos] = sid;
}

/**
 * Exact single-requirement seller pruning against ALL sellers (single-req and multi-req).
 * Valid for all `maxPackages` (including shortfall): if a single-req seller supplies `u` copies of `k`,
 * at most `q - u` other sellers supply `k`, so among the `m = q - u + 1` cheapest competitors with
 * `cap >= u`, at least one supplies 0 copies of `k` and can absorb `u` copies at cost `<= ub_(m)`
 * without increasing package count.
 */
function pruneSingleReqSellers(groups: readonly Group[], need: readonly number[]): Group[] {
  const R = need.length;
  const bySeller = Map.groupBy(groups, (g) => g.seller.sellerId);
  const allByReq: Group[][] = Array.from({ length: R }, () => []);
  const singlesByReq: Group[][] = Array.from({ length: R }, () => []);
  const kept: Group[] = [];

  for (const list of bySeller.values()) {
    for (const g of list) allByReq[g.k]!.push(g);
    if (list.length > 1) kept.push(...list);
    else singlesByReq[list[0]!.k]!.push(list[0]!);
  }

  for (let k = 0; k < R; k++) {
    const singles = singlesByReq[k]!;
    if (singles.length === 0) continue;
    const all = allByReq[k]!;
    const q = need[k]!;

    const keepSingle = new Uint8Array(singles.length);
    for (let u = 1; u <= q; u++) {
      const m = q - u + 1;
      const top: number[] = [];
      for (const g of all) {
        const pref = g.prefix;
        if (pref.length < u) continue;
        const cost = pref[u - 1]!;
        insertTopVal(top, cost + shippingFor(g.seller.shipping, cost), m);
      }
      const mthBest = top.length >= m ? top[m - 1]! : Infinity;

      for (let i = 0; i < singles.length; i++) {
        if (keepSingle[i] === 1) continue;
        const g = singles[i]!;
        const pref = g.prefix;
        if (pref.length < u) continue;
        if (!Number.isFinite(mthBest)) {
          keepSingle[i] = 1;
          continue;
        }
        const cost = pref[u - 1]!;
        const rule = g.seller.shipping;
        const ub = cost + shippingFor(rule, cost);
        let lb = ub;
        if (rule._tag === 'Threshold' && cents(dearestUnits(g.listings, u)) >= cents(rule.threshold)) {
          lb = Math.min(ub, Math.max(cost, rule.threshold) + rule.over);
        }
        if (lb <= mthBest + EPS) keepSingle[i] = 1;
      }
    }

    for (let i = 0; i < singles.length; i++) {
      if (keepSingle[i] === 1) kept.push(singles[i]!);
    }
  }
  return kept;
}

/** True if no valid overpay listing exists for `(listings, shipping)` when at most `maxU` copies can be bought. */
function hasNoOverpayBeyond(listings: readonly Listing[], shipping: ShippingRule, maxU: number): boolean {
  if (shipping._tag === 'Flat') return true;
  let covered = 0;
  let baseEnd = -1;
  for (let i = 0; i < listings.length; i++) {
    covered += listings[i]!.quantity;
    if (covered >= maxU) {
      baseEnd = i;
      break;
    }
  }
  if (baseEnd < 0) return true;
  const basePrice = listings[baseEnd]!.price;
  if (basePrice >= shipping.threshold - EPS) return true;
  const ceiling = basePrice + (shipping.under - shipping.over);
  for (let i = baseEnd + 1; i < listings.length; i++) {
    const p = listings[i]!.price;
    if (p <= basePrice + EPS) continue;
    return p >= ceiling - EPS;
  }
  return true;
}

/** Truncates price-sorted listings to exactly the cheapest `maxU` copies. */
function truncateListings(listings: readonly Listing[], maxU: number): Listing[] {
  const out: Listing[] = [];
  let covered = 0;
  for (const l of listings) {
    const take = Math.min(l.quantity, maxU - covered);
    if (take <= 0) break;
    out.push(take < l.quantity ? { ...l, quantity: take } : l);
    covered += take;
    if (covered === maxU) break;
  }
  return out;
}

/**
 * Exact standalone-split listing/group/cap pruning, seller dissolution, and threshold demotion.
 * STRICTLY guarded by `maxPackages === null` because dissolving a seller may open extra witness packages.
 */
function pruneStandaloneSplit(groups: Group[], need: readonly number[]): Group[] {
  const R = need.length;
  let current = groups;

  for (let pass = 0; pass < 3; pass++) {
    const bySeller = Map.groupBy(current, (g) => g.seller.sellerId);
    const byReq: Group[][] = Array.from({ length: R }, () => []);
    for (const g of current) byReq[g.k]!.push(g);

    // topVals[k][u - 1], topSids[k][u - 1]: top `m + 1` smallest `ub_t(u)` where `m = need[k] - u + 1`.
    const topVals: number[][][] = Array.from({ length: R }, () => []);
    const topSids: SellerId[][][] = Array.from({ length: R }, () => []);
    for (let k = 0; k < R; k++) {
      const q = need[k]!;
      const bucket = byReq[k]!;
      const kVals = topVals[k]!;
      const kSids = topSids[k]!;
      for (let u = 1; u <= q; u++) {
        const cap = q - u + 2; // m + 1
        const vals: number[] = [];
        const sids: SellerId[] = [];
        for (const g of bucket) {
          const pref = g.prefix;
          if (pref.length < u) continue;
          const cost = pref[u - 1]!;
          insertTopPair(vals, sids, cost + shippingFor(g.seller.shipping, cost), g.seller.sellerId, cap);
        }
        kVals.push(vals);
        kSids.push(sids);
      }
    }

    /** Exact witness upper bound `W_k^{(s)}(u)` across competitors `t !== s` (single-seller or u-way split). */
    const witness = (k: number, u: number, sid: SellerId): number => {
      const q = need[k]!;
      const m = q - u + 1;
      const vals = topVals[k]![u - 1]!;
      const sids = topSids[k]![u - 1]!;
      let direct = Infinity;
      if (vals.length >= m) {
        let inTop = false;
        for (let i = 0; i < m; i++) {
          if (sids[i] === sid) {
            inTop = true;
            break;
          }
        }
        direct = inTop ? (vals.length > m ? vals[m]! : Infinity) : vals[m - 1]!;
      }
      if (u === 1) return direct;

      // Also bound by splitting `u` copies across `u` distinct 1-copy witnesses from top `q` of `u = 1`.
      const v1 = topVals[k]![0]!;
      const s1 = topSids[k]![0]!;
      if (v1.length < q) return direct;
      let idx = -1;
      for (let i = 0; i < q; i++) {
        if (s1[i] === sid) {
          idx = i;
          break;
        }
      }
      let split = Infinity;
      if (idx < 0) {
        split = 0;
        for (let i = q - u; i < q; i++) split += v1[i]!;
      } else if (v1.length > q) {
        split = 0;
        const start = idx < q - u ? q - u + 1 : q - u;
        for (let i = start; i <= q; i++) {
          if (i !== idx) split += v1[i]!;
        }
      }
      return direct < split ? direct : split;
    };

    let changed = false;
    let droppedAnyGroup = false;
    const next: Group[] = [];

    for (const [sid, sGroups] of bySeller) {
      const rule = sGroups[0]!.seller.shipping;
      const d = discount(rule);
      const surviving: Array<{ readonly g: Group; readonly effCap: number }> = [];

      for (const g of sGroups) {
        const k = g.k;
        const pref = g.prefix;
        const w1 = witness(k, 1, sid);

        // Drop group if even its cheapest copy cannot beat standalone witness after full discount.
        if (pref[0]! - d > w1 + EPS) {
          changed = true;
          droppedAnyGroup = true;
          continue;
        }

        // Drop individual listings whose price - discount exceeds W_k^(s)(1).
        if (Number.isFinite(w1)) {
          let keepLen = g.listings.length;
          while (keepLen > 0 && g.listings[keepLen - 1]!.price - d > w1 + EPS) keepLen--;
          if (keepLen < g.listings.length) {
            trimTail(g, keepLen);
            changed = true;
          }
        }

        // Cap truncation: find smallest u >= 2 where C_s(k, u) - d > W_k^(s)(u).
        const cap = pref.length;
        let maxU = cap;
        for (let u = 2; u <= cap; u++) {
          if (pref[u - 1]! - d > witness(k, u, sid) + EPS) {
            maxU = u - 1;
            break;
          }
        }
        if (maxU < cap) {
          let totalQty = 0;
          for (const l of g.listings) totalQty += l.quantity;
          if (totalQty > maxU && hasNoOverpayBeyond(g.listings, rule, maxU)) {
            g.listings = truncateListings(g.listings, maxU);
            pref.length = maxU;
            changed = true;
          }
        }

        surviving.push({ g, effCap: maxU });
      }

      if (surviving.length === 0) continue;

      let totalGain = 0;
      let totalWMax = 0;
      for (const { g, effCap } of surviving) {
        const k = g.k;
        const pref = g.prefix;
        let gainK = 0;
        let wMaxK = 0;
        for (let u = 1; u <= effCap; u++) {
          const w = witness(k, u, sid);
          const gVal = w - pref[u - 1]!;
          if (gVal > gainK) gainK = gVal;
          if (w > wMaxK) wMaxK = w;
        }
        totalGain += gainK;
        totalWMax += wMaxK;
      }

      const survivingGroups = surviving.map((s) => s.g);
      if (rule._tag === 'Flat') {
        if (totalGain < rule.price - EPS) {
          changed = true;
          droppedAnyGroup = true;
          continue;
        }
      } else {
        if (totalGain < rule.over - EPS) {
          changed = true;
          droppedAnyGroup = true;
          continue;
        }
        if (totalWMax < rule.threshold + rule.over - EPS) {
          if (totalGain < rule.under - EPS) {
            changed = true;
            droppedAnyGroup = true;
            continue;
          }
          demoteSellerToFlat(survivingGroups, need);
          changed = true;
        }
      }

      next.push(...survivingGroups);
    }

    current = next;
    if (!changed) break;
    demoteUnreachable(current, need);
    if (droppedAnyGroup) current = pruneSingleReqSellers(current, need);
  }

  return current;
}

interface GlobalItemFloors {
  readonly cMin: Float64Array;
  readonly maxBaseR: Float64Array;
  readonly cMinAll: number;
}

/**
 * Tighten the market dual by charging more for cards in short supply.
 * For any prices the bound is demand credit plus the sum of negative
 * seller reduced costs. Relax copies to fractions and allow paying the
 * difference to reach free shipping: neither can increase the minimum.
 */
function refinePrices(shops: Group[][], need: readonly number[], initial: number[], ceiling: number[]) {
  type Unit = { k: number; price: number; ratio: number };
  const active = shops.map((shop) => {
    const units: Unit[] = [];
    for (const g of shop) {
      let prev = 0;
      for (const cost of g.prefix) {
        units.push({ k: g.k, price: cost - prev, ratio: 0 });
        prev = cost;
      }
    }
    return { units, rule: shop[0]!.seller.shipping };
  });
  const extra: Unit[] = [];
  const gradient = new Float64Array(need.length);
  const direction = new Float64Array(need.length);
  const p = initial.slice();
  const prices = initial.slice();
  let lower = -Infinity;
  for (let iter = 0; iter < 80; iter++) {
    let value = 0;
    gradient.set(need);
    for (let k = 0; k < need.length; k++) value += p[k]! * need[k]!;
    for (const { units, rule } of active) {
      let cost = 0;
      let sub = 0;
      extra.length = 0;
      for (const unit of units) {
        const diff = unit.price - p[unit.k]!;
        if (diff <= 0) {
          sub += unit.price;
          cost += diff;
        } else if (rule._tag === 'Threshold') {
          unit.ratio = diff / unit.price;
          extra.push(unit);
        }
      }
      let delta = cost + packagePrice(rule);
      if (rule._tag === 'Threshold' && cost + rule.over < 0) {
        let free = cost + rule.over;
        let left = rule.threshold - sub;
        if (left > EPS) {
          extra.sort((a, b) => a.ratio - b.ratio);
          for (const item of extra) {
            free += Math.min(left, item.price) * item.ratio;
            left -= item.price;
            if (left <= EPS || free >= Math.min(0, delta)) break;
          }
          free += Math.max(0, left);
        }
        if (free < Math.min(0, delta)) {
          delta = free;
          let remaining = rule.threshold - sub;
          for (const item of extra) {
            if (remaining <= 0) break;
            gradient[item.k] = gradient[item.k]! - Math.min(1, remaining / item.price);
            remaining -= item.price;
          }
        }
      }
      if (delta >= 0) continue;
      value += delta;
      for (const u of units) if (u.price <= p[u.k]!) gradient[u.k] = gradient[u.k]! - 1;
    }
    if (value > lower) {
      lower = value;
      for (let k = 0; k < p.length; k++) prices[k] = p[k]!;
    }
    let scale = 0;
    for (let k = 0; k < p.length; k++) {
      direction[k] = 0.5 * direction[k]! + gradient[k]!;
      scale = Math.max(scale, Math.abs(direction[k]!));
    }
    if (!scale) break;
    const step = 0.018 / ((1 + iter * 0.18) * scale);
    for (let k = 0; k < p.length; k++) p[k] = Math.max(0, Math.min(ceiling[k]!, p[k]! + direction[k]! * step));
  }
  return { lower, prices };
}

/**
 * Screen a deep market before running pairwise dominance. Build a feasible
 * basket by opening shops that save most against the current copy prices.
 * Prices for uncovered units are only estimates: an incomplete basket never
 * supplies a bound. The shortlist is used for the upper bound, NOT as a
 * restriction on the shops the optimizer may choose.
 */
function screenMarket(groups: Group[], need: readonly number[], maxPackages: number | null): {
  groups: Group[];
  seed?: PreparedModel['seed'];
} {
  if (groups.length < 1000 || need.some((q) => q > 32)) return { groups };
  const shops = [...Map.groupBy(groups, (g) => g.seller.sellerId).values()];
  if (shops.some((shop) => !isSellerExactCents(shop[0]!.seller, shop))) return { groups };
  const floors: number[][] = need.map(() => []);
  for (const g of groups) {
    let prev = 0;
    for (const cost of g.prefix) {
      insertTopVal(floors[g.k]!, cost - prev, need[g.k]!);
      prev = cost;
    }
  }
  if (floors.some((row, k) => row.length < need[k]!)) return { groups };
  const current = floors.map((row) => row.map((p) => p + 0.15).reverse());
  const offers: { shop: number; price: number }[][] = need.map(() => []);
  const selected = new Set<number>();
  const winning = new Float64Array(need.length);
  let winningShops: SellerId[] = [];
  let ub = Infinity;
  for (let round = 0; round < Math.min(6, maxPackages ?? Infinity); round++) {
    let pick = -1;
    let bestGain = -Infinity;
    for (let s = 0; s < shops.length; s++) {
      if (selected.has(s)) continue;
      const shop = shops[s]!;
      let gain = 0;
      let subtotal = 0;
      for (const g of shop) {
        const prices = current[g.k]!;
        let prev = 0;
        for (let j = 0; j < g.prefix.length; j++) {
          const price = g.prefix[j]! - prev;
          if (price >= prices[j]!) break;
          gain += prices[j]! - price;
          subtotal += price;
          prev = g.prefix[j]!;
        }
      }
      if (gain <= 0) continue;
      gain -= shippingFor(shop[0]!.seller.shipping, subtotal);
      if (gain > bestGain) {
        bestGain = gain;
        pick = s;
      }
    }
    if (pick < 0) break;
    selected.add(pick);
    for (const g of shops[pick]!) {
      let prev = 0;
      const row = offers[g.k]!;
      for (const cost of g.prefix) {
        row.push({ shop: pick, price: cost - prev });
        prev = cost;
      }
      row.sort((a, b) => a.price - b.price);
      if (row.length > need[g.k]!) row.length = need[g.k]!;
    }
    const totals = new Map<number, number>();
    let full = true;
    for (let k = 0; k < need.length; k++) {
      const row = offers[k]!;
      if (row.length < need[k]!) full = false;
      for (let i = 0; i < row.length; i++) {
        const { shop, price } = row[i]!;
        totals.set(shop, (totals.get(shop) ?? 0) + price);
        current[k]![need[k]! - 1 - i] = Math.min(price, floors[k]![i]! + 0.15);
      }
    }
    if (!full) continue;
    let total = 0;
    for (const [s, sub] of totals) total += sub + shippingFor(shops[s]![0]!.seller.shipping, sub);
    if (total < ub) {
      ub = total;
      winningShops = [...totals.keys()].map((s) => shops[s]![0]!.seller.sellerId);
      for (let k = 0; k < need.length; k++) winning[k] = offers[k]!.at(-1)!.price;
    }
  }
  if (!Number.isFinite(ub)) return { groups };

  // Any dual prices work. Interpolate between market and basket marginals.
  // For P >= T, P >= a*T + (1-a)*P. Each slope therefore gives a lower
  // bound using only cheapest copies, even if the buyer overpays to reach T.
  let floor = 0;
  let units = 0;
  for (const row of floors) for (const p of row) {
    floor += p;
    units++;
  }
  const premium = Math.min(0.05, (ub - floor) / units * 2 / 3);
  const pi = floors.map((row, k) => (row.at(-1)! + premium + winning[k]!) / 2);
  const shopBound = (shop: Group[], prices: readonly number[]) => {
    const rule = shop[0]!.seller.shipping;
    let base = 0;
    let cheapest = Infinity;
    let tenth = 0;
    let quarter = 0;
    let half = 0;
    let full = 0;
    for (const g of shop) {
      const dual = prices[g.k]!;
      cheapest = Math.min(cheapest, g.prefix[0]! - dual);
      let prev = 0;
      for (const cost of g.prefix) {
        const p = cost - prev;
        prev = cost;
        base += Math.min(0, p - dual);
        tenth += Math.min(0, 0.9 * p - dual);
        quarter += Math.min(0, 0.75 * p - dual);
        half += Math.min(0, 0.5 * p - dual);
        full -= dual;
      }
    }
    base += Math.max(0, cheapest); // Opening a shop requires at least one copy.
    let delta = packagePrice(rule) + base;
    if (rule._tag === 'Threshold') {
      const t = rule.threshold;
      delta = Math.min(delta, rule.over + Math.max(base, tenth + 0.1 * t, quarter + 0.25 * t, half + 0.5 * t, full + t));
    }
    return delta;
  };

  // A shop that cannot have negative reduced cost at the price ceiling
  // cannot contribute to the dual anywhere in the refinement box.
  const ceiling = pi.map((p) => p + 0.04);
  const active: Group[][] = [];
  let work = 0;
  for (const shop of shops) {
    if (shopBound(shop, ceiling) >= 0) continue;
    active.push(shop);
    work += shop.length;
  }
  let prices = pi;
  let lower = 0;
  if (work <= 10_000) {
    ({ prices, lower } = refinePrices(active, need, pi, ceiling));
  } else {
    for (let k = 0; k < need.length; k++) lower += pi[k]! * need[k]!;
    for (const shop of active) lower += Math.min(0, shopBound(shop, pi));
  }
  // An otherwise optional shop costs at least its positive reduced cost.
  const kept: Group[] = [];
  for (const shop of shops) {
    if (lower + Math.max(0, shopBound(shop, prices)) <= ub + EPS) kept.push(...shop);
  }
  return { groups: kept.length === groups.length ? groups : kept, seed: { sellers: winningShops, prices, cost: ub } };
}

/** Global item-only cost floor `cMin[k]` and `need[k]`-th cheapest price `maxBaseR[k]` across all surviving groups. */
function computeGlobalItemFloors(groups: readonly Group[], need: readonly number[]): GlobalItemFloors {
  const R = need.length;
  const cMin = new Float64Array(R);
  const maxBaseR = new Float64Array(R);
  const byReq: Listing[][] = Array.from({ length: R }, () => []);
  for (const g of groups) {
    const bucket = byReq[g.k]!;
    for (const l of g.listings) bucket.push(l);
  }
  let cMinAll = 0;
  for (let k = 0; k < R; k++) {
    const bucket = byReq[k]!;
    bucket.sort((a, b) => a.price - b.price);
    let left = need[k]!;
    let cost = 0;
    let lastPrice = 0;
    for (const l of bucket) {
      const take = Math.min(left, l.quantity);
      cost += take * l.price;
      lastPrice = l.price;
      left -= take;
      if (left === 0) break;
    }
    if (left > 0) return { cMin, maxBaseR, cMinAll: Infinity };
    cMin[k] = cost;
    maxBaseR[k] = lastPrice;
    cMinAll += cost;
  }
  return { cMin, maxBaseR, cMinAll };
}

/**
 * Tight 0-shortfall feasible upper bound obeying `maxPackages`, from multi-start greedy
 * (natural order, rarest-first, top-5 coverage sellers) and `startPlan` (if 0-shortfall).
 */
function computeGreedyUb(
  groups: readonly Group[],
  need: readonly number[],
  maxPackages: number | null,
  startPlan: Plan | null,
): number {
  let bestUb = startPlan && startPlan.shortfall.length === 0 ? startPlan.total : Infinity;
  const R = need.length;
  const byReq: Array<Array<{ readonly g: Group; readonly gi: number }>> = Array.from({ length: R }, () => []);
  const sellerGroups = new Map<SellerId, Array<{ readonly g: Group; readonly gi: number }>>();

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]!;
    const entry = { g, gi };
    byReq[g.k]!.push(entry);
    let list = sellerGroups.get(g.seller.sellerId);
    if (!list) sellerGroups.set(g.seller.sellerId, (list = []));
    list.push(entry);
  }

  const naturalOrder = Array.from({ length: R }, (_, k) => k);
  const rarestOrder = [...naturalOrder].sort((a, b) => byReq[a]!.length - byReq[b]!.length || need[b]! - need[a]!);

  const runGreedy = (reqOrder: readonly number[], seedSeller?: SellerId): number => {
    const used = new Int32Array(groups.length);
    const filled = new Int32Array(R);
    const orders = new Map<SellerId, { rule: ShippingRule; subtotal: number }>();

    if (seedSeller !== undefined) {
      const sList = sellerGroups.get(seedSeller);
      if (sList && sList.length > 0) {
        let subtotal = 0;
        for (const { g, gi } of sList) {
          const want = need[g.k]!;
          let takeTotal = 0;
          for (const l of g.listings) {
            const take = Math.min(l.quantity, want - takeTotal);
            takeTotal += take;
            subtotal += take * l.price;
            if (takeTotal === want) break;
          }
          if (takeTotal > 0) {
            used[gi] = takeTotal;
            filled[g.k] = takeTotal;
          }
        }
        if (subtotal > 0 || sList.some(({ gi }) => used[gi]! > 0)) {
          orders.set(seedSeller, { rule: sList[0]!.g.seller.shipping, subtotal });
        }
      }
    }

    for (const k of reqOrder) {
      let left = need[k]! - filled[k]!;
      const bucket = byReq[k]!;
      while (left > 0) {
        const atPkgCap = maxPackages !== null && orders.size >= maxPackages;
        let bestGi = -1;
        let bestGroup: Group | null = null;
        let bestUnits = 0;
        let bestCost = 0;
        let bestPerUnit = Infinity;

        for (let b = 0; b < bucket.length; b++) {
          const { g, gi } = bucket[b]!;
          const sid = g.seller.sellerId;
          const existing = orders.get(sid);
          if (atPkgCap && existing === undefined) continue;

          let skip = used[gi]!;
          let units = 0;
          let cost = 0;
          for (const l of g.listings) {
            const free = l.quantity - skip;
            if (free <= 0) {
              skip -= l.quantity;
              continue;
            }
            skip = 0;
            const take = free < left - units ? free : left - units;
            units += take;
            cost += take * l.price;
            if (units === left) break;
          }
          if (units === 0) continue;

          const rule = g.seller.shipping;
          const before = existing?.subtotal;
          const marginal =
            cost + shippingFor(rule, (before ?? 0) + cost) - (before === undefined ? 0 : shippingFor(rule, before));
          const perUnit = marginal / units;
          if (perUnit < bestPerUnit) {
            bestPerUnit = perUnit;
            bestGi = gi;
            bestGroup = g;
            bestUnits = units;
            bestCost = cost;
          }
        }

        if (!bestGroup) return Infinity;
        used[bestGi] = used[bestGi]! + bestUnits;
        const sid = bestGroup.seller.sellerId;
        const order = orders.get(sid);
        if (order) order.subtotal += bestCost;
        else orders.set(sid, { rule: bestGroup.seller.shipping, subtotal: bestCost });
        left -= bestUnits;
      }
    }

    if (maxPackages !== null && orders.size > maxPackages) return Infinity;
    let total = 0;
    for (const { rule, subtotal } of orders.values()) total += subtotal + shippingFor(rule, subtotal);
    return total;
  };

  bestUb = Math.min(bestUb, runGreedy(naturalOrder));
  bestUb = Math.min(bestUb, runGreedy(rarestOrder));

  // Top-5 coverage sellers (most distinct requirements covered, tie-break by coverable units then packagePrice).
  const coverageRank: Array<{ sid: SellerId; reqs: number; units: number; pkgPrice: number }> = [];
  for (const [sid, list] of sellerGroups) {
    let units = 0;
    for (const { g } of list) {
      let stock = 0;
      for (const l of g.listings) stock += l.quantity;
      units += Math.min(stock, need[g.k]!);
    }
    coverageRank.push({ sid, reqs: list.length, units, pkgPrice: packagePrice(list[0]!.g.seller.shipping) });
  }
  coverageRank.sort((a, b) => b.reqs - a.reqs || b.units - a.units || a.pkgPrice - b.pkgPrice);
  const topSeeds = Math.min(5, coverageRank.length);
  for (let i = 0; i < topSeeds; i++) {
    bestUb = Math.min(bestUb, runGreedy(rarestOrder, coverageRank[i]!.sid));
  }

  return bestUb;
}

/**
 * Exact global UB pruning (valid even when `maxPackages !== null` whenever a 0-shortfall `ub` exists):
 * - Drops sellers with `min(lbUnder, lbOver) > ub + EPS`.
 * - Demotes threshold sellers with `lbOver > ub + EPS` to `Flat(under)` and re-prunes overpay listings.
 * - Drops listings with `cMinAll + max(0, l.price - maxBaseR[k]) + minShip(s) > ub + EPS`.
 */
function pruneByGlobalUb(
  groups: Group[],
  need: readonly number[],
  ub: number,
  floors: GlobalItemFloors,
): { groups: Group[]; changed: boolean } {
  if (!Number.isFinite(ub) || !Number.isFinite(floors.cMinAll)) return { groups, changed: false };
  const { cMin, maxBaseR, cMinAll } = floors;
  const bySeller = Map.groupBy(groups, (g) => g.seller.sellerId);
  const kept: Group[] = [];
  let changed = false;

  for (const list of bySeller.values()) {
    let rule = list[0]!.seller.shipping;
    const under = packagePrice(rule);
    let deltaItem = Infinity;
    let coveredCMin = 0;
    for (const g of list) {
      const d = Math.max(0, g.listings[0]!.price - maxBaseR[g.k]!);
      if (d < deltaItem) deltaItem = d;
      coveredCMin += cMin[g.k]!;
    }
    const lbUnder = cMinAll + deltaItem + under;

    if (rule._tag === 'Flat') {
      if (lbUnder > ub + EPS) {
        changed = true;
        continue;
      }
    } else {
      const outsideCMin = Math.max(0, cMinAll - coveredCMin);
      const lbOver = Math.max(cMinAll + deltaItem + rule.over, rule.threshold + rule.over + outsideCMin);
      if (Math.min(lbUnder, lbOver) > ub + EPS) {
        changed = true;
        continue;
      }
      if (lbOver > ub + EPS) {
        const flat = demoteSellerToFlat(list, need);
        rule = flat.shipping;
        changed = true;
      }
    }

    const minShip = rule._tag === 'Flat' ? rule.price : rule.over;
    const surviving: Group[] = [];
    let droppedInSeller = false;
    for (const g of list) {
      const base = maxBaseR[g.k]!;
      let keepLen = g.listings.length;
      while (keepLen > 0 && cMinAll + Math.max(0, g.listings[keepLen - 1]!.price - base) + minShip > ub + EPS) {
        keepLen--;
      }
      if (keepLen === 0) {
        changed = true;
        droppedInSeller = true;
        continue;
      }
      if (keepLen < g.listings.length) {
        trimTail(g, keepLen);
        changed = true;
        droppedInSeller = true;
      }
      surviving.push(g);
    }

    if (surviving.length === 0) continue;
    if (droppedInSeller && rule._tag === 'Threshold') {
      let reachable = 0;
      for (const g of surviving) reachable += dearestUnits(g.listings, need[g.k]!);
      if (cents(reachable) < cents(rule.threshold)) {
        demoteSellerToFlat(surviving, need);
        changed = true;
      }
    }
    kept.push(...surviving);
  }

  return { groups: kept, changed };
}

/**
 * Exact two-regime upper bound on the number of packages in an optimal 0-shortfall plan:
 * For `P` packages split into `k` over-threshold and `P - k` under-threshold sellers,
 * cost is bounded below by both `cMinAll + sumOver[k] + sumUnder[P - k]` and
 * `sumOverPkg[k] + sumUnderPkg[P - k]`.
 */
function packageBound(
  groups: readonly Group[],
  need: readonly number[],
  maxPackages: number | null,
  ub: number,
  cMinAll: number,
): number {
  const totalNeed = need.reduce((sum, q) => sum + q, 0);
  const bySeller = Map.groupBy(groups, (g) => g.seller.sellerId);
  const hardMax = Math.min(totalNeed, maxPackages ?? Infinity, bySeller.size);
  if (hardMax <= 1 || !Number.isFinite(ub) || !Number.isFinite(cMinAll)) {
    return Math.max(1, hardMax);
  }

  const underFees: number[] = [];
  const overFees: number[] = [];
  const underPkgs: number[] = [];
  const overPkgs: number[] = [];

  for (const list of bySeller.values()) {
    const rule = list[0]!.seller.shipping;
    let minItem = Infinity;
    for (const g of list) {
      const p = g.listings[0]!.price;
      if (p < minItem) minItem = p;
    }
    const u = packagePrice(rule);
    underFees.push(u);
    underPkgs.push(minItem + u);
    if (rule._tag === 'Threshold') {
      overFees.push(rule.over);
      overPkgs.push(Math.max(rule.threshold, minItem) + rule.over);
    }
  }

  underFees.sort((a, b) => a - b);
  overFees.sort((a, b) => a - b);
  underPkgs.sort((a, b) => a - b);
  overPkgs.sort((a, b) => a - b);

  const prefixSum = (arr: readonly number[], limit: number): Float64Array => {
    const n = Math.min(arr.length, limit);
    const pref = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pref[i + 1] = pref[i]! + arr[i]!;
    return pref;
  };

  const nThresh = overFees.length;
  const sumUnder = prefixSum(underFees, hardMax);
  const sumOver = prefixSum(overFees, hardMax);
  const sumUnderPkg = prefixSum(underPkgs, hardMax);
  const sumOverPkg = prefixSum(overPkgs, hardMax);

  let bestP = 1;
  for (let p = 1; p <= hardMax; p++) {
    let minLB = Infinity;
    const kMax = Math.min(p, nThresh);
    for (let k = 0; k <= kMax; k++) {
      const j = p - k;
      const lb1 = cMinAll + sumOver[k]! + sumUnder[j]!;
      const lb2 = sumOverPkg[k]! + sumUnderPkg[j]!;
      const lb = lb1 > lb2 ? lb1 : lb2;
      if (lb < minLB) minLB = lb;
    }
    if (minLB <= ub + EPS) bestP = p;
    else break;
  }
  return bestP;
}

interface Offer {
  readonly sellerId: SellerId;
  readonly packagePrice: number;
  readonly flat: boolean;
  readonly over: number;
  readonly threshold: number;
  noOverpay: boolean;
  reqMask: number;
  reqMaskHi: number;
  needSum: number;
  /** requirement index -> cost[u-1] of the cheapest u copies, u <= min(need, stock). */
  readonly costs: Map<number, number[]>;
  readonly groups: Group[];
}

/**
 * Exact seller dominance pruning for both Flat and Threshold (T1-T4) sellers.
 * Uses per-seller dominator threshold `D(s) = Math.min(pkgBound, sum_{k in K(s)} need[k])`
 * (valid for all `maxPackages`). Scan the shortest prefix of possible competitors:
 * a dominator must match every first-copy price and cover every requirement.
 */
function dropDominatedSellers(groups: readonly Group[], need: readonly number[], pkgBound: number): Group[] {
  const R = need.length;
  const byReq: { price: number; offer: Offer }[][] = Array.from({ length: R }, () => []);
  const offers = new Map<SellerId, Offer>();

  for (const g of groups) {
    let offer = offers.get(g.seller.sellerId);
    if (!offer) {
      const rule = g.seller.shipping;
      const isFlat = rule._tag === 'Flat';
      offer = {
        sellerId: g.seller.sellerId,
        packagePrice: packagePrice(rule),
        flat: isFlat,
        over: isFlat ? rule.price : rule.over,
        threshold: isFlat ? Infinity : rule.threshold,
        noOverpay: true,
        reqMask: 0,
        reqMaskHi: 0,
        needSum: 0,
        costs: new Map(),
        groups: [],
      };
      offers.set(g.seller.sellerId, offer);
    }
    const costs = g.prefix;
    const cap = costs.length;
    if (cap > 0 && !offer.flat && offer.noOverpay && dearestUnits(g.listings, cap) > costs[cap - 1]! + EPS) {
      offer.noOverpay = false;
    }
    // Above 64 requirements collisions only weaken the filter; costs are checked below.
    if (g.k & 32) offer.reqMaskHi |= 1 << g.k;
    else offer.reqMask |= 1 << g.k;
    offer.needSum += need[g.k]!;
    offer.costs.set(g.k, costs);
    offer.groups.push(g);
    byReq[g.k]!.push({ price: costs[0]!, offer });
  }
  for (const row of byReq) row.sort((a, b) => a.price - b.price);

  const dominates = (t: Offer, s: Offer): boolean => {
    if (t === s || t.costs.size < s.costs.size || t.packagePrice > s.packagePrice + EPS) return false;

    let strictly = t.packagePrice < s.packagePrice - EPS || t.costs.size > s.costs.size;
    let allCostsEqual = true;
    let sumTCap = 0;
    let minTC1 = Infinity;

    for (const [k, sCosts] of s.costs) {
      const tCosts = t.costs.get(k);
      if (!tCosts || tCosts.length < sCosts.length) return false;
      if (tCosts.length > sCosts.length) strictly = true;
      for (let u = 0; u < sCosts.length; u++) {
        const tCost = tCosts[u]!;
        const sCost = sCosts[u]!;
        if (tCost > sCost + EPS) return false;
        if (tCost < sCost - EPS) {
          strictly = true;
          allCostsEqual = false;
        }
      }
      if (!s.flat) {
        sumTCap += tCosts[sCosts.length - 1]!;
        if (tCosts[0]! < minTC1) minTC1 = tCosts[0]!;
      }
    }

    if (!s.flat) {
      const t1 = t.packagePrice <= s.over + EPS;
      const t2 = sumTCap + t.packagePrice <= s.threshold + s.over + EPS;
      const t3 =
        !t.flat &&
        t.over <= s.over + EPS &&
        (t.threshold <= minTC1 + EPS || t.threshold + t.packagePrice <= s.threshold + s.over + EPS);
      const t4 =
        !t.flat &&
        t.over <= s.over + EPS &&
        t.threshold <= s.threshold + EPS &&
        s.noOverpay &&
        allCostsEqual;
      if (!(t1 || t2 || t3 || t4)) return false;
    }

    return strictly || t.sellerId < s.sellerId;
  };

  const kept: Group[] = [];
  for (const s of offers.values()) {
    const limit = Math.max(1, Math.min(pkgBound, s.needSum));
    let dominators = 0;
    let scan = byReq[s.groups[0]!.k]!;
    let end = Infinity;
    for (const [k, costs] of s.costs) {
      const list = byReq[k]!;
      const max = costs[0]! + EPS;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]!.price <= max) lo = mid + 1;
        else hi = mid;
      }
      if (lo < end) {
        scan = list;
        end = lo;
        if (end <= limit) break; // Includes s itself.
      }
    }
    if (end > limit) {
      for (let i = 0; i < end; i++) {
        const t = scan[i]!.offer;
        if ((t.reqMask & s.reqMask) !== s.reqMask || (t.reqMaskHi & s.reqMaskHi) !== s.reqMaskHi) continue;
        if (dominates(t, s) && ++dominators >= limit) break;
      }
    }
    if (dominators < limit) kept.push(...s.groups);
  }
  return kept;
}

/**
 * Provably exact preprocessing & dominance reduction suite:
 * 1. Demote threshold sellers whose kept stock cannot reach threshold.
 * 2. All-seller single-requirement pruning with exact `(q - u + 1)` rank.
 * 3. Standalone-split listing/group/cap pruning, seller dissolution, and threshold demotion (`maxPackages === null`).
 * 4. Multi-start greedy UB + global UB seller/listing pruning & demotion (valid for all `maxPackages`).
 * 5. Two-regime package bound + Flat & Threshold (T1-T4) seller dominance with per-seller bound `min(pkgBound, Q(s))`.
 */
function reduceGroups(groups: Group[], need: readonly number[], maxPackages: number | null, startPlan: Plan | null, seed?: PreparedModel['seed']): Group[] {
  demoteUnreachable(groups, need);
  let current = pruneSingleReqSellers(groups, need);

  if (maxPackages === null) {
    current = pruneStandaloneSplit(current, need);
  }

  const ub = seed ? Math.min(seed.cost, startPlan?.shortfall.length === 0 ? startPlan.total : Infinity)
    : computeGreedyUb(current, need, maxPackages, startPlan);
  let floors = computeGlobalItemFloors(current, need);
  const ubPruned = pruneByGlobalUb(current, need, ub, floors);
  if (ubPruned.changed) {
    demoteUnreachable(ubPruned.groups, need);
    current = pruneSingleReqSellers(ubPruned.groups, need);
    floors = computeGlobalItemFloors(current, need);
  }

  const pkgBound = packageBound(current, need, maxPackages, ub, floors.cMinAll);
  return dropDominatedSellers(current, need, pkgBound);
}

/** Validates `start` against the filtered supply and recomputes its exact cost; null if infeasible. */
function validateStartPlan(
  start: Plan,
  requirements: readonly Requirement[],
  groups: ReadonlyMap<number, RawGroup>,
  maxPackages: number | null,
): Plan | null {
  if (maxPackages !== null && start.orders.length > maxPackages) return null;
  const R = requirements.length;
  const reqIdxById = new Map(requirements.map((r, k) => [r.id, k]));
  const listingByKey = new Map<number, { readonly listing: Listing; readonly seller: Seller }>();
  for (const g of groups.values()) {
    for (const l of g.listings) listingByKey.set(l.listingId * R + g.k, { listing: l, seller: g.seller });
  }

  const covered = new Int32Array(R);
  const usedListing = new Map<number, number>();
  const itemsBySeller = new Map<SellerId, { seller: Seller; items: PlanItem[] }>();

  for (const order of start.orders) {
    for (const item of order.items) {
      if (item.quantity <= 0 || !Number.isInteger(item.quantity)) return null;
      const k = reqIdxById.get(item.requirementId);
      if (k === undefined) return null;
      const key = item.listing.listingId * R + k;
      const found = listingByKey.get(key);
      if (!found) return null;
      const used = (usedListing.get(key) ?? 0) + item.quantity;
      if (used > found.listing.quantity) return null;
      usedListing.set(key, used);
      covered[k] = covered[k]! + item.quantity;
      const sid = found.seller.sellerId;
      let entry = itemsBySeller.get(sid);
      if (!entry) itemsBySeller.set(sid, (entry = { seller: found.seller, items: [] }));
      entry.items.push({ requirementId: item.requirementId, listing: found.listing, quantity: item.quantity });
    }
  }

  if (maxPackages !== null && itemsBySeller.size > maxPackages) return null;

  const shortfall: Shortfall[] = [];
  for (let k = 0; k < requirements.length; k++) {
    const r = requirements[k]!;
    if (covered[k]! > r.quantity) return null;
    if (covered[k]! < r.quantity) shortfall.push({ requirementId: r.id, missing: r.quantity - covered[k]! });
  }

  const orders: PlanOrder[] = [];
  for (const { seller, items } of itemsBySeller.values()) {
    const subtotal = money(items.reduce((sum, it) => sum + it.listing.price * it.quantity, 0));
    orders.push({ seller, items, subtotal, shipping: shippingFor(seller.shipping, subtotal) });
  }
  return assemblePlan(orders, shortfall, 'feasible');
}

/** Builds a self-consistent `Plan` from seller orders and shortfalls. */
export function assemblePlan(orders: readonly PlanOrder[], shortfall: readonly Shortfall[], status: Plan['status']): Plan {
  const sortedOrders = [...orders].sort((a, b) => b.subtotal - a.subtotal);
  const itemTotal = money(sortedOrders.reduce((s, o) => s + o.subtotal, 0));
  const shippingTotal = money(sortedOrders.reduce((s, o) => s + o.shipping, 0));
  return { status, orders: sortedOrders, itemTotal, shippingTotal, total: money(itemTotal + shippingTotal), shortfall };
}

/** Null when nothing is needed. Throws when two requirements share a product. */
export function prepareModel(input: SolveInput): PreparedModel | null {
  const { options } = input;
  const allRequirements = input.requirements.filter((r) => r.quantity > 0);
  if (allRequirements.length === 0) return null;

  const reqOfProduct = new Map<ProductId, number>();
  for (let k = 0; k < allRequirements.length; k++) {
    for (const productId of allRequirements[k]!.candidates) {
      if (reqOfProduct.has(productId)) throw new Error(`Product ${productId} belongs to more than one requirement`);
      reqOfProduct.set(productId, k);
    }
  }

  const R_all = allRequirements.length;
  const sellersById = new Map<SellerId, Seller>();
  for (const s of input.sellers) sellersById.set(s.sellerId, normalizeSeller(s));
  const directSeller = normalizeSeller(DIRECT_SELLER);
  const excluded = new Set(options.excludedSellers.map((s) => s.key));
  const conditions = new Set(options.conditions);
  const rawGroups = new Map<number, RawGroup>();

  for (const listing of input.listings) {
    const k = reqOfProduct.get(listing.productId);
    if (k === undefined || listing.quantity <= 0 || !conditions.has(listing.condition) || (listing.direct && !options.includeDirect)) continue;
    // TCGplayer authenticates and ships Direct items itself, so the listing seller's rating and exclusion do not apply.
    const seller = listing.direct ? directSeller : sellersById.get(listing.sellerId);
    if (
      seller === undefined ||
      excluded.has(seller.sellerKey) ||
      (!listing.direct && options.minSellerRating > 0 && (seller.rating ?? -1) < options.minSellerRating)
    ) {
      continue;
    }
    const key = seller.sellerId * R_all + k;
    let group = rawGroups.get(key);
    if (!group) rawGroups.set(key, (group = { k, seller, listings: [] }));
    group.listings.push(listing);
  }

  for (const g of rawGroups.values()) {
    g.listings.sort((a, b) => a.price - b.price || a.listingId - b.listingId);
    if (g.seller.sellerId === DIRECT_SELLER.sellerId) g.listings = capDirectStock(g.listings);
  }

  const startPlan = input.start ? validateStartPlan(input.start, allRequirements, rawGroups, options.maxPackages) : null;

  // When maxPackages is null, requirements are supply-independent, so any supply deficit is fixed upfront.
  const allowShortfall = options.maxPackages !== null;
  const fixedShortfall: Shortfall[] = [];
  const requirements: Requirement[] = [];
  const need: number[] = [];
  const reqRemap = new Int32Array(R_all).fill(-1);

  if (!allowShortfall) {
    const avail = new Int32Array(R_all);
    for (const g of rawGroups.values()) {
      let stock = 0;
      for (const l of g.listings) stock += l.quantity;
      avail[g.k] = avail[g.k]! + Math.min(stock, allRequirements[g.k]!.quantity);
    }
    for (let k = 0; k < R_all; k++) {
      const r = allRequirements[k]!;
      const solvable = Math.min(r.quantity, avail[k]!);
      if (solvable < r.quantity) fixedShortfall.push({ requirementId: r.id, missing: r.quantity - solvable });
      if (solvable > 0) {
        reqRemap[k] = requirements.length;
        requirements.push(r);
        need.push(solvable);
      }
    }
  } else {
    for (let k = 0; k < R_all; k++) {
      reqRemap[k] = k;
      requirements.push(allRequirements[k]!);
      need.push(allRequirements[k]!.quantity);
    }
  }

  if (requirements.length === 0 || options.maxPackages === 0) {
    const allShortfall: Shortfall[] =
      options.maxPackages === 0
        ? allRequirements.map((r) => ({ requirementId: r.id, missing: r.quantity }))
        : fixedShortfall;
    return {
      requirements: [],
      need: [],
      fixedShortfall: allShortfall,
      sellers: [],
      allowShortfall: false,
      maxPackages: options.maxPackages,
      penalty: 1000,
      startPlan,
    };
  }

  // Remap group requirement indices to active requirements and prune listings BEFORE dominance reductions.
  const activeGroups: Group[] = [];
  for (const g of rawGroups.values()) {
    if (g.listings.length === 0) continue;
    const nk = reqRemap[g.k]!;
    if (nk < 0) continue;
    const prunedListings = prune(g.listings, g.seller.shipping, need[nk]!);
    activeGroups.push({ k: nk, seller: g.seller, listings: prunedListings, prefix: cheapestPrefix(prunedListings, need[nk]!) });
  }

  let reduced: Group[];
  let seed: PreparedModel['seed'];
  if (options.maxPackages === 1) {
    // Shortfall dominates cost. With one package, only the shops tied
    // for maximum coverage can win, even when no shop covers everything.
    const coverage = new Map<SellerId, number>();
    let most = 0;
    for (const g of activeGroups) {
      const id = g.seller.sellerId;
      const count = (coverage.get(id) ?? 0) + g.prefix.length;
      coverage.set(id, count);
      most = Math.max(most, count);
    }
    reduced = activeGroups.filter((g) => coverage.get(g.seller.sellerId) === most);
  } else {
    const screened = screenMarket(activeGroups, need, options.maxPackages);
    seed = screened.seed;
    reduced = reduceGroups(screened.groups, need, options.maxPackages, startPlan, seed);
  }

  const bySeller = new Map<SellerId, { seller: Seller; groups: PreparedGroup[] }>();
  let maxListingPrice = 0;
  let maxPackageShip = 0;
  for (const group of reduced) {
    const keptListings = group.listings;
    if (keptListings.length === 0) continue;
    let entry = bySeller.get(group.seller.sellerId);
    if (!entry) {
      entry = { seller: group.seller, groups: [] };
      bySeller.set(group.seller.sellerId, entry);
      maxPackageShip = Math.max(maxPackageShip, packagePrice(group.seller.shipping));
    }
    for (const l of keptListings) if (l.price > maxListingPrice) maxListingPrice = l.price;
    entry.groups.push({ reqIdx: group.k, listings: keptListings });
  }

  const sellers: PreparedSeller[] = [...bySeller.values()];
  const totalNeed = need.reduce((s, q) => s + q, 0);
  const maxPkgsForPenalty = Math.min(totalNeed, options.maxPackages ?? totalNeed, Math.max(1, sellers.length));
  // Strictly exceeds any full-plan cost while staying well-conditioned for simplex.
  const penalty = Math.max(1000, Math.ceil(totalNeed * maxListingPrice + maxPkgsForPenalty * maxPackageShip + 1000));

  return {
    seed,
    requirements,
    need,
    fixedShortfall,
    sellers,
    allowShortfall,
    maxPackages: options.maxPackages,
    penalty,
    startPlan,
  };
}

export const EMPTY_PLAN: Plan = { status: 'optimal', orders: [], itemTotal: 0, shippingTotal: 0, total: 0, shortfall: [] };

export interface CartCost {
  readonly itemTotal: number;
  readonly shippingTotal: number;
  readonly total: number;
}

/** What the cart costs under each package's live shipping rule; null when a cart seller has no rule. */
export function evaluateCart(lines: readonly CartLine[], sellers: ReadonlyMap<SellerId, Seller>): CartCost | null {
  const subtotals = new Map<SellerId, number>();
  for (const line of lines) subtotals.set(packageOf(line), (subtotals.get(packageOf(line)) ?? 0) + line.price * line.quantity);
  let itemTotal = 0;
  let shippingTotal = 0;
  for (const [sellerId, subtotal] of subtotals) {
    const seller = sellerId === DIRECT_SELLER.sellerId ? DIRECT_SELLER : sellers.get(sellerId);
    if (!seller) return null;
    itemTotal += subtotal;
    shippingTotal += shippingFor(seller.shipping, money(subtotal));
  }
  return { itemTotal: money(itemTotal), shippingTotal: money(shippingTotal), total: money(itemTotal + shippingTotal) };
}

/** Cart additions for a plan, merging units of one SKU from one seller. */
export function planToCartAdds(plan: Plan): CartAddRequest[] {
  const adds = new Map<string, CartAddRequest>();
  for (const order of plan.orders) {
    for (const { listing, quantity } of order.items) {
      const key = `${listing.sku}:${listing.sellerKey}:${listing.customListingKey ?? ''}`;
      const existing = adds.get(key);
      adds.set(
        key,
        existing
          ? { ...existing, quantity: existing.quantity + quantity }
          : {
              sku: listing.sku,
              sellerId: listing.sellerId,
              sellerKey: listing.sellerKey,
              customListingKey: listing.customListingKey,
              price: listing.price,
              quantity,
              direct: listing.direct,
            },
      );
    }
  }
  return [...adds.values()];
}
