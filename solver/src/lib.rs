mod allocate;
mod dual;
pub mod host;
mod mip;
mod model;
mod packed;
mod prepare;
mod pricing;
mod residual;
pub mod staged;
mod team;

use host::{now, trace};
use model::*;
use pricing::Pricer;

#[derive(Default)]
struct State {
    best: i32,
    work: allocate::Workspace,
    floor: i64,
}

impl State {
    fn improve(&mut self, plan: Plan) {
        if plan.missing != 0 || plan.cost >= self.best {
            return;
        }
        self.best = plan.cost;
        // The bridge reads a dense [listing, quantity, ...] slice synchronously.
        let mut pairs = Vec::with_capacity(plan.takes.len() * 2);
        for (id, q) in plan.takes {
            pairs.extend([id, q]);
        }
        trace!("incumbent {}", plan.cost);
        host::report(&pairs, plan.cost);
    }
    /// Take any cheaper plan another team member has reported.
    fn sync(&mut self) {
        self.best = self.best.min(host::best());
    }
    fn bound(&mut self, value: i64) -> bool {
        if value > self.floor {
            self.floor = value;
            host::floor(value as f64 / SCALE as f64);
        }
        self.floor > (self.best - 1) as i64 * SCALE
    }
}

pub(crate) fn reduced(p: Price) -> i64 {
    p.paid.min(p.free)
}

pub(crate) fn prices(
    m: &Market,
    pi: &[i64],
    pricer: &mut Pricer,
    cutoff: i64,
) -> (Vec<Price>, i64) {
    let mut floor: i64 = pi.iter().zip(&m.need).map(|(&p, &q)| p * q as i64).sum();
    let mut order = Vec::new();
    let result = m
        .shops
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let p = pricer.price(s, i, pi, cutoff, &mut order);
            floor += reduced(p).min(0);
            p
        })
        .collect();
    (result, floor)
}

// The cheapest feasible fill is only an incumbent. A package cap can make
// this fail even when a complete plan exists; never prune on that failure.
pub(crate) fn fill(m: &Market, state: &mut State) {
    let mut best: Vec<Vec<(i32, usize, usize)>> = vec![Vec::new(); m.need.len()];
    for (s, shop) in m.shops.iter().enumerate() {
        for g in &shop.groups {
            let row = &mut best[g.req];
            for x in &g.rows {
                let q = m.need[g.req];
                if row.len() == q && row[q - 1].0 <= x.price {
                    break;
                }
                let pos = row.partition_point(|o| o.0 <= x.price);
                let add = x.qty.min(q - pos);
                row.truncate(q - add);
                for _ in 0..add {
                    row.insert(pos, (x.price, s, x.id));
                }
            }
        }
    }
    let mut sub = vec![0; m.shops.len()];
    let mut plan = Plan::default();
    for (rows, q) in best.iter().zip(&m.need) {
        if rows.len() != *q {
            return;
        }
        for &(price, s, id) in rows {
            sub[s] += price;
            if let Some(last) = plan.takes.last_mut().filter(|x| x.0 == id) {
                last.1 += 1;
            } else {
                plan.takes.push((id, 1));
            }
        }
    }
    if sub.iter().filter(|&&v| v > 0).count() > m.limit {
        return;
    }
    for (s, &v) in sub.iter().enumerate() {
        if v > 0 {
            plan.cost += v + m.shops[s].fee(v);
        }
    }
    state.improve(plan);
}

/// The tier each of the first ranked shops prices cheaper.
pub(crate) fn modes(m: &Market, rank: &[usize], p: &[Price]) -> Vec<Mode> {
    rank.iter()
        .take(16.min(m.limit))
        .map(|&idx| {
            let s = &m.shops[idx];
            let free = p[idx].free < p[idx].paid;
            Mode {
                shop: idx,
                fee: if free { s.over } else { s.under },
                target: if free { s.target } else { 0 },
                slope: if free { p[idx].slope } else { 0 },
            }
        })
        .collect()
}

/// Heuristic solves for the first mode, the first two, ...
pub(crate) fn round(m: &Market, modes: &[Mode], state: &mut State, deadline: f64) {
    let mut min_spend = 0i64;
    for (k, mode) in modes.iter().enumerate() {
        min_spend += i64::from(mode.fee) + i64::from(mode.target);
        if min_spend >= state.best as i64 || now() >= deadline {
            return;
        }
        allocate::solve_round(m, &modes[..=k], state, deadline);
    }
}

/// Shops whose reduced price fits in the room below `best`.
pub(crate) fn candidates(rank: &[usize], p: &[Price], lower: i64, best: i32) -> usize {
    let room = (best - 1) as i64 * SCALE - lower;
    rank.iter().take_while(|&&i| reduced(p[i]) <= room).count()
}

