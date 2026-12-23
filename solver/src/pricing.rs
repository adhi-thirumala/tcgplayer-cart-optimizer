//! Single-seller pricing in ticks. Paying the under fee is allowed at any
//! subtotal: above the threshold the same order with the over fee dominates it.
use crate::model::*;

// Beyond these sizes keep the certified relaxation, never a truncated DP.
const MAX_TARGET: i64 = 65_536;
const MAX_CHOICES: usize = 65_536;
const MAX_TRACES: usize = 262_144;
const MAX_TRANSITIONS: usize = 4_000_000;

struct Run {
    group: usize,
    req: usize,
    price: i64,
    qty: usize,
}

struct Seller {
    cheap: Vec<Run>,
    reachable: bool,
    /// Last fractional slope, used as an O(runs) affine lower bound before sorting.
    last_slope: i64,
    // Only sellers that survive fractional screening need discrete choices.
    discrete: Option<Result<Discrete, ()>>,
}

impl Seller {
    fn new(shop: &Shop, need: &[usize]) -> Self {
        let mut cheap: Vec<Run> = Vec::with_capacity(shop.groups.len());
        let mut max_spend = 0;
        for (group, g) in shop.groups.iter().enumerate() {
            let mut left = need[g.req];
            for row in &g.rows {
                let qty = row.qty.min(left);
                let price = i64::from(row.price);
                if let Some(last) = cheap
                    .last_mut()
                    .filter(|r| r.group == group && r.price == price)
                {
                    last.qty += qty;
                } else if qty != 0 {
                    cheap.push(Run {
                        group,
                        req: g.req,
                        price,
                        qty,
                    });
                }
                left -= qty;
                if left == 0 {
                    break;
                }
            }
            if max_spend < i64::from(shop.target) {
                let mut left = need[g.req];
                for row in g.rows.iter().rev() {
                    let qty = row.qty.min(left);
                    max_spend += i64::from(row.price) * qty as i64;
                    left -= qty;
                    if left == 0 {
                        break;
                    }
                }
            }
        }
        Self {
            cheap,
            reachable: shop.target > 0 && max_spend >= i64::from(shop.target),
            last_slope: SCALE / 8,
            discrete: None,
        }
    }
}

pub struct Pricer {
    sellers: Vec<Seller>,
    need: Vec<usize>,
    work: Work,
}

struct Relaxation {
    price: Price,
    ceiling: i64,
    reached: bool,
    single: Option<usize>,
}

impl Pricer {
    pub fn new(m: &Market) -> Self {
        Self {
            sellers: m.shops.iter().map(|s| Seller::new(s, &m.need)).collect(),
            need: m.need.clone(),
            work: Work::default(),
        }
    }

    fn relax(&mut self, shop: &Shop, idx: usize, pi: &[i64], cutoff: i64) -> Relaxation {
        let seller = &mut self.sellers[idx];
        let target = i64::from(shop.target);
        let hint = seller.last_slope;
        let mut best = INF;
        let mut single = 0;
        let mut spend = 0;
        let mut base = 0;
        let mut credit = 0;
        let mut cheap_spend = 0;
        let mut affine = 0;
        for r in &seller.cheap {
            let dual = pi[r.req];
            let d = r.price * SCALE - dual;
            let qty = r.qty as i64;
            let weight = r.price * qty;
            if dual >= 0 {
                credit += dual * qty;
                cheap_spend += weight;
            }
            if d <= 0 {
                base += d * qty;
                spend += weight;
            }
            affine += (d - r.price * hint).min(0) * qty;
            if d < best {
                best = d;
                single = r.req;
            }
        }
        let cheapest = if best > 0 { best } else { base };
        let paid = (cheapest + i64::from(shop.under) * SCALE).min(INF);
        let mut result = Relaxation {
            price: Price {
                paid,
                free: INF,
                slope: 0,
            },
            ceiling: INF,
            reached: false,
            single: (best > 0).then_some(single),
        };
        if !seller.reachable {
            return result;
        }
        let over = i64::from(shop.over) * SCALE;
        result.price.free = cheapest + over;
        if spend >= target || (best > 0 && best + pi[single] >= target * SCALE) {
            result.reached = true;
            return result;
        }
        let floor = target * SCALE - credit + over;
        if floor > result.price.free {
            result.price.free = floor;
            result.price.slope = SCALE;
        }
        // Short-circuit fractional pricing only when the hint proves
        // nonnegativity under a nonpositive cutoff (column generation), or
        // when fractional pricing cannot run. Positive cutoffs need full
        // fractional bounds to screen candidates above the cutoff.
        let hinted = target * hint + affine + over;
        if ((cutoff <= 0 && hinted >= 0) || cheap_spend < target) && hinted > result.price.free {
            result.price.free = hinted;
            result.price.slope = hint;
        }
        if result.price.free < cutoff && cheap_spend >= target {
            let (lower, ceiling, slope) =
                self.work
                    .fractional(&seller.cheap, pi, target - spend, base);
            let clamped = slope.clamp(0, SCALE);
            seller.last_slope = clamped;
            result.price.free = result.price.free.max(lower + over);
            result.price.slope = clamped;
            result.ceiling = ceiling + over;
        }
        result
    }

