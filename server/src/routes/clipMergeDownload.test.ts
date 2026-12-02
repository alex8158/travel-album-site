// G-28: the ClipEditor merge result is downloadable by the owner and admins (download-compiled gate); the merge
// writes its own key and does not change compiled_path, thumbnail pointer or visibility (no implicit publish).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const merged = vi.hoisted(() => ({ bytes: Buffer.from('merged-video-bytes-' + 'x'.repeat(64)) }));
vi.mock('../services/mergeEngine', async () => {
  const { getStorageProvider } = await import('../storage/factory');
  return {
    mergeSegments: vi.fn(async (_v: string, _s: unknown, req: { tripId: string; mediaId: string; outputRelativePath?: string }) => {
      const key = req.outputRelativePath ?? `${req.tripId}/merged/${req.mediaId}_merged.mp4`;
      await getStorageProvider().save(key, merged.bytes);
      return { success: true, mergedPath: key };
    }),
  };
});
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { getStorageProvider } from '../storage/factory';
import clipsRouter, { clipMergeKey } from './clips';

const app = express();
app.use(express.json());
app.use('/api/media', clipsRouter);

describe('ClipEditor merge result download (G-28)', () => {
  const users: string[] = []; const trips: string[] = []; const keys: string[] = [];
  let owner: string, admin: string, other: string, trip: string, video: string, video2: string;
  function user(role: 'regular' | 'admin') {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`).run(id, `cm_${id.slice(0, 8)}`, role, now, now);
    users.push(id); return signToken({ userId: id, role });
  }
  function vid(t: string, compiled: string | null): string {
    const id = uuidv4(); const now = new Date().toISOString(); const db = getDb();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, thumbnail_path, media_type, mime_type, original_filename, file_size, status, visibility, media_source, processing_status, compiled_path, created_at)
      VALUES (?, ?, ?, ?, 'video', 'video/mp4', 'beach.mp4', 1, 'active', 'private', 'upload', 'none', ?, ?)`).run(id, t, `${t}/originals/${id}.mp4`, compiled ? `${t}/thumbnails/${id}_cver_0123456789abcdef.webp` : null, compiled, now);
    [0, 1].forEach((i) => db.prepare(`INSERT INTO video_segments (id, media_id, segment_index, start_time, end_time, duration, overall_score, label, selected, created_at)
      VALUES (?, ?, ?, ?, ?, 5, 80, 'good', 1, ?)`).run(uuidv4(), id, i, i * 5, i * 5 + 5, now));
    return id;
  }
  beforeEach(async () => {
    owner = user('regular'); other = user('regular'); admin = user('admin');
    const ownerId = users[0]; const now = new Date().toISOString();
    trip = `cm-trip-${uuidv4().slice(0, 8)}`; trips.push(trip);
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, ownerId, now, now);
    video = vid(trip, `${trip}/merged/published.mp4`); video2 = vid(trip, null);
    await getStorageProvider().save(`${trip}/originals/${video}.mp4`, Buffer.from('original'));
    await getStorageProvider().save(`${trip}/originals/${video2}.mp4`, Buffer.from('original'));
    keys.push(`${trip}/originals/${video}.mp4`, `${trip}/originals/${video2}.mp4`);
  });
  afterEach(async () => {
    for (const k of keys.splice(0)) await getStorageProvider().delete(k).catch(() => {});
    const db = getDb();
    for (const t of trips.splice(0)) {
      db.prepare('DELETE FROM processing_job_events WHERE job_id IN (SELECT id FROM processing_jobs WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM processing_jobs WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM video_segments WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    closeDb();
  });
  async function merge(mediaId: string): Promise<string> {
    const res = await request(await listenLocal(app)).post(`/api/media/${mediaId}/merge`).set('Authorization', `Bearer ${owner}`).send({ segmentIndices: [1, 0] });
    expect(res.status).toBe(202);
    for (let i = 0; i < 100; i++) {
      const j = getDb().prepare('SELECT status FROM processing_jobs WHERE id = ?').get(res.body.jobId) as { status: string };
      if (j.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    keys.push(clipMergeKey(trip, mediaId, res.body.jobId));
    return res.body.jobId;
  }
  const row = (id: string) => getDb().prepare('SELECT compiled_path, thumbnail_path, visibility, status FROM media_items WHERE id = ?').get(id);
  const dl = async (mediaId: string, jobId: string, tok?: string) => {
    const r = request(await listenLocal(app)).get(`/api/media/${mediaId}/merge/${jobId}/download`).buffer(true)
      .parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    return tok ? r.set('Authorization', `Bearer ${tok}`) : r;
  };

  it('owner and admin download the merge result; the published version, thumbnail and visibility are unchanged', async () => {
    const before = row(video);
    const jobId = await merge(video);
    expect(row(video)).toEqual(before);
    for (const tok of [owner, admin]) {
      const res = await dl(video, jobId, tok);
      expect(res.status).toBe(200);
      expect((res.body as Buffer).equals(merged.bytes)).toBe(true);
      expect(res.headers['content-type']).toBe('video/mp4');
      expect(res.headers['content-disposition']).toContain('beach_merged.mp4');
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('a video without a compiled version: merge leaves compiled_path empty and the result is still downloadable', async () => {
    const jobId = await merge(video2);
    expect(row(video2)).toMatchObject({ compiled_path: null, visibility: 'private' });
    expect((await dl(video2, jobId, owner)).status).toBe(200);
  });

  it('other user 404, anonymous 401; a job of another media or an unfinished job is 404', async () => {
    const jobId = await merge(video);
    expect((await dl(video, jobId, other)).status).toBe(404);
    expect((await dl(video, jobId)).status).toBe(401);
    // job belongs to the other video's merge; even with a file planted at the key the URL would name, 404
    await getStorageProvider().save(clipMergeKey(trip, video2, jobId), Buffer.from('planted')); keys.push(clipMergeKey(trip, video2, jobId));
    expect((await dl(video2, jobId, owner)).status).toBe(404);
    const running = uuidv4();
    getDb().prepare(`INSERT INTO processing_jobs (id, trip_id, status, created_at) VALUES (?, ?, 'running', ?)`).run(running, trip, new Date().toISOString());
    expect((await dl(video, running, owner)).status).toBe(404);
    getDb().prepare(`UPDATE processing_jobs SET status = 'failed' WHERE id = ?`).run(running);
    expect((await dl(video, 'no-such-job', owner)).status).toBe(404);
  });
});
