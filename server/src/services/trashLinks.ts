/**
 * Dedup relation of trashed photos (trash-zone 需求 2).
 *
 * Each automatic dedup step that moves a photo to the trash records the photo it kept instead,
 * exactly as the step itself determined it (a group's keepIndex, a cluster's selected photo,
 * the AI's "sameAs", a similar group's bestId). When the step gives no such photo the row says
 * so (keeper_recorded = 0). Nothing is inferred from file names, times, order or similarity, and
 * quality reasons (blur, overexposure, AI review / refinement) get no row.
 *
 * The table is a record of what happened: no dedup step reads it.
 */
import type Database from 'better-sqlite3';
import type { FileStatus } from '../helpers/fileStatus';

/** Trash reasons that mean "another photo was kept instead". */
export const DEDUP_REASONS: ReadonlySet<string> = new Set([
  'duplicate', 'global_similarity', 'global_similarity_after_vlm', 'scene_redundant', 'exact_duplicate', 'near_duplicate_worse',
]);

export type TrashLinkStage =
  | 'local_dedup' | 'global_similarity' | 'scene_dedup' | 'scene_seam' | 'survivor_dedup' | 'highlight_similar_group'
  | 'hybrid_dedup' | 'quality_selector' | 'smart_curation' | 'ai_final_dedup';

export interface TrashLinkInput {
  removedId: string;
  /** null: the step did not report which photo it kept */
  keeperId: string | null;
  reason: string;
  stage: TrashLinkStage;
  runId?: string | null;
}

export interface TrashLinkRow {
  removed_id: string; trip_id: string; keeper_id: string | null; keeper_recorded: number;
  reason: string; stage: string; run_id: string | null; created_at: string;
}

const MAX_CHAIN = 20;

/**
 * Record (or replace) the relation of a photo that is now in the trash. Call it in the same
 * transaction as the trash write. Returns what was stored:
 *  - 'skipped'  the photo is not in the trash (e.g. protected, or the write was blocked): nothing stored
 *  - 'recorded' with the kept photo
 *  - 'unknown'  without a kept photo (the step gave none, or the given one is not a valid photo
 *               of the same album, or it would close a cycle — logged)
 */
export function recordTrashLink(db: Database.Database, link: TrashLinkInput): 'skipped' | 'recorded' | 'unknown' {
  const removed = db.prepare('SELECT trip_id, status FROM media_items WHERE id = ?').get(link.removedId) as { trip_id: string; status: string } | undefined;
  if (!removed || removed.status !== 'trashed') return 'skipped';
  let keeperId = link.keeperId;
  if (keeperId != null) {
    const keeper = db.prepare('SELECT trip_id FROM media_items WHERE id = ?').get(keeperId) as { trip_id: string } | undefined;
    const problem = keeperId === link.removedId ? 'self'
      : !keeper ? 'missing'
      : keeper.trip_id !== removed.trip_id ? 'other_trip'
      : reaches(db, keeperId, link.removedId) ? 'cycle'
      : null;
    if (problem) {
      console.warn(`[trashLinks] tripId=${removed.trip_id} mediaId=${link.removedId} stage=${link.stage} kept photo ${keeperId} refused (${problem}); stored as unknown`);
      keeperId = null;
    }
  }
  db.prepare(
    `INSERT INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(removed_id) DO UPDATE SET keeper_id = excluded.keeper_id, keeper_recorded = excluded.keeper_recorded,
       reason = excluded.reason, stage = excluded.stage, run_id = excluded.run_id, created_at = excluded.created_at`
  ).run(link.removedId, removed.trip_id, keeperId, keeperId != null ? 1 : 0, link.reason, link.stage, link.runId ?? null, new Date().toISOString());
  return keeperId != null ? 'recorded' : 'unknown';
}

/**
 * Run one photo's trash write and its relation write as one unit (a savepoint when called inside
 * a larger transaction). If either fails, both are undone, the photo stays in the album, and the
 * failure is logged — it is never stored as an "unknown" relation. Returns the trash write's changes.
 */
