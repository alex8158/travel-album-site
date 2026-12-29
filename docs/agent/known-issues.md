# Known Issues and Project Memory

This document records known project issues, historical pitfalls, and important implementation facts.

Agents must read this file when debugging, optimizing, or changing media processing, AI/VLM, curation, upload, deployment, or verification behavior.

The goal is to avoid repeating old mistakes.

## 1. No Lint or Smoke Command

### Issue

The project currently does not have a lint script.

The project currently does not have a smoke test script.

### Rule

Agents must not claim that lint or smoke tests passed unless those commands are added later.

Use the real verification commands in:

```
docs/agent/verify-commands.md
```

### Verification

Current known commands include:

```
cd server && npx tsc --noEmit
cd server && npm test
cd server && npm run build
cd client && npx tsc -b
cd client && npm test
cd client && npm run build
```

## 2. Secret Files Must Not Be Exposed

### Issue

The repository or uploaded project archive may contain sensitive files such as:

* `.env`
* `.pem`
* private keys
* API keys
* deployment credentials

### Rule

Agents may report that secret files exist, but must not print, summarize, copy, or expose secret values.

Agents must not modify production credentials unless explicitly requested.

Agents must not commit secret files.

## 3. Media State Meanings Must Stay Separate

### Issue

Media pipeline states can easily be confused.

The following are not the same:

* rejected
* trashed
* permanently deleted
* excluded from curated output

### Rule

Agents must clearly distinguish these states in code, logs, reports, and database updates.

Do not permanently delete user media unless explicitly requested.

Do not treat excluded media as deleted media.

Do not mix reject reason, trash reason, and final selection exclusion reason.

## 4. AI/VLM Provider Availability

### Issue

AI/VLM stages may be skipped if provider availability checks do not recognize the configured provider.

The project may use OpenAI-compatible environment variables or other provider-specific variables.

### Rule

Before changing AI/VLM behavior, agents must inspect:

* provider configuration
* environment variable names
* availability checks
* fallback behavior
* logs
* tests or mocks

Agents must not assume VLM is available.

Agents must not silently skip AI/VLM stages.

If an AI/VLM stage is skipped, report the non-secret reason.

## 5. Avoid Sending Too Many Items to VLM

### Issue

Large VLM batches can produce unstable results, hallucinations, or incomplete review.

### Rule

Prefer deterministic local checks first.

Use embedding, technical quality scoring, grouping, or pairwise similarity before VLM when possible.

Use VLM for gray-area review or group-level decisions, not massive unbounded batches.

## 6. Global Similarity Can Miss Cross-Group Duplicates

### Issue

Similar photos can survive if they are split into different initial groups.

A first-pass grouping strategy may miss cross-group near-duplicates.

### Rule

For similar-photo cleanup, consider a second global similarity pass over survivors.

This pass should avoid unnecessary VLM calls when deterministic embedding similarity and local quality scores are sufficient.

Agents must report whether a change affects:

* initial grouping
* group winner selection
* post-reducer review
* global similarity
* scene deduplication
* final curated selection

## 7. Duplicate Counting and Trash Reasons Can Be Double-Counted

### Issue

Deduplication, global similarity, and curation may count or classify the same media item in multiple ways.

This can cause confusing stats such as duplicate deleted count and global similarity trashed count overlapping.

### Rule

When changing statistics or trash logic, agents must define the primary reason for each media item.

Avoid double-counting the same item across multiple categories unless the UI explicitly supports multiple reasons.

## 8. Curation Pipeline Must Not Re-run Stages Accidentally

### Issue

AI review, scene deduplication, smart curation, or final selection logic can be accidentally run more than once if orchestration is unclear.

### Rule

Before modifying curation flow, agents must inspect the current stage order and call chain.

Agents must report whether the change affects:

* L2
* L3
* L4
* L5
* L6
* L7 finalize
* post-reducer AI review
* post-reducer scene deduplication

Do not duplicate a stage unless explicitly required.

## 9. User Pins and Unpins Must Be Preserved

### Issue

Final curated selection may combine AI-selected media with user-pinned and user-unpinned media.

### Rule

Agents must preserve user intent.

Final selection logic should respect:

* user pins
* user unpins
* AI current selection
* final curated output

Do not remove user-pinned media unless explicitly requested.

## 10. Performance Optimization Must Be Evidence-Based

### Issue

Broad performance requests can lead to unsafe refactors.

### Rule

For performance work, follow Performance Optimization Mode.

Agents must identify evidence before optimizing:

* stage duration
* repeated processing
* repeated API calls
* repeated AI/VLM calls
* frontend polling frequency
* large media behavior
* blocking synchronous work

Do not optimize the whole codebase blindly.

## 11. Documentation May Be Outdated

### Issue

Specs, design files, task files, and README sections may be older than the current code.

### Rule

Current code is the source of implementation truth.

When documentation and code disagree:

1. Report the mismatch.
2. Treat current code as implementation truth.
3. Do not silently implement outdated docs.
4. Pause only when the mismatch implies a high-risk change.

## 12. Node and Deployment Environment May Differ

### Issue

The deployment environment may have Node.js version constraints and system dependency differences.

Past deployment issues may include:

* Node version mismatch
* ffmpeg availability
* nginx config conflicts
* health check path differences

### Rule

Before changing deployment or runtime scripts, inspect current deployment files, setup scripts, and health check behavior.

Deployment changes are high risk and should pause for explanation before implementation.

## 12a. Random supertest ETIMEDOUT / ECONNRESET / foreign 404 on macOS

### Symptom

Server tests fail at random, a different set on each run: about 8 s `ETIMEDOUT`, `read ECONNRESET`, or a 404 whose body is `{}` or `Not Found`. The failures go away when the file is re-run alone. HEAD shows them too.

### Cause (reproduced on the development Mac, 2026-11-02)

