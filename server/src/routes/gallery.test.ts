import { describe, it, expect, beforeEach, afterEach, onTestFinished } from 'vitest';
import express from 'express';
import http from 'http';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { authMiddleware } from '../middleware/auth';
import tripsRouter from './trips';
import galleryRouter from './gallery';

const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api/trips', tripsRouter);
app.use('/api/trips', galleryRouter);
// Per-request server bound to 127.0.0.1 (known-issues 12a). supertest's default
// app.listen(0) binds the dual-stack `::` wildcard and then connects to 127.0.0.1;
// when another process holds that port number on IPv4, the connection does not
// reach this server. Resolves only once listening; a listen error rejects. The
// server is closed when the current test finishes (onTestFinished runs even if
// the test or an afterEach hook throws, and is awaited before the next test).
async function local(): Promise<http.Server> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return server;
}

function createTestUser(role: 'admin' | 'regular' = 'regular'): { userId: string; token: string } {
  const db = getDb();
  const userId = uuidv4();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`
  ).run(userId, `user_${userId.slice(0, 8)}`, 'hash', role, now, now);
  const token = signToken({ userId, role });
  return { userId, token };
}

function createTrip(userId: string): string {
  const db = getDb();
  const id = uuidv4();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO trips (id, title, description, visibility, user_id, created_at, updated_at)
     VALUES (?, ?, ?, 'public', ?, ?, ?)`
  ).run(id, 'Test Trip', null, userId, now, now);
  return id;
}

function createMediaItem(
  tripId: string,
  mediaType: 'image' | 'video',
  opts?: { duplicateGroupId?: string; mimeType?: string; visibility?: string; compiledPath?: string; mediaSource?: string }
): string {
  const db = getDb();
  const id = uuidv4();
  const now = new Date().toISOString();
  const mime = opts?.mimeType ?? (mediaType === 'image' ? 'image/jpeg' : 'video/mp4');
  const visibility = opts?.visibility ?? 'public';
  const compiledPath = opts?.compiledPath ?? null;
  const mediaSource = opts?.mediaSource ?? null;
  db.prepare(
    `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, duplicate_group_id, visibility, compiled_path, media_source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, tripId, `${tripId}/originals/${id}.${mediaType === 'image' ? 'jpg' : 'mp4'}`,
    mediaType, mime, `test.${mediaType === 'image' ? 'jpg' : 'mp4'}`, 1024,
    opts?.duplicateGroupId ?? null, visibility, compiledPath, mediaSource, now
  );
  return id;
}

function createDuplicateGroup(tripId: string, defaultImageId: string, imageCount: number): string {
  const db = getDb();
  const id = uuidv4();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, tripId, defaultImageId, imageCount, now);
  return id;
}

function createTag(mediaId: string, tagName: string): void {
  const db = getDb();
  const id = uuidv4();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO media_tags (id, media_id, tag_name, created_at) VALUES (?, ?, ?, ?)`
  ).run(id, mediaId, tagName, now);
}

