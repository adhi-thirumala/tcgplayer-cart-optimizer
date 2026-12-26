//! Close the gap left by seller pricing by deciding entire shipping tiers.
//! All bounds are in ticks; the only floating point data is the search order
//! from the master LP and the clock.
use crate::model::*;
use crate::State;
use std::ops::Range;

const MAX_SELLERS: usize = 96;

/// The highest target up to `best` that `search` can settle, given the shops'
/// prices and the bound `floor` they came with: few enough shops fit below it.
pub fn reach(m: &Market, prices: &[Price], floor: i64, best: i32) -> i32 {
    if prices.len() <= MAX_SELLERS {
        return best;
    }
    let package = crate::package(m, prices);
    let mut p: Vec<i64> = prices
        .iter()
        .map(|&p| crate::reduced(p) + package)
        .collect();
    let (_, &mut next, _) = p.select_nth_unstable(MAX_SELLERS);
    // The largest cost whose cap leaves the next shop out.
    let most = (floor.saturating_add(next) - 1).div_euclid(SCALE) + 1;
    most.min(i64::from(best)) as i32
}
const HEURISTIC_NODES: usize = 16_384;
/// Smaller trees take less time than waking a team.
const SHARED_SELLERS: usize = 8;

/// How a search divides its tree among a team (see `crate::team`). A shared
/// tree is searched as items: paths from the root, one digit per seller, 0 to
/// close it and t + 1 to open tier t. The first items are the nodes of the top
/// levels (`seeds`). When a member is idle, a busy one gives away the next
/// unsearched sibling at its shallowest node, which no longer searches it.
/// A slow leaf also gives away subtrees of its own branch and bound: an item
/// whose path ends at that leaf carries a part (`allocate::resume`). Each item
/// is searched once, pruning with the team's incumbent, and the tree is
/// proven if every item is.
#[derive(Clone, Copy, PartialEq)]
pub enum Share {
    Solo,
    /// Publish a large tree once it is built, search items until none are
    /// left, and wait for the team.
    Lead,
    /// Search items of a tree the leader published.
    Follow,
}

fn bit(digit: u8) -> u8 {
    1 << digit
}

/// The digits of a seller's children in search order.
fn order(seller: &Seller) -> impl Iterator<Item = u8> {
    let tiers = seller.tiers.len() as u8;
    let first = seller.close_first;
    (0..=tiers).map(move |k| if first { k } else { (k + 1) % (tiers + 1) })
}

/// Every node of the top levels in search order, at least `want` if the tree
/// has that many: members joining while the first item is deep in a slow
/// leaf start at once. A node at the package limit is a leaf.
fn seeds(sellers: &[Seller], limit: usize, want: usize) -> Vec<Vec<u8>> {
    let mut items = vec![Vec::new()];
    for (i, seller) in sellers.iter().enumerate() {
        if items.len() >= want {
            break;
        }
        items = items
            .into_iter()
            .flat_map(|path: Vec<u8>| {
                if path.len() < i || path.iter().filter(|&&d| d != 0).count() == limit {
                    vec![path]
                } else {
                    order(seller)
                        .map(|d| [path.as_slice(), &[d]].concat())
                        .collect()
                }
            })
            .collect();
    }
    items
}

/// Each seller's remembered multiplier, the part of the memory an item carries.
fn slopes(sellers: &[Seller], memory: &[i64], into: &mut Vec<i64>) {
    into.clear();
    into.extend(
        sellers
            .iter()
            .map(|s| memory.get(s.tiers[0].mode.shop).copied().unwrap_or(-1)),
    );
}

fn cap(best: i32) -> i64 {
    (best as i64 - 1) * SCALE
}

struct Pick {
    shop: usize,
    rank: i64,
    usage: f64,
}

struct Batch {
    slots: Range<usize>,
    prices: Range<usize>,
}

struct Tier {
    mode: Mode,
    delta: i64,
    charge: i64,
    net: i64,
    stock: Vec<Batch>,
    weights: Vec<i64>,
    /// Price of each copy in `weights`.
    prices: Vec<i32>,
}

struct Change {
    slot: usize,
    next: i64,
}

struct Seller {
    tiers: Vec<Tier>,
    closed: i64,
    close_first: bool,
    gain: i64,
    usage: f64,
    discount: i64,
    future: Vec<i64>,
    changes: Vec<Change>,
    raw_changes: Vec<Change>,
}

