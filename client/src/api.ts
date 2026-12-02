import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { authFetch } from './contexts/AuthContext';

// ============================================================
// Highlight Tier (精华) Types
// ============================================================

/** A single photo in the highlight tier response. */
export interface TierPhotoItem {
  id: string;
  /** Owner/admin responses only (H-5). */
  filePath?: string;
  thumbnailUrl: string;
  originalUrl: string;
  category: string | null;
  reason: string | null;
}

/** Response shape for tier photos endpoints. */
export interface TierPhotosResponse {
  photos: TierPhotoItem[];
  slideshowUrl?: string | null;
  slideshowUrls?: Record<string, string>;
}

export function apiPost<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<AxiosResponse<T>> {
  return axios.post(url, data, config);
}

export function isApiError(error: unknown): boolean {
  return axios.isAxiosError(error);
}

export function getApiErrorMessage(error: unknown): string | undefined {
  if (axios.isAxiosError(error)) {
    return error.response?.data?.error?.message;
  }
  return undefined;
}

export async function updateCategory(mediaId: string, category: string): Promise<Response> {
  return authFetch(`/api/media/${mediaId}/category`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category }),
  });
}

// ============================================================
// AI Photo Highlights
// ============================================================

/** Summary of an AI highlight evaluation run for a trip. */
export interface HighlightEvaluation {
  tripId: string;
  totalPhotos: number;
  highlightCount: number;
  similarGroupCount: number;
  batchesProcessed: number;
  batchesFailed: number;
  usedProvider?: string;
  /** Number of photos trashed by the post-VLM global survivor dedup stage */
  globalSimilarityAfterVlmDeletedCount?: number;
}

/** Per-photo AI highlight evaluation result. */
export interface HighlightPhoto {
  photoId: string;
  tripId: string;
  isHighlight: boolean;
  /** Concise explanation (max 100 chars) when isHighlight is true. */
  reason: string;
  /** ISO 8601 timestamp. */
  evaluatedAt: string;
}

/** A group of visually similar photos with a recommended best photo. */
export interface SimilarGroup {
  groupId: string;
  tripId: string;
  memberPhotoIds: string[];
  bestPhotoId: string;
  /** ISO 8601 timestamp. */
  evaluatedAt: string;
}

/** Error thrown when a highlights API call fails. */
export class HighlightsApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'HighlightsApiError';
    this.status = status;
    this.code = code;
  }
}

async function readErrorBody(res: Response): Promise<{ message: string; code?: string }> {
  const body = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  return {
    message: body?.error?.message || `请求失败（HTTP ${res.status}）`,
    code: body?.error?.code,
  };
}

/**
 * Trigger AI highlight evaluation for a trip.
 *
 * Calls `POST /api/trips/:id/highlights`. Returns the evaluation summary on
 * success. Throws `HighlightsApiError` on non-2xx responses; status 409
 * indicates that an evaluation is already running for this trip.
 */
