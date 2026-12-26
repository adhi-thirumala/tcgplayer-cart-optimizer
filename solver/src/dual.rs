//! Small restricted master, used only to choose useful demand credits and
//! branch order. An incomplete or numerically degenerate LP cannot be a proof:
//! all sellers are repriced in integer ticks before cutting any branch.
use crate::{model::*, now, pricing::Pricer};

/// Primal revised simplex with a dense column-major basis inverse and flat
/// sparse columns. Rows are demands, then one capacity row per working seller.
/// The initial basis is demand artificials plus unused seller capacities; new
/// columns enter at zero and new sellers enter with their slack basic, so the
/// basis stays primal feasible between pricing passes.
struct Master {
    start: Vec<usize>,
    rows: Vec<usize>,
    vals: Vec<f64>,
    cost: Vec<f64>,
    basic: Vec<bool>,
    /// Upper bounds; a nonbasic column with `upper` set sits at its bound.
    ub: Vec<f64>,
    upper: Vec<bool>,
    basis: Vec<usize>,
    /// inverse[j*n+i] is entry (i, j) of the basis inverse.
    inverse: Vec<f64>,
    x: Vec<f64>,
    dual: Vec<f64>,
    direction: Vec<f64>,
    dir_nz: Vec<(usize, f64)>,
    candidates: Vec<usize>,
    scan: Vec<(f64, usize)>,
    pivots: usize,
    demands: usize,
}

const CANDIDATES: usize = 24;

impl Master {
    fn new(need: &[usize], lo: &[f64], hi: &[f64]) -> Self {
        let r = need.len();
        let mut m = Self {
            start: vec![0],
            rows: Vec::new(),
            vals: Vec::new(),
            cost: Vec::new(),
            basic: Vec::new(),
            ub: Vec::new(),
            upper: Vec::new(),
            basis: (0..r).collect(),
            inverse: vec![0.; r * r],
            x: need.iter().map(|&q| q as f64).collect(),
            dual: hi.to_vec(),
            direction: vec![0.; r],
            dir_nz: Vec::new(),
            candidates: Vec::new(),
            scan: Vec::new(),
            pivots: 0,
            demands: r,
        };
        // Artificial and surplus columns only bound the dual search box.
        for i in 0..r {
            m.inverse[i * r + i] = 1.;
            m.push(&[(i, 1.)], hi[i]);
            m.basic[i] = true;
        }
        for (i, &l) in lo.iter().enumerate() {
            m.push(&[(i, -1.)], -l);
        }
        m
    }

    fn push(&mut self, entries: &[(usize, f64)], cost: f64) {
        for &(i, v) in entries {
            self.rows.push(i);
            self.vals.push(v);
        }
        self.start.push(self.rows.len());
        self.cost.push(cost);
        self.basic.push(false);
        self.ub.push(f64::INFINITY);
        self.upper.push(false);
    }

    /// New capacity slacks are basic with zero duals. Grow the inverse once
    /// for a batch of sellers instead of copying it for each initial row.
    fn add_sellers(&mut self, count: usize) {
        if count == 0 {
            return;
        }
        let n = self.basis.len();
        let size = n + count;
        let mut inverse = vec![0.; size * size];
        for j in 0..n {
            inverse[j * size..j * size + n].copy_from_slice(&self.inverse[j * n..(j + 1) * n]);
        }
        for j in n..size {
            inverse[j * size + j] = 1.;
            self.push(&[(j, 1.)], 0.);
            let slack = self.cost.len() - 1;
            self.basic[slack] = true;
            self.basis.push(slack);
            self.x.push(1.);
        }
        self.inverse = inverse;
        self.dual.resize(size, 0.);
        self.direction.resize(size, 0.);
    }

    fn len(&self) -> usize {
        self.cost.len()
    }

    /// The seller row of a seller column; slacks and box columns have one entry.
    fn seller(&self, j: usize) -> Option<usize> {
        (self.start[j + 1] - self.start[j] > 1)
            .then(|| self.rows[self.start[j + 1] - 1] - self.demands)
    }

    #[inline(always)]
    fn reduced(&self, j: usize) -> f64 {
        let (a, b) = (self.start[j], self.start[j + 1]);
        let mut rc = self.cost[j];
        for (&i, &v) in self.rows[a..b].iter().zip(&self.vals[a..b]) {
            rc -= self.dual[i] * v;
        }
        rc
    }

