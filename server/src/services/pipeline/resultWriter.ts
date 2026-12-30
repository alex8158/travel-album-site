import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../../database';
import type { PerImageFinalDecision } from './types';
import { readCategoryState, resolveWrittenCategory, setCategorySource } from '../categorySource';
import { IS_USER_KEPT_SQL } from '../userKeeps';
import { recordTrashLink, type TrashLinkStage } from '../trashLinks';

export interface WriteResult {
  updatedCount: number;
  skippedCount: number;
  error?: string;
}

/**
 * Write final decisions to the database.
 *
 * Processes each decision individually — one bad row doesn't block the rest.
 * Only inserts category tags when UPDATE actually hit a row (changes > 0).
 * Clears orphan duplicate_group_id before writing to avoid FK constraint errors.
 */
export function writeDecisions(
  tripId: string,
  decisions: PerImageFinalDecision[],
  /** trash-zone 需求 2: the photo each dedup-trashed photo was trashed against, as reported by the stage */
  links?: ReadonlyMap<string, { keeperId: string | null; reason: string; stage: TrashLinkStage }>,
  runId?: string | null,
): WriteResult {
  if (decisions.length === 0) {
    return { updatedCount: 0, skippedCount: 0 };
  }

  const db = getDb();

  // Clean orphan duplicate_group_id for this trip to avoid FK constraint errors
  try {
    db.prepare(
      `UPDATE media_items SET duplicate_group_id = NULL
       WHERE trip_id = ? AND duplicate_group_id IS NOT NULL
       AND duplicate_group_id NOT IN (SELECT id FROM duplicate_groups)`
    ).run(tripId);
  } catch (cleanErr) {
    console.warn(`[resultWriter] Failed to clean orphan duplicate_group_id: ${cleanErr}`);
  }

  const updateMediaStmt = db.prepare(`
    UPDATE media_items
    SET blur_status = ?,
        sharpness_score = ?,
        category = ?,
        status = CASE WHEN ${IS_USER_KEPT_SQL} THEN 'active' ELSE ? END,
        trashed_reason = CASE WHEN ${IS_USER_KEPT_SQL} THEN NULL ELSE ? END,
        processing_error = ?
    WHERE id = ? AND trip_id = ?
  `);

  const deleteCategoryTagsStmt = db.prepare(
    "DELETE FROM media_tags WHERE media_id = ? AND tag_name LIKE 'category:%'"
  );

  const insertTagStmt = db.prepare(
    'INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, ?, ?)'
  );

  let count = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  for (const d of decisions) {
    const trashedReason =
      d.trashedReasons.length > 0
        ? d.trashedReasons.join(',')
        : null;

    try {
      // Manual categories win; an 'unclassified' result keeps an earlier valid category.
      const state = readCategoryState(db, d.mediaId);
      const producedSource = d.categorySource === 'python' ? 'clip' : d.categorySource === 'rekognition' ? 'rekognition' : null;
      const written = resolveWrittenCategory(state, d.finalCategory, producedSource);
      const link = d.finalStatus === 'trashed' ? links?.get(d.mediaId) : undefined;
      // the status write and its relation in one transaction (the relation is only stored when
      // the photo really ends up in the trash; a protected photo stays active)
      const result = db.transaction(() => {
        const r = updateMediaStmt.run(
          d.finalBlurStatus,
          d.sharpnessScore,
          written.category,
          d.finalStatus,
          trashedReason,
          d.processingError,
          d.mediaId,
          tripId,
        );
        if (r.changes > 0 && link) recordTrashLink(db, { removedId: d.mediaId, ...link, runId });
        return r;
      })();

      if (result.changes === 0) {
        // Row not found or trip mismatch — skip tag update
        skipped++;
        continue;
      }

      count += result.changes;

      // Safe to update tags — we know the media_item exists. A kept category (manual or
      // earlier valid result) keeps its tags so its origin stays recognisable.
      if (written.changed) {
        deleteCategoryTagsStmt.run(d.mediaId);
        insertTagStmt.run(
          uuidv4(),
          d.mediaId,
          `category:${written.category}`,
          now,
        );
        setCategorySource(db, d.mediaId, written.source);
      } else if (written.source === 'manual' && state.source !== 'manual') {
        setCategorySource(db, d.mediaId, 'manual'); // legacy manual edit: make it explicit
      }
    } catch (perItemErr) {
      if (d.finalStatus === 'trashed' && links?.has(d.mediaId)) {
        console.error(`[trashLinks] tripId=${tripId} mediaId=${d.mediaId} stage=${links.get(d.mediaId)!.stage} relation write failed: the trash was undone and the photo stays in the album (${perItemErr})`);
      }
      console.warn(`[resultWriter] Failed for ${d.mediaId}: ${perItemErr}`);
      skipped++;
    }
  }

  if (skipped > 0) {
    console.warn(`[resultWriter] ${skipped}/${decisions.length} decisions skipped (row not found or FK error)`);
  }

  return { updatedCount: count, skippedCount: skipped };
}
