// auto-video-compilation optional task 5.3 (Property 10, Requirement 8.3): stored error messages are at most 500
// characters; short messages are unchanged; long ones keep their beginning and end with "...".
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { truncateError } from './compilationEngine';

describe('truncateError (Property 10)', () => {
  it('length ≤ max; unchanged when short; prefix + "..." when long', () => {
    fc.assert(fc.property(fc.string({ maxLength: 2000 }), fc.option(fc.integer({ min: 4, max: 1000 }), { nil: undefined }), (msg, max) => {
      const limit = max ?? 500;
      const out = truncateError(msg, max);
      expect(out.length).toBeLessThanOrEqual(limit);
      if (msg.length <= limit) expect(out).toBe(msg);
      else { expect(out.endsWith('...')).toBe(true); expect(out.length).toBe(limit); expect(msg.startsWith(out.slice(0, -3))).toBe(true); }
    }), { numRuns: 500 });
  });
});
