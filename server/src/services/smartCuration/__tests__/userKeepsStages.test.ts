// User restore protection (trash-zone 需求 1) in the AI and post-AI stages, run for real on
// generated images; only the model replies (VLM / LLM / OpenAI-compatible screening), the ML
// service, hashing, the tier selector and the debug report are mocked. No real AI is called.
//   W8 AI screening, W9 AI refinement, W10 AI review, W11 scene dedup (first pass + seam review),
//   W12 survivor dedup, W13 smart curation (legacy), W14 highlight similar groups,
//   W15 highlight overexposure, W16 AI final dedup (legacy).
// Each case is run once without protection (the B result) and once with it: only the protected
// photo changes, and an unprotected photo of the same group is still trashed against it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { getDb, closeDb } from '../../../database';

const ai = vi.hoisted(() => ({
  /** reply for callVLM, from the file names in the request (resize is mocked to return the path) */
  vlm: (_files: string[], _prompt: string): string => '{}',
  vlmCalls: 0,
  highlightReply: '',
  screeningReply: '',
  grouping: null as null | ((c: Array<{ mediaId: string; originalFilename: string }>) => unknown),
  bestName: '',
}));

vi.mock('../vlmClient', async (orig) => ({
  ...(await orig<typeof import('../vlmClient')>()),
  isVLMAvailable: () => true,
  callVLM: vi.fn(async ({ images, prompt }: { images: Array<{ base64: string }>; prompt: string }) => {
    ai.vlmCalls++;
    const files = (images ?? []).map((im) => path.basename(String(im.base64)).replace('.jpg', ''));
    return { text: ai.vlm(files, prompt), provider: 'mock', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } };
  }),
}));
vi.mock('../../mlQualityService', async (orig) => ({
  ...(await orig<typeof import('../../mlQualityService')>()),
  isMLServiceAvailable: async () => false,
}));
vi.mock('../../dedupEngine', async (orig) => ({
  ...(await orig<typeof import('../../dedupEngine')>()),
  computeHash: vi.fn(async () => { throw new Error('no hash'); }),
  computePHash: vi.fn(async () => { throw new Error('no hash'); }),
}));
vi.mock('../../bedrockClient', async (orig) => ({
  ...(await orig<typeof import('../../bedrockClient')>()),
  resizeForAnalysis: vi.fn(async (p: string) => p),
}));
vi.mock('../../llmPairReviewer', async (orig) => ({
  ...(await orig<typeof import('../../llmPairReviewer')>()),
  detectConfiguredProviders: () => [{ type: 'dashscope', client: { invokeModel: async () => ai.highlightReply } }],
}));
vi.mock('../../aiImageScreener', async (orig) => ({
  ...(await orig<typeof import('../../aiImageScreener')>()),
  groupBySimilarity: async () => { throw new Error('no ML in test'); },
}));
vi.mock('openai', () => ({
  default: class { chat = { completions: { create: async () => ({ choices: [{ message: { content: ai.screeningReply } }] }) } }; },
}));
vi.mock('../similarityGrouper', async (orig) => ({
  ...(await orig<typeof import('../similarityGrouper')>()),
  groupBySimilarity: vi.fn(async (c: any[]) => ai.grouping!(c)),
}));
vi.mock('../technicalQualitySelector', async (orig) => ({
  ...(await orig<typeof import('../technicalQualitySelector')>()),
  selectBestByQuality: vi.fn(async (c: Array<{ originalFilename: string }>) => c.findIndex((x) => x.originalFilename === ai.bestName)),
}));
vi.mock('../../highlightTierSelector', () => ({ runTierSelection: vi.fn(async () => ({})) }));
vi.mock('../../../storage/factory', () => ({
  getStorageProvider: () => ({ downloadToTemp: async (p: string) => p, save: async () => { throw new Error('no storage in test'); } }),
}));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/report.json') }));

