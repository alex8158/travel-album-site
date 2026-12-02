/**
 * Vitest setup file (server/vitest.config.ts `setupFiles`): one fresh SQLite database per test file
 * (known-issues 12i).
 *
 * All files run in one fork, one after another. They used to share the per-run database, so rows one file left
 * behind (e.g. highlight_results after highlights.test.ts, ai_usage_records after degradationStrategy.test.ts)
 * made a later file's whole-table `DELETE FROM trips/users` fail on a foreign key, depending on file order.
 * Setup files run again before every test file (each file gets a fresh module registry), so pointing
 * TRAVEL_ALBUM_TEST_DB_PATH at a new file here gives every test file its own empty database. The per-run
 * directory from vitest.config.ts (or a path set by the caller) stays the parent; the application database is
 * still refused by database.ts.
 *
 * It also resets process.env to the values seen before the first file: the fork's environment is shared, and a
 * file that "restores" an unset variable with `process.env.X = saved` stores the string "undefined"
 * (storage/localProvider.test.ts did this for LOCAL_STORAGE_PATH, so later files served from ./undefined).
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

const base = process.env.TRAVEL_ALBUM_TEST_DB_PATH;
if (!base) throw new Error('[perFileDatabase] TRAVEL_ALBUM_TEST_DB_PATH is not set (see server/vitest.config.ts)');
const runRoot = process.env.TRAVEL_ALBUM_TEST_DB_BASE ?? base;
process.env.TRAVEL_ALBUM_TEST_DB_BASE = runRoot;
const dbPath = path.join(path.dirname(runRoot), 'per-file', randomUUID(), path.basename(runRoot));
// Created here, before the test file loads: some files mock fs.mkdirSync (e.g. runTripProcessingPipeline.test.ts).
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
process.env.TRAVEL_ALBUM_TEST_DB_PATH = dbPath;

// Environment baseline: written by the first file of the run, applied before every later file.
const baselineFile = path.join(path.dirname(runRoot), 'env-baseline.json');
const keepAsIs = (k: string) => k.startsWith('VITEST') || k.startsWith('TRAVEL_ALBUM_TEST_DB');
if (!fs.existsSync(baselineFile)) {
  fs.writeFileSync(baselineFile, JSON.stringify(process.env));
} else {
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')) as Record<string, string>;
  for (const k of Object.keys(process.env)) if (!keepAsIs(k) && !(k in baseline)) delete process.env[k];
  for (const [k, v] of Object.entries(baseline)) if (!keepAsIs(k)) process.env[k] = v;
}
