//! Integer models for HiGHS, which receives one CSC batch: the general model for
//! constrained coverage and non-cent prices, and the model that closes the gap
//! the specialized search leaves.
use crate::{
    host,
    model::*,
    now,
    orders::{self, Order},
    rounded::is_fractional,
};

/// Columns are bounded below by zero and integral. Column j buys
/// `takes[bought[j]..bought[j + 1]]` once per unit.
#[derive(Default)]
pub struct Matrix {
    pub lo: Vec<f64>,
    pub hi: Vec<f64>,
    pub cost: Vec<f64>,
    pub cap: Vec<f64>,
    pub starts: Vec<i32>,
    pub index: Vec<i32>,
    pub value: Vec<f64>,
    pub bought: Vec<i32>,
    /// (listing index, copies), flat.
    pub takes: Vec<i32>,
}

impl Matrix {
    fn row(&mut self, lo: f64, hi: f64) -> i32 {
        self.lo.push(lo);
        self.hi.push(hi);
        (self.lo.len() - 1) as i32
    }
    fn col(&mut self, cost: f64, cap: f64, takes: &[(usize, usize)]) {
        self.starts.push(self.value.len() as i32);
        self.bought.push(self.takes.len() as i32 / 2);
        self.cost.push(cost);
        self.cap.push(cap);
        for &(id, q) in takes {
            self.takes.extend([id as i32, q as i32]);
        }
    }
    fn entry(&mut self, row: i32, value: f64) {
        if value != 0. {
            self.index.push(row);
            self.value.push(value);
        }
    }

    /// Demand rows, then the package limit.
    fn demand(m: &Market) -> Self {
        let mut a = Self::default();
        for &q in &m.need {
            a.row(q as f64, q as f64);
        }
        a.row(0., m.limit as f64);
        a
    }

    /// A shop's purchase, listing by listing.
    fn shop(&mut self, m: &Market, s: &Shop, raw: &[f64]) {
        let package = m.need.len() as i32;
        // sum x_r <= q_r * y also links all alternate printings of r.
        let first = self.lo.len() as i32;
        for _ in &s.groups {
            self.row(f64::NEG_INFINITY, 0.);
        }
        let threshold = (s.target > 0).then(|| self.row(0., f64::INFINITY));
        let shipping = threshold.map(|_| self.row(f64::NEG_INFINITY, 0.));
        let rounding = fractional(s, raw).then(|| self.row(-0.499999, 0.5));
        for (g, group) in s.groups.iter().enumerate() {
            for x in &group.rows {
                let price = raw.get(x.id).copied().unwrap_or(x.price as f64);
                self.col(
                    if rounding.is_some() { 0. } else { price },
                    x.qty as f64,
                    &[(x.id, 1)],
                );
                self.entry(group.req as i32, 1.);
                self.entry(first + g as i32, 1.);
                if let Some(row) = rounding {
                    self.entry(row, -price);
                } else if let Some(row) = threshold {
                    self.entry(row, price.min(s.target as f64));
                }
            }
        }
        self.col(s.under as f64, 1., &[]);
        self.entry(package, 1.);
        for (g, group) in s.groups.iter().enumerate() {
            self.entry(first + g as i32, -(m.need[group.req] as f64));
        }
        if let (Some(t), Some(z)) = (threshold, shipping) {
            self.entry(z, -1.);
            self.col((s.over - s.under) as f64, 1., &[]);
            self.entry(t, -(s.target as f64));
            self.entry(z, 1.);
        }
        if let Some(row) = rounding {
            // Subtotals are rounded once per order, not once per copy.
            self.col(1., f64::INFINITY, &[]);
            if let Some(t) = threshold {
                self.entry(t, 1.);
            }
            self.entry(row, 1.);
        }
    }

    /// A shop's purchase as at most one of `orders`.
    fn choice(&mut self, m: &Market, orders: &[Order]) {
        let once = (orders.len() > 1).then(|| self.row(f64::NEG_INFINITY, 1.));
        for o in orders {
            self.col(o.cost as f64, 1., &o.takes);
            for &(req, q) in &o.units {
                self.entry(req as i32, q as f64);
            }
            self.entry(m.need.len() as i32, 1.);
            if let Some(row) = once {
                self.entry(row, 1.);
            }
        }
    }

