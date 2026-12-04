// A failed or interrupted S3 download must not leave a partial copy in the temp directory (user ruling 2026-12-04:
// download temp copies are cleaned up on completion, cancellation and failure).
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import { Readable } from 'stream';
import { S3Client } from '@aws-sdk/client-s3';
import { S3StorageProvider } from './s3Provider';
import { getTempDir } from '../helpers/tempDir';

const s3Copies = () => (fs.existsSync(getTempDir()) ? fs.readdirSync(getTempDir()).filter((f) => f.startsWith('s3-')) : []);

describe('S3StorageProvider.downloadToTemp', () => {
  const saved = { bucket: process.env.S3_BUCKET };
  afterEach(() => {
    vi.restoreAllMocks();
    if (saved.bucket === undefined) delete process.env.S3_BUCKET; else process.env.S3_BUCKET = saved.bucket;
  });

  it('removes the partial copy when the object stream fails mid-way, and keeps a complete one', async () => {
    process.env.S3_BUCKET = 'test-bucket';
    fs.mkdirSync(getTempDir(), { recursive: true });
    const before = s3Copies();
    let fail = true;
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
      // Fails only while being consumed (after the first chunk), like a dropped connection mid-download.
      let reads = 0;
      const failNow = fail;
      const body = new Readable({
        read() {
          if (reads++ === 0) this.push(Buffer.alloc(1024, 1));
          else if (failNow) this.destroy(new Error('connection reset'));
          else this.push(null);
        },
      });
      return { Body: body } as never;
    });
    const provider = new S3StorageProvider();
    await expect(provider.downloadToTemp('t/merged/x.mp4')).rejects.toThrow('connection reset');
    expect(s3Copies()).toEqual(before);
    fail = false;
    const ok = await provider.downloadToTemp('t/merged/x.mp4');
    expect(fs.statSync(ok).size).toBe(1024);
    fs.unlinkSync(ok);
  });
});
