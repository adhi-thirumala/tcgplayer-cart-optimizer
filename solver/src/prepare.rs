use crate::model::*;

// Beyond the cheapest q copies, an extra cent can only pay for a shipping
// discount. Compare against the original marginal copy, not the previous row.
fn prune(group: &mut Group, q: usize, target: i32, discount: i32) {
    let rows = &mut group.rows;
    if rows.len() <= 1 {
        return;
    }
    let mut left = q;
    for i in 0..rows.len() {
        if rows[i].qty < left {
            left -= rows[i].qty;
            continue;
        }
        let price = rows[i].price;
        let mut end = i + 1;
        if price >= target {
            rows[i].qty = left;
        } else {
            // Even additional copies at the marginal price can replace cheaper
            // copies to reach the threshold. Keep them, but only one copy at
            // or above target is ever necessary beyond the cheapest prefix.
            while end < rows.len() && rows[end].price - price < discount {
                if rows[end].price >= target {
                    rows[end].qty = 1;
                    end += 1;
                    break;
                }
                end += 1;
            }
        }
        rows.truncate(end);
        break;
    }
}

fn trim(shop: &mut Shop, need: &[usize]) {
    let mut max_sub = 0i64;
    for g in &mut shop.groups {
        let mut left = need[g.req];
        prune(g, left, shop.target, shop.under - shop.over);
        if max_sub < shop.target as i64 {
            for row in g.rows.iter().rev() {
                let qty = left.min(row.qty);
                max_sub += qty as i64 * row.price as i64;
                left -= qty;
                if left == 0 {
                    break;
                }
            }
        }
    }
    if max_sub < shop.target as i64 {
        shop.target = 0;
        shop.over = shop.under;
        for g in &mut shop.groups {
            prune(g, need[g.req], 0, 0);
        }
    }
}

use crate::packed::{Compact, Large};

/// Cents above its cheapest copies that the seed may value a slot at: what a
/// copy can save in shipping depends on how many share a package, so try a few.
const SEED_SLACK: [i32; 3] = [15, 50, 150];

/// How far credits may rise above their start, given the average premium the
/// seed plan pays per copy over the cheapest listings. Any credits yield a
/// valid bound; this only sizes the ascent to the cart.
fn reach(premium: i64) -> i64 {
    (4 * SCALE).max(2 * premium)
}

// Savings against empty baskets, in which every slot is worth the ceiling.
fn opening(units: &[Unit], ceiling: &[i32]) -> (i64, i64) {
    let mut gain = 0;
    let mut sub = 0;
    for u in units {
        let value = ceiling[u.k as usize];
        let take = (value > u.price) as i64 * u.qty as i64;
        gain += take * (value - u.price) as i64;
        sub += take * u.price as i64;
    }
    (gain, sub)
}

// Match a shop's cheapest copies against the most valuable displaced copies,
// whose slots for requirement k begin at start[k]. Returns the savings and
// the subtotal of the copies bought. Slot values never increase and copy
// prices never decrease, so once a copy saves nothing no later copy of that
// requirement does: the j-th copy simply meets the j-th slot.
fn savings(units: &[Unit], slots: &[i32], start: &[usize]) -> (i64, i64) {
    let mut gain = 0;
    let mut sub = 0;
    for u in units {
        let run = &slots[start[u.k as usize] + u.pos as usize..][..u.qty as usize];
        let (Some(&first), Some(&last)) = (run.first(), run.last()) else {
            continue;
        };
        if first == last {
            // Equal ends bound a run of equal slots, such as unopened ones.
            let take = (first > u.price) as i64 * run.len() as i64;
            gain += take * (first - u.price) as i64;
            sub += take * u.price as i64;
        } else {
            for &value in run {
                let take = value > u.price;
                gain += take as i64 * (value - u.price) as i64;
                sub += take as i64 * u.price as i64;
            }
        }
    }
    (gain, sub)
}

// A cheap replacement can strand a previously free package just below
// threshold. Try buying the missing subtotal back from that same shop.
fn repair(
    sellers: &[Seller],
    s: usize,
    shop_data: &Shop,
    basket: &mut [Basket],
    totals: &mut [i64],
) {
    let shop = &sellers[s];
    let short = shop.target as i64 - totals[s];
    if totals[s] < 0 || short <= 0 {
        return;
    }
    let mut best = shop.under as i64;
    let mut change = None;
    for g in &shop_data.groups {
        let req = g.req;
        let items = &basket[req].offers;
        for &row in &g.rows {
            if row.price == 0 {
                continue;
            }
            let qty = (short as usize).div_ceil(row.price as usize);
            if qty > row.qty {
                continue;
            }
            let used = items
                .iter()
                .find(|x| x.row.id == row.id)
                .map_or(0, |x| x.row.qty);
            if qty + used > row.qty {
                continue;
            }
            for (i, x) in items.iter().enumerate() {
                if x.shop == s || x.row.qty < qty {
                    continue;
                }
                let other = &sellers[x.shop];
                let old = totals[x.shop];
                let new = old - qty as i64 * x.row.price as i64;
                let fee = if new == 0 { 0 } else { other.fee(new as i32) };
                let cost = (row.price - x.row.price) as i64 * qty as i64
                    + shop.over as i64
                    + (fee - other.fee(old as i32)) as i64;
                if cost < best {
                    best = cost;
                    change = Some((req, i, Row { qty, ..row }));
                }
            }
        }
    }
    if let Some((k, i, row)) = change {
        let items = &mut basket[k].offers;
        let x = &mut items[i];
        totals[x.shop] -= x.row.price as i64 * row.qty as i64;
        if totals[x.shop] == 0 {
            totals[x.shop] = -1;
        }
        totals[s] += row.price as i64 * row.qty as i64;
        x.row.qty -= row.qty;
        if x.row.qty == 0 {
            items.remove(i);
        }
        if let Some(x) = items.iter_mut().find(|x| x.row.id == row.id) {
            x.row.qty += row.qty;
        } else {
            let j = items.partition_point(|x| x.row.price <= row.price);
            items.insert(j, Offer { shop: s, row });
        }
    }
}

// When only one package remains, an incomplete seller cannot finish the
// cart even if its prices are excellent. Count the still-needed prefix of
// each group, including sellers outside the heuristic's savings ceiling.
fn finishing_shop(
    f: &Compact,
    basket: &[Basket],
    selected: &[usize],
    missing: usize,
) -> Option<usize> {
    let mut best = None;
    for (s, shop) in f.sellers.iter().enumerate() {
        // The basket already includes these shops' available copies.
        if selected.contains(&s) {
            continue;
        }
        let mut count = 0;
        let mut sub = 0;
        for u in f.stock.of(s) {
            let k = u.k as usize;
            let left = f.need[k] - basket[k].filled;
            let take = left.saturating_sub(u.pos as usize).min(u.qty as usize);
            count += take;
            sub += u.price * take as i32;
        }
        if count == missing {
            let cost = sub + shop.fee(sub);
            if best.is_none_or(|(price, _)| cost < price) {
                best = Some((cost, s));
            }
        }
    }
    best.map(|(_, s)| s)
}

