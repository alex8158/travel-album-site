/**
 * known-issues 12o: in local storage mode `LocalStorageProvider.downloadToTemp` returns the STORED FILE ITSELF.
 * Code that treated every downloadToTemp result as a disposable copy deleted user originals: trip processing
 * (TempPathCache), the background step after a video upload (proxyGenerator), quality scoring, similarity grouping,
 * hybrid dedup, AI enhancement and apply-audio (which deleted the audio track and the compiled video).
 *
 * Every one of those code paths runs here against the REAL LocalStorageProvider, and the stored files must all
 * still exist afterwards. AI/ML/ffmpeg-heavy collaborators are mocked; storage, sharp and ffprobe are real.
 * REAL ffmpeg is needed for the proxy step: a missing binary FAILS this file unless ALLOW_MISSING_FFMPEG=1.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';

const ml = vi.hoisted(() => ({ available: false }));
vi.mock('../services/mlQualityService', async (orig) => ({
  ...(await orig<typeof import('../services/mlQualityService')>()),
  isMLServiceAvailable: vi.fn(async () => ml.available),
  extractEmbeddings: vi.fn(async (paths: string[]) => paths.map((p, i) => ({ path: p, embedding: [1, i * 0.001, 0] }))),
  findDuplicatePairs: vi.fn(async () => []),
  batchMLQuality: vi.fn(async () => new Map()),
}));
vi.mock('../services/pythonAnalyzer', async (orig) => ({
  ...(await orig<typeof import('../services/pythonAnalyzer')>()),
  isPythonAvailable: vi.fn(async () => true),
  clipNeighborSearch: vi.fn(async () => ({ confirmedPairs: [], grayZonePairs: [{ i: 0, j: 1, similarity: 0.9 }] })),
}));
vi.mock('../services/llmPairReviewer', async (orig) => ({
  ...(await orig<typeof import('../services/llmPairReviewer')>()),
  detectConfiguredProviders: vi.fn(() => [{ type: 'dashscope', client: {} }]),
  reviewPairs: vi.fn(async () => []),
}));
vi.mock('../services/ai', () => ({
  getAIProviderRegistry: () => ({ invokeImageAnalysis: vi.fn(async () => { throw new Error('no AI in test'); }) }),
}));
vi.mock('../services/videoAnalyzer', async (orig) => ({
  ...(await orig<typeof import('../services/videoAnalyzer')>()),
  analyzeVideo: vi.fn(async (_p: string, mediaId: string) => ({ mediaId, duration: 2, segments: [] })),
  getVideoDuration: vi.fn(async () => 2),
}));
vi.mock('../services/videoEditor', async (orig) => ({
  ...(await orig<typeof import('../services/videoEditor')>()),
  editVideo: vi.fn(async (_p: string, _a: unknown, _t: string, mediaId: string) => ({ mediaId, compiledPath: null, selectedSegments: [], segmentDetails: [] })),
}));
vi.mock('../services/audioMixer', () => ({
  mixAudioToVideo: vi.fn(async (o: { outputPath: string }) => { (await import('fs')).writeFileSync(o.outputPath, Buffer.from('mixed')); }),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import sharp from 'sharp';
import express from 'express';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, closeDb } from '../database';
import { getStorageProvider } from './factory';
import { LocalStorageProvider } from './localProvider';
import { TempPathCache } from '../helpers/tempPathCache';
import { scoreMediaIds } from '../services/qualitySelector';
import { groupBySimilarity } from '../services/smartCuration/similarityGrouper';
import { hybridDeduplicate, runLayer1 } from '../services/hybridDedupEngine';
import { AIEnhancementService } from '../services/aiEnhancementService';
import { generateProxies } from '../services/proxyGenerator';
import { applyAudioRouter } from '../routes/audio';
import { signToken } from '../services/authService';
import { listenLocal } from '../../test-support/localServer';

function hasFfmpeg(): boolean {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
const FFMPEG = hasFfmpeg();
const allowMissing = process.env.ALLOW_MISSING_FFMPEG === '1';
const UPLOADS = path.resolve('uploads');

describe.skipIf(!FFMPEG && allowMissing)('local storage: processing never deletes stored files (known-issues 12o)', () => {
  const trip = `keep-${uuidv4().slice(0, 8)}`;
  let userId = ''; let token = '';
  const ids: string[] = [];
  const keys: string[] = [];
  const stored = (key: string) => fs.existsSync(path.join(UPLOADS, key));
  const rel = (id: string) => `${trip}/originals/${id}.jpg`;

  beforeAll(async () => {
    if (!FFMPEG) throw new Error('ffmpeg/ffprobe not found (set ALLOW_MISSING_FFMPEG=1 to skip explicitly)');
    expect(getStorageProvider()).toBeInstanceOf(LocalStorageProvider);
  });
  beforeEach(async () => {
    const now = new Date().toISOString(); const db = getDb();
    userId = uuidv4();
    db.prepare(`INSERT INTO users (id, username, password_hash, role, status, created_at, updated_at) VALUES (?, ?, 'h', 'regular', 'active', ?, ?)`).run(userId, `k_${userId.slice(0, 8)}`, now, now);
    token = signToken({ userId, role: 'regular' });
    db.prepare(`INSERT INTO trips (id, title, visibility, user_id, created_at, updated_at) VALUES (?, 't', 'public', ?, ?, ?)`).run(trip, userId, now, now);
    ids.length = 0;
    for (let i = 0; i < 3; i++) {
      const id = uuidv4(); ids.push(id);
      const img = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 40 * i, g: 120, b: 200 - 30 * i } } }).jpeg().toBuffer();
      await getStorageProvider().save(rel(id), img); keys.push(rel(id));
      db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, created_at)
        VALUES (?, ?, ?, 'image', 'image/jpeg', ?, ?, 'active', 'public', ?, ?)`).run(id, trip, rel(id), `p${i}.jpg`, img.length, userId, new Date(Date.now() + i * 1000).toISOString());
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    const db = getDb();
    db.prepare('DELETE FROM media_items WHERE trip_id = ?').run(trip);
    db.prepare('DELETE FROM audio_tracks WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(trip);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    closeDb();
  });
  afterAll(() => { fs.rmSync(path.join(UPLOADS, trip), { recursive: true, force: true }); });

  const allOriginalsStored = () => ids.map((id) => stored(rel(id)));

  it('TempPathCache.cleanup (trip processing, AI screening) keeps local originals', async () => {
    const cache = new TempPathCache(getStorageProvider());
    for (const id of ids) expect(path.isAbsolute(await cache.get(rel(id)))).toBe(true);
    cache.cleanup();
    expect(allOriginalsStored()).toEqual([true, true, true]);
  });

  it('quality scoring keeps local originals', async () => {
    const scores = await scoreMediaIds(ids);
    expect(scores).toHaveLength(3);
    expect(allOriginalsStored()).toEqual([true, true, true]);
  });

  it('similarity grouping keeps local originals (hash path and ML path)', async () => {
    const candidates = ids.map((id) => ({ mediaId: id, filePath: rel(id), sharpnessScore: 1, aestheticScore: 1, exposureScore: 1, overexposureQualityPenalty: 0 }));
    for (const avail of [false, true]) {
      ml.available = avail;
      await groupBySimilarity(candidates as never);
      expect(allOriginalsStored(), `ml=${avail}`).toEqual([true, true, true]);
    }
  });

  it('hybrid dedup without a cache keeps local originals (layer 0, DINOv2, CLIP + gray-zone review)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { extractEmbeddings } = await import('../services/mlQualityService');
    const { clipNeighborSearch } = await import('../services/pythonAnalyzer');
    const { reviewPairs } = await import('../services/llmPairReviewer');
    for (const avail of [true, false]) {
      ml.available = avail;
      // the plain test images are near-identical, so a run trashes some of them; start each run from all active
      getDb().prepare(`UPDATE media_items SET status = 'active', trashed_reason = NULL WHERE trip_id = ?`).run(trip);
      await hybridDeduplicate(trip, { pythonAvailable: true });
      expect(allOriginalsStored(), `ml=${avail}`).toEqual([true, true, true]);
    }
    // both branches really ran: DINOv2 (ML available), then CLIP + gray-zone LLM review (ML unavailable)
    expect(vi.mocked(extractEmbeddings)).toHaveBeenCalled();
    expect(vi.mocked(clipNeighborSearch)).toHaveBeenCalled();
    expect(vi.mocked(reviewPairs)).toHaveBeenCalled();
    // layer 1 with fewer than two downloadable files (the early-return clean-up)
    vi.spyOn(LocalStorageProvider.prototype, 'downloadToTemp').mockImplementation(async function (this: LocalStorageProvider, k: string) {
      if (k === rel(ids[1])) throw new Error('unreadable');
      return path.resolve(UPLOADS, k);
    });
    const rows = getDb().prepare('SELECT id, file_path FROM media_items WHERE trip_id = ? ORDER BY created_at').all(trip) as never[];
    await runLayer1(rows, [0, 1], [null, null], [null, null]);
    expect(allOriginalsStored()).toEqual([true, true, true]);
    warn.mockRestore();
  });

  it('AI enhancement (analysis failure and apply) keeps the local original', async () => {
    const svc = new AIEnhancementService();
    await svc.analyzeForEnhancement(ids[0]);
    await svc.applyEnhancement(ids[1], { brightness: 1.1, contrast: 1, saturation: 1, sharpenSigma: 0.5, noiseReduction: 0 });
    expect(allOriginalsStored()).toEqual([true, true, true]);
  });

  it('video upload background step (proxyGenerator) keeps the local original video', async () => {
    const vid = uuidv4(); const key = `${trip}/originals/${vid}.mp4`;
    const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keep-')), 'v.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=15', '-pix_fmt', 'yuv420p', src]);
    await getStorageProvider().save(key, fs.readFileSync(src));
    getDb().prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, processing_status, created_at)
      VALUES (?, ?, ?, 'video', 'video/mp4', 'v.mp4', 1, 'active', 'public', ?, 'uploaded', ?)`).run(vid, trip, key, userId, new Date().toISOString());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await generateProxies(vid, trip, key);
    // the background step runs on setImmediate and removes its download in `finally`
    const editVideo = (await import('../services/videoEditor')).editVideo as unknown as ReturnType<typeof vi.fn>;
    for (let i = 0; i < 200 && editVideo.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(editVideo).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 300));
    expect(stored(key)).toBe(true);
  });

  it('apply-audio keeps the stored audio track and the compiled video', async () => {
    const vid = uuidv4(); const compiled = `${trip}/compiled/${vid}_compiled.mp4`; const audioKey = `audio/${userId}/${uuidv4()}.mp3`;
    await getStorageProvider().save(compiled, Buffer.from('compiled-video'));
    await getStorageProvider().save(audioKey, Buffer.from('audio-bytes')); keys.push(audioKey);
    const now = new Date().toISOString(); const db = getDb();
    db.prepare(`INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, visibility, user_id, compiled_path, created_at)
      VALUES (?, ?, ?, 'video', 'video/mp4', 'v.mp4', 1, 'active', 'public', ?, ?, ?)`).run(vid, trip, `${trip}/originals/${vid}.mp4`, userId, compiled, now);
    const track = uuidv4();
    db.prepare(`INSERT INTO audio_tracks (id, user_id, title, file_path, format, duration, file_size, source, created_at) VALUES (?, ?, 'm', ?, 'mp3', 30, 11, 'upload', ?)`).run(track, userId, audioKey, now);
    const app = express(); app.use(express.json()); app.use('/api', applyAudioRouter);
    const res = await request(await listenLocal(app)).post(`/api/media/${vid}/apply-audio`).set('Authorization', `Bearer ${token}`).send({ audioTrackId: track });
    expect(res.status).toBe(200);
    expect(stored(compiled)).toBe(true);
    expect(stored(audioKey)).toBe(true);
    fs.rmSync(path.join(UPLOADS, 'audio', userId), { recursive: true, force: true });
  });

  it('a real temp copy (S3-like provider) is still removed by TempPathCache', async () => {
    const { getTempDir } = await import('../helpers/tempDir');
    fs.mkdirSync(getTempDir(), { recursive: true });
    const copy = path.join(getTempDir(), `s3-keep-test-${uuidv4()}.jpg`);
    const remote = { downloadToTemp: async () => { fs.writeFileSync(copy, 'x'); return copy; } };
    const cache = new TempPathCache(remote as never);
    await cache.get('t/originals/x.jpg');
    cache.cleanup();
    expect(fs.existsSync(copy)).toBe(false);
  });
});
