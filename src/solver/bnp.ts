import type { Highs, Model } from 'highs';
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
 *     are filtered by an O(k log k) fractional-knapsack lower bound and solved
 *     exactly via 1D cent DP (or a tiny single-seller HiGHS MIP for large
 *     thresholds such as TCGplayer Direct's $50 rule).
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
  /** Exact discrete `(u, subCents)` choices for cent DP, or null when MIP pricer is used. */
  readonly options: readonly GroupOption[] | null;
}

interface CompiledSeller {
  readonly idx: number;
  readonly seller: Seller;
  readonly groups: readonly CompiledGroup[];
  readonly maxSubCents: number;
  readonly maxSubFloat: number;
  readonly useMipPricer: boolean;
}

interface DWColumn {
  readonly colIdx: number;
  readonly sellerIdx: number;
  readonly cost: number;
  readonly overThreshold: boolean;
  readonly groupUnits: Int32Array;
  readonly reqUnits: ReadonlyArray<readonly [number, number]>;
  readonly order: PlanOrder;
}

interface BranchConstraints {
  readonly minPkgs: number;
  readonly maxPkgs: number;
  readonly sellerFix: Map<number, -1 | 1>;
  readonly threshFix: Map<number, 0 | 1>;
  readonly unitBounds: Map<string, readonly [number, number]>;
  readonly mBounds: Map<number, readonly [number, number]>;
}

interface PricingOrder {
  readonly lb: number;
  readonly order: PlanOrder;
  readonly cost: number;
  readonly units: Int32Array;
  readonly overThreshold: boolean;
}

const EPS = 1e-6;
const REPORT_INTERVAL_SEC = 0.25;
const MAX_DP_THRESHOLD_CENTS = 2500;
const MAX_GROUP_DP_STATES = 400;

const isExactCent = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;

function checkAllExactCents(prepared: PreparedModel): boolean {
  for (const ps of prepared.sellers) {
    const sh = ps.seller.shipping;
    if (sh._tag === 'Flat') {
      if (!isExactCent(sh.price)) return false;
    } else if (!isExactCent(sh.under) || !isExactCent(sh.over) || !isExactCent(sh.threshold)) {
      return false;
    }
    for (const g of ps.groups) {
      for (const l of g.listings) if (!isExactCent(l.price)) return false;
    }
  }
  return true;
}

