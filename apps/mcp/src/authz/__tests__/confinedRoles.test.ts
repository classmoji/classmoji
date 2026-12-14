/**
 * The MCP's statement of the confined-session membership rule
 * (`confinedRoles` in ../pure.ts) answers exactly as the webapp's gates do
 * (`confinedRoles` in @classmoji/auth/server), for every role lookup in the
 * session's own classroom and in another, and for a full session. The MCP
 * keeps its own copy so its pure module stays free of the auth server; this
 * holds the two together.
 */

import { describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

const { confinedRoles } = await import('../pure.ts');
const { confinedRoles: webRule } = await import('@classmoji/auth/server');

const ROLES: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

/** Every subset of the four roles, the empty one (any role) included. */
const LOOKUPS: Role[][] = Array.from({ length: 16 }, (_, mask) =>
  ROLES.filter((_, i) => mask & (1 << i))
);

describe('confinedRoles', () => {
  it('answers as the webapp’s rule for every lookup, classroom and session', () => {
    for (const confined of [null, undefined, { classroomId: 'class-a' }]) {
      for (const classroomId of ['class-a', 'class-b']) {
        for (const lookup of LOOKUPS) {
          expect(confinedRoles(confined, classroomId, lookup), JSON.stringify(lookup)).toEqual(
            webRule(confined, classroomId, lookup)
          );
        }
      }
    }
  });

  it('sees its own classroom as STUDENT, and no other', () => {
    const confined = { classroomId: 'class-a' };
    expect(confinedRoles(confined, 'class-a', [])).toEqual(['STUDENT']);
    expect(confinedRoles(confined, 'class-a', ['OWNER', 'STUDENT'])).toEqual(['STUDENT']);
    expect(confinedRoles(confined, 'class-a', ['OWNER', 'TEACHER'])).toBe('none');
    expect(confinedRoles(confined, 'class-b', [])).toBe('none');
    expect(confinedRoles(null, 'class-b', [])).toBeUndefined();
  });
});
