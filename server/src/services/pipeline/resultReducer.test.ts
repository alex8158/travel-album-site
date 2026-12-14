// photo-curation-fix optional task 4.2 (Property 3, Requirements 2.1–2.9); also pipeline-image-optimization 1.5 and
// pipeline-v4-refactor 11.1 (reducer part). For any combination of assessments, trashedReasons holds exactly the
// applicable reasons in priority order (blur > overexposure > duplicate > global_similarity), finalStatus is
// 'trashed' iff a reason exists, the blur decision is passed through, and one decision comes out per input, in order.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { reduce } from './resultReducer';
import type { ImageProcessContext, DedupAssessment } from './types';

const ctxArb = (index: number) => fc.record({
  blur: fc.option(fc.record({ blurStatus: fc.constantFrom('clear', 'suspect', 'blurry'), sharpnessScore: fc.option(fc.double({ min: 0, max: 1000, noNaN: true }), { nil: null }), source: fc.constantFrom('python', 'node', 'fallback') }), { nil: null }),
  overexposure: fc.option(fc.record({ overexposureStatus: fc.constantFrom('overexposed', 'normal', 'unknown'), overexposureRatio: fc.constant(null) }), { nil: null }),
  classification: fc.option(fc.record({ category: fc.constantFrom('landscape', 'people', 'animal', 'other'), categoryScores: fc.constant(null), source: fc.constantFrom('clip', 'vlm', 'fallback') }), { nil: null }),
  errors: fc.array(fc.string({ maxLength: 10 }), { maxLength: 2 }),
  dup: fc.boolean(),
  global: fc.boolean(),
}).map((r) => ({
  r,
  ctx: {
    mediaId: `m${index}`, tripId: 't', filePath: `t/originals/m${index}.jpg`, localPath: null, downloadOk: true,
    processingErrors: r.errors, index, blur: r.blur, overexposure: r.overexposure, classification: r.classification,
  } as unknown as ImageProcessContext,
}));

describe('reduce (Property 3)', () => {
  it('reasons are exactly the applicable ones, in priority order; trashed iff any; passthrough of blur and category', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 12 }).chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => ctxArb(i)))), fc.boolean(), fc.boolean(), (items, hasDedup, hasGlobal) => {
      const contexts = items.map((x) => x.ctx);
      const dedup = hasDedup ? ({ removed: items.filter((x) => x.r.dup).map((x) => x.ctx.mediaId) } as unknown as DedupAssessment) : null;
      const global = hasGlobal ? { trashed: items.filter((x) => x.r.global).map((x) => x.ctx.mediaId) } : null;
      const out = reduce(contexts, dedup, global);
      expect(out.map((d) => d.mediaId)).toEqual(contexts.map((c) => c.mediaId));
      out.forEach((d, k) => {
        const { r } = items[k];
        const expected = [
          r.blur?.blurStatus === 'blurry' && 'blur',
          r.overexposure?.overexposureStatus === 'overexposed' && 'overexposure',
          hasDedup && r.dup && 'duplicate',
          hasGlobal && r.global && 'global_similarity',
        ].filter(Boolean);
        expect(d.trashedReasons).toEqual(expected);
        expect(d.finalStatus).toBe(expected.length > 0 ? 'trashed' : 'active');
        expect(d.finalBlurStatus).toBe(r.blur?.blurStatus ?? 'suspect');
        expect(d.sharpnessScore).toBe(r.blur?.sharpnessScore ?? null);
        expect(d.finalCategory).toBe(r.classification?.category ?? 'unclassified'); // 2026-12: no result is 'unclassified', not 'other'
        expect(d.categorySource).toBe(r.classification?.source ?? 'fallback');
        expect(d.processingError).toBe(r.errors.length ? r.errors.join('; ') : null);
      });
    }), { numRuns: 300 });
  });

  it('all assessments missing: active, unclassified, blur suspect (fallback)', () => {
    const [d] = reduce([{ mediaId: 'x', tripId: 't', filePath: 'f', localPath: null, downloadOk: false, processingErrors: [], index: 0, blur: null, overexposure: null, classification: null }], null, null);
    expect(d).toMatchObject({ finalStatus: 'active', trashedReasons: [], finalCategory: 'unclassified', finalBlurStatus: 'suspect', categorySource: 'fallback', blurSource: null });
  });

  it('suspect blur alone never trashes (only blurry does)', () => {
    const [d] = reduce([{ mediaId: 'x', tripId: 't', filePath: 'f', localPath: null, downloadOk: true, processingErrors: [], index: 0, blur: { blurStatus: 'suspect', sharpnessScore: 10, source: 'node' } as never, overexposure: null, classification: null }], null, null);
    expect(d.finalStatus).toBe('active');
  });
});
