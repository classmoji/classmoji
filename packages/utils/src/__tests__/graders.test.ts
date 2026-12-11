import { describe, expect, it } from 'vitest';

import { GRADER_POOL_ROLES, isAssignableGrader } from '../graders.ts';

describe('isAssignableGrader (#1060)', () => {
  it.each([
    ['an OWNER without is_grader', { role: 'OWNER', is_grader: false }, true],
    ['an OWNER with is_grader', { role: 'OWNER', is_grader: true }, true],
    ['an ASSISTANT with is_grader', { role: 'ASSISTANT', is_grader: true }, true],
    ['a TEACHER with is_grader', { role: 'TEACHER', is_grader: true }, true],
    ['an ASSISTANT without is_grader', { role: 'ASSISTANT', is_grader: false }, false],
    ['a TEACHER with is_grader unset', { role: 'TEACHER' }, false],
    ['a STUDENT with is_grader', { role: 'STUDENT', is_grader: true }, false],
  ])('%s → %s', (_label, membership, expected) => {
    expect(isAssignableGrader(membership)).toBe(expected);
  });

  it('keeps OWNER out of the RANDOM pool roles', () => {
    expect(GRADER_POOL_ROLES).toEqual(['ASSISTANT', 'TEACHER']);
  });
});
