/**
 * Photo category bookkeeping (2026-12, user ruling "分类 + 未分类").
 *
 * media_items.category holds the category; this module adds where it came from,
 * stored as a media_tags row `category_source:<source>` (no schema change):
 *   clip        — Python CLIP (analyze.py)
 *   rekognition — AWS Rekognition labels
 *   qwen        — the VLM in the AI review request
 *   manual      — the user changed it (highest priority, never overwritten)
 *
 * 'unclassified' means no valid category was obtained (classifier unavailable,
 * request failed or timed out, reply without a category, photo never reviewed).
 * It is a value of media_items.category, not NULL, because NULL already means
 * "not processed yet" in the gallery.
 *
 * Records written before this module have no source tag. A user change made then
 * is recognised because the pipeline's own `category:<value>` tag no longer
 * matches media_items.category.
 */
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';

export const REAL_CATEGORIES = ['people', 'animal', 'landscape', 'other'] as const;
export type RealCategory = (typeof REAL_CATEGORIES)[number];
export const UNCLASSIFIED = 'unclassified' as const;
export type StoredCategory = RealCategory | typeof UNCLASSIFIED;
export type CategorySource = 'clip' | 'rekognition' | 'qwen' | 'manual';

const SOURCE_PREFIX = 'category_source:';

export function isRealCategory(c: unknown): c is RealCategory {
  return typeof c === 'string' && (REAL_CATEGORIES as readonly string[]).includes(c);
}

export interface CategoryState {
  category: string | null;
  /** Value of the pipeline-written `category:<value>` tag, if any. */
  pipelineTag: string | null;
  source: CategorySource | null;
  /** True when the user set the category (explicit tag, or a legacy edit detected by tag mismatch). */
  manual: boolean;
}

export function readCategoryState(db: Database.Database, mediaId: string): CategoryState {
  const row = db.prepare('SELECT category FROM media_items WHERE id = ?').get(mediaId) as { category: string | null } | undefined;
  const tags = db.prepare(
    "SELECT tag_name FROM media_tags WHERE media_id = ? AND (tag_name LIKE 'category:%' OR tag_name LIKE 'category_source:%')"
  ).all(mediaId) as Array<{ tag_name: string }>;
  const pipelineTag = tags.find((t) => t.tag_name.startsWith('category:'))?.tag_name.slice('category:'.length) ?? null;
  const source = (tags.find((t) => t.tag_name.startsWith(SOURCE_PREFIX))?.tag_name.slice(SOURCE_PREFIX.length) ?? null) as CategorySource | null;
  const category = row?.category ?? null;
  const legacyManual = source === null && pipelineTag !== null && category !== null && isRealCategory(category) && category !== pipelineTag;
  return { category, pipelineTag, source, manual: source === 'manual' || legacyManual };
}

export function setCategorySource(db: Database.Database, mediaId: string, source: CategorySource | null): void {
  db.prepare("DELETE FROM media_tags WHERE media_id = ? AND tag_name LIKE 'category_source:%'").run(mediaId);
  if (source) {
    db.prepare('INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, ?, ?)')
      .run(uuidv4(), mediaId, SOURCE_PREFIX + source, new Date().toISOString());
  }
}

function setPipelineTag(db: Database.Database, mediaId: string, category: string): void {
  db.prepare("DELETE FROM media_tags WHERE media_id = ? AND tag_name LIKE 'category:%'").run(mediaId);
  db.prepare('INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, ?, ?)')
    .run(uuidv4(), mediaId, 'category:' + category, new Date().toISOString());
}

/** The user changed the category: store it and mark it manual. */
export function setManualCategory(db: Database.Database, mediaId: string, category: RealCategory): void {
  db.prepare('UPDATE media_items SET category = ? WHERE id = ?').run(category, mediaId);
  setCategorySource(db, mediaId, 'manual');
}

/**
 * Category the pipeline's write stage should store, given what the classify stage
 * produced. Manual categories are kept; an 'unclassified' result does not replace
 * a valid category that a classifier or the VLM produced earlier.
 */