    /// Dual box [lo, hi] per demand row via artificial and surplus costs.
    fn set_box(&mut self, lo: &[f64], hi: &[f64]) {
        let n = self.basis.len();
        let r = self.demands;
        self.dir_nz.clear();
        for (i, &b) in self.basis.iter().enumerate() {
            if b < 2 * r {
                let new_c = if b < r { hi[b] } else { -lo[b - r] };
                let diff = new_c - self.cost[b];
                if diff != 0. {
                    self.dir_nz.push((i, diff));
                }
            }
        }
        self.cost[..r].copy_from_slice(hi);
        for (c, l) in self.cost[r..2 * r].iter_mut().zip(lo) {
            *c = -l;
        }
        if !self.dir_nz.is_empty() {
            for (j, d) in self.dual.iter_mut().enumerate() {
                let col = &self.inverse[j * n..(j + 1) * n];
                let mut delta = 0.;
                for &(i, diff) in &self.dir_nz {
                    delta += diff * col[i];
                }
                *d += delta;
            }
        }
    }

    // Partial pricing: a short list of the most negative reduced costs is
    // reused until it is exhausted, then every column is rescanned.
    fn entering(&mut self) -> Option<(usize, f64)> {
        let mut best = (usize::MAX, -1e-6);
        let mut k = 0;
        while k < self.candidates.len() {
            let j = self.candidates[k];
            if self.basic[j] {
                self.candidates.swap_remove(k);
                continue;
            }
            let rc = self.reduced(j);
            let score = if self.upper[j] { -rc } else { rc };
            if score < best.1 {
                best = (j, score);
            }
            k += 1;
        }
        if best.0 == usize::MAX {
            self.scan.clear();
            let r = self.demands;
            for j in 0..r {
                if self.basic[j] {
                    continue;
                }
                let score = self.cost[j] - self.dual[j];
                if score < -1e-6 {
                    self.scan.push((score, j));
                }
            }
            for j in r..2 * r {
                if self.basic[j] {
                    continue;
                }
                let score = self.cost[j] + self.dual[j - r];
                if score < -1e-6 {
                    self.scan.push((score, j));
                }
            }
            for j in 2 * r..self.len() {
                if self.basic[j] {
                    continue;
                }
                let rc = self.reduced(j);
                let score = if self.upper[j] { -rc } else { rc };
                if score < -1e-6 {
                    self.scan.push((score, j));
                }
            }
            let keep = self.scan.len().min(CANDIDATES);
            if keep > 0 {
                self.scan
                    .select_nth_unstable_by(keep - 1, |a, b| a.0.total_cmp(&b.0));
            }
            self.scan.truncate(keep);
            self.candidates.clear();
            self.candidates.extend(self.scan.iter().map(|e| e.1));
            if let Some(e) = self.scan.iter().min_by(|a, b| a.0.total_cmp(&b.0)) {
                best = (e.1, e.0);
            }
        }
        (best.0 != usize::MAX).then(|| (best.0, if self.upper[best.0] { -best.1 } else { best.1 }))
    }

