import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { initDefaultData } from './services/userService';

let db: Database.Database | null = null;

/** The application database. Tests must never open it (docs/agent/known-issues.md 12b). */
const DEFAULT_DB_PATH = path.join(__dirname, '..', 'data', 'travel-album.db');

function realOrResolved(p: string): string {
  try { return fs.realpathSync(p); } catch { /* not there yet */ }
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return path.resolve(p); }
}

/**
 * Outside vitest: the default application path, unchanged.
 * Under vitest (`VITEST` is set by the test runner): the path in
 * `TRAVEL_ALBUM_TEST_DB_PATH`, which server/vitest.config.ts sets to a fresh
 * per-run directory. A test run without it, or with it pointing at the
 * application database, is refused before anything is opened or written.
 */
export function resolveDbPath(): string {
  if (!process.env.VITEST) return DEFAULT_DB_PATH;
  const configured = process.env.TRAVEL_ALBUM_TEST_DB_PATH;
  if (!configured) {
    throw new Error('[database] refusing to open a database under vitest without TRAVEL_ALBUM_TEST_DB_PATH (see server/vitest.config.ts)');
  }
  const target = path.resolve(configured);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (realOrResolved(target) === realOrResolved(DEFAULT_DB_PATH)) {
    throw new Error(`[database] refusing to open the application database under vitest: ${target}`);
  }
  return target;
}

export function getDb(): Database.Database {
  if (db) return db;

  const dbPath = resolveDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);

  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  initTables(db);
  initDefaultData(db);

  return db;
}

function initTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'regular',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      cover_image_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'public',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS media_items (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      thumbnail_path TEXT,
      media_type TEXT NOT NULL DEFAULT 'unknown',
      mime_type TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      perceptual_hash TEXT,
      quality_score REAL,
      sharpness_score REAL,
      duplicate_group_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (trip_id) REFERENCES trips(id),
      FOREIGN KEY (duplicate_group_id) REFERENCES duplicate_groups(id)
    );

    CREATE TABLE IF NOT EXISTS duplicate_groups (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      default_image_id TEXT,
      image_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (trip_id) REFERENCES trips(id)
    );

    CREATE TABLE IF NOT EXISTS media_tags (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      tag_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );

    CREATE INDEX IF NOT EXISTS idx_media_tags_media_id ON media_tags(media_id);
    CREATE INDEX IF NOT EXISTS idx_media_tags_tag_name ON media_tags(tag_name);

    CREATE TABLE IF NOT EXISTS processing_jobs (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      current_step TEXT,
      percent INTEGER DEFAULT 0,
      processed INTEGER DEFAULT 0,
      total INTEGER DEFAULT 0,
      error_message TEXT,
      result_json TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      FOREIGN KEY (trip_id) REFERENCES trips(id)
    );

    CREATE TABLE IF NOT EXISTS processing_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      step TEXT,
      message TEXT NOT NULL,
      processed INTEGER,
      total INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (job_id) REFERENCES processing_jobs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_processing_job_events_job_seq ON processing_job_events(job_id, seq);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_processing_jobs_active_trip ON processing_jobs(trip_id) WHERE status IN ('queued', 'running');

    CREATE TABLE IF NOT EXISTS upload_sessions (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      trip_id TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      total_parts INTEGER,
      part_size INTEGER,
      file_size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id),
      FOREIGN KEY (trip_id) REFERENCES trips(id)
    );

    CREATE INDEX IF NOT EXISTS idx_upload_sessions_media ON upload_sessions(media_id);
    CREATE INDEX IF NOT EXISTS idx_upload_sessions_status ON upload_sessions(status);

    CREATE TABLE IF NOT EXISTS video_segments (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      segment_index INTEGER NOT NULL,
      start_time REAL NOT NULL,
      end_time REAL NOT NULL,
      duration REAL NOT NULL,
      sharpness_score REAL,
      stability_score REAL,
      exposure_score REAL,
      overall_score REAL,
      label TEXT NOT NULL,
      selected INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_video_segments_media_index ON video_segments(media_id, segment_index);
    CREATE INDEX IF NOT EXISTS idx_video_segments_media ON video_segments(media_id);

    CREATE TABLE IF NOT EXISTS media_versions (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      version_type TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER,
      width INTEGER,
      height INTEGER,
      duration REAL,
      model_name TEXT,
      processor_name TEXT,
      params TEXT,
      status TEXT DEFAULT 'ready',
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );
    CREATE INDEX IF NOT EXISTS idx_media_versions_media_id ON media_versions(media_id);

    CREATE TABLE IF NOT EXISTS media_analysis (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      blur_score REAL,
      sharpness_score REAL,
      exposure_score REAL,
      color_score REAL,
      noise_score REAL,
      aesthetic_score REAL,
      quality_score REAL,
      is_blurry INTEGER DEFAULT 0,
      is_overexposed INTEGER DEFAULT 0,
      is_underexposed INTEGER DEFAULT 0,
      is_duplicate INTEGER DEFAULT 0,
      is_recommended INTEGER DEFAULT 0,
      recommendation TEXT,
      reason TEXT,
      analysis_version TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );
    CREATE INDEX IF NOT EXISTS idx_media_analysis_media_id ON media_analysis(media_id);

    CREATE TABLE IF NOT EXISTS duplicate_group_items (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      media_id TEXT NOT NULL,
      similarity_score REAL,
      quality_score REAL,
      recommendation TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES duplicate_groups(id),
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );
    CREATE INDEX IF NOT EXISTS idx_duplicate_group_items_group_id ON duplicate_group_items(group_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_duplicate_group_items_group_media ON duplicate_group_items(group_id, media_id);

    CREATE TABLE IF NOT EXISTS ai_invocations (
      id TEXT PRIMARY KEY,
      media_id TEXT,
      segment_id TEXT,
      provider TEXT,
      model_name TEXT,
      task_type TEXT,
      request_payload TEXT,
      response_payload TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      estimated_cost REAL,
      status TEXT,
      error_message TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_invocations_media_id ON ai_invocations(media_id);
    CREATE INDEX IF NOT EXISTS idx_ai_invocations_task_type ON ai_invocations(task_type);

    CREATE TABLE IF NOT EXISTS segment_ai_analysis (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      segment_index INTEGER NOT NULL,
      scene_description TEXT,
      emotion_tags TEXT,
      narrative_score INTEGER,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      analyzed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_segment_ai_media_index
      ON segment_ai_analysis(media_id, segment_index);
    CREATE INDEX IF NOT EXISTS idx_segment_ai_media
      ON segment_ai_analysis(media_id);

    CREATE TABLE IF NOT EXISTS ai_edit_plans (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      pace TEXT,
      total_duration REAL,
      segment_count INTEGER,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      fallback_used INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_ai_edit_plans_media
      ON ai_edit_plans(media_id);

    CREATE TABLE IF NOT EXISTS ai_generated_texts (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      text_type TEXT NOT NULL,
      style TEXT,
      content_json TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (media_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_ai_generated_texts_media
      ON ai_generated_texts(media_id);
    CREATE INDEX IF NOT EXISTS idx_ai_generated_texts_type
      ON ai_generated_texts(media_id, text_type);

    CREATE TABLE IF NOT EXISTS ai_usage_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      trip_id TEXT NOT NULL,
      media_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      call_type TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      estimated_cost REAL NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (trip_id) REFERENCES trips(id)
    );

    CREATE INDEX IF NOT EXISTS idx_ai_usage_user ON ai_usage_records(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_trip ON ai_usage_records(trip_id);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_records(created_at);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_type ON ai_usage_records(call_type);

    CREATE TABLE IF NOT EXISTS ai_budget_configs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      monthly_limit REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_budget_user
      ON ai_budget_configs(user_id);

    CREATE TABLE IF NOT EXISTS compile_jobs (
      id TEXT PRIMARY KEY,
      media_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      percent INTEGER DEFAULT 0,
      segment_indices TEXT,
      target_duration INTEGER,
      result_path TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      FOREIGN KEY (media_id) REFERENCES media_items(id)
    );

    CREATE INDEX IF NOT EXISTS idx_compile_jobs_media ON compile_jobs(media_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_compile_jobs_active ON compile_jobs(media_id) WHERE status IN ('queued', 'running');

    CREATE TABLE IF NOT EXISTS audio_tracks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      file_path TEXT NOT NULL,
      format TEXT NOT NULL CHECK(format IN ('mp3', 'aac', 'wav', 'ogg')),
      duration REAL NOT NULL CHECK(duration > 0),
      file_size INTEGER NOT NULL CHECK(file_size > 0 AND file_size <= 52428800),
      source TEXT NOT NULL DEFAULT 'upload' CHECK(source IN ('upload', 'download')),
      source_url TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_audio_tracks_user_id ON audio_tracks(user_id);
  `);

  // Migration: add visibility column to existing trips table
  try {
    db.exec(`ALTER TABLE trips ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add status column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add trashed_reason column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN trashed_reason TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add processing_error column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN processing_error TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add processing_status column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN processing_status TEXT DEFAULT 'none'`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add optimized_path column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN optimized_path TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add compiled_path column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN compiled_path TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add user_id column to trips table
  try {
    db.exec(`ALTER TABLE trips ADD COLUMN user_id TEXT REFERENCES users(id)`);
  } catch {
    // Column already exists
  }

  // Migration: add user_id column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN user_id TEXT REFERENCES users(id)`);
  } catch {
    // Column already exists
  }

  // Migration: add visibility column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'`);
  } catch {
    // Column already exists
  }

  // Migration: add blur_status column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN blur_status TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add exposure_score column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN exposure_score REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add contrast_score column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN contrast_score REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add noise_score column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN noise_score REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add phash column to media_items table
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN phash TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add avg_brightness column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN avg_brightness REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add contrast_level column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN contrast_level REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add color_cast_r column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN color_cast_r REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add color_cast_g column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN color_cast_g REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add color_cast_b column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN color_cast_b REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add noise_level column to media_items table (image analysis)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN noise_level REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add category column to media_items table (image classification)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN category TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add upload_id column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN upload_id TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add upload_mode column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN upload_mode TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add storage_key column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN storage_key TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add video_duration column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN video_duration REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add video_width column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN video_width INTEGER`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add video_height column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN video_height INTEGER`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add video_codec column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN video_codec TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add video_bitrate column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN video_bitrate INTEGER`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add preview_proxy_path column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN preview_proxy_path TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add edit_proxy_path column to media_items table (video upload pipeline)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN edit_proxy_path TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: clean orphan duplicate_group_id references
  // The new pipeline doesn't maintain duplicate_groups table, but old data may have
  // dangling references that cause FOREIGN KEY constraint failures on UPDATE.
  try {
    const cleaned = db.prepare(
      `UPDATE media_items SET duplicate_group_id = NULL
       WHERE duplicate_group_id IS NOT NULL
       AND duplicate_group_id NOT IN (SELECT id FROM duplicate_groups)`
    ).run();
    if (cleaned.changes > 0) {
      console.log(`[database] Cleaned ${cleaned.changes} orphan duplicate_group_id references`);
    }
  } catch {
    // Ignore — table might not exist yet
  }

  // Migration: add black_frame_score column to video_segments table (v2-video-processing)
  try {
    db.exec(`ALTER TABLE video_segments ADD COLUMN black_frame_score REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add is_junk column to video_segments table (v2-video-processing)
  try {
    db.exec(`ALTER TABLE video_segments ADD COLUMN is_junk INTEGER DEFAULT 0`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add junk_reason column to video_segments table (v2-video-processing)
  try {
    db.exec(`ALTER TABLE video_segments ADD COLUMN junk_reason TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add audio_track_id column to media_items table (audio library)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN audio_track_id TEXT REFERENCES audio_tracks(id)`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add audio_trim_start column to media_items table (audio library)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN audio_trim_start REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add audio_trim_end column to media_items table (audio library)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN audio_trim_end REAL`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add media_source column to media_items table (video-auto-compile-and-merge)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN media_source TEXT DEFAULT 'upload'`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: create merged_video_sources table (video-auto-compile-and-merge)
  db.exec(`
    CREATE TABLE IF NOT EXISTS merged_video_sources (
      id TEXT PRIMARY KEY,
      merged_media_id TEXT NOT NULL,
      source_media_id TEXT,
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (merged_media_id) REFERENCES media_items(id) ON DELETE CASCADE,
      FOREIGN KEY (source_media_id) REFERENCES media_items(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_merged_sources_merged ON merged_video_sources(merged_media_id);
    CREATE INDEX IF NOT EXISTS idx_merged_sources_source ON merged_video_sources(source_media_id);
  `);

  // Migration: create slideshow_jobs table (photo-slideshow-video)
  db.exec(`
    CREATE TABLE IF NOT EXISTS slideshow_jobs (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed')),
      photo_ids TEXT NOT NULL,
      audio_track_id TEXT,
      output_path TEXT,
      total_duration REAL,
      skipped_photos TEXT,
      error_message TEXT,
      percent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (audio_track_id) REFERENCES audio_tracks(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_slideshow_jobs_trip_id ON slideshow_jobs(trip_id);
    CREATE INDEX IF NOT EXISTS idx_slideshow_jobs_user_id ON slideshow_jobs(user_id);
  `);

  // Migration: create AI photo highlights tables (ai-photo-highlights)
  db.exec(`
    CREATE TABLE IF NOT EXISTS highlight_results (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      photo_id TEXT NOT NULL,
      is_highlight INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      batch_index INTEGER NOT NULL,
      evaluated_at TEXT NOT NULL,
      FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE,
      FOREIGN KEY (photo_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_highlight_results_trip ON highlight_results(trip_id);
    CREATE INDEX IF NOT EXISTS idx_highlight_results_photo ON highlight_results(photo_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_highlight_results_trip_photo ON highlight_results(trip_id, photo_id);

    CREATE TABLE IF NOT EXISTS similar_groups (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      best_photo_id TEXT NOT NULL,
      evaluated_at TEXT NOT NULL,
      FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE,
      FOREIGN KEY (best_photo_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_similar_groups_trip ON similar_groups(trip_id);

    CREATE TABLE IF NOT EXISTS similar_group_members (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      photo_id TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES similar_groups(id) ON DELETE CASCADE,
      FOREIGN KEY (photo_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_similar_group_members_group ON similar_group_members(group_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_similar_group_members_group_photo ON similar_group_members(group_id, photo_id);

    CREATE TABLE IF NOT EXISTS highlight_jobs (
      id TEXT PRIMARY KEY,
      trip_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed')),
      total_batches INTEGER NOT NULL DEFAULT 0,
      processed_batches INTEGER NOT NULL DEFAULT 0,
      failed_batches INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_highlight_jobs_active ON highlight_jobs(trip_id) WHERE status = 'running';
  `);

  // Migration: add is_highlight_tier column to highlight_results table (highlight-tier)
  try {
    db.exec(`ALTER TABLE highlight_results ADD COLUMN is_highlight_tier INTEGER DEFAULT 0`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: add dinov2_embedding column to media_items table (global-survivor-dedup)
  try {
    db.exec(`ALTER TABLE media_items ADD COLUMN dinov2_embedding TEXT`);
  } catch {
    // Column already exists — ignore for idempotency
  }

  // Migration: tier slideshow provenance (multi-user-system G-20, 需求 9 AC 12–15).
  // Sealed, ordered source manifest per published tier slideshow file. Rows are
  // immutable except published -> superseded, and are removed only by deleting
  // the trip (ON DELETE CASCADE). The trips triggers stop REPLACE / re-keying from
  // deleting a trip row (which would cascade-wipe its artifacts) while the trip
  // still owns artifacts. The media_items triggers stop an id that a sealed
  // manifest references from being re-inserted (REPLACE / UPSERT / DELETE then
  // INSERT) or re-keyed, so no other media row can become an old video's source.
  // None of this depends on PRAGMA recursive_triggers.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tier_slideshow_artifacts (
      id TEXT NOT NULL PRIMARY KEY
        CHECK (length(id) = 36
               AND NOT id GLOB '*[^0-9a-f-]*'
               AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-'
               AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
      trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      category TEXT NOT NULL
        CHECK (length(category) BETWEEN 1 AND 64 AND NOT category GLOB '*[^a-z0-9_-]*'),
      status TEXT NOT NULL CHECK (status IN ('published', 'superseded')),
      -- Ordered manifest: canonical (minified) JSON array of source media ids in baked order.
      manifest_json TEXT NOT NULL
        CHECK (json_valid(manifest_json)
               AND json_type(manifest_json) = 'array'
               AND manifest_json = json(manifest_json)),
      source_count INTEGER NOT NULL
        CHECK (source_count >= 1 AND source_count = json_array_length(manifest_json)),
      -- sha256 of manifest_json (UTF-8). Verified by the application; format checked here.
      manifest_sha256 TEXT NOT NULL
        CHECK (length(manifest_sha256) = 64 AND NOT manifest_sha256 GLOB '*[^0-9a-f]*'),
      -- sha256 of the published video bytes. Independent of manifest_sha256.
      file_sha256 TEXT NOT NULL
        CHECK (length(file_sha256) = 64 AND NOT file_sha256 GLOB '*[^0-9a-f]*'),
      file_size INTEGER NOT NULL CHECK (file_size > 0),
      -- File-name binding (hardening only): the path is fully determined by trip,
      -- category, artifact id and manifest digest.
      rel_path TEXT NOT NULL UNIQUE
        CHECK (rel_path = trip_id || '/tier-slideshow/' || category || '/tsa_' || id || '_' || manifest_sha256 || '.mp4'),
      created_at TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_tsa_one_published
      ON tier_slideshow_artifacts(trip_id, category) WHERE status = 'published';
    CREATE INDEX IF NOT EXISTS idx_tsa_trip_category
      ON tier_slideshow_artifacts(trip_id, category);

    -- INSERT guard. BEFORE INSERT fires before uniqueness checks and before conflict
    -- resolution (REPLACE / IGNORE / UPSERT), so a row that would collide is refused
    -- here instead of being resolved by deleting or skipping a sealed row.
    CREATE TRIGGER IF NOT EXISTS tsa_insert_guard
    BEFORE INSERT ON tier_slideshow_artifacts
    BEGIN
      SELECT RAISE(ABORT, 'tsa: new rows must be published')
        WHERE NEW.status IS NOT 'published';
      SELECT RAISE(ABORT, 'tsa: artifact id already registered')
        WHERE EXISTS (SELECT 1 FROM tier_slideshow_artifacts WHERE id = NEW.id);
      SELECT RAISE(ABORT, 'tsa: rel_path already registered')
        WHERE EXISTS (SELECT 1 FROM tier_slideshow_artifacts WHERE rel_path = NEW.rel_path);
      SELECT RAISE(ABORT, 'tsa: trip/category already has a published artifact')
        WHERE EXISTS (SELECT 1 FROM tier_slideshow_artifacts
                      WHERE trip_id = NEW.trip_id AND category = NEW.category AND status = 'published');
      -- Re-checked here so the binding holds even under PRAGMA ignore_check_constraints=ON.
      SELECT RAISE(ABORT, 'tsa: rel_path not bound to trip/category/id/manifest digest')
        WHERE NEW.rel_path IS NOT (NEW.trip_id || '/tier-slideshow/' || NEW.category || '/tsa_'
                                   || NEW.id || '_' || NEW.manifest_sha256 || '.mp4');
      SELECT RAISE(ABORT, 'tsa: trip does not exist')
        WHERE NOT EXISTS (SELECT 1 FROM trips WHERE id = NEW.trip_id);
      -- Entries: distinct text ids of 1-64 characters from [0-9A-Za-z_-] (media ids
      -- are uuidv4), and the array length equals source_count.
      SELECT RAISE(ABORT, 'tsa: manifest entries must be distinct non-empty text ids')
        WHERE (SELECT count(DISTINCT value) FROM json_each(NEW.manifest_json)
               WHERE type = 'text' AND length(value) BETWEEN 1 AND 64
                 AND NOT value GLOB '*[^0-9A-Za-z_-]*') IS NOT NEW.source_count
           OR json_array_length(NEW.manifest_json) IS NOT NEW.source_count;
      -- Plain form only: ["id1","id2",...] with no escapes or whitespace. Every
      -- referenced id therefore appears verbatim as "id" in manifest_json, which is
      -- what makes the media_items guards' instr() pre-filter exact.
      SELECT RAISE(ABORT, 'tsa: manifest_json must be the plain canonical form')
        WHERE NEW.manifest_json IS NOT
              ('["' || (SELECT group_concat(value, '","' ORDER BY key) FROM json_each(NEW.manifest_json)) || '"]');
      SELECT RAISE(ABORT, 'tsa: manifest source missing or not in this trip')
        WHERE EXISTS (SELECT 1 FROM json_each(NEW.manifest_json) j
                      WHERE NOT EXISTS (SELECT 1 FROM media_items m
                                        WHERE m.id = j.value AND m.trip_id = NEW.trip_id));
    END;

    -- Sealed rows: the only permitted UPDATE is published -> superseded with every
    -- other column unchanged. Covers UPDATE, UPDATE OR <any>, and UPSERT DO UPDATE.
    CREATE TRIGGER IF NOT EXISTS tsa_update_guard
    BEFORE UPDATE ON tier_slideshow_artifacts
    WHEN NOT (OLD.status = 'published' AND NEW.status = 'superseded'
              AND NEW.id IS OLD.id AND NEW.trip_id IS OLD.trip_id AND NEW.category IS OLD.category
              AND NEW.manifest_json IS OLD.manifest_json AND NEW.source_count IS OLD.source_count
              AND NEW.manifest_sha256 IS OLD.manifest_sha256 AND NEW.file_sha256 IS OLD.file_sha256
              AND NEW.file_size IS OLD.file_size AND NEW.rel_path IS OLD.rel_path
              AND NEW.created_at IS OLD.created_at)
    BEGIN
      SELECT RAISE(ABORT, 'tsa: sealed; only published -> superseded is allowed');
    END;

    -- No direct DELETE while the owning trip exists. The ON DELETE CASCADE from trips
    -- runs after the parent row is gone, so normal trip deletion still works.
    CREATE TRIGGER IF NOT EXISTS tsa_delete_guard
    BEFORE DELETE ON tier_slideshow_artifacts
    WHEN EXISTS (SELECT 1 FROM trips WHERE id = OLD.trip_id)
    BEGIN
      SELECT RAISE(ABORT, 'tsa: artifacts are removed only by deleting their trip');
    END;

    -- trips: refuse an INSERT (any conflict clause, incl. UPSERT) whose id, or whose
    -- explicit rowid, collides with a trip that owns artifacts. Without it, REPLACE
    -- would delete that trip row and the FK cascade would silently wipe its artifacts.
    -- Narrow by design: trips that own no artifacts are unaffected.
    CREATE TRIGGER IF NOT EXISTS trips_artifact_owner_insert_guard
    BEFORE INSERT ON trips
    WHEN EXISTS (SELECT 1 FROM tier_slideshow_artifacts WHERE trip_id = NEW.id)
      OR EXISTS (SELECT 1 FROM trips t
                 WHERE t.rowid = NEW.rowid
                   AND EXISTS (SELECT 1 FROM tier_slideshow_artifacts a WHERE a.trip_id = t.id))
    BEGIN
      SELECT RAISE(ABORT, 'trips: id/rowid collides with a trip that owns tier slideshow artifacts');
    END;

    -- trips: id and rowid are immutable (no production path changes them). Blocks
    -- UPDATE / UPDATE OR REPLACE that would re-key a trip or overwrite another one.
    CREATE TRIGGER IF NOT EXISTS trips_identity_guard
    BEFORE UPDATE ON trips
    WHEN NEW.id IS NOT OLD.id OR NEW.rowid IS NOT OLD.rowid
    BEGIN
      SELECT RAISE(ABORT, 'trips: id and rowid are immutable');
    END;

    -- media_items: an id referenced by any artifact manifest (published or
    -- superseded) can never be inserted again while that artifact exists. BEFORE
    -- INSERT runs before conflict resolution, so this covers plain INSERT, INSERT OR
    -- REPLACE / IGNORE, REPLACE INTO and UPSERT alike: a referenced source that was
    -- deleted stays deleted, and a live one cannot be swapped for another row.
    -- Narrow by design: only referenced ids; the rest of the row (visibility,
    -- status, trashing, deletion) keeps its normal lifecycle. instr() is a cheap
    -- pre-filter (exact, given the plain manifest form); json_each confirms.
    CREATE TRIGGER IF NOT EXISTS media_items_artifact_source_insert_guard
    BEFORE INSERT ON media_items
    WHEN EXISTS (SELECT 1 FROM tier_slideshow_artifacts a
                 WHERE instr(a.manifest_json, '"' || CAST(NEW.id AS TEXT) || '"') > 0
                   AND EXISTS (SELECT 1 FROM json_each(a.manifest_json) j
                               WHERE j.value = CAST(NEW.id AS TEXT)))
    BEGIN
      SELECT RAISE(ABORT, 'media_items: id is a sealed tier slideshow source and cannot be re-inserted');
    END;

    -- media_items: a referenced id cannot be moved off its row, and no row can be
    -- re-keyed onto a referenced id (UPDATE, UPDATE OR REPLACE, UPSERT DO UPDATE SET id).
    CREATE TRIGGER IF NOT EXISTS media_items_artifact_source_rekey_guard
    BEFORE UPDATE OF id ON media_items
    WHEN NEW.id IS NOT OLD.id
     AND EXISTS (SELECT 1 FROM tier_slideshow_artifacts a
                 WHERE (instr(a.manifest_json, '"' || CAST(OLD.id AS TEXT) || '"') > 0
                        AND EXISTS (SELECT 1 FROM json_each(a.manifest_json) j
                                    WHERE j.value = CAST(OLD.id AS TEXT)))
                    OR (instr(a.manifest_json, '"' || CAST(NEW.id AS TEXT) || '"') > 0
                        AND EXISTS (SELECT 1 FROM json_each(a.manifest_json) j
                                    WHERE j.value = CAST(NEW.id AS TEXT))))
    BEGIN
      SELECT RAISE(ABORT, 'media_items: a sealed tier slideshow source id cannot be re-keyed');
    END;
  `);

  // Migration: user restore protection (trash-zone 需求 1, round 56). A row means the
  // user restored this photo from the trash zone, so no automatic step may trash it
  // again (services/userKeeps.ts). Additive only; older code ignores the table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_user_keeps (
      media_id TEXT PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
      trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      kept_by TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('restore', 'batch_restore', 'manual_protect')),
      prev_reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_user_keeps_trip ON media_user_keeps(trip_id);
  `);

  // Migration: dedup relation of trashed photos (trash-zone 需求 2, round 57). One row per photo
  // an automatic dedup step trashed: the photo it was trashed against as reported by that step
  // (keeper_recorded = 1), or "the step gave none" (keeper_recorded = 0, keeper_id NULL). It is a
  // record of what happened, never an input to a dedup decision (services/trashLinks.ts).
  // Additive only; older code ignores the table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_trash_links (
      removed_id TEXT PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
      trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      keeper_id TEXT REFERENCES media_items(id) ON DELETE SET NULL,
      keeper_recorded INTEGER NOT NULL CHECK (keeper_recorded IN (0, 1)),
      reason TEXT NOT NULL,
      stage TEXT NOT NULL,
      run_id TEXT,
      created_at TEXT NOT NULL,
      CHECK (keeper_id IS NULL OR keeper_id <> removed_id),
      CHECK (keeper_recorded = 1 OR keeper_id IS NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_media_trash_links_trip ON media_trash_links(trip_id);
    CREATE INDEX IF NOT EXISTS idx_media_trash_links_keeper ON media_trash_links(keeper_id);
    CREATE TRIGGER IF NOT EXISTS media_trash_links_same_trip_insert
    BEFORE INSERT ON media_trash_links
    BEGIN
      SELECT RAISE(ABORT, 'media_trash_links: removed photo not in this trip')
        WHERE (SELECT trip_id FROM media_items WHERE id = NEW.removed_id) IS NOT NEW.trip_id;
      SELECT RAISE(ABORT, 'media_trash_links: kept photo not in this trip')
        WHERE NEW.keeper_id IS NOT NULL AND (SELECT trip_id FROM media_items WHERE id = NEW.keeper_id) IS NOT NEW.trip_id;
    END;
    CREATE TRIGGER IF NOT EXISTS media_trash_links_same_trip_update
    BEFORE UPDATE ON media_trash_links
    BEGIN
      SELECT RAISE(ABORT, 'media_trash_links: removed photo not in this trip')
        WHERE (SELECT trip_id FROM media_items WHERE id = NEW.removed_id) IS NOT NEW.trip_id;
      SELECT RAISE(ABORT, 'media_trash_links: kept photo not in this trip')
        WHERE NEW.keeper_id IS NOT NULL AND (SELECT trip_id FROM media_items WHERE id = NEW.keeper_id) IS NOT NEW.trip_id;
    END;
  `);

  // Cleanup zombie processing jobs (running/queued) left from previous server instance
  try {
    const now = new Date().toISOString();
    const zombieJobs = db.prepare(
      `SELECT id FROM processing_jobs WHERE status IN ('running', 'queued')`
    ).all() as Array<{ id: string }>;

    if (zombieJobs.length > 0) {
      const updateJob = db.prepare(
        `UPDATE processing_jobs SET status = 'failed', error_message = '服务重启，任务中断', finished_at = ? WHERE id = ?`
      );
      const insertEvent = db.prepare(
        `INSERT INTO processing_job_events (job_id, seq, level, step, message, created_at)
         VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM processing_job_events WHERE job_id = ?), 'error', NULL, '服务重启，任务中断', ?)`
      );

      const cleanup = db.transaction(() => {
        for (const job of zombieJobs) {
          updateJob.run(now, job.id);
          insertEvent.run(job.id, job.id, now);
        }
      });
      cleanup();

      console.log(`[database] Cleaned up ${zombieJobs.length} zombie processing job(s)`);
    }
  } catch {
    // Ignore — table might not exist yet
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
