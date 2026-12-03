// ai-photo-highlights optional tasks 2.2 (Property 1) and 2.6 (Property 4), for the functions in highlightService.ts
// used by runHighlightEvaluation. (highlightTierSelector.test.ts covers a separate private truncateReason copy.)
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { createBatches, truncateReason } from './highlightService';

const photos = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, filePath: `t/p${i}.jpg` }));

describe('createBatches (Property 1)', () => {
  it('keeps every photo once, in order; batch sizes 4–8 except a single short batch; at most size + 3 after merging the tail', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 300 }), fc.integer({ min: -5, max: 20 }), (n, requested) => {
      const input = photos(n);
      const batches = createBatches(input, requested);
      expect(batches.flat()).toEqual(input);
      if (n === 0) { expect(batches).toEqual([]); return; }
      const size = Math.max(4, Math.min(8, requested));
      if (n < size) { expect(batches).toHaveLength(1); return; }
      for (const b of batches) {
        expect(b.length).toBeGreaterThanOrEqual(4);
        expect(b.length).toBeLessThanOrEqual(size + 3); // the last full batch may absorb a tail of 1–3
      }
    }), { numRuns: 500 });
  });
  it('default size 6: 13 photos → 6 + 7 (tail of 1 merged)', () => {
    expect(createBatches(photos(13)).map((b) => b.length)).toEqual([6, 7]);
  });
});

describe('truncateReason (Property 4)', () => {
  it('output length is min(input length, 100) and a prefix of the input', () => {
    fc.assert(fc.property(fc.string({ maxLength: 500 }), (s) => {
      const out = truncateReason(s);
      expect(out.length).toBe(Math.min(s.length, 100));
      expect(s.startsWith(out)).toBe(true);
    }), { numRuns: 500 });
  });
  it('non-string input → empty string', () => {
    expect(truncateReason(undefined as unknown as string)).toBe('');
    expect(truncateReason(42 as unknown as string)).toBe('');
  });
});
