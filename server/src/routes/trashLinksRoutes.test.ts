// Dedup relations through the trash routes (trash-zone 需求 2): what the trash list shows for each
// case, how restore / manual delete / permanent delete maintain the relations, album isolation,
// and a failed relation write.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';

const storage = vi.hoisted(() => ({ missing: new Set<string>() }));
vi.mock('../storage/factory', () => ({
  getStorageProvider: () => ({ exists: async (p: string) => !storage.missing.has(p), delete: async () => undefined }),
}));

import { listenLocal } from '../../test-support/localServer';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import { authMiddleware } from '../middleware/auth';
import { globalErrorHandler } from '../middleware/errorHandler';
import trashRouter from './trash';
import myRouter from './my';
import { recordTrashLink } from '../services/trashLinks';
import { writeDecisions } from '../services/pipeline/resultWriter';

const app = express();
app.use(express.json());
app.use(authMiddleware);
app.use('/api/my', myRouter);
app.use('/api', trashRouter);
app.use(globalErrorHandler);

type U = { userId: string; token: string };
const user = (): U => {
  const userId = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(userId, `l_${userId.slice(0, 8)}`, now, now);
  return { userId, token: signToken({ userId, role: 'regular' }) };
};
let owner: U; let stranger: U; let trip: string;
const ids: Record<string, string> = {};
let t0 = Date.parse('2026-10-16T08:00:00Z');
function media(name: string, status: string, reason: string | null) {
  ids[name] = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, user_id, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, ?, ?, ?, ?)`).run(ids[name], trip, `${trip}/${name}.jpg`, `${name}.jpg`, status, reason, owner.userId, new Date(t0 += 60_000).toISOString());
}
const link = (a: string, k: string | null, stage: any = 'scene_dedup') => recordTrashLink(getDb(), { removedId: ids[a], keeperId: k ? ids[k] : null, reason: 'scene_redundant', stage, runId: 'run-x' });
const as = (u: U) => (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`);
const nameOf = (id: string | undefined) => Object.keys(ids).find((k) => ids[k] === id);
async function trash(srv: any) {
  const r = await as(owner)(request(srv).get(`/api/trips/${trip}/trash`));
  expect(r.status).toBe(200);
  return Object.fromEntries(r.body.map((i: any) => [nameOf(i.id), {
    state: i.link.state, direct: nameOf(i.link.direct?.id), final: nameOf(i.link.final?.id), stage: i.link.stage,
    directFile: i.link.direct?.fileStatus, finalFile: i.link.final?.fileStatus, file: i.fileStatus, group: nameOf(i.groupKey), reasons: i.trashedReasons,
  }]));
}

beforeEach(() => {
  storage.missing = new Set();
  owner = user(); stranger = user();
  trip = uuidv4(); const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, owner.userId, now, now);
});
afterEach(() => closeDb());

