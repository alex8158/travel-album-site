import { Router, Request, Response, NextFunction } from 'express';
import { getDb } from '../database';
import { AppError } from '../middleware/errorHandler';
import { MediaItemRow, rowToMediaItem } from '../helpers/mediaItemRow';
import { authMiddleware, requireAuth } from '../middleware/auth';
import { TripRow } from '../helpers/tripRow';
import { getStorageProvider } from '../storage/factory';
import { clearHighlightTierForPhotos } from '../services/highlightService';
import { setManualCategory, type RealCategory } from '../services/categorySource';
import { addUserKeep, removeUserKeep, detachRestoredFromLegacyGroup } from '../services/userKeeps';
import { checkFileStatus, checkFileStatuses } from '../helpers/fileStatus';
import { deleteTrashLinks, resolveTrashLinks } from '../services/trashLinks';

const router = Router();

async function deleteFilesFromStorage(row: MediaItemRow): Promise<void> {
  const storageProvider = getStorageProvider();
  if (row.file_path) {
    try { await storageProvider.delete(row.file_path); } catch { /* ignore */ }
  }
  if (row.thumbnail_path) {
    try { await storageProvider.delete(row.thumbnail_path); } catch { /* ignore */ }
  }
  if (row.optimized_path) {
    try { await storageProvider.delete(row.optimized_path); } catch { /* ignore */ }
  }
}

// PUT /api/trips/:id/media/trash — Batch mark media items as trashed
router.put('/trips/:id/media/trash', authMiddleware, requireAuth, (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const tripId = req.params.id;
    const { mediaIds } = req.body;

    // Validate mediaIds is a non-empty array of strings
    if (!Array.isArray(mediaIds) || mediaIds.length === 0 || !mediaIds.every((id: unknown) => typeof id === 'string')) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'mediaIds 必须是非空字符串数组' } });
    }

    // Verify trip exists
    const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId) as TripRow | undefined;
    if (!trip) {
      throw new AppError(404, 'NOT_FOUND', '旅行不存在');
    }

    // Check ownership: user must be trip owner or admin
    if (req.user!.role !== 'admin' && trip.user_id !== req.user!.userId) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
    }

    // Update matching active media items belonging to this trip. A manual delete also
    // cancels restore protection (trash-zone 需求 1 AC 6), in the same transaction: if
    // either write fails, the photo stays active and protected.
    const placeholders = mediaIds.map(() => '?').join(',');
    // Photos the user saw as active when deciding (B rule: only active photos are moved).
    const ids = (db.prepare(
      `SELECT id FROM media_items WHERE trip_id = ? AND id IN (${placeholders}) AND status = 'active'`
    ).all(tripId, ...mediaIds) as Array<{ id: string }>).map((r) => r.id);
    const result = db.transaction(() => {
      const update = db.prepare(
        `UPDATE media_items SET status = 'trashed', trashed_reason = 'manual' WHERE id = ? AND status = 'active'`
      );
      // An automatic step trashed the photo between the request and this transaction: the
      // user's delete still wins, so the next run does not reopen it as an automatic trash.
      const takeOver = db.prepare(
        `UPDATE media_items SET trashed_reason = 'manual'
          WHERE id = ? AND status = 'trashed' AND (trashed_reason IS NULL OR trashed_reason NOT IN ('manual', 'upload_cancelled'))`
      );
      let changes = 0;
      let unkept = 0;
      let takenOver = 0;
      for (const mediaId of ids) {
        if (update.run(mediaId).changes > 0) {
          changes++;
          if (removeUserKeep(db, mediaId)) unkept++;
        } else if (takeOver.run(mediaId).changes > 0) {
          changes++;
          takenOver++;
          removeUserKeep(db, mediaId);
          deleteTrashLinks(db, [mediaId]); // the user's own decision now, not a dedup result
        }
      }
      if (takenOver > 0) console.log(`[userKeeps] tripId=${tripId} manual trash took over ${takenOver} photo(s) an automatic step had just trashed userId=${req.user!.userId}`);
      if (unkept > 0) console.log(`[userKeeps] tripId=${tripId} manual trash cancelled protection of ${unkept} photo(s) userId=${req.user!.userId}`);
      return { changes };
    }).immediate(); // write lock first: the checks inside see the latest committed state

    // Cascade: clear highlight tier flag for trashed photos
    if (result.changes > 0) {
      clearHighlightTierForPhotos(mediaIds);
    }

    return res.json({ trashedCount: result.changes });
  } catch (err) {
    next(err);
  }
});

