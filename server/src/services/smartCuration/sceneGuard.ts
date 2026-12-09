/**
 * Scene guard — "every scene keeps at least one photo" (user requirement 2026-12, item 3).
 *
 * sceneDedup is the stage that decides which photos show the same scene: inside
 * one VLM batch it keeps one photo per scene and trashes the redundant ones
 * (`scene_redundant`). A photo it KEPT in a successfully evaluated batch is that
 * scene's representative; its same-scene twins are already in the trash.
 *
 * The stages that run after the pipeline in the highlight evaluation (similar-group
 * trashing, global survivor dedup, AI overexposure flags) can remove such a
 * representative. On test3 this removed volleyball #06 (twin #07 already
 * scene_redundant); in the isolated re-runs it removed the coral #14 and sand #17
 * representatives (each grouped with the nudibranch #20) and the forest path #03
 * (flagged overexposed after the AI review had kept it) — each time a whole scene.
 *
 * Those stages therefore do not trash sceneDedup representatives. They still
 * trash photos sceneDedup did not judge (its failed or single-photo batches, or
 * runs without a VLM). Trade-off: a near-duplicate pair that sceneDedup split
 * across two batches can stay in the album (test3 #20 / #21).
 *
 * The guard only carries in-memory information from the pipeline run that just
 * finished (no schema change). A highlight evaluation started on its own (the
 * manual highlights route) has no guard and behaves as before.
 */

export interface SceneGuard {
  /** True when sceneDedup kept this photo as a scene representative. */
  isProtected(mediaId: string): boolean;
  readonly size: number;
}

export function buildSceneGuard(sceneKeptIds: readonly string[] | undefined | null): SceneGuard {
  const kept = new Set(sceneKeptIds ?? []);
  return {
    isProtected: (mediaId: string) => kept.has(mediaId),
    get size() {
      return kept.size;
    },
  };
}