export function trashWithRelation(db: Database.Database, where: { mediaId: string; stage: string; tripId?: string }, write: () => number): number {
  try {
    return db.transaction(write)();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[trashLinks] tripId=${where.tripId ?? '?'} mediaId=${where.mediaId} stage=${where.stage} relation write failed: ` +
      `the trash was undone and the photo stays in the album (${msg})`
    );
    return 0;
  }
}

/** true when following the links from `from` arrives at `target` */
function reaches(db: Database.Database, from: string, target: string): boolean {
  const next = db.prepare('SELECT keeper_id FROM media_trash_links WHERE removed_id = ?');
  let cur: string | null = from;
  for (let i = 0; i < MAX_CHAIN && cur; i++) {
    if (cur === target) return true;
    cur = (next.get(cur) as { keeper_id: string | null } | undefined)?.keeper_id ?? null;
  }
  return cur === target;
}

/** The photo's own relation ends (restored, manually deleted, permanently deleted, reopened). */
export function deleteTrashLinks(db: Database.Database, removedIds: readonly string[]): number {
  const stmt = db.prepare('DELETE FROM media_trash_links WHERE removed_id = ?');
  let n = 0;
  for (const id of removedIds) n += stmt.run(id).changes;
  return n;
}

export function snapshotTrashLinks(db: Database.Database, tripId: string): Map<string, TrashLinkRow> {
  const rows = db.prepare('SELECT * FROM media_trash_links WHERE trip_id = ?').all(tripId) as TrashLinkRow[];
  return new Map(rows.map((r) => [r.removed_id, r]));
}

/** Put a saved row back unchanged (a reopened photo returned to the trash). */
export function restoreTrashLink(db: Database.Database, row: TrashLinkRow): void {
  db.prepare(
    `INSERT OR REPLACE INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(row.removed_id, row.trip_id, row.keeper_id, row.keeper_recorded, row.reason, row.stage, row.run_id, row.created_at);
}

// ---------------------------------------------------------------------------
// Reading: direct and final kept photo
// ---------------------------------------------------------------------------

export type LinkState =
  | 'ok'                       // the final kept photo is in the album
  | 'none'                     // dedup reason but no record: trashed before relations were recorded
  | 'not_applicable'           // not a dedup reason (blur, AI review, manual …)
  | 'unknown'                  // the step that trashed it did not say which photo it kept
  | 'keeper_trashed'           // the kept photo was later trashed by an automatic step (no further relation)
  | 'keeper_manually_removed'  // the kept photo was later moved to the trash by the user
  | 'keeper_deleted'           // the kept photo was permanently deleted
  | 'unresolved';              // a cycle or a chain longer than the limit (logged)

export interface KeeperInfo {
  id: string; originalFilename: string; status: string; trashedReason: string | null;
  thumbnailUrl: string; originalUrl: string; fileStatus?: FileStatus;
}

export interface ResolvedLink {
  state: LinkState;
  reason: string | null;
  stage: string | null;
  runId: string | null;
  createdAt: string | null;
  /** the photo the step reported */
  direct: KeeperInfo | null;
  /** the photo still in the album at the end of the chain (null unless state is 'ok') */
  final: KeeperInfo | null;
  /** ids from the direct to the last photo looked at */
  chain: string[];
  /** the photo where the chain stopped when it did not reach the album (removed / trashed / deleted), else null */
  stopAt: KeeperInfo | null;
}

interface MediaLite { id: string; original_filename: string; status: string; trashed_reason: string | null; file_path: string; trip_id: string }

const info = (m: MediaLite): KeeperInfo => ({
  id: m.id, originalFilename: m.original_filename, status: m.status, trashedReason: m.trashed_reason,
  thumbnailUrl: `/api/media/${m.id}/thumbnail`, originalUrl: `/api/media/${m.id}/original`,
});

export function isDedupReason(trashedReason: string | null): boolean {
  return (trashedReason ?? '').split(',').some((c) => DEDUP_REASONS.has(c.trim()));
}

/** Resolve the relations of the given trashed photos of one album (two queries, then in memory). */
export function resolveTrashLinks(db: Database.Database, tripId: string, trashed: Array<{ id: string; trashed_reason: string | null }>): Map<string, ResolvedLink> {
  const links = snapshotTrashLinks(db, tripId);
  const media = new Map((db.prepare('SELECT id, original_filename, status, trashed_reason, file_path, trip_id FROM media_items WHERE trip_id = ?').all(tripId) as MediaLite[]).map((m) => [m.id, m]));
  const out = new Map<string, ResolvedLink>();
  for (const t of trashed) {
    const l = links.get(t.id);
    const base = { reason: l?.reason ?? null, stage: l?.stage ?? null, runId: l?.run_id ?? null, createdAt: l?.created_at ?? null };
    if (!l) { out.set(t.id, { state: isDedupReason(t.trashed_reason) ? 'none' : 'not_applicable', ...base, direct: null, final: null, chain: [], stopAt: null }); continue; }
    if (!l.keeper_recorded) { out.set(t.id, { state: 'unknown', ...base, direct: null, final: null, chain: [], stopAt: null }); continue; }
    const directRow = l.keeper_id ? media.get(l.keeper_id) : undefined;
    if (!directRow) { out.set(t.id, { state: 'keeper_deleted', ...base, direct: null, final: null, chain: [], stopAt: null }); continue; }
    const chain: string[] = [];
    const visited = new Set<string>([t.id]);
    let cur: MediaLite | undefined = directRow;
    let state: LinkState = 'unresolved';
    let final: KeeperInfo | null = null;
    let stopAt: KeeperInfo | null = null;
    for (let step = 0; step < MAX_CHAIN && cur; step++) {
      if (visited.has(cur.id)) { state = 'unresolved'; break; }
      visited.add(cur.id); chain.push(cur.id);
      if (cur.status === 'active') { state = 'ok'; final = info(cur); break; }
      if (cur.status === 'deleted') { state = 'keeper_deleted'; stopAt = info(cur); break; }
      const next = links.get(cur.id);
      if (!next || !next.keeper_recorded || !next.keeper_id) {
        state = (cur.trashed_reason ?? '').split(',').includes('manual') ? 'keeper_manually_removed' : 'keeper_trashed';
        stopAt = info(cur);
        break;
      }
      const nextRow = media.get(next.keeper_id);
      if (!nextRow) { state = 'keeper_deleted'; stopAt = info(cur); break; }
      cur = nextRow;
    }
    if (state === 'unresolved') console.warn(`[trashLinks] tripId=${tripId} mediaId=${t.id} relation chain unresolved (cycle or longer than ${MAX_CHAIN})`);
    out.set(t.id, { state, ...base, direct: info(directRow), final, chain, stopAt });
  }
  return out;
}
