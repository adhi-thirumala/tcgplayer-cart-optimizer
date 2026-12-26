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

/** The market as the Rust solver reads it (solver/src/packed.rs), plus the
 * records needed to turn its (listing index, quantity) reports into plans. */
export interface PackedMarket {
  readonly words: Int32Array<ArrayBuffer>;
  readonly requirements: readonly Requirement[];
  readonly sellers: readonly Seller[];
  /** Indexed as in `words`. Direct rows are capped to shared SKU stock. */
  readonly listings: readonly Listing[];
  readonly startPlan: Plan | null;
}

/** Nearest whole cent of an amount in fractional cents, half up whatever the float noise. */
const wholeCents = (exact: number) => Math.floor(exact + 0.5 + 1e-6);
export const cents = (amount: number) => wholeCents(amount * 100);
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

function normalizeSeller(seller: Seller): Seller {
  const { shipping } = seller;
  if (shipping._tag === 'Flat') return seller;
  if (cents(shipping.threshold) <= 0) return { ...seller, shipping: { _tag: 'Flat', price: shipping.over } };
  if (shipping.over >= shipping.under) return { ...seller, shipping: { _tag: 'Flat', price: shipping.under } };
  return seller;
}

function products(requirements: readonly Requirement[]) {
  const index = new Map<ProductId, number>();
  for (let k = 0; k < requirements.length; k++) {
    for (const productId of requirements[k]!.candidates) {
      if (index.has(productId)) throw new Error(`Product ${productId} belongs to more than one requirement`);
      index.set(productId, k);
    }
  }
  return index;
}

/** Resolve compact row indices only when there is a new incumbent. Always
 * recompute live shipping, original demand shortfall and totals in the host. */
export function materializer({ requirements, listings, sellers }: Pick<PackedMarket, 'requirements' | 'listings' | 'sellers'>) {
  const reqOf = products(requirements);
  // Resolve sellers lazily: a plan uses ~4-15 packages even in a 13k-seller market,
  // avoiding a full 13k-entry Map allocation on every solve.
  const byId = new Map<SellerId, Seller>();
  const resolveSellers = (ids: Iterable<SellerId>) => {
    let missing: Set<SellerId> | null = null;
    for (const id of ids) {
      if (byId.has(id)) continue;
      if (id === DIRECT_SELLER.sellerId) {
        const direct = sellers[sellers.length - 1];
        if (direct && direct.sellerId === id) {
          byId.set(id, direct);
          continue;
        }
      }
      // Fast O(1) probe for 1-based dense IDs before falling back to a single scan.
      const guess = sellers[(id as number) - 1];
      if (guess && guess.sellerId === id) {
        byId.set(id, guess);
        continue;
      }
      if (!missing) missing = new Set();
      missing.add(id);
    }
    if (!missing) return;
    let left = missing.size;
    for (let i = 0; i < sellers.length && left > 0; i++) {
      const seller = sellers[i]!;
      if (missing.has(seller.sellerId)) {
        byId.set(seller.sellerId, seller);
        missing.delete(seller.sellerId);
        left--;
      }
    }
  };
  return (pairs: ArrayLike<number>): Plan => {
    const remaining = requirements.map((r) => r.quantity);
    const grouped = new Map<SellerId, PlanItem[]>();
    for (let i = 0; i < pairs.length; i += 2) {
      const listing = listings[pairs[i]!]!;
      const quantity = pairs[i + 1]!;
      const req = reqOf.get(listing.productId)!;
      remaining[req] = remaining[req]! - quantity;
      const id = packageOf(listing);
      let items = grouped.get(id);
      if (!items) grouped.set(id, (items = []));
      items.push({ listing, quantity, requirementId: requirements[req]!.id });
    }
    resolveSellers(grouped.keys());
    const orders: PlanOrder[] = [];
    const shortfall: Shortfall[] = [];
    for (const [id, items] of grouped) {
      const seller = byId.get(id)!;
      const subtotal = money(items.reduce((sum, it) => sum + it.listing.price * it.quantity, 0));
      orders.push({ seller, items, subtotal, shipping: shippingFor(seller.shipping, subtotal) });
    }
    for (let k = 0; k < remaining.length; k++) {
      if (remaining[k]! > 0) shortfall.push({ requirementId: requirements[k]!.id, missing: remaining[k]! });
    }
    orders.sort((a, b) => b.subtotal - a.subtotal);
    const itemTotal = money(orders.reduce((s, o) => s + o.subtotal, 0));
    const shippingTotal = money(orders.reduce((s, o) => s + o.shipping, 0));
    return { status: 'feasible', orders, itemTotal, shippingTotal, total: money(itemTotal + shippingTotal), shortfall };
  };
}

