/**
 * Hand-ins: SUBMISSION assignments, whose work a student hands in through
 * Classmoji itself (text and/or files, no git), graded by the teaching team
 * with one emoji of the classroom's scale (`AssignmentSubmission`).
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
export const HANDIN_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The most files one hand-in may carry (kept and new together). */
export const HANDIN_MAX_FILES = 5;
/** A stored file name's length, once made safe (`safeHandInFilename`). */
export const HANDIN_FILENAME_MAX_CHARS = 200;
/**
 * The most a hand-in request body may send: every file at its cap, the text
 * at its cap in 4-byte characters, and room for the form's other fields.
 */
export const HANDIN_REQUEST_MAX_BYTES =
  HANDIN_MAX_FILES * HANDIN_FILE_MAX_BYTES + HANDIN_TEXT_MAX_CHARS * 4 + 256 * 1024;

const HOUR_MS = 3_600_000;

/** Line endings to `\n`, NUL removed, trailing whitespace trimmed. */
export const normalizeHandInText = (text: string): string =>
  text.replace(/\r\n?/g, '\n').split('\u0000').join('').trimEnd();

/** A control character (C0, or DEL) or a double quote: never in a stored file name. */
const isUnsafeNameChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code < 0x20 || code === 0x7f || ch === '"';
};

/**
 * A file name as stored and offered back for download: no directory part, no
 * control characters or quotes (it goes into a Content-Disposition header),
 * bounded, never empty.
 */
export const safeHandInFilename = (name: string | null | undefined): string => {
  const raw = String(name ?? '')
    .split(/[\\/]/)
    .pop()!;
  const base = [...raw]
    .filter(ch => !isUnsafeNameChar(ch))
    .join('')
    .trim();
  const bounded =
    base.length > HANDIN_FILENAME_MAX_CHARS ? base.slice(-HANDIN_FILENAME_MAX_CHARS) : base;
  return bounded || 'file';
};

/**
 * Whole hours a hand-in is late: from the due date plus the extension hours
 * bought to its submission time, truncated, never below zero, as
 * `submissionLateHours` counts a repo submission. 0 without a due date.
 */
export const handInLateHours = ({
  submittedAt,
  deadline,
  extensionHours = 0,
}: {
  submittedAt: Date | string;
  deadline: Date | string | null | undefined;
  extensionHours?: number;
}): number => {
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
    const lateHours = submission.is_late_override
      ? 0
      : handInLateHours({
          submittedAt: submission.submitted_at,
          deadline: assignment.student_deadline,
          extensionHours,
        });
    return {
      ...base,
      ...(submission.is_late_override ? { late_waived: true } : {}),
      grade: Math.max(0, raw - lateHours * latePenaltyPerHour),
      raw_grade: raw,
      counts_as_zero: false,
      late_hours: lateHours,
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
