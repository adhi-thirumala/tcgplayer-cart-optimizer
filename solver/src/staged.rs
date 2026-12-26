//! Staged message-passing team protocol for environments without
//! `SharedArrayBuffer` / `Atomics` (such as Firefox MV2 desktop & mobile).
//!
//! Small carts finish in a single `stage_start` call with zero messaging.
//! Large carts pause at round / residual boundaries, letting an async JS
//! coordinator fan out heuristic prefixes and quantum-bounded residual tree
//! chunks across all workers via `postMessage`.
use crate::{
    allocate, dual, host, mip,
    model::*,
    now, packed, prepare,
    pricing::Pricer,
    residual::{self, PreparedTree, TreePrep},
    team::{self, Reader, Writer},
    State,
};

pub const DONE_UNPROVEN: i32 = 0;
pub const DONE_PROVEN: i32 = 1;
pub const STAGE_REFINE: i32 = 2;
pub const STAGE_ROUND: i32 = 3;
pub const STAGE_RESIDUAL: i32 = 4;

fn budget(ms: f64, deadline: f64) -> f64 {
    let t = now();
    (t + ms).min(t + (deadline - t) * 0.6)
}

struct Session {
    workers: usize,
    init: Vec<i64>,
    pricer: Pricer,
    p: Vec<Price>,
    lower: i64,
    rank: Vec<usize>,
    pi: Vec<i64>,
    usage: Vec<f64>,
    refined_est: i64,
    floor: i64,
    use_init_credits: bool,
    best: i32,
    market_sent: bool,
}

#[derive(Default)]
pub struct WorkerState {
    market: Option<Market>,
    tree: Option<PreparedTree>,
    modes: Vec<Mode>,
    work: allocate::Workspace,
    reported_floor: i64,
    session: Option<Session>,
    out: Vec<i32>,
}

impl WorkerState {
    pub fn out(&self) -> &[i32] {
        &self.out
    }

    pub fn clear(&mut self) {
        self.market = None;
        self.tree = None;
        self.modes.clear();
        self.work = allocate::Workspace::default();
        self.reported_floor = 0;
        self.session = None;
        self.out.clear();
    }

    fn take_state(&mut self, best: i32) -> State {
        State {
            best,
            work: std::mem::take(&mut self.work),
            floor: self.reported_floor,
            truth: None,
        }
    }

    fn put_state(&mut self, state: State) -> i32 {
        self.work = state.work;
        self.reported_floor = state.floor;
        state.best
    }

    #[allow(clippy::too_many_arguments)]
    fn write_residual_stage(
        &mut self,
        is_early: bool,
        best: i32,
        residual_deadline: f64,
        include_market: bool,
        tree_words: &[i32],
        seeds: &[(Vec<u8>, Vec<i32>)],
        slopes: &[i64],
    ) {
        let mut w = Writer::default();
        w.i32(i32::from(is_early));
        w.i32(best);
        w.int(residual_deadline.to_bits() as i64);
        if include_market {
            let market_words = team::encode_market(self.market.as_ref().unwrap());
            w.i32(1);
            w.i32(market_words.len() as i32);
            w.0.extend_from_slice(&market_words);
        } else {
            w.i32(0);
        }
        w.i32(tree_words.len() as i32);
        w.0.extend_from_slice(tree_words);
        w.i32(slopes.len() as i32);
        for &s in slopes {
            w.int(s);
        }
        w.i32(seeds.len() as i32);
        for (path, part) in seeds {
            w.i32(path.len() as i32);
            for &b in path {
                w.i32(b as i32);
            }
            w.i32(part.len() as i32);
            w.0.extend_from_slice(part);
        }
        self.out = w.0;
    }

