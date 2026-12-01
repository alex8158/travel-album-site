// video-upload-pipeline task 5.3b (R8-AC6): PUT /api/uploads/:mediaId/simple, the local-storage relay for
// simple-mode uploads. Stores the whole body at the session's storage key and returns its MD5 as ETag.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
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

describe('PUT /api/uploads/:mediaId/simple (5.3b)', () => {
  let ownerToken: string, otherToken: string, tripId: string;
  const users: string[] = [];
  function user(): string {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`)
      .run(id, `us_${id.slice(0, 8)}`, now, now);
    users.push(id);
    return id;
  }
  beforeEach(() => {
    const owner = user(), other = user();
    ownerToken = signToken({ userId: owner, role: 'regular' });
    otherToken = signToken({ userId: other, role: 'regular' });
    tripId = `simple-trip-${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(tripId, owner, now, now);
  });
  const keys: string[] = [];
  afterEach(async () => {
    for (const k of keys.splice(0)) await getStorageProvider().delete(k).catch(() => {});
    const db = getDb();
    db.prepare('DELETE FROM upload_sessions WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(tripId);
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    fs.rmSync(path.join(UPLOADS, tripId), { recursive: true, force: true });
    closeDb();
  });
  async function init(size: number) {
    const res = await request(await listenLocal(app)).post('/api/uploads/init').set('Authorization', `Bearer ${ownerToken}`)
      .send({ filename: 'clip.mp4', fileSize: size, tripId });
    expect(res.status).toBe(201);
    keys.push(res.body.storageKey);
    return res.body as { mediaId: string; storageKey: string; mode: string; presignedUrl: string };
  }

  it('owner: stores the body at the storage key and returns its MD5 as etag', async () => {
    const body = crypto.randomBytes(4096);
    const s = await init(body.length);
    expect(s.mode).toBe('simple');
    expect(s.presignedUrl).toBe(`/api/uploads/${s.mediaId}/simple`);
    const res = await request(await listenLocal(app)).put(s.presignedUrl).set('Authorization', `Bearer ${ownerToken}`)
      .set('Content-Type', 'application/octet-stream').send(body);
    expect(res.status).toBe(200);
    expect(res.body.etag).toBe(crypto.createHash('md5').update(body).digest('hex'));
    // read back through the same StorageProvider the route used (other files may point it elsewhere)
    const local = await getStorageProvider().downloadToTemp(s.storageKey);
    expect(fs.readFileSync(local).equals(body)).toBe(true);
  });

  it('another user: 403 and nothing written; anonymous: 401; unknown media: 404', async () => {
    const s = await init(10);
    const denied = await request(await listenLocal(app)).put(s.presignedUrl).set('Authorization', `Bearer ${otherToken}`)
      .set('Content-Type', 'application/octet-stream').send(Buffer.from('0123456789'));
    expect(denied.status).toBe(403);
    expect(await getStorageProvider().exists(s.storageKey)).toBe(false);
    expect((await request(await listenLocal(app)).put(s.presignedUrl).send(Buffer.from('x'))).status).toBe(401);
    expect((await request(await listenLocal(app)).put('/api/uploads/no-such-media/simple').set('Authorization', `Bearer ${ownerToken}`)
      .set('Content-Type', 'application/octet-stream').send(Buffer.from('x'))).status).toBe(404);
  });
});
