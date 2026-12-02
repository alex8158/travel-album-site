/**
 * Public share surface fields (multi-user-system G-18, H-5; user ruling 2026-11-19).
 *
 * Requesters who are neither the trip owner nor an admin (anonymous visitors of public and unlisted trips,
 * other signed-in users) get only what the public pages display. Internal ids and storage paths are removed:
 * the owner's `userId`, every stored path (`filePath`, `thumbnailPath`, `optimizedPath`, `compiledPath`),
 * analysis internals and the duplicate-group link. Media are loaded only through the controlled routes in
 * `thumbnailUrl` / `originalUrl`. The cover id stays (G-23 ruling). Owner/admin responses are unchanged.
 *
 * Fields used by the public pages (client/src/pages/HomePage.tsx, GalleryPage.tsx, LoginPage.tsx):
 * trip id/title/description/visibility/coverImageId; video id/originalFilename/thumbnailUrl; photo
 * id/category/thumbnailUrl/originalUrl. The extra fields kept below are non-sensitive display metadata.
 */
import type { Trip, MediaItem } from '../types';

export type PublicTrip = Omit<Trip, 'userId'>;
export function publicTrip(trip: Trip): PublicTrip {
  const { userId: _owner, ...rest } = trip;
  void _owner;
  return rest;
}

const PUBLIC_MEDIA_FIELDS = ['id', 'tripId', 'mediaType', 'mimeType', 'originalFilename', 'width', 'height', 'category', 'visibility', 'status', 'mediaSource', 'createdAt'] as const;
export type PublicMediaItem = Pick<MediaItem, (typeof PUBLIC_MEDIA_FIELDS)[number]>;
export function publicMediaItem(item: MediaItem): PublicMediaItem {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_MEDIA_FIELDS) if ((item as unknown as Record<string, unknown>)[k] !== undefined) out[k] = (item as unknown as Record<string, unknown>)[k];
  return out as PublicMediaItem;
}

/** Photo list entries of the highlight/tier endpoints: the stored path is removed for non-owners. */
export function withoutFilePath<T extends { filePath?: string }>(photo: T): Omit<T, 'filePath'> {
  const { filePath: _p, ...rest } = photo;
  void _p;
  return rest;
}
