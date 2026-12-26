//! All public solver prices are in cents. Rows point back to the original
//! listing by index, so the hot path never needs product or seller strings.
#[derive(Clone, Copy, Debug)]
pub struct Row {
    pub id: usize,
    pub price: i32,
    pub qty: usize,
}

#[derive(Debug)]
pub struct Group {
    pub req: usize,
    pub rows: Vec<Row>,
}

#[derive(Debug)]
pub struct Shop {
    pub under: i32,
    pub over: i32,
    /// Zero for a flat-rate shop, in which case under == over.
    pub target: i32,
    pub groups: Vec<Group>,
}

impl Shop {
    pub fn fee(&self, subtotal: i32) -> i32 {
        if subtotal >= self.target {
            self.over
        } else {
            self.under
        }
    }
}

#[derive(Debug)]
pub struct Market {
    pub shops: Vec<Shop>,
    pub need: Vec<usize>,
    pub limit: usize,
}

impl Market {
    /// Whether the package limit can rule a plan out.
    pub fn limited(&self) -> bool {
        self.limit < self.shops.len().min(self.need.iter().sum())
    }
}

/// A shop header for a compact parsed market: `end` marks its slice end in `seller_rows`.
#[derive(Clone, Copy, Debug)]
pub struct Seller {
    pub under: i32,
    pub over: i32,
    pub target: i32,
    pub end: u32,
}

impl Seller {
    pub fn fee(&self, subtotal: i32) -> i32 {
        if subtotal >= self.target {
            self.over
        } else {
            self.under
        }
    }
}

/// A shop's cheapest need-capped copy run for `prepare`.
/// Prepared (non-general) markets need at most 4096 copies in all and at most
/// 64 of any requirement, so k fits in 16 bits and qty and pos in 8.
#[derive(Clone, Copy, Default)]
pub struct Unit {
    pub price: i32,
    pub k: u16,
    pub qty: u8,
    pub pos: u8,
}

/// Every shop's cheapest need-capped copies, contiguous by shop and grouped by
/// requirement.
pub struct Stock {
    pub units: Vec<Unit>,
    pub ends: Vec<usize>,
}

impl Stock {
    pub fn of(&self, s: usize) -> &[Unit] {
        &self.units[self.ends[s]..self.ends[s + 1]]
    }
}

#[derive(Clone, Copy)]
pub struct Offer {
    pub shop: usize,
    pub row: Row,
}

/// A bounded cheapest prefix, retaining runs rather than expanding stock.
#[derive(Default)]
pub struct Basket {
    pub offers: Vec<Offer>,
    pub filled: usize,
}

impl Basket {
    pub fn add_row(&mut self, shop: usize, row: Row, q: usize) {
        if self.filled == q && self.marginal() <= row.price {
            return;
        }
        let i = self.offers.partition_point(|x| x.row.price <= row.price);
        self.offers.insert(i, Offer { shop, row });
        self.filled += row.qty;
        while self.filled > q {
            let last = self.offers.last_mut().unwrap();
            let excess = self.filled - q;
            if excess < last.row.qty {
                last.row.qty -= excess;
                self.filled = q;
            } else {
                self.filled -= last.row.qty;
                self.offers.pop();
            }
        }
    }

    pub fn add(&mut self, shop: usize, rows: &[Row], q: usize) {
        for &row in rows {
            if self.filled == q && self.marginal() <= row.price {
                break;
            }
            self.add_row(shop, row, q);
        }
    }

    pub fn marginal(&self) -> i32 {
        self.offers.last().unwrap().row.price
    }

    /// What each of the `demand` copy slots would save if replaced, most
    /// valuable first. The allowance for unopened slots steers the heuristic
    /// only.
    pub fn displaced(&self, demand: usize, ceiling: i32, out: &mut Vec<i32>) {
        out.resize(out.len() + demand - self.filled, ceiling);
        for x in self.offers.iter().rev() {
            out.extend(std::iter::repeat_n(x.row.price.min(ceiling), x.row.qty));
        }
    }
}

/// A feasible purchase. Each take is (original listing index, quantity).
#[derive(Debug, Default, Clone)]
pub struct Plan {
    pub takes: Vec<(usize, usize)>,
    pub cost: i32,
    pub missing: usize,
}

/// Prices are signed fixed-point cents. Multipliers always lie in [0, SCALE].
pub const SCALE: i64 = 65536;
pub const INF: i64 = i64::MAX / 8;

#[derive(Clone, Copy, Debug)]
pub struct Price {
    /// Lower bounds on reduced cost for a nonempty order in each tier.
    /// No package multiplier included. Unreachable free tiers have cost INF.
    pub paid: i64,
    pub free: i64,
    pub slope: i64,
}

#[derive(Clone, Copy, Debug)]
pub struct Mode {
    pub shop: usize,
    pub fee: i32,
    pub target: i32,
    pub slope: i64,
}
