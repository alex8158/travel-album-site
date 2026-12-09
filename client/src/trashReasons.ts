/**
 * Chinese labels for media_items.trashed_reason codes. The stored codes stay
 * unchanged (they match the server logs); only the display is translated.
 * Old records may hold several codes joined by commas (e.g. "blur,duplicate").
 */
export const TRASHED_REASON_LABELS: Record<string, string> = {
  manual: '手动移入回收站',
  upload_cancelled: '上传已取消',
  // Local checks before AI
  blur: '本地检测：明显模糊',
  overexposure: '曝光过度',
  duplicate: '与相似照片重复，已保留更好的一张',
  exact_duplicate: '完全相同的重复照片',
  near_duplicate_worse: '相似照片中较差的一张',
  global_similarity: '与其他照片高度相似',
  global_similarity_after_vlm: '与保留的照片高度相似',
  // AI review / scene dedup
  ai_screening: 'AI 初筛未通过',
  blurry: 'AI 审片：主体模糊',
  low_subject_quality: 'AI 审片：主体看不清或被遮挡',
  low_aesthetic_quality: 'AI 审片：构图欠佳',
  low_video_value: 'AI 审片：画面内容较少',
  scene_redundant: '同场景已有更好的照片',
};

/** "blur,duplicate" → "本地检测：明显模糊、与相似照片重复，已保留更好的一张". Unknown codes show as "其他原因（code）". */
export function formatTrashedReason(reason: string | null | undefined): string {
  if (!reason || !reason.trim()) return '未记录原因';
  return reason
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((r) => TRASHED_REASON_LABELS[r] ?? `其他原因（${r}）`)
    .join('、');
}