fn seed(f: &Compact, floors: &[i32]) -> (Option<Plan>, Vec<i32>) {
    SEED_SLACK
        .into_iter()
        .map(|slack| seed_at(f, floors, slack))
        .min_by_key(|(plan, _)| plan.as_ref().map_or(i32::MAX, |p| p.cost))
        .unwrap()
}

fn seed_at(f: &Compact, floors: &[i32], slack: i32) -> (Option<Plan>, Vec<i32>) {
    const BLOCK: usize = 64;
    let ceiling: Vec<_> = floors.iter().map(|f| f.saturating_add(slack)).collect();
    let mut basket: Vec<Basket> = f.need.iter().map(|_| Basket::default()).collect();
    let mut slots = Vec::new();
    let mut start = vec![0; f.need.len()];
    // Each candidate keeps the bound from its last evaluation; -INF removes
    // it. Each block caches an upper bound on its candidates' bounds, so a
    // block that cannot beat the running best is skipped in one step.
    let mut upper = vec![INF; f.sellers.len()];
    let mut blocks = vec![INF; f.sellers.len().div_ceil(BLOCK)];
    let mut totals = vec![-1i64; f.sellers.len()];
    let mut selected = Vec::new();
    let mut selected_shops: Vec<Shop> = Vec::new();
    let mut row_buf = Vec::new();
    let mut winning = floors.to_vec();
    let mut best = Plan {
        cost: i32::MAX,
        ..Plan::default()
    };
    let mut missing = f.need.iter().sum::<usize>();
    for round in 0..f.limit.min(12) {
        let pick = if missing > 0 && round + 1 == f.limit {
            finishing_shop(f, &basket, &selected, missing)
        } else {
            slots.clear();
            for (k, b) in basket.iter().enumerate() {
                start[k] = slots.len();
                b.displaced(f.need[k], ceiling[k], &mut slots);
            }
            let mut pick = None;
            let mut best_gain = -INF;
            for (b, top) in blocks.iter_mut().enumerate() {
                if *top <= best_gain {
                    continue;
                }
                let end = (b * BLOCK + BLOCK).min(upper.len());
                *top = -INF;
                for s in b * BLOCK..end {
                    if upper[s] > best_gain {
                        let units = f.stock.of(s);
                        let (gain, sub) = if round == 0 {
                            opening(units, &ceiling)
                        } else {
                            savings(units, &slots, &start)
                        };
                        // These estimates affect only the heuristic, never screening.
                        if gain == 0 {
                            upper[s] = -INF;
                            continue;
                        }
                        let shop = &f.sellers[s];
                        upper[s] = gain - shop.over as i64;
                        let gain = gain - shop.fee(sub as i32) as i64;
                        if gain > best_gain {
                            best_gain = gain;
                            pick = Some(s);
                        }
                    }
                    *top = (*top).max(upper[s]);
                }
            }
            if missing == 0 && best_gain <= 0 {
                break;
            }
            pick
        };
        let Some(s) = pick else {
            break;
        };
        upper[s] = -INF;
        selected.push(s);
        let shop = f.shop(s, &mut row_buf, |_, rows| rows.len());
        for g in &shop.groups {
            let b = &mut basket[g.req];
            let old = b.filled;
            b.add(s, &g.rows, f.need[g.req]);
            missing -= b.filled - old;
        }
        selected_shops.push(shop);
        if missing != 0 {
            continue;
        }
        for &j in &selected {
            totals[j] = -1;
        }
        for b in &basket {
            for x in &b.offers {
                let sub = &mut totals[x.shop];
                *sub = (*sub).max(0) + x.row.price as i64 * x.row.qty as i64;
            }
        }
        for (&j, shop) in selected.iter().zip(&selected_shops) {
            repair(&f.sellers, j, shop, &mut basket, &mut totals);
        }
        let mut cost = 0;
        for &j in &selected {
            let sub = totals[j];
            if sub >= 0 {
                cost += sub + f.sellers[j].fee(sub as i32) as i64;
            }
        }
        if cost < best.cost as i64 {
            best.cost = cost as i32;
            best.takes.clear();
            for (k, b) in basket.iter().enumerate() {
                winning[k] = b.marginal();
                best.takes
                    .extend(b.offers.iter().map(|x| (x.row.id, x.row.qty)));
            }
        }
        if round >= 5 && cost > best.cost as i64 {
            break;
        }
    }
    if best.cost == i32::MAX {
        // The item-only solution often completes sparse markets in which
        // no small collection of deep shops covers every requirement.
        for x in f.market.iter().flat_map(|b| &b.offers) {
            let sub = &mut totals[x.shop];
            *sub = (*sub).max(0) + x.row.price as i64 * x.row.qty as i64;
        }
        let mut packages = 0;
        let mut cost = 0;
        for (shop, &sub) in f.sellers.iter().zip(&totals) {
            if sub < 0 {
                continue;
            }
            packages += 1;
            cost += sub + shop.fee(sub as i32) as i64;
        }
        if packages > f.limit {
            return (None, winning);
        }
        best.cost = cost as i32;
        best.takes.extend(
            f.market
                .iter()
                .flat_map(|b| &b.offers)
                .map(|x| (x.row.id, x.row.qty)),
        );
    }
    (Some(best), winning)
}

// For a subtotal P >= T, P >= a*T + (1-a)*P at any slope in [0,1].
// Evaluate a few supporting slopes before paying for fractional pricing.
fn bound(shop: &Seller, units: &[Unit], pi: &[i64]) -> i64 {
    let mut base = 0;
    let mut least = INF;
    if shop.target == 0 {
        for u in units {
            let d = u.price as i64 * SCALE - pi[u.k as usize];
            least = least.min(d);
            base += d.min(0) * u.qty as i64;
        }
        return base + least.max(0) + shop.under as i64 * SCALE;
    }
    let mut credits = 0;
    let mut eighth = 0;
    let mut quarter = 0;
    for u in units {
        let dual = pi[u.k as usize];
        let (price, qty) = (u.price as i64, u.qty as i64);
        let d = price * SCALE - dual;
        least = least.min(d);
        base += d.min(0) * qty;
        credits += dual * qty;
        eighth += (d - price * (SCALE / 8)).min(0) * qty;
        quarter += (d - price * (SCALE / 4)).min(0) * qty;
    }
    base += least.max(0);
    let paid = base + shop.under as i64 * SCALE;
    let target = shop.target as i64 * SCALE;
    let free = base
        .max(target - credits)
        .max(eighth + target / 8)
        .max(quarter + target / 4);
    paid.min(free + shop.over as i64 * SCALE)
}

// Positive reduced costs per cent of the units of one shop, in ascending
// order of (rate, position). Rates lie in [0, SCALE] and a shop has at most
// 4096 units, so one integer key orders them totally. A threshold is usually
// filled by the first few, so select those and sort only a long remainder.
#[derive(Default)]
struct Extras {
    keys: Vec<i64>,
    ordered: usize,
}

impl Extras {
    fn clear(&mut self) {
        self.keys.clear();
        self.ordered = 0;
    }

