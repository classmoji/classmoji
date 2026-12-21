/**
 * The root loader's user read: each membership's classroom is read without
 * the invite link's code, the plan owner's id and the creator's id, so the
 * payload every member receives carries none of them.
 *
 * The real root loader runs with its session and database stubbed
 * (`importWithStubs`); the query it makes is what is pinned.
 */
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

import { RouterContextProvider } from 'react-router';

import { importWithStubs, routerArgs, stubModule } from '../helpers/dataRequest.helpers.ts';
import { frameAncestorsContext } from '../../app/utils/frameAncestors.server.ts';

/** The root's middleware import, passing every response through. */
const FRAME_COOKIE_STUB = '\nexport const frameCookieMiddleware = async (_args, next) => next();';

type Captured = { args: unknown[] };
const captured: Captured = { args: [] };
(globalThis as unknown as { __rootUserQuery: Captured }).__rootUserQuery = captured;

test('reads each membership classroom without its invite code, plan owner or creator', async () => {
  const { loader } = await importWithStubs<{
    loader: (args: { request: Request; url: URL }) => Promise<unknown>;
    // Its own instance (`?payload`): another spec in this worker may hold one
    // stubbed differently.
  }>(new URL('../../app/root.server.ts?payload', import.meta.url), {
    '@classmoji/auth/server': stubModule(
      "export const getAuthSession = async () => ({ userId: 'user-1' });" + FRAME_COOKIE_STUB
    ),
    '@classmoji/database': stubModule(`
export const GIT_IDENTITY = {};
const prisma = {
  slide: { findUnique: async () => null },
  user: {
    findUnique: async (args) => {
      globalThis.__rootUserQuery.args.push(args);
      return { id: 'user-1', name: 'U', accounts: [], classroom_memberships: [] };
    },
  },
};
export default () => prisma;
`),
  });

  await loader(routerArgs('http://localhost/class-x/new.data?_routes=root')).catch(() => undefined);

  const query = captured.args[0] as {
    include: { classroom_memberships: { select: { classroom: { omit: Record<string, true> } } } };
  };
  expect(query.include.classroom_memberships.select.classroom.omit).toEqual({
    join_code: true,
    plan_owner_id: true,
    created_by: true,
  });
});

test('says whether the session is "View as", so the browser names no user then', async () => {
  const load = async (instance: string, session: object) => {
    (globalThis as unknown as { __rootSession: object }).__rootSession = session;
    const { loader } = await importWithStubs<{
      loader: (args: { request: Request; url: URL }) => Promise<unknown>;
    }>(new URL(`../../app/root.server.ts?${instance}`, import.meta.url), {
      '@classmoji/auth/server': stubModule(
        "export const getAuthSession = async () => ({ userId: 'user-1', session: globalThis.__rootSession });" +
          FRAME_COOKIE_STUB
      ),
      '@classmoji/database': stubModule(`
export const GIT_IDENTITY = {};
const prisma = {
  slide: { findUnique: async () => null },
  user: { findUnique: async () => ({ id: 'user-1', accounts: [], classroom_memberships: [] }) },
};
export default () => prisma;
`),
    });
    return (await loader(routerArgs('http://localhost/class-x/new'))) as {
      impersonating?: boolean;
    };
  };
  const viewedAs = await load('viewAs', { session: { impersonatedBy: 'admin-1' } });
  expect(viewedAs.impersonating).toBe(true);
  const own = await load('own', { session: { impersonatedBy: null } });
  expect(own.impersonating).toBe(false);
});

/**
 * A confined launch session (an LMS learner's): admitted only on a slide
 * route of its own classroom, where the browser gets id, name and image and
 * its STUDENT rows there; anywhere else it is no session (the sign-in
 * redirect a signed-out visitor gets).
 */
