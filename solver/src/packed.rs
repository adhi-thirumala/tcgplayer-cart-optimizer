//! Numeric input, in 32-bit words. JS keeps the listing records; plans come
//! back as (listing index, quantity) pairs.
use crate::model::*;

pub enum Parsed<'a> {
    Empty,
    /// Needs the general integer model: fractional cents or sizes beyond
    /// the fixed-point arithmetic of the specialized search.
    General(Market, Vec<f64>),
    /// Compact representation for `prepare`: prebuilt market floors and
    /// need-capped stock, with row indices grouped by `(seller, req)` so
    /// pruned shops are never materialized or sorted by listing id.
    Compact(Compact<'a>),
    /// Lazy representation for large-seller markets (`s > 512`): keeps only
    /// raw slices and market floors from Pass 1 so `prepare` screens sellers
    /// in streaming passes without scattering/sorting all sellers up front.
    Large(Large<'a>),
}

pub struct Large<'a> {
    pub rows: &'a [i32],
    pub demand: &'a [i32],
    pub rules: &'a [i32],
    pub remap: Vec<u32>,
    pub has_row: Vec<u8>,
    pub market: Vec<Basket>,
    pub need: Vec<usize>,
    pub limit: usize,
    pub sellers: usize,
}

impl Large<'_> {
    #[inline]
    pub fn seller(&self, id: usize) -> Seller {
        let [under, over, target] = self.rules[3 * id..3 * id + 3] else {
            unreachable!()
        };
        Seller {
            under,
            over,
            target,
            end: 0,
        }
    }
}

pub struct Compact<'a> {
    rows: &'a [i32],
    demand: &'a [i32],
    remap: Vec<u32>,
    pub sellers: Vec<Seller>,
    seller_rows: Vec<u32>,
    pub stock: Stock,
    pub market: Vec<Basket>,
    pub need: Vec<usize>,
    pub limit: usize,
}

impl Compact<'_> {
    /// Materialize seller `s` as a `Shop`, keeping each group's sorted rows up
    /// to `keep` and dropping emptied groups.
    pub fn shop(
        &self,
        s: usize,
        buf: &mut Vec<Row>,
        mut keep: impl FnMut(usize, &[Row]) -> usize,
    ) -> Shop {
        let x = &self.sellers[s];
        let start = if s == 0 {
            0
        } else {
            self.sellers[s - 1].end as usize
        };
        let indices = &self.seller_rows[start..x.end as usize];
        let mut groups = Vec::new();
        let mut i = 0;
        while i < indices.len() {
            let f0 = &self.rows[5 * indices[i] as usize..][..5];
            let raw_req = f0[1] as usize;
            let req = self.remap[raw_req] as usize;
            let cap = self.demand[raw_req] as usize;
            buf.clear();
            while i < indices.len() {
                let f = &self.rows[5 * indices[i] as usize..][..5];
                if f[1] as usize != raw_req {
                    break;
                }
                buf.push(Row {
                    id: f[4] as usize,
                    price: f[2],
                    qty: (f[3] as usize).min(cap),
                });
                i += 1;
            }
            if buf.len() == 2 {
                if (buf[0].price, buf[0].id as u32) > (buf[1].price, buf[1].id as u32) {
                    buf.swap(0, 1);
                }
            } else if buf.len() > 2 {
                buf.sort_unstable_by_key(|r| (r.price, r.id as u32));
            }
            let n = keep(req, buf);
            if n > 0 {
                groups.push(Group {
                    req,
                    rows: buf[..n].to_vec(),
                });
            }
        }
        Shop {
            under: x.under,
            over: x.over,
            target: x.target,
            groups,
        }
    }
}

#[inline]
fn emit_seller_stock(
    local_u: &mut [Unit],
    need: &[usize],
    stock_units: &mut Vec<Unit>,
    stock_ends: &mut Vec<usize>,
) {
    let mut i = 0;
    let end = local_u.len();
    while i < end {
        let k = local_u[i].k;
        let mut next = i + 1;
        while next < end && local_u[next].k == k {
            next += 1;
        }
        let len = next - i;
        if len == 1 {
            stock_units.push(local_u[i]);
        } else if len == 2 {
            let q = need[k as usize];
            let (mut a, mut b) = (local_u[i], local_u[i + 1]);
            if a.price > b.price {
                (a, b) = (b, a);
            }
            let qa = (a.qty as usize).min(q);
            a.qty = qa as u8;
            a.pos = 0;
            stock_units.push(a);
            if qa < q {
                b.qty = (b.qty as usize).min(q - qa) as u8;
                b.pos = qa as u8;
                stock_units.push(b);
            }
        } else {
            let q = need[k as usize];
            let run = &mut local_u[i..next];
            run.sort_unstable_by_key(|u| u.price);
            let mut pos = 0;
            for u in run.iter_mut() {
                let take = (u.qty as usize).min(q - pos);
                u.qty = take as u8;
                u.pos = pos as u8;
                stock_units.push(*u);
                pos += take;
                if pos == q {
                    break;
                }
            }
        }
        i = next;
    }
    stock_ends.push(stock_units.len());
}

