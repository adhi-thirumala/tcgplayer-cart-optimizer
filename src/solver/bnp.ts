import type { Highs, Model, Solution } from 'highs';
import type { Listing, Plan, PlanItem, PlanOrder, Requirement, Seller, Shortfall } from '@/core/domain';
import { type PreparedGroup, type PreparedModel, assemblePlan, cents, money, shippingFor } from './model';

/**
 * Exact Dantzig-Wolfe Branch-and-Price solver for the TCGplayer cart problem.
 *
 * The monolithic MILP has thousands of sellers × listings, a weak LP relaxation
 * (threshold sellers scale `(x, y, z)` down proportionally to pay $0 shipping),
 * and heavy symmetry across identical-price listings.
 *
 * Decomposing by seller solves the convex hull of each seller's integer orders
 * directly in the pricing subproblem:
 *   - Master LP (HiGHS, persistent continuous dual-simplex):
 *       min  Σ c_{s,p} λ_{s,p} + M Σ m_r
 *       s.t. Σ u_{s,p,r} λ_{s,p} + m_r = q_r       ∀ r   (dual π_r)
 *            minPkgs ≤ Σ λ_{s,p} ≤ maxPkgs               (dual μ)
 *            Σ_{p ∈ s} λ_{s,p} ≤ 1  (or = 1)       ∀ s   (dual σ_s)
 *   - Pricing subproblem per seller s:
 *       min_{x_s ≠ 0, integer} [ shipping_s(x_s) + Σ (p_i - π_{r(i)}) x_i ]
 *     Flat and below-threshold orders price in O(groups); over-threshold orders
 *     are filtered by an O(k log k) bound-aware fractional-knapsack lower bound
 *     and solved exactly via Pareto-pruned sparse DP (with automatic exact
 *     fallback to a tiny single-seller HiGHS MIP if state count caps out or
 *     prices are non-exact cents).
 *   - Exact Lagrangian seller pruning eliminates sellers whose reduced cost
 *     exceeds `bestObj - rootLB`, shrinking thousands of sellers to dozens.
 *   - Complete branching (`m_r` → `Σ y_s` → `y_s` → `z_s` → `u_{s,g}`) guarantees
 *     proven 0%-gap optimality.
 */

export interface BnpCallbacks {
  readonly onProgress: (elapsedSec: number, best: number | null, floor: number | null) => void;
  readonly onIncumbent: (plan: Plan) => void;
}

export type BnpOutcome =
  | { readonly _tag: 'Plan'; readonly plan: Plan }
  | { readonly _tag: 'NoPlan' };

interface PriceBucket {
  readonly price: number;
  readonly priceCents: number;
  readonly cap: number;
  readonly listings: readonly Listing[];
}

interface GroupOption {
  readonly u: number;
  readonly subCents: number;
  readonly bucketTakes: ReadonlyArray<readonly [bucketIdx: number, take: number]>;
}

interface CompiledGroup {
  readonly reqIdx: number;
  readonly need: number;
  readonly listings: readonly Listing[];
  /** Price buckets sorted ascending by price (same-price listings merged). */
  readonly buckets: readonly PriceBucket[];
  /** Cheapest `min(need, stock)` individual copy prices ascending. */
  readonly cheapPrices: Float64Array;
  readonly cheapCents: Int32Array;
  /** Prefix sums of `cheapPrices` (length `cheapPrices.length + 1`). */
  readonly cheapPrefixSum: Float64Array;
  /** `max_{0 <= u <= hi} (dearestSum(u) - cheapSum(u))` for `hi = 0..cheapPrices.length`, or null when single-bucket. */
  readonly maxOverpayPrefix: Float64Array | null;
  /** Exact discrete `(u, subCents)` choices sorted by `subCents` descending, or null when MIP pricer is used. */
  readonly options: readonly GroupOption[] | null;
}

interface CompiledSeller {
  readonly idx: number;
  readonly seller: Seller;
  readonly groups: readonly CompiledGroup[];
  readonly maxSubCents: number;
  readonly maxSubFloat: number;
  readonly exactCents: boolean;
  readonly useMipPricer: boolean;
}

type BucketTakeList = ReadonlyArray<readonly [number, number]>;
type SellerBucketTakes = ReadonlyArray<BucketTakeList | null>;

interface DWColumn {
  readonly colIdx: number;
  readonly sellerIdx: number;
  readonly cost: number;
  readonly overThreshold: boolean;
  readonly groupUnits: Int32Array;
  readonly reqUnits: ReadonlyArray<readonly [number, number]>;
  readonly bucketTakes: SellerBucketTakes | null;
  order: PlanOrder | null;
}

interface BranchConstraints {
  readonly minPkgs: number;
  readonly maxPkgs: number;
  readonly sellerFix: Map<number, -1 | 1>;
  readonly threshFix: Map<number, 0 | 1>;
  readonly unitBoundsBySeller: Map<number, Map<number, readonly [number, number]>>;
  readonly mBounds: Map<number, readonly [number, number]>;
}

interface PricingOrder {
  readonly lb: number;
  readonly cost: number;
  readonly units: Int32Array;
  readonly overThreshold: boolean;
  readonly bucketTakes: SellerBucketTakes | null;
}

interface SellerOrderSeed {
  readonly sellerIdx: number;
  readonly order: PlanOrder;
  readonly groupUnits: Int32Array;
  readonly overThreshold: boolean;
}

interface ParetoGroupOpt {
  readonly w: number;
  readonly d: number;
  readonly oi: number;
}

const EPS = 1e-6;
const REPORT_INTERVAL_SEC = 0.25;
const MAX_DP_THRESHOLD_CENTS = 10000;
const MAX_GROUP_DP_STATES = 400;
const MAX_PARETO_FRONTIER = 2500;

const isExactCent = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;

function isSellerExactCents(seller: Seller, groups: readonly PreparedGroup[]): boolean {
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

function checkAllExactCents(prepared: PreparedModel): boolean {
  for (const ps of prepared.sellers) {
    if (!isSellerExactCents(ps.seller, ps.groups)) return false;
  }
  return true;
}

function enumerateGroupOptions(buckets: readonly PriceBucket[], need: number, threshCents: number): GroupOption[] | null {
  const states: Array<{ subs: Map<number, BucketTakeList>; minOverT: number; minOverTakes: BucketTakeList | null }> = Array.from(
    { length: need + 1 },
    () => ({ subs: new Map(), minOverT: Infinity, minOverTakes: null }),
  );
  states[0]!.subs.set(0, []);

  for (let bi = 0; bi < buckets.length; bi++) {
    const { priceCents, cap } = buckets[bi]!;
    const maxTake = Math.min(cap, need);
    for (let u = need; u >= 1; u--) {
      const dst = states[u]!;
      for (let take = 1; take <= Math.min(u, maxTake); take++) {
        const src = states[u - take]!;
        const add = take * priceCents;
        for (const [s, takes] of src.subs) {
          const ns = s + add;
          if (ns >= threshCents) {
            if (ns < dst.minOverT) {
              dst.minOverT = ns;
              dst.minOverTakes = [...takes, [bi, take]];
            }
          } else if (!dst.subs.has(ns)) {
            dst.subs.set(ns, [...takes, [bi, take]]);
          }
        }
        if (src.minOverTakes !== null) {
          const ns = src.minOverT + add;
          if (ns < dst.minOverT) {
            dst.minOverT = ns;
            dst.minOverTakes = [...src.minOverTakes, [bi, take]];
          }
        }
      }
      if (dst.subs.size > MAX_GROUP_DP_STATES) return null;
    }
  }

  const out: GroupOption[] = [];
  for (let u = 1; u <= need; u++) {
    const st = states[u]!;
    for (const [subCents, bucketTakes] of st.subs) out.push({ u, subCents, bucketTakes });
    if (st.minOverTakes !== null) out.push({ u, subCents: st.minOverT, bucketTakes: st.minOverTakes });
  }
  // Sort descending by subCents once so per-iteration Pareto filtering is a single linear pass.
  out.sort((a, b) => b.subCents - a.subCents);
  return out;
}

function compileSeller(idx: number, seller: Seller, groups: readonly PreparedGroup[], need: readonly number[]): CompiledSeller {
  const exactCents = isSellerExactCents(seller, groups);
  const isThresh = seller.shipping._tag === 'Threshold';
  const threshCents = isThresh ? cents(seller.shipping.threshold) : 0;
  let useMipPricer = isThresh && (!exactCents || threshCents > MAX_DP_THRESHOLD_CENTS);
  const compiledGroups: CompiledGroup[] = [];
  let maxSubCents = 0;
  let maxSubFloat = 0;

  for (const pg of groups) {
    const q = need[pg.reqIdx]!;
    // Merge listings with the same price into buckets while preserving exact listing objects.
    const buckets: PriceBucket[] = [];
    let totalCap = 0;
    for (const l of pg.listings) {
      const pc = cents(l.price);
      const prev = buckets[buckets.length - 1];
      if (prev && (exactCents ? prev.priceCents === pc : Math.abs(prev.price - l.price) < 1e-9)) {
        buckets[buckets.length - 1] = {
          price: prev.price,
          priceCents: prev.priceCents,
          cap: Math.min(q, prev.cap + l.quantity),
          listings: [...prev.listings, l],
        };
      } else {
        buckets.push({ price: l.price, priceCents: pc, cap: Math.min(q, l.quantity), listings: [l] });
      }
      totalCap += l.quantity;
    }

    const cheapLen = Math.min(q, totalCap);
    const cheapPrices = new Float64Array(cheapLen);
    const cheapCents = new Int32Array(cheapLen);
    const cheapPrefixSum = new Float64Array(cheapLen + 1);
    let pos = 0;
    for (const b of buckets) {
      for (let c = 0; c < b.cap && pos < cheapLen; c++) {
        cheapPrices[pos] = b.price;
        cheapCents[pos] = b.priceCents;
        cheapPrefixSum[pos + 1] = cheapPrefixSum[pos]! + b.price;
        pos++;
      }
    }

    // Max subtotal reachable from this group (taking `cheapLen` dearest copies) and exact max-overpay prefix.
    let maxOverpayPrefix: Float64Array | null = null;
    if (buckets.length > 1 && cheapLen > 0) {
      maxOverpayPrefix = new Float64Array(cheapLen + 1);
      let bi = buckets.length - 1;
      let rem = buckets[bi]!.cap;
      let curOverpay = 0;
      let maxOverpay = 0;
      for (let u = 1; u <= cheapLen; u++) {
        while (rem === 0) {
          bi--;
          rem = buckets[bi]!.cap;
        }
        const b = buckets[bi]!;
        rem--;
        maxSubCents += b.priceCents;
        maxSubFloat += b.price;
        curOverpay += b.price - cheapPrices[u - 1]!;
        if (curOverpay > maxOverpay) maxOverpay = curOverpay;
        maxOverpayPrefix[u] = maxOverpay;
      }
    } else if (cheapLen > 0) {
      const b = buckets[0]!;
      maxSubCents += cheapLen * b.priceCents;
      maxSubFloat += cheapLen * b.price;
    }

    let options: GroupOption[] | null = null;
    if (isThresh && !useMipPricer) {
      options = enumerateGroupOptions(buckets, q, threshCents);
      if (!options) useMipPricer = true;
    }

    compiledGroups.push({
      reqIdx: pg.reqIdx,
      need: q,
      listings: pg.listings,
      buckets,
      cheapPrices,
      cheapCents,
      cheapPrefixSum,
      maxOverpayPrefix,
      options,
    });
  }

  return { idx, seller, groups: compiledGroups, maxSubCents, maxSubFloat, exactCents, useMipPricer };
}

/** Materializes cheapest `units` copies from a group's price-sorted listings. */
function materializeCheapest(grp: CompiledGroup, reqId: string, units: number, out: PlanItem[]): number {
  let left = units;
  let sub = 0;
  for (const l of grp.listings) {
    const take = Math.min(left, l.quantity);
    if (take > 0) {
      out.push({ requirementId: reqId, listing: l, quantity: take });
      sub += take * l.price;
      left -= take;
      if (left === 0) break;
    }
  }
  return sub;
}

/** Materializes exact `(bucketIdx, take)` quantities from a group's buckets. */
function materializeBuckets(
  grp: CompiledGroup,
  reqId: string,
  bucketTakes: BucketTakeList,
  out: PlanItem[],
): number {
  let sub = 0;
  for (const [bi, take] of bucketTakes) {
    let left = take;
    for (const l of grp.buckets[bi]!.listings) {
      const use = Math.min(left, l.quantity);
      if (use > 0) {
        out.push({ requirementId: reqId, listing: l, quantity: use });
        sub += use * l.price;
        left -= use;
        if (left === 0) break;
      }
    }
  }
  return sub;
}

function buildPlanOrder(seller: Seller, items: PlanItem[], rawSubtotal: number, forceShipping?: number): PlanOrder {
  const subtotal = money(rawSubtotal);
  const shipping = forceShipping ?? shippingFor(seller.shipping, subtotal);
  return { seller, items, subtotal, shipping };
}

/**
 * Fast O(k log k) bound-aware fractional-knapsack lower bound on over-threshold reduced cost (100% valid ≤ exact).
 * Supports both unconstrained (`minUs === null`) and per-group `[minUs[g], maxUs[g]]` constrained sellers.
 */
function fastOverThresholdLB(
  cs: CompiledSeller,
  pi: Float64Array,
  minUs: Int32Array | null,
  maxUs: Int32Array | null,
): number {
  const { seller, groups } = cs;
  if (seller.shipping._tag !== 'Threshold') return Infinity;
  const T = seller.shipping.threshold;
  const over = seller.shipping.over;
  if (cs.maxSubFloat < T - EPS) return Infinity;

  let baseCost = over;
  let baseSub = 0;
  const posItems: Array<{ weight: number; cost: number; ratio: number }> = [];
  let maxExtraSlack = 0;

  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g]!;
    const lo = minUs ? minUs[g]! : 0;
    const hi = maxUs ? maxUs[g]! : grp.cheapPrices.length;
    if (hi <= 0) continue;
    const pr = pi[grp.reqIdx]!;
    for (let c = 0; c < hi; c++) {
      const p = grp.cheapPrices[c]!;
      const diff = p - pr;
      if (c < lo || diff <= 0) {
        baseCost += diff;
        baseSub += p;
      } else if (p > 0) {
        posItems.push({ weight: p, cost: diff, ratio: diff / p });
      }
    }
    if (grp.maxOverpayPrefix) {
      maxExtraSlack += grp.maxOverpayPrefix[hi]!;
    }
  }

  if (baseSub >= T - 1e-9) return baseCost;
  let deficit = T - baseSub;
  if (maxExtraSlack > 0) posItems.push({ weight: maxExtraSlack, cost: maxExtraSlack, ratio: 1.0 });
  posItems.sort((a, b) => a.ratio - b.ratio);
  for (const it of posItems) {
    if (it.weight >= deficit) return baseCost + deficit * it.ratio;
    baseCost += it.cost;
    deficit -= it.weight;
  }
  return Infinity;
}