import { runAIReview } from '../aiReview';
import { runSceneDedup } from '../sceneDedup';
import { runSurvivorDedup } from '../survivorDedup';
import { runSmartCuration } from '../smartCurationEngine';
import { runAIFinalDedup } from '../aiFinalDedup';
import { runHighlightEvaluation } from '../../highlightService';
import { runAiRefinement } from '../../aiImageOptimizer';
import { runAiScreening } from '../../aiImageScreener';
import { addUserKeep } from '../../userKeeps';

let dir: string;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'userkeeps-stages-'));
  for (let i = 0; i < 12; i++) {
    await sharp({ create: { width: 96, height: 64, channels: 3, background: { r: 20 * i, g: 120, b: 255 - 20 * i } } }).jpeg().toFile(path.join(dir, `p${i}.jpg`));
  }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let trip: string;
let ids: Record<string, string>;
const T0 = Date.parse('2026-10-16T16:00:00Z');
function album(n: number, embedding?: (i: number) => number[] | null): void {
  trip = randomUUID(); ids = {};
  const db = getDb(); const now = new Date().toISOString();
  db.prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(trip, 'keeps', now, now);
  for (let i = 0; i < n; i++) {
    const id = randomUUID(); ids[`p${i}`] = id;
    const e = embedding?.(i);
    db.prepare(
      `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at,
         sharpness_score, quality_score, exposure_score, blur_status, width, height, dinov2_embedding)
       VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1000, 'active', ?, ?, 50, 50, 'clear', 96, 64, ?)`,
    ).run(id, trip, path.join(dir, `p${i}.jpg`), `p${i}.jpg`, new Date(T0 + i * 1000).toISOString(), 3000 + i, e ? JSON.stringify(e) : null);
  }
}
function protect(...names: string[]): void {
  for (const n of names) addUserKeep(getDb(), { mediaId: ids[n], tripId: trip, userId: 'u', source: 'restore', prevReason: 'x' });
}
/** Restore every row of the album to active (between the B run and the protected run). */
function reset(): void {
  getDb().prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE trip_id = ?").run(trip);
}
function statuses(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, id] of Object.entries(ids)) {
    const r = getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id) as { status: string; trashed_reason: string | null };
    out[k] = r.status === 'trashed' ? `trashed:${r.trashed_reason}` : r.status;
  }
  return out;
}
/** Runs the stage on B (no protection), then again with `names` protected; returns both outcomes. */
async function compare(run: () => Promise<unknown>, names: string[]): Promise<{ b: Record<string, string>; kept: Record<string, string> }> {
  await run();
  const b = statuses();
  reset();
  protect(...names);
  await run();
  return { b, kept: statuses() };
}
/** Expected: the B outcome with the protected photos active. */
const withKept = (b: Record<string, string>, names: string[]) => ({ ...b, ...Object.fromEntries(names.map((n) => [n, 'active'])) });

let logSpy: ReturnType<typeof vi.spyOn>;
/** The "[userKeeps] … stage=<stage> … overridden=N" lines (observability: an override is never silent). */
const overrides = (stage: string) => logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[userKeeps]') && l.includes(`stage=${stage} `));
const overriddenCount = (stage: string) => overrides(stage).reduce((n, l) => n + Number(/overridden=(\d+)/.exec(l)![1]), 0);

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log');
  ai.vlm = () => '{}'; ai.vlmCalls = 0; ai.highlightReply = ''; ai.screeningReply = ''; ai.grouping = null; ai.bestName = '';
  process.env.DASHSCOPE_API_KEY = 'test-only';
});
afterEach(() => { logSpy.mockRestore(); delete process.env.DASHSCOPE_API_KEY; closeDb(); });

// Scene replies: a later photo with the same label is trashed "sameAs" the first one.
function sceneReply(scene: Record<string, string>) {
  return (files: string[]) => JSON.stringify({
    decisions: files.map((f, i) => {
      const first = files.findIndex((g) => scene[g] != null && scene[g] === scene[f]);
      return first !== -1 && first < i ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: first } : { index: i, decision: 'keep' };
    }),
  });
}