    // The i-th cheapest as (rate, unit position).
    fn get(&mut self, i: usize) -> Option<(i64, usize)> {
        let keys = &mut self.keys[..];
        while self.ordered <= i && self.ordered < keys.len() {
            let o = self.ordered;
            if o == 8 {
                keys[o..].sort_unstable();
                self.ordered = keys.len();
                break;
            }
            let mut j = o;
            for t in o + 1..keys.len() {
                if keys[t] < keys[j] {
                    j = t;
                }
            }
            keys.swap(o, j);
            self.ordered += 1;
        }
        keys.get(i).map(|&key| (key >> 16, (key & 0xFFFF) as usize))
    }
}

// Minimize each tier independently. Fill the threshold from the cheapest
// remaining reduced cost per cent, rounding rates down. The previous
// marginal rate supplies a fast certificate when the shop is inactive.
fn relax(
    shop: &Seller,
    units: &[Unit],
    pi: &[i64],
    extra: &mut Extras,
    gradient: &mut [f64],
    rate: &mut i64,
) -> i64 {
    let mut base = 0;
    let mut left = shop.target as i64;
    let mut least = INF;
    let mut affine = left * *rate + shop.over as i64 * SCALE;
    for u in units {
        let (price, qty) = (u.price as i64, u.qty as i64);
        let diff = price * SCALE - pi[u.k as usize];
        least = least.min(diff);
        affine += (diff - price * *rate).min(0) * qty;
        if diff <= 0 {
            base += diff * qty;
            left -= price * qty;
        }
    }
    let paid = base + least.max(0) + shop.under as i64 * SCALE;
    let mut free = base + shop.over as i64 * SCALE;
    let screening = gradient.is_empty();
    let cutoff = if screening { paid } else { paid.min(0) };
    let mut used = 0usize;
    if left > 0 && free < cutoff {
        if affine >= cutoff {
            free = affine;
        } else {
            extra.clear();
            for (i, u) in units.iter().enumerate() {
                let dual = pi[u.k as usize];
                if dual <= 0 {
                    continue;
                }
                let diff = u.price as i64 * SCALE - dual;
                if diff > 0 {
                    // Exact floor: the quotient is at most SCALE and at least
                    // 2^-31 below the next integer, far beyond rounding error.
                    let rate = (diff as f64 / u.price as f64) as i64;
                    extra.keys.push(rate << 16 | i as i64);
                }
            }
            let mut remaining = left;
            *rate = SCALE;
            while let Some((r, j)) = extra.get(used) {
                used += 1;
                let cost = units[j].price as i64 * units[j].qty as i64;
                free += r * cost.min(remaining);
                remaining -= cost;
                if remaining <= 0 || free >= cutoff {
                    *rate = r;
                    break;
                }
            }
            free += remaining.max(0) * SCALE;
        }
    }
    let delta = paid.min(free.max(least.max(0) + base + shop.over as i64 * SCALE));
    if delta < 0 && !screening {
        for u in units {
            let k = u.k as usize;
            if u.price as i64 * SCALE <= pi[k] {
                gradient[k] -= u.qty as f64;
            }
        }
        // Only this call can leave free below paid, so extra.keys[..used] are already ordered.
        if free < paid && left > 0 {
            for &key in &extra.keys[..used] {
                let u = units[(key & 0xFFFF) as usize];
                let cost = u.price as i64 * u.qty as i64;
                gradient[u.k as usize] -= left.min(cost) as f64 / u.price as f64;
                left -= cost;
                if left <= 0 {
                    break;
                }
            }
        }
    }
    delta
}

fn refine(f: &Compact, prices: &mut [i64], reach: i64, bounds: &mut Vec<i64>) -> i64 {
    let ceiling: Vec<_> = prices.iter().map(|p| p + reach).collect();
    let mut active = Vec::new();
    let mut work = 0;
    let mut gradient = vec![0.0; prices.len()];
    let mut extra = Extras::default();
    for (s, shop) in f.sellers.iter().enumerate() {
        // Credits never exceed the ceiling, so these lower bounds hold
        // throughout the ascent and can be reused in final screening.
        let units = f.stock.of(s);
        let b = bound(shop, units, &ceiling);
        bounds.push(b);
        if b >= 0 {
            continue;
        }
        let mut rate = SCALE / 8;
        if relax(shop, units, &ceiling, &mut extra, &mut gradient, &mut rate) >= 0 {
            continue;
        }
        work += units.len();
        active.push((shop, units, rate));
    }
    let mut p = prices.to_vec();
    let mut direction = vec![0.0; p.len()];
    let mut lower = -INF;
    let mut stale = 0usize;
    let rounds = (300_000usize / work.max(1)).clamp(1, 80);
    for iter in 0..rounds {
        let mut value = 0;
        for (k, &qty) in f.need.iter().enumerate() {
            gradient[k] = qty as f64;
            value += qty as i64 * p[k];
        }
        for (shop, units, rate) in &mut active {
            value = value
                .saturating_add(relax(shop, units, &p, &mut extra, &mut gradient, rate).min(0));
        }
        if value > lower {
            lower = value;
            prices.copy_from_slice(&p);
            stale = 0;
        } else {
            stale += 1;
            if iter >= 20 && stale >= 10 {
                break;
            }
        }
        let mut norm = 0f64;
        for (v, &g) in direction.iter_mut().zip(&gradient) {
            *v = 0.5 * *v + g;
            norm = norm.max(v.abs());
        }
        if norm == 0.0 {
            break;
        }
        let step = 0.45 * reach as f64 / ((1.0 + iter as f64 * 0.18) * norm);
        for k in 0..p.len() {
            p[k] = (p[k] + (step * direction[k]).round() as i64).clamp(0, ceiling[k]);
        }
    }
    lower
}

// If a single-requirement seller supplies u of q copies, at most q-u
// other shops supply that requirement. Among q-u+1 strictly cheaper
// witnesses one can accept all u copies without adding a package. This
// exchange works for partial carts too and never assumes free shipping.
fn prune_singles(m: &mut Market) {
    if !m.shops.iter().any(|s| s.groups.len() == 1) {
        return;
    }
    let mut witnesses: Vec<Vec<Vec<i64>>> = vec![Vec::new(); m.need.len()];
    for s in &m.shops {
        if let [g] = s.groups.as_slice() {
            witnesses[g.req].resize_with(m.need[g.req], Vec::new);
        }
    }
    for shop in &m.shops {
        for g in &shop.groups {
            let best = &mut witnesses[g.req];
            if best.is_empty() {
                continue;
            }
            let mut sub = 0i64;
            let mut prices = g
                .rows
                .iter()
                .flat_map(|x| std::iter::repeat_n(x.price, x.qty));
            let q = best.len();
            for (i, top) in best.iter_mut().enumerate() {
                let Some(price) = prices.next() else {
                    break;
                };
                sub += price as i64;
                let cost = sub + shop.fee(sub as i32) as i64;
                let cap = q - i;
                if top.len() == cap && top[cap - 1] <= cost {
                    continue;
                }
                let j = top.partition_point(|&v| v < cost);
                top.insert(j, cost);
                top.truncate(cap);
            }
        }
    }
    m.shops.retain(|shop| {
        let [g] = shop.groups.as_slice() else {
            return true;
        };
        let best = &witnesses[g.req];
        let mut sub = 0i64;
        let prices = g
            .rows
            .iter()
            .flat_map(|x| std::iter::repeat_n(x.price, x.qty));
        for (i, (top, price)) in best.iter().zip(prices).enumerate() {
            sub += price as i64;
            let lower =
                (sub + shop.under as i64).min(sub.max(shop.target as i64) + shop.over as i64);
            if top.len() < best.len() - i || lower <= top[best.len() - i - 1] {
                return true;
            }
        }
        false
    });
}

