// 重新处理 re-evaluates photos that earlier runs moved to the trash automatically, and leaves the user's own
// trash choices alone (user acceptance item, 2026-12).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { getDb, closeDb } from '../../database';
import { reopenAutoTrashedImages, USER_TRASH_REASONS } from './runTripProcessingPipeline';

describe('reopenAutoTrashedImages', () => {
  let trip: string;
  let other: string;
  const add = (tripId: string, status: string, reason: string | null, type: 'image' | 'video' = 'image') => {
    const id = randomUUID();
    getDb().prepare(
      `INSERT INTO media_items (id, trip_id, file_path, media_type, mime_type, original_filename, file_size, status, trashed_reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'f', 1, ?, ?, ?)`,
    ).run(id, tripId, `${tripId}/originals/${id}`, type, type === 'image' ? 'image/jpeg' : 'video/mp4', status, reason, new Date().toISOString());
    return id;
  };
  const row = (id: string) => getDb().prepare('SELECT status, trashed_reason FROM media_items WHERE id = ?').get(id);

  beforeEach(() => {
    trip = randomUUID(); other = randomUUID();
    const now = new Date().toISOString();
    for (const t of [trip, other]) getDb().prepare('INSERT INTO trips (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(t, 'r', now, now);
  });
  afterEach(() => closeDb());

  it('reopens every automatic reason, keeps manual / upload_cancelled / reason-less trash, videos and other trips', () => {
    const auto = ['blur', 'duplicate', 'scene_redundant', 'low_video_value', 'low_aesthetic_quality', 'blurry',
      'global_similarity_after_vlm', 'overexposure', 'blur,duplicate', 'ai_screening'].map((r) => [r, add(trip, 'trashed', r)] as const);
    const manual = add(trip, 'trashed', 'manual');
    const cancelled = add(trip, 'trashed', 'upload_cancelled');
    const mixed = add(trip, 'trashed', 'duplicate,manual');
    const noReason = add(trip, 'trashed', null);
    const active = add(trip, 'active', null);
    const video = add(trip, 'trashed', 'low_video_value', 'video');
    const otherTrip = add(other, 'trashed', 'blur');

    const reopened = reopenAutoTrashedImages(getDb(), trip);

    expect(reopened.size).toBe(auto.length);
    for (const [reason, id] of auto) {
      expect(row(id)).toEqual({ status: 'active', trashed_reason: null });
      expect(reopened.get(id)).toBe(reason); // previous reason kept for put-back
    }
    expect(row(manual)).toEqual({ status: 'trashed', trashed_reason: 'manual' });
    expect(row(cancelled)).toEqual({ status: 'trashed', trashed_reason: 'upload_cancelled' });
    expect(row(mixed)).toEqual({ status: 'trashed', trashed_reason: 'duplicate,manual' });
    expect(row(noReason)).toEqual({ status: 'trashed', trashed_reason: null });
    expect(row(active)).toEqual({ status: 'active', trashed_reason: null });
    expect(row(video)).toEqual({ status: 'trashed', trashed_reason: 'low_video_value' });
    expect(row(otherTrip)).toEqual({ status: 'trashed', trashed_reason: 'blur' });
    // nothing is deleted
    expect((getDb().prepare('SELECT COUNT(*) c FROM media_items WHERE trip_id = ?').get(trip) as { c: number }).c).toBe(auto.length + 6);
  });

  it('user trash reasons are exactly manual and upload_cancelled', () => {
    expect([...USER_TRASH_REASONS].sort()).toEqual(['manual', 'upload_cancelled']);
  });
});
