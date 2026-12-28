/**
 * AI Final Review (smart-curation Phase 2)
 *
 * Runs after `runSmartCuration` (Phase 1). Phase 1 collapses similarity-based
 * burst/duplicate groups; this stage then asks the VLM to make a per-photo
 * keep/trash decision on **every** still-active photo. This is what catches:
 *
 *   - Blurry / out-of-focus shots that the rule-based blur stage missed
 *   - Subjects severely cut off, occluded, or back-turned
 *   - Severely over- or under-exposed shots (subject-level, not the global
 *     average the rule-based overexposure stage looks at)
 *   - Photos with no narrative or visual value for a slideshow
 *
 * Pipeline order:
 *   ... → smartCuration (Phase 1) → aiReview (Phase 2) → analyze → optimize → ...
 *
 * Failure / fallback policy
 * -------------------------
 * The user has explicitly asked for the **conservative** policy: when a batch
 * of N photos cannot be evaluated (VLM error, unparseable response, partial
 * download failure) the entire batch is **kept** rather than trashed. This
 * avoids ever deleting a photo we couldn't actually look at.
 *
 * Provider
 * --------
 * Uses the unified `vlmClient` module — the active VLM provider (Anthropic
 * Claude or DashScope qwen-vl-max) is selected via env at runtime and is
 * transparent to this stage.
 */

import { getDb } from '../../database';
import { NOT_USER_KEPT_SQL, loadUserKeptIds, logUserKeptOverride } from '../userKeeps';
import { getStorageProvider } from '../../storage/factory';
import { resizeForAnalysis } from '../bedrockClient';
import { writeDebugReport, type DebugReportGroupInput } from './debugReportWriter';
import { callVLM, isVLMAvailable } from './vlmClient';
import type {
  CurationCandidate,
  CurationDecision,
  TrashReason,
} from './smartCurationEngine';
import type { VLMCallStats } from '../pipeline/types';
import { recordVLMSuccess, recordVLMFailure, recordVLMSkippedStage } from '../pipeline/types';
import { applyVlmCategory, isRealCategory, type RealCategory } from '../categorySource';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface AIReviewResult {
  totalProcessed: number;
  totalKept: number;
  totalTrashed: number;
  vlmCallsMade: number;
  vlmCallsFailed: number;
  /** Photos kept unreviewed because their batch's VLM request timed out ("超时未审"). */
  timedOutCount: number;
  /** Photos kept unreviewed because their batch failed for another reason (error / unparseable). */
  failedUnreviewedCount: number;
  /** Batches where the VLM suggested trashing every photo; the best one was kept for review. */
  keptBestOfAllTrashCount: number;
  /** Categories the VLM returned / that were written (manual and classifier results win). */
  categoriesReturned: number;
  categoriesApplied: number;
  /** Reviewed photos whose reply had no valid category. */
  categoryMissingMediaIds: string[];
  /** Photos of batches that failed for another reason than a timeout. */
  failedUnreviewedMediaIds: string[];
  /** Media ids behind the counts above (for logs and the per-photo report). */
  timedOutMediaIds: string[];
  keptBestOfAllTrashMediaIds: string[];
  debugReportPath: string;
}

/** Per-batch outcome, also written as the batch's `groupType` in the debug report. */
export type ReviewBatchStatus =
  | 'reviewed'
  | 'reviewed_all_trash_kept_best'
  | 'not_reviewed_timeout'
  | 'not_reviewed_error';

export interface AIReviewOptions {
  onProgress?: (
    stage: string,
    status: 'start' | 'progress' | 'complete',
    detail?: string
  ) => void;
  /** Shared VLM call stats tracker — incremented in real-time during VLM calls. */
  vlmCallStats?: VLMCallStats;
  /** Shared temp path cache to avoid re-downloading images from storage. */
  tempCache?: import('../../helpers/tempPathCache').TempPathCache;
}

/** Trash reasons the VLM is allowed to emit during the review pass. */
const VALID_REVIEW_TRASH_REASONS: ReadonlySet<TrashReason> = new Set<TrashReason>([
  'blurry',
  'low_subject_quality',
  'low_aesthetic_quality',
  'low_video_value',
]);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Photos per VLM batch. */
const BATCH_SIZE = 5;

