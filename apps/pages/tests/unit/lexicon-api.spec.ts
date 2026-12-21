/**
 * The class lexicon's pages API (`~/utils/lexiconApi.server.ts`):
 * `GET`/`POST /api/lexicon` and `POST /api/lexicon-know`, driven end to end
 * with fake lookups, so every role, classroom status and refusal row is exact
 * without Postgres: a student, a pending teacher, a stranger, View as, a
 * LOCKED and an UNPUBLISHED classroom, classroom X against Y.
 *
 * The service's own rules (what a term may hold, which ids resolve) are
 * tested in packages/services; here, who reaches the service, with which
 * classroom and actor, and which ACCESS_DENIED row each refusal writes.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { canMutateClassroom } from '@classmoji/auth/predicates';
import type { LexiconCard } from '@classmoji/utils';

import {
  LEXICON_ALL_LIMIT,
  LEXICON_SEARCH_LIMIT,
  canDefineTerms,
  canKnowTerms,
  handleLexiconGet,
  handleLexiconKnowPost,
  handleLexiconPost,
  knowTermsRefusal,
  type LexiconApiDeps,
  type LexiconApiPage,
  type LexiconApiServiceError,
  type LexiconApiViewer,
} from '~/utils/lexiconApi.server.ts';
import { SITE_API_PATHS } from '../../server/siteHost.ts';

const ORIGIN = 'http://pages.classmoji.test';
const X = 'class-x';
const Y = 'class-y';
const TERM_X = '0b6e7c5a-3333-4aaa-8aaa-000000000001';
const TERM_Y = '0b6e7c5a-3333-4aaa-8aaa-000000000002';
const TERM_GONE = '0b6e7c5a-3333-4aaa-8aaa-000000000009';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const TEAM: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT'];

/** user → classroom → { role, accepted }. */
const MEMBERS: Record<string, Record<string, { role: Role; accepted: boolean }>> = {
  owner: { [X]: { role: 'OWNER', accepted: true } },
  teacher: { [X]: { role: 'TEACHER', accepted: true } },
  ta: { [X]: { role: 'ASSISTANT', accepted: true } },
  student: { [X]: { role: 'STUDENT', accepted: true } },
  'pending-teacher': { [X]: { role: 'TEACHER', accepted: false } },
  'pending-student': { [X]: { role: 'STUDENT', accepted: false } },
  'teacher-y': { [Y]: { role: 'TEACHER', accepted: true } },
  // An LMS learner, a student of both classes, whose browser holds a launch
  // session confined to X (the `x-test-confined` header).
  learner: { [X]: { role: 'STUDENT', accepted: true }, [Y]: { role: 'STUDENT', accepted: true } },
};

/** The service's rule (`lexiconViewerFromSection` over the section rule), for one row. */
function viewerFor(
  userId: string,
  classroomId: string,
  confined: { classroomId: string } | null = null
): LexiconApiViewer {
  // A confined session: its STUDENT row in its own classroom, nothing elsewhere.
  const found = MEMBERS[userId]?.[classroomId];
  const row =
    confined && (confined.classroomId !== classroomId || found?.role !== 'STUDENT')
      ? undefined
      : found;
  const role = row?.role ?? null;
  const acceptedRole = row?.accepted ? row.role : null;
  return {
    role,
    acceptedRole,
    canRead: role !== null,
    canWrite: acceptedRole !== null && TEAM.includes(acceptedRole),
    canKnow: acceptedRole !== null,
    seesDrafts: role !== null && TEAM.includes(role),
  };
}

class FakeLexiconError extends Error implements LexiconApiServiceError {
  constructor(
    readonly code: LexiconApiServiceError['code'],
    message: string,
    readonly otherClassroom?: true
  ) {
    super(message);
  }
}

/** A written term's card, as the service's `cardOfView` builds it. */
const card = (id: string, term: string): LexiconCard => ({
  id,
  term,
  aliases: [],
  definition: `${term} means something`,
  example: null,
  moduleTitle: 'Week 1',
  moduleId: 'module-week-1',
  related: [],
});

interface State {
  status: string;
  draft: boolean;
  refusals: Array<{ caller: unknown; row: unknown }>;
  nonMember: unknown[];
  mutationChecks: unknown[];
  actors: string[];
  calls: Array<{ fn: string; args: Record<string, unknown> }>;
  throwOnWrite: FakeLexiconError | null;
}

