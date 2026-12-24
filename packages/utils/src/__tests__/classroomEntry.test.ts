import { describe, expect, it } from 'vitest';

import { canEnterClassroom } from '../classroomEntry.ts';

describe('canEnterClassroom (the classroom entry rule)', () => {
  const ROLES = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT', null] as const;

  it('admits every role to an ACTIVE or LOCKED classroom', () => {
    for (const status of ['ACTIVE', 'LOCKED']) {
      for (const role of ROLES)
        expect(canEnterClassroom({ status, role }), `${status} ${role}`).toBe(true);
    }
  });

  it('admits only an owner to an UNPUBLISHED classroom', () => {
    for (const role of ROLES) {
      expect(canEnterClassroom({ status: 'UNPUBLISHED', role }), String(role)).toBe(
        role === 'OWNER'
      );
    }
  });
});
