/**
 * A submission "needs attention": it has an open regrade request, or it's
 * submitted and still ungraded, or it's ungraded and already past its
 * assignment's grading deadline. This is the grading queue's own "Needs
 * attention" tab rule — used, unchanged, wherever else a staff surface needs
 * to say "ungraded" and mean this, not merely "no grade yet": the assistant
 * and owner/teacher dashboards' summaries and bottom cards (none of which
 * read regrade requests, so `regrade` is undefined, never true, there).
 */
export interface NeedsAttentionSubmission {
  status: string;
  grades: unknown[] | null | undefined;
  assignment: { grader_deadline: string | Date | null };
  /** The submission's latest regrade request, open or already resolved: only an open (IN_REVIEW) one always needs attention, graded or not — a resolved one does not, on its own. */
  regrade?: { status: string } | null;
}

export const needsAttention = (submission: NeedsAttentionSubmission): boolean => {
  if (submission.regrade?.status === 'IN_REVIEW') return true;
  const ungraded = !submission.grades || submission.grades.length === 0;
  if (!ungraded) return false;
  if (submission.status === 'CLOSED') return true;
  return Boolean(
    submission.assignment.grader_deadline &&
      new Date() > new Date(submission.assignment.grader_deadline)
  );
};