impl Seller {
    #[allow(clippy::too_many_arguments)]
    fn add_tier(
        &mut self,
        m: &Market,
        pi: &[i64],
        offsets: &[usize],
        mode: Mode,
        price: i64,
        package: i64,
        gap: i64,
    ) {
        if price == INF || price + package + self.closed > gap {
            return;
        }
        // With a threshold T and multiplier a, replace P >= T by
        // a*T + (1-a)*P. Take all profitable copies in this relaxation.
        let charge = mode.fee as i64 * SCALE + mode.target as i64 * mode.slope + package;
        let factor = SCALE - mode.slope;
        let shop = &m.shops[mode.shop];
        let mut gain = 0;
        for group in &shop.groups {
            let mut left = m.need[group.req];
            for row in &group.rows {
                let saving = pi[group.req] - row.price as i64 * factor;
                if saving <= 0 || left == 0 {
                    break;
                }
                let count = row.qty.min(left);
                gain += count as i64 * saving;
                left -= count;
            }
        }
        let net = charge - gain;
        let delta = (price + package).max(net) + self.closed;
        if delta > gap {
            return;
        }

        // A positive reduced price spends part of the entire remaining gap,
        // even if every other copy in every shop earns its full discount.
        // Keep a prefix per group, not per printing. Pricier printings can
        // still be necessary for a threshold; allocation sees the full shop.
        let room = gap - net - self.closed;
        let mut stock = Vec::with_capacity(shop.groups.len());
        let mut weights = Vec::new();
        let mut prices = Vec::new();
        for group in &shop.groups {
            let r = group.req;
            let start = weights.len();
            let mut budget = room;
            let mut left = m.need[r];
            for row in &group.rows {
                let weight = row.price as i64 * factor;
                let count = row.qty.min(left);
                let extra = (weight - pi[r]).max(0);
                let take = if extra > 0 && extra * count as i64 > budget {
                    (budget / extra) as usize
                } else {
                    count
                };
                weights.resize(weights.len() + take, weight);
                prices.resize(prices.len() + take, row.price);
                left -= take;
                if take < count || left == 0 {
                    break;
                }
                budget -= extra * take as i64;
            }
            if weights.len() > start {
                stock.push(Batch {
                    slots: offsets[r]..offsets[r + 1],
                    prices: start..weights.len(),
                });
            }
        }
        if weights.is_empty() {
            return;
        }
        self.gain = self.gain.max(gain);
        self.discount = self.discount.min(net);
        self.tiers.push(Tier {
            mode,
            delta,
            charge,
            net,
            stock,
            weights,
            prices,
        });
    }

    // Remove this seller's offers from the future. Only the few slots where
    // they improved the suffix can change the paired minimum. A missing pair
    // means no continuation can cover the required quantity.
    #[inline]
    fn advance(&self, open: &[i64], mut basket: i64) -> Option<i64> {
        basket -= self.discount;
        for change in &self.changes {
            let price = open[change.slot];
            let before = self.future[change.slot];
            if price > before {
                let after = price.min(change.next);
                if after == INF {
                    return None;
                }
                basket += after - before;
            }
        }
        Some(basket)
    }

    // Advance the full-price raw suffix bound from seller `i` to `i + 1`.
    // Only the few slots where `raw[i]` improved `raw[i + 1]` can change.
    #[inline]
    fn advance_raw(&self, open: &[i64], raw_i: &[i64], mut raw_sum: i64) -> Option<i64> {
        for change in &self.raw_changes {
            let price = open[change.slot];
            let before = raw_i[change.slot];
            if price > before {
                let after = price.min(change.next);
                if after == INF {
                    return None;
                }
                raw_sum += after - before;
            }
        }
        Some(raw_sum)
    }
}

// Split a future copy w into max(w, pi) and min(0, w-pi). Debit the
// entire potential discount of each shop, even if its copies won't fit.
// Both tiers compete for the same inventory, so use the cheaper price at
// each ordinal, never two independent sets of copies from the same shop.
fn suffixes(sellers: &mut [Seller], offsets: &[usize], credits: &[i64]) -> Option<i64> {
    let size = credits.len();
    let mut offered = vec![INF; size];
    let empty = vec![INF; size];
    let mut next = &empty;
    let mut total = 0;
    for seller in sellers.iter_mut().rev() {
        offered.fill(INF);
        total += seller.discount;
        for tier in &seller.tiers {
            // Spread any unused fixed fee over all admissible copies. Even
            // buying the entire stock cannot recoup more than that fee.
            let lift = (tier.net - seller.discount) / tier.weights.len() as i64;
            for batch in &tier.stock {
                let credit = credits[batch.slots.start];
                for (slot, &w) in offered[batch.slots.clone()]
                    .iter_mut()
                    .zip(&tier.weights[batch.prices.clone()])
                {
                    *slot = (*slot).min(w.max(credit) + lift);
                }
            }
        }
        seller.future = vec![INF; size];
        for req in offsets.windows(2) {
            let (mut a, mut b) = (req[1], req[0]);
            // Merge ascending offers with a descending suffix, cheapest
            // first, writing the new suffix in descending order too.
            for j in (req[0]..req[1]).rev() {
                let value = if offered[b] < next[a - 1] {
                    b += 1;
                    offered[b - 1]
                } else {
                    a -= 1;
                    next[a]
                };
                seller.future[j] = value;
                if value != next[j] {
                    seller.changes.push(Change {
                        slot: j,
                        next: next[j],
                    });
                }
            }
        }
        next = &seller.future;
    }
    for &value in next {
        if value == INF {
            return None;
        }
        total += value;
    }
    Some(total)
}

