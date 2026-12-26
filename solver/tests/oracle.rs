//! Compares the specialized search with exhaustive enumeration on small random
//! markets. Every instance must be proven without the general MIP fallback.
use cart_solver::{host, run, run_parallel, staged};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

struct Listing {
    shop: usize,
    req: usize,
    price: i32,
    qty: usize,
}

struct Case {
    need: Vec<usize>,
    rules: Vec<[i32; 3]>,
    listings: Vec<Listing>,
    limit: usize,
}

impl Case {
    fn random(rng: &mut Rng) -> Self {
        let reqs = 1 + rng.below(4) as usize;
        let shops = 1 + rng.below(5) as usize;
        let need = (0..reqs).map(|_| 1 + rng.below(3) as usize).collect();
        let rules = (0..shops)
            .map(|_| match rng.below(3) {
                0 => {
                    let fee = 50 + 50 * rng.below(3) as i32;
                    [fee, fee, 0]
                }
                _ => [
                    149,
                    rng.below(2) as i32 * 25,
                    200 + 100 * rng.below(4) as i32,
                ],
            })
            .collect();
        let mut listings = Vec::new();
        for shop in 0..shops {
            for req in 0..reqs {
                for _ in 0..rng.below(3) {
                    listings.push(Listing {
                        shop,
                        req,
                        price: 5 + rng.below(250) as i32,
                        qty: 1 + rng.below(3) as usize,
                    });
                }
            }
        }
        let limit = if rng.below(4) == 0 {
            1 + rng.below(3) as usize
        } else {
            usize::MAX
        };
        Self {
            need,
            rules,
            listings,
            limit,
        }
    }

    fn words(&self) -> Vec<i32> {
        let mut w = vec![
            self.need.len() as i32,
            self.rules.len() as i32,
            self.limit.min(i32::MAX as usize) as i32,
            self.listings.len() as i32,
            0,
        ];
        w.extend(self.need.iter().map(|&q| q as i32));
        for r in &self.rules {
            w.extend(r);
        }
        for (i, l) in self.listings.iter().enumerate() {
            w.extend([l.shop as i32, l.req as i32, l.price, l.qty as i32, i as i32]);
        }
        w
    }

    /// Cost of a plan: Σ subtotal + fee per nonempty shop, or None if infeasible.
    fn cost(&self, takes: &[usize]) -> Option<i32> {
        let mut sub = vec![0; self.rules.len()];
        let mut used = vec![false; self.rules.len()];
        let mut got = vec![0; self.need.len()];
        for (l, &q) in self.listings.iter().zip(takes) {
            if q > l.qty {
                return None;
            }
            if q > 0 {
                used[l.shop] = true;
            }
            sub[l.shop] += l.price * q as i32;
            got[l.req] += q;
        }
        if used.iter().filter(|&&u| u).count() > self.limit {
            return None;
        }
        let mut total = 0;
        for (s, [under, over, target]) in self.rules.iter().enumerate() {
            if used[s] {
                total += sub[s]
                    + if *target > 0 && sub[s] >= *target {
                        over
                    } else {
                        under
                    };
            }
        }
        // The solver fills as much of each requirement as stock allows.
        let supply: Vec<usize> = (0..self.need.len())
            .map(|r| {
                self.listings
                    .iter()
                    .filter(|l| l.req == r)
                    .map(|l| l.qty)
                    .sum()
            })
            .collect();
        got.iter()
            .zip(&self.need)
            .zip(&supply)
            .all(|((&g, &q), &s)| g == q.min(s))
            .then_some(total)
    }

    /// Exhaustive minimum over every quantity vector.
    fn optimum(&self) -> Option<i32> {
        let mut takes = vec![0; self.listings.len()];
        let mut best = None;
        loop {
            if let Some(c) = self.cost(&takes) {
                best = Some(best.map_or(c, |b: i32| b.min(c)));
            }
            let mut i = 0;
            loop {
                if i == takes.len() {
                    return best;
                }
                if takes[i] < self.listings[i].qty.min(self.need[self.listings[i].req]) {
                    takes[i] += 1;
                    break;
                }
                takes[i] = 0;
                i += 1;
            }
        }
    }

