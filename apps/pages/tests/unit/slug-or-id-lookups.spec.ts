import { test, expect } from '@playwright/test';

import { importTreeWithStubs, routerArgs, stubModule } from '../helpers/dataRequest.helpers.ts';

/**
 * A slug or an id from the address is checked (`isSlugOrId`) before a route
 * looks it up: what can be neither is answered exactly as an unknown one is,
 * and never reaches the database.
 *
 * The REAL loaders run with only the database, the session and the staff gate
 * faked. The class-site routes are in `site-page-path.spec.ts`, the root in
 * `confined-session.spec.ts`.
 */

const CLASS = 'cs52-26f';
const PAGE = '0b6f3c2a-5d1e-4f7a-9c2b-8e4d1a7f3b90';

const reads: string[] = [];
const session = { signedIn: true };
Object.assign(globalThis, { __lookupReads: reads, __lookupSession: session });

const STUBS: Record<string, string> = {
  '.css': stubModule('export default {};'),
  '/app/reader-island/assets.server.ts': stubModule('export const readerIslandAssets = {};'),
  '/app/components/ui/gitlab.svg': stubModule("export default '';"),
  '/app/utils/db.server.ts': stubModule(`
export const GIT_IDENTITY = {};
export const getAuthSession = async () => null;
const read = (what, value) => {
  globalThis.__lookupReads.push(what + ' ' + value);
  // As Postgres does.
  if (value.includes('\\0')) throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
};
const classroom = slug => {
  read('classroom', slug);
  return slug === '${CLASS}' ? { id: 'class-1', slug, name: 'CS 52', settings: null } : null;
};
export const prisma = {
  classroom: {
    findFirst: async ({ where }) => classroom(where.slug),
    findUnique: async ({ where }) => classroom(where.slug),
  },
  page: { findUnique: async ({ where }) => { read('page', where.id); return null; } },
};
export const ClassmojiService = {
  classroom: { findBySlug: async slug => classroom(slug) },
  page: {
    findById: async id => { read('page', id); return null; },
    findByClassroomId: async () => [],
  },
  form: { findBySlug: async (_classroomId, slug) => { read('form', slug); return null; } },
};
`),
  '@classmoji/auth/server': stubModule(`
export const getAuthSession = async () =>
  globalThis.__lookupSession.signedIn ? { userId: 'u-1', session: { session: {} } } : null;
// The guard's order: the session, then the classroom.
export const requireClassroomStaff = async (_request, slug) => {
  if (!globalThis.__lookupSession.signedIn) throw new Response('Unauthorized', { status: 401 });
  globalThis.__lookupReads.push('classroom ' + slug);
  if (slug !== '${CLASS}') {
    throw new Response('Classroom not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain' },
    });
  }
  return { userId: 'u-1', classroom: { id: 'class-1', slug }, membership: { role: 'OWNER' } };
};
export const assertProTier = async () => {};
export const formMutationBlocked = () => false;
export const assertClassroomMutationAllowed = async () => {};
`),
};

type Lookup = (segment: string) => Promise<unknown>;
/** Each lookup: which part of the address `segment` stands in for. */
let lookups: Record<string, Lookup>;

