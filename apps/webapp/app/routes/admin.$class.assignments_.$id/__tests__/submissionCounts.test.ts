import { describe, expect, it } from 'vitest';
import type { SubmissionsRepo } from '../SubmissionsTable';
import { submissionCounts } from '../submissionCounts';

const repo = (id: string, submission: Record<string, unknown> | null, is_test_student = false) =>
  ({ id, name: id, student_id: id, team_id: null, submission, is_test_student }) as SubmissionsRepo;

describe('the repository assignment page counts', () => {
  it('leave the test student out of the tiles and the filters', () => {
    const closed = { status: 'CLOSED', grades: [] };
    expect(
      submissionCounts([
        repo('owner', { ...closed, is_late: true }, true),
        repo('a', closed),
        repo('b', { status: 'CLOSED', grades: [{ emoji: 'star' }], is_late: true }),
        repo('c', { status: 'OPEN', grades: [] }),
        // A waived penalty is not late.
        repo('d', { ...closed, is_late: true, is_late_override: true }),
        repo('e', null),
      ])
    ).toEqual({
      total: 5,
      submitted: 3,
      graded: 1,
      filters: { all: 5, ungraded: 2, late: 1, missing: 2 },
    });
  });
});