/** Exact single-seller over-threshold pricer using a tiny HiGHS MIP (fallback for non-exact cents or huge state spaces). */
function priceOverThresholdWithMIP(
  highs: Highs,
  cs: CompiledSeller,
  pi: Float64Array,
  minUs: Int32Array | null,
  maxUs: Int32Array | null,
): PricingOrder | null {
  const { seller, groups } = cs;
  if (seller.shipping._tag !== 'Threshold') return null;
  const T = seller.shipping.threshold;
  const over = seller.shipping.over;
  const INF = highs.infinity;
  const { variableType, objectiveSense, modelStatus } = highs.constants;

  const vars: Array<{ g: number; bi: number; price: number; cap: number }> = [];
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g]!;
    const hi = maxUs ? maxUs[g]! : grp.cheapPrices.length;
    if (hi <= 0) continue;
    for (let bi = 0; bi < grp.buckets.length; bi++) {
      const b = grp.buckets[bi]!;
      const cap = Math.min(b.cap, hi);
      if (cap > 0) vars.push({ g, bi, price: b.price, cap });
    }
  }
  const nV = vars.length;
  if (nV === 0) return null;

  const nR = groups.length + 1;
  const colCost = new Float64Array(nV);
  const colLower = new Float64Array(nV);
  const colUpper = new Float64Array(nV);
  const integrality = new Int32Array(nV).fill(variableType.integer);
  const rowLower = new Float64Array(nR);
  const rowUpper = new Float64Array(nR);
  for (let g = 0; g < groups.length; g++) {
    rowLower[g] = minUs ? minUs[g]! : 0;
    rowUpper[g] = maxUs ? maxUs[g]! : groups[g]!.cheapPrices.length;
  }
  // Subtract 1e-6 so subtotals landing on T within float precision are accepted (matching cents(sub) >= cents(T)).
  rowLower[groups.length] = T - 1e-6;
  rowUpper[groups.length] = INF;

  const starts = new Int32Array(nV + 1);
  const indices = new Int32Array(nV * 2);
  const values = new Float64Array(nV * 2);
  for (let v = 0; v < nV; v++) {
    const { g, price, cap } = vars[v]!;
    colCost[v] = price - pi[groups[g]!.reqIdx]!;
    colLower[v] = 0;
    colUpper[v] = cap;
    starts[v] = v * 2;
    indices[v * 2] = g;
    values[v * 2] = 1;
    indices[v * 2 + 1] = groups.length;
    values[v * 2 + 1] = price;
  }
  starts[nV] = nV * 2;

  let out: PricingOrder | null = null;
  highs.withModel(
    {
      numCols: nV,
      numRows: nR,
      sense: objectiveSense.minimize,
      offset: 0,
      colCost,
      colLower,
      colUpper,
      rowLower,
      rowUpper,
      matrix: { format: 'csc', numRows: nR, numCols: nV, starts, indices, values },
      integrality,
    },
    (m) => {
      m.options.set({ output_flag: false, presolve: 'on', mip_rel_gap: 0, mip_abs_gap: 1e-6 });
      if (m.run().modelStatus !== modelStatus.optimal) return;
      const sol = m.getSolution().colValue;
      const units = new Int32Array(groups.length);
      const takesByGroup: Array<Array<[number, number]> | null> = new Array(groups.length).fill(null);
      let totalTaken = 0;
      let rawSub = 0;
      for (let v = 0; v < nV; v++) {
        const take = Math.round(sol[v]!);
        if (take > 0) {
          const { g, bi, price } = vars[v]!;
          units[g] = units[g]! + take;
          totalTaken += take;
          rawSub += take * price;
          let arr = takesByGroup[g];
          if (!arr) takesByGroup[g] = arr = [];
          arr.push([bi, take]);
        }
      }
      if (totalTaken === 0) return;
      out = { lb: over + m.getObjectiveValue(), cost: rawSub + over, units, overThreshold: true, bucketTakes: takesByGroup };
    },
  );
  return out;
}

/** Largest index `i` in `[0, len - 1]` with `arr[i] >= target` (given `arr` strictly descending and `arr[0] >= target`). */
function lastIndexGeDesc(arr: Int32Array, len: number, target: number): number {
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (arr[mid]! >= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Exact Pareto-pruned sparse over-threshold DP over `(w, cost)` states.
 * Returns:
 * - `PricingOrder` if an over-threshold order beats `costLimit + over`,
 * - `'none'` if proven no over-threshold order can beat `costLimit + over`,
 * - `'overflow'` if dynamic frontier exceeds `MAX_PARETO_FRONTIER` (caller falls back to exact MIP).
 */
function priceOverThresholdParetoDP(
  cs: CompiledSeller,
  pi: Float64Array,
  minUs: Int32Array | null,
  maxUs: Int32Array | null,
  TCents: number,
  over: number,
  costLimit: number,
  needOrder: boolean,
): PricingOrder | 'none' | 'overflow' {
  const { groups } = cs;
  const G = groups.length;
  if (G === 0) return 'none';

  // Step 1: Per-group exact Pareto filtering (strictly decreasing w and strictly decreasing d).
  const groupOpts: ParetoGroupOpt[][] = new Array(G);
  const gMaxW = new Int32Array(G);
  const gMinD = new Float64Array(G);

  for (let g = 0; g < G; g++) {
    const grp = groups[g]!;
    const pr = pi[grp.reqIdx]!;
    const lo = minUs ? minUs[g]! : 0;
    const hi = maxUs ? maxUs[g]! : grp.cheapPrices.length;
    const rawOpts = grp.options!;
    const filtered: ParetoGroupOpt[] = [];

    let bestOverD = Infinity;
    let bestOverOi = -1;
    let oi = 0;

    // Raw options are pre-sorted descending by subCents: collapse all subCents >= TCents first.
    while (oi < rawOpts.length) {
      const opt = rawOpts[oi]!;
      if (opt.subCents < TCents) break;
      if (opt.u >= lo && opt.u <= hi) {
        const d = opt.subCents / 100 - opt.u * pr;
        if (d < bestOverD) {
          bestOverD = d;
          bestOverOi = oi;
        }
      }
      oi++;
    }

    let minDSoFar = Infinity;
    if (bestOverOi >= 0) {
      filtered.push({ w: TCents, d: bestOverD, oi: bestOverOi });
      minDSoFar = bestOverD;
    }

    // Remaining options have subCents < TCents in descending subCents order.
    while (oi < rawOpts.length) {
      const opt = rawOpts[oi]!;
      if (opt.u >= lo && opt.u <= hi) {
        const w = opt.subCents;
        const d = w / 100 - opt.u * pr;
        const n = filtered.length;
        if (n > 0 && filtered[n - 1]!.w === w) {
          if (d < filtered[n - 1]!.d) {
            filtered[n - 1] = { w, d, oi };
            minDSoFar = d;
          }
        } else if (d < minDSoFar) {
          filtered.push({ w, d, oi });
          minDSoFar = d;
        }
      }
      oi++;
    }

    if (lo === 0) {
      const n = filtered.length;
      if (n > 0 && filtered[n - 1]!.w === 0) {
        if (0 < filtered[n - 1]!.d) {
          filtered[n - 1] = { w: 0, d: 0, oi: -1 };
          minDSoFar = 0;
        }
      } else if (0 < minDSoFar) {
        filtered.push({ w: 0, d: 0, oi: -1 });
        minDSoFar = 0;
      }
    }

    if (filtered.length === 0) return 'none';
    groupOpts[g] = filtered;
    gMaxW[g] = filtered[0]!.w;
    gMinD[g] = filtered[filtered.length - 1]!.d;
  }

  // Step 2: Suffix bounds for exact reachability and cost-cutoff pruning.
  const suffixMaxW = new Int32Array(G + 1);
  const suffixMinD = new Float64Array(G + 1);
  for (let g = G - 1; g >= 0; g--) {
    suffixMaxW[g] = suffixMaxW[g + 1]! + gMaxW[g]!;
    suffixMinD[g] = suffixMinD[g + 1]! + gMinD[g]!;
  }
  if (suffixMaxW[0]! < TCents || suffixMinD[0]! >= costLimit) return 'none';

  // Step 3: Sparse Pareto-frontier DP across groups.
  let curW = new Int32Array(1);
  let curC = new Float64Array(1);
  curW[0] = 0;
  curC[0] = 0;
  let curLen = 1;

  const stagePrev: Int32Array[] | null = needOrder ? new Array(G) : null;
  const stageOpt: Int32Array[] | null = needOrder ? new Array(G) : null;

  // Process groups 0 .. G - 2 (maintaining pruned Pareto frontier).
  for (let g = 0; g < G - 1; g++) {
    const opts = groupOpts[g]!;
    const m = opts.length;
    const remMaxW = suffixMaxW[g + 1]!;
    const remMinD = suffixMinD[g + 1]!;

    if (m === 1) {
      const opt = opts[0]!;
      const ow = opt.w;
      const od = opt.d;
      const ooi = opt.oi;
      const target = TCents - ow;
      const startI = curW[0]! >= target ? lastIndexGeDesc(curW, curLen, target) : 0;
      const maxOut = curLen - startI;
      const nextW = new Int32Array(maxOut);
      const nextC = new Float64Array(maxOut);
      const prevArr = needOrder ? new Int32Array(maxOut) : null;
      const optArr = needOrder ? new Int32Array(maxOut) : null;
      let nextLen = 0;
      let minC = Infinity;

      for (let i = startI; i < curLen; i++) {
        let nw = curW[i]! + ow;
        if (nw > TCents) nw = TCents;
        if (nw + remMaxW < TCents) break;
        const nc = curC[i]! + od;
        if (nc < minC && nc + remMinD < costLimit) {
          nextW[nextLen] = nw;
          nextC[nextLen] = nc;
          if (prevArr) {
            prevArr[nextLen] = i;
            optArr![nextLen] = ooi;
          }
          nextLen++;
          minC = nc;
        }
      }

      if (nextLen === 0) return 'none';
      curW = nextW;
      curC = nextC;
      curLen = nextLen;
      if (stagePrev) {
        stagePrev[g] = prevArr!;
        stageOpt![g] = optArr!;
      }
    } else if (m === 2) {
      const opt0 = opts[0]!;
      const opt1 = opts[1]!;
      const w0 = opt0.w;
      const d0 = opt0.d;
      const oi0 = opt0.oi;
      const w1 = opt1.w;
      const d1 = opt1.d;
      const oi1 = opt1.oi;

      let i0 = curW[0]! >= TCents - w0 ? lastIndexGeDesc(curW, curLen, TCents - w0) : 0;
      let i1 = curW[0]! >= TCents - w1 ? lastIndexGeDesc(curW, curLen, TCents - w1) : 0;

      const cap = Math.min(MAX_PARETO_FRONTIER + 2, (curLen - i0) + (curLen - i1));
      const nextW = new Int32Array(cap);
      const nextC = new Float64Array(cap);
      const prevArr = needOrder ? new Int32Array(cap) : null;
      const optArr = needOrder ? new Int32Array(cap) : null;
      let nextLen = 0;
      let minC = Infinity;

      while (i0 < curLen || i1 < curLen) {
        let wA = -1;
        if (i0 < curLen) {
          wA = curW[i0]! + w0;
          if (wA > TCents) wA = TCents;
          if (wA + remMaxW < TCents) {
            i0 = curLen;
            wA = -1;
          }
        }
        let wB = -1;
        if (i1 < curLen) {
          wB = curW[i1]! + w1;
          if (wB > TCents) wB = TCents;
          if (wB + remMaxW < TCents) {
            i1 = curLen;
            wB = -1;
          }
        }
        if (wA < 0 && wB < 0) break;

        let takeA: boolean;
        if (wA < 0) takeA = false;
        else if (wB < 0) takeA = true;
        else if (wA !== wB) takeA = wA > wB;
        else takeA = curC[i0]! + d0 <= curC[i1]! + d1;

        let nw: number;
        let nc: number;
        let pIdx: number;
        let oIdx: number;
        if (takeA) {
          nw = wA;
          nc = curC[i0]! + d0;
          pIdx = i0++;
          oIdx = oi0;
        } else {
          nw = wB;
          nc = curC[i1]! + d1;
          pIdx = i1++;
          oIdx = oi1;
        }

        if (nc < minC && nc + remMinD < costLimit) {
          if (nextLen >= MAX_PARETO_FRONTIER) return 'overflow';
          nextW[nextLen] = nw;
          nextC[nextLen] = nc;
          if (prevArr) {
            prevArr[nextLen] = pIdx;
            optArr![nextLen] = oIdx;
          }
          nextLen++;
          minC = nc;
        }
      }

      if (nextLen === 0) return 'none';
      curW = nextW;
      curC = nextC;
      curLen = nextLen;
      if (stagePrev) {
        stagePrev[g] = prevArr!;
        stageOpt![g] = optArr!;
      }
    } else {
      // General m >= 3: collect reachable candidates per option (collapsing >= TCents head) then sort & Pareto-sweep.
      const cands: Array<{ w: number; c: number; p: number; o: number }> = [];
      for (let j = 0; j < m; j++) {
        const opt = opts[j]!;
        const ow = opt.w;
        const od = opt.d;
        const ooi = opt.oi;
        if (curW[0]! + ow + remMaxW < TCents) break;
        const startI = curW[0]! >= TCents - ow ? lastIndexGeDesc(curW, curLen, TCents - ow) : 0;
        for (let i = startI; i < curLen; i++) {
          let nw = curW[i]! + ow;
          if (nw > TCents) nw = TCents;
          if (nw + remMaxW < TCents) break;
          const nc = curC[i]! + od;
          if (nc + remMinD < costLimit) {
            cands.push({ w: nw, c: nc, p: i, o: ooi });
          }
        }
      }

      if (cands.length === 0) return 'none';
      cands.sort((a, b) => (b.w !== a.w ? b.w - a.w : a.c - b.c));

      const cap = Math.min(MAX_PARETO_FRONTIER + 2, cands.length);
      const nextW = new Int32Array(cap);
      const nextC = new Float64Array(cap);
      const prevArr = needOrder ? new Int32Array(cap) : null;
      const optArr = needOrder ? new Int32Array(cap) : null;
      let nextLen = 0;
      let minC = Infinity;

      for (let i = 0; i < cands.length; i++) {
        const st = cands[i]!;
        if (st.c < minC) {
          if (nextLen >= MAX_PARETO_FRONTIER) return 'overflow';
          nextW[nextLen] = st.w;
          nextC[nextLen] = st.c;
          if (prevArr) {
            prevArr[nextLen] = st.p;
            optArr![nextLen] = st.o;
          }
          nextLen++;
          minC = st.c;
        }
      }

      if (nextLen === 0) return 'none';
      curW = nextW;
      curC = nextC;
      curLen = nextLen;
      if (stagePrev) {
        stagePrev[g] = prevArr!;
        stageOpt![g] = optArr!;
      }
    }
  }

  // Last group (G - 1): remMaxW === 0, remMinD === 0 — find single min-cost transition reaching TCents.
  const lastOpts = groupOpts[G - 1]!;
  let bestFinalC = Infinity;
  let bestFinalPrev = -1;
  let bestFinalOi = -1;
  for (let j = 0; j < lastOpts.length; j++) {
    const opt = lastOpts[j]!;
    if (curW[0]! + opt.w < TCents) break;
    const idx = lastIndexGeDesc(curW, curLen, TCents - opt.w);
    const nc = curC[idx]! + opt.d;
    if (nc < bestFinalC && nc < costLimit) {
      bestFinalC = nc;
      bestFinalPrev = idx;
      bestFinalOi = opt.oi;
    }
  }

  if (bestFinalPrev < 0) return 'none';
  const overLB = over + bestFinalC;
  if (!needOrder) {
    return { lb: overLB, cost: Infinity, units: new Int32Array(0), overThreshold: true, bucketTakes: null };
  }

  const units = new Int32Array(G);
  const bucketTakes: Array<BucketTakeList | null> = new Array(G).fill(null);
  let rawSubCents = 0;

  if (bestFinalOi >= 0) {
    const opt = groups[G - 1]!.options![bestFinalOi]!;
    units[G - 1] = opt.u;
    bucketTakes[G - 1] = opt.bucketTakes;
    rawSubCents += opt.subCents;
  }

  let curIdx = bestFinalPrev;
  for (let g = G - 2; g >= 0; g--) {
    const oi = stageOpt![g]![curIdx]!;
    if (oi >= 0) {
      const opt = groups[g]!.options![oi]!;
      units[g] = opt.u;
      bucketTakes[g] = opt.bucketTakes;
      rawSubCents += opt.subCents;
    }
    curIdx = stagePrev![g]![curIdx]!;
  }

  return { lb: overLB, cost: rawSubCents / 100 + over, units, overThreshold: true, bucketTakes };
}

/** Binary min-heap for best-first Branch-and-Price search. */
class MinHeap<T> {
  private readonly items: T[] = [];
  constructor(private readonly key: (item: T) => number) {}
  get size() {
    return this.items.length;
  }
  peek(): T | undefined {
    return this.items[0];
  }
  push(item: T) {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.key(this.items[p]!) <= this.key(this.items[i]!)) break;
      const tmp = this.items[p]!;
      this.items[p] = this.items[i]!;
      this.items[i] = tmp;
      i = p;
    }
  }
  pop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0]!;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        let smallest = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.key(this.items[l]!) < this.key(this.items[smallest]!)) smallest = l;
        if (r < n && this.key(this.items[r]!) < this.key(this.items[smallest]!)) smallest = r;
        if (smallest === i) break;
        const tmp = this.items[i]!;
        this.items[i] = this.items[smallest]!;
        this.items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

