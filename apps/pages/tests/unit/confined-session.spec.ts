/**
 * A confined launch session (an LMS learner's) in the pages app.
 *
 * `getAuthSession(request, { allowConfined: true })` hands such a session
 * only to the reader surfaces, and each holds it to one rule: in its own
 * classroom it is a STUDENT and nothing more; in any other classroom it is no
 * session at all. Here, against user A confined to classroom X who also holds
 * rows in classroom Y:
 *
 *  - the pure helpers (`~/utils/confined.ts`);
 *  - the pages role lookup (`findClassroomRole`);
 *  - `assertPageAccess` (the media download's gate);
 *  - the class site's viewer and its reader API binding;
 *  - the root loader (the user it ships, and where it admits the session).
 *
 * Each module runs with its session and database stubbed (`importWithStubs`);
 * the membership rule the stubs apply is the services' own
 * (`confinedMembershipWhere`), so what is pinned is that each read goes
 * through it.
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { createStaticHandler, matchRoutes } from 'react-router';

import { setErrorReporter } from '@classmoji/utils/error-report';
import { confinedRole, confinementOf, sessionInClassroom } from '~/utils/confined.ts';
import { confinedMembershipWhere } from '../../../../packages/services/src/classmoji/confinedScope.ts';
import { importWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';
import {
  APP_DIRECTORY,
  appRoutes,
  rootLoaderArgs,
  routeConfig,
  routerMatch,
} from '../helpers/rootArgs.helpers.ts';

const X = 'class-x';
const Y = 'class-y';
const USER = 'user-a';

type Fakes = {
  /** The classroom the session is confined to, or null for a full session. */
  confinedTo: string | null;
  signedIn: boolean;
  sessionOptions: unknown[];
  /** Rows the user holds: `${classroomId}` → roles (accepted). */
  rows: Record<string, string[]>;
  membershipQueries: unknown[];
  userQueries: unknown[];
  roleCalls: unknown[];
  sharedRole: string | null;
  page: { classroom_id: string; is_public: boolean; is_draft: boolean } | null;
  /** Pages by id, when set (else every id is `page`). */
  pages: Record<string, { classroom_id: string; is_public: boolean; is_draft: boolean }> | null;
  /** The root's page lookups by id (a page view). */
  pageLookups: unknown[];
  pageLookupFails: boolean;
  /** The confined session's platform frame origins. */
  frameOrigins: string[];
  /** Whether its links stay in the frame (a Canvas session). */
  linksStayInFrame: boolean;
  /** The session is a plugin frame's copy (`ConfinedSessionInfo` of a copy: one item, embedded). */
  frameCopy: boolean;
  /** The root's classroom lookups by slug (the Lexicon page). */
  classroomLookups: unknown[];
  classroomLookupFails: boolean;
};
const fakes: Fakes = {
  confinedTo: X,
  signedIn: true,
  sessionOptions: [],
  rows: {},
  membershipQueries: [],
  userQueries: [],
  roleCalls: [],
  sharedRole: null,
  page: null,
  pages: null,
  pageLookups: [],
  pageLookupFails: false,
  frameOrigins: [],
  linksStayInFrame: true,
  frameCopy: false,
  classroomLookups: [],
  classroomLookupFails: false,
};
const g = globalThis as unknown as {
  __confinedFakes: Fakes;
  __confinedWhere: typeof confinedMembershipWhere;
};
g.__confinedFakes = fakes;
g.__confinedWhere = confinedMembershipWhere;

test.beforeEach(() => {
  fakes.confinedTo = X;
  fakes.signedIn = true;
  fakes.sessionOptions = [];
  fakes.rows = { [X]: ['STUDENT'], [Y]: ['OWNER'] };
  fakes.membershipQueries = [];
  fakes.userQueries = [];
  fakes.roleCalls = [];
  fakes.sharedRole = null;
  fakes.page = null;
  fakes.pages = null;
  fakes.pageLookups = [];
  fakes.pageLookupFails = false;
  fakes.frameOrigins = [];
  fakes.linksStayInFrame = true;
  fakes.frameCopy = false;
  fakes.classroomLookups = [];
  fakes.classroomLookupFails = false;
});

/** A session reader that admits the confined session only when asked to. */
const SESSION_READER = `
const f = () => globalThis.__confinedFakes;
export const getAuthSession = async (_request, options) => {
  f().sessionOptions.push(options ?? null);
  if (!f().signedIn) return null;
  if (f().confinedTo && !options?.allowConfined) return null;
  return {
    userId: '${USER}',
    session: { session: {} },
    confined: f().confinedTo
      ? {
          classroomId: f().confinedTo,
          embedded: f().frameCopy,
          wholeClass: false,
          frameOrigins: f().frameOrigins,
          linksStayInFrame: f().linksStayInFrame,
        }
      : null,
  };
};`;

/** A membership read that honours its where (classroom, user, role, accepted). */
const MEMBERSHIPS = `
const rowsFor = where => {
  f().membershipQueries.push(where);
  const roles = f().rows[where.classroom_id] ?? [];
  return roles
    .filter(role => !where.role || where.role === role)
    .map(role => ({ role, has_accepted_invite: true }));
};`;

test.describe('the helpers', () => {
  test('confinementOf reads a session result’s confinement, and nothing else', () => {
    expect(
      confinementOf({ confined: { classroomId: X, embedded: true, linksStayInFrame: true } })
    ).toEqual({ classroomId: X, embedded: true, frameOrigins: [], linksStayInFrame: true });
    expect(
      confinementOf({
        confined: { classroomId: X, frameOrigins: ['https://www.coursera.org', 7], other: 'x' },
      })
    ).toEqual({
      classroomId: X,
      embedded: false,
      frameOrigins: ['https://www.coursera.org'],
      linksStayInFrame: false,
    });
    expect(confinementOf({ confined: null })).toBeNull();
    expect(confinementOf({ userId: USER })).toBeNull();
    expect(confinementOf(null)).toBeNull();
    expect(confinementOf({ confined: { classroomId: '' } })).toBeNull();
  });

  test('sessionInClassroom: a full session anywhere; a confined one only in its own classroom', () => {
    const full = { userId: USER, confined: null };
    const confined = { userId: USER, confined: { classroomId: X } };
    expect(sessionInClassroom(full, Y)).toBe(full);
    expect(sessionInClassroom(confined, X)).toBe(confined);
    expect(sessionInClassroom(confined, Y)).toBeNull();
    expect(sessionInClassroom(null, X)).toBeNull();
  });

  test('confinedRole: STUDENT only in its own classroom, nothing elsewhere', () => {
    expect(confinedRole(null, X, 'OWNER')).toBe('OWNER');
    expect(confinedRole({ classroomId: X }, X, 'STUDENT')).toBe('STUDENT');
    expect(confinedRole({ classroomId: X }, X, 'TEACHER')).toBeNull();
    expect(confinedRole({ classroomId: X }, Y, 'STUDENT')).toBeNull();
    expect(confinedRole({ classroomId: X }, Y, 'OWNER')).toBeNull();
  });
});