    /// The optimal cost if found before `deadline`. Bounds are reported up to `most`.
    fn run(mut self, most: f64, deadline: f64) -> Option<f64> {
        self.starts.push(self.value.len() as i32);
        self.bought.push(self.takes.len() as i32 / 2);
        let remaining = deadline - now();
        if remaining <= 0. {
            return None;
        }
        host::mip(&self, most, remaining / 1000.)
    }
}

fn fractional(s: &Shop, raw: &[f64]) -> bool {
    !raw.is_empty()
        && s.groups
            .iter()
            .flat_map(|g| &g.rows)
            .any(|x| is_fractional(raw[x.id]))
}

/// Solve the whole market. True once the best plan reported is proven optimal.
pub fn solve(m: &Market, raw: &[f64], deadline: f64) -> bool {
    let mut a = Matrix::demand(m);
    let mut max_price = 0.;
    let mut max_fee = 0.;
    for s in &m.shops {
        max_fee = f64::max(max_fee, s.under as f64);
        for x in s.groups.iter().flat_map(|g| &g.rows) {
            let price = raw.get(x.id).copied().unwrap_or(x.price as f64);
            max_price = f64::max(max_price, price.ceil());
        }
        a.shop(m, s, raw);
    }
    let penalty = max_price * m.need.iter().sum::<usize>() as f64 + max_fee * m.limit as f64 + 1.;
    if m.limit < m.shops.len() {
        for (r, &q) in m.need.iter().enumerate() {
            a.col(penalty, q as f64, &[]);
            a.entry(r as i32, 1.);
        }
    }
    // Costs from `penalty` up are plans with cards missing, not bounds in cents.
    a.run(penalty, deadline).is_some()
}

/// How many columns the first step of `close` may grow to, as the time HiGHS
/// takes grows faster than the model. Doubles with every step, so that a gap
/// full of orders does not take a step per cent.
const COLUMNS: usize = 6_000;

/// Prove the plan costing `best` optimal, or find the optimum, given the
/// shops' prices `p` under credits `pi` with bound `floor`, and that no plan
/// costs less than `low`.
///
/// Each step asks for the cheapest plan of at most `top` cents. Only the orders
/// `orders::within` lists can be in one, and a column that meets every demand
/// for `top + 1` stands for there being none, which raises the floor. However
/// far off `best` is, a step goes only as far as its model stays small.
#[allow(clippy::too_many_arguments)]
pub fn close(
    m: &Market,
    raw: &[f64],
    pi: &[i64],
    p: &[Price],
    floor: i64,
    low: i64,
    best: i32,
    deadline: f64,
) -> bool {
    let last = best - 1;
    let mut low = (low + SCALE - 1).div_euclid(SCALE) as i32;
    let mut most = COLUMNS;
    while low <= last {
        let mut top = low;
        let Some(mut a) = up_to(m, raw, pi, p, floor, top, usize::MAX) else {
            return false;
        };
        while top < last && now() < deadline {
            let next = last.min(low.saturating_add(2 * (top - low) + 1));
            let Some(larger) = up_to(m, raw, pi, p, floor, next, most) else {
                break;
            };
            (top, a) = (next, larger);
        }
        host::trace!("close: {low} to {top}, {} columns", a.cost.len());
        match a.run(f64::from(top) + 1., deadline) {
            Some(cost) if cost < f64::from(top) + 0.5 => return true,
            Some(_) => {
                low = top + 1;
                most *= 2;
            }
            None => return false,
        }
    }
    true
}

/// The model of a step of `close`, unless it takes more than `most` columns.
fn up_to(
    m: &Market,
    raw: &[f64],
    pi: &[i64],
    p: &[Price],
    floor: i64,
    top: i32,
    most: usize,
) -> Option<Matrix> {
    let mut a = Matrix::demand(m);
    for (s, orders) in m.shops.iter().zip(orders::within(m, pi, p, floor, top)) {
        match orders.filter(|o| o.is_empty() || !fractional(s, raw)) {
            Some(orders) => a.choice(m, &orders),
            None => a.shop(m, s, raw),
        }
        if a.cost.len() > most {
            return None;
        }
    }
    a.col(f64::from(top) + 1., 1., &[]);
    for (r, &q) in m.need.iter().enumerate() {
        a.entry(r as i32, q as f64);
    }
    Some(a)
}
