// User restore protection (trash-zone 需求 1) through the whole processing pipeline, with mocked
// local measurements and mocked AI replies (no real AI call):
//   - B run: blur (W3), local dedup (W4 via the reducer), AI review (W10), scene dedup (W11)
//   - the user restores those photos → reprocessing keeps them (reopen + every stage), twice
//   - unprotected photos get exactly the B result
//   - a restore that happens while a run is in progress is not undone by that run (database guard)
//   - cancel protection → the next run may trash the photo again; a manual delete stays in the trash
// The highlight evaluation the pipeline starts in the background is mocked here; its protection is
// tested in smartCuration/__tests__/userKeepsStages.test.ts (W12, W14, W15).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
vi.mock('../highlightService', async (orig) => ({
  ...(await orig<typeof import('../highlightService')>()),
  runHighlightEvaluation: vi.fn(async () => ({ highlightCount: 0 })),
}));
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
import { getDb, closeDb } from '../../database';
import { runTripProcessingPipeline } from './runTripProcessingPipeline';
import { addUserKeep, removeUserKeep, isUserKept, detachRestoredFromLegacyGroup } from '../userKeeps';

let trip: string;
const ids: Record<string, string> = {};
const NAMES = ['a.jpg', 'blurry.jpg', 'keeper.jpg', 'dup.jpg', 'aibad.jpg', 'scene0.jpg', 'scene1.jpg', 'b.jpg'];

function setup(): void {
  trip = randomUUID();
  const db = getDb(); const now = new Date().toISOString();
  db.prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(trip, 'keeps', now, now);
  NAMES.forEach((n, i) => {
    ids[n] = randomUUID();
    db.prepare(
      `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at, width, height)
       VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1000, 'active', ?, 100, 100)`,
    ).run(ids[n], trip, `${trip}/originals/${n}`, n, new Date(Date.parse('2026-10-16T16:00:00Z') + i * 60_000).toISOString());
  });
}
function statuses(): Record<string, string> {
  return Object.fromEntries(NAMES.map((n) => {
    const r = getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(ids[n]) as { status: string; trashed_reason: string | null };
    return [n, r.status === 'trashed' ? `trashed:${r.trashed_reason}` : r.status];
  }));
}
/** What PUT /api/media/:id/restore does (the route itself is tested in routes/userKeepsRoutes.test.ts). */
function restore(name: string): void {
  const db = getDb();
  db.transaction(() => {
    const prev = (db.prepare('SELECT trashed_reason FROM media_items WHERE id = ?').get(ids[name]) as { trashed_reason: string | null }).trashed_reason;
    db.prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ?").run(ids[name]);
    addUserKeep(db, { mediaId: ids[name], tripId: trip, userId: 'u', source: 'restore', prevReason: prev });
  })();
}
const run = () => runTripProcessingPipeline(trip);

const B = {
  'a.jpg': 'active', 'blurry.jpg': 'trashed:blur', 'keeper.jpg': 'active', 'dup.jpg': 'trashed:duplicate',
  'aibad.jpg': 'trashed:blurry', 'scene0.jpg': 'active', 'scene1.jpg': 'trashed:scene_redundant', 'b.jpg': 'active',
};