test.describe('findClassroomRole', () => {
  type Find = (args: {
    userId: string;
    classroomId: string;
    confined?: { classroomId: string } | null;
  }) => Promise<string | null>;
  let findClassroomRole: Find;

  test.beforeAll(async () => {
    ({ findClassroomRole } = await importWithStubs<{ findClassroomRole: Find }>(
      new URL('../../app/utils/classroomRole.server.ts?confined', import.meta.url),
      {
        '@classmoji/auth/classroom-role': stubModule(`
export const findClassroomRole = async args => {
  globalThis.__confinedFakes.roleCalls.push(args);
  return globalThis.__confinedFakes.sharedRole;
};
export const canEditPages = () => false;`),
      }
    ));
  });

  test('confined to X, an owner row in Y is no role, and Y is not even read', async () => {
    fakes.sharedRole = 'OWNER';
    expect(
      await findClassroomRole({ userId: USER, classroomId: Y, confined: { classroomId: X } })
    ).toBeNull();
    expect(fakes.roleCalls).toEqual([]);
  });

  test('in its own classroom a staff row does not count; a student row does', async () => {
    fakes.sharedRole = 'TEACHER';
    expect(
      await findClassroomRole({ userId: USER, classroomId: X, confined: { classroomId: X } })
    ).toBeNull();
    fakes.sharedRole = 'STUDENT';
    expect(
      await findClassroomRole({ userId: USER, classroomId: X, confined: { classroomId: X } })
    ).toBe('STUDENT');
  });

  test('a full session reads as before', async () => {
    fakes.sharedRole = 'OWNER';
    expect(await findClassroomRole({ userId: USER, classroomId: Y, confined: null })).toBe('OWNER');
  });
});

test.describe('assertPageAccess (the media download)', () => {
  type Assert = (args: {
    request: Request;
    page: Record<string, unknown>;
    accessType?: 'view' | 'edit';
    acceptedOnly?: boolean;
    recordRefusal?: boolean;
    allowConfined?: boolean;
  }) => Promise<{ membership: { role: string } | null; userId: string | null }>;
  let assertPageAccess: Assert;

  test.beforeAll(async () => {
    ({ assertPageAccess } = await importWithStubs<{ assertPageAccess: Assert }>(
      new URL('../../app/utils/auth.server.ts?confined', import.meta.url),
      {
        '@classmoji/auth/refusal-audit': stubModule(
          'export const recordMemberOrNonMemberRefusal = async () => {};'
        ),
        '@classmoji/auth/server': stubModule(
          'export const assertClassroomMutationAllowed = () => {};'
        ),
        '/app/utils/db.server.ts': stubModule(SESSION_READER),
        '/app/utils/sessionRead.server.ts': stubModule(
          'export const sessionReadFailed = () => null;'
        ),
        '/app/utils/classroomRole.server.ts': stubModule(`
export const findClassroomRole = async args => {
  globalThis.__confinedFakes.roleCalls.push(args);
  // The wrapper's rule, so the gate sees what the real lookup would answer.
  if (args.confined && args.confined.classroomId !== args.classroomId) return null;
  const roles = globalThis.__confinedFakes.rows[args.classroomId] ?? [];
  if (args.confined) return roles.includes('STUDENT') ? 'STUDENT' : null;
  return roles[0] ?? null;
};`),
      }
    ));
  });

  const page = (classroomId: string) => ({
    id: 'page-1',
    classroom_id: classroomId,
    is_public: false,
    is_draft: false,
  });
  const view = (classroomId: string, allowConfined?: boolean) =>
    assertPageAccess({
      request: new Request('http://localhost/api/media-download'),
      page: page(classroomId),
      accessType: 'view',
      acceptedOnly: true,
      recordRefusal: false,
      ...(allowConfined === undefined ? {} : { allowConfined }),
    });

  test('off by default: a confined session is signed out', async () => {
    await expect(view(X)).rejects.toMatchObject({ status: 403 });
    expect(fakes.sessionOptions).toEqual([{ allowConfined: false }]);
  });

  test('allowed: a STUDENT of its own classroom, the confinement passed to the role lookup', async () => {
    const access = await view(X, true);
    expect(access).toMatchObject({ userId: USER, membership: { role: 'STUDENT' } });
    expect(fakes.roleCalls).toEqual([
      expect.objectContaining({
        classroomId: X,
        confined: { classroomId: X, embedded: false, frameOrigins: [], linksStayInFrame: true },
      }),
    ]);
  });

  test("allowed: on Y's page, where they own, it is no session at all", async () => {
    await expect(view(Y, true)).rejects.toMatchObject({ status: 403 });
    expect(fakes.roleCalls).toEqual([]);
  });

  test('a full session is unchanged', async () => {
    fakes.confinedTo = null;
    const access = await view(Y, true);
    expect(access).toMatchObject({ userId: USER, membership: { role: 'OWNER' } });
  });
});