/** How many review batches to run in parallel against the VLM. */
const VLM_CONCURRENCY = 3;

/** Max in-flight image download/resize ops within a single batch. */
const PER_BATCH_IMAGE_CONCURRENCY = 5;

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface MediaRow {
  id: string;
  file_path: string;
  original_filename: string;
  file_size: number;
  width: number | null;
  height: number | null;
  sharpness_score: number | null;
  blur_status: string | null;
}

interface BatchDecision {
  /** Original index of the photo within `candidates` for traceability. */
  candidateIndex: number;
  decision: 'keep' | 'trash';
  reason: TrashReason | null;
  /** Optional 1–10 overall quality from the VLM; null when absent or invalid. */
  score?: number | null;
  /** Main-subject category from the VLM; null when absent or invalid (never fails the review). */
  category?: RealCategory | null;
}

// ---------------------------------------------------------------------------
// DB / candidates loading
// ---------------------------------------------------------------------------

/**
 * Active photos of the trip, plus the ids the local blur check marked `suspect`
 * (score between blurThreshold and clearThreshold): the review prompt asks the
 * VLM to check their sharpness closely.
 */
function loadActiveCandidates(tripId: string): { candidates: CurationCandidate[]; suspectIds: Set<string> } {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, file_path, original_filename, file_size, width, height, sharpness_score, blur_status
         FROM media_items
        WHERE trip_id = ?
          AND media_type = 'image'
          AND status = 'active'
        ORDER BY created_at ASC`
    )
    .all(tripId) as MediaRow[];
  const suspectIds = new Set(rows.filter((r) => r.blur_status === 'suspect').map((r) => r.id));
  const candidates = rows.map((r) => ({
    mediaId: r.id,
    filePath: r.file_path,
    originalFilename: r.original_filename,
    fileSize: r.file_size,
    width: r.width,
    height: r.height,
    sharpnessScore: r.sharpness_score,
  }));
  return { candidates, suspectIds };
}

/**
 * Apply trash decisions to the database in a single transaction. Mirrors
 * smartCurationEngine — only `status` and `trashed_reason` are touched so the
 * soft-delete invariant (file_path preserved) is honoured.
 */
function applyDecisions(decisions: CurationDecision[]): void {
  const trashed = decisions.filter((d) => d.decision === 'trash');
  if (trashed.length === 0) return;

  const db = getDb();
  const stmt = db.prepare(
    `UPDATE media_items
        SET status = 'trashed',
            trashed_reason = ?
      WHERE id = ? AND ${NOT_USER_KEPT_SQL}`
  );

  const apply = db.transaction(() => {
    for (const d of trashed) {
      stmt.run(d.reason, d.mediaId);
    }
  });
  apply();
}

// ---------------------------------------------------------------------------
// Concurrency helper (kept local so the module is self-contained)
// ---------------------------------------------------------------------------

async function mapInParallel<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function processInBatches<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      batch.map((item, j) => fn(item, i + j))
    );
    results.push(...settled);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/**
 * Build the per-photo review prompt. Each photo in the batch is judged
 * **independently** — there is no notion of "best of group" at this stage.
 *
 * Every kind of travel photo is judged as an ordinary travel photo of its own
 * subject (streets, games, sunsets, landscapes, people, food, underwater …).
 * There is no trash quota: keeping every photo of a batch is a valid answer.
 * Underwater colour-cast guidance is kept so dive shots aren't penalised.
 */
export function buildReviewPrompt(batchSize: number, suspectIndices: readonly number[] = []): string {
  const suspectBlock = suspectIndices.length === 0 ? '' : `
SHARPNESS CHECK: please check the sharpness of the photo(s) at index ${suspectIndices.join(', ')} with extra care. An automatic texture measure gave them a low score, but that measure is only a hint: it is also low for sharp photos with little fine texture (blue water, sand, smooth skin, wetsuits or animal surfaces, intentionally blurred background). Judge only the main subject: is it in focus, are its outlines clean (not soft or doubled), is there motion smear? Trash it as "blurry" only if one of these clearly fails; otherwise judge it like any other photo.
`;
  return `You are a photo editor helping a traveller pick photos for a travel album and slideshow. Remove only photos with a clear defect; keep the rest.

You are shown ${batchSize} photos. **Judge each photo INDEPENDENTLY, by what it actually shows.**

A travel album contains every kind of photo: street scenes, buildings, people, sports and games, beaches, sunsets and landscapes, food, animals, underwater and diving shots. Judge each photo as an ordinary travel photo of its own subject. A street view, a ball game or a sunset does not need a single close-up subject, and diving rules do not apply to land photos.

UNDERWATER/DIVING PHOTOS: blue/green colour cast and haze in the water are normal and are NOT a reason to trash. But an underwater photo needs a clear main subject: a creature, a diver, or one specific coral colony, sea fan or sponge that clearly stands out from its surroundings by its shape or colour. Rock or reef surfaces covered with algae, encrusting growth, rubble or sand are NOT a subject, even when they fill the frame: a frame that only shows rock, reef, coral rubble or sand is "low_video_value", and so is a frame where the only creature is too small or unclear to make out.
${suspectBlock}

═══════════════════════════════════════════════════════════════
TRASH a photo only when one of these is CLEARLY true:
═══════════════════════════════════════════════════════════════

"blurry": the main subject is out of focus, its outlines are soft or doubled, or it is smeared by motion. Blue water, plain sand, smooth surfaces, a blurred background or little fine texture are NOT signs of blur; slight water haze or grain is not enough either.

"low_subject_quality": the subject cannot be made out — a dark silhouette where detail was clearly intended, highlights blown to a featureless white blob, or most of the subject hidden or cut off (for example a finger or phone covering a large part of the frame).

"low_aesthetic_quality": an accidental-looking frame with no discernible subject or composition (camera pointed at the ground, badly tilted, a chaotic jumble with nothing to look at).

"low_video_value": a frame with nothing to look at at all (lens cover, pocket shot, plain sand or water with nothing in it). A wide landscape, sunset, beach, street or crowd scene IS a valid travel photo.

Apart from the rules above, when in doubt, KEEP. Keeping every photo in a batch is a perfectly good answer; there is no quota of photos to trash.

Give every photo a "score" from 1 (worst) to 10 (best) for its overall quality as a travel photo.

Also give every photo a "category" for its main subject — judge what the photographer meant to show, not the area or number of objects:
- "people": a person is the main subject (divers, swimmers, travellers, group photos). If a person and an animal are both main subjects of similar importance, choose "people". A hand, fin, other body part or diving gear that only appears by chance does not make a photo "people".
- "animal": an animal is the main subject (fish, nudibranchs, shrimp, crabs, octopus, sharks, any land animal), including a small macro subject. Close-ups of a single coral colony, bubble coral or coral polyps, and of sea anemones, feather stars (crinoids) or sponges are "animal". A diver's hand, fin or body part at the edge of the frame does not change this.
- "landscape": scenery — nature, cities, buildings, or underwater scenes such as a reef panorama, caves, a whole wreck, rocks or sand. An underwater frame without a clear animal subject is "landscape"; do not assume an animal just because the photo is underwater.
- "other": recognised content that is none of these (food, products, equipment, documents …).
The category never decides keep or trash.

RESPOND IN THIS EXACT JSON FORMAT (one entry per photo, ordered to match the input):
{
  "results": [
    {"index": 0, "decision": "keep", "score": 7, "category": "animal"},
    {"index": 1, "decision": "trash", "reason": "blurry", "score": 2, "category": "people"},
    ...
  ]
}

IMPORTANT:
- Indices are 0-based.
- Provide EXACTLY ${batchSize} entries, one per photo, in input order.
- "decision" MUST be either "keep" or "trash".
- "reason" is required when decision="trash" and must be one of: blurry, low_subject_quality, low_aesthetic_quality, low_video_value. Omit it for "keep".`;
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function extractJsonObjectString(text: string): string | null {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) {
    const inner = fenceMatch[1].trim();
    if (inner.startsWith('{')) return inner;
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return trimmed;

  const firstBrace = text.indexOf('{');
  if (firstBrace === -1) return null;
  let depth = 0;
  for (let i = firstBrace; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(firstBrace, i + 1);
    }
  }
  return null;
}

/**
 * Parse the VLM response into one decision per photo in the batch.
 *
 * Validation rules:
 *   - Top-level shape must be `{ "results": [...] }` with `batchSize` entries.
 *   - Every index in [0, batchSize) must appear exactly once.
 *   - decision is either "keep" or "trash"; "trash" requires a valid review-tier reason.
 *
 * Returns null on any validation failure so the caller applies the conservative
 * "keep entire batch" fallback.
 */
export function parseReviewResponse(
  responseText: string,
  batchSize: number
): BatchDecision[] | null {
  const jsonStr = extractJsonObjectString(responseText);
  if (!jsonStr) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(jsonStr);
  } catch {
    return null;
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const list = obj.results;
  if (!Array.isArray(list) || list.length !== batchSize) return null;

  const decisions: BatchDecision[] = new Array(batchSize);
  const seen = new Set<number>();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    const idx = e.index;
    const decision = e.decision;
    if (typeof idx !== 'number' || !Number.isInteger(idx)) return null;
    if (idx < 0 || idx >= batchSize) return null;
    if (seen.has(idx)) return null;
    seen.add(idx);

    if (decision !== 'keep' && decision !== 'trash') return null;
    const score =
      typeof e.score === 'number' && Number.isFinite(e.score) && e.score >= 1 && e.score <= 10
        ? e.score
        : null;
    // An invalid or missing category is ignored; it never invalidates the review.
    const category = isRealCategory(e.category) ? e.category : null;
    if (decision === 'keep') {
      decisions[idx] = { candidateIndex: idx, decision: 'keep', reason: null, score, category };
    } else {
      const reason = e.reason;
      if (typeof reason !== 'string') return null;
      if (!VALID_REVIEW_TRASH_REASONS.has(reason as TrashReason)) return null;
      decisions[idx] = {
        candidateIndex: idx,
        decision: 'trash',
        reason: reason as TrashReason,
        score,
        category,
      };
    }
  }

  if (seen.size !== batchSize) return null;
  return decisions;
}

// ---------------------------------------------------------------------------
// One-batch evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluate a single batch of candidates. On any failure (download, VLM call,
 * unparseable response) the function throws — the caller turns that into the
 * conservative "keep all in this batch" outcome.
 */
async function evaluateBatch(
  batch: CurationCandidate[],
  tempCache?: import('../../helpers/tempPathCache').TempPathCache,
  suspectIds: ReadonlySet<string> = new Set(),
): Promise<BatchDecision[]> {
  const storageProvider = getStorageProvider();

  const images = await mapInParallel(
    batch,
    PER_BATCH_IMAGE_CONCURRENCY,
    async (c) => {
      const localPath = tempCache
        ? await tempCache.get(c.filePath)
        : await storageProvider.downloadToTemp(c.filePath);
      const base64 = await resizeForAnalysis(localPath);
      return { base64, mediaType: 'image/jpeg' as const };
    }
  );

  const startedAt = Date.now();
  const response = await callVLM({
    images,
    prompt: buildReviewPrompt(
      batch.length,
      batch.flatMap((c, i) => (suspectIds.has(c.mediaId) ? [i] : [])),
    ),
    maxTokens: 2048,
  });

  console.log(
    `[aiReview] batch photos=${batch.length} suspect=${batch.filter((c) => suspectIds.has(c.mediaId)).length} ` +
    `ms=${Date.now() - startedAt} inputTokens=${response.usage?.inputTokens ?? 'n/a'} outputTokens=${response.usage?.outputTokens ?? 'n/a'}`
  );
  const parsed = parseReviewResponse(response.text, batch.length);
  if (!parsed) {
    throw new Error(
      `aiReview: failed to parse VLM response (provider=${response.provider} ` +
        `model=${response.model} batchSize=${batch.length}): ${response.text.slice(0, 200)}`
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Whole-batch trash guard
// ---------------------------------------------------------------------------

/**
 * When the VLM suggests trashing EVERY photo of a batch with 2+ photos, return
 * the index (within the batch) of the photo to keep for review: highest VLM
 * score, then highest local blur score, then the earliest photo. Returns null
 * when at least one photo is already kept (or the batch has one photo).
 */
export function pickKeepForAllTrashBatch(
  batch: CurationCandidate[],
  decisions: BatchDecision[],
): number | null {
  if (batch.length < 2 || decisions.length !== batch.length) return null;
  if (!decisions.every((d) => d.decision === 'trash')) return null;
  let best = 0;
  const key = (i: number): [number, number] => {
    const d = decisions.find((x) => x.candidateIndex === i);
    return [d?.score ?? -1, batch[i].sharpnessScore ?? -1];
  };
  for (let i = 1; i < batch.length; i++) {
    const [s, q] = key(i);
    const [bs, bq] = key(best);
    if (s > bs || (s === bs && q > bq)) best = i;
  }
  return best;
}

function isTimeoutMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return lower.includes('timeout') || lower.includes('timed out');
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Run the AI final-review pass on every active photo for the trip.
 *
 * Behaviour:
 *   - When DASHSCOPE_API_KEY is missing, the stage is a no-op (every photo
 *     stays as-is).
 *   - Photos are split into fixed-size batches; up to VLM_CONCURRENCY batches
 *     run in parallel.
 *   - On any per-batch failure, the conservative fallback keeps every photo
 *     in that batch (no trash decisions emitted) and increments
 *     `vlmCallsFailed` for observability.
 *   - Every successful trash decision is persisted as `status='trashed'` plus
 *     the VLM-supplied trash reason. `file_path` is preserved.
 *   - A debug report (same shape as Phase 1's) is written to
 *     `data/debug/ai-review-{tripId}-{ts}.json`.
 */
export async function runAIReview(
  tripId: string,
  options?: AIReviewOptions
): Promise<AIReviewResult> {
  const onProgress = options?.onProgress ?? (() => {});
  const vlmTracker = options?.vlmCallStats ?? null;
  const sharedTempCache = options?.tempCache ?? undefined;

  onProgress('aiReview', 'start');

  const { candidates, suspectIds } = loadActiveCandidates(tripId);
  // Photos the user restored are reviewed and classified as usual, but a trash verdict
  // about them is ignored (trash-zone 需求 1, ruling D6).
  const userKept = loadUserKeptIds(getDb(), tripId);
  const userKeptOverridden: string[] = [];

  if (candidates.length === 0) {
    if (vlmTracker) recordVLMSkippedStage(vlmTracker, 'aiReview');
    onProgress('aiReview', 'complete', '0 photos');
    return {
      totalProcessed: 0,
      totalKept: 0,
      totalTrashed: 0,
      vlmCallsMade: 0,
      vlmCallsFailed: 0,
      timedOutCount: 0,
      failedUnreviewedCount: 0,
      keptBestOfAllTrashCount: 0,
      categoriesReturned: 0,
      categoriesApplied: 0,
      categoryMissingMediaIds: [],
      failedUnreviewedMediaIds: [],
      timedOutMediaIds: [],
      keptBestOfAllTrashMediaIds: [],
      debugReportPath: '',
    };
  }

  // No-op when no VLM provider is configured — the user explicitly asked for
  // the conservative policy and we cannot evaluate without a model.
  if (!isVLMAvailable()) {
    console.warn('[aiReview] No VLM provider configured — skipping AI review');
    if (vlmTracker) recordVLMSkippedStage(vlmTracker, 'aiReview');
    onProgress('aiReview', 'complete', 'skipped: no VLM provider');
    return {
      totalProcessed: candidates.length,
      totalKept: candidates.length,
      totalTrashed: 0,
      vlmCallsMade: 0,
      vlmCallsFailed: 0,
      timedOutCount: 0,
      failedUnreviewedCount: 0,
      keptBestOfAllTrashCount: 0,
      categoriesReturned: 0,
      categoriesApplied: 0,
      categoryMissingMediaIds: [],
      failedUnreviewedMediaIds: [],
      timedOutMediaIds: [],
      keptBestOfAllTrashMediaIds: [],
      debugReportPath: '',
    };
  }

  const filenameByMediaId = new Map<string, string>();
  for (const c of candidates) filenameByMediaId.set(c.mediaId, c.originalFilename);

  // Partition candidates into fixed-size batches.
  const batches: CurationCandidate[][] = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    batches.push(candidates.slice(i, i + BATCH_SIZE));
  }

  let vlmCallsMade = 0;
  let vlmCallsFailed = 0;
  let processedBatches = 0;
  const totalBatches = batches.length;

  // Run the batches with concurrency limit. Each settled result is either a
  // BatchDecision[] (success) or an error reason (fallback to keep all).
  const settled = await processInBatches(batches, VLM_CONCURRENCY, async (batch) => {
    const result = await evaluateBatch(batch, sharedTempCache, suspectIds);
    return result;
  });

  // Build CurationDecisions per photo. The decisions array stays ordered to
  // match `candidates`.
  const decisions: CurationDecision[] = [];
  const vlmCategories: Array<{ mediaId: string; category: RealCategory }> = [];
  const categoryMissingMediaIds: string[] = [];
  const batchStatuses: ReviewBatchStatus[] = [];
  const timedOutMediaIds: string[] = [];
  const keptBestOfAllTrashMediaIds: string[] = [];
  let failedUnreviewedCount = 0;
  const failedUnreviewedMediaIds: string[] = [];
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const baseIndex = b * BATCH_SIZE;
    const result = settled[b];

    let batchDecisions: BatchDecision[];
    if (result.status === 'fulfilled') {
      vlmCallsMade++;
      if (vlmTracker) recordVLMSuccess(vlmTracker, 'aiReview');
      batchDecisions = result.value;
      batchStatuses[b] = 'reviewed';
      // No whole-batch wipe-outs: keep the best photo for review instead.
      const keepIdx = pickKeepForAllTrashBatch(batch, batchDecisions);
      if (keepIdx !== null) {
        batchDecisions = batchDecisions.map((d) =>
          d.candidateIndex === keepIdx ? { ...d, decision: 'keep' as const, reason: null } : d
        );
        batchStatuses[b] = 'reviewed_all_trash_kept_best';
        keptBestOfAllTrashMediaIds.push(batch[keepIdx].mediaId);
        console.log(
          `[aiReview] Batch ${b + 1}/${totalBatches}: VLM suggested trashing all ${batch.length} photos; ` +
          `kept the best one for review (mediaId=${batch[keepIdx].mediaId})`
        );
      }
    } else {
      vlmCallsFailed++;
      const msg =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      const timedOut = !msg.toLowerCase().includes('parse') && isTimeoutMessage(msg);
      batchStatuses[b] = timedOut ? 'not_reviewed_timeout' : 'not_reviewed_error';
      if (timedOut) timedOutMediaIds.push(...batch.map((c) => c.mediaId));
      else { failedUnreviewedCount += batch.length; failedUnreviewedMediaIds.push(...batch.map((c) => c.mediaId)); }
      // Categorize failure for the shared tracker
      if (vlmTracker) {
        const lower = msg.toLowerCase();
        if (lower.includes('parse') || lower.includes('failed to parse')) {
          recordVLMFailure(vlmTracker, 'aiReview', 'parse');
        } else if (lower.includes('timeout') || lower.includes('timed out')) {
          recordVLMFailure(vlmTracker, 'aiReview', 'timeout');
        } else if (
          lower.includes('401') || lower.includes('403') ||
          lower.includes('authentication') || lower.includes('unauthorized')
        ) {
          recordVLMFailure(vlmTracker, 'aiReview', 'auth');
        } else {
          recordVLMFailure(vlmTracker, 'aiReview', 'other');
        }
      }
      console.warn(
        `[aiReview] Batch ${b + 1}/${totalBatches} ${timedOut ? 'timed out' : 'failed'}, ` +
        `keeping all ${batch.length} photos unreviewed: ${msg}`
      );
      // Conservative fallback — keep every photo in the batch.
      batchDecisions = batch.map((_, i) => ({
        candidateIndex: i,
        decision: 'keep' as const,
        reason: null,
      }));
    }

    for (const d of batchDecisions) {
      const candidate = batch[d.candidateIndex];
      if (result.status === 'fulfilled') {
        if (d.category) vlmCategories.push({ mediaId: candidate.mediaId, category: d.category });
        else categoryMissingMediaIds.push(candidate.mediaId);
      }
      const overridden = d.decision === 'trash' && userKept.has(candidate.mediaId);
      if (overridden) userKeptOverridden.push(candidate.mediaId);
      decisions.push({
        mediaId: candidate.mediaId,
        decision: overridden ? 'keep' : d.decision,
        reason: overridden ? null : d.reason,
        // The review pass does not work on similarity groups; populate the
        // group fields with sentinel values that match the existing
        // CurationDecision contract.
        groupId: `review-batch-${b + 1}`,
        groupType: 'ungrouped',
        similaritySource: null,
        similarityScore: null,
      });
    }

    processedBatches++;
    onProgress(
      'aiReview',
      'progress',
      `${processedBatches}/${totalBatches} batches (idx ${baseIndex}-${baseIndex + batch.length - 1})`
    );
  }

  logUserKeptOverride('ai_review', tripId, userKept.size, userKeptOverridden);
  // Persist the trash decisions atomically — same pattern as Phase 1.
  applyDecisions(decisions);

  // Categories from the same reply (manual and CLIP / Rekognition categories win).
  let categoriesApplied = 0;
  if (vlmCategories.length > 0) {
    const db = getDb();
    db.transaction(() => {
      for (const c of vlmCategories) if (applyVlmCategory(db, c.mediaId, c.category)) categoriesApplied++;
    })();
  }
  console.log(
    `[aiReview] trip=${tripId} categories: ${vlmCategories.length} returned, ${categoriesApplied} applied, ` +
    `${vlmCategories.length - categoriesApplied} kept (manual or classifier), ${categoryMissingMediaIds.length} missing in reply`
  );

  // Debug report (uses the same writer as Phase 1; the
  // `groupId='review-batch-N'` lets you tell them apart in the report).
  // groupType carries the batch outcome (reviewed / timed out / …) so the
  // report shows which photos the VLM actually looked at.
  const groupSummaries: DebugReportGroupInput[] = batches.map((b, i) => ({
    groupId: `review-batch-${i + 1}`,
    groupType: batchStatuses[i] ?? 'not_reviewed_error',
    candidateCount: b.length,
  }));

  let debugReportPath = '';
  try {
    debugReportPath = await writeDebugReport(
      tripId,
      decisions,
      groupSummaries,
      filenameByMediaId,
      'ai-review'
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[aiReview] Failed to write debug report: ${msg}`);
  }

  const totalProcessed = decisions.length;
  const totalKept = decisions.filter((d) => d.decision === 'keep').length;
  const totalTrashed = totalProcessed - totalKept;

  const timedOutCount = timedOutMediaIds.length;
  console.log(
    `[aiReview] trip=${tripId} processed=${totalProcessed} trashed=${totalTrashed} kept=${totalKept} ` +
    `timedOutUnreviewed=${timedOutCount} failedUnreviewed=${failedUnreviewedCount} ` +
    `keptBestOfAllTrash=${keptBestOfAllTrashMediaIds.length}`
  );
  onProgress(
    'aiReview',
    'complete',
    `${totalTrashed} trashed / ${totalProcessed} processed` +
      (timedOutCount > 0 ? ` / ${timedOutCount} 超时未审` : '')
  );
  return {
    totalProcessed,
    totalKept,
    totalTrashed,
    vlmCallsMade,
    vlmCallsFailed,
    timedOutCount,
    failedUnreviewedCount,
    keptBestOfAllTrashCount: keptBestOfAllTrashMediaIds.length,
    categoriesReturned: vlmCategories.length,
    categoriesApplied,
    categoryMissingMediaIds,
    failedUnreviewedMediaIds,
    timedOutMediaIds,
    keptBestOfAllTrashMediaIds,
    debugReportPath,
  };
}
