# Release notes draft (candidate on `v2-smart-media`, checked 2026-11-19, round41)

Status: draft for the next tag. Every command below was run locally on the candidate (`947d8d7`, images built from
`git archive`). Production, S3 mode and the real deployed version were not part of these checks. Evidence:
`travel-album-acceptance/g21/20261102T023422Z/round41-continuous/h3/` (install) and `.../h2/` (rollback).

The text that `release.yml` puts on the GitHub release page is still the old one (see "Release workflow" below).
Until that file is changed, use this draft or README.md when writing the release page.

## Requirements

| Item | Value | Source |
| --- | --- | --- |
| Node.js | 24 (CI and Dockerfile). The locked AWS SDK declares `node >=20`; Node 20 is end-of-life. | `acceptance.yml`, `Dockerfile` |
| ffmpeg | required for video thumbnails, clips and slideshows | `Dockerfile`, `deploy/setup.sh` |
| Build tools | needed by `npm install` / `npm ci` on Node 24: better-sqlite3 11.10.0 has no Node 24 prebuild and compiles from source | known-issues 12h |
| `JWT_SECRET` | required when `NODE_ENV=production` (the Docker image sets it); keep the same value across restarts | `server/src/index.ts` |
| `ADMIN_INITIAL_PASSWORD` | needed once, for a new database; no admin account is created without it | README "首次管理员" |

## Docker

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
read -s ADMIN_INITIAL_PASSWORD && export ADMIN_INITIAL_PASSWORD
docker run -d -p 3001:3001 -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD \
  -v travel-db:/app/server/data -v travel-data:/app/server/uploads <image>
```

Checked: health 200, admin login 200; after a password change the container was removed and recreated with the
same volumes, and the changed password, the trip and the admin account were still there.

Both volumes are needed. The command on the current release page mounts only `/app/server/uploads` and passes no
variables:

- without `JWT_SECRET` the container exits at once (`[FATAL] JWT_SECRET environment variable is required in production.`);
- with `JWT_SECRET` but without the `/app/server/data` volume, recreating the container (every update) loses the
  database: the changed admin password no longer worked, the initial one did again, and all accounts and trips were
  gone, while the uploaded files stayed in the uploads volume with no rows pointing at them.

## Release archive (source install)

```bash
tar xzf travel-album-<tag>.tar.gz
cd server
npm install --omit=dev
NODE_ENV=production JWT_SECRET=<secret> ADMIN_INITIAL_PASSWORD=<password> node dist/index.js
```

Checked with an archive built exactly as `release.yml` builds it (Node 18), installed and started on Node 18 and on
Node 24: install exit 0, health 200, admin login 200, the web page served from `server/public`.

Notes:

- Without `NODE_ENV=production` the server also starts, but then `JWT_SECRET` is not enforced. Set both.
- The archive contains no `.pem` or `.env` file (checked). It also does not contain `server/data/default-audio`,
  so a source install logs `[AudioSeed] Default audio directory not found` and has no default background music.
  (On a fresh Docker volume the music files are copied in, but seeding still fails: known-issues 12k.)
- The archive was built on Node 18 because `release.yml` pins it; `npm ci` printed 195 `EBADENGINE` warnings. Local
  storage worked on Node 18; S3 mode on Node 18 was not checked.

## Upgrading an existing installation and rolling back

Rehearsed with temporary volumes and separately built images; the trial site and its volumes were not used.
Old versions: `f071202` (last successful auto-deploy, Node 18) and `3f0dfed` (trial image source). For each:
old version on an empty database → candidate on the same volumes (upgrade) → old version again on the migrated
database (code-only rollback, no restore).

| Phase | `f071202` | `3f0dfed` |
| --- | --- | --- |
| old version: writes | 38/38 | 38/38 |
| candidate on the old database: writes + reads of old data | 48/48 | 48/48 |
| old version on the migrated database: writes + reads of old and candidate data | 58/58 | 58/58 |
| trigger / constraint errors in the server log | 0 | only the 12k audio seed error at each start |
| final database | integrity ok, 0 foreign-key violations | same |

Write paths covered in each phase: register, approve, login, create/edit trip, trip visibility, upload 3 images and
a video, cover, media visibility, trash, restore, permanent delete (test data), processing job to `completed`,
password change, admin reset/promote/disable, plus edit, trash/restore and upload on the earlier phases' trips.

Result: for these paths a code-only rollback works on the migrated database. This replaces the round33 inference
that a rollback requires restoring the database file. Not covered: clips, merge, re-edit and compile (so no `_cver_`
thumbnail pointers or `_clipmerge_` files were created before the rollback), AI stages, S3 mode, and the version that
is actually deployed (unknown). Back up the database file before an upgrade in any case.

With G-3 (branch `g3-server-sessions`, not in this candidate): a rollback keeps working, but sessions revoked by
G-3 become valid again until they expire.

## Release workflow (`.github/workflows/release.yml`) – proposed change, not applied

Deployment configuration is changed only with approval. Proposed diff:

```diff
       - uses: actions/setup-node@v4
         with:
-          node-version: 18
+          node-version: 24
@@
             ### 方式一：Docker（推荐）
             ```bash
             docker pull ghcr.io/${{ github.repository }}:${{ github.ref_name }}
-            docker run -d -p 3001:3001 -v travel-data:/app/server/uploads ghcr.io/${{ github.repository }}:${{ github.ref_name }}
+            export JWT_SECRET="$(openssl rand -hex 32)"
+            read -s ADMIN_INITIAL_PASSWORD && export ADMIN_INITIAL_PASSWORD
+            docker run -d -p 3001:3001 -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD \
+              -v travel-db:/app/server/data -v travel-data:/app/server/uploads \
+              ghcr.io/${{ github.repository }}:${{ github.ref_name }}
             ```
             ### 方式二：源码部署
             ```bash
             # 下载并解压
             tar xzf travel-album-${{ github.ref_name }}.tar.gz
-            # 安装依赖并启动
+            # 需要 Node.js 24、ffmpeg 和编译工具（better-sqlite3 在 Node 24 上从源码编译）
             cd server
             npm install --omit=dev
-            node dist/index.js
+            NODE_ENV=production JWT_SECRET=<secret> ADMIN_INITIAL_PASSWORD=<password> node dist/index.js
             ```
```

`deploy.yml` and `deploy/setup.sh` still pin Node 18 as well; the full Node 24 proposal for those files is
`round29-node24-ci-click/node24-migration-proposal.patch`. Not applied.
