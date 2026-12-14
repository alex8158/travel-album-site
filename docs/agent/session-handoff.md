# Session Handoff

Last updated: 2026-11-19 (round40, continuous run). Update this file as work lands.

## Code baseline

- Branch `v2-smart-media`. Local commits are ahead of `origin/v2-smart-media`. Nothing is merged or deployed.
- Remote backup branch: `origin/backup/v2-smart-media-20261109`. It is only ever fast-forwarded. No workflow triggers on `backup/**`: deploy runs on `main`/`dev`, acceptance on `acceptance/**`, release on `v*` tags.
- CI acceptance branches (tests only, never moved after the run):
  - `origin/acceptance/g29-20261110` = `687903c` (run 42746181669, all success; history);
  - `origin/acceptance/final-3aa8581-20261112` = `3aa8581a98d505d521acf65fbef1b1129344d9db` (run 43151750642, all success; contains the G-26 fix `fc37c4e`);
  - `origin/acceptance/dedup-58a08cd-20261115` = `58a08cd692523f7742cf9daa98427f388e9b0895` (run 43725014890, all success; round27);
  - `origin/acceptance/node24-4693af0-20261117` = `3f0dfede9c4e69d5813e043e0d588b50390ac670` (Node 24 acceptance runs: 44078879196 @ `caf8c1a`, 44126066201 @ `b4fdaf9` (round30), 44223270585 @ `7666ba8` (round31), 44240975427 @ `1c49cd8` (round32), 44344418995 @ `4393ff4` (round33), 44448510339 @ `3f0dfed` (round34), all success; fast-forward only; tip `3f0dfede9c4e69d5813e043e0d588b50390ac670`).
- Offline backup: `/Users/huang/Documents/kiro/travel-backups/v2-smart-media-6c823dd.bundle`, a git bundle of `origin/v2-smart-media..6c823dd`.
- Last verified code: the commits below, verified in isolated copies (evidence round16/round17). The docs commit on top is the current HEAD (`git log -1`).

| Commit | Content | Status |
| --- | --- | --- |
| `83cb457` | G-21 media file access control | implemented, not accepted |
| `57eff8b` | G-24 owner/admin-only download routes | implemented, not accepted |
| `8c1dfc0` | G-27 write routes + G-29 (409 instead of crash) | implemented, not accepted |
| `bfecd3b` | `gallery.test.ts` binds test servers to 127.0.0.1 (12a) | verified |
| `4ddab02` | other 21 test files use `server/test-support/localServer.ts` | verified: 1593/1593 |
| `6c823dd` | G-21 browser acceptance on `4ddab02` recorded; first handoff | docs |
| `d34eb3c` | G-27: `GET /segments`, `GET /compile/status` owner/admin only | verified: 116/116 affected, 1604/1604 full |
| `087a4c2` | test DB isolated from the application DB (12b) | verified with a mock app DB and sentinels |
| `687903c` | docs: G-27 read routes, G-29 condition check, handoff | **the code SHA that passed CI run 42746181669** |
| `4ac669a` | G-29 marked accepted; handoff (round18) | docs only, after CI; not itself CI-tested |
| `24e81a9` | G-27 browser regression on `4ac669a` recorded (round19) | docs only |
| `fc37c4e` | G-26 fix: CompilationPreview preview player uses `authorized` (one line, client only) | verified: client tsc, 289/289, build; browser 25/25 (round20, run on this SHA) |
| `a92f60e` | round20 results; handoff | docs only |
| `3aa8581` | G-26 registration updated (round21) | docs only; **the code SHA that passed CI run 43151750642** (same code as `fc37c4e`) |
| `e1fea54` | round21 CI recorded; handoff (round22) | docs only, after CI; not itself CI-tested |
| `9cfe8ac` | isolated S3 results recorded (round23) | docs only; S3 runs used code `3aa8581` |
| `49e7c1e` | round24 fact corrections, round25 near-end status | docs only |
| `58a08cd` | in-flight de-dup of on-demand video thumbnail generation (`server/src/routes/mediaServing.ts` + `mediaServing.thumbnailDedup.test.ts`) | verified locally: tsc, mediaServing tests 40/40, server 1608/1608 (isolated clone, 3aa8581 + this change); **CI run 43725014890 success** (client 289/289, 3× server 1608/1608); near-end c7i.large 25/25 (round27) |
| `ee67690` | round26 handoff | docs only |
| `656c76e` | round27 handoff | docs only |
| `e8f4e55` | round28: G-27 S3 part recorded as passed; production read-only check; handoff | docs only |
| `4693af0` | round29: G-21/G-24 CI items closed; click finding; Node 24 local result; handoff | docs only |
| `caf8c1a` | acceptance.yml server and client jobs on Node 24 (verification only; deploy.yml and release.yml still 18) | CI run 44078879196 success (Ubuntu 26.04.1 x64, node v24.22.2, 3× 1608/1608, client 289/289) |
| `adffa3b` | VideoPlayer reserves a 16:9 box (max 60vh, contain) before the file arrives: fixes the regenerate-button layout shift | probe before 0/8 with 300-400 ms video delay, after 24/24 (landscape and portrait); round20 driver 25/25 |
| `b4fdaf9` | AC 21 headers on the 500 branches of /thumbnail, /original, /raw (2 tests, real router + globalErrorHandler, mutation-checked) | **CI run 44126066201 success on Node 24** (3× 1610/1610, client 289/289) |
| `f161bc4` | round30 status and handoff | docs only |
| `8945c56` | 12g: non-owner video thumbnails only from the current compiled file (`/api/media` thumbnail and `/uploads`); every compiled_path writer clears the pointer; real-ffmpeg colour test | reproduced on `f161bc4` (4/5 fail: red), after fix 5/5; mutation (no pointer clear) -> stale |
| `a30f1b6` | AC 24 error-branch headers: download-compiled 500 ×2, compile/download 404 (it has no 500 branch) | mutation-checked |
| `7666ba8` | owner video modal scrolls to its top when taller than the screen (narrow-screen finding) | **CI run 44223270585 success on Node 24** (3× 1618/1618, client 289/289) |
| `6ccbc37` | round31 status, known-issues 12g, handoff | docs only |
| `ef73874` | `/uploads` follows AC 18 for ordinary videos (ruling 2026-11-18): non-owners get only the compiled file and its stamped thumbnail; original and preview proxy 404 | browser before: anon/non-owner original+proxy 200/200/206; after 404; compiled 200/200/206; owner/admin unchanged |
| `1c49cd8` | compiled thumbnails version-stamped in `thumbnail_path` (`_cver_`), set by every compiled_path writer; route re-checks before serving | race test with sync points: before both visitors blue, after green; **CI run 44240975427 success** (3× 1622/1622, client 289/289) |
| `3c15d46` | round32 status (G-21 ruling, G-22 cross-ref, G-24 to-fix), known-issues, handoff | docs only |
| `4393ff4` | G-24: download-compiled 500 JSON without video download headers; mid-stream failure ends the connection | reproduced on `3c15d46`; mutation-checked; **CI run 44344418995 success** (3× 1624/1624, client 289/289) |
| `6ad58e8` | round33 status, known-issues 12h (Dockerfile), handoff | docs only |
| `3f0dfed` | Dockerfile: Node 24, build tools for better-sqlite3, full `npm ci` then `npm prune --omit=dev` (known-issues 12h) | images arm64 `374f384b…` / amd64 `a6af52b2…` built from a clean export and run; amd64 in S3 mode on c7i.large passed (round34); **CI run 44448510339 success** (3× 1624/1624, client) |
| round34 docs commit | known-issues 12h fixed, real-S3 results, rollback wording, this handoff | docs only |

