//! Replays a market packed by `bun scripts/bench-solver.ts --dump=FILE`.
//! cargo run --release --example bench -- FILE [seconds] [repeats] [start cents] [threads]
//! Set CART_TRACE=1 for phase timings.
use cart_solver::{host, run_parallel};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let bytes = std::fs::read(&args[1]).expect("packed market file");
    let words: Vec<i32> = bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|&b| i32::from_le_bytes(b))
        .collect();
    let seconds: f64 = args.get(2).map_or(60., |s| s.parse().unwrap());
    let repeats: usize = args.get(3).map_or(1, |s| s.parse().unwrap());
    let known: i32 = args.get(4).map_or(-1, |s| s.parse().unwrap());
    let threads: usize = args.get(5).map_or(1, |s| s.parse().unwrap());
    let mut times = Vec::with_capacity(repeats);
    for _ in 0..repeats {
        let start = host::now();
        let proven = run_parallel(&words, known, start + seconds * 1000., threads);
        let ms = host::now() - start;
        times.push(ms);
        let log = host::take();
        let best = log.plans.last().map(|p| p.1);
        let first = log
            .plans
            .iter()
            .map(|p| format!("{:.1}ms:{}", p.0 - start, p.1))
            .collect::<Vec<_>>()
            .join(" ");
        println!(
            "{ms:9.3} ms proven={proven} best={best:?} mip={} plans=[{first}]",
            log.mip
        );
    }
    times.sort_by(f64::total_cmp);
    println!(
        "median {:.3} ms, min {:.3} ms",
        times[times.len() / 2],
        times[0]
    );
}
