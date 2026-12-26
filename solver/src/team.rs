//! Jobs a team shares (see `host`). Right after preparing, the leader
//! introduces the market. It then publishes jobs that carry every other input
//! they need: a heuristic round (`start_round`) and large residual trees
//! (`publish`). Each job's items wait in the shared queue; the leader
//! works on them too, then closes the job.
use crate::{host, model::*, residual, State};

const TREE: i64 = 0;
const ROUND: i64 = 1;

/// Everything besides the market that `residual::search` builds a tree from.
pub struct Tree {
    pub shape: i32,
    pub deadline: f64,
    pub credits: Vec<i64>,
    pub prices: Vec<Price>,
    pub usage: Vec<f64>,
}

#[derive(Default)]
pub(crate) struct Writer(pub Vec<i32>);

impl Writer {
    #[inline]
    pub fn i32(&mut self, v: i32) {
        self.0.push(v);
    }
    pub fn int(&mut self, v: i64) {
        self.0.extend([v as i32, (v >> 32) as i32]);
    }
    pub fn ints<const N: usize>(&mut self, values: [i64; N]) {
        for v in values {
            self.int(v);
        }
    }
}

pub(crate) struct Reader<'a>(pub std::slice::Iter<'a, i32>);

impl Reader<'_> {
    #[inline]
    pub fn i32(&mut self) -> i32 {
        *self.0.next().unwrap()
    }
    #[inline]
    pub fn u32_size(&mut self) -> usize {
        self.i32() as u32 as usize
    }
    pub fn int(&mut self) -> i64 {
        let lo = *self.0.next().unwrap() as u32 as i64;
        let hi = *self.0.next().unwrap() as i64;
        hi << 32 | lo
    }
    pub fn size(&mut self) -> usize {
        self.int() as usize
    }
    pub fn float(&mut self) -> f64 {
        f64::from_bits(self.int() as u64)
    }
}

/// Encode a prepared market into 32-bit words (every prepared field fits in 32 bits).
pub fn encode_market(m: &Market) -> Vec<i32> {
    let mut w = Writer::default();
    w.i32(m.limit as i32);
    w.i32(m.need.len() as i32);
    for &q in &m.need {
        w.i32(q as i32);
    }
    w.i32(m.shops.len() as i32);
    for s in &m.shops {
        w.0.extend([s.under, s.over, s.target, s.groups.len() as i32]);
        for g in &s.groups {
            w.0.extend([g.req as i32, g.rows.len() as i32]);
            for r in &g.rows {
                w.0.extend([r.id as i32, r.price, r.qty as i32]);
            }
        }
    }
    w.0
}

pub fn decode_market(words: &[i32]) -> Market {
    let mut r = Reader(words.iter());
    let limit = r.u32_size();
    let n = r.u32_size();
    let need = (0..n).map(|_| r.u32_size()).collect();
    let n = r.u32_size();
    let shops = (0..n)
        .map(|_| {
            let (under, over, target) = (r.i32(), r.i32(), r.i32());
            let n = r.u32_size();
            let groups = (0..n)
                .map(|_| {
                    let req = r.u32_size();
                    let n = r.u32_size();
                    let rows = (0..n)
                        .map(|_| Row {
                            id: r.u32_size(),
                            price: r.i32(),
                            qty: r.u32_size(),
                        })
                        .collect();
                    Group { req, rows }
                })
                .collect();
            Shop {
                under,
                over,
                target,
                groups,
            }
        })
        .collect();
    Market { shops, need, limit }
}

/// Leader: hand the followers the market every later job works on.
pub fn introduce(m: &Market) {
    host::introduce(&encode_market(m));
}

pub fn encode_tree(
    credits: &[i64],
    prices: &[Price],
    usage: &[f64],
    shape: i32,
    deadline: f64,
) -> Vec<i32> {
    let mut w = Writer::default();
    w.ints([
        shape as i64,
        deadline.to_bits() as i64,
        credits.len() as i64,
    ]);
    for &c in credits {
        w.int(c);
    }
    w.int(prices.len() as i64);
    for p in prices {
        w.ints([p.paid, p.free, p.slope]);
    }
    w.int(usage.len() as i64);
    for &u in usage {
        w.int(u.to_bits() as i64);
    }
    w.0
}

pub fn decode_tree(words: &[i32]) -> Tree {
    let mut r = Reader(words.iter());
    tree(&mut r)
}

pub fn encode_modes(modes: &[Mode]) -> Vec<i32> {
    let mut w = Writer::default();
    w.i32(modes.len() as i32);
    for mode in modes {
        w.i32(mode.shop as i32);
        w.i32(mode.fee);
        w.i32(mode.target);
        w.int(mode.slope);
    }
    w.0
}

pub fn decode_modes(words: &[i32]) -> Vec<Mode> {
    let mut r = Reader(words.iter());
    let n = r.u32_size();
    (0..n)
        .map(|_| Mode {
            shop: r.u32_size(),
            fee: r.i32(),
            target: r.i32(),
            slope: r.int(),
        })
        .collect()
}

/// Leader: hand the followers a tree `residual::search` built from these
/// inputs, with these paths queued as items carrying `slopes`.
pub fn publish(
    credits: &[i64],
    prices: &[Price],
    usage: &[f64],
    shape: i32,
    deadline: f64,
    paths: &[Vec<u8>],
    slopes: &[i64],
) {
    let mut w = Writer::default();
    w.ints([
        TREE,
        shape as i64,
        deadline.to_bits() as i64,
        credits.len() as i64,
    ]);
    for &c in credits {
        w.int(c);
    }
    w.int(prices.len() as i64);
    for p in prices {
        w.ints([p.paid, p.free, p.slope]);
    }
    w.int(usage.len() as i64);
    for &u in usage {
        w.int(u.to_bits() as i64);
    }
    host::share(&w.0, paths, slopes);
}

