// Blur score (2026-12 rewrite): long edge 1024, exact signed Laplacian, sharpest 3x3 tile, no CLAHE.
// Images are generated with sharp; the repository ships no sample photos.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import {
  computeBlurScore,
  tileLaplacianVariances,
  assessBlur,
  BLUR_ANALYSIS_LONG_EDGE,
} from './blurDetector';
import { PROCESS_THRESHOLDS } from './dedupThresholds';

let dir: string;

/** A busy procedural scene (shapes, lines, text) — the kind of detail a sharp travel photo has. */
function sceneSvg(w: number, h: number, seed = 7): Buffer {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  let body = `<rect width="${w}" height="${h}" fill="#7a9cc0"/>`;
  for (let i = 0; i < 220; i++) {
    const x = rnd() * w, y = rnd() * h, r = (0.004 + rnd() * 0.04) * w;
    const c = `rgb(${(rnd() * 255) | 0},${(rnd() * 255) | 0},${(rnd() * 255) | 0})`;
    body += rnd() < 0.5
      ? `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`
      : `<rect x="${x}" y="${y}" width="${r * 2}" height="${r}" fill="${c}"/>`;
  }
  for (let i = 0; i < 400; i++) {
    const x = rnd() * w, y = rnd() * h;
    body += `<line x1="${x}" y1="${y}" x2="${x + rnd() * 0.02 * w}" y2="${y + rnd() * 0.02 * w}" stroke="#111" stroke-width="${Math.max(1, w / 1500)}"/>`;
  }
  for (let i = 0; i < 30; i++) body += `<text x="${rnd() * w}" y="${rnd() * h}" font-size="${(0.01 + rnd() * 0.02) * w}" fill="#000">TRAVEL ${i}</text>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`);
}

async function write(name: string, img: sharp.Sharp): Promise<string> {
  const p = path.join(dir, name);
  await img.jpeg({ quality: 92 }).toFile(p);
  return p;
}

let sharpPath: string, defocusPath: string, mildDefocusPath: string, smallSharpPath: string, cornerPath: string, flatPath: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blur-score-'));
  const big = await sharp(sceneSvg(4000, 3000)).png().toBuffer();
  sharpPath = await write('sharp.jpg', sharp(big));
  defocusPath = await write('defocus.jpg', sharp(big).blur(12));
  mildDefocusPath = await write('defocus-6.jpg', sharp(big).blur(6));
  smallSharpPath = await write('sharp-2000.jpg', sharp(big).resize(2000));
  // Flat grey everywhere except a detailed top-left tile (1/9 of the frame).
  const corner = await sharp(big).resize(4000, 3000).extract({ left: 0, top: 0, width: 1333, height: 1000 }).png().toBuffer();
  cornerPath = await write('corner.jpg', sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#808080' } }).composite([{ input: corner, left: 0, top: 0 }]));
  flatPath = await write('flat.jpg', sharp({ create: { width: 1200, height: 900, channels: 3, background: '#406080' } }));
}, 60_000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('tileLaplacianVariances', () => {
  it('returns one variance per 3x3 tile and only the textured tile is non-zero', () => {
    const w = 30, h = 30;
    const g = new Uint8Array(w * h).fill(100);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) g[y * w + x] = (x + y) % 2 ? 200 : 0; // checkerboard in tile 0
    const v = tileLaplacianVariances(g, w, h);
    expect(v).toHaveLength(9);
    expect(v[0]).toBeGreaterThan(1000);
    expect(v.slice(1).every((x) => x < v[0])).toBe(true);
    expect(v[8]).toBe(0);
  });

  it('keeps negative Laplacian responses (signed, no clipping)', () => {
    // a single bright pixel on black gives -4*255 at the centre and +255 around it
    const w = 9, h = 9;
    const g = new Uint8Array(w * h);
    g[4 * w + 4] = 255;
    const [v] = tileLaplacianVariances(g, w, h, 1);
    // values inside [1,8)x[1,8): one -1020, four +255, rest 0 over 49 pixels
    const vals = [-1020, 255, 255, 255, 255, ...new Array(44).fill(0)];
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((a, b) => a + b * b, 0) / vals.length - mean * mean;
    expect(v).toBeCloseTo(variance, 6);
  });
});

