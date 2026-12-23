import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The root loader for a confined launch session (an LMS learner's session,
 * held to one classroom as STUDENT):
 *
 *   - it reads the session with `allowConfined` and never calls better-auth's
 *     own read for it;
 *   - the user is id, name and image (no email, school id, role,
 *     subscription or git identity), and no user row is loaded; the account
 *     comes only masked, from `launchAccountView` for the session's own user;
 *   - only that classroom is listed, from its STUDENT membership: a membership
 *     in another classroom (staff there included) is never listed;
 *   - no setup redirect: no email and no git account still reach the page;
 *   - `/` and the class picker send it to its classroom; every page outside
 *     its classroom's student side and the LTI screens answers "Open this
 *     class from your LMS, or sign in.";
 *   - Ask Moji follows its own classroom's switch, never another's;
 *     `embedded` follows the link, and `confined` turns the account tours off.
 *
 * The membership query is answered from rows filtered by the query's own
 * `where`, so the assertions hold for what the query would return.
 */

type Row = Record<string, unknown>;

const CONFINED_MESSAGE = 'Open this class from your LMS, or sign in.';

const classroomRow = (id: string, slug: string, provider: 'GITHUB' | 'GITLAB' = 'GITHUB') => ({
  id,
  slug,
  name: `Class ${slug}`,
  status: 'ACTIVE',
  join_code: 'SECRET-JOIN',
  plan_owner_id: 'owner-1',
  created_by: 'owner-1',
  git_organization: {
    id: `org-${id}`,
    provider,
    provider_id: '77',
    login: `org-${slug}`,
    base_url: null,
  },
  settings: { quizzes_enabled: true, theme: null },
});

// The learner's memberships: STUDENT in X, and (to prove nothing leaks) rows in Y.
const MEMBERSHIPS = [
  {
    id: 'mem-x',
    classroom_id: 'class-x',
    user_id: 'learner-1',
    role: 'STUDENT',
    has_accepted_invite: true,
    is_test_student: false,
    classroom: classroomRow('class-x', 'course-x'),
  },
  {
    id: 'mem-y-student',
    classroom_id: 'class-y',
    user_id: 'learner-1',
    role: 'STUDENT',
    has_accepted_invite: true,
    is_test_student: false,
    classroom: classroomRow('class-y', 'course-y'),
  },
  {
    id: 'mem-y-owner',
    classroom_id: 'class-y',
    user_id: 'learner-1',
    role: 'OWNER',
    has_accepted_invite: true,
    is_test_student: false,
    classroom: classroomRow('class-y', 'course-y'),
  },
];

const applySelect = (row: Row, select: Row): Row => {
  const out: Row = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    if (spec === true) out[key] = row[key];
    else if (typeof spec === 'object' && 'omit' in (spec as Row)) {
      const { omit, include } = spec as { omit: Row; include: Row };
      const value = { ...(row[key] as Row) };
      for (const k of Object.keys(omit)) delete value[k];
      for (const [k, inc] of Object.entries(include)) {
        value[k] = (inc as { select?: Row }).select
          ? applySelect((row[key] as Row)[k] as Row, (inc as { select: Row }).select)
          : (row[key] as Row)[k];
      }
      out[key] = value;
    } else out[key] = applySelect(row[key] as Row, (spec as { select: Row }).select);
  }
  return out;
};

const membershipFindFirst = vi.fn(async ({ where, select }: { where: Row; select: Row }) => {
  const row = MEMBERSHIPS.find(m =>
    Object.entries(where).every(([key, value]) => (m as Row)[key] === value)
  );
  return row ? applySelect(row as Row, select) : null;
});
const userFindUnique = vi.fn();
const getAuthSessionMock = vi.fn();
const getSessionMock = vi.fn();
const askMojiAvailableMock = vi.fn();
const launchAccountViewMock = vi.fn();

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
    account: { count: async () => 0 },
    classroomMembership: { findFirst: (q: never) => membershipFindFirst(q) },
  }),
}));

const frameCookieMock = vi.fn(async (_args: { request: Request }, next: () => Promise<unknown>) =>
  next()
);
const inLaunchFrameMock = vi.fn(async (_request: Request) => false);
vi.mock('@classmoji/auth/server', () => ({
  inLaunchFrame: (request: Request) => inLaunchFrameMock(request),
  auth: { api: { getSession: (...a: unknown[]) => getSessionMock(...a) } },
  getAuthSession: (...a: unknown[]) => getAuthSessionMock(...a),
  frameCookieMiddleware: (args: { request: Request }, next: () => Promise<unknown>) =>
    frameCookieMock(args, next),
}));

