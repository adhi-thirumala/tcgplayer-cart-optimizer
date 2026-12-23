import type { Highs } from 'highs';
import type { Listing, Plan, PlanItem, PlanOrder } from '@/core/domain';
import { type PreparedModel, assemblePlan, cents, shippingFor } from './model';

interface Regime {
  open?: number;
  readonly seller: number;
  /** Lower bound on reduced cost when this shipping regime is chosen. */
  readonly delta: number;
  readonly shipping: number;
  readonly target: number;
  readonly slope: number;
  readonly stock: { req: number; count: number; weight: number }[];
}

interface Candidate {
  readonly regimes: Regime[];
  readonly closed: number;
  readonly rank: number;
  readonly usage: number;
  gain: number;
}

interface Copy {
  readonly listing: Listing;
  readonly mode: Regime;
  readonly price: number;
  weight: number;
  taken: boolean;
}

const EPS = 1e-5; // cents

// The bounds in proofs/CartBounds.lean hold for arbitrary credits. Snap
// them to binary fractions so pricing and the cover DP add integer ticks
// (65,536 per cent), not accumulated floating-point solver residuals.
const ticks = (value: number) => Math.round(value * 65536) / 65536;

/**
 * Lower bound for a partially chosen set of shops. Split the discounted
 * price w of a future copy into max(w, pi) + min(0, w - pi). Give each
 * undecided shop its best possible net discount (including the option to
 * close), even if its discounted copies won't all fit in the cart.
 *
 * For each card, merge the q cheapest open offers with the q cheapest
 * remaining offers. Pair ascending with descending: the q pairwise minima
 * are the q cheapest in the union. A closed branch reuses the open prefix.
 */
function basketBounds(candidates: Candidate[], need: readonly number[], pi: Float64Array) {
  const offsets = new Int32Array(need.length + 1);
  for (let r = 0; r < need.length; r++) offsets[r + 1] = offsets[r]! + need[r]!;
  const size = offsets[need.length]!;
  const table = () => Array.from({ length: candidates.length + 1 }, () => new Float64Array(size).fill(Infinity));
  const prefix = table();
  const suffix = table();
  const discount = new Float64Array(candidates.length + 1);
  const insert = (row: Float64Array, req: number, count: number, price: number) => {
    const start = offsets[req]!;
    const end = offsets[req + 1]! - 1;
    for (let n = 0; n < count && price < row[end]!; n++) {
      let j = end;
      while (j > start && row[j - 1]! > price) {
        row[j] = row[j - 1]!;
        j--;
      }
      row[j] = price;
    }
  };

  for (let i = candidates.length - 1; i >= 0; i--) {
    const row = suffix[i]!;
    row.set(suffix[i + 1]!);
    let delta = 0;
    for (const mode of candidates[i]!.regimes) {
      let cost = mode.shipping + mode.slope * mode.target;
      for (const { req, count, weight } of mode.stock) {
        const credit = ticks(pi[req]! * 100);
        insert(row, req, count, Math.max(credit, weight));
        cost += count * Math.min(0, weight - credit);
      }
      delta = Math.min(delta, cost);
    }
    discount[i] = discount[i + 1]! + delta;
  }
  for (const row of suffix) {
    for (let r = 0; r < need.length; r++) {
      for (let l = offsets[r]!, h = offsets[r + 1]! - 1; l < h; l++, h--) {
        const tmp = row[l]!;
        row[l] = row[h]!;
        row[h] = tmp;
      }
    }
  }

  return {
    add(depth: number, mode: Regime) {
      const row = prefix[depth + 1]!;
      row.set(prefix[depth]!);
      for (const { req, count, weight } of mode.stock) insert(row, req, count, weight);
    },
    lower(depth: number, i: number, charge: number) {
      const a = prefix[depth]!;
      const b = suffix[i]!;
      let sum = charge + discount[i]!;
      for (let j = 0; j < size; j++) sum += Math.min(a[j]!, b[j]!);
      return sum;
    },
  };
}

/**
 * For fixed shipping decisions and ANY card credits v, a lower bound is
 *   v·need + shipping + sum_s min { (price - v)·x_s : price·x_s >= T_s }.
 * The shops no longer have to agree on card counts. Within a shop, however,
 * purchases are still integral. Take forced and profitable copies first,
 * then solve the remaining minimum-cost cover in integer cents.
 */