describe('W10 AI review', () => {
  const reply = (bad: string[]) => (files: string[]) => JSON.stringify({
    results: files.map((f, i) => (bad.includes(f) ? { index: i, decision: 'trash', reason: 'blurry' } : { index: i, decision: 'keep' })),
  });
  it('a protected photo with a trash verdict stays; the other verdicts are applied as in B', async () => {
    album(4);
    ai.vlm = reply(['p0', 'p2']);
    let last: { totalTrashed: number } | undefined;
    const { b, kept } = await compare(async () => { last = await runAIReview(trip); }, ['p2']);
    expect(b).toEqual({ p0: 'trashed:blurry', p1: 'active', p2: 'trashed:blurry', p3: 'active' });
    expect(kept).toEqual(withKept(b, ['p2']));
    expect(last!.totalTrashed).toBe(1);
    expect(overriddenCount('ai_review')).toBe(1);
  });
  it('the protected photo is still sent to the model (reviewed, classified, scored)', async () => {
    album(3);
    protect('p1');
    const seen: string[] = [];
    ai.vlm = (files) => { seen.push(...files); return reply([])(files); };
    await runAIReview(trip);
    expect(seen.sort()).toEqual(['p0', 'p1', 'p2']);
  });
});

describe('W11 scene dedup', () => {
  it('first pass: a protected later twin stays; protecting the kept one changes nothing', async () => {
    album(4);
    ai.vlm = sceneReply({ p1: 'eel', p2: 'eel' });
    const r1 = await compare(() => runSceneDedup(trip), ['p2']);
    expect(r1.b).toEqual({ p0: 'active', p1: 'active', p2: 'trashed:scene_redundant', p3: 'active' });
    expect(r1.kept).toEqual(withKept(r1.b, ['p2']));
    expect(overriddenCount('scene_dedup')).toBe(1);
  });
  it('a protected photo is the kept photo of its scene: the unprotected twin is still trashed against it', async () => {
    album(4);
    protect('p1');
    ai.vlm = sceneReply({ p1: 'eel', p2: 'eel' });
    await runSceneDedup(trip);
    expect(statuses()).toEqual({ p0: 'active', p1: 'active', p2: 'trashed:scene_redundant', p3: 'active' });
  });
  it('several protected photos in one scene are all kept; the unprotected one goes against the first', async () => {
    album(5);
    ai.vlm = sceneReply({ p1: 'eel', p2: 'eel', p3: 'eel', p4: 'eel' });
    const { b, kept } = await compare(() => runSceneDedup(trip), ['p2', 'p4']);
    expect(b).toEqual({ p0: 'active', p1: 'active', p2: 'trashed:scene_redundant', p3: 'trashed:scene_redundant', p4: 'trashed:scene_redundant' });
    expect(kept).toEqual({ p0: 'active', p1: 'active', p2: 'active', p3: 'trashed:scene_redundant', p4: 'active' });
  });
  it('seam review: a protected twin across the batch boundary stays; with the keeper protected the twin still goes', async () => {
    album(10); // first pass p0–p7 and p8–p9, seam review across them
    ai.vlm = sceneReply({ p7: 'eel', p8: 'eel' });
    let last: { totalTrashed: number } | undefined;
    const { b, kept } = await compare(async () => { last = await runSceneDedup(trip); }, ['p8']);
    expect(b.p8).toBe('trashed:scene_redundant');
    expect(kept).toEqual(withKept(b, ['p8']));
    expect(last!.totalTrashed).toBe(0);
    expect(overriddenCount('scene_dedup')).toBe(1); // the seam review's verdict
    reset(); getDb().prepare('DELETE FROM media_user_keeps WHERE trip_id = ?').run(trip);
    protect('p7');
    await runSceneDedup(trip);
    expect(statuses()).toEqual(b);
  });
  it('the result counts and protection lists match the database', async () => {
    album(4);
    protect('p2');
    ai.vlm = sceneReply({ p1: 'eel', p2: 'eel', p3: 'eel' });
    const r = await runSceneDedup(trip);
    expect(r.totalTrashed).toBe(1);
    expect(r.sceneKeptIds.sort()).toEqual([ids.p0, ids.p1, ids.p2].sort());
  });
});