/** Materializes a seller-to-groupUnits assignment into a Plan and column seeds. */
function materializeAssign(
  assign: ReadonlyMap<number, Int32Array>,
  compiled: readonly CompiledSeller[],
  requirements: readonly Requirement[],
  fixedShortfall: readonly Shortfall[],
): { plan: Plan; sellerOrders: SellerOrderSeed[] } {
  const orders: PlanOrder[] = [];
  const sellerOrders: SellerOrderSeed[] = [];
  for (const [s, gu] of assign) {
    const cs = compiled[s]!;
    const items: PlanItem[] = [];
    let rawSub = 0;
    for (let g = 0; g < cs.groups.length; g++) {
      if (gu[g]! > 0) rawSub += materializeCheapest(cs.groups[g]!, requirements[cs.groups[g]!.reqIdx]!.id, gu[g]!, items);
    }
    if (items.length === 0) continue;
    const order = buildPlanOrder(cs.seller, items, rawSub);
    orders.push(order);
    const overThreshold =
      cs.seller.shipping._tag === 'Threshold' && cents(order.subtotal) >= cents(cs.seller.shipping.threshold);
    sellerOrders.push({ sellerIdx: s, order, groupUnits: new Int32Array(gu), overThreshold });
  }
  return { plan: assemblePlan(orders, fixedShortfall, 'feasible'), sellerOrders };
}

/** Fast greedy heuristic returning a raw seller→groupUnits assignment (or null if infeasible). */
function fastGreedyAssign(
  compiled: readonly CompiledSeller[],
  byReq: ReadonlyArray<ReadonlyArray<{ s: number; g: number }>>,
  reqOrder: readonly number[],
  need: readonly number[],
  maxPackages: number | null,
  preferredSellers: ReadonlySet<number>,
  preferredBonus: number,
): Map<number, Int32Array> | null {
  const sellerSub = new Map<number, number>();
  const sellerGroupUnits = new Map<number, Int32Array>();

  for (const r of reqOrder) {
    let left = need[r]!;
    while (left > 0) {
      let best: { s: number; g: number; units: number; addCost: number; score: number } | null = null;
      const sellersForR = byReq[r]!;
      for (let idx = 0; idx < sellersForR.length; idx++) {
        const { s, g } = sellersForR[idx]!;
        const cs = compiled[s]!;
        const grp = cs.groups[g]!;
        const gu = sellerGroupUnits.get(s);
        const already = gu ? gu[g]! : 0;
        const avail = grp.cheapPrices.length - already;
        if (avail <= 0) continue;
        const before = sellerSub.get(s);
        if (maxPackages !== null && before === undefined && sellerSub.size >= maxPackages) continue;
        const take = Math.min(avail, left);
        const addCost = grp.cheapPrefixSum[already + take]! - grp.cheapPrefixSum[already]!;
        const rule = cs.seller.shipping;
        const shipBefore = before === undefined ? 0 : shippingFor(rule, before);
        const shipAfter = shippingFor(rule, (before ?? 0) + addCost);
        const marginal = addCost + shipAfter - shipBefore;
        const bonus = preferredBonus !== 0 && before === undefined && preferredSellers.has(s) ? preferredBonus : 0;
        const score = (marginal + bonus) / take;
        if (!best || score < best.score) best = { s, g, units: take, addCost, score };
      }
      if (!best) return null;
      sellerSub.set(best.s, (sellerSub.get(best.s) ?? 0) + best.addCost);
      let gu = sellerGroupUnits.get(best.s);
      if (!gu) {
        gu = new Int32Array(compiled[best.s]!.groups.length);
        sellerGroupUnits.set(best.s, gu);
      }
      gu[best.g] = gu[best.g]! + best.units;
      left -= best.units;
    }
  }
  return sellerGroupUnits;
}

/** Exact seller subtotal + shipping for a cheapest-copy assignment vector. */
function evalSellerAssign(cs: CompiledSeller, gu: Int32Array): { sub: number; cost: number; units: number } {
  let rawSub = 0;
  let units = 0;
  for (let g = 0; g < cs.groups.length; g++) {
    const u = gu[g]!;
    if (u > 0) {
      rawSub += cs.groups[g]!.cheapPrefixSum[u]!;
      units += u;
    }
  }
  if (units === 0) return { sub: 0, cost: 0, units: 0 };
  const sub = money(rawSub);
  return { sub, cost: sub + shippingFor(cs.seller.shipping, sub), units };
}

/** Fast local search (1-opt item move between open sellers + close-seller consolidation). Mutates `assign` in place. */
function localSearchAssign(
  assign: Map<number, Int32Array>,
  compiled: readonly CompiledSeller[],
  R: number,
  maxPasses = 8,
): void {
  const sellerState = new Map<number, { sub: number; cost: number; units: number }>();
  for (const [s, gu] of assign) {
    const st = evalSellerAssign(compiled[s]!, gu);
    if (st.units === 0) assign.delete(s);
    else sellerState.set(s, st);
  }

  const buildOpenByReq = () => {
    const openByReq: Array<Array<{ s: number; g: number }>> = Array.from({ length: R }, () => []);
    for (const s of assign.keys()) {
      const cs = compiled[s]!;
      for (let g = 0; g < cs.groups.length; g++) {
        openByReq[cs.groups[g]!.reqIdx]!.push({ s, g });
      }
    }
    return openByReq;
  };

  let openByReq = buildOpenByReq();

  for (let pass = 0; pass < maxPasses; pass++) {
    let improved = false;

    // Move 1: 1-opt item move between open sellers.
    for (const s1 of [...assign.keys()]) {
      const gu1 = assign.get(s1);
      if (!gu1) continue;
      const cs1 = compiled[s1]!;
      for (let g1 = 0; g1 < cs1.groups.length; g1++) {
        let u1 = gu1[g1]!;
        if (u1 <= 0) continue;
        const grp1 = cs1.groups[g1]!;
        const peers = openByReq[grp1.reqIdx]!;
        if (peers.length <= 1) continue;

        const st1 = sellerState.get(s1)!;
        let bestMove: { s2: number; g2: number; take: number; delta: number } | null = null;

        for (let p = 0; p < peers.length; p++) {
          const { s: s2, g: g2 } = peers[p]!;
          if (s2 === s1) continue;
          const gu2 = assign.get(s2);
          if (!gu2) continue;
          const cs2 = compiled[s2]!;
          const grp2 = cs2.groups[g2]!;
          const u2 = gu2[g2]!;
          const avail = grp2.cheapPrices.length - u2;
          if (avail <= 0) continue;

          const st2 = sellerState.get(s2)!;
          // Try moving all units of this group (and single unit if u1 > 1).
          const tryTakes = u1 > 1 ? [Math.min(u1, avail), 1] : [1];
          for (let ti = 0; ti < tryTakes.length; ti++) {
            const take = tryTakes[ti]!;
            if (ti === 1 && take === tryTakes[0]) continue;
            const sub1Drop = grp1.cheapPrefixSum[u1]! - grp1.cheapPrefixSum[u1 - take]!;
            const newUnits1 = st1.units - take;
            const newSub1 = newUnits1 === 0 ? 0 : money(st1.sub - sub1Drop);
            const newCost1 = newUnits1 === 0 ? 0 : newSub1 + shippingFor(cs1.seller.shipping, newSub1);

            const sub2Add = grp2.cheapPrefixSum[u2 + take]! - grp2.cheapPrefixSum[u2]!;
            const newSub2 = money(st2.sub + sub2Add);
            const newCost2 = newSub2 + shippingFor(cs2.seller.shipping, newSub2);

            const delta = newCost1 + newCost2 - (st1.cost + st2.cost);
            if (delta < -1e-6 && (!bestMove || delta < bestMove.delta)) {
              bestMove = { s2, g2, take, delta };
            }
          }
        }

        if (bestMove) {
          gu1[g1] = u1 - bestMove.take;
          const gu2 = assign.get(bestMove.s2)!;
          gu2[bestMove.g2] = gu2[bestMove.g2]! + bestMove.take;
          const st1New = evalSellerAssign(cs1, gu1);
          sellerState.set(bestMove.s2, evalSellerAssign(compiled[bestMove.s2]!, gu2));
          if (st1New.units === 0) {
            assign.delete(s1);
            sellerState.delete(s1);
            openByReq = buildOpenByReq();
            improved = true;
            break;
          } else {
            sellerState.set(s1, st1New);
            improved = true;
          }
        }
      }
    }

    // Move 2: Close-seller consolidation into other currently open sellers.
    if (assign.size >= 2) {
      for (const s1 of [...assign.keys()]) {
        const gu1 = assign.get(s1);
        if (!gu1) continue;
        const cs1 = compiled[s1]!;
        const st1 = sellerState.get(s1)!;

        // Simulate absorbing all groups of s1 into other open sellers.
        const tempGu = new Map<number, Int32Array>();
        const tempSub = new Map<number, number>();
        const tempCost = new Map<number, number>();
        let possible = true;

        for (let g1 = 0; g1 < cs1.groups.length && possible; g1++) {
          let left = gu1[g1]!;
          if (left <= 0) continue;
          const peers = openByReq[cs1.groups[g1]!.reqIdx]!;
          while (left > 0) {
            let best: { s2: number; g2: number; take: number; newSub: number; newCost: number; score: number } | null = null;
            for (let p = 0; p < peers.length; p++) {
              const { s: s2, g: g2 } = peers[p]!;
              if (s2 === s1 || !assign.has(s2)) continue;
              const curGu2 = tempGu.get(s2) ?? assign.get(s2)!;
              const cs2 = compiled[s2]!;
              const grp2 = cs2.groups[g2]!;
              const u2 = curGu2[g2]!;
              const avail = grp2.cheapPrices.length - u2;
              if (avail <= 0) continue;
              const take = Math.min(left, avail);
              const curSub2 = tempSub.get(s2) ?? sellerState.get(s2)!.sub;
              const curCost2 = tempCost.get(s2) ?? sellerState.get(s2)!.cost;
              const addSub = grp2.cheapPrefixSum[u2 + take]! - grp2.cheapPrefixSum[u2]!;
              const newSub = money(curSub2 + addSub);
              const newCost = newSub + shippingFor(cs2.seller.shipping, newSub);
              const score = (newCost - curCost2) / take;
              if (!best || score < best.score) best = { s2, g2, take, newSub, newCost, score };
            }
            if (!best) {
              possible = false;
              break;
            }
            let gu2 = tempGu.get(best.s2);
            if (!gu2) {
              gu2 = new Int32Array(assign.get(best.s2)!);
              tempGu.set(best.s2, gu2);
            }
            gu2[best.g2] = gu2[best.g2]! + best.take;
            tempSub.set(best.s2, best.newSub);
            tempCost.set(best.s2, best.newCost);
            left -= best.take;
          }
        }

        if (!possible) continue;
        let addedCost = 0;
        for (const [s2, newC] of tempCost) {
          addedCost += newC - sellerState.get(s2)!.cost;
        }
        if (addedCost < st1.cost - 1e-6) {
          assign.delete(s1);
          sellerState.delete(s1);
          for (const [s2, gu2] of tempGu) {
            assign.set(s2, gu2);
            sellerState.set(s2, evalSellerAssign(compiled[s2]!, gu2));
          }
          openByReq = buildOpenByReq();
          improved = true;
        }
      }
    }

    if (!improved) break;
  }
}