## Working-tree changes that must stay uncommitted

These 10 items predate this work, or were explicitly kept out of commits. Do not stage them. Do not use `git add .`. Stage paths one by one; for mixed files, write the intended blob with `git update-index --cacheinfo`.

- `.kiro/specs/multi-user-system/requirements.md`: the registrations G-23, G-25 and G-28 only (20 lines; G-26 was committed in round21 with user approval).
- `client/src/pages/AdminUserTripsPage.tsx`, `client/src/pages/UserSpacePage.tsx`: wording "不公开" → "仅通过链接访问" only.
- `client/src/pages/SettingsPage.tsx`, `client/src/pages/UploadPage.tsx`: the user's earlier wording changes.
- Untracked: `.kiro/specs/_check_api_contract.py`, `.kiro/steering/risk-levels.md`, `client/src/pages/SettingsPage.test.tsx`, `client/src/pages/UploadPage.test.tsx`, `docs/ec2-new-resource-alert.md`.

Six protected files must keep their working-tree content: `AdminUserTripsPage.tsx`, `SettingsPage.tsx`, `UploadPage.tsx`, `UserSpacePage.tsx`, `SettingsPage.test.tsx`, `UploadPage.test.tsx`. SHA-1 reference: `travel-album-acceptance/g21/20261102T023422Z/round13-planb-commit/snapshot/protected-sha1-after.txt`.

Avoid: `git add .`, force push, rewriting reviewed commits, pushing to `main`/`v2-smart-media`/`acceptance/**` without explicit approval, deploys, printing `.env`/secrets.

## Commands that work

- Server: `cd server && npx tsc --noEmit`, `npm run build`, `npm test`.
  - Since `087a4c2`, `npm test` uses a fresh per-run database under `os.tmpdir()/travel-album-vitest-<pid>`, with its own `TEMP_DIR` and `JWT_SECRET`. It refuses to open `server/data/travel-album.db`.
  - Tests still create and delete `server/uploads/<test trip id>` directories (known-issues 12b). Prefer an isolated copy for long runs.
- Client: `cd client && npx tsc -b`, `npm run build`, `npm test`.
- No lint script and no smoke script exist.
- Kept-paragraph check (G-23/G-25/G-28 bytes): `node <evidence>/round22-docs-s3-prod-plan/reserved-proof/r22-para-bytes.js <evidence>/round22-docs-s3-prod-plan/reserved-proof/requirements.worktree-before-round21.md .kiro/specs/multi-user-system/requirements.md G-23 G-25 G-28` (expect 3 × IDENTICAL; the earlier `/tmp/g26-r20/out` copies no longer exist). Reserved-lines hash: `git diff <requirements.md> | grep '^+[^+]' | shasum` = `28cf47d6…`, 20 added lines.
- Isolated copy: `git clone --no-hardlinks <repo> /tmp/<dir> && git -C /tmp/<dir> remote remove origin`, check out the commit, then symlink `server/node_modules` and `client/node_modules`. Alternatively, `<evidence>/round16-batch-local/tools/sync-isolated.sh /tmp/<dir>` copies the working tree, including the 10 kept changes.
- Tools (persistent copies in `<evidence>/round16-batch-local/tools/`):
  - `run.py <limit_s> <log> -- <cmd>`: run with a time limit and listener snapshots;
  - `diag-setup.ts` + `vitest.g21diag.config.ts`: request-arrival probe;
  - `classify-failures.py`: failure classification.
