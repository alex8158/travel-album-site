// known-issues 12e: if JobProgressReporter.markRunning() throws after the 202 (or in the background start of
// POST /process-jobs), the job is marked failed and nothing escapes as an unhandled rejection / uncaught exception.
// Vitest fails the run on unhandled errors, so a regression shows up here.
import { describe, it, expect, afterEach, vi } from 'vitest';
const pipeline = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../services/pipeline/runTripProcessingPipeline', () => ({
  runTripProcessingPipeline: vi.fn(async () => { pipeline.calls++; return {}; }),
}));
vi.mock('../services/videoAnalyzer', () => ({ analyzeVideo: vi.fn() }));
vi.mock('../services/mergeEngine', () => ({ mergeSegments: vi.fn() }));
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { JobProgressReporter } from '../services/jobProgressReporter';
import clipsRouter from './clips';
import { tripScopedRouter } from './processJobs';

const app = express();
app.use(express.json());
app.use('/api/media', clipsRouter);
app.use('/api/trips', tripScopedRouter);

describe('markRunning failure after the response (12e)', () => {
  const trips: string[] = []; const users: string[] = [];
  function setup() {
    const db = getDb(); const now = new Date().toISOString();
    const userId = uuidv4(); users.push(userId);
    db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(userId, `mr_${userId.slice(0, 8)}`, now, now);
    const t = `mr-trip-${uuidv4().slice(0, 8)}`; trips.push(t);
    db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(t, userId, now, now);
    const m = uuidv4();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, media_source, processing_status, created_at)
      VALUES (?, ?, ?, 'video', 'video/mp4', 'v.mp4', 1, 'active', 'private', 'upload', 'none', ?)`).run(m, t, `${t}/originals/${m}.mp4`, now);
    [0, 1].forEach((i) => db.prepare(`INSERT INTO video_segments (id, media_id, segment_index, start_time, end_time, duration, overall_score, label, selected, created_at)
      VALUES (?, ?, ?, ?, ?, 5, 80, 'good', 1, ?)`).run(uuidv4(), m, i, i * 5, i * 5 + 5, now));
    return { token: signToken({ userId, role: 'regular' }), t, m };
  }
  const job = (t: string) => getDb().prepare('SELECT status, error_message FROM processing_jobs WHERE trip_id = ?').get(t) as { status: string; error_message: string } | undefined;
  async function waitFailed(t: string) {
    for (let i = 0; i < 100 && job(t)?.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 20));
    return job(t);
  }
  afterEach(() => {
    vi.restoreAllMocks();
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

  it.each(['clips', 'merge', 're-edit'])('POST /%s: 202, then the job is failed with the error', async (route) => {
    const { token, t, m } = setup();
    vi.spyOn(JobProgressReporter.prototype, 'markRunning').mockImplementation(() => { throw new Error('database is locked'); });
    const res = await request(await listenLocal(app)).post(`/api/media/${m}/${route}`).set('Authorization', `Bearer ${token}`)
      .send(route === 'merge' ? { segmentIndices: [0, 1] } : {});
    expect(res.status).toBe(202);
    expect(await waitFailed(t)).toMatchObject({ status: 'failed', error_message: 'database is locked' });
  });

  it('POST /trips/:id/process-jobs: 201, then the job is failed and the pipeline is not started', async () => {
    const { token, t } = setup();
    vi.spyOn(JobProgressReporter.prototype, 'markRunning').mockImplementation(() => { throw new Error('database is locked'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = pipeline.calls;
    const res = await request(await listenLocal(app)).post(`/api/trips/${t}/process-jobs`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(201);
    expect(await waitFailed(t)).toMatchObject({ status: 'failed', error_message: 'database is locked' });
    expect(pipeline.calls).toBe(before);
  });
});
