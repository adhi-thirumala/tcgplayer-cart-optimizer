//! Every order a plan as cheap as the best one can contain.
//!
//! With credits `pi`, a plan costs `sum pi * need` plus each order's reduced
//! cost, and `floor` adds up the least any shop can contribute. So an order of
//! shop s raises the floor by its reduced cost less what s contributed to it,
//! and one that lifts it past the best plan is in no plan as cheap
//! (`order_excluded` in proofs/CartBounds.lean). Under a package limit each
//! order also pays `package`, credited back for `limit` of them.
use crate::{model::*, package, reduced};

/// One shop's purchase: what it costs with shipping, and its rows.
pub struct Order {
    pub cost: i32,
    /// (requirement, copies), ascending.
    pub units: Vec<(usize, usize)>,
    /// (listing index, copies).
    pub takes: Vec<(usize, usize)>,
}

/// Steps one shop may take before it is modelled listing by listing instead,
/// and all shops together.
const STEPS: usize = 100_000;
const TOTAL: usize = 2_000_000;

struct Item {
    req: usize,
    row: Row,
    /// Reduced cost per copy, plain and discounted by the tier's slope.
    plain: i64,
    adjusted: i64,
    /// Whether this is the first row of its requirement.
    first: bool,
}

/// Least cost of anything the remaining rows can add, and the most spend.
#[derive(Clone, Copy, Default)]
struct Rest {
    plain: i64,
    adjusted: i64,
    reach: i64,
}

struct Walk<'a> {
    items: Vec<Item>,
    rest: Vec<Rest>,
    need: &'a [usize],
    /// Free tier: the subtotal it takes. Paid tier: the subtotal it must stay below.
    target: i64,
    free: bool,
    slope: i64,
    room: i64,
    fee: i32,
    picked: Vec<(usize, usize)>,
    out: Vec<Order>,
    steps: usize,
}

impl Walk<'_> {
    /// False once the shop has used up its steps.
    fn visit(&mut self, i: usize, taken: usize, spend: i64, plain: i64, adjusted: i64) -> bool {
        if self.steps == 0 {
            return false;
        }
        self.steps -= 1;
        let rest = self.rest[i];
        if plain + rest.plain > self.room
            || adjusted + rest.adjusted > self.room
            || (self.free && spend + rest.reach < self.target)
        {
            return true;
        }
        if i == self.items.len() {
            if !self.picked.is_empty() {
                self.emit(spend);
            }
            return true;
        }
        let x = &self.items[i];
        let (req, row, dp, da) = (x.req, x.row, x.plain, x.adjusted);
        let taken = if x.first { 0 } else { taken };
        let most = row.qty.min(self.need[req] - taken);
        for q in 0..=most {
            let paid = spend + i64::from(row.price) * q as i64;
            // Below the target a requirement's cheapest copies always do.
            let next = if !self.free && q < most {
                (i + 1..self.items.len())
                    .find(|&j| self.items[j].first)
                    .unwrap_or(self.items.len())
            } else {
                i + 1
            };
            if !self.free && self.target > 0 && paid >= self.target {
                break;
            }
            if q > 0 {
                self.picked.push((i, q));
            }
            let within = self.visit(
                next,
                taken + q,
                paid,
                plain + dp * q as i64,
                adjusted + da * q as i64,
            );
            if q > 0 {
                self.picked.pop();
            }
            if !within {
                return false;
            }
        }
        true
    }

    fn emit(&mut self, spend: i64) {
        let mut units: Vec<(usize, usize)> = Vec::with_capacity(self.picked.len());
        let mut takes = Vec::with_capacity(self.picked.len());
        for &(i, q) in &self.picked {
            let x = &self.items[i];
            takes.push((x.row.id, q));
            match units.last_mut() {
                Some(u) if u.0 == x.req => u.1 += q,
                _ => units.push((x.req, q)),
            }
        }
        self.out.push(Order {
            cost: spend as i32 + self.fee,
            units,
            takes,
        });
    }
}

