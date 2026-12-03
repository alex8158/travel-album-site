/**
 * H-6: thumbnail generation for the same media by more than one process sharing TEMP_DIR (pm2 workers, a second
 * container on the same volume). The in-process de-duplication in routes/mediaServing.ts does not reach across
 * processes, so concurrent calls of the generator itself stand in for them here.
 *
 * Before the fix, temp files were named after the output only (`<id>_thumb_frame.jpg`, `<id>_thumb.webp`), so one
 * call deleted or overwrote the other's frame and failed ("Input file is missing", ENOENT). A two-process run with
 * the built server failed 16 of 64 owner requests with 404 THUMBNAIL_FAILED
 * (travel-album-acceptance/…/round41-continuous/h6/).
 *
 * REAL ffmpeg and sharp. A missing binary FAILS this file unless ALLOW_MISSING_FFMPEG=1 is set explicitly.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import sharp from 'sharp';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { randomUUID } from 'crypto';
import { generateThumbnail, generateVideoThumbnail } from './thumbnailGenerator';
import { getTempDir } from '../helpers/tempDir';

function hasFfmpeg(): boolean {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
const FFMPEG = hasFfmpeg();
const allowMissing = process.env.ALLOW_MISSING_FFMPEG === '1';
const UPLOADS = path.resolve(__dirname, '..', '..', 'uploads');
const CALLS = 6;

describe.skipIf(!FFMPEG && allowMissing)('H-6: concurrent thumbnail generation for one media (shared TEMP_DIR)', () => {
  const tripId = `h6-${randomUUID()}`;
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h6-src-'));
  const video = path.join(srcDir, 'v.mp4');
  const image = path.join(srcDir, 'i.jpg');

  beforeAll(async () => {
    if (!FFMPEG) throw new Error('ffmpeg not found: this real-ffmpeg test must run (set ALLOW_MISSING_FFMPEG=1 to skip explicitly)');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=1280x720:rate=30', '-pix_fmt', 'yuv420p', video], { stdio: 'pipe' });
    await sharp({ create: { width: 3000, height: 2000, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toFile(image);
  });
  afterAll(() => {
    fs.rmSync(path.join(UPLOADS, tripId), { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  async function expectValidWebp(rel: string): Promise<void> {
    const meta = await sharp(path.join(UPLOADS, rel)).metadata();
    expect(meta.format).toBe('webp');
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(400);
  }
  function leftovers(id: string): string[] {
    return fs.existsSync(getTempDir()) ? fs.readdirSync(getTempDir()).filter((f) => f.startsWith(id)) : [];
  }

  it('video: every concurrent call succeeds, writes the same key, and leaves no temp files', async () => {
    const id = randomUUID();
    const results = await Promise.allSettled(Array.from({ length: CALLS }, () => generateVideoThumbnail(video, tripId, id)));
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    expect(new Set(results.map((r) => (r as PromiseFulfilledResult<string>).value))).toEqual(new Set([`${tripId}/thumbnails/${id}_thumb.webp`]));
    await expectValidWebp(`${tripId}/thumbnails/${id}_thumb.webp`);
    expect(leftovers(id)).toEqual([]);
  });

  it('video with an explicit output key (12g version key): same guarantees', async () => {
    const id = randomUUID();
    const key = `${tripId}/thumbnails/${id}_thumb_v123.webp`;
    const results = await Promise.allSettled(Array.from({ length: CALLS }, () => generateVideoThumbnail(video, tripId, id, key)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    await expectValidWebp(key);
    expect(leftovers(id)).toEqual([]);
  });

  it('image: every concurrent call succeeds and leaves no temp files', async () => {
    const id = randomUUID();
    // More calls than for video: sharp alone is fast, so the old shared temp name collided less reliably with 6.
    const results = await Promise.allSettled(Array.from({ length: CALLS * 3 }, () => generateThumbnail(image, tripId, id)));
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    await expectValidWebp(`${tripId}/thumbnails/${id}_thumb.webp`);
    expect(leftovers(id)).toEqual([]);
  });
});