`request(app)` makes supertest call `app.listen(0)`, which binds the dual-stack `::` wildcard, but then it connects to `127.0.0.1:<port>`. On that machine the OS handed out ephemeral ports that another local process (editors, Electron apps, helpers) already held on `127.0.0.1`, and the requests went to those processes. In a standalone experiment, 140 of 3000 `::` listeners failed this way; 0 of 3000 failed when bound to `127.0.0.1`. This was reproduced on one machine only; it has not been checked on other macOS setups or on CI. Two earlier failures closely match this mechanism, but they were logged without the port or response headers and could not be confirmed one by one. Evidence: `travel-album-acceptance/g21/20261102T023422Z/round2/port-experiment/`.

### Rule

Do not treat these failures as product bugs, or as passes, without the response headers or an error with the port. Do not fix them by retrying, lengthening timeouts, or sharing one server. A per-request server bound to `127.0.0.1` avoids the problem; see `local()` in `server/src/routes/mediaServing.test.ts`. The other test files still use the default and remain exposed.

### Update 2026-11-05 (round14–15)

Confirmed for three failures only. Three `gallery.test.ts` timeouts reproduced in round14 (ports 49519, 49667, 52303) were captured with an `lsof` of the port taken at the moment of failure. In each one:

* the test server was bound to `::` (IPv6, dual-stack) by supertest's `app.listen(0)`;
* the client socket never completed its TCP connect to `127.0.0.1:<port>`, and failed with `ETIMEDOUT` after about 7.8 s;
* the test server saw no TCP connection;
* another local process (`MarsLinkProxy`) held an IPv4 `*:<same port>` socket that was bound but not listening (`lsof` state `CLOSED`).

A controlled experiment that uses only sockets it creates itself reproduces this deterministically: an IPv4 bound-not-listening `*:p` plus a `::` listener on `p` gives `ETIMEDOUT` every time. The same occupier plus a `127.0.0.1` listener on `p` delivers every request to the right server. Evidence: `travel-album-acceptance/g21/20261102T023422Z/round14-test-timeout-diagnosis/` and `round15-gallery-local/`.

Not confirmed: earlier failures, including round12's 121 no-response `ETIMEDOUT` records and the single `ECONNRESET`, match the same pattern but were not captured with a failure-time `lsof`. Keep them in their original categories. The five records that received another program's response are explained by a specific IPv4 listener on the port, and that explanation covers those five only.

Fixed: `server/src/routes/gallery.test.ts` now uses its own `local()`. The helper creates a server per request with `listen(0, '127.0.0.1')`, resolves only once the server is listening, rejects on a listen error, and closes the server through `onTestFinished`, which also runs when the test or an `afterEach` throws. Verified in an isolated copy:

* controlled collision: 5/5 requests reach the right server, against 5/5 `ETIMEDOUT` with the old bind;
* three normal runs: 32/32 each;
* no server is left open before any test or at the end of the file;
* supplementary and standard type checks pass.

Round15 left these open: the other 21 server test files that used `request(app)` were still exposed, and round15's single full run had 9 `ETIMEDOUT` failures in 7 of those files, with no failure-time `lsof`, so their cause is unconfirmed.

### Update 2026-11-05 (round16)

All 21 remaining server test files now start their test servers through the shared `server/test-support/localServer.ts` (`listenLocal(app)`). It uses the same bind and close rules as the gallery fix: `127.0.0.1`, port 0, resolves only once listening, a listen error rejects, and the server is closed via `onTestFinished`, where a close error fails the test.
* Per-request use: `await request(await listenLocal(app))`.
* The four files whose request-builder helpers return a supertest chain that callers await or chain use one server per test instead, started in a file-level `beforeEach`.
* No server test file uses `request(app)` any more. `gallery.test.ts` keeps its own verified `local()`.

Verified in an isolated copy, with 4000 IPv4 bound-not-listening ports held by the experiment script:
* 200 of 200 `listenLocal` requests reached the right server on `127.0.0.1`; the `request(app)` control lost 4 of 200 to `ETIMEDOUT` (about 7.8 s each).
* A test-body throw, an `afterEach` throw, a listen error and a close error each behave as described above, and no server is left listening before the next test.
* The 22 affected files pass 406/406. One full server run passes 1593/1593.
* The supplementary type check of all test files adds no new error compared with HEAD: the 286 pre-existing errors are missing vitest globals typings in `my.test.ts` and errors in unrelated service tests. `npx tsc --noEmit` passes.

Still open: the single passing full run does not prove that the earlier unconfirmed failures had this cause. Their categories stay as recorded. Production code is unaffected: `index.ts` keeps `app.listen(PORT)`.

## 12b. Server tests run against the local app database

Registered 2026-11-05 (G-29 pre-commit review). Not fixed.

### Verified facts