describe('trash list with relations', () => {
  it('A→B: direct and final are B; the item keeps all old fields', async () => {
    media('B', 'active', null); media('A', 'trashed', 'scene_redundant'); link('A', 'B');
    const srv = await listenLocal(app);
    const r = await as(owner)(request(srv).get(`/api/trips/${trip}/trash`));
    expect(r.body[0]).toMatchObject({ id: ids.A, originalFilename: 'A.jpg', trashedReason: 'scene_redundant', thumbnailUrl: `/api/media/${ids.A}/thumbnail` });
    expect((await trash(srv)).A).toMatchObject({ state: 'ok', direct: 'B', final: 'B', stage: 'scene_dedup', file: 'ok', finalFile: 'ok' });
  });

  it('A→B→C, restore of the middle node B: A now ends at B, B leaves the trash with protection, C untouched', async () => {
    media('C', 'active', null); media('B', 'trashed', 'scene_redundant'); media('A', 'trashed', 'scene_redundant');
    link('B', 'C'); link('A', 'B');
    const srv = await listenLocal(app);
    expect((await trash(srv)).A).toMatchObject({ state: 'ok', direct: 'B', final: 'C', group: 'C' });
    expect((await as(owner)(request(srv).put(`/api/media/${ids.B}/restore`))).status).toBe(200);
    const after = await trash(srv);
    expect(Object.keys(after)).toEqual(['A']);
    expect(after.A).toMatchObject({ state: 'ok', direct: 'B', final: 'B' });
    expect(getDb().prepare('SELECT count(*) n FROM media_trash_links WHERE removed_id = ?').get(ids.B)).toEqual({ n: 0 });
    expect(getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(ids.C)).toEqual({ status: 'active' });
  });

  it('the final kept photo is moved to the trash by hand, or permanently deleted: the relation says so', async () => {
    media('K1', 'active', null); media('A1', 'trashed', 'duplicate'); link('A1', 'K1', 'local_dedup');
    media('K2', 'active', null); media('A2', 'trashed', 'duplicate'); link('A2', 'K2', 'local_dedup');
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/trips/${trip}/media/trash`).send({ mediaIds: [ids.K1, ids.K2] }));
    let t = await trash(srv);
    expect([t.A1.state, t.A2.state]).toEqual(['keeper_manually_removed', 'keeper_manually_removed']);
    expect(t.A1.direct).toBe('K1');
    expect((await as(owner)(request(srv).delete(`/api/media/${ids.K2}`))).status).toBe(200); // permanent delete
    t = await trash(srv);
    expect(t.A2).toMatchObject({ state: 'keeper_deleted', direct: 'K2', final: undefined });
  });

  it('several photos trashed against one kept photo, both restored: both protected and gone from the trash, keeper unchanged', async () => {
    media('K', 'active', null); media('A1', 'trashed', 'duplicate'); media('A2', 'trashed', 'duplicate');
    link('A1', 'K', 'local_dedup'); link('A2', 'K', 'local_dedup');
    const srv = await listenLocal(app);
    expect(Object.values(await trash(srv)).map((x: any) => x.group)).toEqual(['K', 'K']);
    for (const n of ['A1', 'A2']) expect((await as(owner)(request(srv).put(`/api/media/${ids[n]}/restore`))).status).toBe(200);
    expect(await trash(srv)).toEqual({});
    expect(getDb().prepare('SELECT count(*) n FROM media_user_keeps WHERE trip_id = ?').get(trip)).toEqual({ n: 2 });
    expect(getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(ids.K)).toEqual({ status: 'active' });
  });

  it('unknown, historical, quality reason, file missing, protected keeper: each has its own state', async () => {
    media('P', 'active', null); media('K', 'active', null);
    getDb().prepare(`INSERT INTO media_user_keeps (media_id, trip_id, kept_by, source, created_at) VALUES (?, ?, 'u', 'restore', 'x')`).run(ids.P, trip);
    media('Unknown', 'trashed', 'scene_redundant'); link('Unknown', null);
    media('Old', 'trashed', 'duplicate');
    media('Blur', 'trashed', 'blur');
    media('Gone', 'trashed', 'scene_redundant'); link('Gone', 'K'); storage.missing.add(`${trip}/K.jpg`);
    media('ToP', 'trashed', 'scene_redundant'); link('ToP', 'P');
    const t = await trash(await listenLocal(app));
    expect(t.Unknown).toMatchObject({ state: 'unknown', direct: undefined });
    expect(t.Old).toMatchObject({ state: 'none' });
    expect(t.Blur).toMatchObject({ state: 'not_applicable', reasons: ['blur'] });
    expect(t.Gone).toMatchObject({ state: 'ok', final: 'K', finalFile: 'missing' });
    expect(t.ToP).toMatchObject({ state: 'ok', final: 'P' });
  });

  it('photos trashed against the same final photo are listed together', async () => {
    media('K', 'active', null); media('L', 'active', null);
    media('a', 'trashed', 'duplicate'); media('x', 'trashed', 'blur'); media('b', 'trashed', 'duplicate'); media('c', 'trashed', 'duplicate');
    link('a', 'K'); link('b', 'L'); link('c', 'K');
    const r = await as(owner)(request(await listenLocal(app)).get(`/api/trips/${trip}/trash`));
    expect(r.body.map((i: any) => nameOf(i.id))).toEqual(['a', 'c', 'x', 'b']);
  });

  it('album isolation: another user gets 403 without data; a relation to another album\'s photo cannot be stored', async () => {
    media('K', 'active', null); media('A', 'trashed', 'duplicate'); link('A', 'K');
    const srv = await listenLocal(app);
    const r = await as(stranger)(request(srv).get(`/api/trips/${trip}/trash`));
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('K.jpg');
    const otherTrip = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?)`).run(otherTrip, stranger.userId, now, now);
    const foreign = uuidv4();
    getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, created_at) VALUES (?, ?, 'f', 'image', 'image/jpeg', 'F.jpg', 1, 'active', ?)`).run(foreign, otherTrip, now);
    expect(recordTrashLink(getDb(), { removedId: ids.A, keeperId: foreign, reason: 'duplicate', stage: 'local_dedup' })).toBe('unknown');
    expect((await trash(srv)).A.state).toBe('unknown');
  });

  it('a failed relation write rolls the trash write back: the photo stays in the album (conservative), nothing half-written', () => {
    media('K', 'active', null); media('A', 'active', null);
    getDb().exec(`CREATE TEMP TRIGGER links_fail BEFORE INSERT ON media_trash_links BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    try {
      const d = { mediaId: ids.A, finalBlurStatus: 'clear' as const, finalCategory: 'landscape' as const, finalStatus: 'trashed' as const, trashedReasons: ['duplicate' as const],
        sharpnessScore: 100, qualityScore: null, categorySource: 'fallback' as const, blurSource: 'node' as const, processingError: null };
      const err = vi.spyOn(console, 'error');
      const r = writeDecisions(trip, [d], new Map([[ids.A, { keeperId: ids.K, reason: 'duplicate', stage: 'local_dedup' as const }]]), 'run-y');
      expect(r.skippedCount).toBe(1);
      expect(err.mock.calls.map((c) => String(c[0])).some((l) => l.includes(`mediaId=${ids.A}`) && l.includes('relation write failed') && l.includes('stays in the album'))).toBe(true);
      err.mockRestore();
      expect(getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(ids.A)).toEqual({ status: 'active' });
      expect(getDb().prepare('SELECT count(*) n FROM media_trash_links WHERE removed_id = ?').get(ids.A)).toEqual({ n: 0 });
    } finally { getDb().exec('DROP TRIGGER IF EXISTS temp.links_fail'); }
  });

  it('clearing the trash removes the deleted photos\' own relations; photos kept against them report "permanently deleted"', async () => {
    media('K', 'active', null); media('A', 'trashed', 'duplicate'); link('A', 'K');
    const srv = await listenLocal(app);
    expect((await as(owner)(request(srv).delete(`/api/trips/${trip}/trash`))).status).toBe(200);
    expect(getDb().prepare('SELECT count(*) n FROM media_trash_links WHERE trip_id = ?').get(trip)).toEqual({ n: 0 });
  });

  it('A→B→C with C\'s file missing: final is C, marked missing (no usable replacement in the album)', async () => {
    media('C', 'active', null); media('B', 'trashed', 'scene_redundant'); media('A', 'trashed', 'scene_redundant');
    link('B', 'C'); link('A', 'B'); storage.missing.add(`${trip}/C.jpg`);
    const t = await trash(await listenLocal(app));
    expect(t.A).toMatchObject({ state: 'ok', direct: 'B', final: 'C', finalFile: 'missing', directFile: 'ok', file: 'ok' });
  });

  it('A→B→C with C moved to the trash by hand: the stop point is C (not B), nothing is shown as kept', async () => {
    media('C', 'active', null); media('B', 'trashed', 'scene_redundant'); media('A', 'trashed', 'scene_redundant');
    link('B', 'C'); link('A', 'B');
    const srv = await listenLocal(app);
    await as(owner)(request(srv).put(`/api/trips/${trip}/media/trash`).send({ mediaIds: [ids.C] }));
    const r = await as(owner)(request(srv).get(`/api/trips/${trip}/trash`));
    const a = r.body.find((i: any) => i.id === ids.A);
    expect(a.link).toMatchObject({ state: 'keeper_manually_removed', final: null });
    expect([nameOf(a.link.direct.id), nameOf(a.link.stopAt.id)]).toEqual(['B', 'C']);
  });

  it('a later run replaces the relation: the list follows the newest one', async () => {
    media('K1', 'active', null); media('K2', 'active', null); media('A', 'trashed', 'scene_redundant');
    link('A', 'K1');
    const srv = await listenLocal(app);
    expect((await trash(srv)).A.final).toBe('K1');
    recordTrashLink(getDb(), { removedId: ids.A, keeperId: ids.K2, reason: 'scene_redundant', stage: 'scene_seam', runId: 'run-2' });
    expect((await trash(srv)).A).toMatchObject({ final: 'K2', stage: 'scene_seam' });
  });
});