function validateStart(
  start: Plan,
  requirements: readonly Requirement[],
  listings: readonly Listing[],
  sellers: readonly Seller[],
  eligible: Map<number, number>,
  limit: number | null,
): Plan | null {
  const reqOf = products(requirements);
  const remaining = requirements.map((r) => r.quantity);
  const used = new Map<number, number>();
  for (const order of start.orders) {
    for (const item of order.items) {
      const i = eligible.get(item.listing.listingId);
      if (i === undefined || item.quantity <= 0 || !Number.isInteger(item.quantity)) return null;
      const listing = listings[i]!;
      const k = reqOf.get(listing.productId)!;
      if (requirements[k]!.id !== item.requirementId) return null;
      const count = (used.get(i) ?? 0) + item.quantity;
      if (count > listing.quantity || item.quantity > remaining[k]!) return null;
      remaining[k] = remaining[k]! - item.quantity;
      used.set(i, count);
    }
  }
  const plan = materializer({ requirements, listings, sellers })([...used].flat());
  return limit !== null && plan.orders.length > limit ? null : plan;
}

/** Whether every quantity up to `units` at `exact` cents rounds to that many times the rounded price. */
function roundsPerCopy(exact: number, units: number): boolean {
  const price = wholeCents(exact);
  for (let q = 1; q <= units; q++) if (wholeCents(q * exact) !== q * price) return false;
  return true;
}

/** Apply the UI filters and convert string keys to dense indices. Rust groups
 * stock, screens the market, and constructs the seed and proof prices. */