- Supplementary test type check: an isolated `tsconfig.*.json` that extends `server/tsconfig.json` with an explicit `include` list. The baseline is 286 pre-existing errors; compare new against baseline, and never widen excludes.
- G-27 browser regression: `<evidence>/round20-g26-fix-browser/scripts/` (latest; O7 only observes the CompilationPreview player) or `<evidence>/round19-g27-browser/scripts/` (`seed-r19.js`, `g27-r19.js`, `cdp.js`); environment and commands in `round19-g27-browser/RUN.txt`. Expects `/tmp/g21-r19/env` (clean clone, built, own data/uploads/.tmp), media in `/tmp/g21-r19/media` (keyframes every 1 s; merges use `-c copy`) and a server on 127.0.0.1:3131. Seeded `overall_score` must use the 0-100 scale (selector drops < 30).
- G-21 browser matrix: `<evidence>/round16-batch-local/g21-browser/` (`seed-env.js`, `g21.js`, `cdp.js`). The scripts expect `/tmp/g21-r2/env` (committed code, built, `server/public` = client dist), media in `/tmp/g21-r2/media` and a server on 127.0.0.1:3131.

## Acceptance status (2026-11-12)

| Item | Done, with evidence | Still missing |
| --- | --- | --- |
| G-21 | server tests; local-storage browser matrix on `4ddab02` (51/51 no-cache; 50/51 normal-cache plus R2 accepted limitation); isolated S3 on `3aa8581` passed (round23: direct matrix, cross-origin fetch after 302, playback, revocation) | production check; 12g thumbnail source ruled and fixed in round31 (`8945c56`), re-edit race fixed in round32 (`1c49cd8`); `/uploads` AC 18 ruled and fixed in round32 (`ef73874`). (CI item closed in round29 on run 43725014890 @ `58a08cd`, per-clause mapping in `round29-node24-ci-click/RESULTS.md` §1) |
| G-24 | server tests (17/17), local-storage browser (round3); isolated S3 on `3aa8581` passed (round23); CI item closed in round29 (`compiledDownload` 17/17 in run 43725014890 @ `58a08cd`) | production |
| G-27 | POST routes: server tests 31/31; GET routes: server tests 11/11 (round17; both in CI run 42746181669 @ `687903c`); local browser acceptance of owner editing flows: round19 on `4ac669a` 23/25 with O7-T1/T2 blocked by G-26; round20 on `fc37c4e` (G-26 fixed) 25/25; post-fix CI: run 43151750642 @ `3aa8581` (3× server 1604/1604, client 289/289, typecheck and build; round21); S3: round23 isolated run **not passed** (22/25, then 15/21 + blocked; timeouts waiting for server-side S3 transfers); round25 t3 near-end 19/25 (CPU-credit throttled, inconclusive); round27 near-end on c7i.large: 25/25 on both `3aa8581` and `58a08cd` (isolated bucket, us-east-1); **S3 part passed** (round28 item-by-item check against the original requirements, `round28-s3-ruling-prod-readonly/S3-RULING.md`) | production (G-27 overall still implemented, not accepted) |
| G-29 | **accepted 2026-11-10**: reproduction (round6), process probe (round7), 18 concurrent bursts (round9), regression + cleanup (round10), full 1604/1604 (round17), CI run 42746181669 @ `687903c` (3× server 1604/1604, client 289/289; round18) | nothing for its scope; items listed as out of scope in the G-29 entry stay open |

R2 decision source: `.kiro/specs/multi-user-system/requirements.md`, G-21 entry, paragraph "**2026-11-02 R2 裁定**", and `<evidence>/README.md` § "结论与裁定（2026-11-02）". The ruling was made by the user in the session of 2026-11-02 and recorded in both places. It covers the same-document reuse only; new requests after revocation must still be refused.

## Evidence

Root: `/Users/huang/Documents/kiro/travel-album-acceptance/g21/20261102T023422Z/`. It contains `README.md` (per-round index) and `MANIFEST.sha256` (re-generate after adding files; never rewrite historical files).