    /// Leader entry point for staged message-passing solves.
    pub fn stage_start(&mut self, words: &[i32], start: i32, deadline: f64, workers: usize) -> i32 {
        self.clear();
        let best = if start < 0 { i32::MAX } else { start };
        if words[4] != 0 {
            return i32::from(crate::run(words, start, deadline));
        }
        let (market, init, seed) = match packed::parse(words) {
            packed::Parsed::Empty => {
                host::report(&[], 0);
                return DONE_PROVEN;
            }
            packed::Parsed::General(market, _) => {
                if now() >= deadline {
                    return DONE_UNPROVEN;
                }
                return i32::from(mip::solve(&market, &[], deadline));
            }
            packed::Parsed::Compact(compact) => prepare::prepare(compact),
            packed::Parsed::Large(large) => prepare::prepare_large(large),
        };
        let mut state = self.take_state(best);
        if let Some(seed) = seed {
            state.improve(seed);
        }
        if now() >= deadline {
            self.put_state(state);
            self.clear();
            return DONE_UNPROVEN;
        }
        if state.best == i32::MAX {
            crate::fill(&market, &mut state);
        }
        if state.best == i32::MAX || now() >= deadline {
            self.put_state(state);
            if now() >= deadline {
                self.clear();
                return DONE_UNPROVEN;
            }
            let proved = mip::solve(&market, &[], deadline);
            self.clear();
            return i32::from(proved);
        }

        let mut pricer = Pricer::new(&market);
        let (p, lower) = crate::prices(&market, &init, &mut pricer, 2 * SCALE);
        if state.bound(lower) {
            self.put_state(state);
            self.clear();
            return DONE_PROVEN;
        }
        let mut rank: Vec<_> = (0..market.shops.len()).collect();
        rank.sort_unstable_by_key(|&s| (crate::reduced(p[s]), s));
        let first = crate::modes(&market, &rank, &p);

        if workers > 1 && crate::candidates(&market, &rank, &p, lower, state.best) > 60 {
            let count = team::eligible_prefixes(&first, state.best);
            if count > 0 {
                let best = self.put_state(state);
                self.market = Some(market);
                let market_words = team::encode_market(self.market.as_ref().unwrap());
                let modes_words = team::encode_modes(&first[..count]);
                let mut w = Writer::default();
                w.i32(best);
                w.i32(market_words.len() as i32);
                w.0.extend_from_slice(&market_words);
                w.i32(modes_words.len() as i32);
                w.0.extend_from_slice(&modes_words);
                self.out = w.0;
                self.session = Some(Session {
                    workers,
                    init,
                    pricer,
                    p,
                    lower,
                    rank,
                    pi: Vec::new(),
                    usage: Vec::new(),
                    refined_est: -INF,
                    floor: lower,
                    use_init_credits: false,
                    best,
                    market_sent: true,
                });
                return STAGE_REFINE;
            }
        }

        crate::round(&market, &first, &mut state, deadline);
        if state.bound(lower) {
            self.put_state(state);
            self.clear();
            return DONE_PROVEN;
        }
        if crate::candidates(&market, &rank, &p, lower, state.best) <= 20 {
            let early_deadline = budget(30., deadline);
            match residual::prepare_tree(&market, &init, &p, &[], false, state.best) {
                TreePrep::Done(true) if now() < early_deadline => {
                    self.put_state(state);
                    self.clear();
                    return DONE_PROVEN;
                }
                TreePrep::Ready(tree) if workers > 1 && tree.is_shared() => {
                    // Probe the early residual tree for up to 8 ms on the leader first:
                    // quick trees (like c70) finish without paying market broadcast cost,
                    // while harder ones yield their exact unsearched remainder to the team.
                    let shape = state.best;
                    let mut rem = Vec::new();
                    let probe = (now() + 8.0).min(early_deadline);
                    if residual::search_chunk(
                        &market,
                        &tree,
                        &mut state,
                        &[],
                        &[],
                        None,
                        early_deadline,
                        probe,
                        &mut rem,
                    ) {
                        if rem.is_empty() {
                            self.put_state(state);
                            self.clear();
                            return DONE_PROVEN;
                        }
                        let slopes = tree.slopes(state.work.memory());
                        let tree_words = team::encode_tree(&init, &p, &[], shape, early_deadline);
                        let best = self.put_state(state);
                        self.market = Some(market);
                        self.tree = Some(tree);
                        self.write_residual_stage(
                            true,
                            best,
                            early_deadline,
                            true,
                            &tree_words,
                            &rem,
                            &slopes,
                        );
                        self.session = Some(Session {
                            workers,
                            init,
                            pricer,
                            p,
                            lower,
                            rank,
                            pi: Vec::new(),
                            usage: Vec::new(),
                            refined_est: -INF,
                            floor: lower,
                            use_init_credits: false,
                            best,
                            market_sent: true,
                        });
                        return STAGE_RESIDUAL;
                    }
                }
                TreePrep::Ready(tree) => {
                    if residual::search_prepared(&market, &tree, &mut state, early_deadline) {
                        self.put_state(state);
                        self.clear();
                        return DONE_PROVEN;
                    }
                }
                TreePrep::Done(_) => {}
            }
        }
        if now() >= deadline {
            self.put_state(state);
            self.clear();
            return DONE_UNPROVEN;
        }
        let best = self.put_state(state);
        self.market = Some(market);
        self.session = Some(Session {
            workers,
            init,
            pricer,
            p,
            lower,
            rank,
            pi: Vec::new(),
            usage: Vec::new(),
            refined_est: -INF,
            floor: lower,
            use_init_credits: false,
            best,
            market_sent: false,
        });
        self.stage_refine(deadline);
        self.stage_after_refine(best, deadline)
    }