vi.mock('@classmoji/auth/secret', () => ({ COOKIE_DOMAIN: null }));

vi.mock('@classmoji/services', async () => ({
  GitHubProvider: { getUserOctokit: vi.fn() },
  ClassmojiService: {
    entitlement: {
      isQuizRuntimeConfigured: (await import('@classmoji/services/trigger-config'))
        .isTriggerConfigured,
    },
    subscription: { getCurrent: vi.fn(async () => ({ tier: 'PRO' })) },
    askMojiSession: { askMojiAvailable: (...a: unknown[]) => askMojiAvailableMock(...a) },
    ltiPairing: { launchAccountView: (...a: unknown[]) => launchAccountViewMock(...a) },
  },
}));

vi.mock('@classmoji/ui-components', () => ({
  CalloutProvider: () => null,
  CalloutSlot: () => null,
}));
vi.mock('~/components/features/operations/OperationProgress', () => ({ default: () => null }));
vi.mock('~/components/ErrorBoundary', () => ({ default: () => null }));
vi.mock('~/components/features/onboarding', () => ({
  OnboardingTour: () => null,
  InClassroomTour: () => null,
}));
vi.mock('~/components/features/admin/ImpersonationBanner', () => ({ default: () => null }));
vi.mock('~/components/layout/NavigationProgress', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useNotifiedFetcher: vi.fn(), useDarkMode: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/utils/sentry.client', () => ({ captureRouteError: vi.fn(), setSentryUser: vi.fn() }));

const { loader, confinedPathRule } = await import('../root.tsx');
const { routerArgs } = await import('./support/routerUrl.ts');

const confinedRead = ({
  embedded = false,
  linksStayInFrame = true,
  frameResizeOrigins = [] as string[],
}: { embedded?: boolean; linksStayInFrame?: boolean; frameResizeOrigins?: string[] } = {}) => ({
  userId: 'learner-1',
  token: null,
  userLogin: '',
  session: {
    session: { id: 'sess-lti', userId: 'learner-1', lti_classroom_id: 'class-x' },
    // getAuthSession hands a confined session's user out redacted already.
    user: { id: 'learner-1', name: 'Ada Lovelace', image: 'https://img.example/ada.png' },
  },
  confined: {
    sessionId: 'sess-lti',
    userId: 'learner-1',
    classroomId: 'class-x',
    classroomSlug: 'course-x',
    courseLinkId: 'link-1',
    userKey: 'lms-user-1',
    embedded,
    linksStayInFrame,
    frameResizeOrigins,
  },
});

const load = (path: string) =>
  loader(routerArgs(`http://localhost${path}`) as unknown as Parameters<typeof loader>[0]);

/** What a thrown Response (redirect or refusal) carries. */
const thrown = async (path: string) => {
  try {
    await load(path);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error(`expected ${path} to throw a Response`);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('SENTRY_DSN', '');
  getAuthSessionMock.mockResolvedValue(confinedRead());
  askMojiAvailableMock.mockResolvedValue({ available: true });
  launchAccountViewMock.mockResolvedValue({ launchOnly: false, masked: 'ad…@example.edu' });
});

describe('root loader, a launch session that has ended', () => {
  const to = async (path: string) => {
    const answer = await load(path);
    return answer instanceof Response ? answer.headers.get('Location') : null;
  };
  beforeEach(() => {
    getAuthSessionMock.mockResolvedValue(null);
    getSessionMock.mockResolvedValue(null);
  });

  it('inside the LMS page: every page says to open the class again there', async () => {
    inLaunchFrameMock.mockResolvedValue(true);
    for (const path of ['/student/course-x/dashboard', '/select-organization', '/']) {
      expect(await to(path)).toBe('/lti/notice?reason=launch_ended');
    }
    // The notice itself, and the other LTI screens, open.
    expect(await to('/lti/notice?reason=launch_ended')).toBeNull();
  });

  it('anywhere else: the sign-in page, as for anyone signed out', async () => {
    inLaunchFrameMock.mockResolvedValue(false);
    expect(await to('/student/course-x/dashboard')).toBe('/');
    expect(await to('/')).toBeNull();
  });
});

describe('root loader, confined launch session', () => {
  it('reads the session with allowConfined, and not through better-auth again', async () => {
    await load('/student/course-x/dashboard');
    expect(getAuthSessionMock).toHaveBeenCalledWith(expect.any(Request), { allowConfined: true });
    expect(getSessionMock).not.toHaveBeenCalled();
  });

  it('hands out the user as id, name and image only, with no user row read', async () => {
    const data = (await load('/student/course-x/dashboard')) as Row;
    const user = data.user as Row;

    expect(Object.keys(user).sort()).toEqual(
      [
        'avatar_url',
        'classroom_memberships',
        'has_github',
        'has_gitlab',
        'has_password',
        'id',
        'image',
        'login',
        'logins',
        'memberships',
        'name',
        'provider',
      ].sort()
    );
    expect(user).toMatchObject({
      id: 'learner-1',
      name: 'Ada Lovelace',
      login: null,
      has_github: false,
      has_gitlab: false,
    });
    expect(userFindUnique).not.toHaveBeenCalled();
    const json = JSON.stringify(data);
    for (const field of ['email', 'school_id', 'subscription', 'accounts', 'emailVerified']) {
      expect(json).not.toContain(`"${field}"`);
    }
    expect(json).not.toContain('SECRET-JOIN');
    expect(data.session).toEqual({
      session: { id: 'sess-lti', impersonatedBy: undefined },
      user: { name: 'Ada Lovelace', email: undefined },
    });
  });

  it("names the session's own account, masked, for the launch chrome", async () => {
    const data = (await load('/student/course-x/dashboard')) as Row;
    expect(launchAccountViewMock).toHaveBeenCalledWith('learner-1');
    expect(data.launchAccount).toEqual({ launchOnly: false, masked: 'ad…@example.edu' });
  });

  it("lists only its own classroom's STUDENT membership, never classroom Y's", async () => {
    const data = (await load('/student/course-x/dashboard')) as Row;

    expect(membershipFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { classroom_id: 'class-x', user_id: 'learner-1', role: 'STUDENT' },
      })
    );
    const memberships = data.memberships as Array<Row & { organization: Row }>;
    expect(memberships.map(m => m.id)).toEqual(['mem-x']);
    expect(memberships[0].organization).toMatchObject({ slug: 'course-x', login: 'course-x' });
    expect((data.organizations as Row[]).map(o => o.slug)).toEqual(['course-x']);
    expect(JSON.stringify(data)).not.toContain('course-y');
  });

  it('sends no setup redirect for an account with no email and no git account', async () => {
    const data = await load('/student/course-x/quizzes/q-1');
    expect(data).not.toBeInstanceOf(Response);
  });

  it('asks about Ask Moji for its own classroom only', async () => {
    const data = (await load('/student/course-x/dashboard')) as Row;
    expect(askMojiAvailableMock).toHaveBeenCalledTimes(1);
    expect(askMojiAvailableMock).toHaveBeenCalledWith({ classroomId: 'class-x' });
    expect(data.askMoji).toMatchObject({ available: true, courseName: 'Class course-x' });
  });

  it('shows no Ask Moji where its classroom has none', async () => {
    askMojiAvailableMock.mockResolvedValue({ available: false });
    const data = (await load('/student/course-x/dashboard')) as Row;
    expect(data.askMoji).toMatchObject({ available: false });
  });

  it('says whether the course link frames Classmoji, and that the session is confined', async () => {
    const plain = (await load('/student/course-x/dashboard')) as Row;
    expect(plain.embedded).toBe(false);
    expect(plain.confined).toBe(true);
    // Our own hosts, whose links a partitioned (Canvas) frame keeps in it.
    expect(plain.keepInFrame).toEqual(
      [process.env.WEBAPP_URL, process.env.PAGES_URL, process.env.SLIDES_URL]
        .filter(Boolean)
        .map(url => new URL(url!).origin)
    );
    // A Coursera session's new tabs keep it: nothing kept in the frame.
    getAuthSessionMock.mockResolvedValue(confinedRead({ linksStayInFrame: false }));
    expect(((await load('/student/course-x/dashboard')) as Row).keepInFrame).toBeNull();
    getAuthSessionMock.mockResolvedValue(confinedRead({ embedded: true }));
    expect(((await load('/student/course-x/dashboard')) as Row).embedded).toBe(true);
  });

  // MUTATION: hand out the origins without the course link framing Classmoji,
  // or hand out an empty list → this fails.
  it("names the origins to tell the frame's height only for a framing course link on Canvas", async () => {
    const CANVAS = ['https://school-a.instructure.com'];
    getAuthSessionMock.mockResolvedValue(
      confinedRead({ embedded: true, frameResizeOrigins: CANVAS })
    );
    expect(((await load('/student/course-x/dashboard')) as Row).frameResize).toEqual(CANVAS);
    // Not framing Classmoji (a new tab's launch), or a platform with no such message.
    getAuthSessionMock.mockResolvedValue(confinedRead({ frameResizeOrigins: CANVAS }));
    expect(((await load('/student/course-x/dashboard')) as Row).frameResize).toBeNull();
    getAuthSessionMock.mockResolvedValue(confinedRead({ embedded: true }));
    expect(((await load('/student/course-x/dashboard')) as Row).frameResize).toBeNull();
  });

  it.each(['/', '/select-organization', '/select-organization?invite=tok'])(
    'sends %s to its own classroom',
    async path => {
      const response = await thrown(path);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/student/course-x');
    }
  );

  it.each([
    '/settings',
    '/settings/notifications',
    '/registration',
    '/create-classroom',
    '/import-classroom',
    '/feedback',
    '/join/abc123',
    '/oauth/consent',
    '/admin/course-x/dashboard',
    '/teacher/course-x/dashboard',
    '/student/course-y/dashboard',
    '/student/course-x-other/dashboard',
  ])('refuses %s with the LMS message', async path => {
    const response = await thrown(path);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(CONFINED_MESSAGE);
  });

  it('refuses a session whose STUDENT membership is gone', async () => {
    getAuthSessionMock.mockResolvedValue({
      ...confinedRead(),
      confined: { ...confinedRead().confined, classroomId: 'class-gone' },
    });
    const response = await thrown('/student/course-x/dashboard');
    expect(response.status).toBe(403);
  });

  it('serves the LTI screens and sign-out', async () => {
    expect(await load('/lti/notice?reason=expired')).not.toBeInstanceOf(Response);
    expect(await load('/logout')).not.toBeInstanceOf(Response);
  });
});

