// smart-curation 需求 12 ("keep and annotate", ruling 2026-11-19): evidence for the clauses that the live
// sceneDedup stage covers. VLM, ML service, hashing, resize, storage and debug report are mocked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../../../database';

const vlm = vi.hoisted(() => ({ available: true, batches: [] as number[], fail: false }));
vi.mock('../vlmClient', () => ({
  isVLMAvailable: () => vlm.available,
  callVLM: vi.fn(async ({ images }: { images: unknown[] }) => {
    vlm.batches.push(images.length);
    if (vlm.fail) throw new Error('request timed out');
    const results = images.map((_, i) => (i === 1 ? { index: 1, decision: 'trash', reason: 'scene_redundant' } : { index: i, decision: 'keep' }));
    return { text: JSON.stringify({ decisions: results }), provider: 'mock', model: 'm' };
  }),
}));
vi.mock('../../mlQualityService', () => ({ isMLServiceAvailable: async () => false, extractEmbeddings: vi.fn() }));
vi.mock('../../dedupEngine', () => ({ computeHash: vi.fn(async () => { throw new Error('no hash'); }), computePHash: vi.fn(async () => { throw new Error('no hash'); }), hammingDistance: () => 64 }));
vi.mock('../../bedrockClient', () => ({ resizeForAnalysis: vi.fn(async () => 'b64') }));
vi.mock('../../../storage/factory', () => ({ getStorageProvider: () => ({ downloadToTemp: async (p: string) => `/tmp/${p}` }) }));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/scene-dedup.json') }));
import { runSceneDedup, buildSceneDedupPrompt, parseSceneDedupResponse, buildSmartBatches } from '../sceneDedup';
import { writeDebugReport } from '../debugReportWriter';

describe('sceneDedup (live implementation of smart-curation 需求 12)', () => {
  let tripId: string;
  beforeEach(() => { vlm.available = true; vlm.batches = []; vlm.fail = false; tripId = `sd-${uuidv4().slice(0, 8)}`;
    const db = getDb(); const now = Date.now();
    db.prepare(`INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, 't', ?, ?)`).run(tripId, new Date(now).toISOString(), new Date(now).toISOString());
  });
  afterEach(() => { const db = getDb(); db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId); db.prepare('DELETE FROM trips WHERE id = ?').run(tripId); closeDb(); });
  function photos(n: number): string[] {
    const ids: string[] = []; const now = Date.now();
    for (let i = 0; i < n; i++) { const id = uuidv4(); ids.push(id);
      getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at) VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, 'active', ?)`)
        .run(id, tripId, `${tripId}/originals/${id}.jpg`, `p${i}.jpg`, new Date(now + (n - i) * 1000).toISOString()); } // inserted newest first
    return ids;
  }
  const rows = () => getDb().prepare('SELECT id, status, trashed_reason, file_path FROM media_items WHERE trip_id = ? ORDER BY created_at').all(tripId) as Array<{ id: string; status: string; trashed_reason: string | null; file_path: string }>;

  it('AC 1/2/4/11/12: active photos by created_at ascending, one VLM call per batch, redundant ones soft-deleted as scene_redundant, own debug report', async () => {
    photos(18);
    const before = rows();
    const r = await runSceneDedup(tripId, { seamReview: false }); // first pass only; the seam review has its own tests
    expect(vlm.batches.reduce((a, b) => a + b, 0)).toBe(18);
    expect([...vlm.batches].sort((a, b) => b - a)).toEqual([8, 8, 2]); // default target 8 (2026-12, was 15), no embeddings → fixed split
    const after = rows();
    const trashed = after.filter((x) => x.status === 'trashed');
    expect(trashed.length).toBe(3);
    expect(trashed.every((x) => x.trashed_reason === 'scene_redundant')).toBe(true);
    expect(trashed.map((x) => x.id)).toEqual([after[1].id, after[9].id, after[17].id]); // index 1 of each batch, in created_at order
    expect(after.map((x) => x.file_path)).toEqual(before.map((x) => x.file_path));
    expect(r.totalTrashed).toBe(3);
    expect(vi.mocked(writeDebugReport).mock.calls.at(-1)![4]).toBe('scene-dedup');
  });

  it('AC 3: only scene_redundant / near_duplicate_worse are accepted; any other reason makes the response unparseable', () => {
    const ok = (reason: string) => parseSceneDedupResponse(JSON.stringify({ decisions: [{ index: 0, decision: 'keep' }, { index: 1, decision: 'trash', reason }] }), 2);
    expect(ok('scene_redundant')).not.toBeNull();
    expect(ok('near_duplicate_worse')).not.toBeNull();
    expect(ok('blurry')).toBeNull();
  });

  it('AC 7: the prompt keeps the underwater colour-cast instruction', () => {
    expect(buildSceneDedupPrompt(5)).toMatch(/UNDERWATER\/DIVING[^\n]*never trash for that/);
  });

  it('AC 8: a single photo makes no VLM call and is kept', async () => {
    photos(1);
    await runSceneDedup(tripId);
    expect(vlm.batches).toEqual([]);
    expect(rows()[0].status).toBe('active');
  });

  it('AC 9: a failed batch keeps every photo and counts vlmCallsFailed', async () => {
    photos(4); vlm.fail = true; // "request timed out": the batch is split once, both halves time out too
    const r = await runSceneDedup(tripId);
    // the seam review gives the unjudged photos one more window (split once again), then stops
    expect(vlm.batches).toEqual([4, 2, 2, 4, 2, 2]);
    expect(r.vlmCallsFailed).toBe(6);
    expect(r.seamReview).toMatchObject({ windows: 1, requests: 3, failedRequests: 3, trashed: 0 });
    expect(rows().every((x) => x.status === 'active')).toBe(true);
    expect(r.sceneUnjudgedIds.sort()).toEqual(rows().map((x) => x.id).sort());
    expect(r.sceneKeptIds).toEqual([]);
  });

  it('AC 10 (as implemented: no VLM provider at all): the stage is skipped, nothing trashed', async () => {
    photos(4); vlm.available = false;
    await runSceneDedup(tripId);
    expect(vlm.batches).toEqual([]);
    expect(rows().every((x) => x.status === 'active')).toBe(true);
  });

  it('Acknowledged limitation addressed: similar neighbours across the target size stay in one batch', () => {
    const c = Array.from({ length: 6 }, (_, i) => ({ mediaId: `m${i}`, filePath: '', originalFilename: '', fileSize: 1, width: null, height: null, sharpnessScore: null }));
    const same = [1, 0, 0];
    const emb = [same, same, same, same, [0, 1, 0], [0, 1, 0]];
    const b = buildSmartBatches(c, emb, 3, 10, 0.75);
    expect(b.map((x) => x.length)).toEqual([4, 2]); // the 4-photo burst is not split at the target size 3
  });
});
