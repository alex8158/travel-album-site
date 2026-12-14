// smart-curation task 11.3 (and the evidence for 11.1): runAIReview batching, conservative fallback when a batch
// fails or cannot be parsed, skip without a VLM provider, and the soft-delete invariant. The VLM, the image
// resize and the debug report are mocked; the database is the per-run test database.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../../../database';

const vlm = vi.hoisted(() => ({ available: true, calls: [] as number[], failSize: -1, garbleSize: -1, allTrashSize: -1, failMessage: 'request timed out', prompts: [] as string[], categoryMode: 'none' as 'none' | 'valid' | 'invalid' }));
vi.mock('../vlmClient', () => ({
  isVLMAvailable: () => vlm.available,
  callVLM: vi.fn(async ({ images, prompt }: { images: unknown[]; prompt: string }) => {
    const n = images.length;
    vlm.calls.push(n);
    vlm.prompts.push(prompt);
    if (n === vlm.failSize) throw new Error(vlm.failMessage);
    if (n === vlm.allTrashSize) {
      // every photo trashed; photo 3 has the highest score
      const results = Array.from({ length: n }, (_, i) => ({ index: i, decision: 'trash', reason: 'low_video_value', score: i === 3 ? 6 : 2 }));
      return { text: JSON.stringify({ results }), provider: 'mock', model: 'm' };
    }
    if (n === vlm.garbleSize) return { text: 'not json', provider: 'mock', model: 'm' };
    // trash the first photo of every batch as blurry, keep the rest
    const cat = (i: number) => (vlm.categoryMode === 'valid' ? { category: i % 2 ? 'people' : 'animal' } : vlm.categoryMode === 'invalid' ? { category: 'fish' } : {});
    const results = Array.from({ length: n }, (_, i) => (i === 0 ? { index: 0, decision: 'trash', reason: 'blurry', ...cat(i) } : { index: i, decision: 'keep', ...cat(i) }));
    return { text: JSON.stringify({ results }), provider: 'mock', model: 'm' };
  }),
}));
vi.mock('../../bedrockClient', () => ({ resizeForAnalysis: vi.fn(async () => 'base64-image') }));
vi.mock('../../../storage/factory', () => ({ getStorageProvider: () => ({ downloadToTemp: async (p: string) => `/tmp/${p}` }) }));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/ai-review-report.json') }));
import { runAIReview, buildReviewPrompt, parseReviewResponse, pickKeepForAllTrashBatch } from '../aiReview';