// Screen a parsed market and return its surviving shops, materialized, with
// credits and a seed plan. Pruned shops are never materialized or sorted by id.
pub fn prepare(f: Compact) -> (Market, Vec<i64>, Option<Plan>) {
    let floors: Vec<_> = f.market.iter().map(Basket::marginal).collect();
    let (plan, winning) = seed(&f, &floors);
    let mut pi: Vec<_> = floors.iter().map(|&p| p as i64 * SCALE).collect();
    let mut row_buf = Vec::new();
    let shops = if let Some(best) = &plan {
        let floor: i64 = f
            .market
            .iter()
            .flat_map(|b| &b.offers)
            .map(|x| x.row.price as i64 * x.row.qty as i64)
            .sum();
        let units = f.need.iter().sum::<usize>() as i64;
        let premium = (best.cost as i64 - floor) * 2 * SCALE / (3 * units);
        for (p, &winner) in pi.iter_mut().zip(&winning) {
            *p = (*p + premium + winner as i64 * SCALE) / 2;
        }
        let mut bounds = Vec::with_capacity(f.sellers.len());
        let lower = refine(&f, &mut pi, reach(premium), &mut bounds);
        let gap = best.cost as i64 * SCALE - lower;
        let mut extra = Extras::default();
        let mut shops = Vec::new();
        for (s, shop) in f.sellers.iter().enumerate() {
            let units = f.stock.of(s);
            if bounds[s] > gap || bound(shop, units, &pi) > gap {
                continue;
            }
            if relax(shop, units, &pi, &mut extra, &mut [], &mut (SCALE / 8)) > gap {
                continue;
            }
            // Forcing a positive-cost copy adds at least its reduced cost
            // on top of the sum of all negative marginals, even if it earns
            // free shipping. Strict inequality keeps ties and the seed.
            // Prices ascend within a group, so the copies kept are a prefix.
            let base: i64 = units
                .iter()
                .map(|u| (u.price as i64 * SCALE - pi[u.k as usize]).min(0) * u.qty as i64)
                .sum();
            let allowance = gap - base - shop.over as i64 * SCALE;
            let shop = f.shop(s, &mut row_buf, |req, rows| {
                rows.partition_point(|x| x.price as i64 * SCALE - pi[req] <= allowance)
            });
            if !shop.groups.is_empty() {
                shops.push(shop);
            }
        }
        shops
    } else {
        refine(&f, &mut pi, reach(0), &mut Vec::new());
        (0..f.sellers.len())
            .map(|s| f.shop(s, &mut row_buf, |_, rows| rows.len()))
            .collect()
    };
    let mut m = Market {
        shops,
        need: f.need,
        limit: f.limit,
    };
    for shop in &mut m.shops {
        trim(shop, &m.need);
    }
    prune_singles(&mut m);
    (m, pi, plan)
}

#[derive(Clone, Copy, Default)]
struct CompactRow {
    price: i32,
    id: i32,
    req: u16,
    qty: u8,
}

impl CompactRow {
    #[inline]
    fn row(self) -> Row {
        Row {
            id: self.id as usize,
            price: self.price,
            qty: self.qty as usize,
        }
    }
}

struct SellerSubset {
    raw_ids: Vec<usize>,
    sellers: Vec<Seller>,
    stock: Stock,
    /// Compact rows grouped by ascending `req`, sorted by `(price, id)` within each group.
    rows: Vec<CompactRow>,
    row_ends: Vec<usize>,
}

impl SellerSubset {
    fn empty() -> Self {
        Self {
            raw_ids: Vec::new(),
            sellers: Vec::new(),
            stock: Stock {
                units: Vec::new(),
                ends: vec![0],
            },
            rows: Vec::new(),
            row_ends: vec![0],
        }
    }

    fn shop(
        &self,
        li: usize,
        buf: &mut Vec<Row>,
        mut keep: impl FnMut(usize, &[Row]) -> usize,
    ) -> Shop {
        let x = &self.sellers[li];
        let slice = &self.rows[self.row_ends[li]..self.row_ends[li + 1]];
        let mut groups = Vec::new();
        let mut i = 0;
        let len = slice.len();
        while i < len {
            let req = slice[i].req as usize;
            buf.clear();
            while i < len && slice[i].req as usize == req {
                buf.push(slice[i].row());
                i += 1;
            }
            let n = keep(req, buf);
            if n > 0 {
                groups.push(Group {
                    req,
                    rows: buf[..n].to_vec(),
                });
            }
        }
        Shop {
            under: x.under,
            over: x.over,
            target: x.target,
            groups,
        }
    }
}