/** Bounded 1-for-1 seller swap against top-20 `rootDeltas` candidate sellers, followed by local search polish. */
function swapSellersAssign(
  assign: Map<number, Int32Array>,
  compiled: readonly CompiledSeller[],
  R: number,
  candidateSellers: readonly number[],
): boolean {
  if (assign.size === 0 || candidateSellers.length === 0) return false;
  let anyImproved = false;

  const evalTotal = (m: ReadonlyMap<number, Int32Array>) => {
    let total = 0;
    for (const [s, gu] of m) total += evalSellerAssign(compiled[s]!, gu).cost;
    return total;
  };

  for (let round = 0; round < 2; round++) {
    let roundImproved = false;
    const curTotal = evalTotal(assign);

    for (const s1 of [...assign.keys()]) {
      const gu1 = assign.get(s1);
      if (!gu1) continue;
      const cs1 = compiled[s1]!;
      const st1 = evalSellerAssign(cs1, gu1);

      // Collect non-zero requirements currently supplied by s1.
      const s1Reqs: Array<[number, number]> = [];
      for (let g1 = 0; g1 < cs1.groups.length; g1++) {
        if (gu1[g1]! > 0) s1Reqs.push([cs1.groups[g1]!.reqIdx, gu1[g1]!]);
      }
      if (s1Reqs.length === 0) continue;

      let bestSwap: { s2: number; gu2: Int32Array; extraUpdates: Map<number, Int32Array>; delta: number } | null = null;

      for (let ci = 0; ci < candidateSellers.length; ci++) {
        const s2 = candidateSellers[ci]!;
        if (assign.has(s2)) continue;
        const cs2 = compiled[s2]!;

        // Build lookup from reqIdx -> groupIdx for s2.
        const gu2 = new Int32Array(cs2.groups.length);
        const leftovers: Array<[number, number]> = [];
        let s2Used = false;

        for (let ri = 0; ri < s1Reqs.length; ri++) {
          const [reqIdx, uNeed] = s1Reqs[ri]!;
          let g2 = -1;
          for (let g = 0; g < cs2.groups.length; g++) {
            if (cs2.groups[g]!.reqIdx === reqIdx) {
              g2 = g;
              break;
            }
          }
          if (g2 >= 0) {
            const take = Math.min(uNeed, cs2.groups[g2]!.cheapPrices.length);
            if (take > 0) {
              gu2[g2] = take;
              s2Used = true;
            }
            if (uNeed > take) leftovers.push([reqIdx, uNeed - take]);
          } else {
            leftovers.push([reqIdx, uNeed]);
          }
        }
        if (!s2Used) continue;

        // Absorb any leftovers into other currently open sellers (keeps package count unchanged).
        const extraUpdates = new Map<number, Int32Array>();
        let extraAddedCost = 0;
        let possible = true;

        for (let li = 0; li < leftovers.length && possible; li++) {
          let [reqIdx, left] = leftovers[li]!;
          while (left > 0) {
            let bestPeer: { sP: number; gP: number; take: number; addCost: number; score: number } | null = null;
            for (const [sP, baseGuP] of assign) {
              if (sP === s1) continue;
              const csP = compiled[sP]!;
              let gP = -1;
              for (let g = 0; g < csP.groups.length; g++) {
                if (csP.groups[g]!.reqIdx === reqIdx) {
                  gP = g;
                  break;
                }
              }
              if (gP < 0) continue;
              const curGuP = extraUpdates.get(sP) ?? baseGuP;
              const grpP = csP.groups[gP]!;
              const uP = curGuP[gP]!;
              const avail = grpP.cheapPrices.length - uP;
              if (avail <= 0) continue;
              const take = Math.min(left, avail);
              const oldCost = evalSellerAssign(csP, curGuP).cost;
              curGuP[gP] = uP + take;
              const newCost = evalSellerAssign(csP, curGuP).cost;
              curGuP[gP] = uP;
              const addCost = newCost - oldCost;
              const score = addCost / take;
              if (!bestPeer || score < bestPeer.score) bestPeer = { sP, gP, take, addCost, score };
            }
            if (!bestPeer) {
              possible = false;
              break;
            }
            let guP = extraUpdates.get(bestPeer.sP);
            if (!guP) {
              guP = new Int32Array(assign.get(bestPeer.sP)!);
              extraUpdates.set(bestPeer.sP, guP);
            }
            guP[bestPeer.gP] = guP[bestPeer.gP]! + bestPeer.take;
            extraAddedCost += bestPeer.addCost;
            left -= bestPeer.take;
          }
        }

        if (!possible) continue;
        const cost2 = evalSellerAssign(cs2, gu2).cost;
        const delta = cost2 + extraAddedCost - st1.cost;
        if (delta < -1e-6 && (!bestSwap || delta < bestSwap.delta)) {
          bestSwap = { s2, gu2, extraUpdates, delta };
        }
      }

      if (bestSwap) {
        assign.delete(s1);
        assign.set(bestSwap.s2, bestSwap.gu2);
        for (const [sP, guP] of bestSwap.extraUpdates) assign.set(sP, guP);
        localSearchAssign(assign, compiled, R, 4);
        roundImproved = true;
        anyImproved = true;
        if (evalTotal(assign) < curTotal - 1e-6) break;
      }
    }

    if (!roundImproved) break;
  }
  return anyImproved;
}

/** Tiny Top-K seller compact MIP to crush UB early (also used as exact sub-MIP in LNS). */
function solveTopKSellersMIP(
  highs: Highs,
  compiled: readonly CompiledSeller[],
  requirements: readonly Requirement[],
  need: readonly number[],
  fixedShortfall: readonly Shortfall[],
  maxPackages: number | null,
  topSellers: readonly number[],
  timeLimitSec: number,
): { plan: Plan; sellerOrders: SellerOrderSeed[] } | null {
  if (timeLimitSec <= 0.02 || topSellers.length === 0) return null;
  const R = requirements.length;
  const reqToRow = new Int32Array(R).fill(-1);
  const activeReqs: number[] = [];
  for (let r = 0; r < R; r++) {
    if (need[r]! > 0) {
      reqToRow[r] = activeReqs.length;
      activeReqs.push(r);
    }
  }
  const nActiveR = activeReqs.length;
  if (nActiveR === 0) return null;

  const nS = topSellers.length;
  const INF = highs.infinity;
  const { variableType, objectiveSense, solutionStatus } = highs.constants;

  interface VarInfo {
    sIdx: number;
    newJ: number;
    gIdx: number;
    bi: number;
    reqRow: number;
    price: number;
    cap: number;
  }
  const vars: VarInfo[] = [];
  const threshNewJ: number[] = [];
  const threshCol = new Map<number, number>();
  const threshRow = new Map<number, number>();

  for (let newJ = 0; newJ < nS; newJ++) {
    const cs = compiled[topSellers[newJ]!]!;
    for (let g = 0; g < cs.groups.length; g++) {
      const grp = cs.groups[g]!;
      const reqRow = reqToRow[grp.reqIdx]!;
      if (reqRow < 0) continue;
      const reqNeed = need[grp.reqIdx]!;
      for (let bi = 0; bi < grp.buckets.length; bi++) {
        const b = grp.buckets[bi]!;
        const cap = Math.min(b.cap, reqNeed);
        if (cap > 0) vars.push({ sIdx: cs.idx, newJ, gIdx: g, bi, reqRow, price: b.price, cap });
      }
    }
  }
  const nV = vars.length;
  if (nV === 0) return null;

  for (let newJ = 0; newJ < nS; newJ++) {
    const s = compiled[topSellers[newJ]!]!.seller;
    if (s.shipping._tag === 'Threshold') {
      threshRow.set(newJ, threshNewJ.length);
      threshCol.set(newJ, nV + nS + threshNewJ.length);
      threshNewJ.push(newJ);
    }
  }
  const nZ = threshNewJ.length;
  const numCols = nV + nS + nZ;
  const hasPkgRow = maxPackages !== null;
  const pkgRow = nActiveR + nV + nZ * 2;
  const numRows = pkgRow + (hasPkgRow ? 1 : 0);

  const colCost = new Float64Array(numCols);
  const colLower = new Float64Array(numCols);
  const colUpper = new Float64Array(numCols);
  const integrality = new Int32Array(numCols).fill(variableType.integer);
  const rowLower = new Float64Array(numRows);
  const rowUpper = new Float64Array(numRows);

  for (let i = 0; i < nActiveR; i++) {
    const q = need[activeReqs[i]!]!;
    rowLower[i] = q;
    rowUpper[i] = q;
  }
  for (let v = 0; v < nV; v++) {
    rowLower[nActiveR + v] = -INF;
    rowUpper[nActiveR + v] = 0;
  }
  for (let t = 0; t < nZ; t++) {
    rowLower[nActiveR + nV + t] = 0;
    rowUpper[nActiveR + nV + t] = INF;
    rowLower[nActiveR + nV + nZ + t] = -INF;
    rowUpper[nActiveR + nV + nZ + t] = 0;
  }
  if (hasPkgRow) {
    rowLower[pkgRow] = 0;
    rowUpper[pkgRow] = maxPackages;
  }

  const colEntries: Array<Array<[number, number]>> = Array.from({ length: numCols }, () => []);
  for (let v = 0; v < nV; v++) {
    const info = vars[v]!;
    const s = compiled[info.sIdx]!.seller;
    colCost[v] = info.price;
    colLower[v] = 0;
    colUpper[v] = info.cap;
    colEntries[v]!.push([info.reqRow, 1], [nActiveR + v, 1]);
    colEntries[nV + info.newJ]!.push([nActiveR + v, -info.cap]);
    if (s.shipping._tag === 'Threshold') {
      colEntries[v]!.push([nActiveR + nV + threshRow.get(info.newJ)!, Math.min(info.price, s.shipping.threshold)]);
    }
  }
  for (let newJ = 0; newJ < nS; newJ++) {
    const s = compiled[topSellers[newJ]!]!.seller;
    const yCol = nV + newJ;
    colCost[yCol] = s.shipping._tag === 'Flat' ? s.shipping.price : s.shipping.under;
    colLower[yCol] = 0;
    colUpper[yCol] = 1;
    if (hasPkgRow) colEntries[yCol]!.push([pkgRow, 1]);
    if (s.shipping._tag === 'Threshold') {
      const t = threshRow.get(newJ)!;
      const zCol = threshCol.get(newJ)!;
      colCost[zCol] = -(s.shipping.under - s.shipping.over);
      colLower[zCol] = 0;
      colUpper[zCol] = 1;
      colEntries[zCol]!.push([nActiveR + nV + t, -s.shipping.threshold], [nActiveR + nV + nZ + t, 1]);
      colEntries[yCol]!.push([nActiveR + nV + nZ + t, -1]);
    }
  }

  let nnz = 0;
  for (const e of colEntries) nnz += e.length;
  const starts = new Int32Array(numCols + 1);
  const indices = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  let pos = 0;
  for (let c = 0; c < numCols; c++) {
    starts[c] = pos;
    for (const [r, val] of colEntries[c]!) {
      indices[pos] = r;
      values[pos] = val;
      pos++;
    }
  }
  starts[numCols] = pos;

  let out: { plan: Plan; sellerOrders: SellerOrderSeed[] } | null = null;
  highs.withModel(
    {
      numCols,
      numRows,
      sense: objectiveSense.minimize,
      offset: 0,
      colCost,
      colLower,
      colUpper,
      rowLower,
      rowUpper,
      matrix: { format: 'csc', numRows, numCols, starts, indices, values },
      integrality,
    },
    (m) => {
      m.options.set({ output_flag: false, presolve: 'on', mip_rel_gap: 0.01, time_limit: timeLimitSec });
      m.run();
      if (m.info.get('primal_solution_status') !== solutionStatus.feasible) return;
      const sol = m.getSolution().colValue;
      const perS = new Map<number, { takesByGroup: Map<number, Array<[number, number]>>; gu: Int32Array }>();
      for (let v = 0; v < nV; v++) {
        const take = Math.round(sol[v]!);
        if (take <= 0) continue;
        const info = vars[v]!;
        let entry = perS.get(info.sIdx);
        if (!entry) {
          entry = { takesByGroup: new Map(), gu: new Int32Array(compiled[info.sIdx]!.groups.length) };
          perS.set(info.sIdx, entry);
        }
        entry.gu[info.gIdx] = entry.gu[info.gIdx]! + take;
        let arr = entry.takesByGroup.get(info.gIdx);
        if (!arr) entry.takesByGroup.set(info.gIdx, (arr = []));
        arr.push([info.bi, take]);
      }

      const orders: PlanOrder[] = [];
      const sellerOrders: SellerOrderSeed[] = [];
      for (const [sIdx, { takesByGroup, gu }] of perS) {
        const cs = compiled[sIdx]!;
        const items: PlanItem[] = [];
        let rawSub = 0;
        for (const [gIdx, takes] of takesByGroup) {
          rawSub += materializeBuckets(cs.groups[gIdx]!, requirements[cs.groups[gIdx]!.reqIdx]!.id, takes, items);
        }
        const order = buildPlanOrder(cs.seller, items, rawSub);
        orders.push(order);
        const overThreshold =
          cs.seller.shipping._tag === 'Threshold' && cents(order.subtotal) >= cents(cs.seller.shipping.threshold);
        sellerOrders.push({ sellerIdx: sIdx, order, groupUnits: gu, overThreshold });
      }
      out = { plan: assemblePlan(orders, fixedShortfall, 'feasible'), sellerOrders };
    },
  );
  return out;
}

