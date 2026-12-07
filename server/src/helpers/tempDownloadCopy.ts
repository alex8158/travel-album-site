/**
 * Temporary copies made for a single HTTP download.
 *
 * In S3 (and OSS/COS) mode `downloadToTemp` writes a fresh copy of the object into the temp directory
 * (`server/.tmp/s3-<time>-<random>.<ext>`); every request gets its own file, so concurrent downloads of the same
 * object never share or delete each other's copy. The local provider returns the stored file itself, which must
 * never be deleted.
 *
 * `removeTempCopyWhenDone` deletes the request's own copy once the response is over: after the last byte, when the
 * client cancels, and when sending fails ('close' fires in all three cases). It is also safe to call when the
 * response is already closed, e.g. the client left while the copy was still being fetched from storage.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Response } from 'express';
import { getTempDir } from './tempDir';
import type { StorageProvider } from '../storage/types';
import { LocalStorageProvider } from '../storage/localProvider';

/**
 * True only for a per-request copy inside a temp directory, never for a stored original.
 *
 * Two independent guards (known-issues 12o): LocalStorageProvider.downloadToTemp returns the STORED FILE ITSELF
 * (absolute path), so nothing it returns is ever a copy; and for the other providers only files inside the app temp
 * directory (S3) or the OS temp directory (OSS/COS) count. Comparing the returned path with the storage-relative
 * path, as the old guards did, never matches for local storage and deleted originals.
 */
export function isTempDownloadCopy(localPath: string, provider: StorageProvider): boolean {
  if (provider instanceof LocalStorageProvider) return false;
  const resolved = path.resolve(localPath);
  return [getTempDir(), os.tmpdir()].some((root) => resolved.startsWith(path.resolve(root) + path.sep));
}

/** Delete `localPath` only if it is such a copy (sync, for finally blocks). Never throws. */
export function removeTempDownloadCopySync(localPath: string | null | undefined, provider: StorageProvider): void {
  if (!localPath || !isTempDownloadCopy(localPath, provider)) return;
  try { fs.unlinkSync(localPath); } catch { /* already gone */ }
}

function removeQuietly(localPath: string): void {
  fs.promises.unlink(localPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') console.warn(`[download] could not remove temp copy ${path.basename(localPath)}: ${err.message}`);
  });
}

export function removeTempCopyWhenDone(res: Response, localPath: string, provider: StorageProvider): void {
  if (!isTempDownloadCopy(localPath, provider)) return;
  if (res.writableFinished || res.destroyed) {
    removeQuietly(localPath);
    return;
  }
  res.once('close', () => removeQuietly(localPath));
}
