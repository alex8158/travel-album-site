import sharp from 'sharp';
import { getDb } from '../database';
import { NOT_USER_KEPT_SQL } from './userKeeps';
import { getStorageProvider } from '../storage/factory';
import { deleteMediaItemFromDb } from '../helpers/deleteMediaItem';
import { computeMLQuality, isMLServiceAvailable } from './mlQualityService';
import { PROCESS_THRESHOLDS } from './dedupThresholds';
import type { BlurAssessment } from './pipeline/types';

/**
 * Laplacian convolution kernel for sharpness detection.
 * Higher variance of the convolved result = sharper image.
 */
const LAPLACIAN_KERNEL = {
  width: 3,
  height: 3,
  kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0],
};

/**
 * Thresholds for the Python analyze.py blur score (passed to the Python analyzer only).
 * The Node blur score below has its own scale; its thresholds live in
 * PROCESS_THRESHOLDS.blurThreshold / clearThreshold (env BLUR_THRESHOLD / CLEAR_THRESHOLD).
 */
export const DEFAULT_BLUR_THRESHOLD = 15;   // Python scale: < 15 → blurry
export const DEFAULT_CLEAR_THRESHOLD = 50;  // Python scale: >= 50 → clear, 15~50 → suspect
export type BlurStatus = 'clear' | 'suspect' | 'blurry';
export interface BlurDetectOptions {
  blurThreshold?: number;   // default PROCESS_THRESHOLDS.blurThreshold — score < blurThreshold = blurry
  clearThreshold?: number;  // default PROCESS_THRESHOLDS.clearThreshold — score >= clearThreshold = clear
}
export interface BlurResult {
  mediaId: string;
  sharpnessScore: number;
  blurStatus: BlurStatus;
}
export interface BlurDeleteLog {
  mediaId: string;
  filename: string;
  sharpnessScore: number;
  reason: string;
  deletedAt: string;
}
export interface BlurDetectResult {
  blurryCount: number;
  suspectCount: number;
  deleteLogs: BlurDeleteLog[];
  results: BlurResult[];
}
/**
 * Plain Laplacian variance over the whole image at its own resolution.
 * Used for video frames (videoAnalyzer) whose thresholds are on this scale.
 * Photos use computeBlurScore instead.
 *
 * There is deliberately no CLAHE step: in sharp 0.33.5 / libvips 8.15.3 the
 * CLAHE + convolve pipeline always failed (hist_local needs uchar input) and
 * the old code silently fell back to this plain Laplacian, so dropping it keeps
 * today's numbers while making the algorithm the same on every libvips build.
 */
export async function computeSharpness(imagePath: string): Promise<number> {
  const { data, info } = await sharp(imagePath, { failOn: 'none' })
    .grayscale()
    .convolve(LAPLACIAN_KERNEL)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixelCount = info.width * info.height;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < pixelCount; i++) {
    const v = data[i];
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / pixelCount;
  return sumSq / pixelCount - mean * mean;
}
/** Long edge (px) the photo is scaled down to before the blur score is computed. */
export const BLUR_ANALYSIS_LONG_EDGE = 1024;
/** The frame is split into BLUR_TILE_GRID × BLUR_TILE_GRID tiles; the sharpest tile is the score. */
export const BLUR_TILE_GRID = 3;
/**
 * Variance of the signed Laplacian of each tile of an 8-bit grey image.
 * The Laplacian is computed exactly in JS (no clipping of negative or large
 * responses, unlike an 8-bit convolve). Border pixels are skipped.
 */
export function tileLaplacianVariances(grey: Uint8Array, width: number, height: number, grid = BLUR_TILE_GRID): number[] {
  const tw = Math.floor(width / grid);
  const th = Math.floor(height / grid);
  const out: number[] = [];
  for (let ty = 0; ty < grid; ty++) {
    for (let tx = 0; tx < grid; tx++) {
      const y0 = Math.max(1, ty * th);
      const y1 = Math.min(height - 1, ty === grid - 1 ? height : (ty + 1) * th);
      const x0 = Math.max(1, tx * tw);
      const x1 = Math.min(width - 1, tx === grid - 1 ? width : (tx + 1) * tw);
      let sum = 0;
      let sumSq = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const i = row + x;
          const v = grey[i - 1] + grey[i + 1] + grey[i - width] + grey[i + width] - 4 * grey[i];
          sum += v;
          sumSq += v * v;
          n++;
        }
      }
      if (n === 0) { out.push(0); continue; }
      const mean = sum / n;
      out.push(sumSq / n - mean * mean);
    }
  }
  return out;
}
/**
 * Blur score of a photo (higher = sharper):
 *   1. scale down to a long edge of BLUR_ANALYSIS_LONG_EDGE px (never enlarged),
 *      so the score does not depend on the camera's megapixels or sensor noise;
 *   2. grey, exact signed Laplacian;
 *   3. score = variance of the sharpest of the 3×3 tiles, so a sharp subject
 *      next to empty water or sky is not penalised.
 * Thresholds: PROCESS_THRESHOLDS.blurThreshold / clearThreshold.
 */