describe('W12 survivor dedup', () => {
  it('a protected near-identical photo stays and is not reported as trashed', async () => {
    album(3, (i) => (i < 2 ? [1, 0, 0] : [0, 1, 0]));
    const { b, kept } = await compare(() => runSurvivorDedup(trip), ['p0']);
    expect(b).toEqual({ p0: 'trashed:global_similarity_after_vlm', p1: 'active', p2: 'active' });
    expect(kept).toEqual(withKept(b, ['p0']));
    reset();
    expect((await runSurvivorDedup(trip)).trashedMediaIds).toEqual([]);
  });
  it('a protected photo keeps its 精华 flag; the cascade only clears photos that were really trashed', async () => {
    album(4, (i) => (i < 3 ? [1, 0, 0] : [0, 1, 0])); // p0, p1, p2 near-identical; p2 is the keeper
    const db = getDb();
    for (const n of ['p0', 'p1']) {
      db.prepare(`INSERT INTO highlight_results (id, trip_id, photo_id, is_highlight, batch_index, evaluated_at, is_highlight_tier) VALUES (?, ?, ?, 1, 0, 'x', 1)`)
        .run(randomUUID(), trip, ids[n]);
    }
    protect('p0');
    await runSurvivorDedup(trip);
    expect(statuses()).toEqual({ p0: 'active', p1: 'trashed:global_similarity_after_vlm', p2: 'active', p3: 'active' });
    const tier = (n: string) => (db.prepare('SELECT is_highlight_tier t FROM highlight_results WHERE photo_id = ?').get(ids[n]) as { t: number }).t;
    expect([tier('p0'), tier('p1')]).toEqual([1, 0]);
    expect(overriddenCount('survivor_dedup')).toBe(1);
  });
  it('the protected photo can be the keeper; two protected photos are both kept', async () => {
    album(3, () => [1, 0, 0]);
    const { b } = await compare(() => runSurvivorDedup(trip), []);
    expect(b).toEqual({ p0: 'trashed:global_similarity_after_vlm', p1: 'trashed:global_similarity_after_vlm', p2: 'active' });
    reset(); protect('p0', 'p1');
    await runSurvivorDedup(trip);
    expect(statuses()).toEqual({ p0: 'active', p1: 'active', p2: 'active' });
  });
});

describe('W14 / W15 highlight evaluation', () => {
  it('W14 similar group: a protected non-best member stays, the other non-best member is trashed', async () => {
    album(4);
    ai.highlightReply = JSON.stringify({ highlights: [], similar_groups: [{ indices: [0, 1, 2], best_index: 1 }], overexposed: [] });
    const { b, kept } = await compare(() => runHighlightEvaluation(trip), ['p2']);
    expect(b).toEqual({ p0: 'trashed:duplicate', p1: 'active', p2: 'trashed:duplicate', p3: 'active' });
    expect(kept).toEqual(withKept(b, ['p2']));
    expect(overriddenCount('highlight_similar_group')).toBe(1);
    // the protected photo is still evaluated for 精选 / 精华 like any other photo
    expect(getDb().prepare('SELECT count(*) n FROM highlight_results WHERE photo_id = ?').get(ids.p2)).toEqual({ n: 1 });
  });
  it('W15 overexposure: a protected flagged photo stays, an unprotected one is trashed', async () => {
    album(4);
    ai.highlightReply = JSON.stringify({ highlights: [], similar_groups: [], overexposed: [0, 3] });
    const { b, kept } = await compare(() => runHighlightEvaluation(trip), ['p3']);
    expect(b).toEqual({ p0: 'trashed:overexposure', p1: 'active', p2: 'active', p3: 'trashed:overexposure' });
    expect(kept).toEqual(withKept(b, ['p3']));
    expect(overriddenCount('highlight_overexposure')).toBe(1);
  });
  it('W12 inside the evaluation: survivor dedup skips the protected photo too', async () => {
    album(3, () => [1, 0, 0]);
    ai.highlightReply = JSON.stringify({ highlights: [], similar_groups: [], overexposed: [] });
    protect('p0', 'p1');
    await runHighlightEvaluation(trip);
    expect(statuses()).toEqual({ p0: 'active', p1: 'active', p2: 'active' });
  });
});