    /// Leader: run `dual::refine` (concurrently with followers running round 1).
    pub fn stage_refine(&mut self, deadline: f64) -> i32 {
        let Some(m) = self.market.as_ref() else {
            return DONE_UNPROVEN;
        };
        let Some(sess) = self.session.as_mut() else {
            return DONE_UNPROVEN;
        };
        let (pi, usage, refined_est) = dual::refine(
            m,
            &sess.init,
            &sess.rank,
            &mut sess.pricer,
            budget(400., deadline),
        );
        sess.pi = pi;
        sess.usage = usage;
        sess.refined_est = refined_est;
        0
    }

    /// Leader: run `p2` after `dual::refine` and round 1 settle; either emits
    /// `STAGE_ROUND` for parallel round 2 or advances directly to residual.
    pub fn stage_after_refine(&mut self, best: i32, deadline: f64) -> i32 {
        let Some(sess) = self.session.as_mut() else {
            return DONE_UNPROVEN;
        };
        sess.best = sess.best.min(best);
        let lower = sess.lower;
        let refined_est = sess.refined_est;
        let cur_best = sess.best;
        let mut state = self.take_state(cur_best);
        if state.bound(lower) {
            self.put_state(state);
            self.clear();
            return DONE_PROVEN;
        }
        let m = self.market.as_ref().unwrap();
        let sess = self.session.as_mut().unwrap();
        let floor_est = refined_est.max(lower);
        let cutoff = ((state.best - 1) as i64 * SCALE - floor_est).clamp(0, 150 * SCALE);
        let (mut p, mut floor) = crate::prices(m, &sess.pi, &mut sess.pricer, cutoff);
        let use_init = floor < lower;
        if use_init {
            (p, floor) = crate::prices(m, &sess.init, &mut sess.pricer, 150 * SCALE);
        }
        sess.p = p;
        sess.floor = floor;
        sess.use_init_credits = use_init;
        if state.bound(floor) {
            self.put_state(state);
            self.clear();
            return DONE_PROVEN;
        }
        sess.rank.sort_unstable_by(|&a, &b| {
            sess.usage[b]
                .total_cmp(&sess.usage[a])
                .then_with(|| crate::reduced(sess.p[a]).cmp(&crate::reduced(sess.p[b])))
        });
        let second = crate::modes(m, &sess.rank, &sess.p);
        let count = team::eligible_prefixes(&second, state.best);
        if sess.workers > 1 && count > 1 {
            let include_market = !sess.market_sent;
            sess.market_sent = true;
            let best = self.put_state(state);
            self.modes = second[..count].to_vec();
            let modes_words = team::encode_modes(&self.modes);
            let mut w = Writer::default();
            w.i32(best);
            if include_market {
                let market_words = team::encode_market(self.market.as_ref().unwrap());
                w.i32(1);
                w.i32(market_words.len() as i32);
                w.0.extend_from_slice(&market_words);
            } else {
                w.i32(0);
            }
            w.i32(modes_words.len() as i32);
            w.0.extend_from_slice(&modes_words);
            self.out = w.0;
            return STAGE_ROUND;
        }
        if count > 0 {
            crate::round(m, &second[..count], &mut state, deadline);
        }
        let best = self.put_state(state);
        self.stage_start_residual(best, deadline)
    }