function enumerateGroupOptions(buckets: readonly PriceBucket[], need: number, threshCents: number): GroupOption[] | null {
  type TakeList = ReadonlyArray<readonly [number, number]>;
  const states: Array<{ subs: Map<number, TakeList>; minOverT: number; minOverTakes: TakeList | null }> = Array.from(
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
  return out;
}

function compileSeller(idx: number, seller: Seller, groups: readonly PreparedGroup[], need: readonly number[], exactCents: boolean): CompiledSeller {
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
    let pos = 0;
    for (const b of buckets) {
      for (let c = 0; c < b.cap && pos < cheapLen; c++) {
        cheapPrices[pos] = b.price;
        cheapCents[pos] = b.priceCents;
        pos++;
      }
    }

    // Max subtotal reachable from this group (taking `cheapLen` dearest copies).
    let left = cheapLen;
    for (let bi = buckets.length - 1; bi >= 0 && left > 0; bi--) {
      const b = buckets[bi]!;
      const take = Math.min(left, b.cap);
      maxSubCents += take * b.priceCents;
      maxSubFloat += take * b.price;
      left -= take;
    }

    let options: GroupOption[] | null = null;
    if (isThresh && !useMipPricer) {
      options = enumerateGroupOptions(buckets, q, threshCents);
      if (!options) useMipPricer = true;
    }

    compiledGroups.push({ reqIdx: pg.reqIdx, need: q, listings: pg.listings, buckets, cheapPrices, cheapCents, options });
  }

  return { idx, seller, groups: compiledGroups, maxSubCents, maxSubFloat, useMipPricer };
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
  bucketTakes: ReadonlyArray<readonly [number, number]>,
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

/** Fast O(k log k) fractional-knapsack lower bound on over-threshold reduced cost (100% valid ≤ exact). */
function fastOverThresholdLB(cs: CompiledSeller, pi: Float64Array): number {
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
    const pr = pi[grp.reqIdx]!;
    let cheapSum = 0;
    for (let c = 0; c < grp.cheapPrices.length; c++) {
      const p = grp.cheapPrices[c]!;
      cheapSum += p;
      const diff = p - pr;
      if (diff <= 0) {
        baseCost += diff;
        baseSub += p;
      } else if (p > 0) {
        posItems.push({ weight: p, cost: diff, ratio: diff / p });
      }
    }
    if (grp.buckets.length > 1) {
      let maxSum = 0;
      let left = grp.cheapPrices.length;
      for (let bi = grp.buckets.length - 1; bi >= 0 && left > 0; bi--) {
        const b = grp.buckets[bi]!;
        const take = Math.min(left, b.cap);
        maxSum += take * b.price;
        left -= take;
      }
      if (maxSum > cheapSum) maxExtraSlack += maxSum - cheapSum;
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

/** Exact single-seller over-threshold pricer using a tiny HiGHS MIP (for large thresholds like Direct's $50). */
function priceOverThresholdWithMIP(
  highs: Highs,
  cs: CompiledSeller,
  requirements: readonly Requirement[],
  pi: Float64Array,
  minUs: Int32Array,
  maxUs: Int32Array,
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
    for (let bi = 0; bi < grp.buckets.length; bi++) {
      const b = grp.buckets[bi]!;
      const cap = Math.min(b.cap, maxUs[g]!);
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
    rowLower[g] = minUs[g]!;
    rowUpper[g] = maxUs[g]!;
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
      const takesByGroup: Array<Array<[number, number]>> = groups.map(() => []);
      let totalTaken = 0;
      for (let v = 0; v < nV; v++) {
        const take = Math.round(sol[v]!);
        if (take > 0) {
          const { g, bi } = vars[v]!;
          units[g] = units[g]! + take;
          totalTaken += take;
          takesByGroup[g]!.push([bi, take]);
        }
      }
      if (totalTaken === 0) return;
      const items: PlanItem[] = [];
      let rawSub = 0;
      for (let g = 0; g < groups.length; g++) {
        if (takesByGroup[g]!.length > 0) {
          rawSub += materializeBuckets(groups[g]!, requirements[groups[g]!.reqIdx]!.id, takesByGroup[g]!, items);
        }
      }
      const order = buildPlanOrder(seller, items, rawSub, over);
      out = { lb: over + m.getObjectiveValue(), order, cost: rawSub + over, units, overThreshold: true };
    },
  );
  return out;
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

/** Fast greedy heuristic guided by optional preferred sellers; returns a valid Plan (or null if infeasible). */
function fastGreedyPlan(
  compiled: readonly CompiledSeller[],
  requirements: readonly Requirement[],
  need: readonly number[],
  fixedShortfall: readonly Shortfall[],
  maxPackages: number | null,
  preferredSellers: ReadonlySet<number>,
): { plan: Plan; sellerOrders: Array<{ sellerIdx: number; order: PlanOrder; groupUnits: Int32Array; overThreshold: boolean }> } | null {
  const R = requirements.length;
  const byReq: Array<Array<{ s: number; g: number }>> = Array.from({ length: R }, () => []);
  for (const cs of compiled) {
    for (let g = 0; g < cs.groups.length; g++) byReq[cs.groups[g]!.reqIdx]!.push({ s: cs.idx, g });
  }
  const reqOrder = Array.from({ length: R }, (_, r) => r).sort((a, b) => byReq[a]!.length - byReq[b]!.length);
  const used = new Map<string, number>();
  const sellerSub = new Map<number, number>();
  const sellerGroupUnits = new Map<number, Int32Array>();

  for (const r of reqOrder) {
    let left = need[r]!;
    while (left > 0) {
      let best: { s: number; g: number; units: number; addCost: number; score: number } | null = null;
      for (const { s, g } of byReq[r]!) {
        const cs = compiled[s]!;
        const grp = cs.groups[g]!;
        const already = used.get(`${s}:${g}`) ?? 0;
        const avail = grp.cheapPrices.length - already;
        if (avail <= 0) continue;
        const before = sellerSub.get(s);
        if (maxPackages !== null && before === undefined && sellerSub.size >= maxPackages) continue;
        const take = Math.min(avail, left);
        let addCost = 0;
        for (let k = 0; k < take; k++) addCost += grp.cheapPrices[already + k]!;
        const rule = cs.seller.shipping;
        const shipBefore = before === undefined ? 0 : shippingFor(rule, before);
        const shipAfter = shippingFor(rule, (before ?? 0) + addCost);
        const marginal = addCost + shipAfter - shipBefore;
        const bonus = preferredSellers.has(s) && before === undefined ? -0.35 : 0;
        const score = (marginal + bonus) / take;
        if (!best || score < best.score) best = { s, g, units: take, addCost, score };
      }
      if (!best) return null;
      used.set(`${best.s}:${best.g}`, (used.get(`${best.s}:${best.g}`) ?? 0) + best.units);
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

  const orders: PlanOrder[] = [];
  const sellerOrders: Array<{ sellerIdx: number; order: PlanOrder; groupUnits: Int32Array; overThreshold: boolean }> = [];
  for (const [s, gu] of sellerGroupUnits) {
    const cs = compiled[s]!;
    const items: PlanItem[] = [];
    let rawSub = 0;
    for (let g = 0; g < cs.groups.length; g++) {
      if (gu[g]! > 0) rawSub += materializeCheapest(cs.groups[g]!, requirements[cs.groups[g]!.reqIdx]!.id, gu[g]!, items);
    }
    const order = buildPlanOrder(cs.seller, items, rawSub);
    orders.push(order);
    const overThreshold =
      cs.seller.shipping._tag === 'Threshold' && cents(order.subtotal) >= cents(cs.seller.shipping.threshold);
    sellerOrders.push({ sellerIdx: s, order, groupUnits: gu, overThreshold });
  }
  return { plan: assemblePlan(orders, fixedShortfall, 'feasible'), sellerOrders };
}

/** Tiny Top-K seller compact MIP to crush UB early when root gap is wide. */
function solveTopKSellersMIP(
  highs: Highs,
  compiled: readonly CompiledSeller[],
  requirements: readonly Requirement[],
  need: readonly number[],
  fixedShortfall: readonly Shortfall[],
  maxPackages: number | null,
  topSellers: readonly number[],
  timeLimitSec: number,
): { plan: Plan; sellerOrders: Array<{ sellerIdx: number; order: PlanOrder; groupUnits: Int32Array; overThreshold: boolean }> } | null {
  if (timeLimitSec <= 0.02 || topSellers.length === 0) return null;
  const R = requirements.length;
  const nS = topSellers.length;
  const INF = highs.infinity;
  const { variableType, objectiveSense, solutionStatus } = highs.constants;

  interface VarInfo {
    sIdx: number;
    newJ: number;
    gIdx: number;
    bi: number;
    reqIdx: number;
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
      for (let bi = 0; bi < grp.buckets.length; bi++) {
        const b = grp.buckets[bi]!;
        vars.push({ sIdx: cs.idx, newJ, gIdx: g, bi, reqIdx: grp.reqIdx, price: b.price, cap: Math.min(b.cap, grp.need) });
      }
    }
  }
  const nV = vars.length;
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
  const pkgRow = R + nV + nZ * 2;
  const numRows = pkgRow + (hasPkgRow ? 1 : 0);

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
  for (let v = 0; v < nV; v++) {
    rowLower[R + v] = -INF;
    rowUpper[R + v] = 0;
  }
  for (let t = 0; t < nZ; t++) {
    rowLower[R + nV + t] = 0;
    rowUpper[R + nV + t] = INF;
    rowLower[R + nV + nZ + t] = -INF;
    rowUpper[R + nV + nZ + t] = 0;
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
    colEntries[v]!.push([info.reqIdx, 1], [R + v, 1]);
    colEntries[nV + info.newJ]!.push([R + v, -info.cap]);
    if (s.shipping._tag === 'Threshold') {
      colEntries[v]!.push([R + nV + threshRow.get(info.newJ)!, Math.min(info.price, s.shipping.threshold)]);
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
      colEntries[zCol]!.push([R + nV + t, -s.shipping.threshold], [R + nV + nZ + t, 1]);
      colEntries[yCol]!.push([R + nV + nZ + t, -1]);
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

  let out: { plan: Plan; sellerOrders: Array<{ sellerIdx: number; order: PlanOrder; groupUnits: Int32Array; overThreshold: boolean }> } | null = null;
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
      const sellerOrders: Array<{ sellerIdx: number; order: PlanOrder; groupUnits: Int32Array; overThreshold: boolean }> = [];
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
 * Solves a standalone Restricted Master MIP over the currently generated DW columns.
 * Runs in a separate `withModel` instance so the persistent Master LP keeps its hot simplex basis.
 */
function solveRmpMip(
  highs: Highs,
  dwCols: readonly DWColumn[],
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
        if (sol[nM + k]! > 0.5) orders.push(dwCols[k]!.order);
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
  const compiled = prepared.sellers.map((ps, idx) => compileSeller(idx, ps.seller, ps.groups, need, exactCents));
  const S = compiled.length;

  // Reusable DP scratch buffers for this solve.
  const dpBuf = new Float64Array(MAX_DP_THRESHOLD_CENTS + 1);
  const nextBuf = new Float64Array(MAX_DP_THRESHOLD_CENTS + 1);

  const priceSeller = (
    cs: CompiledSeller,
    pi: Float64Array,
    cutoff: number,
    threshFix: 0 | 1 | undefined,
    unitBounds: Map<string, readonly [number, number]> | null,
    needOrder: boolean,
  ): PricingOrder | null => {
    const { seller, groups } = cs;
    const isThresh = seller.shipping._tag === 'Threshold';
    const under = isThresh ? seller.shipping.under : seller.shipping.price;
    const over = isThresh ? seller.shipping.over : under;

    if (threshFix === 1 && !isThresh) return null;

    // Instant unconstrained lower bound filter when no branching constraints apply to this seller.
    if (!unitBounds && threshFix === undefined) {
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

    const minUs = new Int32Array(groups.length);
    const maxUs = new Int32Array(groups.length);
    let totalMaxU = 0;
    for (let g = 0; g < groups.length; g++) {
      const cap = groups[g]!.cheapPrices.length;
      const b = unitBounds?.get(`${cs.idx}:${g}`);
      const lo = b ? Math.max(0, b[0]) : 0;
      const hi = b ? Math.min(cap, b[1]) : cap;
      if (lo > hi) return null;
      minUs[g] = lo;
      maxUs[g] = hi;
      totalMaxU += hi;
    }
    if (totalMaxU === 0) return null;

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
      underUnits = new Int32Array(groups.length);
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g]!;
        const pr = pi[grp.reqIdx]!;
        const lo = minUs[g]!;
        const hi = maxUs[g]!;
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
        underUnits[g] = cnt;
        totalTaken += cnt;
      }
      if (totalTaken === 0) {
        if (bestExtraG === -1) return null;
        const grp = groups[bestExtraG]!;
        const p = grp.cheapPrices[0]!;
        underDiff += p - pi[grp.reqIdx]!;
        underSubFloat += p;
        underSubCents += grp.cheapCents[0]!;
        underUnits[bestExtraG] = 1;
      }

      const buildUnderResult = (lb: number, overThreshold: boolean, forceShip?: number): PricingOrder => {
        if (!needOrder) {
          return { lb, order: { seller, items: [], subtotal: 0, shipping: 0 }, cost: Infinity, units: new Int32Array(0), overThreshold };
        }
        const items: PlanItem[] = [];
        let rawSub = 0;
        for (let g = 0; g < groups.length; g++) {
          if (underUnits![g]! > 0) rawSub += materializeCheapest(groups[g]!, requirements[groups[g]!.reqIdx]!.id, underUnits![g]!, items);
        }
        const ship = forceShip ?? (overThreshold ? over : under);
        const order = buildPlanOrder(seller, items, rawSub, ship);
        return { lb, order, cost: rawSub + ship, units: underUnits!, overThreshold };
      };

      // In the z_s = 0 branch, seller pays `under` shipping unconditionally (any subtotal >= T is strictly dominated by z_s = 1).
      if (threshFix === 0) {
        return underDiff < cutoff ? buildUnderResult(underDiff, false, under) : null;
      }
      if (!isThresh) {
        return underDiff < cutoff ? buildUnderResult(underDiff, false, under) : null;
      }
      const reachedT = exactCents ? underSubCents >= TCents : underSubFloat >= T - EPS;
      if (reachedT) {
        const lb = underDiff - under + over;
        return lb < cutoff ? buildUnderResult(lb, true, over) : null;
      }
    }

    const canReachT = isThresh && (exactCents ? cs.maxSubCents >= TCents : cs.maxSubFloat >= T - EPS);
    const fallbackUnder = (): PricingOrder | null => {
      if (threshFix === 1 || underDiff >= cutoff) return null;
      if (!needOrder) {
        return { lb: underDiff, order: { seller, items: [], subtotal: 0, shipping: 0 }, cost: Infinity, units: new Int32Array(0), overThreshold: false };
      }
      const items: PlanItem[] = [];
      let rawSub = 0;
      for (let g = 0; g < groups.length; g++) {
        if (underUnits![g]! > 0) rawSub += materializeCheapest(groups[g]!, requirements[groups[g]!.reqIdx]!.id, underUnits![g]!, items);
      }
      const order = buildPlanOrder(seller, items, rawSub, under);
      return { lb: underDiff, order, cost: rawSub + under, units: underUnits!, overThreshold: false };
    };

    if (!canReachT) return fallbackUnder();

    // Fast fractional-knapsack lower bound skips DP/MIP on >98% of threshold sellers.
    if (!unitBounds && fastOverThresholdLB(cs, pi) >= Math.min(cutoff, underDiff) - 1e-9) {
      return fallbackUnder();
    }

    if (cs.useMipPricer) {
      const mipRes = priceOverThresholdWithMIP(highs, cs, requirements, pi, minUs, maxUs);
      if (mipRes && mipRes.lb < underDiff) return mipRes.lb < cutoff ? mipRes : null;
      return fallbackUnder();
    }

    // Exact 1D discrete cent DP over GroupOptions.
    dpBuf.fill(Infinity, 0, TCents + 1);
    dpBuf[0] = 0;
    const choiceOpt: Int32Array[] | null = needOrder ? [] : null;
    const prevW: Int16Array[] | null = needOrder ? [] : null;
    let maxW = 0;

    for (let g = 0; g < groups.length; g++) {
      const grp = groups[g]!;
      const pr = pi[grp.reqIdx]!;
      const lo = minUs[g]!;
      const hi = maxUs[g]!;
      nextBuf.fill(Infinity, 0, TCents + 1);
      const co = needOrder ? new Int32Array(TCents + 1).fill(-1) : null;
      const pw = needOrder ? new Int16Array(TCents + 1) : null;
      let nextMaxW = 0;
      if (lo === 0) {
        nextBuf.set(dpBuf.subarray(0, maxW + 1));
        if (pw) for (let w = 0; w <= maxW; w++) pw[w] = w;
        nextMaxW = maxW;
      }
      const opts = grp.options!;
      for (let oi = 0; oi < opts.length; oi++) {
        const opt = opts[oi]!;
        if (opt.u < lo || opt.u > hi) continue;
        const subC = opt.subCents;
        const deltaCost = subC / 100 - opt.u * pr;
        for (let w = 0; w <= maxW; w++) {
          const base = dpBuf[w]!;
          if (base === Infinity) continue;
          const nw = w + subC >= TCents ? TCents : w + subC;
          if (nw > nextMaxW) nextMaxW = nw;
          const cand = base + deltaCost;
          if (cand < nextBuf[nw]!) {
            nextBuf[nw] = cand;
            if (co) {
              co[nw] = oi;
              pw![nw] = w;
            }
          }
        }
      }
      maxW = nextMaxW;
      dpBuf.set(nextBuf.subarray(0, TCents + 1));
      if (co) {
        choiceOpt!.push(co);
        prevW!.push(pw!);
      }
    }

    const overLB = dpBuf[TCents]! === Infinity ? Infinity : over + dpBuf[TCents]!;
    if (overLB < underDiff) {
      if (overLB >= cutoff) return null;
      if (!needOrder) {
        return { lb: overLB, order: { seller, items: [], subtotal: 0, shipping: 0 }, cost: Infinity, units: new Int32Array(0), overThreshold: true };
      }
      const units = new Int32Array(groups.length);
      const items: PlanItem[] = [];
      let rawSub = 0;
      let w = TCents;
      for (let g = groups.length - 1; g >= 0; g--) {
        const oi = choiceOpt![g]![w]!;
        if (oi >= 0) {
          const opt = groups[g]!.options![oi]!;
          units[g] = opt.u;
          rawSub += materializeBuckets(groups[g]!, requirements[groups[g]!.reqIdx]!.id, opt.bucketTakes, items);
        }
        w = prevW![g]![w]!;
      }
      const order = buildPlanOrder(seller, items, rawSub, over);
      return { lb: overLB, order, cost: rawSub + over, units, overThreshold: true };
    }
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
    const sellerMasterRow = new Map<number, number>();
    const sellerArtCol = new Map<number, number>();
    const colSeen = new Set<string>();

    // Track current master column and row bounds so B&B nodes only push diffs.
    const curLower: number[] = Array.from({ length: nextMasterCol }, () => 0);
    const curUpper: number[] = [...need, INF];
    const curFixedRows = new Set<number>();
    let curMinPkgs = 0;
    let curMaxPkgs = initMaxPkgs;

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

    const addColumn = (s: number, order: PlanOrder, groupUnits: Int32Array, overThreshold: boolean, cost?: number): boolean => {
      const cs = compiled[s]!;
      const reqUnits: Array<[number, number]> = [];
      for (let g = 0; g < cs.groups.length; g++) {
        const u = groupUnits[g]!;
        if (u > 0) reqUnits.push([cs.groups[g]!.reqIdx, u]);
      }
      if (reqUnits.length === 0) return false;
      const colCost = cost ?? money(order.subtotal + order.shipping);
      const costKey = exactCents ? String(cents(colCost)) : colCost.toFixed(6);
      const key = `${s}|${overThreshold ? 1 : 0}|${reqUnits.map(([r, u]) => `${r}:${u}`).join(',')}|${costKey}`;
      if (colSeen.has(key)) return false;
      colSeen.add(key);

      const sRow = ensureSellerRow(s);
      const colIdx = nextMasterCol++;
      master.addCol(colCost, 0, 1, {
        indices: [...reqUnits.map(([r]) => r), pkgRow, sRow],
        values: [...reqUnits.map(([, u]) => u), 1, 1],
      });
      curLower.push(0);
      curUpper.push(1);
      dwCols.push({ colIdx, sellerIdx: s, cost: colCost, overThreshold, groupUnits, reqUnits, order });
      return true;
    };

    const colCompatible = (col: DWColumn, bc: BranchConstraints): boolean => {
      if (bc.sellerFix.get(col.sellerIdx) === -1) return false;
      const tf = bc.threshFix.get(col.sellerIdx);
      if (tf !== undefined && (col.overThreshold ? 1 : 0) !== tf) return false;
      for (let g = 0; g < col.groupUnits.length; g++) {
        const b = bc.unitBounds.get(`${col.sellerIdx}:${g}`);
        if (b) {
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
      const sellerIdxById = new Map(compiled.map((cs) => [cs.seller.sellerId, cs.idx]));
      const reqIdxById = new Map(requirements.map((r, k) => [r.id, k]));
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
          addColumn(sIdx, order, gu, overT);
        }
      }
    }

    // Seed an instant 2ms greedy plan so Master LP starts feasible and UI gets an immediate incumbent.
    const g0 = fastGreedyPlan(compiled, requirements, need, fixedShortfall, maxPackages, new Set());
    if (g0) {
      updateIncumbent(g0.plan, g0.plan.total);
      for (const so of g0.sellerOrders) addColumn(so.sellerIdx, so.order, so.groupUnits, so.overThreshold);
    }

    let activeSellers = Array.from({ length: S }, (_, s) => s);

    const applyBranchBounds = (bc: BranchConstraints) => {
      if (curMinPkgs !== bc.minPkgs || curMaxPkgs !== bc.maxPkgs) {
        master.changeRowBounds(pkgRow, bc.minPkgs, bc.maxPkgs);
        curMinPkgs = bc.minPkgs;
        curMaxPkgs = bc.maxPkgs;
      }
      for (const [s, fix] of bc.sellerFix) {
        if (fix === 1 && !sellerMasterRow.has(s)) ensureSellerRow(s);
      }

      const changes: Array<[number, number, number]> = [];
      const setColBound = (c: number, lo: number, hi: number) => {
        if (curLower[c] !== lo || curUpper[c] !== hi) {
          curLower[c] = lo;
          curUpper[c] = hi;
          changes.push([c, lo, hi]);
        }
      };

      for (let r = 0; r < R; r++) {
        const mb = bc.mBounds.get(r);
        setColBound(r, mb ? mb[0] : 0, mb ? mb[1] : need[r]!);
      }
      setColBound(pkgArtCol, 0, bc.minPkgs > 0 ? INF : 0);

      for (const [s, sRow] of sellerMasterRow) {
        const isFixed = bc.sellerFix.get(s) === 1;
        if (isFixed !== curFixedRows.has(s)) {
          master.changeRowBounds(sRow, isFixed ? 1 : -INF, 1);
          if (isFixed) curFixedRows.add(s);
          else curFixedRows.delete(s);
        }
        setColBound(sellerArtCol.get(s)!, 0, isFixed ? 1 : 0);
      }
      for (let k = 0; k < dwCols.length; k++) {
        const col = dwCols[k]!;
        setColBound(col.colIdx, 0, colCompatible(col, bc) ? 1 : 0);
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
    };

    const solveNodeLP = (bc: BranchConstraints) => {
      applyBranchBounds(bc);
      const pi = new Float64Array(R);
      let bestLagLB = -Infinity;
      let muPkg = 0;
      let converged = false;

      for (let iter = 0; iter < 200; iter++) {
        if (remainingSec() <= 0) break;
        master.run();
        if (master.getModelStatus() !== modelStatus.optimal) {
          return { feasible: false, converged: false, lb: Infinity, lpObj: Infinity, colValue: new Float64Array(0), pi, muPkg: 0 };
        }
        const sol = master.getSolution();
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

        for (const s of activeSellers) {
          const fix = bc.sellerFix.get(s);
          if (fix === -1) continue;
          const sRow = sellerMasterRow.get(s);
          const sigma = sRow !== undefined ? rowDual[sRow]! : 0;
          const tf = bc.threshFix.get(s);
          const ub = bc.unitBounds.size > 0 ? bc.unitBounds : null;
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
        if (candidates.length === 0) {
          converged = true;
          break;
        }

        candidates.sort((a, b) => a.redCost - b.redCost);
        let added = 0;
        for (const c of candidates.slice(0, 40)) {
          if (addColumn(c.s, c.res.order, c.res.units, c.res.overThreshold, c.res.cost)) added++;
        }
        if (added === 0) {
          converged = true;
          break;
        }
      }

      const sol = master.getSolution();
      if (sol.colValue[pkgArtCol]! > 1e-5) {
        return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: sol.colValue, pi, muPkg };
      }
      for (const artCol of sellerArtCol.values()) {
        if (sol.colValue[artCol]! > 1e-5) {
          return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: sol.colValue, pi, muPkg };
        }
      }
      if (!allowShortfall) {
        for (let r = 0; r < R; r++) {
          if (sol.colValue[r]! > 1e-5) {
            return { feasible: false, converged, lb: Infinity, lpObj: Infinity, colValue: sol.colValue, pi, muPkg };
          }
        }
      }
      const lpObj = master.getObjectiveValue();
      const lb = converged ? Math.max(bestLagLB, lpObj - 1e-6) : bestLagLB;
      return { feasible: true, converged, lb, lpObj, colValue: sol.colValue, pi, muPkg };
    };

    // Step 1: Solve Root Dantzig-Wolfe LP.
    const emptyBC: BranchConstraints = {
      minPkgs: 0,
      maxPkgs: initMaxPkgs,
      sellerFix: new Map(),
      threshFix: new Map(),
      unitBounds: new Map(),
      mBounds: new Map(),
    };
    const root = solveNodeLP(emptyBC);
    if (!root.feasible) {
      return bestPlan ? { _tag: 'Plan', plan: { ...bestPlan, status: 'optimal' } } : { _tag: 'NoPlan' };
    }
    globalFloor = root.lb;
    emitProgress(true);

    // Step 2: LP-guided greedy + standalone RMP MIP to get a strong early incumbent.
    const rootUsedSellers = new Set<number>();
    for (let k = 0; k < dwCols.length; k++) {
      if (root.colValue[dwCols[k]!.colIdx]! > 1e-5) rootUsedSellers.add(dwCols[k]!.sellerIdx);
    }
    const g1 = fastGreedyPlan(compiled, requirements, need, fixedShortfall, maxPackages, rootUsedSellers);
    if (g1) {
      updateIncumbent(g1.plan, g1.plan.total);
      for (const so of g1.sellerOrders) addColumn(so.sellerIdx, so.order, so.groupUnits, so.overThreshold);
    }

    const rmp0 = solveRmpMip(
      highs,
      dwCols,
      requirements,
      need,
      fixedShortfall,
      allowShortfall,
      initMaxPkgs,
      penalty,
      optTol,
      Math.min(0.1, remainingSec()),
    );
    if (rmp0) updateIncumbent(rmp0.plan, rmp0.obj);

    // Step 3: Exact Lagrangian seller pruning using root duals.
    const rootDeltas = new Float64Array(S).fill(Infinity);
    const pruneActive = () => {
      if (!root.converged || !Number.isFinite(bestObj)) return;
      const gap = bestObj - root.lb;
      const nextActive: number[] = [];
      for (const s of activeSellers) {
        let d = rootDeltas[s]!;
        if (d === Infinity) {
          const res = priceSeller(compiled[s]!, root.pi, gap + root.muPkg + 1e-4, undefined, null, false);
          d = res ? res.lb - root.muPkg : Infinity;
          if (d < Infinity) rootDeltas[s] = d;
        }
        if (d <= gap + 1e-4) nextActive.push(s);
      }
      activeSellers = nextActive;
    };
    pruneActive();

    // If root gap is still wide and many sellers remain (e.g. large 20+ card carts), run a quick Top-25 sub-MIP to tighten UB.
    if (bestObj - root.lb > 0.75 && activeSellers.length > 150 && remainingSec() > 0.5 && !allowShortfall) {
      const topSet = new Set<number>(bestPlan ? bestPlan.orders.map((o) => compiled.findIndex((c) => c.seller.sellerId === o.seller.sellerId)).filter((i) => i >= 0) : []);
      const sorted = [...activeSellers].sort((a, b) => rootDeltas[a]! - rootDeltas[b]!);
      for (const s of sorted) {
        if (topSet.size >= 25) break;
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
        Math.min(0.25, remainingSec() * 0.2),
      );
      if (subRes && updateIncumbent(subRes.plan, subRes.plan.total)) {
        for (const so of subRes.sellerOrders) addColumn(so.sellerIdx, so.order, so.groupUnits, so.overThreshold);
        pruneActive();
      }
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
      const res = !rootDone ? ((rootDone = true), root) : solveNodeLP(node.bc);
      if (remainingSec() <= 0) {
        timedOut = true;
        break;
      }
      if (!res.feasible || res.lb >= bestObj - optTol) continue;

      // Periodically re-solve the tiny standalone RMP MIP to tighten UB & prune sellers early.
      if (nodesProcessed % 30 === 0 && bestObj - globalFloor > 0.05 && remainingSec() > 0.3) {
        const rmp = solveRmpMip(
          highs,
          dwCols,
          requirements,
          need,
          fixedShortfall,
          allowShortfall,
          initMaxPkgs,
          penalty,
          optTol,
          Math.min(0.12, remainingSec() * 0.2),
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
      for (let k = 0; k < dwCols.length; k++) {
        const col = dwCols[k]!;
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
      let branchGroupKey: string | null = null;
      let branchVal = 0;
      let bestUFrac = 0;
      const sellerGroupTotals = new Map<string, number>();
      for (const { col, val } of activeOrderCols) {
        for (let g = 0; g < col.groupUnits.length; g++) {
          const u = col.groupUnits[g]!;
          if (u > 0) {
            const k = `${col.sellerIdx}:${g}`;
            sellerGroupTotals.set(k, (sellerGroupTotals.get(k) ?? 0) + u * val);
          }
        }
      }
      for (const [k, uVal] of sellerGroupTotals) {
        const frac = Math.abs(uVal - Math.round(uVal));
        if (frac > 1e-5 && frac > bestUFrac) {
          bestUFrac = frac;
          branchGroupKey = k;
          branchVal = uVal;
        }
      }
      if (branchGroupKey !== null) {
        const lo = Math.floor(branchVal);
        const hi = Math.ceil(branchVal);
        const [sStr, gStr] = branchGroupKey.split(':');
        const cap = compiled[Number(sStr)]!.groups[Number(gStr)]!.cheapPrices.length;
        const cur = node.bc.unitBounds.get(branchGroupKey) ?? [0, cap];
        const bcLo: BranchConstraints = { ...node.bc, unitBounds: new Map(node.bc.unitBounds) };
        bcLo.unitBounds.set(branchGroupKey, [cur[0], Math.min(cur[1], lo)]);
        const bcHi: BranchConstraints = { ...node.bc, unitBounds: new Map(node.bc.unitBounds) };
        bcHi.unitBounds.set(branchGroupKey, [Math.max(cur[0], hi), cur[1]]);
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
          const k = `${s}:${diffGroup}`;
          const cap = compiled[s]!.groups[diffGroup]!.cheapPrices.length;
          const cur = node.bc.unitBounds.get(k) ?? [0, cap];
          const bcLo: BranchConstraints = { ...node.bc, unitBounds: new Map(node.bc.unitBounds) };
          bcLo.unitBounds.set(k, [cur[0], Math.min(cur[1], mid)]);
          const bcHi: BranchConstraints = { ...node.bc, unitBounds: new Map(node.bc.unitBounds) };
          bcHi.unitBounds.set(k, [Math.max(cur[0], mid + 1), cur[1]]);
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
        chosenCols.map((c) => c.order),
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
