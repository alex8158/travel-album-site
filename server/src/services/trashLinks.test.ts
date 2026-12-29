// Dedup relations (trash-zone 需求 2): table rules, recording, maintenance and chain resolution.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { recordTrashLink, resolveTrashLinks, deleteTrashLinks, snapshotTrashLinks, restoreTrashLink, isDedupReason } from './trashLinks';

let trip: string; let other: string;
const id: Record<string, string> = {};
function media(name: string, status: string, reason: string | null, t = trip) {
  id[name] = uuidv4();
  getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, created_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 1, ?, ?, ?)`).run(id[name], t, `${t}/${name}.jpg`, `${name}.jpg`, status, reason, new Date().toISOString());
}
const link = (removed: string, keeper: string | null, stage: any = 'scene_dedup', reason = 'scene_redundant') =>
  recordTrashLink(getDb(), { removedId: id[removed], keeperId: keeper ? id[keeper] : null, reason, stage, runId: 'run-1' });
const row = (n: string) => getDb().prepare('SELECT * FROM media_trash_links WHERE removed_id = ?').get(id[n]) as any;
const resolve = (...names: string[]) => resolveTrashLinks(getDb(), trip, names.map((n) => getDb().prepare('SELECT id, trashed_reason FROM media_items WHERE id = ?').get(id[n]) as any));

beforeEach(() => {
  const now = new Date().toISOString();
  trip = uuidv4(); other = uuidv4();
  for (const t of [trip, other]) getDb().prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(t, 't', now, now);
});
afterEach(() => closeDb());

describe('table and migration', () => {
  it('creates the table, indexes and the two same-album triggers; a second start changes nothing', () => {
    const q = () => getDb().prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'media_trash_links' ORDER BY name").all();
    const first = q();
    expect(first.map((r: any) => r.name)).toEqual(['idx_media_trash_links_keeper', 'idx_media_trash_links_trip', 'media_trash_links', 'media_trash_links_same_trip_insert', 'media_trash_links_same_trip_update', 'sqlite_autoindex_media_trash_links_1']);
    closeDb();
    expect(q()).toEqual(first);
  });
  it('upgrade from B / round 56 (no table): created, other data untouched', () => {
    media('A', 'trashed', 'duplicate');
    getDb().exec('DROP TABLE media_trash_links');
    closeDb();
    expect(getDb().prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'media_trash_links'").get()).toEqual({ n: 1 });
    expect(getDb().prepare('SELECT status FROM media_items WHERE id = ?').get(id.A)).toEqual({ status: 'trashed' });
  });
  it('the database refuses a self link, a cross-album link and "recorded" without a photo… only by the rules it can check', () => {
    media('A', 'trashed', 'duplicate'); media('B', 'active', null); media('X', 'active', null, other);
    const ins = (removed: string, keeper: string | null, rec: number, t = trip) => getDb().prepare(
      `INSERT INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, created_at) VALUES (?, ?, ?, ?, 'duplicate', 'local_dedup', 'x')`).run(id[removed], t, keeper, rec);
    expect(() => ins('A', id.A, 1)).toThrow();          // self
    expect(() => ins('A', id.X, 1)).toThrow(/kept photo not in this trip/);
    expect(() => ins('A', id.B, 1, other)).toThrow(/removed photo not in this trip/);
    expect(() => ins('A', id.B, 0)).toThrow();          // keeper without "recorded"
    expect(() => ins('A', 'nope', 1)).toThrow();        // dangling (foreign key)
    ins('A', id.B, 1);
    expect(row('A').keeper_id).toBe(id.B);
  });
  it('deleting the kept photo row sets the reference to NULL (keeper_recorded stays 1 = "was known, now gone")', () => {
    media('A', 'trashed', 'duplicate'); media('B', 'active', null);
    link('A', 'B');
    getDb().prepare('DELETE FROM media_items WHERE id = ?').run(id.B);
    expect(row('A')).toMatchObject({ keeper_id: null, keeper_recorded: 1 });
    expect(resolve('A').get(id.A)!.state).toBe('keeper_deleted');
  });
});

describe('recording', () => {
  it('records only for a photo that is in the trash; replaces an older relation', () => {
    media('A', 'active', null); media('B', 'active', null); media('C', 'active', null);
    expect(link('A', 'B')).toBe('skipped');
    expect(row('A')).toBeUndefined();
    getDb().prepare("UPDATE media_items SET status = 'trashed', trashed_reason = 'scene_redundant' WHERE id = ?").run(id.A);
    expect(link('A', 'B')).toBe('recorded');
    expect(link('A', 'C', 'scene_seam')).toBe('recorded');
    expect(row('A')).toMatchObject({ keeper_id: id.C, keeper_recorded: 1, stage: 'scene_seam', run_id: 'run-1' });
  });
  it('no kept photo given → unknown; an invalid one (self, other album, missing, cycle) → unknown with a warning, never guessed', () => {
    media('A', 'trashed', 'scene_redundant'); media('B', 'trashed', 'scene_redundant'); media('X', 'active', null, other);
    expect(link('A', null)).toBe('unknown');
    expect(row('A')).toMatchObject({ keeper_id: null, keeper_recorded: 0 });
    expect(link('A', 'A')).toBe('unknown');
    expect(link('A', 'X')).toBe('unknown');
    expect(recordTrashLink(getDb(), { removedId: id.A, keeperId: 'missing-id', reason: 'duplicate', stage: 'local_dedup' })).toBe('unknown');
    expect(link('A', 'B')).toBe('recorded');
    expect(link('B', 'A')).toBe('unknown'); // would close A→B→A
    expect(row('B')).toMatchObject({ keeper_id: null, keeper_recorded: 0 });
  });
  it('snapshot / restore puts a saved row back unchanged', () => {
    media('A', 'trashed', 'duplicate'); media('B', 'active', null);
    link('A', 'B', 'local_dedup', 'duplicate');
    const saved = snapshotTrashLinks(getDb(), trip).get(id.A)!;
    deleteTrashLinks(getDb(), [id.A]);
    expect(row('A')).toBeUndefined();
    restoreTrashLink(getDb(), saved);
    expect(row('A')).toEqual(saved);
  });
});

describe('resolution', () => {
  it('A→B with B in the album: ok, direct = final = B', () => {
    media('A', 'trashed', 'duplicate'); media('B', 'active', null);
    link('A', 'B');
    const r = resolve('A').get(id.A)!;
    expect(r).toMatchObject({ state: 'ok', stage: 'scene_dedup', chain: [id.B] });
    expect([r.direct!.id, r.final!.id]).toEqual([id.B, id.B]);
  });
  it('A→B→C: direct B, final C; restoring B makes B the final photo for A, C stays the final photo of B', () => {
    media('A', 'trashed', 'scene_redundant'); media('B', 'trashed', 'scene_redundant'); media('C', 'active', null);
    link('B', 'C'); link('A', 'B');
    let r = resolve('A', 'B');
    expect(r.get(id.A)).toMatchObject({ state: 'ok', chain: [id.B, id.C] });
    expect([r.get(id.A)!.direct!.id, r.get(id.A)!.final!.id]).toEqual([id.B, id.C]);
    // restore B (what the route does): B active, its own relation gone, A's relation kept
    getDb().prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ?").run(id.B);
    deleteTrashLinks(getDb(), [id.B]);
    r = resolve('A');
    expect(r.get(id.A)).toMatchObject({ state: 'ok', chain: [id.B] });
    expect(r.get(id.A)!.final!.id).toBe(id.B);
    expect(row('A').keeper_id).toBe(id.B);
  });
  it('kept photo later removed: by the user, by an automatic step without relation, permanently deleted', () => {
    media('A1', 'trashed', 'duplicate'); media('A2', 'trashed', 'duplicate'); media('A3', 'trashed', 'duplicate');
    media('K1', 'trashed', 'manual'); media('K2', 'trashed', 'blur'); media('K3', 'deleted', 'duplicate');
    for (const [a, k] of [['A1', 'K1'], ['A2', 'K2'], ['A3', 'K3']]) getDb().prepare(
      `INSERT INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, created_at) VALUES (?, ?, ?, 1, 'duplicate', 'local_dedup', 'x')`).run(id[a], trip, id[k]);
    const r = resolve('A1', 'A2', 'A3');
    expect([r.get(id.A1)!.state, r.get(id.A2)!.state, r.get(id.A3)!.state]).toEqual(['keeper_manually_removed', 'keeper_trashed', 'keeper_deleted']);
    expect(r.get(id.A1)!.direct!.id).toBe(id.K1);
    expect(r.get(id.A1)!.final).toBeNull();
  });
  it('no record: "none" for a dedup reason (historical), "not_applicable" for quality reasons; unknown stays unknown', () => {
    media('H', 'trashed', 'scene_redundant'); media('Q', 'trashed', 'blur'); media('U', 'trashed', 'scene_redundant');
    link('U', null);
    const r = resolve('H', 'Q', 'U');
    expect([r.get(id.H)!.state, r.get(id.Q)!.state, r.get(id.U)!.state]).toEqual(['none', 'not_applicable', 'unknown']);
    expect(r.get(id.U)!.direct).toBeNull();
    expect(isDedupReason('blur,duplicate')).toBe(true);
    expect(isDedupReason('blurry')).toBe(false);
  });
  it('a cycle written by older code or by hand is reported as unresolved, not followed forever', () => {
    media('A', 'trashed', 'duplicate'); media('B', 'trashed', 'duplicate');
    const ins = getDb().prepare(`INSERT INTO media_trash_links (removed_id, trip_id, keeper_id, keeper_recorded, reason, stage, created_at) VALUES (?, ?, ?, 1, 'duplicate', 'local_dedup', 'x')`);
    ins.run(id.A, trip, id.B); ins.run(id.B, trip, id.A);
    const r = resolve('A').get(id.A)!;
    expect(r.state).toBe('unresolved');
    expect(r.chain).toEqual([id.B]); // stopped when it came back to A, each photo listed once
  });
});
