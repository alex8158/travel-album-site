// Dedup relations (trash-zone 需求 2) written by the AI and post-AI stages — record only. Derived
// from userKeepsStages.test.ts (same mocks). Original header:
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


const links = () => Object.fromEntries((getDb().prepare('SELECT removed_id, keeper_id, keeper_recorded, stage, reason, run_id FROM media_trash_links WHERE trip_id = ?').all(trip) as any[])
  .map((r) => [Object.keys(ids).find((k) => ids[k] === r.removed_id), { keeper: r.keeper_id ? Object.keys(ids).find((k) => ids[k] === r.keeper_id) : null, recorded: r.keeper_recorded, stage: r.stage, reason: r.reason, run: r.run_id }]));

describe('scene dedup relations (W11)', () => {
  it('first pass: the AI\'s sameAs is the kept photo; a trash without sameAs is stored as unknown', async () => {
    album(5);
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) =>
      f === 'p2' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p1') }
      : f === 'p4' ? { index: i, decision: 'trash', reason: 'scene_redundant' }
      : { index: i, decision: 'keep' }) });
    await runSceneDedup(trip, { runId: 'r-1' });
    expect(statuses()).toEqual({ p0: 'active', p1: 'active', p2: 'trashed:scene_redundant', p3: 'active', p4: 'trashed:scene_redundant' });
    expect(links()).toEqual({
      p2: { keeper: 'p1', recorded: 1, stage: 'scene_dedup', reason: 'scene_redundant', run: 'r-1' },
      p4: { keeper: null, recorded: 0, stage: 'scene_dedup', reason: 'scene_redundant', run: 'r-1' },
    });
  });
  it('seam review: the accepted sameAs across the batch boundary is stored with stage scene_seam', async () => {
    album(10);
    ai.vlm = sceneReply({ p7: 'eel', p8: 'eel' });
    await runSceneDedup(trip);
    expect(links()).toEqual({ p8: { keeper: 'p7', recorded: 1, stage: 'scene_seam', reason: 'scene_redundant', run: null } });
  });
  it('A→B→C in one reply: each photo points at the photo the AI named', async () => {
    album(3);
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) =>
      f === 'p0' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p1') }
      : f === 'p1' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p2') }
      : { index: i, decision: 'keep' }) });
    await runSceneDedup(trip);
    expect(links()).toMatchObject({ p0: { keeper: 'p1' }, p1: { keeper: 'p2' } });
  });
  it('a protected photo the AI wanted to trash gets no relation (it is not in the trash); its twin points at it', async () => {
    album(3);
    protect('p2');
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) =>
      f === 'p2' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p1') }
      : f === 'p0' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p2') }
      : { index: i, decision: 'keep' }) });
    await runSceneDedup(trip);
    expect(statuses()).toEqual({ p0: 'trashed:scene_redundant', p1: 'active', p2: 'active' });
    expect(links()).toEqual({ p0: { keeper: 'p2', recorded: 1, stage: 'scene_dedup', reason: 'scene_redundant', run: null } });
  });
});

describe('a failed relation write (round 58 ruling 2)', () => {
  it('undoes only that photo\'s trash: it stays in the album, no "unknown" row, an error is logged; the others are unaffected', async () => {
    album(4);
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) =>
      f === 'p2' || f === 'p3' ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: files.indexOf('p1') } : { index: i, decision: 'keep' }) });
    getDb().exec(`CREATE TEMP TRIGGER links_fail_p3 BEFORE INSERT ON media_trash_links WHEN NEW.removed_id = '${ids.p3}' BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    const err = vi.spyOn(console, 'error');
    try {
      await runSceneDedup(trip);
    } finally { getDb().exec('DROP TRIGGER IF EXISTS temp.links_fail_p3'); }
    expect(statuses()).toEqual({ p0: 'active', p1: 'active', p2: 'trashed:scene_redundant', p3: 'active' });
    expect(Object.keys(links())).toEqual(['p2']);
    const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relation write failed'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`mediaId=${ids.p3}`);
    expect(lines[0]).toContain('the photo stays in the album');
    err.mockRestore();
  });
});

describe('survivor dedup and highlight relations (W12, W14); quality reasons get none (W10, W9, W15)', () => {
  it('W12: the cluster keeper', async () => {
    album(3, (i) => (i < 2 ? [1, 0, 0] : [0, 1, 0]));
    await runSurvivorDedup(trip, { runId: 'r-2' });
    expect(links()).toEqual({ p0: { keeper: 'p1', recorded: 1, stage: 'survivor_dedup', reason: 'global_similarity_after_vlm', run: 'r-2' } });
  });
  it('W14: the similar group\'s best photo; W15 overexposure: no relation', async () => {
    album(4);
    ai.highlightReply = JSON.stringify({ highlights: [], similar_groups: [{ indices: [0, 1, 2], best_index: 1 }], overexposed: [3] });
    await runHighlightEvaluation(trip, { runId: 'r-3' });
    expect(statuses()).toEqual({ p0: 'trashed:duplicate', p1: 'active', p2: 'trashed:duplicate', p3: 'trashed:overexposure' });
    expect(links()).toEqual({
      p0: { keeper: 'p1', recorded: 1, stage: 'highlight_similar_group', reason: 'duplicate', run: 'r-3' },
      p2: { keeper: 'p1', recorded: 1, stage: 'highlight_similar_group', reason: 'duplicate', run: 'r-3' },
    });
  });
  it('W10 AI review and W9 AI refinement trash for quality: no relation', async () => {
    album(3);
    ai.vlm = (files, prompt) => JSON.stringify(/results|index/.test(prompt) && files.length > 1
      ? { results: files.map((f, i) => (f === 'p0' ? { index: i, decision: 'trash', reason: 'blurry' } : { index: i, decision: 'keep' })) }
      : { decision: files[0] === 'p1' ? 'trash' : 'keep', trashReason: 'blurry', brightness: 0, contrast: 0, saturation: 0 });
    await runAIReview(trip);
    await runAiRefinement(trip);
    expect(statuses().p0).toBe('trashed:blurry');
    expect(links()).toEqual({});
  });
});

describe('legacy paths (not called by the B pipeline): W13, W16', () => {
  it('W13 exact duplicate: the group\'s one kept photo', async () => {
    album(3);
    ai.grouping = (c) => ({ groups: [{ groupId: 'g1', groupType: 'exact_duplicate', similaritySource: 'phash', maxSimilarity: 1, candidates: c.filter((x) => x.originalFilename !== 'p2.jpg') }], ungrouped: c.filter((x) => x.originalFilename === 'p2.jpg') });
    ai.bestName = 'p1.jpg';
    await runSmartCuration(trip);
    expect(links()).toEqual({ p0: { keeper: 'p1', recorded: 1, stage: 'smart_curation', reason: 'exact_duplicate', run: null } });
  });
  it('W16 AI final dedup names no kept photo: unknown', async () => {
    album(3);
    ai.vlm = (files) => JSON.stringify({ decisions: files.map((f, i) => (f === 'p0' ? { index: i, decision: 'keep' } : { index: i, decision: 'trash', reason: 'scene_redundant' })) });
    await runAIFinalDedup(trip);
    expect(links()).toEqual({
      p1: { keeper: null, recorded: 0, stage: 'ai_final_dedup', reason: 'scene_redundant', run: null },
      p2: { keeper: null, recorded: 0, stage: 'ai_final_dedup', reason: 'scene_redundant', run: null },
    });
  });
});
