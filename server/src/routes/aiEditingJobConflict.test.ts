// G-30: the AI editing routes answer 409 ALREADY_PROCESSING (with existingJobId) when the trip already has an
// active job, like the clips/compile routes (G-29). No second job is created and no AI work starts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const ai = vi.hoisted(() => ({ analyze: vi.fn(), plan: vi.fn(), text: vi.fn() }));
vi.mock('../services/ai', () => ({
  getAIProviderRegistry: () => ({ listProviders: () => ['mock'], getDefault: () => ({ name: 'mock' }) }),
}));
vi.mock('../services/ai/contentAnalyzer', () => ({ ContentAnalyzer: vi.fn(() => ({ analyzeContent: ai.analyze.mockResolvedValue({ mediaId: 'm', segments: [], totalTokensUsed: 0, estimatedCost: 0 }) })) }));
vi.mock('../services/ai/editPlanner', () => ({ EditPlanner: vi.fn(() => ({ generateEditPlan: ai.plan.mockResolvedValue({}) })) }));
vi.mock('../services/ai/textGenerator', () => ({ TextGenerator: vi.fn(() => ({ generateText: ai.text.mockResolvedValue({}) })) }));
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import aiEditingRouter from './aiEditing';

const app = express();
app.use(express.json());
app.use(aiEditingRouter);

describe('AI editing routes: trip job conflict → 409 (G-30)', () => {
  let token: string, trip: string, media: string, activeJob: string; const users: string[] = [];
  beforeEach(() => {
    const db = getDb(); const now = new Date().toISOString();
    const uid = uuidv4(); users.push(uid);
    db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(uid, `ai_${uid.slice(0, 8)}`, now, now);
    token = signToken({ userId: uid, role: 'regular' });
    trip = `ai-trip-${uuidv4().slice(0, 8)}`; media = uuidv4(); activeJob = uuidv4();
    db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, uid, now, now);
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at) VALUES (?, ?, ?, 'video', 'video/mp4', 'v.mp4', 1, 'active', ?)`).run(media, trip, `${trip}/originals/${media}.mp4`, now);
    db.prepare(`INSERT INTO processing_jobs (id, trip_id, status, created_at) VALUES (?, ?, 'running', ?)`).run(activeJob, trip, now);
  });
  afterEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM processing_jobs WHERE trip_id = ?').run(trip);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(trip);
    db.prepare('DELETE FROM trips WHERE id = ?').run(trip);
    for (const u of users.splice(0)) db.prepare('DELETE FROM users WHERE id = ?').run(u);
    closeDb();
  });

  it.each([
    ['ai-analyze', {}],
    ['ai-edit-plan', {}],
    ['ai-text', { type: 'title' }],
  ])('POST /api/media/:id/%s → 409 with existingJobId; no new job, no AI call', async (route, body) => {
    const res = await request(await listenLocal(app)).post(`/api/media/${media}/${route}`).set('Authorization', `Bearer ${token}`).send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'ALREADY_PROCESSING', existingJobId: activeJob });
    expect(getDb().prepare('SELECT COUNT(*) c FROM processing_jobs WHERE trip_id = ?').get(trip)).toEqual({ c: 1 });
    expect(ai.analyze).not.toHaveBeenCalled(); expect(ai.plan).not.toHaveBeenCalled(); expect(ai.text).not.toHaveBeenCalled();
  });

  it('without an active job the job is created as before (200 with jobId)', async () => {
    getDb().prepare(`UPDATE processing_jobs SET status = 'completed' WHERE id = ?`).run(activeJob);
    const res = await request(await listenLocal(app)).post(`/api/media/${media}/ai-analyze`).set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(200);
    expect(typeof res.body.jobId).toBe('string');
    await new Promise((r) => setTimeout(r, 50));
  });

  it('other errors keep their own codes: unknown media 404, invalid text type 400', async () => {
    expect((await request(await listenLocal(app)).post('/api/media/nope/ai-analyze').set('Authorization', `Bearer ${token}`).send({})).status).toBe(404);
    expect((await request(await listenLocal(app)).post(`/api/media/${media}/ai-text`).set('Authorization', `Bearer ${token}`).send({ type: 'poem' })).status).toBe(400);
  });
});
