// Temporary copies for downloads (user ruling 2026-12-04): in S3 mode every download first copies the object into
// server/.tmp. That copy belongs to the one request and is removed when the response ends — after the last byte,
// when the browser cancels, and when sending fails — for the merge download, download-compiled and
// compile/download, and for the source copy used to generate a video thumbnail. Concurrent downloads of the same
// file each use their own copy and all complete.
//
// Storage here is a fake "remote" provider (not LocalStorageProvider) whose downloadToTemp writes a fresh copy into
// the temp directory, like S3StorageProvider does.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const fake = vi.hoisted(() => ({ store: new Map<string, Buffer>(), copies: 0 }));
const merged = vi.hoisted(() => ({ bytes: Buffer.alloc(12 * 1024 * 1024, 7) })); // big enough to cancel mid-way
vi.mock('../storage/factory', async () => {
  const fs = await import('fs');
  const path = await import('path');
  const { getTempDir } = await import('../helpers/tempDir');
  const provider = {
    async save(k: string, data: Buffer) { fake.store.set(k, Buffer.from(data)); },
    async read(k: string) { const b = fake.store.get(k); if (!b) throw new Error('NoSuchKey'); return b; },
    async exists(k: string) { return fake.store.has(k); },
    async delete(k: string) { fake.store.delete(k); },
    async getUrl(k: string) { return `/remote/${k}`; },
    async downloadToTemp(k: string) {
      const b = fake.store.get(k);
      if (!b) throw new Error('NoSuchKey');
      fs.mkdirSync(getTempDir(), { recursive: true });
      const p = path.join(getTempDir(), `s3-${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(k)}`);
      fs.writeFileSync(p, b);
      fake.copies++;
      return p;
    },
  };
  return { getStorageProvider: () => provider, createStorageProvider: () => provider, createStorageProviderForType: () => provider };
});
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
import http from 'http';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { getTempDir } from '../helpers/tempDir';
import clipsRouter, { clipMergeKey } from './clips';
import compileRouter from './compile';
import mediaServingRouter from './mediaServing';

const app = express();
app.use(express.json());
app.use('/api/media', mediaServingRouter);
app.use('/api/media', clipsRouter);
app.use('/api/media', compileRouter);

/** Per-request video copies currently in the temp directory. */
const videoCopies = () => (fs.existsSync(getTempDir()) ? fs.readdirSync(getTempDir()).filter((f) => f.startsWith('s3-') && f.endsWith('.mp4')) : []);
async function untilNoCopies(): Promise<string[]> {
  for (let i = 0; i < 100 && videoCopies().length > 0; i++) await new Promise((r) => setTimeout(r, 20));
  return videoCopies();
}

