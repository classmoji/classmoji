/**
 * Unit tests for the pure authorization predicates (plan §8.1 layer 1, S4).
 *
 * The full role × status matrix is written out EXPLICITLY (not derived from
 * the same boolean expression under test) so the expected values document the
 * exact semantics:
 *   - entry gate: UNPUBLISHED blocks non-OWNER entry; LOCKED never blocks entry
 *     (mirror of assertClassroomEntryAllowed, packages/auth/src/server.ts)
 *   - mutation gate: OWNER always mutates; non-owners mutate only when ACTIVE
 *     (mirror of canMutateClassroom, packages/auth/src/server.ts)
 * The predicates under test are imported from @classmoji/auth/predicates —
 * the same module packages/auth/src/server.ts consumes — so webapp agreement
 * holds by construction (a single source; no separate parity test needed).
 */

import { describe, expect, it } from 'vitest';
import type { ClassroomStatus, Role } from '@classmoji/database/client';
import {
  applyRoleCeiling,
  assertEntryAllowed,
  assertMutationAllowed,
  canMutateClassroom,
  parseClassroomRef,
  parseRoleCeiling,
  requireRole,
  withinRoleCeiling,
} from '../pure.ts';
import { canEnterClassroom } from '@classmoji/utils/classroom-entry';
import { ToolError } from '../../mcp/errors.ts';

type Row = { role: Role; status: ClassroomStatus; enter: boolean; mutate: boolean };

// Hand-written truth table: every role × every status.
const MATRIX: Row[] = [
  // OWNER: always enters, always mutates.
  { role: 'OWNER', status: 'ACTIVE', enter: true, mutate: true },
  { role: 'OWNER', status: 'LOCKED', enter: true, mutate: true },
  { role: 'OWNER', status: 'UNPUBLISHED', enter: true, mutate: true },
  // TEACHER: enters unless UNPUBLISHED; mutates only when ACTIVE.
  { role: 'TEACHER', status: 'ACTIVE', enter: true, mutate: true },
  { role: 'TEACHER', status: 'LOCKED', enter: true, mutate: false },
  { role: 'TEACHER', status: 'UNPUBLISHED', enter: false, mutate: false },
  // ASSISTANT: same as TEACHER (non-owner).
  { role: 'ASSISTANT', status: 'ACTIVE', enter: true, mutate: true },
  { role: 'ASSISTANT', status: 'LOCKED', enter: true, mutate: false },
  { role: 'ASSISTANT', status: 'UNPUBLISHED', enter: false, mutate: false },
  // STUDENT: same as TEACHER (non-owner).
  { role: 'STUDENT', status: 'ACTIVE', enter: true, mutate: true },
  { role: 'STUDENT', status: 'LOCKED', enter: true, mutate: false },
  { role: 'STUDENT', status: 'UNPUBLISHED', enter: false, mutate: false },
];

function thrownToolError(fn: () => void): ToolError | null {
  try {
    fn();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    return error as ToolError;
  }
}

describe('canEnterClassroom / assertEntryAllowed', () => {
  for (const { role, status, enter } of MATRIX) {
    it(`${role} on ${status} → ${enter ? 'allowed' : 'blocked'}`, () => {
      expect(canEnterClassroom({ role, status })).toBe(enter);

      const error = thrownToolError(() => assertEntryAllowed({ role, status }));
      if (enter) {
        expect(error).toBeNull();
      } else {
        expect(error?.kind).toBe('forbidden');
        expect(error?.code).toBe('CLASSROOM_UNPUBLISHED');
      }
    });
  }
});