fn tree(r: &mut Reader) -> Tree {
    let shape = r.int() as i32;
    let deadline = r.float();
    let n = r.size();
    let credits = (0..n).map(|_| r.int()).collect();
    let n = r.size();
    let prices = (0..n)
        .map(|_| Price {
            paid: r.int(),
            free: r.int(),
            slope: r.int(),
        })
        .collect();
    let n = r.size();
    let usage = (0..n).map(|_| r.float()).collect();
    Tree {
        shape,
        deadline,
        credits,
        prices,
        usage,
    }
}

/// Leader: prove that no plan beats the incumbent in the residual tree for
/// these credits and prices, with the team's help if it is large.
pub fn residual(
    m: &Market,
    credits: &[i64],
    prices: &[Price],
    usage: &[f64],
    state: &mut State,
    deadline: f64,
) -> bool {
    let share = if host::helpers() > 0 {
        residual::Share::Lead
    } else {
        residual::Share::Solo
    };
    state.sync();
    let proved = residual::search(
        m, credits, prices, usage, state, deadline, false, state.best, share,
    );
    state.sync();
    proved
}

/// Number of leading prefixes of `modes` whose minimum spend is below `best`.
pub fn eligible_prefixes(modes: &[Mode], best: i32) -> usize {
    let mut min_spend = 0i64;
    let mut n = 0;
    for mode in modes {
        min_spend += i64::from(mode.fee) + i64::from(mode.target);
        if min_spend >= best as i64 {
            break;
        }
        n += 1;
    }
    n
}

/// Leader: queue every feasible prefix of `modes` so followers evaluate them in
/// parallel while this thread keeps working; `end` finishes it. Requires
/// `host::helpers() > 0`. Returns false if no prefix can beat `best`.
pub fn start_round(modes: &[Mode], best: i32, deadline: f64) -> bool {
    let count = eligible_prefixes(modes, best);
    if count == 0 {
        return false;
    }
    let mut w = Writer::default();
    w.ints([ROUND, deadline.to_bits() as i64, count as i64]);
    for mode in &modes[..count] {
        w.ints([
            mode.shop as i64,
            mode.fee as i64,
            mode.target as i64,
            mode.slope,
        ]);
    }
    let paths: Vec<Vec<u8>> = (0..count).rev().map(|k| vec![k as u8]).collect();
    host::share(&w.0, &paths, &[]);
    true
}

/// Leader: run a round across the whole team if helpers are available.
pub fn round(m: &Market, modes: &[Mode], state: &mut State, deadline: f64) {
    let count = eligible_prefixes(modes, state.best);
    if count == 0 {
        return;
    }
    if host::helpers() > 0 && count > 1 {
        if start_round(&modes[..count], state.best, deadline) {
            end(m, &modes[..count], state, deadline);
        }
    } else {
        crate::round(m, &modes[..count], state, deadline);
    }
}

/// Leader: finish a round from `start_round`, alone if no follower took it,
/// and take the team's best plan.
pub fn end(m: &Market, modes: &[Mode], state: &mut State, deadline: f64) {
    take_round(m, modes, state, deadline);
    host::gather();
    state.sync();
}

/// Run queued prefixes of a round until none remain.
fn take_round(m: &Market, modes: &[Mode], state: &mut State, deadline: f64) {
    let mut path = Vec::with_capacity(1);
    let mut slopes = Vec::new();
    let mut part = Vec::new();
    while host::claim(1, &mut path, &mut slopes, &mut part).is_some() {
        let k = path[0] as usize;
        state.sync();
        if k < modes.len() && crate::now() < deadline {
            let min_spend: i64 = modes[..=k]
                .iter()
                .map(|mode| i64::from(mode.fee) + i64::from(mode.target))
                .sum();
            if min_spend < state.best as i64 {
                crate::allocate::solve_round(m, &modes[..=k], state, deadline);
            }
        }
        host::settle(true);
    }
}

/// Follower: decode the market as soon as it is introduced, then help with
/// each published job until the leader finishes.
pub fn follow() {
    let mut known = None;
    let mut state = State {
        best: i32::MAX,
        ..Default::default()
    };
    while let Some(task) = host::task() {
        let m = known.get_or_insert_with(|| decode_market(&host::market()));
        let host::Task::Job(words) = task else {
            continue;
        };
        let mut r = Reader(words.iter());
        state.sync();
        match r.int() {
            TREE => {
                let tree = tree(&mut r);
                // The leader may search for a plan below a target no plan has met yet.
                let best = state.best;
                state.best = best.min(tree.shape);
                residual::search(
                    m,
                    &tree.credits,
                    &tree.prices,
                    &tree.usage,
                    &mut state,
                    tree.deadline,
                    false,
                    tree.shape,
                    residual::Share::Follow,
                );
                if state.best == tree.shape {
                    state.best = best;
                }
            }
            ROUND => {
                let deadline = r.float();
                let n = r.size();
                let modes: Vec<_> = (0..n)
                    .map(|_| Mode {
                        shop: r.size(),
                        fee: r.int() as i32,
                        target: r.int() as i32,
                        slope: r.int(),
                    })
                    .collect();
                take_round(m, &modes, &mut state, deadline);
            }
            kind => unreachable!("job {kind}"),
        }
        host::done();
    }
}
