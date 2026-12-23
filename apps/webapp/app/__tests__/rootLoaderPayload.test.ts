import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * What the root loader returns on every document load and revalidation: the
 * fields the client reads.
 *
 *   - Each membership: `id`, `role` and its classroom.
 *   - A classroom's git organization: `id`, `provider`, `provider_id`, `login`,
 *     and `base_url` (a self-managed Gitlab's host, which its links need).
 *   - `session`: the session id and `impersonatedBy`, and the user's name and
 *     email (what the impersonation banner reads).
 *   - The top-level keys the app reads, and no others.
 *
 * Prisma is stubbed with a findUnique that applies the query's own
 * include/select to full rows, so the assertions hold for what the query
 * would really return rather than for whatever the stub hands back.
 */

type Row = Record<string, unknown>;

/** Applies a Prisma-style `select` or `include` to a full row. */
const project = (row: Row, query: { select?: Row; include?: Row }): Row => {
  const relations = new Set([
    'accounts',
    'classroom_memberships',
    'classroom',
    'git_organization',
    'settings',
  ]);
  const out: Row = {};
  if (query.select) {
    for (const [key, spec] of Object.entries(query.select)) {
      if (!spec) continue;
      out[key] = spec === true ? row[key] : applyNested(row[key], spec as Row);
    }
    return out;
  }
  for (const [key, value] of Object.entries(row)) {
    if (!relations.has(key)) out[key] = value;
  }
  for (const [key, spec] of Object.entries(query.include ?? {})) {
    if (!spec) continue;
    out[key] = spec === true ? row[key] : applyNested(row[key], spec as Row);
  }
  return out;
};

const applyNested = (value: unknown, spec: Row): unknown => {
  if (Array.isArray(value)) return value.map(v => project(v as Row, spec));
  if (value && typeof value === 'object') return project(value as Row, spec);
  return value;
};

const GIT_ORG_ROW = {
  id: 'org-1',
  provider: 'GITHUB',
  provider_id: '4242',
  login: 'test-org',
  base_url: null,
  github_installation_id: '999',
  access_token: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
};

const CLASSROOM_ROW = {
  id: 'class-1',
  slug: 'test-class',
  name: 'Test Class',
  git_org_id: 'org-1',
  status: 'ACTIVE',
  is_example: false,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-02T00:00:00Z'),
  git_organization: GIT_ORG_ROW,
  settings: {
    quizzes_enabled: true,
    slides_enabled: true,
    show_modules: true,
    show_pages: true,
    show_repos: true,
    theme: null,
    updated_at: new Date('2026-01-03T00:00:00Z'),
  },
};

const USER_ROW = {
  id: 'user-1',
  name: 'Student Name',
  email: 'student@example.edu',
  emailVerified: true,
  // Git identity lives on the Github account, not the user row.
  accounts: [
    {
      provider_id: 'github',
      account_id: '1001',
      username: 'student-login',
      image: null,
      email: null,
      access_token: 'gho_secret',
    },
  ],
  classroom_memberships: [
    {
      id: 'mem-1',
      classroom_id: 'class-1',
      user_id: 'user-1',
      role: 'STUDENT',
      is_grader: false,
      has_accepted_invite: true,
      comment: null,
      letter_grade: null,
      pin_order: null,
      tour_completed_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
      classroom: CLASSROOM_ROW,
    },
  ],
};

const authSession = ({ impersonatedBy }: { impersonatedBy?: string } = {}) => ({
  session: {
    id: 'sess-1',
    userId: 'user-1',
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    ...(impersonatedBy ? { impersonatedBy } : {}),
  },
  user: { id: 'user-1', name: 'Student Name', email: 'student@example.edu' },
});

const findUniqueMock = vi.fn();
const getAuthSessionMock = vi.fn();
const getSessionMock = vi.fn();

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => ({
    user: { findUnique: (...a: unknown[]) => findUniqueMock(...a) },
    // Password (credential) accounts, for has_password.
    account: { count: async () => 0 },
  }),
}));

vi.mock('@classmoji/auth/server', () => ({
  auth: { api: { getSession: (...a: unknown[]) => getSessionMock(...a) } },
  getAuthSession: (...a: unknown[]) => getAuthSessionMock(...a),
}));

vi.mock('@classmoji/auth/secret', () => ({ COOKIE_DOMAIN: null }));

const askMojiAvailableMock = vi.fn(async (..._a: unknown[]) => ({ available: true }));