// Undecided shops at full price and no discount: an opened shop costs at
// least its subtotal. raw[i * size..] holds, per requirement and in
// descending order, the cheapest copies of sellers i.. (CartBounds.merge_lower).
// Records per-seller `raw_changes` so the full-price bound updates in O(changes).
fn raw_suffixes(sellers: &mut [Seller], offsets: &[usize], size: usize) -> Option<(Vec<i64>, i64)> {
    let mut raw = vec![INF; (sellers.len() + 1) * size];
    let mut offered = vec![INF; size];
    for (i, seller) in sellers.iter_mut().enumerate().rev() {
        offered.fill(INF);
        for tier in &seller.tiers {
            for batch in &tier.stock {
                for (slot, &p) in offered[batch.slots.clone()]
                    .iter_mut()
                    .zip(&tier.prices[batch.prices.clone()])
                {
                    *slot = (*slot).min(p as i64 * SCALE);
                }
            }
        }
        let (head, tail) = raw.split_at_mut((i + 1) * size);
        let (dest, next) = (&mut head[i * size..], &tail[..size]);
        for req in offsets.windows(2) {
            let (mut a, mut b) = (req[1], req[0]);
            for j in (req[0]..req[1]).rev() {
                let value = if offered[b] < next[a - 1] {
                    b += 1;
                    offered[b - 1]
                } else {
                    a -= 1;
                    next[a]
                };
                dest[j] = value;
                if value != next[j] {
                    seller.raw_changes.push(Change {
                        slot: j,
                        next: next[j],
                    });
                }
            }
        }
    }
    let mut root_sum = 0i64;
    for &v in &raw[..size] {
        if v == INF {
            return None;
        }
        root_sum += v;
    }
    Some((raw, root_sum))
}

// For demand q the q pairwise minima of ascending open and descending
// future prices are the q cheapest in the union. Change only touched
// groups, updating both the discounted `basket` and full-price `raw_sum`
// bounds incrementally. Insert into the prefix *before* advancing the
// suffixes so a shop supplying a mandatory copy never produces a transient
// infinite bound.
#[allow(clippy::too_many_arguments)]
fn add(
    prefix: &mut [i64],
    size: usize,
    depth: usize,
    tier: &Tier,
    weights: &[i64],
    future: &[i64],
    raw_i: &[i64],
    mut basket: i64,
    mut raw_sum: i64,
) -> (i64, i64) {
    let (rows, dest) = prefix.split_at_mut((depth + 1) * size);
    let old = &rows[depth * size..];
    let new = &mut dest[..size];
    new.copy_from_slice(old);
    for batch in &tier.stock {
        let mut take = batch.prices.start;
        let w0 = weights[take];
        if w0 >= old[batch.slots.end - 1] {
            continue;
        }
        let len = batch.slots.len();
        if len == 1 {
            let j = batch.slots.start;
            let oj = old[j];
            let f = future[j];
            let rf = raw_i[j];
            basket -= oj.min(f) - w0.min(f);
            raw_sum -= oj.min(rf) - w0.min(rf);
            new[j] = w0;
            continue;
        }
        if len == 2 {
            let j0 = batch.slots.start;
            let j1 = j0 + 1;
            let (o0, o1) = (old[j0], old[j1]);
            let (v0, v1) = if w0 < o0 {
                if take + 1 < batch.prices.end && weights[take + 1] < o0 {
                    (w0, weights[take + 1])
                } else {
                    (w0, o0)
                }
            } else {
                (o0, w0)
            };
            let (f0, f1) = (future[j0], future[j1]);
            let (r0, r1) = (raw_i[j0], raw_i[j1]);
            basket -= (o0.min(f0) - v0.min(f0)) + (o1.min(f1) - v1.min(f1));
            raw_sum -= (o0.min(r0) - v0.min(r0)) + (o1.min(r1) - v1.min(r1));
            new[j0] = v0;
            new[j1] = v1;
            continue;
        }
        let mut keep = batch.slots.start;
        for j in batch.slots.clone() {
            let value = if take < batch.prices.end && weights[take] < old[keep] {
                take += 1;
                weights[take - 1]
            } else {
                keep += 1;
                old[keep - 1]
            };
            let oj = old[j];
            let f = future[j];
            let rf = raw_i[j];
            basket -= oj.min(f) - value.min(f);
            raw_sum -= oj.min(rf) - value.min(rf);
            new[j] = value;
        }
    }
    (basket, raw_sum)
}

/// Quantum-yielding state for message-passing multi-worker search (no SAB).
struct ChunkState {
    deadline: f64,
    yielded: bool,
    out: Vec<(Vec<u8>, Vec<i32>)>,
}

struct ChunkLeaf<'a> {
    path: &'a [u8],
    chunk: &'a mut ChunkState,
    deadline: f64,
}