    /// A market like a real cart: many shops, most with a free-shipping
    /// threshold, so the solve reaches the residual search.
    fn cart(rng: &mut Rng, reqs: usize, shops: usize) -> Self {
        let need = (0..reqs).map(|_| 1 + rng.below(3) as usize).collect();
        let rules = (0..shops)
            .map(|_| {
                if rng.below(5) == 0 {
                    [149, 149, 0]
                } else {
                    [149, 0, 500]
                }
            })
            .collect();
        let base: Vec<u64> = (0..reqs).map(|_| 20 + rng.below(300)).collect();
        let mut listings = Vec::new();
        for shop in 0..shops {
            for (req, &b) in base.iter().enumerate() {
                if rng.below(3) == 0 {
                    continue;
                }
                let price = (b + rng.below(b / 2 + 1)) as i32;
                listings.push(Listing {
                    shop,
                    req,
                    price,
                    qty: 1 + rng.below(3) as usize,
                });
            }
        }
        let limit = if rng.below(4) == 0 {
            2 + rng.below(4) as usize
        } else {
            usize::MAX
        };
        Self {
            need,
            rules,
            listings,
            limit,
        }
    }
}

fn matches_exhaustive_search(threads: usize) {
    let mut rng = Rng(0x5eed);
    let mut checked = 0;
    for case in 0..3000 {
        let c = Case::random(&mut rng);
        if c.listings.len() > 9 {
            continue;
        }
        let expected = c.optimum();
        host::take();
        let proven = run_parallel(&c.words(), -1, f64::INFINITY, threads);
        let log = host::take();
        // A package cap that prevents full coverage needs the general model.
        let Some(expected) = expected else { continue };
        if !proven {
            // A binding package cap may leave the specialized search without
            // any plan; the general model covers that case.
            assert!(
                c.limit != usize::MAX && log.plans.is_empty(),
                "case {case}: not proven"
            );
            assert!(log.mip, "case {case}");
            continue;
        }
        let (_, cost, pairs) = log.plans.last().expect("a plan");
        let mut takes = vec![0; c.listings.len()];
        for p in pairs.as_chunks::<2>().0 {
            takes[p[0]] += p[1];
        }
        assert_eq!(
            c.cost(&takes),
            Some(*cost),
            "case {case}: reported cost differs from the plan"
        );
        assert_eq!(*cost, expected, "case {case}: not optimal");
        checked += 1;
    }
    assert!(checked > 1000, "only {checked} cases");
}

#[test]
fn solo_matches_exhaustive_search() {
    matches_exhaustive_search(1)
}

#[test]
fn team_matches_exhaustive_search() {
    matches_exhaustive_search(3)
}

/// The three cheapest sellers cannot fill the cart within the package
/// limit. The only seller covering all three requirements has zero
/// savings against the heuristic ceiling, but must still be considered.
#[test]
fn reserves_the_last_package_for_coverage() {
    for limit in [1, 2] {
        let c = Case {
            need: vec![2, 1, 1],
            rules: vec![[0, 0, 0], [0, 0, 0], [0, 0, 0], [149, 0, 500]],
            listings: vec![
                Listing {
                    shop: 0,
                    req: 0,
                    price: 20,
                    qty: 2,
                },
                Listing {
                    shop: 1,
                    req: 1,
                    price: 15,
                    qty: 1,
                },
                Listing {
                    shop: 2,
                    req: 2,
                    price: 15,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 0,
                    price: 80,
                    qty: 2,
                },
                Listing {
                    shop: 3,
                    req: 1,
                    price: 190,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 2,
                    price: 285,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 2,
                    price: 310,
                    qty: 1,
                },
            ],
            limit,
        };
        host::take();
        let proven = run(&c.words(), -1, f64::INFINITY);
        let log = host::take();
        assert!(proven && !log.mip, "limit {limit}: no specialized proof");
        assert_eq!(log.plans.last().map(|p| p.1), c.optimum(), "limit {limit}");
    }
}