/**
 * Solves a standalone Restricted Master MIP over the active DW columns.
 * Runs in a separate `withModel` instance so the persistent Master LP keeps its hot simplex basis.
 */
function solveRmpMip(
  highs: Highs,
  dwCols: readonly DWColumn[],
  getColOrder: (col: DWColumn) => PlanOrder,
  requirements: readonly Requirement[],
  need: readonly number[],
  fixedShortfall: readonly Shortfall[],
  allowShortfall: boolean,
  maxPkgs: number,
  penalty: number,
  optTol: number,
  timeLimitSec: number,
): { obj: number; plan: Plan } | null {
  if (timeLimitSec <= 0.01 || dwCols.length === 0) return null;
  const R = requirements.length;
  const INF = highs.infinity;
  const { variableType, objectiveSense, solutionStatus } = highs.constants;

  // Map sellers present in dwCols to dense convexity rows.
  const sellerRow = new Map<number, number>();
  for (const col of dwCols) {
    if (!sellerRow.has(col.sellerIdx)) sellerRow.set(col.sellerIdx, R + 1 + sellerRow.size);
  }
  const nD = dwCols.length;
  const nM = allowShortfall ? R : 0;
  const numCols = nM + nD;
  const pkgRow = R;
  const numRows = R + 1 + sellerRow.size;

  const colCost = new Float64Array(numCols);
  const colLower = new Float64Array(numCols);
  const colUpper = new Float64Array(numCols);
  const integrality = new Int32Array(numCols).fill(variableType.integer);
  const rowLower = new Float64Array(numRows);
  const rowUpper = new Float64Array(numRows);

  for (let r = 0; r < R; r++) {
    rowLower[r] = need[r]!;
    rowUpper[r] = need[r]!;
  }
  rowLower[pkgRow] = 0;
  rowUpper[pkgRow] = maxPkgs;
  for (let row = R + 1; row < numRows; row++) {
    rowLower[row] = -INF;
    rowUpper[row] = 1;
  }

  let nnz = nM;
  for (const col of dwCols) nnz += col.reqUnits.length + 2;
  const starts = new Int32Array(numCols + 1);
  const indices = new Int32Array(nnz);
  const values = new Float64Array(nnz);

  let pos = 0;
  for (let r = 0; r < nM; r++) {
    colCost[r] = penalty;
    colLower[r] = 0;
    colUpper[r] = need[r]!;
    starts[r] = pos;
    indices[pos] = r;
    values[pos] = 1;
    pos++;
  }
  for (let k = 0; k < nD; k++) {
    const col = dwCols[k]!;
    const cIdx = nM + k;
    colCost[cIdx] = col.cost;
    colLower[cIdx] = 0;
    colUpper[cIdx] = 1;
    starts[cIdx] = pos;
    for (const [r, u] of col.reqUnits) {
      indices[pos] = r;
      values[pos] = u;
      pos++;
    }
    indices[pos] = pkgRow;
    values[pos] = 1;
    pos++;
    indices[pos] = sellerRow.get(col.sellerIdx)!;
    values[pos] = 1;
    pos++;
  }
  starts[numCols] = pos;

  let out: { obj: number; plan: Plan } | null = null;
  highs.withModel(
    {
      numCols,
      numRows,
      sense: objectiveSense.minimize,
      offset: 0,
      colCost,
      colLower,
      colUpper,
      rowLower,
      rowUpper,
      matrix: { format: 'csc', numRows, numCols, starts, indices, values },
      integrality,
    },
    (m) => {
      m.options.set({ output_flag: false, presolve: 'on', mip_rel_gap: 0.005, mip_abs_gap: optTol, time_limit: timeLimitSec });
      m.run();
      if (m.info.get('primal_solution_status') !== solutionStatus.feasible) return;
      const sol = m.getSolution().colValue;
      const orders: PlanOrder[] = [];
      for (let k = 0; k < nD; k++) {
        if (sol[nM + k]! > 0.5) orders.push(getColOrder(dwCols[k]!));
      }
      const shortfall: Shortfall[] = [...fixedShortfall];
      let missing = 0;
      for (let r = 0; r < nM; r++) {
        const miss = Math.round(sol[r]!);
        if (miss > 0) {
          missing += miss;
          shortfall.push({ requirementId: requirements[r]!.id, missing: miss });
        }
      }
      const plan = assemblePlan(orders, shortfall, 'feasible');
      out = { obj: plan.total + missing * penalty, plan };
    },
  );
  return out;
}

function withUnitBound(
  bc: BranchConstraints,
  sellerIdx: number,
  groupIdx: number,
  bound: readonly [number, number],
): BranchConstraints {
  const nextBySeller = new Map(bc.unitBoundsBySeller);
  const prevS = nextBySeller.get(sellerIdx);
  const nextS = prevS ? new Map(prevS) : new Map<number, readonly [number, number]>();
  nextS.set(groupIdx, bound);
  nextBySeller.set(sellerIdx, nextS);
  return { ...bc, unitBoundsBySeller: nextBySeller };
}

