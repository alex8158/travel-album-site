// User restore protection (trash-zone 需求 1): migration, helpers, database guards and the
// local automatic trash writers (W1 blur detector, W2 overexposure, W3 blur, W4 reducer +
// writer, W6 hybrid dedup). The AI stages are in smartCuration/__tests__/userKeepsStages.test.ts,
// the whole pipeline in pipeline/userKeepsPipeline.test.ts, the routes in routes/userKeepsRoutes.test.ts.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

vi.mock('../storage/factory', () => ({
  getStorageProvider: () => ({ downloadToTemp: async (p: string) => p }),
}));
vi.mock('./qualitySelector', async (orig) => ({
  ...(await orig<typeof import('./qualitySelector')>()),
  computeMLEnhancedQuality: vi.fn(async () => []),
}));

import { getDb, closeDb, resolveDbPath } from '../database';
import {
  addUserKeep, removeUserKeep, isUserKept, loadUserKeptIds, overrideUserKeptTrash, NOT_USER_KEPT_SQL,
} from './userKeeps';
import { applyBlurTrash, applyOverexposureTrash } from './pipeline/runTripProcessingPipeline';
import { reduce } from './pipeline/resultReducer';
import { writeDecisions } from './pipeline/resultWriter';
import { applyBlurResult, detectBlurry } from './blurDetector';
import { runLayer3, type ImageRow } from './hybridDedupEngine';
import type { ImageProcessContext } from './pipeline/types';

let dir: string;
let greyJpg: string;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'userkeeps-'));
  greyJpg = path.join(dir, 'grey.jpg');
  // a flat grey picture has no edges at all: the blur detector calls it blurry
  await sharp({ create: { width: 128, height: 96, channels: 3, background: '#808080' } }).jpeg().toFile(greyJpg);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let tripId: string;
let userId: string;
function media(opts: { status?: string; reason?: string | null; filePath?: string; width?: number } = {}): string {
  const id = uuidv4();
  getDb().prepare(
    `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, width, height, user_id, created_at)
     VALUES (?, ?, ?, 'image', 'image/jpeg', ?, 100, ?, ?, ?, 100, ?, ?)`
  ).run(id, tripId, opts.filePath ?? `${tripId}/${id}.jpg`, `${id.slice(0, 6)}.jpg`, opts.status ?? 'active', opts.reason ?? null,
    opts.width ?? 100, userId, new Date().toISOString());
  return id;
}
const keep = (mediaId: string) => addUserKeep(getDb(), { mediaId, tripId, userId, source: 'restore', prevReason: 'scene_redundant' });
const row = (id: string) => getDb().prepare('SELECT status, trashed_reason, blur_status, sharpness_score FROM media_items WHERE id = ?').get(id) as
  { status: string; trashed_reason: string | null; blur_status: string | null; sharpness_score: number | null };