vi.mock('@classmoji/services', async () => ({
  GitHubProvider: { getUserOctokit: vi.fn() },
  ClassmojiService: {
    // The services barrel is mocked whole (it pulls in the database and every
    // provider). The quiz runtime answer is the real rule, from the subpath that
    // carries it alone, so the env cases below test it rather than a copy.
    entitlement: {
      isQuizRuntimeConfigured: (await import('@classmoji/services/trigger-config'))
        .isTriggerConfigured,
    },
    subscription: { getCurrent: vi.fn(async () => null) },
    askMojiSession: {
      askMojiAvailable: (...a: unknown[]) => askMojiAvailableMock(...a),
    },
  },
}));

// The component tree root.tsx renders; none of it runs in a loader test.
vi.mock('@classmoji/ui-components', () => ({
  CalloutProvider: () => null,
  CalloutSlot: () => null,
}));
vi.mock('~/components/features/operations/OperationProgress', () => ({ default: () => null }));
vi.mock('~/components/ErrorBoundary', () => ({ default: () => null }));
// The root reads only the pure path check and lazy-loads AskMojiRoot (never
// rendered here), so nothing of Ask Moji's panel needs mocking.
vi.mock('~/components/features/onboarding', () => ({
  OnboardingTour: () => null,
  InClassroomTour: () => null,
}));
vi.mock('~/components/features/admin/ImpersonationBanner', () => ({ default: () => null }));
vi.mock('~/components/layout/NavigationProgress', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useNotifiedFetcher: vi.fn(), useDarkMode: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/utils/sentry.client', () => ({ captureRouteError: vi.fn(), setSentryUser: vi.fn() }));

const { loader } = await import('../root.tsx');
const { routerArgs, routerUrl } = await import('./support/routerUrl.ts');

const load = async (path: string) =>
  (await loader(
    routerArgs(`http://localhost${path}`) as unknown as Parameters<typeof loader>[0]
  )) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('SENTRY_DSN', '');
  // Quizzes off unless a case turns them on, whatever the developer's shell has.
  vi.stubEnv('TRIGGER_SECRET_KEY', '');
  vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
  findUniqueMock.mockImplementation(async (query: { include?: Row; select?: Row }) =>
    project(USER_ROW, query)
  );
  getAuthSessionMock.mockResolvedValue({
    userId: 'user-1',
    token: 'ghu_token',
    userLogin: 'student-login',
    session: authSession(),
  });
  getSessionMock.mockResolvedValue(authSession());
});