    /// Leader: after round 2 settles, build the main residual tree and either
    /// emit `STAGE_RESIDUAL`, solve small trees solo, or run HiGHS MIP.
    pub fn stage_start_residual(&mut self, best: i32, deadline: f64) -> i32 {
        let Some(sess) = self.session.as_mut() else {
            return DONE_UNPROVEN;
        };
        sess.best = sess.best.min(best);
        let cur_best = sess.best;
        let floor = sess.floor;
        let mut state = self.take_state(cur_best);
        if state.bound(floor) {
            self.put_state(state);
            self.clear();
            return DONE_PROVEN;
        }
        if now() >= deadline {
            self.put_state(state);
            self.clear();
            return DONE_UNPROVEN;
        }
        let residual_deadline = budget(3000., deadline);
        let m = self.market.as_ref().unwrap();
        let sess = self.session.as_mut().unwrap();
        let credits: &[i64] = if sess.use_init_credits {
            &sess.init
        } else {
            &sess.pi
        };
        match residual::prepare_tree(m, credits, &sess.p, &sess.usage, false, state.best) {
            TreePrep::Done(true) if now() < residual_deadline => {
                self.work = state.work;
                self.clear();
                DONE_PROVEN
            }
            TreePrep::Ready(tree) if sess.workers > 1 && tree.is_shared() => {
                let seeds: Vec<_> = tree
                    .seeds(8 * sess.workers)
                    .into_iter()
                    .map(|path| (path, Vec::new()))
                    .collect();
                let slopes = tree.slopes(state.work.memory());
                let tree_words =
                    team::encode_tree(credits, &sess.p, &sess.usage, state.best, residual_deadline);
                let include_market = !sess.market_sent;
                sess.market_sent = true;
                let best = state.best;
                self.work = state.work;
                self.tree = Some(tree);
                self.write_residual_stage(
                    false,
                    best,
                    residual_deadline,
                    include_market,
                    &tree_words,
                    &seeds,
                    &slopes,
                );
                STAGE_RESIDUAL
            }
            TreePrep::Ready(tree) => {
                let proved = residual::search_prepared(m, &tree, &mut state, residual_deadline);
                self.work = state.work;
                if proved {
                    self.clear();
                    return DONE_PROVEN;
                }
                self.stage_finish_mip(state.best, deadline)
            }
            TreePrep::Done(_) => {
                self.work = state.work;
                self.stage_finish_mip(state.best, deadline)
            }
        }
    }

    /// Leader: early residual (`candidates <= 20`) did not prove; continue to `dual::refine`.
    pub fn stage_after_early(&mut self, best: i32, deadline: f64) -> i32 {
        if let Some(sess) = self.session.as_mut() {
            sess.best = sess.best.min(best);
        }
        if now() >= deadline {
            self.clear();
            return DONE_UNPROVEN;
        }
        self.stage_refine(deadline);
        self.stage_after_refine(best, deadline)
    }

    /// Leader: close the gap with HiGHS if residual did not prove the best plan.
    pub fn stage_finish_mip(&mut self, best: i32, deadline: f64) -> i32 {
        if now() >= deadline {
            self.clear();
            return DONE_UNPROVEN;
        }
        let mut state = self.take_state(best);
        let proved = match (&self.market, &self.session) {
            (Some(m), Some(sess)) => {
                state.best = best.min(sess.best);
                let credits = if sess.use_init_credits {
                    &sess.init
                } else {
                    &sess.pi
                };
                let (p, floor) = (&sess.p, sess.floor);
                let until = budget(300., deadline);
                crate::settle(m, credits, p, &sess.usage, floor, &mut state, until).is_none_or(
                    |low| mip::close(m, &[], credits, p, floor, low, state.best, deadline),
                )
            }
            _ => false,
        };
        self.clear();
        i32::from(proved)
    }