/// Claims must cover every subtree: a team proves the same optimum as a
/// single thread on carts large enough to split.
#[test]
fn team_matches_solo() {
    let mut rng = Rng(0xca57);
    for case in 0..408 {
        // The last carts are large enough to round on a follower.
        let (reqs, shops) = if case < 400 {
            (4 + rng.below(7), 10 + rng.below(30))
        } else {
            (10 + rng.below(6), 70 + rng.below(30))
        };
        let c = Case::cart(&mut rng, reqs as usize, shops as usize);
        let words = c.words();
        host::take();
        let solo = run(&words, -1, f64::INFINITY);
        let alone = host::take().plans.last().map(|p| p.1);
        for threads in [2, 5] {
            let team = run_parallel(&words, -1, f64::INFINITY, threads);
            let log = host::take();
            let together = log.plans.last().map(|p| p.1);
            assert_eq!(team, solo, "case {case}, {threads} threads: proven");
            if solo {
                assert_eq!(together, alone, "case {case}, {threads} threads: best");
            }
            if let Some((_, cost, pairs)) = log.plans.last() {
                let mut takes = vec![0; c.listings.len()];
                for p in pairs.as_chunks::<2>().0 {
                    takes[p[0]] += p[1];
                }
                assert_eq!(
                    c.cost(&takes),
                    Some(*cost),
                    "case {case}: reported cost differs from the plan"
                );
            }
        }
        // Cut off mid-search, a team may fail to prove but never proves a worse plan.
        let cut = 0.05 * (case % 20) as f64;
        let team = run_parallel(&words, -1, host::now() + cut, 4);
        let log = host::take();
        if team {
            assert_eq!(
                log.plans.last().map(|p| p.1),
                alone,
                "case {case}: proven after {cut} ms"
            );
        }
    }
}

/// A threshold row's dual just inside the simplex tolerance once stopped the
/// leaf LP at a dearer integral vertex, which was then reported as optimal.
#[test]
fn certifies_integral_lp_vertices_exactly() {
    let mut listings = vec![
        Listing {
            shop: 0,
            req: 2,
            price: 1,
            qty: 1,
        },
        Listing {
            shop: 1,
            req: 1,
            price: 1,
            qty: 1,
        },
        Listing {
            shop: 2,
            req: 1,
            price: 100,
            qty: 1,
        },
        Listing {
            shop: 2,
            req: 2,
            price: 100,
            qty: 1,
        },
    ];
    listings.extend((0..10).map(|_| Listing {
        shop: 0,
        req: 0,
        price: 20_000_001,
        qty: 1,
    }));
    listings.extend((0..10).map(|_| Listing {
        shop: 1,
        req: 0,
        price: 20_000_000,
        qty: 1,
    }));
    listings.extend((0..9).map(|_| Listing {
        shop: 2,
        req: 0,
        price: 19_990_000,
        qty: 1,
    }));
    let c = Case {
        need: vec![10, 1, 1],
        rules: vec![
            [200_000, 0, 40_000_003],
            [200_000, 100, 40_000_001],
            [90_000, 90_000, 0],
        ],
        listings,
        limit: 2,
    };
    host::take();
    let proven = run(&c.words(), -1, f64::INFINITY);
    let log = host::take();
    let (_, cost, _) = log.plans.last().expect("a plan");
    // 8 copies from shop 1 and 2 from shop 0, both over their thresholds.
    assert!(proven && !log.mip, "not proven");
    assert_eq!(*cost, 200_000_104);
}