- round9: G-29 concurrency.
- round10–13: plan-B commits.
- round14–15: port collision and the gallery fix.
- round16: localServer batch, G-21 browser, tools.
- round17: read routes and test DB isolation, push and backup records.
- round18: G-29 CI run (run.json, job logs, artifacts with vitest-results.json).
- round19: G-27 browser regression on current code (attempt1/2 = driver and test-data problems, kept; attempt3 = final, 23/25, O7 blocked by G-26).
- round20: G-26 fix `fc37c4e` and the same 25 items re-run: 25/25.
- round21: G-26 registration commit `3aa8581` and its CI run 43151750642 (run.json, job logs, artifacts).
- round22: byte-level proof that the kept G-23/G-25/G-28 paragraphs are unchanged; S3 and production acceptance plan (production wording corrected in round23 `PLAN-CORRECTION.md`).
- round23: isolated S3 acceptance (dedicated bucket + bucket-only role session, both deleted afterwards; `RESULTS.md`, `resources/`, `cleanup/`).
- round24: S3 timeout diagnosis (`FINDINGS.md`, `ROUND23-CORRECTION.md`, `analysis/`, `bench/`): direct Node/SDK path from this machine ~13-21 KB/s per stream vs 2-8 MB/s through the macOS system proxy that the AWS CLI uses; thumbnail-generation download amplification in round23 (attributed by temp-file time and size).
- round26: de-dup review and commit `58a08cd` (`REVIEW-DEDUP.md`, `verify/`), option 3 design v2 (`DESIGN-OPTION3.v2.md`), next near-end rerun plan (`NEAR-END-RERUN-PLAN.md`).
- round27: CI run 43725014890 @ `58a08cd` (`ci/`); near-end re-test on c7i.large us-east-1 (`RESULTS.md`, `results/`, `aws/`): base `3aa8581` 25/25, cand `58a08cd` 25/25 with driver v2; two earlier base attempts were harness faults (residue grep matched itself; coordinate click did not open the SegmentAdjuster), kept; cost ~US$0.045; all resources deleted, real bucket unchanged.
- round34: `round34-docker-commit-real-s3/RESULTS.md`: Dockerfile commit `3f0dfed` and both images (§1-2), CI 44448510339 (§3, `ci/` with artifacts), one approved real-S3 run on c7i.large with the amd64 image (§4: playback/seek, new thumbnail version after re-edit by image colour, old signed URL while valid, downloads byte-identical, permissions; 12 min 35 s, ~US$0.016; all resources deleted, real bucket listing identical), `ROLLBACK-CORRECTION.md`.
- round33: `round33-g24-headers-node24-docker/RESULTS.md`: G-24 header fix (§2), Node 24 Docker image built and run on linux/arm64 and linux/amd64 with better-sqlite3 compiled from source (§3, `docker/dockerfile-tested.diff`), real S3 not run (§4, `S3-TEST-PLAN.md` for one approval), `ROLLBACK-INPUTS.md` (full f071202→4393ff4 diff facts); CI `ci-4393ff4/` (logs only, artifacts blocked by GitHub egress limit).
- round32: `round32-uploads-ac18-thumb-version/RESULTS.md`: `/uploads` AC 18 before/after in a real browser (`browser/`), race reproduction and fix with mutation logs (`logs/`), CI `ci-1c49cd8/`; evidence split local / simulated S3 / real S3 (none).
- round31: `round31-12g-g24-500-narrow/RESULTS.md`: 12g write-path inventory, reproduction and fix evidence (§2), G-24 error-branch tests (§3), narrow-screen probe incl. the modal-scroll fix (§4, `probe/`), CI `ci-7666ba8/`.
- round30: `round30-node24-ci-layout-500/RESULTS.md`: Node 24 CI runs (`ci1-caf8c1a/`, `ci2-b4fdaf9/`), layout fix before/after probe (`probe/SUMMARY.txt`), AC 21 500 tests and mutation log, 12g facts and recommendation (§4).
- round29: `round29-node24-ci-click/RESULTS.md`: G-21/G-24 CI clause mapping (closed); SegmentAdjuster pointer-click probe (`probe/`, cause: layout shift when the owner video arrives); Node 24.22.3 isolated run (`node24/`, `logs/`, `browser-r20-node24/`); migration proposal `node24-migration-proposal.patch` (not applied).
- round28: `S3-RULING.md` (original AC → 25 items → candidate logs/screenshots; S3 part passed), `PROD-READONLY.md` (production domain, host, SHA, Node and storage all unconfirmed), `NODE-RUNTIME-PLAN.md` (Node 24 check; better-sqlite3 11.10.0 has no Node 24 prebuild). Note: round27 `remote/drivers/*-vs-round23.diff` are round25 leftovers; correct diffs are in round28 `s3-ruling/`.
- round25: near-end re-test on a t3.medium in us-east-1 (all resources deleted; `RESULTS.md`): 26 MB direct download ~1 s; G-27 25 items 19 pass on both baseline `3aa8581` and the thumbnail de-dup candidate (uncommitted), O6-T2 compile timed out and 5 items did not run; the instance was CPU-credit throttled to 20 %, so the run does not isolate the app. Option 3 design in `DESIGN-OPTION3.md`.

## Next steps for a new session

1. G-27: the post-fix CI condition is met by run 43151750642 @ `3aa8581` (and run 43725014890 @ `58a08cd`); the S3 part passed in round28; production remains. G-21/G-24: S3 passed in round23, CI items closed in round29; production still blocks acceptance (12g fixed in round31).
2. G-26 was confirmed in the browser (round19 O7: no token, 401) and fixed in `fc37c4e` (approved 2026-11-12; round20 O7 25/25). Its registration was updated and committed in round21 (status: fixed, local browser re-check passed; full acceptance still follows the original conditions).
3. S3: round23 done (`<evidence>/round23-s3/RESULTS.md`): G-21 and G-24 S3 passed; G-27 owner flows did not pass in S3 mode. What is known now:
   - local evidence supports the de-dup behaviour (`58a08cd`: 5 concurrent requests -> 1 original download instead of 5; failures retried; per process only);
   - round25 near-end (us-east-1) had fast downloads (~1 s for 26 MB) but ran on a CPU-credit-throttled t3 (20 %) with a leftover ffmpeg from the base run at the start of the cand run, so it cannot show whether G-27 passes with sufficient CPU; 19/25 on both versions, O6-T2 failed, O7-T2, O8-T2, O9, O10, O11 never ran;
   - round27 near-end (c7i.large, Node 20.18.1, same driver/media/300 s waits for both): 25/25 on base and cand; the driver flow has no concurrent same-original thumbnail requests, so it does not evaluate de-dup (20 S3 downloads on both);
   - round28: G-27 S3 part recorded as passed after the item-by-item check (no gap; limitation noted: SegmentAdjuster clicks use `element.click()`, which skips hit-testing; the coordinate-click miss on the instance was not root-caused);
   - round29: cause of that miss located locally: the regenerate button sits under the owner `<video>`, which has no reserved height until its file arrives; when it arrives (~0.3-0.4 s later in the probe, as on the instance in S3 mode) the button moves ~215 px down and a pointer click aimed at the old position hits the video (0/4 with 300-400 ms video delay, 9/9 at local speed). UI layout shift, not access control; S3 ruling unchanged;
   - round30: fixed in `adffa3b` (16:9 frame); verified with the same pointer-click steps (after: 24/24 incl. portrait, button position unchanged when the video arrives);
   - option 3 (timeouts, cancellation): the six env names and defaults of design v2 are adopted ("0 = off"), **not implemented**. Constraints for the future implementation: shared thumbnail task not cancelled when a waiter disconnects; the two direct download routes cancel on client disconnect; accepted background tasks not cancelled; no bare `Promise.race`; isolate late results of sharp/save if they cannot be aborted; AbortError not retried and post-timeout cleanup + successful re-request must be proven by tests against the locked SDK;
   - Node 18 vs 20 (locked SDK declares `node >=20`; deploy.yml and release.yml still run 18, acceptance.yml runs 24 since `caf8c1a`) is a separate open question. Node 20 is EOL since 2026-04-30; 20.18.1 stays recorded as the round27 environment.
   - Node 24 (round28 read-only): pins in 3 workflows, `deploy/setup.sh`, `Dockerfile`; better-sqlite3 11.10.0 has no Node 24 prebuild (source build needed; first prebuild in 12.1.0, a dependency change). Plan and verification steps: `round28-s3-ruling-prod-readonly/NODE-RUNTIME-PLAN.md`. Not upgraded.
   - Node 24 (round29 isolated, macOS arm64, local storage): v24.22.3 / npm 11.19.1, locked `npm ci`; better-sqlite3 compiled from source (node-gyp ok), bcrypt and sharp used prebuilds; server tsc/build ok, tests 1608/1608 (per file = CI); client tsc/build ok, 289/289; round20 browser driver 25/25. Not proven locally: Linux x64, S3, Docker, CI, production.
   - Node 24 (round30 CI, Linux): acceptance runs 44078879196 and 44126066201 on Ubuntu 26.04.1 x64, node v24.22.2 / npm 11.19.1, all success; corrected in round31: install duration is not evidence of how better-sqlite3 was built; the log prints no build output, so the build method on CI is **unconfirmed** (only install + tests succeeding is confirmed). Round31 run 44223270585 @ `7666ba8` also success. Still not proven: S3 mode on Linux, Docker, production. The rest of `node24-migration-proposal.patch` (deploy.yml, release.yml, setup.sh, Dockerfile) is not applied.