#[allow(clippy::too_many_arguments)]
fn build_general(
    row_chunks: &[[i32; 5]],
    demand: &[i32],
    rules: &[i32],
    remap: &[u32],
    mut offsets: Vec<u32>,
    need: Vec<usize>,
    limit: usize,
    nonempty: usize,
) -> Market {
    let r = demand.len();
    let s = rules.len() / 3;
    let count = row_chunks.len();
    let mut by_req = vec![0u32; r];
    for f in row_chunks {
        by_req[f[1] as usize] += 1;
    }
    let mut sum = 0u32;
    for at in &mut by_req {
        (*at, sum) = (sum, sum + *at);
    }
    let mut order = vec![0u32; count];
    for (j, f) in row_chunks.iter().enumerate() {
        let slot = &mut by_req[f[1] as usize];
        order[*slot as usize] = j as u32;
        *slot += 1;
    }
    let mut reqs = vec![0u32; count];
    let mut row_buf = vec![
        Row {
            id: 0,
            price: 0,
            qty: 0
        };
        count
    ];
    for j in order {
        let f = &row_chunks[j as usize];
        let slot = &mut offsets[f[0] as usize + 1];
        let idx = *slot as usize;
        *slot += 1;
        reqs[idx] = f[1] as u32;
        row_buf[idx] = Row {
            id: f[4] as usize,
            price: f[2],
            qty: (f[3] as usize).min(demand[f[1] as usize] as usize),
        };
    }
    let mut shops = Vec::with_capacity(nonempty);
    for id in 0..s {
        let mut st = offsets[id] as usize;
        let end = offsets[id + 1] as usize;
        if st == end {
            continue;
        }
        let [under, over, target] = rules[3 * id..3 * id + 3] else {
            unreachable!()
        };
        let mut groups = Vec::new();
        for group in reqs[st..end].chunk_by(|a, b| a == b) {
            let next = st + group.len();
            if group.len() > 1 {
                row_buf[st..next].sort_unstable_by_key(|x| (x.price, x.id as u32));
            }
            groups.push(Group {
                req: remap[group[0] as usize] as usize,
                rows: row_buf[st..next].to_vec(),
            });
            st = next;
        }
        shops.push(Shop {
            under,
            over,
            target,
            groups,
        });
    }
    Market { shops, need, limit }
}

