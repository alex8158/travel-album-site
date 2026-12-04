import { Router, Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { getDb } from '../database';
import { authMiddleware, requireAuth } from '../middleware/auth';
import { authorizeOwnerFileDownload, OWNER_FILE_NOT_FOUND_BODY, privateNoStore } from '../helpers/ownerFileDownload';
import { authorizeOwnerMediaWrite, OWNER_WRITE_FORBIDDEN_BODY } from '../helpers/ownerMediaWrite';
import { createTripJobOrConflict } from '../helpers/tripJobCreation';
import { getSegments } from '../helpers/videoSegmentStore';
import { MediaItemRow } from '../helpers/mediaItemRow';
import { analyzeVideo } from '../services/videoAnalyzer';
import { editVideo, selectSegments } from '../services/videoEditor';
import { mergeSegments } from '../services/mergeEngine';
import { saveSegments } from '../helpers/videoSegmentStore';
import { getStorageProvider } from '../storage/factory';
import { JobProgressReporter } from '../services/jobProgressReporter';
import { NEW_COMPILED_VERSION_SQL } from '../helpers/compiledThumbnail';
import { removeTempCopyWhenDone } from '../helpers/tempDownloadCopy';
import { signDownloadTicket, verifyDownloadTicket, DOWNLOAD_TICKET_TTL_SECONDS } from '../services/authService';

const router = Router();

/** Headers of a video download that must not survive on an error response sent instead of the file. */
const VIDEO_DOWNLOAD_HEADERS = ['Content-Type', 'Content-Disposition', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'];
/** Storage key of a ClipEditor merge result (G-28). One per merge job; a media row's compiled_path only after an explicit publish. */
export function clipMergeKey(tripId: string, mediaId: string, jobId: string): string {
  return `${tripId}/merged/${mediaId}_clipmerge_${jobId}.mp4`;
}

function clearVideoDownloadHeaders(res: Response): void {
  for (const h of VIDEO_DOWNLOAD_HEADERS) res.removeHeader(h);
}

// ---------------------------------------------------------------------------
// GET /api/media/:mediaId/segments — return segments from DB
// ---------------------------------------------------------------------------
router.get(
  '/:mediaId/segments',
  authMiddleware,
  requireAuth,
  (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    // Owner/admin only, same rule as this media's write routes (multi-user-system
    // G-27, 需求 7 AC 8): segments are an editing-workflow read.
    const gate = authorizeOwnerMediaWrite(req, mediaId);
    if (!gate.allowed) {
      return gate.status === 403
        ? res.status(403).json(OWNER_WRITE_FORBIDDEN_BODY)
        : res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    const db = getDb();

    // Verify media item exists
    const media = db.prepare('SELECT id, media_type FROM media_items WHERE id = ?').get(mediaId) as
      | Pick<MediaItemRow, 'id' | 'media_type'>
      | undefined;

    if (!media) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }

    if (media.media_type !== 'video') {
      return res.status(400).json({ error: { code: 'NOT_VIDEO', message: '该媒体项不是视频' } });
    }

    const segments = getSegments(mediaId);
    return res.json({ mediaId, segments });
  },
);

// ---------------------------------------------------------------------------
// POST /api/media/:mediaId/clips — trigger smart editing (async via processing_jobs)
// ---------------------------------------------------------------------------
router.post(
  '/:mediaId/clips',
  authMiddleware,
  requireAuth,
  async (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    // Owner/admin only, decided on the URL media before anything else
    // (multi-user-system G-27, 需求 7 AC 8).
    const gate = authorizeOwnerMediaWrite(req, mediaId);
    if (!gate.allowed) {
      return gate.status === 403
        ? res.status(403).json(OWNER_WRITE_FORBIDDEN_BODY)
        : res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    const db = getDb();

    // Verify media item exists and is a video
    const media = db.prepare(
      'SELECT id, trip_id, file_path, media_type FROM media_items WHERE id = ?',
    ).get(mediaId) as Pick<MediaItemRow, 'id' | 'trip_id' | 'file_path' | 'media_type'> | undefined;

    if (!media) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    if (media.media_type !== 'video') {
      return res.status(400).json({ error: { code: 'NOT_VIDEO', message: '该媒体项不是视频' } });
    }

    // Create a processing job
    // One active job per trip (idx_processing_jobs_active_trip). A second
    // request for the same trip is a 409, never an unhandled error (G-29).
    const tripId = media.trip_id;
    const job = createTripJobOrConflict(db, tripId, 'videoClip');
    if (job.kind === 'conflict') {
      return res.status(409).json({
        error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中', existingJobId: job.existingJobId },
      });
    }
    if (job.kind === 'error') {
      const message = job.error instanceof Error ? job.error.message : String(job.error);
      console.error(`[clips] route=clips tripId=${tripId} mediaId=${mediaId} job creation failed: ${message}`);
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
    }
    const jobId = job.jobId;

    // Return jobId immediately
    res.status(202).json({ jobId, mediaId, status: 'queued' });

    // Run smart editing in background
    const reporter = new JobProgressReporter(jobId);

    try {
      // Inside try (known-issues 12e): after the 202 a throw here would be an unhandled rejection.
      reporter.markRunning();
      // Resolve video path
      const storageProvider = getStorageProvider();
      const videoPath = await storageProvider.downloadToTemp(media.file_path);

      // Analyze
      const analysis = await analyzeVideo(videoPath, mediaId);

      // Persist segments
      saveSegments(mediaId, analysis.segments);

      // Edit
      const transitionType = (req.body?.transitionType as 'none' | 'fade' | 'crossfade') ?? undefined;
      const transitionDuration = req.body?.transitionDuration ? Number(req.body.transitionDuration) : undefined;

      const result = await editVideo(videoPath, analysis, tripId, mediaId, {
        transitionType,
        transitionDuration,
      });

      reporter.markCompleted(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[clips] Smart editing failed for ${mediaId}: ${message}`);
      reporter.markFailed(message);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/media/:mediaId/merge — merge selected segments (async)
// ---------------------------------------------------------------------------
router.post(
  '/:mediaId/merge',
  authMiddleware,
  requireAuth,
  async (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    // Owner/admin only, decided on the URL media before anything else
    // (multi-user-system G-27, 需求 7 AC 8).
    const gate = authorizeOwnerMediaWrite(req, mediaId);
    if (!gate.allowed) {
      return gate.status === 403
        ? res.status(403).json(OWNER_WRITE_FORBIDDEN_BODY)
        : res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    const db = getDb();

    // Validate body
    const { segmentIndices, transitionType, transitionDuration } = req.body ?? {};

    if (!Array.isArray(segmentIndices) || segmentIndices.length === 0) {
      return res.status(400).json({
        error: { code: 'INVALID_PARAMS', message: '片段选择列表不能为空' },
      });
    }

    // Verify media item exists and is a video
    const media = db.prepare(
      'SELECT id, trip_id, file_path, media_type FROM media_items WHERE id = ?',
    ).get(mediaId) as Pick<MediaItemRow, 'id' | 'trip_id' | 'file_path' | 'media_type'> | undefined;

    if (!media) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    if (media.media_type !== 'video') {
      return res.status(400).json({ error: { code: 'NOT_VIDEO', message: '该媒体项不是视频' } });
    }

    // Create a processing job
    // One active job per trip (idx_processing_jobs_active_trip). A second
    // request for the same trip is a 409, never an unhandled error (G-29).
    const tripId = media.trip_id;
    const job = createTripJobOrConflict(db, tripId, 'videoMerge');
    if (job.kind === 'conflict') {
      return res.status(409).json({
        error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中', existingJobId: job.existingJobId },
      });
    }
    if (job.kind === 'error') {
      const message = job.error instanceof Error ? job.error.message : String(job.error);
      console.error(`[clips] route=merge tripId=${tripId} mediaId=${mediaId} job creation failed: ${message}`);
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
    }
    const jobId = job.jobId;

    // Return jobId immediately
    res.status(202).json({ jobId, mediaId, status: 'queued' });

    // Run merge in background
    const reporter = new JobProgressReporter(jobId);

    try {
      // Inside try (known-issues 12e): after the 202 a throw here would be an unhandled rejection.
      reporter.markRunning();
      const storageProvider = getStorageProvider();
      const videoPath = await storageProvider.downloadToTemp(media.file_path);

      // Load segments from DB
      const segments = getSegments(mediaId);

      const result = await mergeSegments(videoPath, segments, {
        mediaId,
        tripId,
        segmentIndices: segmentIndices.map(Number),
        transitionType,
        transitionDuration: transitionDuration ? Number(transitionDuration) : undefined,
        // G-28: own key per merge job; compiled_path and visibility are not touched (no implicit publish).
        outputRelativePath: clipMergeKey(tripId, mediaId, jobId),
      });

      if (result.success) {
        reporter.markCompleted(JSON.stringify(result));
      } else {
        reporter.markFailed(result.error ?? '合并失败');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[clips] Merge failed for ${mediaId}: ${message}`);
      reporter.markFailed(message);
    }
  },
);

// ---------------------------------------------------------------------------
// ClipEditor merge results (G-28): download and "设为展示版本" (publish)
// ---------------------------------------------------------------------------
// A merge writes its own key and changes no row. Downloading it and publishing it are separate, explicit actions:
//   GET  /:mediaId/merge/:jobId/download       the file (Authorization header, or a download ticket)
//   POST /:mediaId/merge/:jobId/download-link  a short-lived ticket URL for a plain browser download
//   POST /:mediaId/merge/:jobId/publish        make this merge the media's displayed (compiled) version

type MergeResultLookup =
  | { ok: true; tripId: string; originalFilename: string | null; key: string }
  | { ok: false };

/** The job must be a completed merge of this media's trip whose result is exactly this media's merge key. */
function findMergeResult(mediaId: string, jobId: string): MergeResultLookup {
  const db = getDb();
  const media = db.prepare('SELECT trip_id, original_filename FROM media_items WHERE id = ?').get(mediaId) as
    { trip_id: string; original_filename: string | null } | undefined;
  const job = db.prepare('SELECT trip_id, status, result_json FROM processing_jobs WHERE id = ?').get(jobId) as
    { trip_id: string; status: string; result_json: string | null } | undefined;
  if (!media || !job) return { ok: false };
  const key = clipMergeKey(media.trip_id, mediaId, jobId);
  let resultKey: unknown = null;
  try { resultKey = job.result_json ? (JSON.parse(job.result_json) as { mergedPath?: unknown }).mergedPath : null; } catch { resultKey = null; }
  if (job.trip_id !== media.trip_id || job.status !== 'completed' || resultKey !== key) return { ok: false };
  return { ok: true, tripId: media.trip_id, originalFilename: media.original_filename, key };
}

const NO_MERGE_RESULT_BODY = { error: { code: 'NO_MERGE_RESULT', message: '没有可下载的合并结果' } } as const;
const mergeTicketResource = (mediaId: string, jobId: string) => `merge:${mediaId}:${jobId}`;

/**
 * A browser download (<a href>) carries no Authorization header, so the GET also accepts `?ticket=` issued by
 * POST .../download-link. The ticket only names a user and this one merge result; the account is read again here
 * exactly as authMiddleware does (G-2: active accounts only, role from the row), and the same owner/admin gate
 * runs afterwards. A request with a valid Authorization header ignores the ticket.
 */
function mergeDownloadTicketAuth(req: Request, _res: Response, next: NextFunction): void {
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  if (req.user || !ticket) return next();
  const userId = verifyDownloadTicket(ticket, mergeTicketResource(req.params.mediaId as string, req.params.jobId as string));
  if (!userId) return next();
  const account = getDb().prepare('SELECT role, status FROM users WHERE id = ?').get(userId) as
    { role: string; status: string } | undefined;
  if (account && account.status === 'active') {
    req.user = { userId, role: account.role === 'admin' ? 'admin' : 'regular' };
  }
  next();
}

// GET /api/media/:mediaId/merge/:jobId/download
// Same gate as download-compiled (G-24, 需求 9 AC 24): owner/admin only, everyone else the same 404, decided
// before any job or storage access.
router.get(
  '/:mediaId/merge/:jobId/download',
  authMiddleware,
  mergeDownloadTicketAuth,
  privateNoStore,
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    const mediaId = req.params.mediaId as string;
    const jobId = req.params.jobId as string;
    if (!authorizeOwnerFileDownload(req, mediaId)) return res.status(404).json(OWNER_FILE_NOT_FOUND_BODY);
    const found = findMergeResult(mediaId, jobId);
    if (!found.ok) return res.status(404).json(NO_MERGE_RESULT_BODY);
    const storage = getStorageProvider();
    try {
      // S3 mode: a fresh copy per request in server/.tmp, removed when this response ends (done, cancelled or failed).
      const localPath = await storage.downloadToTemp(found.key);
      removeTempCopyWhenDone(res, localPath, storage);
      if (res.destroyed) return; // the client left while the copy was being fetched
      if (!fs.existsSync(localPath)) return res.status(404).json({ error: { code: 'FILE_NOT_FOUND', message: '文件不存在' } });
      const filename = `${found.originalFilename?.replace(/\.[^.]+$/, '') || mediaId}_merged.mp4`;
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.setHeader('Content-Type', 'video/mp4');
      return res.sendFile(path.resolve(localPath), (err?: Error & { code?: string; syscall?: string }) => {
        if (!err) return;
        if (err.code === 'ECONNABORTED' || err.syscall === 'write') return;
        if (res.headersSent) { res.destroy(err); return; }
        clearVideoDownloadHeaders(res);
        next(err);
      });
    } catch (err) {
      clearVideoDownloadHeaders(res);
      return res.status(500).json({ error: { code: 'DOWNLOAD_ERROR', message: err instanceof Error ? err.message : String(err) } });
    }
  },
);

// POST /api/media/:mediaId/merge/:jobId/download-link → { url, expiresInSeconds }
// The URL works without an Authorization header for DOWNLOAD_TICKET_TTL_SECONDS, for this user and this merge
// result only. The browser then downloads it itself, so the download list shows progress.
router.post(
  '/:mediaId/merge/:jobId/download-link',
  authMiddleware,
  privateNoStore,
  requireAuth,
  (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    const jobId = req.params.jobId as string;
    if (!authorizeOwnerFileDownload(req, mediaId)) return res.status(404).json(OWNER_FILE_NOT_FOUND_BODY);
    if (!findMergeResult(mediaId, jobId).ok) return res.status(404).json(NO_MERGE_RESULT_BODY);
    const ticket = signDownloadTicket({ userId: req.user!.userId, resource: mergeTicketResource(mediaId, jobId) });
    return res.json({
      url: `/api/media/${encodeURIComponent(mediaId)}/merge/${encodeURIComponent(jobId)}/download?ticket=${encodeURIComponent(ticket)}`,
      expiresInSeconds: DOWNLOAD_TICKET_TTL_SECONDS,
    });
  },
);

// POST /api/media/:mediaId/merge/:jobId/publish — "设为展示版本"
// Owner/admin of an active video only (G-27 write gate: 401 / 403 FORBIDDEN / 404). Makes the merge result the
// media's compiled_path, i.e. the file the album plays (/original prefers compiled_path) and the source of its
// thumbnail (a fresh 12g version key in the same UPDATE, generated from this file on the next request).
// Visibility is not touched: who may see the video is decided exactly as before. Never implicit: only this call
// publishes; a merge alone changes nothing.
router.post(
  '/:mediaId/merge/:jobId/publish',
  authMiddleware,
  requireAuth,
  async (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    const jobId = req.params.jobId as string;
    const gate = authorizeOwnerMediaWrite(req, mediaId);
    if (!gate.allowed) {
      return gate.status === 403
        ? res.status(403).json(OWNER_WRITE_FORBIDDEN_BODY)
        : res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    const db = getDb();
    const media = db.prepare('SELECT media_type, compiled_path, trip_id FROM media_items WHERE id = ?').get(mediaId) as
      { media_type: string; compiled_path: string | null; trip_id: string } | undefined;
    if (!media) return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    if (media.media_type !== 'video') return res.status(400).json({ error: { code: 'NOT_VIDEO', message: '该媒体项不是视频' } });
    const found = findMergeResult(mediaId, jobId);
    if (!found.ok) return res.status(404).json(NO_MERGE_RESULT_BODY);
    if (media.compiled_path === found.key) {
      return res.json({ mediaId, jobId, published: true, alreadyPublished: true });
    }
    // A re-edit or another job of this trip may be writing compiled_path right now: do not race it.
    const active = db.prepare(`SELECT id FROM processing_jobs WHERE trip_id = ? AND status IN ('queued', 'running') LIMIT 1`)
      .get(media.trip_id) as { id: string } | undefined;
    if (active) {
      return res.status(409).json({ error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中', existingJobId: active.id } });
    }
    try {
      if (!(await getStorageProvider().exists(found.key))) {
        return res.status(404).json({ error: { code: 'FILE_NOT_FOUND', message: '合并文件不存在' } });
      }
    } catch (err) {
      console.error(`[clips] route=merge-publish mediaId=${mediaId} jobId=${jobId} storage check failed: ${err instanceof Error ? err.message : String(err)}`);
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
    }
    const info = db.prepare(`UPDATE media_items SET compiled_path = ?, ${NEW_COMPILED_VERSION_SQL} WHERE id = ? AND status = 'active'`)
      .run(found.key, mediaId);
    if (info.changes !== 1) return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    console.log(`[clips] route=merge-publish mediaId=${mediaId} jobId=${jobId} published by userId=${req.user!.userId}`);
    return res.json({ mediaId, jobId, published: true, alreadyPublished: false });
  },
);

export default router;

// ---------------------------------------------------------------------------
// GET /api/media/:mediaId/download-compiled — download compiled/merged video
// ---------------------------------------------------------------------------
// Owner/admin only (multi-user-system G-24, 需求 9 AC 24). A non-owner gets the
// same 404 as a missing media; the check runs before any storage access.
router.get(
  '/:mediaId/download-compiled',
  authMiddleware,
  privateNoStore,
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    const mediaId = req.params.mediaId as string;
    if (!authorizeOwnerFileDownload(req, mediaId)) {
      return res.status(404).json(OWNER_FILE_NOT_FOUND_BODY);
    }
    const db = getDb();

    const media = db.prepare(
      'SELECT id, compiled_path, original_filename, media_type FROM media_items WHERE id = ?',
    ).get(mediaId) as Pick<MediaItemRow, 'id' | 'compiled_path' | 'original_filename' | 'media_type'> | undefined;

    if (!media) {
      return res.status(404).json(OWNER_FILE_NOT_FOUND_BODY);
    }

    const compiledPath = media.compiled_path;
    if (!compiledPath) {
      return res.status(404).json({ error: { code: 'NO_COMPILED', message: '该视频尚未生成剪辑版本' } });
    }

    try {
      const storageProvider = getStorageProvider();
      const localPath = await storageProvider.downloadToTemp(compiledPath);
      // S3 mode: this request's own copy in server/.tmp, removed when the response ends (done, cancelled or failed).
      removeTempCopyWhenDone(res, localPath, storageProvider);
      if (res.destroyed) return;

      if (!fs.existsSync(localPath)) {
        return res.status(404).json({ error: { code: 'FILE_NOT_FOUND', message: '文件不存在' } });
      }

      const filename = `${media.original_filename?.replace(/\.[^.]+$/, '') || mediaId}_compiled.mp4`;
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
      res.setHeader('Content-Type', 'video/mp4');
      return res.sendFile(localPath, (err?: Error & { code?: string; syscall?: string }) => {
        if (!err) return;
        // As express does without a callback: a client abort or a failed socket write is not an error response.
        if (err.code === 'ECONNABORTED' || err.syscall === 'write') return;
        if (res.headersSent) {
          // The video has started: never append JSON to it; end the connection (express/finalhandler do the same).
          res.destroy(err);
          return;
        }
        // Nothing sent yet: the 500 JSON must not carry the video download headers (G-24, registered 2026-11-18).
        // Cache-Control and the merged Vary from privateNoStore stay.
        clearVideoDownloadHeaders(res);
        next(err);
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      clearVideoDownloadHeaders(res);
      return res.status(500).json({ error: { code: 'DOWNLOAD_ERROR', message } });
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/media/:mediaId/re-edit — re-edit with custom parameters
// Body: { targetDuration?: number, excludeIndices?: number[], transitionType?, transitionDuration? }
// ---------------------------------------------------------------------------
router.post(
  '/:mediaId/re-edit',
  authMiddleware,
  requireAuth,
  async (req: Request, res: Response) => {
    const mediaId = req.params.mediaId as string;
    // Owner/admin only, decided on the URL media before anything else
    // (multi-user-system G-27, 需求 7 AC 8).
    const gate = authorizeOwnerMediaWrite(req, mediaId);
    if (!gate.allowed) {
      return gate.status === 403
        ? res.status(403).json(OWNER_WRITE_FORBIDDEN_BODY)
        : res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    const db = getDb();

    const media = db.prepare(
      'SELECT id, trip_id, file_path, media_type FROM media_items WHERE id = ?',
    ).get(mediaId) as Pick<MediaItemRow, 'id' | 'trip_id' | 'file_path' | 'media_type'> | undefined;

    if (!media) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: '媒体项不存在' } });
    }
    if (media.media_type !== 'video') {
      return res.status(400).json({ error: { code: 'NOT_VIDEO', message: '该媒体项不是视频' } });
    }

    const {
      targetDuration,
      excludeIndices,
      transitionType,
      transitionDuration,
    } = req.body ?? {};

    // Create a processing job
    // One active job per trip (idx_processing_jobs_active_trip). A second
    // request for the same trip is a 409, never an unhandled error (G-29).
    const tripId = media.trip_id;
    const job = createTripJobOrConflict(db, tripId, 'videoReEdit');
    if (job.kind === 'conflict') {
      return res.status(409).json({
        error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中', existingJobId: job.existingJobId },
      });
    }
    if (job.kind === 'error') {
      const message = job.error instanceof Error ? job.error.message : String(job.error);
      console.error(`[clips] route=re-edit tripId=${tripId} mediaId=${mediaId} job creation failed: ${message}`);
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
    }
    const jobId = job.jobId;

    res.status(202).json({ jobId, mediaId, status: 'queued' });

    const reporter = new JobProgressReporter(jobId);

    try {
      // Inside try (known-issues 12e): after the 202 a throw here would be an unhandled rejection.
      reporter.markRunning();
      const storageProvider = getStorageProvider();
      const videoPath = await storageProvider.downloadToTemp(media.file_path);

      // Load existing segments (must have been analyzed before)
      let segments = getSegments(mediaId);
      if (segments.length === 0) {
        // If no segments exist, analyze first
        const analysis = await analyzeVideo(videoPath, mediaId);
        saveSegments(mediaId, analysis.segments);
        segments = analysis.segments;
      }

      // Apply exclusions
      const excludeSet = new Set((excludeIndices ?? []).map(Number));
      const filteredSegments = segments.filter(s => !excludeSet.has(s.index));

      // Custom target duration or auto
      const customTarget = targetDuration != null ? Number(targetDuration) : null;

      // Select segments with custom target
      const selected = selectSegments(filteredSegments, customTarget);

      if (selected.length === 0) {
        reporter.markFailed('无有效片段');
        return;
      }

      // Merge selected segments
      const result = await mergeSegments(videoPath, selected, {
        mediaId,
        tripId,
        segmentIndices: selected.map(s => s.index),
        transitionType: transitionType ?? 'none',
        transitionDuration: transitionDuration ? Number(transitionDuration) : undefined,
      });

      if (result.success) {
        // Update compiled_path on media_items
        db.prepare(`UPDATE media_items SET compiled_path = ?, ${NEW_COMPILED_VERSION_SQL} WHERE id = ?`).run(result.mergedPath, mediaId);
        reporter.markCompleted(JSON.stringify(result));
      } else {
        reporter.markFailed(result.error ?? '重新编辑失败');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[clips] Re-edit failed for ${mediaId}: ${message}`);
      reporter.markFailed(message);
    }
  },
);
