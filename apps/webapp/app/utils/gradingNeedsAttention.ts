/**
 * A submission "needs attention": it's submitted and still ungraded, or it's
 * ungraded and already past its assignment's grading deadline. This is the
 * grading queue's own "Needs attention" tab rule — used, unchanged, wherever
 * else a staff surface needs to say "ungraded" and mean this, not merely "no
 * grade yet": the assistant and owner/teacher dashboards' summaries and
 * bottom cards.
 */
export interface NeedsAttentionSubmission {
  status: string;
  grades: unknown[] | null | undefined;
  assignment: { grader_deadline: string | Date | null };
}

export const needsAttention = (submission: NeedsAttentionSubmission): boolean => {
  const ungraded = !submission.grades || submission.grades.length === 0;
  if (!ungraded) return false;
  if (submission.status === 'CLOSED') return true;
  return Boolean(
    submission.assignment.grader_deadline &&
      new Date() > new Date(submission.assignment.grader_deadline)
  );
};
