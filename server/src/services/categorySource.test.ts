// Category bookkeeping (2026-12): manual > CLIP / Rekognition > Qwen; 'unclassified' never replaces a valid category.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { getDb, closeDb } from '../database';
import { readCategoryState, resolveWrittenCategory, applyVlmCategory, setManualCategory, setCategorySource, summarizeTripCategories } from './categorySource';

describe('categorySource', () => {
  let trip: string;
  const add = (category: string | null, opts: { tag?: string; source?: string; status?: string; reason?: string } = {}) => {
    const id = randomUUID(); const db = getDb(); const now = new Date().toISOString();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, category, created_at)
      VALUES (?, ?, ?, 'image', 'image/jpeg', 'f.jpg', 1, ?, ?, ?, ?)`).run(id, trip, `${trip}/${id}.jpg`, opts.status ?? 'active', opts.reason ?? null, category, now);
    if (opts.tag) db.prepare('INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, ?, ?)').run(randomUUID(), id, 'category:' + opts.tag, now);
    if (opts.source) setCategorySource(db, id, opts.source as never);
    return id;
  };
  const cat = (id: string) => (getDb().prepare('SELECT category FROM media_items WHERE id = ?').get(id) as { category: string }).category;
  beforeEach(() => { trip = randomUUID(); const now = new Date().toISOString(); getDb().prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(trip, 'c', now, now); });
  afterEach(() => closeDb());

  it('detects manual categories: explicit tag, or a legacy edit whose category differs from the pipeline tag', () => {
    const db = getDb();
    expect(readCategoryState(db, add('animal', { tag: 'other' })).manual).toBe(true);   // test5 P7240134-style legacy edit
    expect(readCategoryState(db, add('other', { tag: 'other' })).manual).toBe(false);   // old technical fallback
    const m = add('other'); setManualCategory(db, m, 'people');
    expect(readCategoryState(db, m)).toMatchObject({ manual: true, category: 'people', source: 'manual' });
  });

  it('resolveWrittenCategory: manual kept, unclassified keeps a sourced category, otherwise the new result', () => {
    const db = getDb();
    expect(resolveWrittenCategory(readCategoryState(db, add('animal', { tag: 'other' })), 'unclassified', null)).toMatchObject({ category: 'animal', changed: false });
    expect(resolveWrittenCategory(readCategoryState(db, add('people', { tag: 'people', source: 'qwen' })), 'unclassified', null)).toMatchObject({ category: 'people', changed: false });
    expect(resolveWrittenCategory(readCategoryState(db, add('other', { tag: 'other' })), 'unclassified', null)).toMatchObject({ category: 'unclassified', source: null, changed: true });
    expect(resolveWrittenCategory(readCategoryState(db, add('other', { tag: 'other' })), 'animal', 'clip')).toMatchObject({ category: 'animal', source: 'clip', changed: true });
  });

  it('applyVlmCategory: skips manual and CLIP / Rekognition results, writes Qwen otherwise', () => {
    const db = getDb();
    const manual = add('animal', { tag: 'other' });
    const clip = add('landscape', { tag: 'landscape', source: 'clip' });
    const none = add('unclassified', { tag: 'unclassified' });
    expect(applyVlmCategory(db, manual, 'people')).toBe(false);
    expect(applyVlmCategory(db, clip, 'animal')).toBe(false);
    expect(applyVlmCategory(db, none, 'animal')).toBe(true);
    expect([cat(manual), cat(clip), cat(none)]).toEqual(['animal', 'landscape', 'animal']);
    expect(readCategoryState(db, none)).toMatchObject({ source: 'qwen', pipelineTag: 'animal', manual: false });
  });

  it('summarizeTripCategories: counts by category, source and unclassified reason', () => {
    const db = getDb();
    add('animal', { tag: 'animal', source: 'qwen' });
    add('people', { tag: 'other' }); // legacy manual
    const blur = add('unclassified', { status: 'trashed', reason: 'blur' });
    const failed = add('unclassified');
    const missing = add('unclassified');
    add(null);
    const r = summarizeTripCategories(db, trip, { unreviewedIds: new Set([failed]), missingIds: new Set([missing]) });
    expect(r.classificationStats.byCategory).toEqual({ people: 1, animal: 1, landscape: 0, other: 0, unclassified: 4 });
    expect(r.classificationStats.bySource).toEqual({ clip: 0, rekognition: 0, qwen: 1, manual: 1, none: 4 });
    expect(r.classificationStats.unclassifiedReasons).toEqual({ trashedBeforeReview: 1, reviewFailed: 1, missingInReply: 1, notReviewed: 1 });
    expect(r.categoryStats.unclassified).toBe(3); // the blur-trashed one is not active
    void blur;
  });
});
