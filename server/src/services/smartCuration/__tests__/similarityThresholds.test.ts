// smart-curation task 12.1 (需求 11): similarity tier thresholds, defaults and environment overrides.
import { describe, it, expect, vi, afterEach } from 'vitest';

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return import('../similarityGrouper');
}

describe('similarityGrouper thresholds (需求 11)', () => {
  const saved = { e: process.env.SMART_CURATION_EXACT_THRESHOLD, n: process.env.SMART_CURATION_NEAR_THRESHOLD };
  afterEach(() => {
    vi.restoreAllMocks();
    if (saved.e === undefined) delete process.env.SMART_CURATION_EXACT_THRESHOLD; else process.env.SMART_CURATION_EXACT_THRESHOLD = saved.e;
    if (saved.n === undefined) delete process.env.SMART_CURATION_NEAR_THRESHOLD; else process.env.SMART_CURATION_NEAR_THRESHOLD = saved.n;
  });

  it('defaults: exact 0.98, near 0.80', async () => {
    const m = await load({ SMART_CURATION_EXACT_THRESHOLD: undefined, SMART_CURATION_NEAR_THRESHOLD: undefined });
    expect([m.EXACT_DUPLICATE_THRESHOLD, m.NEAR_DUPLICATE_THRESHOLD]).toEqual([0.98, 0.8]);
  });

  it('environment overrides both values', async () => {
    const m = await load({ SMART_CURATION_EXACT_THRESHOLD: '0.95', SMART_CURATION_NEAR_THRESHOLD: '0.85' });
    expect([m.EXACT_DUPLICATE_THRESHOLD, m.NEAR_DUPLICATE_THRESHOLD]).toEqual([0.95, 0.85]);
  });

  it('near above exact logs a warning and does not stop the import', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = await load({ SMART_CURATION_EXACT_THRESHOLD: '0.85', SMART_CURATION_NEAR_THRESHOLD: '0.9' });
    expect([m.EXACT_DUPLICATE_THRESHOLD, m.NEAR_DUPLICATE_THRESHOLD]).toEqual([0.85, 0.9]);
    expect(warn.mock.calls.flat().join(' ')).toMatch(/SMART_CURATION_NEAR_THRESHOLD .* is greater than SMART_CURATION_EXACT_THRESHOLD/);
  });
});
