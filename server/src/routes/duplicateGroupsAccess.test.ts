// G-25 (second part): duplicate groups and their member records are owner/admin of the group's trip only.
// Member ids must belong to the URL group; new members must be media of the group's trip; denials change nothing.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../../test-support/localServer';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { signToken } from '../services/authService';
import duplicateGroupsRouter from './duplicateGroups';
import duplicateGroupItemsRouter from './duplicateGroupItems';

// Same mount points as server/src/index.ts.
const app = express();
app.use(express.json());
app.use('/api/duplicate-groups', duplicateGroupsRouter);
app.use('/api/duplicate-groups/:groupId/items', duplicateGroupItemsRouter);

type Who = 'anonymous' | 'owner' | 'other' | 'admin';

describe('G-25 duplicate groups: owner/admin of the trip only', () => {
  const tokens: Record<Exclude<Who, 'anonymous'>, string> = { owner: '', other: '', admin: '' };
  const ids: Record<string, string> = {};
  const trips: string[] = [];

  function user(role: 'regular' | 'admin'): string {
    const id = uuidv4(); const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', ?, 'active', ?, ?)`)
      .run(id, `g25d_${id.slice(0, 8)}`, role, now, now);
    return id;
  }
  function trip(owner: string, visibility: 'public' | 'unlisted'): string {
    const id = `g25d-trip-${uuidv4().slice(0, 8)}`; const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?, ?)`).run(id, visibility, owner, now, now);
    trips.push(id);
    return id;
  }
  /** A group with two images (first is default) and one member record for the first image. */
  function group(tripId: string, owner: string): { g: string; m1: string; m2: string; item: string } {
    const db = getDb(); const now = new Date().toISOString();
    const g = uuidv4(), m1 = uuidv4(), m2 = uuidv4(), item = uuidv4();
    db.prepare('INSERT INTO duplicate_groups (id, trip_id, default_image_id, image_count, created_at) VALUES (?, ?, ?, 2, ?)').run(g, tripId, m1, now);
    for (const m of [m1, m2]) {
      db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, duplicate_group_id, created_at)
        VALUES (?, ?, ?, 'image', 'image/jpeg', 'secret-name.jpg', 1, 'active', 'private', ?, ?, ?)`).run(m, tripId, `${tripId}/originals/${m}.jpg`, owner, g, now);
    }
    db.prepare(`INSERT INTO duplicate_group_items (id, group_id, media_id, similarity_score, reason, created_at) VALUES (?, ?, ?, 0.9, 'original', ?)`).run(item, g, m1, now);
    return { g, m1, m2, item };
  }
  const snapshot = () => JSON.stringify({
    g: getDb().prepare('SELECT * FROM duplicate_groups ORDER BY id').all(),
    i: getDb().prepare('SELECT * FROM duplicate_group_items ORDER BY id').all(),
  });
  async function call(who: Who, method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) {
    let r = request(await listenLocal(app))[method](url);
    if (who !== 'anonymous') r = r.set('Authorization', `Bearer ${tokens[who]}`);
    return body ? r.send(body) : r;
  }
  const ops = (x: { g: string; m1: string; m2: string; item: string }) => [
    ['get', `/api/duplicate-groups/${x.g}/images`, undefined],
    ['put', `/api/duplicate-groups/${x.g}/default`, { imageId: x.m2 }],
    ['get', `/api/duplicate-groups/${x.g}/items`, undefined],
    ['post', `/api/duplicate-groups/${x.g}/items`, { media_id: x.m2 }],
    ['put', `/api/duplicate-groups/${x.g}/items/${x.item}`, { reason: 'changed' }],
    ['delete', `/api/duplicate-groups/${x.g}/items/${x.item}`, undefined],
  ] as const;

  let pub: ReturnType<typeof group>, unl: ReturnType<typeof group>, second: ReturnType<typeof group>, others: ReturnType<typeof group>;
  beforeEach(() => {
    const owner = user('regular'), other = user('regular'), admin = user('admin');
    tokens.owner = signToken({ userId: owner, role: 'regular' });
    tokens.other = signToken({ userId: other, role: 'regular' });
    tokens.admin = signToken({ userId: admin, role: 'admin' });
    const tp = trip(owner, 'public');
    pub = group(tp, owner);
    second = group(tp, owner);
    unl = group(trip(owner, 'unlisted'), owner);
    others = group(trip(other, 'public'), other);
    ids.ownerTrip = tp;
  });
  afterEach(() => {
    const db = getDb();
    for (const t of trips.splice(0)) {
      db.prepare('DELETE FROM duplicate_group_items WHERE group_id IN (SELECT id FROM duplicate_groups WHERE trip_id = ?)').run(t);
      db.prepare('UPDATE media_items SET duplicate_group_id = NULL WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM duplicate_groups WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(t);
      db.prepare('DELETE FROM trips WHERE id = ?').run(t);
    }
    closeDb();
  });

  it('anonymous: all 6 operations are 401; nothing changes', async () => {
    const before = snapshot();
    for (const x of [pub, unl]) for (const [m, url, body] of ops(x)) {
      const res = await call('anonymous', m, url, body);
      expect(res.status, `${m} ${url}`).toBe(401);
      expect(JSON.stringify(res.body)).not.toContain('secret-name');
    }
    expect(snapshot()).toBe(before);
  });

  it('other signed-in user: all 6 operations are 404 on public and unlisted trips; nothing changes', async () => {
    const before = snapshot();
    for (const x of [pub, unl]) for (const [m, url, body] of ops(x)) {
      const res = await call('other', m, url, body);
      expect(res.status, `${m} ${url}`).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('secret-name');
    }
    expect(snapshot()).toBe(before);
  });

  it.each(['owner', 'admin'] as const)('%s: all operations work', async (who) => {
    const img = await call(who, 'get', `/api/duplicate-groups/${pub.g}/images`);
    expect(img.status).toBe(200);
    expect(img.body.images.map((i: { id: string }) => i.id).sort()).toEqual([pub.m1, pub.m2].sort());
    expect(img.headers['cache-control']).toBe('private, no-store');
    expect((await call(who, 'put', `/api/duplicate-groups/${pub.g}/default`, { imageId: pub.m2 })).body.defaultImageId).toBe(pub.m2);
    expect((await call(who, 'get', `/api/duplicate-groups/${pub.g}/items`)).body.map((r: { id: string }) => r.id)).toEqual([pub.item]);
    const added = await call(who, 'post', `/api/duplicate-groups/${pub.g}/items`, { media_id: pub.m2 });
    expect(added.status).toBe(201);
    const upd = await call(who, 'put', `/api/duplicate-groups/${pub.g}/items/${pub.item}`, { reason: `${who}-edit` });
    expect([upd.status, upd.body.reason]).toEqual([200, `${who}-edit`]);
    expect((await call(who, 'delete', `/api/duplicate-groups/${pub.g}/items/${added.body.id}`)).status).toBe(204);
  });

  it('member record of another group of the same owner: PUT and DELETE via the wrong group are 404; records intact', async () => {
    const before = snapshot();
    for (const who of ['owner', 'admin'] as const) {
      expect((await call(who, 'put', `/api/duplicate-groups/${second.g}/items/${pub.item}`, { reason: 'moved' })).status).toBe(404);
      expect((await call(who, 'delete', `/api/duplicate-groups/${second.g}/items/${pub.item}`)).status).toBe(404);
    }
    expect(snapshot()).toBe(before);
  });

  it("new member must be media of the group's trip: another user's media is 404, nothing inserted", async () => {
    const before = snapshot();
    expect((await call('owner', 'post', `/api/duplicate-groups/${pub.g}/items`, { media_id: others.m1 })).status).toBe(404);
    expect((await call('owner', 'post', `/api/duplicate-groups/${pub.g}/items`, { media_id: 'does-not-exist' })).status).toBe(404);
    expect(snapshot()).toBe(before);
  });

  it("cross-user: own group URL with the owner's member id is 404; default cannot be set to the owner's image", async () => {
    const before = snapshot();
    expect((await call('other', 'put', `/api/duplicate-groups/${others.g}/items/${pub.item}`, { reason: 'stolen' })).status).toBe(404);
    expect((await call('other', 'delete', `/api/duplicate-groups/${others.g}/items/${pub.item}`)).status).toBe(404);
    expect((await call('other', 'put', `/api/duplicate-groups/${others.g}/default`, { imageId: pub.m1 })).status).toBe(400);
    expect(snapshot()).toBe(before);
    expect((await call('other', 'get', `/api/duplicate-groups/${others.g}/items`)).status).toBe(200);
  });

  it('unknown group: 404 for owner and admin', async () => {
    for (const who of ['owner', 'admin'] as const) {
      expect((await call(who, 'get', '/api/duplicate-groups/nope/images')).status).toBe(404);
      expect((await call(who, 'post', '/api/duplicate-groups/nope/items', { media_id: pub.m1 })).status).toBe(404);
    }
  });
});
