/**
 * global-survivor-dedup optional tasks 4.1–4.6 (Properties 2, 3, 4, 5, 8 and edge cases).
 * survivorDedup trashes user photos after the VLM stage, so the trash decision is checked here directly:
 * which pairs are eligible, which photo of a cluster is kept, and what runSurvivorDedup writes to the database.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fc from 'fast-check';
import { randomUUID } from 'crypto';
import { buildEligiblePairs, clusterAndResolve, runSurvivorDedup, type SurvivorPhoto, type EligiblePair } from './survivorDedup';
import { computeCompositeScore, type NeighborPair } from './globalSimilarity';
import { PROCESS_THRESHOLDS } from '../dedupThresholds';
import { getDb, closeDb } from '../../database';

const CONFIRMED = PROCESS_THRESHOLDS.dinov2ConfirmedThreshold;
const DEDUP = PROCESS_THRESHOLDS.dinov2DedupThreshold;
const T0 = Date.parse('2026-06-01T10:00:00.000Z');

function photo(mediaId: string, offsetMs: number, scores: Partial<SurvivorPhoto> = {}): SurvivorPhoto {
  return {
    mediaId, embedding: null, createdAt: new Date(T0 + offsetMs).toISOString(),
    sharpnessScore: 50, aestheticScore: 50, exposureScore: 50, overexposureQualityPenalty: 0, ...scores,
  };
}

describe('buildEligiblePairs (Properties 2 and 3)', () => {
  it('confirmed at or above the confirmed threshold; gray zone only within 30 s; nothing below the dedup threshold', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ sim: fc.double({ min: 0, max: 1, noNaN: true }), dt: fc.integer({ min: -120_000, max: 120_000 }) }), { minLength: 1, maxLength: 30 }),
      (specs) => {
        const survivors: SurvivorPhoto[] = []; const ids: string[] = []; const neighbors: NeighborPair[] = [];
        specs.forEach((s, k) => {
          survivors.push(photo(`a${k}`, 0), photo(`b${k}`, s.dt));
          ids.push(`a${k}`, `b${k}`);
          neighbors.push({ i: 2 * k, j: 2 * k + 1, similarity: s.sim });
        });
        const out = buildEligiblePairs(neighbors, survivors, ids);
        const expected = specs.flatMap((s, k) => {
          if (s.sim >= CONFIRMED) return [{ i: `a${k}`, j: `b${k}`, similarity: s.sim, type: 'confirmed' }];
          if (s.sim >= DEDUP && Math.abs(s.dt) <= 30_000) return [{ i: `a${k}`, j: `b${k}`, similarity: s.sim, type: 'gray_zone_temporal' }];
          return [];
        });
        expect(out).toEqual(expected);
      },
    ), { numRuns: 200 });
  });

  it('boundaries: dedup threshold and 30 000 ms are inclusive, 30 001 ms is not; confirmed ignores time', () => {
    const s = [photo('x', 0), photo('y', 30_000), photo('z', 30_001), photo('w', 3_600_000)];
    const ids = s.map((p) => p.mediaId);
    const out = buildEligiblePairs([
      { i: 0, j: 1, similarity: DEDUP }, { i: 0, j: 2, similarity: DEDUP }, { i: 0, j: 3, similarity: CONFIRMED },
      { i: 1, j: 2, similarity: DEDUP - 1e-9 },
    ], s, ids);
    expect(out).toEqual([
      { i: 'x', j: 'y', similarity: DEDUP, type: 'gray_zone_temporal' },
      { i: 'x', j: 'w', similarity: CONFIRMED, type: 'confirmed' },
    ]);
  });
});

describe('clusterAndResolve (Properties 4, 5 and 8)', () => {
  // Random clusters: each cluster is a chain of pairs, so membership is only reachable transitively.
  const clustersArb = fc.array(
    fc.array(fc.record({ sharp: fc.integer({ min: 0, max: 100 }), aes: fc.integer({ min: 0, max: 100 }), exp: fc.integer({ min: 0, max: 100 }), t: fc.integer({ min: 0, max: 1_000_000 }) }), { minLength: 2, maxLength: 6 }),
    { minLength: 1, maxLength: 6 },
  );

  it('exactly one keeper per cluster, with the highest composite score (earliest createdAt on ties); all others trashed', () => {
    fc.assert(fc.property(clustersArb, fc.boolean(), (clusters, shuffle) => {
      const survivors: SurvivorPhoto[] = []; let pairs: EligiblePair[] = []; const members: string[][] = [];
      clusters.forEach((c, ci) => {
        const ids = c.map((_, k) => `c${ci}_${k}`);
        members.push(ids);
        c.forEach((m, k) => survivors.push(photo(ids[k], m.t, { sharpnessScore: m.sharp, aestheticScore: m.aes, exposureScore: m.exp })));
        for (let k = 0; k + 1 < ids.length; k++) pairs.push({ i: ids[k], j: ids[k + 1], similarity: 0.95, type: 'confirmed' });
      });
      if (shuffle) pairs = pairs.slice().reverse();
      const trashed = clusterAndResolve(pairs, survivors);
      expect(new Set(trashed).size).toBe(trashed.length);
      const byId = new Map(survivors.map((p) => [p.mediaId, p]));
      for (const ids of members) {
        const kept = ids.filter((id) => !trashed.includes(id));
        expect(kept).toHaveLength(1);
        const keeper = byId.get(kept[0])!;
        const best = Math.max(...ids.map((id) => computeCompositeScore(byId.get(id)!)));
        expect(computeCompositeScore(keeper)).toBe(best);
        const earliestTied = Math.min(...ids.filter((id) => computeCompositeScore(byId.get(id)!) === best).map((id) => Date.parse(byId.get(id)!.createdAt)));
        expect(Date.parse(keeper.createdAt)).toBe(earliestTied);
      }
      expect(trashed.length).toBe(survivors.length - members.length);
    }), { numRuns: 200 });
  });

  it('tie: the earliest photo is kept even when it is listed last', () => {
    const s = [photo('late', 20_000), photo('mid', 10_000), photo('early', 0)];
    const trashed = clusterAndResolve([{ i: 'late', j: 'mid', similarity: 0.9, type: 'confirmed' }, { i: 'mid', j: 'early', similarity: 0.9, type: 'confirmed' }], s);
    expect(trashed.sort()).toEqual(['late', 'mid']);
  });

  it('photos in no eligible pair are never trashed', () => {
    const s = [photo('a', 0), photo('b', 1), photo('lonely', 2, { sharpnessScore: 0 })];
    expect(clusterAndResolve([{ i: 'a', j: 'b', similarity: 0.99, type: 'confirmed' }], s)).not.toContain('lonely');
    expect(clusterAndResolve([], s)).toEqual([]);
  });
});

describe('runSurvivorDedup (task 4.6: database effects, early exits, errors)', () => {
  let trip: string; let otherTrip: string;
  const now = new Date().toISOString();
  function insertMedia(tripId: string, opts: { embedding?: number[] | null; offsetMs?: number; status?: string; type?: 'image' | 'video'; sharp?: number; reason?: string | null }): string {
    const id = randomUUID();
    getDb().prepare(
      `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility,
         created_at, dinov2_embedding, sharpness_score, quality_score, exposure_score, trashed_reason)
       VALUES (?, ?, ?, ?, ?, 'f', 1, ?, 'public', ?, ?, ?, 50, 50, ?)`,
    ).run(id, tripId, `${tripId}/originals/${id}.jpg`, opts.type ?? 'image', opts.type === 'video' ? 'video/mp4' : 'image/jpeg',
      opts.status ?? 'active', new Date(T0 + (opts.offsetMs ?? 0)).toISOString(),
      opts.embedding === null ? null : JSON.stringify(opts.embedding ?? [1, 0, 0]), opts.sharp ?? 50, opts.reason ?? null);
    return id;
  }
  const row = (id: string) => getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id) as { status: string; trashed_reason: string | null };

  beforeEach(() => {
    trip = randomUUID(); otherTrip = randomUUID();
    for (const t of [trip, otherTrip]) getDb().prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(t, 'sd', now, now);
  });
  afterEach(() => { vi.restoreAllMocks(); closeDb(); });

  it('0 and 1 survivors: nothing trashed', async () => {
    expect(await runSurvivorDedup(trip)).toEqual({ trashedMediaIds: [], globalSimilarityAfterVlmDeletedCount: 0 });
    const only = insertMedia(trip, {});
    expect(await runSurvivorDedup(trip)).toEqual({ trashedMediaIds: [], globalSimilarityAfterVlmDeletedCount: 0 });
    expect(row(only).status).toBe('active');
  });

  it('missing embeddings never produce pairs', async () => {
    const ids = [insertMedia(trip, { embedding: null }), insertMedia(trip, { embedding: null }), insertMedia(trip, {})];
    expect((await runSurvivorDedup(trip)).globalSimilarityAfterVlmDeletedCount).toBe(0);
    expect(ids.map((id) => row(id).status)).toEqual(['active', 'active', 'active']);
  });

  it('near-identical photos: the best is kept, the rest trashed with the reason appended; other photos untouched', async () => {
    const keeper = insertMedia(trip, { sharp: 90, offsetMs: 5_000 });
    const dupA = insertMedia(trip, { sharp: 40, reason: 'blur' });
    const dupB = insertMedia(trip, { sharp: 60, offsetMs: 10_000 });
    const different = insertMedia(trip, { embedding: [0, 1, 0] });
    const alreadyTrashed = insertMedia(trip, { status: 'trashed', sharp: 99 });
    const video = insertMedia(trip, { type: 'video' });
    const otherTripTwin = insertMedia(otherTrip, { sharp: 10 });
    const res = await runSurvivorDedup(trip);
    expect(res.globalSimilarityAfterVlmDeletedCount).toBe(2);
    expect(res.trashedMediaIds.sort()).toEqual([dupA, dupB].sort());
    expect(row(keeper)).toEqual({ status: 'active', trashed_reason: null });
    expect(row(dupA)).toEqual({ status: 'trashed', trashed_reason: 'blur,global_similarity_after_vlm' });
    expect(row(dupB)).toEqual({ status: 'trashed', trashed_reason: 'global_similarity_after_vlm' });
    for (const id of [different, video, otherTripTwin]) expect(row(id).status).toBe('active');
    expect(row(alreadyTrashed).status).toBe('trashed');
    // Rows are only marked trashed: nothing is deleted.
    expect((getDb().prepare('SELECT COUNT(*) c FROM media_items WHERE trip_id = ?').get(trip) as { c: number }).c).toBe(6);
  });

  it('scene guard: sceneDedup representatives are not trashed; photos sceneDedup did not judge still are', async () => {
    const volleyball = insertMedia(trip, { sharp: 40 });              // e.g. test3 #06
    const boatBeach = insertMedia(trip, { sharp: 90, offsetMs: 5_000 }); // e.g. test3 #08 (same embedding here)
    const twinA = insertMedia(trip, { embedding: [0, 1, 0], sharp: 30 });
    const twinB = insertMedia(trip, { embedding: [0, 1, 0], sharp: 80, offsetMs: 5_000 });
    const res = await runSurvivorDedup(trip, { sceneKeptIds: [volleyball, boatBeach, twinB] });
    expect(row(volleyball).status).toBe('active');
    expect(row(boatBeach).status).toBe('active');
    expect(res.trashedMediaIds).toEqual([twinA]); // twinA is not a scene representative
    // without the guard the volleyball photo is merged into the boat-beach photo (old behaviour)
    getDb().prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE trip_id = ?").run(trip);
    const res2 = await runSurvivorDedup(trip);
    expect(res2.trashedMediaIds.sort()).toEqual([volleyball, twinA].sort());
  });

  it('a database error is logged and reported as nothing trashed, never thrown', async () => {
    insertMedia(trip, {}); insertMedia(trip, {});
    const db = getDb();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, 'prepare').mockImplementation(() => { throw new Error('boom'); });
    await expect(runSurvivorDedup(trip)).resolves.toEqual({ trashedMediaIds: [], globalSimilarityAfterVlmDeletedCount: 0 });
    expect(err).toHaveBeenCalled();
  });
});
