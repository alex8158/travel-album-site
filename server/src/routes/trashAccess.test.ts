// Trash routes: access matrix (anonymous / other user / trip owner / admin) on public and private trips.
// A trip's trash zone is the owner's and the admin's only, even when the trip is public
// (multi-user-system 需求: Owner_Or_Admin_Rule on routes/trash.ts, FORBIDDEN on denial).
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

const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api', trashRouter);
app.use(globalErrorHandler);

type User = { userId: string; token: string };
function user(role: 'admin' | 'regular'): User {
  const userId = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'hash', ?, 'active', ?, ?)`)
    .run(userId, `u_${userId.slice(0, 8)}`, role, now, now);
  return { userId, token: signToken({ userId, role }) };
}
function trip(ownerId: string, visibility: 'public' | 'private' | 'unlisted'): string {
  const id = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?, ?)`).run(id, visibility, ownerId, now, now);
  return id;
}
function media(tripId: string, ownerId: string, status: string, reason: string | null = 'scene_redundant'): string {
  const id = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, user_id, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', 'secret-name.jpg', 1, ?, ?, ?, ?)`).run(id, tripId, `${tripId}/originals/${id}.jpg`, status, reason, ownerId, new Date().toISOString());
  return id;
}
const status = (id: string) => (getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(id) as { status: string }).status;

describe('trash routes access matrix', () => {
  let owner: User, other: User, admin: User;
  beforeEach(() => {
    const db = getDb();
    for (const t of ['video_segments', 'upload_sessions', 'media_tags', 'compile_jobs', 'media_items', 'duplicate_groups', 'trips']) db.exec(`DELETE FROM ${t}`);
    owner = user('regular'); other = user('regular'); admin = user('admin');
  });
  afterEach(() => closeDb());
  const as = (u: User | null) => (r: request.Test) => (u ? r.set('Authorization', `Bearer ${u.token}`) : r);

  for (const visibility of ['public', 'unlisted', 'private'] as const) {
    describe(`${visibility} trip`, () => {
      it('GET /api/trips/:id/trash: anonymous 401, other user 403 without data, owner and admin 200', async () => {
        const t = trip(owner.userId, visibility);
        media(t, owner.userId, 'trashed'); media(t, owner.userId, 'active');
        const srv = await listenLocal(app);
        const anon = await request(srv).get(`/api/trips/${t}/trash`);
        expect(anon.status).toBe(401);
        const o = await as(other)(request(srv).get(`/api/trips/${t}/trash`));
        expect(o.status).toBe(403);
        expect(o.body.error.code).toBe('FORBIDDEN');
        expect(JSON.stringify(o.body)).not.toContain('secret-name');
        for (const u of [owner, admin]) {
          const r = await as(u)(request(srv).get(`/api/trips/${t}/trash`));
          expect(r.status).toBe(200);
          expect(r.body).toHaveLength(1);
          expect(r.body[0].originalFilename).toBe('secret-name.jpg');
        }
      });
      it('DELETE /api/trips/:id/trash (clear): anonymous 401, other user 403 and nothing deleted; owner may clear', async () => {
        const t = trip(owner.userId, visibility);
        const m = media(t, owner.userId, 'trashed');
        const srv = await listenLocal(app);
        expect((await request(srv).delete(`/api/trips/${t}/trash`)).status).toBe(401);
        expect((await as(other)(request(srv).delete(`/api/trips/${t}/trash`))).status).toBe(403);
        expect(status(m)).toBe('trashed');
        expect((await as(owner)(request(srv).delete(`/api/trips/${t}/trash`))).status).toBe(200);
        expect(status(m)).toBe('deleted');
      });
      it('PUT /api/media/:id/restore: anonymous 401, other user 403 and still trashed; owner and admin restore', async () => {
        const t = trip(owner.userId, visibility);
        const m1 = media(t, owner.userId, 'trashed'); const m2 = media(t, owner.userId, 'trashed');
        const srv = await listenLocal(app);
        expect((await request(srv).put(`/api/media/${m1}/restore`)).status).toBe(401);
        expect((await as(other)(request(srv).put(`/api/media/${m1}/restore`))).status).toBe(403);
        expect(status(m1)).toBe('trashed');
        expect((await as(owner)(request(srv).put(`/api/media/${m1}/restore`))).status).toBe(200);
        expect((await as(admin)(request(srv).put(`/api/media/${m2}/restore`))).status).toBe(200);
        expect([status(m1), status(m2)]).toEqual(['active', 'active']);
      });
      it('PUT /api/trips/:id/media/trash: other user 403 and nothing moved', async () => {
        const t = trip(owner.userId, visibility);
        const m = media(t, owner.userId, 'active', null);
        const srv = await listenLocal(app);
        expect((await request(srv).put(`/api/trips/${t}/media/trash`).send({ mediaIds: [m] })).status).toBe(401);
        expect((await as(other)(request(srv).put(`/api/trips/${t}/media/trash`).send({ mediaIds: [m] }))).status).toBe(403);
        expect(status(m)).toBe('active');
      });
    });
  }

  it('GET /api/trips/:id/trash for a trip that does not exist: 404 NOT_FOUND', async () => {
    const r = await as(owner)(request(await listenLocal(app)).get(`/api/trips/${uuidv4()}/trash`));
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
  });
});
