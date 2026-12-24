import { isClassroomId, isUuid } from '@classmoji/content-signing';

/**
 * The media bucket's keys for hand-in files, beside the media library's
 * `m/{classroomId}/…`: `h/{classroomId}/{submissionId}/{fileId}`
 * (`assignment_submission_files` keeps the key, name, type and size).
 *
 * Every id is checked: these strings are handed to LIST-and-delete, so an
 * empty or truncated id would reach a neighbour's prefix. Pure, no S3.
 */

function classroomPart(classroomId: string): string {
  if (!isClassroomId(classroomId)) {
    throw new TypeError(`stored file: not a classroom id (got ${classroomId})`);
  }
  return classroomId;
}

/** `h/{classroomId}/`: every hand-in file of one classroom. */
export function handInPrefix(classroomId: string): string {
  return `h/${classroomPart(classroomId)}/`;
}

/** Where one hand-in file's bytes are stored. */
export function handInObjectKey(classroomId: string, submissionId: string, fileId: string): string {
  if (!isUuid(submissionId))
    throw new TypeError(`hand-in: not a submission id (got ${submissionId})`);
  if (!isUuid(fileId)) throw new TypeError(`hand-in: not a file id (got ${fileId})`);
  return `${handInPrefix(classroomId)}${submissionId}/${fileId}`;
}

/**
 * Where a file a student is still uploading is put, before it is handed in:
 * `h/{classroomId}/u/{uploadId}` (`assignment_submission_uploads`). Under the
 * classroom's hand-in prefix, so the classroom purge takes it too; `u` is no
 * submission id, so it never meets a handed-in file's key.
 */
export function handInUploadKey(classroomId: string, uploadId: string): string {
  if (!isUuid(uploadId)) throw new TypeError(`hand-in: not an upload id (got ${uploadId})`);
  return `${handInPrefix(classroomId)}u/${uploadId}`;
}
