/**
 * The Lexicon page (`/:classroomSlug/lexicon`): its loader's gate and what
 * it ships per viewer (`lexiconPage.server.ts`, driven with fakes: every
 * role, a pending invite, a stranger, View as, LOCKED and UNPUBLISHED,
 * classroom X against Y, the role ceiling), the View as VIEW row, the
 * sidebar row's rule, and the page's own filters and study deck.
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { matchRoutes, type RouteObject } from 'react-router';
import { canMutateClassroom } from '@classmoji/auth/predicates';

import { resolveSiteRequest, type SiteHostConfig } from '../../server/siteHost.ts';

import {
  loadLexiconPage,
  type LexiconPageDeps,
  type LexiconPageTerm,
  type LexiconPageViewRow,
} from '~/routes/$classroomSlug.lexicon/lexiconPage.server.ts';
import type { LexiconApiViewer } from '~/utils/lexiconApi.server.ts';
import { lexiconSidebarRow } from '~/utils/lexiconSidebar.ts';
import {
  NO_FILTERS,
  filterTerms,
  groupByLetter,
  letterOf,
  matchesQuery,
  studyDeck,
  summaryLine,
} from '~/components/lexicon/page/lexiconView.ts';

const ORIGIN = 'http://pages.classmoji.test';
const X = 'class-x';
const Y = 'class-y';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const TEAM: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT'];
const RANK: Role[] = ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'];

const MEMBERS: Record<string, Record<string, { role: Role; accepted: boolean }>> = {
  owner: { [X]: { role: 'OWNER', accepted: true } },
  teacher: { [X]: { role: 'TEACHER', accepted: true } },
  ta: { [X]: { role: 'ASSISTANT', accepted: true } },
  student: { [X]: { role: 'STUDENT', accepted: true } },
  'pending-teacher': { [X]: { role: 'TEACHER', accepted: false } },
  'pending-student': { [X]: { role: 'STUDENT', accepted: false } },
  'teacher-y': { [Y]: { role: 'TEACHER', accepted: true } },
  // An LMS learner, enrolled in both classes, whose browser holds a launch
  // session confined to X (the `x-test-confined` header).
  learner: { [X]: { role: 'STUDENT', accepted: true }, [Y]: { role: 'STUDENT', accepted: true } },
};

/** The service's rule over one row, the ceiling clamping the role down. */
function viewerFor(
  userId: string,
  classroomId: string,
  ceiling: Role | null,
  confined: { classroomId: string } | null = null
): LexiconApiViewer {
  // A confined session: its STUDENT row in its own classroom, nothing elsewhere.
  const found = MEMBERS[userId]?.[classroomId];
  const row =
    confined && (confined.classroomId !== classroomId || found?.role !== 'STUDENT')
      ? undefined
      : found;
  let role = row?.role ?? null;
  if (role && ceiling && RANK.indexOf(role) > RANK.indexOf(ceiling)) role = ceiling;
  const acceptedRole = row?.accepted ? role : null;
  return {
    role,
    acceptedRole,
    canRead: role !== null,
    canWrite: acceptedRole !== null && TEAM.includes(acceptedRole),
    canKnow: acceptedRole !== null,
    seesDrafts: role !== null && TEAM.includes(role),
  };
}

const term = (id: string, name: string, over: Partial<LexiconPageTerm> = {}): LexiconPageTerm => ({
  id,
  term: name,
  aliases: [],
  definition: `${name} means something`,
  example: null,
  module: null,
  related: [],
  known: null,
  pages: [],
  ...over,
});

const WEEK1 = { id: 'm1', title: 'Week 1' };
const WEEK2 = { id: 'm2', title: 'Week 2' };
const DRAFT_MODULE = { id: 'm3', title: 'Draft week' };

interface State {
  status: string;
  refusals: Array<{ caller: unknown; row: unknown }>;
  views: Array<{ row: LexiconPageViewRow; by: string | null }>;
  listed: Array<{
    classroomId: string;
    userId: string;
    viewer: LexiconApiViewer;
  }>;
}

