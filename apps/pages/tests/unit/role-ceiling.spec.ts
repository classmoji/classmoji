/**
 * Unit tests for `apps/pages/app/utils/roleCeiling.ts`: the pages app's own
 * half of the role-ceiling pattern (mirrors the MCP's
 * `X-Classmoji-Role-Ceiling`). It clamps a viewer's real classroom role down
 * to a ceiling the embedding host asked for — never up — so an owner or
 * teacher browsing through the webapp's `/student/...` or `/assistant/...`
 * (an intentional, documented way to see what that role sees) gets that
 * role's real capability, while a genuine student or assistant (already at or
 * below any ceiling the prefix could name) is unaffected.
 *
 * `$classroomSlug/route.tsx`'s loader is the one caller: it clamps BEFORE
 * deciding `view`/`pages`/`membership.role`. The single-page route's own
 * `canEdit` is clamped separately, inside
 * `packages/services/src/classmoji/pageSections.service.ts`'s `sectionViewer`
 * (its own `ROLE_PRIORITY` table, not this module) — see that service's test
 * file for coverage of the clamp `sectionViewer` applies.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import {
  applyRoleCeiling,
  parseRoleCeiling,
  type RoleCeiling,
} from '../../app/utils/roleCeiling.ts';

const source = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test.describe('parseRoleCeiling', () => {
  test('only the two allowed values parse; anything else is absent', () => {
    expect(parseRoleCeiling('ASSISTANT')).toBe('ASSISTANT');
    expect(parseRoleCeiling('STUDENT')).toBe('STUDENT');
    expect(parseRoleCeiling(null)).toBeNull();
    expect(parseRoleCeiling('')).toBeNull();
    // Not a ceiling anyone may request: raising capability is never a thing.
    expect(parseRoleCeiling('OWNER')).toBeNull();
    expect(parseRoleCeiling('TEACHER')).toBeNull();
    // Case-sensitive, and nonsense is just ignored, not thrown on.
    expect(parseRoleCeiling('student')).toBeNull();
    expect(parseRoleCeiling('nonsense')).toBeNull();
  });
});

test.describe('applyRoleCeiling', () => {
  test('no ceiling: the real role, unchanged', () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']) {
      expect(applyRoleCeiling(role, null)).toBe(role);
    }
  });

  test('a higher real role is clamped down to the ceiling', () => {
    expect(applyRoleCeiling('OWNER', 'ASSISTANT')).toBe('ASSISTANT');
    expect(applyRoleCeiling('OWNER', 'STUDENT')).toBe('STUDENT');
    expect(applyRoleCeiling('TEACHER', 'ASSISTANT')).toBe('ASSISTANT');
    expect(applyRoleCeiling('TEACHER', 'STUDENT')).toBe('STUDENT');
    expect(applyRoleCeiling('ASSISTANT', 'STUDENT')).toBe('STUDENT');
  });

  test('a real role at or below the ceiling is never raised', () => {
    expect(applyRoleCeiling('STUDENT', 'ASSISTANT')).toBe('STUDENT');
    expect(applyRoleCeiling('STUDENT', 'STUDENT')).toBe('STUDENT');
    expect(applyRoleCeiling('ASSISTANT', 'ASSISTANT')).toBe('ASSISTANT');
  });

  test('an unrecognized role is handed back as is (the caller can refuse it elsewhere)', () => {
    expect(applyRoleCeiling('BOGUS', 'STUDENT')).toBe('BOGUS');
  });

  test('a ceiling of a type the helper does not recognize at runtime is a no-op', () => {
    expect(applyRoleCeiling('OWNER', 'BOGUS' as unknown as RoleCeiling)).toBe('OWNER');
  });
});

test.describe('the one caller clamps before deciding view/pages, and never in the action', () => {
  const ROUTE = source('../../app/routes/$classroomSlug/route.tsx');

  test('the loader parses the query param and clamps the resolved role exactly once', () => {
    expect(ROUTE).toContain(
      "import { applyRoleCeiling, parseRoleCeiling } from '~/utils/roleCeiling.ts';"
    );
    expect(ROUTE.match(/parseRoleCeiling\(/g)).toHaveLength(1);
    expect(ROUTE.match(/applyRoleCeiling\(/g)).toHaveLength(1);
    // Clamped before it decides the admin/student split — not after.
    const clampIndex = ROUTE.indexOf('applyRoleCeiling(realRole, roleCeiling)');
    const splitIndex = ROUTE.indexOf("role === 'OWNER' || role === 'TEACHER'");
    expect(clampIndex).toBeGreaterThan(-1);
    expect(splitIndex).toBeGreaterThan(clampIndex);
  });

  test('the action reads the real role unclamped: a ceiling never weakens a mutation gate', () => {
    // The only other `findClassroomRole` call in this file is the action's,
    // and it is never passed through `applyRoleCeiling`.
    expect(ROUTE.match(/await findClassroomRole\(\{/g)).toHaveLength(2);
    const actionRoleLine = 'const role = await findClassroomRole({ userId: authData.userId, classroomId: classroom.id });';
    expect(ROUTE).toContain(actionRoleLine);
  });
});
