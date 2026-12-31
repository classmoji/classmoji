import type { StaffHandInRow } from '@classmoji/services';
import { describe, expect, it } from 'vitest';
import { countedRows, handInCounts, needsGrading } from '../handInCounts';

const row = (
  id: string,
  submission: Partial<NonNullable<StaffHandInRow['submission']>> | null,
  over: Partial<StaffHandInRow> = {}
): StaffHandInRow => ({
  student: { id, name: id, image: null },
  team: null,
  noTeam: false,
  isTestStudent: false,
  isOwn: false,
  dueAt: null,
  comments: 0,
  submission: submission && {
    id: `s-${id}`,
    submittedAt: new Date(),
    submitCount: 1,
    lateHours: 0,
    isLateOverride: false,
    fileCount: 1,
    bodyLength: 0,
    gradeEmoji: null,
    hasFeedback: false,
    withheld: false,
    ...submission,
  },
  ...over,
});

describe('the grading page counts', () => {
  const test = row('owner', { lateHours: 3 }, { isTestStudent: true });
  const rows = [
    test,
    row('a', { gradeEmoji: 'star' }),
    row('b', { lateHours: 2 }),
    row('c', null),
    row('d', null, { noTeam: true }),
  ];

  it('leave the test student out of every tile and filter', () => {
    expect(handInCounts(rows)).toEqual({
      submitted: 2,
      expected: 3,
      graded: 1,
      filters: { all: 4, ungraded: 1, late: 1, missing: 2 },
    });
  });

  it('never lead "next to grade" to the test student, whose work can still be graded', () => {
    expect(needsGrading(test)).toBe(true);
    expect(countedRows(rows).find(needsGrading)?.student.id).toBe('b');
  });

  it('count nobody in a class of the test student alone', () => {
    expect(handInCounts([test])).toMatchObject({ submitted: 0, expected: 0 });
  });
});