    fn optimize(&mut self) -> bool {
        let n = self.basis.len();
        while self.pivots < 5000 {
            let Some((entering, best)) = self.entering() else {
                return true;
            };
            let (a, b) = (self.start[entering], self.start[entering + 1]);
            if a == b {
                self.direction.fill(0.);
            } else {
                let (j0, v0) = (self.rows[a], self.vals[a]);
                let col0 = &self.inverse[j0 * n..(j0 + 1) * n];
                if v0 == 1. {
                    self.direction.copy_from_slice(col0);
                } else {
                    for (d, &w) in self.direction.iter_mut().zip(col0) {
                        *d = v0 * w;
                    }
                }
                for (&j, &v) in self.rows[a + 1..b].iter().zip(&self.vals[a + 1..b]) {
                    for (d, &w) in self
                        .direction
                        .iter_mut()
                        .zip(&self.inverse[j * n..(j + 1) * n])
                    {
                        *d += v * w;
                    }
                }
            }
            // Bounded ratio test: x_B moves by -sigma*t*d as the entering
            // column leaves its bound; it may also just flip to the other one.
            let sigma = if self.upper[entering] { -1. } else { 1. };
            let mut step = self.ub[entering];
            let mut leaving = usize::MAX;
            let mut to_upper = false;
            for (i, &d) in self.direction.iter().enumerate() {
                let d = sigma * d;
                let (ratio, up) = if d > 1e-8 {
                    (self.x[i] / d, false)
                } else if d < -1e-8 && self.ub[self.basis[i]].is_finite() {
                    ((self.ub[self.basis[i]] - self.x[i]) / -d, true)
                } else {
                    continue;
                };
                if ratio < step - 1e-9
                    || (leaving != usize::MAX
                        && (ratio - step).abs() < 1e-9
                        && d.abs() > self.direction[leaving].abs())
                {
                    step = ratio;
                    leaving = i;
                    to_upper = up;
                }
            }
            if !step.is_finite() {
                return false;
            }
            if leaving == usize::MAX {
                for ((x, d), &b) in self.x.iter_mut().zip(&self.direction).zip(&self.basis) {
                    *x = (*x - sigma * d * step).clamp(0., self.ub[b]);
                }
                self.upper[entering] = !self.upper[entering];
                self.pivots += 1;
                continue;
            }
            let factor = 1. / self.direction[leaving];
            self.dir_nz.clear();
            for (i, &d) in self.direction.iter().enumerate() {
                if i != leaving && d != 0. {
                    self.dir_nz.push((i, d));
                }
            }
            if self.dir_nz.len() * 2 >= n {
                for (j, col) in self.inverse.chunks_exact_mut(n).enumerate() {
                    let p = col[leaving];
                    if p == 0. {
                        continue;
                    }
                    let p = p * factor;
                    for (c, &d) in col.iter_mut().zip(&self.direction) {
                        *c -= d * p;
                    }
                    col[leaving] = p;
                    self.dual[j] += best * p;
                }
            } else {
                for (j, col) in self.inverse.chunks_exact_mut(n).enumerate() {
                    let p = col[leaving];
                    if p == 0. {
                        continue;
                    }
                    let p = p * factor;
                    for &(i, d) in &self.dir_nz {
                        col[i] -= d * p;
                    }
                    col[leaving] = p;
                    self.dual[j] += best * p;
                }
            }
            for ((x, d), &b) in self.x.iter_mut().zip(&self.direction).zip(&self.basis) {
                *x = (*x - sigma * d * step).clamp(0., self.ub[b]);
            }
            self.x[leaving] = if sigma > 0. {
                step
            } else {
                self.ub[entering] - step
            };
            let out = self.basis[leaving];
            self.basic[out] = false;
            self.upper[out] = to_upper;
            self.basic[entering] = true;
            self.upper[entering] = false;
            self.basis[leaving] = entering;
            self.pivots += 1;
        }
        false
    }
}

/// Credits move within this many cents of the initial ones, and each master
/// solve within a trust box around the best credits so far.
const WIDTH: f64 = 500.;
const TRUST: f64 = 1.0;
/// Initial working sellers; the whole market is repriced every few rounds.
const FOCUS: usize = 20;
const SWEEP: usize = 5;

struct Working {
    shop: usize,
    /// Units per requirement: a reduced price falls at most this much per tick.
    caps: Vec<(usize, i64)>,
    /// Last pricing point and a lower bound on the reduced price there.
    at: Vec<i64>,
    price: i64,
    /// Unit columns [a, b) once the seller is modelled as separable.
    units: Option<(usize, usize)>,
}

/// Adds an order priced at `pi` as a column of seller row `row` if its reduced
/// cost at the master's duals is negative.
fn column(
    master: &mut Master,
    row: usize,
    pi: &[i64],
    red: i64,
    order: &[(usize, usize)],
    entries: &mut Vec<(usize, f64)>,
) -> bool {
    let mut cost = red;
    let mut rc = -master.dual[row];
    entries.clear();
    for &(r, u) in order {
        cost += pi[r] * u as i64;
        rc -= master.dual[r] * u as f64;
        entries.push((r, u as f64));
    }
    let cost = cost as f64 / SCALE as f64;
    if cost + rc >= -1e-6 {
        return false;
    }
    entries.push((row, 1.));
    let col_idx = master.len();
    master.push(entries, cost);
    master.candidates.push(col_idx);
    true
}