test.describe('a confined session', () => {
  const SLIDE = '11111111-2222-3333-4444-555555555555';
  type State = {
    options: unknown[];
    userQueries: unknown[];
    slideClassroom: string;
    confinedTo: string | null;
    frameOrigins?: string[];
    linksStayInFrame?: boolean;
  };
  const load = async (
    instance: string,
    path: string,
    state: Omit<State, 'options' | 'userQueries'>
  ) => {
    const shared: State = { frameOrigins: [], ...state, options: [], userQueries: [] };
    (globalThis as unknown as { __rootConfined: State }).__rootConfined = shared;
    const { loader } = await importWithStubs<{
      loader: (args: {
        request: Request;
        url: URL;
        context: RouterContextProvider;
      }) => Promise<unknown>;
    }>(new URL(`../../app/root.server.ts?${instance}`, import.meta.url), {
      '@classmoji/auth/server': stubModule(`${FRAME_COOKIE_STUB}
export const getAuthSession = async (_request, options) => {
  const s = globalThis.__rootConfined;
  s.options.push(options ?? null);
  if (s.confinedTo && !options?.allowConfined) return null;
  return {
    userId: 'learner',
    session: {},
    confined: s.confinedTo
      ? {
          classroomId: s.confinedTo,
          frameOrigins: s.frameOrigins,
          linksStayInFrame: s.linksStayInFrame === true,
        }
      : null,
  };
};`),
      '@classmoji/database': stubModule(`
export const GIT_IDENTITY = { accounts: true };
const prisma = {
  slide: {
    findUnique: async () => ({
      is_public: false,
      is_draft: false,
      classroom_id: globalThis.__rootConfined.slideClassroom,
    }),
  },
  user: {
    findUnique: async (args) => {
      globalThis.__rootConfined.userQueries.push(args);
      return { id: 'learner', name: 'Lee Learner', image: null, email: 'lee@example.com', accounts: [], classroom_memberships: [] };
    },
  },
};
export default () => prisma;
`),
    });
    const context = new RouterContextProvider();
    const result = await loader({ ...routerArgs(`http://localhost${path}`), context }).catch(
      (thrown: unknown) => thrown
    );
    return { result, state: shared, frameAncestors: context.get(frameAncestorsContext) };
  };

  test('on a slide of its own classroom: a narrow user, its STUDENT rows there only', async () => {
    const { result, state } = await load('confinedOwn', `/${SLIDE}`, {
      slideClassroom: 'class-x',
      confinedTo: 'class-x',
    });
    expect(state.options[0]).toEqual({ allowConfined: true });
    const query = state.userQueries[0] as {
      select: Record<string, unknown> & {
        classroom_memberships: { where: Record<string, unknown> };
      };
    };
    expect(Object.keys(query.select).sort()).toEqual([
      'classroom_memberships',
      'id',
      'image',
      'name',
    ]);
    expect(query.select.classroom_memberships.where).toEqual({
      classroom_id: 'class-x',
      role: 'STUDENT',
    });
    expect((result as { user: { login: unknown } }).user.login).toBeNull();
  });

  test("on another classroom's slide it is no session: the sign-in redirect", async () => {
    const { result, state } = await load('confinedOther', `/${SLIDE}`, {
      slideClassroom: 'class-y',
      confinedTo: 'class-x',
    });
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(state.userQueries).toEqual([]);
  });

  test('off a slide route it is not admitted at all', async () => {
    const { result, state } = await load('confinedElsewhere', '/class-x/new', {
      slideClassroom: 'class-x',
      confinedTo: 'class-x',
    });
    expect(state.options[0]).toEqual({ allowConfined: false });
    expect((result as Response).status).toBe(302);
  });

  test('a full session on a slide route reads the full user, as before', async () => {
    const { state } = await load('fullOnSlide', `/${SLIDE}`, {
      slideClassroom: 'class-y',
      confinedTo: null,
    });
    expect((state.userQueries[0] as { include?: unknown }).include).toBeTruthy();
  });

  test.describe('frame-ancestors', () => {
    const COURSERA = ['https://www.coursera.org', 'https://d10o6em2qtnr4q.cloudfront.net'];
    const saved = {
      WEBAPP_URL: process.env.WEBAPP_URL,
      PAGES_URL: process.env.PAGES_URL,
      SLIDES_URL: process.env.SLIDES_URL,
    };
    test.beforeAll(() => {
      process.env.WEBAPP_URL = 'https://app.classmoji.example';
      process.env.PAGES_URL = 'https://pages.classmoji.example';
      process.env.SLIDES_URL = 'https://slides.classmoji.example';
    });
    test.afterAll(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    test("a deck of its own classroom: its platform's origins, with our hosts", async () => {
      const { frameAncestors } = await load('frameOwn', `/${SLIDE}`, {
        slideClassroom: 'class-x',
        confinedTo: 'class-x',
        frameOrigins: COURSERA,
      });
      expect(frameAncestors).toEqual([
        "'self'",
        'https://app.classmoji.example',
        'https://pages.classmoji.example',
        'https://slides.classmoji.example',
        ...COURSERA,
      ]);
    });

    test("another classroom's deck, or a full session: framing left as it is", async () => {
      const other = await load('frameOther', `/${SLIDE}`, {
        slideClassroom: 'class-y',
        confinedTo: 'class-x',
        frameOrigins: COURSERA,
      });
      expect(other.frameAncestors).toBeNull();
      const full = await load('frameFull', `/${SLIDE}`, {
        slideClassroom: 'class-x',
        confinedTo: null,
      });
      expect(full.frameAncestors).toBeNull();
    });
  });

  test.describe('links kept in the frame', () => {
    const CANVAS = ['https://school.instructure.com'];
    const saved = {
      WEBAPP_URL: process.env.WEBAPP_URL,
      PAGES_URL: process.env.PAGES_URL,
      SLIDES_URL: process.env.SLIDES_URL,
    };
    test.beforeAll(() => {
      process.env.WEBAPP_URL = 'https://app.classmoji.example';
      process.env.PAGES_URL = 'https://pages.classmoji.example';
      process.env.SLIDES_URL = 'https://slides.classmoji.example';
    });
    test.afterAll(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    test('a Canvas session on its own deck: our hosts', async () => {
      const { result } = await load('keepOwn', `/${SLIDE}`, {
        slideClassroom: 'class-x',
        confinedTo: 'class-x',
        frameOrigins: CANVAS,
        linksStayInFrame: true,
      });
      expect((result as { keepInFrame: unknown }).keepInFrame).toEqual([
        'https://app.classmoji.example',
        'https://pages.classmoji.example',
        'https://slides.classmoji.example',
      ]);
    });

    test('a session whose links open as written, or a full session: nothing kept', async () => {
      const coursera = await load('keepCoursera', `/${SLIDE}`, {
        slideClassroom: 'class-x',
        confinedTo: 'class-x',
        frameOrigins: ['https://www.coursera.org'],
        linksStayInFrame: false,
      });
      expect((coursera.result as { keepInFrame: unknown }).keepInFrame).toBeNull();
      const full = await load('keepFull', `/${SLIDE}`, {
        slideClassroom: 'class-x',
        confinedTo: null,
      });
      expect((full.result as { keepInFrame: unknown }).keepInFrame).toBeNull();
    });
  });
});

// MUTATION: drop frameCookieMiddleware from the root middleware → this fails.
test('every response goes through the frame cookie expiry (frameCookieMiddleware)', async () => {
  const { middleware } = await importWithStubs<{
    middleware: ((
      args: { request: Request },
      next: () => Promise<Response>
    ) => Promise<Response>)[];
  }>(new URL('../../app/root.server.ts?frame-cookie', import.meta.url), {
    '@classmoji/auth/server': stubModule(`
export const getAuthSession = async () => null;
export const frameCookieMiddleware = async ({ request }, next) => {
  const response = await next();
  response.headers.set('x-frame-cookie-checked', new URL(request.url).pathname);
  return response;
};`),
    '@classmoji/database': stubModule('export const GIT_IDENTITY = {}; export default () => ({});'),
  });
  const request = new Request('http://localhost/deck-1');
  const run = (index: number): Promise<Response> =>
    index === middleware.length
      ? Promise.resolve(new Response('deck'))
      : middleware[index]!({ request }, () => run(index + 1));
  expect((await run(0)).headers.get('x-frame-cookie-checked')).toBe('/deck-1');
});

// MUTATION: drop `middleware` from root.tsx's re-export → React Router runs none; this fails.
test('root.tsx hands React Router the root middleware', () => {
  const root = readFileSync(new URL('../../app/root.tsx', import.meta.url), 'utf-8');
  expect(root).toMatch(/^export \{[^}]*\bmiddleware\b[^}]*\} from '\.\/root\.server';$/m);
});
