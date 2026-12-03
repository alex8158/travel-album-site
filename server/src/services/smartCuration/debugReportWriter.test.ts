// smart-curation optional task 6.2 (Property 7): buildDebugReport, used live through writeDebugReport by aiReview
// and aiFinalDedup, has one entry per decision with all fields, and totals / per-group kept counts that match.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildDebugReport } from './debugReportWriter';

describe('buildDebugReport (Property 7)', () => {
  it('one complete entry per decision; totals and group kept counts derived from the decisions', () => {
    const decisionArb = fc.record({
      mediaId: fc.uuid(), decision: fc.constantFrom('keep', 'trash'), reason: fc.constantFrom(null, 'duplicate', 'blur'),
      groupId: fc.constantFrom('g1', 'g2', 'g3'), groupType: fc.constantFrom('exact', 'near', 'ungrouped'),
      similaritySource: fc.constantFrom(null, 'dinov2', 'clip'), similarityScore: fc.option(fc.double({ min: 0, max: 1, noNaN: true }), { nil: null }),
    });
    fc.assert(fc.property(fc.array(decisionArb, { maxLength: 40 }), fc.boolean(), (decisions, withNames) => {
      const names = withNames ? new Map(decisions.map((d) => [d.mediaId, `${d.mediaId}.jpg`])) : undefined;
      const groups = ['g1', 'g2', 'g4'].map((g) => ({ groupId: g, groupType: 'near', candidateCount: 3 }));
      const now = new Date('2026-01-02T03:04:05.000Z');
      const r = buildDebugReport('trip-1', decisions as never, groups, names, now);
      expect(r.tripId).toBe('trip-1');
      expect(r.timestamp).toBe(now.toISOString());
      expect(r.entries).toHaveLength(decisions.length);
      r.entries.forEach((e, k) => {
        const d = decisions[k];
        expect(e).toEqual({ mediaId: d.mediaId, filename: withNames ? `${d.mediaId}.jpg` : d.mediaId, groupId: d.groupId, groupType: d.groupType,
          similaritySource: d.similaritySource, similarityScore: d.similarityScore, decision: d.decision, reason: d.reason });
      });
      const kept = decisions.filter((d) => d.decision === 'keep').length;
      expect([r.totalProcessed, r.totalKept, r.totalTrashed]).toEqual([decisions.length, kept, decisions.length - kept]);
      expect(r.groups.map((g) => g.groupId)).toEqual(['g1', 'g2', 'g4']);
      for (const g of r.groups) expect(g.keptCount).toBe(decisions.filter((d) => d.groupId === g.groupId && d.decision === 'keep').length);
    }), { numRuns: 300 });
  });
});
