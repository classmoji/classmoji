import { isMediaConfigured } from './mediaConfig.ts';
import { handInPrefix } from './storedFileKeys.ts';

/**
 * Delete a classroom's hand-in files from the media bucket, ahead of the
 * classroom itself (its rows cascade, and then nothing names the objects). As
 * `purgeClassroomMedia`: a listing or a delete that fails throws, and the
 * caller must not delete the classroom (a retry deletes what is left).
 *
 * `h/{classroom}/` is always listed when there is a bucket, whether any file
 * row is left or not: it is the backstop for every best-effort delete that
 * failed (a replaced file, a deleted assignment or student). A deployment
 * with no bucket has nothing.
 */
export async function purgeStoredFiles(classroomId: string): Promise<{ deleted: number }> {
  if (!isMediaConfigured()) return { deleted: 0 };
  const { deletePrefix } = await import('./storedFiles.ts');
  return { deleted: (await deletePrefix(handInPrefix(classroomId))).deleted };
}