describe('pipeline with user restore protection', () => {
  beforeEach(() => {
    m.blurry = new Set(['blurry.jpg']);
    m.dedup = { keep: 'keeper.jpg', remove: 'dup.jpg' };
    m.aiReviewTrash = new Set(['aibad.jpg']);
    m.sceneTwins = [['scene0.jpg', 'scene1.jpg']];
    m.duringDedup = null;
    m.unreadable = new Set();
    m.existsMode = {};
    m.global = [];
    process.env.AI_REFINEMENT_ENABLED = 'false';
    setup();
  });
  afterEach(() => { delete process.env.AI_REFINEMENT_ENABLED; closeDb(); });

  it('B run without protection: every stage trashes its photo', async () => {
    await run();
    expect(statuses()).toEqual(B);
  });

  it('restored photos survive two reprocessing runs; unprotected photos get the B result', async () => {
    await run();
    expect(statuses()).toEqual(B);
    for (const n of ['blurry.jpg', 'dup.jpg', 'aibad.jpg', 'scene1.jpg']) restore(n);
    for (let pass = 0; pass < 2; pass++) {
      await run();
      expect(statuses()).toEqual(Object.fromEntries(Object.keys(B).map((n) => [n, 'active'])));
    }
    // the measurements are still recorded for the protected blurry photo
    expect(getDb().prepare('SELECT blur_status, sharpness_score FROM media_items WHERE id = ?').get(ids['blurry.jpg'])).toEqual({ blur_status: 'blurry', sharpness_score: 3 });
  });

  it('a protected photo is the keeper for others: its duplicate and scene twin are still trashed against it', async () => {
    m.dedup = { keep: 'keeper.jpg', remove: 'dup.jpg' };
    restore('keeper.jpg'); restore('scene0.jpg'); // protected although never trashed
    await run();
    expect(statuses()).toEqual(B);
  });

  it('two protected photos in one duplicate group and one scene are both kept', async () => {
    await run();
    restore('dup.jpg'); restore('scene1.jpg');
    getDb().prepare("INSERT INTO media_user_keeps (media_id, trip_id, kept_by, source, created_at) VALUES (?, ?, 'u', 'restore', 'x'), (?, ?, 'u', 'restore', 'x')")
      .run(ids['keeper.jpg'], trip, ids['scene0.jpg'], trip);
    await run();
    expect(statuses()).toMatchObject({ 'keeper.jpg': 'active', 'dup.jpg': 'active', 'scene0.jpg': 'active', 'scene1.jpg': 'active' });
  });

  it('a restore while a run is in progress is not undone by that run (decision made before the restore)', async () => {
    await run();
    // next run: blur has already trashed blurry.jpg when the user restores it (during dedup, before write)
    m.duringDedup = () => restore('blurry.jpg');
    await run();
    expect(statuses()['blurry.jpg']).toBe('active');
    expect(isUserKept(getDb(), ids['blurry.jpg'])).toBe(true);
    m.duringDedup = null;
    await run();
    expect(statuses()['blurry.jpg']).toBe('active');
  });

  it('cancel protection: the next run trashes the photo again; a manual delete of a protected photo stays in the trash', async () => {
    await run();
    restore('aibad.jpg'); restore('scene1.jpg');
    await run();
    expect(statuses()).toMatchObject({ 'aibad.jpg': 'active', 'scene1.jpg': 'active' });
    removeUserKeep(getDb(), ids['aibad.jpg']);
    // manual delete as PUT /api/trips/:id/media/trash does it
    getDb().prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'manual' WHERE id = ?").run(ids['scene1.jpg']);
    removeUserKeep(getDb(), ids['scene1.jpg']);
    await run();
    expect(statuses()).toMatchObject({ 'aibad.jpg': 'trashed:blurry', 'scene1.jpg': 'trashed:manual' });
  });

  it('after a rollback window: a protected photo trashed by the old code is reopened and kept by the next run', async () => {
    await run();
    restore('scene1.jpg');
    // B code ignores the table: during a rollback a reprocess trashes it again, the record stays
    getDb().prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'scene_redundant' WHERE id = ?").run(ids['scene1.jpg']);
    await run(); // upgraded code again
    expect(statuses()['scene1.jpg']).toBe('active');
  });

  it('W5: a reopened photo that cannot be read goes back to the trash, unless it is protected', async () => {
    await run();
    restore('scene1.jpg');
    for (const n of ['scene1.jpg', 'dup.jpg']) getDb().prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'scene_redundant' WHERE id = ?").run(ids[n]);
    m.unreadable = new Set(['scene1.jpg', 'dup.jpg']);
    await run();
    expect(statuses()).toMatchObject({ 'dup.jpg': 'trashed:scene_redundant', 'scene1.jpg': 'active' });
    // kept in the album, but marked as a file problem (storage confirms it is gone), not shown as normal
    expect((getDb().prepare('SELECT processing_error e FROM media_items WHERE id = ?').get(ids['scene1.jpg']) as { e: string }).e).toContain('[file:missing]');
  });

  it('file problems of protected photos: kept active and protected, marked missing / read_failed / storage_error; unprotected unchanged (B)', async () => {
    await run();
    for (const n of ['a.jpg', 'keeper.jpg', 'b.jpg']) restore(n); // active photos the user protected earlier
    m.unreadable = new Set(['a.jpg', 'keeper.jpg', 'b.jpg', 'scene0.jpg']);
    m.existsMode = { 'a.jpg': 'no', 'keeper.jpg': 'yes', 'b.jpg': 'throw', 'scene0.jpg': 'no' };
    const warn = vi.spyOn(console, 'warn');
    await run();
    const err = (n: string) => (getDb().prepare('SELECT processing_error e FROM media_items WHERE id = ?').get(ids[n]) as { e: string | null }).e ?? '';
    expect(err('a.jpg')).toContain('[file:missing]');
    expect(err('keeper.jpg')).toContain('[file:read_failed]');
    expect(err('b.jpg')).toContain('[file:storage_error]');
    expect(err('scene0.jpg')).not.toContain('[file:'); // unprotected: B text only
    expect(err('scene0.jpg')).toContain('[download]');
    for (const n of ['a.jpg', 'keeper.jpg', 'b.jpg']) {
      expect(statuses()[n]).toBe('active');
      expect(isUserKept(getDb(), ids[n])).toBe(true);
    }
    expect(statuses()['scene0.jpg']).toBe('active'); // B: an unreadable active photo is not trashed
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('stage=collectInputs'));
    expect(lines.map((l) => /file=(\w+)/.exec(l)![1]).sort()).toEqual(['missing', 'read_failed', 'storage_error']);
    expect(lines.every((l) => l.includes('protected=true') && l.includes(`tripId=${trip}`))).toBe(true);
    warn.mockRestore();
  });

  it('a restored non-default member of a historical duplicate group is listed, stays listed after reprocessing and after cancelling protection; then normal rules apply again', async () => {
    const g = randomUUID();
    getDb().prepare(`INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at) VALUES (?, ?, ?, 2, 'x')`).run(g, trip, ids['keeper.jpg']);
    getDb().prepare('UPDATE media_items SET duplicate_group_id = ? WHERE id IN (?, ?)').run(g, ids['keeper.jpg'], ids['dup.jpg']);
    await run();
    // the B gallery rule: ungrouped photos (plus each group's default)
    const listed = () => (getDb().prepare(`SELECT id FROM media_items WHERE trip_id = ? AND media_type = 'image' AND status = 'active' AND duplicate_group_id IS NULL`).all(trip) as Array<{ id: string }>).map((r) => r.id);
    expect(listed()).not.toContain(ids['dup.jpg']);
    restore('dup.jpg');
    detachRestoredFromLegacyGroup(getDb(), ids['dup.jpg']); // what the restore route does in its transaction
    for (let pass = 0; pass < 2; pass++) {
      await run();
      expect(statuses()['dup.jpg']).toBe('active');
      expect(listed()).toContain(ids['dup.jpg']);
    }
    removeUserKeep(getDb(), ids['dup.jpg']); // cancel protection: still listed
    expect(listed()).toContain(ids['dup.jpg']);
    await run(); // normal rules again: the local check still finds it a duplicate of keeper.jpg
    expect(statuses()['dup.jpg']).toBe('trashed:duplicate');
  });

  describe('dedup relations (trash-zone 需求 2): recorded from the stages, decisions unchanged', () => {
    const links = () => Object.fromEntries((getDb().prepare('SELECT removed_id, keeper_id, keeper_recorded, stage, run_id FROM media_trash_links WHERE trip_id = ?').all(trip) as any[])
      .map((r) => [NAMES.find((n) => ids[n] === r.removed_id), { keeper: r.keeper_id ? NAMES.find((n) => ids[n] === r.keeper_id) : null, recorded: r.keeper_recorded, stage: r.stage, run: r.run_id }]));

    it('B run: local dedup → group keeper, scene dedup → sameAs, global similarity → selected photo or unknown; quality trashes none; one run id', async () => {
      m.global = [['a.jpg', ['b.jpg']]];
      await run();
      expect(statuses()).toEqual({ ...B, 'b.jpg': 'trashed:global_similarity' });
      const l = links();
      expect(Object.keys(l).sort()).toEqual(['b.jpg', 'dup.jpg', 'scene1.jpg']);
      expect(l['dup.jpg']).toMatchObject({ keeper: 'keeper.jpg', recorded: 1, stage: 'local_dedup' });
      expect(l['scene1.jpg']).toMatchObject({ keeper: 'scene0.jpg', recorded: 1, stage: 'scene_dedup' });
      expect(l['b.jpg']).toMatchObject({ keeper: 'a.jpg', recorded: 1, stage: 'global_similarity' });
      expect(new Set(Object.values(l).map((x: any) => x.run)).size).toBe(1);
    });

    it('a global cluster the stage resolved without a selected photo → unknown, not guessed', async () => {
      m.global = [[null, ['b.jpg']]];
      await run();
      expect(links()['b.jpg']).toMatchObject({ keeper: null, recorded: 0, stage: 'global_similarity' });
    });

    it('reprocessing re-judges reopened photos: relations are replaced with the new run id; a restored photo has none', async () => {
      await run();
      const first = links();
      restore('scene1.jpg');
      getDb().prepare('DELETE FROM media_trash_links WHERE removed_id = ?').run(ids['scene1.jpg']); // what the restore route does
      await run();
      const second = links();
      expect(Object.keys(second).sort()).toEqual(['dup.jpg']);
      expect(second['dup.jpg'].keeper).toBe('keeper.jpg');
      expect(second['dup.jpg'].run).not.toBe(first['dup.jpg'].run);
    });

    it('a reopened photo that the new run keeps loses its old relation (a later manual delete shows no dedup relation)', async () => {
      await run();
      expect(links()['dup.jpg']).toBeDefined();
      m.dedup = null; // this time the local check finds no duplicate
      await run();
      expect(statuses()['dup.jpg']).toBe('active');
      expect(links()['dup.jpg']).toBeUndefined();
    });

    it('an unreadable reopened photo goes back to the trash with its old relation (W5)', async () => {
      await run();
      const before = links()['dup.jpg'];
      m.unreadable = new Set(['dup.jpg']);
      await run();
      expect(statuses()['dup.jpg']).toBe('trashed:duplicate');
      expect(links()['dup.jpg']).toEqual(before);
    });

    it('the relations change no decision: statuses with and without relation writes are equal (run twice, compare)', async () => {
      await run();
      const a = statuses();
      getDb().prepare('DELETE FROM media_trash_links WHERE trip_id = ?').run(trip);
      await run();
      expect(statuses()).toEqual(a);
      expect(a).toEqual(B);
    });
  });
});
