/**
 * The pages app's own access checks record the refusals they make, the way
 * the platform's gates do: a signed-in member refused editing (or a page
 * edit/list action) gets an ACCESS_DENIED row with their role, someone with no
 * role in the classroom gets the day's non-member row, an anonymous visitor
 * nothing, and a member refused a draft nothing (a page they cannot see yet).
 * The rows are written by `@classmoji/auth/refusal-audit`, whose shapes are
 * pinned by packages/auth's refusalAudit.test.ts; these checks need Postgres
 * to run, so their use of it is pinned from source (the classroom-role.spec
 * approach).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const source = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const AUTH = source('../../app/utils/auth.server.ts');
const PAGE_ROUTE = source('../../app/routes/$classroomSlug.$pageId/route.server.ts');
const LIST_ROUTE = source('../../app/routes/$classroomSlug/route.tsx');
const DOWNLOAD = source('../../app/routes/api.media-download/route.ts');

test.describe('assertPageAccess records its refusals', () => {
  test('an edit refusal always, a view refusal only without a role, and only before the throw', () => {
    const enforce = AUTH.slice(AUTH.indexOf('// Enforce access.'));
    expect(enforce).toContain(
      "if (recordRefusal && (accessType === 'edit' || !result.membership)) {"
    );
    expect(enforce.indexOf('await recordPageRefusal(')).toBeLessThan(
      enforce.indexOf('throw new Response(')
    );
  });

  test('the refusal row is the member row or the non-member row, never for an anonymous visitor', () => {
    const record = AUTH.slice(AUTH.indexOf('async function recordPageRefusal('));
    expect(record).toContain('if (!result.userId) return;');
    expect(record).toContain('await recordMemberOrNonMemberRefusal(');
    // A pending invite, under acceptedOnly, is read again in any invite state:
    // not recorded as a non-member, and not recorded at all for a view.
    expect(record).toContain('if (!role && acceptedOnly) {');
    expect(record).toContain("if (role && accessType === 'view') return;");
  });

  test('a caller that answers the refusal as a missing file opts out', () => {
    expect(DOWNLOAD).toContain('recordRefusal: false,');
  });
});

test.describe('the page actions record a role refusal before answering it', () => {
  for (const [name, text, tool] of [
    ['the page save action', PAGE_ROUTE, 'pages.edit'],
    ['the pages list action', LIST_ROUTE, 'pages.list'],
  ] as const) {
    test(name, () => {
      const refusal = text.indexOf(
        "return Response.json({ error: 'Unauthorized' }, { status: 403 });"
      );
      const recorded = text.lastIndexOf('await recordMemberOrNonMemberRefusal(', refusal);
      expect(recorded).toBeGreaterThan(-1);
      expect(text.slice(recorded, refusal)).toContain(`{ tool: '${tool}', reason: 'role' }`);
    });
  }

  test('a private page refused to a signed-in caller with no role: the non-member row', () => {
    const refusal = PAGE_ROUTE.indexOf(
      "throw new Response('Page is not public', { status: 403 });"
    );
    const recorded = PAGE_ROUTE.lastIndexOf('await recordMemberOrNonMemberRefusal(', refusal);
    expect(recorded).toBeGreaterThan(-1);
    expect(PAGE_ROUTE.slice(recorded, refusal)).toContain('role: null');
  });

  test('a confined session of another classroom is recorded as its person, not as signed out', () => {
    // The reader treats it as no session (`sessionInClassroom`); the refusal
    // row names the user of the session as read.
    expect(PAGE_ROUTE).toContain(
      'const authData = sessionInClassroom(session, page.classroom.id);'
    );
    const refusal = PAGE_ROUTE.indexOf(
      "throw new Response('Page is not public', { status: 403 });"
    );
    const recorded = PAGE_ROUTE.lastIndexOf('await recordMemberOrNonMemberRefusal(', refusal);
    expect(PAGE_ROUTE.slice(recorded, refusal)).toContain('userId: session?.userId ?? null');
  });
});