describe('root loader payload', () => {
  it('selects the membership and git organization fields the client reads', async () => {
    await load('/student/test-class/dashboard');

    const { include } = findUniqueMock.mock.calls[0][0];
    const membershipSelect = include.classroom_memberships.select;
    expect(Object.keys(membershipSelect).sort()).toEqual([
      'classroom',
      'has_accepted_invite',
      'id',
      'is_test_student',
      'role',
    ]);
    expect(membershipSelect.classroom.include.git_organization).toEqual({
      select: { id: true, provider: true, provider_id: true, login: true, base_url: true },
    });
  });

  it('returns memberships, classrooms and organizations as the client reads them', async () => {
    const data = await load('/student/test-class/dashboard');

    const [membership] = data.memberships as Array<Row & { organization: Row }>;
    expect(Object.keys(membership).sort()).toEqual([
      'classroom',
      'has_accepted_invite',
      'id',
      'is_test_student',
      'organization',
      'role',
    ]);
    expect(membership).toMatchObject({ id: 'mem-1', role: 'STUDENT', has_accepted_invite: true });
    expect(membership.organization).toMatchObject({
      id: 'class-1',
      slug: 'test-class',
      login: 'test-class',
      avatar_url: 'https://avatars.githubusercontent.com/u/4242?v=4',
    });
    expect(membership.organization.git_organization).toEqual({
      id: 'org-1',
      provider: 'GITHUB',
      provider_id: '4242',
      login: 'test-org',
      base_url: null,
    });
    expect((membership.organization.settings as Row).updated_at).toBeInstanceOf(Date);
    expect(membership.organization.updated_at).toBeInstanceOf(Date);

    const [organization] = data.organizations as Row[];
    expect(organization.git_organization).toEqual(membership.organization.git_organization);
  });

  it('returns the git identity from the accounts, without the account rows', async () => {
    const data = await load('/student/test-class/dashboard');
    const user = data.user as Row;

    expect(user).toMatchObject({
      login: 'student-login',
      logins: { GITHUB: 'student-login', GITLAB: null },
      has_github: true,
      has_gitlab: false,
      has_password: false,
      provider: 'GITHUB',
    });
    expect(user).not.toHaveProperty('accounts');
    expect(JSON.stringify(data)).not.toMatch(/gho_secret/);
    expect(data.gitMode).toBe('GITHUB');
  });

  it('lets an email-only student into a class whose students need no git account, and nowhere else', async () => {
    const noGitClass = {
      ...CLASSROOM_ROW,
      id: 'class-nogit',
      slug: 'nogit-class',
      students_use_git: false,
    };
    const row = (id: string, role: string, classroom: Row) => ({
      ...USER_ROW.classroom_memberships[0],
      id,
      role,
      classroom_id: classroom.id,
      classroom,
    });
    const asUser = (memberships: Row[]) =>
      findUniqueMock.mockImplementation(async (query: { include?: Row; select?: Row }) =>
        project({ ...USER_ROW, accounts: [], classroom_memberships: memberships }, query)
      );

    asUser([row('mem-1', 'STUDENT', CLASSROOM_ROW), row('mem-2', 'STUDENT', noGitClass)]);
    expect(await load('/student/nogit-class/dashboard')).not.toBeInstanceOf(Response);
    // A class whose students use git still asks for the account.
    const elsewhere = await load('/student/test-class/dashboard');
    expect(elsewhere).toBeInstanceOf(Response);
    expect((elsewhere as unknown as Response).headers.get('Location')).toBe('/select-organization');

    // They approve an AI client's connection like anyone.
    expect(await load('/oauth/consent')).not.toBeInstanceOf(Response);

    // Staff of the class connect git as in every class.
    asUser([row('mem-2', 'STUDENT', noGitClass), row('mem-3', 'ASSISTANT', noGitClass)]);
    expect(await load('/assistant/nogit-class/dashboard')).toBeInstanceOf(Response);

    // An account with no such class is still asked for git before it connects one.
    asUser([row('mem-1', 'STUDENT', CLASSROOM_ROW)]);
    expect(await load('/oauth/consent')).toBeInstanceOf(Response);
  });

  it('returns the session fields the impersonation banner reads', async () => {
    const data = await load('/student/test-class/dashboard');

    expect(data.session).toEqual({
      session: { id: 'sess-1', impersonatedBy: undefined },
      user: { name: 'Student Name', email: 'student@example.edu' },
    });
  });

  it('keeps the "View As" flag for an impersonated session', async () => {
    getAuthSessionMock.mockResolvedValue({
      userId: 'user-1',
      token: null,
      userLogin: 'student-login',
      session: authSession({ impersonatedBy: 'admin-1' }),
    });
    getSessionMock.mockResolvedValue(authSession({ impersonatedBy: 'admin-1' }));

    const data = await load('/student/test-class/dashboard');

    expect((data.session as { session: Row }).session.impersonatedBy).toBe('admin-1');
  });

  it('returns only the top-level fields the app reads, signed in or not', async () => {
    const signedIn = await load('/student/test-class/dashboard');
    expect(Object.keys(signedIn).sort()).toEqual(
      [
        'askMoji',
        'gitMode',
        'impersonationCookieDomain',
        'impersonationReturnUrl',
        'memberships',
        'organizations',
        'quizzesAvailable',
        'sentry',
        'session',
        'user',
      ].sort()
    );

    getAuthSessionMock.mockResolvedValue(null);
    getSessionMock.mockResolvedValue(null);
    const signedOut = await load('/');
    expect(Object.keys(signedOut).sort()).toEqual([
      'memberships',
      'organizations',
      'sentry',
      'user',
    ]);

    expect(await load('/test-class/pages/page-1')).toEqual({ user: null, sentry: null });

    // The Ask Moji embed does its own auth: no redirect, nothing about the user.
    expect(await load('/ask-moji/test-class/embed')).toEqual({
      user: null,
      askMojiEmbed: true,
      sentry: null,
    });
  });

  it('says quizzes are available with a Trigger key', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_test');
    expect((await load('/student/test-class/dashboard')).quizzesAvailable).toBe(true);
    vi.unstubAllEnvs();
  });

  it('says quizzes are unavailable without a Trigger key', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', '');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    expect((await load('/student/test-class/dashboard')).quizzesAvailable).toBe(false);
    vi.unstubAllEnvs();
  });

  it('says whether this classroom has Ask Moji, as askMojiAvailable answers', async () => {
    const askMoji = (await load('/student/test-class/dashboard')).askMoji;
    expect(askMoji).toMatchObject({ available: true });
    expect(askMoji).not.toHaveProperty('runtime');
    expect(askMojiAvailableMock).toHaveBeenCalledTimes(1);

    // Hidden wherever the one gate says no (here: no Trigger key).
    askMojiAvailableMock.mockResolvedValueOnce({
      available: false,
      reason: 'TRIGGER_NOT_CONFIGURED',
    } as never);
    expect((await load('/student/test-class/dashboard')).askMoji).toMatchObject({
      available: false,
    });

    // Not a classroom of theirs: never asked, never available.
    askMojiAvailableMock.mockClear();
    expect((await load('/student/someone-elses-class/dashboard')).askMoji).toMatchObject({
      available: false,
    });
    expect(askMojiAvailableMock).not.toHaveBeenCalled();
  });

  it('production never hands the panel a localhost pages or slides URL', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAGES_URL', '');
    vi.stubEnv('SLIDES_URL', '');
    expect((await load('/student/test-class/dashboard')).askMoji).toMatchObject({
      pagesUrl: null,
      slidesUrl: null,
    });
    vi.stubEnv('PAGES_URL', 'https://pages.example.org');
    vi.stubEnv('SLIDES_URL', 'https://slides.example.org');
    expect((await load('/student/test-class/dashboard')).askMoji).toMatchObject({
      pagesUrl: 'https://pages.example.org',
      slidesUrl: 'https://slides.example.org',
    });
    vi.unstubAllEnvs();
  });

  it('hands the browser the Sentry DSN and environment only, and nothing without a DSN', async () => {
    expect((await load('/student/test-class/dashboard')).sentry).toBeNull();

    vi.stubEnv('SENTRY_DSN', 'https://public@o0.ingest.sentry.io/0');
    vi.stubEnv('FLY_APP_NAME', 'classmoji-webapp-staging');
    expect((await load('/student/test-class/dashboard')).sentry).toEqual({
      dsn: 'https://public@o0.ingest.sentry.io/0',
      environment: 'staging',
    });
    // A redirect stays a redirect.
    getAuthSessionMock.mockResolvedValue(null);
    getSessionMock.mockResolvedValue(null);
    expect(await load('/student/test-class/dashboard')).toBeInstanceOf(Response);
  });
});

