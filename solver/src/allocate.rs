//! Assign copies for a fixed set of shipping tiers. Identical copies (one
//! price of one requirement at one shop) form a bucket with integer bounds.
//! Every prune rests on a bound recomputed exactly in ticks: the Lagrangian
//! of the threshold rows (CartBounds.threshold_lower) or a whole-copy cover
//! per shop (CartBounds.prune_whole_copies). Floating point only proposes
//! multipliers and the branching bucket: a small LP with one generalized
//! upper bound row per requirement and a k×k working basis for the k
//! threshold rows. Branching splits a fractional bucket of its optimum.
use crate::{model::*, now, State};

const NONE: usize = usize::MAX;
/// Tolerance for LP reduced costs and primal values, in cents and copies.
const TOL: f64 = 1e-7;

#[derive(Clone, Copy)]
struct Bucket {
    price: i32,
    req: u16,
    /// Index into the open modes.
    shop: u16,
    lo: u16,
    hi: u16,
}

#[derive(Clone, Copy)]
struct Meta {
    /// The run of rows at this price: group within the shop, first row.
    group: u32,
    row: u32,
}

#[derive(Clone, Copy)]
struct Cheap1 {
    price: i32,
    off: u32,
}

#[derive(Clone, Copy)]
struct Cheap2 {
    price: i32,
    off: u16,
    qty: u16,
}

#[derive(Clone, Copy)]
struct CheapN {
    price: i32,
    off: u16,
    qty: u8,
    q: u8,
}

#[derive(Clone, Copy, Default)]
struct ShopRanges {
    r1: (u32, u32),
    r2: (u32, u32),
    rn: (u32, u32),
}

#[derive(Clone, Copy, Default, PartialEq)]
enum At {
    #[default]
    Lower,
    Upper,
    Key,
    Basic,
}

enum Outcome {
    Optimal,
    Infeasible,
    Failed,
}

#[derive(Clone, Copy)]
struct FreeBucket {
    j: u32,
    req: u16,
    shop: u16,
    price: f64,
}

/// Bounded-variable primal simplex. Variables are the buckets, then one
/// surplus and one artificial per threshold row. Each requirement row keeps
/// one basic bucket as its key; eliminating the keys leaves a k×k basis.
#[derive(Default)]
struct Lp {
    k: usize,
    /// Active threshold row per open shop in the current LP, or NONE.
    lp_row: Vec<usize>,
    fixed_sub: Vec<i64>,
    max_sub: Vec<i64>,
    val: Vec<f64>,
    at: Vec<At>,
    key: Vec<usize>,
    basic: Vec<usize>,
    inv: Vec<f64>,
    mat: Vec<f64>,
    alpha: Vec<f64>,
    v: Vec<f64>,
    col: Vec<f64>,
    delta: Vec<f64>,
    dkey: Vec<f64>,
    touched: Vec<usize>,
    /// Target of each threshold row. A threshold multiplier is a price per
    /// cent spent, so its reduced costs are tested per target, not per cent.
    targets: Vec<f64>,
    /// Buckets with `lo < hi` and requirements with at least one such bucket.
    free_buckets: Vec<FreeBucket>,
    free_reqs: Vec<usize>,
}

#[derive(Default)]
pub struct Workspace {
    /// Buckets of every shop seen so far, by market shop, sorted by
    /// requirement. The market does not change during a search.
    cache: Vec<Bucket>,
    cache_meta: Vec<Meta>,
    index: Vec<(u32, u32)>,
    /// The first q units of each group suffice for the *initial* bound,
    /// where every shop's price multiplier is nonnegative. Split by demand
    /// count (1, 2, >2) with precomputed slot offsets to avoid branches and
    /// offset table lookups in `relax_cheap`.
    cheap1: Vec<Cheap1>,
    cheap2: Vec<Cheap2>,
    cheapn: Vec<CheapN>,
    ranges: Vec<ShopRanges>,
    filtered: Vec<(Bucket, Meta)>,
    /// Per bucket, its index when the leaf chose it, before `restrict`.
    origin: Vec<u32>,
    /// Last multiplier per market shop in its free tier: neighboring leaves
    /// share most shops, so this is a good start for the next ascent.
    memory: Vec<i64>,
    /// Compact per-requirement copy slots [req_off[r]..req_off[r+1]] for
    /// `relax_cheap`, storing cheapest discounted weights and packed (shop, price).
    req_off: Vec<usize>,
    cheapest: Vec<i64>,
    cheapest_sp: Vec<u64>,
    best_cheapest: Vec<i64>,
    /// Cheapest buckets of one requirement in `relax`.
    select: Vec<(i64, usize)>,
    buckets: Vec<Bucket>,
    meta: Vec<Meta>,
    offs: Vec<usize>,
    taken: Vec<u32>,
    /// Threshold multiplier per open shop, in ticks per cent spent.
    slope: Vec<i64>,
    best: Vec<i64>,
    /// The leaf's best multipliers: after its ascent, or from its LP.
    settled: Vec<i64>,
    /// Threshold row per open shop, or NONE.
    row: Vec<usize>,
    sub: Vec<i64>,
    /// Per open shop: integer `cost - slope[i]` for `relax`.
    ifactor: Vec<i64>,
    /// Per requirement: weight of the dearest freely chosen copy, and of
    /// the cheapest copy left out, at the current multipliers.
    last: Vec<i64>,
    next: Vec<i64>,
    trail: Vec<(usize, u16, u16)>,
    /// Per open shop: LP cost coefficient less its threshold dual.
    factor: Vec<f64>,
    left: Vec<i64>,
    options: Vec<Vec<(i64, i64)>>,
    dp32: Vec<i32>,
    dp: Vec<i64>,
    lp: Lp,
    pub nodes: usize,
}

impl Workspace {
    /// The multiplier recent leaves settled on for this shop's free tier.
    pub fn remembered(&self, shop: usize) -> Option<i64> {
        self.memory
            .get(shop)
            .filter(|&&v| v >= 0)
            .map(|&v| v.min(SCALE))
    }
    /// Every shop's remembered multiplier, for another worker's `recall`.
    pub fn memory(&self) -> &[i64] {
        &self.memory
    }
    pub fn recall_at(&mut self, shops: usize, updates: impl Iterator<Item = (usize, i64)>) {
        if self.memory.len() < shops {
            self.memory.resize(shops, -1);
        }
        for (shop, value) in updates {
            self.memory[shop] = value;
        }
    }
}

struct Allocation<'a> {
    m: &'a Market,
    open: &'a [Mode],
    work: &'a mut Workspace,
    state: &'a mut State,
    deadline: f64,
    fees: i64,
    heuristic: bool,
    polish: bool,
    helpers: &'a mut dyn Helpers,
    /// The cap and multipliers the buckets were chosen with, and how many
    /// were, for `part`.
    start_cap: i64,
    start: &'a [i64],
    chosen: usize,
    began: f64,
}

