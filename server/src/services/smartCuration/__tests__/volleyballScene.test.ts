// Regression (user item 3, 2026-12): "every scene keeps at least one photo after the whole automatic flow".
// test3 case: sceneDedup kept volleyball #06 and trashed its near-twin #07 (scene_redundant); the later highlight
// evaluation then grouped #06 with the boat-beach photo #08 and trashed #06 as "duplicate", so the final album
// had no volleyball photo. Here sceneDedup and the highlight evaluation run for real on generated images; only
// the VLM / LLM replies, the image resize and the ML service are mocked.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { getDb, closeDb } from '../../../database';

const llm = vi.hoisted(() => ({ highlightReply: '', sceneFail: false }));

vi.mock('../vlmClient', async (orig) => ({
  ...(await orig<typeof import('../vlmClient')>()),
  isVLMAvailable: () => true,
  // sceneDedup reply for [#03, #06, #07, #08] in capture order: #07 repeats #06.
  callVLM: vi.fn(async ({ images }: { images: unknown[] }) => {
    if (llm.sceneFail) throw new Error('Request timed out.');
    const decisions = Array.from({ length: images.length }, (_, i) =>
      i === 2 ? { index: i, decision: 'trash', reason: 'scene_redundant' } : { index: i, decision: 'keep' });
    return { text: JSON.stringify({ decisions }), provider: 'mock', model: 'm' };
  }),
}));
vi.mock('../../mlQualityService', async (orig) => ({
  ...(await orig<typeof import('../../mlQualityService')>()),
  isMLServiceAvailable: async () => false,
}));
vi.mock('../../bedrockClient', async (orig) => ({
  ...(await orig<typeof import('../../bedrockClient')>()),
  resizeForAnalysis: vi.fn(async () => 'base64-image'),
}));
vi.mock('../../llmPairReviewer', async (orig) => ({
  ...(await orig<typeof import('../../llmPairReviewer')>()),
  detectConfiguredProviders: () => [{ type: 'dashscope', client: { invokeModel: async () => llm.highlightReply } }],
}));
vi.mock('../../aiImageScreener', async (orig) => ({
  ...(await orig<typeof import('../../aiImageScreener')>()),
  groupBySimilarity: async () => { throw new Error('no ML in test'); }, // → sequential batches
}));
vi.mock('../../highlightTierSelector', () => ({ runTierSelection: vi.fn(async () => ({})) }));
vi.mock('../../../storage/factory', () => ({
  getStorageProvider: () => ({ downloadToTemp: async (p: string) => p }),
}));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/report.json') }));

import { runSceneDedup } from '../sceneDedup';
import { runHighlightEvaluation } from '../../highlightService';

let dir: string;
const files: Record<string, string> = {};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volleyball-'));
  const colours: Record<string, string> = { p03: '#2e7d32', p06: '#1565c0', p07: '#1565c0', p08: '#f9a825' };
  for (const [name, bg] of Object.entries(colours)) {
    files[name] = path.join(dir, `${name}.jpg`);
    await sharp({ create: { width: 96, height: 64, channels: 3, background: bg } }).jpeg().toFile(files[name]);
  }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('volleyball scene keeps a photo through sceneDedup + highlight evaluation', () => {
  let trip: string;
  const id: Record<string, string> = {};
  const status = (k: string) =>
    getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id[k]) as { status: string; trashed_reason: string | null };

  beforeEach(() => {
    trip = randomUUID();
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(trip, 'test3-like', now, now);
    ['p03', 'p06', 'p07', 'p08'].forEach((k, i) => {
      id[k] = randomUUID();
      db.prepare(
        `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status,
           created_at, sharpness_score, blur_status)
         VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, 'active', ?, ?, 'clear')`,
      ).run(id[k], trip, files[k], `${k}.jpg`, new Date(Date.parse('2026-10-16T16:00:00Z') + i * 60_000).toISOString(), 3000 + i);
    });
    // Highlight LLM reply for the active photos [#03, #06, #08]: groups #06 with #08 and keeps #08,
    // and flags the forest path #03 as overexposed (both happened on test3 re-runs).
    llm.highlightReply = JSON.stringify({
      highlights: [{ index: 1, reason: 'beach volleyball game at sunset' }],
      similar_groups: [{ indices: [1, 2], best_index: 2 }],
      overexposed: [0],
    });
    llm.sceneFail = false;
  });
  afterEach(() => closeDb());

  it('with the scene guard from sceneDedup, the final album still has a volleyball photo (#06)', async () => {
    const scene = await runSceneDedup(trip);
    expect(status('p07')).toEqual({ status: 'trashed', trashed_reason: 'scene_redundant' });
    expect(scene.sceneKeptIds).toEqual([id.p03, id.p06, id.p08]);

    await runHighlightEvaluation(trip, { sceneKeptIds: scene.sceneKeptIds });

    expect(status('p06')).toEqual({ status: 'active', trashed_reason: null });
    expect(status('p08').status).toBe('active');
    expect(status('p03')).toEqual({ status: 'active', trashed_reason: null }); // overexposure flag ignored for a representative
    const volleyballLeft = ['p06', 'p07'].filter((k) => status(k).status === 'active');
    expect(volleyballLeft).toEqual(['p06']);
  });

  it('a photo sceneDedup did not judge can still be trashed as a duplicate', async () => {
    const scene = await runSceneDedup(trip);
    await runHighlightEvaluation(trip, { sceneKeptIds: scene.sceneKeptIds.filter((x) => x !== id.p06) });
    expect(status('p06')).toEqual({ status: 'trashed', trashed_reason: 'duplicate' });
  });

  it('without the guard (stand-alone highlight run) the old behaviour remains: #06 is trashed as duplicate', async () => {
    await runSceneDedup(trip);
    await runHighlightEvaluation(trip);
    expect(status('p06')).toEqual({ status: 'trashed', trashed_reason: 'duplicate' });
    expect(status('p03')).toEqual({ status: 'trashed', trashed_reason: 'overexposure' });
  });

  it('a similar group keeps its last photo: the best is not trashed as overexposed after its group went as duplicates', async () => {
    // stand-alone evaluation (no scene guard): group [#03, #06, #07] with best #06, and #06 flagged overexposed
    llm.highlightReply = JSON.stringify({ highlights: [], similar_groups: [{ indices: [0, 1, 2], best_index: 1 }], overexposed: [1] });
    await runHighlightEvaluation(trip);
    expect(status('p03')).toEqual({ status: 'trashed', trashed_reason: 'duplicate' });
    expect(status('p07')).toEqual({ status: 'trashed', trashed_reason: 'duplicate' });
    expect(status('p06')).toEqual({ status: 'active', trashed_reason: null });
    expect(status('p08').status).toBe('active');
  });

  it('photos whose scene could not be judged (scene dedup timed out) are kept and protected later', async () => {
    llm.sceneFail = true;
    const scene = await runSceneDedup(trip);
    expect(scene.sceneUnjudgedIds.sort()).toEqual([id.p03, id.p06, id.p07, id.p08].sort());
    expect(scene.totalTrashed).toBe(0);
    llm.highlightReply = JSON.stringify({ highlights: [], similar_groups: [{ indices: [1, 3], best_index: 3 }], overexposed: [0] });
    await runHighlightEvaluation(trip, { sceneKeptIds: [...scene.sceneKeptIds, ...scene.sceneUnjudgedIds] });
    for (const k of ['p03', 'p06', 'p07', 'p08']) expect(status(k).status).toBe('active');
  });
});