describe('download temp copies are removed (S3-like storage)', () => {
  const users: string[] = []; let owner: string, admin: string, ownerId: string, trip: string, video: string;
  function user(role: 'regular' | 'admin'): [string, string] {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`).run(id, `tc_${id.slice(0, 8)}`, role, now, now);
    users.push(id); return [signToken({ userId: id, role }), id];
  }
  beforeEach(() => {
    fake.store.clear(); fake.copies = 0;
    for (const f of videoCopies()) fs.unlinkSync(path.join(getTempDir(), f));
    [owner, ownerId] = user('regular'); [admin] = user('admin');
    const now = new Date().toISOString(); const db = getDb();
    trip = `tc-trip-${uuidv4().slice(0, 8)}`;
    db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, ownerId, now, now);
    video = uuidv4();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, thumbnail_path, media_type, mime_type, original_filename, file_size, status, visibility, media_source, processing_status, compiled_path, created_at)
      VALUES (?, ?, ?, NULL, 'video', 'video/mp4', 'dive.mp4', 1, 'active', 'public', 'upload', 'none', NULL, ?)`).run(video, trip, `${trip}/originals/${video}.mp4`, now);
    [0, 1].forEach((i) => db.prepare(`INSERT INTO video_segments (id, media_id, segment_index, start_time, end_time, duration, overall_score, label, selected, created_at)
      VALUES (?, ?, ?, ?, ?, 5, 80, 'good', 1, ?)`).run(uuidv4(), video, i, i * 5, i * 5 + 5, now));
    fake.store.set(`${trip}/originals/${video}.mp4`, Buffer.from('original-upload'));
  });
  afterEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM processing_job_events WHERE job_id IN (SELECT id FROM processing_jobs WHERE trip_id = ?)').run(trip);
    db.prepare('DELETE FROM processing_jobs WHERE trip_id = ?').run(trip);
    db.prepare('DELETE FROM video_segments WHERE media_id = ?').run(video);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(trip);
    db.prepare('DELETE FROM trips WHERE id = ?').run(trip);
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    for (const f of videoCopies()) fs.unlinkSync(path.join(getTempDir(), f));
    closeDb();
  });
  async function merge(): Promise<string> {
    const res = await request(await listenLocal(app)).post(`/api/media/${video}/merge`).set('Authorization', `Bearer ${owner}`).send({ segmentIndices: [0, 1] });
    expect(res.status).toBe(202);
    for (let i = 0; i < 150; i++) {
      const j = getDb().prepare('SELECT status FROM processing_jobs WHERE id = ?').get(res.body.jobId) as { status: string };
      if (j.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    // the merge itself copied the original into the temp directory; that is the merge job's file, not a download
    for (const f of videoCopies()) fs.unlinkSync(path.join(getTempDir(), f));
    return res.body.jobId;
  }
  const getBytes = async (url: string, tok?: string) => {
    const r = request(await listenLocal(app)).get(url).buffer(true)
      .parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    return tok ? r.set('Authorization', `Bearer ${tok}`) : r;
  };
  const linkUrl = async (jobId: string, tok: string) =>
    ((await request(await listenLocal(app)).post(`/api/media/${video}/merge/${jobId}/download-link`).set('Authorization', `Bearer ${tok}`)).body as { url: string }).url;

  it('two simultaneous downloads (ticket links) both complete; each request had its own copy and both are removed', async () => {
    const jobId = await merge();
    const [ua, ub] = await Promise.all([linkUrl(jobId, owner), linkUrl(jobId, admin)]);
    const before = fake.copies;
    const [a, b] = await Promise.all([getBytes(ua), getBytes(ub)]);
    for (const d of [a, b]) {
      expect(d.status).toBe(200);
      expect((d.body as Buffer).equals(merged.bytes)).toBe(true);
    }
    expect(fake.copies - before).toBe(2);
    expect(await untilNoCopies()).toEqual([]);
    // and the stored merge file is untouched: a third download works
    expect((await getBytes(ua)).status).toBe(200);
    expect(await untilNoCopies()).toEqual([]);
  });

  it('a download cancelled by the browser mid-way removes its copy; downloading again still works', async () => {
    const jobId = await merge();
    const url = await linkUrl(jobId, owner);
    const server = await listenLocal(app);
    const { port } = server.address() as { port: number };
    const got = await new Promise<number>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: url }, (res) => {
        let n = 0;
        res.on('data', (c: Buffer) => { n += c.length; if (n > 64 * 1024) { req.destroy(); resolve(n); } });
        res.on('end', () => resolve(n));
      });
      req.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'ECONNRESET') reject(e); });
    });
    expect(got).toBeLessThan(merged.bytes.length);
    expect(await untilNoCopies()).toEqual([]);
    const again = await getBytes(url);
    expect((again.body as Buffer).equals(merged.bytes)).toBe(true);
    expect(await untilNoCopies()).toEqual([]);
  });

  it('download with the Authorization header, download-compiled and compile/download also remove their copies', async () => {
    const jobId = await merge();
    expect((await getBytes(`/api/media/${video}/merge/${jobId}/download`, owner)).status).toBe(200);
    expect(await untilNoCopies()).toEqual([]);
    expect((await request(await listenLocal(app)).post(`/api/media/${video}/merge/${jobId}/publish`).set('Authorization', `Bearer ${owner}`)).status).toBe(200);
    for (const url of [`/api/media/${video}/download-compiled`, `/api/media/${video}/compile/download`]) {
      const d = await getBytes(url, owner);
      expect(d.status, url).toBe(200);
      expect((d.body as Buffer).equals(merged.bytes), url).toBe(true);
      expect(await untilNoCopies(), url).toEqual([]);
    }
  });

  it('after publishing, the thumbnail source copy is removed too (even when generation fails), and the album still plays the file', async () => {
    const jobId = await merge();
    await request(await listenLocal(app)).post(`/api/media/${video}/merge/${jobId}/publish`).set('Authorization', `Bearer ${owner}`);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await getBytes(`/api/media/${video}/thumbnail`, owner); // the fake bytes are not a real video: generation fails
    err.mockRestore(); warn.mockRestore();
    expect(await untilNoCopies()).toEqual([]);
    const played = await getBytes(`/api/media/${video}/original`, owner);
    expect(played.status).toBe(200);
    expect((played.body as Buffer).equals(merged.bytes)).toBe(true);
    expect(fake.store.has(clipMergeKey(trip, video, jobId))).toBe(true);
  });
});
