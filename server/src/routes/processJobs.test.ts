// async-processing tasks 7.1–7.6: processing job routes (Properties 4–8, edge cases).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fc from 'fast-check';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';

// The POST route starts the pipeline in the background; these tests only exercise the routes.
vi.mock('../services/pipeline/runTripProcessingPipeline', () => ({
  runTripProcessingPipeline: vi.fn(() => new Promise(() => { /* never settles */ })),
}));
import { tripScopedRouter, jobScopedRouter } from './processJobs';

const app = express();
app.use(express.json());
app.use('/api/trips', tripScopedRouter);
app.use('/api/process-jobs', jobScopedRouter);

describe('processing job routes', () => {
  const tripIds: string[] = [];
  const userIds: string[] = [];
  let owner: { id: string; token: string }, other: { id: string; token: string }, admin: { id: string; token: string };

  function user(role: 'regular' | 'admin') {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`)
      .run(id, `pj_${id.slice(0, 8)}`, role, now, now);
    userIds.push(id);
    return { id, token: signToken({ userId: id, role }) };
  }
  function trip(userId: string): string {
    const id = `pj-trip-${uuidv4().slice(0, 8)}`; const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(id, userId, now, now);
    tripIds.push(id);
    return id;
  }
  function job(tripId: string, o: Partial<Record<string, unknown>> = {}): string {
    const id = uuidv4();
    getDb().prepare(`INSERT INTO processing_jobs (id, trip_id, status, current_step, percent, processed, total, error_message, result_json, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, tripId, o.status ?? 'completed', o.current_step ?? null, o.percent ?? 0, o.processed ?? 0, o.total ?? 0,
      o.error_message ?? null, o.result_json ?? null, o.created_at ?? new Date().toISOString(), o.started_at ?? null, o.finished_at ?? null);
    return id;
  }
  function event(jobId: string, seq: number) {
    getDb().prepare(`INSERT INTO processing_job_events (job_id, seq, level, step, message, created_at) VALUES (?, ?, 'info', 's', ?, ?)`)
      .run(jobId, seq, `m${seq}`, new Date().toISOString());
  }
  const get = async (url: string, token?: string) => {
    const r = request(await listenLocal(app)).get(url);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };

  beforeEach(() => { owner = user('regular'); other = user('regular'); admin = user('admin'); });
  afterEach(() => {
    const db = getDb();
    for (const t of tripIds.splice(0)) {
      db.prepare('DELETE FROM processing_job_events WHERE job_id IN (SELECT id FROM processing_jobs WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM processing_jobs WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    for (const u of userIds.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    closeDb();
  });

  // Feature: async-processing, Property 4: GET job returns every field in camelCase
  it('7.1 Property 4: GET job returns all fields in camelCase', async () => {
    const t = trip(owner.id);
    const nullableText = fc.option(fc.string({ maxLength: 30 }), { nil: null });
    const iso = fc.integer({ min: 0, max: 4_000_000_000_000 }).map((n) => new Date(n).toISOString());
    await fc.assert(fc.asyncProperty(
      fc.constantFrom('completed', 'failed'), nullableText, fc.integer({ min: 0, max: 100 }), fc.nat(10_000), fc.nat(10_000), nullableText, iso, fc.option(iso, { nil: null }), fc.option(iso, { nil: null }),
      async (status, currentStep, percent, processed, total, errorMessage, createdAt, startedAt, finishedAt) => {
        const id = job(t, { status, current_step: currentStep, percent, processed, total, error_message: errorMessage, created_at: createdAt, started_at: startedAt, finished_at: finishedAt });
        const res = await get(`/api/process-jobs/${id}`, owner.token);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id, tripId: t, status, currentStep, percent, processed, total, errorMessage, createdAt, startedAt, finishedAt });
      }), { numRuns: 25 });
  });

  // Feature: async-processing, Property 5: events are returned by seq ascending
  it('7.2 Property 5: events ordered by seq ascending', async () => {
    const t = trip(owner.id);
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 500 }), { minLength: 0, maxLength: 15 }), async (seqs) => {
      const id = job(t);
      for (const s of seqs) event(id, s); // inserted in generated (arbitrary) order
      const res = await get(`/api/process-jobs/${id}/events`, owner.token);
      expect(res.status).toBe(200);
      expect(res.body.events.map((e: { seq: number }) => e.seq)).toEqual([...seqs].sort((a, b) => a - b));
    }), { numRuns: 25 });
  });

  // Feature: async-processing, Property 6: ?after=N returns only seq > N
  it('7.3 Property 6: events filtered by after parameter', async () => {
    const t = trip(owner.id);
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 200 }), { maxLength: 15 }), fc.integer({ min: 0, max: 210 }), async (seqs, n) => {
      const id = job(t);
      for (const s of seqs) event(id, s);
      const res = await get(`/api/process-jobs/${id}/events?after=${n}`, owner.token);
      expect(res.body.events.map((e: { seq: number }) => e.seq)).toEqual(seqs.filter((s) => s > n).sort((a, b) => a - b));
    }), { numRuns: 25 });
  });

  // Feature: async-processing, Property 7: result JSON round-trip
  it('7.4 Property 7: result JSON round-trip', async () => {
    const t = trip(owner.id);
    await fc.assert(fc.asyncProperty(fc.object({ maxDepth: 3 }), async (obj) => {
      const stored = JSON.stringify(obj);
      const id = job(t, { status: 'completed', result_json: stored });
      const res = await get(`/api/process-jobs/${id}/result`, owner.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(JSON.parse(stored));
    }), { numRuns: 25 });
  });

  it('7.5 edge cases: 404 unknown job/trip, 409 already processing, 409 result before completion', async () => {
    expect((await get('/api/process-jobs/no-such-job', owner.token)).status).toBe(404);
    expect((await get('/api/process-jobs/no-such-job/events', owner.token)).status).toBe(404);
    expect((await get('/api/process-jobs/no-such-job/result', owner.token)).status).toBe(404);
    const missingTrip = await request(await listenLocal(app)).post('/api/trips/no-such-trip/process-jobs').set('Authorization', `Bearer ${owner.token}`);
    expect(missingTrip.status).toBe(404);

    const t = trip(owner.id);
    const first = await request(await listenLocal(app)).post(`/api/trips/${t}/process-jobs`).set('Authorization', `Bearer ${owner.token}`);
    expect(first.status).toBe(201);
    expect(first.body.status).toBe('queued');
    const second = await request(await listenLocal(app)).post(`/api/trips/${t}/process-jobs`).set('Authorization', `Bearer ${owner.token}`);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({ code: 'ALREADY_PROCESSING', existingJobId: first.body.jobId });
    const active = await get(`/api/trips/${t}/active-job`, owner.token);
    expect(active.body.jobId).toBe(first.body.jobId);

    const t2 = trip(owner.id);
    const running = job(t2, { status: 'running' });
    const early = await get(`/api/process-jobs/${running}/result`, owner.token);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('JOB_NOT_COMPLETE');
  });

  // Feature: async-processing, Property 8: non-owner non-admin gets 403 on every job endpoint; admin allowed
  it('7.6 Property 8: authorization rejects non-owner non-admin', async () => {
    const t = trip(owner.id);
    const id = job(t, { status: 'completed', result_json: '{"a":1}' });
    const urls = [`/api/process-jobs/${id}`, `/api/process-jobs/${id}/events`, `/api/process-jobs/${id}/result`, `/api/trips/${t}/active-job`];
    for (const u of urls) {
      expect((await get(u, other.token)).status, u).toBe(403);
      expect((await get(u)).status, u).toBe(401);
    }
    const post = await request(await listenLocal(app)).post(`/api/trips/${t}/process-jobs`).set('Authorization', `Bearer ${other.token}`);
    expect(post.status).toBe(403);
    expect(getDb().prepare("SELECT COUNT(*) c FROM processing_jobs WHERE trip_id = ? AND status IN ('queued','running')").get(t)).toEqual({ c: 0 });
    for (const u of urls.slice(0, 3)) expect((await get(u, admin.token)).status, u).toBe(200);
  });
});
