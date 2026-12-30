// Restore protection (trash-zone 需求 1, round 57):
//  - AC 15: a restored non-default member of a historical duplicate group is listed in the owner
//    gallery, the public gallery and /api/users/me/trips/:id/gallery; nothing else changes.
//  - AC 16–17: file availability of protected photos ('ok' / 'missing' / 'unavailable').
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';

const storage = vi.hoisted(() => ({ missing: new Set<string>(), failing: new Set<string>() }));
vi.mock('../storage/factory', () => ({
  getStorageProvider: () => ({
    exists: async (p: string) => {
      if (storage.failing.has(p)) throw new Error('storage timeout');
      return !storage.missing.has(p);
    },
  }),
}));

import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { authMiddleware } from '../middleware/auth';
import { globalErrorHandler } from '../middleware/errorHandler';
import trashRouter from './trash';
import myRouter from './my';
import galleryRouter from './gallery';
import usersRouter from './users';

const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api/my', myRouter);
app.use('/api/users', usersRouter);
app.use('/api/trips', galleryRouter);
app.use('/api', trashRouter);
app.use(globalErrorHandler);

let owner: { userId: string; token: string };
let tripId: string;
const ids: Record<string, string> = {};
const path = (n: string) => `${tripId}/originals/${n}.jpg`;
function media(name: string, status: string, reason: string | null, groupId: string | null) {
  ids[name] = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, user_id, visibility, duplicate_group_id, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, ?, ?, ?, 'public', ?, ?)`).run(ids[name], tripId, path(name), `${name}.jpg`, status, reason, owner.userId, groupId, new Date().toISOString());
}
beforeEach(() => {
  storage.missing = new Set(); storage.failing = new Set();
  const db = getDb(); const now = new Date().toISOString();
  const userId = uuidv4();
  db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(userId, `v_${userId.slice(0, 8)}`, now, now);
  owner = { userId, token: signToken({ userId, role: 'regular' }) };
  tripId = uuidv4();
  db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(tripId, userId, now, now);
  // historical group G: default D (active), members M1 / M2 (trashed as duplicates), X (active member, hidden in B)
  const g = uuidv4();
  db.pragma('foreign_keys = OFF');
  db.prepare(`INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at) VALUES (?, ?, NULL, 4, ?)`).run(g, tripId, now);
  media('D', 'active', null, g); media('M1', 'trashed', 'duplicate', g); media('M2', 'trashed', 'duplicate', g); media('X', 'active', null, g);
  media('U', 'active', null, null);
  db.prepare('UPDATE duplicate_groups SET default_image_id = ? WHERE id = ?').run(ids.D, g);
  db.pragma('foreign_keys = ON');
});
afterEach(() => closeDb());

const as = (r: request.Test) => r.set('Authorization', `Bearer ${owner.token}`);
const names = (list: Array<{ item: { id: string } }>) => list.map((i) => Object.keys(ids).find((k) => ids[k] === i.item.id)).sort();
async function listings(srv: any) {
  const my = (await as(request(srv).get(`/api/my/trips/${tripId}/gallery`))).body.images;
  const me = (await as(request(srv).get(`/api/users/me/trips/${tripId}/gallery`))).body.images;
  const pub = (await request(srv).get(`/api/trips/${tripId}/gallery`)).body.images;
  return { my: names(my), me: names(me), pub: names(pub), raw: my };
}

describe('restored members of historical duplicate groups are listed', () => {
  it('B listing without protection: only the default and ungrouped photos (unchanged)', async () => {
    const srv = await listenLocal(app);
    const l = await listings(srv);
    expect([l.my, l.me, l.pub]).toEqual([['D', 'U'], ['D', 'U'], ['D', 'U']]);
  });

  it('after restore the member is listed in all three galleries, on reload too; the other hidden members are not', async () => {
    const srv = await listenLocal(app);
    expect((await as(request(srv).put(`/api/media/${ids.M1}/restore`))).status).toBe(200);
    for (let reload = 0; reload < 2; reload++) {
      const l = await listings(srv);
      expect([l.my, l.me, l.pub]).toEqual([['D', 'M1', 'U'], ['D', 'M1', 'U'], ['D', 'M1', 'U']]);
    }
    const m1 = (await listings(srv)).raw.find((i: any) => i.item.id === ids.M1);
    expect(m1).toMatchObject({ isDefault: false, userKept: true, fileStatus: 'ok' });
    expect(m1.duplicateGroup).toBeUndefined(); // not a second "🔄 N张" entry for the group
  });

  it('two restored members are both listed; cancelling the protection does not hide the photo (round 58)', async () => {
    const srv = await listenLocal(app);
    await as(request(srv).put(`/api/media/${ids.M1}/restore`));
    await as(request(srv).put(`/api/media/${ids.M2}/restore`));
    expect((await listings(srv)).my).toEqual(['D', 'M1', 'M2', 'U']);
    await as(request(srv).delete(`/api/media/${ids.M2}/keep`));
    for (let reload = 0; reload < 2; reload++) {
      const l = await listings(srv);
      expect([l.my, l.me, l.pub]).toEqual([['D', 'M1', 'M2', 'U'], ['D', 'M1', 'M2', 'U'], ['D', 'M1', 'M2', 'U']]);
    }
    // the restored photos left the historical group; the group keeps its default and the hidden member X
    const g = getDb().prepare('SELECT duplicate_group_id g FROM media_items WHERE id = ?');
    expect([ids.M1, ids.M2, ids.D, ids.X].map((i) => (g.get(i) as any).g === null)).toEqual([true, true, false, false]);
    expect(getDb().prepare('SELECT image_count n FROM duplicate_groups WHERE default_image_id = ?').get(ids.D)).toEqual({ n: 2 });
  });

  it('a member the user hid by picking another default (active, never trashed) stays hidden (B rule unchanged)', async () => {
    const srv = await listenLocal(app);
    expect((await listings(srv)).my).not.toContain('X');
    await as(request(srv).put(`/api/media/${ids.M1}/restore`));
    expect((await listings(srv)).my).not.toContain('X');
  });

  it('a restored photo that is the group default is listed once', async () => {
    const srv = await listenLocal(app);
    getDb().prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'duplicate' WHERE id = ?").run(ids.D);
    await as(request(srv).put(`/api/media/${ids.D}/restore`));
    expect((await listings(srv)).my).toEqual(['D', 'U']);
  });
});

describe('file availability of protected photos', () => {
  it('restore of a photo whose file is missing: restored and protected, the response and the gallery say "missing"', async () => {
    storage.missing.add(path('M1'));
    const srv = await listenLocal(app);
    const r = await as(request(srv).put(`/api/media/${ids.M1}/restore`));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'active', userKept: true, fileStatus: 'missing' });
    const m1 = (await listings(srv)).raw.find((i: any) => i.item.id === ids.M1);
    expect(m1).toMatchObject({ userKept: true, fileStatus: 'missing' });
    expect(getDb().prepare('SELECT count(*) n FROM media_user_keeps WHERE media_id = ?').get(ids.M1)).toEqual({ n: 1 });
  });

  it('a storage that cannot answer is reported as "unavailable" (temporary), not as missing; unprotected photos get no check', async () => {
    storage.failing.add(path('M1'));
    const srv = await listenLocal(app);
    const r = await as(request(srv).put(`/api/media/${ids.M1}/restore`));
    expect(r.body.fileStatus).toBe('unavailable');
    const raw = (await listings(srv)).raw;
    expect(raw.find((i: any) => i.item.id === ids.M1).fileStatus).toBe('unavailable');
    for (const n of ['D', 'U']) expect(raw.find((i: any) => i.item.id === ids[n]).fileStatus).toBeUndefined();
  });

  it('the public gallery exposes neither the protection nor the file status', async () => {
    storage.missing.add(path('M1'));
    const srv = await listenLocal(app);
    await as(request(srv).put(`/api/media/${ids.M1}/restore`));
    const pub = await request(srv).get(`/api/trips/${tripId}/gallery`);
    expect(JSON.stringify(pub.body)).not.toMatch(/userKept|fileStatus/);
  });
});