/// Collect and unpack all rows for the requested sorted raw seller IDs in one
/// linear scan of `f.rows`, bucketing per seller by `req` in O(N) and building
/// exact need-capped `Stock` in ascending requirement order.
fn collect_subset(f: &Large, ids: &[usize], map: &mut [i32]) -> SellerSubset {
    let n = ids.len();
    if n == 0 {
        return SellerSubset::empty();
    }
    for (li, &id) in ids.iter().enumerate() {
        map[id] = li as i32;
    }
    let row_chunks = f.rows.as_chunks::<5>().0;
    let req_info: Vec<(u16, i32)> = f
        .remap
        .iter()
        .zip(f.demand)
        .map(|(&k, &d)| (k as u16, d))
        .collect();
    let mut counts = vec![0u32; n + 1];
    let mut hits: Vec<(u32, CompactRow)> = Vec::with_capacity((n * 32).min(row_chunks.len()));
    for r in row_chunks {
        let li = map[r[0] as usize];
        if li >= 0 {
            let (req, cap) = req_info[r[1] as usize];
            let q = r[3].min(cap);
            if q > 0 {
                counts[li as usize + 1] += 1;
                hits.push((
                    li as u32,
                    CompactRow {
                        price: r[2],
                        id: r[4],
                        req,
                        qty: q as u8,
                    },
                ));
            }
        }
    }
    for &id in ids {
        map[id] = -1;
    }

    let mut sum = 0u32;
    let mut row_ends = Vec::with_capacity(n + 1);
    row_ends.push(0usize);
    for li in 0..n {
        let c = counts[li + 1];
        counts[li + 1] = sum;
        sum += c;
        row_ends.push(sum as usize);
    }
    let total = sum as usize;
    let mut rows = vec![CompactRow::default(); total];
    for &(li, cr) in &hits {
        let slot = &mut counts[li as usize + 1];
        rows[*slot as usize] = cr;
        *slot += 1;
    }

    let r_len = f.need.len();
    let use_bucket = r_len <= 256;
    let mut by_req = if use_bucket {
        vec![0u32; r_len]
    } else {
        Vec::new()
    };
    let mut tmp: Vec<CompactRow> = Vec::new();
    let mut sellers = Vec::with_capacity(n);
    let mut stock_units: Vec<Unit> = Vec::with_capacity(total);
    let mut stock_ends = Vec::with_capacity(n + 1);
    stock_ends.push(0);
    for (li, &id) in ids.iter().enumerate() {
        let slice = &mut rows[row_ends[li]..row_ends[li + 1]];
        let len = slice.len();
        if len > 1 {
            if use_bucket && len > 16 {
                by_req.fill(0);
                for r in slice.iter() {
                    by_req[r.req as usize] += 1;
                }
                let mut acc = 0u32;
                for at in &mut by_req {
                    (*at, acc) = (acc, acc + *at);
                }
                tmp.resize(len, CompactRow::default());
                for &r in slice.iter() {
                    let slot = &mut by_req[r.req as usize];
                    tmp[*slot as usize] = r;
                    *slot += 1;
                }
                slice.copy_from_slice(&tmp[..len]);
                // Sort each contiguous requirement run by (price, id).
                let mut i = 0;
                while i < len {
                    let k = slice[i].req;
                    let mut next = i + 1;
                    while next < len && slice[next].req == k {
                        next += 1;
                    }
                    let rlen = next - i;
                    if rlen == 2 {
                        if (slice[i].price, slice[i].id as u32)
                            > (slice[i + 1].price, slice[i + 1].id as u32)
                        {
                            slice.swap(i, i + 1);
                        }
                    } else if rlen > 2 {
                        // Prices are strictly positive on the non-general path.
                        slice[i..next].sort_unstable_by_key(|r| {
                            ((r.price as u64) << 32) | (r.id as u32 as u64)
                        });
                    }
                    i = next;
                }
            } else {
                slice.sort_unstable_by_key(|r| (r.req, r.price, r.id as u32));
            }
        }
        let mut i = 0;
        while i < len {
            let k = slice[i].req as usize;
            let q = f.need[k];
            let mut pos = 0;
            while i < len && slice[i].req as usize == k {
                if pos < q {
                    let r = slice[i];
                    let take = (r.qty as usize).min(q - pos);
                    if take > 0 {
                        stock_units.push(Unit {
                            price: r.price,
                            k: k as u16,
                            qty: take as u8,
                            pos: pos as u8,
                        });
                        pos += take;
                    }
                }
                i += 1;
            }
        }
        stock_ends.push(stock_units.len());
        sellers.push(f.seller(id));
    }
    SellerSubset {
        raw_ids: ids.to_vec(),
        sellers,
        stock: Stock {
            units: stock_units,
            ends: stock_ends,
        },
        rows,
        row_ends,
    }
}

fn materialize_one(f: &Large, id: usize, raw: &mut Vec<(u32, Row)>) -> Shop {
    let row_chunks = f.rows.as_chunks::<5>().0;
    raw.clear();
    let target_id = id as i32;
    for r in row_chunks {
        if r[0] == target_id {
            let rq = r[1] as usize;
            let cap = f.demand[rq] as usize;
            raw.push((
                f.remap[rq],
                Row {
                    id: r[4] as usize,
                    price: r[2],
                    qty: (r[3] as usize).min(cap),
                },
            ));
        }
    }
    if raw.len() > 1 {
        raw.sort_unstable_by_key(|&(req, r)| (req, r.price, r.id as u32));
    }
    let mut groups = Vec::new();
    let mut i = 0;
    let len = raw.len();
    while i < len {
        let req = raw[i].0 as usize;
        let start = i;
        while i < len && raw[i].0 as usize == req {
            i += 1;
        }
        groups.push(Group {
            req,
            rows: raw[start..i].iter().map(|x| x.1).collect(),
        });
    }
    let s = f.seller(id);
    Shop {
        under: s.under,
        over: s.over,
        target: s.target,
        groups,
    }
}

fn repair_rules(
    rules: &[i32],
    s: usize,
    shop_data: &Shop,
    basket: &mut [Basket],
    totals: &mut [i64],
) {
    let [under, over, target] = rules[3 * s..3 * s + 3] else {
        unreachable!()
    };
    let short = target as i64 - totals[s];
    if totals[s] < 0 || short <= 0 {
        return;
    }
    let mut best = under as i64;
    let mut change = None;
    for g in &shop_data.groups {
        let req = g.req;
        let items = &basket[req].offers;
        for &row in &g.rows {
            if row.price == 0 {
                continue;
            }
            let qty = (short as usize).div_ceil(row.price as usize);
            if qty > row.qty {
                continue;
            }
            let used = items
                .iter()
                .find(|x| x.row.id == row.id)
                .map_or(0, |x| x.row.qty);
            if qty + used > row.qty {
                continue;
            }
            for (i, x) in items.iter().enumerate() {
                if x.shop == s || x.row.qty < qty {
                    continue;
                }
                let [ou, oo, ot] = rules[3 * x.shop..3 * x.shop + 3] else {
                    unreachable!()
                };
                let other_fee = |sub: i32| if sub >= ot { oo } else { ou };
                let old = totals[x.shop];
                let new = old - qty as i64 * x.row.price as i64;
                let fee = if new == 0 { 0 } else { other_fee(new as i32) };
                let cost = (row.price - x.row.price) as i64 * qty as i64
                    + over as i64
                    + (fee - other_fee(old as i32)) as i64;
                if cost < best {
                    best = cost;
                    change = Some((req, i, Row { qty, ..row }));
                }
            }
        }
    }
    if let Some((k, i, row)) = change {
        let items = &mut basket[k].offers;
        let x = &mut items[i];
        totals[x.shop] -= x.row.price as i64 * row.qty as i64;
        if totals[x.shop] == 0 {
            totals[x.shop] = -1;
        }
        totals[s] += row.price as i64 * row.qty as i64;
        x.row.qty -= row.qty;
        if x.row.qty == 0 {
            items.remove(i);
        }
        if let Some(x) = items.iter_mut().find(|x| x.row.id == row.id) {
            x.row.qty += row.qty;
        } else {
            let j = items.partition_point(|x| x.row.price <= row.price);
            items.insert(j, Offer { shop: s, row });
        }
    }
}

fn finishing_shop_large(
    f: &Large,
    basket: &[Basket],
    selected: &[usize],
    missing: usize,
    map: &mut [i32],
) -> Option<usize> {
    let row_chunks = f.rows.as_chunks::<5>().0;
    let raw_left: Vec<i32> = (0..f.demand.len())
        .map(|rq| {
            if f.demand[rq] <= 0 {
                return 0;
            }
            let k = f.remap[rq] as usize;
            if k < f.need.len() {
                (f.need[k] - basket[k].filled) as i32
            } else {
                0
            }
        })
        .collect();
    let mut uncapped = vec![0usize; f.sellers];
    for r in row_chunks {
        let left = raw_left[r[1] as usize];
        if left > 0 {
            uncapped[r[0] as usize] += r[3].min(left) as usize;
        }
    }
    let cands: Vec<usize> = (0..f.sellers)
        .filter(|&id| uncapped[id] >= missing && !selected.contains(&id))
        .collect();
    if cands.is_empty() {
        return None;
    }
    let sub = collect_subset(f, &cands, map);
    let mut best = None;
    for (li, &raw_id) in sub.raw_ids.iter().enumerate() {
        let shop = &sub.sellers[li];
        let mut count = 0;
        let mut spend = 0;
        for u in sub.stock.of(li) {
            let k = u.k as usize;
            let left = f.need[k] - basket[k].filled;
            let take = left.saturating_sub(u.pos as usize).min(u.qty as usize);
            count += take;
            spend += u.price * take as i32;
        }
        if count == missing {
            let cost = spend + shop.fee(spend);
            if best.is_none_or(|(price, _)| cost < price) {
                best = Some((cost, raw_id));
            }
        }
    }
    best.map(|(_, id)| id)
}

