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

interface Group {
  readonly k: number;
  seller: Seller;
  /** Ascending by price. */
  listings: Listing[];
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

/** Cheapest total for `units` copies from price-sorted listings; null when stock runs out. */
function cheapestUnits(listings: readonly Listing[], units: number): number | null {
  let total = 0;
  let left = units;
  for (const l of listings) {
    const take = Math.min(left, l.quantity);
    total += take * l.price;
    left -= take;
    if (left === 0) return total;
  }
  return null;
}

/**
 * Exact reductions that leave the optimum unchanged but shrink the problem from
 * thousands of sellers to far fewer:
 *
 * 1. A seller whose whole relevant stock cannot reach its threshold never gets
 *    the discount, so it is modelled as flat-rate.
 * 2. Among sellers offering a single requirement r (needed q times): for each
 *    unit count u ≤ q, let UB be what u copies cost there (cheapest copies plus
 *    shipping) and LB a lower bound (overpaying to the threshold included). A
 *    seller whose LB exceeds the q-th smallest UB for every u is dominated: the
 *    optimum uses at most q sellers for r, so one of the q cheaper ones is idle
 *    and taking the u copies there instead costs no more and affects nothing
 *    else (the seller sells nothing other than r; the package count is equal).
 * 3. A flat-rate seller s is dominated by seller t when t charges no more
 *    for a package and, for every requirement s offers and every unit count,
 *    t sells those copies for no more. Whatever the optimum buys from s, t
 *    could supply for no more. A solution has at most P packages (P = total
 *    copies needed, or maxPackages), so if s has ≥ P dominators one of them is
 *    idle and can take over s's order. Ties are broken by seller id so the
 *    relation is acyclic and a chain of such swaps always ends at a seller
 *    that is kept.
 */
function reduceGroups(groups: Group[], need: readonly number[], maxPackages: number | null): Group[] {
  const bySeller = Map.groupBy(groups, (g) => g.seller.sellerId);

  for (const list of bySeller.values()) {
    const { shipping } = list[0]!.seller;
    if (shipping._tag === 'Flat') continue;
    const reachable = list.reduce((sum, g) => {
      const q = need[g.k]!;
      return sum + (cheapestUnits(g.listings.toReversed(), q) ?? g.listings.reduce((s, l) => s + l.price * l.quantity, 0));
    }, 0);
    if (cents(reachable) < cents(shipping.threshold)) {
      const flat: Seller = { ...list[0]!.seller, shipping: { _tag: 'Flat', price: shipping.under } };
      for (const g of list) g.seller = flat;
    }
  }

  const kept: Group[] = [];
  const singles = new Map<number, Group[]>();
  for (const list of bySeller.values()) {
    if (list.length > 1) kept.push(...list);
    else {
      const g = list[0]!;
      let bucket = singles.get(g.k);
      if (!bucket) singles.set(g.k, (bucket = []));
      bucket.push(g);
    }
  }

  for (const [k, candidates] of singles) {
    const q = need[k]!;
    const keep = new Set<Group>();
    for (let units = 1; units <= q; units++) {
      const bounds: Array<{ g: Group; ub: number; lb: number }> = [];
      for (const g of candidates) {
        const cost = cheapestUnits(g.listings, units);
        if (cost === null) continue;
        const rule = g.seller.shipping;
        const ub = cost + shippingFor(rule, cost);
        const lb = rule._tag === 'Threshold' ? Math.min(ub, Math.max(cost, rule.threshold) + rule.over) : ub;
        bounds.push({ g, ub, lb });
      }
      const qthBest = bounds.map((b) => b.ub).sort((a, b) => a - b)[q - 1] ?? Infinity;
      for (const b of bounds) if (b.lb <= qthBest + EPS) keep.add(b.g);
    }
    kept.push(...keep);
  }

  return dropDominatedFlatSellers(kept, need, packageBound(kept, need, maxPackages));
}

/**
 * Most packages an optimal plan can contain: every package costs at least the
 * cheapest conceivable package, and the optimum costs no more than a greedy
 * plan, so packages ≤ greedy / cheapest. Also ≤ copies needed and maxPackages.
 */
function packageBound(groups: readonly Group[], need: readonly number[], maxPackages: number | null): number {
  let bound = Math.min(
    need.reduce((sum, q) => sum + q, 0),
    maxPackages ?? Infinity,
  );
  let cheapestPackage = Infinity;
  for (const g of groups) {
    const rule = g.seller.shipping;
    const viaThreshold = rule._tag === 'Threshold' ? rule.threshold + rule.over : Infinity;
    cheapestPackage = Math.min(cheapestPackage, g.listings[0]!.price + packagePrice(rule), viaThreshold);
  }
  const greedy = greedyCost(groups, need);
  if (cheapestPackage > EPS && Number.isFinite(greedy)) {
    bound = Math.min(bound, Math.floor(greedy / cheapestPackage + EPS));
  }
  return Math.max(1, bound);
}

/** Cost of a greedy plan: fill each requirement from the best marginal cost per copy. Infinity if infeasible. */
function greedyCost(groups: readonly Group[], need: readonly number[]): number {
  const byReq = Map.groupBy(groups, (g) => g.k);
  const used = new Map<Group, number>();
  const orders = new Map<SellerId, { rule: ShippingRule; subtotal: number }>();

  for (let k = 0; k < need.length; k++) {
    let left = need[k]!;
    while (left > 0) {
      let best: { g: Group; units: number; cost: number; perUnit: number } | null = null;
      for (const g of byReq.get(k) ?? []) {
        let skip = used.get(g) ?? 0;
        let units = 0;
        let cost = 0;
        for (const l of g.listings) {
          const free = Math.max(0, l.quantity - skip);
          skip = Math.max(0, skip - l.quantity);
          const take = Math.min(free, left - units);
          units += take;
          cost += take * l.price;
          if (units === left) break;
        }
        if (units === 0) continue;
        const before = orders.get(g.seller.sellerId)?.subtotal;
        const rule = g.seller.shipping;
        const marginal = cost + shippingFor(rule, (before ?? 0) + cost) - (before === undefined ? 0 : shippingFor(rule, before));
        if (!best || marginal / units < best.perUnit) best = { g, units, cost, perUnit: marginal / units };
      }
      if (!best) return Infinity;
      used.set(best.g, (used.get(best.g) ?? 0) + best.units);
      const order = orders.get(best.g.seller.sellerId);
      orders.set(best.g.seller.sellerId, { rule: best.g.seller.shipping, subtotal: (order?.subtotal ?? 0) + best.cost });
      left -= best.units;
    }
  }
  let total = 0;
  for (const { rule, subtotal } of orders.values()) total += subtotal + shippingFor(rule, subtotal);
  return total;
}

interface Offer {
  readonly sellerId: SellerId;
  readonly packagePrice: number;
  readonly flat: boolean;
  /** requirement index → cost[u-1] of the cheapest u copies, u ≤ min(need, stock). */
  readonly costs: Map<number, number[]>;
  readonly groups: Group[];
}

function dropDominatedFlatSellers(groups: readonly Group[], need: readonly number[], packages: number): Group[] {
  const offers = new Map<SellerId, Offer>();
  for (const g of groups) {
    let offer = offers.get(g.seller.sellerId);
    if (!offer) {
      const rule = g.seller.shipping;
      offer = { sellerId: g.seller.sellerId, packagePrice: packagePrice(rule), flat: rule._tag === 'Flat', costs: new Map(), groups: [] };
      offers.set(g.seller.sellerId, offer);
    }
    const costs: number[] = [];
    for (let u = 1; u <= need[g.k]!; u++) {
      const cost = cheapestUnits(g.listings, u);
      if (cost === null) break;
      costs.push(cost);
    }
    offer.costs.set(g.k, costs);
    offer.groups.push(g);
  }

  const byReq = new Map<number, Offer[]>();
  for (const offer of offers.values()) {
    for (const k of offer.costs.keys()) {
      let bucket = byReq.get(k);
      if (!bucket) byReq.set(k, (bucket = []));
      bucket.push(offer);
    }
  }

  const dominates = (t: Offer, s: Offer): boolean => {
    if (t === s || t.packagePrice > s.packagePrice + EPS) return false;
    let strictly = t.packagePrice < s.packagePrice - EPS;
    for (const [k, sCosts] of s.costs) {
      const tCosts = t.costs.get(k);
      if (!tCosts || tCosts.length < sCosts.length) return false;
      for (let u = 0; u < sCosts.length; u++) {
        const tCost = tCosts[u]!;
        const sCost = sCosts[u]!;
        if (tCost > sCost + EPS) return false;
        if (tCost < sCost - EPS) strictly = true;
      }
    }
    return strictly || t.sellerId < s.sellerId;
  };

  const kept: Group[] = [];
  for (const s of offers.values()) {
    let dominators = 0;
    if (s.flat) {
      // Any dominator must stock every requirement s does; scan the rarest one's sellers.
      let scan: Offer[] | null = null;
      for (const k of s.costs.keys()) {
        const list = byReq.get(k)!;
        if (!scan || list.length < scan.length) scan = list;
      }
      if (scan) {
        for (const t of scan) {
          if (dominates(t, s) && ++dominators >= packages) break;
        }
      }
    }
    if (dominators < packages) kept.push(...s.groups);
  }
  return kept;
}

/**
 * Listings the optimum could use within one (seller, requirement) group. Keep
 * the cheapest listings covering the requirement, plus any listing priced
 * below the dearest kept one by less than the seller's shipping discount (it
 * might be worth overpaying slightly to reach free shipping). Anything dearer
 * is dominated: moving that unit onto a kept listing with spare capacity
 * lowers the subtotal by at least the discount, all the shipping it could cost.
 */
function prune({ listings, seller }: Group, quantity: number): Listing[] {
  const kept: Listing[] = [];
  let covered = 0;
  for (const listing of listings) {
    if (covered < quantity) {
      kept.push(listing);
      covered += listing.quantity;
      continue;
    }
    const ceiling = kept[kept.length - 1]!.price + discount(seller.shipping);
    if (listing.price < ceiling - EPS) kept.push(listing);
    else break;
  }
  return kept;
}

/** Validates `start` against the filtered supply and recomputes its exact cost; null if infeasible. */
function validateStartPlan(
  start: Plan,
  requirements: readonly Requirement[],
  groups: ReadonlyMap<string, Group>,
  maxPackages: number | null,
): Plan | null {
  if (maxPackages !== null && start.orders.length > maxPackages) return null;
  const reqIdxById = new Map(requirements.map((r, k) => [r.id, k]));
  const listingByKey = new Map<string, { readonly listing: Listing; readonly seller: Seller }>();
  for (const g of groups.values()) {
    for (const l of g.listings) listingByKey.set(`${l.listingId}:${g.k}`, { listing: l, seller: g.seller });
  }

  const covered = new Int32Array(requirements.length);
  const usedListing = new Map<string, number>();
  const itemsBySeller = new Map<SellerId, { seller: Seller; items: PlanItem[] }>();

  for (const order of start.orders) {
    for (const item of order.items) {
      if (item.quantity <= 0 || !Number.isInteger(item.quantity)) return null;
      const k = reqIdxById.get(item.requirementId);
      if (k === undefined) return null;
      const key = `${item.listing.listingId}:${k}`;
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

  const sellersById = new Map<SellerId, Seller>();
  for (const s of input.sellers) sellersById.set(s.sellerId, normalizeSeller(s));
  const directSeller = normalizeSeller(DIRECT_SELLER);
  const excluded = new Set(options.excludedSellers.map((s) => s.key));
  const conditions = new Set(options.conditions);
  const rawGroups = new Map<string, Group>();

  for (const listing of input.listings) {
    const k = reqOfProduct.get(listing.productId);
    if (k === undefined || listing.quantity <= 0 || !conditions.has(listing.condition)) continue;
    // TCGplayer authenticates and ships Direct items itself, so the listing seller's rating and exclusion do not apply.
    const seller = listing.direct ? directSeller : sellersById.get(listing.sellerId);
    if (
      seller === undefined ||
      excluded.has(seller.sellerKey) ||
      (!listing.direct && options.minSellerRating > 0 && (seller.rating ?? -1) < options.minSellerRating)
    ) {
      continue;
    }
    const key = `${seller.sellerId}:${k}`;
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
  const reqRemap = new Int32Array(allRequirements.length).fill(-1);

  if (!allowShortfall) {
    const avail = new Int32Array(allRequirements.length);
    for (const g of rawGroups.values()) {
      let stock = 0;
      for (const l of g.listings) stock += l.quantity;
      avail[g.k] = avail[g.k]! + Math.min(stock, allRequirements[g.k]!.quantity);
    }
    for (let k = 0; k < allRequirements.length; k++) {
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
    for (let k = 0; k < allRequirements.length; k++) {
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

  // Remap group requirement indices to active requirements.
  const activeGroups: Group[] = [];
  for (const g of rawGroups.values()) {
    if (g.listings.length === 0) continue;
    const nk = reqRemap[g.k]!;
    if (nk < 0) continue;
    activeGroups.push({ k: nk, seller: g.seller, listings: g.listings });
  }

  const reduced = reduceGroups(activeGroups, need, options.maxPackages);

  const bySeller = new Map<SellerId, { seller: Seller; groups: PreparedGroup[] }>();
  let maxListingPrice = 0;
  let maxPackageShip = 0;
  for (const group of reduced) {
    const keptListings = prune(group, need[group.k]!);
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