// GET /api/trips/:id/trash — Return all trashed media items for a trip (owner or admin only; the trash zone
// of a public trip is not public)
router.get('/trips/:id/trash', authMiddleware, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const tripId = req.params.id;
    const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId) as TripRow | undefined;
    if (!trip) {
      throw new AppError(404, 'NOT_FOUND', '旅行不存在');
    }
    if (req.user!.role !== 'admin' && trip.user_id !== req.user!.userId) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
    }

    const rows = db.prepare(
      "SELECT * FROM media_items WHERE trip_id = ? AND status = 'trashed' ORDER BY created_at, id"
    ).all(tripId) as MediaItemRow[];

    // trash-zone 需求 2: the kept photo each dedup-trashed photo was trashed against (as recorded),
    // the photo still in the album at the end of the chain, and whether the files are there.
    const links = resolveTrashLinks(db, tripId as string, rows);
    const filePaths = new Map<string, string | null>();
    const pathOf = db.prepare('SELECT file_path FROM media_items WHERE id = ?');
    for (const row of rows) filePaths.set(row.id, row.file_path);
    for (const l of links.values()) for (const k of [l.direct, l.final, l.stopAt]) if (k && !filePaths.has(k.id)) filePaths.set(k.id, (pathOf.get(k.id) as { file_path: string } | undefined)?.file_path ?? null);
    const files = await checkFileStatuses(getStorageProvider(), [...filePaths].map(([id, filePath]) => ({ id, filePath })));
    const items = rows.map((row) => {
      const link = links.get(row.id)!;
      for (const k of [link.direct, link.final, link.stopAt]) if (k) k.fileStatus = files.get(k.id);
      return {
        ...rowToMediaItem(row),
        thumbnailUrl: `/api/media/${row.id}/thumbnail`,
        originalUrl: `/api/media/${row.id}/original`,
        trashedReasons: (row.trashed_reason ?? '').split(',').map((c) => c.trim()).filter(Boolean),
        fileStatus: files.get(row.id),
        link,
        // photos trashed against the same kept photo are listed together
        groupKey: link.final?.id ?? link.direct?.id ?? row.id,
      };
    });
    const firstOfGroup = new Map<string, number>();
    items.forEach((it, i) => { if (!firstOfGroup.has(it.groupKey)) firstOfGroup.set(it.groupKey, i); });
    items.sort((a, b) => (firstOfGroup.get(a.groupKey)! - firstOfGroup.get(b.groupKey)!) || 0);

    return res.json(items);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/trips/:id/trash — Batch permanently delete all trashed files (owner or admin)
router.delete('/trips/:id/trash', authMiddleware, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const tripId = req.params.id;

    // Verify trip exists and check ownership
    const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId) as TripRow | undefined;
    if (!trip) {
      throw new AppError(404, 'NOT_FOUND', '旅行不存在');
    }
    if (req.user!.role !== 'admin' && trip.user_id !== req.user!.userId) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
    }

    const rows = db.prepare(
      "SELECT * FROM media_items WHERE trip_id = ? AND status = 'trashed'"
    ).all(tripId) as MediaItemRow[];

    for (const row of rows) {
      await deleteFilesFromStorage(row);
      db.transaction(() => {
        db.prepare(
          "UPDATE media_items SET status = 'deleted' WHERE id = ?"
        ).run(row.id);
        deleteTrashLinks(db, [row.id]); // photos that were kept against it show "permanently deleted"
      })();
    }

    return res.json({ deletedCount: rows.length });
  } catch (err) {
    next(err);
  }
});