/// The best of `seed_large_at` over `SEED_SLACK`.
fn seed_large(
    f: &Large,
    floors: &[i32],
    map: &mut [i32],
) -> (Option<Plan>, Vec<i32>, SellerSubset) {
    SEED_SLACK
        .into_iter()
        .map(|slack| seed_large_at(f, floors, slack, map))
        .min_by_key(|(plan, ..)| plan.as_ref().map_or(i32::MAX, |p| p.cost))
        .unwrap()
}

/// Heuristic seed for large-seller markets: pre-filters to sellers whose
/// uncapped opening gain beats their minimum reachable shipping fee (capped to
/// the top 512), then collects their complete rows once and returns the
/// `SellerSubset` so `refine` and `screen` reuse it without re-scanning.
fn seed_large_at(
    f: &Large,
    floors: &[i32],
    slack: i32,
    map: &mut [i32],
) -> (Option<Plan>, Vec<i32>, SellerSubset) {
    const BLOCK: usize = 64;
    const CAP: usize = 512;
    let ceiling: Vec<_> = floors.iter().map(|x| x.saturating_add(slack)).collect();
    let r_raw = f.demand.len();
    let mut raw_ceil = vec![0i32; r_raw];
    for rq in 0..r_raw {
        if f.demand[rq] > 0 {
            let k = f.remap[rq] as usize;
            if k < ceiling.len() {
                raw_ceil[rq] = ceiling[k];
            }
        }
    }

    let row_chunks = f.rows.as_chunks::<5>().0;
    let mut open_gain = vec![0i32; f.sellers];
    let mut open_sub = vec![0i32; f.sellers];
    for r in row_chunks {
        let rq = r[1] as usize;
        let price = r[2];
        let c = raw_ceil[rq];
        if price < c {
            let q = r[3].min(f.demand[rq]);
            if q > 0 {
                let seller = r[0] as usize;
                open_gain[seller] = open_gain[seller].saturating_add((c - price).saturating_mul(q));
                open_sub[seller] = open_sub[seller].saturating_add(price.saturating_mul(q));
            }
        }
    }

    let mut pos_cands: Vec<(i32, usize)> = Vec::new();
    for id in 0..f.sellers {
        let g = open_gain[id];
        if g <= 0 {
            continue;
        }
        let [under, over, target] = f.rules[3 * id..3 * id + 3] else {
            unreachable!()
        };
        let min_fee = if open_sub[id] >= target { over } else { under };
        let net = g - min_fee;
        if net > 0 {
            pos_cands.push((net, id));
        }
    }
    if pos_cands.len() < 64 {
        pos_cands.clear();
        for id in 0..f.sellers {
            let g = open_gain[id];
            if g <= 0 {
                continue;
            }
            let [under, over, target] = f.rules[3 * id..3 * id + 3] else {
                unreachable!()
            };
            let min_fee = if open_sub[id] >= target { over } else { under };
            pos_cands.push((g - min_fee, id));
        }
        if pos_cands.len() > 128 {
            pos_cands.select_nth_unstable_by(128, |a, b| b.0.cmp(&a.0));
            pos_cands.truncate(128);
        }
    } else if pos_cands.len() > CAP {
        pos_cands.select_nth_unstable_by(CAP, |a, b| b.0.cmp(&a.0));
        pos_cands.truncate(CAP);
    }
    let mut seed_ids: Vec<usize> = pos_cands.iter().map(|&(_, id)| id).collect();
    seed_ids.sort_unstable();

    let sub = collect_subset(f, &seed_ids, map);
    let m = sub.raw_ids.len();

    let mut basket: Vec<Basket> = f.need.iter().map(|_| Basket::default()).collect();
    let mut slots = Vec::new();
    let mut start = vec![0; f.need.len()];
    let mut upper = vec![INF; m];
    let mut blocks = vec![INF; m.div_ceil(BLOCK)];
    let mut totals = vec![-1i64; f.sellers];
    let mut selected = Vec::new();
    let mut selected_shops: Vec<Shop> = Vec::new();
    let mut row_buf = Vec::new();
    let mut raw_buf = Vec::new();
    let mut winning = floors.to_vec();
    let mut best = Plan {
        cost: i32::MAX,
        ..Plan::default()
    };
    let mut missing = f.need.iter().sum::<usize>();
    for round in 0..f.limit.min(12) {
        let mut from_sub: Option<usize> = None;
        let pick = if missing > 0 && round + 1 == f.limit {
            finishing_shop_large(f, &basket, &selected, missing, map)
        } else {
            slots.clear();
            for (k, b) in basket.iter().enumerate() {
                start[k] = slots.len();
                b.displaced(f.need[k], ceiling[k], &mut slots);
            }
            let mut pick_li = None;
            let mut best_gain = -INF;
            for (b, top) in blocks.iter_mut().enumerate() {
                if *top <= best_gain {
                    continue;
                }
                let end = (b * BLOCK + BLOCK).min(upper.len());
                *top = -INF;
                for li in b * BLOCK..end {
                    if upper[li] > best_gain {
                        let units = sub.stock.of(li);
                        let (gain, spend) = if round == 0 {
                            opening(units, &ceiling)
                        } else {
                            savings(units, &slots, &start)
                        };
                        if gain == 0 {
                            upper[li] = -INF;
                            continue;
                        }
                        let shop = &sub.sellers[li];
                        upper[li] = gain - shop.over as i64;
                        let gain = gain - shop.fee(spend as i32) as i64;
                        if gain > best_gain {
                            best_gain = gain;
                            pick_li = Some(li);
                        }
                    }
                    *top = (*top).max(upper[li]);
                }
            }
            if missing == 0 && best_gain <= 0 {
                break;
            }
            from_sub = pick_li;
            pick_li.map(|li| {
                upper[li] = -INF;
                sub.raw_ids[li]
            })
        };
        let Some(raw_id) = pick else {
            break;
        };
        selected.push(raw_id);
        let shop = if let Some(li) = from_sub {
            sub.shop(li, &mut row_buf, |_, rows| rows.len())
        } else {
            materialize_one(f, raw_id, &mut raw_buf)
        };
        for g in &shop.groups {
            let b = &mut basket[g.req];
            let old = b.filled;
            b.add(raw_id, &g.rows, f.need[g.req]);
            missing -= b.filled - old;
        }
        selected_shops.push(shop);
        if missing != 0 {
            continue;
        }
        for &j in &selected {
            totals[j] = -1;
        }
        for b in &basket {
            for x in &b.offers {
                let spend = &mut totals[x.shop];
                *spend = (*spend).max(0) + x.row.price as i64 * x.row.qty as i64;
            }
        }
        for (&j, shop) in selected.iter().zip(&selected_shops) {
            repair_rules(f.rules, j, shop, &mut basket, &mut totals);
        }
        let mut cost = 0;
        for &j in &selected {
            let spend = totals[j];
            if spend >= 0 {
                cost += spend + f.seller(j).fee(spend as i32) as i64;
            }
        }
        if cost < best.cost as i64 {
            best.cost = cost as i32;
            best.takes.clear();
            for (k, b) in basket.iter().enumerate() {
                winning[k] = b.marginal();
                best.takes
                    .extend(b.offers.iter().map(|x| (x.row.id, x.row.qty)));
            }
        }
        if round >= 5 && cost > best.cost as i64 {
            break;
        }
    }
    if best.cost == i32::MAX {
        for x in f.market.iter().flat_map(|b| &b.offers) {
            let spend = &mut totals[x.shop];
            *spend = (*spend).max(0) + x.row.price as i64 * x.row.qty as i64;
        }
        let mut packages = 0;
        let mut cost = 0;
        for (id, &spend) in totals.iter().enumerate() {
            if spend < 0 {
                continue;
            }
            packages += 1;
            cost += spend + f.seller(id).fee(spend as i32) as i64;
        }
        if packages > f.limit {
            return (None, winning, sub);
        }
        best.cost = cost as i32;
        best.takes.extend(
            f.market
                .iter()
                .flat_map(|b| &b.offers)
                .map(|x| (x.row.id, x.row.qty)),
        );
    }
    (Some(best), winning, sub)
}