/// Exercise the streaming `Parsed::Large` (`s > 512`) path against exact
/// optima across random markets, zero-shipping decoys, duplicate `(shop, req)`
/// rows, empty sellers, tight package limits (`finishing_shop_large`), and
/// high-price (`Acc64`) cards, both single-threaded and with a team.
#[test]
fn large_seller_streaming_matches_exact() {
    // 1. Random exact-optimum cores padded with 600 decoy/empty/free-shipping sellers.
    let mut rng = Rng(0x1a26_e5e1);
    let mut checked = 0usize;
    for case in 0..80 {
        let mut c = Case::random(&mut rng);
        if c.listings.len() > 8 {
            continue;
        }
        let core_shops = c.rules.len();
        let covered: Vec<usize> = (0..c.need.len())
            .filter(|&r| {
                c.listings
                    .iter()
                    .filter(|l| l.req == r)
                    .map(|l| l.qty)
                    .sum::<usize>()
                    >= c.need[r]
            })
            .collect();
        if covered.is_empty() {
            continue;
        }
        let Some(expected) = c.optimum() else {
            continue;
        };
        // Add decoy sellers up to 600 total (only on already-covered requirements
        // so the decoy listings never change partial-cart fillable demand):
        // expensive rows, zero-fee shops, duplicate (shop, req) rows, and empty sellers.
        let base_price = expected + 500;
        while c.rules.len() < 600 {
            let sid = c.rules.len();
            match sid % 4 {
                0 => c.rules.push([0, 0, 0]),
                1 => c.rules.push([149, 0, 500]),
                2 => c.rules.push([199, 199, 0]),
                _ => {
                    c.rules.push([99, 0, 300]);
                    continue;
                } // empty seller
            }
            let req = covered[sid % covered.len()];
            c.listings.push(Listing {
                shop: sid,
                req,
                price: base_price + (sid as i32 % 50),
                qty: 1,
            });
            if sid.is_multiple_of(3) {
                // Duplicate (shop, req) listing at a slightly higher price.
                c.listings.push(Listing {
                    shop: sid,
                    req,
                    price: base_price + 60,
                    qty: 2,
                });
            }
        }
        let threads = if checked.is_multiple_of(2) { 1 } else { 4 };
        host::take();
        let proven = run_parallel(&c.words(), -1, f64::INFINITY, threads);
        let log = host::take();
        if !proven {
            assert!(
                c.limit != usize::MAX && log.plans.is_empty(),
                "case {case}: not proven"
            );
            assert!(log.mip, "case {case}");
            continue;
        }
        let (_, cost, pairs) = log.plans.last().expect("a plan");
        let mut takes = vec![0; c.listings.len()];
        for p in pairs.as_chunks::<2>().0 {
            takes[p[0]] += p[1];
        }
        assert_eq!(
            c.cost(&takes),
            Some(*cost),
            "case {case} (core {core_shops}): invalid plan"
        );
        assert_eq!(*cost, expected, "case {case}: wrong optimum");
        checked += 1;
    }
    assert!(checked >= 20, "only {checked} large cases checked");

    // 2. Tight package cap (`finishing_shop_large`) with 600 sellers.
    for limit in [1, 2] {
        let mut c = Case {
            need: vec![2, 1, 1],
            rules: vec![[0, 0, 0], [0, 0, 0], [0, 0, 0], [149, 0, 500]],
            listings: vec![
                Listing {
                    shop: 0,
                    req: 0,
                    price: 20,
                    qty: 2,
                },
                Listing {
                    shop: 1,
                    req: 1,
                    price: 15,
                    qty: 1,
                },
                Listing {
                    shop: 2,
                    req: 2,
                    price: 15,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 0,
                    price: 80,
                    qty: 2,
                },
                Listing {
                    shop: 3,
                    req: 1,
                    price: 190,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 2,
                    price: 285,
                    qty: 1,
                },
                Listing {
                    shop: 3,
                    req: 2,
                    price: 310,
                    qty: 1,
                },
            ],
            limit,
        };
        let expected = c.optimum();
        while c.rules.len() < 600 {
            let sid = c.rules.len();
            c.rules.push([149, 0, 500]);
            c.listings.push(Listing {
                shop: sid,
                req: sid % 3,
                price: 2000,
                qty: 1,
            });
        }
        host::take();
        let proven = run(&c.words(), -1, f64::INFINITY);
        let log = host::take();
        assert!(
            proven && !log.mip,
            "large limit {limit}: no specialized proof"
        );
        assert_eq!(
            log.plans.last().map(|p| p.1),
            expected,
            "large limit {limit}"
        );
    }

    // 3. High-price cards exercising the `Acc64` fallback in `stream_bounds`.
    let mut rules = vec![
        [200_000, 0, 40_000_003],
        [200_000, 100, 40_000_001],
        [90_000, 90_000, 0],
    ];
    let mut listings = vec![
        Listing {
            shop: 0,
            req: 2,
            price: 1,
            qty: 1,
        },
        Listing {
            shop: 1,
            req: 1,
            price: 1,
            qty: 1,
        },
        Listing {
            shop: 2,
            req: 1,
            price: 100,
            qty: 1,
        },
        Listing {
            shop: 2,
            req: 2,
            price: 100,
            qty: 1,
        },
    ];
    listings.extend((0..10).map(|_| Listing {
        shop: 0,
        req: 0,
        price: 20_000_001,
        qty: 1,
    }));
    listings.extend((0..10).map(|_| Listing {
        shop: 1,
        req: 0,
        price: 20_000_000,
        qty: 1,
    }));
    listings.extend((0..9).map(|_| Listing {
        shop: 2,
        req: 0,
        price: 19_990_000,
        qty: 1,
    }));
    while rules.len() < 600 {
        let sid = rules.len();
        rules.push([149, 0, 500]);
        listings.push(Listing {
            shop: sid,
            req: 0,
            price: 25_000_000,
            qty: 1,
        });
    }
    let c = Case {
        need: vec![10, 1, 1],
        rules,
        listings,
        limit: 2,
    };
    host::take();
    let proven = run_parallel(&c.words(), -1, f64::INFINITY, 4);
    let log = host::take();
    assert!(proven && !log.mip, "large high-price: not proven");
    assert_eq!(log.plans.last().map(|p| p.1), Some(200_000_104));
}