export function resolveWrittenCategory(
  state: CategoryState,
  produced: StoredCategory,
  producedSource: 'clip' | 'rekognition' | null,
): { category: string; source: CategorySource | null; changed: boolean } {
  if (state.manual) return { category: state.category as string, source: 'manual', changed: false };
  if (produced === UNCLASSIFIED && state.source !== null && isRealCategory(state.category)) {
    return { category: state.category, source: state.source, changed: false };
  }
  return { category: produced, source: produced === UNCLASSIFIED ? null : producedSource, changed: true };
}

/**
 * Apply the category the VLM gave in the AI review. Skipped for manual categories
 * and for valid CLIP / Rekognition results (they take priority). Returns true when written.
 */
export function applyVlmCategory(db: Database.Database, mediaId: string, category: RealCategory): boolean {
  const state = readCategoryState(db, mediaId);
  if (state.manual) return false;
  if ((state.source === 'clip' || state.source === 'rekognition') && isRealCategory(state.category)) return false;
  db.prepare('UPDATE media_items SET category = ? WHERE id = ?').run(category, mediaId);
  setPipelineTag(db, mediaId, category);
  setCategorySource(db, mediaId, 'qwen');
  return true;
}

export interface ClassificationStats {
  total: number;
  /** Final category of every image of the trip (active and trashed). */
  byCategory: Record<StoredCategory, number>;
  /** Where the final category came from; 'none' = unclassified. */
  bySource: Record<CategorySource | 'none', number>;
  unclassifiedReasons: {
    /** trashed by the local checks (blur / overexposure) before any review — allowed to stay unclassified */
    trashedBeforeReview: number;
    /** AI review request timed out or failed */
    reviewFailed: number;
    /** reviewed, but the reply had no valid category */
    missingInReply: number;
    /** never reviewed for another reason (e.g. no VLM configured) */
    notReviewed: number;
  };
}

export function summarizeTripCategories(
  db: Database.Database,
  tripId: string,
  info: { unreviewedIds: ReadonlySet<string>; missingIds: ReadonlySet<string> },
): { categoryStats: Record<StoredCategory, number>; classificationStats: ClassificationStats } {
  const rows = db.prepare(
    `SELECT id, category, status, trashed_reason FROM media_items WHERE trip_id = ? AND media_type = 'image'`
  ).all(tripId) as Array<{ id: string; category: string | null; status: string; trashed_reason: string | null }>;
  const zero = (): Record<StoredCategory, number> => ({ people: 0, animal: 0, landscape: 0, other: 0, unclassified: 0 });
  const categoryStats = zero();
  const stats: ClassificationStats = {
    total: rows.length,
    byCategory: zero(),
    bySource: { clip: 0, rekognition: 0, qwen: 0, manual: 0, none: 0 },
    unclassifiedReasons: { trashedBeforeReview: 0, reviewFailed: 0, missingInReply: 0, notReviewed: 0 },
  };
  for (const r of rows) {
    const cat: StoredCategory = isRealCategory(r.category) ? r.category : UNCLASSIFIED;
    stats.byCategory[cat]++;
    if (r.status === 'active') categoryStats[cat]++;
    if (cat === UNCLASSIFIED) {
      stats.bySource.none++;
      const reasons = (r.trashed_reason ?? '').split(',');
      if (r.status === 'trashed' && (reasons.includes('blur') || reasons.includes('overexposure'))) stats.unclassifiedReasons.trashedBeforeReview++;
      else if (info.unreviewedIds.has(r.id)) stats.unclassifiedReasons.reviewFailed++;
      else if (info.missingIds.has(r.id)) stats.unclassifiedReasons.missingInReply++;
      else stats.unclassifiedReasons.notReviewed++;
    } else {
      const state = readCategoryState(db, r.id);
      stats.bySource[state.manual ? 'manual' : state.source ?? 'none']++;
    }
  }
  return { categoryStats, classificationStats: stats };
}