4. Production (round28 read-only, `PROD-READONLY.md`): domain, host, running SHA, Node version and storage mode all **unconfirmed**. No album domain in the repo or Route 53; no running instance attributable to the album. The stopped `ai-agent-test` (`i-08306352b9f6f54c4`, created 2026-03-31 with `travel-album-key`, user-data = `deploy/setup.sh` at `ec0fed6`, last started 2026-07-14, the day of the real bucket's last write) is the likely original host, not proven. `keycloak` is not treated as the album host (502). `EC2_HOST` was updated 2026-05-15, after the last successful deploy (`f071202`, 2026-04-22). Needs: user confirmation of the host/domain, approval to start or inspect it, a deploy decision (outline in `PROD-READONLY.md`), production test accounts. Do not log into unconfirmed instances.
5. Decisions still needed before code: G-23, G-25, G-26, G-28, G-30; the test uploads directory (12b). G-24 to-fix fixed in round33 (`4393ff4`). Still registered: public gallery JSON includes `filePath` (original's relative path; file closed on `/uploads`); multi-process thumbnail behaviour untested; repository Dockerfile fixed in `3f0dfed` (known-issues 12h). `/uploads` AC 18 was ruled and fixed in round32.
6. Node 24: CI on Linux x64 passed six times; Dockerfile fixed in `3f0dfed` and both images verified (round34); real S3 with the amd64 image passed on c7i.large (round34; old signed thumbnail URL after expiry 到期后未实测). Still to decide `deploy.yml`, `release.yml`, `setup.sh` (proposal: `round29-node24-ci-click/node24-migration-proposal.patch`) and when to ship.

## What the user needs to provide for production (minimum)

Production stays PENDING until these are given (facts so far: `round28-s3-ruling-prod-readonly/PROD-READONLY.md`):

1. One identifier that uniquely names production: the domain users open, or the EC2 instance ID (or confirm that the value of GitHub secret `EC2_HOST`, last changed 2026-05-15, is that host). Say also if there is no production at the moment.
2. If it is the stopped `ai-agent-test` (`i-08306352b9f6f54c4`): yes/no to starting it (its public IP changes; on start the app seeds default audio and may auto-migrate storage).
3. Read-only access route and approval: SSH with `deploy/travel-album-key.pem` or SSM, for the round22 §3.2 command list (SHA, `dist` time, `.storage-type`, `STORAGE_TYPE`/`S3_BUCKET` values only, pm2, nginx, health).
4. Release plan to confirm: target SHA (currently `3f0dfed`), path (merge into `main` and fix the failing auto-deploy, or manual `deploy/update.sh` on the host), Node version on the host (18 now; 24 needs `gcc-c++ make` there), maintenance window.
5. Rollback plan: to be written from the **full** diff between the confirmed deployed SHA and the candidate. `f071202` is only a historical comparison baseline. Preliminary facts for `f071202 → 4393ff4` (`round33-g24-headers-node24-docker/ROLLBACK-INPUTS.md`): additive, forward-only schema (18 tables, 9 columns, 32 indexes, 7 triggers that may reject old-code writes). Whether rollback needs a DB restore is **to be verified** (round34 `ROLLBACK-CORRECTION.md`): run the deployed SHA on a copy of a migrated DB and exercise its writes; if a restore is needed, media files stay untouched and rows added after the deploy are exported first and re-imported; new startup write `seedDefaultAudioTracks`; + `@anthropic-ai/sdk`; 31 new env names, none removed. Back up DB, `server/.env`, `data/.storage-type`, `dist/`, `public/`, `node_modules` or lockfile.
6. Production test accounts (owner, other user, admin) and a test album that may be created and removed, for acceptance items P1-P8 (round22 §3.4).

## First admin per deployment path (G-4, to verify once the path is chosen)

There is no built-in admin password since the G-4 commit. A new database gets the `admin` account only when `ADMIN_INITIAL_PASSWORD` is set at start (README「首次管理员」). The name `admin` is reserved at registration. Open items by path:

- Docker (`release.yml` job `docker`): the release notes' `docker run` (`release.yml:58-61`) passes neither `JWT_SECRET` (the production image exits without it) nor `ADMIN_INITIAL_PASSWORD`, and mounts no volume for `/app/server/data`. Update the notes, then verify on the chosen instance that the first admin can log in.
- Host install, new machine (`deploy/setup.sh`): it copies `server/.env.example` to `server/.env` (`setup.sh:59-63`), where `ADMIN_INITIAL_PASSWORD` is commented out, so no admin is created until the operator sets it and restarts pm2. Decide whether `setup.sh` should prompt or stop, then verify the first admin login.
- Host install, existing machine (`deploy/update.sh`, `deploy.yml`): the existing `admin` row is kept unchanged. If it still has the former default password, change it before the site is reachable (README「首次管理员」, 旧版本创建的数据库) and confirm the old password returns 401.

## G-23 / G-25 acceptance record (the requirement entries are protected kept paragraphs; status lives here and in the priority table, ad11a98)

- G-25 version/analysis routes: 2026-11-19, `d015244`, evidence `round39-g25-media-records/` (RESULTS §1-3: owner/admin only, anonymous 401, others 404, record must belong to the URL media, denials change nothing; 1648/1648, 6 mutations).
- G-25 duplicate-group routes: 2026-11-19, `189babd`, evidence `round40-continuous/g25-dup/` (1656/1656, 7 mutations); real image `round40-continuous/e2e/logs/api-summary.txt`.
- G-23 condition (ruled: conditionally not blocking, confirmed with G-25): 2026-11-19, evidence `round39-g25-media-records/RESULTS.md` §4 (real image + Chrome: private cover id in the public list yields 404/401 on thumbnail, original, raw, /uploads, versions, analysis; public cover shown; owner albums fine). Private cover that is also a duplicate-group member: `5c327c3`, `round41-continuous/g23-g25/` (`privateCoverGroup.test.ts`: anonymous/other get 404/401 on file, record and group routes, the public gallery omits the private photos and the group id; public cover 200 image; owner 200). Cover-id return behaviour unchanged as ruled.
- Protected-paragraph baseline unchanged: `round22-docs-s3-prod-plan/reserved-proof/` (3 × IDENTICAL, reserved hash `28cf47d6…`).

## Continuous run tracker (started 2026-11-19, round40; rule: AGENTS.md §18)

Order: G-23 record → G-25 rest → G-2 → G-5 → remaining 本版必做 / 已实施待验收 (round36 census, `round36-local-trial-dockerignore/RESULTS.md` §3). Evidence root as above; this run's files go to `round40-continuous/<item>/`.

| # | Item | Status | Commit | Evidence | Next step |
| --- | --- | --- | --- | --- | --- |
| 1 | AGENTS.md §18 + this tracker | done | see git log | — | — |
| 2 | G-23 record (priority table; entry is protected) | done | `ad11a98` | `round39-g25-media-records/RESULTS.md` §4 | — |
| 3 | G-25 rest: duplicate-group routes | done (local; production re-test with deploy) | `189babd` | `round40-continuous/g25-dup/` | — |
| 4 | G-2 token stops working when the account is disabled/pending/gone; role from account | done (local) | `4098d70` | `round40-continuous/g2/` | per-token revocation (logout, password change) → G-3, needs schema approval |
| 5 | G-5 login throttling (429 + Retry-After) | done (local; re-test behind the real proxy) | `1f2bcb4` | `round40-continuous/g5/` | — |
| 6 | Real-image integrated check of G-25/G-2/G-5 | pending | — | — | after the remaining code items |
| 7 | G-12 client reads `error.code`; 429 message | done (local) | `e76cdeb` | `round40-continuous/g12-g7/` | — |
| 8 | G-7 `/settings` behind ProtectedRoute | done (local) | `4ec9982` | `round40-continuous/g12-g7/` | SettingsPage toggle without token → pending list |
| 9 | async-processing required tests 6.1–9.1 | done (local) | `f776321` | `round40-continuous/async/` | — |
| 10 | video-upload-pipeline 5.3b (route existed; test added) | done (local) | `87090ea` | `round40-continuous/s53b/` | — |
| 11 | smart-curation 11.1/11.2/11.3/12.1 verified with tests | done (local) | `d65045e` | `round40-continuous/sc/` | 13.1/13.2 need the requirement-12 decision → pending list |
| 12 | Real-image integrated check (G-4, G-25, G-2, G-5, G-7, G-12) + browser owner flow | done | image from `70dbf6f` | `round40-continuous/e2e/` | — |
| 13 | known-issues 12e markRunning outside try | done (local) | `06424f7` | `round40-continuous/k12e/` | — |
| 14 | Round40 stop point (resumed in round41) | resumed | `64aa22c` (HEAD) | `round40-continuous/RESULTS.md` | the pending list below |
| 15 | Round41: CI on `d43439a` (acceptance/node24-4693af0-20261117, fast-forward) | success | run 46793457305 | https://github.com/alex8158/travel-album-site/actions/runs/46793457305 | re-run on the final candidate |
| 16 | Settings page visibility toggle (PUT without token, list omitted unlisted trips) | done (local; browser before/after on committed and kept versions) | `d60ab51` | `round41-continuous/settings/` | kept working-tree `SettingsPage.tsx` still the old request code + the user's kept `SettingsPage.test.tsx` mocks axios → pending list |
| 17 | G-23/G-25 record + private cover as duplicate-group member | done | `5c327c3`, `b6968a0` | `round41-continuous/g23-g25/` | — |
| 18 | known-issues 12i (per-file DB, env baseline) | done (shuffled orders pass) | `fef351f` | `round41-continuous/k12i/` | — |
| 19 | G-28 merge result download; merges no longer overwrite the published version | done (local) | `9a38d5b` | `round41-continuous/g28/` | — |
| 20 | G-30 AI editing conflicts → 409 | done (local) | `5ca2161` | `round41-continuous/g30/` | — |
| 21 | G-18 / H-5 public fields (no userId, no stored paths for non-owners) | done (local; Chrome: cover, album, play, seek) | `0a209e0`, record `835c924` | `round41-continuous/g18/` | — |
| 22 | smart-curation 需求 12 kept and annotated; tasks 13.x | done | `b586ec6`, `067c58b` | `round41-continuous/scd/` | — |
| 23 | G-3 server-side sessions (schema change) | implemented on local branch `g3-server-sessions` (`9e0ab44`), NOT in the candidate; migration checked: new install, old-DB upgrade, rollback | `9e0ab44` | `round41-continuous/g3/` | user decides whether to merge it into this release |
| 24 | known-issues 12d (cleanup error skipped closeDb / mock restore) | done (fault injection: closeDb 6/7→7/7, 30/31→31/31) | `7898bc0` | `round41-continuous/k12d/` | — |
| 25 | known-issues 12c (leftover test trigger) | contained by the 12i per-file DB (checked; recorded) | `7898bc0` | `round41-continuous/k12c/` | — |
| 26 | known-issues 12f (test files not type-checked) | done: `npx tsc -p tsconfig.tests.json` exit 0 (286 errors before; type-only fixes) | `a71c2db` | `round41-continuous/k12f/` | add to CI? (configuration; needs approval) |
| 27 | H-6 multi-process thumbnails | bug found and fixed (two processes: 48/64 and 96/144 → 64/64, 144/144, 144/144); known-issues 12j | `d6cdb97` | `round41-continuous/h6/` | in-place final write in `LocalStorageProvider.save` not changed (12j) |
| 28 | New: default music never seeded (FK to missing `system` user), one orphan file per start | registered, known-issues 12k | `947d8d7` | `round41-continuous/audio-seed/` | needs a decision (options in 12k) |
| 29 | H-2 rollback rehearsal (independent images, temporary volumes) | done locally: old→candidate→old on the migrated DB, `f071202` and `3f0dfed`, 38/48/58 steps all ok, integrity ok | `f40b833` | `round41-continuous/h2/`, `docs/release-notes-draft.md` | real deployed SHA, S3, clip/merge paths |
| 30 | H-3 Node / `setup.sh` / `release.yml` notes | release notes draft verified locally (Docker, archive on Node 18 and 24); `release.yml` diff proposed, not applied | `f40b833` | `round41-continuous/h3/`, `docs/release-notes-draft.md` | approval to change `release.yml` / `deploy.yml` / `setup.sh` |
| 31 | Registered G-1, G-8, G-9, G-10, G-11, G-13–G-17, H-7, 12b rest | checked, not done: each needs a product decision, a schema change, a contract change or a broad refactor (reasons in the pending list) | — | — | user decision per item |
| 32 | Optional `*` spec tasks (172): coverage audit | done: 38 already covered (ticked with evidence), 18 not applicable to the live code (noted, left open), 35 partial, 81 not covered | `56bce60` | `round41-continuous/optional-tests/COVERAGE.md` | — |
| 33 | Optional tests batch 1 (18 tasks: survivor dedup 4.1–4.6, reducer, TempPathCache, part size, uploadId 409, highlight batching/truncation, truncateError, debug report) | done: 9 new files, 28 tests, 10/10 mutations caught; server 1749/1749 | `56bce60` | `round41-continuous/optional-tests/` | remaining ~98 partial / not covered tasks: next batches by feature (list in COVERAGE.md §3 "next in line") |
| 34 | New: highlight-tier batches below the required 10 photos | registered, known-issues 12l | `56bce60` | `round41-continuous/optional-tests/` | decide: fix the code (`ceil(n/15)` even split) or relax Requirement 4 |
| 35 | Local trial of `c207a8e` by the user (port 3135, own album): album and cover after refresh; photos open and switch; video plays and resumes after seeking | passed (local only; CI run 47092309044 success on the same SHA) | `c207a8e` | `round41-continuous/local-try-c207a8e/RESULTS.md` | production and AWS (H-1, H-4) wait for the user's confirmation |
| 36 | G-28 follow-up (ruling 2026-12-04): 设为展示版本; merge download as a browser download (ticket link); temp copies removed (12n) | done: unit 1765/1765 server, 13+1 server and 3 client mutations caught; real S3 23/24 + 3/3 (the 1 FAIL was the harness snapshot racing the background auto-edit, re-checked in drive2); headless Chrome 8/8 | `21a1e67` | `round41-continuous/g28-publish/` | pipeline copies of originals (12n rest), slow multipart URLs (12m) |
| 37 | known-issues 12o: local storage mode deleted stored originals (photos, videos, audio, compiled) | fixed: 12 delete sites guarded; unit 1774/1774, 13/13 mutations; e2e local mode before/after; S3 temp-copy cleanup unchanged | `35fbfca` | `round41-continuous/k12o/` | Ubuntu test install and 3135 trial lost their originals: delete those albums and upload again after updating; 3134 trial (stopped since the Mac restart, no restart policy) not checked |
| 38 | User items 1–4 (2026-12-09): local blur check rewrite, AI review without trash quota (all-trash batch keeps best, 超时未审 counted), every scene keeps a photo (scene guard), Chinese trash reasons; 重新处理 re-evaluates automatic trash; Ubuntu `SMART_CURATION_VLM_TIMEOUT_MS=120000` | done: unit 1800/1800 server, 311/311 client, 14/14 mutations; isolated Ubuntu copy of test3: 3 → 13 kept, #13 blurry, #18 reviewed by AI, #20 kept; volleyball #06 kept; reopen 23, manual trash kept; known-issues 12p | `185b361` (CI run 48332500226 success) | `round42-blur-review/` | user clicks 重新处理 on the real test3; motion blur on detailed land scenes is only caught by the AI review |
| 39 | Round 42 amendment (user ruling 2026-12-10, option 2): blurThreshold 450; review prompt names local suspect photos for a close sharpness check; underwater frames of only rock / reef / sand are low_video_value | done: unit 1802/1802 server, 7/7 mutations; CI and Ubuntu update in `round42-blur-review/amend/` | `0ab96f2` (CI 48473507473 success; deployed to Ubuntu 2026-12-10) | `round42-blur-review/amend/` | #19 / #20 may stay (VLM varies); the user trashes them by hand |
| 40 | Round 43 (user request 2026-12-11): local auto-trash threshold 450 → 150; AI sharpness hint made neutral (low texture is not blur; score only a hint) | isolated re-check on test3/test4/test5; user chose 150 (2026-12-12); unit 1802/1802, 5/5 mutations | `a750710` (CI 48969250703 success; deployed to Ubuntu 2026-12-12, rollback 0ab96f2) | `round43-blur150/` | next: scene dedup analysis (no code change yet) |
| 41 | Round 44 (user ruling 2026-12-12): scene dedup failure protection, similar group keeps its last photo, batches 8/10, distinct-subject rules + local scores in the scene prompt | done locally, NOT pushed or deployed: unit 1822/1822 server, 311/311 client, 12/12 mutations; isolated test3/4/5 re-run: post-stage removals 10 → 0, unjudged 0 after 6+2 split retries, all focus photos as intended | `8377aef` (local) | `round44-scene/` | user decides deployment; next: reasoning latency (timeouts), score dominance, near-duplicates kept |
| 42 | Investigation (user request 2026-12-13): all photos classified "other" | root cause found, no code change: Python CLIP model missing + no AWS credentials → fallback 'other' (known-issues 12r); not a regression | — | `round45-classify/` | user picks the fix (recommended: category field in the AI review) |
| 43 | Round 46 (user ruling 2026-12-14): category in the AI review, 「未分类」, manual priority, honest stats, deploy guide section 7 | done locally, NOT pushed or deployed: unit 1833/1833 server, 311/311 client, 14/14 mutations; isolated test3/4/5: 140/140 reviewed photos classified, tier + animal slideshows for test4/test5 | `5612c65` (local) | `round46-classify/report.html` | user reviews the report; disputed: coral close-ups, rock-only frames, hand at edge (test3 0331) |
| 44 | Round 47 (user ruling 2026-12-15): category rules sharpened; highlight / tier token usage logged | done: unit 1835/1835 server, 311/311 client, 5/5 mutations; isolated re-run: test3 0331 animal (not people tier), coral close-ups animal, divers people, manual P7240134 / P7240148 kept; 0055 / 0157 still animal (open) | `a2c77d4` | `round47-classify/report.html` | pushed with 8377aef / 5612c65 / 4d38bbc; deployment recorded in the next row |
| 45 | Deploy 2d41978 to the Ubuntu test machine (user authorised 2026-12-15) | done: CI 49324635870 success; running 2d41978, blur 150 / clear 1000, VLM timeout 120000, scene batches 8 / 10, new prompts confirmed; health ok; albums not reprocessed | `2d41978` | `round47-classify/ubuntu/` | rollback target a750710 (backup ~/backup-20261214-160322-before-2d41978); a failed first attempt stopped the service for a few minutes (fetch now runs before stop) |

Pending decisions (need the user): see the list at the end of this section.

Pending-decision list (each needs the user; nothing else is waiting on local work):
- Kept `client/src/pages/SettingsPage.tsx` (wording) does not contain the `d60ab51` request fix, and the kept `SettingsPage.test.tsx` mocks axios. To carry both: apply `round41-continuous/settings/settings-worktree.patch` to the working-tree file and switch that test to a fetch mock (then update the protected SHA-1 reference). Until then a build from the working tree has the broken toggle; builds from commits are fixed.
- Production (H-1): first launch or update; target; then G-21/G-22/G-24/G-25/G-27/G-26 production checks, G-4 instance credential, G-5 behind the real proxy, H-2 rollback check against the real deployed version (local rehearsal done, row 29).
- H-3: approve or reject the `release.yml` diff in `docs/release-notes-draft.md` and the Node 24 proposal for `deploy.yml` / `setup.sh` (`round29-node24-ci-click/node24-migration-proposal.patch`). Deployment configuration; not changed.
- known-issues 12k (default music): choose an option (system user row / relax the foreign key / save after insert), plus whether to clean the orphan `audio/system/` files.
- 12f: add `npx tsc -p tsconfig.tests.json` to CI (`acceptance.yml`)?
- known-issues 12l (highlight-tier batch size): change `createTierBatches` (AI curation stage) or the requirement.
- Optional tests after batch 1: about 98 partial / not covered tasks remain (COVERAGE.md); continue batch by batch, or stop here for this release.
- Registered items checked in round41 and left for a decision: G-1 (client trusts the decoded role; UI only since G-2), G-9 (needs changing the `TOKEN_INVALID` contract in 需求 2 AC 4 / 需求 9 AC 24), G-10 and G-11 (refactors of auth/ownership code), G-8, G-13, G-14, G-17 (schema), G-15, G-16 (product rules; G-16 may conflict with existing usernames), H-7 option 3 (adds six environment variables), 12b rest (four production modules hard-code `server/uploads`).
- H-4 old signed thumbnail URL after expiry: needs an AWS run.
- G-20 remainder (merged-video provenance, orphan cleanup): ruled deferrable; needs a schema change when taken up.
- G-3: implemented and migration-tested on local branch `g3-server-sessions` (`9e0ab44`, patch `round41-continuous/g3/g3-server-sessions.patch`), kept out of the candidate because it changes the schema (additive: `users.sessions_valid_after`, `revoked_sessions`). Rollback to code without it works on the upgraded DB, but sessions it revoked are valid again until expiry. Decide: merge into this release, or later.