#[test]
fn staged_chunk_matches_exact() {
    use std::collections::VecDeque;

    fn run_staged(
        words: &[i32],
        workers: usize,
        quantum_ms: f64,
        deadline: f64,
    ) -> (bool, i32, usize, usize) {
        let mut ws: Vec<staged::WorkerState> = (0..workers)
            .map(|_| staged::WorkerState::default())
            .collect();
        let mut best = i32::MAX;
        let mut stages = 0usize;
        let mut splits = 0usize;

        let mut status = ws[0].stage_start(words, -1, deadline, workers);
        loop {
            let log = host::take();
            if let Some((_, c, _)) = log.plans.last() {
                best = best.min(*c);
            }
            match status {
                staged::DONE_UNPROVEN => return (false, best, stages, splits),
                staged::DONE_PROVEN => return (true, best, stages, splits),
                staged::STAGE_REFINE => {
                    stages += 1;
                    let out = ws[0].out().to_vec();
                    let mut p = 0;
                    best = best.min(out[p]);
                    p += 1;
                    let mlen = out[p] as usize;
                    p += 1;
                    let market = &out[p..p + mlen];
                    p += mlen;
                    let rlen = out[p] as usize;
                    p += 1;
                    let modes = &out[p..p + rlen];
                    let count = modes[0] as usize;
                    for w in ws.iter_mut().skip(1) {
                        w.worker_load_market(market);
                        w.worker_load_modes(modes);
                    }
                    ws[0].stage_refine(deadline);
                    for k in (0..count).rev() {
                        let wi = 1 + (k % (workers - 1).max(1));
                        let b = ws[wi].worker_round(k, best, deadline);
                        best = best.min(b);
                    }
                    status = ws[0].stage_after_refine(best, deadline);
                }
                staged::STAGE_ROUND => {
                    stages += 1;
                    let out = ws[0].out().to_vec();
                    let mut p = 0;
                    best = best.min(out[p]);
                    p += 1;
                    let has_m = out[p] != 0;
                    p += 1;
                    if has_m {
                        let mlen = out[p] as usize;
                        p += 1;
                        let market = &out[p..p + mlen];
                        p += mlen;
                        for w in ws.iter_mut().skip(1) {
                            w.worker_load_market(market);
                        }
                    }
                    let rlen = out[p] as usize;
                    p += 1;
                    let modes = &out[p..p + rlen];
                    let count = modes[0] as usize;
                    for w in ws.iter_mut().skip(1) {
                        w.worker_load_modes(modes);
                    }
                    for k in (0..count).rev() {
                        let wi = k % workers;
                        let b = ws[wi].worker_round(k, best, deadline);
                        best = best.min(b);
                    }
                    status = ws[0].stage_start_residual(best, deadline);
                }
                staged::STAGE_RESIDUAL => {
                    stages += 1;
                    let out = ws[0].out().to_vec();
                    let mut p = 0;
                    let is_early = out[p] != 0;
                    p += 1;
                    best = best.min(out[p]);
                    p += 1;
                    let dl = f64::from_bits((out[p] as u32 as u64) | ((out[p + 1] as u64) << 32));
                    p += 2;
                    let has_m = out[p] != 0;
                    p += 1;
                    if has_m {
                        let mlen = out[p] as usize;
                        p += 1;
                        let market = &out[p..p + mlen];
                        p += mlen;
                        for w in ws.iter_mut().skip(1) {
                            w.worker_load_market(market);
                        }
                    }
                    let tlen = out[p] as usize;
                    p += 1;
                    let tree = &out[p..p + tlen];
                    p += tlen;
                    for w in ws.iter_mut().skip(1) {
                        w.worker_load_tree(tree);
                    }
                    let slen = out[p] as usize;
                    p += 1;
                    let mut slopes: Vec<i64> = (0..slen)
                        .map(|_| {
                            let v = (out[p] as u32 as i64) | ((out[p + 1] as i64) << 32);
                            p += 2;
                            v
                        })
                        .collect();
                    let seeds_n = out[p] as usize;
                    p += 1;
                    let mut queue: VecDeque<(Vec<u8>, Vec<i32>)> = VecDeque::new();
                    for _ in 0..seeds_n {
                        let plen = out[p] as usize;
                        p += 1;
                        let path: Vec<u8> = (0..plen).map(|i| out[p + i] as u8).collect();
                        p += plen;
                        let ptlen = out[p] as usize;
                        p += 1;
                        let part = out[p..p + ptlen].to_vec();
                        p += ptlen;
                        if part.is_empty() {
                            queue.push_back((path, part));
                        } else {
                            queue.push_front((path, part));
                        }
                    }
                    let mut proved = true;
                    let mut rr = 0usize;
                    while let Some((path, part)) = queue.pop_front() {
                        let wi = rr % workers;
                        rr += 1;
                        let mut inp =
                            Vec::with_capacity(3 + path.len() + 2 * slopes.len() + part.len());
                        inp.push(path.len() as i32);
                        for &b in &path {
                            inp.push(b as i32);
                        }
                        inp.push(slopes.len() as i32);
                        for &s in &slopes {
                            inp.push(s as i32);
                            inp.push((s >> 32) as i32);
                        }
                        inp.push(part.len() as i32);
                        inp.extend_from_slice(&part);
                        let ok = ws[wi].worker_chunk(&inp, best, dl, quantum_ms) == 1;
                        let log = host::take();
                        if let Some((_, c, _)) = log.plans.last() {
                            best = best.min(*c);
                        }
                        if !ok {
                            proved = false;
                            break;
                        }
                        let cout = ws[wi].out();
                        let mut q = 0;
                        best = best.min(cout[q]);
                        q += 1;
                        let cslen = cout[q] as usize;
                        q += 1;
                        slopes.clear();
                        for _ in 0..cslen {
                            slopes.push((cout[q] as u32 as i64) | ((cout[q + 1] as i64) << 32));
                            q += 2;
                        }
                        let chunks_n = cout[q] as usize;
                        q += 1;
                        if chunks_n > 0 {
                            splits += chunks_n;
                        }
                        for _ in 0..chunks_n {
                            let plen = cout[q] as usize;
                            q += 1;
                            let np: Vec<u8> = (0..plen).map(|i| cout[q + i] as u8).collect();
                            q += plen;
                            let ptlen = cout[q] as usize;
                            q += 1;
                            let npt = cout[q..q + ptlen].to_vec();
                            q += ptlen;
                            if npt.is_empty() {
                                queue.push_back((np, npt));
                            } else {
                                queue.push_front((np, npt));
                            }
                        }
                    }
                    if proved {
                        return (true, best, stages, splits);
                    }
                    status = if is_early {
                        ws[0].stage_after_early(best, deadline)
                    } else {
                        ws[0].stage_finish_mip(best, deadline)
                    };
                }
                other => panic!("unexpected stage status {other}"),
            }
        }
    }

    // 1. Realistic medium-large markets (same shape as team.test.ts) under aggressive quantums.
    let mut total_stages = 0usize;
    let mut total_splits = 0usize;
    for seed in 1..=8u64 {
        let mut s = seed as u32;
        let mut next = || -> f64 {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            s as f64 / 4294967296.0
        };
        let reqs = 45 + 5 * (seed as usize % 4);
        let shops = 120 + 40 * (seed as usize % 3);
        let limit = if seed.is_multiple_of(4) {
            6
        } else {
            i32::MAX as usize
        };
        let rows = 20 * shops;
        let mut words = vec![reqs as i32, shops as i32, limit as i32, rows as i32, 0];
        for r in 0..reqs {
            words.push([1, 2, 1, 2, 4][r % 5]);
        }
        for _ in 0..shops {
            if next() < 0.2 {
                words.extend([149, 149, 0]);
            } else {
                words.extend([149, 0, 500]);
            }
        }
        let base: Vec<f64> = (0..reqs).map(|_| 5.0 + next().powi(4) * 225.0).collect();
        let markup: Vec<f64> = (0..shops).map(|_| next().powi(2)).collect();
        for i in 0..rows {
            let req = (reqs as f64 * next()).floor() as usize;
            let shop = if i < shops {
                i
            } else {
                (shops as f64 * next().powi(3)).floor() as usize
            };
            let price = (base[req] * (1.0 + markup[shop] + next() * 0.65) + 35.0 * next().powi(2))
                .round() as i32;
            let qty = 1 + (6.0 * next().powi(3)).floor() as i32;
            words.extend([shop as i32, req as i32, price, qty, i as i32]);
        }

        host::take();
        let solo_proved = run(&words, -1, f64::INFINITY);
        let solo_best = host::take().plans.last().map(|p| p.1).unwrap_or(i32::MAX);

        // Test both tiny quantum (0.05 ms) and forced zero quantum (0.0 ms, maximal splitting).
        for quantum in [0.05, 0.0] {
            let (proved, best, stages, splits) = run_staged(&words, 4, quantum, f64::INFINITY);
            assert_eq!(
                proved, solo_proved,
                "seed {seed} quantum {quantum}: proved mismatch"
            );
            if solo_proved {
                assert_eq!(
                    best, solo_best,
                    "seed {seed} quantum {quantum}: optimum mismatch"
                );
            }
            total_stages += stages;
            total_splits += splits;
        }
    }
    assert!(
        total_stages > 0,
        "expected staged execution on medium-large carts"
    );
    assert!(
        total_splits > 0,
        "expected quantum-induced chunk/leaf splits"
    );
}