impl crate::allocate::Helpers for ChunkLeaf<'_> {
    fn poll(&mut self, _: &[i64]) {}

    fn split(&mut self, _: f64) -> bool {
        false
    }

    fn should_yield(&self) -> bool {
        if self.chunk.yielded {
            return true;
        }
        let t = crate::now();
        t >= self.chunk.deadline && t < self.deadline
    }

    fn give(&mut self, _: &[i64], part: &[i32]) -> bool {
        self.chunk.yielded = true;
        self.chunk.out.push((self.path.to_vec(), part.to_vec()));
        true
    }
}

/// Reusable prebuilt residual tree shared across chunks in a worker thread.
pub struct PreparedTree {
    sellers: Vec<Seller>,
    size: usize,
    limit: usize,
    base: i64,
    basket: i64,
    raw: Vec<i64>,
    root_raw: i64,
    gap: i64,
    heuristic: bool,
}

impl PreparedTree {
    pub fn is_shared(&self) -> bool {
        !self.heuristic && self.sellers.len() >= SHARED_SELLERS
    }

    pub fn seeds(&self, want: usize) -> Vec<Vec<u8>> {
        seeds(&self.sellers, self.limit, want)
    }

    pub fn slopes(&self, memory: &[i64]) -> Vec<i64> {
        let mut out = Vec::new();
        slopes(&self.sellers, memory, &mut out);
        out
    }
}

pub enum TreePrep {
    Done(bool),
    Ready(PreparedTree),
}

struct Search<'a> {
    market: &'a Market,
    sellers: &'a [Seller],
    size: usize,
    limit: usize,
    prefix: Vec<i64>,
    open: Vec<Mode>,
    deadline: f64,
    heuristic: bool,
    nodes: usize,
    leaves: usize,
    /// Per `(seller, tier)` cached `(slope, discounted_weights)` avoiding
    /// recomputing `p * (SCALE - slope)` across sibling nodes between leaves.
    tier_weights: Vec<(i64, Vec<i64>)>,
    raw: &'a [i64],
    shared: bool,
    chunk: Option<ChunkState>,
    frames: Frames,
    /// A part of the leaf at the end of the current item's path (see
    /// `allocate::resume`), when another member split that leaf.
    part: Option<Vec<i32>>,
}

/// The nodes on the path to the current one.
struct Frames {
    /// Per seller index, the digit being searched. Below `forced` it is the
    /// path of the current item.
    path: Vec<u8>,
    forced: usize,
    /// Per seller index, the digits its node has yet to search.
    rest: Vec<u8>,
    slopes: Vec<i64>,
}

impl Frames {
    /// Mark the next digit of node `i` searched; false if it was not due.
    fn take(&mut self, i: usize, digit: u8) -> bool {
        if self.rest[i] & bit(digit) == 0 {
            return false;
        }
        self.rest[i] &= !bit(digit);
        self.path[i] = digit;
        true
    }

    /// Give away the next sibling at the shallowest node above seller `i` of
    /// this item that has one; that is likely the largest subtree left. The
    /// multipliers this member's leaves settled on go along: they are its
    /// neighbours'.
    fn donate(&mut self, sellers: &[Seller], i: usize, memory: &[i64]) {
        for l in self.forced..i {
            if let Some(digit) = order(&sellers[l]).find(|&d| self.rest[l] & bit(d) != 0) {
                slopes(sellers, memory, &mut self.slopes);
                let path = [&self.path[..l], &[digit]].concat();
                if crate::host::give(&path, &self.slopes, &[]) {
                    self.rest[l] &= !bit(digit);
                }
                return;
            }
        }
    }
}

/// Milliseconds after which a leaf hands out halves of its branch and bound
/// even to busy members: such a leaf likely ends the search. Parts go to the
/// front of the queue.
const SLOW_LEAF: f64 = 0.5;

/// The team as seen from the leaf at seller `i`: idle members get siblings
/// above it first, then parts of the leaf itself.
struct Leaf<'a> {
    frames: &'a mut Frames,
    sellers: &'a [Seller],
    i: usize,
}

impl crate::allocate::Helpers for Leaf<'_> {
    fn poll(&mut self, memory: &[i64]) {
        if crate::host::hungry() {
            self.frames.donate(self.sellers, self.i, memory);
        }
    }

    fn split(&mut self, began: f64) -> bool {
        crate::host::hungry() || crate::now() - began > SLOW_LEAF
    }

    fn give(&mut self, memory: &[i64], part: &[i32]) -> bool {
        slopes(self.sellers, memory, &mut self.frames.slopes);
        crate::host::give(&self.frames.path[..self.i], &self.frames.slopes, part)
    }
}

