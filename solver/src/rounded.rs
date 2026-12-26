//! Markets where some shop prices copies in fractions of a cent, so an order's
//! subtotal is not a sum of whole-cent prices.
//!
//! The specialized search runs on a relaxation in whole cents: sub-cent prices
//! round down, and those shops' thresholds drop by the most that can lose. No
//! plan costs more there than in truth, so a plan whose true cost equals the
//! relaxed optimum is optimal. Otherwise the general model decides, among the
//! shops that can still be part of a plan as cheap as the best one.
use crate::{attempt, mip, model::*, now, packed, prices, pricing::Pricer, State};

/// Float noise in prices given as cents.
const NOISE: f64 = 1e-6;

/// True costs of plans the relaxed search finds.
pub(crate) struct Truth {
    /// Seller and exact cents by listing index.
    rows: Vec<(usize, f64)>,
    /// (under, over, target) per seller.
    rules: Vec<i32>,
    /// The cheapest true cost so far.
    best: i32,
    /// The credits the relaxed search ended on.
    pub credits: Vec<i64>,
}

impl Truth {
    pub fn price(&mut self, plan: &Plan) -> i32 {
        let mut subtotals: Vec<(usize, f64)> = Vec::new();
        for &(id, q) in &plan.takes {
            let (seller, price) = self.rows[id];
            let paid = price * q as f64;
            match subtotals.iter_mut().find(|x| x.0 == seller) {
                Some(x) => x.1 += paid,
                None => subtotals.push((seller, paid)),
            }
        }
        let mut cost = 0;
        for (seller, paid) in subtotals {
            let paid = (paid + 0.5 + NOISE).floor() as i32;
            let rule = &self.rules[3 * seller..][..3];
            cost += paid + if paid >= rule[2] { rule[1] } else { rule[0] };
        }
        self.best = self.best.min(cost);
        cost
    }
}

pub(crate) fn is_fractional(price: f64) -> bool {
    (price - price.round()).abs() > NOISE
}

/// `crate::run` for a market with exact prices appended (see `packed::parse`).
pub fn run(words: &[i32], start: i32, deadline: f64) -> bool {
    let packed::Parsed::General(market, raw) = packed::parse(words) else {
        crate::host::report(&[], 0);
        return true;
    };
    let (reqs, sellers) = (words[0] as usize, words[1] as usize);
    let rules = 5 + reqs;
    let first = rules + 3 * sellers;
    let mut relaxed = words.to_vec();
    let mut rows = vec![(0, 0.); raw.len()];
    let mut slack = vec![0.; sellers];
    for f in relaxed[first..first + 5 * words[3] as usize]
        .as_chunks_mut::<5>()
        .0
    {
        let (seller, id) = (f[0] as usize, f[4] as usize);
        rows[id] = (seller, raw[id]);
        if is_fractional(raw[id]) {
            f[2] = raw[id].floor() as i32;
            let copies = f[3].min(words[5 + f[1] as usize]);
            slack[seller] += raw[id].fract() * copies as f64;
        }
    }
    for (rule, slack) in relaxed[rules..first]
        .as_chunks_mut::<3>()
        .0
        .iter_mut()
        .zip(slack)
    {
        if rule[2] > 0 {
            rule[2] = (rule[2] - (slack + 0.5 + NOISE).floor() as i32).max(1);
        }
    }

    let best = if start < 0 { i32::MAX } else { start };
    let mut state = State {
        best,
        truth: Some(Truth {
            rows,
            rules: words[rules..first].to_vec(),
            best,
            credits: Vec::new(),
        }),
        ..Default::default()
    };
    relaxed[4] = 0;
    let proven = matches!(attempt(&relaxed, &mut state, deadline), Ok(true));
    let truth = state.truth.unwrap();
    if proven && truth.best <= state.best {
        return true;
    }
    if now() >= deadline {
        return false;
    }
    if truth.best < i32::MAX && !truth.credits.is_empty() {
        relaxed[4] = 1;
        let packed::Parsed::General(m, _) = packed::parse(&relaxed) else {
            unreachable!("the relaxation has the same rows")
        };
        let (p, lower) = prices(&m, &truth.credits, &mut Pricer::new(&m), 150 * SCALE);
        return mip::close(
            &market,
            &raw,
            &truth.credits,
            &p,
            lower,
            lower,
            truth.best,
            deadline,
        );
    }
    mip::solve(&market, &raw, deadline)
}
