import { describe, it, expect } from 'vitest';
import { formatTrashedReason, TRASHED_REASON_LABELS } from './trashReasons';

// Every code the server writes to media_items.trashed_reason (grep of server/src, 2026-12).
const SERVER_CODES = [
  'manual', 'upload_cancelled', 'blur', 'overexposure', 'duplicate', 'exact_duplicate',
  'near_duplicate_worse', 'global_similarity', 'global_similarity_after_vlm', 'ai_screening',
  'blurry', 'low_subject_quality', 'low_aesthetic_quality', 'low_video_value', 'scene_redundant',
];

describe('formatTrashedReason', () => {
  it('has a Chinese label for every server trash reason code', () => {
    for (const code of SERVER_CODES) {
      expect(TRASHED_REASON_LABELS[code], code).toBeTruthy();
      expect(formatTrashedReason(code)).not.toMatch(/[a-z_]{3,}/);
    }
  });

  it('translates comma-joined codes from old records', () => {
    expect(formatTrashedReason('blur,duplicate')).toBe('本地检测：明显模糊、与相似照片重复，已保留更好的一张');
    expect(formatTrashedReason(' low_video_value , overexposure ')).toBe('AI 审片：画面内容较少、曝光过度');
  });

  it('keeps unknown codes visible for matching with logs', () => {
    expect(formatTrashedReason('something_new')).toBe('其他原因（something_new）');
  });

  it('handles empty values', () => {
    expect(formatTrashedReason(null)).toBe('未记录原因');
    expect(formatTrashedReason('')).toBe('未记录原因');
  });
});