function setup(over: Partial<Pick<State, 'status'>> = {}) {
  const state: State = {
    status: 'ACTIVE',
    refusals: [],
    views: [],
    listed: [],
    ...over,
  };
  const classrooms = {
    'slug-x': { id: X, slug: 'slug-x', name: 'Class X', status: state.status },
    'slug-y': { id: Y, slug: 'slug-y', name: 'Class Y', status: 'ACTIVE' },
  } as Record<string, { id: string; slug: string; name: string; status: string }>;
  const deps: LexiconPageDeps = {
    async getSession(request) {
      const user = request.headers.get('x-test-user');
      if (!user) return null;
      const imp = user.startsWith('imp-');
      const confinedTo = request.headers.get('x-test-confined');
      return {
        userId: imp ? user.slice(4) : user,
        impersonated: imp,
        impersonatedBy: imp ? 'admin-1' : null,
        confined: confinedTo ? { classroomId: confinedTo } : null,
      };
    },
    findClassroom: async slug => classrooms[slug] ?? null,
    lexiconViewer: async ({ userId, classroomId, roleCeiling, confined }) =>
      viewerFor(userId, classroomId, roleCeiling, confined),
    async listTerms({ classroomId, viewer, userId }) {
      state.listed.push({ classroomId, viewer, userId });
      if (classroomId !== X) return [term('ty', 'Y only')];
      const known = (value: boolean) => (viewer.canKnow ? value : null);
      return [
        term('t1', 'Closure', {
          module: WEEK2,
          known: known(true),
          pages: [{ id: 'p1', title: 'A' }],
        }),
        term('t2', 'Hoisting', { module: WEEK1, known: known(false) }),
        // The service names a draft module only for a viewer who sees drafts.
        term('t3', 'Prop', {
          module: viewer.seesDrafts ? DRAFT_MODULE : null,
          known: known(false),
        }),
      ];
    },
    listModules: async classroomId => (classroomId === X ? [WEEK1, DRAFT_MODULE, WEEK2] : []),
    async recordMemberOrNonMemberRefusal(_request, caller, row) {
      state.refusals.push({ caller, row });
    },
    async recordView(row, by) {
      state.views.push({ row, by });
    },
  };
  return { deps, state };
}

const load = (
  deps: LexiconPageDeps,
  who: string | null,
  {
    slug = 'slug-x',
    query = '',
    method = 'GET',
    confinedTo = null,
  }: { slug?: string; query?: string; method?: string; confinedTo?: string | null } = {}
) => {
  const url = new URL(`${ORIGIN}/${slug}/lexicon${query}`);
  const headers: Record<string, string> = {};
  if (who) headers['x-test-user'] = who;
  if (confinedTo) headers['x-test-confined'] = confinedTo;
  const request = new Request(url, { method, headers });
  return loadLexiconPage({ request, url, classroomSlug: slug }, deps);
};

async function refusedWith(run: Promise<unknown>): Promise<number> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
  throw new Error('expected a refusal');
}

