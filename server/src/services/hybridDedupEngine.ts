/**
 * 四层混合去重引擎
 *
 * Layer 0: Hash 预过滤（文件 MD5 + pHash/dHash）
 * Layer 1: CLIP 三档粗筛（via pythonAnalyzer.clipNeighborSearch）
 * Layer 2: LLM 逐对精判（有已配置 provider 时）/ Strict Threshold 回退（无 provider 时）
 * Layer 3: Union-Find 分组 + 质量选择
 *
 * 所有阈值从 dedupThresholds.ts 导入，不在本文件定义任何阈值数值。
 */

import crypto from 'crypto';
import fs from 'fs';
import { getDb } from '../database';
import { NOT_USER_KEPT_SQL, isUserKept } from './userKeeps';
import { recordTrashLink, trashWithRelation } from './trashLinks';
import { getStorageProvider } from '../storage/factory';
import { TempPathCache } from '../helpers/tempPathCache';
import {
  HASH_HAMMING_THRESHOLD,
  PROCESS_THRESHOLDS,
  applyStrictThreshold,
} from './dedupThresholds';
import { computePHash, computeHash, hammingDistance, DedupResult } from './dedupEngine';
import { clipNeighborSearch, ClipCandidatePair, isPythonAvailable } from './pythonAnalyzer';
import { computeQualityScore, computeMLEnhancedQuality } from './qualitySelector';
import { detectConfiguredProviders, reviewPairs, PairReviewRequest } from './llmPairReviewer';
import { extractEmbeddings, findDuplicatePairs, isMLServiceAvailable } from './mlQualityService';
import type { DedupAssessment } from './pipeline/types';
import { removeTempDownloadCopySync } from '../helpers/tempDownloadCopy';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HybridDedupLayer = 'layer0' | 'layer1' | 'layer2' | 'strictThreshold' | 'layer3';

export interface HybridDedupOptions {
  /** Layer 0: pHash/dHash 汉明距离阈值，默认从 dedupThresholds 导入 */
  hashHammingThreshold?: number;
  /** Layer 1: CLIP top-k 近邻数，默认从 dedupThresholds 导入 */
  clipTopK?: number;
  /** Layer 2: 首选 LLM provider（Phase B 使用） */
  preferredProvider?: string;
  /** 进度回调：每个层级开始/完成时调用 */
  onProgress?: (layer: HybridDedupLayer, status: 'start' | 'complete', detail?: string) => void;
  /** 当 false 时跳过 Layer 1 和 Layer 2，仅执行 Layer 0 + Layer 3 */
  pythonAvailable?: boolean;
  /** Optional per-run temp path cache for reusing downloaded files */
  tempCache?: TempPathCache;
}

export interface Layer0Result {
  /** 文件哈希/pHash/dHash 确认的重复对（索引对） */
  confirmedPairs: Array<{ i: number; j: number }>;
  /** Computed pHashes for all images (null if computation failed) */
  pHashes: (string | null)[];
  /** Computed dHashes for all images (null if computation failed) */
  dHashes: (string | null)[];
}

export interface Layer1Result {
  /** CLIP ≥ confirmed threshold 直接确认的重复对 */
  confirmedPairs: ClipCandidatePair[];
  /** 灰区候选对（需 Strict Threshold 或 LLM 判定） */
  grayZonePairs: ClipCandidatePair[];
}

export interface DedupGroup {
  /** 组内所有图片索引 */
  indices: number[];
  /** 选中保留的图片索引 */
  keepIndex: number;
}

export interface ImageRow {
  id: string;
  file_path: string;
  original_filename: string;
  sharpness_score: number | null;
  blur_status: string | null;
  width: number | null;
  height: number | null;
  file_size: number;
  status: string;
  trashed_reason: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// UnionFind
// ---------------------------------------------------------------------------

export class UnionFind {
  private parent: number[];
  private rank: number[];

  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.rank = new Array(n).fill(0);
  }

  find(x: number): number {
    if (this.parent[x] !== x) {
      this.parent[x] = this.find(this.parent[x]);
    }
    return this.parent[x];
  }

  union(x: number, y: number): void {
    const px = this.find(x);
    const py = this.find(y);
    if (px === py) return;
    if (this.rank[px] < this.rank[py]) {
      this.parent[px] = py;
    } else if (this.rank[px] > this.rank[py]) {
      this.parent[py] = px;
    } else {
      this.parent[py] = px;
      this.rank[px]++;
    }
  }

  /** 返回所有大小 ≥ 2 的连通分量 */
  getGroups(n: number): number[][] {
    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const root = this.find(i);
      if (!groups.has(root)) {
        groups.set(root, []);
      }
      groups.get(root)!.push(i);
    }
    return Array.from(groups.values()).filter(g => g.length >= 2);
  }
}


// ---------------------------------------------------------------------------
// Layer 0 — Hash 预过滤
// ---------------------------------------------------------------------------

/**
 * 计算文件 MD5 哈希。
 */
function computeFileMD5(filePath: string): string {
  const data = fs.readFileSync(filePath);
  return crypto.createHash('md5').update(data).digest('hex');
}

/**
 * Layer 0: 文件哈希精确匹配 + pHash/dHash 低距离匹配。
 *
 * - 文件 MD5 相同 → confirmedPairs
 * - pHash ≤ threshold 且 dHash ≤ threshold → confirmedPairs
 * - 哈希计算失败的图片跳过 Layer 0，传递给 Layer 1
 */
