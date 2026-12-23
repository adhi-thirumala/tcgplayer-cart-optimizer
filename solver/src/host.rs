//! Host callbacks. The extension supplies them as WebAssembly imports. Native
//! builds (benchmarks and tests) record every report, have no MIP backend,
//! and run a team on threads (`team`).
//!
//! A team is one leader, which runs the whole solve, and followers, which
//! help it with the jobs it publishes (see `crate::team`). Each member has its
//! own memory; they share only the incumbent cost, the market, the published
//! job and its queue of items. An item is a short path and a few multipliers:
//! in a residual tree a path from the root (see `crate::residual::Share`) and
//! a multiplier per seller of the tree. Followers join a job late or not at
//! all; the leader closes it once its items are done and waits only for the
//! followers inside.

/// The most words of a split leaf's part an item carries (`team.ts`).
pub const PART: usize = 1536;

/// A queued item: its path, multipliers and part (see `give`).
pub type Item = (Vec<u8>, Vec<i64>, Vec<i32>);

/// What a follower wakes up for.
pub enum Task {
    /// The leader introduced the market.
    Market,
    /// The leader published a job.
    Job(Vec<i32>),
}

/// Phase timings for native profiling runs with CART_TRACE set.
#[cfg(not(target_arch = "wasm32"))]
macro_rules! trace {
    ($($arg:tt)*) => {
        if std::env::var_os("CART_TRACE").is_some() {
            eprintln!("[{:9.3}] {}", $crate::host::now(), format_args!($($arg)*));
        }
    };
}
#[cfg(target_arch = "wasm32")]
macro_rules! trace {
    ($($arg:tt)*) => {
        if false { let _ = format_args!($($arg)*); }
    };
}
pub(crate) use trace;

#[cfg(target_arch = "wasm32")]
mod imp {
    #[link(wasm_import_module = "host")]
    extern "C" {
        fn clock() -> f64;
        fn incumbent(takes: *const usize, len: usize, cost: i32);
        fn progress(floor: f64);
        fn milp(
            cols: usize,
            rows: usize,
            nnz: usize,
            cost: *const f64,
            upper: *const f64,
            lo: *const f64,
            hi: *const f64,
            starts: *const i32,
            index: *const i32,
            value: *const f64,
            ids: *const i32,
            penalty: f64,
            seconds: f64,
        ) -> i32;
        fn shared() -> i32;
        fn followers() -> i32;
        fn post_market(words: *const i32, len: usize);
        fn market_len() -> i32;
        fn read_market(words: *mut i32);
        fn publish(
            words: *const i32,
            len: usize,
            paths: *const u8,
            size: usize,
            slopes: *const i64,
            sellers: usize,
        );
        fn join() -> i32;
        fn next() -> i32;
        fn fetch(words: *mut i32);
        fn finish();
        fn starving() -> i32;
        fn donate(
            path: *const u8,
            len: usize,
            slopes: *const i64,
            sellers: usize,
            part: *const i32,
            size: usize,
        ) -> i32;
        fn steal(path: *mut u8, slopes: *mut i64, part: *mut i32) -> i32;
        fn resolve(done: i32);
    }

    /// Monotonic milliseconds.
    pub fn now() -> f64 {
        unsafe { clock() }
    }

    /// A complete plan as (listing, quantity) pairs. JS copies it synchronously
    /// and recomputes its cost from the listing records.
    pub fn report(pairs: &[usize], cost: i32) {
        unsafe { incumbent(pairs.as_ptr(), pairs.len(), cost) }
    }

    /// A proven lower bound on the optimum, in cents.
    pub fn floor(cents: f64) {
        unsafe { progress(cents) }
    }

    /// JS borrows these slices during the call and reports incumbents itself.
    #[allow(clippy::too_many_arguments)]
    pub fn mip(
        cost: &[f64],
        upper: &[f64],
        lo: &[f64],
        hi: &[f64],
        starts: &[i32],
        index: &[i32],
        value: &[f64],
        ids: &[i32],
        penalty: f64,
        seconds: f64,
    ) -> bool {
        unsafe {
            milp(
                cost.len(),
                lo.len(),
                value.len(),
                cost.as_ptr(),
                upper.as_ptr(),
                lo.as_ptr(),
                hi.as_ptr(),
                starts.as_ptr(),
                index.as_ptr(),
                value.as_ptr(),
                ids.as_ptr(),
                penalty,
                seconds,
            ) == 1
        }
    }

    /// The cheapest plan cost any team member has reported, or i32::MAX.
    pub fn best() -> i32 {
        unsafe { shared() }
    }

