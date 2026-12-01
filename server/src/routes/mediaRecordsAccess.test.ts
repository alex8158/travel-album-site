// G-25: media version and analysis records are owner/admin only. Every read and write is decided on the record's
// actual media and trip; a record id from another media is a 404; denied requests change nothing.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../../test-support/localServer';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import mediaVersionsRouter from './mediaVersions';
import mediaAnalysisRouter from './mediaAnalysis';

// Same mount points as server/src/index.ts.
const app = express();
app.use(express.json());
app.use('/api/media/:mediaId/versions', mediaVersionsRouter);
app.use('/api/media/:mediaId/analysis', mediaAnalysisRouter);

type Who = 'anonymous' | 'owner' | 'other' | 'admin';

describe('G-25 media version / analysis records: owner/admin only', () => {
  const tokens: Record<Exclude<Who, 'anonymous'>, string> = { owner: '', other: '', admin: '' };
  const ids: Record<string, string> = {};
  const tripIds: string[] = [];

  function user(role: 'regular' | 'admin'): string {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`)
      .run(id, `g25_${id.slice(0, 8)}`, role, now, now);
    return id;
  }
  function trip(owner: string, visibility: 'public' | 'unlisted'): string {
    const id = `g25-trip-${uuidv4().slice(0, 8)}`; const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?, ?)`).run(id, visibility, owner, now, now);
    tripIds.push(id);
    return id;
  }
  function media(tripId: string, owner: string, o: { visibility?: string; status?: string } = {}): string {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, created_at)
      VALUES (?, ?, ?, 'image', 'image/jpeg', 'p.jpg', 1, ?, ?, ?, ?)`)
      .run(id, tripId, `${tripId}/originals/${id}.jpg`, o.status ?? 'active', o.visibility ?? 'public', owner, now);
    return id;
  }
  function version(mediaId: string): string {
    const id = uuidv4();
    getDb().prepare(`INSERT INTO media_versions (id, media_id, version_type, file_path, status, created_at) VALUES (?, ?, 'preview', ?, 'ready', ?)`)
      .run(id, mediaId, `secret/${mediaId}/preview.jpg`, new Date().toISOString());
    return id;
  }
  function analysis(mediaId: string): string {
    const id = uuidv4();
    getDb().prepare(`INSERT INTO media_analysis (id, media_id, blur_score, reason, created_at) VALUES (?, ?, 0.5, 'original', ?)`)
      .run(id, mediaId, new Date().toISOString());
    return id;
  }
  const snapshot = () => JSON.stringify({
    v: getDb().prepare('SELECT * FROM media_versions ORDER BY id').all(),
    a: getDb().prepare('SELECT * FROM media_analysis ORDER BY id').all(),
  });

  async function call(who: Who, method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) {
    let r = request(await listenLocal(app))[method](url);
    if (who !== 'anonymous') r = r.set('Authorization', `Bearer ${tokens[who]}`);
    return body ? r.send(body) : r;
  }
  /** The 7 operations, on media m with its version v and analysis a. */
  const ops = (m: string, v: string, a: string) => [
    ['get', `/api/media/${m}/versions`, undefined],
    ['get', `/api/media/${m}/versions/${v}`, undefined],
    ['post', `/api/media/${m}/versions`, { version_type: 'preview', file_path: 'injected/path.jpg' }],
    ['delete', `/api/media/${m}/versions/${v}`, undefined],
    ['get', `/api/media/${m}/analysis?history=true`, undefined],
    ['post', `/api/media/${m}/analysis`, { blur_score: 0.9 }],
    ['put', `/api/media/${m}/analysis/${a}`, { reason: 'changed' }],
  ] as const;

  beforeEach(() => {
    const db = getDb();
    const owner = user('regular'), other = user('regular'), admin = user('admin');
    tokens.owner = signToken({ userId: owner, role: 'regular' });
    tokens.other = signToken({ userId: other, role: 'regular' });
    tokens.admin = signToken({ userId: admin, role: 'admin' });
    const pub = trip(owner, 'public'), unl = trip(owner, 'unlisted'), otherTrip = trip(other, 'public');
    ids.public = media(pub, owner);
    ids.private = media(pub, owner, { visibility: 'private' });
    ids.unlisted = media(unl, owner);
    ids.trashed = media(pub, owner, { status: 'trashed' });
    ids.deleted = media(pub, owner, { status: 'deleted' });
    ids.second = media(pub, owner);
    ids.othersOwn = media(otherTrip, other);
    for (const k of ['public', 'private', 'unlisted', 'trashed', 'deleted', 'second', 'othersOwn']) {
      ids[`${k}V`] = version(ids[k]); ids[`${k}A`] = analysis(ids[k]);
    }
    void db;
  });
  afterEach(() => {
    const db = getDb();
    for (const t of tripIds.splice(0)) {
      db.prepare('DELETE FROM media_versions WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM media_analysis WHERE media_id IN (SELECT id FROM media_items WHERE trip_id = ?)').run(t);
      db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    closeDb();
  });

  it('anonymous: every operation is 401 on public, unlisted and private media; nothing changes', async () => {
    const before = snapshot();
    for (const k of ['public', 'unlisted', 'private']) {
      for (const [method, url, body] of ops(ids[k], ids[`${k}V`], ids[`${k}A`])) {
        const res = await call('anonymous', method, url, body);
        expect(res.status, `${method} ${url}`).toBe(401);
        expect(res.body.error.code).toBe('TOKEN_INVALID');
        expect(JSON.stringify(res.body)).not.toContain('secret/');
      }
    }
    expect(snapshot()).toBe(before);
  });

  it('other signed-in user: every operation is 404 on public, unlisted and private media; nothing changes', async () => {
    const before = snapshot();
    for (const k of ['public', 'unlisted', 'private', 'trashed']) {
      for (const [method, url, body] of ops(ids[k], ids[`${k}V`], ids[`${k}A`])) {
        const res = await call('other', method, url, body);
        expect(res.status, `${k} ${method} ${url}`).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('secret/');
      }
    }
    expect(snapshot()).toBe(before);
  });

  it.each(['owner', 'admin'] as const)('%s: full read/write works, including private and trashed media', async (who) => {
    for (const k of ['public', 'private', 'unlisted', 'trashed']) {
      const m = ids[k];
      const list = await call(who, 'get', `/api/media/${m}/versions`);
      expect(list.status).toBe(200);
      expect(list.body.map((r: { id: string }) => r.id)).toEqual([ids[`${k}V`]]);
      expect(list.headers['cache-control']).toBe('private, no-store');
      const one = await call(who, 'get', `/api/media/${m}/versions/${ids[`${k}V`]}`);
      expect(one.status).toBe(200);
      expect(one.body.file_path).toBe(`secret/${m}/preview.jpg`);
      const created = await call(who, 'post', `/api/media/${m}/versions`, { version_type: 'thumbnail', file_path: `${k}/t.webp` });
      expect(created.status).toBe(201);
      expect(created.body.media_id).toBe(m);
      expect((await call(who, 'delete', `/api/media/${m}/versions/${created.body.id}`)).status).toBe(204);
      expect(getDb().prepare('SELECT COUNT(*) c FROM media_versions WHERE id = ?').get(created.body.id)).toEqual({ c: 0 });
      expect((await call(who, 'get', `/api/media/${m}/analysis`)).status).toBe(200);
      const a = await call(who, 'post', `/api/media/${m}/analysis`, { blur_score: 0.1 });
      expect(a.status).toBe(201);
      const upd = await call(who, 'put', `/api/media/${m}/analysis/${ids[`${k}A`]}`, { reason: `${who}-edit` });
      expect(upd.status).toBe(200);
      expect(upd.body.reason).toBe(`${who}-edit`);
    }
  });

  it('deleted media: 404 for owner and admin too', async () => {
    for (const who of ['owner', 'admin'] as const) {
      const before = snapshot();
      for (const [method, url, body] of ops(ids.deleted, ids.deletedV, ids.deletedA)) {
        expect((await call(who, method, url, body)).status, `${who} ${method} ${url}`).toBe(404);
      }
      expect(snapshot()).toBe(before);
    }
  });

  it('record of another media of the same owner: GET/DELETE version and PUT analysis are 404; records intact', async () => {
    const before = snapshot();
    const wrong = ids.second;
    expect((await call('owner', 'get', `/api/media/${wrong}/versions/${ids.publicV}`)).status).toBe(404);
    expect((await call('owner', 'delete', `/api/media/${wrong}/versions/${ids.publicV}`)).status).toBe(404);
    expect((await call('owner', 'put', `/api/media/${wrong}/analysis/${ids.publicA}`, { reason: 'moved' })).status).toBe(404);
    expect((await call('admin', 'delete', `/api/media/${wrong}/versions/${ids.privateV}`)).status).toBe(404);
    expect(snapshot()).toBe(before);
  });

  it("cross-user: another user's own media URL with the owner's record ids is 404; owner's records intact", async () => {
    const before = snapshot();
    const mine = ids.othersOwn;
    expect((await call('other', 'get', `/api/media/${mine}/versions/${ids.privateV}`)).status).toBe(404);
    expect((await call('other', 'delete', `/api/media/${mine}/versions/${ids.privateV}`)).status).toBe(404);
    expect((await call('other', 'put', `/api/media/${mine}/analysis/${ids.privateA}`, { reason: 'stolen' })).status).toBe(404);
    // and the user's own records still work through the own URL
    expect((await call('other', 'get', `/api/media/${mine}/versions/${ids.othersOwnV}`)).status).toBe(200);
    expect(snapshot()).toBe(before);
  });

  it('unknown media id: 404 for owner and admin; nothing inserted', async () => {
    const before = snapshot();
    for (const who of ['owner', 'admin'] as const) {
      expect((await call(who, 'post', `/api/media/does-not-exist/versions`, { version_type: 'preview', file_path: 'x.jpg' })).status).toBe(404);
      expect((await call(who, 'post', `/api/media/does-not-exist/analysis`, { blur_score: 1 })).status).toBe(404);
    }
    expect(snapshot()).toBe(before);
  });
});