describe('GET /api/trips/:id/gallery', () => {
  let owner: { userId: string; token: string };

  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM video_segments');
    db.exec('DELETE FROM upload_sessions');
    db.exec('DELETE FROM media_tags');
    db.exec('DELETE FROM compile_jobs');
    db.exec('DELETE FROM media_items');
    db.exec('DELETE FROM duplicate_groups');
    db.exec('DELETE FROM trips');
    owner = createTestUser('regular');
  });

  afterEach(() => {
    closeDb();
  });

  it('should return 404 for non-existent trip', async () => {
    const res = await request(await local()).get('/api/trips/non-existent-id/gallery');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('should return empty images and videos for trip with no media', async () => {
    const tripId = createTrip(owner.userId);

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);
    expect(res.body.trip.id).toBe(tripId);
    expect(res.body.images).toEqual([]);
    expect(res.body.videos).toEqual([]);
  });

  it('should return mixed images and videos correctly partitioned', async () => {
    const tripId = createTrip(owner.userId);

    const img1 = createMediaItem(tripId, 'image');
    const img2 = createMediaItem(tripId, 'image');
    const vid1 = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/vid1.mp4` });
    const vid2 = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/vid2.mp4` });

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);

    expect(res.body.images).toHaveLength(2);
    for (const img of res.body.images) {
      expect(img.item.mediaType).toBe('image');
      expect(img.isDefault).toBe(false);
      expect(img.duplicateGroup).toBeUndefined();
      expect(img.thumbnailUrl).toMatch(/^\/api\/media\/.+\/thumbnail$/);
      expect(img.originalUrl).toMatch(/^\/api\/media\/.+\/original$/);
    }

    expect(res.body.videos).toHaveLength(2);
    for (const vid of res.body.videos) {
      expect(vid.mediaType).toBe('video');
      expect(vid.thumbnailUrl).toMatch(/^\/api\/media\/.+\/thumbnail$/);
    }

    const imageIds = res.body.images.map((i: any) => i.item.id);
    expect(imageIds).toContain(img1);
    expect(imageIds).toContain(img2);

    const videoIds = res.body.videos.map((v: any) => v.id);
    expect(videoIds).toContain(vid1);
    expect(videoIds).toContain(vid2);
  });

  it('should only show default images for duplicate groups', async () => {
    const tripId = createTrip(owner.userId);

    const img1 = createMediaItem(tripId, 'image');
    const img2 = createMediaItem(tripId, 'image');
    const img3 = createMediaItem(tripId, 'image');

    const groupId = createDuplicateGroup(tripId, img1, 2);

    const db = getDb();
    db.prepare('UPDATE media_items SET duplicate_group_id = ? WHERE id = ?').run(groupId, img1);
    db.prepare('UPDATE media_items SET duplicate_group_id = ? WHERE id = ?').run(groupId, img2);

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);

    expect(res.body.images).toHaveLength(2);

    const defaultImg = res.body.images.find((i: any) => i.isDefault);
    expect(defaultImg).toBeDefined();
    expect(defaultImg.item.id).toBe(img1);
    // Anonymous: no group link on the public surface (G-18 / H-5 ruling 2026-11-19; group routes are owner/admin
    // only since G-25). The owner still gets it.
    expect(defaultImg.duplicateGroup).toBeUndefined();
    const own = await request(await local()).get(`/api/trips/${tripId}/gallery`).set('Authorization', `Bearer ${owner.token}`);
    expect(own.body.images.find((i: any) => i.isDefault).duplicateGroup.id).toBe(groupId);

    const ungroupedImg = res.body.images.find((i: any) => !i.isDefault);
    expect(ungroupedImg).toBeDefined();
    expect(ungroupedImg.item.id).toBe(img3);

    const allImageIds = res.body.images.map((i: any) => i.item.id);
    expect(allImageIds).not.toContain(img2);
  });

  it('should include correct thumbnail and original URLs', async () => {
    const tripId = createTrip(owner.userId);
    const imgId = createMediaItem(tripId, 'image');

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);
    expect(res.body.images).toHaveLength(1);
    expect(res.body.images[0].thumbnailUrl).toBe(`/api/media/${imgId}/thumbnail`);
    expect(res.body.images[0].originalUrl).toBe(`/api/media/${imgId}/original`);
  });

  it('should return thumbnailUrl for videos with thumbnail_path', async () => {
    const tripId = createTrip(owner.userId);
    const vidId = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/vid.mp4` });

    const db = getDb();
    db.prepare('UPDATE media_items SET thumbnail_path = ? WHERE id = ?').run(
      `${tripId}/thumbnails/${vidId}_thumb.webp`, vidId
    );

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);
    expect(res.body.videos).toHaveLength(1);
    expect(res.body.videos[0].thumbnailUrl).toBe(`/api/media/${vidId}/thumbnail`);
  });

  it('should return thumbnailUrl for videos even without thumbnail_path', async () => {
    const tripId = createTrip(owner.userId);
    const vidId = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/vid.mp4` });

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);
    expect(res.body.videos).toHaveLength(1);
    expect(res.body.videos[0].thumbnailUrl).toBe(`/api/media/${vidId}/thumbnail`);
  });

  // The payload used to carry compiledUrl: `/api/media/:id/compiled`, a route that
  // has never been registered. Clients play compiled videos through
  // GET /api/media/:id/original, which already resolves to compiled_path.
  it('should not emit a compiledUrl field for videos that have a compiled_path', async () => {
    const tripId = createTrip(owner.userId);
    const vidId = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/vid.mp4` });

    const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
    expect(res.status).toBe(200);
    expect(res.body.videos).toHaveLength(1);
    expect(res.body.videos[0]).not.toHaveProperty('compiledUrl');
    expect(JSON.stringify(res.body)).not.toContain(`/api/media/${vidId}/compiled`);
  });

  // Requested as the owner: since G-21 (需求 9 AC 18) merged videos are listed
  // only for owner/admin, so the compiledUrl check has to run on that view.
  it('should not emit a compiledUrl field for merged videos without a compiled_path', async () => {
    const tripId = createTrip(owner.userId);
    createMediaItem(tripId, 'video', { mediaSource: 'merged' });

    const res = await request(await local())
      .get(`/api/trips/${tripId}/gallery`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(res.status).toBe(200);
    expect(res.body.videos).toHaveLength(1);
    expect(res.body.videos[0]).not.toHaveProperty('compiledUrl');
    expect(JSON.stringify(res.body)).not.toContain('/compiled');
  });

  describe('merged videos (G-21, 需求 9 AC 18)', () => {
    it('hides public merged videos from anonymous and non-owner requesters, keeps them for owner and admin', async () => {
      const tripId = createTrip(owner.userId);
      const plainVid = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/a.mp4` });
      const mergedVid = createMediaItem(tripId, 'video', {
        mediaSource: 'merged', compiledPath: `${tripId}/merged/m.mp4`,
      });
      const other = createTestUser('regular');
      const admin = createTestUser('admin');

      const anon = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      const nonOwner = await request(await local())
        .get(`/api/trips/${tripId}/gallery`).set('Authorization', `Bearer ${other.token}`);
      for (const res of [anon, nonOwner]) {
        expect(res.status).toBe(200);
        expect(res.body.videos.map((v: { id: string }) => v.id)).toEqual([plainVid]);
      }

      for (const token of [owner.token, admin.token]) {
        const res = await request(await local())
          .get(`/api/trips/${tripId}/gallery`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.body.videos.map((v: { id: string }) => v.id).sort()).toEqual([plainVid, mergedVid].sort());
      }
    });

    it('treats NULL media_source as an upload and keeps NULL processing_status videos for non-owners', async () => {
      const tripId = createTrip(owner.userId);
      const vid = createMediaItem(tripId, 'video', { compiledPath: `${tripId}/compiled/a.mp4` });
      getDb().prepare('UPDATE media_items SET media_source = NULL, processing_status = NULL WHERE id = ?').run(vid);

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.body.videos.map((v: { id: string }) => v.id)).toEqual([vid]);
    });

    it('hides empty-string compiled_path videos from non-owners', async () => {
      const tripId = createTrip(owner.userId);
      createMediaItem(tripId, 'video', { compiledPath: '' });

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.body.videos).toHaveLength(0);
    });
  });

  describe('visibility filtering', () => {
    it('should only return public media items for unauthenticated access', async () => {
      const tripId = createTrip(owner.userId);

      const publicImg = createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });
      const publicVid = createMediaItem(tripId, 'video', { visibility: 'public', compiledPath: 'compiled/v1.mp4' });
      createMediaItem(tripId, 'video', { visibility: 'private', compiledPath: 'compiled/v2.mp4' });

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(publicImg);
      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(publicVid);
    });

    it('should only return public media items for non-owner authenticated user', async () => {
      const tripId = createTrip(owner.userId);

      const publicImg = createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });
      const publicVid = createMediaItem(tripId, 'video', { visibility: 'public', compiledPath: 'compiled/v1.mp4' });
      createMediaItem(tripId, 'video', { visibility: 'private', compiledPath: 'compiled/v2.mp4' });

      const other = createTestUser('regular');
      const res = await request(await local())
        .get(`/api/trips/${tripId}/gallery`)
        .set('Authorization', `Bearer ${other.token}`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(publicImg);
      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(publicVid);
    });

    it('should return all media items for the trip owner', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });
      createMediaItem(tripId, 'video', { visibility: 'public', compiledPath: 'compiled/v1.mp4' });
      createMediaItem(tripId, 'video', { visibility: 'private', compiledPath: 'compiled/v2.mp4' });

      const res = await request(await local())
        .get(`/api/trips/${tripId}/gallery`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(2);
      expect(res.body.videos).toHaveLength(2);
    });

    it('should return all media items for an admin', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });
      createMediaItem(tripId, 'video', { visibility: 'public', compiledPath: 'compiled/v1.mp4' });
      createMediaItem(tripId, 'video', { visibility: 'private', compiledPath: 'compiled/v2.mp4' });

      const admin = createTestUser('admin');
      const res = await request(await local())
        .get(`/api/trips/${tripId}/gallery`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(2);
      expect(res.body.videos).toHaveLength(2);
    });

    it('should return empty arrays when all media is private and user is not owner', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image', { visibility: 'private' });
      createMediaItem(tripId, 'video', { visibility: 'private' });

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(0);
      expect(res.body.videos).toHaveLength(0);
    });
  });

  // Trip_Visibility is a discovery control, not an access control. An unlisted
  // trip remains reachable by direct link, and media exposure stays governed by
  // media_items.visibility alone. See multi-user-system 需求 9 AC 9/10.
  describe('unlisted trips remain link-accessible', () => {
    function makeUnlisted(tripId: string): void {
      getDb().prepare("UPDATE trips SET visibility = 'unlisted' WHERE id = ?").run(tripId);
    }

    it('should serve the gallery of an unlisted trip to an anonymous visitor', async () => {
      const tripId = createTrip(owner.userId);
      makeUnlisted(tripId);
      const img = createMediaItem(tripId, 'image', { visibility: 'public' });

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);
      expect(res.body.trip.id).toBe(tripId);
      expect(res.body.trip.visibility).toBe('unlisted');
      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(img);
    });

    it('should still filter media by media visibility on an unlisted trip', async () => {
      const tripId = createTrip(owner.userId);
      makeUnlisted(tripId);
      const publicImg = createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });
      const publicVid = createMediaItem(tripId, 'video', { visibility: 'public', compiledPath: 'compiled/v1.mp4' });
      createMediaItem(tripId, 'video', { visibility: 'private', compiledPath: 'compiled/v2.mp4' });

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);
      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(publicImg);
      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(publicVid);
    });

    it('should give the owner unfiltered access to their own unlisted trip', async () => {
      const tripId = createTrip(owner.userId);
      makeUnlisted(tripId);
      createMediaItem(tripId, 'image', { visibility: 'public' });
      createMediaItem(tripId, 'image', { visibility: 'private' });

      const res = await request(await local())
        .get(`/api/trips/${tripId}/gallery`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(res.status).toBe(200);
      expect(res.body.images).toHaveLength(2);
    });
  });

  describe('category filtering', () => {
    function setCategory(mediaId: string, category: string): void {
      const db = getDb();
      db.prepare('UPDATE media_items SET category = ? WHERE id = ?').run(category, mediaId);
    }

    it('should return only images matching the specified category', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      const img2 = createMediaItem(tripId, 'image');
      const img3 = createMediaItem(tripId, 'image');
      setCategory(img1, 'landscape');
      setCategory(img2, 'people');
      setCategory(img3, 'landscape');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?category=landscape`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(2);
      const ids = res.body.images.map((i: any) => i.item.id);
      expect(ids).toContain(img1);
      expect(ids).toContain(img3);
    });

    it('category=unclassified returns unclassified photos and photos without a category', async () => {
      const tripId = createTrip(owner.userId);
      const a = createMediaItem(tripId, 'image');
      const b = createMediaItem(tripId, 'image');
      const c = createMediaItem(tripId, 'image');
      setCategory(a, 'unclassified');
      setCategory(c, 'animal');
      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?category=unclassified`);
      expect(res.status).toBe(200);
      expect(res.body.images.map((i: any) => i.item.id).sort()).toEqual([a, b].sort());
    });

    it('should return all media when no category parameter is provided', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      const img2 = createMediaItem(tripId, 'image');
      setCategory(img1, 'landscape');
      setCategory(img2, 'people');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(2);
    });

    it('should return empty results when no media matches the category', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image');
      setCategory(createMediaItem(tripId, 'image'), 'landscape');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?category=animal`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(0);
    });

    it('should ignore invalid category values and return all media', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image');
      createMediaItem(tripId, 'image');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?category=invalid`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(2);
    });

    it('should include category field in image items', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      setCategory(img1, 'people');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.category).toBe('people');
    });

    it('should filter videos by category too', async () => {
      const tripId = createTrip(owner.userId);

      const vid1 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v1.mp4' });
      const vid2 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v2.mp4' });
      setCategory(vid1, 'animal');
      setCategory(vid2, 'landscape');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?category=animal`);
      expect(res.status).toBe(200);

      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(vid1);
    });
  });

  describe('tag filtering', () => {
    it('should return only images with the specified tag', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      const img2 = createMediaItem(tripId, 'image');
      createTag(img1, 'sunset');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?tag=sunset`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(img1);
    });

    it('should return only videos with the specified tag', async () => {
      const tripId = createTrip(owner.userId);

      const vid1 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v1.mp4' });
      const vid2 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v2.mp4' });
      createTag(vid1, 'beach');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?tag=beach`);
      expect(res.status).toBe(200);

      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(vid1);
      expect(res.body.images).toHaveLength(0);
    });

    it('should normalize the tag query parameter (lowercase, no spaces)', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      createTag(img1, 'mytrip');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?tag=My Trip`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(img1);
    });

    it('should return empty results when no media matches the tag', async () => {
      const tripId = createTrip(owner.userId);

      createMediaItem(tripId, 'image');
      createMediaItem(tripId, 'video');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?tag=nonexistent`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(0);
      expect(res.body.videos).toHaveLength(0);
    });

    it('should return all media when no tag parameter is provided', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      const vid1 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v1.mp4' });
      createTag(img1, 'sunset');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.videos).toHaveLength(1);
    });

    it('should filter both images and videos with the same tag', async () => {
      const tripId = createTrip(owner.userId);

      const img1 = createMediaItem(tripId, 'image');
      const vid1 = createMediaItem(tripId, 'video', { compiledPath: 'compiled/v1.mp4' });
      const img2 = createMediaItem(tripId, 'image');
      createTag(img1, '2024-01');
      createTag(vid1, '2024-01');

      const res = await request(await local()).get(`/api/trips/${tripId}/gallery?tag=2024-01`);
      expect(res.status).toBe(200);

      expect(res.body.images).toHaveLength(1);
      expect(res.body.images[0].item.id).toBe(img1);
      expect(res.body.videos).toHaveLength(1);
      expect(res.body.videos[0].id).toBe(vid1);
    });
  });
});