    /// Worker: cache decoded prepared market.
    pub fn worker_load_market(&mut self, words: &[i32]) {
        self.market = Some(team::decode_market(words));
        self.tree = None;
        self.modes.clear();
        self.work = allocate::Workspace::default();
    }

    /// Worker: cache decoded modes for parallel heuristic rounds.
    pub fn worker_load_modes(&mut self, words: &[i32]) {
        self.modes = team::decode_modes(words);
    }

    /// Worker: build and cache the residual tree from `tree_words`.
    pub fn worker_load_tree(&mut self, words: &[i32]) {
        let Some(m) = self.market.as_ref() else {
            return;
        };
        let t = team::decode_tree(words);
        self.tree = match residual::prepare_tree(m, &t.credits, &t.prices, &t.usage, false, t.shape)
        {
            TreePrep::Ready(tree) => Some(tree),
            TreePrep::Done(_) => None,
        };
    }

    /// Worker: evaluate heuristic prefix `modes[..=k]`, returning updated `best`.
    pub fn worker_round(&mut self, k: usize, best: i32, deadline: f64) -> i32 {
        let Some(m) = self.market.as_ref() else {
            return best;
        };
        if k >= self.modes.len() || now() >= deadline {
            return best;
        }
        let min_spend: i64 = self.modes[..=k]
            .iter()
            .map(|mode| i64::from(mode.fee) + i64::from(mode.target))
            .sum();
        if min_spend >= best as i64 {
            return best;
        }
        let mut state = State {
            best,
            work: std::mem::take(&mut self.work),
            floor: 0,
            truth: None,
        };
        allocate::solve_round(m, &self.modes[..=k], &mut state, deadline);
        self.work = state.work;
        state.best
    }

    /// Worker: execute one chunk `(path, slopes, part)` encoded in `input` for
    /// up to `quantum_ms`. Writes `[best, slopes_len, ...slopes, chunks_count,
    /// (path_len, ...path, part_len, ...part)*]` into `self.out`.
    /// Returns `1` if proved or cleanly partitioned into emitted chunks, `0` on timeout/failure.
    pub fn worker_chunk(
        &mut self,
        input: &[i32],
        best: i32,
        deadline: f64,
        quantum_ms: f64,
    ) -> i32 {
        self.out.clear();
        let (Some(m), Some(tree)) = (self.market.as_ref(), self.tree.as_ref()) else {
            return 1;
        };
        let mut r = Reader(input.iter());
        let path_len = r.u32_size();
        let path: Vec<u8> = (0..path_len).map(|_| r.i32() as u8).collect();
        let slopes_len = r.u32_size();
        let slopes_in: Vec<i64> = (0..slopes_len).map(|_| r.int()).collect();
        let part_len = r.u32_size();
        let part = if part_len > 0 {
            Some((0..part_len).map(|_| r.i32()).collect())
        } else {
            None
        };
        let quantum_deadline = if quantum_ms.is_finite() {
            (now() + quantum_ms).min(deadline)
        } else {
            deadline
        };
        let mut state = State {
            best,
            work: std::mem::take(&mut self.work),
            floor: 0,
            truth: None,
        };
        let mut emitted = Vec::new();
        let ok = residual::search_chunk(
            m,
            tree,
            &mut state,
            &path,
            &slopes_in,
            part,
            deadline,
            quantum_deadline,
            &mut emitted,
        );
        let slopes_out = tree.slopes(state.work.memory());
        let final_best = state.best;
        self.work = state.work;
        let mut w = Writer::default();
        w.i32(final_best);
        w.i32(slopes_out.len() as i32);
        for &s in &slopes_out {
            w.int(s);
        }
        w.i32(emitted.len() as i32);
        for (p, pt) in &emitted {
            w.i32(p.len() as i32);
            for &b in p {
                w.i32(b as i32);
            }
            w.i32(pt.len() as i32);
            w.0.extend_from_slice(pt);
        }
        self.out = w.0;
        i32::from(ok)
    }
}