    /// Price both tiers accurately up to `cutoff`.
    pub fn price(
        &mut self,
        shop: &Shop,
        idx: usize,
        pi: &[i64],
        cutoff: i64,
        order: &mut Vec<(usize, usize)>,
    ) -> Price {
        self.price_inner(shop, idx, pi, cutoff, true, order)
    }

    /// Price only the cheaper tier accurately up to `cutoff` (for column generation).
    pub fn price_min(
        &mut self,
        shop: &Shop,
        idx: usize,
        pi: &[i64],
        cutoff: i64,
        order: &mut Vec<(usize, usize)>,
    ) -> Price {
        self.price_inner(shop, idx, pi, cutoff, false, order)
    }

    fn price_inner(
        &mut self,
        shop: &Shop,
        idx: usize,
        pi: &[i64],
        cutoff: i64,
        both_tiers: bool,
        order: &mut Vec<(usize, usize)>,
    ) -> Price {
        order.clear();
        let cutoff = cutoff.min(INF);
        let Relaxation {
            mut price,
            ceiling,
            reached,
            single,
        } = self.relax(shop, idx, pi, cutoff);
        let seller = &mut self.sellers[idx];
        let work = &mut self.work;
        let free_cut = if both_tiers {
            cutoff
        } else {
            cutoff.min(price.paid)
        };
        if !reached && price.free < free_cut {
            if price.free == ceiling {
                if price.free < price.paid {
                    work.reset_quantities(shop);
                    for r in &seller.cheap {
                        if r.price * SCALE <= pi[r.req] {
                            work.qty[r.group] += r.qty;
                        }
                    }
                    for m in &work.margins {
                        work.qty[m.group] += m.qty;
                    }
                    work.emit(shop, order);
                }
            } else if i64::from(shop.target) <= MAX_TARGET {
                let discrete = seller
                    .discrete
                    .get_or_insert_with(|| Discrete::new(shop, &self.need));
                if let Ok(data) = discrete {
                    // Keep the rounded fractional order eligible for traceback.
                    let over = i64::from(shop.over) * SCALE;
                    let stop = free_cut.min(ceiling + 1) - over;
                    if let Ok(cost) = work.solve(shop, data, pi, price.slope, stop) {
                        price.free = cost + over;
                        if price.free < cutoff.min(price.paid) {
                            work.emit(shop, order);
                        }
                    }
                }
            }
            // On overflow the bound alone need not describe a real order.
            if price.free < price.paid {
                return price;
            }
        }
        if price.paid.min(price.free) < cutoff {
            if let Some(req) = single {
                order.push((req, 1));
            } else {
                for r in &seller.cheap {
                    if r.price * SCALE <= pi[r.req] {
                        if let Some(last) = order.last_mut().filter(|p| p.0 == r.req) {
                            last.1 += r.qty;
                        } else {
                            order.push((r.req, r.qty));
                        }
                    }
                }
            }
        }
        price
    }
}

#[derive(Clone, Copy)]
struct Choice {
    spend: i64,
    qty: usize,
}

struct Stage {
    group: usize,
    end: usize,
}

#[derive(Default)]
struct Discrete {
    stages: Vec<Stage>,
    choices: Vec<Choice>,
}

