// G-18 / H-5: the public share surface (anonymous and other users on public and unlisted trips) carries no
// owner userId and no stored path; owner/admin responses keep them; the cover id stays (G-23 ruling).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import tripsRouter from './trips';
import galleryRouter from './gallery';
import highlightsRouter from './highlights';

const app = express();
app.use(express.json());
app.use('/api/trips', highlightsRouter);
app.use('/api/trips', tripsRouter);
app.use('/api/trips', galleryRouter);

const INTERNAL = /"(userId|filePath|thumbnailPath|optimizedPath|compiledPath|perceptualHash|phash|trashedReason|processingError|duplicateGroupId|duplicateGroup)"/;

describe('public share surface fields (G-18 / H-5)', () => {
  const trips: string[] = []; const users: string[] = [];
  let ownerId: string, ownerTok: string, otherTok: string, adminTok: string;
  function user(role: 'regular' | 'admin') {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`).run(id, `pf_${id.slice(0, 8)}`, role, now, now);
    users.push(id); return id;
  }
  function trip(vis: 'public' | 'unlisted'): string {
    const db = getDb(); const now = new Date().toISOString();
    const t = `pf-trip-${uuidv4().slice(0, 8)}`; trips.push(t);
    db.prepare(`INSERT INTO trips (id, title, description, visibility, user_id, created_at, updated_at) VALUES (?, '海边', 'desc', ?, ?, ?, ?)`).run(t, vis, ownerId, now, now);
    const g = uuidv4(), img = uuidv4(), solo = uuidv4(), vid = uuidv4();
    db.prepare('INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at) VALUES (?, ?, ?, 1, ?)').run(g, t, img, now);
    const ins = db.prepare(`INSERT INTO media_items (id, trip_id, file_path, thumbnail_path, optimized_path, compiled_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, duplicate_group_id, category, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 'public', ?, ?, 'landscape', ?)`);
    ins.run(img, t, `${t}/originals/${img}.jpg`, `${t}/thumbnails/${img}.webp`, `${t}/optimized/${img}_opt.jpg`, null, 'image', 'image/jpeg', 'a.jpg', ownerId, g, now);
    ins.run(solo, t, `${t}/originals/${solo}.jpg`, null, null, null, 'image', 'image/jpeg', 'b.jpg', ownerId, null, now);
    ins.run(vid, t, `${t}/originals/${vid}.mp4`, null, null, `${t}/compiled/${vid}.mp4`, 'video', 'video/mp4', 'v.mp4', ownerId, null, now);
    db.prepare('UPDATE trips SET cover_image_id = ? WHERE id = ?').run(img, t);
    db.prepare(`INSERT INTO highlight_results (id, trip_id, photo_id, is_highlight, is_highlight_tier, reason, batch_index, evaluated_at) VALUES (?, ?, ?, 1, 1, 'nice', 0, ?)`).run(uuidv4(), t, solo, now);
    return t;
  }
  beforeEach(() => {
    ownerId = user('regular'); const other = user('regular'), admin = user('admin');
    ownerTok = signToken({ userId: ownerId, role: 'regular' }); otherTok = signToken({ userId: other, role: 'regular' }); adminTok = signToken({ userId: admin, role: 'admin' });
  });
  afterEach(() => {
    const db = getDb();
    for (const t of trips.splice(0)) {
      db.prepare('UPDATE trips SET cover_image_id = NULL WHERE id = ?').run(t);
      db.prepare('DELETE FROM highlight_results WHERE trip_id = ?').run(t);
      db.prepare('UPDATE media_items SET duplicate_group_id = NULL WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM duplicate_groups WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    closeDb();
  });
  const get = async (url: string, tok?: string) => { const r = request(await listenLocal(app)).get(url); return tok ? r.set('Authorization', `Bearer ${tok}`) : r; };

  it.each(['public', 'unlisted'] as const)('%s trip: anonymous and other users get no internal fields; display fields and cover remain', async (vis) => {
    const t = trip(vis);
    for (const tok of [undefined, otherTok]) {
      for (const url of [`/api/trips/${t}`, `/api/trips/${t}/gallery`, `/api/trips/${t}/tier-photos`, `/api/trips/${t}/highlight-photos`]) {
        const res = await get(url, tok);
        expect(res.status, url).toBe(200);
        expect(JSON.stringify(res.body), url).not.toMatch(INTERNAL);
        expect(JSON.stringify(res.body), url).not.toContain(ownerId);
        expect(JSON.stringify(res.body), url).not.toMatch(/originals\/|thumbnails\/|optimized\/|compiled\//);
      }
      const trip1 = (await get(`/api/trips/${t}`, tok)).body;
      expect(trip1).toMatchObject({ id: t, title: '海边', description: 'desc', visibility: vis });
      expect(trip1.coverImageId).toBeTruthy(); // G-23: cover id kept
      const g = (await get(`/api/trips/${t}/gallery`, tok)).body;
      expect(g.videos).toHaveLength(1);
      expect(g.videos[0]).toMatchObject({ originalFilename: 'v.mp4', mediaType: 'video', thumbnailUrl: expect.stringMatching(/^\/api\/media\/.+\/thumbnail$/) });
      expect(g.images.every((i: { thumbnailUrl: string; originalUrl: string }) => i.thumbnailUrl.startsWith('/api/media/') && i.originalUrl.startsWith('/api/media/'))).toBe(true);
      const tier = (await get(`/api/trips/${t}/highlight-photos`, tok)).body.photos;
      expect(tier[0]).toMatchObject({ category: 'landscape', thumbnailUrl: expect.stringContaining('/api/media/') });
    }
  });

  it('owner and admin responses keep userId and stored paths (owner pages unchanged)', async () => {
    const t = trip('public');
    for (const tok of [ownerTok, adminTok]) {
      expect((await get(`/api/trips/${t}`, tok)).body.userId).toBe(ownerId);
      const g = (await get(`/api/trips/${t}/gallery`, tok)).body;
      expect(g.trip.userId).toBe(ownerId);
      expect(g.videos[0].filePath).toMatch(/originals\//);
      expect((await get(`/api/trips/${t}/highlight-photos`, tok)).body.photos[0].filePath).toMatch(/originals\//);
    }
  });

  it('public list GET /api/trips has no userId or paths (unchanged contract)', async () => {
    trip('public');
    const res = await get('/api/trips');
    expect(JSON.stringify(res.body)).not.toMatch(INTERNAL);
  });
});