export async function runLayer0(
  rows: ImageRow[],
  options?: { hashHammingThreshold?: number; tempCache?: TempPathCache }
): Promise<Layer0Result> {
  const threshold = options?.hashHammingThreshold ?? HASH_HAMMING_THRESHOLD;
  const storageProvider = getStorageProvider();
  const tempCache = options?.tempCache;
  const n = rows.length;

  // Compute hashes for all images (parallel, 10 at a time)
  const fileMD5s: (string | null)[] = new Array(n).fill(null);
  const pHashes: (string | null)[] = new Array(n).fill(null);
  const dHashes: (string | null)[] = new Array(n).fill(null);

  const HASH_CONCURRENCY = 10;
  for (let waveStart = 0; waveStart < n; waveStart += HASH_CONCURRENCY) {
    const waveEnd = Math.min(waveStart + HASH_CONCURRENCY, n);
    await Promise.allSettled(
      Array.from({ length: waveEnd - waveStart }, (_, k) => waveStart + k).map(async (i) => {
        try {
          const localPath = tempCache
            ? await tempCache.get(rows[i].file_path)
            : await storageProvider.downloadToTemp(rows[i].file_path);
          try {
            fileMD5s[i] = computeFileMD5(localPath);
            const [pHash, dHash] = await Promise.all([
              computePHash(localPath),
              computeHash(localPath),
            ]);
            pHashes[i] = pHash;
            dHashes[i] = dHash;
          } finally {
            if (!tempCache) {
              removeTempDownloadCopySync(localPath, storageProvider); // never a local original (known-issues 12o)
            }
          }
        } catch (err) {
          console.warn(`[hybridDedup] Layer 0: hash computation failed for ${rows[i].id}: ${err}`);
        }
      })
    );
  }

  const confirmedPairs: Array<{ i: number; j: number }> = [];
  const confirmedIndices = new Set<number>();

  // Compare all pairs
  for (let i = 0; i < n; i++) {
    // Skip images with no hashes at all
    if (fileMD5s[i] === null && pHashes[i] === null && dHashes[i] === null) continue;

    for (let j = i + 1; j < n; j++) {
      if (fileMD5s[j] === null && pHashes[j] === null && dHashes[j] === null) continue;

      let isConfirmed = false;

      // Check file MD5 exact match
      if (fileMD5s[i] !== null && fileMD5s[j] !== null && fileMD5s[i] === fileMD5s[j]) {
        isConfirmed = true;
      }

      // Check pHash + dHash dual match
      if (!isConfirmed && pHashes[i] !== null && pHashes[j] !== null &&
          dHashes[i] !== null && dHashes[j] !== null) {
        const pDist = hammingDistance(pHashes[i]!, pHashes[j]!);
        const dDist = hammingDistance(dHashes[i]!, dHashes[j]!);
        if (pDist <= threshold && dDist <= threshold) {
          isConfirmed = true;
        }
      }

      if (isConfirmed) {
        confirmedPairs.push({ i, j });
        confirmedIndices.add(i);
        confirmedIndices.add(j);
      }
    }
  }

  return { confirmedPairs, pHashes, dHashes };
}


// ---------------------------------------------------------------------------
// Layer 1 — CLIP 三档粗筛
// ---------------------------------------------------------------------------

/**
 * Layer 1: 调用 Python CLIP 近邻搜索，返回确认对和灰区对。
 *
 * 对所有图片索引执行 CLIP 搜索（Layer 0 不再过滤索引）。
 * 返回的索引是相对于原始 rows 数组的全局索引。
 */