impl Discrete {
    fn new(shop: &Shop, need: &[usize]) -> Result<Self, ()> {
        let mut data = Self::default();
        let target = i64::from(shop.target);
        let choices = &mut data.choices;
        let zero = Choice { spend: 0, qty: 0 };
        let mut expanded = 0;
        let target_usize = target as usize;
        let use_bitset = target > 0 && target_usize <= 2048;
        let words = if use_bitset {
            target_usize.div_ceil(64)
        } else {
            0
        };
        let tail_mask = if use_bitset && !target_usize.is_multiple_of(64) {
            (1u64 << (target_usize % 64)) - 1
        } else {
            u64::MAX
        };
        let mut bits = Vec::<u64>::new();
        let mut over = Vec::<i64>::new();
        let mut min_w = Vec::<usize>::new();
        let mut max_w = Vec::<usize>::new();
        for (group, g) in shop.groups.iter().enumerate() {
            let cap = need[g.req];
            let start = choices.len();
            let mut rows = g.rows.iter().peekable();
            // Without competition for the quantity cap, buckets are independent.
            // Binary splitting keeps even very large quantities logarithmic.
            let independent = g.rows.first().map(|r| r.price) == g.rows.last().map(|r| r.price)
                || g.rows
                    .iter()
                    .try_fold(cap, |left, r| left.checked_sub(r.qty))
                    .is_some();
            if !independent
                && use_bitset
                && cap > 1
                && cap <= 64
                && g.rows.first().is_some_and(|r| r.price > 0)
            {
                // Bitset DP per quantity avoids repeated Vec expansion and sorting.
                // Track tight [min_w[q], max_w[q]] nonzero word bounds per quantity.
                bits.clear();
                bits.resize((cap + 1) * words, 0);
                over.clear();
                over.resize(cap + 1, INF);
                min_w.clear();
                min_w.resize(cap + 1, words);
                max_w.clear();
                max_w.resize(cap + 1, 0);
                bits[0] = 1;
                min_w[0] = 0;
                let mut max_q = 0usize;
                while let Some(row) = rows.next() {
                    let mut qty = row.qty.min(cap);
                    while rows.peek().is_some_and(|next| next.price == row.price) {
                        qty += rows.next().unwrap().qty.min(cap - qty);
                    }
                    if qty == 0 {
                        continue;
                    }
                    let price = i64::from(row.price);
                    let next_max_q = (max_q + qty).min(cap);
                    // Transition q >= 1 first in descending order.
                    for q in (1..=max_q.min(cap - 1)).rev() {
                        let fw = min_w[q];
                        let ov_q = over[q];
                        if fw == words && ov_q == INF {
                            continue;
                        }
                        let lw = max_w[q];
                        let q_off = q * words;
                        let max_take = qty.min(cap - q);
                        for take in 1..=max_take {
                            let dst = q + take;
                            let add = price * take as i64;
                            if ov_q != INF {
                                over[dst] = over[dst].min(ov_q + add);
                            }
                            if fw == words {
                                continue;
                            }
                            if add >= target {
                                let min_s = fw * 64 + bits[q_off + fw].trailing_zeros() as usize;
                                over[dst] = over[dst].min(min_s as i64 + add);
                                continue;
                            }
                            let shift = add as usize;
                            let thresh = target_usize - shift;
                            let tw = thresh >> 6;
                            if lw >= tw {
                                let tb = thresh & 63;
                                let first_hi = bits[q_off + tw] >> tb;
                                if first_hi != 0 {
                                    let s = thresh + first_hi.trailing_zeros() as usize;
                                    over[dst] = over[dst].min(s as i64 + add);
                                } else {
                                    for w in (tw + 1)..=lw {
                                        let v = bits[q_off + w];
                                        if v != 0 {
                                            let s = w * 64 + v.trailing_zeros() as usize;
                                            over[dst] = over[dst].min(s as i64 + add);
                                            break;
                                        }
                                    }
                                }
                            }
                            let ws = shift >> 6;
                            if fw + ws >= words {
                                continue;
                            }
                            let d_off = dst * words;
                            let bs = shift & 63;
                            let end_w = lw.min(words - 1 - ws);
                            if bs == 0 {
                                for w in fw..=end_w {
                                    let idx = w + ws;
                                    let mut val = bits[q_off + w];
                                    if idx == words - 1 {
                                        val &= tail_mask;
                                    }
                                    if val != 0 {
                                        bits[d_off + idx] |= val;
                                        if idx < min_w[dst] {
                                            min_w[dst] = idx;
                                        }
                                        if idx > max_w[dst] {
                                            max_w[dst] = idx;
                                        }
                                    }
                                }
                            } else {
                                let rbs = 64 - bs;
                                let mut carry = 0u64;
                                for w in fw..=end_w {
                                    let idx = w + ws;
                                    let v = bits[q_off + w];
                                    let mut val = (v << bs) | carry;
                                    carry = v >> rbs;
                                    if idx == words - 1 {
                                        val &= tail_mask;
                                    }
                                    if val != 0 {
                                        bits[d_off + idx] |= val;
                                        if idx < min_w[dst] {
                                            min_w[dst] = idx;
                                        }
                                        if idx > max_w[dst] {
                                            max_w[dst] = idx;
                                        }
                                    }
                                }
                                let next_idx = end_w + 1 + ws;
                                if carry != 0 && next_idx < words {
                                    let mut val = carry;
                                    if next_idx == words - 1 {
                                        val &= tail_mask;
                                    }
                                    if val != 0 {
                                        bits[d_off + next_idx] |= val;
                                        if next_idx < min_w[dst] {
                                            min_w[dst] = next_idx;
                                        }
                                        if next_idx > max_w[dst] {
                                            max_w[dst] = next_idx;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    // q == 0 has only spend == 0: set one bit per take.
                    let max_take0 = qty.min(cap);
                    for take in 1..=max_take0 {
                        let add = price * take as i64;
                        if add >= target {
                            over[take] = over[take].min(add);
                        } else {
                            let shift = add as usize;
                            let w = shift >> 6;
                            bits[take * words + w] |= 1u64 << (shift & 63);
                            if w < min_w[take] {
                                min_w[take] = w;
                            }
                            if w > max_w[take] {
                                max_w[take] = w;
                            }
                        }
                    }
                    max_q = next_max_q;
                }
                for (q, &ov) in over.iter().enumerate().take(max_q + 1) {
                    let fw = min_w[q];
                    if fw < words {
                        let q_off = q * words;
                        for w in fw..=max_w[q] {
                            let mut v = bits[q_off + w];
                            while v != 0 {
                                let b = v.trailing_zeros() as usize;
                                v &= v - 1;
                                choices.push(Choice {
                                    spend: (w * 64 + b) as i64,
                                    qty: q,
                                });
                            }
                        }
                    }
                    if ov != INF {
                        choices.push(Choice { spend: ov, qty: q });
                    }
                    if choices.len() > MAX_CHOICES {
                        return Err(());
                    }
                }
                choices[start..].sort_unstable_by_key(|c| std::cmp::Reverse(c.spend));
                data.stages.push(Stage {
                    group,
                    end: choices.len(),
                });
                continue;
            }
            if !independent {
                choices.push(zero);
            }
            while let Some(row) = rows.next() {
                let mut qty = row.qty.min(cap);
                while rows.peek().is_some_and(|next| next.price == row.price) {
                    qty += rows.next().unwrap().qty.min(cap - qty);
                }
                let price = i64::from(row.price);
                if independent {
                    let mut chunk = 1;
                    while qty != 0 {
                        let take = qty.min(chunk);
                        choices.push(Choice {
                            spend: price * take as i64,
                            qty: take,
                        });
                        choices.push(zero);
                        data.stages.push(Stage {
                            group,
                            end: choices.len(),
                        });
                        qty -= take;
                        chunk = chunk.saturating_mul(2);
                    }
                    if choices.len() > MAX_CHOICES {
                        return Err(());
                    }
                    continue;
                }
                if cap == 1 {
                    if qty != 0 {
                        choices.push(Choice { spend: price, qty });
                        if choices.len() > MAX_CHOICES {
                            return Err(());
                        }
                        if price >= target {
                            break;
                        }
                    }
                    continue;
                }
                expanded += choices.len() - start;
                if expanded > MAX_TRANSITIONS {
                    return Err(());
                }
                for i in start..choices.len() {
                    let prev = choices[i];
                    let max_take = qty.min(cap - prev.qty);
                    if max_take > MAX_CHOICES.saturating_sub(choices.len()) {
                        return Err(());
                    }
                    for take in 1..=max_take {
                        choices.push(Choice {
                            spend: prev.spend + price * take as i64,
                            qty: prev.qty + take,
                        });
                    }
                }
                // For each quantity retain every subtotal below T, and only
                // the cheapest one at or above T. All future prices are >= 0.
                // Each take count appended a sorted run, so a run-merging
                // sort is near linear; equal keys are equal choices.
                choices[start..].sort_by_key(|c| (c.qty, c.spend));
                let mut end = start + 1;
                for i in (start + 1)..choices.len() {
                    let last = choices[end - 1];
                    let c = choices[i];
                    if last.qty != c.qty || (last.spend < target && last.spend != c.spend) {
                        choices[end] = c;
                        end += 1;
                    }
                }
                choices.truncate(end);
            }
            if !independent {
                choices[start..].sort_unstable_by_key(|c| std::cmp::Reverse(c.spend));
                data.stages.push(Stage {
                    group,
                    end: choices.len(),
                });
            }
        }
        Ok(data)
    }
}

struct Margin {
    group: usize,
    price: i64,
    cost: i64,
    qty: usize,
}

#[derive(Clone, Copy, Default)]
struct Bounds {
    cost: i64,
    adjusted: i64,
    reach: i64,
}

#[derive(Clone, Copy)]
struct Entry {
    cost: i64,
    parent: usize,
    qty: usize,
}

struct State {
    cost: i64,
    spend: i64,
    path: usize,
}

struct Link {
    parent: usize,
    group: usize,
    qty: usize,
}

#[derive(Default)]
struct Work {
    margins: Vec<Margin>,
    qty: Vec<usize>,
    suffix: Vec<Bounds>,
    /// Per stage: gap from the cheapest adjusted choice to its runner-up,
    /// and the cheapest choice's index in that stage.
    gaps: Vec<(i64, usize)>,
    frontier: Vec<State>,
    next_frontier: Vec<State>,
    table: Vec<Entry>,
    touched: Vec<u64>,
    paths: Vec<Link>,
}

/// Whether x * y < 2^62 for nonnegative x and y.
fn fits(x: i64, y: i64) -> bool {
    x.leading_zeros() + y.leading_zeros() >= 66
}

impl Work {
    fn reset_quantities(&mut self, shop: &Shop) {
        self.qty.clear();
        self.qty.resize(shop.groups.len(), 0);
    }

    fn emit(&self, shop: &Shop, order: &mut Vec<(usize, usize)>) {
        for (g, &qty) in shop.groups.iter().zip(&self.qty) {
            if qty != 0 {
                order.push((g.req, qty));
            }
        }
    }

    // At slope <= SCALE, the cheapest copies minimize adjusted cost for
    // every quantity. Beyond their spend, relax overpay to unlimited slack
    // costing one cent per cent. Negative credits never improve this bound.
    fn fractional(
        &mut self,
        cheap: &[Run],
        pi: &[i64],
        mut deficit: i64,
        mut cost: i64,
    ) -> (i64, i64, i64) {
        let items = &mut self.margins;
        items.clear();
        let mut or_cost = 0i64;
        let mut or_price = 0i64;
        for r in cheap {
            let dual = pi[r.req];
            let d = r.price * SCALE - dual;
            if d > 0 && dual >= 0 {
                or_cost |= d;
                or_price |= r.price;
                items.push(Margin {
                    group: r.group,
                    price: r.price,
                    cost: d,
                    qty: r.qty,
                });
            }
        }
        let fast = fits(or_cost, or_price);
        let cmp = |a: &Margin, b: &Margin| {
            if fast {
                (a.cost * b.price).cmp(&(b.cost * a.price))
            } else {
                (i128::from(a.cost) * i128::from(b.price))
                    .cmp(&(i128::from(b.cost) * i128::from(a.price)))
            }
        };
        // Weighted quickselect: partition only until the prefix covering `deficit`
        // is isolated, leaving it in items[..=critical] without sorting the tail.
        let (mut lo, mut hi) = (0usize, items.len());
        while hi - lo > 8 {
            let mid = lo + (hi - lo) / 2;
            if cmp(&items[mid], &items[lo]).is_lt() {
                items.swap(lo, mid);
            }
            if cmp(&items[hi - 1], &items[lo]).is_lt() {
                items.swap(lo, hi - 1);
            }
            if cmp(&items[hi - 1], &items[mid]).is_lt() {
                items.swap(mid, hi - 1);
            }
            let (pc, pp) = (items[mid].cost, items[mid].price);
            let (mut lt, mut i, mut gt) = (lo, lo, hi);
            let (mut w_less, mut c_less) = (0i64, 0i64);
            while i < gt {
                let ord = if fast {
                    (items[i].cost * pp).cmp(&(pc * items[i].price))
                } else {
                    (i128::from(items[i].cost) * i128::from(pp))
                        .cmp(&(i128::from(pc) * i128::from(items[i].price)))
                };
                match ord {
                    std::cmp::Ordering::Less => {
                        let q = items[i].qty as i64;
                        w_less += items[i].price * q;
                        c_less += items[i].cost * q;
                        items.swap(lt, i);
                        lt += 1;
                        i += 1;
                    }
                    std::cmp::Ordering::Greater => {
                        gt -= 1;
                        items.swap(i, gt);
                    }
                    std::cmp::Ordering::Equal => {
                        i += 1;
                    }
                }
            }
            if w_less >= deficit {
                hi = lt;
                continue;
            }
            cost += c_less;
            deficit -= w_less;
            for j in lt..gt {
                let m = &mut items[j];
                let weight = m.price * m.qty as i64;
                if weight >= deficit {
                    let up = if fits(deficit, m.cost) {
                        (deficit * m.cost + m.price - 1) / m.price
                    } else {
                        ((i128::from(deficit) * i128::from(m.cost) + i128::from(m.price - 1))
                            / i128::from(m.price)) as i64
                    };
                    let lower = cost + up;
                    m.qty = ((deficit + m.price - 1) / m.price) as usize;
                    let ceiling = cost + m.cost * m.qty as i64;
                    let slope = (m.cost + m.price / 2) / m.price;
                    items.truncate(j + 1);
                    return (lower, ceiling, slope);
                }
                cost += m.cost * m.qty as i64;
                deficit -= weight;
            }
            lo = gt;
        }
        items[lo..hi].sort_unstable_by(cmp);
        for i in lo..hi {
            let m = &mut items[i];
            let weight = m.price * m.qty as i64;
            if weight >= deficit {
                // Prices are below 2^31, so the rounding summand fits too.
                let up = if fits(deficit, m.cost) {
                    (deficit * m.cost + m.price - 1) / m.price
                } else {
                    ((i128::from(deficit) * i128::from(m.cost) + i128::from(m.price - 1))
                        / i128::from(m.price)) as i64
                };
                let lower = cost + up;
                m.qty = ((deficit + m.price - 1) / m.price) as usize;
                let ceiling = cost + m.cost * m.qty as i64;
                let slope = (m.cost + m.price / 2) / m.price;
                items.truncate(i + 1);
                return (lower, ceiling, slope);
            }
            cost += m.cost * m.qty as i64;
            deficit -= weight;
        }
        unreachable!("fractional search requires sufficient nonnegative-credit spend")
    }

    // Two suffix relaxations: ignore the threshold, or charge a shadow
    // price per cent still needed. Either can prune a partial order. All
    // comparisons are integral, including ties at the strict cutoff.
    fn solve(
        &mut self,
        shop: &Shop,
        data: &Discrete,
        pi: &[i64],
        slope: i64,
        mut limit: i64,
    ) -> Result<i64, ()> {
        let target = i64::from(shop.target);
        let n = data.stages.len();
        self.suffix.resize(n + 1, Bounds::default());
        self.suffix[n] = Bounds::default();
        self.gaps.resize(n, (0, 0));
        for i in (0..n).rev() {
            let s = &data.stages[i];
            let dual = pi[shop.groups[s.group].req];
            let start = if i == 0 { 0 } else { data.stages[i - 1].end };
            let opts = &data.choices[start..s.end];
            let mut cost = 0;
            let (mut adjusted, mut second, mut cheapest) = (INF, INF, 0);
            for (j, c) in opts.iter().enumerate() {
                let d = c.spend * SCALE - dual * c.qty as i64;
                cost = cost.min(d);
                let reduced = d - slope * c.spend;
                if reduced < adjusted {
                    second = adjusted;
                    adjusted = reduced;
                    cheapest = j;
                } else {
                    second = second.min(reduced);
                }
            }
            self.gaps[i] = (second - adjusted, cheapest);
            let after = self.suffix[i + 1];
            self.suffix[i] = Bounds {
                cost: cost + after.cost,
                adjusted: adjusted + after.adjusted,
                reach: opts[0].spend + after.reach,
            };
        }
        let root = self.suffix[0];
        if root.reach < target || root.cost >= limit || root.adjusted + slope * target >= limit {
            return Ok(limit);
        }
        let size = target as usize + 1;
        self.paths.clear();
        self.frontier.clear();
        self.frontier.push(State {
            cost: 0,
            spend: 0,
            path: 0,
        });
        self.reset_quantities(shop);
        let mut fixed = 0;
        let mut left = target;
        let mut transitions = 0;
        let mut start = 0;
        for (i, s) in data.stages.iter().enumerate() {
            let dual = pi[shop.groups[s.group].req];
            let before = self.suffix[i];
            let after = self.suffix[i + 1];
            let opts = &data.choices[start..s.end];
            start = s.end;
            // The adjusted root bound already pays every stage's minimum.
            // If even the runner-up exhausts the gap, the cheapest choice
            // is mandatory in every improving order. Apply it to the whole
            // frontier by moving the target, without copying any states.
            let (gap, j) = self.gaps[i];
            if gap >= limit - root.adjusted - slope * target {
                let c = opts[j];
                self.qty[s.group] += c.qty;
                fixed += c.spend * SCALE - dual * c.qty as i64;
                left = (left - c.spend).max(0);
                continue;
            }
            let min_spend = left - after.reach;
            // Fast 2-way Pareto merge for standard binary-split stages (take vs skip):
            // avoids table scatter/reset and touched-bitset scanning.
            if opts.len() == 2 && opts[1].spend == 0 && opts[1].qty == 0 {
                let opt0 = opts[0];
                let d0 = opt0.spend * SCALE - dual * opt0.qty as i64;
                let stage_cost = before.cost - after.cost;
                let stage_adj = before.adjusted - after.adjusted;
                let root_cost_room = limit - root.cost;
                let root_adj_room = limit - root.adjusted - slope * target;
                let f0_spend = self.frontier[0].spend;
                let reach0 = opt0.spend + f0_spend >= min_spend;
                let use0 = reach0
                    && d0 - stage_cost < root_cost_room
                    && d0 - slope * opt0.spend - stage_adj < root_adj_room;
                let use1 = f0_spend >= min_spend
                    && !(reach0 && d0 <= 0)
                    && -stage_cost < root_cost_room
                    && -stage_adj < root_adj_room;
                if !use0 && !use1 {
                    return Ok(limit);
                }
                transitions += (usize::from(use0) + usize::from(use1)) * self.frontier.len();
                if transitions > MAX_TRANSITIONS {
                    self.table.clear();
                    self.touched.clear();
                    return Err(());
                }
                let flen = self.frontier.len();
                let p = opt0.spend;
                let mut a = if use0 { 0 } else { flen };
                let mut b = if use1 { 0 } else { flen };
                while a + 1 < flen && self.frontier[a + 1].spend + p >= left {
                    a += 1;
                }
                while b + 1 < flen && self.frontier[b + 1].spend >= left {
                    b += 1;
                }
                self.next_frontier.clear();
                let mut best_cost = INF;
                let mut cost_cap = limit - fixed - after.cost;
                let mut adj_base = limit - fixed - after.adjusted - slope * left;
                loop {
                    let sa = if a < flen {
                        let sp = (self.frontier[a].spend + p).min(left);
                        if sp >= min_spend {
                            sp
                        } else {
                            -1
                        }
                    } else {
                        -1
                    };
                    let sb = if b < flen {
                        let sp = self.frontier[b].spend.min(left);
                        if sp >= min_spend {
                            sp
                        } else {
                            -1
                        }
                    } else {
                        -1
                    };
                    if sa < 0 && sb < 0 {
                        break;
                    }
                    let (spend, cost, parent, take0) = if sa > sb {
                        let prev = &self.frontier[a];
                        a += 1;
                        (sa, prev.cost + d0, prev.path, true)
                    } else if sb > sa {
                        let prev = &self.frontier[b];
                        b += 1;
                        (sb, prev.cost, prev.path, false)
                    } else {
                        let pa = &self.frontier[a];
                        let pb = &self.frontier[b];
                        a += 1;
                        b += 1;
                        let ca = pa.cost + d0;
                        let cb = pb.cost;
                        if ca <= cb {
                            (sa, ca, pa.path, true)
                        } else {
                            (sb, cb, pb.path, false)
                        }
                    };
                    if cost >= best_cost || cost >= cost_cap || cost >= adj_base + slope * spend {
                        continue;
                    }
                    best_cost = cost;
                    if spend == left {
                        limit = fixed + cost + after.cost + 1;
                        cost_cap = limit - fixed - after.cost;
                        adj_base = limit - fixed - after.adjusted - slope * left;
                    }
                    let path = if take0 {
                        self.paths.push(Link {
                            parent,
                            group: s.group,
                            qty: opt0.qty,
                        });
                        self.paths.len()
                    } else {
                        parent
                    };
                    self.next_frontier.push(State { cost, spend, path });
                }
                std::mem::swap(&mut self.frontier, &mut self.next_frontier);
                if self.frontier.is_empty() {
                    return Ok(limit);
                }
                if self.paths.len() > MAX_TRACES {
                    return Err(());
                }
                continue;
            }
            // Fast path when the frontier has a single state: `opts` is already
            // sorted by descending spend, so surviving Pareto points build
            // directly in `next_frontier` without touching `table` or `touched`.
            if self.frontier.len() == 1 {
                let prev_cost = self.frontier[0].cost;
                let prev_spend = self.frontier[0].spend;
                let prev_path = self.frontier[0].path;
                let stage_cost = before.cost - after.cost;
                let stage_adj = before.adjusted - after.adjusted;
                let mut best_d = INF;
                let mut best_cost = INF;
                let mut cost_cap = limit - fixed - after.cost;
                let mut adj_base = limit - fixed - after.adjusted - slope * left;
                self.next_frontier.clear();
                for opt in opts {
                    if opt.spend + prev_spend < min_spend {
                        break;
                    }
                    let d = opt.spend * SCALE - dual * opt.qty as i64;
                    if d >= best_d {
                        continue;
                    }
                    best_d = d;
                    if d - stage_cost >= limit - root.cost
                        || d - slope * opt.spend - stage_adj
                            >= limit - root.adjusted - slope * target
                    {
                        continue;
                    }
                    transitions += 1;
                    if transitions > MAX_TRANSITIONS {
                        self.table.clear();
                        self.touched.clear();
                        return Err(());
                    }
                    let spend = (prev_spend + opt.spend).min(left);
                    let cost = prev_cost + d;
                    if cost >= best_cost || cost >= cost_cap || cost >= adj_base + slope * spend {
                        continue;
                    }
                    best_cost = cost;
                    if spend == left {
                        limit = fixed + cost + after.cost + 1;
                        cost_cap = limit - fixed - after.cost;
                        adj_base = limit - fixed - after.adjusted - slope * left;
                    }
                    if let Some(last) = self.next_frontier.last_mut().filter(|st| st.spend == spend)
                    {
                        last.cost = cost;
                        last.path = opt.qty;
                    } else {
                        self.next_frontier.push(State {
                            cost,
                            spend,
                            path: opt.qty,
                        });
                    }
                }
                for st in &mut self.next_frontier {
                    let qty = st.path;
                    st.path = if qty != 0 {
                        self.paths.push(Link {
                            parent: prev_path,
                            group: s.group,
                            qty,
                        });
                        self.paths.len()
                    } else {
                        prev_path
                    };
                }
                std::mem::swap(&mut self.frontier, &mut self.next_frontier);
                if self.frontier.is_empty() {
                    return Ok(limit);
                }
                if self.paths.len() > MAX_TRACES {
                    return Err(());
                }
                continue;
            }
            if self.table.len() < size {
                self.table.resize(
                    size,
                    Entry {
                        cost: INF,
                        parent: 0,
                        qty: 0,
                    },
                );
            }
            let words = size.div_ceil(64);
            if self.touched.len() < words {
                self.touched.resize(words, 0);
            }
            let mut best = INF;
            for opt in opts {
                if opt.spend + self.frontier[0].spend < min_spend {
                    break;
                }
                let d = opt.spend * SCALE - dual * opt.qty as i64;
                if d >= best {
                    continue;
                }
                best = d;
                if d - (before.cost - after.cost) >= limit - root.cost
                    || d - slope * opt.spend - (before.adjusted - after.adjusted)
                        >= limit - root.adjusted - slope * target
                {
                    continue;
                }
                transitions += self.frontier.len();
                if transitions > MAX_TRANSITIONS {
                    self.table.clear();
                    self.touched.clear();
                    return Err(());
                }
                let mut cost_cap = limit - fixed - after.cost;
                let mut adj_base = limit - fixed - after.adjusted - slope * left;
                for prev in &self.frontier {
                    let spend = (prev.spend + opt.spend).min(left);
                    if spend < min_spend {
                        break;
                    }
                    let cost = prev.cost + d;
                    let cell = &mut self.table[spend as usize];
                    if cost >= cell.cost || cost >= cost_cap || cost >= adj_base + slope * spend {
                        continue;
                    }
                    if spend == left {
                        // Any cheapest suffix now completes a feasible order.
                        limit = fixed + cost + after.cost + 1;
                        cost_cap = limit - fixed - after.cost;
                        adj_base = limit - fixed - after.adjusted - slope * left;
                    }
                    if cell.cost == INF {
                        self.touched[spend as usize / 64] |= 1 << (spend % 64);
                    }
                    *cell = Entry {
                        cost,
                        parent: prev.path,
                        qty: opt.qty,
                    };
                }
            }
            // Descending spend: a cheaper state already seen dominates this
            // one. Scan only the word slice reachable in [min_spend, left].
            self.frontier.clear();
            best = INF;
            let min_w = min_spend.max(0) as usize / 64;
            let max_w = left as usize / 64;
            for (off, bits) in self.touched[min_w..=max_w].iter_mut().enumerate().rev() {
                while *bits != 0 {
                    let bit = 63 - bits.leading_zeros() as usize;
                    *bits ^= 1 << bit;
                    let spend = (min_w + off) * 64 + bit;
                    let cell = &mut self.table[spend];
                    let cost = cell.cost;
                    cell.cost = INF;
                    if cost >= best {
                        continue;
                    }
                    best = cost;
                    let mut path = cell.parent;
                    if cell.qty != 0 {
                        self.paths.push(Link {
                            parent: path,
                            group: s.group,
                            qty: cell.qty,
                        });
                        path = self.paths.len();
                    }
                    self.frontier.push(State {
                        cost,
                        spend: spend as i64,
                        path,
                    });
                }
            }
            if self.frontier.is_empty() {
                return Ok(limit);
            }
            if self.paths.len() > MAX_TRACES {
                return Err(());
            }
        }
        // A final forced stage can leave several frontier points over the
        // new target. Spend and cost both decrease along the frontier.
        let Some(chosen) = self.frontier.iter().rev().find(|x| x.spend >= left) else {
            return Ok(limit);
        };
        let mut path = chosen.path;
        while path != 0 {
            let link = &self.paths[path - 1];
            self.qty[link.group] += link.qty;
            path = link.parent;
        }
        Ok((chosen.cost + fixed).min(limit))
    }
}