export function solveBranchAndPrice(
  highs: Highs,
  prepared: PreparedModel,
  timeLimitSec: number,
  callbacks: BnpCallbacks,
): BnpOutcome {
  const startedMs = performance.now();
  const elapsedSec = () => (performance.now() - startedMs) / 1000;
  const remainingSec = () => Math.max(0, timeLimitSec - elapsedSec());

  const { requirements, need, fixedShortfall, allowShortfall, maxPackages, penalty, startPlan } = prepared;
  const R = requirements.length;

  // Trivial case: nothing left to buy (all requirements already fixed as shortfall or maxPackages === 0).
  if (R === 0) {
    return { _tag: 'Plan', plan: assemblePlan([], fixedShortfall, 'optimal') };
  }

  const fixedMissingTotal = fixedShortfall.reduce((s, f) => s + f.missing, 0);
  const planObjective = (plan: Plan) => {
    const planMissing = plan.shortfall.reduce((s, f) => s + f.missing, 0);
    return plan.total + Math.max(0, planMissing - fixedMissingTotal) * penalty;
  };

  let bestPlan: Plan | null = startPlan;
  let bestObj = startPlan ? planObjective(startPlan) : Infinity;

  // Respect timeLimitSec <= 0 immediately (e.g. resuming from a start plan with no search time).
  if (timeLimitSec <= 0) {
    return bestPlan ? { _tag: 'Plan', plan: { ...bestPlan, status: 'feasible' } } : { _tag: 'NoPlan' };
  }

  const exactCents = checkAllExactCents(prepared);
  const optTol = exactCents ? 0.005 : 1e-5;
  const compiled = prepared.sellers.map((ps, idx) => compileSeller(idx, ps.seller, ps.groups, need));
  const S = compiled.length;
  const sellerIdxById = new Map(compiled.map((cs) => [cs.seller.sellerId, cs.idx]));
  const reqIdxById = new Map(requirements.map((r, k) => [r.id, k]));

  // Shared requirement -> seller/group index for greedy and primal heuristics.
  const byReq: Array<Array<{ s: number; g: number }>> = Array.from({ length: R }, () => []);
  for (const cs of compiled) {
    for (let g = 0; g < cs.groups.length; g++) byReq[cs.groups[g]!.reqIdx]!.push({ s: cs.idx, g });
  }
  const rarestReqOrder = Array.from({ length: R }, (_, r) => r).sort((a, b) => byReq[a]!.length - byReq[b]!.length);

  const priceSeller = (
    cs: CompiledSeller,
    pi: Float64Array,
    cutoff: number,
    threshFix: 0 | 1 | undefined,
    sellerUnitBounds: Map<number, readonly [number, number]> | null,
    needOrder: boolean,
  ): PricingOrder | null => {
    const { seller, groups } = cs;
    const isThresh = seller.shipping._tag === 'Threshold';
    const under = isThresh ? seller.shipping.under : seller.shipping.price;
    const over = isThresh ? seller.shipping.over : under;

    if (threshFix === 1 && !isThresh) return null;

    // Instant unconstrained lower bound filter when no branching constraints apply to this seller.
    if (!sellerUnitBounds && threshFix === undefined) {
      let sumNeg = 0;
      let bestSingle = Infinity;
      let any = false;
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g]!;
        const pr = pi[grp.reqIdx]!;
        for (let c = 0; c < grp.cheapPrices.length; c++) {
          const diff = grp.cheapPrices[c]! - pr;
          if (diff < 0) {
            sumNeg += diff;
            any = true;
          } else {
            if (diff < bestSingle) bestSingle = diff;
            break;
          }
        }
      }
      if (over + (any ? sumNeg : bestSingle) >= cutoff) return null;
    }

    let minUs: Int32Array | null = null;
    let maxUs: Int32Array | null = null;
    if (sellerUnitBounds) {
      minUs = new Int32Array(groups.length);
      maxUs = new Int32Array(groups.length);
      let totalMaxU = 0;
      for (let g = 0; g < groups.length; g++) {
        const cap = groups[g]!.cheapPrices.length;
        const b = sellerUnitBounds.get(g);
        const lo = b ? Math.max(0, b[0]) : 0;
        const hi = b ? Math.min(cap, b[1]) : cap;
        if (lo > hi) return null;
        minUs[g] = lo;
        maxUs[g] = hi;
        totalMaxU += hi;
      }
      if (totalMaxU === 0) return null;
    }

    let underDiff = Infinity;
    let underSubFloat = 0;
    let underSubCents = 0;
    let underUnits: Int32Array | null = null;
    const T = isThresh ? seller.shipping.threshold : 0;
    const TCents = isThresh ? cents(T) : 0;

    if (threshFix !== 1) {
      underDiff = under;
      let bestExtraDiff = Infinity;
      let bestExtraG = -1;
      let totalTaken = 0;
      if (needOrder) underUnits = new Int32Array(groups.length);
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g]!;
        const pr = pi[grp.reqIdx]!;
        const lo = minUs ? minUs[g]! : 0;
        const hi = maxUs ? maxUs[g]! : grp.cheapPrices.length;
        let cnt = 0;
        for (let c = 0; c < hi; c++) {
          const p = grp.cheapPrices[c]!;
          const diff = p - pr;
          if (c < lo || diff < 0) {
            underDiff += diff;
            underSubFloat += p;
            underSubCents += grp.cheapCents[c]!;
            cnt++;
          } else {
            if (diff < bestExtraDiff) {
              bestExtraDiff = diff;
              bestExtraG = g;
            }
            break;
          }
        }
        if (underUnits) underUnits[g] = cnt;
        totalTaken += cnt;
      }
      if (totalTaken === 0) {
        if (bestExtraG === -1) return null;
        const grp = groups[bestExtraG]!;
        const p = grp.cheapPrices[0]!;
        underDiff += p - pi[grp.reqIdx]!;
        underSubFloat += p;
        underSubCents += grp.cheapCents[0]!;
        if (underUnits) underUnits[bestExtraG] = 1;
      }

      const buildUnderResult = (lb: number, overThreshold: boolean, forceShip?: number): PricingOrder => {
        if (!needOrder) {
          return { lb, cost: Infinity, units: new Int32Array(0), overThreshold, bucketTakes: null };
        }
        const rawSub = cs.exactCents ? underSubCents / 100 : underSubFloat;
        const ship = forceShip ?? (overThreshold ? over : under);
        return { lb, cost: rawSub + ship, units: underUnits!, overThreshold, bucketTakes: null };
      };

      // In the z_s = 0 branch, seller pays `under` shipping unconditionally (any subtotal >= T is strictly dominated by z_s = 1).
      if (threshFix === 0 || !isThresh) {
        return underDiff < cutoff ? buildUnderResult(underDiff, false, under) : null;
      }
      const reachedT = cs.exactCents ? underSubCents >= TCents : underSubFloat >= T - EPS;
      if (reachedT) {
        const lb = underDiff - under + over;
        return lb < cutoff ? buildUnderResult(lb, true, over) : null;
      }
    }

    const canReachT = isThresh && (cs.exactCents ? cs.maxSubCents >= TCents : cs.maxSubFloat >= T - EPS);
    const fallbackUnder = (): PricingOrder | null => {
      if (threshFix === 1 || underDiff >= cutoff) return null;
      if (!needOrder) {
        return { lb: underDiff, cost: Infinity, units: new Int32Array(0), overThreshold: false, bucketTakes: null };
      }
      const rawSub = cs.exactCents ? underSubCents / 100 : underSubFloat;
      return { lb: underDiff, cost: rawSub + under, units: underUnits!, overThreshold: false, bucketTakes: null };
    };

    if (!canReachT) return fallbackUnder();

    const bound = Math.min(cutoff, underDiff);
    // Bound-aware O(k log k) fractional-knapsack lower bound skips DP/MIP on >98% of threshold sellers (constrained or not).
    if (fastOverThresholdLB(cs, pi, minUs, maxUs) >= bound - 1e-9) {
      return fallbackUnder();
    }

    if (!cs.useMipPricer) {
      const costLimit = Number.isFinite(bound) ? bound - over + 1e-9 : Infinity;
      const dpRes = priceOverThresholdParetoDP(cs, pi, minUs, maxUs, TCents, over, costLimit, needOrder);
      if (dpRes === 'none') return fallbackUnder();
      if (dpRes !== 'overflow') {
        if (dpRes.lb < underDiff) return dpRes.lb < cutoff ? dpRes : null;
        return fallbackUnder();
      }
    }

    const mipRes = priceOverThresholdWithMIP(highs, cs, pi, minUs, maxUs);
    if (mipRes && mipRes.lb < underDiff) return mipRes.lb < cutoff ? mipRes : null;
    return fallbackUnder();
  };

  // Persistent Master LP in HiGHS (stays continuous forever so dual-simplex basis stays hot).
  const INF = highs.infinity;
  const { modelStatus } = highs.constants;
  const master: Model = highs.createModel();
  try {
    master.options.set({ output_flag: false, presolve: 'off', time_limit: Math.max(60, timeLimitSec + 10) });

    const totalNeed = need.reduce((s, q) => s + q, 0);
    const initMaxPkgs = Math.min(totalNeed, maxPackages ?? totalNeed);
    const forcedArtCost = penalty * (totalNeed + 2);

    // Rows 0..R-1: demand equality; Row R: package count; Rows R+1..: seller convexity.
    const pkgRow = R;
    const sellerRowBase = R + 1;
    for (let r = 0; r < R; r++) master.addRow(need[r]!, need[r]!, { indices: [], values: [] });
    master.addRow(0, initMaxPkgs, { indices: [], values: [] });

    // Columns 0..R-1: shortfall `m_r`; Column R: `pkgRow` lower-bound artificial slack.
    for (let r = 0; r < R; r++) master.addCol(penalty, 0, need[r]!, { indices: [r], values: [1] });
    const pkgArtCol = R;
    master.addCol(forcedArtCost, 0, INF, { indices: [pkgRow], values: [1] });
    let nextMasterCol = R + 1;

    const dwCols: DWColumn[] = [];
    const colsBySeller: DWColumn[][] = Array.from({ length: S }, () => []);
    const sellerMasterRow = new Map<number, number>();
    const sellerArtCol = new Map<number, number>();
    const colSeen = new Set<string>();

    // Lazy PlanOrder materializer: only builds PlanItem[] for columns selected in an integer solution.
    const getColOrder = (col: DWColumn): PlanOrder => {
      if (col.order !== null) return col.order;
      const cs = compiled[col.sellerIdx]!;
      const items: PlanItem[] = [];
      let rawSub = 0;
      for (let g = 0; g < cs.groups.length; g++) {
        const u = col.groupUnits[g]!;
        if (u <= 0) continue;
        const grp = cs.groups[g]!;
        const reqId = requirements[grp.reqIdx]!.id;
        const takes = col.bucketTakes ? col.bucketTakes[g] : null;
        if (takes && takes.length > 0) rawSub += materializeBuckets(grp, reqId, takes, items);
        else rawSub += materializeCheapest(grp, reqId, u, items);
      }
      const sh = cs.seller.shipping;
      const forceShip = sh._tag === 'Threshold' ? (col.overThreshold ? sh.over : sh.under) : sh.price;
      col.order = buildPlanOrder(cs.seller, items, rawSub, forceShip);
      return col.order;
    };

    // Track current master column and row bounds so B&B nodes only push diffs.
    const curLower: number[] = Array.from({ length: nextMasterCol }, () => 0);
    const curUpper: number[] = [...need, INF];
    const curFixedRows = new Set<number>();
    let curMinPkgs = 0;
    let curMaxPkgs = initMaxPkgs;
    let prevBC: BranchConstraints | null = null;

    const ensureSellerRow = (s: number): number => {
      let sRow = sellerMasterRow.get(s);
      if (sRow === undefined) {
        sRow = sellerRowBase + sellerMasterRow.size;
        sellerMasterRow.set(s, sRow);
        master.addRow(-INF, 1, { indices: [], values: [] });
        // Artificial slack enabled only when seller `s` is branched ON (`fix === 1`), preventing premature LP infeasibility.
        const artCol = nextMasterCol++;
        master.addCol(forcedArtCost, 0, 0, { indices: [sRow], values: [1] });
        sellerArtCol.set(s, artCol);
        curLower.push(0);
        curUpper.push(0);
      }
      return sRow;
    };

    interface PendingCol {
      readonly s: number;
      readonly cost: number;
      readonly overThreshold: boolean;
      readonly groupUnits: Int32Array;
      readonly reqUnits: ReadonlyArray<readonly [number, number]>;
      readonly bucketTakes: SellerBucketTakes | null;
      readonly order: PlanOrder | null;
    }

    const addColumnsBatch = (
      items: ReadonlyArray<{
        readonly s: number;
        readonly groupUnits: Int32Array;
        readonly overThreshold: boolean;
        readonly cost: number;
        readonly bucketTakes: SellerBucketTakes | null;
        readonly order: PlanOrder | null;
      }>,
    ): number => {
      const toAdd: PendingCol[] = [];
      let totalNnz = 0;

      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        const cs = compiled[it.s]!;
        const reqUnits: Array<[number, number]> = [];
        for (let g = 0; g < cs.groups.length; g++) {
          const u = it.groupUnits[g]!;
          if (u > 0) reqUnits.push([cs.groups[g]!.reqIdx, u]);
        }
        if (reqUnits.length === 0) continue;
        const costKey = exactCents ? String(cents(it.cost)) : it.cost.toFixed(6);
        const key = `${it.s}|${it.overThreshold ? 1 : 0}|${reqUnits.map(([r, u]) => `${r}:${u}`).join(',')}|${costKey}`;
        if (colSeen.has(key)) continue;
        colSeen.add(key);
        toAdd.push({
          s: it.s,
          cost: it.cost,
          overThreshold: it.overThreshold,
          groupUnits: it.groupUnits,
          reqUnits,
          bucketTakes: it.bucketTakes,
          order: it.order,
        });
        totalNnz += reqUnits.length + 2;
      }

      const nBatch = toAdd.length;
      if (nBatch === 0) return 0;

      // Ensure all convexity rows exist before packing CSC matrix so numRows is final.
      const sRows = new Int32Array(nBatch);
      for (let i = 0; i < nBatch; i++) sRows[i] = ensureSellerRow(toAdd[i]!.s);

      const numRows = sellerRowBase + sellerMasterRow.size;
      const costArr = new Float64Array(nBatch);
      const lowerArr = new Float64Array(nBatch);
      const upperArr = new Float64Array(nBatch).fill(1);
      const starts = new Int32Array(nBatch + 1);
      const indices = new Int32Array(totalNnz);
      const values = new Float64Array(totalNnz);

      let pos = 0;
      for (let i = 0; i < nBatch; i++) {
        const p = toAdd[i]!;
        costArr[i] = p.cost;
        starts[i] = pos;
        for (let j = 0; j < p.reqUnits.length; j++) {
          const [r, u] = p.reqUnits[j]!;
          indices[pos] = r;
          values[pos] = u;
          pos++;
        }
        indices[pos] = pkgRow;
        values[pos] = 1;
        pos++;
        indices[pos] = sRows[i]!;
        values[pos] = 1;
        pos++;
      }
      starts[nBatch] = pos;

      master.addCols({
        cost: costArr,
        lower: lowerArr,
        upper: upperArr,
        matrix: { format: 'csc', numRows, numCols: nBatch, starts, indices, values },
      });

      for (let i = 0; i < nBatch; i++) {
        const p = toAdd[i]!;
        const colIdx = nextMasterCol++;
        curLower.push(0);
        curUpper.push(1);
        const col: DWColumn = {
          colIdx,
          sellerIdx: p.s,
          cost: p.cost,
          overThreshold: p.overThreshold,
          groupUnits: p.groupUnits,
          reqUnits: p.reqUnits,
          bucketTakes: p.bucketTakes,
          order: p.order,
        };
        dwCols.push(col);
        colsBySeller[p.s]!.push(col);
      }

      return nBatch;
    };

    const seedSellerOrders = (sellerOrders: readonly SellerOrderSeed[]) => {
      if (sellerOrders.length === 0) return 0;
      return addColumnsBatch(
        sellerOrders.map((so) => ({
          s: so.sellerIdx,
          groupUnits: so.groupUnits,
          overThreshold: so.overThreshold,
          cost: money(so.order.subtotal + so.order.shipping),
          bucketTakes: null,
          order: so.order,
        })),
      );
    };

    const colCompatible = (col: DWColumn, bc: BranchConstraints): boolean => {
      if (bc.sellerFix.get(col.sellerIdx) === -1) return false;
      const tf = bc.threshFix.get(col.sellerIdx);
      if (tf !== undefined && (col.overThreshold ? 1 : 0) !== tf) return false;
      const sBounds = bc.unitBoundsBySeller.get(col.sellerIdx);
      if (sBounds) {
        for (const [g, b] of sBounds) {
          const u = col.groupUnits[g]!;
          if (u < b[0] || u > b[1]) return false;
        }
      }
      return true;
    };

    // Progress reporting helpers.
    const dollars = (v: number) => (Number.isFinite(v) && v < penalty ? v : null);
    let lastReportSec = -Infinity;
    let globalFloor = -Infinity;
    const emitProgress = (force = false) => {
      const nowSec = elapsedSec();
      if (!force && nowSec - lastReportSec < REPORT_INTERVAL_SEC) return;
      lastReportSec = nowSec;
      callbacks.onProgress(nowSec, dollars(bestObj), dollars(globalFloor));
    };
    const updateIncumbent = (plan: Plan, obj: number) => {
      if (obj < bestObj - 1e-6) {
        bestObj = obj;
        bestPlan = plan;
        callbacks.onIncumbent(plan);
        emitProgress(true);
        return true;
      }
      return false;
    };

    // Seed validated `startPlan` orders as columns when their sellers survived dominance reductions.
    if (startPlan) {
      const startSeeds: SellerOrderSeed[] = [];
      for (const order of startPlan.orders) {
        const sIdx = sellerIdxById.get(order.seller.sellerId);
        if (sIdx === undefined) continue;
        const cs = compiled[sIdx]!;
        const groupIdxByReq = new Map(cs.groups.map((g, gi) => [g.reqIdx, gi]));
        const gu = new Int32Array(cs.groups.length);
        let ok = true;
        for (const it of order.items) {
          const rIdx = reqIdxById.get(it.requirementId);
          const gIdx = rIdx !== undefined ? groupIdxByReq.get(rIdx) : undefined;
          if (gIdx === undefined) {
            ok = false;
            break;
          }
          gu[gIdx] = gu[gIdx]! + it.quantity;
        }
        if (ok) {
          const overT = cs.seller.shipping._tag === 'Threshold' && cents(order.subtotal) >= cents(cs.seller.shipping.threshold);
          startSeeds.push({ sellerIdx: sIdx, order, groupUnits: gu, overThreshold: overT });
        }
      }
      seedSellerOrders(startSeeds);
    }

    // Seed an instant 2ms greedy plan so Master LP starts feasible and UI gets an immediate incumbent.
    const g0Assign = fastGreedyAssign(compiled, byReq, rarestReqOrder, need, maxPackages, new Set(), 0);
    if (g0Assign) {
      const g0 = materializeAssign(g0Assign, compiled, requirements, fixedShortfall);
      updateIncumbent(g0.plan, g0.plan.total);
      seedSellerOrders(g0.sellerOrders);
    }

    let activeSellers = Array.from({ length: S }, (_, s) => s);
    let activeSellerSet: Set<number> | null = null;
    const getActiveSellerSet = (): ReadonlySet<number> | null => activeSellerSet;

    // Incremental branch bound application: O(changed sellers + changed rows) instead of scanning all dwCols.
    const applyBranchBounds = (bc: BranchConstraints) => {
      if (curMinPkgs !== bc.minPkgs || curMaxPkgs !== bc.maxPkgs) {
        master.changeRowBounds(pkgRow, bc.minPkgs, bc.maxPkgs);
        curMinPkgs = bc.minPkgs;
        curMaxPkgs = bc.maxPkgs;
      }

      const changes: Array<[number, number, number]> = [];
      const setColBound = (c: number, lo: number, hi: number) => {
        if (curLower[c] !== lo || curUpper[c] !== hi) {
          curLower[c] = lo;
          curUpper[c] = hi;
          changes.push([c, lo, hi]);
        }
      };

      setColBound(pkgArtCol, 0, bc.minPkgs > 0 ? INF : 0);

      if (prevBC === null) {
        for (let r = 0; r < R; r++) {
          const mb = bc.mBounds.get(r);
          setColBound(r, mb ? mb[0] : 0, mb ? mb[1] : need[r]!);
        }
      } else {
        for (const r of prevBC.mBounds.keys()) {
          const mb = bc.mBounds.get(r);
          setColBound(r, mb ? mb[0] : 0, mb ? mb[1] : need[r]!);
        }
        for (const [r, mb] of bc.mBounds) {
          if (!prevBC.mBounds.has(r)) setColBound(r, mb[0], mb[1]);
        }
      }

      const affectedSellers = new Set<number>();
      for (const s of bc.sellerFix.keys()) affectedSellers.add(s);
      for (const s of bc.threshFix.keys()) affectedSellers.add(s);
      for (const s of bc.unitBoundsBySeller.keys()) affectedSellers.add(s);
      if (prevBC !== null) {
        for (const s of prevBC.sellerFix.keys()) affectedSellers.add(s);
        for (const s of prevBC.threshFix.keys()) affectedSellers.add(s);
        for (const s of prevBC.unitBoundsBySeller.keys()) affectedSellers.add(s);
      }

      for (const s of affectedSellers) {
        const isFixed = bc.sellerFix.get(s) === 1;
        if (isFixed && !sellerMasterRow.has(s)) ensureSellerRow(s);
        const sRow = sellerMasterRow.get(s);
        if (sRow !== undefined) {
          if (isFixed !== curFixedRows.has(s)) {
            master.changeRowBounds(sRow, isFixed ? 1 : -INF, 1);
            if (isFixed) curFixedRows.add(s);
            else curFixedRows.delete(s);
          }
          setColBound(sellerArtCol.get(s)!, 0, isFixed ? 1 : 0);
        }
        const sCols = colsBySeller[s]!;
        for (let k = 0; k < sCols.length; k++) {
          const col = sCols[k]!;
          setColBound(col.colIdx, 0, colCompatible(col, bc) ? 1 : 0);
        }
      }

      if (changes.length > 0) {
        changes.sort((a, b) => a[0] - b[0]);
        const idxArr = new Int32Array(changes.length);
        const loArr = new Float64Array(changes.length);
        const hiArr = new Float64Array(changes.length);
        for (let i = 0; i < changes.length; i++) {
          const [c, lo, hi] = changes[i]!;
          idxArr[i] = c;
          loArr[i] = lo;
          hiArr[i] = hi;
        }
        master.changeColsBounds({ kind: 'set', indices: idxArr }, loArr, hiArr);
      }

      prevBC = bc;
    };

    const solveNodeLP = (bc: BranchConstraints, isRoot = false) => {
      applyBranchBounds(bc);
      const pi = new Float64Array(R);
      let bestLagLB = -Infinity;
      let muPkg = 0;
      let converged = false;
      let lastSol: Solution | null = null;
      let lastLpObj = Infinity;

      const maxIter = isRoot ? Math.max(400, R * 20) : 200;
      const maxAdd = isRoot ? Math.max(40, Math.min(160, R * 2)) : 40;

      for (let iter = 0; iter < maxIter; iter++) {
        if (remainingSec() <= 0) break;
        master.run();
        if (master.getModelStatus() !== modelStatus.optimal) {
          return { feasible: false, converged: false, lb: Infinity, lpObj: Infinity, colValue: new Float64Array(0), pi, muPkg: 0 };
        }
        const sol = master.getSolution();
        lastSol = sol;
        lastLpObj = master.getObjectiveValue();
        const rowDual = sol.rowDual;
        for (let r = 0; r < R; r++) pi[r] = rowDual[r]!;
        muPkg = rowDual[pkgRow]!;

        let lagL = 0;
        for (let r = 0; r < R; r++) lagL += pi[r]! * need[r]!;
        lagL += muPkg >= 0 ? muPkg * bc.minPkgs : muPkg * bc.maxPkgs;
        for (let r = 0; r < R; r++) {
          const mb = bc.mBounds.get(r);
          const lo = mb ? mb[0] : 0;
          const hi = mb ? mb[1] : need[r]!;
          const rcM = penalty - pi[r]!;
          lagL += rcM >= 0 ? rcM * lo : rcM * hi;
        }

        const candidates: Array<{ s: number; res: PricingOrder; redCost: number }> = [];
        let infeasibleForced = false;

        for (let idx = 0; idx < activeSellers.length; idx++) {
          const s = activeSellers[idx]!;
          const fix = bc.sellerFix.get(s);
          if (fix === -1) continue;
          const sRow = sellerMasterRow.get(s);
          const sigma = sRow !== undefined ? rowDual[sRow]! : 0;
          const tf = bc.threshFix.get(s);
          const ub = bc.unitBoundsBySeller.get(s) ?? null;
          const cutoff = fix === 1 ? INF : Math.max(muPkg, muPkg + sigma) + 1e-4;
          const res = priceSeller(compiled[s]!, pi, cutoff, tf, ub, true);
          if (!res) {
            if (fix === 1) {
              infeasibleForced = true;
              break;
            }
            continue;
          }
          const adjLB = res.lb - muPkg;
          if (fix === 1) lagL += adjLB;
          else if (adjLB < 0) lagL += adjLB;

          const redCost = res.lb - muPkg - sigma;
          if (redCost < -1e-5) candidates.push({ s, res, redCost });
        }

        if (infeasibleForced) {
          return { feasible: false, converged: true, lb: Infinity, lpObj: Infinity, colValue: new Float64Array(0), pi, muPkg };
        }
        if (lagL > bestLagLB) bestLagLB = lagL;

        if (isRoot && bestLagLB > globalFloor) globalFloor = bestLagLB;
        emitProgress();

        // Exact Lagrangian CG early-exit: node (or root) is already proven >= bestObj - optTol.
        if (bestPlan !== null && bestLagLB >= bestObj - optTol) {
          return { feasible: true, converged: false, lb: bestLagLB, lpObj: bestLagLB, colValue: sol.colValue, pi, muPkg };
        }

        if (candidates.length === 0) {
          converged = true;
          break;
        }

        candidates.sort((a, b) => a.redCost - b.redCost);
        const batch = candidates.slice(0, maxAdd).map((c) => ({
          s: c.s,
          groupUnits: c.res.units,
          overThreshold: c.res.overThreshold,
          cost: c.res.cost,
          bucketTakes: c.res.bucketTakes,
          order: null,
        }));
        const added = addColumnsBatch(batch);
        if (added === 0) {
          converged = true;
          break;
        }
      }

      if (!lastSol) {
        return { feasible: false, converged: false, lb: bestLagLB, lpObj: Infinity, colValue: new Float64Array(0), pi, muPkg };
      }
      const colVal = lastSol.colValue;
      if (colVal[pkgArtCol]! > 1e-5) {
        return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: colVal, pi, muPkg };
      }
      for (const artCol of sellerArtCol.values()) {
        if (artCol < colVal.length && colVal[artCol]! > 1e-5) {
          return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: colVal, pi, muPkg };
        }
      }
      if (!allowShortfall) {
        for (let r = 0; r < R; r++) {
          if (colVal[r]! > 1e-5) {
            return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: colVal, pi, muPkg };
          }
        }
      }
      const lb = converged ? Math.max(bestLagLB, lastLpObj - 1e-6) : bestLagLB;
      return { feasible: true, converged, lb, lpObj: lastLpObj, colValue: colVal, pi, muPkg };
    };

    // Step 1: Solve Root Dantzig-Wolfe LP.
    const emptyBC: BranchConstraints = {
      minPkgs: 0,
      maxPkgs: initMaxPkgs,
      sellerFix: new Map(),
      threshFix: new Map(),
      unitBoundsBySeller: new Map(),
      mBounds: new Map(),
    };
    const root = solveNodeLP(emptyBC, true);
    if (root.feasible) {
      globalFloor = Math.max(globalFloor, root.lb);
      emitProgress(true);
      // If root Lagrangian LB already matches incumbent within optTol, we have proven global optimality!
      if (bestPlan && root.lb >= bestObj - optTol) {
        return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
      }
    }
    if (remainingSec() <= 0) {
      return bestPlan ? { _tag: 'Plan', plan: { ...bestPlan, status: 'feasible' } } : { _tag: 'NoPlan' };
    }
    if (!root.feasible) {
      return bestPlan ? { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } } : { _tag: 'NoPlan' };
    }

    // Step 2: 4 fast LP-guided greedy restarts + local search + standalone root RMP MIP.
    const rootUsedSellers = new Set<number>();
    for (let k = 0; k < dwCols.length; k++) {
      const col = dwCols[k]!;
      const v = col.colIdx < root.colValue.length ? root.colValue[col.colIdx]! : 0;
      if (v > 1e-5) rootUsedSellers.add(col.sellerIdx);
    }

    const piDescReqOrder = Array.from({ length: R }, (_, r) => r).sort((a, b) => root.pi[b]! - root.pi[a]!);
    const greedyConfigs: ReadonlyArray<readonly [readonly number[], number]> = [
      [rarestReqOrder, -0.35],
      [piDescReqOrder, -0.35],
      [piDescReqOrder, 0],
      [rarestReqOrder, -0.75],
    ];

    let bestGreedyAssign: Map<number, Int32Array> | null = null;
    let bestGreedyCost = Infinity;
    for (let gi = 0; gi < greedyConfigs.length; gi++) {
      const [order, bonus] = greedyConfigs[gi]!;
      const assign = fastGreedyAssign(compiled, byReq, order, need, maxPackages, rootUsedSellers, bonus);
      if (!assign) continue;
      let total = 0;
      for (const [s, gu] of assign) total += evalSellerAssign(compiled[s]!, gu).cost;
      if (total < bestGreedyCost) {
        bestGreedyCost = total;
        bestGreedyAssign = assign;
      }
      const mat = materializeAssign(assign, compiled, requirements, fixedShortfall);
      updateIncumbent(mat.plan, mat.plan.total);
      seedSellerOrders(mat.sellerOrders);
    }

    if (bestGreedyAssign) {
      localSearchAssign(bestGreedyAssign, compiled, R, 8);
      const lsMat = materializeAssign(bestGreedyAssign, compiled, requirements, fixedShortfall);
      updateIncumbent(lsMat.plan, lsMat.plan.total);
      seedSellerOrders(lsMat.sellerOrders);
    }

    if (bestPlan && root.lb >= bestObj - optTol) {
      return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
    }

    const rmp0 = solveRmpMip(
      highs,
      dwCols,
      getColOrder,
      requirements,
      need,
      fixedShortfall,
      allowShortfall,
      initMaxPkgs,
      penalty,
      optTol,
      Math.min(R <= 15 ? 0.05 : 0.25, remainingSec() * 0.15),
    );
    if (rmp0) updateIncumbent(rmp0.plan, rmp0.obj);

    if (bestPlan && root.lb >= bestObj - optTol) {
      return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
    }

    // Step 3: Exact Lagrangian seller pruning using root duals.
    const rootDeltas = new Float64Array(S).fill(Infinity);
    const cmpRootDelta = (a: number, b: number) => {
      const da = rootDeltas[a]!;
      const db = rootDeltas[b]!;
      if (da === db) return a - b;
      return da < db ? -1 : 1;
    };
    const pruneActive = () => {
      if (!root.converged || !Number.isFinite(bestObj)) return;
      const gap = bestObj - root.lb;
      const nextActive: number[] = [];
      for (let idx = 0; idx < activeSellers.length; idx++) {
        const s = activeSellers[idx]!;
        let d = rootDeltas[s]!;
        if (d === Infinity) {
          const res = priceSeller(compiled[s]!, root.pi, gap + root.muPkg + 1e-4, undefined, null, false);
          d = res ? res.lb - root.muPkg : Infinity;
          if (d < Infinity) rootDeltas[s] = d;
        }
        if (d <= gap + 1e-4) nextActive.push(s);
      }
      activeSellers = nextActive;
      activeSellerSet = new Set(nextActive);
    };
    pruneActive();

    // Helper: reconstruct an assign map from a full-coverage Plan (for local-search / swap polish).
    const planToAssign = (plan: Plan): Map<number, Int32Array> | null => {
      const planMissing = plan.shortfall.reduce((s, f) => s + f.missing, 0);
      if (planMissing > fixedMissingTotal) return null;
      const assign = new Map<number, Int32Array>();
      for (const o of plan.orders) {
        const sIdx = sellerIdxById.get(o.seller.sellerId);
        if (sIdx === undefined) return null;
        const cs = compiled[sIdx]!;
        const gu = new Int32Array(cs.groups.length);
        for (const it of o.items) {
          const rIdx = reqIdxById.get(it.requirementId);
          if (rIdx === undefined) return null;
          let gIdx = -1;
          for (let g = 0; g < cs.groups.length; g++) {
            if (cs.groups[g]!.reqIdx === rIdx) {
              gIdx = g;
              break;
            }
          }
          if (gIdx < 0) return null;
          gu[gIdx] = gu[gIdx]! + it.quantity;
        }
        assign.set(sIdx, gu);
      }
      return assign;
    };

    // Bounded 1-for-1 seller swap against top-20 `rootDeltas` sellers + local search polish.
    if (bestPlan && bestObj - root.lb > optTol && !allowShortfall && remainingSec() > 0.2) {
      const swapAssign = planToAssign(bestPlan) ?? bestGreedyAssign;
      if (swapAssign) {
        const top20Cands = [...activeSellers]
          .filter((s) => !swapAssign.has(s) && rootDeltas[s]! < Infinity)
          .sort(cmpRootDelta)
          .slice(0, 20);
        if (top20Cands.length > 0 && swapSellersAssign(swapAssign, compiled, R, top20Cands)) {
          const swapMat = materializeAssign(swapAssign, compiled, requirements, fixedShortfall);
          if (updateIncumbent(swapMat.plan, swapMat.plan.total)) {
            seedSellerOrders(swapMat.sellerOrders);
            pruneActive();
          }
        }
      }
    }

    if (bestPlan && root.lb >= bestObj - optTol) {
      return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
    }

    // Adaptive Top-K seller compact MIP when root gap is still wide.
    const runTopK =
      !allowShortfall &&
      remainingSec() > 0.3 &&
      (R <= 15
        ? bestObj - root.lb > 0.75 && activeSellers.length > 150
        : bestObj - root.lb > 0.5 && activeSellers.length > 30);

    if (runTopK) {
      const K = R <= 15 ? 14 : Math.min(55, Math.max(25, R + 12));
      const topKTimeLimit = Math.min(R <= 15 ? 0.06 : 1.0, remainingSec() * 0.15);
      const topSet = new Set<number>();
      if (bestPlan) {
        for (const o of bestPlan.orders) {
          const sIdx = sellerIdxById.get(o.seller.sellerId);
          if (sIdx !== undefined) topSet.add(sIdx);
        }
      }
      const curActiveSet = getActiveSellerSet();
      for (const s of rootUsedSellers) {
        if (topSet.size >= K) break;
        if (!curActiveSet || curActiveSet.has(s)) topSet.add(s);
      }
      const sortedActive = [...activeSellers].sort(cmpRootDelta);
      for (const s of sortedActive) {
        if (topSet.size >= K) break;
        topSet.add(s);
      }
      const subRes = solveTopKSellersMIP(
        highs,
        compiled,
        requirements,
        need,
        fixedShortfall,
        maxPackages,
        [...topSet],
        topKTimeLimit,
      );
      if (subRes && updateIncumbent(subRes.plan, subRes.plan.total)) {
        seedSellerOrders(subRes.sellerOrders);
        pruneActive();
      }
    }

    if (bestPlan && root.lb >= bestObj - optTol) {
      return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
    }

    // Fast Root LNS (destroy-and-repair 2–4 worst packages via tiny sub-MIP) for larger carts.
    if (
      R >= 15 &&
      bestObj - root.lb > 0.5 &&
      bestPlan &&
      bestPlan.orders.length >= 3 &&
      !allowShortfall &&
      remainingSec() > 1.5
    ) {
      const triedMasks = new Set<string>();
      for (let lnsIter = 0; lnsIter < 3; lnsIter++) {
        if (remainingSec() <= 0.5 || !bestPlan || bestPlan.orders.length < 3 || bestObj - root.lb <= optTol) break;

        const curOrders = bestPlan.orders;
        const scored = curOrders.map((o, idx) => {
          let dualVal = 0;
          let units = 0;
          for (const it of o.items) {
            const rIdx = reqIdxById.get(it.requirementId);
            if (rIdx !== undefined) dualVal += root.pi[rIdx]! * it.quantity;
            units += it.quantity;
          }
          const orderCost = o.subtotal + o.shipping;
          const shipRatio = o.shipping / Math.max(0.01, orderCost);
          const redCost = orderCost - dualVal;
          return { idx, o, shipRatio, redCost, units };
        });

        // Diversify destroy selection across iterations: shipping-ratio first, then root reduced cost.
        if (lnsIter === 0) {
          scored.sort((a, b) => (Math.abs(b.shipRatio - a.shipRatio) > 1e-6 ? b.shipRatio - a.shipRatio : b.redCost - a.redCost));
        } else {
          scored.sort((a, b) => b.redCost - a.redCost);
        }

        const kDestroy =
          lnsIter === 2
            ? Math.min(4, curOrders.length - 1)
            : Math.min(3, Math.max(2, Math.floor(curOrders.length / 2)));

        let chosen = scored.slice(0, kDestroy);
        let maskKey = chosen
          .map((c) => c.o.seller.sellerId)
          .sort((a, b) => a - b)
          .join(',');
        if (triedMasks.has(maskKey) && scored.length > kDestroy) {
          chosen = [scored[0]!, ...scored.slice(2, kDestroy + 1)];
          maskKey = chosen
            .map((c) => c.o.seller.sellerId)
            .sort((a, b) => a - b)
            .join(',');
        }
        if (triedMasks.has(maskKey)) continue;
        triedMasks.add(maskKey);

        const destroyIdxSet = new Set(chosen.map((c) => c.idx));
        const keptOrders: PlanOrder[] = [];
        const keptSellerIdxs = new Set<number>();
        const destroyedSellerIdxs: number[] = [];
        const freedNeed = new Array<number>(R).fill(0);

        for (let oi = 0; oi < curOrders.length; oi++) {
          const o = curOrders[oi]!;
          const sIdx = sellerIdxById.get(o.seller.sellerId);
          if (destroyIdxSet.has(oi)) {
            if (sIdx !== undefined) destroyedSellerIdxs.push(sIdx);
            for (const it of o.items) {
              const rIdx = reqIdxById.get(it.requirementId);
              if (rIdx !== undefined) freedNeed[rIdx] = freedNeed[rIdx]! + it.quantity;
            }
          } else {
            keptOrders.push(o);
            if (sIdx !== undefined) keptSellerIdxs.add(sIdx);
          }
        }

        const subMaxPkgs = maxPackages !== null ? Math.max(0, maxPackages - keptOrders.length) : null;
        if (subMaxPkgs === 0) continue;

        // Candidate sellers disjoint from keptOrders, covering freed requirements, sorted by rootDeltas.
        const candSet = new Set<number>(destroyedSellerIdxs);
        const sortedActive = [...activeSellers].sort(cmpRootDelta);
        for (let ai = 0; ai < sortedActive.length && candSet.size < 25; ai++) {
          const s = sortedActive[ai]!;
          if (keptSellerIdxs.has(s) || candSet.has(s)) continue;
          const cs = compiled[s]!;
          let coversFreed = false;
          for (let g = 0; g < cs.groups.length; g++) {
            if (freedNeed[cs.groups[g]!.reqIdx]! > 0) {
              coversFreed = true;
              break;
            }
          }
          if (coversFreed) candSet.add(s);
        }

        const lnsRes = solveTopKSellersMIP(
          highs,
          compiled,
          requirements,
          freedNeed,
          [],
          subMaxPkgs,
          [...candSet],
          Math.min(0.15, remainingSec() * 0.15),
        );
        if (lnsRes) {
          const combinedPlan = assemblePlan([...keptOrders, ...lnsRes.plan.orders], fixedShortfall, 'feasible');
          if (updateIncumbent(combinedPlan, combinedPlan.total)) {
            seedSellerOrders(lnsRes.sellerOrders);
            pruneActive();
          }
        }
      }
    }

    if (bestPlan && root.lb >= bestObj - optTol) {
      return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
    }

    // Step 4: Best-First Branch-and-Price!
    interface Node {
      readonly bc: BranchConstraints;
      readonly parentLB: number;
    }
    const heap = new MinHeap<Node>((n) => n.parentLB);
    heap.push({ bc: emptyBC, parentLB: root.lb });
    let nodesProcessed = 0;
    let rootDone = false;
    let timedOut = false;

    while (heap.size > 0) {
      if (remainingSec() <= 0) {
        timedOut = true;
        break;
      }
      const node = heap.pop()!;
      globalFloor = Math.max(globalFloor, node.parentLB);
      if (node.parentLB >= bestObj - optTol) {
        // Heap is ordered by parentLB, so every remaining node is also pruned!
        break;
      }

      emitProgress();
      nodesProcessed++;
      const res = !rootDone ? ((rootDone = true), root) : solveNodeLP(node.bc, false);
      if (remainingSec() <= 0) {
        timedOut = true;
        break;
      }
      if (!res.feasible || res.lb >= bestObj - optTol) continue;

      // Periodically re-solve the tiny standalone RMP MIP (filtered to activeSellers) to tighten UB & prune sellers early.
      if (nodesProcessed % 60 === 0 && bestObj - globalFloor > 0.05 && remainingSec() > 0.3) {
        const curActiveSet = getActiveSellerSet();
        const activeCols = curActiveSet ? dwCols.filter((c) => curActiveSet.has(c.sellerIdx)) : dwCols;
        const rmp = solveRmpMip(
          highs,
          activeCols,
          getColOrder,
          requirements,
          need,
          fixedShortfall,
          allowShortfall,
          initMaxPkgs,
          penalty,
          optTol,
          Math.min(R <= 15 ? 0.04 : 0.15, remainingSec() * 0.15),
        );
        if (rmp && updateIncumbent(rmp.plan, rmp.obj)) {
          pruneActive();
          if (res.lb >= bestObj - optTol) continue;
        }
      }

      // 0. Branch on fractional shortfall `m_r` (only when `allowShortfall` is true).
      if (allowShortfall) {
        let branchM = -1;
        let branchMVal = 0;
        let bestMFrac = 0;
        for (let r = 0; r < R; r++) {
          const v = res.colValue[r]!;
          const frac = Math.abs(v - Math.round(v));
          if (frac > 1e-5 && frac > bestMFrac) {
            bestMFrac = frac;
            branchM = r;
            branchMVal = v;
          }
        }
        if (branchM !== -1) {
          const cur = node.bc.mBounds.get(branchM) ?? [0, need[branchM]!];
          const bcLo: BranchConstraints = { ...node.bc, mBounds: new Map(node.bc.mBounds) };
          bcLo.mBounds.set(branchM, [cur[0], Math.min(cur[1], Math.floor(branchMVal))]);
          const bcHi: BranchConstraints = { ...node.bc, mBounds: new Map(node.bc.mBounds) };
          bcHi.mBounds.set(branchM, [Math.max(cur[0], Math.ceil(branchMVal)), cur[1]]);
          heap.push({ bc: bcLo, parentLB: res.lb });
          heap.push({ bc: bcHi, parentLB: res.lb });
          continue;
        }
      }

      const yVal = new Map<number, number>();
      const zVal = new Map<number, number>();
      const activeOrderCols: Array<{ col: DWColumn; val: number }> = [];
      let totalPkgs = 0;
      const colValLen = res.colValue.length;
      for (let k = 0; k < dwCols.length; k++) {
        const col = dwCols[k]!;
        if (col.colIdx >= colValLen) continue;
        const v = res.colValue[col.colIdx]!;
        if (v > 1e-6) {
          activeOrderCols.push({ col, val: v });
          totalPkgs += v;
          yVal.set(col.sellerIdx, (yVal.get(col.sellerIdx) ?? 0) + v);
          if (col.overThreshold) zVal.set(col.sellerIdx, (zVal.get(col.sellerIdx) ?? 0) + v);
        }
      }

      // 1. Branch on fractional total packages `Σ y_s` first.
      if (Math.abs(totalPkgs - Math.round(totalPkgs)) > 1e-5) {
        const lo = Math.floor(totalPkgs);
        const hi = Math.ceil(totalPkgs);
        if (lo >= node.bc.minPkgs) heap.push({ bc: { ...node.bc, maxPkgs: Math.min(node.bc.maxPkgs, lo) }, parentLB: res.lb });
        if (hi <= node.bc.maxPkgs) heap.push({ bc: { ...node.bc, minPkgs: Math.max(node.bc.minPkgs, hi) }, parentLB: res.lb });
        continue;
      }

      // 2. Branch on fractional seller usage `y_s`.
      let branchSeller = -1;
      let bestFrac = 0;
      for (const [s, y] of yVal) {
        const frac = Math.min(y, 1 - y);
        if (frac > 1e-5 && frac > bestFrac) {
          bestFrac = frac;
          branchSeller = s;
        }
      }
      if (branchSeller !== -1) {
        const bc1: BranchConstraints = { ...node.bc, sellerFix: new Map(node.bc.sellerFix) };
        bc1.sellerFix.set(branchSeller, 1);
        const bc0: BranchConstraints = { ...node.bc, sellerFix: new Map(node.bc.sellerFix) };
        bc0.sellerFix.set(branchSeller, -1);
        heap.push({ bc: bc1, parentLB: res.lb });
        heap.push({ bc: bc0, parentLB: res.lb });
        continue;
      }

      // 3. Branch on fractional threshold regime `z_s`.
      let branchThreshSeller = -1;
      let bestZFrac = 0;
      for (const [s, z] of zVal) {
        const frac = Math.min(z, 1 - z);
        if (frac > 1e-5 && frac > bestZFrac) {
          bestZFrac = frac;
          branchThreshSeller = s;
        }
      }
      if (branchThreshSeller !== -1) {
        const bc1: BranchConstraints = { ...node.bc, threshFix: new Map(node.bc.threshFix) };
        bc1.threshFix.set(branchThreshSeller, 1);
        const bc0: BranchConstraints = { ...node.bc, threshFix: new Map(node.bc.threshFix) };
        bc0.threshFix.set(branchThreshSeller, 0);
        heap.push({ bc: bc1, parentLB: res.lb });
        heap.push({ bc: bc0, parentLB: res.lb });
        continue;
      }

      // 4. Branch on fractional group units `u(s, g)`.
      let branchU_S = -1;
      let branchU_G = -1;
      let branchVal = 0;
      let bestUFrac = 0;
      const sellerGroupTotals = new Map<number, Float64Array>();
      for (const { col, val } of activeOrderCols) {
        let totals = sellerGroupTotals.get(col.sellerIdx);
        if (!totals) {
          totals = new Float64Array(col.groupUnits.length);
          sellerGroupTotals.set(col.sellerIdx, totals);
        }
        for (let g = 0; g < col.groupUnits.length; g++) {
          const u = col.groupUnits[g]!;
          if (u > 0) totals[g] = totals[g]! + u * val;
        }
      }
      for (const [s, totals] of sellerGroupTotals) {
        for (let g = 0; g < totals.length; g++) {
          const uVal = totals[g]!;
          if (uVal === 0) continue;
          const frac = Math.abs(uVal - Math.round(uVal));
          if (frac > 1e-5 && frac > bestUFrac) {
            bestUFrac = frac;
            branchU_S = s;
            branchU_G = g;
            branchVal = uVal;
          }
        }
      }
      if (branchU_S !== -1) {
        const lo = Math.floor(branchVal);
        const hi = Math.ceil(branchVal);
        const cap = compiled[branchU_S]!.groups[branchU_G]!.cheapPrices.length;
        const cur = node.bc.unitBoundsBySeller.get(branchU_S)?.get(branchU_G) ?? [0, cap];
        const bcLo = withUnitBound(node.bc, branchU_S, branchU_G, [cur[0], Math.min(cur[1], lo)]);
        const bcHi = withUnitBound(node.bc, branchU_S, branchU_G, [Math.max(cur[0], hi), cur[1]]);
        heap.push({ bc: bcHi, parentLB: res.lb });
        heap.push({ bc: bcLo, parentLB: res.lb });
        continue;
      }

      // 5. Split-column tie-breaker: a seller with y_s = 1 averaging two orders that differ in some group's units.
      const byS = new Map<number, DWColumn[]>();
      for (const { col } of activeOrderCols) {
        let arr = byS.get(col.sellerIdx);
        if (!arr) byS.set(col.sellerIdx, (arr = []));
        arr.push(col);
      }
      let splitFixed = false;
      const chosenCols: DWColumn[] = [];
      for (const [s, cols] of byS) {
        if (cols.length === 1) {
          chosenCols.push(cols[0]!);
          continue;
        }
        let diffGroup = -1;
        for (let g = 0; g < cols[0]!.groupUnits.length; g++) {
          if (cols[0]!.groupUnits[g]! !== cols[1]!.groupUnits[g]!) {
            diffGroup = g;
            break;
          }
        }
        if (diffGroup !== -1) {
          const mid = Math.floor((cols[0]!.groupUnits[diffGroup]! + cols[1]!.groupUnits[diffGroup]!) / 2);
          const cap = compiled[s]!.groups[diffGroup]!.cheapPrices.length;
          const cur = node.bc.unitBoundsBySeller.get(s)?.get(diffGroup) ?? [0, cap];
          const bcLo = withUnitBound(node.bc, s, diffGroup, [cur[0], Math.min(cur[1], mid)]);
          const bcHi = withUnitBound(node.bc, s, diffGroup, [Math.max(cur[0], mid + 1), cur[1]]);
          heap.push({ bc: bcHi, parentLB: res.lb });
          heap.push({ bc: bcLo, parentLB: res.lb });
          splitFixed = true;
          break;
        }
        // Identical unit vector and threshold regime: pick the cheapest single column.
        chosenCols.push(cols.reduce((a, b) => (a.cost <= b.cost ? a : b)));
      }
      if (splitFixed) continue;

      // Integral solution!
      const shortfall: Shortfall[] = [...fixedShortfall];
      let missing = 0;
      if (allowShortfall) {
        for (let r = 0; r < R; r++) {
          const miss = Math.round(res.colValue[r]!);
          if (miss > 0) {
            missing += miss;
            shortfall.push({ requirementId: requirements[r]!.id, missing: miss });
          }
        }
      }
      const plan = assemblePlan(
        chosenCols.map((c) => getColOrder(c)),
        shortfall,
        'feasible',
      );
      const obj = plan.total + missing * penalty;
      if (updateIncumbent(plan, obj)) pruneActive();
    }

    if (!bestPlan) return { _tag: 'NoPlan' };
    if (timedOut) return { _tag: 'Plan', plan: { ...bestPlan, status: 'feasible' } };
    return { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } };
  } finally {
    master.dispose();
  }
}