test.beforeAll(async () => {
  const load = <T>(path: string) =>
    importTreeWithStubs<T>(new URL(`../../app/${path}`, import.meta.url), STUBS, 'slug-or-id');
  type Route = { loader: (args: unknown) => Promise<unknown> };

  const pagesApi = await load<Route>('routes/api.pages.$classroomSlug/route.ts');
  const pageView = await load<Route>('routes/$classroomSlug.$pageId/route.server.ts');
  const { loadPublicForm } = await load<typeof import('~/forms/fill/publicForm.server.ts')>(
    'forms/fill/publicForm.server.ts'
  );
  const { assertFormAdmin } = await load<typeof import('~/utils/formAuth.server.ts')>(
    'utils/formAuth.server.ts'
  );
  const { requireFormForResponses } = await load<
    typeof import('~/forms/admin/responsesData.server.ts')
  >('forms/admin/responsesData.server.ts');
  const verify = await load<Route>('forms/fill/verify.tsx');
  const builder = await load<Route>('forms/admin/builder.tsx');
  const classroomIndex = await load<Route>('routes/$classroomSlug/route.tsx');
  const { requireTeamsForm } = await load<typeof import('~/forms/admin/teams/teamsData.server.ts')>(
    'forms/admin/teams/teamsData.server.ts'
  );
  const { pageViewLoader } = await load<typeof import('~/utils/pageView.server.ts')>(
    'utils/pageView.server.ts'
  );
  const { loadLexiconPage } = await load<
    typeof import('~/routes/$classroomSlug.lexicon/lexiconPage.server.ts')
  >('routes/$classroomSlug.lexicon/lexiconPage.server.ts');

  // The address is only parsed for its query here: params carry the segment.
  const args = routerArgs('http://localhost/x');
  lookups = {
    'the pages list, by class': classroomSlug =>
      pagesApi.loader({ ...args, params: { classroomSlug } }),
    'a page, by id': pageId =>
      pageView.loader({ ...args, params: { classroomSlug: CLASS, pageId } }),
    'the Lexicon page, by class': classroomSlug =>
      loadLexiconPage({ ...args, classroomSlug }, {
        findClassroom: async (slug: string) => {
          reads.push(`classroom ${slug}`);
          return null;
        },
      } as unknown as Parameters<typeof loadLexiconPage>[1]),
    'a public form, by class': classroomSlug =>
      loadPublicForm({ ...args, classroomSlug, formSlug: 'signup' }),
    'a public form, by form': formSlug =>
      loadPublicForm({ ...args, classroomSlug: CLASS, formSlug }),
    'a form link, by class': classroomSlug =>
      verify.loader({ ...args, params: { classroomSlug, formSlug: 'signup' } }),
    'the page index, by class': classroomSlug =>
      classroomIndex.loader({ ...args, params: { classroomSlug } }),
    'the rendered page, by id': pageId =>
      pageViewLoader({
        request: new Request('http://localhost/x?at=main&pin=x'),
        params: { pageId },
      }),
    'the forms admin, by class': classroomSlug => assertFormAdmin(classroomSlug, args),
    'the form builder, by form': formSlug =>
      builder.loader({ ...args, params: { classroomSlug: CLASS, formSlug } }),
    'team sets, by form': formSlug =>
      requireTeamsForm({ ...args, params: { classroomSlug: CLASS, formSlug } }, 'view'),
    'form responses, by form': formSlug =>
      requireFormForResponses(CLASS, formSlug, args, 'view_responses'),
  };
});

/** A lookup's answer, thrown or returned, and what it read. */
async function answer(lookup: Lookup, segment: string) {
  reads.length = 0;
  let response: unknown;
  try {
    response = await lookup(segment);
  } catch (thrown) {
    response = thrown;
  }
  expect(response, JSON.stringify(segment)).toBeInstanceOf(Response);
  const r = response as Response;
  return {
    answer: { status: r.status, body: await r.text(), headers: [...r.headers.entries()] },
    // The class of a form lookup is a valid one, read as always.
    read: reads.some(entry => entry.endsWith(` ${segment}`)),
  };
}

test.beforeEach(() => {
  session.signedIn = true;
});

const NEITHER = [
  '\0',
  'signup\0',
  '\0signup',
  'signup\n',
  'sign\tup',
  'signup\x7f',
  'signup\u0085',
  'Signup',
  'sign_up',
  'sign up',
  'sign/up',
  'inscripción',
  '申し込み',
  '%E0%A4%A',
  'a'.repeat(2001),
];

for (const name of [
  'the pages list, by class',
  'a page, by id',
  'the Lexicon page, by class',
  'a public form, by class',
  'a public form, by form',
  'a form link, by class',
  'the page index, by class',
  'the rendered page, by id',
  'the forms admin, by class',
  'the form builder, by form',
  'team sets, by form',
  'form responses, by form',
]) {
  test(`${name}: unread, and answered as an unknown one`, async () => {
    const unknown = await answer(lookups[name], 'no-such-thing');
    expect(unknown.read).toBe(true);
    // The rendered page answers its one refusal for everything.
    expect(unknown.answer.status).toBe(name === 'the rendered page, by id' ? 403 : 404);
    // An id is looked up like any other.
    expect((await answer(lookups[name], PAGE)).read).toBe(true);

    for (const segment of NEITHER) {
      expect(await answer(lookups[name], segment), JSON.stringify(segment)).toEqual({
        answer: unknown.answer,
        read: false,
      });
    }
  });
}

test('the forms admin sends a signed-out caller to sign in, whatever the class segment', async () => {
  session.signedIn = false;
  const unknown = await answer(lookups['the forms admin, by class'], 'no-such-thing');
  expect(unknown.answer.status).toBe(302);
  for (const segment of NEITHER) {
    expect(await answer(lookups['the forms admin, by class'], segment)).toEqual(unknown);
  }
});
