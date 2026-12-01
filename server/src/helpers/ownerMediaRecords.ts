/**
 * Owner/admin-only gate for the media metadata record routes (multi-user-system G-25):
 *
 * - /api/media/:mediaId/versions   (routes/mediaVersions.ts)  version records incl. internal `file_path`
 * - /api/media/:mediaId/analysis   (routes/mediaAnalysis.ts)  quality / blur / recommendation records
 *
 * No client page and no public gallery response uses these routes or their fields, and no requirement grants a
 * public read, so every read and write is owner/admin only, for public and unlisted trips alike.
 *
 * Order: `authMiddleware` + `requireAuth` (anonymous → 401 TOKEN_INVALID, the project convention), then the
 * media's trip owner or an admin, decided by the G-24 download gate (`authorizeOwnerFileDownload`: missing,
 * `deleted` or non-servable media, missing trip, and everyone who is neither owner nor admin → the same 404).
 * The gate runs before any record lookup, insert, update or delete. Routes that also take a record id must
 * additionally load the record with `media_id = :mediaId` (a record of another media is a 404).
 */
import type { Request, Response, NextFunction } from 'express';
import { getDb } from '../database';
import { authMiddleware, requireAuth } from '../middleware/auth';
import { authorizeOwnerFileDownload, OWNER_FILE_NOT_FOUND_BODY, privateNoStore } from './ownerFileDownload';

function requireMediaOwnerOrAdmin(req: Request, res: Response, next: NextFunction): void {
  const mediaId = req.params.mediaId as string;
  if (!mediaId || !authorizeOwnerFileDownload(req, mediaId)) {
    res.status(404).json(OWNER_FILE_NOT_FOUND_BODY);
    return;
  }
  next();
}

/** Mount with `router.use(...ownerMediaRecordGate)` on a router created with `mergeParams: true`. */
export const ownerMediaRecordGate = [authMiddleware, privateNoStore, requireAuth, requireMediaOwnerOrAdmin];

/**
 * Duplicate groups (G-25 second part): `/api/duplicate-groups/:id/images`, `/:id/default` and
 * `/api/duplicate-groups/:groupId/items/**`. Only the owner page `MyGalleryPage` calls the first two (authFetch);
 * no public response uses them. A group belongs to exactly one trip (`duplicate_groups.trip_id`): the trip owner
 * or an admin may read and write; everyone else, a missing group and a group whose trip row is missing → 404.
 */
export interface OwnedDuplicateGroup { id: string; trip_id: string; default_image_id: string | null; image_count: number; created_at: string }
export function authorizeOwnerDuplicateGroup(req: Request, groupId: string): OwnedDuplicateGroup | null {
  if (!req.user || !groupId) return null;
  const row = getDb().prepare(
    `SELECT g.id, g.trip_id, g.default_image_id, g.image_count, g.created_at, t.user_id AS trip_user_id
       FROM duplicate_groups g JOIN trips t ON t.id = g.trip_id WHERE g.id = ?`,
  ).get(groupId) as (OwnedDuplicateGroup & { trip_user_id: string | null }) | undefined;
  if (!row) return null;
  if (req.user.role !== 'admin' && (row.trip_user_id == null || row.trip_user_id !== req.user.userId)) return null;
  const { trip_user_id: _owner, ...group } = row;
  void _owner;
  return group;
}

export const DUPLICATE_GROUP_NOT_FOUND_BODY = { error: { code: 'NOT_FOUND', message: '重复组不存在' } } as const;

function requireDuplicateGroupOwnerOrAdmin(param: 'id' | 'groupId') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const group = authorizeOwnerDuplicateGroup(req, req.params[param] as string);
    if (!group) {
      res.status(404).json(DUPLICATE_GROUP_NOT_FOUND_BODY);
      return;
    }
    res.locals.duplicateGroup = group;
    next();
  };
}

/** Per-route middleware list for `routes/duplicateGroups.ts` (`:id`). */
export const ownerDuplicateGroupGate = [authMiddleware, privateNoStore, requireAuth, requireDuplicateGroupOwnerOrAdmin('id')];
/** `router.use(...)` list for `routes/duplicateGroupItems.ts` (mergeParams, `:groupId`). */
export const ownerDuplicateGroupItemsGate = [authMiddleware, privateNoStore, requireAuth, requireDuplicateGroupOwnerOrAdmin('groupId')];
