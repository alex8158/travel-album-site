// Seam review (round 49): a second scene-dedup pass over the survivors, across batch boundaries,
// split boundaries and halves that timed out. VLM, ML service, hashing, resize, storage and the
// debug report are mocked; the mock VLM decides from a scene label per file name.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../../../database';
type Reply = Array<{ index: number; decision: 'keep' | 'trash'; reason?: string; sameAs?: number }>;
const vlm = vi.hoisted(() => ({
  calls: [] as string[][],
  scene: {} as Record<string, string>,
  /** Returns an error message to throw, or null. */
  fail: (_files: string[], _call: number): string | null => null,
  /** Optional explicit reply for a call. */
  reply: (_files: string[], _call: number): Reply | null => null,
}));
vi.mock('../vlmClient', () => ({
  isVLMAvailable: () => true,
  callVLM: vi.fn(async ({ images }: { images: Array<{ base64: string }> }) => {
    const files = images.map((im) => im.base64.split('/').pop()!.replace('.jpg', ''));
    vlm.calls.push(files);
    const call = vlm.calls.length;
    const err = vlm.fail(files, call);
    if (err) throw new Error(err);
    const decisions = vlm.reply(files, call) ?? files.map((f, i) => {
      const first = files.findIndex((g) => vlm.scene[g] != null && vlm.scene[g] === vlm.scene[f]);
      return first !== -1 && first < i ? { index: i, decision: 'trash' as const, reason: 'scene_redundant', sameAs: first } : { index: i, decision: 'keep' as const };
    });
    return { text: JSON.stringify({ decisions }), provider: 'mock', model: 'm', usage: { inputTokens: 10 * files.length, outputTokens: 5 } };
  }),
}));
vi.mock('../../mlQualityService', () => ({ isMLServiceAvailable: async () => false, extractEmbeddings: vi.fn() }));
vi.mock('../../dedupEngine', () => ({ computeHash: vi.fn(async () => { throw new Error('no hash'); }), computePHash: vi.fn(async () => { throw new Error('no hash'); }), hammingDistance: () => 64 }));
vi.mock('../../bedrockClient', () => ({ resizeForAnalysis: vi.fn(async (p: string) => p) }));
vi.mock('../../../storage/factory', () => ({ getStorageProvider: () => ({ downloadToTemp: async (p: string) => `/tmp/${p}` }) }));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/scene-dedup.json') }));
import { runSceneDedup, planSeamWindows, acceptSeamDecisions, sceneProtectedIds } from '../sceneDedup';
import { writeDebugReport } from '../debugReportWriter';
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
describe('planSeamWindows', () => {
  it('two judged parts of 4 → one window across the seam', () => {
    expect(planSeamWindows([0, 0, 0, 0, 1, 1, 1, 1], [true, true], 8)).toEqual([range(0, 8)]);
  });
  it('cuts only between photos the first pass already compared; a window inside one judged part is not sent', () => {
    const unitOf = [...Array(6).fill(0), ...Array(6).fill(1), ...Array(6).fill(2)];
    expect(planSeamWindows(unitOf, [true, true, true], 8)).toEqual([range(0, 8), range(8, 15)]);
  });
  it('a lone judged part needs no request; a lone unjudged part of 2+ does', () => {
    expect(planSeamWindows([0, 0, 0, 0], [true], 8)).toEqual([]);
    expect(planSeamWindows([0, 0, 0, 0], [false], 8)).toEqual([range(0, 4)]);
  });
  it('keeps an unjudged part whole when a cut inside a judged part is possible', () => {
    const unitOf = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
    expect(planSeamWindows(unitOf, [true, false], 8)).toEqual([range(3, 10)]);
  });
});
describe('acceptSeamDecisions', () => {
  const keep = (i: number) => ({ candidateIndex: i, decision: 'keep' as const, reason: null });
  const trash = (i: number, sameAs: number | null) => ({ candidateIndex: i, decision: 'trash' as const, reason: 'scene_redundant' as const, sameAs });
  it('accepts a duplicate of a kept photo from another part, or from the same unjudged part', () => {
    expect(acceptSeamDecisions([0, 1], [true, true], [keep(0), trash(1, 0)])[1]).toEqual({ trash: true, sameAs: 0 });
    expect(acceptSeamDecisions([0, 0], [false], [keep(0), trash(1, 0)])[1]).toEqual({ trash: true, sameAs: 0 });
  });
  it('refuses a trash without sameAs, a sameAs that is not kept, and a pair the first pass already judged', () => {
    expect(acceptSeamDecisions([0, 1], [true, true], [keep(0), trash(1, null)])[1].refused).toBe('no_same_as');
    expect(acceptSeamDecisions([0, 1, 2], [true, true, true], [keep(0), trash(1, 0), trash(2, 1)])[2].refused).toBe('same_as_not_kept');
    expect(acceptSeamDecisions([0, 0], [true], [keep(0), trash(1, 0)])[1].refused).toBe('already_compared');
  });
});
describe('runSceneDedup seam review', () => {
  let tripId: string;
  beforeEach(() => {
    vlm.calls = []; vlm.scene = {}; vlm.fail = () => null; vlm.reply = () => null;
    tripId = `ssr-${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, 't', ?, ?)`).run(tripId, now, now);
  });
  afterEach(() => { getDb().prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId); getDb().prepare('DELETE FROM trips WHERE id = ?').run(tripId); closeDb(); });
  function photos(n: number): string[] {
    const ids: string[] = []; const t = Date.now();
    for (let i = 0; i < n; i++) { const id = uuidv4(); ids.push(id);
      getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at, sharpness_score) VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, 'active', ?, ?)`)
        .run(id, tripId, `${tripId}/p${i}.jpg`, `p${i}.jpg`, new Date(t + i * 1000).toISOString(), 300 + i); }
    return ids;
  }
  const row = (id: string) => getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id) as { status: string; trashed_reason: string | null };
  it('a burst cut by the batch boundary is compared and reduced to one photo', async () => {
    const ids = photos(10); // batches p0–p7 and p8–p9
    vlm.scene = { p7: 'eel', p8: 'eel' };
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.slice(0, 2).sort((x, y) => y.length - x.length)).toEqual([range(0, 8).map((i) => `p${i}`), ['p8', 'p9']]); // first pass, concurrent
    expect(vlm.calls[2]).toEqual(range(4, 10).map((i) => `p${i}`)); // seam window: half of batch 1 + batch 2
    expect(row(ids[8])).toEqual({ status: 'trashed', trashed_reason: 'scene_redundant' });
    expect(row(ids[7]).status).toBe('active');
    expect(r.totalTrashed).toBe(1);
    expect(r.seamReview).toMatchObject({ windows: 1, requests: 1, trashed: 1, refused: 0 });
    expect(r.sceneKeptIds).toContain(ids[7]);
    expect(r.sceneKeptIds).not.toContain(ids[8]);
    const groups = vi.mocked(writeDebugReport).mock.calls.at(-1)![2] as Array<{ groupId: string; groupType: string }>;
    expect(groups.map((g) => g.groupType)).toEqual(['judged', 'judged', 'seam-judged']);
  });
  it('a half that timed out gets one more chance together with the other half; judged photos leave the unjudged list', async () => {
    const ids = photos(8);
    vlm.scene = { p3: 'slug', p5: 'slug' };
    vlm.fail = (files, call) => (call === 1 || call === 3 ? 'Request timed out.' : null); // full batch, then the second half
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.map((c) => c.length)).toEqual([8, 4, 4, 8]);
    expect(row(ids[5]).status).toBe('trashed');
    expect(r.sceneUnjudgedIds).toEqual([]);
    expect(r.sceneKeptIds.sort()).toEqual(ids.filter((_, i) => i !== 5).sort());
    expect(r.seamReview).toMatchObject({ windows: 1, requests: 1, trashed: 1, newlyJudged: 4 });
  });
  it('a seam window that fails again keeps its photos unjudged and protected; no third attempt', async () => {
    const ids = photos(8);
    vlm.scene = { p3: 'slug', p5: 'slug' };
    vlm.fail = (files, call) => (call === 2 ? null : 'Request timed out.'); // only the first half is ever judged
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.map((c) => c.length)).toEqual([8, 4, 4, 8, 4, 4]);
    expect(ids.every((id) => row(id).status === 'active')).toBe(true);
    expect(r.sceneUnjudgedIds.sort()).toEqual(ids.slice(4).sort());
    expect(sceneProtectedIds(r).sort()).toEqual([...ids].sort());
  });
  it('does not overturn a first-pass "different scenes" verdict and builds no chains', async () => {
    const ids = photos(10); // p6, p7 judged different in the first pass (no scene labels)
    vlm.reply = (files, call) => (call === 3
      ? files.map((f, i) => (f === 'p7' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p6') }
        : f === 'p8' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p7') }
        : { index: i, decision: 'keep' }))
      : null);
    const r = await runSceneDedup(tripId);
    expect(vlm.calls[2]).toEqual(range(4, 10).map((i) => `p${i}`)); // half of the first batch gives context
    // p7 → p6: both in the same judged first-pass batch, which kept them apart → refused;
    // p8 → p7: p7 is itself marked trash in the same reply (a chain) → refused
    expect(ids.every((id) => row(id).status === 'active')).toBe(true);
    expect(r.seamReview).toMatchObject({ trashed: 0, refused: 2 });
  });
  it('a rate-limited first-pass batch is not sent again by the seam review', async () => {
    const ids = photos(6);
    vlm.fail = () => '429 Too Many Requests';
    const r = await runSceneDedup(tripId);
    expect(vlm.calls.length).toBe(1);
    expect(r.seamReview).toMatchObject({ windows: 0, requests: 0 });
    expect(r.sceneUnjudgedIds.sort()).toEqual(ids.sort());
  });
});