test.describe('the Lexicon page loader: who opens it', () => {
  test('the accepted teaching team: staff, the term controls, the form modules, their own ticks', async () => {
    for (const who of ['owner', 'teacher', 'ta']) {
      const { deps, state } = setup();
      const data = await load(deps, who);
      expect(data.access, who).toEqual({
        staff: true,
        canDefine: true,
        showKnown: true,
        canKnow: true,
        viewingAs: false,
      });
      expect(data.formModules, who).toEqual([WEEK1, DRAFT_MODULE, WEEK2]);
      expect(
        data.terms.map(t => t.known),
        who
      ).toEqual([true, false, false]);
      expect(state.listed[0], who).toMatchObject({
        classroomId: X,
        userId: who,
      });
      // Their own lexicon: no row.
      expect(state.views, who).toEqual([]);
      expect(state.refusals, who).toEqual([]);
    }
  });

  test('a student reads and ticks; no term controls, no form modules', async () => {
    const { deps, state } = setup();
    const data = await load(deps, 'student');
    expect(data.access).toEqual({
      staff: false,
      canDefine: false,
      showKnown: true,
      canKnow: true,
      viewingAs: false,
    });
    expect(data.formModules).toEqual([]);
    expect(state.views).toEqual([]);
  });

  test('a pending invite reads every term, with no ticks and no controls', async () => {
    for (const who of ['pending-student', 'pending-teacher']) {
      const { deps, state } = setup();
      const data = await load(deps, who);
      expect(data.access, who).toEqual({
        staff: false,
        canDefine: false,
        showKnown: false,
        canKnow: false,
        viewingAs: false,
      });
      expect(
        data.terms.map(t => t.known),
        who
      ).toEqual([null, null, null]);
      expect(data.terms, who).toHaveLength(3);
      expect(state.refusals, who).toEqual([]);
    }
  });

  test('a stranger (a teacher of Y) is refused with the day’s non-member row; nothing is read', async () => {
    const { deps, state } = setup();
    expect(await refusedWith(load(deps, 'teacher-y'))).toBe(403);
    expect(state.refusals).toEqual([
      {
        caller: { userId: 'teacher-y', classroom: { id: X }, role: null },
        // The standard daily non-member row: the tool names only a failed write's log.
        row: { tool: 'pages.lexicon', reason: 'role' },
      },
    ]);
    expect(state.listed).toEqual([]);
  });

  test('an LMS learner’s launch session reads and ticks in its own class, as a student', async () => {
    const { deps, state } = setup();
    const data = await load(deps, 'learner', { confinedTo: X });
    expect(data.access).toEqual({
      staff: false,
      canDefine: false,
      showKnown: true,
      canKnow: true,
      viewingAs: false,
    });
    expect(data.terms.map(t => t.known)).toEqual([true, false, false]);
    expect(state.refusals).toEqual([]);
  });

  test('an LMS learner’s launch session is refused another class’s lexicon, with its row', async () => {
    const { deps, state } = setup();
    // A STUDENT of Y in a full session; the launch session holds X only.
    expect(await refusedWith(load(deps, 'learner', { slug: 'slug-y', confinedTo: X }))).toBe(403);
    expect(state.refusals).toEqual([
      {
        caller: { userId: 'learner', classroom: { id: Y }, role: null },
        row: { tool: 'pages.lexicon', reason: 'role' },
      },
    ]);
    expect(state.listed).toEqual([]);
  });

  test('signed out → 401, an unknown classroom → 404, both with no row', async () => {
    const { deps, state } = setup();
    expect(await refusedWith(load(deps, null))).toBe(401);
    expect(await refusedWith(load(deps, 'owner', { slug: 'nope' }))).toBe(404);
    expect(state.refusals).toEqual([]);
    expect(state.listed).toEqual([]);
  });

  test('classroom X vs Y: the classroom is the address’s, the terms that classroom’s', async () => {
    const { deps, state } = setup();
    const data = await load(deps, 'teacher-y', { slug: 'slug-y' });
    expect(data.classroom.id).toBe(Y);
    expect(data.terms.map(t => t.id)).toEqual(['ty']);
    expect(state.listed.map(l => l.classroomId)).toEqual([Y]);
    // X's modules never reach Y's page.
    expect(data.formModules).toEqual([]);
  });

  test('a LOCKED classroom: ticks still work; only the owner may change terms', async () => {
    const { deps } = setup({ status: 'LOCKED' });
    expect((await load(deps, 'student')).access.canKnow).toBe(true);
    const teacher = await load(deps, 'teacher');
    expect(teacher.access).toMatchObject({
      staff: true,
      canDefine: false,
      canKnow: true,
    });
    expect(teacher.formModules).toEqual([]);
    expect((await load(deps, 'owner')).access.canDefine).toBe(true);
    expect(
      canMutateClassroom({ status: 'LOCKED', role: 'TEACHER' }),
      'the rule the API applies'
    ).toBe(false);
  });

  test('an UNPUBLISHED classroom: a student’s ticks are drawn but inert; the owner’s work', async () => {
    const { deps } = setup({ status: 'UNPUBLISHED' });
    expect((await load(deps, 'student')).access).toMatchObject({
      showKnown: true,
      canKnow: false,
      canDefine: false,
    });
    expect((await load(deps, 'owner')).access).toMatchObject({
      canKnow: true,
      canDefine: true,
    });
  });

  test('the host’s role ceiling clamps the viewer: an owner seen as a student', async () => {
    const { deps } = setup();
    const data = await load(deps, 'owner', { query: '?roleCeiling=STUDENT' });
    expect(data.access).toMatchObject({
      staff: false,
      canDefine: false,
      showKnown: true,
    });
    expect(data.formModules).toEqual([]);
    // And the student's view of modules: no draft module.
    expect(data.modules).toEqual([WEEK1, WEEK2]);
  });

  test('the module filter: the modules the terms name, in the class’s order', async () => {
    const { deps } = setup();
    expect((await load(deps, 'teacher')).modules).toEqual([WEEK1, DRAFT_MODULE, WEEK2]);
    expect((await load(deps, 'student')).modules).toEqual([WEEK1, WEEK2]);
  });
});