test.describe('the class site', () => {
  type Resolve = (request: Request, classroomId: string) => Promise<Record<string, unknown>>;
  type Binding = {
    acceptedRoleIn(
      classroomId: string,
      userId: string,
      confined?: { classroomId: string } | null
    ): Promise<string | null>;
  };
  let resolveSiteViewer: Resolve;
  let binding: Binding;

  const DB = stubModule(`
${SESSION_READER}
${MEMBERSHIPS}
export const prisma = {
  user: {
    findUnique: async args => {
      f().userQueries.push(args);
      return { id: '${USER}', name: 'Ada Lovelace', image: null, accounts: [] };
    },
  },
  classroomMembership: { findMany: async ({ where }) => rowsFor(where) },
};
export const ClassmojiService = {
  pageSections: {
    confinedMembershipWhere: (...args) => globalThis.__confinedWhere(...args),
    sectionViewerFromMemberships: rows => rows,
  },
  site: { isPageVisibleOnSite: () => true },
};
export const GIT_IDENTITY = {};`);

  test.beforeAll(async () => {
    ({ resolveSiteViewer } = await importWithStubs<{ resolveSiteViewer: Resolve }>(
      new URL('../../app/site/tenant.server.ts?confined', import.meta.url),
      {
        '/app/utils/db.server.ts': DB,
        '/app/utils/sessionRead.server.ts': stubModule(
          'export const sessionReadFailed = () => null;'
        ),
        '@classmoji/services': stubModule(
          'export const canonicalOriginForSite = async () => ""; export const seoOriginFor = () => "";'
        ),
      }
    ));
    binding = await importWithStubs<Binding>(
      new URL('../../app/site/apiBinding.server.ts?confined', import.meta.url),
      { '/app/utils/db.server.ts': DB }
    );
  });

  const site = (classroomId: string) =>
    resolveSiteViewer(new Request('https://intro.classmoji.test/'), classroomId);

  test("X's site: a member, as STUDENT, its rows read through the rule", async () => {
    const viewer = await site(X);
    expect(viewer).toMatchObject({ userId: USER, role: 'STUDENT', acceptedRoles: ['STUDENT'] });
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
    expect(fakes.membershipQueries).toEqual([{ classroom_id: X, user_id: USER, role: 'STUDENT' }]);
  });

  test("Y's site, where they own: anonymous, nothing read", async () => {
    const viewer = await site(Y);
    expect(viewer).toMatchObject({ userId: null, role: null });
    expect(fakes.membershipQueries).toEqual([]);
    expect(fakes.userQueries).toEqual([]);
  });

  test('a full session is the owner it is on Y', async () => {
    fakes.confinedTo = null;
    expect(await site(Y)).toMatchObject({ userId: USER, role: 'OWNER' });
  });

  test('the reader API binding counts the same rows', async () => {
    expect(await binding.acceptedRoleIn(X, USER, { classroomId: X })).toBe('STUDENT');
    expect(await binding.acceptedRoleIn(Y, USER, { classroomId: X })).toBeNull();
    expect(await binding.acceptedRoleIn(Y, USER, null)).toBe('OWNER');
    // Confined elsewhere, Y's rows are never read.
    expect(
      fakes.membershipQueries.filter(
        where => (where as { classroom_id: string }).classroom_id === Y
      )
    ).toHaveLength(1);
  });
});