fn refine_refs<'a>(
    items: &[(&'a Seller, &'a [Unit])],
    need: &[usize],
    prices: &mut [i64],
    ceiling: &[i64],
    reach: i64,
    bounds: &mut Vec<i64>,
) -> i64 {
    let mut active = Vec::new();
    let mut work = 0;
    let mut gradient = vec![0.0; prices.len()];
    let mut extra = Extras::default();
    for &(shop, units) in items {
        let b = bound(shop, units, ceiling);
        bounds.push(b);
        if b >= 0 {
            continue;
        }
        let mut rate = SCALE / 8;
        if relax(shop, units, ceiling, &mut extra, &mut gradient, &mut rate) >= 0 {
            continue;
        }
        work += units.len();
        active.push((shop, units, rate));
    }
    let mut p = prices.to_vec();
    let mut direction = vec![0.0; p.len()];
    let mut lower = -INF;
    let mut stale = 0usize;
    let rounds = (300_000usize / work.max(1)).clamp(1, 80);
    for iter in 0..rounds {
        let mut value = 0;
        for (k, &qty) in need.iter().enumerate() {
            gradient[k] = qty as f64;
            value += qty as i64 * p[k];
        }
        for (shop, units, rate) in &mut active {
            value = value
                .saturating_add(relax(shop, units, &p, &mut extra, &mut gradient, rate).min(0));
        }
        if value > lower {
            lower = value;
            prices.copy_from_slice(&p);
            stale = 0;
        } else {
            stale += 1;
            if iter >= 20 && stale >= 10 {
                break;
            }
        }
        let mut norm = 0f64;
        for (v, &g) in direction.iter_mut().zip(&gradient) {
            *v = 0.5 * *v + g;
            norm = norm.max(v.abs());
        }
        if norm == 0.0 {
            break;
        }
        let step = 0.45 * reach as f64 / ((1.0 + iter as f64 * 0.18) * norm);
        for k in 0..p.len() {
            p[k] = (p[k] + (step * direction[k]).round() as i64).clamp(0, ceiling[k]);
        }
    }
    lower
}

/// Sound per-seller lower bound on `bound(shop, exact_units, pi)` for any
/// `pi <= ceiling`, computed in one linear scan over `f.rows` without
/// sorting or deduplicating sellers. Dropping extra copies beyond `need[k]`
/// or omitting `least.max(0)` and `target - credits` can only lower the bound.
fn stream_bounds(f: &Large, ceiling: &[i64]) -> Vec<i64> {
    let r_raw = f.demand.len();
    let row_chunks = f.rows.as_chunks::<5>().0;
    let max_c = ceiling.iter().copied().max().unwrap_or(0);
    let mut out = vec![INF; f.sellers];

    if max_c <= (i32::MAX as i64 / 4) * 256 {
        #[derive(Clone, Copy, Default)]
        struct Acc32 {
            base: i32,
            eighth: i32,
            quarter: i32,
        }
        let mut c256 = vec![0i32; r_raw];
        let mut max_p4 = vec![0i32; r_raw];
        for rq in 0..r_raw {
            if f.demand[rq] > 0 {
                let k = f.remap[rq] as usize;
                if k < ceiling.len() {
                    let c = ((ceiling[k] + 255) >> 8) as i32;
                    c256[rq] = c;
                    max_p4[rq] = if c > 0 { (c + 191) / 192 } else { 0 };
                }
            }
        }
        let mut acc = vec![Acc32::default(); f.sellers];
        for r in row_chunks {
            let rq = r[1] as usize;
            let price = r[2];
            if price >= max_p4[rq] {
                continue;
            }
            let qty = r[3].min(f.demand[rq]);
            if qty <= 0 {
                continue;
            }
            let d = price * 256 - c256[rq];
            let a = &mut acc[r[0] as usize];
            if d < 0 {
                a.base = a.base.saturating_add(d.saturating_mul(qty));
            }
            let d8 = d - price * 32;
            if d8 < 0 {
                a.eighth = a.eighth.saturating_add(d8.saturating_mul(qty));
            }
            let d4 = d - price * 64;
            if d4 < 0 {
                a.quarter = a.quarter.saturating_add(d4.saturating_mul(qty));
            }
        }
        for id in 0..f.sellers {
            if f.has_row[id] == 0 {
                continue;
            }
            let a = &acc[id];
            let [under, over, target] = f.rules[3 * id..3 * id + 3] else {
                unreachable!()
            };
            let base = a.base as i64 * 256;
            let paid = base + under as i64 * SCALE;
            out[id] = if target == 0 {
                paid
            } else {
                let t = target as i64 * SCALE;
                let free = base
                    .max(a.eighth as i64 * 256 + t / 8)
                    .max(a.quarter as i64 * 256 + t / 4);
                paid.min(free + over as i64 * SCALE)
            };
        }
    } else {
        #[derive(Clone, Copy, Default)]
        struct Acc64 {
            base: i64,
            eighth: i64,
            quarter: i64,
        }
        let mut c_raw = vec![0i64; r_raw];
        let mut max_p4 = vec![0i64; r_raw];
        for rq in 0..r_raw {
            if f.demand[rq] > 0 {
                let k = f.remap[rq] as usize;
                if k < ceiling.len() {
                    let c = ceiling[k];
                    c_raw[rq] = c;
                    max_p4[rq] = if c > 0 {
                        (c as u64 * 4).div_ceil((3 * SCALE) as u64) as i64
                    } else {
                        0
                    };
                }
            }
        }
        let mut acc = vec![Acc64::default(); f.sellers];
        for r in row_chunks {
            let rq = r[1] as usize;
            let price = r[2] as i64;
            if price >= max_p4[rq] {
                continue;
            }
            let qty = r[3].min(f.demand[rq]) as i64;
            if qty <= 0 {
                continue;
            }
            let d = price * SCALE - c_raw[rq];
            let a = &mut acc[r[0] as usize];
            if d < 0 {
                a.base = a.base.saturating_add(d.saturating_mul(qty));
            }
            let d8 = d - price * (SCALE / 8);
            if d8 < 0 {
                a.eighth = a.eighth.saturating_add(d8.saturating_mul(qty));
            }
            let d4 = d - price * (SCALE / 4);
            if d4 < 0 {
                a.quarter = a.quarter.saturating_add(d4.saturating_mul(qty));
            }
        }
        for id in 0..f.sellers {
            if f.has_row[id] == 0 {
                continue;
            }
            let a = &acc[id];
            let [under, over, target] = f.rules[3 * id..3 * id + 3] else {
                unreachable!()
            };
            let base = a.base;
            let paid = base + under as i64 * SCALE;
            out[id] = if target == 0 {
                paid
            } else {
                let t = target as i64 * SCALE;
                let free = base.max(a.eighth + t / 8).max(a.quarter + t / 4);
                paid.min(free + over as i64 * SCALE)
            };
        }
    }
    out
}

