// Scene dedup failure policy (user ruling 2026-12): split once on timeout, never trash what was not judged,
// no blind retries on rate limit / auth / parse errors, SDK retries off; prompt rules for distinct subjects.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../../../database';

const vlm = vi.hoisted(() => ({ calls: [] as Array<{ n: number; maxRetries?: number; prompt: string }>, behaviour: (_n: number): string | null => null }));
vi.mock('../vlmClient', () => ({
  isVLMAvailable: () => true,
  callVLM: vi.fn(async ({ images, maxRetries, prompt }: { images: unknown[]; maxRetries?: number; prompt: string }) => {
    const n = images.length;
    vlm.calls.push({ n, maxRetries, prompt });
    const err = vlm.behaviour(n);
    if (err) throw new Error(err);
    const decisions = Array.from({ length: n }, (_, i) => (i === 1 ? { index: 1, decision: 'trash', reason: 'scene_redundant', sameAs: 0 } : { index: i, decision: 'keep' }));
    return { text: JSON.stringify({ decisions }), provider: 'mock', model: 'm', usage: { inputTokens: 100 * n, outputTokens: 50 } };
  }),
}));
vi.mock('../../mlQualityService', () => ({ isMLServiceAvailable: async () => false, extractEmbeddings: vi.fn() }));
vi.mock('../../dedupEngine', () => ({ computeHash: vi.fn(async () => { throw new Error('no hash'); }), computePHash: vi.fn(async () => { throw new Error('no hash'); }), hammingDistance: () => 64 }));
vi.mock('../../bedrockClient', () => ({ resizeForAnalysis: vi.fn(async () => 'b64') }));
vi.mock('../../../storage/factory', () => ({ getStorageProvider: () => ({ downloadToTemp: async (p: string) => `/tmp/${p}` }) }));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/scene-dedup.json') }));
import { runSceneDedup, judgeBatchWithFallback, classifySceneFailure, buildSceneDedupPrompt, parseSceneDedupResponse, sceneProtectedIds } from '../sceneDedup';
import { writeDebugReport } from '../debugReportWriter';

const ok = (n: number) => ({ decisions: Array.from({ length: n }, (_, i) => ({ candidateIndex: i, decision: 'keep' as const, reason: null })) });

