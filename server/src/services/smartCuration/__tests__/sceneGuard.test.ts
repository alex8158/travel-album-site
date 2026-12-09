import { describe, it, expect } from 'vitest';
import { buildSceneGuard } from '../sceneGuard';

describe('buildSceneGuard', () => {
  it('protects exactly the photos sceneDedup kept', () => {
    const g = buildSceneGuard(['a', 'b', 'c']);
    expect(g.isProtected('a')).toBe(true);
    expect(g.isProtected('c')).toBe(true);
    expect(g.isProtected('zzz')).toBe(false);
    expect(g.size).toBe(3);
  });

  it('no information (stand-alone highlight run) means no guard', () => {
    for (const ids of [undefined, null, []]) {
      const g = buildSceneGuard(ids);
      expect(g.size).toBe(0);
      expect(g.isProtected('a')).toBe(false);
    }
  });
});