describe('W9 AI refinement', () => {
  it('a protected photo with a trash verdict is kept (and goes on to the keep path); others are trashed', async () => {
    album(3);
    ai.vlm = (files) => JSON.stringify(files[0] === 'p1' || files[0] === 'p2'
      ? { decision: 'trash', trashReason: 'blurry', brightness: 0, contrast: 0, saturation: 0 }
      : { decision: 'keep', brightness: 0, contrast: 0, saturation: 0 });
    const { b, kept } = await compare(() => runAiRefinement(trip), ['p2']);
    expect(b).toEqual({ p0: 'active', p1: 'trashed:blurry', p2: 'trashed:blurry' });
    expect(kept).toEqual(withKept(b, ['p2']));
    expect(overriddenCount('ai_refinement')).toBe(1);
  });
});

describe('W8 AI screening (not called by the B pipeline)', () => {
  it('a protected photo the model wants removed stays; the other is removed', async () => {
    album(3);
    ai.screeningReply = JSON.stringify({ keep: [0], remove: [1, 2], reason: 'similar' });
    const { b, kept } = await compare(() => runAiScreening(trip, { skipGrouping: true } as any), ['p1']);
    expect(b).toEqual({ p0: 'active', p1: 'trashed:ai_screening', p2: 'trashed:ai_screening' });
    expect(kept).toEqual(withKept(b, ['p1']));
    expect(overriddenCount('ai_screening')).toBe(1);
  });
});

describe('W13 smart curation (legacy, not called by the B pipeline)', () => {
  it('an exact duplicate that is protected stays; the best photo is unchanged', async () => {
    album(3);
    ai.grouping = (c) => ({
      groups: [{ groupId: 'g1', groupType: 'exact_duplicate', similaritySource: 'phash', maxSimilarity: 1, candidates: c.filter((x) => x.originalFilename !== 'p2.jpg') }],
      ungrouped: c.filter((x) => x.originalFilename === 'p2.jpg'),
    });
    ai.bestName = 'p1.jpg';
    let last: { totalTrashed: number } | undefined;
    const { b, kept } = await compare(async () => { last = await runSmartCuration(trip); }, ['p0']);
    expect(b).toEqual({ p0: 'trashed:exact_duplicate', p1: 'active', p2: 'active' });
    expect(kept).toEqual(withKept(b, ['p0']));
    expect(last!.totalTrashed).toBe(0);
    expect(overriddenCount('smart_curation')).toBe(1);
  });
});

describe('W16 AI final dedup (legacy, not called by the B pipeline)', () => {
  it('a protected photo the model marks redundant stays', async () => {
    album(3);
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) => (f === 'p0' ? { index: i, decision: 'keep' } : { index: i, decision: 'trash', reason: 'scene_redundant' })) });
    let last: { totalTrashed: number } | undefined;
    const { b, kept } = await compare(async () => { last = await runAIFinalDedup(trip); }, ['p2']);
    expect(b).toEqual({ p0: 'active', p1: 'trashed:scene_redundant', p2: 'trashed:scene_redundant' });
    expect(kept).toEqual(withKept(b, ['p2']));
    expect(last!.totalTrashed).toBe(1);
    expect(overriddenCount('ai_final_dedup')).toBe(1);
  });
});
