// Cross-process races for restore protection (trash-zone 需求 1, round 57). Two child processes
// serve the trash routes, each on its own SQLite connection to the same database file. The test
// holds the write lock on a third connection (BEGIN IMMEDIATE) while requests arrive, makes the
// competing change on that connection, then commits — so the request is guaranteed to have read
// the old state and to write after the competing change. Deterministic: the request cannot
// write before the commit, and it read the committed state before it (WAL isolation).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { getDb, resolveDbPath } from '../database';
import { signToken } from '../services/authService';
import { NOT_USER_KEPT_SQL, IS_USER_KEPT_SQL, loadUserKeptIds, overrideUserKeptTrash } from '../services/userKeeps';

const children: ChildProcess[] = [];
const ports: number[] = [];
function startChild(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', 'ts-node/register', path.join(__dirname, '../../test-support/trashRoutesChild.ts')], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`child did not start: ${out}`)), 30_000);
    child.stdout!.on('data', (d) => {
      out += d;
      const m = /PORT (\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.stderr!.on('data', (d) => { out += d; });
  });
}

let lock: Database.Database;
let owner: { userId: string; token: string };
let tripId: string;
beforeAll(async () => {
  getDb(); // schema exists before the children open the file
  ports.push(await startChild(), await startChild());
  lock = new Database(resolveDbPath());
  lock.pragma('busy_timeout = 10000');
}, 60_000);
afterAll(() => { lock?.close(); for (const c of children) c.kill(); });

beforeEach(() => {
  const db = getDb(); const now = new Date().toISOString();
  const userId = uuidv4();
  db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(userId, `r_${userId.slice(0, 8)}`, now, now);
  owner = { userId, token: signToken({ userId, role: 'regular' }) };
  tripId = uuidv4();
  db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(tripId, userId, now, now);
});
function media(status: string, reason: string | null): string {
  const id = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, user_id, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', 'x.jpg', 1, ?, ?, ?, ?)`).run(id, tripId, `${tripId}/${id}.jpg`, status, reason, owner.userId, new Date().toISOString());
  return id;
}
const state = (id: string) => getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id) as { status: string; trashed_reason: string | null };
const kept = (id: string) => getDb().prepare('SELECT count(*) n FROM media_user_keeps WHERE media_id = ?').get(id) as { n: number };
function call(port: number, method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method, headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
/** Hold the write lock, send the requests, wait until they are blocked, run `competing`, commit. */
async function race(requests: Array<() => Promise<{ status: number; body: any }>>, competing: (db: Database.Database) => void) {
  lock.exec('BEGIN IMMEDIATE');
  const pending = requests.map((r) => r());
  await new Promise((r) => setTimeout(r, 700)); // the requests have read and wait for the lock
  try { competing(lock); lock.exec('COMMIT'); } catch (e) { lock.exec('ROLLBACK'); throw e; }
  return Promise.all(pending);
}

describe('restore protection under real concurrency (separate processes and connections)', () => {
  it('two processes restore the same photo at once: the photo is restored once, one protection record, nothing lost', async () => {
    const m = media('trashed', 'scene_redundant');
    const rs = await race([() => call(ports[0], 'PUT', `/api/media/${m}/restore`), () => call(ports[1], 'PUT', `/api/media/${m}/restore`)], () => {});
    expect(rs.map((r) => r.status)).toEqual([200, 200]); // the second finds it active and records the same decision
    expect(state(m)).toEqual({ status: 'active', trashed_reason: null });
    expect(kept(m)).toEqual({ n: 1 });
  }, 30_000);

  it('restore vs permanent delete committed first: refused, the deleted photo is not brought back, no record', async () => {
    const m = media('trashed', 'blur');
    const [r] = await race([() => call(ports[0], 'PUT', `/api/media/${m}/restore`)],
      (db) => db.prepare("UPDATE media_items SET status = 'deleted' WHERE id = ?").run(m)); // what DELETE /trips/:id/trash does
    expect(r.status).toBe(400);
    expect(state(m).status).toBe('deleted');
    expect(kept(m)).toEqual({ n: 0 });
  }, 30_000);

  it('restore vs a processing run reopening the photo first: the user decision is still recorded', async () => {
    const m = media('trashed', 'scene_redundant');
    const [r] = await race([() => call(ports[0], 'PUT', `/api/media/${m}/restore`)],
      (db) => db.prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ? AND status = 'trashed'").run(m)); // reopenAutoTrashedImages
    expect(r.status).toBe(200);
    expect(state(m).status).toBe('active');
    expect(kept(m)).toEqual({ n: 1 });
    // the run then tries to trash it with a decision made without knowing: the guard holds
    expect(lock.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'scene_redundant' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`).run(m).changes).toBe(0);
  }, 30_000);

  it('automatic trash after the restore, from another connection with a stale decision: every guard form blocks it', async () => {
    const m = media('trashed', 'duplicate');
    expect((await call(ports[1], 'PUT', `/api/media/${m}/restore`)).status).toBe(200);
    const stale = new Database(resolveDbPath()); // a processing run's own connection
    try {
      expect(stale.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'blurry' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`).run(m).changes).toBe(0);
      stale.prepare(`UPDATE media_items SET status = CASE WHEN ${IS_USER_KEPT_SQL} THEN 'active' ELSE ? END,
        trashed_reason = CASE WHEN ${IS_USER_KEPT_SQL} THEN NULL ELSE ? END WHERE id = ?`).run('trashed', 'blur', m);
    } finally { stale.close(); }
    expect(state(m)).toEqual({ status: 'active', trashed_reason: null });
  }, 30_000);

  it('automatic trash committed while a manual delete waits: the delete still wins (reason manual, not reopened later)', async () => {
    const m = media('active', null);
    const k = media('active', null);
    const [r] = await race([() => call(ports[0], 'PUT', `/api/trips/${tripId}/media/trash`, { mediaIds: [m] })],
      (db) => {
        // an automatic dedup step trashes it and records its relation (round 57: media_trash_links)
        db.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'duplicate' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`).run(m);
        db.prepare(`INSERT INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, created_at) VALUES (?, ?, ?, 1, 'duplicate', 'local_dedup', 'x')`).run(m, tripId, k);
      });
    expect(r).toEqual({ status: 200, body: { trashedCount: 1 } });
    expect(state(m)).toEqual({ status: 'trashed', trashed_reason: 'manual' });
    // the user's delete, not a dedup result: no relation left
    expect(getDb().prepare('SELECT count(*) n FROM media_trash_links WHERE removed_id = ?').get(m)).toEqual({ n: 0 });
  }, 30_000);

  it('manual delete of a protected photo while a run tries to trash it: the run is blocked, the delete applies and ends the protection', async () => {
    const m = media('trashed', 'scene_redundant');
    await call(ports[0], 'PUT', `/api/media/${m}/restore`);
    let blocked = -1;
    const [r] = await race([() => call(ports[1], 'PUT', `/api/trips/${tripId}/media/trash`, { mediaIds: [m] })],
      (db) => { blocked = db.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'blurry' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`).run(m).changes; });
    expect(blocked).toBe(0);
    expect(r.body).toEqual({ trashedCount: 1 });
    expect(state(m)).toEqual({ status: 'trashed', trashed_reason: 'manual' });
    expect(kept(m)).toEqual({ n: 0 });
  }, 30_000);

  it('cancel protection while a run holds an older protection list: the run still keeps the photo (conservative), later runs may trash it', async () => {
    const m = media('trashed', 'scene_redundant');
    await call(ports[0], 'PUT', `/api/media/${m}/restore`);
    const runKeeps = loadUserKeptIds(getDb(), tripId); // loaded at the start of a run
    const [r] = await race([() => call(ports[1], 'DELETE', `/api/media/${m}/keep`)], () => {});
    expect(r.body).toMatchObject({ wasKept: true });
    const decisions = [{ mediaId: m, decision: 'trash', reason: 'blurry' }];
    expect(overrideUserKeptTrash(decisions, runKeeps)).toEqual([m]); // the running step keeps it
    const next = loadUserKeptIds(getDb(), tripId);                    // the next run does not
    expect(overrideUserKeptTrash([{ mediaId: m, decision: 'trash', reason: 'blurry' }], next)).toEqual([]);
  }, 30_000);

  it('a failed protection write rolls the restore back even when another process changes the album at the same time', async () => {
    const m = media('trashed', 'blur'); const other = media('active', null);
    getDb().exec(`CREATE TRIGGER IF NOT EXISTS race_keep_fail BEFORE INSERT ON media_user_keeps WHEN NEW.prev_reason = 'blur' BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    try {
      const [r] = await race([() => call(ports[0], 'PUT', `/api/media/${m}/restore`)],
        (db) => db.prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'duplicate' WHERE id = ?").run(other));
      expect(r.status).toBe(500);
      expect(state(m)).toEqual({ status: 'trashed', trashed_reason: 'blur' });
      expect(kept(m)).toEqual({ n: 0 });
      expect(state(other).status).toBe('trashed');
    } finally { getDb().exec('DROP TRIGGER IF EXISTS race_keep_fail'); }
  }, 30_000);

  it('invariant after all races: every protection record points at an active photo', () => {
    const bad = getDb().prepare(`SELECT k.media_id, m.status FROM media_user_keeps k JOIN media_items m ON m.id = k.media_id WHERE m.status != 'active'`).all();
    expect(bad).toEqual([]);
  });
});