export function packMarket(input: SolveInput): PackedMarket | null {
  const { options } = input;
  const requirements = input.requirements.filter((r) => r.quantity > 0);
  if (!requirements.length) return null;
  const reqOf = products(requirements);
  const excluded = options.excludedSellers.length ? new Set(options.excludedSellers.map((s) => s.key)) : null;
  const singleCondition = options.conditions.length === 1 ? options.conditions[0]! : null;
  const conditions = singleCondition === null ? new Set(options.conditions) : null;
  const minRating = options.minSellerRating;
  const inSellers = input.sellers;
  const includeDirect = options.includeDirect && (!excluded || !excluded.has(DIRECT_SELLER.sellerKey));
  const sellers: Seller[] = new Array(inSellers.length + (includeDirect ? 1 : 0));
  let normalSellers = 0;
  let minSellerId = Infinity;
  let maxSellerId = -Infinity;
  const checkExclude = excluded !== null;
  const checkRating = minRating > 0;
  for (let i = 0; i < inSellers.length; i++) {
    const seller = inSellers[i]!;
    if ((checkExclude && excluded!.has(seller.sellerKey)) || (checkRating && (seller.rating ?? -1) < minRating)) continue;
    const id = seller.sellerId as number;
    if (Number.isInteger(id)) {
      if (id < minSellerId) minSellerId = id;
      if (id > maxSellerId) maxSellerId = id;
    } else {
      maxSellerId = Infinity;
    }
    const shipping = seller.shipping;
    sellers[normalSellers++] =
      shipping._tag === 'Flat' || (shipping.threshold >= 0.005 && shipping.over < shipping.under) ? seller : normalizeSeller(seller);
  }
  const directShop = includeDirect ? normalSellers : -1;
  if (directShop >= 0) sellers[normalSellers] = DIRECT_SELLER;
  sellers.length = normalSellers + (directShop >= 0 ? 1 : 0);
  // Dense lookup tables replace per-listing Map hashes when integer IDs fit in a compact span.
  let shopTable: Int32Array | null = null;
  let shops: Map<SellerId, number> | null = null;
  const shopBase = minSellerId;
  if (normalSellers > 0 && maxSellerId - minSellerId >= 0 && maxSellerId - minSellerId <= 262144) {
    shopTable = new Int32Array(maxSellerId - minSellerId + 1).fill(-1);
    for (let i = 0; i < normalSellers; i++) {
      shopTable[(sellers[i]!.sellerId as number) - shopBase] = i;
    }
  } else {
    shops = new Map<SellerId, number>();
    for (let i = 0; i < normalSellers; i++) shops.set(sellers[i]!.sellerId, i);
  }
  let minProdId = Infinity;
  let maxProdId = -Infinity;
  for (const pid of reqOf.keys()) {
    const id = pid as number;
    if (Number.isInteger(id)) {
      if (id < minProdId) minProdId = id;
      if (id > maxProdId) maxProdId = id;
    } else {
      maxProdId = Infinity;
    }
  }
  let reqTable: Int32Array | null = null;
  const prodBase = minProdId;
  if (reqOf.size > 0 && maxProdId - minProdId >= 0 && maxProdId - minProdId <= 262144) {
    reqTable = new Int32Array(maxProdId - minProdId + 1).fill(-1);
    for (const [pid, k] of reqOf) reqTable[(pid as number) - prodBase] = k;
  }
  const direct: number[] = [];
  const eligible = input.start ? new Map<number, number>() : undefined;
  let listings = input.listings;
  const header = 5 + requirements.length + 3 * sellers.length;
  const data = new Int32Array(header + 5 * listings.length);
  data[0] = requirements.length;
  data[1] = sellers.length;
  data[2] = options.maxPackages ?? 0x7fffffff;
  let j = 5;
  for (let i = 0; i < requirements.length; i++) data[j++] = requirements[i]!.quantity;
  for (let i = 0; i < sellers.length; i++) {
    const shipping = sellers[i]!.shipping;
    if (shipping._tag === 'Flat') {
      const s = shipping.price * 100;
      const p = s >= 0 && s < 2147483647 ? (s + 0.5) | 0 : Math.round(s);
      data[j] = p;
      data[j + 1] = p;
      data[j + 2] = 0;
    } else {
      const u = shipping.under * 100;
      const o = shipping.over * 100;
      const t = shipping.threshold * 100;
      data[j] = u >= 0 && u < 2147483647 ? (u + 0.5) | 0 : Math.round(u);
      data[j + 1] = o >= 0 && o < 2147483647 ? (o + 0.5) | 0 : Math.round(o);
      data[j + 2] = t >= 0 && t < 2147483647 ? (t + 0.5) | 0 : Math.round(t);
    }
    j += 3;
  }
  /** Offsets in `data` of rows priced in fractions of a cent. */
  const subCent: number[] = [];
  const nListings = listings.length;
  const reqTableLen = reqTable ? reqTable.length : 0;
  const shopTableLen = shopTable ? shopTable.length : 0;
  if (singleCondition !== null && reqTable !== null && shopTable !== null && !eligible) {
    for (let i = 0; i < nListings; i++) {
      const row = listings[i]!;
      const qty = row.quantity;
      if (qty <= 0 || row.condition !== singleCondition) continue;
      const rIdx = (row.productId as number) - prodBase;
      if (rIdx >>> 0 >= reqTableLen) continue;
      const req = reqTable[rIdx]!;
      if (req < 0) continue;
      if (row.direct) {
        if (directShop >= 0) direct.push(i);
        continue;
      }
      const sIdx = (row.sellerId as number) - shopBase;
      if (sIdx >>> 0 >= shopTableLen) continue;
      const shop = shopTable[sIdx]!;
      if (shop < 0) continue;
      const scaled = row.price * 100;
      const price = scaled >= 0 && scaled < 2147483647 ? (scaled + 0.5) | 0 : Math.round(scaled);
      const diff = scaled - price;
      if (diff > 1e-6 || diff < -1e-6) subCent.push(j);
      data[j] = shop;
      data[j + 1] = req;
      data[j + 2] = price;
      data[j + 3] = qty;
      data[j + 4] = i;
      j += 5;
    }
  } else {
    for (let i = 0; i < nListings; i++) {
      const row = listings[i]!;
      const qty = row.quantity;
      if (qty <= 0) continue;
      if (singleCondition !== null ? row.condition !== singleCondition : !conditions!.has(row.condition)) continue;
      let req: number | undefined;
      if (reqTable !== null) {
        const idx = (row.productId as number) - prodBase;
        if (idx < 0 || idx >= reqTableLen) continue;
        req = reqTable[idx]!;
        if (req < 0) continue;
      } else {
        req = reqOf.get(row.productId);
        if (req === undefined) continue;
      }
      if (row.direct) {
        if (directShop >= 0) direct.push(i);
        continue;
      }
      let shop: number | undefined;
      if (shopTable !== null) {
        const idx = (row.sellerId as number) - shopBase;
        if (idx < 0 || idx >= shopTableLen) continue;
        shop = shopTable[idx]!;
        if (shop < 0) continue;
      } else {
        shop = shops!.get(row.sellerId);
        if (shop === undefined) continue;
      }
      const scaled = row.price * 100;
      const price = Math.round(scaled);
      if (scaled !== price && Math.abs(scaled - price) > 1e-6) subCent.push(j);
      data[j] = shop;
      data[j + 1] = req;
      data[j + 2] = price;
      data[j + 3] = qty;
      data[j + 4] = i;
      j += 5;
      if (eligible) eligible.set(row.listingId, i);
    }
  }
  // Direct stock is shared per SKU even across different listing sellers.
  if (direct.length) {
    const capped = listings.slice();
    const left = new Map<Sku, number>();
    direct.sort((a, b) => listings[a]!.price - listings[b]!.price || listings[a]!.listingId - listings[b]!.listingId);
    for (const i of direct) {
      const row = listings[i]!;
      const room = left.get(row.sku) ?? row.directStock;
      const quantity = Math.min(row.quantity, room);
      if (!quantity) continue;
      left.set(row.sku, room - quantity);
      if (quantity < row.quantity) capped[i] = { ...row, quantity };
      const scaled = row.price * 100;
      const price = Math.round(scaled);
      if (Math.abs(scaled - price) > 1e-6) subCent.push(j);
      data[j++] = directShop;
      data[j++] = reqOf.get(row.productId)!;
      data[j++] = price;
      data[j++] = quantity;
      data[j++] = i;
      if (eligible) eligible.set(row.listingId, i);
    }
    listings = capped;
  }
  const count = (j - header) / 5;
  data[3] = count;
  // An order's subtotal is rounded once. With one sub-cent row that rounds the
  // same per copy, the order still costs whole cents per copy; only the other
  // shops need their exact prices.
  const subCentRows = new Map<number, number>();
  for (const at of subCent) subCentRows.set(data[at]!, (subCentRows.get(data[at]!) ?? 0) + 1);
  const inexact = new Set<number>();
  for (const at of subCent) {
    const exact = listings[data[at + 4]!]!.price * 100;
    data[at + 2] = wholeCents(exact);
    const units = Math.min(data[at + 3]!, requirements[data[at + 1]!]!.quantity);
    if (subCentRows.get(data[at]!)! > 1 || !roundsPerCopy(exact, units)) inexact.add(data[at]!);
  }
  data[4] = Number(inexact.size > 0);
  let words = data.subarray(0, j);
  if (inexact.size > 0) {
    // Exact cents per row, as little-endian f64 words.
    words = new Int32Array(j + 2 * count);
    words.set(data.subarray(0, j));
    const exact = new Float64Array(1);
    const halves = new Int32Array(exact.buffer);
    for (let row = 0; row < count; row++) {
      const at = header + 5 * row;
      exact[0] = inexact.has(data[at]!) ? listings[data[at + 4]!]!.price * 100 : data[at + 2]!;
      words[j++] = halves[0]!;
      words[j++] = halves[1]!;
    }
  }
  return {
    words,
    requirements,
    sellers,
    listings,
    startPlan: input.start ? validateStart(input.start, requirements, listings, sellers, eligible!, options.maxPackages) : null,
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