class IntegerCover {
  private total = 0;
  private readonly orders: { left: number; prices: number[]; costs: number[] }[];
  private readonly dp: Float64Array;

  constructor(candidates: readonly Candidate[]) {
    let target = 0;
    for (const c of candidates) for (const mode of c.regimes) target = Math.max(target, mode.target);
    this.dp = new Float64Array(Math.min(10_000, target) + 1);
    this.orders = candidates.map(() => ({ left: 0, prices: [], costs: [] }));
  }

  reset(open: readonly Regime[], credit: number) {
    this.total = credit;
    for (let i = 0; i < open.length; i++) {
      const order = this.orders[i]!;
      order.left = open[i]!.target;
      order.prices.length = order.costs.length = 0;
      this.total += open[i]!.shipping;
    }
  }

  add(shop: number, price: number, cost: number, lo: number, hi: number) {
    const order = this.orders[shop]!;
    const take = cost <= 0 ? hi : lo;
    this.total += take * cost;
    order.left -= take * price;
    if (order.left <= 0) return;
    for (let i = take; i < hi; i++) {
      order.prices.push(price);
      order.costs.push(cost);
    }
  }

  lower(shops: number): number {
    const dp = this.dp;
    let bound = this.total;
    for (let i = 0; i < shops; i++) {
      const { left, prices, costs } = this.orders[i]!;
      // For unusually high thresholds, omitting the nonnegative cover
      // cost still gives a valid (weaker) bound without a large allocation.
      if (left <= 0 || left >= dp.length) continue;
      dp.fill(Infinity, 1, left + 1);
      let reachable = 0;
      for (let j = 0; j < prices.length; j++) {
        const p = prices[j]!;
        const c = costs[j]!;
        reachable = Math.min(left, reachable + p);
        for (let k = reachable; k > 0; k--) {
          const cost = dp[Math.max(0, k - p)]! + c;
          if (cost < dp[k]!) dp[k] = cost;
        }
      }
      bound += dp[left]!;
    }
    return bound;
  }
}

/**
 * Finish small dual gaps without re-solving hundreds of master LPs. Each seller
 * is closed, pays normal shipping, or must reach its threshold. Once those
 * decisions are fixed the relaxation is just a sorted list for each card:
 * for any 0 <= a <= 1 and subtotal P >= T, P >= a*T + (1-a)*P.
 *
 * All budgets below are in cents. Exhausting the work allowance is NOT a
 * certificate: the caller continues regular branch-and-price in that case.
 */