impl Search<'_> {
    /// Open-only bound used at leaves reached early by `depth == limit`
    /// (where no remaining seller can open, so future offers are all INF).
    fn open_exceeds(&self, depth: usize, fixed: i64, cap: i64) -> bool {
        let open = &self.prefix[depth * self.size..(depth + 1) * self.size];
        let mut sum = fixed;
        let (oa, or) = open.as_chunks::<4>();
        for a in oa {
            sum += a[0] + a[1] + a[2] + a[3];
            if sum > cap {
                return true;
            }
        }
        for &a in or {
            sum += a;
            if sum > cap {
                return true;
            }
        }
        sum > cap
    }

    /// Search items until the tree has none left.
    fn help(&mut self, state: &mut State, dual: i64, basket: i64, raw_sum: i64) {
        let mut path = Vec::with_capacity(self.sellers.len());
        let mut slopes = Vec::with_capacity(self.sellers.len());
        let mut part = Vec::new();
        while let Some(part_len) =
            crate::host::claim(self.sellers.len(), &mut path, &mut slopes, &mut part)
        {
            // Past the deadline, items only need settling.
            if crate::now() >= self.deadline {
                crate::host::settle(false);
                continue;
            }
            state.work.recall_at(
                self.market.shops.len(),
                self.sellers
                    .iter()
                    .zip(&slopes)
                    .map(|(s, &v)| (s.tiers[0].mode.shop, v)),
            );
            self.frames.forced = path.len();
            self.frames.path[..path.len()].copy_from_slice(&path);
            self.part = (part_len > 0).then(|| part[..part_len].to_vec());
            let done = self.visit(state, 0, dual, basket, 0, 0, raw_sum);
            crate::host::settle(done);
        }
    }

    /// Emit all remaining unsearched sibling digits at seller `i` when unwinding a quantum yield.
    fn flush_rest(&mut self, i: usize) {
        let Some(chunk) = self.chunk.as_mut() else {
            return;
        };
        let seller = &self.sellers[i];
        for digit in order(seller) {
            if self.frames.rest[i] & bit(digit) != 0 {
                self.frames.rest[i] &= !bit(digit);
                let mut path = Vec::with_capacity(i + 1);
                path.extend_from_slice(&self.frames.path[..i]);
                path.push(digit);
                chunk.out.push((path, Vec::new()));
            }
        }
    }

    /// `fixed` sums fee and threshold charge of every open tier at the
    /// multipliers its prefix weights were computed with, without the
    /// package multiplier. `raw_sum` tracks `sum min(open[j], raw[i][j])`.
    #[allow(clippy::too_many_arguments)]
    fn visit(
        &mut self,
        state: &mut State,
        i: usize,
        dual: i64,
        basket: i64,
        spend: i64,
        fixed: i64,
        raw_sum: i64,
    ) -> bool {
        self.nodes += 1;
        if (self.heuristic && self.nodes > HEURISTIC_NODES)
            || (self.nodes % 64 == 1 && crate::now() >= self.deadline)
        {
            return false;
        }
        if self.shared && (self.nodes & 15) == 0 {
            state.sync();
            if crate::host::hungry() {
                self.frames.donate(self.sellers, i, state.work.memory());
            }
        }
        if let Some(chunk) = self.chunk.as_mut() {
            if i > self.frames.forced
                && self.part.is_none()
                && (chunk.yielded || (self.nodes & 15 == 0 && crate::now() >= chunk.deadline))
            {
                if !chunk.yielded {
                    if crate::now() >= self.deadline {
                        return false;
                    }
                    chunk.yielded = true;
                }
                chunk.out.push((self.frames.path[..i].to_vec(), Vec::new()));
                return true;
            }
        }
        let depth = self.open.len();
        if i == self.sellers.len() || depth == self.limit {
            if self.shared {
                state.sync();
            }
            let c = cap(state.best);
            // No remaining seller can open: if `i == sellers.len()`, `raw_sum`
            // already equals `sum(open)`; otherwise `depth == limit` cut early.
            if if i == self.sellers.len() {
                fixed + raw_sum > c
            } else {
                self.open_exceeds(depth, fixed, c)
            } {
                return true;
            }
            self.leaves += 1;
            // Replaying a path ends at the leaf it was split from, if not pruned first.
            let part = self.part.take();
            let proved = if let Some(chunk) = self.chunk.as_mut() {
                let mut leaf = ChunkLeaf {
                    path: &self.frames.path[..i],
                    chunk,
                    deadline: self.deadline,
                };
                match part {
                    Some(part) => crate::allocate::resume(
                        self.market,
                        &self.open,
                        state,
                        self.deadline,
                        &part,
                        &mut leaf,
                    ),
                    None => crate::allocate::solve(
                        self.market,
                        &self.open,
                        state,
                        self.deadline,
                        false,
                        &mut leaf,
                    ),
                }
            } else if self.shared {
                // A slow leaf keeps feeding idle members.
                let mut leaf = Leaf {
                    frames: &mut self.frames,
                    sellers: self.sellers,
                    i,
                };
                match part {
                    Some(part) => crate::allocate::resume(
                        self.market,
                        &self.open,
                        state,
                        self.deadline,
                        &part,
                        &mut leaf,
                    ),
                    None => crate::allocate::solve(
                        self.market,
                        &self.open,
                        state,
                        self.deadline,
                        false,
                        &mut leaf,
                    ),
                }
            } else {
                crate::allocate::solve(
                    self.market,
                    &self.open,
                    state,
                    self.deadline,
                    self.heuristic,
                    &mut crate::allocate::Alone,
                )
            };
            return proved || (self.heuristic && crate::now() < self.deadline);
        }
        let seller = &self.sellers[i];
        let frames = &mut self.frames;
        frames.rest[i] = if i < frames.forced {
            bit(frames.path[i])
        } else {
            (bit(seller.tiers.len() as u8) << 1) - 1
        };
        let row = depth * self.size..(depth + 1) * self.size;
        let raw_i = i * self.size..(i + 1) * self.size;
        if seller.close_first && self.frames.take(i, 0) {
            let c = cap(state.best);
            if dual + seller.closed <= c {
                if let Some(cost) = seller.advance(&self.prefix[row.clone()], basket) {
                    if cost <= c {
                        if let Some(next_raw) = seller.advance_raw(
                            &self.prefix[row.clone()],
                            &self.raw[raw_i.clone()],
                            raw_sum,
                        ) {
                            if fixed + next_raw <= c {
                                if !self.visit(
                                    state,
                                    i + 1,
                                    dual + seller.closed,
                                    cost,
                                    spend,
                                    fixed,
                                    next_raw,
                                ) {
                                    return false;
                                }
                                if self.chunk.as_ref().is_some_and(|c| c.yielded) {
                                    self.flush_rest(i);
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
        }
        for (t, tier) in seller.tiers.iter().enumerate() {
            if !self.frames.take(i, t as u8 + 1) {
                continue;
            }
            let minimum = spend + tier.mode.fee as i64 + tier.mode.target as i64;
            if minimum >= state.best as i64 || dual + tier.delta > cap(state.best) {
                continue;
            }
            // Any multiplier in [0, 1] bounds an open free tier. The one
            // recent leaves settled on is usually far stronger than the
            // root's; the future keeps the root's (see `suffixes`).
            let mode = tier.mode;
            let slope = state
                .work
                .remembered(mode.shop)
                .filter(|_| mode.target > 0)
                .unwrap_or(mode.slope);
            let weights: &[i64] = if slope == mode.slope {
                &tier.weights
            } else {
                let entry = &mut self.tier_weights[2 * i + t];
                if entry.0 != slope {
                    entry.0 = slope;
                    entry.1.clear();
                    entry
                        .1
                        .extend(tier.prices.iter().map(|&p| p as i64 * (SCALE - slope)));
                }
                &entry.1
            };
            let charge = mode.fee as i64 * SCALE + mode.target as i64 * slope;
            let (added_basket, added_raw) = add(
                &mut self.prefix,
                self.size,
                depth,
                tier,
                weights,
                &seller.future,
                &self.raw[raw_i.clone()],
                basket,
                raw_sum,
            );
            let cost = added_basket + charge + tier.charge
                - mode.fee as i64 * SCALE
                - mode.target as i64 * mode.slope;
            let new_open = &self.prefix[row.end..row.end + self.size];
            let Some(cost) = seller.advance(new_open, cost) else {
                continue;
            };
            let c = cap(state.best);
            if cost > c {
                continue;
            }
            let Some(next_raw) = seller.advance_raw(new_open, &self.raw[raw_i.clone()], added_raw)
            else {
                continue;
            };
            if fixed + charge + next_raw > c {
                continue;
            }
            self.open.push(tier.mode);
            let done = self.visit(
                state,
                i + 1,
                dual + tier.delta,
                cost,
                minimum,
                fixed + charge,
                next_raw,
            );
            self.open.pop();
            if !done {
                return false;
            }
            if self.chunk.as_ref().is_some_and(|c| c.yielded) {
                self.flush_rest(i);
                return true;
            }
        }
        if !seller.close_first && self.frames.take(i, 0) {
            let c = cap(state.best);
            if dual + seller.closed <= c {
                if let Some(cost) = seller.advance(&self.prefix[row.clone()], basket) {
                    if cost <= c {
                        if let Some(next_raw) =
                            seller.advance_raw(&self.prefix[row.clone()], &self.raw[raw_i], raw_sum)
                        {
                            if fixed + next_raw <= c {
                                if !self.visit(
                                    state,
                                    i + 1,
                                    dual + seller.closed,
                                    cost,
                                    spend,
                                    fixed,
                                    next_raw,
                                ) {
                                    return false;
                                }
                                if self.chunk.as_ref().is_some_and(|c| c.yielded) {
                                    self.flush_rest(i);
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
        }
        true
    }
}

/// Build the residual tree once for `shape`. Every worker in a team builds the
/// exact same tree from the same `(pi, prices, usage, shape)`.
pub fn prepare_tree(
    m: &Market,
    pi: &[i64],
    prices: &[Price],
    usage: &[f64],
    heuristic: bool,
    shape: i32,
) -> TreePrep {
    let mut offsets = Vec::with_capacity(m.need.len() + 1);
    let mut credit = 0;
    let mut positive = 0;
    let mut size = 0;
    offsets.push(0);
    for (&need, &p) in m.need.iter().zip(pi) {
        size += need;
        offsets.push(size);
        credit += p * need as i64;
        positive += p.max(0) * need as i64;
    }
    let limit = m.limit.min(size).min(m.shops.len());
    if limit == 0 {
        return TreePrep::Done(!heuristic && shape == 0);
    }
    let mut picks: Vec<_> = prices
        .iter()
        .enumerate()
        .map(|(shop, p)| Pick {
            shop,
            rank: p.paid.min(p.free).max(-positive),
            usage: usage.get(shop).copied().unwrap_or(0.0),
        })
        .collect();
    // Minimize the independent-shop relaxation with at most k packages:
    // use the k most negative prices. The kth discount is also a package
    // multiplier: add it to every opening and subtract k times it up front.
    let package = if limit < picks.len() {
        let (_, kth, _) = picks.select_nth_unstable_by_key(limit - 1, |p| p.rank);
        -kth.rank.min(0)
    } else {
        0
    };
    let mut base = credit;
    for pick in &picks[..limit] {
        base += pick.rank.min(0);
        if base < -INF {
            return TreePrep::Done(false);
        }
    }
    let gap = cap(shape) - base;
    if gap < 0 {
        return TreePrep::Done(!heuristic);
    }
    picks.retain(|p| p.rank != INF && p.rank + package <= gap);
    let restricted = picks.len() > MAX_SELLERS;
    if restricted {
        picks.sort_unstable_by(|a, b| b.usage.total_cmp(&a.usage).then(a.rank.cmp(&b.rank)));
        // A cart that takes many packages needs every seller the master uses.
        let used = picks.iter().take_while(|p| p.usage > 1e-6).count();
        picks.truncate(used.clamp(13, MAX_SELLERS));
    }
    let heuristic = heuristic || restricted;
    let mut sellers = Vec::with_capacity(picks.len());
    for pick in picks {
        let s = pick.shop;
        let shop = &m.shops[s];
        let price = prices[s];
        let mut seller = Seller {
            tiers: Vec::with_capacity(2),
            closed: -(pick.rank + package).min(0),
            close_first: if usage.is_empty() {
                pick.rank + package > 0
            } else {
                pick.usage < 0.5
            },
            gain: 0,
            usage: pick.usage,
            discount: 0,
            future: Vec::new(),
            changes: Vec::new(),
            raw_changes: Vec::new(),
        };
        if shop.target > 0 {
            seller.add_tier(
                m,
                pi,
                &offsets,
                Mode {
                    shop: s,
                    fee: shop.over,
                    target: shop.target,
                    slope: price.slope,
                },
                price.free,
                package,
                gap,
            );
        }
        seller.add_tier(
            m,
            pi,
            &offsets,
            Mode {
                shop: s,
                fee: shop.under,
                target: 0,
                slope: 0,
            },
            price.paid,
            package,
            gap,
        );
        if !seller.tiers.is_empty() {
            seller.tiers.sort_unstable_by_key(|tier| tier.delta);
            sellers.push(seller);
        }
    }
    sellers.sort_unstable_by(|a, b| b.gain.cmp(&a.gain).then(b.usage.total_cmp(&a.usage)));
    let mut credits = Vec::with_capacity(size);
    for (&p, &need) in pi.iter().zip(&m.need) {
        credits.resize(credits.len() + need, p);
    }
    let Some(cost) = suffixes(&mut sellers, &offsets, &credits) else {
        return TreePrep::Done(!heuristic);
    };
    let basket = cost - package * limit as i64;
    if basket > cap(shape) {
        return TreePrep::Done(!heuristic);
    }
    let Some((raw, root_raw)) = raw_suffixes(&mut sellers, &offsets, size) else {
        return TreePrep::Done(!heuristic);
    };
    TreePrep::Ready(PreparedTree {
        sellers,
        size,
        limit,
        base,
        basket,
        raw,
        root_raw,
        gap,
        heuristic,
    })
}

/// Search an already prepared tree solo (no sharing).
pub fn search_prepared(m: &Market, tree: &PreparedTree, state: &mut State, deadline: f64) -> bool {
    if crate::now() >= deadline {
        return false;
    }
    let depth = tree.sellers.len().min(tree.limit);
    let tier_weights = vec![(i64::MIN, Vec::new()); 2 * tree.sellers.len()];
    let mut search = Search {
        market: m,
        sellers: &tree.sellers,
        size: tree.size,
        limit: tree.limit,
        prefix: vec![INF; (depth + 1) * tree.size],
        open: Vec::with_capacity(depth),
        deadline,
        heuristic: tree.heuristic,
        nodes: 0,
        leaves: 0,
        tier_weights,
        raw: &tree.raw,
        shared: false,
        chunk: None,
        frames: Frames {
            path: vec![0; tree.sellers.len()],
            forced: 0,
            rest: vec![0; tree.sellers.len()],
            slopes: Vec::new(),
        },
        part: None,
    };
    let done = search.visit(state, 0, tree.base, tree.basket, 0, 0, tree.root_raw);
    done && !tree.heuristic && crate::now() < deadline
}

/// Search one chunk `(path, slopes_in, part)` of a prepared tree for up to
/// `quantum_deadline`. Returns `true` iff every improving plan in the chunk
/// was either ruled out or partitioned into `out` before `deadline`.
#[allow(clippy::too_many_arguments)]
pub fn search_chunk(
    m: &Market,
    tree: &PreparedTree,
    state: &mut State,
    path: &[u8],
    slopes_in: &[i64],
    part: Option<Vec<i32>>,
    deadline: f64,
    quantum_deadline: f64,
    out: &mut Vec<(Vec<u8>, Vec<i32>)>,
) -> bool {
    out.clear();
    if crate::now() >= deadline {
        return false;
    }
    if !slopes_in.is_empty() {
        state.work.recall_at(
            m.shops.len(),
            tree.sellers
                .iter()
                .zip(slopes_in)
                .map(|(s, &v)| (s.tiers[0].mode.shop, v)),
        );
    }
    let depth = tree.sellers.len().min(tree.limit);
    let tier_weights = vec![(i64::MIN, Vec::new()); 2 * tree.sellers.len()];
    let mut frames = Frames {
        path: vec![0; tree.sellers.len()],
        forced: path.len(),
        rest: vec![0; tree.sellers.len()],
        slopes: Vec::new(),
    };
    frames.path[..path.len()].copy_from_slice(path);
    let mut search = Search {
        market: m,
        sellers: &tree.sellers,
        size: tree.size,
        limit: tree.limit,
        prefix: vec![INF; (depth + 1) * tree.size],
        open: Vec::with_capacity(depth),
        deadline,
        heuristic: tree.heuristic,
        nodes: 0,
        leaves: 0,
        tier_weights,
        raw: &tree.raw,
        shared: false,
        chunk: Some(ChunkState {
            deadline: quantum_deadline.min(deadline),
            yielded: false,
            out: Vec::new(),
        }),
        frames,
        part,
    };
    let done = search.visit(state, 0, tree.base, tree.basket, 0, 0, tree.root_raw);
    if done {
        *out = search.chunk.unwrap().out;
    }
    done && !tree.heuristic && crate::now() < deadline
}

/// `shape` is the incumbent cost the tree is built for; every member of a
/// team must pass the same value. Pruning uses the live incumbent.
#[allow(clippy::too_many_arguments)]
pub fn search(
    m: &Market,
    pi: &[i64],
    prices: &[Price],
    usage: &[f64],
    state: &mut State,
    deadline: f64,
    heuristic: bool,
    shape: i32,
    share: Share,
) -> bool {
    if crate::now() >= deadline {
        return false;
    }
    let tree = match prepare_tree(m, pi, prices, usage, heuristic, shape) {
        TreePrep::Done(proved) => return proved && crate::now() < deadline,
        TreePrep::Ready(tree) => tree,
    };
    let depth = tree.sellers.len().min(tree.limit);
    // Followers rebuild this exact tree from what the leader publishes.
    let shared = match share {
        Share::Solo => false,
        Share::Lead => tree.is_shared(),
        Share::Follow => true,
    };
    if shared && share == Share::Lead {
        let paths = tree.seeds(4 * (crate::host::helpers() + 1));
        let memory = tree.slopes(state.work.memory());
        crate::team::publish(pi, prices, usage, shape, deadline, &paths, &memory);
    }
    let tier_weights = vec![(i64::MIN, Vec::new()); 2 * tree.sellers.len()];
    let mut search = Search {
        market: m,
        sellers: &tree.sellers,
        size: tree.size,
        limit: tree.limit,
        prefix: vec![INF; (depth + 1) * tree.size],
        open: Vec::with_capacity(depth),
        deadline,
        heuristic: tree.heuristic,
        nodes: 0,
        leaves: 0,
        tier_weights,
        raw: &tree.raw,
        shared,
        chunk: None,
        frames: Frames {
            path: vec![0; tree.sellers.len()],
            forced: 0,
            rest: vec![0; tree.sellers.len()],
            slopes: Vec::new(),
        },
        part: None,
    };
    let before = state.work.nodes;
    let done = if shared {
        search.help(state, tree.base, tree.basket, tree.root_raw);
        // Followers report through `settle`; the leader waits for all of them.
        share == Share::Lead && crate::host::gather()
    } else {
        search.visit(state, 0, tree.base, tree.basket, 0, 0, tree.root_raw)
    };
    crate::host::trace!(
        "residual: {} sellers, gap {:.2}, {} nodes, {} leaves, {} allocation nodes, done {done}",
        search.sellers.len(),
        tree.gap as f64 / SCALE as f64,
        search.nodes,
        search.leaves,
        state.work.nodes - before
    );
    done && !tree.heuristic && crate::now() < deadline
}
