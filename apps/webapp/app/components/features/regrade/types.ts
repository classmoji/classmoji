import type { StaffFeedbackView } from '~/utils/submissionFeedback';

/**
 * A regrade/resubmit request row as the requests pages receive it
 * (`~/utils/regradeRequestRows.server`). Exactly one of `git_repo_assignment`
 * (a repo request) and `quiz` (a quiz request) is set.
 */
export interface RegradeGrade {
  id: string;
  emoji: string;
  grader?: { name: string | null } | null;
}

export interface RegradeRepoSubmission {
  id: string;
  assignment: { title: string; feedback_place?: string | null; [key: string]: unknown };
  git_repo: {
    name: string;
    /** Whose repo this is: an individual's or a team's — read here, not off
     * the request's own `student_id` (the requester, not necessarily this
     * repo's owner on a team assignment), for the Grade cell's picker. */
    student_id?: string | null;
    team_id?: string | null;
    [key: string]: unknown;
  } | null;
  grades: RegradeGrade[];
  provider_issue_number?: number | null;
  /** This submission's in-app feedback, where feedback goes In Classmoji;
   * staff rows only (`loadStaffRegradeRows`) — null on a student's own rows
   * and wherever there is none to show. */
  staff_feedback?: StaffFeedbackView | null;
  [key: string]: unknown;
}

/** A quiz request's attempt, emoji only (no number reaches the page). */
export interface RegradeQuizAttempt {
  attemptId: string;
  attemptNumber: number;
  quizId: string;
  quizName: string;
  originalEmoji: string | null;
  effectiveEmoji: string | null;
  adjusted: boolean;
  /** A resolved request's grade (the snapshot, or the attempt's now on older rows); null while open. */
  resolvedEmoji: string | null;
  /** Staff rows, open requests: the attempt's whole hours late; null with no due date. */
  lateHours?: number | null;
  /** Staff rows, open requests: the current grade after the late penalty. */
  countedEmoji?: string | null;
}

export interface RegradeRequestRowData {
  id: string;
  status: 'IN_REVIEW' | 'APPROVED' | 'DENIED' | string;
  student_id: string;
  student: {
    name: string | null;
    login: string | null;
    image?: string | null;
    _count: { regrade_requests: number };
  };
  git_repo_assignment: RegradeRepoSubmission | null;
  quiz: RegradeQuizAttempt | null;
  previous_grade: string[];
  student_comment: string | null;
  grader_comment: string | null;
  /** Who resolved it (name only); null while open and on rows resolved before it was recorded. */
  resolved_by_name?: string | null;
  resolved_at?: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** A quiz request as its row names it: "<quiz name> · Attempt N". */
export const quizRequestLabel = (quiz: RegradeQuizAttempt) =>
  `${quiz.quizName} · Attempt ${quiz.attemptNumber}`;
