// G-23 condition with G-25: a PRIVATE photo that is both the trip cover and a duplicate-group member.
// The public list still names the cover (agreed behaviour), but neither anonymous nor another user can turn
// that id into content, version paths, analysis data or group/member data. Public cover and owner access stay.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import sharp from 'sharp';
import { getStorageProvider } from '../storage/factory';
import tripsRouter from './trips';
import galleryRouter from './gallery';
import mediaServingRouter from './mediaServing';
import duplicateGroupsRouter from './duplicateGroups';
import duplicateGroupItemsRouter from './duplicateGroupItems';
import mediaVersionsRouter from './mediaVersions';
import mediaAnalysisRouter from './mediaAnalysis';

const app = express();
app.use(express.json());
app.use('/api/trips', tripsRouter);
app.use('/api/duplicate-groups', duplicateGroupsRouter);
app.use('/api/media', mediaServingRouter);
app.use('/api/trips', galleryRouter);
app.use('/api/media/:mediaId/versions', mediaVersionsRouter);
app.use('/api/media/:mediaId/analysis', mediaAnalysisRouter);
app.use('/api/duplicate-groups/:groupId/items', duplicateGroupItemsRouter);

describe('private cover that is also a duplicate-group member (G-23 / G-25)', () => {
  const trips: string[] = []; const users: string[] = [];
  let ownerTok: string, otherTok: string, tripId: string, publicTrip: string, cover: string, sibling: string, pubCover: string, group: string, item: string;

  function user(): string {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(id, `pc_${id.slice(0, 8)}`, now, now);
    users.push(id); return id;
  }
  beforeEach(async () => {
    const db = getDb(); const now = new Date().toISOString();
    const owner = user(), other = user();
    ownerTok = signToken({ userId: owner, role: 'regular' }); otherTok = signToken({ userId: other, role: 'regular' });
    tripId = `pc-trip-${uuidv4().slice(0, 8)}`; publicTrip = `pc-trip-${uuidv4().slice(0, 8)}`; trips.push(tripId, publicTrip);
    cover = uuidv4(); sibling = uuidv4(); pubCover = uuidv4(); group = uuidv4(); item = uuidv4();
    for (const t of [tripId, publicTrip]) db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(t, owner, now, now);
    db.prepare('INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at) VALUES (?, ?, ?, 2, ?)').run(group, tripId, cover, now);
    const media = (id: string, t: string, vis: string, g: string | null) => db.prepare(`INSERT INTO media_items (id, trip_id, file_path, thumbnail_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, duplicate_group_id, created_at)
      VALUES (?, ?, ?, NULL, 'image', 'image/jpeg', 'secret-name.jpg', 1, 'active', ?, ?, ?, ?)`).run(id, t, `${t}/originals/${id}.jpg`, vis, owner, g, now);
    media(cover, tripId, 'private', group); media(sibling, tripId, 'private', group); media(pubCover, publicTrip, 'public', null);
    db.prepare('UPDATE trips SET cover_image_id = ? WHERE id = ?').run(cover, tripId);
    db.prepare('UPDATE trips SET cover_image_id = ? WHERE id = ?').run(pubCover, publicTrip);
    db.prepare(`INSERT INTO duplicate_group_items (id, group_id, media_id, similarity_score, reason, created_at) VALUES (?, ?, ?, 0.97, 'secret-reason', ?)`).run(item, group, cover, now);
    db.prepare(`INSERT INTO media_versions (id, media_id, version_type, file_path, status, created_at) VALUES (?, ?, 'preview', 'secret/preview.jpg', 'ready', ?)`).run(uuidv4(), cover, now);
    db.prepare(`INSERT INTO media_analysis (id, media_id, blur_score, reason, created_at) VALUES (?, ?, 0.3, 'secret-analysis', ?)`).run(uuidv4(), cover, now);
    const jpg = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 0, g: 128, b: 0 } } }).jpeg().toBuffer();
    await getStorageProvider().save(`${publicTrip}/originals/${pubCover}.jpg`, jpg);
  });
  afterEach(async () => {
    await getStorageProvider().delete(`${publicTrip}/originals/${pubCover}.jpg`).catch(() => {});
    const db = getDb();
    for (const t of trips.splice(0)) {
      db.prepare('UPDATE trips SET cover_image_id = NULL WHERE id = ?').run(t);
      db.prepare('DELETE FROM duplicate_group_items WHERE group_id IN (SELECT id FROM duplicate_groups WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM media_versions WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM media_analysis WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(t);
      db.prepare('UPDATE media_items SET duplicate_group_id = NULL WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM duplicate_groups WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    closeDb();
  });
  const get = async (url: string, tok?: string) => { const r = request(await listenLocal(app)).get(url); return tok ? r.set('Authorization', `Bearer ${tok}`) : r; };

  it('public list names the private cover (agreed), but the id yields nothing for anonymous or another user', async () => {
    const list = await get('/api/trips');
    expect(JSON.stringify(list.body)).toContain(cover);
    for (const tok of [undefined, otherTok]) {
      const who = tok ? 'other' : 'anonymous';
      for (const u of [`/api/media/${cover}/thumbnail`, `/api/media/${cover}/original`, `/api/media/${cover}/raw`]) expect((await get(u, tok)).status, `${who} ${u}`).toBe(404);
      for (const u of [`/api/media/${cover}/versions`, `/api/media/${cover}/analysis?history=true`, `/api/duplicate-groups/${group}/images`, `/api/duplicate-groups/${group}/items`]) {
        const r = await get(u, tok);
        expect(r.status, `${who} ${u}`).toBe(tok ? 404 : 401);
        expect(JSON.stringify(r.body)).not.toMatch(/secret/);
      }
      // the public gallery does not reveal the private photos or their group
      const g = await get(`/api/trips/${tripId}/gallery`, tok);
      expect(g.status).toBe(200);
      expect(JSON.stringify(g.body)).not.toContain(sibling);
      expect(JSON.stringify(g.body)).not.toContain(group);
      expect(g.body.images).toEqual([]);
    }
  });

  it('a public cover still loads for anonymous; the owner still reads everything', async () => {
    const th = await get(`/api/media/${pubCover}/thumbnail`);
    expect(th.status).toBe(200);
    expect(th.headers['content-type']).toMatch(/image\//);
    for (const u of [`/api/media/${cover}/versions`, `/api/media/${cover}/analysis`, `/api/duplicate-groups/${group}/images`, `/api/duplicate-groups/${group}/items`]) {
      expect((await get(u, ownerTok)).status, u).toBe(200);
    }
    const g = await get(`/api/trips/${tripId}/gallery`, ownerTok);
    expect(g.body.images.map((i: { item: { id: string } }) => i.item.id)).toEqual([cover]);
  });
});
