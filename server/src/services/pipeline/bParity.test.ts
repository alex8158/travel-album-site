// B parity (round 57): the same album, mocks and AI replies run on B (31f18c0), on feat/user-keeps and
// on feat/trash-links; the final status and reason of every photo is written to PARITY_OUT and the
// files are compared outside the test. Only APIs that exist in B are used, except that
// PARITY_PROTECT (new branches only) inserts protection records before the second run.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
const m = vi.hoisted(() => ({
  blurry: new Set<string>(),
  dedup: null as null | { keep: string; remove: string },
  aiReviewTrash: new Set<string>(),
  sceneTwins: [] as Array<[string, string]>, // [kept, trashed]
  duringDedup: null as null | (() => void),
  unreadable: new Set<string>(),
  existsMode: {} as Record<string, 'yes' | 'no' | 'throw'>,
  /** global similarity clusters by file name: [selected or null, trashed[]] */
  global: [] as Array<[string | null, string[]]>,
  highlightNow: false,
  highlightReply: '',
}));

vi.mock('../../storage/factory', () => ({
  getStorageProvider: () => ({
    downloadToTemp: async (p: string) => { if (m.unreadable.has(p.split('/').pop()!)) throw new Error('file missing'); return p; },
    save: async () => undefined,
    exists: async (p: string) => {
      const mode = m.existsMode[p.split('/').pop()!] ?? 'no';
      if (mode === 'throw') throw new Error('storage timeout');
      return mode === 'yes';
    },
  }),
}));
vi.mock('../videoAnalyzer', () => ({ analyzeVideo: vi.fn() }));
vi.mock('../videoEditor', () => ({ editVideo: vi.fn() }));
vi.mock('../blackFrameDetector', () => ({ detectBlackFrames: vi.fn() }));
vi.mock('../junkClipDetector', () => ({ detectJunkClip: vi.fn() }));
vi.mock('../multiVersionGenerator', () => ({ generateVersions: vi.fn(), DEFAULT_PROFILES: {} }));
vi.mock('../imageAnalyzer', () => ({ analyzeTrip: vi.fn(async () => undefined) }));
vi.mock('../imageOptimizer', () => ({ optimizeTrip: vi.fn(async () => []) }));
vi.mock('../thumbnailGenerator', () => ({ generateThumbnailsForTrip: vi.fn(async () => undefined), generateVideoThumbnail: vi.fn() }));
vi.mock('../coverSelector', () => ({ selectCoverImage: vi.fn(async () => null) }));
vi.mock('../pythonAnalyzer', () => ({ isPythonAvailable: () => false, getPythonUnavailableReason: () => 'mocked', analyzeImages: vi.fn() }));
vi.mock('../imageClassifier', () => ({ assessClassification: vi.fn(async () => ({ category: 'landscape', categoryScores: null, source: 'fallback' })) }));
vi.mock('../blurDetector', () => ({
  computeSharpness: vi.fn(async () => 100),
  assessBlur: vi.fn(async (p: string) => (m.blurry.has(p.split('/').pop()!)
    ? { sharpnessScore: 3, blurStatus: 'blurry', musiqScore: null, source: 'node' }
    : { sharpnessScore: 300, blurStatus: 'clear', musiqScore: null, source: 'node' })),
}));
vi.mock('../hybridDedupEngine', () => ({
  assessDedup: vi.fn(async (rows: Array<{ id: string; file_path: string }>) => {
    m.duringDedup?.();
    const at = (name: string) => rows.findIndex((r) => r.file_path.endsWith(name));
    const d = m.dedup;
    const keep = d ? at(d.keep) : -1; const remove = d ? at(d.remove) : -1;
    const grouped = keep !== -1 && remove !== -1;
    return {
      confirmedPairs: grouped ? [{ i: keep, j: remove }] : [],
      groups: grouped ? [{ indices: [keep, remove], keepIndex: keep }] : [],
      kept: rows.filter((_, i) => !grouped || i !== remove).map((r) => r.id),
      removed: grouped ? [rows[remove].id] : [],
      skippedIndices: [], skippedReasons: {},
      capabilitiesUsed: { hash: true, clip: false, dinov2: false, llm: false },
      evidenceByPair: [],
    };
  }),
}));
vi.mock('../compilationEngine', () => ({ CompilationEngine: class { autoCompile = vi.fn(async () => ({ success: true })); } }));
vi.mock('../highlightService', async (orig) => {
  const real = await orig<typeof import('../highlightService')>();
  // the pipeline's own background call is skipped; the test runs the real evaluation itself
  return { ...real, runHighlightEvaluation: vi.fn(async (...a: Parameters<typeof real.runHighlightEvaluation>) => (m.highlightNow ? real.runHighlightEvaluation(...a) : { highlightCount: 0 })) };
});
vi.mock('../llmPairReviewer', async (orig) => ({
  ...(await orig<typeof import('../llmPairReviewer')>()),
  detectConfiguredProviders: () => [{ type: 'dashscope', client: { invokeModel: async () => m.highlightReply } }],
}));
vi.mock('../aiImageScreener', async (orig) => ({ ...(await orig<typeof import('../aiImageScreener')>()), groupBySimilarity: async () => { throw new Error('no ML'); } }));
vi.mock('../highlightTierSelector', () => ({ runTierSelection: vi.fn(async () => ({})) }));
vi.mock('../smartCuration/vlmClient', async (orig) => ({
  ...(await orig<typeof import('../smartCuration/vlmClient')>()),
  isVLMAvailable: () => true,
  // One reply serves both AI stages: aiReview reads "results", sceneDedup reads "decisions".
  callVLM: vi.fn(async ({ images }: { images: Array<{ base64: string }> }) => {
    const files = images.map((im) => String(im.base64).split('/').pop()!);
    const results = files.map((f, i) => (m.aiReviewTrash.has(f) ? { index: i, decision: 'trash', reason: 'blurry' } : { index: i, decision: 'keep' }));
    const decisions = files.map((f, i) => {
      const twin = m.sceneTwins.find(([, t]) => t === f);
      const kept = twin ? files.indexOf(twin[0]) : -1;
      return kept !== -1 ? { index: i, decision: 'trash', reason: 'scene_redundant', sameAs: kept } : { index: i, decision: 'keep' };
    });
    return { text: JSON.stringify({ results, decisions }), provider: 'mock', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } };
  }),
}));
vi.mock('../smartCuration/globalSimilarity', async (orig) => ({
  ...(await orig<typeof import('../smartCuration/globalSimilarity')>()),
  runGlobalSimilarity: vi.fn(async (tripId: string) => {
    const { getDb: db } = await import('../../database');
    const idOf = (name: string) => (db().prepare('SELECT id FROM media_items WHERE trip_id = ? AND original_filename = ?').get(tripId, name) as { id: string }).id;
    const clusters = m.global.map(([sel, trashed], i) => ({
      clusterId: `c${i}`, selectedMediaId: sel ? idOf(sel) : null, trashedMediaIds: trashed.map(idOf), keepReasons: [], trashReasons: [],
      selectorSource: sel ? 'local_quality' : 'fallback_keep_all', confidence: 1, maxSimilarity: 0.95, pairEvidence: [], warnings: [],
    }));
    return { clusters, totalPairsFound: 0, embeddingsUsed: true, vlmCallsMade: 0, vlmCallsFailed: 0, localQualityResolved: clusters.length, vlmResolved: 0, fallbackKeptAll: 0 };
  }),
}));
vi.mock('../mlQualityService', async (orig) => ({ ...(await orig<typeof import('../mlQualityService')>()), isMLServiceAvailable: async () => false }));
vi.mock('../dedupEngine', async (orig) => ({
  ...(await orig<typeof import('../dedupEngine')>()),
  computeHash: vi.fn(async () => { throw new Error('no hash'); }),
  computePHash: vi.fn(async () => { throw new Error('no hash'); }),
}));
vi.mock('../bedrockClient', async (orig) => ({ ...(await orig<typeof import('../bedrockClient')>()), resizeForAnalysis: vi.fn(async (p: string) => p) }));
vi.mock('../smartCuration/debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/report.json') }));
vi.mock('fs', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, default: { ...actual, readFileSync: vi.fn().mockReturnValue(Buffer.from('fake')), existsSync: vi.fn().mockReturnValue(true) } };
});