    /// Followers waiting for the leader's trees; zero when solving alone.
    pub fn helpers() -> usize {
        unsafe { followers() as usize }
    }

    /// Leader: hand every follower the market, once per solve, before any tree.
    pub fn introduce(words: &[i32]) {
        unsafe { post_market(words.as_ptr(), words.len()) }
    }

    /// Follower: the introduced market.
    pub fn market() -> Vec<i32> {
        let mut words = vec![0; unsafe { market_len() } as usize];
        unsafe { read_market(words.as_mut_ptr()) };
        words
    }

    /// Leader: hand every follower a job with these items queued, all with
    /// the same multipliers. Requires `helpers() > 0`.
    pub fn share(words: &[i32], paths: &[Vec<u8>], slopes: &[i64]) {
        let flat: Vec<u8> = paths
            .iter()
            .flat_map(|p| std::iter::once(p.len() as u8).chain(p.iter().copied()))
            .collect();
        unsafe {
            publish(
                words.as_ptr(),
                words.len(),
                flat.as_ptr(),
                flat.len(),
                slopes.as_ptr(),
                slopes.len(),
            )
        }
    }

    /// Leader, once every item is settled: close the job and wait for the
    /// followers inside it to leave; true if every item was settled as done.
    pub fn gather() -> bool {
        unsafe { join() == 1 }
    }

    /// Follower: wait for news, or None once the leader is done. A market
    /// introduction may be missed, and so may a job closed before this
    /// follower joined it.
    pub fn task() -> Option<super::Task> {
        let len = usize::try_from(unsafe { next() }).ok()?;
        if len == 0 {
            return Some(super::Task::Market);
        }
        let mut words = vec![0; len];
        unsafe { fetch(words.as_mut_ptr()) };
        Some(super::Task::Job(words))
    }

    /// Follower: leave the current job.
    pub fn done() {
        unsafe { finish() }
    }

    /// Whether a member waits for an item.
    pub fn hungry() -> bool {
        unsafe { starving() == 1 }
    }

    /// Queue an item: a path, its multipliers and, for a split leaf, a part
    /// of at most `super::PART` words. Parts go first: their leaf is already
    /// being searched. False if the queue is full.
    pub fn give(path: &[u8], slopes: &[i64], part: &[i32]) -> bool {
        unsafe {
            donate(
                path.as_ptr(),
                path.len(),
                slopes.as_ptr(),
                slopes.len(),
                part.as_ptr(),
                part.len(),
            ) == 1
        }
    }

    /// Wait for an item of at most `len` digits and multipliers, writing into
    /// the caller's reusable buffers and returning the part length, or None
    /// once every item of the job is settled.
    pub fn claim(
        len: usize,
        path: &mut Vec<u8>,
        slopes: &mut Vec<i64>,
        part: &mut Vec<i32>,
    ) -> Option<usize> {
        path.resize(len, 0);
        slopes.resize(len, 0);
        if part.len() < super::PART {
            part.resize(super::PART, 0);
        }
        // The path length, 256 times the number of multipliers and 65536 times the part's words.
        let n = usize::try_from(unsafe {
            steal(path.as_mut_ptr(), slopes.as_mut_ptr(), part.as_mut_ptr())
        })
        .ok()?;
        path.truncate(n % 256);
        slopes.truncate(n / 256 % 256);
        Some(n / 65536)
    }

    /// Report whether the item from `claim` was done in time.
    pub fn settle(done: bool) {
        unsafe { resolve(done as i32) }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    //! The same protocol as `src/solver/team.ts`, on threads.
    use std::{
        cell::{Cell, RefCell},
        collections::VecDeque,
        sync::{
            atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering::SeqCst},
            Arc, Condvar, LazyLock, Mutex,
        },
        time::{Duration, Instant},
    };

    #[derive(Default)]
    pub struct Log {
        /// (milliseconds, cents, pairs) per reported plan.
        pub plans: Vec<(f64, i32, Vec<usize>)>,
        pub floor: f64,
        /// The specialized search gave up and asked for the general model.
        pub mip: bool,
    }

    const MARKET: u64 = 0;
    const JOB: u64 = 1;
    const STOP: u64 = 2;
    const CLOSED: u64 = 3;