/**
 * A client navigation asks for `/x.data?_routes=…` (`/_.data` for the root).
 * The root loader reads the path from `url`, so it answers that request as it
 * answers the document `/x`: `request.url` still carries the suffix.
 */
describe('root loader on a client-navigation (.data) request', () => {
  const signOut = () => {
    getAuthSessionMock.mockResolvedValue(null);
    getSessionMock.mockResolvedValue(null);
  };
  const unverifiedEmail = () =>
    findUniqueMock.mockImplementation(async (query: { include?: Row; select?: Row }) =>
      project({ ...USER_ROW, emailVerified: false }, query)
    );
  const location = (result: unknown) =>
    result instanceof Response ? result.headers.get('Location') : null;

  it('sends a signed-in person with no name to registration, which asks for it', async () => {
    findUniqueMock.mockImplementation(async (query: { include?: Row; select?: Row }) =>
      project({ ...USER_ROW, name: null }, query)
    );
    expect(location(await load('/select-organization'))).toBe('/registration');
    expect(location(await load('/student/test-class/dashboard'))).toBe(
      '/registration?next=%2Fstudent%2Ftest-class%2Fdashboard'
    );
  });

  it('builds url the way React Router 8 does', () => {
    expect(routerUrl('http://localhost/_.data?_routes=root').href).toBe('http://localhost/');
    expect(routerUrl('http://localhost/feedback/_.data').pathname).toBe('/feedback/');
    expect(routerUrl('http://localhost/feedback.data?_routes=root&sort=top').href).toBe(
      'http://localhost/feedback?sort=top'
    );
    expect(routerUrl('http://localhost/x.data?index&_routes=root').search).toBe('');
  });

  it.each([
    '/_.data?_routes=root,routes/_index',
    '/feedback.data?_routes=root,routes/feedback',
    '/join/abc123.data?_routes=root,routes/join.$code',
  ])('keeps %s public when signed out', async path => {
    signOut();
    expect(await load(path)).toMatchObject({ user: null });
  });

  it('keeps the Ask Moji embed public, trailing slash included', async () => {
    signOut();
    expect(await load('/ask-moji/test-class/embed/_.data?_routes=root')).toEqual({
      user: null,
      askMojiEmbed: true,
      sentry: null,
    });
  });

  it('still sends a signed-out request for a protected route home', async () => {
    signOut();
    const result = await load('/student/test-class/dashboard.data?_routes=root');
    expect(result).toBeInstanceOf(Response);
    expect(location(result)).toBe('/');
  });

  it('names the page, never the .data URL, in the account-setup next=', async () => {
    unverifiedEmail();
    expect(location(await load('/join/abc123.data?_routes=root,routes/join.$code'))).toBe(
      '/registration?next=%2Fjoin%2Fabc123'
    );
    expect(location(await load('/student/test-class/dashboard.data?tab=grades&_routes=root'))).toBe(
      '/registration?next=%2Fstudent%2Ftest-class%2Fdashboard%3Ftab%3Dgrades'
    );
    // The landing page itself is never gated.
    expect(await load('/_.data?_routes=root')).not.toBeInstanceOf(Response);
  });
});
