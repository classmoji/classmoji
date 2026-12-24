/**
 * The Lexicon page's loader over its REAL deps (`lexiconPageDeps`), with only
 * the service and the session swapped for fakes: the host's `roleCeiling`
 * reaches `lexicon.lexiconViewer`, and the viewer it answers (clamped) is the
 * one `lexicon.listTerms` is asked with, so an owner browsing the student
 * view gets no draft page in "Appears on" and no unpublished module. The
 * service's own filtering is pinned by its integration test
 * (`lexicon.integration.test.ts`, "an owner clamped to STUDENT").
 */
import { test, expect } from '@playwright/test';

import { importTreeWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';
import type * as DepsModule from '../../app/routes/$classroomSlug.lexicon/lexiconPageDeps.server.ts';
import type * as PageModule from '../../app/routes/$classroomSlug.lexicon/lexiconPage.server.ts';

const X = '00000000-0000-4000-8000-00000000000a';

type Calls = {
  viewer: unknown[];
  listTerms: unknown[];
  modules: unknown[];
  session: unknown[];
  confinedTo: string | null;
};
const calls: Calls = { viewer: [], listTerms: [], modules: [], session: [], confinedTo: null };
(globalThis as unknown as { __lexiconDepsCalls: Calls }).__lexiconDepsCalls = calls;

const DB_STUB = stubModule(`
const calls = () => globalThis.__lexiconDepsCalls;
const RANK = ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'];
const TEAM = ['OWNER', 'TEACHER', 'ASSISTANT'];
const WEEK1 = { id: 'm-week1', title: 'Week 1' };
const HIDDEN = { id: 'm-hidden', title: 'Hidden week' };
const PUBLISHED = { id: 'p-published', title: 'Closures' };
const DRAFT = { id: 'p-draft', title: 'Draft notes' };
export const getAuthSession = async (_request, options) => {
  calls().session.push(options ?? null);
  const confinedTo = calls().confinedTo;
  return confinedTo
    ? { userId: 'owner-x', confined: { classroomId: confinedTo, embedded: true } }
    : { userId: 'owner-x' };
};
export const prisma = {};
export const GIT_IDENTITY = {};
export const ClassmojiService = {
  classroom: {
    findBySlug: async slug =>
      slug === 'cs52' ? { id: '${X}', slug: 'cs52', name: 'CS 52', status: 'ACTIVE' } : null,
  },
  lexicon: {
    // The service's rule for the owner of X: the ceiling clamps the role down.
    lexiconViewer: async args => {
      calls().viewer.push(args);
      let role = 'OWNER';
      if (args.roleCeiling && RANK.indexOf(role) > RANK.indexOf(args.roleCeiling)) {
        role = args.roleCeiling;
      }
      const team = TEAM.includes(role);
      return {
        role,
        acceptedRole: role,
        canRead: true,
        canWrite: team,
        canKnow: true,
        seesDrafts: team,
      };
    },
    // As the service views a term: drafts and the hidden module only for seesDrafts.
    listTerms: async args => {
      calls().listTerms.push(args);
      const drafts = args.viewer.seesDrafts;
      return {
        total: 2,
        terms: [
          {
            id: 't-1', term: 'Closure', aliases: [], definition: 'd', example: null,
            module: WEEK1, related: [], known: false,
            pages: drafts ? [PUBLISHED, DRAFT] : [PUBLISHED],
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 't-2', term: 'Hoisting', aliases: [], definition: 'd', example: null,
            module: drafts ? HIDDEN : null, related: [], known: false,
            pages: [],
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      };
    },
    moduleChoices: async args => {
      calls().modules.push(args);
      return [WEEK1, HIDDEN];
    },
  },
};
`);

const STUBS = {
  '/app/utils/db.server.ts': DB_STUB,
  '@classmoji/auth/refusal-audit': stubModule(
    'export const recordMemberOrNonMemberRefusal = async () => {};'
  ),
};

const loadWith = async (query: string) => {
  const { lexiconPageDeps } = await importTreeWithStubs<typeof DepsModule>(
    new URL('../../app/routes/$classroomSlug.lexicon/lexiconPageDeps.server.ts', import.meta.url),
    STUBS,
    `lexicon-page-deps-${query}`
  );
  const { loadLexiconPage } = await importTreeWithStubs<typeof PageModule>(
    new URL('../../app/routes/$classroomSlug.lexicon/lexiconPage.server.ts', import.meta.url),
    STUBS,
    `lexicon-page-${query}`
  );
  const url = new URL(`https://pages.test/cs52/lexicon${query}`);
  return loadLexiconPage(
    { request: new Request(url), url, classroomSlug: 'cs52' },
    lexiconPageDeps()
  );
};

test.beforeEach(() => {
  calls.viewer.length = 0;
  calls.listTerms.length = 0;
  calls.modules.length = 0;
  calls.session.length = 0;
  calls.confinedTo = null;
});

test('an owner clamped to STUDENT: the clamped viewer reaches the service, and no draft shows', async () => {
  const data = await loadWith('?roleCeiling=STUDENT');
  expect(calls.viewer).toEqual([
    { userId: 'owner-x', classroomId: X, roleCeiling: 'STUDENT', confined: null },
  ]);
  expect(calls.listTerms).toHaveLength(1);
  expect(calls.listTerms[0]).toMatchObject({
    classroomId: X,
    userId: 'owner-x',
    viewer: { role: 'STUDENT', seesDrafts: false, canWrite: false },
  });
  expect(data.terms.map(t => t.pages.map(p => p.id))).toEqual([['p-published'], []]);
  expect(data.terms.map(t => t.module?.id ?? null)).toEqual(['m-week1', null]);
  // The page ships the service's view less its timestamp.
  for (const t of data.terms) expect(t).not.toHaveProperty('updatedAt');
  // A student's page: no staff controls, no module choices for the Define form.
  expect(data.access).toMatchObject({ staff: false, canDefine: false });
  expect(data.formModules).toEqual([]);
  expect(data.modules.map(m => m.id)).toEqual(['m-week1']);
  expect(calls.modules).toEqual([{ classroomId: X }]);
});

test('the same owner unclamped sees the draft page and the hidden module', async () => {
  const data = await loadWith('');
  expect(calls.viewer).toEqual([
    { userId: 'owner-x', classroomId: X, roleCeiling: null, confined: null },
  ]);
  expect(calls.listTerms[0]).toMatchObject({ viewer: { role: 'OWNER', seesDrafts: true } });
  expect(data.terms.map(t => t.pages.map(p => p.id))).toEqual([['p-published', 'p-draft'], []]);
  expect(data.terms.map(t => t.module?.id ?? null)).toEqual(['m-week1', 'm-hidden']);
  expect(data.formModules.map(m => m.id)).toEqual(['m-week1', 'm-hidden']);
});

test('an LMS learner’s launch session is read, and its classroom reaches the lexicon rule', async () => {
  calls.confinedTo = X;
  await loadWith('?confined=1');
  expect(calls.session).toEqual([{ allowConfined: true }]);
  expect(calls.viewer).toEqual([
    { userId: 'owner-x', classroomId: X, roleCeiling: null, confined: { classroomId: X } },
  ]);
});
