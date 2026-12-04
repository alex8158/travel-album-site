// G-28 follow-up (user ruling 2026-12-04): "设为展示版本" publishes a ClipEditor merge result as the media's displayed
// version, only on an explicit owner/admin request; visibility is untouched. The merge download becomes a plain
// browser download through a short-lived ticket link (no Authorization header needed for that one URL).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const merged = vi.hoisted(() => ({ bytes: Buffer.from('merged-video-bytes-' + 'y'.repeat(96)) }));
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
import { signToken, signDownloadTicket, verifyToken } from '../services/authService';
import { getStorageProvider } from '../storage/factory';
import clipsRouter, { clipMergeKey } from './clips';
import mediaServingRouter from './mediaServing';

const app = express();
app.use(express.json());
app.use('/api/media', clipsRouter);
app.use('/api/media', mediaServingRouter);

const CVER = /_cver_[0-9a-f]{16}\.webp$/;

describe('merge result: 设为展示版本 and ticket download (G-28)', () => {
  const users: string[] = []; const trips: string[] = []; const keys: string[] = [];
  let owner: string, ownerId: string, admin: string, other: string, otherId: string, trip: string, video: string, video2: string;
  function user(role: 'regular' | 'admin'): [string, string] {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`).run(id, `mp_${id.slice(0, 8)}`, role, now, now);
    users.push(id); return [signToken({ userId: id, role }), id];
  }
  function vid(t: string, compiled: string | null, visibility = 'private'): string {
    const id = uuidv4(); const now = new Date().toISOString(); const db = getDb();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, thumbnail_path, media_type, mime_type, original_filename, file_size, status, visibility, media_source, processing_status, compiled_path, created_at)
      VALUES (?, ?, ?, ?, 'video', 'video/mp4', 'beach.mp4', 1, 'active', ?, 'upload', 'none', ?, ?)`).run(id, t, `${t}/originals/${id}.mp4`, compiled ? `${t}/thumbnails/${id}_cver_0123456789abcdef.webp` : null, visibility, compiled, now);
    [0, 1].forEach((i) => db.prepare(`INSERT INTO video_segments (id, media_id, segment_index, start_time, end_time, duration, overall_score, label, selected, created_at)
      VALUES (?, ?, ?, ?, ?, 5, 80, 'good', 1, ?)`).run(uuidv4(), id, i, i * 5, i * 5 + 5, now));
    return id;
  }
  beforeEach(async () => {
    [owner, ownerId] = user('regular'); [other, otherId] = user('regular'); [admin] = user('admin');
    const now = new Date().toISOString();
    trip = `mp-trip-${uuidv4().slice(0, 8)}`; trips.push(trip);
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, ownerId, now, now);
    video = vid(trip, `${trip}/merged/published.mp4`); video2 = vid(trip, null);
    for (const [k, b] of [[`${trip}/originals/${video}.mp4`, 'original'], [`${trip}/originals/${video2}.mp4`, 'original'], [`${trip}/merged/published.mp4`, 'old-published-version']] as const) {
      await getStorageProvider().save(k, Buffer.from(b)); keys.push(k);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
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
  async function waitJob(jobId: string) {
    for (let i = 0; i < 150; i++) {
      const j = getDb().prepare('SELECT status FROM processing_jobs WHERE id = ?').get(jobId) as { status: string };
      if (j.status === 'completed' || j.status === 'failed') return j.status;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('job did not finish');
  }
  async function merge(mediaId: string): Promise<string> {
    const res = await request(await listenLocal(app)).post(`/api/media/${mediaId}/merge`).set('Authorization', `Bearer ${owner}`).send({ segmentIndices: [1, 0] });
    expect(res.status).toBe(202);
    expect(await waitJob(res.body.jobId)).toBe('completed');
    keys.push(clipMergeKey(trip, mediaId, res.body.jobId));
    return res.body.jobId;
  }
  const row = (id: string) => getDb().prepare('SELECT compiled_path, thumbnail_path, visibility, status FROM media_items WHERE id = ?').get(id) as
    { compiled_path: string | null; thumbnail_path: string | null; visibility: string; status: string };
  const publish = async (mediaId: string, jobId: string, tok?: string) => {
    const r = request(await listenLocal(app)).post(`/api/media/${mediaId}/merge/${jobId}/publish`);
    return tok ? r.set('Authorization', `Bearer ${tok}`) : r;
  };
  const getBytes = async (url: string, tok?: string) => {
    const r = request(await listenLocal(app)).get(url).buffer(true)
      .parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    return tok ? r.set('Authorization', `Bearer ${tok}`) : r;
  };
  const link = async (mediaId: string, jobId: string, tok?: string) => {
    const r = request(await listenLocal(app)).post(`/api/media/${mediaId}/merge/${jobId}/download-link`);
    return tok ? r.set('Authorization', `Bearer ${tok}`) : r;
  };

  describe('设为展示版本 (POST .../publish)', () => {
    it('owner: the album plays the same merged file, the thumbnail gets a new version key, visibility is unchanged', async () => {
      const jobId = await merge(video);
      const before = row(video);
      const res = await publish(video, jobId, owner);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ mediaId: video, jobId, published: true, alreadyPublished: false });
      const after = row(video);
      expect(after.compiled_path).toBe(clipMergeKey(trip, video, jobId));
      expect(after.thumbnail_path).toMatch(CVER);
      expect(after.thumbnail_path).not.toBe(before.thumbnail_path);
      expect(after).toMatchObject({ visibility: 'private', status: 'active' });
      // what the album plays (/original prefers compiled_path) is byte for byte the merge download
      const played = await getBytes(`/api/media/${video}/original`, owner);
      expect(played.status).toBe(200);
      expect((played.body as Buffer).equals(merged.bytes)).toBe(true);
      const downloaded = await getBytes(`/api/media/${video}/merge/${jobId}/download`, owner);
      expect((downloaded.body as Buffer).equals(played.body as Buffer)).toBe(true);
      // the stored merge file is not consumed by downloads or publishing
      expect(await getStorageProvider().exists(clipMergeKey(trip, video, jobId))).toBe(true);
    });

    it('visibility still decides who sees it: private → anonymous 404; public → anonymous plays the merged file', async () => {
      const jobId = await merge(video);
      expect((await publish(video, jobId, owner)).status).toBe(200);
      expect((await getBytes(`/api/media/${video}/original`)).status).toBe(404);
      expect((await getBytes(`/api/media/${video}/original`, other)).status).toBe(404);
      getDb().prepare(`UPDATE media_items SET visibility = 'public' WHERE id = ?`).run(video);
      const anon = await getBytes(`/api/media/${video}/original`);
      expect(anon.status).toBe(200);
      expect((anon.body as Buffer).equals(merged.bytes)).toBe(true);
    });

    it('a second click is a no-op: same compiled_path, same thumbnail key', async () => {
      const jobId = await merge(video);
      await publish(video, jobId, owner);
      const once = row(video);
      const again = await publish(video, jobId, admin);
      expect(again.status).toBe(200);
      expect(again.body.alreadyPublished).toBe(true);
      expect(row(video)).toEqual(once);
    });

    it('merging alone never publishes; publishing an older merge after a newer one switches to the older file', async () => {
      const first = await merge(video);
      const second = await merge(video);
      expect(row(video).compiled_path).toBe(`${trip}/merged/published.mp4`);
      expect((await publish(video, second, owner)).status).toBe(200);
      expect((await publish(video, first, owner)).status).toBe(200);
      expect(row(video).compiled_path).toBe(clipMergeKey(trip, video, first));
    });

    it('a video without any compiled version can be published (admin)', async () => {
      const jobId = await merge(video2);
      expect(row(video2).compiled_path).toBeNull();
      expect((await publish(video2, jobId, admin)).status).toBe(200);
      expect(row(video2).compiled_path).toBe(clipMergeKey(trip, video2, jobId));
    });

    it('refusals change nothing: 401 anonymous, 403 other user, 404 trashed / wrong job / missing file, 409 busy trip', async () => {
      const jobId = await merge(video);
      const before = row(video);
      expect((await publish(video, jobId)).status).toBe(401);
      const forbidden = await publish(video, jobId, other);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');
      // a job of another media (even with a file at the key that URL would name)
      await getStorageProvider().save(clipMergeKey(trip, video2, jobId), Buffer.from('planted')); keys.push(clipMergeKey(trip, video2, jobId));
      const wrong = await publish(video2, jobId, owner);
      expect([wrong.status, wrong.body.error.code]).toEqual([404, 'NO_MERGE_RESULT']);
      expect((await publish(video, 'no-such-job', owner)).status).toBe(404);
      // another job of the trip is running → 409, row untouched
      const running = uuidv4();
      getDb().prepare(`INSERT INTO processing_jobs (id, trip_id, status, created_at) VALUES (?, ?, 'running', ?)`).run(running, trip, new Date().toISOString());
      const busy = await publish(video, jobId, owner);
      expect([busy.status, busy.body.error.code, busy.body.error.existingJobId]).toEqual([409, 'ALREADY_PROCESSING', running]);
      getDb().prepare(`UPDATE processing_jobs SET status = 'failed' WHERE id = ?`).run(running);
      // the merge file is gone from storage
      await getStorageProvider().delete(clipMergeKey(trip, video, jobId));
      const gone = await publish(video, jobId, owner);
      expect([gone.status, gone.body.error.code]).toEqual([404, 'FILE_NOT_FOUND']);
      await getStorageProvider().save(clipMergeKey(trip, video, jobId), merged.bytes);
      // trashed media: owner gets 404
      getDb().prepare(`UPDATE media_items SET status = 'trashed' WHERE id = ?`).run(video);
      expect((await publish(video, jobId, owner)).status).toBe(404);
      getDb().prepare(`UPDATE media_items SET status = 'active' WHERE id = ?`).run(video);
      expect(row(video)).toEqual(before);
    });

    it('a re-edit job is not a merge result and cannot be published through this route', async () => {
      const res = await request(await listenLocal(app)).post(`/api/media/${video}/re-edit`).set('Authorization', `Bearer ${owner}`).send({});
      expect(res.status).toBe(202);
      await waitJob(res.body.jobId);
      const reEdited = row(video);
      const r = await publish(video, res.body.jobId, owner);
      expect([r.status, r.body.error?.code]).toEqual([404, 'NO_MERGE_RESULT']);
      expect(row(video)).toEqual(reEdited);
      keys.push(`${trip}/merged/${video}_merged.mp4`);
    });
  });

  describe('browser download via ticket link (POST .../download-link)', () => {
    it('owner and admin get a link that downloads the merge file without an Authorization header', async () => {
      const jobId = await merge(video);
      for (const tok of [owner, admin]) {
        const l = await link(video, jobId, tok);
        expect(l.status).toBe(200);
        expect(l.body.expiresInSeconds).toBe(120);
        expect(l.body.url).toMatch(new RegExp(`^/api/media/${video}/merge/${jobId}/download\\?ticket=`));
        expect(l.headers['cache-control']).toBe('private, no-store');
        const d = await getBytes(l.body.url);
        expect(d.status).toBe(200);
        expect((d.body as Buffer).equals(merged.bytes)).toBe(true);
        expect(d.headers['content-disposition']).toMatch(/^attachment; filename="beach_merged\.mp4"/);
        expect(d.headers['content-length']).toBe(String(merged.bytes.length));
      }
    });

    it('link refused like the download: anonymous 401, other user 404, unknown job 404', async () => {
      const jobId = await merge(video);
      expect((await link(video, jobId)).status).toBe(401);
      expect((await link(video, jobId, other)).status).toBe(404);
      const nr = await link(video, 'no-such-job', owner);
      expect([nr.status, nr.body.error.code]).toEqual([404, 'NO_MERGE_RESULT']);
    });

    it('a ticket opens only its own merge result, only for an active owner/admin, and only for 120 s', async () => {
      const jobId = await merge(video);
      const jobId2 = await merge(video2);
      const { url } = (await link(video, jobId, owner)).body as { url: string };
      const ticket = decodeURIComponent(url.split('ticket=')[1]);
      // another media / job with the same ticket
      expect((await getBytes(`/api/media/${video2}/merge/${jobId2}/download?ticket=${encodeURIComponent(ticket)}`)).status).toBe(401);
      // tampered
      expect((await getBytes(`${url.slice(0, -2)}xx`)).status).toBe(401);
      // a login token is not a ticket, and a ticket is not a login token
      expect((await getBytes(`/api/media/${video}/merge/${jobId}/download?ticket=${encodeURIComponent(owner)}`)).status).toBe(401);
      expect((await getBytes(`/api/media/${video}/merge/${jobId}/download`, ticket)).status).toBe(401);
      expect(() => verifyToken(ticket)).toThrow(); // signed with a separate key, not just an unknown payload
      expect((await request(await listenLocal(app)).post(`/api/media/${video}/merge/${jobId}/publish`).set('Authorization', `Bearer ${ticket}`)).status).toBe(401);
      // a ticket made for a user who is not the owner still meets the owner gate
      const foreign = signDownloadTicket({ userId: otherId, resource: `merge:${video}:${jobId}` });
      expect((await getBytes(`/api/media/${video}/merge/${jobId}/download?ticket=${encodeURIComponent(foreign)}`)).status).toBe(404);
      // account disabled after the link was issued
      getDb().prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(ownerId);
      expect((await getBytes(url)).status).toBe(401);
      getDb().prepare(`UPDATE users SET status = 'active' WHERE id = ?`).run(ownerId);
      expect((await getBytes(url)).status).toBe(200);
      // expired
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 121_000);
      expect((await getBytes(url)).status).toBe(401);
    });

    it('two people downloading the same merge at the same time both get the whole file', async () => {
      const jobId = await merge(video);
      const [a, b] = await Promise.all([link(video, jobId, owner), link(video, jobId, admin)]);
      const [da, db] = await Promise.all([getBytes(a.body.url), getBytes(b.body.url)]);
      for (const d of [da, db]) {
        expect(d.status).toBe(200);
        expect((d.body as Buffer).equals(merged.bytes)).toBe(true);
      }
    });
  });
});