* `server/src/database.ts` lines 11–15 always open `server/data/travel-album.db`. That file reads no environment variable, so tests cannot be pointed at another database file.
* `server/vitest.config.ts` runs every test file in one process (`fileParallelism: false`, `singleFork: true`), so all test files share that one database file.
* Whole-table deletes, checked statement by statement (static reading, 2026-11-05; not executed against a real local database). The first pass was a rough grep, which matched 30 test files. Each match was then read in full: comment lines dropped, and every `DELETE FROM <table>` with no `WHERE` kept. The result is 264 such statements in the same 30 test files. Every one sits in a `db.exec(...)` / `db.prepare(...)` call, inside a `beforeEach` (`gallery.property.test.ts` also has some in an `afterEach`). The full per-file list, with line numbers and table names, is in `travel-album-acceptance/g21/20261102T023422Z/round13-planb-commit/registration/unscoped-deletes.txt`.
  * Tables most often emptied: `trips`, `media_items`, `video_segments`, `compile_jobs`, `media_tags`, `duplicate_groups`, `upload_sessions`. Some files also empty `processing_jobs`, `processing_job_events`, `merged_video_sources`, `media_analysis`, `media_versions`, `ai_invocations`, highlight/slideshow tables, or `users`.
  * Batch files among them: `mediaServing.test.ts` (lines 184–191), `mediaServing.s3.test.ts` (101–108) and `compiledDownload.test.ts` (108–115) each empty 8 tables: `compile_jobs`, `duplicate_groups`, `media_items`, `media_tags`, `merged_video_sources`, `trips`, `upload_sessions`, `video_segments`. `gallery.test.ts` (lines 88–94) empties 7 of them, all but `merged_video_sources`.
  * `mediaWriteOwnership.test.ts` counts as one statement: line 175, a `DELETE FROM ${t}` loop in its `beforeEach` over 10 tables (`processing_job_events`, `processing_jobs`, `compile_jobs`, `video_segments`, `merged_video_sources`, `media_tags`, `upload_sessions`, `media_items`, `duplicate_groups`, `trips`). This is the G-27 whole-table clean-up that was deferred. It is **not** that file's `afterEach` clean-up (`cleanupTripTestData`), which deletes only rows tied to the trip ids the test registered. `clipsJobConflict.test.ts` has no whole-table delete since round10.