/// The orders of `shop` with reduced cost at most `room`, the cheapest for each
/// choice of copies; None if there are too many to list. `price` is the
/// shop's own price under `pi`.
fn list(
    shop: &Shop,
    pi: &[i64],
    need: &[usize],
    price: Price,
    room: i64,
    budget: &mut usize,
) -> Option<Vec<Order>> {
    let mut out = Vec::new();
    for free in [false, true] {
        let (fee, slope) = if free {
            (shop.over, price.slope)
        } else {
            (shop.under, 0)
        };
        if free && shop.target == 0 {
            break;
        }
        let mut items = Vec::new();
        for g in &shop.groups {
            for (k, &row) in g.rows.iter().enumerate() {
                let cents = i64::from(row.price);
                items.push(Item {
                    req: g.req,
                    row,
                    plain: cents * SCALE - pi[g.req],
                    adjusted: cents * (SCALE - slope) - pi[g.req],
                    first: k == 0,
                });
            }
        }
        // A requirement adds at most `need` copies; its rows ascend in price.
        let mut rest = vec![Rest::default(); items.len() + 1];
        let mut later = Rest::default();
        let mut end = items.len();
        for i in (0..items.len()).rev() {
            let mut r = later;
            let mut left = need[items[i].req];
            for x in &items[i..end] {
                let q = x.row.qty.min(left) as i64;
                r.plain += x.plain.min(0) * q;
                r.adjusted += x.adjusted.min(0) * q;
                left -= q as usize;
            }
            let mut left = need[items[i].req];
            for x in items[i..end].iter().rev() {
                let q = x.row.qty.min(left);
                r.reach += i64::from(x.row.price) * q as i64;
                left -= q;
            }
            rest[i] = r;
            if items[i].first {
                later = r;
                end = i;
            }
        }
        let mut walk = Walk {
            items,
            rest,
            need,
            target: i64::from(shop.target),
            free,
            slope,
            room,
            fee,
            picked: Vec::new(),
            out,
            steps: STEPS.min(*budget),
        };
        let plain = i64::from(fee) * SCALE;
        let adjusted = plain + walk.slope * walk.target;
        let given = walk.steps;
        let within = walk.visit(0, 0, 0, plain, adjusted);
        *budget -= given - walk.steps;
        if !within {
            return None;
        }
        out = walk.out;
    }
    out.sort_by(|a, b| a.units.cmp(&b.units).then(a.cost.cmp(&b.cost)));
    out.dedup_by(|b, a| a.units == b.units);
    Some(out)
}

