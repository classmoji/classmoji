/**
 * The legacy `/content/{org}/{repo}/…` proxy and a confined launch session
 * (an LMS learner's): admitted, its memberships cut to its STUDENT rows in its
 * own classroom by the gates' rule, after the per-user cache and never stored
 * cut (the cache is keyed by user alone). Another classroom's repo then
 * answers it as it answers a signed-out reader: public slides only.
 *
 * The cut runs here (`~/utils/confinedMemberships.ts`) with the services twin
 * of the gates' rule, which answers as `confinedRoles` does; the route's
 * wiring is checked from its source, as the other proxy specs check it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import { confineMemberships } from '../../app/utils/confinedMemberships.ts';
import { confinedRoles } from '../../../../packages/services/src/classmoji/confinedScope.ts';

const source = readFileSync(
  fileURLToPath(new URL('../../app/routes/content.$org.$repo.$/route.tsx', import.meta.url)),
  'utf8'
);

const body = (name: string) => {
  const start = source.indexOf(`function ${name}`);
  expect(start, name).toBeGreaterThan(-1);
  // To the function's closing brace (the first one at the start of a line).
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
};

/** One person: a student and a teacher in X, the owner of Y. */
const rows = [
  { role: 'STUDENT', classroom: { id: 'class-x' } },
  { role: 'TEACHER', classroom: { id: 'class-x' } },
  { role: 'OWNER', classroom: { id: 'class-y' } },
];

test.describe('the cut', () => {
  test('a full session keeps every row', () => {
    expect(confineMemberships(null, rows, confinedRoles)).toEqual(rows);
  });

  test('confined to X: its STUDENT row in X only', () => {
    expect(confineMemberships({ classroomId: 'class-x' }, rows, confinedRoles)).toEqual([
      { role: 'STUDENT', classroom: { id: 'class-x' } },
    ]);
  });

  test('confined to Y, where it owns: nothing, so Y reads as signed out', () => {
    expect(confineMemberships({ classroomId: 'class-y' }, rows, confinedRoles)).toEqual([]);
  });
});

test.describe('the route', () => {
  test('reads the session with allowConfined', () => {
    expect(source).toContain('getAuthSession(request, { allowConfined: true })');
  });

  test('cuts the memberships after the cache, by the gates’ rule', () => {
    expect(source).toMatch(
      /confineMemberships\(\s*authData\.confined \?\? null,\s*await getCachedMemberships\(authData\.userId\),\s*confinedRoles\s*\)/
    );
  });

  test('the cache stores every membership, uncut', () => {
    const cache = body('getCachedMemberships');
    expect(cache).not.toContain('confine');
    expect(cache).toContain('membershipCache.set(cacheKey');
  });
});
