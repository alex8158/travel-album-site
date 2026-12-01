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