fn search(m: &Market, init: &[i64], state: &mut State, deadline: f64) -> bool {
    if state.best == i32::MAX {
        fill(m, state);
    }
    if state.best == i32::MAX || now() >= deadline {
        return false;
    }
    let mut pricer = Pricer::new(m);
    let (p, lower) = prices(m, init, &mut pricer, 2 * SCALE);
    trace!(
        "priced {} shops: lower {:.2} best {}",
        m.shops.len(),
        lower as f64 / SCALE as f64,
        state.best
    );
    if state.bound(lower) {
        return true;
    }
    let mut rank: Vec<_> = (0..m.shops.len()).collect();
    rank.sort_unstable_by_key(|&s| (reduced(p[s]), s));
    let budget = |ms: f64| {
        let t = now();
        (t + ms).min(t + (deadline - t) * 0.6)
    };
    // With a team, a large market rounds on a follower while this thread
    // refines. Rounding cut the candidates by up to two thirds on benchmarks;
    // a market the round could bring to 20 rounds first, as without a team.
    let ahead = host::helpers() > 0 && candidates(&rank, &p, lower, state.best) > 60;
    let first = modes(m, &rank, &p);
    let mut started = false;
    if ahead {
        started = team::start_round(&first, state.best, deadline);
    } else {
        team::round(m, &first, state, deadline);
        trace!("round: best {}", state.best);
        if state.bound(lower) {
            return true;
        }
        let candidates = candidates(&rank, &p, lower, state.best);
        trace!("{candidates} candidates");
        if candidates <= 20 && team::residual(m, init, &p, &[], state, budget(30.)) {
            return true;
        }
        if now() >= deadline {
            return false;
        }
    }
    let (pi, usage, refined_est) = dual::refine(m, init, &rank, &mut pricer, budget(400.));
    if started {
        team::end(m, &first, state, deadline);
        trace!("round: best {}", state.best);
        if state.bound(lower) {
            return true;
        }
    }
    let floor_est = refined_est.max(lower);
    let cutoff = ((state.best - 1) as i64 * SCALE - floor_est).clamp(0, 150 * SCALE);
    let (mut p, mut floor) = prices(m, &pi, &mut pricer, cutoff);
    trace!(
        "refined: floor {:.2} (initial {:.2})",
        floor as f64 / SCALE as f64,
        lower as f64 / SCALE as f64
    );
    let credits = if floor < lower {
        (p, floor) = prices(m, init, &mut pricer, 150 * SCALE);
        init
    } else {
        &pi
    };
    if state.bound(floor) {
        return true;
    }
    rank.sort_unstable_by(|&a, &b| {
        usage[b]
            .total_cmp(&usage[a])
            .then_with(|| reduced(p[a]).cmp(&reduced(p[b])))
    });
    team::round(m, &modes(m, &rank, &p), state, deadline);
    trace!("round: best {}", state.best);
    if state.bound(floor) {
        return true;
    }
    if now() >= deadline {
        return false;
    }
    let residual_deadline = budget(3000.);
    let proved = team::residual(m, credits, &p, &usage, state, residual_deadline);
    trace!("residual: proved {proved} best {}", state.best);
    proved
}

/// Prepare and solve a packed market (see `packed::parse`). Every better plan
/// goes to the host as it is found. `start` is the cost of a complete plan
/// the host already holds, or negative. True if and only if the best plan
/// reported, or the start plan, is proven optimal before `deadline`.
pub fn run(words: &[i32], start: i32, deadline: f64) -> bool {
    let mut state = State {
        best: if start < 0 { i32::MAX } else { start },
        ..Default::default()
    };
    let market = match packed::parse(words) {
        packed::Parsed::Empty => {
            host::report(&[], 0);
            return true;
        }
        packed::Parsed::General(market, raw) => {
            trace!(
                "parsed {} shops, {} requirements, general true",
                market.shops.len(),
                market.need.len()
            );
            if now() >= deadline {
                return false;
            }
            return mip::solve(&market, &raw, deadline);
        }
        packed::Parsed::Compact(compact) => {
            trace!(
                "parsed {} shops, {} requirements, general false",
                compact.sellers.len(),
                compact.need.len()
            );
            let (market, credits, seed) = prepare::prepare(compact);
            trace!(
                "prepared {} shops, {} rows",
                market.shops.len(),
                market
                    .shops
                    .iter()
                    .flat_map(|s| &s.groups)
                    .map(|g| g.rows.len())
                    .sum::<usize>()
            );
            if host::helpers() > 0 {
                team::introduce(&market);
            }
            if let Some(seed) = seed {
                state.improve(seed);
            }
            if now() >= deadline {
                return false;
            }
            if search(&market, &credits, &mut state, deadline) {
                return true;
            }
            market
        }
        packed::Parsed::Large(large) => {
            trace!(
                "parsed {} shops, {} requirements, general false",
                large.sellers,
                large.need.len()
            );
            let (market, credits, seed) = prepare::prepare_large(large);
            trace!(
                "prepared {} shops, {} rows",
                market.shops.len(),
                market
                    .shops
                    .iter()
                    .flat_map(|s| &s.groups)
                    .map(|g| g.rows.len())
                    .sum::<usize>()
            );
            if host::helpers() > 0 {
                team::introduce(&market);
            }
            if let Some(seed) = seed {
                state.improve(seed);
            }
            if now() >= deadline {
                return false;
            }
            if search(&market, &credits, &mut state, deadline) {
                return true;
            }
            market
        }
    };
    if now() >= deadline {
        return false;
    }
    mip::solve(&market, &[], deadline)
}