// PUT /api/media/:id/restore — Restore a single trashed item to active (owner or admin)
router.put('/media/:id/restore', authMiddleware, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const mediaId = req.params.id;

    const row = db.prepare(
      'SELECT * FROM media_items WHERE id = ?'
    ).get(mediaId) as MediaItemRow | undefined;

    if (!row) {
      throw new AppError(404, 'NOT_FOUND', '媒体文件不存在');
    }

    // Check ownership: media owner, trip owner, or admin
    if (req.user!.role !== 'admin') {
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(row.trip_id) as TripRow | undefined;
      if (row.user_id !== req.user!.userId && (!trip || trip.user_id !== req.user!.userId)) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
      }
    }

    if (row.status !== 'trashed') {
      throw new AppError(400, 'INVALID_STATUS', '该文件不在待删除区');
    }

    // Restore and protection in one transaction (trash-zone 需求 1 AC 1): the status
    // check is repeated in the UPDATE so a concurrent restore or delete cannot slip in.
    // The status is read again under the write lock:
    //  - still trashed → restore and protect;
    //  - already active (a concurrent restore, or a processing run reopened it) → protect, the
    //    user's decision is recorded either way;
    //  - anything else (permanently deleted meanwhile) → refused, nothing is written.
    const outcome = db.transaction((): 'restored' | 'already_active' | 'refused' => {
      const now = db.prepare('SELECT status FROM media_items WHERE id = ?').get(row.id) as { status: string } | undefined;
      const keep = { mediaId: row.id, tripId: row.trip_id, userId: req.user!.userId, source: 'restore' as const, prevReason: row.trashed_reason };
      if (now?.status === 'trashed') {
        db.prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ? AND status = 'trashed'").run(row.id);
        addUserKeep(db, keep);
        // its own relation ends; photos that were trashed against it keep theirs (it is now their final kept photo)
        deleteTrashLinks(db, [row.id]);
        detachRestoredFromLegacyGroup(db, row.id);
        return 'restored';
      }
      if (now?.status === 'active') {
        addUserKeep(db, keep);
        deleteTrashLinks(db, [row.id]);
        detachRestoredFromLegacyGroup(db, row.id);
        return 'already_active';
      }
      return 'refused';
    }).immediate(); // write lock first: the checks inside see the latest committed state
    if (outcome === 'refused') {
      throw new AppError(400, 'INVALID_STATUS', '该文件不在待删除区');
    }
    if (outcome === 'already_active') console.log(`[userKeeps] tripId=${row.trip_id} mediaId=${row.id} restore arrived after the photo was already back; protection recorded`);

    const updated = db.prepare(
      'SELECT * FROM media_items WHERE id = ?'
    ).get(mediaId) as MediaItemRow;

    // The restore and the protection hold even when the file is gone; the response says so
    // instead of reporting a normal photo (trash-zone 需求 1 AC 17).
    const file = await checkFileStatus(getStorageProvider(), updated.file_path);
    if (file.status !== 'ok') {
      console.warn(`[userKeeps] tripId=${updated.trip_id} mediaId=${updated.id} restored and protected, file=${file.status}${file.error ? ` error=${file.error}` : ''}`);
    }
    return res.json({ ...rowToMediaItem(updated), userKept: true, fileStatus: file.status });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/media/:id/keep — Cancel restore protection ("取消重视"); the photo stays in the
// album. Same access rule as restore: the media's uploader, the trip owner or an admin.
router.delete('/media/:id/keep', authMiddleware, requireAuth, (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const mediaId = req.params.id;
    const row = db.prepare('SELECT * FROM media_items WHERE id = ?').get(mediaId) as MediaItemRow | undefined;
    if (!row) {
      throw new AppError(404, 'NOT_FOUND', '媒体文件不存在');
    }
    if (req.user!.role !== 'admin') {
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(row.trip_id) as TripRow | undefined;
      if (row.user_id !== req.user!.userId && (!trip || trip.user_id !== req.user!.userId)) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
      }
    }
    const wasKept = removeUserKeep(db, row.id);
    if (wasKept) console.log(`[userKeeps] tripId=${row.trip_id} mediaId=${mediaId} protection cancelled userId=${req.user!.userId}`);
    return res.json({ id: row.id, userKept: false, wasKept });
  } catch (err) {
    next(err);
  }
});