function setup(over: Partial<State> = {}) {
  const state: State = {
    status: 'ACTIVE',
    draft: false,
    refusals: [],
    nonMember: [],
    mutationChecks: [],
    actors: [],
    calls: [],
    throwOnWrite: null,
    ...over,
  };
  const pages: Record<string, LexiconApiPage> = {
    'page-x': {
      id: 'page-x',
      classroom_id: X,
      is_draft: state.draft,
      classroom: { id: X, status: state.status },
    },
    'page-y': {
      id: 'page-y',
      classroom_id: Y,
      is_draft: false,
      classroom: { id: Y, status: 'ACTIVE' },
    },
  };
  const termClassroom: Record<string, string> = { [TERM_X]: X, [TERM_Y]: Y };
  // Scoped by classroom, as the service is: another classroom's id is missing,
  // marked otherClassroom.
  const assertTermHere = (termId: string, classroomId: string) => {
    const owner = termClassroom[termId];
    if (owner === classroomId) return;
    throw new FakeLexiconError('NOT_FOUND', 'Term not found', owner ? true : undefined);
  };
  const deps: LexiconApiDeps = {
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
    findPage: async pageId => pages[pageId] ?? null,
    // The Lexicon page names its classroom by slug.
    findClassroomBySlug: async slug =>
      ({ 'slug-x': pages['page-x'].classroom, 'slug-y': pages['page-y'].classroom })[slug] ?? null,
    lexiconViewer: async ({ userId, classroomId, confined }) =>
      viewerFor(userId, classroomId, confined),
    async listCards(args) {
      state.calls.push({ fn: 'listCards', args });
      const card: LexiconCard = {
        id: TERM_X,
        term: 'Closure',
        aliases: [],
        definition: 'd',
        example: null,
        moduleTitle: null,
        moduleId: null,
        related: [],
      };
      return args.classroomId === X ? [card] : [];
    },
    async createTerm(args) {
      state.calls.push({ fn: 'createTerm', args });
      if (state.throwOnWrite) throw state.throwOnWrite;
      return card('new-term', String(args.input.term));
    },
    async updateTerm(args) {
      state.calls.push({ fn: 'updateTerm', args });
      if (state.throwOnWrite) throw state.throwOnWrite;
      assertTermHere(args.termId, args.classroomId);
      return card(args.termId, 'Closure');
    },
    // As the real deps: nothing deleted, and the id-only read says whose term it was.
    async deleteTerm(args) {
      state.calls.push({ fn: 'deleteTerm', args });
      const owner = termClassroom[args.termId];
      if (owner === args.classroomId) return { deleted: true, usedOnPages: 2 };
      return { deleted: false, usedOnPages: 0, otherClassroom: Boolean(owner) };
    },
    async setKnown(args) {
      state.calls.push({ fn: 'setKnown', args });
      assertTermHere(args.termId, args.classroomId);
      return { changed: true };
    },
    auditActor: async (_request, gate, tool) => {
      state.actors.push(`${gate.userId}:${gate.membership.role}:${tool}`);
      return {
        userId: gate.userId,
        role: gate.membership.role as Role,
        tool,
        impersonatedBy: null,
      };
    },
    recordRefusal: async (_request, caller, row) => {
      state.refusals.push({ caller, row });
    },
    recordMemberOrNonMemberRefusal: async (_request, caller, row) => {
      if (caller.role) state.refusals.push({ caller, row });
      else state.nonMember.push({ caller, row });
    },
    // The real recorder writes only when the same rule refuses.
    recordMutationRefusal: async (_request, caller, tool) => {
      state.mutationChecks.push({ role: caller.role, status: caller.classroom.status, tool });
      const status = caller.classroom.status as 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
      if (!canMutateClassroom({ status, role: caller.role as Role })) {
        state.refusals.push({
          caller,
          row: { tool, reason: status === 'LOCKED' ? 'classroom_locked' : 'classroom_unpublished' },
        });
      }
    },
    pageMutationBlocked: (classroom, role) =>
      canMutateClassroom({
        status: classroom.status as 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED',
        role: role as Role,
      })
        ? null
        : Response.json(
            {
              error: classroom.status === 'LOCKED' ? 'CLASSROOM_LOCKED' : 'CLASSROOM_UNPUBLISHED',
              message: 'Read-only.',
            },
            { status: 403 }
          ),
    isLexiconError: (error): error is LexiconApiServiceError => error instanceof FakeLexiconError,
  };
  return { deps, state };
}

