import { Router, Request, Response } from 'express';
import { getDb } from '../database';
import { publicTrip, publicMediaItem } from '../helpers/publicProjection';
import type { MediaItem, DuplicateGroup, GalleryData, GalleryImage } from '../types';
import { TripRow, rowToTrip } from '../helpers/tripRow';
import { MediaItemRow, rowToMediaItem } from '../helpers/mediaItemRow';
import { authMiddleware } from '../middleware/auth';
import { listedImageSql } from '../services/userKeeps';
import { normalizeTagName } from '../services/tagGenerator';

const router = Router();

interface DuplicateGroupRow {
  id: string;
  trip_id: string;
  default_image_id: string | null;
  image_count: number;
  created_at: string;
}

function rowToGroup(row: DuplicateGroupRow): DuplicateGroup {
  return {
    id: row.id,
    tripId: row.trip_id,
    defaultImageId: row.default_image_id ?? '',
    imageCount: row.image_count,
    createdAt: row.created_at,
  };
}

// GET /api/trips/:id/gallery — Get gallery data for a trip
router.get('/:id/gallery', authMiddleware, (req: Request, res: Response) => {
  const db = getDb();
  const tripId = req.params.id;

  // Verify trip exists
  const tripRow = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId) as TripRow | undefined;
  if (!tripRow) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: '旅行不存在' } });
  }

  const trip = rowToTrip(tripRow);

  // Determine if the requester is the trip owner or an admin
  const isOwnerOrAdmin =
    req.user != null &&
    (req.user.role === 'admin' || req.user.userId === tripRow.user_id);

  // Visibility filter: public access only sees public media items
  const visibilityClause = isOwnerOrAdmin ? '' : "AND m.visibility = 'public'";

  // Tag filter: normalize and build clause if ?tag= is provided
  const rawTag = req.query.tag as string | undefined;
  const normalizedTag = rawTag ? normalizeTagName(rawTag) : null;
  const tagJoin = normalizedTag
    ? 'INNER JOIN media_tags mt ON mt.media_id = m.id'
    : '';
  const tagClause = normalizedTag ? 'AND mt.tag_name = ?' : '';

  // Category filter: ?category=landscape|animal|people|other|unclassified
  // ('unclassified' also matches rows that never got a category)
  const validCategories = ['landscape', 'animal', 'people', 'other', 'unclassified'];
  const rawCategory = req.query.category as string | undefined;
  const category = rawCategory && validCategories.includes(rawCategory) ? rawCategory : null;
  const categoryClause = category
    ? (category === 'unclassified' ? 'AND (m.category = ? OR m.category IS NULL)' : 'AND m.category = ?')
    : '';

  // Get all duplicate groups for this trip
  const groupRows = db.prepare(
    'SELECT * FROM duplicate_groups WHERE trip_id = ?'
  ).all(tripId) as DuplicateGroupRow[];

  // Build gallery images:
  // 1. For each duplicate group, get the default image
  // 2. Get all ungrouped images (not in any duplicate group)
  const images: GalleryImage[] = [];

  for (const groupRow of groupRows) {
    if (!groupRow.default_image_id) continue;

    const defaultImageParams: unknown[] = [groupRow.default_image_id, 'image'];
    if (normalizedTag) defaultImageParams.push(normalizedTag);
    if (category) defaultImageParams.push(category);

    const defaultImageRow = db.prepare(
      `SELECT m.* FROM media_items m ${tagJoin} WHERE m.id = ? AND m.media_type = ? AND m.status = 'active' ${visibilityClause} ${tagClause} ${categoryClause}`
    ).get(...defaultImageParams) as MediaItemRow | undefined;

    if (defaultImageRow) {
      images.push({
        item: rowToMediaItem(defaultImageRow),
        isDefault: true,
        duplicateGroup: rowToGroup(groupRow),
        thumbnailUrl: `/api/media/${defaultImageRow.id}/thumbnail`,
        originalUrl: `/api/media/${defaultImageRow.id}/original`,
      });
    }
  }

  // Get ungrouped images (images not in any duplicate group)
  const ungroupedParams: unknown[] = [tripId, 'image'];
  if (normalizedTag) ungroupedParams.push(normalizedTag);
  if (category) ungroupedParams.push(category);

  const ungroupedRows = db.prepare(
    `SELECT m.* FROM media_items m ${tagJoin} WHERE m.trip_id = ? AND m.media_type = ? AND ${listedImageSql('m')} AND m.status = 'active' ${visibilityClause} ${tagClause} ${categoryClause}`
  ).all(...ungroupedParams) as MediaItemRow[];

  for (const row of ungroupedRows) {
    images.push({
      item: rowToMediaItem(row),
      isDefault: false,
      thumbnailUrl: `/api/media/${row.id}/thumbnail`,
      originalUrl: `/api/media/${row.id}/original`,
    });
  }

  // Get all videos — only return compiled or merged videos for public gallery.
  // Non-owner requesters do not get merged videos: their source set cannot be
  // proven complete, so the file routes refuse them (需求 9 AC 12, AC 14, AC 18)
  // and listing them would only show an unplayable item. Owner/admin unchanged.
  const videoParams: unknown[] = [tripId, 'video'];
  if (normalizedTag) videoParams.push(normalizedTag);
  if (category) videoParams.push(category);

  const videoEligibilityClause = isOwnerOrAdmin
    ? "AND (m.compiled_path IS NOT NULL OR m.media_source = 'merged')"
    : "AND m.compiled_path IS NOT NULL AND m.compiled_path <> '' AND COALESCE(m.media_source, 'upload') <> 'merged'";

  const videoRows = db.prepare(
    `SELECT m.* FROM media_items m ${tagJoin} WHERE m.trip_id = ? AND m.media_type = ? AND m.status = 'active'
     AND (m.processing_status IS NULL OR m.processing_status NOT IN ('uploading', 'cancelled'))
     ${videoEligibilityClause}
     ${visibilityClause} ${tagClause} ${categoryClause}`
  ).all(...videoParams) as MediaItemRow[];

  // No playback URL is emitted here. Clients use GET /api/media/:id/original,
  // which already resolves to compiled_path for videos and serves it inline with
  // Range support. A separate compiledUrl field used to point at
  // /api/media/:id/compiled — a route that has never existed.
  const videos = videoRows.map((row) => ({
    ...rowToMediaItem(row),
    thumbnailUrl: `/api/media/${row.id}/thumbnail`,
  }));

  if (!isOwnerOrAdmin) {
    // G-18 / H-5: public share surface fields only (helpers/publicProjection.ts).
    return res.json({
      trip: publicTrip(trip),
      images: images.map(({ item, isDefault, thumbnailUrl, originalUrl }) => ({ item: publicMediaItem(item), isDefault, thumbnailUrl, originalUrl })),
      videos: videos.map((v) => ({ ...publicMediaItem(v), thumbnailUrl: v.thumbnailUrl })),
    });
  }
  const galleryData: GalleryData = { trip, images, videos };
  return res.json(galleryData);
});

export default router;