beforeEach(() => {
  const db = getDb();
  userId = uuidv4();
  tripId = uuidv4();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`)
    .run(userId, `u_${userId.slice(0, 8)}`, now, now);
  db.prepare(`INSERT INTO trips (id, title, user_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?)`).run(tripId, userId, now, now);
});
afterEach(() => closeDb());

function ctx(mediaId: string, over: Partial<ImageProcessContext> = {}): ImageProcessContext {
  return {
    mediaId, tripId, filePath: 'x', localPath: '/tmp/x', downloadOk: true, processingErrors: [], index: 0,
    classification: null, blur: null, overexposure: null, ...over,
  };
}

describe('migration and compatibility', () => {
  it('creates media_user_keeps with its index; running the migration again changes nothing', () => {
    const db = getDb();
    const schema = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'media_user_keeps' ORDER BY name").all();
    const first = schema();
    expect(first.map((r: any) => r.name)).toEqual(['idx_media_user_keeps_trip', 'media_user_keeps', 'sqlite_autoindex_media_user_keeps_1']);
    const id = media(); keep(id);
    closeDb();
    const again = getDb(); // initTables runs again on the same file
    expect(again.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'media_user_keeps' ORDER BY name").all()).toEqual(first);
    expect(isUserKept(again, id)).toBe(true);
  });

  it('upgrades a database from B (no table): the table is added, existing rows are untouched', () => {
    const db = getDb();
    const id = media({ status: 'trashed', reason: 'blur' });
    db.exec('DROP TABLE media_user_keeps'); // the B schema
    const before = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id);
    closeDb();
    const upgraded = getDb();
    expect(upgraded.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'media_user_keeps'").get()).toEqual({ n: 1 });
    expect(upgraded.prepare('SELECT * FROM media_items WHERE id = ?').get(id)).toEqual(before);
    expect(loadUserKeptIds(upgraded, tripId).size).toBe(0);
  });

  it('B code on an upgraded database: its statements run unchanged and ignore the table', () => {
    // B's restore and manual trash statements, verbatim
    const db = getDb();
    const id = media({ status: 'trashed', reason: 'scene_redundant' });
    db.prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ?").run(id);
    expect(row(id).status).toBe('active');
    keep(id);
    db.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'manual' WHERE trip_id = ? AND id IN (?) AND status = 'active'`).run(tripId, id);
    expect(row(id)).toMatchObject({ status: 'trashed', trashed_reason: 'manual' });
    // a protection row left by B code points at a trashed photo; the new code treats it as protected again on the next restore only
    expect(isUserKept(db, id)).toBe(true);
  });

  it('a permanently deleted media row or a deleted trip removes the protection (ON DELETE CASCADE)', () => {
    const db = getDb();
    const a = media(); const b = media();
    keep(a); keep(b);
    db.prepare('DELETE FROM media_items WHERE id = ?').run(a);
    expect(isUserKept(db, a)).toBe(false);
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(tripId);
    expect(db.prepare('SELECT count(*) n FROM media_user_keeps WHERE trip_id = ?').get(tripId)).toEqual({ n: 0 });
  });

  it('rejects an unknown source and a media id that does not exist', () => {
    const db = getDb();
    const id = media();
    expect(() => db.prepare(`INSERT INTO media_user_keeps (media_id, trip_id, kept_by, source, created_at) VALUES (?, ?, ?, 'pipeline', 'x')`).run(id, tripId, userId)).toThrow();
    expect(() => addUserKeep(db, { mediaId: 'nope', tripId, userId, source: 'restore', prevReason: null })).toThrow();
  });
});

describe('helpers', () => {
  it('add is idempotent (first record wins), remove reports whether the photo was protected', () => {
    const db = getDb();
    const id = media();
    expect(keep(id)).toBe(true);
    expect(addUserKeep(db, { mediaId: id, tripId, userId, source: 'batch_restore', prevReason: 'blur' })).toBe(false);
    expect(db.prepare('SELECT source, prev_reason FROM media_user_keeps WHERE media_id = ?').get(id)).toEqual({ source: 'restore', prev_reason: 'scene_redundant' });
    expect(loadUserKeptIds(db, tripId)).toEqual(new Set([id]));
    expect(removeUserKeep(db, id)).toBe(true);
    expect(removeUserKeep(db, id)).toBe(false);
  });

  it('overrideUserKeptTrash turns only trash decisions about protected photos into keep', () => {
    const ds = [
      { mediaId: 'a', decision: 'trash', reason: 'blurry' },
      { mediaId: 'b', decision: 'trash', reason: 'blurry' },
      { mediaId: 'c', decision: 'keep', reason: null },
    ];
    expect(overrideUserKeptTrash(ds, new Set(['a', 'c']))).toEqual(['a']);
    expect(ds).toEqual([
      { mediaId: 'a', decision: 'keep', reason: null },
      { mediaId: 'b', decision: 'trash', reason: 'blurry' },
      { mediaId: 'c', decision: 'keep', reason: null },
    ]);
  });

  it('the database guard blocks an automatic trash of a protected row and lets others through', () => {
    const db = getDb();
    const p = media(); const u = media();
    keep(p);
    const stmt = db.prepare(`UPDATE media_items SET status = 'trashed', trashed_reason = 'x' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`);
    expect(stmt.run(p).changes).toBe(0);
    expect(stmt.run(u).changes).toBe(1);
  });
});

