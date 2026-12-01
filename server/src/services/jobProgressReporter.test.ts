// async-processing tasks 6.1–6.4: JobProgressReporter (Properties 1–3, terminal transitions).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { JobProgressReporter } from './jobProgressReporter';

describe('JobProgressReporter', () => {
  const tripIds: string[] = [];
  function newJob(): string {
    const db = getDb(); const now = new Date().toISOString();
    const tripId = `jpr-trip-${uuidv4().slice(0, 8)}`;
    db.prepare(`INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, 't', ?, ?)`).run(tripId, now, now);
    tripIds.push(tripId);
    const jobId = uuidv4();
    db.prepare(`INSERT INTO processing_jobs (id, trip_id, status, created_at) VALUES (?, ?, 'running', ?)`).run(jobId, tripId, now);
    return jobId;
  }
  const job = (id: string) => getDb().prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id) as Record<string, unknown>;
  const events = (id: string) => getDb().prepare('SELECT seq, level, step, message FROM processing_job_events WHERE job_id = ? ORDER BY seq').all(id) as Array<{ seq: number; level: string; step: string | null; message: string }>;

  beforeEach(() => { getDb(); });
  afterEach(() => {
    const db = getDb();
    for (const t of tripIds.splice(0)) {
      db.prepare('DELETE FROM processing_job_events WHERE job_id IN (SELECT id FROM processing_jobs WHERE trip_id = ?)').run(t);
      // the unique active-job index would block nothing here, but keep the table clean for later files
      db.prepare('DELETE FROM processing_jobs WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    closeDb();
  });

  // Feature: async-processing, Property 1: step-begin inserts an info event with the step and updates current_step
  it('6.1 Property 1: step-begin inserts event and updates current_step', () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9]{0,19}$/), fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 30 }),
      (step, a, b) => {
        const totalSteps = Math.max(a, b), stepIndex = Math.min(a, b);
        const id = newJob();
        const r = new JobProgressReporter(id);
        r.onStepBegin(step, totalSteps, stepIndex);
        const ev = events(id);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ seq: 1, level: 'info', step });
        expect(job(id)).toMatchObject({ current_step: step, percent: Math.round(((stepIndex - 1) / totalSteps) * 100), processed: 0, total: 0 });
      }), { numRuns: 60 });
  });

  // Feature: async-processing, Property 2: step-complete sets percent = round(S / T * 100)
  it('6.2 Property 2: step-complete updates percent correctly', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 40 }), (a, b) => {
      const T = Math.max(a, b), S = Math.min(a, b);
      const id = newJob();
      new JobProgressReporter(id).onStepComplete('classify', T, S);
      expect(job(id).percent).toBe(Math.round((S / T) * 100));
      expect(events(id).map((e) => e.level)).toEqual(['info']);
    }), { numRuns: 60 });
  });

  // Feature: async-processing, Property 3: item progress sets processed = P and total = N
  it('6.3 Property 3: item-level progress updates processed and total', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: 0, max: 10_000 }), (a, b) => {
      const N = Math.max(a, b), P = Math.min(a, b);
      const id = newJob();
      new JobProgressReporter(id).onItemProgress(P, N);
      expect(job(id)).toMatchObject({ processed: P, total: N });
    }), { numRuns: 60 });
  });

  it('6.4 markCompleted: completed, percent 100, result stored, finished_at set, final info event', () => {
    const id = newJob();
    const r = new JobProgressReporter(id);
    r.onStepBegin('classify', 2, 1);
    r.onStepComplete('classify', 2, 1);
    r.markCompleted(JSON.stringify({ ok: true, n: 3 }));
    const j = job(id);
    expect(j).toMatchObject({ status: 'completed', percent: 100, result_json: '{"ok":true,"n":3}' });
    expect(typeof j.finished_at).toBe('string');
    expect(events(id).map((e) => [e.seq, e.level, e.message])).toEqual([[1, 'info', '开始分类'], [2, 'info', '分类完成'], [3, 'info', '处理完成']]);
  });

  it('6.4 markFailed: failed, error_message stored, finished_at set, error event; markRunning sets started_at', () => {
    const id = newJob();
    getDb().prepare(`UPDATE processing_jobs SET status = 'queued', started_at = NULL WHERE id = ?`).run(id);
    const r = new JobProgressReporter(id);
    r.markRunning();
    expect(job(id).status).toBe('running');
    expect(typeof job(id).started_at).toBe('string');
    r.markFailed('ffmpeg exited 1');
    expect(job(id)).toMatchObject({ status: 'failed', error_message: 'ffmpeg exited 1' });
    expect(typeof job(id).finished_at).toBe('string');
    expect(events(id)).toEqual([{ seq: 1, level: 'error', step: null, message: 'ffmpeg exited 1' }]);
  });

  it('toPipelineCallback: start/complete map to step-begin/step-complete with increasing step index', () => {
    const id = newJob();
    const cb = new JobProgressReporter(id).toPipelineCallback();
    cb('classify', 'start'); cb('classify', 'complete'); cb('blur', 'start');
    expect(job(id).current_step).toBe('blur');
    expect(events(id).map((e) => e.message)).toEqual(['开始分类', '分类完成', '开始模糊检测']);
  });
});