test.describe('the Lexicon page loader under View as', () => {
  test('the viewed user’s ticks drawn, every control inert, one VIEW row', async () => {
    const { deps, state } = setup();
    const data = await load(deps, 'imp-student');
    expect(data.access).toEqual({
      staff: false,
      canDefine: false,
      showKnown: true,
      canKnow: false,
      viewingAs: true,
    });
    expect(data.terms.map(t => t.known)).toEqual([true, false, false]);
    expect(state.views).toEqual([
      {
        row: {
          user_id: 'student',
          classroom_id: X,
          role: 'STUDENT',
          resource_type: 'LEXICON',
          resource_id: X,
          action: 'VIEW',
          data: { tool: 'lexicon_page', via: 'web', term_count: 3 },
        },
        by: 'admin-1',
      },
    ]);
  });

  test('a teacher viewed: the staff view, its controls inert', async () => {
    const { deps, state } = setup();
    const data = await load(deps, 'imp-teacher');
    expect(data.access).toMatchObject({
      staff: true,
      canDefine: false,
      canKnow: false,
    });
    expect(data.formModules).toEqual([]);
    expect(state.views).toHaveLength(1);
  });

  test('no row for a HEAD, or when no ticks ship (a pending invite)', async () => {
    const { deps, state } = setup();
    await load(deps, 'imp-student', { method: 'HEAD' });
    await load(deps, 'imp-pending-student');
    expect(state.views).toEqual([]);
  });
});

test.describe('the sidebar’s Lexicon row', () => {
  const viewer = (canRead: boolean, canWrite: boolean) => ({
    canRead,
    canWrite,
  });
  test('the teaching team always; other members once there is a term; never a non-member', () => {
    expect(lexiconSidebarRow({ viewer: viewer(true, true), termCount: 0 })).toEqual({
      termCount: 0,
    });
    expect(lexiconSidebarRow({ viewer: viewer(true, false), termCount: 0 })).toBeNull();
    expect(lexiconSidebarRow({ viewer: viewer(true, false), termCount: 4 })).toEqual({
      termCount: 4,
    });
    expect(lexiconSidebarRow({ viewer: viewer(false, false), termCount: 4 })).toBeNull();
  });

  test('the layout reads it only outside the webapp’s frame, for a member', () => {
    const layout = readFileSync(
      fileURLToPath(new URL('../../app/routes/$classroomSlug/route.tsx', import.meta.url)),
      'utf8'
    );
    expect(layout).toContain('authData && membership && !isEmbedded');
    expect(layout).toContain('loadLexiconSidebarRow({');
  });
});

