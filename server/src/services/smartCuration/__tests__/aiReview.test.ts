// smart-curation task 11.3 (and the evidence for 11.1): runAIReview batching, conservative fallback when a batch
// fails or cannot be parsed, skip without a VLM provider, and the soft-delete invariant. The VLM, the image
// resize and the debug report are mocked; the database is the per-run test database.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../../../database';

const vlm = vi.hoisted(() => ({ available: true, calls: [] as number[], failSize: -1, garbleSize: -1 }));
vi.mock('../vlmClient', () => ({
  isVLMAvailable: () => vlm.available,
  callVLM: vi.fn(async ({ images }: { images: unknown[] }) => {
    const n = images.length;
    vlm.calls.push(n);
    if (n === vlm.failSize) throw new Error('request timed out');
    if (n === vlm.garbleSize) return { text: 'not json', provider: 'mock', model: 'm' };
    // trash the first photo of every batch as blurry, keep the rest
    const results = Array.from({ length: n }, (_, i) => (i === 0 ? { index: 0, decision: 'trash', reason: 'blurry' } : { index: i, decision: 'keep' }));
    return { text: JSON.stringify({ results }), provider: 'mock', model: 'm' };
  }),
}));
vi.mock('../../bedrockClient', () => ({ resizeForAnalysis: vi.fn(async () => 'base64-image') }));
vi.mock('../../../storage/factory', () => ({ getStorageProvider: () => ({ downloadToTemp: async (p: string) => `/tmp/${p}` }) }));
vi.mock('../debugReportWriter', () => ({ writeDebugReport: vi.fn(async () => '/tmp/ai-review-report.json') }));
import { runAIReview } from '../aiReview';

describe('runAIReview (smart-curation 需求 10)', () => {
  let tripId: string;
  const ids: string[] = [];
  beforeEach(() => {
    vlm.available = true; vlm.calls = []; vlm.failSize = -1; vlm.garbleSize = -1;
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