    #[derive(Default)]
    struct Team {
        best: AtomicI32,
        followers: usize,
        /// Four times the number of posts, plus the kind of the last one.
        news: AtomicU64,
        market: Mutex<Arc<Vec<i32>>>,
        job: Mutex<Arc<Vec<i32>>>,
        /// Followers inside the current job.
        inside: AtomicUsize,
        queue: Mutex<VecDeque<super::Item>>,
        /// Items queued or being worked on.
        active: AtomicUsize,
        queued: AtomicUsize,
        idle: AtomicUsize,
        /// Bumped when an item is queued and when the last one settles.
        version: AtomicU64,
        complete: AtomicBool,
        bell: Mutex<()>,
        ring: Condvar,
        log: Mutex<Log>,
    }

    impl Team {
        /// Spin briefly, as jobs often follow each other within microseconds,
        /// then sleep until `ready`.
        fn wait(&self, ready: impl Fn() -> bool) {
            let start = Instant::now();
            while start.elapsed() < Duration::from_micros(200) {
                if ready() {
                    return;
                }
                std::hint::spin_loop();
            }
            let mut bell = self.bell.lock().unwrap();
            while !ready() {
                bell = self.ring.wait(bell).unwrap();
            }
        }

        fn wake(&self) {
            drop(self.bell.lock().unwrap());
            self.ring.notify_all();
        }

        fn post(&self, kind: u64) {
            self.news
                .store(((self.news.load(SeqCst) >> 2) + 1) * 4 + kind, SeqCst);
            self.wake();
        }

        fn leave(&self) {
            if self.inside.fetch_sub(1, SeqCst) == 1 {
                self.wake();
            }
        }
    }

    thread_local! {
        static LOG: RefCell<Log> = RefCell::default();
        static TEAM: RefCell<Option<Arc<Team>>> = const { RefCell::new(None) };
        /// The last news this follower took.
        static SEEN: Cell<u64> = const { Cell::new(0) };
    }

    fn team() -> Option<Arc<Team>> {
        TEAM.with_borrow(|t| t.clone())
    }

    fn with_team<R>(f: impl FnOnce(&Team) -> R) -> Option<R> {
        TEAM.with_borrow(|t| t.as_deref().map(f))
    }

    fn with_log<R>(f: impl FnOnce(&mut Log) -> R) -> R {
        match team() {
            Some(team) => f(&mut team.log.lock().unwrap()),
            None => LOG.with_borrow_mut(f),
        }
    }

    pub fn take() -> Log {
        LOG.take()
    }

    static START: LazyLock<Instant> = LazyLock::new(Instant::now);

    pub fn now() -> f64 {
        START.elapsed().as_secs_f64() * 1000.
    }

    /// Team members log a plan only if it lowers the shared cost, under the
    /// log lock, so the log stays in decreasing order.
    pub fn report(pairs: &[usize], cost: i32) {
        let t = now();
        match team() {
            Some(team) => {
                let mut log = team.log.lock().unwrap();
                if cost < team.best.load(SeqCst) {
                    team.best.store(cost, SeqCst);
                    log.plans.push((t, cost, pairs.to_vec()));
                }
            }
            None => LOG.with_borrow_mut(|log| log.plans.push((t, cost, pairs.to_vec()))),
        }
    }

    pub fn floor(cents: f64) {
        with_log(|log| log.floor = log.floor.max(cents));
    }

    #[allow(clippy::too_many_arguments)]
    pub fn mip(
        _: &[f64],
        _: &[f64],
        _: &[f64],
        _: &[f64],
        _: &[i32],
        _: &[i32],
        _: &[f64],
        _: &[i32],
        _: f64,
        _: f64,
    ) -> bool {
        with_log(|log| log.mip = true);
        false
    }

    pub fn best() -> i32 {
        with_team(|t| t.best.load(SeqCst)).unwrap_or(i32::MAX)
    }

    pub fn helpers() -> usize {
        with_team(|t| t.followers).unwrap_or(0)
    }

    pub fn introduce(words: &[i32]) {
        let team = team().expect("a team");
        *team.market.lock().unwrap() = Arc::new(words.to_vec());
        team.post(MARKET);
    }

    pub fn market() -> Vec<i32> {
        team().expect("a team").market.lock().unwrap().to_vec()
    }

    pub fn share(words: &[i32], paths: &[Vec<u8>], slopes: &[i64]) {
        let team = team().expect("a team");
        *team.job.lock().unwrap() = Arc::new(words.to_vec());
        *team.queue.lock().unwrap() = paths
            .iter()
            .map(|p| (p.clone(), slopes.to_vec(), Vec::new()))
            .collect();
        team.queued.store(paths.len(), SeqCst);
        team.active.store(paths.len(), SeqCst);
        team.idle.store(0, SeqCst);
        team.complete.store(true, SeqCst);
        team.post(JOB);
    }

