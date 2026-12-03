// pipeline-robustness optional tasks 2.2–2.4 (Properties 6 and 7): TempPathCache downloads each path at most once
// per run, downloads again when the cached temp file is gone, and cleanup removes downloaded temp files but never
// the original file that the local provider returns as its own path.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { TempPathCache } from './tempPathCache';
import type { StorageProvider } from '../storage/types';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpc-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Fake provider: downloadToTemp writes a new temp file per call (like S3); `local` paths are returned as-is. */
function provider(local = new Set<string>()) {
  const calls: string[] = []; let n = 0;
  const p = {
    async downloadToTemp(rel: string) {
      calls.push(rel);
      if (local.has(rel)) return rel;
      const f = path.join(dir, `dl-${n++}-${path.basename(rel)}`);
      fs.writeFileSync(f, rel);
      return f;
    },
  } as unknown as StorageProvider;
  return { p, calls };
}

describe('TempPathCache', () => {
  it('Property 6: any access sequence downloads each distinct path exactly once while its file exists', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('a.jpg', 'b.jpg', 'c/d.jpg', 'e.png'), { minLength: 1, maxLength: 40 }), async (seq) => {
      const { p, calls } = provider();
      const cache = new TempPathCache(p);
      const seen = new Map<string, string>();
      for (const rel of seq) {
        const got = await cache.get(rel);
        if (seen.has(rel)) expect(got).toBe(seen.get(rel)); else seen.set(rel, got);
        expect(fs.readFileSync(got, 'utf8')).toBe(rel);
      }
      expect(calls.slice().sort()).toEqual([...new Set(seq)].sort());
      expect(cache.size).toBe(new Set(seq).size);
      cache.cleanup();
    }), { numRuns: 100 });
  });

  it('downloads again when the cached temp file was deleted', async () => {
    const { p, calls } = provider();
    const cache = new TempPathCache(p);
    const first = await cache.get('x.jpg');
    fs.unlinkSync(first);
    const second = await cache.get('x.jpg');
    expect(second).not.toBe(first);
    expect(fs.existsSync(second)).toBe(true);
    expect(calls).toEqual(['x.jpg', 'x.jpg']);
    expect(cache.size).toBe(1);
  });

  it('Property 7: cleanup removes every downloaded temp file, keeps originals returned as-is, and can run twice', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 0, max: 50 }), { minLength: 1, maxLength: 10 }), fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }), async (ids, isLocal) => {
      const originals = new Set<string>();
      const rels = ids.map((id, k) => {
        if (!isLocal[k]) return `remote-${id}.jpg`;
        const f = path.join(dir, `orig-${id}-${k}.jpg`); fs.writeFileSync(f, 'original'); originals.add(f); return f;
      });
      const { p } = provider(originals);
      const cache = new TempPathCache(p);
      const got = await Promise.all(rels.map((r) => cache.get(r)));
      cache.cleanup();
      for (const g of got) expect(fs.existsSync(g)).toBe(originals.has(g));
      expect(cache.size).toBe(0);
      expect(() => cache.cleanup()).not.toThrow();
      for (const o of originals) fs.unlinkSync(o);
    }), { numRuns: 50 });
  });

  it('a failed download is not cached; the next call tries again', async () => {
    let fail = true;
    const p = { async downloadToTemp(rel: string) { if (fail) throw new Error('network'); const f = path.join(dir, 'ok'); fs.writeFileSync(f, rel); return f; } } as unknown as StorageProvider;
    const cache = new TempPathCache(p);
    await expect(cache.get('y.jpg')).rejects.toThrow('network');
    expect(cache.size).toBe(0);
    fail = false;
    expect(fs.existsSync(await cache.get('y.jpg'))).toBe(true);
    cache.cleanup();
  });
});
