// User restore protection (trash-zone 需求 1) through the HTTP routes: restore writes the
// protection in the same transaction, a manual delete cancels it (and a failed delete keeps it),
// DELETE /api/media/:id/keep cancels it, the owner gallery shows it, and the access matrix
// (anonymous / other user / uploader / owner / admin) on public, unlisted and private trips.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../../test-support/localServer';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { authMiddleware } from '../middleware/auth';
import { globalErrorHandler } from '../middleware/errorHandler';
import trashRouter from './trash';
import myRouter from './my';
import galleryRouter from './gallery';

const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api/my', myRouter);
app.use('/api/trips', galleryRouter);
app.use('/api', trashRouter);
app.use(globalErrorHandler);

type User = { userId: string; token: string };
function user(role: 'admin' | 'regular'): User {
  const userId = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'hash', ?, 'active', ?, ?)`)
    .run(userId, `u_${userId.slice(0, 8)}`, role, now, now);
  return { userId, token: signToken({ userId, role }) };
}
function trip(ownerId: string, visibility: 'public' | 'private' | 'unlisted' = 'public'): string {
  const id = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?, ?)`).run(id, visibility, ownerId, now, now);
  return id;
}
function media(tripId: string, uploaderId: string, status: string, reason: string | null = 'scene_redundant'): string {
  const id = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, user_id, visibility, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, ?, ?, ?, 'public', ?)`).run(id, tripId, `${tripId}/originals/${id}.jpg`, `${id.slice(0, 6)}.jpg`, status, reason, uploaderId, new Date().toISOString());
  return id;
}
const state = (id: string) => getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id) as { status: string; trashed_reason: string | null };
const keepRow = (id: string) => getDb().prepare('SELECT kept_by, source, prev_reason FROM media_user_keeps WHERE media_id = ?').get(id) as
  { kept_by: string; source: string; prev_reason: string | null } | undefined;

describe('restore protection routes', () => {
  let owner: User, other: User, admin: User, uploader: User;
  beforeEach(() => {
    const db = getDb();
    for (const t of ['media_user_keeps', 'video_segments', 'upload_sessions', 'media_tags', 'compile_jobs', 'media_items', 'duplicate_groups', 'trips']) db.exec(`DELETE FROM ${t}`);
    owner = user('regular'); other = user('regular'); admin = user('admin'); uploader = user('regular');
  });
  afterEach(() => closeDb());
  const as = (u: User | null) => (r: request.Test) => (u ? r.set('Authorization', `Bearer ${u.token}`) : r);

  it('restore puts the photo back and records the protection with the previous reason, in one step', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed', 'scene_redundant');
    const r = await as(owner)(request(await listenLocal(app)).put(`/api/media/${m}/restore`));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: m, status: 'active', userKept: true });
    expect(state(m)).toEqual({ status: 'active', trashed_reason: null });
    expect(keepRow(m)).toEqual({ kept_by: owner.userId, source: 'restore', prev_reason: 'scene_redundant' });
  });

  it('every restorable reason gets protection, including a manual delete and a cancelled upload (ruling D7)', async () => {
    const t = trip(owner.userId);
    const srv = await listenLocal(app);
    for (const reason of ['blur', 'overexposure', 'duplicate', 'global_similarity', 'scene_redundant', 'ai_screening', 'manual', 'upload_cancelled', 'blur,duplicate']) {
      const m = media(t, owner.userId, 'trashed', reason);
      expect((await as(owner)(request(srv).put(`/api/media/${m}/restore`))).status).toBe(200);
      expect(keepRow(m)?.prev_reason).toBe(reason);
    }
  });

  it('a repeated restore is refused (400) and leaves exactly one protection record', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed');
    const srv = await listenLocal(app);
    expect((await as(owner)(request(srv).put(`/api/media/${m}/restore`))).status).toBe(200);
    const again = await as(admin)(request(srv).put(`/api/media/${m}/restore`));
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_STATUS');
    expect(keepRow(m)?.kept_by).toBe(owner.userId);
    expect(getDb().prepare('SELECT count(*) n FROM media_user_keeps WHERE media_id = ?').get(m)).toEqual({ n: 1 });
  });

  it('concurrent restores of the same photo: one succeeds, the other gets 400, one record', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed');
    const srv = await listenLocal(app);
    const rs = await Promise.all([owner, admin, owner].map((u) => as(u)(request(srv).put(`/api/media/${m}/restore`))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    expect(getDb().prepare('SELECT count(*) n FROM media_user_keeps WHERE media_id = ?').get(m)).toEqual({ n: 1 });
  });

  it('if writing the protection fails, the restore is rolled back (photo stays in the trash)', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed', 'blur');
    getDb().exec(`CREATE TEMP TRIGGER keeps_fail BEFORE INSERT ON media_user_keeps BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    try {
      const r = await as(owner)(request(await listenLocal(app)).put(`/api/media/${m}/restore`));
      expect(r.status).toBe(500);
      expect(state(m)).toEqual({ status: 'trashed', trashed_reason: 'blur' });
      expect(keepRow(m)).toBeUndefined();
    } finally { getDb().exec('DROP TRIGGER IF EXISTS temp.keeps_fail'); }
  });

  it('manual delete of a protected photo cancels the protection; restoring again protects it again', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed', 'scene_redundant');
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/media/${m}/restore`));
    const del = await as(owner)(request(srv).put(`/api/trips/${t}/media/trash`).send({ mediaIds: [m] }));
    expect(del.body).toEqual({ trashedCount: 1 });
    expect(state(m)).toEqual({ status: 'trashed', trashed_reason: 'manual' });
    expect(keepRow(m)).toBeUndefined();
    expect((await as(owner)(request(srv).put(`/api/media/${m}/restore`))).status).toBe(200);
    expect(keepRow(m)).toMatchObject({ source: 'restore', prev_reason: 'manual' });
  });

  it('a manual delete that fails keeps the photo active and protected (ruling D2)', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed');
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/media/${m}/restore`));
    getDb().exec(`CREATE TEMP TRIGGER keeps_del_fail BEFORE DELETE ON media_user_keeps BEGIN SELECT RAISE(ABORT, 'io error'); END;`);
    try {
      const r = await as(owner)(request(srv).put(`/api/trips/${t}/media/trash`).send({ mediaIds: [m] }));
      expect(r.status).toBe(500);
      expect(state(m)).toEqual({ status: 'active', trashed_reason: null });
      expect(keepRow(m)).toBeDefined();
    } finally { getDb().exec('DROP TRIGGER IF EXISTS temp.keeps_del_fail'); }
  });

  it('a batch manual delete only cancels the protection of the photos it actually moved', async () => {
    const t = trip(owner.userId); const t2 = trip(owner.userId);
    const a = media(t, owner.userId, 'trashed'); const b = media(t, owner.userId, 'trashed'); const elsewhere = media(t2, owner.userId, 'trashed');
    const srv = await listenLocal(app);
    for (const m of [a, b, elsewhere]) await as(owner)(request(srv).put(`/api/media/${m}/restore`));
    const r = await as(owner)(request(srv).put(`/api/trips/${t}/media/trash`).send({ mediaIds: [a, elsewhere] }));
    expect(r.body).toEqual({ trashedCount: 1 });
    expect([keepRow(a), keepRow(b) !== undefined, keepRow(elsewhere) !== undefined]).toEqual([undefined, true, true]);
    expect(state(elsewhere).status).toBe('active');
  });

  it('cancel protection: the photo stays active; a second cancel is harmless', async () => {
    const t = trip(owner.userId);
    const m = media(t, owner.userId, 'trashed');
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/media/${m}/restore`));
    const r1 = await as(owner)(request(srv).delete(`/api/media/${m}/keep`));
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ id: m, userKept: false, wasKept: true });
    expect(state(m).status).toBe('active');
    expect(keepRow(m)).toBeUndefined();
    const r2 = await as(owner)(request(srv).delete(`/api/media/${m}/keep`));
    expect(r2.body).toEqual({ id: m, userKept: false, wasKept: false });
    expect((await as(owner)(request(srv).delete(`/api/media/${uuidv4()}/keep`))).status).toBe(404);
  });

  for (const visibility of ['public', 'unlisted', 'private'] as const) {
    it(`${visibility} trip: restore and cancel — anonymous 401, other user 403 and nothing changes; uploader, owner and admin allowed`, async () => {
      const t = trip(owner.userId, visibility);
      const srv = await listenLocal(app);
      const m = media(t, uploader.userId, 'trashed');
      expect((await request(srv).put(`/api/media/${m}/restore`)).status).toBe(401);
      const o = await as(other)(request(srv).put(`/api/media/${m}/restore`));
      expect(o.status).toBe(403);
      expect(o.body.error.code).toBe('FORBIDDEN');
      expect([state(m).status, keepRow(m)]).toEqual(['trashed', undefined]);
      for (const u of [uploader, owner, admin]) {
        const x = media(t, uploader.userId, 'trashed');
        expect((await as(u)(request(srv).put(`/api/media/${x}/restore`))).status).toBe(200);
        expect(keepRow(x)?.kept_by).toBe(u.userId);
      }
      const k = media(t, uploader.userId, 'trashed');
      await as(owner)(request(srv).put(`/api/media/${k}/restore`));
      expect((await request(srv).delete(`/api/media/${k}/keep`)).status).toBe(401);
      expect((await as(other)(request(srv).delete(`/api/media/${k}/keep`))).status).toBe(403);
      expect(keepRow(k)).toBeDefined();
      for (const u of [uploader, admin, owner]) {
        getDb().prepare("INSERT OR IGNORE INTO media_user_keeps (media_id, trip_id, kept_by, source, created_at) VALUES (?, ?, ?, 'restore', 'x')").run(k, t, owner.userId);
        const r = await as(u)(request(srv).delete(`/api/media/${k}/keep`));
        expect(r.status).toBe(200);
        expect(keepRow(k)).toBeUndefined();
      }
    });
  }

  it('owner gallery marks protected photos; the public gallery does not expose the mark', async () => {
    const t = trip(owner.userId, 'public');
    const kept = media(t, owner.userId, 'trashed'); const plain = media(t, owner.userId, 'active', null);
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/media/${kept}/restore`));
    for (const u of [owner, admin]) {
      const g = await as(u)(request(srv).get(`/api/my/trips/${t}/gallery`));
      expect(g.status).toBe(200);
      const byId = Object.fromEntries(g.body.images.map((i: any) => [i.item.id, i.userKept]));
      expect(byId).toEqual({ [kept]: true, [plain]: false });
    }
    expect((await as(other)(request(srv).get(`/api/my/trips/${t}/gallery`))).status).toBe(403);
    const pub = await request(srv).get(`/api/trips/${t}/gallery`);
    expect(pub.status).toBe(200);
    expect(JSON.stringify(pub.body)).not.toContain('userKept');
  });
});