describe('guard inventory: every automatic trash statement checks the protection', () => {
  // Scans the server sources so a new automatic trash path without the guard fails here.
  const root = path.join(__dirname, '..');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); }
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('services/userKeeps.ts')) files.push(p); // the helper only names the statement in a comment
    }
  };
  walk(root);
  const USER_ACTIONS = new Set(['routes/trash.ts', 'routes/uploads.ts']); // manual delete, cancelled upload
  const statements: Array<{ file: string; sql: string }> = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const re = /SET\s+(?:processing_status = \?,\s*)?status\s*=\s*'trashed'/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      // the statement runs to the end of its string literal
      const rest = text.slice(m.index);
      const end = rest.search(/[`"]\s*[),]/);
      statements.push({ file: path.relative(root, f), sql: rest.slice(0, end === -1 ? 400 : end) });
    }
  }

  it('finds the 16 automatic statements of W1–W3 and W5–W16 (W1 has two) and the 2 user actions; W4 is checked below', () => {
    const auto = statements.filter((s) => !USER_ACTIONS.has(s.file));
    expect(auto.map((s) => s.file).sort()).toEqual([
      'services/aiImageOptimizer.ts', 'services/aiImageScreener.ts', 'services/blurDetector.ts', 'services/blurDetector.ts',
      'services/highlightService.ts', 'services/highlightService.ts', 'services/hybridDedupEngine.ts',
      'services/pipeline/runTripProcessingPipeline.ts', 'services/pipeline/runTripProcessingPipeline.ts',
      'services/pipeline/runTripProcessingPipeline.ts', 'services/qualitySelector.ts', 'services/smartCuration/aiFinalDedup.ts',
      'services/smartCuration/aiReview.ts', 'services/smartCuration/sceneDedup.ts', 'services/smartCuration/smartCurationEngine.ts',
      'services/smartCuration/survivorDedup.ts',
    ]);
    expect(statements.filter((s) => USER_ACTIONS.has(s.file))).toHaveLength(2);
  });

  it('each automatic statement carries NOT_USER_KEPT_SQL; the user actions do not', () => {
    for (const s of statements) {
      const guarded = s.sql.includes('${NOT_USER_KEPT_SQL}');
      expect({ file: s.file, guarded }).toEqual({ file: s.file, guarded: !USER_ACTIONS.has(s.file) });
    }
  });

  it('the reducer writer (W4) sets status through the protection CASE', () => {
    const text = fs.readFileSync(path.join(root, 'services/pipeline/resultWriter.ts'), 'utf8');
    expect(text).toContain("status = CASE WHEN ${IS_USER_KEPT_SQL} THEN 'active' ELSE ? END");
    expect(text).toContain('trashed_reason = CASE WHEN ${IS_USER_KEPT_SQL} THEN NULL ELSE ? END');
  });
});

describe('W2 applyOverexposureTrash / W3 applyBlurTrash', () => {
  it('W3: a blurry protected photo stays active with its measurement; an unprotected one is trashed', () => {
    const p = media(); const u = media();
    keep(p);
    const blur = { sharpnessScore: 3, blurStatus: 'blurry' as const, musiqScore: null, source: 'node' as const };
    const r = applyBlurTrash([ctx(p, { blur }), ctx(u, { blur })], getDb());
    expect(r.trashedCount).toBe(1);
    expect(row(p)).toEqual({ status: 'active', trashed_reason: null, blur_status: 'blurry', sharpness_score: 3 });
    expect(row(u)).toEqual({ status: 'trashed', trashed_reason: 'blur', blur_status: 'blurry', sharpness_score: 3 });
  });

  it('W2: an overexposed protected photo stays active; an unprotected one is trashed', () => {
    const p = media(); const u = media();
    keep(p);
    const overexposure = { overexposureStatus: 'overexposed' } as ImageProcessContext['overexposure'];
    const r = applyOverexposureTrash([ctx(p, { overexposure }), ctx(u, { overexposure })], getDb());
    expect(r.trashedCount).toBe(1);
    expect(row(p).status).toBe('active');
    expect(row(u)).toMatchObject({ status: 'trashed', trashed_reason: 'overexposure' });
  });
});

describe('W4 reducer + writer', () => {
  it('drops every trash reason of a protected photo; others are unchanged', () => {
    const p = media(); const u = media(); const q = media();
    const blur = { sharpnessScore: 3, blurStatus: 'blurry' as const, musiqScore: null, source: 'node' as const };
    const contexts = [ctx(p, { blur }), ctx(u, { blur }), ctx(q)];
    const dedup = { confirmedPairs: [], groups: [], kept: [], removed: [p, q], skippedIndices: [], skippedReasons: {}, capabilitiesUsed: { hash: true, clip: false, dinov2: false, llm: false } };
    const without = reduce(contexts, dedup as any, { trashed: [p] });
    const withKeep = reduce(contexts, dedup as any, { trashed: [p] }, new Set([p]));
    expect(without[0]).toMatchObject({ finalStatus: 'trashed', trashedReasons: ['blur', 'duplicate', 'global_similarity'] });
    expect(withKeep[0]).toMatchObject({ finalStatus: 'active', trashedReasons: [], finalBlurStatus: 'blurry', sharpnessScore: 3 });
    expect(withKeep.slice(1)).toEqual(without.slice(1));
  });

  it('the writer keeps a protected photo active even when handed a trash decision (restore during a run)', () => {
    const p = media(); const u = media();
    keep(p);
    const d = (mediaId: string) => ({
      mediaId, finalBlurStatus: 'blurry' as const, finalCategory: 'landscape' as const, finalStatus: 'trashed' as const, trashedReasons: ['blur' as const],
      sharpnessScore: 2, qualityScore: null, categorySource: 'fallback' as const, blurSource: 'node' as const, processingError: null,
    });
    const r = writeDecisions(tripId, [d(p), d(u)]);
    expect(r.updatedCount).toBe(2);
    expect(row(p)).toEqual({ status: 'active', trashed_reason: null, blur_status: 'blurry', sharpness_score: 2 });
    expect(row(u)).toEqual({ status: 'trashed', trashed_reason: 'blur', blur_status: 'blurry', sharpness_score: 2 });
  });
});

describe('W1 blur detector (legacy entry points)', () => {
  it('applyBlurResult: protected stays active and is marked blurry; unprotected is trashed', () => {
    const p = media(); const u = media();
    keep(p);
    applyBlurResult(p, 'blurry');
    applyBlurResult(u, 'blurry');
    expect(row(p)).toMatchObject({ status: 'active', blur_status: 'blurry' });
    expect(row(u)).toMatchObject({ status: 'trashed', trashed_reason: 'blur' });
  });

  it('detectBlurry: a flat grey protected photo is measured and kept; the same picture unprotected is trashed', async () => {
    const p = media({ filePath: greyJpg }); const u = media({ filePath: greyJpg });
    keep(p);
    const r = await detectBlurry(tripId);
    expect(row(u)).toMatchObject({ status: 'trashed', trashed_reason: 'blur', blur_status: 'blurry' });
    expect(row(p)).toMatchObject({ status: 'active', trashed_reason: null, blur_status: 'blurry' });
    expect(r.deleteLogs.map((l) => l.mediaId)).toEqual([u]);
    expect(r.results.map((x) => x.mediaId).sort()).toEqual([p, u].sort());
  });
});

describe('W6 hybrid dedup layer 3 (legacy)', () => {
  const rowOf = (id: string, width: number): ImageRow => ({
    id, file_path: `${tripId}/${id}.jpg`, original_filename: 'x.jpg', sharpness_score: null, blur_status: null,
    width, height: 100, file_size: 100, status: 'active', trashed_reason: null, created_at: new Date().toISOString(),
  });

  it('a protected duplicate stays; it is not counted as removed; the keeper choice is unchanged', async () => {
    const small = media({ width: 100 }); const big = media({ width: 200 });
    const rows = [rowOf(small, 100), rowOf(big, 200)];
    const before = await runLayer3(rows, [{ i: 0, j: 1 }]);
    expect(before.removed).toEqual([small]);
    getDb().prepare("UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE id = ?").run(small);
    keep(small);
    const after = await runLayer3(rows, [{ i: 0, j: 1 }]);
    expect(after.groups).toEqual(before.groups);
    expect(after.removed).toEqual([]);
    expect(row(small).status).toBe('active');
    expect(row(big).status).toBe('active');
  });

  it('two protected photos in one group are both kept; the unprotected one is removed against them', async () => {
    const a = media({ width: 100 }); const b = media({ width: 150 }); const c = media({ width: 200 });
    keep(a); keep(c);
    const r = await runLayer3([rowOf(a, 100), rowOf(b, 150), rowOf(c, 200)], [{ i: 0, j: 1 }, { i: 1, j: 2 }]);
    expect(r.removed).toEqual([b]);
    expect([row(a).status, row(b).status, row(c).status]).toEqual(['active', 'trashed', 'active']);
    // trash-zone 需求 2: the removed photo points at the group's keeper (keepIndex), the protected ones have no relation
    expect(getDb().prepare('SELECT removed_id, keeper_id, stage FROM media_trash_links WHERE trip_id = ?').all(tripId)).toEqual([{ removed_id: b, keeper_id: [a, b, c][r.groups[0].keepIndex], stage: 'hybrid_dedup' }]);
  });
});

// The database file used by this run (never server/data)
it('tests run on the vitest database, not the application database', () => {
  expect(resolveDbPath()).not.toContain(path.join('server', 'data'));
  const ro = new Database(resolveDbPath(), { readonly: true });
  expect(ro.prepare('SELECT 1 x').get()).toEqual({ x: 1 });
  ro.close();
});
