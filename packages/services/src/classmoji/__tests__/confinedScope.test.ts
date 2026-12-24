/**
 * The confined-session membership rule: a launch session sees only its own
 * classroom, and only as STUDENT; a full session reads as before.
 */
import { describe, it, expect } from 'vitest';

import { confinedRoles, confinedMembershipWhere } from '../confinedScope.ts';

const X = 'classroom-x';
const Y = 'classroom-y';

describe('confinedRoles', () => {
  it('changes nothing for a full session', () => {
    expect(confinedRoles(null, X)).toBeUndefined();
    expect(confinedRoles(undefined, X, ['OWNER'])).toBeUndefined();
  });

  it('allows STUDENT only in its own classroom', () => {
    expect(confinedRoles({ classroomId: X }, X)).toEqual(['STUDENT']);
    expect(confinedRoles({ classroomId: X }, X, ['STUDENT', 'OWNER'])).toEqual(['STUDENT']);
  });

  it('allows nothing in another classroom, or for a staff-only lookup', () => {
    expect(confinedRoles({ classroomId: X }, Y)).toBe('none');
    expect(confinedRoles({ classroomId: X }, X, ['OWNER', 'TEACHER'])).toBe('none');
  });
});

describe('confinedMembershipWhere', () => {
  it('adds nothing for a full session', () => {
    expect(confinedMembershipWhere(null, X)).toEqual({});
  });

  it('reads STUDENT rows in its own classroom and nothing in another', () => {
    expect(confinedMembershipWhere({ classroomId: X }, X)).toEqual({ role: 'STUDENT' });
    expect(confinedMembershipWhere({ classroomId: X }, Y)).toBeNull();
  });
});