describe('canMutateClassroom / assertMutationAllowed', () => {
  for (const { role, status, mutate } of MATRIX) {
    it(`${role} on ${status} → ${mutate ? 'allowed' : 'blocked'}`, () => {
      expect(canMutateClassroom({ role, status })).toBe(mutate);

      const error = thrownToolError(() => assertMutationAllowed({ role, status }));
      if (mutate) {
        expect(error).toBeNull();
      } else {
        expect(error?.kind).toBe('forbidden');
        // LOCKED and UNPUBLISHED produce distinct typed codes (webapp parity).
        expect(error?.code).toBe(
          status === 'LOCKED' ? 'CLASSROOM_LOCKED' : 'CLASSROOM_UNPUBLISHED'
        );
      }
    });
  }
});

describe('parseClassroomRef', () => {
  it('parses a valid org/slug reference', () => {
    expect(parseClassroomRef('dev-org/classmoji-dev-winter-2025')).toEqual({
      org: 'dev-org',
      slug: 'classmoji-dev-winter-2025',
    });
  });

  it('trims whitespace around both parts', () => {
    expect(parseClassroomRef(' cs-dept / cs101-fall-2025 ')).toEqual({
      org: 'cs-dept',
      slug: 'cs101-fall-2025',
    });
  });

  it('reads a Gitlab nested group path as the org, splitting at the last slash', () => {
    expect(parseClassroomRef('school/dept/cs101-fall-2025')).toEqual({
      org: 'school/dept',
      slug: 'cs101-fall-2025',
    });
    expect(parseClassroomRef('a/b/c/d/slug')).toEqual({ org: 'a/b/c/d', slug: 'slug' });
  });

  it('trims whitespace around every segment of a nested group', () => {
    expect(parseClassroomRef(' school / dept / cs101 ')).toEqual({
      org: 'school/dept',
      slug: 'cs101',
    });
  });

  it('round-trips one-segment and nested logins as classroomRef writes them', () => {
    for (const login of ['dev-org', 'school/dept', 'school/dept/sub']) {
      expect(parseClassroomRef(`${login}/my-class`)).toEqual({ org: login, slug: 'my-class' });
    }
  });

  const invalid: Array<[string, unknown]> = [
    ['missing slash', 'just-a-slug'],
    ['empty org part', '/slug-only'],
    ['empty slug part', 'org-only/'],
    ['whitespace-only org', '   /slug'],
    ['whitespace-only slug', 'org/   '],
    ['empty nested group segment', 'school//slug'],
    ['leading slash before a nested group', '/school/dept/slug'],
    ['trailing slash after a nested group', 'school/dept/'],
    ['empty string', ''],
    ['bare slash', '/'],
    ['non-string (number)', 42],
    ['non-string (null)', null],
    ['non-string (undefined)', undefined],
    ['non-string (object)', { org: 'a', slug: 'b' }],
  ];

  for (const [label, value] of invalid) {
    it(`rejects ${label} with invalid_params`, () => {
      const error = thrownToolError(() => parseClassroomRef(value));
      expect(error?.kind).toBe('invalid_params');
    });
  }
});