* `users`: 14 test files empty the whole `users` table (each `DELETE FROM users` has no `WHERE`, or `users` is in a loop's table list). `uploadsAccess.test.ts` deletes users only by id. 27 test files contain `INSERT INTO users` (text match). `clipsJobConflict.test.ts` (line 96) and `mediaWriteOwnership.test.ts` (line 119) insert users and never delete them.
* Every `getDb()` after `closeDb()` runs the restart cleanup in `database.ts` lines 925–950, which marks **all** `running`/`queued` jobs as `failed` (`服务重启，任务中断`). Many tests call `closeDb()` after each test. An isolated sentinel run confirmed this: a running job belonging to another trip was flipped to `failed` (evidence `travel-album-acceptance/g21/20261102T023422Z/round9-g29-review/sentinel/`).

### Impact (inferred from code; not reproduced against a real local database)

Running `npm test` inside the repository checkout would read and write the developer's local app database. Whole-table deletes would remove local trips, media rows and jobs. Test users would accumulate. Running or queued local jobs would be marked failed. This concerns local development data only. There is no evidence of a production fault.

### Rule

Until tests get their own database, run server tests only in an isolated copy with its own `server/data`, `server/uploads` and `TEMP_DIR` (pattern: `travel-album-acceptance/g21/20261102T023422Z/round10-g29-beforeeach/tests/sync.sh`).

### Update 2026-11-05 (round17): test database isolated

* `server/vitest.config.ts` creates a fresh directory per test run, `os.tmpdir()/travel-album-vitest-<pid>`, and passes three settings to the single fork worker through `test.env`, unless they are already set:
  * `TRAVEL_ALBUM_TEST_DB_PATH` (`<dir>/data/travel-album.db`);
  * `TEMP_DIR` (`<dir>/tmp`);
  * `JWT_SECRET`.
* `server/src/database.ts` `resolveDbPath()`:
  * without `VITEST`, it returns the unchanged default `server/data/travel-album.db`;
  * under vitest, it opens only `TRAVEL_ALBUM_TEST_DB_PATH`;
  * before opening anything, it throws if that variable is missing or resolves (through realpath) to the application database.
* So a standard `npm test` no longer writes the application database. Whole-table deletes, test users and the restart clean-up all run against the per-run test database. The application `server/.tmp` and `server/data/.jwt-secret` are not touched either.
* Verified in an isolated copy against a mock application database holding sentinel rows (evidence `round17-read-routes-db-isolation/`).

Still open:
* Tests still write files under `server/uploads/<test trip id>` (fresh random ids) and delete only those directories. Several test files and four production modules hard-code that path. They do not overwrite or delete other trips' files, but a killed run can leave such directories behind.
* The 264 whole-table `DELETE` statements are unchanged; they now hit only the test database.

## 12c. A killed test run can leave the `g29_test_block` trigger behind

Registered 2026-11-05. **Contained since `fef351f` (12i), checked 2026-11-19:** every test file opens its own new database (`per-file/<uuid>/travel-album.db`), so a trigger left behind stays in that one file's database. Check: file A creates the trigger and never drops it; file B, later in the same run and again in a new run with the same `TRAVEL_ALBUM_TEST_DB_PATH`, sees 0 triggers; A's database still holds it (evidence `round41-continuous/k12c/`). The check skips the drop instead of sending SIGKILL (the hang flag was itself removed by the 12i environment reset); the effect on later files is the same. The rule below now only matters for the one file that was interrupted. The text below is the original registration.

### Verified facts

* Only the test "other database errors on job creation return 500 and the app keeps serving" in `server/src/routes/clipsJobConflict.test.ts` creates the trigger (line 210). It is dropped before creation (line 209), in `finally` (line 220), and in the file's `beforeEach` (line 140) and `afterEach` (line 150).
* The trigger makes every `INSERT INTO processing_jobs` fail with `g29 simulated failure`.
* This happened once, in an isolated database: a mutation-check run hit its time limit, the trigger survived, and it polluted the next full-suite run (evidence `round7-g29-fix/`, full-suite round 1).

### Trigger condition and impact

The trigger survives only if the test process is killed (time limit, SIGKILL, crash) between lines 210 and 220. Normal completion and thrown errors both reach `finally`. Once it survives, every later job insert in the same database file fails, until this test file runs again and its `beforeEach` drops the trigger. Test files that run before it in the same run are affected. Because of 12b, this would include the local app database if tests were run inside the repository. (Since round17 the test database is a separate per-run file, so a leftover trigger can no longer reach the application database; it can still affect later files in the same run.)

### Rule

After a killed or timed-out server test run, check for the trigger before trusting later results: `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'g29_test_block'`.

## 12d. A cleanup error in G-27/G-29 tests skips `closeDb()` and mock restore

Registered 2026-11-05. **Fixed 2026-11-19 (round41):** both `afterEach` blocks call `cleanupTripTestData` inside `try` and restore mocks / close the database in `finally`. Fault injection (first cleanup call throws), counted per file: before the fix `clipsJobConflict` ran `closeDb` and `vi.restoreAllMocks` 6 of 7 times and `mediaWriteOwnership` ran `closeDb` 30 of 31 times; after the fix 7/7 and 31/31. Only the injected test fails in both versions; no cascade was seen even before the fix. Evidence `round41-continuous/k12d/`. The text below is the original registration.

### Verified facts

* `cleanupTripTestData` (same function in `clipsJobConflict.test.ts` line 73 and `mediaWriteOwnership.test.ts` line 79) throws `cleanup: N test job(s) still active …` when a registered trip still has a `queued`/`running` job after about 3 s (150 × 20 ms).
* In `clipsJobConflict.test.ts` `afterEach` (lines 147–153), the throw skips `vi.restoreAllMocks()` and `closeDb()`. In `mediaWriteOwnership.test.ts` `afterEach` (lines 189–192), `vi.restoreAllMocks()` already ran, and only `closeDb()` is skipped.

### Impact (inferred)

The first error is explicit. Later tests may then fail in a cascade: the connection stays open, spies stay installed, and the registered rows are left behind, so a later whole-table `DELETE FROM trips` can fail on the foreign key. Read later failures in that run with this in mind.

## 12e. `markRunning()` after the 202 is outside `try` in `clips.ts`

Registered 2026-11-05. **Fixed in `06424f7` (2026-11-19):** the call is inside the `try` on the three `clips.ts` routes and guarded in the `processJobs.ts` background start; `routes/markRunningFailure.test.ts` forces the throw. `routes/process.ts:171` (SSE route) still calls it outside a `try`; there a throw reaches Express's error handler synchronously, not an unhandled rejection. The text below is the original registration.

Original status: not fixed. Code inference; not reproduced.

### Verified facts

* In `server/src/routes/clips.ts`, `/clips`, `/merge` and `/re-edit` send the 202 (lines 97, 190, 330) and then call `reporter.markRunning()` (lines 101, 194, 333) before their `try` block. HEAD has the same order (lines 84, 162, 280). G-29 did not change this.
* `JobProgressReporter.markRunning()` (`server/src/services/jobProgressReporter.ts` line 40) runs an `UPDATE` with no error handling.
* The other call sites, `routes/process.ts:171` and `routes/processJobs.ts:159`, were not checked.

### Impact (inferred)

If that `UPDATE` throws, the async handler's promise is rejected with no handler, after the response was already sent. On the Node version in use, an unhandled rejection ends the process by default. The job would stay `queued` until the restart cleanup marks it failed. No such failure has been observed.

## 12f. Type errors in G-24 / G-27 test files: resolved; test files still not type-checked by default

Registered 2026-11-05. **The three type errors in this batch are resolved.** **Update 2026-11-19 (round41): test files can now be type-checked** with `cd server && npx tsc -p tsconfig.tests.json` (vitest globals, es2022 for top-level await, no output). The first run found 286 errors: 274 in `my.test.ts` (it uses vitest globals without importing them; fixed by the globals types), 1 top-level `await` (fixed by es2022), and 10 type-only errors in 9 older test files (stale fakes and casts), fixed with type annotations only; no assertion or runtime change. Now exit 0; a probe with a type error in a test file is caught by this command and missed by `npx tsc --noEmit`. Server suite 1718/1718, build unchanged (no test files in `dist`). Not done: the command is not in CI and not an npm script (CI is configuration; say if it should be added). Evidence `round41-continuous/k12f/`. The section below describes the state before this update.

### Still open: the standard check does not cover tests

The standard `cd server && npx tsc --noEmit` does not check tests (`server/tsconfig.json` excludes `**/*.test.ts`), and vitest does not type-check. Type errors in server test files therefore stay invisible to the standard verification commands. Fixing the three errors does not change this.

### Resolved: the three errors found in this batch

* All three errors were found with a separate isolated check (evidence `round11-g29-precommit-review/typecheck/`):
  * `server/src/routes/mediaWriteOwnership.test.ts` line 187: `TS2322`, a `vi.spyOn(...)` result assigned to `let download: ReturnType<typeof vi.spyOn>` (declared at line 170);
  * `server/src/routes/mediaWriteOwnership.test.ts` line 200: `TS2345`, the header list `[{}, { Authorization: 'Bearer not-a-token' }]` (line 199) passed where `Record<string, string>` is expected;
  * `server/src/routes/compiledDownload.test.ts` line 135: `TS2345`, the same header-list pattern (line 134).
* Neither file is tracked or present in HEAD. The lines appear in the G-27 snapshot (`round5-g27-impl/snapshot/`) and the G-24 snapshot (`round3-g24/snapshot/`, byte-identical to the current file). They are part of the pending batch, not older code.
* `clipsJobConflict.test.ts` and the batch helpers have no type errors in the same check. The other G-21 test files in the batch (`mediaFileAccess.test.ts`, `mediaServing.test.ts`, `mediaServing.s3.test.ts`, `gallery.test.ts`) have none either.
* Fix (approved 2026-11-05, type annotations only; no request, assertion, clean-up or runtime change): `import { …, type MockInstance } from 'vitest'`; `let download: MockInstance<(relativePath: string) => Promise<string>>`; the header list annotated `as Array<Record<string, string>>` in both files.
* Verification (isolated copies): the supplementary check `tsc -p tsconfig.batchtests.json` exits 0 after the fix. `compiledDownload`, `mediaWriteOwnership` and `clipsJobConflict` pass 57/57. In each plan-B candidate commit, the same check exits 0 for the batch test files that commit contains (evidence `round11-g29-precommit-review/typecheck/fix-proposal/`, `round12-planb-candidates/verify/c2/`, `round12-planb-candidates/verify/c3/`).

## 12g. Thumbnails for public videos may be generated from the original upload

Registered 2026-11-05. **Pending decision.** Not changed.

### Verified facts (code reading)

* `GET /api/media/:id/thumbnail` (`server/src/routes/mediaServing.ts`, route at line 144): for a non-owner request on an ordinary video, the G-21 gate first requires an available compiled file (line 150). If no stored thumbnail exists (lines 159–168), the route generates one from `row.file_path`, the **original upload** (line 178, then `generateVideoThumbnail` at line 180), and saves it as `thumbnail_path` (line 182).
* HEAD generated thumbnails from `file_path` in the same way (HEAD `mediaServing.ts` lines 138–141). G-21 added the access gate and did not change the thumbnail source.
* Where thumbnails stored by other code paths come from (upload pipeline, `thumbnailGenerator.ts`, `proxyGenerator.ts` and others) was not checked.

### Not reproduced

A frame that was cut from the compiled video could appear in the public thumbnail. This has not been reproduced and no such case has been observed.

### Decision needed

Whether a thumbnail shown to non-owners must come only from the compiled file that may be made public. AC 18 (需求 9) gates the thumbnail on the compiled file being available, but does not say where the thumbnail comes from.

### 2026-11-18 update: ruled and fixed (the text above is kept as registered)

* **Ruling (user, 2026-11-17):** a thumbnail a non-owner can see for an ordinary video must keep to AC 18's limit on publishable footage; footage the edit removed must not come back through the thumbnail. Owner/admin keep AC 5.
* **Reproduced** on `f161bc4` with real ffmpeg: non-owners got the red first frame of the original, although the compiled file kept only blue.
* **Fixed in `8945c56`:**
  * With an available compiled file, the thumbnail is generated from that file. It is stored under a key derived from `compiled_path` (`helpers/compiledThumbnail.ts`) and reused only while `thumbnail_path` points at that key.
  * Non-owners never get an original-derived thumbnail, on `/api/media/:id/thumbnail` or on `/uploads`. Failures are 404 with no fallback.
  * Every `compiled_path` writer clears the pointer, so a re-edit to the same path is not served stale.
  * No stored file is rewritten.
* Evidence: `travel-album-acceptance/g21/20261102T023422Z/round31-12g-g24-500-narrow/RESULTS.md` §2.
* **Pitfall for future code:** any new statement that writes `compiled_path` must include `CLEAR_COMPILED_THUMBNAIL_SQL`. Any new thumbnail writer must not point a non-owner-visible video at an original-derived file.
* **Still open:** `/uploads` serves a public compiled video's original upload and preview proxy to non-owners who know the path. That is a separate decision (G-21/G-22 difference table), not part of 12g.

### 2026-11-18 update (round32): version stamps; `/uploads` ruled

* **Re-edit race fixed in `1c49cd8`:** the round31 key derived from `compiled_path` could not tell two versions at the same path apart. The key is now a version stamp in `thumbnail_path`: `{trip}/thumbnails/{id}_cver_{16 hex}.webp`.
  * Each `compiled_path` writer sets a fresh stamp in the same UPDATE (`NEW_COMPILED_VERSION_SQL`).
  * Rows without a stamp get one by compare-and-set.
  * The image goes only into the stamped key, and the pointer is never written after generation.
  * The route re-checks the stamp before serving.
* **Pitfall (replaces the round31 one):** any new statement that writes `compiled_path` must include `NEW_COMPILED_VERSION_SQL`. Never write `thumbnail_path` from a thumbnail job that read the compiled file, since that is how an older job restored a stale pointer.
* **`/uploads` (the open item above):** user ruling 2026-11-18, AC 18 applies to `/uploads` too. It was fixed in `ef73874`: for ordinary videos a non-owner gets only the compiled file and its current stamped thumbnail.
* Evidence: `travel-album-acceptance/g21/20261102T023422Z/round32-uploads-ac18-thumb-version/RESULTS.md`.

## 12h. The repository Dockerfile did not build (any Node version); fixed in `3f0dfed`

Registered 2026-11-18 (round33). **Fixed in `3f0dfed` (2026-11-19, round34)**; the description below is the original problem.

* Round34 results for the repository version (evidence `round34-docker-commit-real-s3/RESULTS.md` §2, §4):
  * built from a clean `git archive 3f0dfed` (no `deploy/*.pem`, no `.env` in the context); arm64 image `sha256:374f384b…`, amd64 image `sha256:a6af52b2…` (OCI index digest; config digest `8659b8c0…`);
  * both: Node 24.22.3, better-sqlite3 11.10.0 compiled from source, SQLite read/write, app start, ffmpeg thumbnail with the expected colour;
  * amd64 image on a real x86_64 host (c7i.large) in S3 mode against a temporary bucket: playback and seek, new thumbnail version after re-edit, downloads byte-identical, permissions as required;
  * CI run 44448510339 @ `3f0dfed` success.
* Still not shown: the image in production, and `deploy.yml`/`release.yml`/`deploy/setup.sh` still use Node 18.

* `RUN cd server && npm ci --omit=dev` leaves out `typescript`, which is a devDependency. The next step, `RUN cd server && npx tsc`, then downloads the unrelated npm package `tsc@2.0.4` and fails ("This is not the tsc command you are looking for").
* Reproduced with the unchanged Dockerfile on `node:18-alpine` and with only `FROM node:24-alpine` changed.
* A tested variant builds and runs on linux/arm64 and linux/amd64 with Node 24.22.3. Its changes: Node 24, `apk add python3 make g++`, full `npm ci`, then `npx tsc && npm prune --omit=dev`.
  * Diff: `travel-album-acceptance/g21/20261102T023422Z/round33-g24-headers-node24-docker/docker/dockerfile-tested.diff`.
  * better-sqlite3 11.10.0 was compiled from source in the image (build log: no prebuilt for Node 24 musl, then `gyp info ok`).
* (Round33 note, now applied in `3f0dfed`.) The image is still not a proven deployment path: it was never deployed.

## 12i. Test files polluted each other through the shared database and environment; fixed in `fef351f`

Registered 2026-11-19 (round40). **Fixed 2026-11-19 in `fef351f`.**

* Cause 1, database: all server test files run one after another in one fork and shared the per-run SQLite file. Files that clean only in `beforeEach` leave rows after their last test (`highlights.test.ts` → `highlight_results`, `services/ai/degradationStrategy.test.ts` → `ai_usage_records`), and a later file's whole-table `DELETE FROM trips/media_items/users` then failed on a foreign key (seen in `routes/auth.test.ts` and `routes/mediaWriteOwnership.test.ts`; victim-side clean-ups were added in `1f2bcb4` and `f776321`).
* Cause 2, environment: `storage/localProvider.test.ts` restored an unset `LOCAL_STORAGE_PATH` with `process.env.X = saved`, which stores the string "undefined"; later files then stored and served files under `./undefined` (404s in `compiledDownload`, `mediaServing*`, `media`, `thumbnailGenerator`, `process` tests). `concurrencyController.test.ts` and `costTracker.test.ts` had the same pattern.
* Fix: `server/test-support/perFileDatabase.ts` (vitest `setupFiles`) gives every test file a fresh database file and resets `process.env` to the run's baseline; the three restores delete unset variables.
* Evidence: `round41-continuous/k12i/`: full suite with `--sequence.shuffle.files`, seeds 11/22/33 on the previous HEAD fail (79, 52, 40 tests); seeds 11/22/33/44/55 after the fix 1699/1699 each; default order 1699/1699.

## 12j. Several processes sharing TEMP_DIR broke each other's thumbnail generation (H-6); fixed in `d6cdb97`

Registered and fixed 2026-11-19 (round41). The in-process de-duplication in `routes/mediaServing.ts` covers one Node process. Across processes (pm2 workers, a second container on the same volumes), `services/thumbnailGenerator.ts` used temp names derived from the output only (`<id>_thumb_frame.jpg`, `<id>_thumb.webp`), so one generation deleted or overwrote the other's files. Two built server processes on one database, uploads and TEMP_DIR, owner requests for videos without a thumbnail: 48/64 and 96/144 succeeded, the rest got 404 `THUMBNAIL_FAILED` ("Input file is missing", ENOENT); in one run a video ended with no stored thumbnail. Six concurrent calls in one process with the old names also crashed the vitest worker. Temp names now carry a random UUID per call; after the fix 64/64, 144/144 and 144/144, all stored thumbnails valid, no temp files left. Test: `services/thumbnailGenerator.concurrent.ffmpeg.test.ts` (real ffmpeg; restoring the old video names crashes the file, the old image name fails it 3/3). Evidence `round41-continuous/h6/`.

Still open: `LocalStorageProvider.save` writes the final file in place (no temp file + rename), so a reader in another process could see a partly written thumbnail. Not observed (one body size per media in every run). Changing it is a storage-layer change and was not made.

## 12k. Default background music is never seeded on a fresh database; each start leaves one orphan file

Registered 2026-11-19 (round41). Not fixed: needs a decision.

* `services/audioSeed.ts` inserts the three default tracks with `user_id = 'system'`. `audio_tracks.user_id` has `FOREIGN KEY (user_id) REFERENCES users(id)` (`database.ts`), and no code creates a `system` user, so the first insert fails with `SQLITE_CONSTRAINT_FOREIGNKEY` (logged from `index.ts` line 60, startup continues).
* The file is saved to storage before the insert, so every start writes one more `audio/system/<uuid>.mp3` that no row points to. Three starts of the built server on a fresh database: 1, 2, 3 files, 0 rows (evidence `round41-continuous/audio-seed/`). Round34's real-S3 run also found 2 `audio/system/` objects. In S3 mode this is one small object per start.
* Effect: the music picker shows no system tracks on a fresh install; user-uploaded tracks are unaffected.
* Options (each changes data or schema, so not done without approval): (1) create a disabled `system` user row at start-up (it would appear in the admin user list unless filtered); (2) drop or relax the foreign key (schema change); (3) save the file only after a successful insert, which stops the orphans but still seeds nothing. Existing orphan files would need a separate, approved clean-up.

## 12l. Highlight-tier batches can be smaller than the required 10 photos

Registered 2026-11-19 (round41, found while writing the optional test highlight-tier 2.7). Not changed: the code and the spec disagree, and the code is the implementation truth until you decide.

* highlight-tier Requirement 4.1/4.2 and Property 4: every tier VLM batch has 10–15 photos (one batch when a category has fewer than 10).
* `createTierBatches` (`server/src/services/highlightTierSelector.ts`) uses `ceil(n / 12)` batches of `ceil(n / k)` photos. For 128 of the counts 16–215 one batch has fewer than 10: 16 → 8 + 8, 25 → 9 + 9 + 7, 37 → 10 + 10 + 10 + 7. The upper bound 15 always holds and every candidate is sent once, in order.
* 16–19 candidates cannot be split into batches of 10–15 at all, so the requirement needs an exception there whatever the code does.
* Possible fix (not made; it changes how many photos each VLM call sees in the AI curation stage): `ceil(n / 15)` batches with sizes as equal as possible. Checked offline for n = 16–2000: only 16–19 fall outside 10–15.
* Effect today: some tier VLM calls see 7–9 photos instead of at least 10. No error; tier quality impact not evaluated.
* Test: `services/highlightTierSelector.batches.test.ts` asserts what holds and pins the current counter-examples.

## 12m. Very slow multipart uploads to S3 can fail on expired part URLs

Registered 2026-12-04 from a production upload (700 MB video, S3 mode, about 40 KB/s: 40 % after 2 hours). Code reading; the failure itself not yet observed. Not changed: upload flow (high risk, needs approval).

* `VideoUploader.tsx` presigns parts in batches of 10 (`/parts/presign`), then uploads them with 4 workers. `S3StorageProvider.getPresignedPartUrl` signs for 3600 s.
* Part size is 32 MB for files of 500 MB–1 GB (`calculatePartSize`). At ~10 KB/s per worker one part takes about 55 minutes, so parts 9 and 10 of a batch start about 110 minutes after their URLs were signed. S3 rejects requests that start after expiry (403); `uploadPartWithRetry` retries with the same URL, so the upload fails.
* Completed parts are kept: the resume data in `localStorage` lets the page continue the upload with fresh URLs for the remaining parts.
* Possible fixes (need approval): presign each batch of only `CONCURRENCY` parts, or presign right before each part; re-presign on 403 instead of retrying the same URL; optionally a longer expiry. User-side: compress videos to 1080p before upload; S3 Transfer Acceleration or a closer region for cross-border uploads.

## 12n. S3 mode: temporary copies in server/.tmp

Registered 2026-12-04 from production (a 287 MB copy left by one merge download). **Partly fixed in `21a1e67`:** the per-request copy is removed when the response ends (finished, cancelled, failed) for the merge download, `download-compiled` and `compile/download`, and for the source copy used to generate a video thumbnail; `S3StorageProvider.downloadToTemp` removes its partial file when the download fails. Checked in real S3 (round41 `g28-publish/s3/`): two simultaneous downloads, a cancelled one and the thumbnail generation left no copy.

Still open (not changed; processing pipeline): copies of the uploaded original made by `POST /api/media/:id/process`, the proxy/auto-edit pipeline and every merge / re-edit job are not removed. In the isolated run, one 34 MB upload plus four merges left seven 34 MB copies. On a server, clean old copies while no job runs: `find server/.tmp -type f -name 's3-*' -mmin +1440 -delete`.

Also seen: `S3StorageProvider` passes only `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` and ignores `AWS_SESSION_TOKEN`, so temporary credentials work only through the default chain (instance role, shared credentials file). Not changed (configuration behaviour).

## 12o. Local storage mode deleted stored originals after processing; fixed in `35fbfca`

Found 2026-12-07 on the user's Ubuntu 24.04 test install (local storage): every photo and video original of the processed albums was gone from `uploads/<trip>/originals/`; only thumbnails, previews and compiled files were left. The local trial on 3135 had lost all 47 originals too. S3 mode (production) was not affected.

* Cause: `LocalStorageProvider.downloadToTemp` returns the stored file itself (absolute path). Callers that deleted every `downloadToTemp` result as a temp copy, or guarded with `localPath !== relativePath` (never true for local storage), deleted originals: `TempPathCache.cleanup` (end of every trip processing run, AI screening), `proxyGenerator` (after the video upload background step), `qualitySelector`, `similarityGrouper`, `hybridDedupEngine` (4 sites), `aiEnhancementService` (2 sites), and `routes/audio.ts` apply-audio (deleted the audio track and the compiled video). Present since `a4ab0eb` (2026-04-16).
* Fix: all sites use `removeTempDownloadCopySync` / `isTempDownloadCopy` (`helpers/tempDownloadCopy.ts`): nothing the local provider returns is ever deleted; for other providers only files inside the app temp dir (S3) or the OS temp dir (OSS/COS).
* Tests: `storage/localOriginalsKept.ffmpeg.test.ts` drives every site with the real local provider (old code: 7/8 fail; 13/13 mutations caught). The batch-1 test `tempPathCache.test.ts` had faked the local provider with a relative-path return, which hid the bug; it now uses the real provider. End-to-end with built images, local storage: before the fix 4/4 photo originals and the video original were deleted (merge then failed, apply-audio 400); after it all stored files remain. Evidence `round41-continuous/k12o/`.
* Data already lost cannot be restored by code: albums processed in local mode before `35fbfca` must be deleted and uploaded again from the source files.

## 12p. Local blur check trashed sharp photos; AI review and later stages emptied whole scenes; fixed in round 42
Found 2026-12-08 on the Ubuntu test album `test3` (26 DJI photos): 3 kept, 23 trashed — 17 by the local blur check (most were sharp), and the volleyball scene lost both photos.
* Blur cause: `computeSharpness` ran CLAHE and convolve in one sharp pipeline, which always throws in sharp 0.33.5 / libvips 8.15.3 (`hist_local: image must be VIPS_FORMAT_UCHAR`), so it silently fell back to a plain Laplacian; the 8-bit convolve clipped negative responses; the score was taken at full resolution and as min(full frame, centre crop), which penalised subjects next to empty water. Also: a sharp `convolve` on a 1-channel raw buffer returns 3 channels — index the result with that in mind (or compute in JS as now).
* Blur fix: `computeBlurScore` (long edge 1024, exact signed Laplacian in JS, sharpest 3×3 tile, no CLAHE); thresholds 230 / 1000 on the new scale (`BLUR_THRESHOLD` / `CLEAR_THRESHOLD` keep their names, old values 15 / 50 must not be reused). Quality scoring reads the same score (`SHARPNESS_NORMALIZER` 45 000 keeps its old weight); video frames keep the old `computeSharpness` (CLAHE attempt removed, numbers unchanged). Limitation: motion blur on very detailed land scenes can still score as suspect or clear (generated samples T03 / T06); the AI review judges every photo that is not obviously blurred.
* AI review: the prompt had "Default bias: TRASH" and "if you trash 0 photos you are too lenient"; now every subject is judged as an ordinary travel photo, an all-trash batch keeps its best photo, and timed-out batches are counted as 「超时未审」. The 60 s default timeout was too short for DashScope `qwen3.7-plus` with 5 photos; the Ubuntu install uses `SMART_CURATION_VLM_TIMEOUT_MS=120000`.
* Scene loss: after sceneDedup kept one photo per scene, the highlight evaluation (similar groups, survivor dedup, AI overexposure flags) removed those representatives as "duplicates" of other scenes (volleyball #06 with the boat beach #08; coral #14 and sand #17 with nudibranch #20; forest path #03 as overexposed). Fixed by the scene guard (`smartCuration/sceneGuard.ts`). Cost: a near-duplicate pair split across sceneDedup batches can stay.
* 重新处理 only looked at active photos, so earlier automatic trash decisions were never revisited; now automatic trash is re-evaluated and manual trash is kept.
* 2026-12-10 amendment: `blurThreshold` 450 (user ruling on test3 #17, #20, #21); the review prompt names local `suspect` photos for a close sharpness check and treats underwater frames of only rock / reef / sand as `low_video_value`. The VLM still varies between runs (#19 trashed in 1 of 2 runs, #20 kept in 5 of 5).
* Evidence: `round42-blur-review/` (per-photo table, isolated Ubuntu runs, mutations).
## 12q. Scene dedup timeouts removed whole subjects; SDK retries were hidden; round 44 (local `8377aef`, not deployed)
Found 2026-12-11 on the isolated test4 copy: a 15-photo scene batch timed out; its photos were not scene representatives, so the highlight evaluation trashed 10 of them, including the whole lionfish group (0087–0089: members as duplicates of 0088, then 0088 as overexposed) and the only red sea slug (0078).
* The OpenAI-compatible SDK retries a timed-out request twice by default (`maxRetries` 2), silently: one failing call cost up to 3 × 120 s. `callVLM` now takes a per-request `maxRetries`; scene dedup passes 0 and runs its own policy (split once on timeout, no retry for rate limit / auth / parse).
* Unjudged photos and photos alone in a batch are protected like scene representatives; a similar group's last photo survives the later steps.
* Smaller batches (8) did not remove the timeouts: qwen3.7-plus spends 3.5–7k output tokens of reasoning per call, so 8-photo calls took 60–110 s and 4 of 24 requests still hit 120 s (the split retry recovered all of them).
* Evidence: `round44-scene/`.

## 12r. Every photo is classified "other" on installs without the Python CLIP model and without AWS credentials (open, found 2026-12-13)
* The classify stage tries Python CLIP (`analyze.py`, needs `server/python/.venv` and `python/models/clip-vit-base-patch32-onnx`), then AWS Rekognition (needs AWS credentials), then falls back to `category='other'` with `processing_error` "[rekognition-classify] Could not load credentials from any providers". There is no local classifier.
* On the Ubuntu test machine neither exists (deploy guide section 7 is optional and says the traditional algorithms cover everything — not true for classification), so 154/154 photos of test3/4/5 are "other" from a technical fallback, not a judgment. The log line `classify: N/N classified` and `classifiedCount` count the fallback as success.
* Consequence: tier selection only uses animal / landscape / people (`highlightTierSelector`), so no 精华 tier and no per-category slideshow is produced ("No tier candidates").
* Not a regression: the classifier code is unchanged since `7bf0cef`. Evidence `round45-classify/`.
* Round 46 (local `5612c65`, not deployed): the AI review reply now carries the category; `unclassified` replaces the fake `other`; manual categories are marked (`category_source:manual` tag; older edits recognised by a category / `category:` tag mismatch). Isolated test3/4/5: 140 of 140 reviewed photos classified by Qwen, 14 locally trashed ones unclassified; tier selection and animal slideshows produced for test4 and test5. Evidence `round46-classify/`.

## 12s. Client tests fail under Node 25 with "localStorage.getItem is not a function" (environment, found 2026-12-27)
* Node 25 ships its own `localStorage` global, which hides jsdom's, so every client test that touches `localStorage` fails (9 in `LoginPage.test.tsx` and `SettingsPage.visibility.test.tsx`). The same tests pass on the baseline commit with the flag below and in CI (Node 24).
* Run the client tests locally with `NODE_OPTIONS=--no-experimental-webstorage npm test` (or `npx vitest run`). Not a code problem; do not change the tests for it.

## 12t. New automatic trash paths must respect user restore protection (trash-zone 需求 1, round 56)
* A photo the user restored has a `media_user_keeps` row. Every automatic `SET status = 'trashed'` must carry `${NOT_USER_KEPT_SQL}` (`services/userKeeps.ts`), and the step should turn its own trash decision about a protected photo into keep (`loadUserKeptIds`, `overrideUserKeptTrash`).
* `userKeeps.test.ts` ("guard inventory") scans `server/src` and fails when a new automatic trash statement lacks the guard; user actions (`routes/trash.ts` manual delete, `routes/uploads.ts` cancelled upload) are the only allowed exceptions.

## 12u. New dedup trash paths must record their relation (trash-zone 需求 2, round 57)
* A step that trashes a photo because another one is kept must call `recordTrashLink` (`services/trashLinks.ts`) in the same transaction, with the kept photo the step itself determined, or `keeperId: null` when it has none. Never derive the kept photo from file names, times, order or similarity.
* Quality reasons (blur, overexposure, AI review / refinement) get no relation. The relation is a record only; no dedup step may read `media_trash_links`.

## 13. What Agents Should Update Here

Agents should update this file when they discover:

* a recurring bug pattern
* an outdated assumption
* a dangerous project-specific rule
* a verification command change
* a media pipeline pitfall
* an AI/VLM behavior pitfall
* a deployment caveat
* a decision that prevents future confusion

Do not add temporary one-off errors unless they are likely to recur.
