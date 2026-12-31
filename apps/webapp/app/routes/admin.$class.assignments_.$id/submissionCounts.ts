import { matchesFilter, type SubmissionFilter, type SubmissionsRepo } from './SubmissionsTable';

/** The page's tiles and filter counts: every listed row but a test student's. */
export const submissionCounts = (rows: SubmissionsRepo[]) => {
  const counted = rows.filter(repo => !repo.is_test_student);
  const matching = (filter: SubmissionFilter) =>
    counted.filter(repo => matchesFilter(repo, filter)).length;
  return {
    total: counted.length,
    submitted: counted.filter(repo => repo.submission?.status === 'CLOSED').length,
    graded: counted.filter(repo => (repo.submission?.grades?.length ?? 0) > 0).length,
    filters: {
      all: counted.length,
      // Waiting on a grader: submitted and not yet graded. An unsubmitted row
      // is not "ungraded", it is missing.
      ungraded: matching('ungraded'),
      late: matching('late'),
      missing: matching('missing'),
    } satisfies Record<SubmissionFilter, number>,
  };
};