describe('requireRole', () => {
  const owner = { role: 'OWNER' as Role };
  const teacher = { role: 'TEACHER' as Role };
  const assistant = { role: 'ASSISTANT' as Role };
  const student = { role: 'STUDENT' as Role };

  // Route-derived tiers from plan §4.2.
  const TIERS: Array<{ name: string; allowed: Role[] }> = [
    { name: 'admin (OWNER)', allowed: ['OWNER'] },
    { name: 'staff (OWNER+TEACHER)', allowed: ['OWNER', 'TEACHER'] },
    { name: 'teaching team', allowed: ['OWNER', 'TEACHER', 'ASSISTANT'] },
    { name: 'student-only', allowed: ['STUDENT'] },
  ];

  for (const { name, allowed } of TIERS) {
    for (const membership of [owner, teacher, assistant, student]) {
      const shouldPass = allowed.includes(membership.role);
      it(`${name}: ${membership.role} → ${shouldPass ? 'allowed' : 'denied'}`, () => {
        if (shouldPass) {
          expect(requireRole([membership], allowed)).toBe(membership);
        } else {
          const error = thrownToolError(() => requireRole([membership], allowed));
          expect(error?.kind).toBe('forbidden');
          expect(error?.code).toBe('INSUFFICIENT_ROLE');
        }
      });
    }
  }

  it('distinguishes "not a member" (no memberships at all)', () => {
    const error = thrownToolError(() => requireRole([], ['OWNER']));
    expect(error?.kind).toBe('forbidden');
    expect(error?.code).toBe('NOT_A_MEMBER');
  });

  it('"not a member" also applies when no role filter is given', () => {
    const error = thrownToolError(() => requireRole([], null));
    expect(error?.code).toBe('NOT_A_MEMBER');
  });

  it('null allowedRoles admits any member (first membership wins)', () => {
    expect(requireRole([student, owner], null)).toBe(student);
  });

  it('empty allowedRoles behaves like null (any member)', () => {
    expect(requireRole([student], [])).toBe(student);
  });

  it('multi-role user: picks the membership satisfying the filter', () => {
    // A user can hold several roles in one classroom (unique on
    // classroom_id+user_id+role); the satisfying row must be returned.
    expect(requireRole([student, assistant], ['OWNER', 'TEACHER', 'ASSISTANT'])).toBe(assistant);
  });
});

describe('role ceiling (Ask Moji view)', () => {
  const ORDER: Role[] = ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'];
  const m = (role: Role) => ({ role });

  it('parses exactly the four uppercase roles and nothing else', () => {
    for (const role of ORDER) expect(parseRoleCeiling(role)).toBe(role);
    for (const bad of ['', 'student', 'Student', 'ADMIN', 'NONE', 'STUDENT, OWNER', ' STUDENT']) {
      expect(parseRoleCeiling(bad)).toBeNull();
    }
  });

  it('admits a role at or below the ceiling, in privilege order', () => {
    // Hand-written: row = ceiling, the roles it admits.
    const admits: Record<Role, Role[]> = {
      STUDENT: ['STUDENT'],
      ASSISTANT: ['STUDENT', 'ASSISTANT'],
      TEACHER: ['STUDENT', 'ASSISTANT', 'TEACHER'],
      OWNER: ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'],
    };
    for (const ceiling of ORDER) {
      for (const role of ORDER) {
        expect(withinRoleCeiling(role, ceiling)).toBe(admits[ceiling].includes(role));
      }
    }
    for (const role of ORDER) {
      expect(withinRoleCeiling(role, null)).toBe(true);
      expect(withinRoleCeiling(role, undefined)).toBe(true);
    }
  });

  it('no ceiling returns the memberships untouched', () => {
    const held = [m('OWNER'), m('STUDENT')];
    expect(applyRoleCeiling(held, null)).toBe(held);
    expect(applyRoleCeiling(held, undefined)).toBe(held);
  });

  it('keeps only the roles at or below the ceiling, order preserved', () => {
    expect(applyRoleCeiling([m('ASSISTANT'), m('STUDENT')], 'STUDENT')).toEqual([m('STUDENT')]);
    expect(applyRoleCeiling([m('OWNER'), m('TEACHER'), m('STUDENT')], 'TEACHER')).toEqual([
      m('TEACHER'),
      m('STUDENT'),
    ]);
  });

  it('a ceiling above every held role changes nothing', () => {
    expect(applyRoleCeiling([m('STUDENT')], 'OWNER')).toEqual([m('STUDENT')]);
  });

  it('fails closed when the ceiling removes every held role', () => {
    const error = thrownToolError(() => applyRoleCeiling([m('ASSISTANT')], 'STUDENT'));
    expect(error?.kind).toBe('forbidden');
    expect(error?.code).toBe('INSUFFICIENT_ROLE');
  });

  it('an empty input stays empty (the caller decides "not a member")', () => {
    expect(applyRoleCeiling([], 'STUDENT')).toEqual([]);
  });
});