describe('computeBlurScore', () => {
  it('a sharp detailed scene scores at or above the clear threshold', async () => {
    expect(await computeBlurScore(sharpPath)).toBeGreaterThanOrEqual(PROCESS_THRESHOLDS.clearThreshold);
  });

  it('an obviously defocused copy scores below the blur threshold', async () => {
    expect(await computeBlurScore(defocusPath)).toBeLessThan(PROCESS_THRESHOLDS.blurThreshold);
  });

  it('does not depend on the camera resolution (4000 px vs 2000 px of the same scene)', async () => {
    const a = await computeBlurScore(sharpPath);
    const b = await computeBlurScore(smallSharpPath);
    expect(b / a).toBeGreaterThan(0.7);
    expect(b / a).toBeLessThan(1.4);
  });

  it('uses the sharpest tile: a sharp subject next to empty background is not penalised', async () => {
    // same pixels the score sees: 1024 px grey
    const { data, info } = await sharp(cornerPath).resize(1024, 1024, { fit: 'inside' }).grayscale().raw().toBuffer({ resolveWithObject: true });
    const fullFrame = tileLaplacianVariances(data, info.width, info.height, 1)[0];
    const tiles = tileLaplacianVariances(data, info.width, info.height);
    const score = await computeBlurScore(cornerPath);
    expect(score).toBeCloseTo(tiles[0], 6);           // the detailed top-left tile
    expect(score).toBeGreaterThan(5 * fullFrame);      // a whole-frame variance would dilute it ~9x
  });

  it('a featureless frame scores ~0', async () => {
    expect(await computeBlurScore(flatPath)).toBeLessThan(5);
  });

  it(`analyses at most ${BLUR_ANALYSIS_LONG_EDGE} px on the long edge`, async () => {
    // a 1024-px copy and the 4000-px original give the same score up to resampling noise
    const p = await write('sharp-1024.jpg', sharp(await sharp(sharpPath).resize(1024).toBuffer()));
    const a = await computeBlurScore(sharpPath);
    const b = await computeBlurScore(p);
    expect(Math.abs(a - b) / a).toBeLessThan(0.15);
  });
});

describe('assessBlur', () => {
  it('classifies with the given thresholds: blurry < blur <= suspect < clear <= clear', async () => {
    const score = await computeBlurScore(sharpPath);
    expect((await assessBlur(sharpPath, score - 1, score + 1)).blurStatus).toBe('suspect');
    expect((await assessBlur(sharpPath, score + 1, score + 2)).blurStatus).toBe('blurry');
    expect((await assessBlur(sharpPath, score - 2, score - 1)).blurStatus).toBe('clear');
    const r = await assessBlur(sharpPath);
    expect(r).toMatchObject({ blurStatus: 'clear', source: 'node' });
    expect(r.sharpnessScore).toBeCloseTo(score, 6);
  });

  it('default thresholds: the defocused copy is blurry', async () => {
    expect((await assessBlur(defocusPath)).blurStatus).toBe('blurry');
  });

  it('default thresholds are the 2026-12-11 calibration (blur 150, clear 1000) when the env does not override them', async () => {
    if (process.env.BLUR_THRESHOLD === undefined) expect(PROCESS_THRESHOLDS.blurThreshold).toBe(150);
    if (process.env.CLEAR_THRESHOLD === undefined) expect(PROCESS_THRESHOLDS.clearThreshold).toBe(1000);
    // a 6 px defocus (obvious on screen) lands above the old-scale threshold 15 and is blurry now
    const score = await computeBlurScore(mildDefocusPath);
    expect(score).toBeGreaterThan(15);
    expect((await assessBlur(mildDefocusPath)).blurStatus).toBe('blurry');
  });

  it('an unreadable file is suspect with the error recorded, never blurry', async () => {
    const bad = path.join(dir, 'bad.jpg');
    fs.writeFileSync(bad, 'not an image');
    const r = await assessBlur(bad);
    expect(r.blurStatus).toBe('suspect');
    expect(r.sharpnessScore).toBeNull();
    expect(r.error).toBeTruthy();
  });
});
