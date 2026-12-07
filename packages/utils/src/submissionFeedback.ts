/**
 * Submission feedback: where a repository assignment's feedback reaches the
 * student (`Assignment.feedback_place`), and what of it a student or a staff
 * member may read. Shared by the assignment services, the web form and
 * actions, the MCP tools and the student views, so every surface applies the
 * same rule. Browser-safe: no server imports.
 *
 *   - IN_APP: the teaching team writes one shared text per submission in
 *     Classmoji (`submission_feedback`).
 *   - PULL_REQUEST: the repository's Feedback pull request. Stored by the
 *     enum, not offered yet (`FEEDBACK_PLACES_OFFERED`).
 *   - ISSUE: the assignment's issue; only for assignments submitted by
 *     closing an issue (`submission_mode` ISSUE).
 *
 * The place is meaningful on REPO assignments only; quiz and form assignments
 * keep the default and a write that names a place for one is refused.
 */

/** Every place the column can hold. */
export const FEEDBACK_PLACES = ['IN_APP', 'PULL_REQUEST', 'ISSUE'] as const;
export type FeedbackPlace = (typeof FEEDBACK_PLACES)[number];

/** The column default, valid under both submission modes. */
export const DEFAULT_FEEDBACK_PLACE: FeedbackPlace = 'IN_APP';

/**
 * The places a caller may SET today (the form's options, the MCP enum). The
 * one switch a later change extends with PULL_REQUEST.
 */
export const FEEDBACK_PLACES_OFFERED = [
  'IN_APP',
  'ISSUE',
] as const satisfies readonly FeedbackPlace[];
export type OfferedFeedbackPlace = (typeof FEEDBACK_PLACES_OFFERED)[number];

/** Longest in-app feedback text any surface stores (web, MCP, service). */
export const SUBMISSION_FEEDBACK_MAX_CHARS = 10_000;

/**
 * A feedback text as stored: line endings normalized to `\n`, NUL characters
 * (Postgres refuses them) removed, trimmed; empty when nothing is left (which
 * clears it). The same normalization as a page comment's body. The service
 * measures `SUBMISSION_FEEDBACK_MAX_CHARS` on this, so a form counting
 * characters should too.
 */
export const normalizeSubmissionFeedback = (body: unknown): string =>
  typeof body === 'string' ? body.replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim() : '';

export type FeedbackSubmissionMode = 'ISSUE' | 'REPO';

export const isFeedbackPlace = (value: unknown): value is FeedbackPlace =>
  typeof value === 'string' && (FEEDBACK_PLACES as readonly string[]).includes(value);

export const isOfferedFeedbackPlace = (value: unknown): value is OfferedFeedbackPlace =>
  typeof value === 'string' && (FEEDBACK_PLACES_OFFERED as readonly string[]).includes(value);

/**
 * Why a feedback place is refused, for each surface to word itself:
 *   - `not_repo`: the assignment is not a REPO assignment (a quiz or form has
 *     no feedback place; it keeps the default).
 *   - `unknown_place`: not one of `FEEDBACK_PLACES`.
 *   - `not_offered`: a real place that cannot be chosen yet (PULL_REQUEST).
 *   - `issue_needs_issue_mode`: ISSUE on an assignment that is not submitted
 *     by closing an issue.
 */
export type FeedbackPlaceRefusal =
  | 'not_repo'
  | 'unknown_place'
  | 'not_offered'
  | 'issue_needs_issue_mode';

export interface FeedbackPlaceCheck {
  /** The assignment's type (`REPO`, `QUIZ`, `FORM`). */
  type: string;
  /** The submission mode the assignment has (or will have, with this write). */
  submissionMode: string | null | undefined;
  /** The place a caller is setting. */
  place: unknown;
}

/**
 * The one rule every writer of `feedback_place` applies to a place it SETS:
 * null when allowed, else why not. A quiz or form assignment may not name a
 * place at all; a repository assignment's place must be offered
 * (`FEEDBACK_PLACES_OFFERED`), and ISSUE needs issue submission. Called by
 * the assignment services (create and update, under the row lock) and by the
 * web and MCP surfaces before they write.
 */
export const feedbackPlaceRefusal = ({
  type,
  submissionMode,
  place,
}: FeedbackPlaceCheck): FeedbackPlaceRefusal | null => {
  if (type !== 'REPO') return 'not_repo';
  if (!isFeedbackPlace(place)) return 'unknown_place';
  if (!isOfferedFeedbackPlace(place)) return 'not_offered';
  if (place === 'ISSUE' && submissionMode !== 'ISSUE') return 'issue_needs_issue_mode';
  return null;
};

export type FeedbackPlaceUpdate =
  | {
      ok: true;
      /** The place to write, or undefined when the write leaves it alone. */
      feedbackPlace: FeedbackPlace | undefined;
      /**
       * True when the write changes the mode away from ISSUE while the place
       * is ISSUE and the caller named no place: the place falls back to
       * IN_APP in the same write, and the caller lists `feedback_place`
       * among the changed fields.
       */
      reset: boolean;
    }
  | { ok: false; reason: FeedbackPlaceRefusal };