import { randomUUID } from 'crypto';
import { getDb } from '../../database';
import { runTripProcessingPipeline } from './runTripProcessingPipeline';
import { runHighlightEvaluation } from '../highlightService';

const NAMES = ['blurry.jpg', 'keeper.jpg', 'dup.jpg', 'aibad.jpg', 'scene0.jpg', 'scene1.jpg', 'scene2.jpg', 'g1.jpg', 'g2.jpg', 'h1.jpg', 'h2.jpg', 'h3.jpg', 'over.jpg']; // 8 photos stay active after run 1: one highlight batch
describe('B parity album', () => {
  it('runs: process, highlight, user restores (B: plain status change), process again, highlight again', async () => {
    m.blurry = new Set(['blurry.jpg']);
    m.dedup = { keep: 'keeper.jpg', remove: 'dup.jpg' };
    m.aiReviewTrash = new Set(['aibad.jpg']);
    m.sceneTwins = [['scene0.jpg', 'scene1.jpg']];
    m.duringDedup = null; m.unreadable = new Set(); m.existsMode = {};
    m.global = [['g1.jpg', ['g2.jpg']]];
    process.env.AI_REFINEMENT_ENABLED = 'false';
    const trip = randomUUID(); const ids: Record<string, string> = {};
    const db = getDb(); const now = new Date().toISOString();
    db.prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(trip, 'parity', now, now);
    NAMES.forEach((n, i) => { ids[n] = randomUUID(); db.prepare(
      `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at, width, height, sharpness_score, blur_status)
       VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1000, 'active', ?, 100, 100, ?, 'clear')`).run(ids[n], trip, `${trip}/originals/${n}`, n, new Date(Date.parse('2026-10-16T16:00:00Z') + i * 60_000).toISOString(), 300 + i); });
    const snap = () => Object.fromEntries(NAMES.map((n) => { const r = db.prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(ids[n]) as any; return [n, `${r.status}:${r.trashed_reason ?? ''}`]; }));
    const highlight = async (reply: object) => { m.highlightReply = JSON.stringify(reply); m.highlightNow = true; try { await runHighlightEvaluation(trip); } finally { m.highlightNow = false; } };
    const out: Record<string, unknown> = {};
    await runTripProcessingPipeline(trip);
    out.afterRun1 = snap();
    // active photos at this point, in capture order, are the indices the reply refers to
    const active = () => (db.prepare("SELECT original_filename f FROM media_items WHERE trip_id = ? AND status = 'active' ORDER BY created_at").all(trip) as any[]).map((r) => r.f);
    const idx = (n: string) => active().indexOf(n);
    await highlight({ highlights: [], similar_groups: [{ indices: [idx('h1.jpg'), idx('h2.jpg'), idx('h3.jpg')], best_index: idx('h2.jpg') }], overexposed: [idx('over.jpg')] });
    out.afterHighlight1 = snap();
    // the user restores two photos (B: status change only; new code: also protection)
    for (const n of ['scene1.jpg', 'h3.jpg']) db.prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ?").run(ids[n]);
    for (const n of (process.env.PARITY_PROTECT ?? '').split(',').filter(Boolean)) {
      db.prepare("INSERT INTO media_user_keeps (media_id, trip_id, kept_by, source, created_at) VALUES (?, ?, 'u', 'restore', 'x')").run(ids[n], trip);
    }
    await runTripProcessingPipeline(trip);
    out.afterRun2 = snap();
    await highlight({ highlights: [], similar_groups: [{ indices: [idx('h1.jpg'), idx('h2.jpg'), idx('h3.jpg')].filter((i) => i >= 0), best_index: idx('h2.jpg') }], overexposed: [idx('over.jpg')].filter((i) => i >= 0) });
    out.afterHighlight2 = snap();
    if (process.env.PARITY_OUT) fs.writeFileSync(process.env.PARITY_OUT, JSON.stringify(out, null, 1));
    expect(Object.keys(out)).toHaveLength(4);
  });
});
