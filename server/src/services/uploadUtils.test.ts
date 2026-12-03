// video-upload-pipeline optional task 1.4 (Property 5, R3-AC4): part size is 16–64 MB for files up to 10 GB and
// 128 MB above; it never decreases as the file grows, and the part count stays within the S3 limit of 10 000.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { calculatePartSize } from './uploadUtils';

const MB = 1024 * 1024, GB = 1024 * MB;

describe('calculatePartSize (Property 5)', () => {
  it('stays in range for any size up to 1 TB', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1024 * GB }), (size) => {
      const part = calculatePartSize(size);
      if (size <= 10 * GB) { expect(part).toBeGreaterThanOrEqual(16 * MB); expect(part).toBeLessThanOrEqual(64 * MB); }
      else expect(part).toBe(128 * MB);
      expect(Math.ceil(size / part)).toBeLessThanOrEqual(10_000);
    }), { numRuns: 1000 });
  });
  it('is monotonic in file size', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1024 * GB }), fc.integer({ min: 1, max: 1024 * GB }), (a, b) => {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      expect(calculatePartSize(lo)).toBeLessThanOrEqual(calculatePartSize(hi));
    }));
  });
  it('boundaries', () => {
    expect([500 * MB, 500 * MB + 1, GB, GB + 1, 10 * GB, 10 * GB + 1].map((s) => calculatePartSize(s) / MB)).toEqual([16, 32, 32, 64, 64, 128]);
  });
});
