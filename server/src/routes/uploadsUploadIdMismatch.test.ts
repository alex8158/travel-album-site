// video-upload-pipeline optional task 5.11 (Property 12, R18-AC1–AC5): a request whose uploadId differs from the
// active session's id is rejected with 409 UPLOAD_ID_MISMATCH on presign, part upload, complete, finalize and abort,
// and the rejected request changes nothing. The matching uploadId is then accepted, so the 409 comes from the check.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fc from 'fast-check';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import uploadsRouter from './uploads';
import { getStorageProvider } from '../storage/factory';

const app = express();
app.use(express.json());
app.use('/api/uploads', uploadsRouter);
const UPLOADS = path.join(__dirname, '..', '..', 'uploads');
const MISMATCH = { error: { code: 'UPLOAD_ID_MISMATCH', message: 'uploadId 不匹配' } };

describe('upload routes: uploadId mismatch → 409 (Property 12)', () => {
  let token: string, tripId: string, ownerId: string;
  const keys: string[] = [];
  beforeEach(() => {
    ownerId = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`)
      .run(ownerId, `um_${ownerId.slice(0, 8)}`, now, now);
    token = signToken({ userId: ownerId, role: 'regular' });
    tripId = `um-trip-${uuidv4().slice(0, 8)}`;
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(tripId, ownerId, now, now);
  });
  afterEach(async () => {
    const db = getDb();
    for (const s of db.prepare('SELECT id, storage_key FROM upload_sessions WHERE trip_id = ?').all(tripId) as Array<{ id: string; storage_key: string }>) {
      await getStorageProvider().abortMultipartUpload(s.storage_key, s.id).catch(() => {});
    }
    for (const k of keys.splice(0)) await getStorageProvider().delete(k).catch(() => {});
    db.prepare('DELETE FROM upload_sessions WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(tripId);
    db.prepare('DELETE FROM users WHERE id = ?').run(ownerId);
    fs.rmSync(path.join(UPLOADS, tripId), { recursive: true, force: true });
    closeDb();
  });

  async function initMultipart() {
    const res = await request(await listenLocal(app)).post('/api/uploads/init').set('Authorization', `Bearer ${token}`)
      .send({ filename: 'big.mp4', fileSize: 200 * 1024 * 1024, tripId });
    expect(res.status).toBe(201);
    expect(res.body.mode).toBe('multipart');
    keys.push(res.body.storageKey);
    return res.body as { mediaId: string; uploadId: string };
  }
  const state = (mediaId: string) => ({
    session: getDb().prepare('SELECT status, updated_at FROM upload_sessions WHERE media_id = ?').get(mediaId),
    media: getDb().prepare('SELECT status, processing_status, trashed_reason FROM media_items WHERE id = ?').get(mediaId),
  });
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  it('every route rejects any other uploadId with 409 and leaves session and media unchanged', async () => {
    const { mediaId, uploadId } = await initMultipart();
    const before = state(mediaId);
    const wrongIds = fc.sample(fc.oneof(fc.uuid(), fc.string({ minLength: 1, maxLength: 40 }), fc.constant(uploadId.toUpperCase()), fc.constant(`${uploadId} `)), 12)
      .filter((w) => w !== uploadId);
    const s = await listenLocal(app);
    for (const wrong of wrongIds) {
      const calls = {
        presign: auth(request(s).post(`/api/uploads/${mediaId}/parts/presign`)).send({ uploadId: wrong, partNumbers: [1] }),
        part: auth(request(s).put(`/api/uploads/${mediaId}/parts/1?uploadId=${encodeURIComponent(wrong)}`)).set('Content-Type', 'application/octet-stream').send(Buffer.from('part')),
        complete: auth(request(s).post(`/api/uploads/${mediaId}/complete`)).send({ uploadId: wrong, parts: [{ partNumber: 1, etag: 'x' }] }),
        finalize: auth(request(s).post(`/api/uploads/${mediaId}/finalize`)).send({ uploadId: wrong }),
        abort: auth(request(s).post(`/api/uploads/${mediaId}/abort`)).send({ uploadId: wrong }),
      };
      for (const [name, call] of Object.entries(calls)) {
        const res = await call;
        expect(res.status, `${name} ${JSON.stringify(wrong)}`).toBe(409);
        expect(res.body, name).toEqual(MISMATCH);
      }
    }
    // a missing uploadId is a mismatch too
    expect((await auth(request(s).post(`/api/uploads/${mediaId}/abort`)).send({})).status).toBe(409);
    expect(state(mediaId)).toEqual(before);
    // the matching id is accepted by the same routes
    const presign = await auth(request(s).post(`/api/uploads/${mediaId}/parts/presign`)).send({ uploadId, partNumbers: [1] });
    expect(presign.status).toBe(200);
    const abort = await auth(request(s).post(`/api/uploads/${mediaId}/abort`)).send({ uploadId });
    expect(abort.status).toBe(200);
    expect(state(mediaId).session).toMatchObject({ status: 'aborted' });
  });
});