/// Per shop, every order a plan costing at most `best` can contain, given the
/// shops' prices `p` under credits `pi` with bound `floor`. None for a shop
/// with too many to list.
pub fn within<'a>(
    m: &'a Market,
    pi: &'a [i64],
    p: &'a [Price],
    floor: i64,
    best: i32,
) -> impl Iterator<Item = Option<Vec<Order>>> + 'a {
    let gap = i64::from(best) * SCALE - floor;
    let package = package(m, p);
    let mut budget = TOTAL;
    m.shops.iter().zip(p).map(move |(shop, &price)| {
        let own = reduced(price) + package;
        if own > gap {
            return Some(Vec::new());
        }
        list(
            shop,
            pi,
            &m.need,
            price,
            gap + own.min(0) - package,
            &mut budget,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{prices, pricing::Pricer};

    struct Rng(u64);
    impl Rng {
        fn below(&mut self, n: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % n
        }
    }

    /// Every purchase of one shop: copies per requirement and cost.
    fn purchases(shop: &Shop, need: &[usize]) -> Vec<(Vec<usize>, i32)> {
        let mut all = vec![(vec![0; need.len()], 0)];
        for g in &shop.groups {
            for row in &g.rows {
                for i in 0..all.len() {
                    let (units, spend) = all[i].clone();
                    for q in 1..=row.qty.min(need[g.req] - units[g.req]) {
                        let mut units = units.clone();
                        units[g.req] += q;
                        all.push((units, spend + row.price * q as i32));
                    }
                }
            }
        }
        for (units, cost) in &mut all {
            if units.iter().any(|&u| u > 0) {
                *cost += shop.fee(*cost);
            }
        }
        all
    }

    /// Whatever the credits, the orders of any plan costing at most `best` are
    /// listed, or cheaper ones for the same copies.
    #[test]
    fn lists_every_order_of_every_cheap_plan() {
        let mut rng = Rng(0x0dde);
        let (mut checked, mut dropped) = (0, 0);
        for case in 0..4000 {
            let need: Vec<usize> = (0..1 + rng.below(3))
                .map(|_| 1 + rng.below(2) as usize)
                .collect();
            let shops: Vec<Shop> = (0..1 + rng.below(4))
                .map(|_| {
                    let under = 1 + rng.below(20) as i32;
                    let target = rng.below(3) as i32 * rng.below(60) as i32;
                    let over = if target > 0 {
                        rng.below(under as u64 + 1) as i32
                    } else {
                        under
                    };
                    let groups = (0..need.len())
                        .filter_map(|req| {
                            let mut rows: Vec<Row> = (0..rng.below(3))
                                .map(|id| Row {
                                    id: id as usize,
                                    price: 1 + rng.below(40) as i32,
                                    qty: 1 + rng.below(2) as usize,
                                })
                                .collect();
                            rows.sort_by_key(|r| r.price);
                            (!rows.is_empty()).then_some(Group { req, rows })
                        })
                        .collect();
                    Shop {
                        under,
                        over,
                        target,
                        groups,
                    }
                })
                .filter(|s: &Shop| !s.groups.is_empty())
                .collect();
            let limit = 1 + rng.below(4) as usize;
            let m = Market { shops, need, limit };
            if m.shops.is_empty() {
                continue;
            }
            let all: Vec<_> = m.shops.iter().map(|s| purchases(s, &m.need)).collect();
            let mut plans = vec![(vec![], vec![0; m.need.len()], 0, 0)];
            for shop in &all {
                plans = plans
                    .into_iter()
                    .flat_map(
                        |(picks, units, cost, used): (Vec<usize>, Vec<usize>, i32, usize)| {
                            shop.iter()
                                .enumerate()
                                .map(move |(k, (u, c))| {
                                    (
                                        [picks.as_slice(), &[k]].concat(),
                                        units.iter().zip(u).map(|(a, b)| a + b).collect(),
                                        cost + c,
                                        used + usize::from(k > 0),
                                    )
                                })
                                .collect::<Vec<(Vec<usize>, Vec<usize>, i32, usize)>>()
                        },
                    )
                    .filter(|x| x.3 <= m.limit && x.1.iter().zip(&m.need).all(|(a, b)| a <= b))
                    .collect();
            }
            plans.retain(|x| x.1 == m.need);
            let Some(optimum) = plans.iter().map(|x| x.2).min() else {
                continue;
            };
            let best = optimum + rng.below(12) as i32;
            let pi: Vec<i64> = m
                .need
                .iter()
                .map(|_| rng.below(50 * SCALE as u64) as i64)
                .collect();
            let (p, floor) = prices(&m, &pi, &mut Pricer::new(&m), 150 * SCALE);
            assert!(floor <= i64::from(optimum) * SCALE, "case {case}: floor");
            let lists: Vec<_> = within(&m, &pi, &p, floor, best).collect();
            for (picks, _, cost, _) in &plans {
                for ((&k, options), list) in picks.iter().zip(&all).zip(&lists) {
                    if k == 0 {
                        continue;
                    }
                    let (units, price) = &options[k];
                    let listed = list.as_ref().unwrap().iter().any(|o| {
                        let mut u = vec![0; m.need.len()];
                        o.units.iter().for_each(|&(r, q)| u[r] += q);
                        u == *units && o.cost <= *price
                    });
                    if *cost <= best {
                        assert!(
                            listed,
                            "case {case}: an order of a {cost} cent plan is missing"
                        );
                        checked += 1;
                    } else if !listed {
                        dropped += 1;
                    }
                }
            }
        }
        assert!(
            checked > 1000 && dropped > 1000,
            "{checked} checked, {dropped} dropped"
        );
    }
}