const post = (
  path: string,
  who: string | null,
  body: unknown,
  headers: Record<string, string> = {}
) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      ...(who ? { 'x-test-user': who } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const get = (who: string | null, query: string) =>
  new Request(`${ORIGIN}/api/lexicon?${query}`, {
    headers: who ? { 'x-test-user': who } : {},
  });

const create = (pageId = 'page-x') => ({
  pageId,
  intent: 'create',
  term: 'Closure',
  definition: 'A function with its scope.',
});

async function answer(response: Response) {
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const reasons = (state: State) =>
  state.refusals.map(r => {
    const { caller, row } = r as {
      caller: { role: string | null; classroom: { id: string } };
      row: { tool: string; reason: string };
    };
    return `${caller.classroom.id}:${caller.role}:${row.tool}:${row.reason}`;
  });

// ── The write rule the editor loader reads ───────────────────────────────────

test.describe('canDefineTerms', () => {
  const team = { teachingTeam: true, acceptedRole: 'TEACHER' };
  test('the accepted teaching team in a writable classroom, not under View as', () => {
    expect(canDefineTerms({ viewer: team, classroomStatus: 'ACTIVE', impersonated: false })).toBe(
      true
    );
    for (const viewer of [
      { teachingTeam: false, acceptedRole: 'STUDENT' },
      { teachingTeam: false, acceptedRole: null },
      { teachingTeam: true, acceptedRole: null },
    ]) {
      expect(
        canDefineTerms({ viewer, classroomStatus: 'ACTIVE', impersonated: false }),
        JSON.stringify(viewer)
      ).toBe(false);
    }
    expect(canDefineTerms({ viewer: team, classroomStatus: 'ACTIVE', impersonated: true })).toBe(
      false
    );
    expect(canDefineTerms({ viewer: team, classroomStatus: 'LOCKED', impersonated: false })).toBe(
      false
    );
    expect(canDefineTerms({ viewer: team, classroomStatus: null, impersonated: false })).toBe(
      false
    );
    expect(
      canDefineTerms({
        viewer: { teachingTeam: true, acceptedRole: 'OWNER' },
        classroomStatus: 'LOCKED',
        impersonated: false,
      })
    ).toBe(true);
  });
});

test.describe('canKnowTerms', () => {
  const student = { canKnow: true, acceptedRole: 'STUDENT', role: 'STUDENT' } as const;
  test('an accepted member, in a classroom open to their role, not under View as', () => {
    expect(canKnowTerms({ viewer: student, classroomStatus: 'ACTIVE', impersonated: false })).toBe(
      true
    );
    // Reader state: allowed while LOCKED.
    expect(canKnowTerms({ viewer: student, classroomStatus: 'LOCKED', impersonated: false })).toBe(
      true
    );
  });

  test('a pending invite and a non-member: refused on their role', () => {
    for (const viewer of [
      { canKnow: false, acceptedRole: null, role: 'STUDENT' },
      { canKnow: false, acceptedRole: null, role: 'TEACHER' },
      { canKnow: false, acceptedRole: null, role: null },
      // Whatever `canKnow` says, no accepted role is no tick.
      { canKnow: true, acceptedRole: null, role: 'STUDENT' },
    ] as const) {
      const args = { viewer, classroomStatus: 'ACTIVE' as const, impersonated: false };
      expect(canKnowTerms(args), JSON.stringify(viewer)).toBe(false);
      expect(knowTermsRefusal(args), JSON.stringify(viewer)).toBe('role');
    }
  });

  test('UNPUBLISHED refuses a student; View as refuses everyone; the role is read first', () => {
    expect(
      knowTermsRefusal({ viewer: student, classroomStatus: 'UNPUBLISHED', impersonated: false })
    ).toBe('classroom_unpublished');
    expect(
      knowTermsRefusal({ viewer: student, classroomStatus: 'ACTIVE', impersonated: true })
    ).toBe('impersonating');
    expect(
      knowTermsRefusal({
        viewer: { canKnow: false, acceptedRole: null, role: 'STUDENT' },
        classroomStatus: 'UNPUBLISHED',
        impersonated: true,
      })
    ).toBe('role');
    expect(
      knowTermsRefusal({ viewer: student, classroomStatus: 'UNPUBLISHED', impersonated: true })
    ).toBe('classroom_unpublished');
  });
});

// ── GET /api/lexicon ─────────────────────────────────────────────────────────

test.describe('GET /api/lexicon', () => {
  test('the accepted teaching team: the page’s classroom’s cards, capped at 50, not audited', async () => {
    for (const who of ['owner', 'teacher', 'ta']) {
      const { deps, state } = setup();
      const res = await answer(await handleLexiconGet(get(who, 'pageId=page-x&q=clo'), deps));
      expect(res.status, who).toBe(200);
      expect(
        (res.body.terms as LexiconCard[]).map(t => t.id),
        who
      ).toEqual([TERM_X]);
      expect(state.calls[0].args, who).toMatchObject({
        classroomId: X,
        q: 'clo',
        limit: LEXICON_SEARCH_LIMIT,
      });
      expect(state.refusals, who).toEqual([]);
      expect(state.actors, who).toEqual([]);
    }
  });

  test('a student and a pending teacher are refused and recorded; a stranger gets the non-member row', async () => {
    const { deps, state } = setup();
    expect((await handleLexiconGet(get('student', 'pageId=page-x'), deps)).status).toBe(403);
    expect((await handleLexiconGet(get('pending-teacher', 'pageId=page-x'), deps)).status).toBe(
      403
    );
    expect(reasons(state)).toEqual([
      `${X}:STUDENT:pages.lexicon:role`,
      `${X}:TEACHER:pages.lexicon:role`,
    ]);
    // A teacher of Y naming X's page: a stranger to X.
    expect((await handleLexiconGet(get('teacher-y', 'pageId=page-x'), deps)).status).toBe(403);
    expect(state.nonMember).toHaveLength(1);
    expect(state.calls).toEqual([]);
  });

  test('a request another site set off: 403 before anything is read or recorded', async () => {
    const { deps, state } = setup();
    for (const [who, site] of [
      ['teacher', 'cross-site'],
      ['student', 'same-site'],
      ['student', 'none'],
    ] as const) {
      const request = new Request(`${ORIGIN}/api/lexicon?pageId=page-x`, {
        headers: { 'x-test-user': who, 'sec-fetch-site': site },
      });
      expect((await handleLexiconGet(request, deps)).status, `${who} ${site}`).toBe(403);
    }
    expect(state.calls).toEqual([]);
    expect(state.refusals).toEqual([]);
    expect(state.nonMember).toEqual([]);
    // Same-origin is the editor's own fetch.
    const own = new Request(`${ORIGIN}/api/lexicon?pageId=page-x`, {
      headers: { 'x-test-user': 'teacher', 'sec-fetch-site': 'same-origin' },
    });
    expect((await handleLexiconGet(own, deps)).status).toBe(200);
  });

  test('signed out → 401; an unknown page → 404; a draft for a student → 404 with no row', async () => {
    const { deps, state } = setup({ draft: true });
    expect((await handleLexiconGet(get(null, 'pageId=page-x'), deps)).status).toBe(401);
    expect((await handleLexiconGet(get('owner', 'pageId=nope'), deps)).status).toBe(404);
    expect((await handleLexiconGet(get('student', 'pageId=page-x'), deps)).status).toBe(404);
    expect(state.refusals).toEqual([]);
    // Staff see drafts.
    expect((await handleLexiconGet(get('teacher', 'pageId=page-x'), deps)).status).toBe(200);
  });

  test('all=1: the whole lexicon (at most the classroom cap), for the same teaching team', async () => {
    const { deps, state } = setup();
    expect(LEXICON_ALL_LIMIT).toBe(500);
    const whole = await answer(await handleLexiconGet(get('teacher', 'pageId=page-x&all=1'), deps));
    expect(whole.status).toBe(200);
    // The whole list says so, so the editor may replace its terms with it.
    expect(whole.body.complete).toBe(true);
    expect(state.calls[0].args).toMatchObject({
      classroomId: X,
      q: null,
      limit: LEXICON_ALL_LIMIT,
    });
    // Any other value is the search page, which claims nothing.
    const search = await answer(
      await handleLexiconGet(get('teacher', 'pageId=page-x&all=true'), deps)
    );
    expect(state.calls[1].args).toMatchObject({ limit: LEXICON_SEARCH_LIMIT });
    expect(search.body).not.toHaveProperty('complete');
    // A search, even with all=1, is not the whole lexicon.
    const filtered = await answer(
      await handleLexiconGet(get('teacher', 'pageId=page-x&all=1&q=eff'), deps)
    );
    expect(filtered.status).toBe(200);
    expect(state.calls[2].args).toMatchObject({ q: 'eff', limit: LEXICON_ALL_LIMIT });
    expect(filtered.body).not.toHaveProperty('complete');
    // A blank search is none.
    const blank = await answer(
      await handleLexiconGet(get('teacher', 'pageId=page-x&all=1&q=%20'), deps)
    );
    expect(blank.body.complete).toBe(true);
    // Still the teaching team only.
    expect((await handleLexiconGet(get('student', 'pageId=page-x&all=1'), deps)).status).toBe(403);
    expect(reasons(state)).toEqual([`${X}:STUDENT:pages.lexicon:role`]);
  });

  test('the classroom by slug (the Lexicon page): the same rule; both locators, or neither, is a 400', async () => {
    const { deps, state } = setup();
    expect((await handleLexiconGet(get('ta', 'classroom=slug-x'), deps)).status).toBe(200);
    expect(state.calls[0].args).toMatchObject({ classroomId: X });
    expect((await handleLexiconGet(get('student', 'classroom=slug-x'), deps)).status).toBe(403);
    expect((await handleLexiconGet(get('teacher-y', 'classroom=slug-x'), deps)).status).toBe(403);
    expect(state.nonMember).toHaveLength(1);
    expect((await handleLexiconGet(get('teacher', 'classroom=nope'), deps)).status).toBe(404);
    expect(
      (await handleLexiconGet(get('teacher', 'classroom=slug-x&pageId=page-x'), deps)).status
    ).toBe(400);
    expect((await handleLexiconGet(get('teacher', ''), deps)).status).toBe(400);
    expect(state.calls).toHaveLength(1);
  });
});

// ── POST /api/lexicon ────────────────────────────────────────────────────────

test.describe('POST /api/lexicon', () => {
  test('create: the page’s classroom, the service’s actor, the card back', async () => {
    const { deps, state } = setup();
    const res = await answer(
      await handleLexiconPost(post('/api/lexicon', 'teacher', create()), deps)
    );
    expect(res.status).toBe(200);
    expect(res.body.term).toMatchObject({ id: 'new-term', term: 'Closure', moduleTitle: 'Week 1' });
    expect(res.body.term).not.toHaveProperty('known');
    expect(state.calls).toEqual([
      {
        fn: 'createTerm',
        args: expect.objectContaining({
          classroomId: X,
          input: { term: 'Closure', definition: 'A function with its scope.' },
        }),
      },
    ]);
    expect(state.actors).toEqual(['teacher:TEACHER:pages:lexicon.create']);
  });

  // MUTATION: drop POST /api/lexicon's teaching-team check (`canWrite`) →
  // the learner's term is written; this fails.
  test('an LMS learner’s launch session writes no term: create, update and delete refused, each recorded', async () => {
    const { deps, state } = setup();
    const confinedTo = { 'x-test-confined': X };
    for (const body of [
      create(),
      { classroom: 'slug-x', intent: 'create', term: 'Closure', definition: 'd' },
      { pageId: 'page-x', intent: 'update', term_id: TERM_X, definition: 'New' },
      { classroom: 'slug-x', intent: 'delete', term_id: TERM_X },
    ]) {
      const res = await answer(
        await handleLexiconPost(post('/api/lexicon', 'learner', body, confinedTo), deps)
      );
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    expect(reasons(state)).toEqual(Array(4).fill(`${X}:STUDENT:pages.lexicon:role`));
    // Its term list (the editor's picker) is the teaching team's too.
    expect(
      (
        await handleLexiconGet(
          new Request(`${ORIGIN}/api/lexicon?classroom=slug-x`, {
            headers: { 'x-test-user': 'learner', ...confinedTo },
          }),
          deps
        )
      ).status
    ).toBe(403);
    expect(state.calls).toEqual([]);
  });

  test('update: only the fields sent; the actor names the update', async () => {
    const { deps, state } = setup();
    const res = await answer(
      await handleLexiconPost(
        post('/api/lexicon', 'ta', {
          pageId: 'page-x',
          intent: 'update',
          term_id: TERM_X,
          definition: 'New',
          classroom_id: Y,
        }),
        deps
      )
    );
    expect(res.status).toBe(200);
    // A classroom id in the body is never read.
    expect(state.calls[0].args).toMatchObject({
      classroomId: X,
      termId: TERM_X,
      input: { definition: 'New' },
    });
    expect(state.actors).toEqual(['ta:ASSISTANT:pages:lexicon.update']);
  });

  test('classroom X vs Y: a term of Y answers exactly as a missing one, recorded as other_classroom', async () => {
    const { deps, state } = setup();
    const foreign = await answer(
      await handleLexiconPost(
        post('/api/lexicon', 'teacher', {
          pageId: 'page-x',
          intent: 'update',
          term_id: TERM_Y,
          term: 'x',
        }),
        deps
      )
    );
    const missing = await answer(
      await handleLexiconPost(
        post('/api/lexicon', 'teacher', {
          pageId: 'page-x',
          intent: 'update',
          term_id: TERM_GONE,
          term: 'x',
        }),
        deps
      )
    );
    expect(foreign).toEqual(missing);
    expect(foreign).toEqual({ status: 404, body: { error: 'Term not found', code: 'NOT_FOUND' } });
    expect(reasons(state)).toEqual([`${X}:TEACHER:pages.lexicon:other_classroom`]);
  });

  test('refused roles: student, pending teacher, pending student — recorded, the service never called', async () => {
    const { deps, state } = setup();
    for (const who of ['student', 'pending-teacher', 'pending-student']) {
      const res = await answer(await handleLexiconPost(post('/api/lexicon', who, create()), deps));
      expect(res.status, who).toBe(403);
      expect(res.body.code, who).toBe('FORBIDDEN');
    }
    expect(reasons(state)).toEqual([
      `${X}:STUDENT:pages.lexicon:role`,
      `${X}:TEACHER:pages.lexicon:role`,
      `${X}:STUDENT:pages.lexicon:role`,
    ]);
    expect(state.calls).toEqual([]);
    expect(state.actors).toEqual([]);
  });

  test('View as: refused (IMPERSONATED), recorded, nothing written', async () => {
    const { deps, state } = setup();
    const res = await answer(
      await handleLexiconPost(post('/api/lexicon', 'imp-owner', create()), deps)
    );
    expect(res).toEqual({
      status: 403,
      body: { error: 'Not available while viewing as another user', code: 'IMPERSONATED' },
    });
    expect(reasons(state)).toEqual([`${X}:OWNER:pages.lexicon:impersonating`]);
    expect(state.calls).toEqual([]);
  });

  test('a LOCKED classroom: a teacher is refused (CLASSROOM_LOCKED, recorded); the owner writes', async () => {
    const { deps, state } = setup({ status: 'LOCKED' });
    const res = await answer(
      await handleLexiconPost(post('/api/lexicon', 'teacher', create()), deps)
    );
    expect(res).toEqual({ status: 403, body: { error: 'Read-only.', code: 'CLASSROOM_LOCKED' } });
    expect(reasons(state)).toEqual([`${X}:TEACHER:pages.lexicon:classroom_locked`]);
    expect(state.calls).toEqual([]);
    expect((await handleLexiconPost(post('/api/lexicon', 'owner', create()), deps)).status).toBe(
      200
    );
  });

  test('an UNPUBLISHED classroom refuses a teacher as CLASSROOM_UNPUBLISHED', async () => {
    const { deps, state } = setup({ status: 'UNPUBLISHED' });
    const res = await answer(await handleLexiconPost(post('/api/lexicon', 'ta', create()), deps));
    expect(res.body.code).toBe('CLASSROOM_UNPUBLISHED');
    expect(reasons(state)).toEqual([`${X}:ASSISTANT:pages.lexicon:classroom_unpublished`]);
  });

  const remove = (termId: string, locator: Record<string, string> = { classroom: 'slug-x' }) => ({
    ...locator,
    intent: 'delete',
    term_id: termId,
  });

  test('delete: the classroom’s term, the service’s actor, how many pages used it', async () => {
    for (const [who, role] of [
      ['owner', 'OWNER'],
      ['teacher', 'TEACHER'],
      ['ta', 'ASSISTANT'],
    ] as const) {
      const { deps, state } = setup();
      const res = await answer(
        await handleLexiconPost(post('/api/lexicon', who, remove(TERM_X)), deps)
      );
      expect(res, who).toEqual({
        status: 200,
        body: { deleted: true, term_id: TERM_X, used_on_pages: 2 },
      });
      expect(state.calls, who).toEqual([
        { fn: 'deleteTerm', args: expect.objectContaining({ classroomId: X, termId: TERM_X }) },
      ]);
      expect(state.actors, who).toEqual([`${who}:${role}:pages:lexicon.delete`]);
      expect(state.refusals, who).toEqual([]);
    }
    // By a page of the classroom too (the editor's way).
    const { deps } = setup();
    expect(
      (
        await handleLexiconPost(
          post('/api/lexicon', 'teacher', remove(TERM_X, { pageId: 'page-x' })),
          deps
        )
      ).status
    ).toBe(200);
  });

  test('delete, classroom X vs Y: Y’s term answers exactly as a missing one, recorded as other_classroom', async () => {
    const { deps, state } = setup();
    const foreign = await answer(
      await handleLexiconPost(post('/api/lexicon', 'teacher', remove(TERM_Y)), deps)
    );
    const missing = await answer(
      await handleLexiconPost(post('/api/lexicon', 'teacher', remove(TERM_GONE)), deps)
    );
    expect(foreign).toEqual(missing);
    expect(foreign).toEqual({ status: 404, body: { error: 'Term not found', code: 'NOT_FOUND' } });
    expect(reasons(state)).toEqual([`${X}:TEACHER:pages.lexicon:other_classroom`]);
    // Y's teacher, naming Y, cannot delete X's term either.
    const fromY = await answer(
      await handleLexiconPost(
        post('/api/lexicon', 'teacher-y', remove(TERM_X, { classroom: 'slug-y' })),
        deps
      )
    );
    expect(fromY.status).toBe(404);
    expect(reasons(state)).toEqual([
      `${X}:TEACHER:pages.lexicon:other_classroom`,
      `${Y}:TEACHER:pages.lexicon:other_classroom`,
    ]);
    // And naming X, Y's teacher is a stranger there: nothing reaches the service.
    const calls = state.calls.length;
    expect(
      (await handleLexiconPost(post('/api/lexicon', 'teacher-y', remove(TERM_X)), deps)).status
    ).toBe(403);
    expect(state.nonMember).toHaveLength(1);
    expect(state.calls).toHaveLength(calls);
  });

  test('delete, refused: student, pending teacher, pending student, View as, a LOCKED classroom', async () => {
    const { deps, state } = setup();
    for (const who of ['student', 'pending-teacher', 'pending-student', 'imp-owner']) {
      const res = await answer(
        await handleLexiconPost(post('/api/lexicon', who, remove(TERM_X)), deps)
      );
      expect(res.status, who).toBe(403);
      expect(res.body.code, who).toBe(who === 'imp-owner' ? 'IMPERSONATED' : 'FORBIDDEN');
    }
    expect(reasons(state)).toEqual([
      `${X}:STUDENT:pages.lexicon:role`,
      `${X}:TEACHER:pages.lexicon:role`,
      `${X}:STUDENT:pages.lexicon:role`,
      `${X}:OWNER:pages.lexicon:impersonating`,
    ]);
    expect(state.calls).toEqual([]);

    const locked = setup({ status: 'LOCKED' });
    const res = await answer(
      await handleLexiconPost(post('/api/lexicon', 'teacher', remove(TERM_X)), locked.deps)
    );
    expect(res.body.code).toBe('CLASSROOM_LOCKED');
    expect(reasons(locked.state)).toEqual([`${X}:TEACHER:pages.lexicon:classroom_locked`]);
    expect(locked.state.calls).toEqual([]);
    expect(
      (await handleLexiconPost(post('/api/lexicon', 'owner', remove(TERM_X)), locked.deps)).status
    ).toBe(200);
  });

  test('delete needs a term id; a locator is one of pageId or classroom', async () => {
    const { deps, state } = setup();
    for (const body of [
      { classroom: 'slug-x', intent: 'delete' },
      { classroom: 'slug-x', intent: 'delete', term_id: '' },
      { classroom: 'slug-x', pageId: 'page-x', intent: 'delete', term_id: TERM_X },
      { intent: 'delete', term_id: TERM_X },
      { classroom: 42, intent: 'delete', term_id: TERM_X },
    ]) {
      expect(
        (await handleLexiconPost(post('/api/lexicon', 'teacher', body), deps)).status,
        JSON.stringify(body)
      ).toBe(400);
    }
    expect(
      (
        await handleLexiconPost(
          post('/api/lexicon', 'teacher', remove(TERM_X, { classroom: 'nope' })),
          deps
        )
      ).status
    ).toBe(404);
    expect(state.calls).toEqual([]);
    expect(state.refusals).toEqual([]);
  });

  test('the service’s refusals: their sentence and code; a foreign module or "See also" id recorded', async () => {
    const cases: Array<[FakeLexiconError, number, string, string[]]> = [
      [
        new FakeLexiconError('DUPLICATE_TERM', 'This class already has that term'),
        409,
        'DUPLICATE_TERM',
        [],
      ],
      [new FakeLexiconError('LIMIT', 'A class lexicon holds at most 500 terms'), 409, 'LIMIT', []],
      [new FakeLexiconError('INVALID', 'The term is empty'), 400, 'INVALID', []],
      [
        new FakeLexiconError('INVALID', 'Module not found', true),
        400,
        'INVALID',
        [`${X}:OWNER:pages.lexicon:other_classroom`],
      ],
    ];
    for (const [error, status, code, rows] of cases) {
      const { deps, state } = setup({ throwOnWrite: error });
      const res = await answer(
        await handleLexiconPost(post('/api/lexicon', 'owner', create()), deps)
      );
      expect(res, code).toEqual({ status, body: { error: error.message, code } });
      expect(reasons(state), code).toEqual(rows);
    }
  });

  test('transport: cross-site, not JSON, too large, bad intent, signed out', async () => {
    const { deps, state } = setup();
    const run = async (request: Request) => (await handleLexiconPost(request, deps)).status;
    expect(
      await run(post('/api/lexicon', 'owner', create(), { origin: 'https://evil.test' }))
    ).toBe(403);
    expect(
      await run(post('/api/lexicon', 'owner', create(), { 'content-type': 'text/plain' }))
    ).toBe(415);
    expect(
      await run(post('/api/lexicon', 'owner', { ...create(), definition: 'x'.repeat(20_000) }))
    ).toBe(413);
    expect(await run(post('/api/lexicon', 'owner', { ...create(), intent: 'delete' }))).toBe(400);
    expect(await run(post('/api/lexicon', 'owner', 'not json'))).toBe(400);
    expect(await run(post('/api/lexicon', null, create()))).toBe(401);
    expect(await run(new Request(`${ORIGIN}/api/lexicon`, { method: 'PUT', body: '{}' }))).toBe(
      405
    );
    expect(state.calls).toEqual([]);
    expect(state.refusals).toEqual([]);
  });
});

// ── POST /api/lexicon-know ───────────────────────────────────────────────────

test.describe('POST /api/lexicon-know', () => {
  const know = (term_id = TERM_X, known = true, pageId = 'page-x') => ({ pageId, term_id, known });

  test('every accepted member ticks their own: the page’s classroom, their own id, the service’s actor', async () => {
    for (const who of ['student', 'ta', 'owner']) {
      const { deps, state } = setup();
      const res = await answer(
        await handleLexiconKnowPost(post('/api/lexicon-know', who, know()), deps)
      );
      expect(res, who).toEqual({ status: 200, body: { known: true, changed: true } });
      expect(state.calls[0].args, who).toMatchObject({
        classroomId: X,
        termId: TERM_X,
        userId: who,
        known: true,
      });
      expect(state.actors[0], who).toMatch(/:pages:lexicon\.know$/);
    }
  });

  test('an LMS learner’s launch session ticks in its own class; another class’s page refuses it', async () => {
    const { deps, state } = setup();
    const confinedTo = { 'x-test-confined': X };
    const res = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'learner', know(), confinedTo), deps)
    );
    expect(res).toEqual({ status: 200, body: { known: true, changed: true } });
    expect(state.calls[0].args).toMatchObject({ classroomId: X, userId: 'learner', known: true });
    // Y's term on Y's page: the learner is a student of Y, but the launch
    // session holds X only, so Y reads it as no member.
    const elsewhere = await handleLexiconKnowPost(
      post('/api/lexicon-know', 'learner', know(TERM_Y, true, 'page-y'), confinedTo),
      deps
    );
    expect(elsewhere.status).toBe(403);
    expect(state.nonMember).toEqual([
      {
        caller: { userId: 'learner', classroom: { id: Y }, role: null },
        row: expect.objectContaining({ tool: 'pages.lexicon.know' }),
      },
    ]);
    expect(state.calls).toHaveLength(1);
  });

  // The Lexicon page names its classroom by slug, not by a page.
  // MUTATION: read the confined session as a full one in lexiconViewer
  // (pass no confinement) → Y's tick is written; this fails.
  test('an LMS learner’s launch session ticks on its own class’s Lexicon page; Y’s Lexicon refuses it', async () => {
    const { deps, state } = setup();
    const confinedTo = { 'x-test-confined': X };
    const own = { classroom: 'slug-x', term_id: TERM_X, known: true };
    const res = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'learner', own, confinedTo), deps)
    );
    expect(res).toEqual({ status: 200, body: { known: true, changed: true } });
    expect(state.calls[0].args).toMatchObject({ classroomId: X, userId: 'learner', known: true });
    expect(state.actors).toEqual(['learner:STUDENT:pages:lexicon.know']);
    const elsewhere = { classroom: 'slug-y', term_id: TERM_Y, known: true };
    expect(
      (
        await handleLexiconKnowPost(
          post('/api/lexicon-know', 'learner', elsewhere, confinedTo),
          deps
        )
      ).status
    ).toBe(403);
    expect(state.nonMember).toEqual([
      {
        caller: { userId: 'learner', classroom: { id: Y }, role: null },
        row: expect.objectContaining({ tool: 'pages.lexicon.know' }),
      },
    ]);
    expect(state.calls).toHaveLength(1);
  });

  test('allowed while LOCKED (reader state, not an edit); refused while UNPUBLISHED for a student', async () => {
    const locked = setup({ status: 'LOCKED' });
    expect(
      (await handleLexiconKnowPost(post('/api/lexicon-know', 'student', know()), locked.deps))
        .status
    ).toBe(200);
    expect(locked.state.refusals).toEqual([]);
    const closed = setup({ status: 'UNPUBLISHED' });
    const res = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'student', know()), closed.deps)
    );
    expect(res.body.code).toBe('CLASSROOM_UNPUBLISHED');
    expect(reasons(closed.state)).toEqual([
      `${X}:STUDENT:pages.lexicon.know:classroom_unpublished`,
    ]);
  });

  test('a pending invite is refused on its role; a stranger gets the non-member row', async () => {
    const { deps, state } = setup();
    for (const who of ['pending-student', 'pending-teacher']) {
      const res = await answer(
        await handleLexiconKnowPost(post('/api/lexicon-know', who, know()), deps)
      );
      expect(res.status, who).toBe(403);
    }
    expect(reasons(state)).toEqual([
      `${X}:STUDENT:pages.lexicon.know:role`,
      `${X}:TEACHER:pages.lexicon.know:role`,
    ]);
    expect(
      (await handleLexiconKnowPost(post('/api/lexicon-know', 'teacher-y', know()), deps)).status
    ).toBe(403);
    expect(state.nonMember).toHaveLength(1);
    expect(state.calls).toEqual([]);
  });

  test('View as: refused and recorded, no tick written', async () => {
    const { deps, state } = setup();
    const res = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'imp-student', know()), deps)
    );
    expect(res.body.code).toBe('IMPERSONATED');
    expect(reasons(state)).toEqual([`${X}:STUDENT:pages.lexicon.know:impersonating`]);
    expect(state.calls).toEqual([]);
  });

  test('classroom X vs Y: Y’s term answers as missing and is recorded; Y’s page needs Y membership', async () => {
    const { deps, state } = setup();
    const foreign = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'student', know(TERM_Y)), deps)
    );
    const missing = await answer(
      await handleLexiconKnowPost(post('/api/lexicon-know', 'student', know(TERM_GONE)), deps)
    );
    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
    expect(reasons(state)).toEqual([`${X}:STUDENT:pages.lexicon.know:other_classroom`]);
    // X's student naming Y's page: a stranger to Y.
    expect(
      (
        await handleLexiconKnowPost(
          post('/api/lexicon-know', 'student', know(TERM_Y, true, 'page-y')),
          deps
        )
      ).status
    ).toBe(403);
    expect(state.nonMember).toHaveLength(1);
  });

  test('by classroom slug (the Lexicon page): the same rule as by page', async () => {
    const { deps, state } = setup({ status: 'LOCKED' });
    const body = { classroom: 'slug-x', term_id: TERM_X, known: true };
    expect(
      (await handleLexiconKnowPost(post('/api/lexicon-know', 'student', body), deps)).status
    ).toBe(200);
    expect(state.calls[0]).toEqual({
      fn: 'setKnown',
      args: expect.objectContaining({ classroomId: X, termId: TERM_X, userId: 'student' }),
    });
    for (const who of ['pending-student', 'imp-student']) {
      expect(
        (await handleLexiconKnowPost(post('/api/lexicon-know', who, body), deps)).status,
        who
      ).toBe(403);
    }
    expect(reasons(state)).toEqual([
      `${X}:STUDENT:pages.lexicon.know:role`,
      `${X}:STUDENT:pages.lexicon.know:impersonating`,
    ]);
    const foreign = { classroom: 'slug-x', term_id: TERM_Y, known: true };
    expect(
      (await handleLexiconKnowPost(post('/api/lexicon-know', 'student', foreign), deps)).status
    ).toBe(404);
    expect(reasons(state)).toContain(`${X}:STUDENT:pages.lexicon.know:other_classroom`);
  });

  test('bad input is a 400 before any lookup', async () => {
    const { deps, state } = setup();
    for (const body of [
      { pageId: 'page-x', term_id: TERM_X, known: 'yes' },
      { pageId: 'page-x', known: true },
      { pageId: 'page-x', term_id: '', known: true },
    ]) {
      expect(
        (await handleLexiconKnowPost(post('/api/lexicon-know', 'student', body), deps)).status
      ).toBe(400);
    }
    expect(state.calls).toEqual([]);
  });
});

