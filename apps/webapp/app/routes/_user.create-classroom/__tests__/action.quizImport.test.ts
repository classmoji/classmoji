import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The create-classroom action's side of a class-to-class import: the import's
 * checks (`classroomImport.prepare`) run with the request's import config
 * before the classroom exists, and can refuse the create; the import itself
 * (`classroomImport.run`) runs on the classroom just created, after its owner
 * membership exists, for its creator as OWNER under `web:classroom.import`.
 *
 * What the import copies, and the quiz rule it applies on that classroom, are
 * the service's own tests (packages/services
 * `classroomImport.quizImport.test.ts`).
 */

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  findById: vi.fn(),
  membershipCreate: vi.fn(),
  prepare: vi.fn(),
  run: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));

// `checkAuth` normally resolves the session; the action never reads what it
// injects, so the wrapper is the identity.
vi.mock('~/utils/helpers', () => ({
  checkAuth: (fn: (args: unknown) => unknown) => fn,
  // The classroom's CREATE row has its own tests (createAudit.test.ts).
  addClassroomAuditLog: vi.fn(async () => {}),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: (...a: unknown[]) => mocks.findById(...a) },
    // The Free plan's one-active-class rule has its own tests; here there is room.
    classroomLifecycle: {
      allowanceFor: vi.fn(async () => ({ limit: 1, active: [], canCreate: true })),
      assertCanCreateActive: vi.fn(async () => {}),
      isActiveClassroomLimitError: () => false,
    },
    classroomImport: {
      prepare: (...a: unknown[]) => mocks.prepare(...a),
      run: (...a: unknown[]) => mocks.run(...a),
    },
  },
  ClassroomSlugUnavailableError: class ClassroomSlugUnavailableError extends Error {},
  GitHubProvider: {
    getUserOctokit: () => ({
      rest: {
        users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'instructor' } }) },
        // The content repo does not exist yet — the normal path to creation.
        repos: { get: vi.fn().mockRejectedValue(Object.assign(new Error('nf'), { status: 404 })) },
      },
      graphql: vi.fn().mockResolvedValue({
        organization: { login: 'cs52-org', viewerCanAdminister: true },
      }),
    }),
  },
  // The transaction runs for real against the fake `tx` below.
  createWithUniqueClassroomSlug: async (
    _opts: unknown,
    build: (slug: string) => Promise<unknown>
  ) => ({ result: await build('web-dev') }),
  describeTokenMintError: vi.fn(() => 'mint failed'),
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'org-1',
        provider: 'GITHUB',
        login: 'cs52-org',
        github_installation_id: '99',
      }),
    },
    classroom: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        classroom: {
          create: vi.fn().mockResolvedValue({ id: 'new-classroom', slug: 'web-dev' }),
        },
        classroomSettings: { create: vi.fn().mockResolvedValue({}) },
        classroomMembership: { create: (...a: unknown[]) => mocks.membershipCreate(...a) },
      }),
  }),
}));

vi.mock('@classmoji/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils')>()),
  defaultContentRepoName: vi.fn((ns: string) => `content-${ns}`),
  sanitizeRepoName: vi.fn((n: string) => n),
  suggestContentNamespace: vi.fn(({ slug }: { slug: string }) => slug),
}));

vi.mock('~/constants', () => ({ ActionTypes: {} }));

const { action } = await import('../action.ts');

const IMPORT_CONFIG = {
  sourceClassroomId: 'source-1',
  repositories: [{ id: 'repo-1', includeQuizzes: true }],
  config: {},
  content: { modules: true },
};

/** What `prepare` answers for an import it allows. */
const STATE = { sourceClassroomId: 'source-1', importRequested: true };

const call = () =>
  (
    action as unknown as (args: { request: Request; params: Record<string, string> }) => Promise<{
      error?: string;
      success?: string;
    }>
  )({
    request: new Request('http://localhost/create-classroom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ git_org_id: 'org-1', name: 'Web Dev', importConfig: IMPORT_CONFIG }),
    }),
    params: {},
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', token: 'gh-token' });
  mocks.findById.mockResolvedValue({ id: 'user-1', login: 'instructor' });
  mocks.membershipCreate.mockResolvedValue({});
  mocks.prepare.mockResolvedValue({ state: STATE });
  mocks.run.mockResolvedValue({
    successMessage: 'Classroom created successfully!',
    importJobId: 'job-1',
    importWarnings: [],
    unreachableSourceOrg: null,
  });
});

describe('create-classroom: the import', () => {
  it("checks the import before the classroom exists, with the request's import config", async () => {
    await call();

    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('user-1', IMPORT_CONFIG);
    expect(mocks.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.membershipCreate.mock.invocationCallOrder[0]
    );
  });

  it('creates nothing when the import checks refuse', async () => {
    mocks.prepare.mockResolvedValue({
      error: 'You must own or teach the source classroom to import from it',
    });

    const result = await call();

    expect(result.error).toBe('You must own or teach the source classroom to import from it');
    expect(mocks.membershipCreate).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('imports into the classroom just created, after its owner membership exists, for its creator as OWNER', async () => {
    const result = await call();

    expect(result.success).toBe('Classroom created successfully!');
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith({
      state: STATE,
      classroom: { id: 'new-classroom', slug: 'web-dev' },
      gitOrgLogin: 'cs52-org',
      actor: {
        userId: 'user-1',
        role: 'OWNER',
        tool: 'web:classroom.import',
        impersonatedBy: null,
      },
      beforeBackground: expect.any(Function),
    });
    expect(mocks.membershipCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        classroom_id: 'new-classroom',
        role: 'OWNER',
        has_accepted_invite: true,
      }),
    });
    expect(mocks.membershipCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.run.mock.invocationCallOrder[0]
    );
  });
});
