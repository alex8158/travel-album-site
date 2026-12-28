/**
 * File availability of a stored media file (trash-zone 需求 1 AC 16–18).
 *
 *  - 'ok'          the storage reports the file exists
 *  - 'missing'     the storage confirms the file does not exist (exists() === false)
 *  - 'unavailable' the storage could not answer (exists() threw): a temporary problem,
 *                  the file may still be there
 *
 * Only used where it matters for the user's decision (protected photos, trash-zone
 * items), so a gallery listing does not query the storage once per photo.
 */
import type { StorageProvider } from '../storage/types';

export type FileStatus = 'ok' | 'missing' | 'unavailable';

export async function checkFileStatus(storage: Pick<StorageProvider, 'exists'>, filePath: string | null | undefined): Promise<{ status: FileStatus; error?: string }> {
  if (!filePath) return { status: 'missing' };
  try {
    return { status: (await storage.exists(filePath)) ? 'ok' : 'missing' };
  } catch (err) {
    return { status: 'unavailable', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Checks several files, at most `concurrency` at a time. */
export async function checkFileStatuses(
  storage: Pick<StorageProvider, 'exists'>,
  files: Array<{ id: string; filePath: string | null | undefined }>,
  concurrency = 8,
): Promise<Map<string, FileStatus>> {
  const out = new Map<string, FileStatus>();
  for (let i = 0; i < files.length; i += concurrency) {
    const part = files.slice(i, i + concurrency);
    const res = await Promise.all(part.map((f) => checkFileStatus(storage, f.filePath)));
    part.forEach((f, k) => out.set(f.id, res[k].status));
  }
  return out;
}