export function searchResidual(
  highs: Highs,
  model: PreparedModel,
  active: readonly number[],
  deltas: Float64Array,
  pi: Float64Array,
  mu: number,
  maxPackages: number,
  thresholdBound: (s: number) => { lb: number; slope: number } | null,
  incumbent: number,
  deadline: number,
  improve: (plan: Plan) => void,
  usage?: ReadonlyMap<number, number>,
): boolean {
  const { sellers, need, requirements, fixedShortfall } = model;
  let best = cents(incumbent);
  let lower = Math.min(0, mu) * maxPackages;
  for (let r = 0; r < need.length; r++) lower += pi[r]! * need[r]!;
  for (const s of active) lower += Math.min(0, deltas[s]!);
  // Allow for floating-point error in the underlying duals.
  const base = lower * 100 - 1e-4;
  const candidates: Candidate[] = [];
  for (const s of active) {
    const { seller, groups } = sellers[s]!;
    const rule = seller.shipping;
    const closed = -100 * Math.min(0, deltas[s]!);
    const regimes: Regime[] = [];
    const threshold = thresholdBound(s);
    if (rule._tag === 'Threshold' && threshold) {
      const delta = closed + 100 * Math.max(deltas[s]!, threshold.lb - mu);
      if (base + delta <= best - 1) {
        regimes.push({ seller: s, delta, shipping: cents(rule.over), target: cents(rule.threshold), slope: ticks(threshold.slope), stock: [] });
      }
    }
    const shipping = rule._tag === 'Flat' ? rule.price : rule.under;
    let paid = shipping - mu;
    for (const g of groups) {
      let left = need[g.reqIdx]!;
      for (const l of g.listings) {
        const diff = l.price - pi[g.reqIdx]!;
        if (diff >= 0 || !left) break;
        const count = Math.min(left, l.quantity);
        paid += count * diff;
        left -= count;
      }
    }
    const delta = closed + 100 * Math.max(deltas[s]!, paid);
    if (base + delta <= best - 1) regimes.push({ seller: s, delta, shipping: cents(shipping), target: 0, slope: 0, stock: [] });
    regimes.sort((a, b) => a.delta - b.delta);
    if (regimes.length) candidates.push({ regimes, closed, rank: regimes[0]!.delta - closed, usage: usage?.get(s) ?? 0, gain: 0 });
  }
  if (performance.now() >= deadline) return false;
  // Wide gaps can leave too many shops for exhaustive enumeration. Use
  // the best supported ones only to improve the incumbent, never as proof.
  const restricted = candidates.length > 96;
  if (restricted) {
    candidates.sort((a, b) => b.usage - a.usage || a.rank - b.rank);
    candidates.length = 13;
  }

  // Sort once across all surviving regimes. A leaf normally needs just the
  // cheapest few copies; don't expand every alternate printing at every leaf.
  const index: Copy[][] = need.map(() => []);
  for (const candidate of candidates) {
    for (const mode of candidate.regimes) {
      let gain = 0;
      for (const g of sellers[mode.seller]!.groups) {
        let remaining = need[g.reqIdx]!;
        for (const listing of g.listings) {
          const price = cents(listing.price);
          const weight = price * (1 - mode.slope);
          if (remaining > 0) {
            const count = Math.min(remaining, listing.quantity);
            mode.stock.push({ req: g.reqIdx, count, weight });
            gain += count * Math.max(0, pi[g.reqIdx]! * 100 - weight);
            remaining -= count;
          }
          for (let i = 0; i < Math.min(listing.quantity, need[g.reqIdx]!); i++) {
            index[g.reqIdx]!.push({ listing, price, weight, mode, taken: false });
          }
        }
      }
      candidate.gain = Math.max(candidate.gain, gain);
    }
  }
  // Resolve shops responsible for the largest optimistic savings first.
  candidates.sort((a, b) => b.gain - a.gain || b.usage - a.usage);
  const baskets = basketBounds(candidates, need, pi);
  const cover = new IntegerCover(candidates);
  for (const rows of index) rows.sort((a, b) => a.weight - b.weight);
  const open: Regime[] = [];
  const supply: Copy[][] = need.map(() => []);
  const subtotals = new Float64Array(candidates.length);
  const cheapest = new Float64Array(need.length);
  const end = new Int32Array(need.length);
  const slopes = new Float64Array(candidates.length);
  const bestSlopes = new Float64Array(candidates.length);
  let work = 0;
  let stopped = false;
  let rounding = restricted || !usage;
  let needsProof = false;

  const accept = () => {
    const items = open.map(() => new Map<Listing, number>());
    const reqOf = new Map<Listing, string>();
    for (let r = 0; r < supply.length; r++) {
      for (const copy of supply[r]!) {
        if (!copy.taken) continue;
        const bucket = items[copy.mode.open!]!;
        bucket.set(copy.listing, (bucket.get(copy.listing) ?? 0) + 1);
        reqOf.set(copy.listing, requirements[r]!.id);
      }
    }
    const orders: PlanOrder[] = [];
    for (let i = 0; i < open.length; i++) {
      if (!items[i]!.size) continue;
      const seller = sellers[open[i]!.seller]!.seller;
      const subtotal = subtotals[i]! / 100;
      const lines: PlanItem[] = [];
      for (const [listing, quantity] of items[i]!) lines.push({ listing, quantity, requirementId: reqOf.get(listing)! });
      orders.push({ seller, items: lines, subtotal, shipping: shippingFor(seller.shipping, subtotal) });
    }
    const plan = assemblePlan(orders, fixedShortfall, 'feasible');
    best = cents(plan.total);
    improve(plan);
  };

  const relax = (charge: number) => {
    let bound = charge;
    subtotals.fill(0, 0, open.length);
    for (let r = 0; r < need.length; r++) {
      const rows = supply[r]!;
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j]!;
        row.taken = j < need[r]!;
        if (!row.taken) continue;
        const i = row.mode.open!;
        subtotals[i] = subtotals[i]! + row.price;
        bound += row.weight;
      }
      if (bound > best - 1 + EPS) return Infinity;
    }

    let actual = 0;
    for (let i = 0; i < open.length; i++) {
      const sub = subtotals[i]!;
      actual += sub + cents(shippingFor(sellers[open[i]!.seller]!.seller.shipping, sub / 100));
    }
    if (actual < best) accept();
    return bound;
  };

  // Rounding can strand several shops a few cents short. Move copies out
  // of surplus packages before branching. This only supplies incumbents;
  // the next relaxation reconstructs its own minimum-cost selection.
  const repair = () => {
    let total = 0;
    for (let i = 0; i < open.length; i++) total += open[i]!.shipping + subtotals[i]!;
    for (let i = 0; i < open.length; i++) {
      const target = open[i]!.target;
      while (subtotals[i]! < target) {
        if (performance.now() >= deadline) return;
        const missing = target - subtotals[i]!;
        let from: Copy | undefined;
        let to: Copy | undefined;
        let bestRate = Infinity;
        for (const rows of supply) {
          for (const buy of rows) {
            if (buy.taken || buy.mode.open !== i) continue;
            for (const sell of rows) {
              if (!sell.taken) continue;
              const owner = sell.mode.open!;
              const added = owner === i ? buy.price - sell.price : buy.price;
              if (added <= 0 || (owner !== i && subtotals[owner]! - sell.price < sell.mode.target)) continue;
              const rate = (buy.price - sell.price) / Math.min(missing, added);
              if (rate < bestRate) {
                bestRate = rate;
                from = sell;
                to = buy;
              }
            }
          }
        }
        if (!from || !to) return;
        from.taken = false;
        to.taken = true;
        const owner = from.mode.open!;
        subtotals[owner] = subtotals[owner]! - from.price;
        subtotals[i] = subtotals[i]! + to.price;
        total += to.price - from.price;
      }
    }
    if (total < best) accept();
  };

  // The marginal price of a card lies between the last chosen copy and
  // the next alternative. A replacement outside the remaining gap cannot
  // participate in an improvement, even before enforcing thresholds.
  const priceBasket = (bound: number) => {
    const room = best - 1 - bound + EPS;
    if (room < 0) return Infinity;
    let credit = 0;
    cover.reset(open, 0);
    for (let r = 0; r < need.length; r++) {
      const rows = supply[r]!;
      const q = need[r]!;
      const last = rows[q - 1]!.weight;
      const next = rows[q]?.weight ?? Infinity;
      const v = ticks((last + Math.min(next, last + room)) / 2);
      credit += q * v;
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j]!;
        if (row.weight > last + room) break;
        const forced = j < q && next - row.weight > room;
        cover.add(row.mode.open!, row.price, row.price - v, forced ? 1 : 0, 1);
      }
    }
    return credit + cover.lower(open.length);
  };

  // With shipping fixed, the remaining LP has only one row per requirement
  // and one per shop. Branch on fractional quantities, keeping the simplex
  // basis between siblings. Merge identical copies, including across printings.
  const allocate = (bound: number) => {
    const room = best - 1 - bound + EPS;
    if (room < 0) return;
    type Bucket = { req: number; shop: number; price: number; copies: Copy[] };
    const buckets: Bucket[] = [];
    for (let r = 0; r < supply.length; r++) {
      const rows = supply[r]!;
      const max = rows[need[r]! - 1]!.weight + room;
      const byPrice = new Map<number, Bucket>();
      for (const copy of rows) {
        if (copy.weight > max) break;
        const shop = copy.mode.open!;
        const key = copy.price * open.length + shop;
        let bucket = byPrice.get(key);
        if (!bucket) {
          bucket = { req: r, shop, price: copy.price, copies: [] };
          byPrice.set(key, bucket);
          buckets.push(bucket);
        }
        bucket.copies.push(copy);
      }
    }
    const numRows = need.length + open.length;
    const numCols = buckets.length;
    const rowLower = new Float64Array(numRows);
    const rowUpper = new Float64Array(numRows);
    rowLower.set(need);
    rowUpper.set(need);
    let shipping = 0;
    for (let i = 0; i < open.length; i++) {
      rowLower[need.length + i] = open[i]!.target;
      rowUpper[need.length + i] = highs.infinity;
      shipping += open[i]!.shipping;
    }
    const colLower = new Float64Array(numCols);
    const colUpper = new Float64Array(numCols);
    const colCost = new Float64Array(numCols);
    const reduced = new Float64Array(numCols);
    const starts = new Int32Array(numCols + 1);
    const values = new Float64Array(2 * numCols);
    const indices = new Int32Array(2 * numCols);
    for (let j = 0; j < numCols; j++) {
      const b = buckets[j]!;
      colUpper[j] = Math.min(need[b.req]!, b.copies.length);
      colCost[j] = b.price;
      starts[j] = 2 * j;
      indices[2 * j] = b.req;
      values[2 * j] = 1;
      indices[2 * j + 1] = need.length + b.shop;
      values[2 * j + 1] = b.price;
    }
    starts[numCols] = 2 * numCols;
    const { modelStatus, objectiveSense } = highs.constants;
    highs.withModel({
      numRows, numCols, rowLower, rowUpper, colLower, colUpper, colCost, offset: shipping,
      sense: objectiveSense.minimize, matrix: { format: 'csc', numRows, numCols, starts, indices, values },
    }, (lp) => {
      lp.options.set({ output_flag: false, presolve: 'off' });
      const branch = (depth: number) => {
        if (depth >= 256 || performance.now() >= deadline) {
          stopped = true;
          return;
        }
        const status = lp.run().modelStatus;
        if (status === modelStatus.infeasible) return;
        if (status !== modelStatus.optimal) {
          stopped = true;
          return;
        }
        const { colValue: x, rowDual } = lp.getSolution();
        // Reconstruct a dual certificate directly from the constraints. The
        // rounded multipliers need not be optimal, only nonnegative on >= rows.
        let credit = 0;
        for (let r = 0; r < need.length; r++) {
          rowDual[r] = ticks(rowDual[r]!);
          credit += rowDual[r]! * need[r]!;
        }
        let lower = credit + shipping;
        for (let i = 0; i < open.length; i++) {
          const row = need.length + i;
          rowDual[row] = Math.max(0, ticks(rowDual[row]!));
          lower += rowDual[row]! * open[i]!.target;
        }
        let split = -1;
        let score = -1;
        for (let j = 0; j < numCols; j++) {
          const b = buckets[j]!;
          const rc = b.price * (1 - rowDual[need.length + b.shop]!) - rowDual[b.req]!;
          reduced[j] = rc;
          lower += rc * (rc < 0 ? colUpper[j]! : colLower[j]!);
          const diff = Math.abs(x[j]! - Math.round(x[j]!));
          if (diff <= 1e-6) continue;
          const impact = diff * colCost[j]!;
          if (impact > score) {
            score = impact;
            split = j;
          }
        }
        if (lower > best - 1 + EPS) return;
        if (split < 0) {
          if (Math.round(lp.getObjectiveValue()) >= best) return;
          subtotals.fill(0, 0, open.length);
          for (const rows of supply) for (const copy of rows) copy.taken = false;
          for (let j = 0; j < numCols; j++) {
            const b = buckets[j]!;
            const count = Math.round(x[j]!);
            subtotals[b.shop] = subtotals[b.shop]! + count * b.price;
            for (let i = 0; i < count; i++) b.copies[i]!.taken = true;
          }
          accept();
          return;
        }
        // Fractional LP purchases can cross a shipping threshold with a
        // small fraction of an expensive copy. Reprice in whole units at
        // these duals. A one-unit move costing more than the gap is fixed.
        cover.reset(open, credit);
        const slack = best - 1 - lower + EPS;
        for (let j = 0; j < numCols; j++) {
          const b = buckets[j]!;
          const rc = reduced[j]!;
          const min = rc < -slack ? colUpper[j]! : colLower[j]!;
          const max = rc > slack ? colLower[j]! : colUpper[j]!;
          cover.add(b.shop, b.price, b.price - rowDual[b.req]!, min, max);
        }
        if (cover.lower(open.length) > best - 1 + EPS) return;
        const lo = colLower[split]!;
        const hi = colUpper[split]!;
        const mid = Math.floor(x[split]!);
        const downFirst = x[split]! - mid < 0.5;
        for (let side = 0; side < 2 && !stopped; side++) {
          const down = downFirst === (side === 0);
          colLower[split] = down ? lo : mid + 1;
          colUpper[split] = down ? mid : hi;
          lp.changeColBounds(split, colLower[split]!, colUpper[split]!);
          branch(depth + 1);
        }
        colLower[split] = lo;
        colUpper[split] = hi;
        lp.changeColBounds(split, lo, hi);
      };
      branch(0);
    });
  };

  const reprice = () => {
    let charge = 0;
    for (let i = 0; i < open.length; i++) charge += open[i]!.shipping + open[i]!.target * slopes[i]!;
    for (const rows of supply) {
      for (const row of rows) row.weight = row.price * (1 - slopes[row.mode.open!]!);
      rows.sort((a, b) => a.weight - b.weight);
    }
    return charge;
  };

  const solveOpen = () => {
    let charge = 0;
    for (const mode of open) charge += mode.shipping + mode.target * mode.slope;
    let bound = charge;
    for (let r = 0; r < need.length; r++) {
      const rows = supply[r]!;
      rows.length = 0;
      const all = index[r]!;
      for (let j = 0; j < all.length; j++) {
        const row = all[j]!;
        if (row.mode.open === undefined) continue;
        bound += row.weight;
        rows.push(row);
        if (rows.length === need[r]) {
          cheapest[r] = row.weight;
          end[r] = j + 1;
          break;
        }
      }
      if (rows.length < need[r]! || bound > best - 1 + EPS) return;
    }
    for (let r = 0; r < need.length; r++) {
      const all = index[r]!;
      const max = cheapest[r]! + best - 1 - bound + EPS;
      for (let j = end[r]!; j < all.length; j++) {
        const row = all[j]!;
        if (row.weight > max) break;
        if (row.mode.open !== undefined) supply[r]!.push(row);
      }
    }
    // A seller can lose most of its orders when its fractional neighbours
    // close. Rebalance the threshold multipliers on this much smaller supply.
    // Every iterate is a valid bound; keep the strongest for branching.
    for (let i = 0; i < open.length; i++) slopes[i] = open[i]!.slope;
    let strongest = -Infinity;
    let pruned = false;
    const iterations = rounding ? 24 : 6;
    for (let iter = 0; iter < iterations; iter++) {
      const value = relax(charge);
      if (value > best - 1 + EPS) {
        pruned = true;
        break;
      }
      if (value > strongest) {
        strongest = value;
        bestSlopes.set(slopes);
      }
      let norm = 0;
      for (let i = 0; i < open.length; i++) {
        const diff = open[i]!.target - subtotals[i]!;
        if (diff > 0 ? slopes[i]! < 1 : slopes[i]! > 0) norm += diff * diff;
      }
      if (!norm) break;
      const step = (best - value) / norm;
      for (let i = 0; i < open.length; i++) {
        slopes[i] = ticks(Math.min(1, Math.max(0, slopes[i]! + step * (open[i]!.target - subtotals[i]!))));
      }
      charge = reprice();
    }
    if (!pruned) {
      slopes.set(bestSlopes);
      charge = reprice();
      if (relax(charge) <= best - 1 + EPS && (rounding || priceBasket(strongest) <= best - 1 + EPS)) {
        repair();
        if (!rounding) allocate(strongest);
        else if (strongest <= best - 1 + EPS) needsProof = true;
      }
    }
    // The next seller set uses the original ordering of the shared index.
    for (const rows of supply) for (const row of rows) row.weight = row.price * (1 - row.mode.slope);
  };

  const visit = (i: number, bound: number, charges: number, discounted: number) => {
    if (stopped || bound > best - 1 || charges > best - 1) return;
    if (rounding && work >= 16_384) {
      needsProof = true;
      return;
    }
    if (++work % 128 === 0 && performance.now() >= deadline) {
      stopped = true;
      return;
    }
    if (baskets.lower(open.length, i, discounted) > best - 1 + EPS) return;
    const candidate = candidates[i];
    if (!candidate || open.length === maxPackages) {
      solveOpen();
      return;
    }
    const closeFirst = usage ? candidate.usage < 0.5 : candidate.rank > 0;
    if (closeFirst) visit(i + 1, bound + candidate.closed, charges, discounted);
    for (const mode of candidate.regimes) {
      baskets.add(open.length, mode);
      mode.open = open.length;
      open.push(mode);
      visit(i + 1, bound + mode.delta, charges + mode.shipping + mode.target, discounted + mode.shipping + mode.slope * mode.target);
      open.pop();
      mode.open = undefined;
    }
    if (!closeFirst) visit(i + 1, bound + candidate.closed, charges, discounted);
  };
  // Before the root LP, try cheap allocations first. After it, its support
  // already tells us which combinations to examine first.
  if (rounding) {
    visit(0, base, 0, 0);
    if (stopped || restricted) return false;
    if (!needsProof) return true;
    rounding = false;
  }
  visit(0, base, 0, 0);
  return !stopped;
}