describe('judgeBatchWithFallback', () => {
  it('a judged batch needs one request', async () => {
    const r = await judgeBatchWithFallback(8, async (idx) => ok(idx.length));
    expect(r).toMatchObject({ mode: 'judged', requests: 1, retries: 0 });
    expect(r.parts[0].indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('timeout → two halves, both judged', async () => {
    const seen: number[][] = [];
    const r = await judgeBatchWithFallback(8, async (idx) => { seen.push(idx); if (idx.length === 8) throw new Error('Request timed out.'); return ok(idx.length); });
    expect(seen).toEqual([[0, 1, 2, 3, 4, 5, 6, 7], [0, 1, 2, 3], [4, 5, 6, 7]]);
    expect(r).toMatchObject({ mode: 'split', requests: 3, retries: 2 });
    expect(r.parts.map((p) => p.status)).toEqual(['judged', 'judged']);
  });

  it('timeout → one half judged, the other half unjudged (kept)', async () => {
    const r = await judgeBatchWithFallback(7, async (idx) => { if (idx.length !== 3) throw new Error('Request timed out.'); return ok(idx.length); });
    expect(r.mode).toBe('split');
    expect(r.parts.map((p) => [p.indices, p.status])).toEqual([[[0, 1, 2, 3], 'unjudged'], [[4, 5, 6], 'judged']]);
  });

  it('timeout → both halves time out: everything unjudged, no further splitting', async () => {
    let calls = 0;
    const r = await judgeBatchWithFallback(8, async () => { calls++; throw new Error('Request timed out.'); });
    expect(calls).toBe(3);
    expect(r).toMatchObject({ mode: 'failed', requests: 3, retries: 2 });
    expect(r.parts.every((p) => p.status === 'unjudged' && p.failureKind === 'timeout')).toBe(true);
  });

  it.each([
    ['429 Too Many Requests', 'rate_limit'],
    ['401 Unauthorized', 'auth'],
    ['sceneDedup: failed to parse VLM response', 'parse'],
    ['socket hang up', 'other'],
  ])('%s is not retried (%s)', async (msg, kind) => {
    let calls = 0;
    const r = await judgeBatchWithFallback(8, async () => { calls++; throw new Error(msg); });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ mode: 'failed', requests: 1, retries: 0 });
    expect(r.parts[0].failureKind).toBe(kind);
  });

  it('a half with one photo needs no request; a batch of one is its own scene', async () => {
    const seen: number[][] = [];
    const r = await judgeBatchWithFallback(3, async (idx) => { seen.push(idx); if (idx.length === 3) throw new Error('Request timed out.'); return ok(idx.length); });
    expect(seen).toEqual([[0, 1, 2], [0, 1]]);
    expect(r.parts.map((p) => p.status)).toEqual(['judged', 'single']);
    expect((await judgeBatchWithFallback(1, async () => ok(1))).mode).toBe('single');
  });

  it('classifySceneFailure', () => {
    expect(classifySceneFailure('Request timed out.')).toBe('timeout');
    expect(classifySceneFailure('rate limit exceeded')).toBe('rate_limit');
    expect(classifySceneFailure('403 forbidden')).toBe('auth');
  });
});

describe('scene dedup prompt and reply', () => {
  it('names local sharpness scores and the distinct-subject rules', () => {
    const p = buildSceneDedupPrompt(3, [1200.4, null, 310]);
    expect(p).toMatch(/photo 0: 1200\n {2}photo 1: n\/a\n {2}photo 2: 310/);
    expect(p).toMatch(/different species, different individuals, or clearly different body colours/);
    expect(p).toMatch(/colour shifts caused by light or white balance\s+alone do not make a different subject/);
    expect(p).toMatch(/shared background or a\s+close capture time is NOT evidence of a duplicate/);
    expect(p).toMatch(/clearly different pose, behaviour, angle, distance or composition/);
    expect(p).toMatch(/When you are not sure whether two photos are duplicates, treat them as different scenes and keep both/);
    expect(p).toMatch(/never pick a photo because of its score if its main subject is softer/);
    expect(p).toMatch(/add a\s+short "note" saying why/);
    expect(buildSceneDedupPrompt(3)).not.toMatch(/LOCAL SHARPNESS SCORES/);
  });

  it('parses optional sameAs and note; an invalid sameAs is dropped', () => {
    const d = parseSceneDedupResponse(JSON.stringify({ decisions: [
      { index: 0, decision: 'keep', note: 'sharper subject' },
      { index: 1, decision: 'trash', reason: 'scene_redundant', sameAs: 0 },
      { index: 2, decision: 'trash', reason: 'scene_redundant', sameAs: 2 },
    ] }), 3)!;
    expect(d[0]).toMatchObject({ decision: 'keep', note: 'sharper subject' });
    expect(d[1]).toMatchObject({ decision: 'trash', sameAs: 0 });
    expect(d[2]).toMatchObject({ decision: 'trash', sameAs: null });
  });
});

describe('runSceneDedup with the failure policy', () => {
  let tripId: string;
  beforeEach(() => {
    vlm.calls = []; vlm.behaviour = () => null; tripId = `sdf-${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, 't', ?, ?)`).run(tripId, now, now);
  });
  afterEach(() => { getDb().prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId); getDb().prepare('DELETE FROM trips WHERE id = ?').run(tripId); closeDb(); });
  function photos(n: number): string[] {
    const ids: string[] = []; const t = Date.now();
    for (let i = 0; i < n; i++) { const id = uuidv4(); ids.push(id);
      getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at, sharpness_score) VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, 'active', ?, ?)`)
        .run(id, tripId, `${tripId}/${id}.jpg`, `p${i}.jpg`, new Date(t + i * 1000).toISOString(), 300 + i); }
    return ids;
  }
  const status = (id: string) => (getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(id) as { status: string }).status;

  it('SDK retries are off; scores reach the prompt; a timed-out batch is split and its judged half applied', async () => {
    const ids = photos(10); // one batch of 8 + one of 2
    vlm.behaviour = (n) => (n === 8 ? 'Request timed out.' : null);
    const r = await runSceneDedup(tripId, { seamReview: false }); // first pass only
    expect(vlm.calls.map((c) => c.n).sort()).toEqual([2, 4, 4, 8]); // batches 1 and 2 run together; then the halves of batch 1
    expect(vlm.calls.every((c) => c.maxRetries === 0)).toBe(true);
    expect(vlm.calls.find((c) => c.n === 2)!.prompt).toMatch(/photo 0: 308\n {2}photo 1: 309/);
    // index 1 of each judged part is trashed: ids[1], ids[5] (halves), ids[9] (batch of 2)
    expect([ids[1], ids[5], ids[9]].map(status)).toEqual(['trashed', 'trashed', 'trashed']);
    expect(r.sceneUnjudgedIds).toEqual([]);
    expect(r.totalTrashed).toBe(3);
    expect(vi.mocked(writeDebugReport).mock.calls.at(-1)![2].map((g: { groupType: string }) => g.groupType)).toEqual(['split', 'judged']);
  });

  it('photos of a half that fails again are unjudged: kept and reported; the other half is applied', async () => {
    const ids = photos(8);
    vlm.behaviour = (n) => (n === 8 || vlm.calls.filter((c) => c.n === 4).length === 1 ? 'Request timed out.' : null);
    const r = await runSceneDedup(tripId, { seamReview: false }); // first pass only
    expect(r.sceneUnjudgedIds.sort()).toEqual(ids.slice(0, 4).sort());
    expect(ids.slice(0, 4).map(status)).toEqual(['active', 'active', 'active', 'active']);
    expect(status(ids[5])).toBe('trashed');
    expect(r.sceneKeptIds.sort()).toEqual([ids[4], ids[6], ids[7]].sort());
  });

  it('a photo alone in its batch is its own scene and is protected; protected ids = representatives + unjudged', async () => {
    const ids = photos(9); // batches of 8 and 1
    vlm.behaviour = (n) => (n === 8 ? '429 Too Many Requests' : null);
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.map((c) => c.n)).toEqual([8]); // the single photo needs no request
    expect(r.sceneKeptIds).toEqual([ids[8]]);
    expect(r.sceneUnjudgedIds.sort()).toEqual(ids.slice(0, 8).sort());
    expect(sceneProtectedIds(r).sort()).toEqual([...ids].sort());
  });

  it('a rate-limited batch is not split; its photos are unjudged and kept', async () => {
    const ids = photos(6);
    vlm.behaviour = () => '429 Too Many Requests';
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.map((c) => c.n)).toEqual([6]);
    expect(r.sceneUnjudgedIds.sort()).toEqual(ids.sort());
    expect(r.totalTrashed).toBe(0);
  });
});