export async function triggerHighlightEvaluation(tripId: string): Promise<HighlightEvaluation> {
  const res = await authFetch(`/api/trips/${tripId}/highlights`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  return (await res.json()) as HighlightEvaluation;
}

/**
 * Fetch the list of AI-evaluated highlight photos for a trip.
 *
 * Calls `GET /api/trips/:id/highlights`. Returns an array of HighlightPhoto
 * records. Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getHighlights(tripId: string): Promise<HighlightPhoto[]> {
  const res = await authFetch(`/api/trips/${tripId}/highlights`);
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  const body = await res.json();
  // Accept either a bare array or a wrapped { highlights: [...] } object.
  if (Array.isArray(body)) return body as HighlightPhoto[];
  return (body?.highlights ?? []) as HighlightPhoto[];
}

/**
 * Fetch the list of similar photo groups for a trip.
 *
 * Calls `GET /api/trips/:id/similar-groups`. Returns an array of SimilarGroup
 * records. Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getSimilarGroups(tripId: string): Promise<SimilarGroup[]> {
  const res = await authFetch(`/api/trips/${tripId}/similar-groups`);
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  const body = await res.json();
  // Accept either a bare array or a wrapped { groups: [...] } / { similarGroups: [...] } object.
  if (Array.isArray(body)) return body as SimilarGroup[];
  return (body?.groups ?? body?.similarGroups ?? []) as SimilarGroup[];
}


// ============================================================
// Highlight Tier (精华) API
// ============================================================

/**
 * Fetch highlight tier photos for a trip (public endpoint).
 *
 * Calls `GET /api/trips/:id/tier-photos`. Returns tier photos and slideshow URL.
 * Sent through `authFetch` so a logged-in owner/admin carries the bearer token —
 * `slideshowUrls` is scoped to the requester: owner/admin get every published
 * video, everyone else only videos whose sources are all public (G-20 provenance).
 * Anonymous callers send no Authorization header and still get the photo list.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getTierPhotos(tripId: string): Promise<TierPhotosResponse> {
  const res = await authFetch(`/api/trips/${tripId}/tier-photos`);
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  return (await res.json()) as TierPhotosResponse;
}

/**
 * Fetch highlight tier photos for a trip (authenticated endpoint for My Gallery).
 *
 * Calls `GET /api/my/trips/:id/tier-photos`. Returns tier photos and slideshow URL.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getMyTierPhotos(tripId: string): Promise<TierPhotosResponse> {
  const res = await authFetch(`/api/my/trips/${tripId}/tier-photos`);
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  return (await res.json()) as TierPhotosResponse;
}

/**
 * Add a photo to the highlight tier.
 *
 * Calls `PUT /api/my/trips/:id/tier-photos/:photoId`. Returns the added photo.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function addToTier(tripId: string, photoId: string): Promise<TierPhotoItem> {
  const res = await authFetch(`/api/my/trips/${tripId}/tier-photos/${photoId}`, { method: 'PUT' });
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  const body = await res.json();
  return body.photo as TierPhotoItem;
}

/**
 * Remove a photo from the highlight tier.
 *
 * Calls `DELETE /api/my/trips/:id/tier-photos/:photoId`.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function removeFromTier(tripId: string, photoId: string): Promise<void> {
  const res = await authFetch(`/api/my/trips/${tripId}/tier-photos/${photoId}`, { method: 'DELETE' });
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
}

/**
 * Regenerate the tier slideshow video using current tier photos.
 *
 * Calls `POST /api/my/trips/:id/tier-slideshow/regenerate`. Returns the new slideshow URL.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function regenerateTierSlideshow(tripId: string): Promise<{ slideshowUrls: Record<string, string>; errors?: string[] }> {
  const res = await authFetch(`/api/my/trips/${tripId}/tier-slideshow/regenerate`, { method: 'POST' });
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  return (await res.json()) as { slideshowUrls: Record<string, string>; errors?: string[] };
}

/**
 * Get highlight pool photos available for the picker (excludes tier photos).
 *
 * Calls `GET /api/my/trips/:id/highlight-pool`. Returns photos eligible to be added to the tier.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getHighlightPool(tripId: string): Promise<{ photos: TierPhotoItem[] }> {
  const res = await authFetch(`/api/my/trips/${tripId}/highlight-pool`);
  if (!res.ok) {
    const { message, code } = await readErrorBody(res);
    throw new HighlightsApiError(message, res.status, code);
  }
  return (await res.json()) as { photos: TierPhotoItem[] };
}

/**
 * Get all highlight photos for a trip (public endpoint for 全部 tab).
 *
 * Calls `GET /api/trips/:id/highlight-photos`. Returns all active highlight photos.
 * Throws `HighlightsApiError` on non-2xx responses.
 */
export async function getHighlightPhotos(tripId: string): Promise<{ photos: TierPhotoItem[] }> {
  try {
    const res = await axios.get<{ photos: TierPhotoItem[] }>(`/api/trips/${tripId}/highlight-photos`);
    return res.data;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response) {
      const body = error.response.data as { error?: { code?: string; message?: string } } | null;
      const message = body?.error?.message || `请求失败（HTTP ${error.response.status}）`;
      const code = body?.error?.code;
      throw new HighlightsApiError(message, error.response.status, code);
    }
    throw error;
  }
}
