import {
  FILE_UPLOADS_UNAVAILABLE_MESSAGE,
  HANDIN_FILE_MAX_BYTES,
  HANDIN_MAX_FILES,
  HANDIN_SUBMISSION_MAX_BYTES,
  HANDIN_TEXT_MAX_CHARS,
} from '@classmoji/utils';

/**
 * How a refused submission on a file upload assignment (or the start of one
 * of its uploads) is worded and answered, on the student's page and the
 * upload route alike. The reasons are the service's (`HandInRefusal`).
 */

const MB = 1024 * 1024;

/** A pending student who needs no git account accepts on their classes page. */
export const PENDING_ACCEPT_MESSAGE = 'Accept your invitation on your classes page to submit work.';

/** A 401: signed out, or a launch from an LMS that has ended. */
export const HANDIN_SESSION_ENDED = 'Your session has ended. Open this assignment again.';

/** The same, on the form that keeps the notes and files not sent yet. */
export const HANDIN_FORM_SESSION_ENDED =
  'Your session has ended. Copy your notes, then open this assignment again in another tab.';

export const HANDIN_REFUSALS: Record<string, string> = {
  not_found: 'This assignment is not open for submissions.',
  not_student: 'Accept your class invitation to submit work.',
  no_team: "You're not on a team for this assignment yet. Ask your instructor to add you to one.",
  // Neutral: before grades are released a student is not told it is graded.
  graded: 'This submission can no longer change. Ask your instructor if you need to update it.',
  empty: 'Add a file or a note to submit.',
  too_long: `The notes can be at most ${HANDIN_TEXT_MAX_CHARS.toLocaleString('en-US')} characters.`,
  too_many_files: `A submission can carry at most ${HANDIN_MAX_FILES} files.`,
  file_too_large: `Each file must be between 1 byte and ${HANDIN_FILE_MAX_BYTES / MB} MB.`,
  submission_too_large: `The files of a submission can add up to at most ${HANDIN_SUBMISSION_MAX_BYTES / MB} MB.`,
  classroom_full:
    "This class's file uploads have reached their storage limit. Ask your instructor.",
  too_many_uploads: 'Too many uploads were started. Try again in an hour.',
  upload_missing: 'A file did not finish uploading. Choose your files and submit again.',
  storage_not_configured: `${FILE_UPLOADS_UNAVAILABLE_MESSAGE} Submit a note instead.`,
};

export const handInRefusalMessage = (
  reason: string,
  { withoutGit = false }: { withoutGit?: boolean } = {}
): string =>
  reason === 'not_student' && withoutGit
    ? PENDING_ACCEPT_MESSAGE
    : (HANDIN_REFUSALS[reason] ?? 'Could not submit.');

export const handInRefusalStatus = (reason: string): number =>
  reason === 'not_found'
    ? 404
    : reason === 'graded' || reason === 'upload_missing'
      ? 409
      : reason === 'classroom_full'
        ? 413
        : reason === 'too_many_uploads'
          ? 429
          : reason === 'storage_not_configured'
            ? 503
            : 400;