test.describe('the root loader', () => {
  type Loader = (args: { request: Request; url: URL; context?: unknown }) => Promise<unknown>;
  type Middleware = (args: unknown, next: () => Promise<Response>) => Promise<Response>;
  let loader: Loader;
  let middleware: Middleware[];
  const savedWebapp = process.env.WEBAPP_URL;

  test.beforeAll(async () => {
    process.env.WEBAPP_URL = 'http://localhost:3000';
    ({ loader, middleware } = await importWithStubs<{ loader: Loader; middleware: Middleware[] }>(
      new URL('../../app/root.tsx?confined', import.meta.url),
      {
        '.css': stubModule(''),
        '/app/utils/db.server.ts': stubModule(`
${SESSION_READER}
export const frameCookieMiddleware = async ({ request }, next) => {
  const response = await next();
  response.headers.set('x-frame-cookie-checked', new URL(request.url).pathname);
  return response;
};
export const GIT_IDENTITY = { accounts: true };
export const prisma = {
  page: {
    findUnique: async ({ where }) => {
      f().pageLookups.push(where);
      if (f().pageLookupFails) throw new Error('database down');
      return f().pages ? (f().pages[where.id] ?? null) : f().page;
    },
  },
  user: {
    findUnique: async args => {
      f().userQueries.push(args);
      return { id: '${USER}', name: 'Ada Lovelace', image: null, email: 'ada@x.test', accounts: [], classroom_memberships: [] };
    },
  },
  classroom: {
    findFirst: async () => null,
    findUnique: async ({ where }) => {
      f().classroomLookups.push(where);
      if (f().classroomLookupFails) throw new Error('database down');
      const id = { intro: '${X}', other: '${Y}' }[where.slug];
      return id ? { id } : null;
    },
  },
};
export const ClassmojiService = { form: { findBySlug: async () => null }, site: {} };`),
        '/app/utils/sentry.client.ts': stubModule(
          'export const captureRouteError = () => {}; export const setSentryUser = () => {};'
        ),
      }
    ));
  });

  test.afterAll(() => {
    if (savedWebapp === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = savedWebapp;
  });

  const load = (path: string) =>
    loader(rootLoaderArgs(`http://localhost${path}`)).catch((thrown: unknown) => thrown);

  test('a page of its own classroom: a narrow user, its STUDENT rows there only', async () => {
    fakes.page = { classroom_id: X, is_public: false, is_draft: false };
    const result = (await load('/intro/page-1')) as { user: { login: unknown } };
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
    const query = fakes.userQueries[0] as {
      select: Record<string, unknown> & { classroom_memberships: { where: unknown } };
    };
    expect(Object.keys(query.select).sort()).toEqual([
      'classroom_memberships',
      'id',
      'image',
      'name',
    ]);
    expect(query.select.classroom_memberships.where).toEqual({ classroom_id: X, role: 'STUDENT' });
    expect(result.user.login).toBeNull();
  });

  test('a page of Y: no session, the sign-in redirect', async () => {
    fakes.page = { classroom_id: Y, is_public: false, is_draft: false };
    const result = await load('/other/page-1');
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(fakes.userQueries).toEqual([]);
  });

  test('a public page of Y: read as anonymous', async () => {
    fakes.page = { classroom_id: Y, is_public: true, is_draft: false };
    expect(await load('/other/page-1')).toMatchObject({ user: null, isPublicAccess: true });
    expect(fakes.userQueries).toEqual([]);
  });

  test('the class picker and an editing path do not admit it', async () => {
    await load('/');
    expect(fakes.sessionOptions).toEqual([{ allowConfined: false }]);
    fakes.sessionOptions = [];
    const result = await load('/intro/forms');
    expect(fakes.sessionOptions).toEqual([{ allowConfined: false }]);
    expect((result as Response).status).toBe(302);
  });

  // The reader's APIs read their own session: React Router never runs the
  // root loader for a resource route.
  test('every API route is a resource route', () => {
    const apiRoutes = routeConfig.filter(route => route.path?.startsWith('api/'));
    expect(apiRoutes.length).toBeGreaterThan(10);
    for (const route of apiRoutes) {
      const source = readFileSync(path.join(APP_DIRECTORY, route.file), 'utf8');
      expect(source, route.file).not.toMatch(/export default/);
    }
  });

  // MUTATION: admit a confined session on every address under `/api/` (the
  // raw path) → X's session is admitted on Y's page there; this fails.
  test("`/api/<id>` is classroom `api`'s page: Y's page gives no session, an unmatched address treats it as signed out", async () => {
    const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(routerMatch(`/api/${ID}`)).toEqual({
      pattern: ':classroomSlug/:pageId',
      params: { classroomSlug: 'api', pageId: ID },
    });
    fakes.pages = { [ID]: { classroom_id: Y, is_public: false, is_draft: false } };
    const result = await load(`/api/${ID}`);
    expect((result as Response).status).toBe(302);
    expect(fakes.pageLookups).toEqual([{ id: ID }]);
    expect(fakes.userQueries).toEqual([]);
    fakes.sessionOptions = [];
    expect(routerMatch('/api/a/b').pattern).toBe('/');
    expect(((await load('/api/a/b')) as Response).status).toBe(302);
    expect(fakes.sessionOptions).toEqual([{ allowConfined: false }]);
  });

  test('a class whose slug is `api`: its own page admits it, as any page does', async () => {
    const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    fakes.pages = { [ID]: { classroom_id: X, is_public: false, is_draft: false } };
    expect(await load(`/api/${ID}`)).toMatchObject({ user: { id: USER } });
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
    const query = fakes.userQueries[0] as { select: { classroom_memberships: { where: unknown } } };
    expect(query.select.classroom_memberships.where).toEqual({ classroom_id: X, role: 'STUDENT' });
  });

  // MUTATION: leave the Lexicon page out of the reader paths (read it with
  // allowConfined false) → the learner is sent to sign-in; this fails.
  test('the Lexicon page of its own classroom: admitted, a narrow user, its STUDENT rows there only', async () => {
    const result = (await load('/intro/lexicon')) as { user: { login: unknown } };
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
    expect(fakes.classroomLookups).toEqual([{ slug: 'intro' }]);
    const query = fakes.userQueries[0] as {
      select: Record<string, unknown> & { classroom_memberships: { where: unknown } };
    };
    expect(Object.keys(query.select).sort()).toEqual([
      'classroom_memberships',
      'id',
      'image',
      'name',
    ]);
    expect(query.select.classroom_memberships.where).toEqual({ classroom_id: X, role: 'STUDENT' });
    expect(result.user.login).toBeNull();
  });

  // MUTATION: drop the classroom check on the Lexicon page → Y's Lexicon is
  // served to the confined session; this fails.
  test("the Lexicon page of Y, of a classroom that is not there, or one that can't be read: no session, the sign-in redirect", async () => {
    for (const setup of [
      () => load('/other/lexicon'),
      () => load('/nowhere/lexicon'),
      () => {
        fakes.classroomLookupFails = true;
        return load('/intro/lexicon');
      },
    ]) {
      fakes.userQueries = [];
      const result = await setup();
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(302);
      expect(fakes.userQueries).toEqual([]);
    }
  });

  /**
   * Addresses React Router serves with the Lexicon page that are not spelled
   * `/{slug}/lexicon`: it matches a segment whatever its case, after
   * decoding it, with trailing slashes.
   */
  const LEXICON_MODULE = 'routes/$classroomSlug.lexicon';
  const LEXICON_SPELLINGS = (slug: string) => [
    `/${slug}/LEXICON`,
    `/${slug}/Lexicon`,
    `/${slug}/lexico%6E`,
    `/${slug}/%6Cexicon`,
    `/${slug}/lexicon/`,
    `/${slug}/Lexicon//`,
  ];

  test('React Router serves those addresses with the Lexicon page, not a page view', () => {
    for (const path of [...LEXICON_SPELLINGS('other'), '/oth%65r/lexicon']) {
      const matches = matchRoutes(appRoutes, path);
      expect(matches?.at(-1)?.route.id, path).toBe(LEXICON_MODULE);
      expect(matches?.at(-1)?.params.classroomSlug, path).toBe('other');
    }
  });

  // MUTATION: compare the raw segment to `lexicon` (or drop the decoding, or
  // the trailing slashes) → one of these is read as a page view (or no
  // reader path) and Y's Lexicon page admits the confined session; this
  // fails.
  test("the Lexicon page of Y in any spelling its route matches, or Y's slug escaped: no session, the sign-in redirect", async () => {
    for (const path of [...LEXICON_SPELLINGS('other'), '/oth%65r/lexicon']) {
      fakes.userQueries = [];
      fakes.classroomLookups = [];
      const result = await load(path);
      expect(result, path).toBeInstanceOf(Response);
      expect((result as Response).status, path).toBe(302);
      expect(fakes.classroomLookups, path).toEqual([{ slug: 'other' }]);
      expect(fakes.userQueries, path).toEqual([]);
    }
  });

  // MUTATION: leave the trailing slash (or another spelling) out of the
  // Lexicon page's match → its own classroom's Lexicon page sends the
  // learner to sign-in; this fails.
  test('the Lexicon page of its own classroom in any spelling its route matches: admitted, its STUDENT rows there only', async () => {
    for (const path of [...LEXICON_SPELLINGS('intro'), '/int%72o/lexicon']) {
      fakes.userQueries = [];
      fakes.classroomLookups = [];
      fakes.sessionOptions = [];
      const result = (await load(path)) as { user: { id: string } };
      expect(result, path).toMatchObject({ user: { id: USER } });
      expect(fakes.sessionOptions, path).toEqual([{ allowConfined: true }]);
      expect(fakes.classroomLookups, path).toEqual([{ slug: 'intro' }]);
      const query = fakes.userQueries[0] as {
        select: { classroom_memberships: { where: unknown } };
      };
      expect(query.select.classroom_memberships.where, path).toEqual({
        classroom_id: X,
        role: 'STUDENT',
      });
    }
  });

  // MUTATION: decode `%2F` to a slash before matching → `/intro%2Flexicon`
  // reads as the Lexicon page of `intro` (and `/other%2Flexicon` as Y's),
  // looking that classroom up; this fails.
  test('an escaped slash keeps the address one segment: a classroom page index, as the router serves it, never a Lexicon page', async () => {
    for (const slug of ['intro', 'other']) {
      const path = `/${slug}%2Flexicon`;
      const matches = matchRoutes(appRoutes, path);
      expect(matches?.at(-1)?.route.id, path).toBe('routes/$classroomSlug._index');
      expect(matches?.at(-1)?.params.classroomSlug, path).toBe(`${slug}/lexicon`);
      fakes.classroomLookups = [];
      fakes.sessionOptions = [];
      fakes.userQueries = [];
      const result = await load(path);
      // The index of a classroom `<slug>/lexicon`, which is not there: no session.
      expect((result as Response).status, path).toBe(302);
      expect(fakes.sessionOptions, path).toEqual([{ allowConfined: true }]);
      // `<slug>/lexicon` can be no slug, so it is not looked up either.
      expect(fakes.classroomLookups, path).toEqual([]);
      expect(fakes.userQueries, path).toEqual([]);
    }
  });

  // MUTATION: pass the read through on a page index, or on an id that names
  // no page, whatever classroom the address names → X's session is admitted
  // on Y's index and under Y's slug; this fails.
  test("Y's page index, an id of no page under Y's slug, or a slug of no classroom: no session, the sign-in redirect", async () => {
    for (const path of [
      '/other',
      '/other/',
      '/oth%65r',
      '/other/no-such-page',
      '/nowhere',
      '/nowhere/no-such-page',
    ]) {
      fakes.userQueries = [];
      fakes.classroomLookups = [];
      const result = await load(path);
      expect(result, path).toBeInstanceOf(Response);
      expect((result as Response).status, path).toBe(302);
      expect(fakes.classroomLookups, path).toEqual([
        { slug: path.startsWith('/nowhere') ? 'nowhere' : 'other' },
      ]);
      expect(fakes.userQueries, path).toEqual([]);
    }
  });

  // MUTATION: refuse every page index or unknown id to a confined session
  // (rather than checking the classroom its slug names) → its own class's
  // index sends the learner to sign-in; this fails.
  test('its own page index, and an id of no page under its own slug: admitted, its STUDENT rows there only', async () => {
    for (const path of ['/intro', '/intro/', '/int%72o', '/intro/no-such-page']) {
      fakes.userQueries = [];
      fakes.classroomLookups = [];
      fakes.sessionOptions = [];
      const result = await load(path);
      expect(result, path).toMatchObject({ user: { id: USER } });
      expect(fakes.sessionOptions, path).toEqual([{ allowConfined: true }]);
      expect(fakes.classroomLookups, path).toEqual([{ slug: 'intro' }]);
      const query = fakes.userQueries[0] as {
        select: { classroom_memberships: { where: unknown } };
      };
      expect(query.select.classroom_memberships.where, path).toEqual({
        classroom_id: X,
        role: 'STUDENT',
      });
    }
  });

  // MUTATION: admit the confined session when the classroom read fails →
  // this fails.
  test('a page index whose classroom cannot be read: no session for the confined session', async () => {
    fakes.classroomLookupFails = true;
    for (const path of ['/intro', '/intro/no-such-page']) {
      fakes.userQueries = [];
      const result = await load(path);
      expect((result as Response).status, path).toBe(302);
      expect(fakes.userQueries, path).toEqual([]);
    }
  });

  // MUTATION: look the classroom up for every session → a full session's
  // index costs a read the route makes anyway; this fails.
  test("a full session's page index and unknown ids read no classroom at the root (the route decides)", async () => {
    fakes.confinedTo = null;
    for (const path of ['/intro', '/other', '/nowhere', '/other/no-such-page']) {
      fakes.classroomLookups = [];
      expect(await load(path), path).toMatchObject({ user: { id: USER } });
      expect(fakes.classroomLookups, path).toEqual([]);
    }
  });

  test('a malformed escape in the slug reads no classroom and reports nothing: no session', async () => {
    const reports: unknown[] = [];
    setErrorReporter({
      capture: (_error, context) => reports.push(context),
      flush: async () => true,
    });
    try {
      const result = await load('/%E0%A4%A/lexicon');
      expect((result as Response).status).toBe(302);
      expect(reports).toEqual([]);
    } finally {
      setErrorReporter(null);
    }
  });

  // MUTATION: drop the `isSlugOrId` check → that slug is looked up, and its
  // read (which fails, as a NUL's does in Postgres) is reported; this fails.
  test('what cannot be a slug is read nowhere and reports nothing: no session', async () => {
    const reports: unknown[] = [];
    setErrorReporter({
      capture: (_error, context) => reports.push(context),
      flush: async () => true,
    });
    try {
      fakes.classroomLookupFails = true;
      for (const path of [
        '/%00/lexicon',
        '/intro%00/lexicon',
        '/intro%0A/lexicon',
        '/Intro/lexicon',
        '/in_tro/lexicon',
        '/in%20tro/lexicon',
        `/${'a'.repeat(2001)}/lexicon`,
      ]) {
        expect(routerMatch(path).pattern, path).toBe(':classroomSlug/lexicon');
        fakes.userQueries = [];
        const result = await load(path);
        expect((result as Response).status, path).toBe(302);
        expect(fakes.userQueries, path).toEqual([]);
      }
      expect(fakes.classroomLookups).toEqual([]);
      expect(reports).toEqual([]);
      // A full session's root is unchanged there: the route decides.
      fakes.confinedTo = null;
      expect(await load('/%00/lexicon')).toMatchObject({ user: { id: USER } });
      expect(fakes.classroomLookups).toEqual([]);
    } finally {
      setErrorReporter(null);
    }
  });

  // MUTATION: lower the length bound, or refuse a character `slugify` writes →
  // a class is locked out of its own Lexicon page; this fails.
  test('any slug is looked up as it is: hyphens, digits, 250 and 2000 characters', async () => {
    for (const slug of ['in-tro', 'intro-26f-2', '101', 'a'.repeat(250), 'a'.repeat(2000)]) {
      fakes.classroomLookups = [];
      const path = `/${encodeURIComponent(slug)}/lexicon`;
      expect(routerMatch(path).params.classroomSlug, path).toBe(slug);
      expect(((await load(path)) as Response).status, path).toBe(302);
      expect(fakes.classroomLookups, path).toEqual([{ slug }]);
    }
    // One the class holds is its own Lexicon page.
    fakes.userQueries = [];
    expect(await load('/intro/lexicon')).toMatchObject({ user: { id: USER } });
  });

  // The root loader reads `pattern` and `params`; these tests hand them from
  // `routerMatch`. MUTATION: give `routerMatch` a leading slash, or raw
  // params → this fails.
  test("routerMatch hands what React Router's own handler gives the root loader", async () => {
    let seen: unknown = null;
    const [root] = appRoutes;
    const handler = createStaticHandler([
      {
        ...root,
        loader: ({ pattern, params }) => {
          seen = { pattern, params: { ...params } };
          return null;
        },
      },
    ]);
    for (const path of [
      '/intro',
      '/intro/',
      '/intro/lexicon',
      '/oth%65r/LEXICON/',
      `/intro/%61bc`,
      '/intro%2Flexicon',
      '/%00/lexicon',
      '/intro/forms/waitlist',
      '/API/lexicon',
      '/_SITE/cs52/syllabus',
      '/_render/page/p1',
    ]) {
      seen = null;
      await handler.query(new Request(`http://localhost${path}`));
      expect(seen, path).toEqual(routerMatch(path));
    }
  });

  /** Addresses React Router serves with a static route (an API, the class site), not the Lexicon page. */
  const STATIC_LEXICON_LOOKALIKES = [
    '/API/lexicon',
    '/Api/lexicon/',
    '/%61pi/lexicon',
    '/_SITE/lexicon',
    '/_Site/lexicon/',
    '/%5Fsite/lexicon',
  ];

  test('React Router serves those addresses with their static routes', () => {
    for (const path of STATIC_LEXICON_LOOKALIKES) {
      const leaf = matchRoutes(appRoutes, path)?.at(-1)?.route.id ?? '';
      expect(leaf, path).not.toBe(LEXICON_MODULE);
      expect(leaf, path).toMatch(/^(routes\/api\.lexicon$|site\/)/);
    }
  });

  // MUTATION: recognise the Lexicon page by matching `/:classroomSlug/lexicon`
  // against the address rather than by the route matched → each is read as
  // the Lexicon page of a classroom `API` or `_site` (looked up, and the
  // confined session read as a reader); this fails.
  test('an address a static route takes is no Lexicon page: nothing read, no reader', async () => {
    for (const path of STATIC_LEXICON_LOOKALIKES) {
      fakes.classroomLookups = [];
      fakes.sessionOptions = [];
      const result = await load(path);
      expect((result as Response).status, path).toBe(302);
      expect(fakes.classroomLookups, path).toEqual([]);
      expect(fakes.sessionOptions, path).toEqual([{ allowConfined: false }]);
    }
  });

  const PAGE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  /** The page id spelled as the router still reads it: escaped letters and dashes, a trailing slash. */
  const PAGE_ID_SPELLINGS = [
    `%61aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`,
    `aaaaaaaa-%62bbb-4ccc-8ddd-eeeeeeeeeee%65`,
    `aaaaaaaa%2Dbbbb-4ccc-8ddd-eeeeeeeeeeee`,
    `${PAGE_ID}/`,
  ];

  test('React Router serves those addresses with the page view, its id decoded', () => {
    for (const path of [...PAGE_ID_SPELLINGS.map(id => `/other/${id}`), `/oth%65r/${PAGE_ID}`]) {
      const leaf = matchRoutes(appRoutes, path)?.at(-1);
      expect(leaf?.route.id, path).toBe('routes/$classroomSlug.$pageId');
      expect(leaf?.params.pageId, path).toBe(PAGE_ID);
    }
  });

  // MUTATION: look the page up by the address's raw segment (or match the
  // page view on the address) → the escaped id misses, and X's session is
  // admitted on Y's page; this fails.
  test("Y's page in any spelling its route reads: looked up by the id the route reads, no session", async () => {
    fakes.pages = { [PAGE_ID]: { classroom_id: Y, is_public: false, is_draft: false } };
    for (const path of [...PAGE_ID_SPELLINGS.map(id => `/other/${id}`), `/oth%65r/${PAGE_ID}`]) {
      fakes.pageLookups = [];
      fakes.userQueries = [];
      const result = await load(path);
      expect(result, path).toBeInstanceOf(Response);
      expect((result as Response).status, path).toBe(302);
      expect(fakes.pageLookups, path).toEqual([{ id: PAGE_ID }]);
      expect(fakes.userQueries, path).toEqual([]);
    }
  });

  // MUTATION: leave the trailing slash out of the page view (match the
  // address) → its own page sends the learner to sign-in; this fails.
  test('its own page in any spelling its route reads: admitted, its STUDENT rows there only', async () => {
    fakes.pages = { [PAGE_ID]: { classroom_id: X, is_public: false, is_draft: false } };
    for (const path of [...PAGE_ID_SPELLINGS.map(id => `/intro/${id}`), `/int%72o/${PAGE_ID}`]) {
      fakes.pageLookups = [];
      fakes.sessionOptions = [];
      fakes.userQueries = [];
      const result = (await load(path)) as { user: { id: string } };
      expect(result, path).toMatchObject({ user: { id: USER } });
      expect(fakes.sessionOptions, path).toEqual([{ allowConfined: true }]);
      expect(fakes.pageLookups, path).toEqual([{ id: PAGE_ID }]);
      const query = fakes.userQueries[0] as {
        select: { classroom_memberships: { where: unknown } };
      };
      expect(query.select.classroom_memberships.where, path).toEqual({
        classroom_id: X,
        role: 'STUDENT',
      });
    }
  });

  // MUTATION: drop `pageUnread` → a page whose classroom could not be read
  // admits the confined session; this fails.
  test('a page that cannot be read: no session for the confined session; a full one is unchanged', async () => {
    fakes.pageLookupFails = true;
    const result = await load('/intro/page-1');
    expect((result as Response).status).toBe(302);
    expect(fakes.userQueries).toEqual([]);
    fakes.confinedTo = null;
    expect(await load('/intro/page-1')).toMatchObject({ user: { id: USER } });
  });

  // MUTATION: swallow the read's error without `reportError` → nothing is
  // reported; this fails.
  test('a classroom read that fails is reported, with no slug, and the Lexicon page stays closed', async () => {
    const reports: unknown[] = [];
    setErrorReporter({
      capture: (_error, context) => reports.push(context),
      flush: async () => true,
    });
    try {
      fakes.classroomLookupFails = true;
      const result = await load('/intro/lexicon');
      expect((result as Response).status).toBe(302);
      expect(fakes.userQueries).toEqual([]);
      expect(reports).toEqual([{ surface: 'pages.root.address_classroom' }]);
    } finally {
      setErrorReporter(null);
    }
  });

  test("a full session reads every Lexicon page's root as before (its loader decides)", async () => {
    fakes.confinedTo = null;
    for (const path of ['/intro/lexicon', '/other/lexicon', '/nowhere/lexicon']) {
      expect(await load(path), path).toMatchObject({ user: { id: USER } });
    }
  });

  // Pages carry no mark of a plugin frame's copy: it reads its classroom's
  // reader as the launch session it copies does, so the Lexicon page too.
  // MUTATION: admit only a session that opened the whole class on the Lexicon
  // page → a frame copy is refused it; this fails.
  test("a plugin frame's copy reaches its own classroom's Lexicon page, as its pages", async () => {
    fakes.frameCopy = true;
    fakes.page = { classroom_id: X, is_public: false, is_draft: false };
    expect(await load('/intro/page-1')).toMatchObject({ user: { id: USER } });
    expect(await load('/intro/lexicon')).toMatchObject({ user: { id: USER } });
    expect(((await load('/other/lexicon')) as Response).status).toBe(302);
  });

  test.describe('frame-ancestors', () => {
    const COURSERA = ['https://www.coursera.org', 'https://d10o6em2qtnr4q.cloudfront.net'];
    const saved = { PAGES_URL: process.env.PAGES_URL, SLIDES_URL: process.env.SLIDES_URL };
    test.beforeAll(() => {
      process.env.PAGES_URL = 'http://localhost:7100';
      process.env.SLIDES_URL = 'http://localhost:6500';
    });
    test.afterAll(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    /** The response the root middleware sends for `path`, after the loader ran in its context. */
    const respond = async (path: string, init?: RequestInit) => {
      const { RouterContextProvider } = await import('react-router');
      const context = new RouterContextProvider();
      const args = { ...rootLoaderArgs(`http://localhost${path}`, init), context };
      const run = (index: number): Promise<Response> =>
        index === middleware.length
          ? loader(args)
              .catch((thrown: unknown) => thrown)
              .then(result => (result instanceof Response ? result : new Response('page')))
          : middleware[index]!(args, () => run(index + 1));
      return run(0);
    };

    // MUTATION: drop frameCookieMiddleware from the root middleware → this fails.
    test('every response goes through the frame cookie expiry (frameCookieMiddleware)', async () => {
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      expect((await respond('/intro/page-1')).headers.get('x-frame-cookie-checked')).toBe(
        '/intro/page-1'
      );
    });

    // MUTATION: drop noSessionFrameMiddleware from the root middleware, or
    // answer every frame's sign-in redirect with it → these fail.
    test('a reader frame the webapp embeds that reads no session tells the webapp, once, to its origin only', async () => {
      fakes.page = { classroom_id: Y, is_public: false, is_draft: false };
      const embed =
        '/other/page-1?embed=true&autoHeight=true&roleCeiling=STUDENT&parentOrigin=' +
        encodeURIComponent('http://localhost:3000');
      const framed = await respond(embed, { headers: { 'sec-fetch-dest': 'iframe' } });
      expect(framed.status).toBe(200);
      expect(framed.headers.get('location')).toBeNull();
      expect(framed.headers.get('cache-control')).toBe('no-store');
      // MUTATION: answer it `no-referrer` or `same-origin` → Safari gives the
      // tab its link opens that policy, and Coursera's later launch form
      // there posts with `Origin: null`; this fails.
      expect(framed.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      const html = await framed.text();
      expect(html).toContain('classmoji:page-no-session');
      const data = JSON.parse(/id="no-session">([^<]*)</.exec(html)![1]!);
      expect(data).toEqual({ origin: 'http://localhost:3000', classroomSlug: 'other' });
      // The page in a new tab: no embed params, the role ceiling kept.
      expect(html).toContain('href="/other/page-1?roleCeiling=STUDENT" target="_blank"');
      // A parentOrigin that is not the webapp's: nothing is posted.
      const spoofed = await respond(
        '/other/page-1?embed=true&parentOrigin=' + encodeURIComponent('https://evil.test'),
        { headers: { 'sec-fetch-dest': 'iframe' } }
      );
      expect(
        JSON.parse(/id="no-session">([^<]*)</.exec(await spoofed.text())![1]!).origin
      ).toBeNull();
      // A top-level visit, or a frame that is no embed, keeps the sign-in redirect.
      for (const [path, dest] of [
        [embed, 'document'],
        ['/other/page-1', 'iframe'],
      ] as const) {
        const answer = await respond(path, { headers: { 'sec-fetch-dest': dest } });
        expect(answer.status).toBe(302);
        expect(answer.headers.get('location')).toMatch(/^http:\/\/localhost:3000\?redirect=/);
      }
      // A signed-in reader frame is the page.
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      const page = await respond('/intro/page-1?embed=true', {
        headers: { 'sec-fetch-dest': 'iframe' },
      });
      expect(await page.text()).toBe('page');
    });
    const policy = (res: Response) => res.headers.get('Content-Security-Policy');

    test("a page of its own classroom: its platform's origins, with our hosts", async () => {
      fakes.frameOrigins = COURSERA;
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      expect(policy(await respond('/intro/page-1'))).toBe(
        "frame-ancestors 'self' http://localhost:3000 http://localhost:7100 http://localhost:6500 " +
          'https://www.coursera.org https://d10o6em2qtnr4q.cloudfront.net'
      );
    });

    const CONFINED =
      "frame-ancestors 'self' http://localhost:3000 http://localhost:7100 http://localhost:6500 " +
      'https://www.coursera.org https://d10o6em2qtnr4q.cloudfront.net';

    test("its own classroom's public form and its verify page: the same list", async () => {
      fakes.frameOrigins = COURSERA;
      expect(policy(await respond('/intro/forms/waitlist'))).toBe(CONFINED);
      expect(policy(await respond('/intro/forms/waitlist/verify'))).toBe(CONFINED);
    });

    test("`/api/<id>`: Y's page names no platform; its own class `api`'s page does", async () => {
      const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      fakes.frameOrigins = COURSERA;
      fakes.pages = { [ID]: { classroom_id: Y, is_public: false, is_draft: false } };
      expect(policy(await respond(`/api/${ID}`))).toBeNull();
      fakes.pages = { [ID]: { classroom_id: X, is_public: false, is_draft: false } };
      expect(policy(await respond(`/api/${ID}`))).toBe(CONFINED);
    });

    test("its own classroom's Lexicon page: the same list; Y's: none of its own", async () => {
      fakes.frameOrigins = COURSERA;
      expect(policy(await respond('/intro/lexicon'))).toBe(CONFINED);
      expect(policy(await respond('/other/lexicon'))).toBeNull();
    });

    // MUTATION: compare the raw segment to `lexicon` → Y's Lexicon page,
    // spelled otherwise, names the session's platform; this fails.
    test("Y's Lexicon page in another spelling its route matches names no platform; its own does", async () => {
      fakes.frameOrigins = COURSERA;
      for (const path of ['/other/LEXICON', '/other/lexico%6E', '/other/lexicon/']) {
        expect(policy(await respond(path)), path).toBeNull();
      }
      for (const path of ['/intro/Lexicon', '/intro/lexicon/']) {
        expect(policy(await respond(path)), path).toBe(CONFINED);
      }
    });

    // MUTATION: look the page up by the address's raw segment → Y's page,
    // its id escaped, names the session's platform; this fails.
    test("Y's page with its id escaped names no platform; its own does", async () => {
      const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const ESCAPED = '%61aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      fakes.frameOrigins = COURSERA;
      fakes.pages = { [ID]: { classroom_id: Y, is_public: false, is_draft: false } };
      expect(policy(await respond(`/other/${ESCAPED}`))).toBeNull();
      fakes.pages = { [ID]: { classroom_id: X, is_public: false, is_draft: false } };
      expect(policy(await respond(`/intro/${ESCAPED}`))).toBe(CONFINED);
    });

    // A Lexicon page the reader frame loads, signed out there: the no-session page.
    test("Y's Lexicon page in the webapp's reader frame tells the webapp, as a page does", async () => {
      const framed = await respond(
        '/other/lexicon?embed=true&parentOrigin=' + encodeURIComponent('http://localhost:3000'),
        { headers: { 'sec-fetch-dest': 'iframe' } }
      );
      expect(framed.status).toBe(200);
      expect(await framed.text()).toContain('classmoji:page-no-session');
    });

    test('a page of Y, private or public: never its platform, no list of its own', async () => {
      fakes.frameOrigins = COURSERA;
      fakes.page = { classroom_id: Y, is_public: false, is_draft: false };
      expect(policy(await respond('/other/page-1'))).toBeNull();
      fakes.page = { classroom_id: Y, is_public: true, is_draft: false };
      expect(policy(await respond('/other/page-1'))).toBeNull();
    });

    test('a confined page tells the browser our hosts, to keep their links in the frame', async () => {
      const { RouterContextProvider } = await import('react-router');
      const loadIn = (path: string) =>
        loader({
          ...rootLoaderArgs(`http://localhost${path}`),
          context: new RouterContextProvider(),
        });
      fakes.frameOrigins = COURSERA;
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      expect(await loadIn('/intro/page-1')).toMatchObject({
        keepInFrame: ['http://localhost:3000', 'http://localhost:7100', 'http://localhost:6500'],
        keptSlidesOrigin: 'http://localhost:6500',
      });
      // A Coursera session's new tabs keep it: nothing kept in the frame.
      fakes.linksStayInFrame = false;
      expect(await loadIn('/intro/page-1')).toMatchObject({
        keepInFrame: null,
        keptSlidesOrigin: null,
      });
      fakes.linksStayInFrame = true;
      fakes.confinedTo = null;
      expect(await loadIn('/intro/page-1')).toMatchObject({
        keepInFrame: null,
        keptSlidesOrigin: null,
      });
    });

    // MUTATION: read SLIDES_URL bare (no local fallback), or hand its whole
    // address → this fails.
    test('the slides app’s origin for those links: SLIDES_URL’s, else the local one', async () => {
      const { RouterContextProvider } = await import('react-router');
      const slidesOf = async () =>
        (
          (await loader({
            ...rootLoaderArgs('http://localhost/intro/page-1'),
            context: new RouterContextProvider(),
          })) as { keptSlidesOrigin: unknown }
        ).keptSlidesOrigin;
      fakes.frameOrigins = COURSERA;
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      const saved = process.env.SLIDES_URL;
      try {
        delete process.env.SLIDES_URL;
        expect(await slidesOf()).toBe('http://localhost:6500');
        process.env.SLIDES_URL = 'https://slides.example.test/deck/';
        expect(await slidesOf()).toBe('https://slides.example.test');
      } finally {
        if (saved === undefined) delete process.env.SLIDES_URL;
        else process.env.SLIDES_URL = saved;
      }
    });

    test('a full session or none: any site may frame it (its cookie is Lax)', async () => {
      fakes.confinedTo = null;
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      const res = await respond('/intro/page-1');
      expect(policy(res)).toBeNull();
      expect(res.headers.has('X-Frame-Options')).toBe(false);
      expect(policy(await respond('/intro/forms/waitlist'))).toBeNull();
    });

    test('the class site and _render/page keep the framing their routes name', async () => {
      const { frameAncestorsMiddleware } = await import('~/utils/frameAncestors.server.ts');
      const { RouterContextProvider } = await import('react-router');
      for (const path of ['/_site/cs52/syllabus', '/_render/page/p1']) {
        const named = "frame-ancestors 'none'";
        const res = await frameAncestorsMiddleware(
          { ...rootLoaderArgs(`http://localhost${path}`), context: new RouterContextProvider() },
          async () => new Response('site', { headers: { 'Content-Security-Policy': named } })
        );
        expect(policy(res as Response)).toBe(named);
      }
    });
  });
});

/**
 * The layout and the page route, from their source (as the other layout specs
 * read it): the loaders admit a confined session and hold it to the page's
 * classroom; the actions (editing) never admit it; an embedded course link
 * draws the reader without Classmoji's navigation.
 */
test.describe('the classroom layout and the page route', () => {
  const read = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
  const LAYOUT = read('../../app/routes/$classroomSlug/route.tsx');
  const PAGE = read('../../app/routes/$classroomSlug.$pageId/route.server.ts');
  const split = (source: string) => {
    const at = source.indexOf('export const action');
    expect(at).toBeGreaterThan(-1);
    return { loader: source.slice(0, at), action: source.slice(at) };
  };

  test('the loaders read it with allowConfined, held to the classroom', () => {
    for (const [name, source, classroomId] of [
      ['layout', LAYOUT, 'classroom.id'],
      ['page', PAGE, 'page.classroom.id'],
    ] as const) {
      const { loader } = split(source);
      // Read directly into sessionInClassroom, or read once (the page keeps
      // the session as read for its refusal row) and held to it at once.
      const direct = new RegExp(
        `sessionInClassroom\\(\\s*await getAuthSession\\(request, \\{ allowConfined: true \\}\\)\\.catch\\(sessionReadFailed\\),\\s*${classroomId.replace('.', '\\.')}\\s*\\)`
      );
      const viaSession = new RegExp(
        `const session = await getAuthSession\\(request, \\{ allowConfined: true \\}\\)\\.catch\\(sessionReadFailed\\);\\s*const authData = sessionInClassroom\\(session, ${classroomId.replace('.', '\\.')}\\);`
      );
      expect(direct.test(loader) || viaSession.test(loader), name).toBe(true);
    }
  });

  test('the actions never admit it', () => {
    for (const source of [LAYOUT, PAGE]) {
      const { action } = split(source);
      expect(action).toContain('getAuthSession(request)');
      expect(action).not.toContain('allowConfined');
    }
  });

  test('an embedded course link is drawn chromeless, and chromeless opens no webapp bridge', () => {
    const { loader } = split(LAYOUT);
    expect(loader).toContain('const chromeless = Boolean(confined?.embedded);');
    expect(LAYOUT).toContain('if (isEmbedded || framed || chromeless) {');
    expect(LAYOUT).toContain('isEmbedded: isEmbedded || chromeless,');
    // The chrome-less page directory's links resolve there too.
    expect(LAYOUT).toContain(
      "if ((!isEmbedded && !framed && !chromeless) || typeof document === 'undefined') return;"
    );
    // The bridge's parent origin never comes from `chromeless`.
    expect(loader).not.toMatch(/embedParentOrigin[^\n]*chromeless/);
    // It comes from `?embed=true` or a load into a frame (embedParentOriginFor,
    // embed-bridge.spec.ts), read off the request's own headers.
    expect(loader).toMatch(
      /embedParentOrigin: embedParentOriginFor\(\{\s*isEmbedded,\s*url,\s*headers: request\.headers,/
    );
  });
});
