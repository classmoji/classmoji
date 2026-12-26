/**
 * Hand-ins: SUBMISSION assignments ("File upload" on screen), whose work a
 * student hands in through Classmoji itself (files and/or notes, no git),
 * graded by the teaching team with one emoji of the classroom's scale
 * (`AssignmentSubmission`).
 *
 * The rules every surface reads: the caps, the lateness of a hand-in, and the
 * grade item the course grade counts (`handInGradeItem`, a `GradedItem`, the
 * way quizzes reach the engine, so `grades.ts` does not change).
 *
 * No Node imports: the forms read the caps in the browser too.
 */

import { openToStudents } from './assignmentVisibility.ts';
import type { GradedItem } from './grades.ts';
import { effectiveDeadline } from './quizGrade.ts';

/** The longest text a hand-in may carry, after `normalizeHandInText`. */
export const HANDIN_TEXT_MAX_CHARS = 50_000;
/** The largest file a hand-in may carry. */
export const HANDIN_FILE_MAX_BYTES = 50 * 1024 * 1024;
/** The most files one hand-in may carry (kept and new together). */
export const HANDIN_MAX_FILES = 5;
/** The most bytes one hand-in's files may add up to (kept and new together). */
export const HANDIN_SUBMISSION_MAX_BYTES = 100 * 1024 * 1024;
/**
 * The most hand-in file bytes one classroom may hold, every student's files
 * and the uploads still under way together, so one classroom's share of the
 * media bucket is bounded.
 */
export const HANDIN_CLASSROOM_MAX_BYTES = 20 * 1024 * 1024 * 1024;
/**
 * The most uploads one student may have under way on one assignment (started,
 * not handed in yet, not swept yet).
 */
export const HANDIN_PENDING_UPLOADS_MAX = HANDIN_MAX_FILES * 4;
/**
 * The most bytes one student holds reserved (uploads started and not yet
 * handed in) across a classroom: a few tries of a full hand-in.
 */
export const HANDIN_PENDING_UPLOAD_BYTES_MAX = HANDIN_SUBMISSION_MAX_BYTES * 3;
/**
 * The most a hand-in request body may send: the text at its cap in 4-byte
 * characters, and room for the form's other fields. The files do not pass
 * through it: the browser puts them in the media bucket itself.
 */
export const HANDIN_REQUEST_MAX_BYTES = HANDIN_TEXT_MAX_CHARS * 4 + 256 * 1024;

/** The longest comment in a hand-in's thread, after `normalizeHandInComment`. */
export const HANDIN_COMMENT_MAX_CHARS = 2_000;
/** The most comments one thread (one student on one assignment) may hold. */
export const HANDIN_COMMENTS_MAX_PER_THREAD = 200;

const HOUR_MS = 3_600_000;

/** Line endings to `\n`, NUL removed, trailing whitespace trimmed. */
export const normalizeHandInText = (text: string): string =>
  text.replace(/\r\n?/g, '\n').split('\u0000').join('').trimEnd();

/** A thread comment as stored: line endings to `\n`, NUL removed, trimmed at both ends. */
export const normalizeHandInComment = (text: string): string =>
  text.replace(/\r\n?/g, '\n').split('\u0000').join('').trim();

/**
 * Whole hours a hand-in is late: from the due date plus the extension hours
 * bought to its submission time, truncated, never below zero, as
 * `submissionLateHours` counts a repo submission. 0 without a due date, and
 * 0 when staff waived the late penalty (`isLateOverride`).
 */
export const handInLateHours = ({
  submittedAt,
  deadline,
  extensionHours = 0,
  isLateOverride = false,
}: {
  submittedAt: Date | string;
  deadline: Date | string | null | undefined;
  extensionHours?: number;
  isLateOverride?: boolean;
}): number => {
  if (isLateOverride) return 0;
  const due = effectiveDeadline(deadline, extensionHours);
  if (!due) return 0;
  const late = Math.trunc((new Date(submittedAt).getTime() - due.getTime()) / HOUR_MS);
  return Number.isFinite(late) ? Math.max(0, late) : 0;
};

/** The assignment fields `handInGradeItem` reads. */
export interface HandInGradeAssignment {
  id: string;
  type: string;
  module_id: string;
  weight: number | null;
  is_extra_credit?: boolean | null;
  is_published: boolean;
  release_at?: Date | string | null;
  student_deadline?: Date | string | null;
}

/** The hand-in fields `handInGradeItem` reads. */
export interface HandInGradeSubmission {
  submitted_at: Date | string;
  grade_emoji: string | null;
  is_late_override: boolean;
}

/**
 * What one student's hand-in counts for in the course grade, or null when it
 * counts for nothing yet:
 *
 *   - graded (its emoji on the scale): the emoji's value, less the late
 *     penalty (`late_penalty_points_per_hour` per late hour) unless staff
 *     waived it; `raw_grade` is the value before the penalty;
 *   - handed in, not graded yet (or graded with an emoji no longer on the
 *     scale): null, pending;
 *   - never handed in: a counted 0 once the due date plus the hours bought
 *     has passed; null before, or with no due date.
 *
 * Only an assignment open to students counts. Release (`grades_released`) is
 * not read here: the gradebook counts every grade, and the student's own
 * estimate filters on release itself.
 */
export const handInGradeItem = ({
  assignment,
  submission,
  extensionHours = 0,
  latePenaltyPerHour = 0,
  emojiScale,
  now = new Date(),
}: {
  assignment: HandInGradeAssignment;
  submission: HandInGradeSubmission | null;
  extensionHours?: number;
  latePenaltyPerHour?: number;
  emojiScale: Record<string, number>;
  now?: Date;
}): GradedItem | null => {
  if (assignment.type !== 'SUBMISSION') return null;
  if (!openToStudents(assignment, now, { quizzesVisible: false })) return null;

  const base = {
    assignment_id: assignment.id,
    module_id: assignment.module_id,
    weight: assignment.weight ?? 0,
    is_extra_credit: assignment.is_extra_credit === true,
  };

  if (submission) {
    const raw = submission.grade_emoji != null ? emojiScale[submission.grade_emoji] : undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    const lateHours = handInLateHours({
      submittedAt: submission.submitted_at,
      deadline: assignment.student_deadline,
      extensionHours,
      isLateOverride: submission.is_late_override,
    });
    return {
      ...base,
      ...(submission.is_late_override ? { late_waived: true } : {}),
      grade: Math.max(0, raw - lateHours * latePenaltyPerHour),
      raw_grade: raw,
      counts_as_zero: false,
      late_hours: lateHours,
      handed_in_at: submission.submitted_at,
      counting_raw_percentage: raw,
      counting_attempt_id: null,
      // The emoji staff picked, for a cell to show as is while unpenalised.
      counting_adjusted_emoji: submission.grade_emoji,
    };
  }

  const due = effectiveDeadline(assignment.student_deadline, extensionHours);
  if (!due || now.getTime() <= due.getTime()) return null;
  return {
    ...base,
    grade: 0,
    raw_grade: 0,
    counts_as_zero: true,
    late_hours: 0,
    counting_raw_percentage: null,
  };
};