// Header: requirements, sellers, package limit, row count, fractional flag.
// Then demands, (under, over, target) per seller and (seller, req, price,
// quantity, listing index) per eligible listing. A fractional market, where
// some order's subtotal is not a sum of whole-cent prices, appends each row's
// exact price in cents as a little-endian f64 in two words (see `rounded`).
pub fn parse(words: &[i32]) -> Parsed<'_> {
    let r = words[0] as usize;
    let s = words[1] as usize;
    let count = words[3] as usize;
    let fractional = words[4] != 0;
    let demand = &words[5..5 + r];
    let rules = &words[5 + r..5 + r + 3 * s];
    let start = 5 + r + 3 * s;
    let rows = &words[start..start + 5 * count];
    let row_chunks = rows.as_chunks::<5>().0;
    let large = s > 512;
    let mut supply = vec![0usize; r];
    let mut raw_market: Vec<Basket> = (0..r).map(|_| Basket::default()).collect();
    let mut marginal = vec![i32::MAX; r];
    let mut max_cost = 0;
    let mut general = fractional;

    let mut offsets = if large { Vec::new() } else { vec![0u32; s + 1] };
    let mut by_req = if large { Vec::new() } else { vec![0u32; r] };
    let mut has_row = if large { vec![0u8; s] } else { Vec::new() };

    if large {
        for f in row_chunks {
            let rq = f[1] as usize;
            let cap = demand[rq] as usize;
            let q = (f[3] as usize).min(cap);
            has_row[f[0] as usize] = 1;
            supply[rq] += q;
            let price = f[2];
            general |= price <= 0;
            max_cost = max_cost.max(price);
            if q > 0 && price < marginal[rq] {
                let b = &mut raw_market[rq];
                b.add_row(
                    f[0] as usize,
                    Row {
                        id: f[4] as usize,
                        price,
                        qty: q,
                    },
                    cap,
                );
                if b.filled == cap {
                    marginal[rq] = b.marginal();
                }
            }
        }
    } else {
        for f in row_chunks {
            let rq = f[1] as usize;
            let cap = demand[rq] as usize;
            let q = (f[3] as usize).min(cap);
            offsets[f[0] as usize + 1] += 1;
            by_req[rq] += 1;
            supply[rq] += q;
            let price = f[2];
            general |= price <= 0;
            max_cost = max_cost.max(price);
            if q > 0 && price < marginal[rq] {
                let b = &mut raw_market[rq];
                b.add_row(
                    f[0] as usize,
                    Row {
                        id: f[4] as usize,
                        price,
                        qty: q,
                    },
                    cap,
                );
                if b.filled == cap {
                    marginal[rq] = b.marginal();
                }
            }
        }
    }

    let mut nonempty = 0usize;
    let mut max_fee = 0;
    if large {
        for id in 0..s {
            if has_row[id] != 0 {
                nonempty += 1;
                max_fee = max_fee.max(rules[3 * id]);
            }
        }
    } else {
        let mut sum = 0u32;
        for id in 0..s {
            let c = offsets[id + 1];
            if c > 0 {
                nonempty += 1;
                max_fee = max_fee.max(rules[3 * id]);
            }
            offsets[id + 1] = sum;
            sum += c;
        }
    }

    let mut need = Vec::with_capacity(r);
    let mut market = Vec::with_capacity(r);
    let mut remap = Vec::with_capacity(r);
    for ((&cap, &sup), basket) in demand.iter().zip(&supply).zip(raw_market) {
        let q = (cap as usize).min(sup);
        if q > 0 {
            need.push(q);
            market.push(basket);
        }
        remap.push((need.len() - usize::from(q > 0)) as u32);
    }

    let units: usize = need.iter().sum();
    let limit = (words[2] as usize).min(units).min(nonempty);
    if limit == 0 {
        return Parsed::Empty;
    }

    // Avoid expanding unusually large quantities or overflowing fixed-point
    // arithmetic. The general integer model works on quantities directly.
    general |= units > 4096
        || need.iter().any(|&q| q > 64)
        || (max_cost as i64 * units as i64 + max_fee as i64 * limit as i64) > i32::MAX as i64 / 2;
    if general {
        let mut raw = Vec::new();
        if fractional {
            let size = row_chunks
                .iter()
                .map(|f| f[4] as usize + 1)
                .max()
                .unwrap_or(0);
            raw.resize(size, 0.);
            let exact = &words[start + 5 * count..start + 7 * count];
            for (fields, bits) in row_chunks.iter().zip(exact.as_chunks::<2>().0) {
                raw[fields[4] as usize] =
                    f64::from_bits(bits[0] as u32 as u64 | (bits[1] as u32 as u64) << 32);
            }
        }
        if large {
            offsets = vec![0u32; s + 1];
            for f in row_chunks {
                offsets[f[0] as usize + 1] += 1;
            }
            let mut sum = 0u32;
            for id in 0..s {
                let c = offsets[id + 1];
                offsets[id + 1] = sum;
                sum += c;
            }
        }
        let market = build_general(
            row_chunks, demand, rules, &remap, offsets, need, limit, nonempty,
        );
        return Parsed::General(market, raw);
    }

    if large {
        return Parsed::Large(Large {
            rows,
            demand,
            rules,
            remap,
            has_row,
            market,
            need,
            limit,
            sellers: s,
        });
    }

    // Remap raw seller IDs in `market` offers if any input seller had zero rows.
    if nonempty < s {
        let mut seller_remap = vec![0usize; s];
        let mut dense = 0usize;
        for id in 0..s {
            let start_id = offsets[id + 1];
            let end_id = if id + 1 < s {
                offsets[id + 2]
            } else {
                count as u32
            };
            if start_id < end_id {
                seller_remap[id] = dense;
                dense += 1;
            }
        }
        for b in &mut market {
            for offer in &mut b.offers {
                offer.shop = seller_remap[offer.shop];
            }
        }
    }

    let mut sellers = Vec::with_capacity(nonempty);
    let mut seller_rows = vec![0u32; count];
    let mut stock_units = Vec::with_capacity(count);
    let mut stock_ends = Vec::with_capacity(nonempty + 1);
    stock_ends.push(0);

    let mut sum = 0u32;
    for at in &mut by_req {
        (*at, sum) = (sum, sum + *at);
    }
    let mut order = vec![0u32; count];
    for (j, f) in row_chunks.iter().enumerate() {
        let slot = &mut by_req[f[1] as usize];
        order[*slot as usize] = j as u32;
        *slot += 1;
    }
    let mut local_u = vec![Unit::default(); count];
    for j in order {
        let f = &rows[5 * j as usize..][..5];
        let rq = f[1] as usize;
        let slot = &mut offsets[f[0] as usize + 1];
        let idx = *slot as usize;
        *slot += 1;
        seller_rows[idx] = j;
        local_u[idx] = Unit {
            price: f[2],
            k: remap[rq] as u16,
            qty: (f[3] as usize).min(demand[rq] as usize) as u8,
            pos: 0,
        };
    }
    for id in 0..s {
        let st = offsets[id] as usize;
        let end = offsets[id + 1] as usize;
        if st == end {
            continue;
        }
        let [under, over, target] = rules[3 * id..3 * id + 3] else {
            unreachable!()
        };
        emit_seller_stock(
            &mut local_u[st..end],
            &need,
            &mut stock_units,
            &mut stock_ends,
        );
        sellers.push(Seller {
            under,
            over,
            target,
            end: end as u32,
        });
    }

    Parsed::Compact(Compact {
        rows,
        demand,
        remap,
        sellers,
        seller_rows,
        stock: Stock {
            units: stock_units,
            ends: stock_ends,
        },
        market,
        need,
        limit,
    })
}
