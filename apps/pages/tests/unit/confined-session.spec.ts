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
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import { confinedRole, confinementOf, sessionInClassroom } from '~/utils/confined.ts';
import { confinedMembershipWhere } from '../../../../packages/services/src/classmoji/confinedScope.ts';
import { importWithStubs, routerArgs, stubModule } from '../helpers/dataRequest.helpers.ts';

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
  /** The confined session's platform frame origins. */
  frameOrigins: string[];
  /** Whether its links stay in the frame (a Canvas session). */
  linksStayInFrame: boolean;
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
  frameOrigins: [],
  linksStayInFrame: true,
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
  fakes.frameOrigins = [];
  fakes.linksStayInFrame = true;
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
          embedded: false,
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
export const GIT_IDENTITY = { accounts: true };
export const prisma = {
  page: { findUnique: async () => f().page },
  user: {
    findUnique: async args => {
      f().userQueries.push(args);
      return { id: '${USER}', name: 'Ada Lovelace', image: null, email: 'ada@x.test', accounts: [], classroom_memberships: [] };
    },
  },
  classroom: { findFirst: async () => null },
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
    loader(routerArgs(`http://localhost${path}`)).catch((thrown: unknown) => thrown);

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

  test('the reader API admits it', async () => {
    await load('/api/page-sections');
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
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
    const respond = async (path: string) => {
      const { RouterContextProvider } = await import('react-router');
      const context = new RouterContextProvider();
      const args = { ...routerArgs(`http://localhost${path}`), context };
      expect(middleware).toHaveLength(1);
      return middleware[0]({ ...args, params: {} }, async () => {
        const result = await loader(args).catch((thrown: unknown) => thrown);
        return result instanceof Response ? result : new Response('page');
      });
    };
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

    test('the reader API, with a confined session: the same list', async () => {
      fakes.frameOrigins = COURSERA;
      expect(policy(await respond('/api/page-sections'))).toBe(CONFINED);
    });

    test('a page of Y, private or public: never its platform, no list of its own', async () => {
      fakes.frameOrigins = COURSERA;
      fakes.page = { classroom_id: Y, is_public: false, is_draft: false };
      expect(policy(await respond('/other/page-1'))).toBeNull();
      fakes.page = { classroom_id: Y, is_public: true, is_draft: false };
      expect(policy(await respond('/other/page-1'))).toBeNull();
    });

    test('a confined page tells the browser our hosts and its LMS, to keep links in the frame', async () => {
      const { RouterContextProvider } = await import('react-router');
      const loadIn = (path: string) =>
        loader({ ...routerArgs(`http://localhost${path}`), context: new RouterContextProvider() });
      fakes.frameOrigins = ['https://school.instructure.com'];
      fakes.page = { classroom_id: X, is_public: false, is_draft: false };
      expect(await loadIn('/intro/page-1')).toMatchObject({
        keepInFrame: {
          own: ['http://localhost:3000', 'http://localhost:7100', 'http://localhost:6500'],
          lms: ['https://school.instructure.com'],
        },
      });
      // No LMS origin to be framed under: nothing to keep.
      fakes.frameOrigins = [];
      expect(await loadIn('/intro/page-1')).toMatchObject({ keepInFrame: null });
      fakes.frameOrigins = COURSERA;
      // A Coursera session's new tabs keep it: nothing kept in the frame.
      fakes.linksStayInFrame = false;
      expect(await loadIn('/intro/page-1')).toMatchObject({ keepInFrame: null });
      fakes.linksStayInFrame = true;
      fakes.confinedTo = null;
      expect(await loadIn('/intro/page-1')).toMatchObject({ keepInFrame: null });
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
          {
            ...routerArgs(`http://localhost${path}`),
            params: {},
            pattern: path,
            context: new RouterContextProvider(),
          },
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

  test('an embedded course link is drawn chromeless, with the webapp bridge left off', () => {
    const { loader } = split(LAYOUT);
    expect(loader).toContain('const chromeless = Boolean(confined?.embedded);');
    expect(LAYOUT).toContain('if (isEmbedded || framed || chromeless) {');
    expect(LAYOUT).toContain('isEmbedded: isEmbedded || chromeless,');
    // The chrome-less page directory's links resolve there too.
    expect(LAYOUT).toContain(
      "if ((!isEmbedded && !framed && !chromeless) || typeof document === 'undefined') return;"
    );
    // The bridge's parent origin still comes from `?embed=true` alone.
    expect(loader).not.toMatch(/embedParentOrigin[^\n]*chromeless/);
  });
});
