import { describe, expect, it } from '@effect/vitest';
import { type ListingSlice, splitByPrice, splitBySeller } from './api';

/** Slices must tile the parent range exactly: adjacent, non-overlapping, same outer bounds. */
function expectTiles(parent: ListingSlice, slices: readonly ListingSlice[]) {
  expect(slices.length).toBeGreaterThan(1);
  expect(slices[0]!.lo).toBe(parent.lo);
  expect(slices.at(-1)!.hi).toBe(parent.hi);
  for (let i = 1; i < slices.length; i++) expect(slices[i]!.lo).toBe(slices[i - 1]!.hi! + 1);
  for (const s of slices) if (s.lo !== null && s.hi !== null) expect(s.lo).toBeLessThanOrEqual(s.hi);
}

describe('splitByPrice', () => {
  it('groups prices into page-sized ranges and isolates a price that fills a page alone', () => {
    // Float32 values as the API aggregates them.
    const buckets = [
      { value: 0.25, count: 664 },
      { value: 0.20000000298023224, count: 30 },
      { value: 0.30000001192092896, count: 30 },
      { value: 0.10000000149011612, count: 15 },
    ];
    const slices = splitByPrice({ lo: null, hi: null }, buckets);
    expectTiles({ lo: null, hi: null }, slices);
    expect(slices).toContainEqual({ lo: 25, hi: 25 });
    expect(slices).toContainEqual({ lo: null, hi: 24 });
  });

  it('splits a range whose listed prices fit a page, since unlisted prices must overflow it', () => {
    const parent = { lo: 10, hi: 40 };
    const slices = splitByPrice(parent, [
      { value: 0.2, count: 10 },
      { value: 0.3, count: 10 },
    ]);
    expectTiles(parent, slices);
  });

  it('ignores prices outside the slice and gives up on a single price', () => {
    expect(splitByPrice({ lo: 10, hi: 20 }, [{ value: 0.5, count: 100 }])).toEqual([]);
    expect(splitByPrice({ lo: 25, hi: 25 }, [{ value: 0.25, count: 100 }])).toEqual([]);
  });
});

describe('splitBySeller', () => {
  it('batches sellers into pages and excludes them all from a remainder slice', () => {
    const buckets = Array.from({ length: 30 }, (_, i) => ({ value: `s${i}`, count: 2 }));
    const slices = splitBySeller({ lo: 25, hi: 25 }, buckets, 100);
    const batches = slices.filter((s) => s.sellers);
    expect(batches.flatMap((s) => s.sellers)).toEqual(buckets.map((b) => b.value));
    expect(batches.map((s) => s.sellers!.length)).toEqual([25, 5]);
    expect(slices.at(-1)).toEqual({ lo: 25, hi: 25, excluded: buckets.map((b) => b.value) });
  });

  it('adds no remainder when the listed sellers cover the slice', () => {
    const slices = splitBySeller({ lo: 25, hi: 25 }, [{ value: 'a', count: 60 }], 60);
    expect(slices).toEqual([{ lo: 25, hi: 25, sellers: ['a'] }]);
  });
});