impl Allocation<'_> {
    fn cap(&self) -> i64 {
        (self.state.best as i64 - 1) * SCALE
    }

    /// Choose the cheapest copies per requirement after discounting each
    /// threshold shop's prices by its multiplier, in ticks. With `cost` 0 the
    /// result is a feasibility certificate: positive means no assignment
    /// meets every threshold. Fills `taken`, `sub`, `last` and `next`.
    fn relax(&mut self, cost: i64) -> i64 {
        let Workspace {
            buckets,
            offs,
            taken,
            slope,
            sub,
            ifactor,
            last,
            next,
            select,
            ..
        } = &mut *self.work;
        let mut lower = self.fees * cost;
        ifactor.clear();
        for (i, mode) in self.open.iter().enumerate() {
            sub[i] = 0;
            let a = slope[i];
            ifactor.push(cost - a);
            lower += mode.target as i64 * a;
        }
        for (r, &q) in self.m.need.iter().enumerate() {
            let (start, end) = (offs[r], offs[r + 1]);
            if start + 1 == end {
                let x = &buckets[start];
                if (x.hi as usize) < q || (x.lo as usize) > q {
                    return INF;
                }
                let s = x.shop as usize;
                taken[start] = q as u32;
                lower += q as i64 * x.price as i64 * ifactor[s];
                sub[s] += q as i64 * x.price as i64;
                last[r] = -INF;
                next[r] = INF;
                continue;
            }
            // Fast path for single-copy requirements (most cards): track only
            // the two cheapest free buckets in registers.
            if q == 1 {
                let mut rem = 1i64;
                let (mut w1, mut b1, mut w2) = (INF, NONE, INF);
                for (b, (x, t)) in
                    (start..end).zip(buckets[start..end].iter().zip(&mut taken[start..end]))
                {
                    let s = x.shop as usize;
                    let w = x.price as i64 * ifactor[s];
                    let lo = x.lo as u32;
                    *t = lo;
                    if lo > 0 {
                        rem -= lo as i64;
                        lower += lo as i64 * w;
                        sub[s] += lo as i64 * x.price as i64;
                    }
                    if x.lo == x.hi {
                        continue;
                    }
                    if w < w1 {
                        w2 = w1;
                        w1 = w;
                        b1 = b;
                    } else if w < w2 {
                        w2 = w;
                    }
                }
                if rem < 0 {
                    return INF;
                }
                if rem == 0 {
                    last[r] = -INF;
                    next[r] = w1;
                } else {
                    if b1 == NONE {
                        return INF;
                    }
                    let x = &buckets[b1];
                    taken[b1] += 1;
                    lower += w1;
                    sub[x.shop as usize] += x.price as i64;
                    last[r] = w1;
                    next[r] = if taken[b1] < x.hi as u32 { w1 } else { w2 };
                }
                continue;
            }
            // One pass: forced copies, and the q + 1 cheapest buckets with
            // room, which hold every copy chosen plus the next one.
            let mut rem = q as i64;
            select.clear();
            for (b, (x, taken)) in
                (start..end).zip(buckets[start..end].iter().zip(&mut taken[start..end]))
            {
                let s = x.shop as usize;
                let w = x.price as i64 * ifactor[s];
                let lo = x.lo as u32;
                *taken = lo;
                if lo > 0 {
                    rem -= lo as i64;
                    lower += lo as i64 * w;
                    sub[s] += lo as i64 * x.price as i64;
                }
                if x.lo == x.hi || (select.len() > q && w >= select[q].0) {
                    continue;
                }
                // Insert after equal weights; a full list drops its last.
                if select.len() <= q {
                    select.push((w, b));
                }
                let mut at = select.len() - 1;
                while at > 0 && select[at - 1].0 > w {
                    select[at] = select[at - 1];
                    at -= 1;
                }
                select[at] = (w, b);
            }
            if rem < 0 {
                return INF;
            }
            last[r] = -INF;
            next[r] = INF;
            for &(w, b) in select.iter() {
                if rem == 0 {
                    next[r] = w;
                    break;
                }
                let x = &buckets[b];
                let t = ((x.hi - x.lo) as i64).min(rem);
                taken[b] += t as u32;
                lower += t * w;
                sub[x.shop as usize] += t * x.price as i64;
                rem -= t;
                last[r] = w;
                if taken[b] < x.hi as u32 {
                    next[r] = w;
                    break;
                }
            }
            if rem > 0 {
                return INF;
            }
        }
        lower
    }

    /// Report the current assignment at its real shipping cost.
    fn accept(&mut self) {
        let work = &*self.work;
        let mut total = 0;
        for (mode, &sub) in self.open.iter().zip(&work.sub) {
            if sub != 0 {
                total += sub as i32 + self.m.shops[mode.shop].fee(sub as i32);
            }
        }
        if total >= self.state.best {
            return;
        }
        #[cfg(debug_assertions)]
        for (r, &q) in self.m.need.iter().enumerate() {
            let got: u32 = work.taken[work.offs[r]..work.offs[r + 1]].iter().sum();
            debug_assert_eq!(
                got as usize, q,
                "accept() called with incomplete assignment on req {r}"
            );
        }
        let mut takes = Vec::new();
        for ((x, meta), &t) in work.buckets.iter().zip(&work.meta).zip(&work.taken) {
            let mut left = t as usize;
            if left == 0 {
                continue;
            }
            let rows =
                &self.m.shops[self.open[x.shop as usize].shop].groups[meta.group as usize].rows;
            for row in &rows[meta.row as usize..] {
                if left == 0 {
                    break;
                }
                takes.push((row.id, left.min(row.qty)));
                left -= left.min(row.qty);
            }
        }
        self.state.improve(Plan {
            takes,
            cost: total,
            missing: 0,
        });
    }

    /// Projected Polyak ascent on the multipliers toward the cutoff, from
    /// the current ones. Leaves the best multipliers and their relaxation
    /// in place. Also reports whether that relaxation is an exact optimum:
    /// every threshold met, and slack only where the multiplier is zero.
    fn ascend(&mut self, rounds: usize) -> (i64, bool) {
        let cap = self.cap();
        let mut best = -INF;
        let mut best_round = usize::MAX;
        for round in 0..rounds {
            let lower = self.relax(SCALE);
            if lower > cap {
                return (lower, false);
            }
            let work = &mut *self.work;
            if lower > best {
                best = lower;
                best_round = round;
                work.best.copy_from_slice(&work.slope);
            }
            let mut norm = 0.;
            for (i, mode) in self.open.iter().enumerate() {
                let gap = (mode.target as i64 - work.sub[i]) as f64;
                if work.row[i] != NONE && (gap > 0. || work.slope[i] > 0) {
                    norm += gap * gap;
                }
            }
            if norm == 0. {
                self.accept();
                return (lower, true);
            }
            if round + 1 == rounds && best_round == round {
                return (best, false);
            }
            let step = (cap + SCALE - lower) as f64 / norm;
            for (i, mode) in self.open.iter().enumerate() {
                if work.row[i] == NONE {
                    continue;
                }
                let gap = (mode.target as i64 - work.sub[i]) as f64;
                work.slope[i] = (work.slope[i] + (step * gap) as i64).clamp(0, SCALE);
            }
        }
        let work = &mut *self.work;
        work.slope.copy_from_slice(&work.best);
        (self.relax(SCALE), false)
    }

    /// Cheap moves of single copies into shops short of their threshold.
    /// Supplies incumbents only.
    fn repair(&mut self) {
        let Workspace {
            buckets,
            offs,
            taken,
            row,
            sub,
            ..
        } = &mut *self.work;
        for (i, mode) in self.open.iter().enumerate() {
            if row[i] == NONE {
                continue;
            }
            while sub[i] < mode.target as i64 {
                let missing = mode.target as i64 - sub[i];
                let mut pick = None;
                let mut rate = f64::INFINITY;
                for range in offs.windows(2) {
                    // For any buy at shop i, moving from another safe shop is
                    // minimized by the dearest safe taken copy in this req.
                    let mut best_other: Option<(usize, i32)> = None;
                    let mut has_same = false;
                    for sell in range[0]..range[1] {
                        let y = &buckets[sell];
                        if taken[sell] <= y.lo as u32 {
                            continue;
                        }
                        let ys = y.shop as usize;
                        if ys == i {
                            has_same = true;
                        } else if (row[ys] == NONE
                            || sub[ys] - y.price as i64 >= self.open[ys].target as i64)
                            && best_other.is_none_or(|(_, p)| y.price > p)
                        {
                            best_other = Some((sell, y.price));
                        }
                    }
                    if best_other.is_none() && !has_same {
                        continue;
                    }
                    for buy in range[0]..range[1] {
                        let x = &buckets[buy];
                        if x.shop as usize != i || taken[buy] >= x.hi as u32 {
                            continue;
                        }
                        if let Some((sell, yp)) = best_other {
                            let gain = x.price as i64;
                            if gain > 0 {
                                let score = (x.price - yp) as f64 / missing.min(gain) as f64;
                                if score < rate {
                                    rate = score;
                                    pick = Some((buy, sell));
                                }
                            }
                        }
                        if has_same && rate > 1.0 {
                            for sell in range[0]..range[1] {
                                let y = &buckets[sell];
                                if sell == buy || y.shop as usize != i || taken[sell] <= y.lo as u32
                                {
                                    continue;
                                }
                                let diff = (x.price - y.price) as i64;
                                if diff <= 0 {
                                    continue;
                                }
                                let score = diff as f64 / missing.min(diff) as f64;
                                if score < rate {
                                    rate = score;
                                    pick = Some((buy, sell));
                                }
                            }
                        }
                    }
                }
                let Some((buy, sell)) = pick else { break };
                taken[buy] += 1;
                taken[sell] -= 1;
                sub[i] += buckets[buy].price as i64;
                sub[buckets[sell].shop as usize] -= buckets[sell].price as i64;
            }
        }
        self.accept();
    }

    /// Local search on the current assignment: free copy moves and 1-for-1
    /// threshold-preserving swaps. Supplies incumbents only.
    fn polish(&mut self) {
        let Workspace {
            buckets,
            offs,
            taken,
            row,
            sub,
            ..
        } = &mut *self.work;
        let mut improved = true;
        while improved {
            improved = false;
            // Pass 1: move copies from over-threshold or flat shops to cheaper ones.
            for range in offs.windows(2) {
                loop {
                    let mut best_buy: Option<(usize, i32)> = None;
                    for b in range[0]..range[1] {
                        let x = &buckets[b];
                        if taken[b] < x.hi as u32 && best_buy.is_none_or(|(_, p)| x.price < p) {
                            best_buy = Some((b, x.price));
                        }
                    }
                    let Some((buy, bp)) = best_buy else { break };
                    let bs = buckets[buy].shop as usize;
                    let mut best_sell: Option<(usize, i32)> = None;
                    for s in range[0]..range[1] {
                        let y = &buckets[s];
                        if s == buy || taken[s] <= y.lo as u32 || y.price <= bp {
                            continue;
                        }
                        let ys = y.shop as usize;
                        let ok = ys == bs
                            || row[ys] == NONE
                            || sub[ys] - y.price as i64 >= self.open[ys].target as i64;
                        if ok && best_sell.is_none_or(|(_, p)| y.price > p) {
                            best_sell = Some((s, y.price));
                        }
                    }
                    let Some((sell, sp)) = best_sell else { break };
                    taken[buy] += 1;
                    taken[sell] -= 1;
                    sub[bs] += bp as i64;
                    sub[buckets[sell].shop as usize] -= sp as i64;
                    improved = true;
                }
            }
            // Pass 2: for each tight threshold shop, take the single best
            // outgoing saving and look once for a cheaper threshold top-up.
            for (i, mode) in self.open.iter().enumerate() {
                if row[i] == NONE || sub[i] < mode.target as i64 {
                    continue;
                }
                let excess = sub[i] - mode.target as i64;
                let mut best_out: Option<(usize, usize, usize, i32, i32)> = None;
                for (r1, range1) in offs.windows(2).enumerate() {
                    let mut out_sell: Option<(usize, i32)> = None;
                    let mut out_buy: Option<(usize, i32)> = None;
                    for b in range1[0]..range1[1] {
                        let x = &buckets[b];
                        if x.shop as usize == i {
                            if taken[b] > x.lo as u32 && out_sell.is_none_or(|(_, p)| x.price > p) {
                                out_sell = Some((b, x.price));
                            }
                        } else if taken[b] < x.hi as u32 && out_buy.is_none_or(|(_, p)| x.price < p)
                        {
                            out_buy = Some((b, x.price));
                        }
                    }
                    let (Some((s1, p_s1)), Some((b1, p_b1))) = (out_sell, out_buy) else {
                        continue;
                    };
                    let save1 = p_s1 - p_b1;
                    if save1 > 0 && p_s1 as i64 > excess && best_out.is_none_or(|x| save1 > x.3) {
                        best_out = Some((r1, s1, b1, save1, p_s1));
                    }
                }
                let Some((r1, s1, b1, save1, p_s1)) = best_out else {
                    continue;
                };
                let p_b1 = buckets[b1].price;
                let b1_shop = buckets[b1].shop as usize;
                let short = p_s1 as i64 - excess;
                let mut best_in: Option<(usize, usize, i32)> = None;
                for (r2, range2) in offs.windows(2).enumerate() {
                    if r2 == r1 {
                        continue;
                    }
                    let mut in_buy: Option<(usize, i32)> = None;
                    let mut in_sell: Option<(usize, i32)> = None;
                    for b in range2[0]..range2[1] {
                        let x = &buckets[b];
                        let xs = x.shop as usize;
                        if xs == i {
                            if taken[b] < x.hi as u32
                                && x.price as i64 >= short
                                && in_buy.is_none_or(|(_, p)| x.price < p)
                            {
                                in_buy = Some((b, x.price));
                            }
                        } else if taken[b] > x.lo as u32 {
                            let safe = row[xs] == NONE
                                || sub[xs] + if xs == b1_shop { p_b1 as i64 } else { 0 }
                                    - x.price as i64
                                    >= self.open[xs].target as i64;
                            if safe && in_sell.is_none_or(|(_, p)| x.price > p) {
                                in_sell = Some((b, x.price));
                            }
                        }
                    }
                    let (Some((b2, p_b2)), Some((s2, p_s2))) = (in_buy, in_sell) else {
                        continue;
                    };
                    let net = save1 - (p_b2 - p_s2);
                    if net > 0 && best_in.is_none_or(|x| net > x.2) {
                        best_in = Some((b2, s2, net));
                    }
                }
                if let Some((b2, s2, _)) = best_in {
                    taken[s1] -= 1;
                    taken[b1] += 1;
                    taken[b2] += 1;
                    taken[s2] -= 1;
                    sub[i] += buckets[b2].price as i64 - p_s1 as i64;
                    sub[b1_shop] += p_b1 as i64;
                    sub[buckets[s2].shop as usize] -= buckets[s2].price as i64;
                    improved = true;
                }
            }
        }
        self.accept();
    }

    /// Relax the demand rows at credits between the marginal copies. Each
    /// shop then pays for its own threshold with whole copies: a 0/1 cover
    /// knapsack over copies that are not already worth buying.
    fn cover(&mut self, room: i64) -> i64 {
        let Workspace {
            buckets,
            offs,
            taken,
            slope,
            last,
            next,
            left,
            options,
            dp32,
            dp,
            ..
        } = &mut *self.work;
        let mut value = self.fees * SCALE;
        for (i, mode) in self.open.iter().enumerate() {
            left[i] = mode.target as i64;
            options[i].clear();
        }
        for (r, &q) in self.m.need.iter().enumerate() {
            let free = last[r] != -INF;
            let (last, next) = (if free { last[r] } else { 0 }, next[r]);
            let credit = (last + next.min(last + room)) / 2;
            value += q as i64 * credit;
            let (start, end) = (offs[r], offs[r + 1]);
            for (x, &taken) in buckets[start..end].iter().zip(&taken[start..end]) {
                let s = x.shop as usize;
                let w = x.price as i64 * (SCALE - slope[s]);
                let rc = x.price as i64 * SCALE - credit;
                // Copies whose exchange alone exceeds the room are fixed.
                let forced = x.lo as i64
                    + if next - w > room {
                        (taken - x.lo as u32) as i64
                    } else {
                        0
                    };
                let usable = if free && w <= last + room {
                    x.hi as i64
                } else {
                    taken as i64
                };
                value += forced * rc;
                left[s] -= forced * x.price as i64;
                let mut count = usable - forced;
                if count == 0 {
                    continue;
                }
                if rc <= 0 {
                    value += count * rc;
                    left[s] -= count * x.price as i64;
                    continue;
                }
                // Binary splitting keeps the knapsack 0/1.
                let mut chunk = 1;
                while count > 0 {
                    let c = count.min(chunk);
                    options[s].push((c * x.price as i64, c * rc));
                    count -= c;
                    chunk *= 2;
                }
            }
        }
        let mut budget = room;
        let open_len = self.open.len();
        for (i, (o, &l)) in options
            .iter_mut()
            .zip(left.iter())
            .take(open_len)
            .enumerate()
        {
            // A threshold beyond the table only weakens the bound.
            if l <= 0 || l > 10000 {
                continue;
            }
            let t = l as usize;
            let a = slope[i];
            // At these same card credits the relaxed cost of the optional
            // copies is a*l + sum min(0, c-a*p). The integer cover can only
            // add to it. Debit that increase once, leaving the remaining
            // shops a smaller shared gap, not the full gap apiece.
            let mut base = a * l;
            let mut best = INF;
            for &(spend, cost) in o.iter() {
                base += (cost - a * spend).min(0);
                if spend >= l {
                    best = best.min(cost);
                }
            }
            let limit = base + budget;
            if limit < 0 {
                return INF;
            }
            best = best.min(limit + 1);
            // If a single item already matches the relaxed bound, no DP needed.
            if best <= base {
                value += best;
                continue;
            }
            // Drop items that cannot improve `best` or already exceed `l`,
            // tightening `rem_spend` before entering the DP.
            let mut rem_spend = 0usize;
            o.retain(|&(spend, cost)| {
                if spend < l && cost < best {
                    rem_spend = rem_spend.saturating_add(spend as usize);
                    true
                } else {
                    false
                }
            });
            if rem_spend < t {
                if best > limit {
                    return INF;
                }
                budget -= best - base;
                value += best;
                continue;
            }
            // Ascending spend keeps `end` small for early items and `min_j` high for late ones.
            if o.len() > 2 {
                o.sort_unstable_by_key(|x| x.0);
            }
            const INF32: i32 = i32::MAX / 2;
            if best <= 1_000_000_000 {
                let mut best32 = best as i32;
                if dp32.len() < t {
                    dp32.resize(t, INF32);
                }
                let dp = &mut dp32[..t];
                dp[0] = 0;
                dp[1..].fill(INF32);
                let mut end = 0;
                for &(spend, cost) in o.iter() {
                    let p = spend as usize;
                    rem_spend = rem_spend.saturating_sub(p);
                    let c = cost as i32;
                    if c >= best32 {
                        continue;
                    }
                    let max = end.min(t - p - 1);
                    if end > max {
                        let mut close = INF32;
                        for &d in &dp[max + 1..=end] {
                            close = close.min(d);
                        }
                        best32 = best32.min(close + c);
                    }
                    let min_j = t.saturating_sub(rem_spend + p);
                    if min_j <= max {
                        // Disjoint forward chunks vectorize to native WASM i32x4.min_s.
                        let mut hi = max + 1;
                        while hi > min_j {
                            let lo = hi.saturating_sub(p).max(min_j);
                            let (left_dp, right_dp) = dp.split_at_mut(lo + p);
                            let src = &left_dp[lo..hi];
                            let dst = &mut right_dp[..hi - lo];
                            for (d, &s) in dst.iter_mut().zip(src.iter()) {
                                *d = (*d).min(s + c);
                            }
                            hi = lo;
                        }
                    }
                    end = (end + p).min(t - 1);
                }
                best = best32 as i64;
            } else {
                if dp.len() < t {
                    dp.resize(t, INF);
                }
                let dp = &mut dp[..t];
                dp[0] = 0;
                dp[1..].fill(INF);
                let mut end = 0;
                for &(spend, cost) in o.iter() {
                    let p = spend as usize;
                    rem_spend = rem_spend.saturating_sub(p);
                    if cost >= best {
                        continue;
                    }
                    let max = end.min(t - p - 1);
                    if end > max {
                        let mut close = INF;
                        for &d in &dp[max + 1..=end] {
                            close = close.min(d);
                        }
                        best = best.min(close + cost);
                    }
                    let min_j = t.saturating_sub(rem_spend + p);
                    if min_j <= max {
                        let mut hi = max + 1;
                        while hi > min_j {
                            let lo = hi.saturating_sub(p).max(min_j);
                            let (left_dp, right_dp) = dp.split_at_mut(lo + p);
                            let src = &left_dp[lo..hi];
                            let dst = &mut right_dp[..hi - lo];
                            for (d, &s) in dst.iter_mut().zip(src.iter()) {
                                *d = (*d).min(s + cost);
                            }
                            hi = lo;
                        }
                    }
                    end = (end + p).min(t - 1);
                }
            }
            if best > limit {
                return INF;
            }
            budget -= best - base;
            value += best;
        }
        value
    }

    /// Reduced-cost fixing at the current relaxation: each extra copy of a
    /// bucket displaces a chosen copy no dearer than `last`, and each copy
    /// removed is replaced by one no cheaper than `next`.
    fn fix(&mut self, room: i64) {
        self.fix_inner::<true>(room);
    }

    fn fix_inner<const RECORD: bool>(&mut self, room: i64) {
        let Workspace {
            buckets,
            taken,
            slope,
            ifactor,
            last,
            next,
            trail,
            ..
        } = &mut *self.work;
        ifactor.clear();
        for &a in slope.iter() {
            ifactor.push(SCALE - a);
        }
        // 32-bit division when both fit: wasm engines emit a full 64-bit divide.
        let copies = |step: i64| {
            if (room | step) >> 32 == 0 {
                room as u32 / step as u32
            } else {
                (room / step).min(u32::MAX as i64) as u32
            }
        };
        for (b, x) in buckets.iter_mut().enumerate() {
            let t = taken[b];
            let (old_lo, old_hi) = (x.lo as u32, x.hi as u32);
            if old_lo == old_hi {
                continue;
            }
            let w = x.price as i64 * ifactor[x.shop as usize];
            let r = x.req as usize;
            let mut hi = old_hi;
            if t < old_hi {
                let up = w - last[r];
                if up > 0 {
                    if up > room {
                        hi = t;
                    } else if up * (old_hi - t) as i64 > room {
                        hi = t + copies(up);
                    }
                }
            }
            let mut lo = old_lo;
            if t > old_lo {
                let down = next[r] - w;
                if down > 0 {
                    if down > room {
                        lo = t;
                    } else if down * (t - old_lo) as i64 > room {
                        lo = t - copies(down);
                    }
                }
            }
            if (lo as u16, hi as u16) != (x.lo, x.hi) {
                if RECORD {
                    trail.push((b, x.lo, x.hi));
                }
                x.lo = lo as u16;
                x.hi = hi as u16;
            }
        }
    }

    fn undo(&mut self, mark: usize) {
        let work = &mut *self.work;
        for (b, lo, hi) in work.trail.drain(mark..).rev() {
            work.buckets[b].lo = lo;
            work.buckets[b].hi = hi;
        }
    }

    /// Drop copies the leaf can never use and renumber the buckets. The
    /// relaxation in place stays optimal: fixing keeps every chosen copy.
    fn restrict(&mut self, room: i64) {
        self.fix_inner::<false>(room);
        let work = &mut *self.work;
        work.trail.clear();
        let mut kept = 0;
        for r in 0..self.m.need.len() {
            let (start, end) = (work.offs[r], work.offs[r + 1]);
            work.offs[r] = kept;
            for b in start..end {
                if work.buckets[b].hi > 0 {
                    work.buckets[kept] = work.buckets[b];
                    work.meta[kept] = work.meta[b];
                    work.taken[kept] = work.taken[b];
                    work.origin[kept] = work.origin[b];
                    kept += 1;
                }
            }
            // A sole surviving bucket must supply the entire demand.
            if kept == work.offs[r] + 1 {
                let q = self.m.need[r] as u16;
                if work.buckets[kept - 1].hi >= q {
                    work.buckets[kept - 1].lo = q;
                    work.buckets[kept - 1].hi = q;
                }
            }
        }
        *work.offs.last_mut().unwrap() = kept;
        work.buckets.truncate(kept);
        work.meta.truncate(kept);
        work.taken.truncate(kept);
        work.origin.truncate(kept);
    }

    /// Integer multipliers from the LP duals. The bound they give is exact.
    fn slopes_from_lp(&mut self) {
        let work = &mut *self.work;
        for (i, &row) in work.row.iter().enumerate() {
            if row != NONE {
                let t = work.lp.lp_row[i];
                work.slope[i] = if t == NONE {
                    0
                } else {
                    (work.lp.alpha[t].max(0.) * SCALE as f64)
                        .round()
                        .min((64 * SCALE) as f64) as i64
                };
            }
        }
    }

    /// The LP optimum as an assignment, if it is integral and feasible.
    fn take_lp(&mut self) -> bool {
        let Workspace {
            buckets,
            offs,
            taken,
            row,
            sub,
            lp,
            ..
        } = &mut *self.work;
        for (b, x) in buckets.iter().enumerate() {
            let v = lp.val[b].round();
            if (lp.val[b] - v).abs() > TOL || v < x.lo as f64 || v > x.hi as f64 {
                return false;
            }
            taken[b] = v as u32;
        }
        for (r, &q) in self.m.need.iter().enumerate() {
            if (offs[r]..offs[r + 1])
                .map(|b| taken[b] as usize)
                .sum::<usize>()
                != q
            {
                return false;
            }
        }
        sub.fill(0);
        for (x, &t) in buckets.iter().zip(taken.iter()) {
            sub[x.shop as usize] += x.price as i64 * t as i64;
        }
        self.open
            .iter()
            .enumerate()
            .all(|(i, mode)| row[i] == NONE || sub[i] >= mode.target as i64)
    }

    /// Round within each requirement, then try to repair the shipping tiers.
    /// This proposes an incumbent only: the integer proof still branches on
    /// the original LP solution. Never publish a numerically infeasible fill.
    fn round_lp(&mut self) -> bool {
        let w = &mut *self.work;
        w.sub.fill(0);
        for (r, &q) in self.m.need.iter().enumerate() {
            let range = w.offs[r]..w.offs[r + 1];
            let mut left = q;
            for b in range.clone() {
                let x = &w.buckets[b];
                let n = ((w.lp.val[b] + TOL).floor() as u32).clamp(x.lo as u32, x.hi as u32);
                if n as usize > left {
                    return false;
                }
                left -= n as usize;
                w.taken[b] = n;
                w.sub[x.shop as usize] += n as i64 * x.price as i64;
            }
            while left > 0 {
                let mut pick = None;
                let mut largest = 0.;
                for b in range.clone() {
                    let remainder = w.lp.val[b] - w.taken[b] as f64;
                    if w.taken[b] < w.buckets[b].hi as u32 && remainder > largest {
                        largest = remainder;
                        pick = Some(b);
                    }
                }
                let Some(b) = pick else { return false };
                w.taken[b] += 1;
                let x = &w.buckets[b];
                w.sub[x.shop as usize] += x.price as i64;
                left -= 1;
            }
        }
        self.repair();
        true
    }

    /// The fractional basic bucket that moves the most money.
    fn split(&self) -> Option<(usize, f64)> {
        let lp = &self.work.lp;
        let n = self.work.buckets.len();
        let mut best = None;
        let mut score = 0.;
        for &b in lp.key.iter().chain(lp.basic.iter().filter(|&&j| j < n)) {
            let x = lp.val[b];
            let f = x - x.floor();
            let s = f.min(1. - f) * self.work.buckets[b].price as f64;
            if f > TOL && f < 1. - TOL && s > score {
                score = s;
                best = Some((b, x));
            }
        }
        best
    }

    fn branch(&mut self, depth: usize, pre_bound: Option<(i64, bool)>) -> bool {
        self.work.nodes += 1;
        if depth > 256 || (self.work.nodes & 63 == 0 && now() >= self.deadline) {
            return false;
        }
        self.helpers.poll(&self.work.memory);
        // A teammate's cheaper plan only shrinks the room each step reads
        // from `cap` below; never refresh it between that read and its use.
        self.state.sync();
        let cap = self.cap();
        let (bound, solved) = if let Some((b, exact)) = pre_bound {
            if exact {
                self.accept();
            }
            (b, exact)
        } else {
            self.ascend(if depth == 1 { 8 } else { 3 })
        };
        if depth == 1 {
            self.work.settled.copy_from_slice(&self.work.slope);
        }
        if bound > cap || solved {
            return true;
        }
        if depth == 1 {
            // Heuristic leaves only look for incumbents near the relaxation.
            if self.heuristic && !self.polish {
                self.repair();
                return false;
            }
            self.restrict(cap - bound);
            if self.polish {
                self.repair();
                if bound > self.cap() {
                    return false;
                }
            } else {
                // The whole-copy cover often settles a leaf without the LP.
                if self.cover(cap - bound) > cap {
                    return true;
                }
            }
        }
        match self.solve_lp() {
            Outcome::Failed => return false,
            Outcome::Infeasible => {
                if self.polish {
                    return false;
                }
                self.slopes_from_lp();
                return self.relax(0) > 0;
            }
            Outcome::Optimal => {}
        }
        let lp_split = self.split();
        if lp_split.is_none() {
            // An integral LP optimum is a plan; only exact ticks prove it best.
            if !self.take_lp() {
                return false;
            }
            self.accept();
        } else if self.polish {
            if self.round_lp() {
                self.polish();
            }
            self.slopes_from_lp();
            if depth == 1 {
                self.work.settled.copy_from_slice(&self.work.slope);
            }
            return false;
        }
        self.slopes_from_lp();
        if depth == 1 {
            self.work.settled.copy_from_slice(&self.work.slope);
        }
        if self.polish {
            return false;
        }
        let mut cap = self.cap();
        let bound = self.relax(SCALE);
        if bound > cap || self.cover(cap - bound) > cap {
            return true;
        }
        // Nothing left to split: the floating-point optimum was not exact.
        let Some((b, x)) = lp_split else { return false };
        let mark = self.work.trail.len();
        // Fixing uses the relaxation in place; do it before `round_lp` mutates `taken`.
        self.fix(cap - bound);
        // Only round fractional LP optima on nodes that survived exact pruning.
        let prev_best = self.state.best;
        self.round_lp();
        if self.state.best < prev_best {
            cap = self.cap();
            if bound > cap {
                self.undo(mark);
                return true;
            }
        }
        let (lo, hi) = (self.work.buckets[b].lo, self.work.buckets[b].hi);
        let floor = x.floor() as u16;
        let (down, up) = ((lo, hi.min(floor)), (lo.max(floor + 1), hi));
        let mut sides = if x - x.floor() < 0.5 {
            [down, up]
        } else {
            [up, down]
        };
        if self.helpers.active() {
            if self.helpers.should_yield() {
                let p0 = (sides[0].0 <= sides[0].1).then(|| self.part(b, sides[0], depth + 1));
                let p1 = (sides[1].0 <= sides[1].1).then(|| self.part(b, sides[1], depth + 1));
                if p0.as_ref().is_none_or(Option::is_some)
                    && p1.as_ref().is_none_or(Option::is_some)
                {
                    let mut ok = true;
                    if let Some(Some(p)) = p0 {
                        ok &= self.helpers.give(&self.work.memory, &p);
                    }
                    if ok {
                        if let Some(Some(p)) = p1 {
                            ok &= self.helpers.give(&self.work.memory, &p);
                        }
                    }
                    if ok {
                        self.undo(mark);
                        return true;
                    }
                }
            } else if sides.iter().all(|s| s.0 <= s.1) && self.helpers.split(self.began) {
                // A teammate takes the second side.
                if let Some(part) = self.part(b, sides[1], depth + 1) {
                    if self.helpers.give(&self.work.memory, &part) {
                        sides[1] = (1, 0);
                    }
                }
            }
        }
        let mut complete = true;
        for (idx, (lo, hi)) in sides.into_iter().enumerate() {
            if lo > hi {
                continue;
            }
            if idx == 1 && self.helpers.active() && self.helpers.should_yield() {
                if let Some(part) = self.part(b, (lo, hi), depth + 1) {
                    if self.helpers.give(&self.work.memory, &part) {
                        break;
                    }
                }
            }
            let inner = self.work.trail.len();
            let x = &mut self.work.buckets[b];
            self.work.trail.push((b, x.lo, x.hi));
            (x.lo, x.hi) = (lo, hi);
            complete = self.branch(depth + 1, None);
            self.undo(inner);
            if !complete {
                break;
            }
        }
        self.undo(mark);
        complete
    }
}

