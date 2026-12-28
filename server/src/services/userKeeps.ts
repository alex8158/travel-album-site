/**
 * User restore protection ("我比较重视", trash-zone 需求 1).
 *
 * A photo the user restored from the trash zone gets a `media_user_keeps` row. No
 * automatic step (blur / overexposure, local dedup, global similarity, AI review,
 * scene dedup, AI refinement, highlight similar groups, survivor dedup) may trash it
 * again. Protection only removes trash decisions about the protected photo itself;
 * it never trashes another photo, and a protected photo can still be the kept photo
 * of other duplicates. The user may cancel the protection or delete the photo by hand
 * (a manual delete also cancels it).
 *
 * Two layers:
 *  - business logic: each step loads `loadUserKeptIds()` once and turns a trash
 *    decision about a protected photo into keep (logged as `userKept overridden=N`);
 *  - database: every automatic `SET status = 'trashed'` carries `NOT_USER_KEPT_SQL`,
 *    so a photo restored while a run is in progress is not trashed by a decision
 *    that was made before the restore.
 */
import type Database from 'better-sqlite3';

/** Guard for automatic trash statements on `media_items` (the row's own `id`). */
export const NOT_USER_KEPT_SQL = 'id NOT IN (SELECT media_id FROM media_user_keeps)';

/** SQL expression that is 1 when the row being updated is protected. */
export const IS_USER_KEPT_SQL = 'id IN (SELECT media_id FROM media_user_keeps)';

/**
 * Gallery listing condition (trash-zone 需求 1 AC 15): an active image is listed when it is in no
 * duplicate group (B rule), or when the user restored it although it is a non-default member of a
 * historical duplicate group (B lists only the group's default image, so a restored member would
 * stay hidden). `alias` is the media_items alias of the query ('' for none).
 */
export function listedImageSql(alias: string): string {
  const a = alias ? `${alias}.` : '';
  return `(${a}duplicate_group_id IS NULL OR (${a}id IN (SELECT media_id FROM media_user_keeps)` +
    ` AND ${a}id NOT IN (SELECT default_image_id FROM duplicate_groups WHERE default_image_id IS NOT NULL)))`;
}

export type UserKeepSource = 'restore' | 'batch_restore' | 'manual_protect';

export function loadUserKeptIds(db: Database.Database, tripId: string): Set<string> {
  const rows = db.prepare('SELECT media_id FROM media_user_keeps WHERE trip_id = ?').all(tripId) as Array<{ media_id: string }>;
  return new Set(rows.map((r) => r.media_id));
}

export function isUserKept(db: Database.Database, mediaId: string): boolean {
  return db.prepare('SELECT 1 FROM media_user_keeps WHERE media_id = ?').get(mediaId) !== undefined;
}

/** Record protection; an existing record is kept unchanged (first restore wins). Returns true when a row was added. */
export function addUserKeep(
  db: Database.Database,
  keep: { mediaId: string; tripId: string; userId: string; source: UserKeepSource; prevReason: string | null },
): boolean {
  const info = db.prepare(
    `INSERT INTO media_user_keeps (media_id, trip_id, kept_by, source, prev_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(media_id) DO NOTHING`
  ).run(keep.mediaId, keep.tripId, keep.userId, keep.source, keep.prevReason, new Date().toISOString());
  return info.changes > 0;
}

/** Cancel protection. Returns true when the photo was protected. */
export function removeUserKeep(db: Database.Database, mediaId: string): boolean {
  return db.prepare('DELETE FROM media_user_keeps WHERE media_id = ?').run(mediaId).changes > 0;
}

/** Log line for a step that ignored trash decisions about protected photos. */
export function logUserKeptOverride(stage: string, tripId: string, protectedCount: number, overriddenIds: string[]): void {
  if (overriddenIds.length === 0) return;
  console.log(
    `[userKeeps] tripId=${tripId} stage=${stage} userKept=${protectedCount} overridden=${overriddenIds.length} ` +
    `mediaIds=${overriddenIds.slice(0, 20).join(',')}${overriddenIds.length > 20 ? ',…' : ''}`
  );
}

/**
 * Turn trash decisions about protected photos into keep, in place. Returns the ids that
 * were changed. Works on any decision list with `{ mediaId, decision, reason }`.
 */
export function overrideUserKeptTrash<T extends { mediaId: string; decision: string; reason: unknown }>(
  decisions: T[],
  userKept: ReadonlySet<string>,
): string[] {
  const changed: string[] = [];
  for (const d of decisions) {
    if (d.decision === 'trash' && userKept.has(d.mediaId)) {
      (d as { decision: string }).decision = 'keep';
      (d as { reason: unknown }).reason = null;
      changed.push(d.mediaId);
    }
  }
  return changed;
}