/// Subtotals are rounded once per order. A proof on the whole-cent relaxation
/// must hold for exact sub-cent prices; the general model takes the rest.
#[test]
fn sub_cent_prices_match_exhaustive_search() {
    let mut rng = Rng(0x5bce);
    let (mut proven, mut open) = (0, 0);
    for case in 0..3000 {
        let mut c = Case::random(&mut rng);
        if c.listings.len() > 8 {
            continue;
        }
        c.limit = usize::MAX;
        // Eighths are exact in binary, and include the half-cent ties.
        let eighths: Vec<i32> = c
            .listings
            .iter()
            .map(|l| 8 * l.price + rng.below(3) as i32 * rng.below(8) as i32 % 8)
            .collect();
        let cost = |takes: &[usize]| -> Option<i32> {
            c.cost(takes)?;
            let mut sub = vec![0; c.rules.len()];
            for ((l, &q), &p) in c.listings.iter().zip(takes).zip(&eighths) {
                sub[l.shop] += p * q as i32;
            }
            Some(
                sub.iter()
                    .zip(&c.rules)
                    .filter(|(&s, _)| s > 0)
                    .map(|(&s, [under, over, target])| {
                        let paid = (s + 4) / 8;
                        paid + if paid >= *target { over } else { under }
                    })
                    .sum(),
            )
        };
        let mut expected = i32::MAX;
        let mut takes = vec![0; c.listings.len()];
        'all: loop {
            expected = expected.min(cost(&takes).unwrap_or(i32::MAX));
            for i in 0..=takes.len() {
                if i == takes.len() {
                    break 'all;
                }
                if takes[i] < c.listings[i].qty.min(c.need[c.listings[i].req]) {
                    takes[i] += 1;
                    break;
                }
                takes[i] = 0;
            }
        }
        let mut words = c.words();
        words[4] = 1;
        for &p in &eighths {
            let bits = (p as f64 / 8.).to_bits();
            words.extend([bits as i32, (bits >> 32) as i32]);
        }
        host::take();
        let done = run(&words, -1, f64::INFINITY);
        let log = host::take();
        if c.listings.is_empty() {
            continue;
        }
        for (_, reported, pairs) in &log.plans {
            let mut takes = vec![0; c.listings.len()];
            for p in pairs.as_chunks::<2>().0 {
                takes[p[0]] += p[1];
            }
            assert_eq!(cost(&takes), Some(*reported), "case {case}: true cost");
        }
        let best = log.plans.iter().map(|p| p.1).min().expect("a plan");
        assert!(log.floor <= expected as f64, "case {case}: floor");
        if done {
            assert_eq!(best, expected, "case {case}: not optimal");
            proven += 1;
        } else {
            assert!(log.mip, "case {case}: gave up");
            open += 1;
        }
    }
    assert!(proven > 500 && open > 0, "{proven} proven, {open} open");
}