// The simplex itself. Variable j: bucket j < n, surplus n + i, artificial
// n + k + i. Basic and key values may be fractional; nonbasic ones sit at
// a bound.
impl Allocation<'_> {
    fn lower(&self, j: usize) -> f64 {
        if j < self.work.buckets.len() {
            self.work.buckets[j].lo as f64
        } else {
            0.
        }
    }

    fn upper(&self, j: usize, phase1: bool) -> f64 {
        let n = self.work.buckets.len();
        if j < n {
            self.work.buckets[j].hi as f64
        } else if j < n + self.work.lp.k || phase1 {
            f64::INFINITY
        } else {
            0.
        }
    }

    fn cost(&self, j: usize, phase1: bool) -> f64 {
        let n = self.work.buckets.len();
        match (j < n, j >= n + self.work.lp.k) {
            (true, _) => {
                if phase1 {
                    0.
                } else {
                    self.work.buckets[j].price as f64
                }
            }
            (_, true) if phase1 => 1.,
            _ => 0.,
        }
    }

    /// Column of variable j in the active threshold rows after eliminating keys.
    fn column(&mut self, j: usize) {
        let Workspace { buckets, lp, .. } = &mut *self.work;
        let n = buckets.len();
        lp.col.fill(0.);
        if j < n {
            let x = &buckets[j];
            let rx = lp.lp_row[x.shop as usize];
            if rx != NONE {
                lp.col[rx] += x.price as f64;
            }
            let key = &buckets[lp.key[x.req as usize]];
            let rk = lp.lp_row[key.shop as usize];
            if rk != NONE {
                lp.col[rk] -= key.price as f64;
            }
        } else if j < n + lp.k {
            lp.col[j - n] = -1.;
        } else {
            lp.col[j - n - lp.k] = 1.;
        }
    }

    /// Cost of variable j relative to the key it displaces.
    fn relative(&self, j: usize, phase1: bool) -> f64 {
        let n = self.work.buckets.len();
        if j < n {
            self.cost(j, phase1)
                - self.cost(self.work.lp.key[self.work.buckets[j].req as usize], phase1)
        } else {
            self.cost(j, phase1)
        }
    }

    /// Invert the k×k working basis by Gauss-Jordan elimination.
    fn rebuild(&mut self) -> bool {
        let k = self.work.lp.k;
        for t in 0..k {
            let j = self.work.lp.basic[t];
            self.column(j);
            let lp = &mut self.work.lp;
            for i in 0..k {
                lp.mat[i * k + t] = lp.col[i];
            }
        }
        let lp = &mut self.work.lp;
        lp.inv.fill(0.);
        for i in 0..k {
            lp.inv[i * k + i] = 1.;
        }
        for c in 0..k {
            let p = (c..k)
                .max_by(|&a, &b| lp.mat[a * k + c].abs().total_cmp(&lp.mat[b * k + c].abs()))
                .unwrap();
            if lp.mat[p * k + c].abs() < 1e-9 {
                return false;
            }
            for x in 0..k {
                lp.mat.swap(c * k + x, p * k + x);
                lp.inv.swap(c * k + x, p * k + x);
            }
            let d = 1. / lp.mat[c * k + c];
            for x in 0..k {
                lp.mat[c * k + x] *= d;
                lp.inv[c * k + x] *= d;
            }
            for r in 0..k {
                let f = lp.mat[r * k + c];
                if r == c || f == 0. {
                    continue;
                }
                for x in 0..k {
                    lp.mat[r * k + x] -= f * lp.mat[c * k + x];
                    lp.inv[r * k + x] -= f * lp.inv[c * k + x];
                }
            }
        }
        // `inv` now holds W^{-1} with rows indexed by basis slot.
        true
    }

    fn duals(&mut self, phase1: bool) {
        let k = self.work.lp.k;
        self.work.lp.alpha[..k].fill(0.);
        for t in 0..k {
            let c = self.relative(self.work.lp.basic[t], phase1);
            if c == 0. {
                continue;
            }
            let lp = &mut self.work.lp;
            for i in 0..k {
                lp.alpha[i] += c * lp.inv[t * k + i];
            }
        }
        let Workspace { buckets, lp, .. } = &mut *self.work;
        let c_mult = f64::from(u8::from(!phase1));
        for &r in &lp.free_reqs {
            let key = lp.key[r];
            let x = buckets[key];
            let t = lp.lp_row[x.shop as usize];
            let discount = if t == NONE {
                0.
            } else {
                lp.alpha[t] * x.price as f64
            };
            lp.v[r] = x.price as f64 * c_mult - discount;
        }
    }

    /// Start from the current relaxation: its marginal bucket per
    /// requirement is the key, and each unsatisfied threshold row gets a
    /// surplus or an artificial for its gap. Threshold rows already satisfied
    /// by `lo` bounds are omitted; impossible thresholds certify infeasibility.
    fn crash(&mut self) -> bool {
        let n = self.work.buckets.len();
        let shops = self.open.len();
        let Workspace {
            buckets,
            offs,
            taken,
            row,
            sub,
            lp,
            ..
        } = &mut *self.work;
        lp.fixed_sub.resize(shops, 0);
        lp.fixed_sub.fill(0);
        lp.max_sub.resize(shops, 0);
        lp.max_sub.fill(0);
        lp.val.resize(n, 0.);
        lp.at.resize(n, At::Lower);
        lp.key.resize(self.m.need.len(), 0);
        lp.v.resize(self.m.need.len(), 0.);
        lp.dkey.resize(self.m.need.len(), 0.);
        lp.free_buckets.clear();
        lp.free_reqs.clear();
        for r in 0..self.m.need.len() {
            let (start, end) = (offs[r], offs[r + 1]);
            let mut key_frac = NONE;
            let mut key_pos = NONE;
            let mut has_free = false;
            for b in start..end {
                let x = &buckets[b];
                let t = taken[b];
                let lo = x.lo as u32;
                let hi = x.hi as u32;
                if t > lo {
                    if t < hi && key_frac == NONE {
                        key_frac = b;
                    }
                    key_pos = b;
                }
                let s = x.shop as usize;
                let p = x.price as i64;
                if p >= 0 {
                    lp.fixed_sub[s] += lo as i64 * p;
                    lp.max_sub[s] += hi as i64 * p;
                } else {
                    lp.fixed_sub[s] += hi as i64 * p;
                    lp.max_sub[s] += lo as i64 * p;
                }
                lp.val[b] = t as f64;
                lp.at[b] = if t == hi && t > lo {
                    At::Upper
                } else {
                    At::Lower
                };
                if lo < hi {
                    lp.free_buckets.push(FreeBucket {
                        j: b as u32,
                        req: x.req,
                        shop: x.shop,
                        price: x.price as f64,
                    });
                    has_free = true;
                }
            }
            let key = if key_frac != NONE {
                key_frac
            } else if key_pos != NONE {
                key_pos
            } else {
                start
            };
            lp.key[r] = key;
            lp.at[key] = At::Key;
            if has_free {
                lp.free_reqs.push(r);
            }
        }
        lp.lp_row.clear();
        let mut k = 0;
        for (i, mode) in self.open.iter().enumerate() {
            if row[i] == NONE {
                lp.lp_row.push(NONE);
                continue;
            }
            if lp.max_sub[i] < mode.target as i64 {
                lp.lp_row.resize(shops, NONE);
                lp.lp_row.fill(NONE);
                lp.lp_row[i] = 0;
                lp.k = 1;
                lp.alpha.clear();
                lp.alpha.push(1.0);
                return false;
            }
            if lp.fixed_sub[i] >= mode.target as i64 {
                lp.lp_row.push(NONE);
            } else {
                lp.lp_row.push(k);
                k += 1;
            }
        }
        lp.k = k;
        lp.val.resize(n + 2 * k, 0.);
        lp.at.resize(n + 2 * k, At::Lower);
        lp.basic.resize(k, 0);
        lp.inv.resize(k * k, 0.);
        lp.mat.resize(k * k, 0.);
        lp.alpha.resize(k, 0.);
        lp.col.resize(k, 0.);
        lp.delta.resize(k, 0.);
        lp.targets.resize(k, 0.);
        lp.inv.fill(0.);
        for (i, mode) in self.open.iter().enumerate() {
            let t = lp.lp_row[i];
            if t == NONE {
                continue;
            }
            lp.targets[t] = mode.target as f64;
            let gap = sub[i] - mode.target as i64;
            let j = if gap >= 0 { n + t } else { n + k + t };
            lp.basic[t] = j;
            lp.at[j] = At::Basic;
            lp.val[j] = gap.abs() as f64;
            // The starting basis is diagonal: surplus -1 or artificial +1.
            lp.inv[t * k + t] = if gap >= 0 { -1. } else { 1. };
        }
        true
    }

    fn solve_lp(&mut self) -> Outcome {
        if !self.crash() {
            return Outcome::Infeasible;
        }
        let n = self.work.buckets.len();
        let k = self.work.lp.k;
        let total = n + 2 * k;
        let mut phase1 = (0..k)
            .any(|i| self.work.lp.at[n + k + i] == At::Basic && self.work.lp.val[n + k + i] > TOL);
        const BLOCK: usize = 96;
        let mut scan_pos = 0usize;
        let mut degenerate = 0;
        let mut duals_dirty = true;
        for _ in 0..(200 + 8 * total) {
            if duals_dirty {
                self.duals(phase1);
                let Workspace { lp, factor, .. } = &mut *self.work;
                let base_c = f64::from(u8::from(!phase1));
                factor.clear();
                factor.extend(
                    lp.lp_row
                        .iter()
                        .map(|&t| base_c - if t == NONE { 0. } else { lp.alpha[t] }),
                );
                duals_dirty = false;
            }
            // Cyclic block partial pricing; Bland's rule while stalling. A bucket's
            // reduced cost is its price times (cost - multiplier) less its credit.
            let bland = degenerate > 40;
            let mut enter = NONE;
            let mut worst = TOL;
            {
                let Workspace { lp, factor, .. } = &*self.work;
                let fbs = &lp.free_buckets;
                let m = fbs.len();
                if bland || m <= BLOCK {
                    for fb in fbs {
                        let j = fb.j as usize;
                        let at = lp.at[j];
                        if at == At::Key || at == At::Basic {
                            continue;
                        }
                        let d = fb.price * factor[fb.shop as usize] - lp.v[fb.req as usize];
                        let v = if at == At::Lower { -d } else { d };
                        if v > worst {
                            enter = j;
                            worst = v;
                            if bland {
                                break;
                            }
                        }
                    }
                } else {
                    let mut checked = 0usize;
                    let mut pos = scan_pos;
                    while checked < m {
                        let end = (pos + BLOCK).min(m).min(pos + (m - checked));
                        for fb in &fbs[pos..end] {
                            let j = fb.j as usize;
                            let at = lp.at[j];
                            if at == At::Key || at == At::Basic {
                                continue;
                            }
                            let d = fb.price * factor[fb.shop as usize] - lp.v[fb.req as usize];
                            let v = if at == At::Lower { -d } else { d };
                            if v > worst {
                                enter = j;
                                worst = v;
                            }
                        }
                        checked += end - pos;
                        pos = if end == m { 0 } else { end };
                        if enter != NONE {
                            break;
                        }
                    }
                    scan_pos = pos;
                }
                if (enter == NONE || !bland) && k > 0 {
                    for i in 0..k {
                        let j = n + i;
                        if lp.at[j] == At::Lower {
                            let v = -lp.alpha[i] * lp.targets[i];
                            if v > worst {
                                enter = j;
                                worst = v;
                                if bland {
                                    break;
                                }
                            }
                        }
                    }
                    if phase1 && (enter == NONE || !bland) {
                        for i in 0..k {
                            let j = n + k + i;
                            if lp.at[j] == At::Lower {
                                let v = (lp.alpha[i] - 1.) * lp.targets[i];
                                if v > worst {
                                    enter = j;
                                    worst = v;
                                    if bland {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if enter == NONE {
                if !phase1 {
                    return Outcome::Optimal;
                }
                let infeasible: f64 = (0..k).map(|i| self.work.lp.val[n + k + i]).sum();
                if infeasible > TOL {
                    return Outcome::Infeasible;
                }
                phase1 = false;
                duals_dirty = true;
                continue;
            }
            let dir = if self.work.lp.at[enter] == At::Lower {
                1.
            } else {
                -1.
            };
            let enter_req = (enter < n).then(|| self.work.buckets[enter].req as usize);
            {
                let Workspace { buckets, lp, .. } = &mut *self.work;
                for &r in &lp.touched {
                    lp.dkey[r] = 0.;
                }
                lp.touched.clear();
                if k > 0 {
                    if enter < n {
                        let x = &buckets[enter];
                        let key = &buckets[lp.key[x.req as usize]];
                        let rx = lp.lp_row[x.shop as usize];
                        let rk = lp.lp_row[key.shop as usize];
                        if rx == rk {
                            if rx == NONE {
                                lp.delta.fill(0.);
                            } else {
                                let c = -dir * (x.price - key.price) as f64;
                                for t in 0..k {
                                    lp.delta[t] = c * lp.inv[t * k + rx];
                                }
                            }
                        } else if rx == NONE {
                            let c = dir * key.price as f64;
                            for t in 0..k {
                                lp.delta[t] = c * lp.inv[t * k + rk];
                            }
                        } else if rk == NONE {
                            let c = -dir * x.price as f64;
                            for t in 0..k {
                                lp.delta[t] = c * lp.inv[t * k + rx];
                            }
                        } else {
                            let cx = -dir * x.price as f64;
                            let ck = dir * key.price as f64;
                            for t in 0..k {
                                let base = t * k;
                                lp.delta[t] = cx * lp.inv[base + rx] + ck * lp.inv[base + rk];
                            }
                        }
                    } else if enter < n + k {
                        let c = enter - n;
                        for t in 0..k {
                            lp.delta[t] = dir * lp.inv[t * k + c];
                        }
                    } else {
                        let c = enter - n - k;
                        for t in 0..k {
                            lp.delta[t] = -dir * lp.inv[t * k + c];
                        }
                    }
                }
                if let Some(r) = enter_req {
                    lp.dkey[r] -= dir;
                    lp.touched.push(r);
                }
                for t in 0..k {
                    let j = lp.basic[t];
                    if j >= n || lp.delta[t] == 0. {
                        continue;
                    }
                    let r = buckets[j].req as usize;
                    if lp.dkey[r] == 0. && !lp.touched.contains(&r) {
                        lp.touched.push(r);
                    }
                    lp.dkey[r] -= lp.delta[t];
                }
            }
            // Ratio test: (step, leaving kind, index, hits upper)
            let mut step = self.upper(enter, phase1) - self.lower(enter);
            let mut leave = (0u8, 0usize, dir > 0.);
            let mut pivot = 0.;
            for t in 0..k {
                let d = self.work.lp.delta[t];
                if d.abs() < 1e-11 {
                    continue;
                }
                let j = self.work.lp.basic[t];
                let x = self.work.lp.val[j];
                let lim = if d > 0. {
                    (self.upper(j, phase1) - x) / d
                } else {
                    (x - self.lower(j)) / -d
                };
                let lim = lim.max(0.);
                if lim < step - 1e-12 || (lim <= step + 1e-12 && d.abs() > pivot) {
                    step = lim;
                    leave = (1, t, d > 0.);
                    pivot = d.abs();
                }
            }
            for idx in 0..self.work.lp.touched.len() {
                let r = self.work.lp.touched[idx];
                let d = self.work.lp.dkey[r];
                if d.abs() < 1e-11 {
                    continue;
                }
                let j = self.work.lp.key[r];
                let x = self.work.lp.val[j];
                let lim = if d > 0. {
                    (self.upper(j, phase1) - x) / d
                } else {
                    (x - self.lower(j)) / -d
                };
                let lim = lim.max(0.);
                if lim < step - 1e-12 || (lim <= step + 1e-12 && d.abs() > pivot) {
                    step = lim;
                    leave = (2, r, d > 0.);
                    pivot = d.abs();
                }
            }
            if !step.is_finite() {
                return Outcome::Failed;
            }
            degenerate = if step < 1e-9 { degenerate + 1 } else { 0 };
            {
                let lp = &mut self.work.lp;
                lp.val[enter] += dir * step;
                for t in 0..k {
                    let j = lp.basic[t];
                    lp.val[j] += step * lp.delta[t];
                }
                for &r in &lp.touched {
                    let j = lp.key[r];
                    lp.val[j] += step * lp.dkey[r];
                }
            }
            let (kind, idx, upper) = leave;
            match kind {
                0 => {
                    self.park(enter, dir > 0., phase1);
                    continue;
                }
                1 => {
                    duals_dirty = true;
                    let out = self.work.lp.basic[idx];
                    self.park(out, upper, phase1);
                    let lp = &mut self.work.lp;
                    lp.basic[idx] = enter;
                    lp.at[enter] = At::Basic;
                    // Only column idx of W changed: eliminate with u = W^{-1} a,
                    // which is -delta / dir. Keys are unchanged.
                    let pivot = -lp.delta[idx] * dir;
                    if pivot.abs() < 1e-9 {
                        if !self.rebuild() {
                            return Outcome::Failed;
                        }
                        continue;
                    }
                    let (head, rest) = lp.inv.split_at_mut(idx * k);
                    let (row, tail) = rest.split_at_mut(k);
                    let inv_p = 1. / pivot;
                    for x in row.iter_mut() {
                        *x *= inv_p;
                    }
                    for (t, other) in head
                        .chunks_exact_mut(k)
                        .chain(tail.chunks_exact_mut(k))
                        .enumerate()
                    {
                        let u = -lp.delta[if t < idx { t } else { t + 1 }] * dir;
                        if u != 0. {
                            for (o, &p) in other.iter_mut().zip(row.iter()) {
                                *o -= u * p;
                            }
                        }
                    }
                    continue;
                }
                _ => {
                    duals_dirty = true;
                    let out = self.work.lp.key[idx];
                    self.park(out, upper, phase1);
                    if enter_req == Some(idx) {
                        self.work.lp.key[idx] = enter;
                        self.work.lp.at[enter] = At::Key;
                        // A key only affects columns for the same requirement.
                        if !self
                            .work
                            .lp
                            .basic
                            .iter()
                            .any(|&j| j < n && self.work.buckets[j].req as usize == idx)
                        {
                            continue;
                        }
                    } else {
                        // The requirement keeps a basic bucket as its new key.
                        let Some(t) = (0..k).find(|&t| {
                            let j = self.work.lp.basic[t];
                            j < n && self.work.buckets[j].req as usize == idx
                        }) else {
                            return Outcome::Failed;
                        };
                        let lp = &mut self.work.lp;
                        let j = lp.basic[t];
                        lp.key[idx] = j;
                        lp.at[j] = At::Key;
                        lp.basic[t] = enter;
                        lp.at[enter] = At::Basic;
                    }
                }
            }
            if !self.rebuild() {
                return Outcome::Failed;
            }
        }
        Outcome::Failed
    }

    /// Make a leaving variable nonbasic at the bound it reached.
    fn park(&mut self, j: usize, upper: bool, phase1: bool) {
        let value = if upper {
            self.upper(j, phase1)
        } else {
            self.lower(j)
        };
        let lp = &mut self.work.lp;
        lp.at[j] = if upper { At::Upper } else { At::Lower };
        lp.val[j] = value;
    }
}

/// One bucket per price run of each group, built once per shop.
fn cache(work: &mut Workspace, m: &Market, shop: usize) {
    if work.index.is_empty() {
        work.index.resize(m.shops.len(), (u32::MAX, 0));
        work.ranges.resize(m.shops.len(), ShopRanges::default());
        work.memory.resize(m.shops.len(), -1);
        work.req_off.clear();
        work.req_off.reserve(m.need.len() + 1);
        let mut total = 0;
        work.req_off.push(0);
        for &q in &m.need {
            total += q;
            work.req_off.push(total);
        }
    }
    if work.index[shop].0 != u32::MAX {
        return;
    }
    let start = work.cache.len();
    let s1 = work.cheap1.len() as u32;
    let s2 = work.cheap2.len() as u32;
    let sn = work.cheapn.len() as u32;
    for (gi, g) in m.shops[shop].groups.iter().enumerate() {
        let q = m.need[g.req] as u32;
        let off = work.req_off[g.req];
        let mut left = q;
        let mut row = 0;
        for run in g.rows.chunk_by(|a, b| a.price == b.price) {
            let qty: usize = run.iter().map(|x| x.qty).sum();
            if left > 0 {
                let count = left.min(qty as u32);
                match q {
                    1 => work.cheap1.push(Cheap1 {
                        price: run[0].price,
                        off: off as u32,
                    }),
                    2 => work.cheap2.push(Cheap2 {
                        price: run[0].price,
                        off: off as u16,
                        qty: count as u16,
                    }),
                    _ => work.cheapn.push(CheapN {
                        price: run[0].price,
                        off: off as u16,
                        qty: count as u8,
                        q: q as u8,
                    }),
                }
                left -= count;
            }
            work.cache.push(Bucket {
                req: g.req as u16,
                shop: 0,
                price: run[0].price,
                lo: 0,
                hi: qty.min(q as usize) as u16,
            });
            work.cache_meta.push(Meta {
                group: gi as u32,
                row,
            });
            row += run.len() as u32;
        }
    }
    work.index[shop] = (start as u32, work.cache.len() as u32);
    work.ranges[shop] = ShopRanges {
        r1: (s1, work.cheap1.len() as u32),
        r2: (s2, work.cheap2.len() as u32),
        rn: (sn, work.cheapn.len() as u32),
    };
}

/// Relaxation at `work.slope` (all in [0, SCALE]) straight from the split
/// cheap cache. Fills `work.cheapest` (per-requirement sorted weights) and,
/// when `TRACK` is true, `work.sub` (subtotal per open shop).
fn relax_cheap<const TRACK: bool>(work: &mut Workspace, open: &[Mode], fees: i64) -> i64 {
    let Workspace {
        cheap1,
        cheap2,
        cheapn,
        ranges,
        slope,
        req_off,
        cheapest,
        cheapest_sp,
        sub,
        ..
    } = work;
    let total = *req_off.last().unwrap_or(&0);
    cheapest.resize(total, INF);
    cheapest.fill(INF);
    if TRACK {
        cheapest_sp.resize(total, 0);
        sub.fill(0);
    }
    let mut lower = fees * SCALE;
    for (i, (mode, &a)) in open.iter().zip(slope.iter()).enumerate() {
        debug_assert!((0..=SCALE).contains(&a));
        let factor = SCALE - a;
        lower += mode.target as i64 * a;
        let rg = ranges[mode.shop];
        let shop_hi = (i as u64) << 32;
        for c in &cheap1[rg.r1.0 as usize..rg.r1.1 as usize] {
            let w = c.price as i64 * factor;
            let o = c.off as usize;
            if w < cheapest[o] {
                cheapest[o] = w;
                if TRACK {
                    cheapest_sp[o] = shop_hi | (c.price as u32 as u64);
                }
            }
        }
        for c in &cheap2[rg.r2.0 as usize..rg.r2.1 as usize] {
            let w = c.price as i64 * factor;
            let o = c.off as usize;
            if w < cheapest[o + 1] {
                let sp = if TRACK {
                    shop_hi | (c.price as u32 as u64)
                } else {
                    0
                };
                if w < cheapest[o] {
                    if c.qty >= 2 {
                        cheapest[o] = w;
                        cheapest[o + 1] = w;
                        if TRACK {
                            cheapest_sp[o] = sp;
                            cheapest_sp[o + 1] = sp;
                        }
                    } else {
                        cheapest[o + 1] = cheapest[o];
                        cheapest[o] = w;
                        if TRACK {
                            cheapest_sp[o + 1] = cheapest_sp[o];
                            cheapest_sp[o] = sp;
                        }
                    }
                } else {
                    cheapest[o + 1] = w;
                    if TRACK {
                        cheapest_sp[o + 1] = sp;
                    }
                }
            }
        }
        for c in &cheapn[rg.rn.0 as usize..rg.rn.1 as usize] {
            let w = c.price as i64 * factor;
            let o = c.off as usize;
            let q = c.q as usize;
            let units = &mut cheapest[o..o + q];
            if w >= units[q - 1] {
                continue;
            }
            let mut pos = q - 1;
            while pos > 0 && units[pos - 1] > w {
                pos -= 1;
            }
            let add = (c.qty as usize).min(q - pos);
            units.copy_within(pos..q - add, pos + add);
            units[pos..pos + add].fill(w);
            if TRACK {
                let sp = shop_hi | (c.price as u32 as u64);
                let sps = &mut cheapest_sp[o..o + q];
                sps.copy_within(pos..q - add, pos + add);
                sps[pos..pos + add].fill(sp);
            }
        }
    }
    if TRACK {
        for (&w, &sp) in cheapest.iter().zip(cheapest_sp.iter()) {
            if w == INF {
                return INF;
            }
            lower += w;
            sub[(sp >> 32) as usize] += (sp as u32 as i32) as i64;
        }
    } else {
        for &w in cheapest.iter() {
            if w == INF {
                return INF;
            }
            lower += w;
        }
    }
    lower
}

/// Depth-1 Polyak ascent directly on the cheap cache, avoiding bucket
/// construction for leaves pruned during ascent. Leaves `work.slope` and
/// `work.cheapest` at the best multipliers found. Returns `Err(lower == INF)`
/// when pruned so infeasible prefixes do not overwrite remembered slopes.
fn ascend_cheap(
    work: &mut Workspace,
    open: &[Mode],
    fees: i64,
    cap: i64,
    rounds: usize,
) -> Result<(i64, bool), bool> {
    let total = *work.req_off.last().unwrap_or(&0);
    work.best_cheapest.resize(total, INF);
    let mut best = -INF;
    let mut best_round = usize::MAX;
    for round in 0..rounds {
        let lower = relax_cheap::<true>(work, open, fees);
        if lower > cap {
            return Err(lower == INF);
        }
        if lower > best {
            best = lower;
            best_round = round;
            work.best.copy_from_slice(&work.slope);
            if round + 1 < rounds {
                work.best_cheapest.copy_from_slice(&work.cheapest);
            }
        }
        let mut norm = 0.;
        for (i, mode) in open.iter().enumerate() {
            let gap = (mode.target as i64 - work.sub[i]) as f64;
            if work.row[i] != NONE && (gap > 0. || work.slope[i] > 0) {
                norm += gap * gap;
            }
        }
        if norm == 0. {
            return Ok((lower, true));
        }
        if round + 1 == rounds {
            if best_round == round {
                return Ok((best, false));
            }
            break;
        }
        let step = (cap + SCALE - lower) as f64 / norm;
        let mut changed = false;
        for (i, mode) in open.iter().enumerate() {
            if work.row[i] == NONE {
                continue;
            }
            let gap = (mode.target as i64 - work.sub[i]) as f64;
            let next = (work.slope[i] + (step * gap) as i64).clamp(0, SCALE);
            changed |= next != work.slope[i];
            work.slope[i] = next;
        }
        if !changed {
            if best_round == round {
                return Ok((best, false));
            }
            break;
        }
    }
    work.slope.copy_from_slice(&work.best);
    work.cheapest.copy_from_slice(&work.best_cheapest);
    Ok((best, false))
}

/// Team members that can take part of a slow leaf (see `residual`).
pub trait Helpers {
    fn active(&self) -> bool {
        true
    }
    /// Runs at every node with the remembered multipliers.
    fn poll(&mut self, memory: &[i64]);
    /// Whether to hand over a subtree of a leaf that started at `began` ms.
    fn split(&mut self, began: f64) -> bool;
    /// Whether a quantum-bounded worker should emit remaining branches and unwind.
    fn should_yield(&self) -> bool {
        false
    }
    /// Hand over a subtree of this leaf: a `part` for `resume`. False if
    /// nobody took it.
    fn give(&mut self, memory: &[i64], part: &[i32]) -> bool;
}

/// No team.
pub struct Alone;

impl Helpers for Alone {
    fn active(&self) -> bool {
        false
    }
    fn poll(&mut self, _: &[i64]) {}
    fn split(&mut self, _: f64) -> bool {
        false
    }
    fn give(&mut self, _: &[i64], _: &[i32]) -> bool {
        false
    }
}

impl Allocation<'_> {
    /// The subtree below this node with bucket `b` bounded by `side`, which
    /// another member rebuilds with `resume`: the cap and multipliers the
    /// buckets were chosen with, the depth, the current multipliers and the
    /// bounds of each bucket chosen, zero for those `restrict` dropped. None
    /// if a bound does not fit in 16 bits or the part in an item.
    fn part(&self, b: usize, side: (u16, u16), depth: usize) -> Option<Vec<i32>> {
        let work = &*self.work;
        let head = 5 + 4 * self.start.len();
        if head + self.chosen > crate::host::PART {
            return None;
        }
        let mut part = vec![
            self.start_cap as i32,
            (self.start_cap >> 32) as i32,
            depth as i32,
            self.start.len() as i32,
        ];
        for &a in self.start.iter().chain(&work.slope) {
            part.extend([a as i32, (a >> 32) as i32]);
        }
        part.push(self.chosen as i32);
        part.resize(head + self.chosen, 0);
        for ((j, x), &origin) in work.buckets.iter().enumerate().zip(&work.origin) {
            let (lo, hi) = if j == b { side } else { (x.lo, x.hi) };
            part[head + origin as usize] = ((lo as u32) << 16 | hi as u32) as i32;
        }
        Some(part)
    }
}

/// Build the leaf's bucket array from `work.cache`, keeping only copies within
/// `room` of `work.cheapest`'s marginal weight at `work.slope`.
fn build_buckets(m: &Market, open: &[Mode], work: &mut Workspace, room: i64) {
    let reqs = m.need.len();
    let Workspace {
        cache,
        cache_meta,
        index,
        req_off,
        cheapest,
        slope,
        buckets,
        meta,
        offs,
        filtered,
        ..
    } = work;
    // Counting sort into requirement order: offs[r + 1] is the next free slot.
    offs.clear();
    offs.resize(reqs + 2, 0);
    filtered.clear();
    for (i, (mode, &a)) in open.iter().zip(slope.iter()).enumerate() {
        let factor = SCALE - a;
        let (start, end) = index[mode.shop];
        for (x, mt) in cache[start as usize..end as usize]
            .iter()
            .zip(&cache_meta[start as usize..end as usize])
        {
            let r = x.req as usize;
            if room == INF || x.price as i64 * factor <= cheapest[req_off[r + 1] - 1] + room {
                offs[r + 2] += 1;
                filtered.push((
                    Bucket {
                        shop: i as u16,
                        ..*x
                    },
                    *mt,
                ));
            }
        }
    }
    for r in 0..reqs {
        offs[r + 2] += offs[r + 1];
    }
    let total = offs[reqs + 1];
    buckets.resize(
        total,
        Bucket {
            price: 0,
            req: 0,
            shop: 0,
            lo: 0,
            hi: 0,
        },
    );
    meta.resize(total, Meta { group: 0, row: 0 });
    for &(x, mt) in filtered.iter() {
        let slot = &mut offs[x.req as usize + 1];
        buckets[*slot] = x;
        meta[*slot] = mt;
        *slot += 1;
    }
    offs.pop();
    work.taken.resize(total, 0);
    work.trail.clear();
    work.origin.clear();
    work.origin.extend(0..total as u32);
}

/// Initialize per-leaf workspace vectors and slopes for `open`.
fn init_leaf(m: &Market, open: &[Mode], work: &mut Workspace, start: Option<&[i64]>) -> i64 {
    let reqs = m.need.len();
    let n = open.len();
    work.slope.clear();
    work.row.clear();
    let mut fees = 0;
    let mut k = 0;
    for (i, mode) in open.iter().enumerate() {
        fees += mode.fee as i64;
        cache(work, m, mode.shop);
        let slope = match start {
            Some(start) => start[i],
            None if mode.target == 0 => 0,
            None => work.remembered(mode.shop).unwrap_or(mode.slope),
        };
        work.slope.push(slope);
        work.row.push(if mode.target > 0 {
            k += 1;
            k - 1
        } else {
            NONE
        });
    }
    work.best.resize(n, 0);
    work.settled.clone_from(&work.slope);
    work.sub.resize(n, 0);
    work.left.resize(n, 0);
    if work.options.len() < n {
        work.options.resize_with(n, Vec::new);
    }
    work.last.resize(reqs, 0);
    work.next.resize(reqs, 0);
    fees
}

/// `helpers` may take parts of a slow leaf (see `resume`).
pub fn solve(
    m: &Market,
    open: &[Mode],
    state: &mut State,
    deadline: f64,
    heuristic: bool,
    helpers: &mut dyn Helpers,
) -> bool {
    solve_inner(m, open, state, deadline, heuristic, false, helpers)
}

/// Heuristic prefix solve with LP rounding and local polish, for `round`.
pub fn solve_round(m: &Market, open: &[Mode], state: &mut State, deadline: f64) {
    solve_inner(m, open, state, deadline, true, true, &mut Alone);
}

fn solve_inner(
    m: &Market,
    open: &[Mode],
    state: &mut State,
    deadline: f64,
    heuristic: bool,
    polish: bool,
    helpers: &mut dyn Helpers,
) -> bool {
    let mut work = std::mem::take(&mut state.work);
    let cap = (state.best as i64 - 1) * SCALE;
    let fees = init_leaf(m, open, &mut work, None);
    let use_cutoff = !heuristic || (polish && state.best < i32::MAX);
    let pre = if use_cutoff {
        // Run depth-1 Polyak ascent directly on the cheap cache: leaves pruned
        // during quick or ascent never construct buckets.
        match ascend_cheap(&mut work, open, fees, cap, 8) {
            Err(infeasible) => {
                if !heuristic && !infeasible {
                    for (i, mode) in open.iter().enumerate() {
                        if mode.target > 0 {
                            work.memory[mode.shop] = work.slope[i];
                        }
                    }
                }
                state.work = work;
                return !heuristic;
            }
            Ok((bound, exact)) => {
                work.settled.clone_from(&work.slope);
                build_buckets(m, open, &mut work, cap - bound);
                Some((bound, exact))
            }
        }
    } else {
        build_buckets(m, open, &mut work, INF);
        None
    };
    let start = work.slope.clone();
    let chosen = work.buckets.len();
    let began = if helpers.active() { now() } else { 0. };
    let mut alloc = Allocation {
        m,
        open,
        work: &mut work,
        state,
        deadline,
        fees,
        heuristic,
        polish,
        helpers,
        start_cap: cap,
        start: &start,
        chosen,
        began,
    };
    let pre_bound = pre.map(|(_, _)| {
        let bound = alloc.relax(SCALE);
        let exact = bound <= cap
            && open.iter().enumerate().all(|(i, mode)| {
                alloc.work.row[i] == NONE
                    || (alloc.work.sub[i] >= mode.target as i64
                        && (alloc.work.sub[i] == mode.target as i64 || alloc.work.slope[i] == 0))
            });
        (bound, exact)
    });
    let complete = alloc.branch(1, pre_bound);
    if !heuristic {
        for (i, mode) in open.iter().enumerate() {
            if mode.target > 0 {
                work.memory[mode.shop] = work.settled[i];
            }
        }
    }
    state.work = work;
    complete && !heuristic
}

/// Search a part of a leaf another member gave away (see `Allocation::part`).
/// True if it holds no plan cheaper than the incumbent.
pub fn resume(
    m: &Market,
    open: &[Mode],
    state: &mut State,
    deadline: f64,
    part: &[i32],
    helpers: &mut dyn Helpers,
) -> bool {
    let wide = |at: usize| part[at] as u32 as i64 | (part[at + 1] as i64) << 32;
    let (cap, depth, n) = (wide(0), part[2] as usize, part[3] as usize);
    let start: Vec<i64> = (0..n).map(|i| wide(4 + 2 * i)).collect();
    let slopes: Vec<i64> = (0..n).map(|i| wide(4 + 2 * (n + i))).collect();
    let bounds = &part[5 + 4 * n..];
    let mut work = std::mem::take(&mut state.work);
    // The same cap and multipliers choose the same buckets as the giver's.
    let fees = init_leaf(m, open, &mut work, Some(&start));
    let lower = relax_cheap::<false>(&mut work, open, fees);
    if lower > cap {
        state.work = work;
        return true;
    }
    build_buckets(m, open, &mut work, cap - lower);
    assert_eq!(
        work.buckets.len(),
        bounds.len(),
        "a leaf part rebuilt different buckets"
    );
    for (x, &bound) in work.buckets.iter_mut().zip(bounds) {
        (x.lo, x.hi) = ((bound as u32 >> 16) as u16, (bound as u32 & 0xffff) as u16);
    }
    work.slope = slopes;
    work.settled.clone_from(&work.slope);
    let chosen = work.buckets.len();
    let began = if helpers.active() { now() } else { 0. };
    let complete = Allocation {
        m,
        open,
        work: &mut work,
        state,
        deadline,
        fees,
        heuristic: false,
        polish: false,
        helpers,
        start_cap: cap,
        start: &start,
        chosen,
        began,
    }
    .branch(depth, None);
    state.work = work;
    complete
}