// ── Failures ─────────────────────────────────────────────────────────────────

test.describe('an unexpected failure', () => {
  test('is a 500 with a code, on every handler', async () => {
    const { deps } = setup();
    deps.getSession = async () => {
      throw new Error('session store down');
    };
    const expected = { status: 500, body: { error: 'Something went wrong', code: 'INTERNAL' } };
    expect(await answer(await handleLexiconGet(get('teacher', 'pageId=page-x'), deps))).toEqual(
      expected
    );
    expect(
      await answer(await handleLexiconPost(post('/api/lexicon', 'teacher', create()), deps))
    ).toEqual(expected);
    expect(
      await answer(
        await handleLexiconKnowPost(
          post('/api/lexicon-know', 'student', { pageId: 'page-x', term_id: TERM_X, known: true }),
          deps
        )
      )
    ).toEqual(expected);
  });
});

// ── Wiring ───────────────────────────────────────────────────────────────────

test.describe('the routes', () => {
  const source = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

  test('pages host only: no class-site subdomain routes the lexicon API', () => {
    expect(SITE_API_PATHS.has('/api/lexicon')).toBe(false);
    expect(SITE_API_PATHS.has('/api/lexicon-know')).toBe(false);
  });

  test('the real deps bind every write to the lexicon service', () => {
    const deps = source('../../app/utils/lexiconApiDeps.server.ts');
    for (const call of [
      'ClassmojiService.lexicon.createTerm(',
      'ClassmojiService.lexicon.updateTerm(',
      'ClassmojiService.lexicon.setKnown(',
      'ClassmojiService.lexicon.deleteTerm(',
      'ClassmojiService.lexicon.lexiconViewer(',
      'ClassmojiService.classroom.findBySlug(',
      // The answer's card is the service's own (`cardOfView`), never rebuilt here.
      'ClassmojiService.lexicon.cardOfView(',
      'auditActor(',
    ]) {
      expect(deps).toContain(call);
    }
    expect(source('../../app/routes/api.lexicon/route.ts')).toContain(
      'handleLexiconPost(request, lexiconApiDeps())'
    );
    expect(source('../../app/routes/api.lexicon-know/route.ts')).toContain(
      'handleLexiconKnowPost(request, lexiconApiDeps())'
    );
  });
});