export async function runLayer1(
  rows: ImageRow[],
  remainingIndices: number[],
  pHashes: (string | null)[],
  dHashes: (string | null)[],
  options?: { clipTopK?: number; tempCache?: TempPathCache }
): Promise<Layer1Result> {
  if (remainingIndices.length < 2) {
    return { confirmedPairs: [], grayZonePairs: [] };
  }

  const storageProvider = getStorageProvider();
  const tempCache = options?.tempCache;

  // Download remaining images to temp paths for CLIP processing
  const tempPaths: string[] = [];
  const validIndices: number[] = [];

  for (const idx of remainingIndices) {
    try {
      const localPath = tempCache
        ? await tempCache.get(rows[idx].file_path)
        : await storageProvider.downloadToTemp(rows[idx].file_path);
      tempPaths.push(localPath);
      validIndices.push(idx);
    } catch (err) {
      console.warn(`[hybridDedup] Layer 1: failed to download ${rows[idx].id}: ${err}`);
    }
  }

  if (validIndices.length < 2) {
    // Clean up temp files only if not using cache
    if (!tempCache) {
      for (const p of tempPaths) {
        removeTempDownloadCopySync(p, storageProvider); // never a local original (known-issues 12o)
      }
    }
    return { confirmedPairs: [], grayZonePairs: [] };
  }

  // Build hash data for Python (local indices → hash info)
  const hashData: Record<number, { pHash: string | null; dHash: string | null; seqIndex: number }> = {};
  for (let localIdx = 0; localIdx < validIndices.length; localIdx++) {
    const globalIdx = validIndices[localIdx];
    hashData[localIdx] = {
      pHash: pHashes[globalIdx] ?? null,
      dHash: dHashes[globalIdx] ?? null,
      seqIndex: globalIdx,
    };
  }

  try {
    const clipResult = await clipNeighborSearch(tempPaths, hashData, {
      topK: options?.clipTopK,
    });

    // Map local indices back to global indices
    const confirmedPairs: ClipCandidatePair[] = clipResult.confirmedPairs.map(p => ({
      i: validIndices[p.i],
      j: validIndices[p.j],
      similarity: p.similarity,
    }));

    const grayZonePairs: ClipCandidatePair[] = clipResult.grayZonePairs.map(p => ({
      i: validIndices[p.i],
      j: validIndices[p.j],
      similarity: p.similarity,
    }));

    return { confirmedPairs, grayZonePairs };
  } finally {
    // Clean up temp files only if not using cache
    if (!tempCache) {
      for (const p of tempPaths) {
        removeTempDownloadCopySync(p, storageProvider); // never a local original (known-issues 12o)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// DINOv2 + FAISS dedup (ML-enhanced Layer 1 alternative)
// ---------------------------------------------------------------------------

/**
 * ML-enhanced dedup using DINOv2 embeddings + FAISS cosine similarity.
 * Returns confirmed duplicate pairs directly (no gray zone — FAISS threshold is definitive).
 * Falls back to CLIP Layer 1 if ML service is unavailable.
 */
async function runDINOv2Dedup(
  rows: ImageRow[],
  indices: number[],
  options?: { tempCache?: TempPathCache; threshold?: number }
): Promise<Array<{ i: number; j: number }>> {
  if (indices.length < 2) return [];

  const storageProvider = getStorageProvider();
  const tempCache = options?.tempCache;
  const threshold = options?.threshold ?? 0.92;

  // Download images to temp paths
  const tempPaths: string[] = [];
  const validIndices: number[] = [];

  for (const idx of indices) {
    try {
      const localPath = tempCache
        ? await tempCache.get(rows[idx].file_path)
        : await storageProvider.downloadToTemp(rows[idx].file_path);
      tempPaths.push(localPath);
      validIndices.push(idx);
    } catch (err) {
      console.warn(`[hybridDedup] DINOv2: failed to download ${rows[idx].id}: ${err}`);
    }
  }

  if (validIndices.length < 2) return [];

  try {
    // Extract DINOv2 embeddings
    console.log(`[hybridDedup] DINOv2: extracting embeddings for ${validIndices.length} images...`);
    const embeddingResults = await extractEmbeddings(tempPaths);
    const embeddings = embeddingResults.map(r => r.embedding);

    // Find duplicate pairs via FAISS — direct evidence edges only
    console.log(`[hybridDedup] DINOv2: FAISS duplicate detection (threshold=${threshold})...`);
    const pairs = await findDuplicatePairs(embeddings, threshold);

    const confirmedPairs: Array<{ i: number; j: number }> = [];
    for (const pair of pairs) {
      confirmedPairs.push({
        i: validIndices[pair.i],
        j: validIndices[pair.j],
      });
    }

    console.log(`[hybridDedup] DINOv2: ${confirmedPairs.length} confirmed pairs (direct edges)`);
    return confirmedPairs;
  } finally {
    if (!tempCache) {
      for (const p of tempPaths) {
        removeTempDownloadCopySync(p, storageProvider); // never a local original (known-issues 12o)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Strict Threshold 回退
// ---------------------------------------------------------------------------

/**
 * 对所有灰区对应用严格阈值回退。
 * similarity ≥ 0.955 → confirmed，否则丢弃。
 */
export function applyStrictThresholdToGrayPairs(
  grayZonePairs: ClipCandidatePair[]
): Array<{ i: number; j: number }> {
  const confirmed: Array<{ i: number; j: number }> = [];
  for (const pair of grayZonePairs) {
    if (applyStrictThreshold(pair.similarity)) {
      confirmed.push({ i: pair.i, j: pair.j });
    }
  }
  return confirmed;
}


// ---------------------------------------------------------------------------
// Layer 3 — Union-Find 分组 + 质量选择
// ---------------------------------------------------------------------------

/**
 * Layer 3: 合并所有确认对为重复组，选出每组最佳保留，更新数据库状态。
 *
 * @param rows - 所有图片行
 * @param allConfirmedPairs - 来自 Layer 0 + Layer 1 confirmed + Strict Threshold 确认的所有对
 * @returns DedupGroup 列表
 */
export async function runLayer3(
  rows: ImageRow[],
  allConfirmedPairs: Array<{ i: number; j: number }>,
  options?: { tempCache?: TempPathCache }
): Promise<{ groups: DedupGroup[]; kept: string[]; removed: string[] }> {
  const n = rows.length;
  const tempCache = options?.tempCache;

  if (allConfirmedPairs.length === 0) {
    return {
      groups: [],
      kept: rows.map(r => r.id),
      removed: [],
    };
  }

  // Union-Find merge
  const uf = new UnionFind(n);
  for (const pair of allConfirmedPairs) {
    uf.union(pair.i, pair.j);
  }

  const rawGroups = uf.getGroups(n);
  const storageProvider = getStorageProvider();
  const db = getDb();

  const dedupGroups: DedupGroup[] = [];
  const removedSet = new Set<number>();

  for (const groupIndices of rawGroups) {
    // Partition into active and trashed indices
    const activeIndices = groupIndices.filter(idx => rows[idx].status === 'active');
    const candidateIndices = activeIndices.length > 0 ? activeIndices : groupIndices;

    // If exactly one active image exists, select it directly without quality scoring
    let keepIndex: number;
    if (activeIndices.length === 1) {
      keepIndex = activeIndices[0];
    } else {
      // Compute quality scores for candidates — try ML-enhanced first
      const candidatePaths: string[] = [];
      const candidateIds: string[] = [];
      for (const idx of candidateIndices) {
        try {
          const localPath = tempCache
            ? await tempCache.get(rows[idx].file_path)
            : await storageProvider.downloadToTemp(rows[idx].file_path);
          candidatePaths.push(localPath);
          candidateIds.push(rows[idx].id);
        } catch {
          candidatePaths.push('');
          candidateIds.push(rows[idx].id);
        }
      }

      const mlScores = await computeMLEnhancedQuality(
        candidatePaths.filter(p => p !== ''),
        candidateIds.filter((_, i) => candidatePaths[i] !== '')
      );
      const scoreMap = new Map(mlScores.map(s => [s.mediaId, s.score]));

      const scores: number[] = candidateIds.map(id => scoreMap.get(id) ?? 0);

      // Find best (highest quality score) among candidates
      let bestCandidateIdx = 0;
      for (let k = 1; k < candidateIndices.length; k++) {
        if (scores[k] > scores[bestCandidateIdx]) {
          bestCandidateIdx = k;
        } else if (scores[k] === scores[bestCandidateIdx]) {
          // Tie-break: higher resolution
          const resA = (rows[candidateIndices[bestCandidateIdx]].width ?? 0) * (rows[candidateIndices[bestCandidateIdx]].height ?? 0);
          const resB = (rows[candidateIndices[k]].width ?? 0) * (rows[candidateIndices[k]].height ?? 0);
          if (resB > resA) {
            bestCandidateIdx = k;
          } else if (resB === resA) {
            // Tie-break: larger file size
            if (rows[candidateIndices[k]].file_size > rows[candidateIndices[bestCandidateIdx]].file_size) {
              bestCandidateIdx = k;
            } else if (rows[candidateIndices[k]].file_size === rows[candidateIndices[bestCandidateIdx]].file_size) {
              // Tie-break: earlier in sequence (lower index)
              if (candidateIndices[k] < candidateIndices[bestCandidateIdx]) {
                bestCandidateIdx = k;
              }
            }
          }
        }
      }

      keepIndex = candidateIndices[bestCandidateIdx];
    }
    dedupGroups.push({ indices: groupIndices, keepIndex });

    // Mark non-best as removed; a photo the user restored stays (trash-zone 需求 1)
    for (let k = 0; k < groupIndices.length; k++) {
      const idx = groupIndices[k];
      if (idx === keepIndex) continue;
      if (rows[idx].status !== 'trashed' && isUserKept(db, rows[idx].id)) {
        console.log(`[userKeeps] stage=hybrid_dedup mediaId=${rows[idx].id} kept (restored by the user)`);
        continue;
      }
      removedSet.add(idx);

      const row = rows[idx];
      if (row.status === 'trashed') {
        // Already trashed → append ',duplicate' to reason
        const newReason = row.trashed_reason
          ? `${row.trashed_reason},duplicate`
          : 'duplicate';
        db.prepare(
          'UPDATE media_items SET trashed_reason = ? WHERE id = ?'
        ).run(newReason, row.id);
      } else {
        // Active → trash with reason 'duplicate'
        trashWithRelation(db, { mediaId: row.id, stage: 'hybrid_dedup' }, () => {
          const r = db.prepare(
            `UPDATE media_items SET status = 'trashed', trashed_reason = 'duplicate' WHERE id = ? AND ${NOT_USER_KEPT_SQL}`
          ).run(row.id);
          if (r.changes > 0) recordTrashLink(db, { removedId: row.id, keeperId: rows[keepIndex].id, reason: 'duplicate', stage: 'hybrid_dedup' });
          return r.changes;
        });
      }
    }
  }

  // Build kept/removed lists
  const kept: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < n; i++) {
    if (removedSet.has(i)) {
      removed.push(rows[i].id);
    } else {
      kept.push(rows[i].id);
    }
  }

  return { groups: dedupGroups, kept, removed };
}


// ---------------------------------------------------------------------------
// Main Entry — hybridDeduplicate
// ---------------------------------------------------------------------------

/**
 * 四层混合去重入口。
 *
 * Layer 0: Hash 预过滤
 * Layer 1: CLIP 三档粗筛
 * Layer 2: LLM 逐对精判（有已配置 provider 时）/ Strict Threshold 回退（无 provider 时）
 * Layer 3: Union-Find 分组 + 质量选择
 *
 * 自动检测已配置的 LLM provider，支持级联回退。
 * 无 provider 时保持 MVP 行为（Strict Threshold 回退）。
 * 返回与现有 DedupResult 兼容的结果。
 */
export async function hybridDeduplicate(
  tripId: string,
  options?: HybridDedupOptions
): Promise<DedupResult> {
  const db = getDb();

  // Query all active + trashed images for the trip, ordered by created_at
  const rows = db.prepare(
    `SELECT id, file_path, original_filename, sharpness_score, blur_status, width, height,
            file_size, status, trashed_reason, created_at
     FROM media_items
     WHERE trip_id = ? AND media_type = 'image' AND status = 'active'
     ORDER BY created_at ASC`
  ).all(tripId) as ImageRow[];

  if (rows.length < 2) {
    return {
      kept: rows.map(r => r.id),
      removed: [],
      removedCount: 0,
    };
  }

  const onProgress = options?.onProgress;
  const tempCache = options?.tempCache;

  console.log(`[hybridDedup] Starting hybrid dedup for trip ${tripId} with ${rows.length} images`);

  // ---- Layer 0: Hash 预过滤 ----
  onProgress?.('layer0', 'start');
  console.log('[hybridDedup] Layer 0: Hash pre-filter...');
  const layer0Result = await runLayer0(rows, {
    hashHammingThreshold: options?.hashHammingThreshold,
    tempCache,
  });
  console.log(`[hybridDedup] Layer 0: ${layer0Result.confirmedPairs.length} confirmed pairs, ${rows.length} total passed to Layer 1`);
  onProgress?.('layer0', 'complete', `${layer0Result.confirmedPairs.length} confirmed, ${rows.length} total passed to Layer 1`);

  // ---- Python unavailable fallback: skip Layer 1 & 2, go straight to Layer 3 ----
  if (options?.pythonAvailable === false) {
    console.log('[hybridDedup] Python unavailable — skipping Layer 1 & 2, proceeding to Layer 3 with Layer 0 results only');

    onProgress?.('layer3', 'start');
    console.log('[hybridDedup] Layer 3: Union-Find grouping + quality selection...');
    const layer3Result = await runLayer3(rows, [...layer0Result.confirmedPairs], { tempCache });
    console.log(`[hybridDedup] Layer 3: ${layer3Result.groups.length} groups, ${layer3Result.removed.length} removed`);
    onProgress?.('layer3', 'complete', `${layer3Result.groups.length} groups, ${layer3Result.removed.length} removed`);

    return {
      kept: layer3Result.kept,
      removed: layer3Result.removed,
      removedCount: layer3Result.removed.length,
    };
  }

  // Reuse pHash/dHash from Layer 0 for Layer 1
  const allIndices = Array.from({ length: rows.length }, (_, i) => i);

  // ---- Try ML-enhanced dedup (DINOv2 + FAISS) first, fall back to CLIP ----
  let mlDedupPairs: Array<{ i: number; j: number }> | null = null;
  let usedMLDedup = false;

  const mlAvailable = await isMLServiceAvailable();
  if (mlAvailable) {
    try {
      onProgress?.('layer1', 'start');
      console.log('[hybridDedup] Layer 1 (ML): DINOv2 + FAISS dedup...');
      const dinoThreshold = PROCESS_THRESHOLDS.dinov2DedupThreshold;
      mlDedupPairs = await runDINOv2Dedup(rows, allIndices, { tempCache, threshold: dinoThreshold });
      usedMLDedup = true;
      console.log(`[hybridDedup] Layer 1 (ML): ${mlDedupPairs.length} confirmed pairs via DINOv2`);
      onProgress?.('layer1', 'complete', `${mlDedupPairs.length} confirmed pairs (DINOv2+FAISS)`);
    } catch (err) {
      console.warn(`[hybridDedup] DINOv2 dedup failed, falling back to CLIP: ${err}`);
      mlDedupPairs = null;
    }
  }

  if (!usedMLDedup) {
    // ---- Layer 1: CLIP 三档粗筛 (fallback) ----
    onProgress?.('layer1', 'start');
    console.log('[hybridDedup] Layer 1: CLIP coarse filter...');
    const layer1Result = await runLayer1(rows, allIndices, layer0Result.pHashes, layer0Result.dHashes, {
      clipTopK: options?.clipTopK,
      tempCache,
    });
    console.log(`[hybridDedup] Layer 1: ${layer1Result.confirmedPairs.length} confirmed, ${layer1Result.grayZonePairs.length} gray zone`);
    onProgress?.('layer1', 'complete', `${layer1Result.confirmedPairs.length} confirmed, ${layer1Result.grayZonePairs.length} gray zone`);

    // ---- Layer 2 / Strict Threshold: 灰区对判定 ----
    let grayConfirmedPairs: Array<{ i: number; j: number }> = [];

    if (layer1Result.grayZonePairs.length > 0) {
      // Detect configured LLM providers
      const providers = detectConfiguredProviders(options?.preferredProvider);

      if (providers.length > 0) {
        // Layer 2: LLM 逐对精判
        onProgress?.('layer2', 'start');
        console.log(`[hybridDedup] Layer 2: LLM pair review with ${providers.length} provider(s) [${providers.map(p => p.type).join(', ')}]...`);

        // Build PairReviewRequest list — download images to temp for LLM review
        const pairRequests: PairReviewRequest[] = [];
        const tempFilePaths: string[] = [];
        const pairIndexMap: Array<{ i: number; j: number }> = [];

        for (const grayPair of layer1Result.grayZonePairs) {
          try {
            const sp = getStorageProvider();
            const localPathA = tempCache
              ? await tempCache.get(rows[grayPair.i].file_path)
              : await sp.downloadToTemp(rows[grayPair.i].file_path);
            const localPathB = tempCache
              ? await tempCache.get(rows[grayPair.j].file_path)
              : await sp.downloadToTemp(rows[grayPair.j].file_path);
            if (!tempCache) {
              tempFilePaths.push(localPathA, localPathB);
            }

            pairRequests.push({
              imageA: { id: rows[grayPair.i].id, filePath: localPathA },
              imageB: { id: rows[grayPair.j].id, filePath: localPathB },
              clipSimilarity: grayPair.similarity,
            });
            pairIndexMap.push({ i: grayPair.i, j: grayPair.j });
          } catch (err) {
            console.warn(`[hybridDedup] Layer 2: failed to download images for pair (${rows[grayPair.i].id}, ${rows[grayPair.j].id}): ${err}`);
            // Fall back to strict threshold for this pair
            if (applyStrictThreshold(grayPair.similarity)) {
              grayConfirmedPairs.push({ i: grayPair.i, j: grayPair.j });
            }
          }
        }

        try {
          if (pairRequests.length > 0) {
            const reviewResults = await reviewPairs(pairRequests, providers);

            let llmSuccessCount = 0;
            let llmFallbackCount = 0;

            for (let k = 0; k < reviewResults.length; k++) {
              const result = reviewResults[k];
              if (result.isDuplicate) {
                grayConfirmedPairs.push(pairIndexMap[k]);
              }
              if (result.fellBackToThreshold) {
                llmFallbackCount++;
              } else {
                llmSuccessCount++;
              }
            }

            // Check if all LLM calls failed (all fell back to threshold)
            if (llmSuccessCount === 0 && llmFallbackCount > 0) {
              console.warn(
                `[hybridDedup] Layer 2: All LLM providers failed for all ${llmFallbackCount} gray zone pairs. ` +
                `Results are based on Strict Threshold fallback. LLM dedup is currently unavailable.`
              );
            } else {
              console.log(
                `[hybridDedup] Layer 2: ${llmSuccessCount} pairs reviewed by LLM, ${llmFallbackCount} fell back to threshold, ` +
                `${grayConfirmedPairs.length} confirmed as duplicates`
              );
            }
          }
        } finally {
          // Clean up temp files only if not using cache
          if (!tempCache) {
            for (const p of tempFilePaths) {
              removeTempDownloadCopySync(p, getStorageProvider()); // never a local original (known-issues 12o)
            }
          }
        }

        onProgress?.('layer2', 'complete', `${grayConfirmedPairs.length} confirmed from ${layer1Result.grayZonePairs.length} gray zone pairs`);
      } else {
        // No providers available — Strict Threshold 回退 (MVP behavior)
        onProgress?.('strictThreshold', 'start');
        console.log('[hybridDedup] No LLM providers configured. Strict Threshold fallback for gray zone pairs...');
        grayConfirmedPairs = applyStrictThresholdToGrayPairs(layer1Result.grayZonePairs);
        console.log(`[hybridDedup] Strict Threshold: ${grayConfirmedPairs.length} confirmed from ${layer1Result.grayZonePairs.length} gray zone pairs`);
        onProgress?.('strictThreshold', 'complete', `${grayConfirmedPairs.length} confirmed from ${layer1Result.grayZonePairs.length} gray zone pairs`);
      }
    }

    // Combine CLIP results
    mlDedupPairs = [
      ...layer1Result.confirmedPairs.map(p => ({ i: p.i, j: p.j })),
      ...grayConfirmedPairs,
    ];
  }

  // ---- Layer 3: Union-Find 分组 + 质量选择 ----
  onProgress?.('layer3', 'start');
  console.log('[hybridDedup] Layer 3: Union-Find grouping + quality selection...');
  const allConfirmedPairs: Array<{ i: number; j: number }> = [
    ...layer0Result.confirmedPairs,
    ...(mlDedupPairs ?? []),
  ];

  const layer3Result = await runLayer3(rows, allConfirmedPairs, { tempCache });
  console.log(`[hybridDedup] Layer 3: ${layer3Result.groups.length} groups, ${layer3Result.removed.length} removed`);
  onProgress?.('layer3', 'complete', `${layer3Result.groups.length} groups, ${layer3Result.removed.length} removed`);

  return {
    kept: layer3Result.kept,
    removed: layer3Result.removed,
    removedCount: layer3Result.removed.length,
  };
}


// ---------------------------------------------------------------------------
// Pure Assessment — assessDedup
// ---------------------------------------------------------------------------

/**
 * Pure four-layer hybrid dedup assessment.
 *
 * Unlike `hybridDeduplicate`, this function:
 * - Does NOT read or write DB state
 * - Self-detects Python/ML availability via isPythonAvailable() / isMLServiceAvailable()
 * - Tracks download failures in skippedIndices/skippedReasons
 * - Tracks which capabilities were actually used
 * - Returns a DedupAssessment with full evidence trail
 *
 * All decision inputs come from function arguments (rows) or pure helper outputs.
 */
export async function assessDedup(
  rows: ImageRow[],
  tempCache: TempPathCache,
): Promise<DedupAssessment> {
  const n = rows.length;
  const capabilitiesUsed = { hash: false, clip: false, dinov2: false, llm: false };
  const evidenceByPair: DedupAssessment['evidenceByPair'] = [];
  const skippedIndices: number[] = [];
  const skippedReasons: Record<number, string> = {};

  if (n < 2) {
    return {
      confirmedPairs: [],
      groups: [],
      kept: rows.map(r => r.id),
      removed: [],
      skippedIndices,
      skippedReasons,
      capabilitiesUsed,
      evidenceByPair,
    };
  }

  console.log(`[assessDedup] Starting pure dedup assessment for ${n} images`);

  // ---- Layer 0: Hash pre-filter ----
  console.log('[assessDedup] Layer 0: Hash pre-filter...');
  const layer0Result = await runLayer0(rows, { tempCache });
  if (layer0Result.confirmedPairs.length > 0) {
    capabilitiesUsed.hash = true;
  }

  // Record hash evidence
  for (const pair of layer0Result.confirmedPairs) {
    evidenceByPair.push({ i: pair.i, j: pair.j, hashMatched: true });
  }

  console.log(`[assessDedup] Layer 0: ${layer0Result.confirmedPairs.length} confirmed pairs`);

  // ---- Detect Python/ML availability ----
  const pythonOk = isPythonAvailable();
  const mlOk = await isMLServiceAvailable();

  let mlDedupPairs: Array<{ i: number; j: number }> | null = null;
  let usedMLDedup = false;

  if (!pythonOk) {
    console.log('[assessDedup] Python unavailable — skipping Layer 1 & 2');
  } else {
    const allIndices = Array.from({ length: n }, (_, i) => i);

    // ---- Try DINOv2 + FAISS first ----
    if (mlOk) {
      try {
        console.log('[assessDedup] Layer 1 (ML): DINOv2 + FAISS dedup...');
        const dinoThreshold = PROCESS_THRESHOLDS.dinov2DedupThreshold;
        mlDedupPairs = await runDINOv2DedupTracked(
          rows, allIndices, tempCache, dinoThreshold, skippedIndices, skippedReasons,
        );
        usedMLDedup = true;
        capabilitiesUsed.dinov2 = true;

        // Record DINOv2 evidence (no per-pair score available from FAISS groups)
        for (const pair of mlDedupPairs) {
          evidenceByPair.push({ i: pair.i, j: pair.j, dinoScore: undefined });
        }

        console.log(`[assessDedup] Layer 1 (ML): ${mlDedupPairs.length} confirmed pairs via DINOv2`);
      } catch (err) {
        console.warn(`[assessDedup] DINOv2 dedup failed, falling back to CLIP: ${err}`);
        mlDedupPairs = null;
      }
    }

    // ---- CLIP fallback ----
    if (!usedMLDedup) {
      console.log('[assessDedup] Layer 1: CLIP coarse filter...');
      const layer1Result = await runLayer1(rows, allIndices, layer0Result.pHashes, layer0Result.dHashes, {
        tempCache,
      });

      if (layer1Result.confirmedPairs.length > 0 || layer1Result.grayZonePairs.length > 0) {
        capabilitiesUsed.clip = true;
      }

      // Record CLIP evidence for confirmed pairs
      for (const pair of layer1Result.confirmedPairs) {
        evidenceByPair.push({ i: pair.i, j: pair.j, clipScore: pair.similarity });
      }

      console.log(`[assessDedup] Layer 1: ${layer1Result.confirmedPairs.length} confirmed, ${layer1Result.grayZonePairs.length} gray zone`);

      // ---- Layer 2: LLM or Strict Threshold for gray zone ----
      let grayConfirmedPairs: Array<{ i: number; j: number }> = [];

      if (layer1Result.grayZonePairs.length > 0) {
        const providers = detectConfiguredProviders();

        if (providers.length > 0) {
          console.log(`[assessDedup] Layer 2: LLM pair review with ${providers.length} provider(s)...`);

          const pairRequests: PairReviewRequest[] = [];
          const pairIndexMap: Array<{ i: number; j: number }> = [];

          for (const grayPair of layer1Result.grayZonePairs) {
            try {
              const localPathA = await tempCache.get(rows[grayPair.i].file_path);
              const localPathB = await tempCache.get(rows[grayPair.j].file_path);

              pairRequests.push({
                imageA: { id: rows[grayPair.i].id, filePath: localPathA },
                imageB: { id: rows[grayPair.j].id, filePath: localPathB },
                clipSimilarity: grayPair.similarity,
              });
              pairIndexMap.push({ i: grayPair.i, j: grayPair.j });
            } catch (err) {
              console.warn(`[assessDedup] Layer 2: download failed for pair (${rows[grayPair.i].id}, ${rows[grayPair.j].id}): ${err}`);
              if (applyStrictThreshold(grayPair.similarity)) {
                grayConfirmedPairs.push({ i: grayPair.i, j: grayPair.j });
                evidenceByPair.push({ i: grayPair.i, j: grayPair.j, clipScore: grayPair.similarity });
              }
            }
          }

          if (pairRequests.length > 0) {
            const reviewResults = await reviewPairs(pairRequests, providers);
            let llmSuccessCount = 0;

            for (let k = 0; k < reviewResults.length; k++) {
              const result = reviewResults[k];
              const pairIdx = pairIndexMap[k];
              if (result.isDuplicate) {
                grayConfirmedPairs.push(pairIdx);
              }
              if (!result.fellBackToThreshold) {
                llmSuccessCount++;
                evidenceByPair.push({
                  i: pairIdx.i,
                  j: pairIdx.j,
                  clipScore: pairRequests[k].clipSimilarity,
                  llmConfirmed: result.isDuplicate,
                });
              } else {
                evidenceByPair.push({
                  i: pairIdx.i,
                  j: pairIdx.j,
                  clipScore: pairRequests[k].clipSimilarity,
                });
              }
            }

            if (llmSuccessCount > 0) {
              capabilitiesUsed.llm = true;
            }
          }
        } else {
          console.log('[assessDedup] No LLM providers — Strict Threshold fallback for gray zone...');
          const strictConfirmed = applyStrictThresholdToGrayPairs(layer1Result.grayZonePairs);
          grayConfirmedPairs = strictConfirmed;

          for (const grayPair of layer1Result.grayZonePairs) {
            evidenceByPair.push({ i: grayPair.i, j: grayPair.j, clipScore: grayPair.similarity });
          }
        }
      }

      mlDedupPairs = [
        ...layer1Result.confirmedPairs.map(p => ({ i: p.i, j: p.j })),
        ...grayConfirmedPairs,
      ];
    }
  }

  // ---- Layer 3: Pure Union-Find grouping + quality selection (no DB) ----
  const allConfirmedPairs: Array<{ i: number; j: number }> = [
    ...layer0Result.confirmedPairs,
    ...(mlDedupPairs ?? []),
  ];

  console.log(`[assessDedup] Layer 3: Union-Find grouping with ${allConfirmedPairs.length} confirmed pairs...`);

  const { groups, kept, removed } = runPureLayer3(rows, allConfirmedPairs, tempCache);

  console.log(`[assessDedup] Layer 3: ${groups.length} groups, ${removed.length} removed`);

  return {
    confirmedPairs: allConfirmedPairs,
    groups,
    kept,
    removed,
    skippedIndices,
    skippedReasons,
    capabilitiesUsed,
    evidenceByPair,
  };
}


// ---------------------------------------------------------------------------
// Pure Layer 3 — Union-Find grouping + quality selection (no DB writes)
// ---------------------------------------------------------------------------

/**
 * Pure Layer 3: groups confirmed pairs via Union-Find and selects the best
 * image per group using row metadata + sharpness scoring.
 * No DB reads or writes.
 *
 * Quality selection priority:
 * 1. Sharpness score (higher = sharper = better) — strongest signal
 * 2. Resolution (width × height)
 * 3. File size
 * 4. Earlier index (tie-break)
 */
function runPureLayer3(
  rows: ImageRow[],
  allConfirmedPairs: Array<{ i: number; j: number }>,
  _tempCache: TempPathCache,
): { groups: DedupAssessment['groups']; kept: string[]; removed: string[] } {
  const n = rows.length;

  if (allConfirmedPairs.length === 0) {
    return {
      groups: [],
      kept: rows.map(r => r.id),
      removed: [],
    };
  }

  const uf = new UnionFind(n);
  for (const pair of allConfirmedPairs) {
    uf.union(pair.i, pair.j);
  }

  const rawGroups = uf.getGroups(n);
  const dedupGroups: DedupAssessment['groups'] = [];
  const removedSet = new Set<number>();

  for (const groupIndices of rawGroups) {
    const candidateIndices = groupIndices;

    // ---- Blur veto: if any candidate is 'clear', exclude 'suspect' candidates ----
    const hasClear = candidateIndices.some(idx => rows[idx].blur_status === 'clear');
    const effectiveCandidates = hasClear
      ? candidateIndices.filter(idx => rows[idx].blur_status !== 'suspect')
      : candidateIndices;
    // If filtering removed everyone (shouldn't happen), fall back to all candidates
    const finalCandidates = effectiveCandidates.length > 0 ? effectiveCandidates : candidateIndices;

    // Compute quality score for each candidate
    // Sharpness is the primary signal — blurry images should never win
    let bestIdx = 0;
    for (let k = 1; k < finalCandidates.length; k++) {
      const bestRow = rows[finalCandidates[bestIdx]];
      const currRow = rows[finalCandidates[k]];

      const bestSharp = bestRow.sharpness_score ?? 0;
      const currSharp = currRow.sharpness_score ?? 0;

      // Primary: sharpness (higher wins, 20% tolerance band)
      if (currSharp > bestSharp * 1.2) {
        // Current is significantly sharper
        bestIdx = k;
      } else if (currSharp < bestSharp * 0.8) {
        // Best is significantly sharper — keep best
      } else {
        // Similar sharpness — use resolution as tie-break
        const resA = (bestRow.width ?? 0) * (bestRow.height ?? 0);
        const resB = (currRow.width ?? 0) * (currRow.height ?? 0);

        if (resB > resA) {
          bestIdx = k;
        } else if (resB === resA) {
          if (currRow.file_size > bestRow.file_size) {
            bestIdx = k;
          } else if (currRow.file_size === bestRow.file_size) {
            if (finalCandidates[k] < finalCandidates[bestIdx]) {
              bestIdx = k;
            }
          }
        }
      }
    }

    const keepIndex = finalCandidates[bestIdx];
    dedupGroups.push({ indices: groupIndices, keepIndex });

    for (const idx of groupIndices) {
      if (idx !== keepIndex) {
        removedSet.add(idx);
      }
    }
  }

  const kept: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < n; i++) {
    if (removedSet.has(i)) {
      removed.push(rows[i].id);
    } else {
      kept.push(rows[i].id);
    }
  }

  return { groups: dedupGroups, kept, removed };
}


// ---------------------------------------------------------------------------
// DINOv2 dedup with skip tracking (for assessDedup)
// ---------------------------------------------------------------------------

/**
 * Same as runDINOv2Dedup but tracks download failures in skippedIndices/skippedReasons.
 */
async function runDINOv2DedupTracked(
  rows: ImageRow[],
  indices: number[],
  tempCache: TempPathCache,
  threshold: number,
  skippedIndices: number[],
  skippedReasons: Record<number, string>,
): Promise<Array<{ i: number; j: number }>> {
  if (indices.length < 2) return [];

  const tempPaths: string[] = [];
  const validIndices: number[] = [];

  for (const idx of indices) {
    try {
      const localPath = await tempCache.get(rows[idx].file_path);
      tempPaths.push(localPath);
      validIndices.push(idx);
    } catch (err) {
      console.warn(`[assessDedup] DINOv2: failed to download ${rows[idx].id}: ${err}`);
      skippedIndices.push(idx);
      skippedReasons[idx] = `Download failed: ${err}`;
    }
  }

  if (validIndices.length < 2) return [];

  console.log(`[assessDedup] DINOv2: extracting embeddings for ${validIndices.length} images...`);
  const embeddingResults = await extractEmbeddings(tempPaths);
  const embeddings = embeddingResults.map(r => r.embedding);

  console.log(`[assessDedup] DINOv2: FAISS duplicate detection (threshold=${threshold})...`);
  const pairs = await findDuplicatePairs(embeddings, threshold);

  const confirmedPairs: Array<{ i: number; j: number }> = [];
  for (const pair of pairs) {
    confirmedPairs.push({
      i: validIndices[pair.i],
      j: validIndices[pair.j],
    });
  }

  console.log(`[assessDedup] DINOv2: ${confirmedPairs.length} confirmed pairs (direct edges)`);
  return confirmedPairs;
}