/// Column generation for the Lagrangian dual, stabilized by a trust box.
/// Sellers outside the working set are priced every SWEEP rounds and at
/// convergence; any with a negative reduced price joins. The returned credits
/// maximize the whole-market bound among those swept points.
///
/// A package limit is one more demand, for `limit` packages: each order meets
/// one, going without costs nothing, and its credit is what a package costs,
/// negated.
pub fn refine(
    m: &Market,
    init: &[i64],
    ranked: &[usize],
    pricer: &mut Pricer,
    deadline: f64,
) -> (Vec<i64>, Vec<f64>, i64) {
    let s = SCALE as f64;
    let mut hi: Vec<f64> = init.iter().map(|&p| p as f64 / s + WIDTH).collect();
    let mut lo: Vec<f64> = init
        .iter()
        .map(|&p| (p as f64 / s - WIDTH).max(0.))
        .collect();
    let cards = m.need.len();
    let mut init = init.to_vec();
    let mut need = m.need.clone();
    if m.limited() {
        init.push(0);
        need.push(m.limit);
        hi.push(0.);
        lo.push(-WIDTH);
    }
    let (init, need) = (&init[..], &need[..]);
    let n = need.len();
    let package = |pi: &[i64]| pi.get(cards).map_or(0, |&p| -p);
    let boxed = |c: &[i64], d: f64| -> (Vec<f64>, Vec<f64>) {
        (
            c.iter()
                .zip(&lo)
                .map(|(&p, &l)| (p as f64 / s - d).max(l))
                .collect(),
            c.iter()
                .zip(&hi)
                .map(|(&p, &h)| (p as f64 / s + d).min(h))
                .collect(),
        )
    };
    let mut delta = TRUST;
    let (mut blo, mut bhi) = boxed(init, delta);
    let mut master = Master::new(need, &blo, &bhi);
    let focus = ranked.len().min(FOCUS);
    let mut working: Vec<Working> = Vec::with_capacity(focus);
    let mut member = vec![false; m.shops.len()];
    let shop_caps: Vec<Vec<(usize, i64)>> = m
        .shops
        .iter()
        .map(|shop| {
            let package = m.limited().then_some((cards, 1));
            shop.groups
                .iter()
                .map(|g| {
                    (
                        g.req,
                        g.rows
                            .iter()
                            .map(|r| r.qty)
                            .sum::<usize>()
                            .min(m.need[g.req]) as i64,
                    )
                })
                .chain(package)
                .collect()
        })
        .collect();
    let total_cap: Vec<i64> = shop_caps
        .iter()
        .map(|caps| caps.iter().map(|&(_, c)| c).sum())
        .collect();
    let join = |working: &mut Vec<Working>, member: &mut [bool], s: usize| {
        member[s] = true;
        working.push(Working {
            shop: s,
            caps: shop_caps[s].clone(),
            at: Vec::new(),
            price: 0,
            units: None,
        });
    };
    master.add_sellers(focus);
    for &s in &ranked[..focus] {
        join(&mut working, &mut member, s);
    }
    let mut center = init.to_vec();
    let mut center_l = i64::MIN;
    let mut best = init.to_vec();
    let mut best_l = i64::MIN;
    let mut pi = init.to_vec();
    let mut order = Vec::new();
    let mut entries = Vec::new();
    let mut sweep_pis: Vec<Vec<i64>> = Vec::new();
    let mut sweep_ver = vec![usize::MAX; m.shops.len()];
    let mut sweep_price = vec![0i64; m.shops.len()];
    let mut max_dpi: Vec<i64> = Vec::new();
    let mut box_dirty = false;
    let mut since = 0;
    for _ in 0..400 {
        if now() >= deadline {
            break;
        }
        since += 1;
        let mut added = 0;
        let mut bound: i64 = pi.iter().zip(need).map(|(&p, &q)| p * q as i64).sum();
        for k in 0..working.len() {
            let w = &mut working[k];
            let mu = (master.dual[n + k] * s).round() as i64;
            if !w.at.is_empty() {
                let low = w.price
                    - w.caps
                        .iter()
                        .map(|&(r, c)| c * (pi[r] - w.at[r]).max(0))
                        .sum::<i64>();
                if low >= mu {
                    bound += low.min(0);
                    continue;
                }
            }
            let shop = &m.shops[w.shop];
            let fee = package(&pi);
            let price = pricer.price_min(shop, w.shop, &pi, mu - fee, &mut order);
            let red = price.free.min(price.paid) + fee;
            w.at.clear();
            w.at.extend_from_slice(&pi);
            w.price = red;
            bound += red.min(0);
            if order.is_empty() || red >= mu || w.units.is_some() {
                continue;
            }
            let spend = red - fee + order.iter().map(|&(r, u)| pi[r] * u as i64).sum::<i64>();
            if m.limited() {
                order.push((cards, 1));
            }
            if !m.limited()
                && shop.over == 0
                && shop.target > 0
                && spend >= 3 * i64::from(shop.target) * SCALE
            {
                // Far above a free tier the threshold cannot bind: each unit
                // simply costs its price, a bounded column per price level.
                let a = master.len();
                for g in &shop.groups {
                    let mut left = m.need[g.req];
                    for row in &g.rows {
                        if left == 0 {
                            break;
                        }
                        let q = row.qty.min(left);
                        master.push(&[(g.req, 1.)], row.price as f64);
                        *master.ub.last_mut().unwrap() = q as f64;
                        left -= q;
                    }
                }
                w.units = Some((a, master.len()));
                added += 1;
            } else if column(&mut master, n + k, &pi, red, &order, &mut entries) {
                added += 1;
            }
        }
        if bound > center_l {
            center_l = bound;
            if center != pi {
                center.copy_from_slice(&pi);
                delta = (delta * 2.).min(WIDTH);
                box_dirty = true;
            }
        }
        if added == 0 || since >= SWEEP {
            // Only the whole market certifies a bound.
            since = 0;
            let mut grew = false;
            max_dpi.clear();
            for old in &sweep_pis {
                max_dpi.push(
                    pi.iter()
                        .zip(old)
                        .map(|(&a, &b)| (a - b).max(0))
                        .max()
                        .unwrap_or(0),
                );
            }
            let cur_ver = sweep_pis.len();
            let mut pushed = false;
            let mut pending = Vec::new();
            for (sh, shop) in m.shops.iter().enumerate() {
                if member[sh] {
                    continue;
                }
                let ver = sweep_ver[sh];
                if ver != usize::MAX {
                    let p0 = sweep_price[sh];
                    if p0 >= total_cap[sh].saturating_mul(max_dpi[ver]) {
                        continue;
                    }
                    let old = &sweep_pis[ver];
                    let drop: i64 = shop_caps[sh]
                        .iter()
                        .map(|&(r, c)| c * (pi[r] - old[r]).max(0))
                        .sum();
                    if p0 >= drop {
                        continue;
                    }
                }
                let fee = package(&pi);
                let price = pricer.price_min(shop, sh, &pi, -fee, &mut order);
                let red = price.free.min(price.paid) + fee;
                bound += red.min(0);
                if red >= 0 {
                    if !pushed {
                        sweep_pis.push(pi.clone());
                        pushed = true;
                    }
                    sweep_ver[sh] = cur_ver;
                    sweep_price[sh] = red;
                    continue;
                }
                if order.is_empty() {
                    continue;
                }
                if m.limited() {
                    order.push((cards, 1));
                }
                pending.push((sh, red, order.clone()));
            }
            if !pending.is_empty() {
                master.add_sellers(pending.len());
                for (sh, red, ord) in pending {
                    join(&mut working, &mut member, sh);
                    let w = working.last_mut().unwrap();
                    w.at.extend_from_slice(&pi);
                    w.price = red;
                    added += column(
                        &mut master,
                        n + working.len() - 1,
                        &pi,
                        red,
                        &ord,
                        &mut entries,
                    ) as usize;
                }
                grew = true;
            }
            if bound > best_l {
                best_l = bound;
                best.copy_from_slice(&pi);
            }
            if grew {
                center_l = i64::MIN;
            }
            if added == 0 {
                // Optimal within the trust box; done unless one of its faces binds.
                let binding = (0..n).any(|r| {
                    let d = master.dual[r];
                    (bhi[r] < hi[r] && d >= bhi[r] - 1e-7) || (blo[r] > lo[r] && d <= blo[r] + 1e-7)
                });
                if !binding {
                    break;
                }
                delta *= 4.;
                box_dirty = true;
            }
        }
        if box_dirty {
            (blo, bhi) = boxed(&center, delta);
            master.set_box(&blo, &bhi);
            box_dirty = false;
        }
        if !master.optimize() {
            break;
        }
        for (r, (p, d)) in pi.iter_mut().zip(&master.dual).enumerate() {
            let credit = (d * s).round() as i64;
            *p = if r < cards {
                credit.max(0)
            } else {
                credit.min(0)
            };
        }
    }
    let mut usage = vec![0.; m.shops.len()];
    for (&b, x) in master.basis.iter().zip(&master.x) {
        if let Some(k) = master.seller(b) {
            usage[working[k].shop] += *x;
        }
    }
    for w in &working {
        let Some((a, b)) = w.units else { continue };
        let mut spend: f64 = (a..b)
            .filter(|&j| master.upper[j])
            .map(|j| master.cost[j] * master.ub[j])
            .sum();
        for (&j, x) in master.basis.iter().zip(&master.x) {
            if (a..b).contains(&j) {
                spend += master.cost[j] * x;
            }
        }
        usage[w.shop] += (spend / f64::from(m.shops[w.shop].target)).min(1.);
    }
    best.truncate(cards);
    (best, usage, best_l)
}