test.describe('the page’s filters and study deck', () => {
  const terms = [
    term('a', 'Async', {
      aliases: ['await'],
      module: WEEK1,
      pages: [{ id: 'p', title: 'P' }],
    }),
    term('b', 'Ébauche', { module: WEEK2 }),
    term('c', '404 page', { definition: 'Not found', module: WEEK1 }),
    term('d', 'Effect', {
      definition: 'Runs after render',
      pages: [{ id: 'p', title: 'P' }],
    }),
  ];
  const known = (id: string) => id === 'a';

  test('letters: the first letter, accents dropped; anything else is #', () => {
    expect(terms.map(t => letterOf(t.term))).toEqual(['A', 'E', '#', 'E']);
  });

  test('search reads the term, its other names and its definition, any case', () => {
    expect(matchesQuery(terms[0], 'AWAIT')).toBe(true);
    expect(matchesQuery(terms[3], 'after rend')).toBe(true);
    expect(matchesQuery(terms[3], 'nothing')).toBe(false);
    expect(matchesQuery(terms[3], '  ')).toBe(true);
  });

  test('each filter keeps its terms; the letter bar ignores the letter', () => {
    const ids = (filters: Partial<typeof NO_FILTERS>, opts = {}) =>
      filterTerms(terms, { ...NO_FILTERS, ...filters }, known, opts).map(t => t.id);
    expect(ids({})).toEqual(['a', 'b', 'c', 'd']);
    expect(ids({ moduleId: 'm1' })).toEqual(['a', 'c']);
    expect(ids({ learningOnly: true })).toEqual(['b', 'c', 'd']);
    expect(ids({ unusedOnly: true })).toEqual(['b', 'c']);
    expect(ids({ letter: 'E' })).toEqual(['b', 'd']);
    expect(ids({ letter: 'E' }, { ignoreLetter: true })).toEqual(['a', 'b', 'c', 'd']);
    expect(ids({ q: 'found', moduleId: 'm1' })).toEqual(['c']);
  });

  test('groups follow the order given, one per run of a letter', () => {
    expect(groupByLetter(terms).map(g => `${g.letter}:${g.terms.length}`)).toEqual([
      'A:1',
      'E:1',
      '#:1',
      'E:1',
    ]);
  });

  test('the study deck: terms not known, of the module; all of them again', () => {
    expect(studyDeck(terms, null, known, false).map(t => t.id)).toEqual(['b', 'c', 'd']);
    expect(studyDeck(terms, 'm1', known, false).map(t => t.id)).toEqual(['c']);
    expect(studyDeck(terms, 'm1', known, true).map(t => t.id)).toEqual(['a', 'c']);
  });

  test('the line under the title', () => {
    expect(summaryLine({ terms, staff: true, showKnown: true, knownCount: 1 })).toBe(
      '4 terms in this class, used on 1 page.'
    );
    expect(summaryLine({ terms, staff: false, showKnown: true, knownCount: 1 })).toBe(
      '4 terms in this class. You know 1 of them.'
    );
    expect(
      summaryLine({
        terms: [terms[0]],
        staff: false,
        showKnown: false,
        knownCount: 0,
      })
    ).toBe('1 term in this class.');
  });
});

test.describe('the route', () => {
  const source = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

  test('the loader runs its own gate with the real deps', () => {
    expect(source('../../app/routes/$classroomSlug.lexicon/route.server.ts')).toContain(
      'loadLexiconPage({ request, url, classroomSlug: params.classroomSlug ?? '
    );
    const deps = source('../../app/routes/$classroomSlug.lexicon/lexiconPageDeps.server.ts');
    for (const call of [
      'ClassmojiService.lexicon.lexiconViewer(',
      'ClassmojiService.lexicon.listTerms(',
      'recordAudit(',
    ]) {
      expect(deps).toContain(call);
    }
  });

  test('the pages host serves it; a class site (subdomain or custom domain) never does', async () => {
    // The real route config, as `site-routes.spec.ts` reads it.
    (globalThis as unknown as { __reactRouterAppDirectory?: string }).__reactRouterAppDirectory =
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app');
    type Entry = { path?: string; index?: boolean; file: string; children?: Entry[] };
    const toRoutes = (entries: Entry[]): RouteObject[] =>
      entries.map(entry => ({
        path: entry.path,
        index: entry.index,
        id: entry.file,
        children: entry.children ? toRoutes(entry.children) : undefined,
      })) as RouteObject[];
    const routes = toRoutes((await import('../../app/routes.ts')).default as unknown as Entry[]);
    const leafFor = (pathname: string) => {
      const matches = matchRoutes(routes, pathname) ?? [];
      return matches[matches.length - 1]?.route.id;
    };

    const config: SiteHostConfig = {
      siteBaseDomain: 'classmoji.io',
      canonicalHosts: ['pages.classmoji.io'],
      resolveCustomHost: host => (host === 'cs52.example.edu' ? 'cs52' : null),
    };
    expect(resolveSiteRequest('/cs52-26f/lexicon', 'pages.classmoji.io', config)).toEqual({
      action: 'pass',
    });
    expect(leafFor('/cs52-26f/lexicon')).toBe('routes/$classroomSlug.lexicon/route.tsx');

    for (const host of ['cs52.classmoji.io', 'cs52.example.edu']) {
      const site = resolveSiteRequest('/cs52-26f/lexicon', host, config);
      expect(site, host).toMatchObject({ action: 'rewrite', url: '/_site/cs52/cs52-26f/lexicon' });
      expect(leafFor('/_site/cs52/cs52-26f/lexicon'), host).toBe('site/not-found.tsx');
      // The APIs the page calls do not exist there either.
      for (const api of ['/api/lexicon', '/api/lexicon-know']) {
        expect(resolveSiteRequest(api, host, config), `${host} ${api}`).toMatchObject({
          action: 'rewrite',
        });
      }
    }
  });
});