export async function computeBlurScore(imagePath: string): Promise<number> {
  const { data, info } = await sharp(imagePath, { failOn: 'none' })
    .resize(BLUR_ANALYSIS_LONG_EDGE, BLUR_ANALYSIS_LONG_EDGE, { fit: 'inside', withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1) {
    throw new Error(`computeBlurScore: expected 1 grey channel, got ${info.channels}`);
  }
  if (info.width < 3 * BLUR_TILE_GRID || info.height < 3 * BLUR_TILE_GRID) {
    throw new Error(`computeBlurScore: image too small (${info.width}x${info.height})`);
  }
  return Math.max(...tileLaplacianVariances(data, info.width, info.height));
}
/**
 * Classify blur status based on sharpness variance and dual thresholds.
 * sharpnessScore < blurThreshold → blurry
 * sharpnessScore >= clearThreshold → clear
 * in between → suspect
 */
export function classifyBlur(
  variance: number,
  blurThreshold: number,
  clearThreshold?: number
): BlurStatus {
  if (variance < blurThreshold) return 'blurry';
  if (clearThreshold !== undefined && variance < clearThreshold) return 'suspect';
  return 'clear';
}

/**
 * Dual-condition blur classification using Laplacian + MUSIQ IQA.
 * Only marks as blurry when BOTH conditions are met:
 * - Laplacian variance < blurThreshold (traditional blur indicator)
 * - MUSIQ score < musiqBlurThreshold (ML quality indicator)
 *
 * This prevents dark/night/underwater images from being falsely classified as blurry.
 * Falls back to single-condition (Laplacian only) when ML service is unavailable.
 */
export async function classifyBlurDual(
  imagePath: string,
  blurThreshold: number,
  clearThreshold: number,
  musiqBlurThreshold = 30  // MUSIQ score below 30 = likely genuinely bad quality
): Promise<{ blurStatus: BlurStatus; sharpnessScore: number; musiqScore: number | null }> {
  const sharpnessScore = await computeBlurScore(imagePath);

  // If clearly sharp by Laplacian, no need for ML check
  if (sharpnessScore >= clearThreshold) {
    return { blurStatus: 'clear', sharpnessScore, musiqScore: null };
  }

  // If Laplacian says suspect or blurry, try ML confirmation
  const mlAvailable = await isMLServiceAvailable();
  const effectiveMusiqThreshold = parseFloat(process.env.MUSIQ_BLUR_THRESHOLD ?? String(musiqBlurThreshold));
  if (mlAvailable && sharpnessScore < blurThreshold) {
    try {
      const mlResult = await computeMLQuality(imagePath);
      const musiqScore = mlResult.musiq_score;

      if (musiqScore != null) {
        // Dual condition: both Laplacian AND MUSIQ must agree it's bad
        if (musiqScore < effectiveMusiqThreshold) {
          return { blurStatus: 'blurry', sharpnessScore, musiqScore };
        } else {
          // Laplacian says blurry but MUSIQ says acceptable — mark as suspect, not blurry
          return { blurStatus: 'suspect', sharpnessScore, musiqScore };
        }
      }
    } catch (err) {
      console.warn(`[blurDetector] ML quality check failed, using Laplacian only: ${err}`);
    }
  }

  // Fallback: single-condition classification
  const blurStatus = classifyBlur(sharpnessScore, blurThreshold, clearThreshold);
  return { blurStatus, sharpnessScore, musiqScore: null };
}

/**
 * Pure CPU blur assessment with computeBlurScore (MUSIQ is NOT used for blur deletion).
 *   score < blurThreshold                  → blurry (obvious blur, auto-trashed by the pipeline)
 *   blurThreshold <= score < clearThreshold → suspect (kept; the AI review judges it)
 *   score >= clearThreshold                → clear
 */
export async function assessBlur(
  imagePath: string,
  blurThreshold = PROCESS_THRESHOLDS.blurThreshold,
  clearThreshold = PROCESS_THRESHOLDS.clearThreshold,
): Promise<BlurAssessment> {
  try {
    const score = await computeBlurScore(imagePath);
    const blurStatus: BlurStatus = score < blurThreshold ? 'blurry'
      : score < clearThreshold ? 'suspect'
      : 'clear';
    return {
      sharpnessScore: score,
      blurStatus,
      source: 'node',
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      blurStatus: 'suspect',
      sharpnessScore: null,
      source: 'node',
      error: errorMessage,
    };
  }
}
interface MediaItemRow {
  id: string;
  file_path: string;
  original_filename: string;
  processing_error: string | null;
}

/**
 * Detect blurry images in a trip using dual-threshold three-tier classification
 * (assessBlur; thresholds default to PROCESS_THRESHOLDS).
 *
 * - score < blurThreshold → blurry → trashed
 * - blurThreshold <= score < clearThreshold → suspect → active, marked
 * - score >= clearThreshold → clear
 *
 * On computation error: blur_status = 'suspect', processing_error appended.
 */
export async function detectBlurry(
  tripId: string,
  options?: BlurDetectOptions
): Promise<BlurDetectResult> {
  const blurThreshold = options?.blurThreshold ?? PROCESS_THRESHOLDS.blurThreshold;
  const clearThreshold = options?.clearThreshold ?? PROCESS_THRESHOLDS.clearThreshold;

  const db = getDb();
  const storageProvider = getStorageProvider();

  const rows = db.prepare(
    "SELECT id, file_path, original_filename, processing_error FROM media_items WHERE trip_id = ? AND status = 'active' AND media_type = 'image'"
  ).all(tripId) as MediaItemRow[];

  const deleteTagsStmt = db.prepare('DELETE FROM media_tags WHERE media_id = ?');
  const updateStmt = db.prepare(
    'UPDATE media_items SET sharpness_score = ?, blur_status = ? WHERE id = ?'
  );
  const errorStmt = db.prepare(
    'UPDATE media_items SET sharpness_score = NULL, blur_status = ?, processing_error = ? WHERE id = ?'
  );

  const results: BlurResult[] = [];
  const deleteLogs: BlurDeleteLog[] = [];
  let blurryCount = 0;
  let suspectCount = 0;

  for (const row of rows) {
    let sharpnessScore: number;
    let blurStatus: BlurStatus;

    try {
      const localPath = await storageProvider.downloadToTemp(row.file_path);

      // Node blur score (no MUSIQ dependency for deletion)
      const assessment = await assessBlur(localPath, blurThreshold, clearThreshold);
      sharpnessScore = assessment.sharpnessScore ?? 0;
      blurStatus = assessment.blurStatus;

      if (blurStatus === 'blurry') {
        // Only trash clearly blurry images
        const trashed = db.prepare(
          `UPDATE media_items SET status = 'trashed', trashed_reason = 'blur', sharpness_score = ?, blur_status = ? WHERE id = ? AND ${NOT_USER_KEPT_SQL}`
        ).run(sharpnessScore, blurStatus, row.id).changes > 0;
        if (!trashed) {
          // restored by the user (trash-zone 需求 1): keep it, record the measurement
          updateStmt.run(sharpnessScore, blurStatus, row.id);
          results.push({ mediaId: row.id, sharpnessScore, blurStatus });
          continue;
        }

        deleteLogs.push({
          mediaId: row.id,
          filename: row.original_filename,
          sharpnessScore,
          reason: `sharpness score ${sharpnessScore} below blur threshold ${blurThreshold}`,
          deletedAt: new Date().toISOString(),
        });
        blurryCount++;
      } else if (blurStatus === 'suspect') {
        // Suspect: keep active, just mark
        updateStmt.run(sharpnessScore, blurStatus, row.id);
        suspectCount++;
      } else {
        updateStmt.run(sharpnessScore, blurStatus, row.id);
      }
    } catch (err) {
      // On error: classify as suspect, append to processing_error
      blurStatus = 'suspect';
      sharpnessScore = 0;
      const errorMsg = err instanceof Error ? err.message : String(err);
      const prefixedError = `[blurDetect] ${errorMsg}`;

      // Append to existing processing_error with newline separator
      const existingError = row.processing_error;
      const newError = existingError
        ? `${existingError}\n${prefixedError}`
        : prefixedError;

      errorStmt.run('suspect', newError, row.id);
      suspectCount++;
    }

    results.push({
      mediaId: row.id,
      sharpnessScore,
      blurStatus,
    });
  }

  return { blurryCount, suspectCount, deleteLogs, results };
}

// ---------------------------------------------------------------------------
// Apply Bedrock blur result to database
// ---------------------------------------------------------------------------

/**
 * Update a media item's blur status based on Bedrock analysis result.
 * - blurry → status='trashed', trashed_reason='blur', blur_status='blurry'
 * - clear  → blur_status='clear' (status remains unchanged)
 */
export function applyBlurResult(mediaId: string, blurStatus: 'clear' | 'blurry'): void {
  const db = getDb();
  if (blurStatus === 'blurry') {
    const trashed = db.prepare(
      `UPDATE media_items SET status = 'trashed', trashed_reason = 'blur', blur_status = 'blurry' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`
    ).run(mediaId).changes > 0;
    // restored by the user (trash-zone 需求 1): keep it, record the measurement
    if (!trashed) db.prepare("UPDATE media_items SET blur_status = 'blurry' WHERE id = ?").run(mediaId);
  } else {
    db.prepare(
      "UPDATE media_items SET blur_status = 'clear' WHERE id = ?"
    ).run(mediaId);
  }
}