pub fn prepare_large(f: Large) -> (Market, Vec<i64>, Option<Plan>) {
    let mut map = vec![-1i32; f.sellers];
    let floors: Vec<_> = f.market.iter().map(Basket::marginal).collect();
    let (plan, winning, seed_sub) = seed_large(&f, &floors, &mut map);
    let mut pi: Vec<_> = floors.iter().map(|&p| p as i64 * SCALE).collect();
    let mut row_buf = Vec::new();
    let shops = if let Some(best) = &plan {
        let floor: i64 = f
            .market
            .iter()
            .flat_map(|b| &b.offers)
            .map(|x| x.row.price as i64 * x.row.qty as i64)
            .sum();
        let units = f.need.iter().sum::<usize>() as i64;
        let premium = (best.cost as i64 - floor) * 2 * SCALE / (3 * units);
        for (p, &winner) in pi.iter_mut().zip(&winning) {
            *p = (*p + premium + winner as i64 * SCALE) / 2;
        }
        let ceiling: Vec<_> = pi.iter().map(|p| p + reach(premium)).collect();
        let approx = stream_bounds(&f, &ceiling);

        // Reuse `seed_sub` for any active or screen seller already collected.
        let mut seed_pos = vec![-1i32; f.sellers];
        for (li, &id) in seed_sub.raw_ids.iter().enumerate() {
            seed_pos[id] = li as i32;
        }

        let active_ids: Vec<usize> = (0..f.sellers).filter(|&id| approx[id] < 0).collect();
        let miss_active_ids: Vec<usize> = active_ids
            .iter()
            .copied()
            .filter(|&id| seed_pos[id] < 0)
            .collect();
        let miss_active_sub = collect_subset(&f, &miss_active_ids, &mut map);

        // Locate each active seller as (from_seed, local_index).
        let mut active_loc: Vec<(bool, usize)> = Vec::with_capacity(active_ids.len());
        let mut mi = 0usize;
        for &id in &active_ids {
            let sp = seed_pos[id];
            if sp >= 0 {
                active_loc.push((true, sp as usize));
            } else {
                active_loc.push((false, mi));
                mi += 1;
            }
        }
        let active_refs: Vec<(&Seller, &[Unit])> = active_loc
            .iter()
            .map(|&(in_seed, li)| {
                let sub = if in_seed { &seed_sub } else { &miss_active_sub };
                (&sub.sellers[li], sub.stock.of(li))
            })
            .collect();
        let mut active_bounds = Vec::with_capacity(active_ids.len());
        let lower = refine_refs(
            &active_refs,
            &f.need,
            &mut pi,
            &ceiling,
            reach(premium),
            &mut active_bounds,
        );
        let gap = best.cost as i64 * SCALE - lower;

        let extra_ids: Vec<usize> = (0..f.sellers)
            .filter(|&id| approx[id] >= 0 && approx[id] <= gap)
            .collect();
        let miss_extra_ids: Vec<usize> = extra_ids
            .iter()
            .copied()
            .filter(|&id| seed_pos[id] < 0)
            .collect();
        let miss_extra_sub = collect_subset(&f, &miss_extra_ids, &mut map);

        let mut extra = Extras::default();
        let mut shops = Vec::new();
        let mut ai = 0usize;
        let mut ei = 0usize;
        let mut emi = 0usize;
        let mut check_and_push = |sub: &SellerSubset, li: usize, pre_bound: Option<i64>| {
            let shop = &sub.sellers[li];
            let units = sub.stock.of(li);
            if pre_bound.is_some_and(|b| b > gap) || bound(shop, units, &pi) > gap {
                return;
            }
            if relax(shop, units, &pi, &mut extra, &mut [], &mut (SCALE / 8)) > gap {
                return;
            }
            let base: i64 = units
                .iter()
                .map(|u| (u.price as i64 * SCALE - pi[u.k as usize]).min(0) * u.qty as i64)
                .sum();
            let allowance = gap - base - shop.over as i64 * SCALE;
            let shop = sub.shop(li, &mut row_buf, |req, rows| {
                rows.partition_point(|x| x.price as i64 * SCALE - pi[req] <= allowance)
            });
            if !shop.groups.is_empty() {
                shops.push(shop);
            }
        };
        // Merge active and extra candidates in ascending raw seller order.
        while ai < active_ids.len() || ei < extra_ids.len() {
            let take_active =
                ei == extra_ids.len() || (ai < active_ids.len() && active_ids[ai] < extra_ids[ei]);
            if take_active {
                let (in_seed, li) = active_loc[ai];
                let sub = if in_seed { &seed_sub } else { &miss_active_sub };
                check_and_push(sub, li, Some(active_bounds[ai]));
                ai += 1;
            } else {
                let sp = seed_pos[extra_ids[ei]];
                if sp >= 0 {
                    check_and_push(&seed_sub, sp as usize, None);
                } else {
                    check_and_push(&miss_extra_sub, emi, None);
                    emi += 1;
                }
                ei += 1;
            }
        }
        shops
    } else {
        let all_ids: Vec<usize> = (0..f.sellers).filter(|&id| f.has_row[id] != 0).collect();
        let all_sub = collect_subset(&f, &all_ids, &mut map);
        let ceiling: Vec<_> = pi.iter().map(|p| p + reach(0)).collect();
        let refs: Vec<(&Seller, &[Unit])> = (0..all_ids.len())
            .map(|li| (&all_sub.sellers[li], all_sub.stock.of(li)))
            .collect();
        refine_refs(&refs, &f.need, &mut pi, &ceiling, reach(0), &mut Vec::new());
        (0..all_ids.len())
            .map(|li| all_sub.shop(li, &mut row_buf, |_, rows| rows.len()))
            .collect()
    };
    let mut m = Market {
        shops,
        need: f.need,
        limit: f.limit,
    };
    for shop in &mut m.shops {
        trim(shop, &m.need);
    }
    prune_singles(&mut m);
    (m, pi, plan)
}