/// `run` on this thread with `threads - 1` follower threads.
#[cfg(not(target_arch = "wasm32"))]
pub fn run_parallel(words: &[i32], start: i32, deadline: f64, threads: usize) -> bool {
    host::team_run(threads, start, || run(words, start, deadline), team::follow)
}

// The host allocates a word slice, fills it, and releases it in a finally
// block. All input slices and borrowed callback views are synchronous.
#[no_mangle]
pub extern "C" fn allocate(n: usize) -> *mut i32 {
    Box::into_raw(vec![0i32; n].into_boxed_slice()) as *mut i32
}
/// # Safety
/// `p` and `n` come from one `allocate` call.
#[no_mangle]
pub unsafe extern "C" fn release(p: *mut i32, n: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(p, n)));
}
/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn solve(p: *const i32, n: usize, start: i32, deadline: f64) -> i32 {
    run(std::slice::from_raw_parts(p, n), start, deadline) as i32
}
/// Help the leader of this worker's team until it finishes its solve.
#[no_mangle]
pub extern "C" fn follow() {
    team::follow()
}

thread_local! {
    static WORKER: std::cell::RefCell<staged::WorkerState> = std::cell::RefCell::default();
}

/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn stage_start(
    p: *const i32,
    n: usize,
    start: i32,
    deadline: f64,
    workers: usize,
) -> i32 {
    WORKER.with_borrow_mut(|w| {
        w.stage_start(std::slice::from_raw_parts(p, n), start, deadline, workers)
    })
}
#[no_mangle]
pub extern "C" fn stage_refine(deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.stage_refine(deadline))
}
#[no_mangle]
pub extern "C" fn stage_after_refine(best: i32, deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.stage_after_refine(best, deadline))
}
#[no_mangle]
pub extern "C" fn stage_start_residual(best: i32, deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.stage_start_residual(best, deadline))
}
#[no_mangle]
pub extern "C" fn stage_after_early(best: i32, deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.stage_after_early(best, deadline))
}
#[no_mangle]
pub extern "C" fn stage_finish_mip(best: i32, deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.stage_finish_mip(best, deadline))
}
/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn worker_load_market(p: *const i32, n: usize) {
    WORKER.with_borrow_mut(|w| w.worker_load_market(std::slice::from_raw_parts(p, n)));
}
/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn worker_load_modes(p: *const i32, n: usize) {
    WORKER.with_borrow_mut(|w| w.worker_load_modes(std::slice::from_raw_parts(p, n)));
}
/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn worker_load_tree(p: *const i32, n: usize) {
    WORKER.with_borrow_mut(|w| w.worker_load_tree(std::slice::from_raw_parts(p, n)));
}
#[no_mangle]
pub extern "C" fn worker_round(k: usize, best: i32, deadline: f64) -> i32 {
    WORKER.with_borrow_mut(|w| w.worker_round(k, best, deadline))
}
/// # Safety
/// `p` points to `n` initialized words, as returned by `allocate`.
#[no_mangle]
pub unsafe extern "C" fn worker_chunk(
    p: *const i32,
    n: usize,
    best: i32,
    deadline: f64,
    quantum_ms: f64,
) -> i32 {
    WORKER.with_borrow_mut(|w| {
        w.worker_chunk(std::slice::from_raw_parts(p, n), best, deadline, quantum_ms)
    })
}
#[no_mangle]
pub extern "C" fn worker_clear() {
    WORKER.with_borrow_mut(|w| w.clear());
}
#[no_mangle]
pub extern "C" fn out_ptr() -> *const i32 {
    WORKER.with_borrow(|w| w.out().as_ptr())
}
#[no_mangle]
pub extern "C" fn out_len() -> usize {
    WORKER.with_borrow(|w| w.out().len())
}