describe('confinedPathRule', () => {
  it('anchors the classroom on a whole path segment', () => {
    expect(confinedPathRule('/student/course-x', 'course-x')).toBe('allowed');
    expect(confinedPathRule('/student/course-x/assignments', 'course-x')).toBe('allowed');
    expect(confinedPathRule('/student/course-xy', 'course-x')).toBe('refused');
    expect(confinedPathRule('/ltix', 'course-x')).toBe('refused');
  });
});

describe('root loader, LTI screens without a session', () => {
  it('leaves /lti pages to their own session reads', async () => {
    getAuthSessionMock.mockResolvedValue(null);
    expect(await load('/lti/notice?reason=expired')).toMatchObject({ user: null });
  });
});

describe('frame-ancestors', () => {
  const COURSERA = ['https://www.coursera.org', 'https://d10o6em2qtnr4q.cloudfront.net'];
  const courseraRead = () => ({
    ...confinedRead({ embedded: true }),
    confined: { ...confinedRead({ embedded: true }).confined, frameOrigins: COURSERA },
  });

  /** The response the root middleware sends for `path`, after the loader ran in its context. */
  const respond = async (path: string) => {
    const { RouterContextProvider } = await import('react-router');
    const { frameAncestorsMiddleware } = await import('../utils/frameAncestors.server.ts');
    const context = new RouterContextProvider();
    const args = { ...routerArgs(`http://localhost${path}`), context };
    const next = async () => {
      try {
        await loader(args as unknown as Parameters<typeof loader>[0]);
        return new Response('page');
      } catch (error) {
        if (error instanceof Response) return error;
        throw error;
      }
    };
    return (await frameAncestorsMiddleware(
      { ...args, params: {}, pattern: '' } as never,
      next as never
    )) as Response;
  };
  const policy = (res: Response) => res.headers.get('Content-Security-Policy');

  beforeEach(() => {
    vi.stubEnv('WEBAPP_URL', 'https://app.classmoji.example');
    vi.stubEnv('PAGES_URL', 'https://pages.classmoji.example');
    vi.stubEnv('SLIDES_URL', 'https://slides.classmoji.example');
  });

  it("lets its course link's platform frame its own classroom's student pages, with our hosts", async () => {
    getAuthSessionMock.mockResolvedValue(courseraRead());
    const res = await respond('/student/course-x/pages/p-1');
    expect(policy(res)).toBe(
      "frame-ancestors 'self' https://app.classmoji.example https://pages.classmoji.example " +
        'https://slides.classmoji.example https://www.coursera.org https://d10o6em2qtnr4q.cloudfront.net'
    );
    expect(res.headers.has('X-Frame-Options')).toBe(false);
  });

  it('lists only our own hosts for a platform that names no origins', async () => {
    getAuthSessionMock.mockResolvedValue({
      ...confinedRead(),
      confined: { ...confinedRead().confined, frameOrigins: [] },
    });
    expect(policy(await respond('/student/course-x'))).toBe(
      "frame-ancestors 'self' https://app.classmoji.example https://pages.classmoji.example " +
        'https://slides.classmoji.example'
    );
  });

  it.each([
    '/student/course-y/dashboard',
    '/admin/course-x/dashboard',
    '/lti/notice?reason=expired',
    '/logout',
  ])("answers %s 'none' for a confined session", async path => {
    getAuthSessionMock.mockResolvedValue(courseraRead());
    const res = await respond(path);
    expect(policy(res)).toBe("frame-ancestors 'none'");
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it("answers 'none' with no session", async () => {
    getAuthSessionMock.mockResolvedValue(null);
    const res = await respond('/lti/notice?reason=expired');
    expect(policy(res)).toBe("frame-ancestors 'none'");
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('never lists a platform for a full session, whatever its read carries', async () => {
    getAuthSessionMock.mockResolvedValue({ ...courseraRead(), confined: null });
    getSessionMock.mockResolvedValue(null);
    userFindUnique.mockResolvedValue(null);
    const res = await respond('/student/course-x/pages/p-1');
    expect(policy(res)).toBe("frame-ancestors 'none'");
  });

  it('keeps a frame-ancestors its route named (the Ask Moji embed)', async () => {
    const { frameAncestorsMiddleware } = await import('../utils/frameAncestors.server.ts');
    const { RouterContextProvider } = await import('react-router');
    const own = 'frame-ancestors https://pages.classmoji.example';
    const res = (await frameAncestorsMiddleware(
      {
        ...routerArgs('http://localhost/ask-moji/c/embed'),
        context: new RouterContextProvider(),
        params: {},
      } as never,
      (async () => new Response('x', { headers: { 'Content-Security-Policy': own } })) as never
    )) as Response;
    expect(policy(res)).toBe(own);
    expect(res.headers.has('X-Frame-Options')).toBe(false);
  });
});

describe('root middleware', () => {
  it('runs the frame-ancestors middleware on every response', async () => {
    const root = await import('../root.tsx');
    const { frameAncestorsMiddleware } = await import('../utils/frameAncestors.server.ts');
    expect(root.middleware).toContain(frameAncestorsMiddleware);
  });

  // MUTATION: drop frameCookieMiddleware from the root middleware → this fails.
  it('runs every response through the frame cookie expiry (frameCookieMiddleware)', async () => {
    const root = await import('../root.tsx');
    const { RouterContextProvider } = await import('react-router');
    const request = new Request('http://localhost/student/x');
    const page = new Response('page');
    const marked = new Response('page', { headers: { 'set-cookie': 'frame=; Max-Age=0' } });
    frameCookieMock.mockImplementationOnce(async ({ request: seen }, next) => {
      expect(seen).toBe(request);
      expect(await next()).toBe(page);
      return marked;
    });
    const run = (index: number): Promise<Response> =>
      index === root.middleware.length
        ? Promise.resolve(page)
        : (
            root.middleware[index] as never as (
              a: unknown,
              n: () => Promise<Response>
            ) => Promise<Response>
          )({ request, context: new RouterContextProvider(), params: {} }, () => run(index + 1));
    const res = await run(0);
    expect(frameCookieMock).toHaveBeenCalledTimes(1);
    expect(res.headers.get('set-cookie')).toBe('frame=; Max-Age=0');
  });
});