    pub fn gather() -> bool {
        let team = team().expect("a team");
        team.post(CLOSED);
        team.wait(|| team.inside.load(SeqCst) == 0);
        team.complete.load(SeqCst)
    }

    pub fn task() -> Option<super::Task> {
        let team = team().expect("a team");
        loop {
            let news = team.news.load(SeqCst);
            let seen = SEEN.get();
            if news == seen {
                team.wait(|| team.news.load(SeqCst) != seen);
                continue;
            }
            SEEN.set(news);
            match news % 4 {
                STOP => return None,
                MARKET => return Some(super::Task::Market),
                CLOSED => continue,
                _ => {
                    // Enter only a job that is still open: the leader closes
                    // a job, then waits for everyone inside it.
                    team.inside.fetch_add(1, SeqCst);
                    if team.news.load(SeqCst) != news {
                        team.leave();
                        continue;
                    }
                    return Some(super::Task::Job(team.job.lock().unwrap().to_vec()));
                }
            }
        }
    }

    pub fn done() {
        team().expect("a team").leave();
    }

    pub fn hungry() -> bool {
        with_team(|t| t.idle.load(SeqCst) > t.queued.load(SeqCst)).unwrap_or(false)
    }

    pub fn give(path: &[u8], slopes: &[i64], part: &[i32]) -> bool {
        let team = team().expect("a team");
        assert!(part.len() <= super::PART);
        let mut queue = team.queue.lock().unwrap();
        // The capacity of `team.ts`.
        if queue.len() >= 256 {
            return false;
        }
        // Counted under the lock, so `queued` never runs below a claim.
        team.active.fetch_add(1, SeqCst);
        team.queued.fetch_add(1, SeqCst);
        let item = (path.to_vec(), slopes.to_vec(), part.to_vec());
        if part.is_empty() {
            queue.push_back(item)
        } else {
            queue.push_front(item)
        }
        drop(queue);
        team.version.fetch_add(1, SeqCst);
        team.wake();
        true
    }

    pub fn claim(
        _: usize,
        path: &mut Vec<u8>,
        slopes: &mut Vec<i64>,
        part: &mut Vec<i32>,
    ) -> Option<usize> {
        let team = team().expect("a team");
        loop {
            // Read before looking: a donation or the last settle after this ends the wait.
            let version = team.version.load(SeqCst);
            let mut queue = team.queue.lock().unwrap();
            if let Some((p, s, pt)) = queue.pop_front() {
                team.queued.fetch_sub(1, SeqCst);
                *path = p;
                *slopes = s;
                let plen = pt.len();
                *part = pt;
                return Some(plen);
            }
            drop(queue);
            if team.active.load(SeqCst) == 0 {
                return None;
            }
            team.idle.fetch_add(1, SeqCst);
            team.wait(|| team.version.load(SeqCst) != version);
            team.idle.fetch_sub(1, SeqCst);
        }
    }

    pub fn settle(done: bool) {
        let team = team().expect("a team");
        if !done {
            team.complete.store(false, SeqCst);
        }
        if team.active.fetch_sub(1, SeqCst) == 1 {
            team.version.fetch_add(1, SeqCst);
            team.wake();
        }
    }

    /// Runs `lead` on this thread with `threads - 1` followers running
    /// `follow`, then stops them. The team's log becomes this thread's.
    pub fn team_run<R>(
        threads: usize,
        start: i32,
        lead: impl FnOnce() -> R,
        follow: impl Fn() + Sync,
    ) -> R {
        let team = Arc::new(Team {
            best: AtomicI32::new(if start < 0 { i32::MAX } else { start }),
            followers: threads.saturating_sub(1),
            ..Default::default()
        });
        let result = std::thread::scope(|scope| {
            for _ in 1..threads {
                let team = team.clone();
                let follow = &follow;
                scope.spawn(move || {
                    TEAM.set(Some(team));
                    SEEN.set(0);
                    // The leader would wait for this follower forever.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(follow)).is_err() {
                        std::process::abort();
                    }
                });
            }
            TEAM.set(Some(team.clone()));
            // Followers inside a job would wait for the leader's items forever.
            let Ok(result) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(lead)) else {
                std::process::abort();
            };
            TEAM.set(None);
            team.post(STOP);
            result
        });
        let log = std::mem::take(&mut *team.log.lock().unwrap());
        LOG.set(log);
        result
    }
}

pub use imp::*;