// PUT /api/media/:id/category — Change category of a single media item (owner or admin)
router.put('/media/:id/category', authMiddleware, requireAuth, (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const mediaId = req.params.id;
    const { category } = req.body;

    const VALID_CATEGORIES = ['people', 'animal', 'landscape', 'other'];
    if (!VALID_CATEGORIES.includes(category)) {
      return res.status(400).json({
        error: { code: 'INVALID_CATEGORY', message: '分类值无效，必须为 people、animal、landscape 或 other' }
      });
    }

    const row = db.prepare(
      'SELECT * FROM media_items WHERE id = ?'
    ).get(mediaId) as MediaItemRow | undefined;

    if (!row) {
      throw new AppError(404, 'NOT_FOUND', '媒体文件不存在');
    }

    // Check ownership: media owner, trip owner, or admin
    if (req.user!.role !== 'admin') {
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(row.trip_id) as TripRow | undefined;
      if (row.user_id !== req.user!.userId && (!trip || trip.user_id !== req.user!.userId)) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
      }
    }

    // Marked manual: later automatic processing never overwrites it.
    setManualCategory(db, String(mediaId), category as RealCategory);

    const updated = db.prepare('SELECT * FROM media_items WHERE id = ?').get(mediaId) as MediaItemRow;
    return res.json(rowToMediaItem(updated));
  } catch (err) {
    next(err);
  }
});

// PUT /api/media/:id/visibility — Change visibility of a single media item (owner or admin)
router.put('/media/:id/visibility', authMiddleware, requireAuth, (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const mediaId = req.params.id;
    const { visibility } = req.body;

    if (visibility !== 'public' && visibility !== 'private') {
      return res.status(400).json({
        error: { code: 'INVALID_VISIBILITY', message: '可见性状态无效，必须为 public 或 private' }
      });
    }

    const row = db.prepare(
      'SELECT * FROM media_items WHERE id = ?'
    ).get(mediaId) as MediaItemRow | undefined;

    if (!row) {
      throw new AppError(404, 'NOT_FOUND', '媒体文件不存在');
    }

    // Check ownership: media owner, trip owner, or admin
    if (req.user!.role !== 'admin') {
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(row.trip_id) as TripRow | undefined;
      if (row.user_id !== req.user!.userId && (!trip || trip.user_id !== req.user!.userId)) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
      }
    }

    db.prepare('UPDATE media_items SET visibility = ? WHERE id = ?').run(visibility, mediaId);

    const updated = db.prepare('SELECT * FROM media_items WHERE id = ?').get(mediaId) as MediaItemRow;
    return res.json(rowToMediaItem(updated));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/media/:id — Permanently delete a single trashed item (owner or admin)
router.delete('/media/:id', authMiddleware, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const mediaId = req.params.id;

    const row = db.prepare(
      'SELECT * FROM media_items WHERE id = ?'
    ).get(mediaId) as MediaItemRow | undefined;

    if (!row) {
      throw new AppError(404, 'NOT_FOUND', '媒体文件不存在');
    }

    // Check ownership: media owner, trip owner, or admin
    if (req.user!.role !== 'admin') {
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(row.trip_id) as TripRow | undefined;
      if (row.user_id !== req.user!.userId && (!trip || trip.user_id !== req.user!.userId)) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: '无权操作此资源' } });
      }
    }

    if (row.status !== 'trashed') {
      throw new AppError(400, 'INVALID_STATUS', '只能删除待删除区中的文件');
    }

    await deleteFilesFromStorage(row);
    db.transaction(() => {
      db.prepare(
        "UPDATE media_items SET status = 'deleted' WHERE id = ?"
      ).run(mediaId);
      deleteTrashLinks(db, [row.id]);
    })();

    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

export default router;