/**
 * What an update writes to `feedback_place`, from the row as it stands (read
 * under its lock) and what the caller sent:
 *
 *   - a place sent: checked against the mode the row will have (the mode sent,
 *     else its own); refused, or written as sent;
 *   - no place sent, the mode moving off ISSUE while the place is ISSUE: the
 *     place becomes IN_APP (`reset`);
 *   - otherwise nothing to write.
 *
 * The stored feedback text is never touched by a place change.
 */
export const resolveFeedbackPlaceUpdate = ({
  type,
  current,
  submissionMode,
  feedbackPlace,
}: {
  type: string;
  current: { submissionMode: string | null | undefined; feedbackPlace: string | null | undefined };
  /** The mode sent with this write; undefined = unchanged. */
  submissionMode?: string;
  /** The place sent with this write; undefined = not sent. */
  feedbackPlace?: unknown;
}): FeedbackPlaceUpdate => {
  const mode = submissionMode ?? current.submissionMode;
  if (feedbackPlace !== undefined) {
    const reason = feedbackPlaceRefusal({ type, submissionMode: mode, place: feedbackPlace });
    if (reason) return { ok: false, reason };
    return { ok: true, feedbackPlace: feedbackPlace as FeedbackPlace, reset: false };
  }
  if (type === 'REPO' && current.feedbackPlace === 'ISSUE' && mode !== 'ISSUE') {
    return { ok: true, feedbackPlace: 'IN_APP', reset: true };
  }
  return { ok: true, feedbackPlace: undefined, reset: false };
};

/** The in-app text a student reads, once released. */
export interface StudentInAppFeedback {
  place: 'IN_APP';
  text: string;
  /** Who last wrote it; null when that account is gone or has no name. */
  authorName: string | null;
  /** ISO time of the last change. */
  updatedAt: string;
}

/** The issue a student opens to read the feedback there, once released. */
export interface StudentIssueFeedback {
  place: 'ISSUE';
  url: string;
}

/** What a student may read about a submission's feedback (`studentFeedbackView`). */
export type StudentFeedbackView = StudentInAppFeedback | StudentIssueFeedback;

/** A stored feedback text, as the student builder takes it. */
export interface StoredSubmissionFeedback {
  body: string;
  authorName: string | null;
  updatedAt: Date | string;
}

/**
 * The ONE builder of what a student may read about a submission's feedback,
 * for every student surface (the Assignments page, MCP `list_repos` and
 * `my_grades`). Nothing before the assignment's grades are released
 * (`grades_released`); a grade need not exist. Then:
 *
 *   - IN_APP: the text, its author's name and time, only when a non-empty
 *     text exists;
 *   - ISSUE: the issue's link, only when the submission has an issue;
 *   - PULL_REQUEST: nothing yet.
 */
export const studentFeedbackView = ({
  assignment,
  feedback,
  issueUrl,
}: {
  assignment:
    | {
        grades_released?: boolean | null;
        feedback_place?: string | null;
      }
    | null
    | undefined;
  /** The submission's stored text (IN_APP), or null. */
  feedback: StoredSubmissionFeedback | null | undefined;
  /** The submission's issue link, or null when it has no issue. */
  issueUrl: string | null | undefined;
}): StudentFeedbackView | null => {
  if (assignment?.grades_released !== true) return null;
  switch (assignment.feedback_place ?? DEFAULT_FEEDBACK_PLACE) {
    case 'IN_APP': {
      const text = feedback?.body?.trim() ? feedback.body : null;
      if (!text || !feedback) return null;
      return {
        place: 'IN_APP',
        text,
        authorName: feedback.authorName ?? null,
        updatedAt: new Date(feedback.updatedAt).toISOString(),
      };
    }
    case 'ISSUE':
      return issueUrl ? { place: 'ISSUE', url: issueUrl } : null;
    default:
      return null;
  }
};

/**
 * Whether `viewerId` is a student of the submission: the repository's own
 * student, or a current member of the team it belongs to. Such a viewer may
 * not write its feedback, and as staff reads it only once released
 * (`withholdsOwnFeedback`).
 */
export const isOwnSubmission = (
  viewerId: string | null | undefined,
  repo: { studentId: string | null | undefined; teamMemberIds?: readonly string[] | null }
): boolean =>
  !!viewerId && (repo.studentId === viewerId || (repo.teamMemberIds ?? []).includes(viewerId));

/**
 * Whether a staff read withholds a submission's feedback from its viewer:
 * their own submission (staff who are also enrolled), while the assignment's
 * grades are unreleased. Decided from those two facts only, never from
 * whether a text exists, so a withheld answer says nothing about one.
 */
export const withholdsOwnFeedback = ({
  isOwnSubmission: own,
  gradesReleased,
}: {
  isOwnSubmission: boolean;
  gradesReleased: boolean | null | undefined;
}): boolean => own && gradesReleased !== true;
