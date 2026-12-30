/**
 * Scene Dedup (smart-curation final stage)
 *
 * Replaces the old aiFinalDedup with a smarter batching strategy. Instead of
 * fixed-size batches that can split a near-duplicate pair across the boundary,
 * sceneDedup looks at DINOv2 cosine similarity across the boundary and
 * **merges** photos into the current batch when they look like the same scene
 * as the last photo in the batch. Result: same-scene burst sequences stay
 * together no matter where the cut would have fallen.
 *
 * Pipeline order (after this refactor):
 *   ... → blur → overexposure → dedup → reduce → write
 *       → aiReview      (Phase 2: per-photo quality)
 *       → sceneDedup    (final: cross-photo redundancy with smart batching)
 *       → analyze → optimize → ...
 *
 * Failure / fallback policy
 * -------------------------
 * Same as the previous AI passes: when a batch's VLM call cannot produce a
 * parseable response (timeout, 4xx, malformed JSON, partial download
 * failure), every photo in that batch is **kept**. We never delete a photo
 * we did not actually evaluate.
 *
 * Boundary merging
 * ----------------
 * After aiReview the trip typically has 25-50 photos. We aim for ~25 per
 * VLM call to keep attention focused. At each boundary we look at:
 *
 *   sim(batch[end - 1], next[0])  // last of current vs first of next
 *   sim(batch[end - 1], next[1])  // last of current vs second of next
 *
 * If either is ≥ BOUNDARY_THRESHOLD (default 0.75), the next photo is
 * absorbed into the current batch and we re-test against the new boundary,
 * up to MAX_BATCH (default 30) photos. This keeps tight burst sequences
 * intact without ever producing a runaway batch.
 *
 * If the ML embedding service is unavailable, we degrade to fixed-size
 * batches without merging — all the rest of the pipeline behaves the same.
 */

import { getDb } from '../../database';
import { NOT_USER_KEPT_SQL, loadUserKeptIds, logUserKeptOverride } from '../userKeeps';
import { recordTrashLink, trashWithRelation, type TrashLinkStage } from '../trashLinks';
import { getStorageProvider } from '../../storage/factory';
import { resizeForAnalysis } from '../bedrockClient';
import { computeHash, computePHash, hammingDistance } from '../dedupEngine';
import { writeDebugReport, type DebugReportGroupInput } from './debugReportWriter';
import { callVLM, isVLMAvailable } from './vlmClient';
import {
  extractEmbeddings,
  isMLServiceAvailable,
} from '../mlQualityService';
import type {
  CurationCandidate,
  CurationDecision,
  TrashReason,
} from './smartCurationEngine';
import type { VLMCallStats } from '../pipeline/types';
import { recordVLMSuccess, recordVLMFailure, recordVLMSkippedStage } from '../pipeline/types';

/**
 * Mirrors the (non-exported) EmbeddingResult type from mlQualityService.
 * We use only `embedding` here, but keep the full shape for clarity at the
 * call site.
 */
interface EmbeddingResultShape {
  path: string;
  embedding: number[] | null;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SceneDedupResult {
  totalProcessed: number;
  totalKept: number;
  totalTrashed: number;
  vlmCallsMade: number;
  vlmCallsFailed: number;
  /** Number of batches produced after boundary-merging. */
  batchesProcessed: number;
  /** True when ML embeddings were available; false means we ran without smart merging. */
  embeddingsUsed: boolean;
  /**
   * Scene representatives (see sceneGuard.ts): photos the VLM kept in a judged batch
   * or sub-batch, plus photos that were alone in their batch or half (their own scene).
   */
  sceneKeptIds: string[];
  /**
   * Photos whose scene could not be judged (request failed even after the split retry,
   * or a non-timeout failure). They stay active and must be protected by later stages.
   */
  sceneUnjudgedIds: string[];
  /** Second pass over the survivors across batch and split boundaries (see runSeamReview). */
  seamReview?: SeamReviewStats;
  debugReportPath: string;
}
/** Counters of the seam review (second pass), for logs and the pipeline summary. */
export interface SeamReviewStats {
  /** Windows sent to the VLM (each holds at least one pair the first pass never compared). */
  windows: number;
  requests: number;
  /** Requests that timed out or failed. */
  failedRequests: number;
  trashed: number;
  /** Trash decisions refused by the safety rules (see acceptSeamDecisions). */
  refused: number;
  /** First-pass unjudged photos that the seam review judged. */
  newlyJudged: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

export interface SceneDedupOptions {
  /** trash-zone 需求 2: recorded with each relation */
  runId?: string | null;
  onProgress?: (
    stage: string,
    status: 'start' | 'progress' | 'complete',
    detail?: string
  ) => void;
  /** Shared VLM call stats tracker — incremented in real-time during VLM calls. */
  vlmCallStats?: VLMCallStats;
  /** Shared temp path cache to avoid re-downloading images from storage. */
  tempCache?: import('../../helpers/tempPathCache').TempPathCache;
  /** Run the seam review after the first pass (default true). */
  seamReview?: boolean;
}

/** Trash reasons accepted from the VLM in this stage. */
const VALID_DEDUP_TRASH_REASONS: ReadonlySet<TrashReason> = new Set<TrashReason>([
  'scene_redundant',
  'near_duplicate_worse',
]);

// ---------------------------------------------------------------------------
// Hash-based boundary merging types
// ---------------------------------------------------------------------------

/** Number of bits in a 64-bit pHash/dHash; used for hamming-to-similarity conversion. */
const HASH_BIT_COUNT = 64;

/** Threshold for hash-based boundary merging (stricter than embedding threshold to reduce false merges). */
const HASH_BOUNDARY_THRESHOLD = 0.90;

/**
 * Hash data for boundary merging when ML embeddings are unavailable.
 * Parallel arrays aligned with the candidate list.
 */
export interface HashBoundaryData {
  pHashes: (string | null)[];
  dHashes: (string | null)[];
}

/**
 * Convert a hash hamming distance into a [0, 1] similarity value where 0
 * hamming = 1.0 and HASH_BIT_COUNT hamming = 0.0.
 *
 * Replicates the logic from similarityGrouper.ts for use in boundary merging.
 */
function hammingToSimilarity(hamming: number): number {
  if (hamming < 0) return 1;
  if (hamming >= HASH_BIT_COUNT) return 0;
  return 1 - hamming / HASH_BIT_COUNT;
}

/**
 * Compute hash-based similarity between two candidates using pHash and dHash.
 * Returns the maximum similarity from either hash type (more lenient).
 * Returns 0 if hashes are unavailable for either candidate.
 */
function hashSimilarity(
  hashData: HashBoundaryData,
  i: number,
  j: number
): number {
  const pi = hashData.pHashes[i];
  const pj = hashData.pHashes[j];
  const di = hashData.dHashes[i];
  const dj = hashData.dHashes[j];

  let maxSim = 0;

  if (pi && pj) {
    const pDist = hammingDistance(pi, pj);
    maxSim = Math.max(maxSim, hammingToSimilarity(pDist));
  }

  if (di && dj) {
    const dDist = hammingDistance(di, dj);
    maxSim = Math.max(maxSim, hammingToSimilarity(dDist));
  }

  return maxSim;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_BATCH_SIZE = 8;   // 2026-12: was 15; a 15-photo call took 90–150 s against the 120 s timeout
const DEFAULT_MAX_BATCH = 10;   // 2026-12: was 20; boundary merging never grows a batch beyond this
const DEFAULT_BOUNDARY_THRESHOLD = 0.75;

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
}

interface BatchDecision {
  candidateIndex: number;
  decision: 'keep' | 'trash';
  reason: TrashReason | null;
  /** For a trashed photo: index of the kept photo of the same scene (optional, for review). */
  sameAs?: number | null;
  /** Optional short explanation, required by the prompt when a clearly lower-scored photo is kept. */
  note?: string | null;
}

// ---------------------------------------------------------------------------
// Config readers
// ---------------------------------------------------------------------------

function readPositiveIntEnv(name: string, defaultValue: number, min = 1, max = 100): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    console.warn(
      `[sceneDedup] ${name}="${raw}" is invalid (expected integer in [${min}..${max}]); ` +
      `using default ${defaultValue}`
    );
    return defaultValue;
  }
  return parsed;
}

function readThresholdEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    console.warn(
      `[sceneDedup] ${name}="${raw}" is not a valid similarity in [0,1]; ` +
      `using default ${defaultValue}`
    );
    return defaultValue;
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------

function loadActiveCandidates(tripId: string): CurationCandidate[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, file_path, original_filename, file_size, width, height, sharpness_score
         FROM media_items
        WHERE trip_id = ?
          AND media_type = 'image'
          AND status = 'active'
        ORDER BY created_at ASC`
    )
    .all(tripId) as MediaRow[];

  return rows.map((r) => ({
    mediaId: r.id,
    filePath: r.file_path,
    originalFilename: r.original_filename,
    fileSize: r.file_size,
    width: r.width,
    height: r.height,
    sharpnessScore: r.sharpness_score,
  }));
}

/** removed mediaId → the "sameAs" photo the AI named (null: it named none) and the pass */
type SceneKeepers = Map<string, { keeperId: string | null; stage: TrashLinkStage }>;

function applyDecisions(decisions: CurationDecision[], keepers?: SceneKeepers, runId?: string | null): void {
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
      // the trash and its relation as one unit (record only, trash-zone 需求 2); a failure undoes this photo only
      const k = keepers?.get(d.mediaId);
      trashWithRelation(db, { mediaId: d.mediaId, stage: k?.stage ?? 'scene_dedup' }, () => {
        const changes = stmt.run(d.reason, d.mediaId).changes;
        if (changes > 0) recordTrashLink(db, { removedId: d.mediaId, keeperId: k?.keeperId ?? null, reason: d.reason ?? 'scene_redundant', stage: k?.stage ?? 'scene_dedup', runId });
        return changes;
      });
    }
  });
  apply();
}
// ---------------------------------------------------------------------------
// Helpers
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

/**
 * Cosine similarity for two equal-length numeric vectors. Returns 0 for
 * zero-length vectors or vector pairs with mismatched dimensions to keep
 * downstream comparisons stable on degenerate input.
 */
function cosineSimilarity(a: number[] | null, b: number[] | null): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Build batches with smart boundary merging.
 *
 * Walks the candidates left-to-right, target batch size = `batchSize`. At
 * each candidate batch boundary, checks similarity between the last photo
 * of the current batch and the next 1-2 photos. If either is at or above
 * `boundaryThreshold`, the next photo is absorbed into the current batch
 * (recursively, up to `maxBatch` photos) so a tight burst sequence cannot
 * be split across batches.
 *
 * When `embeddings` is null (ML service unavailable / per-candidate
 * extraction failed for some), boundary merging degrades to fixed-size
 * batches UNLESS `hashData` is provided — in that case, hash-based
 * similarity is used with a stricter threshold (HASH_BOUNDARY_THRESHOLD)
 * as a weak signal for boundary merging.
 *
 * When `hashData` is provided and `embeddings` is null, the function uses
 * hamming distance similarity for boundary decisions. This is a degraded
 * mode that reduces the chance of splitting obvious burst sequences across
 * batches, but is less accurate than embedding-based merging.
 */
export function buildSmartBatches(
  candidates: CurationCandidate[],
  embeddings: (number[] | null)[] | null,
  batchSize: number,
  maxBatch: number,
  boundaryThreshold: number,
  hashData?: HashBoundaryData
): CurationCandidate[][] {
  const batches: CurationCandidate[][] = [];
  if (candidates.length === 0) return batches;

  const useEmbeddingMerging = embeddings !== null;
  const useHashMerging = !useEmbeddingMerging && hashData !== undefined;
  const hashThreshold = HASH_BOUNDARY_THRESHOLD;

  let i = 0;
  while (i < candidates.length) {
    let actualEnd = Math.min(i + batchSize, candidates.length);

    if (useEmbeddingMerging) {
      // Greedy absorption: while the photo *just past* the boundary looks
      // like the same scene as the last in the current batch, swallow it.
      // We probe up to two future photos at each step so a single odd
      // intermediate photo doesn't shut down the absorption.
      while (actualEnd < candidates.length && actualEnd - i < maxBatch) {
        const lastEmb = embeddings[actualEnd - 1];
        const nextEmb = embeddings[actualEnd];
        const next2Emb = actualEnd + 1 < candidates.length ? embeddings[actualEnd + 1] : null;

        const sim1 = cosineSimilarity(lastEmb, nextEmb);
        const sim2 = next2Emb ? cosineSimilarity(lastEmb, next2Emb) : 0;

        if (sim1 >= boundaryThreshold || sim2 >= boundaryThreshold) {
          actualEnd++;
        } else {
          break;
        }
      }
    } else if (useHashMerging) {
      // Degraded mode: use hash-based similarity for boundary merging.
      // Stricter threshold (0.90) to reduce false merges since hashes are
      // a weaker signal than DINOv2 embeddings.
      while (actualEnd < candidates.length && actualEnd - i < maxBatch) {
        const sim1 = hashSimilarity(hashData!, actualEnd - 1, actualEnd);
        const sim2 = actualEnd + 1 < candidates.length
          ? hashSimilarity(hashData!, actualEnd - 1, actualEnd + 1)
          : 0;

        if (sim1 >= hashThreshold || sim2 >= hashThreshold) {
          actualEnd++;
        } else {
          break;
        }
      }
    }

    batches.push(candidates.slice(i, actualEnd));
    i = actualEnd;
  }

  return batches;
}

// ---------------------------------------------------------------------------
// Embeddings (best-effort)
// ---------------------------------------------------------------------------

/**
 * Try to obtain DINOv2 embeddings for every candidate, returning null when
 * the ML service is unavailable so the caller can degrade gracefully.
 *
 * Per-candidate failures (e.g. one image cannot be embedded) become null
 * entries in the returned array; the caller's cosine-similarity helper
 * already returns 0 for null inputs, which makes those candidates land
 * on standard batch boundaries.
 */
async function tryGetEmbeddings(
  candidates: CurationCandidate[]
): Promise<(number[] | null)[] | null> {
  const available = await isMLServiceAvailable();
  if (!available) {
    console.warn('[sceneDedup] ML service unavailable; falling back to fixed-size batches');
    return null;
  }

  const storage = getStorageProvider();

  // Download every candidate to a local path (extractEmbeddings expects local paths).
  const localPaths = await mapInParallel(candidates, PER_BATCH_IMAGE_CONCURRENCY, async (c) => {
    try {
      return await storage.downloadToTemp(c.filePath);
    } catch (err) {
      console.warn(
        `[sceneDedup] download failed for ${c.mediaId}, will skip merging at this position: ${err}`
      );
      return null;
    }
  });

  // We need a parallel array of paths for extractEmbeddings; entries that
  // failed to download will get a null embedding.
  const validPaths: string[] = [];
  const validIndex: number[] = [];
  for (let i = 0; i < localPaths.length; i++) {
    if (localPaths[i]) {
      validPaths.push(localPaths[i] as string);
      validIndex.push(i);
    }
  }

  let extracted: EmbeddingResultShape[] = [];
  try {
    extracted = (await extractEmbeddings(validPaths)) as EmbeddingResultShape[];
  } catch (err) {
    console.warn(`[sceneDedup] extractEmbeddings failed; falling back to fixed-size batches: ${err}`);
    return null;
  }

  const aligned: (number[] | null)[] = new Array(candidates.length).fill(null);
  for (let k = 0; k < extracted.length; k++) {
    aligned[validIndex[k]] = extracted[k].embedding ?? null;
  }
  return aligned;
}

/**
 * Compute pHash/dHash for all candidates as a fallback when ML embeddings
 * are unavailable. Returns HashBoundaryData that can be used for degraded
 * boundary merging, or null if hash computation fails entirely.
 *
 * Reuses the same hash computation logic as similarityGrouper.ts
 * (computePHash + computeHash from dedupEngine).
 */
async function tryComputeHashBoundaryData(
  candidates: CurationCandidate[]
): Promise<HashBoundaryData | null> {
  const storage = getStorageProvider();

  // Download candidates to local paths for hash computation.
  const localPaths = await mapInParallel(candidates, PER_BATCH_IMAGE_CONCURRENCY, async (c) => {
    try {
      return await storage.downloadToTemp(c.filePath);
    } catch (err) {
      console.warn(
        `[sceneDedup] hash fallback: download failed for ${c.mediaId}: ${err}`
      );
      return null;
    }
  });

  const pHashes: (string | null)[] = new Array(candidates.length).fill(null);
  const dHashes: (string | null)[] = new Array(candidates.length).fill(null);

  let successCount = 0;

  await mapInParallel(candidates, PER_BATCH_IMAGE_CONCURRENCY, async (c, i) => {
    const localPath = localPaths[i];
    if (!localPath) return;
    try {
      const [p, d] = await Promise.all([
        computePHash(localPath),
        computeHash(localPath),
      ]);
      pHashes[i] = p;
      dHashes[i] = d;
      successCount++;
    } catch (err) {
      console.warn(
        `[sceneDedup] hash fallback: hash compute failed for ${c.mediaId}: ${err}`
      );
    }
  });

  if (successCount < 2) {
    console.warn('[sceneDedup] hash fallback: insufficient hashes computed, using fixed-size batches');
    return null;
  }

  console.log(
    `[sceneDedup] degraded mode: hash-based boundary merging (${successCount}/${candidates.length} hashes computed, threshold=${HASH_BOUNDARY_THRESHOLD})`
  );
  return { pHashes, dHashes };
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export function buildSceneDedupPrompt(batchSize: number, sharpnessScores: readonly (number | null)[] = []): string {
  const scoreLines = sharpnessScores.length === batchSize
    ? `\nLOCAL SHARPNESS SCORES (higher = more fine detail; a hint only, see STEP 2):\n${sharpnessScores
        .map((v, i) => `  photo ${i}: ${v == null ? 'n/a' : Math.round(v)}`)
        .join('\n')}\n`
    : '';
  return `You are an editor finalizing a travel slideshow video. Your job: find photos that show the SAME scene, and keep the best photo of each scene.

You are shown ${batchSize} photos that have already passed quality screening. They are sorted by capture time, so similar shots tend to be neighbours.
${scoreLines}
CONTEXT FOR UNDERWATER/DIVING PHOTOS: Blue/green colour cast on water is normal — never trash for that.

═══════════════════════════════════════════════════════════════
STEP 1 — Group the photos into scenes
═══════════════════════════════════════════════════════════════
Two photos belong to the same scene only if ALL of these hold:
  • the SAME individual subject (same animal, same person, same object);
  • a very similar angle, distance, framing and moment, so that showing both back-to-back would feel repetitive.

Keep photos SEPARATE (each is its own scene) when:
  ✗ the subjects are different species, different individuals, or clearly different body colours
    (for example a red and a black ghost pipefish) — but colour shifts caused by light or white balance
    alone do not make a different subject;
  ✗ the background or dive site is the same but the main subject differs — a shared background or a
    close capture time is NOT evidence of a duplicate;
  ✗ the same subject is shown with a clearly different pose, behaviour, angle, distance or composition.
When you are not sure whether two photos are duplicates, treat them as different scenes and keep both.

═══════════════════════════════════════════════════════════════
STEP 2 — In each scene with 2 or more photos, keep ONE
═══════════════════════════════════════════════════════════════
Pick the photo whose main subject is in sharp focus with the key details clear, then the best composition
and moment; prefer a photo whose subject is not blocked by a finger, phone, leaf or other object.
The local sharpness scores help to compare photos of the same subject with similar framing, but they also
rise with busy background texture: never pick a photo because of its score if its main subject is softer.
Trash the other photos of that scene with reason "scene_redundant" and give "sameAs": the index of the photo
you kept. If you keep a photo whose score is clearly lower than a photo you trash in the same scene, add a
short "note" saying why. Photos that are their own scene are kept automatically.

Do NOT use this stage to remove blurry or low-quality photos — that was the previous stage's job. Only emit "scene_redundant".

═══════════════════════════════════════════════════════════════
OUTPUT
═══════════════════════════════════════════════════════════════
RESPOND IN THIS EXACT JSON FORMAT (one entry per photo, in input order):
{
  "decisions": [
    {"index": 0, "decision": "keep"},
    {"index": 1, "decision": "trash", "reason": "scene_redundant", "sameAs": 0},
    {"index": 2, "decision": "keep", "note": "subject sharper than photo 3 despite lower score"},
    ...
  ]
}

IMPORTANT:
- Indices are 0-based.
- Provide EXACTLY ${batchSize} entries, one per photo, in input order.
- "decision" MUST be either "keep" or "trash".
- "reason" is required when decision="trash" and MUST be "scene_redundant"; omit it for "keep".`;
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

export function parseSceneDedupResponse(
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
  const list = obj.decisions;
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
    const note = typeof e.note === 'string' && e.note.trim() ? e.note.trim().slice(0, 300) : null;
    if (decision === 'keep') {
      decisions[idx] = { candidateIndex: idx, decision: 'keep', reason: null, note };
    } else {
      const reason = e.reason;
      if (typeof reason !== 'string') return null;
      if (!VALID_DEDUP_TRASH_REASONS.has(reason as TrashReason)) return null;
      const sameAs =
        typeof e.sameAs === 'number' && Number.isInteger(e.sameAs) && e.sameAs >= 0 && e.sameAs < batchSize && e.sameAs !== idx
          ? e.sameAs
          : null;
      decisions[idx] = {
        candidateIndex: idx,
        decision: 'trash',
        reason: reason as TrashReason,
        sameAs,
        note,
      };
    }
  }

  if (seen.size !== batchSize) return null;
  return decisions;
}

// ---------------------------------------------------------------------------
// One-batch evaluation
// ---------------------------------------------------------------------------

export interface SceneBatchCallResult {
  decisions: BatchDecision[];
  inputTokens?: number;
  outputTokens?: number;
}

async function evaluateBatch(batch: CurationCandidate[], tempCache?: import('../../helpers/tempPathCache').TempPathCache): Promise<SceneBatchCallResult> {
  const storageProvider = getStorageProvider();

  const images = await mapInParallel(batch, PER_BATCH_IMAGE_CONCURRENCY, async (c) => {
    const localPath = tempCache
      ? await tempCache.get(c.filePath)
      : await storageProvider.downloadToTemp(c.filePath);
    const base64 = await resizeForAnalysis(localPath);
    return { base64, mediaType: 'image/jpeg' as const };
  });

  const response = await callVLM({
    images,
    prompt: buildSceneDedupPrompt(batch.length, batch.map((c) => c.sharpnessScore)),
    maxTokens: 4096,
    // The stage runs its own retry policy (judgeBatchWithFallback): no SDK retries on top.
    maxRetries: 0,
  });
  const parsed = parseSceneDedupResponse(response.text, batch.length);
  if (!parsed) {
    throw new Error(
      `sceneDedup: failed to parse VLM response (provider=${response.provider} ` +
        `model=${response.model} batchSize=${batch.length}): ${response.text.slice(0, 200)}`
    );
  }
  return { decisions: parsed, inputTokens: response.usage?.inputTokens, outputTokens: response.usage?.outputTokens };
}

// ---------------------------------------------------------------------------
// Failure policy: split once on timeout, never trash what was not judged
// ---------------------------------------------------------------------------

/**
 * Photos the later highlight steps must not trash: scene representatives plus photos
 * whose scene could not be judged (never trash because of a technical failure).
 */
export function sceneProtectedIds(r: Pick<SceneDedupResult, 'sceneKeptIds' | 'sceneUnjudgedIds'>): string[] {
  return [...r.sceneKeptIds, ...r.sceneUnjudgedIds];
}

export type SceneFailureKind = 'timeout' | 'rate_limit' | 'auth' | 'parse' | 'other';

export function classifySceneFailure(message: string): SceneFailureKind {
  const m = message.toLowerCase();
  if (m.includes('parse')) return 'parse';
  if (m.includes('timeout') || m.includes('timed out')) return 'timeout';
  if (m.includes('429') || m.includes('rate limit') || m.includes('ratelimit') || m.includes('throttl') || m.includes('too many requests')) return 'rate_limit';
  if (m.includes('401') || m.includes('403') || m.includes('authentication') || m.includes('unauthorized') || m.includes('invalid api key')) return 'auth';
  return 'other';
}

/** One VLM-judged (or not judged) slice of a scene batch. */
export interface ScenePartOutcome {
  /** Positions inside the original batch. */
  indices: number[];
  status: 'judged' | 'single' | 'unjudged';
  /** Decisions indexed like `indices` (only for status 'judged'). */
  decisions?: BatchDecision[];
  failureKind?: SceneFailureKind;
  failureMessage?: string;
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface SceneBatchOutcome {
  parts: ScenePartOutcome[];
  /** VLM requests actually sent for this batch (first try + split retries). */
  requests: number;
  /** Requests beyond the first one (split retries). */
  retries: number;
  /** 'judged' | 'split' (first try timed out, halves retried) | 'failed' (not judged at all). */
  mode: 'judged' | 'single' | 'split' | 'failed';
}

/**
 * Judge one scene batch. Policy (user ruling 2026-12):
 *   - one request; SDK retries are off, so this is the only retry layer;
 *   - on a timeout the batch is split into two halves, each tried once; a half of
 *     one photo is kept without a request (it is its own scene);
 *   - any other failure (rate limit, auth, unparseable reply, other) is not retried;
 *   - photos of a part that was not judged are 'unjudged': kept, and protected later.
 */
export async function judgeBatchWithFallback(
  size: number,
  evaluate: (indices: number[]) => Promise<SceneBatchCallResult>,
): Promise<SceneBatchOutcome> {
  const all = Array.from({ length: size }, (_, i) => i);
  if (size < 2) return { parts: [{ indices: all, status: 'single', ms: 0 }], requests: 0, retries: 0, mode: 'single' };
  const attempt = async (indices: number[]): Promise<ScenePartOutcome> => {
    if (indices.length < 2) return { indices, status: 'single', ms: 0 };
    const t0 = Date.now();
    try {
      const r = await evaluate(indices);
      return { indices, status: 'judged', decisions: r.decisions, ms: Date.now() - t0, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { indices, status: 'unjudged', failureKind: classifySceneFailure(message), failureMessage: message, ms: Date.now() - t0 };
    }
  };
  const first = await attempt(all);
  if (first.status === 'judged') return { parts: [first], requests: 1, retries: 0, mode: 'judged' };
  if (first.failureKind !== 'timeout') return { parts: [first], requests: 1, retries: 0, mode: 'failed' };
  const mid = Math.ceil(size / 2);
  const halves = [all.slice(0, mid), all.slice(mid)];
  const parts: ScenePartOutcome[] = [];
  let requests = 1;
  for (const h of halves) {
    const part = await attempt(h); // sequential: keeps the stage within its concurrency limit
    if (part.status !== 'single') requests++;
    parts.push(part);
  }
  // keep the first attempt's timing visible on the parts that were not judged
  return { parts, requests, retries: requests - 1, mode: parts.some((p) => p.status === 'judged') ? 'split' : 'failed' };
}

// ---------------------------------------------------------------------------
// Seam review: second pass across batch and split boundaries (round 49)
// ---------------------------------------------------------------------------
/**
 * The first pass only compares photos inside one request. A burst cut by a batch
 * boundary, by the split of a timed-out batch, or left in a half that timed out
 * again was never compared (round 48: 13 of 24 kept duplicate groups).
 *
 * The seam review re-batches the survivors of the first pass, in the same order, so
 * that each window holds photos the first pass never compared with each other.
 * A window boundary is placed, whenever possible, between two survivors of the same
 * judged first-pass part (that pair was already compared, so nothing is lost there),
 * near the middle of that part so both windows see it. A part the first pass did not
 * judge is only cut when it does not fit otherwise. Windows that only hold
 * already-compared photos are not sent. One pass, no further rounds.
 *
 * @param unitOf   first-pass part (unit) of each survivor, in candidate order
 * @param judged   per unit: true when the first pass judged it
 * @returns windows as lists of survivor positions
 */
export function planSeamWindows(unitOf: readonly number[], judged: readonly boolean[], windowSize: number): number[][] {
  const n = unitOf.length;
  const size = Math.max(2, windowSize);
  const compared = (a: number, b: number) => unitOf[a] === unitOf[b] && judged[unitOf[a]] === true;
  const freeCut = (c: number) => compared(c - 1, c); // cut between survivor c-1 and c
  // Midpoint (exclusive end of the first half) of the part each survivor belongs to.
  const firstHalfEnd: number[] = new Array(n);
  for (let a = 0; a < n;) {
    let b = a; while (b < n && unitOf[b] === unitOf[a]) b++;
    for (let k = a; k < b; k++) firstHalfEnd[k] = a + Math.ceil((b - a) / 2);
    a = b;
  }
  const windows: number[][] = [];
  let i = 0;
  while (i < n) {
    const j = Math.min(i + size, n);
    let c = j;
    if (j < n) {
      // Latest free cut that leaves at least half of its part to the next window (so the
      // next seam is seen with context on both sides); otherwise the latest free cut;
      // otherwise a forced cut at the window size.
      let fallback = -1;
      c = -1;
      for (let k = j; k >= i + 2; k--) {
        if (!freeCut(k)) continue;
        if (fallback === -1) fallback = k;
        if (k <= firstHalfEnd[k]) { c = k; break; }
      }
      if (c === -1) c = fallback !== -1 ? fallback : j;
    }
    const w = Array.from({ length: c - i }, (_, k) => i + k);
    if (w.some((a, x) => w.slice(x + 1).some((b) => !compared(a, b)))) windows.push(w);
    i = c;
  }
  return windows;
}
export type SeamRefusal = 'no_same_as' | 'same_as_not_kept' | 'already_compared';
/**
 * Safety rules for a seam-review reply. A photo is trashed only when the reply names
 * the photo it duplicates ("sameAs"), that photo is kept in the same reply (so the
 * scene keeps a photo), and the first pass never compared the two (a first-pass
 * "different scenes" verdict is not overturned). Every removal therefore rests on one
 * direct comparison with a photo that stays; no similarity chain is built.
 *
 * @param unitOf   first-pass unit of each window member
 * @param judged   per unit: true when the first pass judged it
 */
export function acceptSeamDecisions(
  unitOf: readonly number[],
  judged: readonly boolean[],
  decisions: readonly BatchDecision[],
): Array<{ trash: boolean; sameAs: number | null; refused?: SeamRefusal }> {
  return decisions.map((d, i) => {
    if (d.decision !== 'trash') return { trash: false, sameAs: null };
    const t = d.sameAs;
    if (t == null) return { trash: false, sameAs: null, refused: 'no_same_as' };
    if (decisions[t]?.decision !== 'keep') return { trash: false, sameAs: t, refused: 'same_as_not_kept' };
    if (unitOf[i] === unitOf[t] && judged[unitOf[i]] === true) return { trash: false, sameAs: t, refused: 'already_compared' };
    return { trash: true, sameAs: t };
  });
}
// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Run the scene-dedup pass on every active photo for the trip.
 *
 * Sequential (not parallel) over batches to avoid hammering the VLM rate
 * limit — a typical trip is < 5 batches and each batch is ~25 images, so
 * sequential keeps total wall time reasonable while staying inside per-
 * minute token budgets.
 */
/**
 * User restore protection (trash-zone 需求 1): a trash verdict about a protected photo
 * becomes keep before anything else reads the part, so the photo stays a possible
 * "sameAs" target for its scene and the seam review sees it as kept. Returns the ids
 * that were changed.
 */
export function overrideUserKeptParts(
  parts: ScenePartOutcome[],
  mediaIdAt: (index: number) => string,
  userKept: ReadonlySet<string>,
): string[] {
  const changed: string[] = [];
  if (userKept.size === 0) return changed;
  for (const part of parts) {
    if (part.status !== 'judged' || !part.decisions) continue;
    part.decisions = part.decisions.map((d, k) => {
      const mediaId = mediaIdAt(part.indices[k]);
      if (d.decision !== 'trash' || !userKept.has(mediaId)) return d;
      changed.push(mediaId);
      return { ...d, decision: 'keep' as const, reason: null, sameAs: null };
    });
  }
  return changed;
}

export async function runSceneDedup(
  tripId: string,
  options?: SceneDedupOptions
): Promise<SceneDedupResult> {
  const onProgress = options?.onProgress ?? (() => {});
  const vlmTracker = options?.vlmCallStats ?? null;
  const sharedTempCache = options?.tempCache ?? null;

  onProgress('sceneDedup', 'start');

  const candidates = loadActiveCandidates(tripId);
  const userKept = loadUserKeptIds(getDb(), tripId);
  const userKeptOverridden: string[] = [];
  const sceneKeepers: SceneKeepers = new Map();

  if (candidates.length === 0) {
    if (vlmTracker) recordVLMSkippedStage(vlmTracker, 'sceneDedup');
    onProgress('sceneDedup', 'complete', '0 photos');
    return {
      totalProcessed: 0,
      totalKept: 0,
      totalTrashed: 0,
      vlmCallsMade: 0,
      vlmCallsFailed: 0,
      batchesProcessed: 0,
      embeddingsUsed: false,
      sceneKeptIds: [],
      sceneUnjudgedIds: [],
      debugReportPath: '',
    };
  }

  if (!isVLMAvailable()) {
    console.warn('[sceneDedup] No VLM provider configured — skipping scene dedup');
    if (vlmTracker) recordVLMSkippedStage(vlmTracker, 'sceneDedup');
    onProgress('sceneDedup', 'complete', 'skipped: no VLM provider');
    return {
      totalProcessed: candidates.length,
      totalKept: candidates.length,
      totalTrashed: 0,
      vlmCallsMade: 0,
      vlmCallsFailed: 0,
      batchesProcessed: 0,
      embeddingsUsed: false,
      sceneKeptIds: [],
      sceneUnjudgedIds: [],
      debugReportPath: '',
    };
  }

  if (candidates.length < 2) {
    if (vlmTracker) recordVLMSkippedStage(vlmTracker, 'sceneDedup');
    onProgress('sceneDedup', 'complete', '1 photo, no dedup needed');
    return {
      totalProcessed: candidates.length,
      totalKept: candidates.length,
      totalTrashed: 0,
      vlmCallsMade: 0,
      vlmCallsFailed: 0,
      batchesProcessed: 0,
      embeddingsUsed: false,
      sceneKeptIds: [],
      sceneUnjudgedIds: [],
      debugReportPath: '',
    };
  }

  // Track elapsed time for summary statistics
  const dedupStartTime = Date.now();

  // Read configuration.
  const batchSize = readPositiveIntEnv('SMART_CURATION_SCENE_DEDUP_BATCH_SIZE', DEFAULT_BATCH_SIZE, 2, 50);
  const maxBatch = readPositiveIntEnv('SMART_CURATION_SCENE_DEDUP_MAX_BATCH', DEFAULT_MAX_BATCH, batchSize, 60);
  const boundaryThreshold = readThresholdEnv(
    'SMART_CURATION_SCENE_DEDUP_BOUNDARY_THRESHOLD',
    DEFAULT_BOUNDARY_THRESHOLD
  );

  // Gather embeddings for boundary merging (best-effort).
  onProgress('sceneDedup', 'progress', 'computing embeddings');
  const embeddings = await tryGetEmbeddings(candidates);
  const embeddingsUsed = embeddings !== null;

  // When embeddings are unavailable, try hash-based boundary merging as fallback.
  let hashData: HashBoundaryData | undefined;
  if (!embeddingsUsed) {
    onProgress('sceneDedup', 'progress', 'computing hashes for degraded boundary merging');
    const computed = await tryComputeHashBoundaryData(candidates);
    if (computed) {
      hashData = computed;
    }
  }

  const batches = buildSmartBatches(
    candidates,
    embeddings,
    batchSize,
    maxBatch,
    boundaryThreshold,
    hashData
  );

  console.log(
    `[sceneDedup] ${candidates.length} candidates → ${batches.length} batches ` +
    `(merging=${embeddingsUsed ? 'on' : hashData ? 'hash-fallback' : 'off'}, ` +
    `threshold=${embeddingsUsed ? boundaryThreshold : hashData ? HASH_BOUNDARY_THRESHOLD : 'n/a'}, ` +
    `target=${batchSize}, max=${maxBatch})`
  );

  // Filename map for the debug report.
  const filenameByMediaId = new Map<string, string>();
  for (const c of candidates) filenameByMediaId.set(c.mediaId, c.originalFilename);

  let vlmCallsMade = 0;
  let vlmCallsFailed = 0;
  const decisions: CurationDecision[] = [];
  const sceneKeptIds: string[] = [];
  const sceneUnjudgedIds: string[] = [];
  const batchModes: string[] = new Array(batches.length);
  /** First-pass parts per batch, in candidate order (input of the seam review). */
  const unitsByBatch: Array<Array<{ judged: boolean; failureKind?: SceneFailureKind; members: CurationCandidate[]; trashedIds: Set<string> }>> = new Array(batches.length);
  let requestsSent = 0;
  let splitRetries = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  // Batches run with a fixed concurrency (VLM rate limit is respected by waves).
  const SCENE_DEDUP_CONCURRENCY = 3;
  const failureForTracker = { timeout: 'timeout', rate_limit: 'other', auth: 'auth', parse: 'parse', other: 'other' } as const;

  async function processSingleBatch(b: number): Promise<void> {
    const batch = batches[b];
    const t0 = Date.now();
    const outcome = await judgeBatchWithFallback(batch.length, async (indices) => {
      const sub = indices.map((i) => batch[i]);
      return evaluateBatch(sub, sharedTempCache ?? undefined);
    });
    userKeptOverridden.push(...overrideUserKeptParts(outcome.parts, (i) => batch[i].mediaId, userKept));
    requestsSent += outcome.requests;
    splitRetries += outcome.retries;
    // failed requests = all requests that did not produce a judged part (the timed-out
    // first try of a split batch included)
    vlmCallsFailed += outcome.requests - outcome.parts.filter((p) => p.status === 'judged').length;
    if (outcome.retries > 0 && vlmTracker) recordVLMFailure(vlmTracker, 'sceneDedup', 'timeout');
    batchModes[b] = outcome.mode;
    unitsByBatch[b] = outcome.parts.map((part) => ({
      judged: part.status === 'judged',
      failureKind: part.failureKind,
      members: part.indices.map((i) => batch[i]),
      trashedIds: new Set(
        part.status === 'judged'
          ? part.indices.filter((_, k) => part.decisions![k].decision === 'trash').map((i) => batch[i].mediaId)
          : [],
      ),
    }));
    const names = (idx: number[]) => idx.map((i) => batch[i].originalFilename).join(',');
    for (const part of outcome.parts) {
      inputTokens += part.inputTokens ?? 0;
      outputTokens += part.outputTokens ?? 0;
      if (part.status === 'judged') {
        vlmCallsMade++;
        if (vlmTracker) recordVLMSuccess(vlmTracker, 'sceneDedup');
      } else if (part.status === 'unjudged' && vlmTracker) {
        recordVLMFailure(vlmTracker, 'sceneDedup', failureForTracker[part.failureKind ?? 'other']);
      }
      console.log(
        `[sceneDedup] batch ${b + 1}/${batches.length} part n=${part.indices.length} status=${part.status} ms=${part.ms}` +
        (part.failureKind ? ` failure=${part.failureKind} (${(part.failureMessage ?? '').slice(0, 120)})` : '') +
        (part.inputTokens != null ? ` inputTokens=${part.inputTokens} outputTokens=${part.outputTokens}` : '') +
        ` files=${names(part.indices)}`
      );
      part.indices.forEach((orig, k) => {
        const candidate = batch[orig];
        const d = part.status === 'judged' ? part.decisions![k] : null;
        const trash = d?.decision === 'trash';
        if (part.status === 'unjudged') sceneUnjudgedIds.push(candidate.mediaId);
        else if (!trash) sceneKeptIds.push(candidate.mediaId);
        if (trash && d) {
          const kept = d.sameAs != null ? part.indices[d.sameAs] : undefined;
          sceneKeepers.set(candidate.mediaId, { keeperId: kept != null && batch[kept] ? batch[kept].mediaId : null, stage: 'scene_dedup' });
          console.log(
            `[sceneDedup] trash ${candidate.originalFilename} (score ${Math.round(candidate.sharpnessScore ?? 0)})` +
            (kept != null ? ` same scene as ${batch[kept].originalFilename} (score ${Math.round(batch[kept].sharpnessScore ?? 0)})` : '') +
            (d.note ? ` note: ${d.note}` : '')
          );
        } else if (d?.note) {
          console.log(`[sceneDedup] keep ${candidate.originalFilename} note: ${d.note}`);
        }
        decisions.push({
          mediaId: candidate.mediaId,
          decision: trash ? 'trash' : 'keep',
          reason: trash ? d!.reason : null,
          groupId: `scene-batch-${b + 1}`,
          groupType: 'ungrouped',
          similaritySource: null,
          similarityScore: null,
        });
      });
    }
    console.log(
      `[sceneDedup] batch ${b + 1}/${batches.length} n=${batch.length} mode=${outcome.mode} requests=${outcome.requests} ` +
      `retries=${outcome.retries} ms=${Date.now() - t0}`
    );
  }

  // Process in waves of SCENE_DEDUP_CONCURRENCY
  for (let waveStart = 0; waveStart < batches.length; waveStart += SCENE_DEDUP_CONCURRENCY) {
    const waveEnd = Math.min(waveStart + SCENE_DEDUP_CONCURRENCY, batches.length);
    const waveIndices = Array.from({ length: waveEnd - waveStart }, (_, i) => waveStart + i);
    console.log(`[sceneDedup] Processing wave ${Math.floor(waveStart / SCENE_DEDUP_CONCURRENCY) + 1}: batches ${waveStart + 1}-${waveEnd}/${batches.length}`);
    await Promise.allSettled(waveIndices.map((idx) => processSingleBatch(idx)));
    onProgress(
      'sceneDedup',
      'progress',
      `${waveEnd}/${batches.length} batches processed`
    );
  }

  applyDecisions(decisions, sceneKeepers, options?.runId);
  // Second pass across batch and split boundaries; a failure here keeps the first-pass result.
  const seamModes: string[] = [];
  let seamWindows: CurationCandidate[][] = [];
  let seamStats: SeamReviewStats | undefined;
  async function runSeamReview(): Promise<SeamReviewStats> {
    const tStart = Date.now();
    // Parts that failed for another reason than a timeout (rate limit, auth, unparseable
    // reply) are not retried here either (failure policy, user ruling 2026-12).
    const units = unitsByBatch.flatMap((u) => u ?? []).filter((u) => u.judged || !u.failureKind || u.failureKind === 'timeout');
    const judgedFlags = units.map((u) => u.judged);
    const survivors: CurationCandidate[] = [];
    const unitOf: number[] = [];
    units.forEach((u, ui) => u.members.forEach((c) => {
      if (!u.trashedIds.has(c.mediaId)) { survivors.push(c); unitOf.push(ui); }
    }));
    const windows = planSeamWindows(unitOf, judgedFlags, batchSize);
    seamWindows = windows.map((w) => w.map((k) => survivors[k]));
    const stats: SeamReviewStats = { windows: windows.length, requests: 0, failedRequests: 0, trashed: 0, refused: 0, newlyJudged: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
    console.log(
      `[sceneDedup] seam review: ${survivors.length} survivors in ${units.length} first-pass parts ` +
      `(${judgedFlags.filter((j) => !j).length} not judged) → ${windows.length} windows (size ${batchSize})`
    );
    const trashIds = new Set<string>();
    const judgedNow = new Set<string>();
    const label = (k: number) => `${survivors[k].originalFilename}@p${unitOf[k] + 1}${judgedFlags[unitOf[k]] ? '' : '(unjudged)'}`;
    const score = (c: CurationCandidate) => Math.round(c.sharpnessScore ?? 0);
    async function processWindow(w: number): Promise<void> {
      const win = windows[w];
      const tw = Date.now();
      console.log(`[sceneDedup] seam ${w + 1}/${windows.length} n=${win.length} files=${win.map(label).join(',')}`);
      const outcome = await judgeBatchWithFallback(win.length, async (indices) =>
        evaluateBatch(indices.map((i) => survivors[win[i]]), sharedTempCache ?? undefined));
      userKeptOverridden.push(...overrideUserKeptParts(outcome.parts, (i) => survivors[win[i]].mediaId, userKept));
      stats.requests += outcome.requests;
      stats.failedRequests += outcome.requests - outcome.parts.filter((p) => p.status === 'judged').length;
      seamModes[w] = outcome.mode;
      for (const part of outcome.parts) {
        stats.inputTokens += part.inputTokens ?? 0;
        stats.outputTokens += part.outputTokens ?? 0;
        const members = part.indices.map((i) => win[i]);
        if (part.status === 'judged' && vlmTracker) recordVLMSuccess(vlmTracker, 'sceneDedup');
        else if (part.status === 'unjudged' && vlmTracker) recordVLMFailure(vlmTracker, 'sceneDedup', failureForTracker[part.failureKind ?? 'other']);
        console.log(
          `[sceneDedup] seam ${w + 1}/${windows.length} part n=${members.length} status=${part.status} ms=${part.ms}` +
          (part.failureKind ? ` failure=${part.failureKind} (${(part.failureMessage ?? '').slice(0, 120)})` : '') +
          (part.inputTokens != null ? ` inputTokens=${part.inputTokens} outputTokens=${part.outputTokens}` : '') +
          ` files=${members.map(label).join(',')}`
        );
        if (part.status !== 'judged') continue;
        const accepted = acceptSeamDecisions(members.map((k) => unitOf[k]), judgedFlags, part.decisions!);
        accepted.forEach((a, x) => {
          const c = survivors[members[x]];
          const note = part.decisions![x].note;
          judgedNow.add(c.mediaId);
          if (a.trash) {
            const kept = survivors[members[a.sameAs!]];
            trashIds.add(c.mediaId);
            sceneKeepers.set(c.mediaId, { keeperId: kept.mediaId, stage: 'scene_seam' });
            stats.trashed++;
            console.log(
              `[sceneDedup] seam trash ${c.originalFilename} (score ${score(c)}) same scene as ${kept.originalFilename} (score ${score(kept)})` +
              (note ? ` note: ${note}` : '')
            );
            const entry = decisions.find((d) => d.mediaId === c.mediaId);
            if (entry) { entry.decision = 'trash'; entry.reason = 'scene_redundant'; entry.groupId = `scene-seam-${w + 1}`; }
          } else if (a.refused) {
            stats.refused++;
            const target = a.sameAs != null ? survivors[members[a.sameAs]]?.originalFilename : undefined;
            console.log(`[sceneDedup] seam keep ${c.originalFilename}: trash refused (${a.refused}${target ? `, sameAs ${target}` : ''})`);
          } else if (note) {
            console.log(`[sceneDedup] seam keep ${c.originalFilename} note: ${note}`);
          }
        });
      }
      console.log(`[sceneDedup] seam ${w + 1}/${windows.length} n=${win.length} mode=${outcome.mode} requests=${outcome.requests} ms=${Date.now() - tw}`);
    }
    for (let ws = 0; ws < windows.length; ws += SCENE_DEDUP_CONCURRENCY) {
      const idx = Array.from({ length: Math.min(SCENE_DEDUP_CONCURRENCY, windows.length - ws) }, (_, k) => ws + k);
      await Promise.allSettled(idx.map((w) => processWindow(w)));
      onProgress('sceneDedup', 'progress', `seam review ${Math.min(ws + SCENE_DEDUP_CONCURRENCY, windows.length)}/${windows.length}`);
    }
    applyDecisions(decisions.filter((d) => trashIds.has(d.mediaId)), sceneKeepers, options?.runId);
    // Protection sets: a photo trashed now is no longer a representative; a first-pass
    // unjudged photo that the seam review judged and kept becomes a representative.
    const unjudgedBefore = new Set(sceneUnjudgedIds);
    const newlyKept = [...judgedNow].filter((id) => unjudgedBefore.has(id) && !trashIds.has(id));
    stats.newlyJudged = [...judgedNow].filter((id) => unjudgedBefore.has(id)).length;
    const prune = (arr: string[], drop: (id: string) => boolean) => { const rest = arr.filter((id) => !drop(id)); arr.length = 0; arr.push(...rest); };
    prune(sceneKeptIds, (id) => trashIds.has(id));
    prune(sceneUnjudgedIds, (id) => trashIds.has(id) || judgedNow.has(id));
    sceneKeptIds.push(...newlyKept);
    vlmCallsMade += stats.requests - stats.failedRequests;
    vlmCallsFailed += stats.failedRequests;
    stats.ms = Date.now() - tStart;
    console.log(
      `[sceneDedup] seam review done: windows=${stats.windows}, requests=${stats.requests}, failed=${stats.failedRequests}, ` +
      `trashed=${stats.trashed}, refused=${stats.refused}, newlyJudged=${stats.newlyJudged}, ` +
      `inputTokens=${stats.inputTokens}, outputTokens=${stats.outputTokens}, ms=${stats.ms}`
    );
    return stats;
  }
  if (options?.seamReview !== false) {
    try {
      seamStats = await runSeamReview();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[sceneDedup] seam review failed, first-pass result kept: ${msg}`);
    }
  }

  // Debug report.
  // groupType records how the batch was judged: judged / single / split (timed out,
  // halves retried) / failed (not judged; its photos are kept and protected later).
  const groupSummaries: DebugReportGroupInput[] = batches.map((b, i) => ({
    groupId: `scene-batch-${i + 1}`,
    groupType: batchModes[i] ?? 'failed',
    candidateCount: b.length,
  }));
  // Seam windows: groupType 'seam-<mode>'; only photos the seam review trashed carry its groupId.
  seamWindows.forEach((w, i) => groupSummaries.push({ groupId: `scene-seam-${i + 1}`, groupType: `seam-${seamModes[i] ?? 'failed'}`, candidateCount: w.length }));

  let debugReportPath = '';
  try {
    debugReportPath = await writeDebugReport(
      tripId,
      decisions,
      groupSummaries,
      filenameByMediaId,
      'scene-dedup'
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[sceneDedup] Failed to write debug report: ${msg}`);
  }

  const totalProcessed = decisions.length;
  const totalKept = decisions.filter((d) => d.decision === 'keep').length;
  const totalTrashed = totalProcessed - totalKept;
  logUserKeptOverride('scene_dedup', tripId, userKept.size, userKeptOverridden);

  // Summary statistics log
  const elapsedMs = Date.now() - dedupStartTime;
  const totalVlmCalls = vlmCallsMade + vlmCallsFailed;
  console.log(
    `[sceneDedup] Summary: vlmCalls=${totalVlmCalls}, succeeded=${vlmCallsMade}, ` +
    `failed=${vlmCallsFailed}, elapsed=${elapsedMs}ms, ` +
    `processed=${totalProcessed}, kept=${totalKept}, trashed=${totalTrashed}, ` +
    `requests=${requestsSent}, splitRetries=${splitRetries}, unjudged=${sceneUnjudgedIds.length}, ` +
    `inputTokens=${inputTokens}, outputTokens=${outputTokens}` +
    (seamStats ? `, seamWindows=${seamStats.windows}, seamRequests=${seamStats.requests}, seamFailed=${seamStats.failedRequests}, ` +
      `seamTrashed=${seamStats.trashed}, seamRefused=${seamStats.refused}, seamInputTokens=${seamStats.inputTokens}, ` +
      `seamOutputTokens=${seamStats.outputTokens}, seamMs=${seamStats.ms}` : '')
  );

  onProgress(
    'sceneDedup',
    'complete',
    `${totalTrashed} trashed / ${totalProcessed} processed`
  );

  return {
    totalProcessed,
    totalKept,
    totalTrashed,
    vlmCallsMade,
    vlmCallsFailed,
    batchesProcessed: batches.length,
    embeddingsUsed,
    sceneKeptIds,
    sceneUnjudgedIds,
    seamReview: seamStats,
    debugReportPath,
  };
}
