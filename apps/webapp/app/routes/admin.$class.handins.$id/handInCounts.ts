import type { StaffHandInRow } from '@classmoji/services';

export type HandInFilter = 'all' | 'ungraded' | 'late' | 'missing';

/** Submitted, not graded, and someone this viewer grades (never their own). */
export const needsGrading = (row: StaffHandInRow) =>
  !!row.submission && !row.submission.gradeEmoji && !row.submission.withheld && !row.isOwn;

export const matchesHandInFilter = (row: StaffHandInRow, filter: HandInFilter) =>
  filter === 'all'
    ? true
    : filter === 'ungraded'
      ? needsGrading(row)
      : filter === 'late'
        ? (row.submission?.lateHours ?? 0) > 0
        : !row.submission;

/** The rows the page counts: every one it lists but a test student's. */
export const countedRows = (rows: StaffHandInRow[]) => rows.filter(row => !row.isTestStudent);

/** The page's tiles and filter counts, over `countedRows`. */
export const handInCounts = (rows: StaffHandInRow[]) => {
  const counted = countedRows(rows);
  const submitted = counted.filter(row => row.submission);
  const matching = (filter: HandInFilter) =>
    counted.filter(row => matchesHandInFilter(row, filter)).length;
  return {
    submitted: submitted.length,
    // Students no team has cannot submit: they are not expected to.
    expected: counted.filter(row => !row.noTeam).length,
    graded: submitted.filter(row => row.submission?.gradeEmoji).length,
    filters: {
      all: counted.length,
      ungraded: matching('ungraded'),
      late: matching('late'),
      missing: matching('missing'),
    } satisfies Record<HandInFilter, number>,
  };
};