describe('runAIReview (smart-curation 需求 10)', () => {
  let tripId: string;
  const ids: string[] = [];
  beforeEach(() => {
    vlm.available = true; vlm.calls = []; vlm.failSize = -1; vlm.garbleSize = -1; vlm.allTrashSize = -1;
    vlm.failMessage = 'request timed out'; vlm.prompts = []; vlm.categoryMode = 'none';
    const db = getDb(); const now = Date.now();
    tripId = `air-trip-${uuidv4().slice(0, 8)}`;
    db.prepare(`INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, 't', ?, ?)`).run(tripId, new Date(now).toISOString(), new Date(now).toISOString());
    ids.length = 0;
    for (let i = 0; i < 12; i++) {
      const id = uuidv4(); ids.push(id);
      db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at)
        VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, 'active', ?)`).run(id, tripId, `${tripId}/originals/${id}.jpg`, `p${i}.jpg`, new Date(now + i).toISOString());
    }
  });
  afterEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM media_tags WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(tripId);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(tripId);
    closeDb();
  });
  const rows = () => getDb().prepare('SELECT id, status, trashed_reason, file_path FROM media_items WHERE trip_id = ? ORDER BY created_at').all(tripId) as Array<{ id: string; status: string; trashed_reason: string | null; file_path: string }>;

  it('splits 12 photos into batches of 5, 5, 2 and soft-deletes only the trashed ones (file_path unchanged)', async () => {
    const before = rows();
    const r = await runAIReview(tripId);
    expect([...vlm.calls].sort()).toEqual([2, 5, 5]);
    expect(r).toMatchObject({ totalProcessed: 12, totalTrashed: 3, totalKept: 9, vlmCallsMade: 3, vlmCallsFailed: 0 });
    const after = rows();
    const trashed = after.filter((x) => x.status === 'trashed');
    expect(trashed.map((x) => x.id)).toEqual([ids[0], ids[5], ids[10]]);
    expect(trashed.every((x) => x.trashed_reason === 'blurry')).toBe(true);
    expect(after.map((x) => x.file_path)).toEqual(before.map((x) => x.file_path));
  });

  it('a failed batch keeps all its photos and counts vlmCallsFailed', async () => {
    vlm.failSize = 2; // the last batch
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ vlmCallsMade: 2, vlmCallsFailed: 1, totalTrashed: 2 });
    expect(rows().slice(10).every((x) => x.status === 'active')).toBe(true);
  });

  it('a timed-out batch is kept unreviewed and counted separately as 超时未审', async () => {
    vlm.failSize = 2; // the last batch: "request timed out"
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ timedOutCount: 2, failedUnreviewedCount: 0, totalTrashed: 2 });
    expect(r.timedOutMediaIds).toEqual([ids[10], ids[11]]);
  });

  it('a batch failing for another reason is not counted as a timeout', async () => {
    vlm.failSize = 2; vlm.failMessage = 'HTTP 500 upstream error';
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ timedOutCount: 0, failedUnreviewedCount: 2 });
  });

  it('when the VLM wants to trash a whole batch, the best-scored photo is kept for review', async () => {
    vlm.allTrashSize = 5; // both full batches come back all-trash
    const r = await runAIReview(tripId);
    expect(r.keptBestOfAllTrashCount).toBe(2);
    expect(r.keptBestOfAllTrashMediaIds).toEqual([ids[3], ids[8]]);
    const after = rows();
    expect(after[3].status).toBe('active');
    expect(after[8].status).toBe('active');
    expect(after.slice(0, 5).filter((x) => x.status === 'trashed')).toHaveLength(4);
    expect(r.totalTrashed).toBe(8 + 1); // 4 + 4 from the full batches, 1 from the batch of 2
  });

  it('categories from the review reply are stored (source qwen); a manual category is kept', async () => {
    vlm.categoryMode = 'valid';
    const db = getDb();
    db.prepare("UPDATE media_items SET category = 'landscape' WHERE id = ?").run(ids[3]);
    db.prepare("INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, 'category_source:manual', ?)").run(uuidv4(), ids[3], new Date().toISOString());
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ categoriesReturned: 12, categoriesApplied: 11, categoryMissingMediaIds: [] });
    const cats = rows().map((x) => (db.prepare('SELECT category FROM media_items WHERE id = ?').get(x.id) as { category: string }).category);
    expect(cats.slice(0, 5)).toEqual(['animal', 'people', 'animal', 'landscape', 'animal']); // ids[3] manual stays landscape
    const src = db.prepare("SELECT tag_name FROM media_tags WHERE media_id = ? AND tag_name LIKE 'category_source:%'").get(ids[0]) as { tag_name: string };
    expect(src.tag_name).toBe('category_source:qwen');
  });

  it('an invalid or missing category never invalidates the quality decisions', async () => {
    vlm.categoryMode = 'invalid';
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ totalTrashed: 3, vlmCallsFailed: 0, categoriesReturned: 0 });
    expect(r.categoryMissingMediaIds).toHaveLength(12);
  });

  it('the prompt asks for a category by main subject with the diver rules', () => {
    const p = buildReviewPrompt(5);
    expect(p).toMatch(/"category" for its main subject — judge what the photographer meant to show, not the area or number of objects/);
    expect(p).toMatch(/both main subjects of similar importance, choose "people"/);
    expect(p).toMatch(/A hand, fin, other body part or diving gear that only appears by chance does not make a photo "people"/);
    expect(p).toMatch(/Close-ups of a single coral colony, bubble coral or coral polyps, and of sea anemones, feather stars \(crinoids\) or sponges are "animal"/);
    expect(p).toMatch(/An underwater frame without a clear animal subject is "landscape"; do not assume an animal just because the photo is underwater/);
    expect(p).toMatch(/The category never decides keep or trash/);
  });

  it('suspect photos (local blur check) are named in the prompt of their batch', async () => {
    getDb().prepare("UPDATE media_items SET blur_status = 'suspect' WHERE id IN (?, ?)").run(ids[1], ids[7]);
    await runAIReview(tripId);
    const withHint = vlm.prompts.filter((p) => p.includes('SHARPNESS CHECK'));
    expect(withHint).toHaveLength(2);
    expect(withHint.some((p) => p.includes('photo(s) at index 1 with extra care'))).toBe(true);
    expect(withHint.some((p) => p.includes('photo(s) at index 2 with extra care'))).toBe(true);
  });

  it('underwater frames without a clear subject are trashable; the sharpness hint only appears for suspect photos', () => {
    const p = buildReviewPrompt(5);
    expect(p).toMatch(/only shows rock, reef, coral rubble or sand is "low_video_value"/);
    expect(p).toMatch(/NOT a subject, even when they fill the frame/);
    expect(p).toMatch(/too small or unclear to make out/);
    expect(p).not.toMatch(/SHARPNESS CHECK/);
    const hinted = buildReviewPrompt(5, [0, 3]);
    expect(hinted).toMatch(/photo\(s\) at index 0, 3 with extra care/);
    // the low score is only a hint: low texture is not blur, and there is no "keep only if crisp" bias
    expect(hinted).toMatch(/that measure is only a hint/);
    expect(hinted).toMatch(/blue water, sand, smooth skin, wetsuits/);
    expect(hinted).toMatch(/in focus, are its outlines clean \(not soft or doubled\), is there motion smear/);
    expect(hinted).not.toMatch(/Keep it only if/);
  });

  it('the prompt has no trash quota and judges street, game and sunset photos as normal travel photos', () => {
    const p = buildReviewPrompt(5);
    expect(p).toMatch(/Blue water, plain sand, smooth surfaces, a blurred background or little fine texture are NOT signs of blur/);
    expect(p).not.toMatch(/Default bias: TRASH/);
    expect(p).not.toMatch(/trashing 0 photos/);
    expect(p).toMatch(/no quota/);
    expect(p).toMatch(/street/);
    expect(p).toMatch(/sports and games/);
    expect(p).toMatch(/sunset/);
    expect(p).toMatch(/diving rules do not apply to land photos/);
  });

  it('parses the optional score and tolerates its absence', () => {
    const d = parseReviewResponse(JSON.stringify({ results: [{ index: 0, decision: 'keep', score: 8 }, { index: 1, decision: 'trash', reason: 'blurry' }] }), 2);
    expect(d).toEqual([
      { candidateIndex: 0, decision: 'keep', reason: null, score: 8, category: null },
      { candidateIndex: 1, decision: 'trash', reason: 'blurry', score: null, category: null },
    ]);
  });

  it('pickKeepForAllTrashBatch: score first, then local blur score; no pick for single photos or mixed batches', () => {
    const c = (id: string, sharp: number | null) => ({ mediaId: id, filePath: id, originalFilename: id, fileSize: 1, width: 1, height: 1, sharpnessScore: sharp });
    const t = (i: number, score: number | null) => ({ candidateIndex: i, decision: 'trash' as const, reason: 'blurry' as const, score });
    expect(pickKeepForAllTrashBatch([c('a', 100), c('b', 900)], [t(0, 5), t(1, 3)])).toBe(0);
    expect(pickKeepForAllTrashBatch([c('a', 100), c('b', 900)], [t(0, null), t(1, null)])).toBe(1);
    expect(pickKeepForAllTrashBatch([c('a', 100)], [t(0, 5)])).toBeNull();
    expect(pickKeepForAllTrashBatch([c('a', 100), c('b', 900)], [t(0, 5), { candidateIndex: 1, decision: 'keep', reason: null }])).toBeNull();
  });

  it('an unparseable response keeps the whole batch', async () => {
    vlm.garbleSize = 5; // both full batches
    const r = await runAIReview(tripId);
    expect(r).toMatchObject({ vlmCallsFailed: 2, totalTrashed: 1 });
    expect(rows().filter((x) => x.status === 'trashed').map((x) => x.id)).toEqual([ids[10]]);
  });

  it('no VLM provider configured: the stage is skipped and nothing is trashed', async () => {
    vlm.available = false;
    const r = await runAIReview(tripId);
    expect(vlm.calls).toEqual([]);
    expect(r).toMatchObject({ totalTrashed: 0, vlmCallsMade: 0, vlmCallsFailed: 0 });
    expect(rows().every((x) => x.status === 'active')).toBe(true);
  });
});
