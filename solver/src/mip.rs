//! General integer model for constrained coverage, non-cent prices and any
//! incomplete specialized proof. The HiGHS runtime receives one CSC batch.
use crate::{host, model::*, now};

#[derive(Default)]
struct Matrix {
    lo: Vec<f64>,
    hi: Vec<f64>,
    cost: Vec<f64>,
    cap: Vec<f64>,
    starts: Vec<i32>,
    index: Vec<i32>,
    value: Vec<f64>,
    ids: Vec<i32>,
}

impl Matrix {
    fn row(&mut self, lo: f64, hi: f64) -> i32 {
        self.lo.push(lo);
        self.hi.push(hi);
        (self.lo.len() - 1) as i32
    }
    fn col(&mut self, cost: f64, cap: f64, id: i32) {
        self.starts.push(self.value.len() as i32);
        self.cost.push(cost);
        self.cap.push(cap);
        self.ids.push(id);
    }
    fn entry(&mut self, row: i32, value: f64) {
        if value != 0. {
            self.index.push(row);
            self.value.push(value);
        }
    }
}

pub fn solve(m: &Market, raw: &[f64], deadline: f64) -> bool {
    let mut a = Matrix::default();
    let mut max_price = 0.;
    let mut max_fee = 0.;
    for &q in &m.need {
        a.row(q as f64, q as f64);
    }
    let package = a.row(0., m.limit as f64);
    for s in &m.shops {
        max_fee = f64::max(max_fee, s.under as f64);
        // sum x_r <= q_r * y also links all alternate printings of r.
        let first = a.lo.len() as i32;
        for _ in &s.groups {
            a.row(f64::NEG_INFINITY, 0.);
        }
        let threshold = (s.target > 0).then(|| a.row(0., f64::INFINITY));
        let shipping = threshold.map(|_| a.row(f64::NEG_INFINITY, 0.));
        let rounding = (!raw.is_empty()).then(|| a.row(-0.499999, 0.5));
        for (g, group) in s.groups.iter().enumerate() {
            for x in &group.rows {
                let price = if raw.is_empty() {
                    x.price as f64
                } else {
                    raw[x.id]
                };
                max_price = f64::max(max_price, price.ceil());
                a.col(
                    if rounding.is_some() { 0. } else { price },
                    x.qty as f64,
                    x.id as i32,
                );
                a.entry(group.req as i32, 1.);
                a.entry(first + g as i32, 1.);
                if let Some(row) = rounding {
                    a.entry(row, -price);
                } else if let Some(row) = threshold {
                    a.entry(row, price.min(s.target as f64));
                }
            }
        }
        a.col(s.under as f64, 1., -1);
        a.entry(package, 1.);
        for (g, group) in s.groups.iter().enumerate() {
            a.entry(first + g as i32, -(m.need[group.req] as f64));
        }
        if let (Some(t), Some(z)) = (threshold, shipping) {
            a.entry(z, -1.);
            a.col((s.over - s.under) as f64, 1., -1);
            a.entry(t, -(s.target as f64));
            a.entry(z, 1.);
        }
        if let Some(row) = rounding {
            // Subtotals are rounded once per order, not once per copy.
            a.col(1., f64::INFINITY, -1);
            if let Some(t) = threshold {
                a.entry(t, 1.);
            }
            a.entry(row, 1.);
        }
    }
    let penalty = max_price * m.need.iter().sum::<usize>() as f64 + max_fee * m.limit as f64 + 1.;
    if m.limit < m.shops.len() {
        for (r, &q) in m.need.iter().enumerate() {
            a.col(penalty, q as f64, -1);
            a.entry(r as i32, 1.);
        }
    }
    a.starts.push(a.value.len() as i32);
    let remaining = deadline - now();
    if remaining <= 0. {
        return false;
    }
    host::mip(
        &a.cost,
        &a.cap,
        &a.lo,
        &a.hi,
        &a.starts,
        &a.index,
        &a.value,
        &a.ids,
        penalty,
        remaining / 1000.,
    )
}
