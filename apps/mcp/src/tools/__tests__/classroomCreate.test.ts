/**
 * `classroom_create`: the input it takes, the ids it resolves for the caller
 * and nobody else, the Github token it uses, its dry run, the duplicate guard
 * and commit budget around a committing create, how each refusal of the
 * create service is answered, and the actor its rows are written for.
 *
 * The create service is faked (its own tests pin what it writes); the guard's
 * query is faked here and run against Postgres in classroomCreate.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  clearToken: vi.fn(),
  getAuthenticated: vi.fn(),
  listInstallations: vi.fn(),
  syncInstallations: vi.fn(),
  sources: vi.fn(),
  loadSource: vi.fn(),
  allowance: vi.fn(),
  createGithub: vi.fn(),
  createGitlab: vi.fn(),
  findConnection: vi.fn(),
  recentSameName: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', async () => {
  const actual = await vi.importActual<typeof import('@classmoji/services')>('@classmoji/services');
  return {
    GitHubProvider: {
      getUserOctokit: (token: string) => ({
        token,
        rest: { users: { getAuthenticated: () => mocks.getAuthenticated(token) } },
      }),
    },
    ClassmojiService: {
      githubUserToken: {
        getGitHubTokenForUser: mocks.getToken,
        clearRevokedTokenForUser: mocks.clearToken,
      },
      gitOrganization: {
        listUserInstallations: mocks.listInstallations,
        syncUserInstallations: mocks.syncInstallations,
      },
      gitlabConnection: { findForUser: mocks.findConnection },
      classroomCreateOptions: {
        loadImportableClassrooms: mocks.sources,
        loadImportSource: mocks.loadSource,
      },
      classroomLifecycle: { allowanceFor: mocks.allowance },
      classroomCreate: {
        createGithub: mocks.createGithub,
        createGitlab: mocks.createGitlab,
        CREATE_REFUSAL_REASONS: actual.ClassmojiService.classroomCreate.CREATE_REFUSAL_REASONS,
      },
      classroomImport: { toAgentJobView: actual.ClassmojiService.classroomImport.toAgentJobView },
    },
  };
});

vi.mock('../classroomCreateGuard.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../classroomCreateGuard.ts')>()),
  recentSameNameClassroom: mocks.recentSameName,
}));

const { setPrismaRows, resetPrismaStub, prismaCallsFor } =
  await import('../../__tests__/prismaSchemaStub.ts');
const { classroomCreateTool, CREATE_REFUSAL_ANSWERS, COMMIT_RATE_LIMIT } =
  await import('../classroomCreate.ts');
const { resetCreateLocks } = await import('../classroomCreateGuard.ts');
const { hiddenFromClient, toolAnnotations } = await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { toolArguments } = await import('../../mcp/toolInputSchema.ts');
const { callThroughRegistry, resultJson } = await import('../../__tests__/support/registryCall.ts');
const { ASK_MOJI_CLIENT_ID } = await import('@classmoji/auth/mcp-token');
const { ClassmojiService } =
  await vi.importActual<typeof import('@classmoji/services')>('@classmoji/services');
const { CREATE_REFUSAL_REASONS } = ClassmojiService.classroomCreate;

const REPO_1 = '11111111-1111-4111-8111-111111111111';
const REPO_2 = '22222222-2222-4222-8222-222222222222';
const REPO_FOREIGN = '33333333-3333-4333-8333-333333333333';

const ctxFor = (userId: string, extra: Record<string, unknown> = {}) => ({
  viewer: { userId, scopes: new Set(['read', 'write']), clientId: 'client-1', ...extra },
});

const call = async (userId: string, args: Record<string, unknown>, extra = {}) =>
  JSON.parse(
    (
      (await classroomCreateTool.handler(args as never, ctxFor(userId, extra) as never))
        .content[0] as { text: string }
    ).text
  );

const github = (extra: Record<string, unknown> = {}) => ({
  provider: 'github',
  github_organization: 'org-a',
  name: 'Intro to CS',
  dry_run: false,
  ...extra,
});

const plan = {
  provider: 'GITHUB',
  organization: 'org-a',
  name: 'Intro to CS',
  slug: { requested: 'intro-to-cs', likely: 'intro-to-cs' },
  status: 'ACTIVE',
  contentRepo: 'content-intro-to-cs',
  subgroupPath: null,
  timeZone: null,
  archiveClassroomId: null,
  checks: {
    organizationAdmin: true,
    app: 'installed',
    contentRepo: 'available',
    subgroup: null,
    organizationRow: 'exists',
  },
  import: null,
  refusalsStillPossible: ['slug_taken', 'no_github_token'],
};

const created = (extra: Record<string, unknown> = {}) => ({
  ok: true,
  classroom: { id: 'new-1', slug: 'intro-to-cs' },
  successMessage: 'Classroom created',
  activationWarning: null,
  importJobId: null,
  importWarnings: [],
  unreachableSourceOrg: null,
  audit: { written: 1, missed: 0 },
  ...extra,
});

/** user-A's import sources: classroom X in org-a; user-B's: Y in org-b. */
const SOURCES: Record<string, Array<Record<string, unknown>>> = {
  'user-A': [
    {
      id: 'x',
      slug: 'x',
      git_organization: { login: 'org-a' },
      repositories: [{ id: REPO_1 }, { id: REPO_2 }],
    },
  ],
  'user-B': [
    {
      id: 'y',
      slug: 'y',
      git_organization: { login: 'org-b' },
      repositories: [{ id: REPO_FOREIGN }],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimits();
  resetCreateLocks();
  resetPrismaStub();
  mocks.getToken.mockImplementation(async (userId: string) => ({ token: `token-${userId}` }));
  mocks.getAuthenticated.mockResolvedValue({ data: {} });
  mocks.listInstallations.mockResolvedValue([
    { provider_id: '11', login: 'Org-A', github_installation_id: '1', avatar_url: '' },
  ]);
  mocks.sources.mockImplementation(async (userId: string) => SOURCES[userId] ?? []);
  mocks.loadSource.mockImplementation(
    async (userId: string, id: string) => (SOURCES[userId] ?? []).find(s => s.id === id) ?? null
  );
  mocks.allowance.mockResolvedValue({ limit: null, canCreate: true, active: [] });
  mocks.createGithub.mockImplementation(async (args: { dryRun?: boolean }) =>
    args.dryRun ? { ok: true, dryRun: true, plan } : created()
  );
  mocks.createGitlab.mockImplementation(async (args: { dryRun?: boolean }) =>
    args.dryRun
      ? { ok: true, dryRun: true, plan: { ...plan, provider: 'GITLAB', contentRepo: null } }
      : created()
  );
  mocks.recentSameName.mockResolvedValue(null);
  setPrismaRows({
    gitOrganization: {
      findUnique: (args: { where: { provider_provider_id?: { provider_id: string } } }) =>
        args.where.provider_provider_id?.provider_id === '11' ? { id: 'org-row-a' } : null,
    },
    classroom: {
      findUnique: {
        id: 'new-1',
        name: 'Intro to CS',
        slug: 'intro-to-cs',
        status: 'ACTIVE',
        git_organization: { login: 'org-a', provider: 'GITHUB' },
      },
      findMany: [{ id: 'act-1', slug: 'cur', git_organization: { login: 'org-a' } }],
    },
    importJob: { findUnique: null },
  });
});

describe('classroom_create input', () => {
  const parse = (args: Record<string, unknown>) =>
    toolArguments(classroomCreateTool.inputSchema).safeParse(args).success;

  it('requires dry_run, and takes no token', () => {
    expect(parse(github())).toBe(true);
    const { dry_run: _omitted, ...withoutDryRun } = github();
    expect(parse(withoutDryRun)).toBe(false);
    expect(parse(github({ github_token: 'gho_x' }))).toBe(false);
    expect(parse(github({ token: 'gho_x' }))).toBe(false);
  });

  it('refuses unknown import keys and repository ids that are not uuids', () => {
    expect(parse(github({ import: { source: 'org-a/x' } }))).toBe(true);
    expect(parse(github({ import: { source: 'org-a/x', extra: 1 } }))).toBe(false);
    expect(parse(github({ import: { source: 'org-a/x', settings: { apiKeys: true } } }))).toBe(
      false
    );
    expect(parse(github({ import: { source: 'org-a/x', repositories: [{ id: 'x' }] } }))).toBe(
      false
    );
    expect(
      parse(github({ import: { source: 'org-a/x', repositories: [{ id: REPO_1, more: 1 }] } }))
    ).toBe(false);
    expect(parse(github({ import: { source: 'org-a/x', repositories: 'some' } }))).toBe(false);
  });

  it('refuses a bad import before anything is resolved or prepared', async () => {
    const result = await callThroughRegistry(
      classroomCreateTool,
      github({ import: { source: 'org-a/x', repositories: [{ id: 'not-a-uuid' }] } }),
      'user-A'
    );
    expect(result.isError).toBe(true);
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it('refuses the other provider’s fields and a zone that is not one', async () => {
    await expect(call('user-A', github({ gitlab_group_id: '5' }))).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    await expect(
      call('user-A', {
        provider: 'gitlab',
        gitlab_group_id: '5',
        name: 'X',
        dry_run: true,
        content_repo: 'c',
      })
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    await expect(call('user-A', github({ time_zone: 'Mars/Olympus' }))).rejects.toMatchObject({
      code: 'INVALID_TIME_ZONE',
    });
    await expect(
      call('user-A', { provider: 'github', name: 'X', dry_run: true })
    ).rejects.toMatchObject({ code: 'GITHUB_ORGANIZATION_REQUIRED' });
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });
});

describe('classroom_create on Github', () => {
  it("uses the caller's own token, and resolves the organization from their installations", async () => {
    await call('user-A', github({ dry_run: true }));
    expect(mocks.getToken).toHaveBeenCalledWith('user-A');
    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(mocks.createGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-A',
        githubToken: 'token-user-A',
        gitOrgId: 'org-row-a',
        dryRun: true,
      })
    );
  });

  it('asks the caller to sign in when they have no token', async () => {
    mocks.getToken.mockResolvedValue(null);
    await expect(call('user-A', github())).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'GITHUB_SIGN_IN_REQUIRED',
    });
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it('clears a token Github refuses, then asks to sign in again', async () => {
    mocks.getAuthenticated.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 })
    );
    await expect(call('user-A', github())).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'GITHUB_SIGN_IN_AGAIN',
    });
    expect(mocks.clearToken).toHaveBeenCalledWith('user-A', 'token-user-A');
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it('refuses an organization without the app, with the setup link', async () => {
    await expect(call('user-A', github({ github_organization: 'org-z' }))).rejects.toMatchObject({
      kind: 'invalid_params',
      code: 'GITHUB_APP_NOT_INSTALLED',
      data: { setup_url: expect.stringMatching(/\/create-classroom$/) },
    });
  });

  it('a dry run answers the plan and never records the organization', async () => {
    const result = await call('user-A', github({ dry_run: true }));
    expect(result).toMatchObject({
      dry_run: true,
      would_create: { organization: 'org-a', slug: { likely: 'intro-to-cs' } },
      checks: { app: 'installed', organization_row: 'exists' },
      refusals_still_possible: ['SLUG_TAKEN', 'GITHUB_SIGN_IN_REQUIRED'],
    });
    expect(mocks.syncInstallations).not.toHaveBeenCalled();
    expect(mocks.recentSameName).not.toHaveBeenCalled();
  });

  it('a dry run for an organization not recorded yet makes nothing and says so', async () => {
    mocks.listInstallations.mockResolvedValue([
      { provider_id: '99', login: 'org-new', github_installation_id: '9', avatar_url: '' },
    ]);
    const result = await call('user-A', github({ github_organization: 'org-new', dry_run: true }));
    expect(result).toMatchObject({ dry_run: true, would_create: null });
    expect(result.checks.organization_row).toBe('made_at_create');
    expect(mocks.createGithub).not.toHaveBeenCalled();
    expect(mocks.syncInstallations).not.toHaveBeenCalled();
  });

  it('a committing create for an organization not recorded yet records it first', async () => {
    mocks.listInstallations.mockResolvedValue([
      { provider_id: '11', login: 'org-a', github_installation_id: '1', avatar_url: '' },
    ]);
    let recorded = false;
    mocks.syncInstallations.mockImplementation(async () => {
      recorded = true;
    });
    setPrismaRows({
      gitOrganization: { findUnique: () => (recorded ? { id: 'org-row-a' } : null) },
    });
    await call('user-A', github());
    expect(mocks.syncInstallations).toHaveBeenCalledTimes(1);
    expect(mocks.createGithub).toHaveBeenCalledWith(
      expect.objectContaining({ gitOrgId: 'org-row-a' })
    );
  });

  it('creates for the caller as OWNER, marked as the MCP and its client', async () => {
    const result = await call('user-A', github());
    expect(mocks.createGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: {
          userId: 'user-A',
          role: 'OWNER',
          tool: 'classroom_create',
          impersonatedBy: null,
          clientId: 'client-1',
          via: 'mcp',
        },
        tools: { import: 'classroom_create', archiveAndContinue: 'classroom_create' },
      })
    );
    expect(result).toMatchObject({
      created: true,
      classroom: {
        classroom: 'org-a/intro-to-cs',
        id: 'new-1',
        provider: 'GITHUB',
        url: expect.stringMatching(/\/admin\/intro-to-cs\/dashboard$/),
      },
      import: null,
    });
  });

  it("a missed audit row of the create's marks the answer audit_incomplete", async () => {
    mocks.createGithub.mockResolvedValue(created({ audit: { written: 1, missed: 1 } }));
    const result = await callThroughRegistry(classroomCreateTool, github(), 'user-A');
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toMatchObject({ created: true, audit_incomplete: true });
  });

  it('a committed import answers its job, and what to poll', async () => {
    mocks.createGithub.mockResolvedValue(created({ importJobId: 'job-1' }));
    setPrismaRows({
      importJob: {
        findUnique: {
          id: 'job-1',
          status: 'RUNNING',
          phase: 'pages',
          progress: { phases: {}, id_maps: { pages: { a: 'b' } }, start_page_source_id: 's' },
          warnings: [],
          error: null,
          updated_at: new Date(),
        },
      },
    });
    const result = await call('user-A', github({ import: { source: 'org-a/x' } }));
    expect(result.import.job).toMatchObject({ id: 'job-1', status: 'RUNNING' });
    expect(JSON.stringify(result)).not.toContain('id_maps');
    expect(JSON.stringify(result)).not.toContain('start_page_source_id');
    expect(result.next).toMatch(/import_job_get/);
    expect(prismaCallsFor('importJob', 'findUnique')[0].args).toMatchObject({
      where: { classroom_id: 'new-1' },
    });
  });
});

describe('classroom_create on Gitlab', () => {
  it('a dry run hands the group to the service, with no Github token', async () => {
    const result = await call('user-A', {
      provider: 'gitlab',
      gitlab_group_id: '42',
      name: 'Intro',
      dry_run: true,
    });
    expect(result.dry_run).toBe(true);
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.createGitlab).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-A', groupId: '42', dryRun: true })
    );
  });

  it("guards a committing create by the group's row under the caller's own connection", async () => {
    mocks.findConnection.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: 'inst-9' });
    setPrismaRows({
      gitOrganization: {
        findUnique: (args: { where: { provider_provider_id: { provider_id: string } } }) =>
          args.where.provider_provider_id.provider_id === 'inst-9:42' ? { id: 'gl-row' } : null,
      },
    });
    await call('user-A', {
      provider: 'gitlab',
      gitlab_group_id: '42',
      name: 'Intro',
      dry_run: false,
    });
    expect(mocks.findConnection).toHaveBeenCalledWith('user-A');
    expect(mocks.recentSameName).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-A', gitOrgId: 'gl-row', name: 'Intro' })
    );
    expect(mocks.createGitlab).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: '42', actor: expect.objectContaining({ via: 'mcp' }) })
    );
  });
});

describe('classroom_create resolves every id for the caller', () => {
  it("imports only from the caller's own sources (A cannot name B's classroom)", async () => {
    await expect(
      call('user-A', github({ dry_run: true, import: { source: 'org-b/y' } }))
    ).rejects.toMatchObject({ kind: 'not_found', code: 'IMPORT_SOURCE_NOT_FOUND' });
    expect(mocks.sources).toHaveBeenCalledWith('user-A');
    expect(mocks.loadSource).not.toHaveBeenCalled();
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it("refuses a repository of another classroom (Y's, named in X's import)", async () => {
    await expect(
      call(
        'user-A',
        github({
          dry_run: true,
          import: { source: 'org-a/x', repositories: [{ id: REPO_1 }, { id: REPO_FOREIGN }] },
        })
      )
    ).rejects.toMatchObject({ code: 'REPOSITORY_NOT_IN_SOURCE' });
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it("maps the request to the wizard's shape and defaults, with server ids", async () => {
    await call('user-A', github({ dry_run: true, import: { source: 'org-a/x' } }));
    expect(mocks.loadSource).toHaveBeenCalledWith('user-A', 'x');
    expect(mocks.createGithub.mock.calls[0][0].importConfig).toEqual({
      sourceClassroomId: 'x',
      repositories: [],
      config: {
        grading: true,
        gradeScales: true,
        tokens: true,
        features: true,
        aiConfig: true,
        apiKeys: false,
        calendar: false,
      },
      content: { pages: true, slides: true, modules: true, forms: true, duplicateTemplates: true },
    });

    await call(
      'user-A',
      github({
        dry_run: true,
        import: {
          source: 'org-a/x',
          repositories: 'all',
          settings: { api_keys: true, grading: false },
          content: { pages: false },
        },
      })
    );
    const config = mocks.createGithub.mock.calls[1][0].importConfig;
    expect(config.repositories).toEqual([
      { id: REPO_1, includeQuizzes: false },
      { id: REPO_2, includeQuizzes: false },
    ]);
    expect(config.config).toMatchObject({ apiKeys: true, grading: false, tokens: true });
    expect(config.content).toMatchObject({ pages: false, slides: true });

    await call(
      'user-A',
      github({
        dry_run: true,
        import: { source: 'org-a/x', repositories: [{ id: REPO_2, include_quizzes: true }] },
      })
    );
    expect(mocks.createGithub.mock.calls[2][0].importConfig.repositories).toEqual([
      { id: REPO_2, includeQuizzes: true },
    ]);
  });

  it("archives only one of the caller's own active classes", async () => {
    mocks.allowance.mockResolvedValue({
      limit: 1,
      canCreate: false,
      active: [{ id: 'act-1', name: 'Current', slug: 'cur' }],
    });
    await expect(
      call('user-A', github({ dry_run: true, archive_classroom: 'org-b/someone-elses' }))
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'NOT_ACTIVE_CLASS' });
    expect(mocks.allowance).toHaveBeenCalledWith('user-A');
    expect(mocks.createGithub).not.toHaveBeenCalled();

    await call('user-A', github({ dry_run: true, archive_classroom: 'org-a/cur' }));
    expect(mocks.createGithub).toHaveBeenCalledWith(
      expect.objectContaining({ archiveClassroomId: 'act-1' })
    );
  });
});

describe('classroom_create duplicate guard and budgets', () => {
  it('answers a same-name classroom made a moment ago, and makes nothing', async () => {
    mocks.recentSameName.mockResolvedValue({
      id: 'new-1',
      name: 'Intro to CS',
      slug: 'intro-to-cs',
      status: 'ACTIVE',
      created_at: new Date(),
    });
    const result = await call('user-A', github());
    expect(mocks.recentSameName).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-A', gitOrgId: 'org-row-a', name: 'Intro to CS' })
    );
    expect(result).toMatchObject({
      created: false,
      already_created: true,
      classroom: { classroom: 'org-a/intro-to-cs' },
    });
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it('allow_same_name creates without asking the guard', async () => {
    const result = await call('user-A', github({ allow_same_name: true }));
    expect(mocks.recentSameName).not.toHaveBeenCalled();
    expect(result.created).toBe(true);
  });

  it('a replay takes no commit budget', async () => {
    mocks.recentSameName.mockResolvedValue({
      id: 'new-1',
      name: 'Intro to CS',
      slug: 'intro-to-cs',
      status: 'ACTIVE',
      created_at: new Date(),
    });
    for (let i = 0; i < 5; i++) await call('user-A', github());
    mocks.recentSameName.mockResolvedValue(null);
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
      expect((await call('user-A', github())).created).toBe(true);
    }
  });

  it('keeps a commit budget of its own: dry runs never take it', async () => {
    for (let i = 0; i < 8; i++) await call('user-A', github({ dry_run: true }));
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
      expect((await call('user-A', github())).created).toBe(true);
    }
    await expect(call('user-A', github())).rejects.toMatchObject({
      kind: 'rate_limited',
      code: 'CREATE_RATE_LIMITED',
    });
    // Another user's budget is their own.
    expect((await call('user-B', github())).created).toBe(true);
    // Dry runs still answer.
    expect((await call('user-A', github({ dry_run: true }))).dry_run).toBe(true);
  });

  it("runs one user's committing creates one at a time", async () => {
    let inFlight = 0;
    let most = 0;
    mocks.createGithub.mockImplementation(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight--;
      return created();
    });
    await Promise.all([call('user-A', github()), call('user-A', github())]);
    expect(most).toBe(1);
  });
});

describe('classroom_create refusals', () => {
  it('answers every refusal reason of the service', () => {
    expect(Object.keys(CREATE_REFUSAL_ANSWERS).sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
  });

  it.each([...CREATE_REFUSAL_REASONS])(
    'maps %s, the same for a dry run and a create',
    async reason => {
      const refusal = {
        ok: false,
        reason,
        message: `refused: ${reason}`,
        ...(reason === 'active_class_limit'
          ? { activeClassrooms: [{ id: 'act-1', name: 'Current', slug: 'cur' }] }
          : {}),
      };
      mocks.createGithub.mockResolvedValue(refusal);
      const answer = CREATE_REFUSAL_ANSWERS[reason] as { kind: string; code?: string };
      const code = answer.code ?? reason.toUpperCase();
      for (const dryRun of [true, false]) {
        resetRateLimits();
        const error = await call('user-A', github({ dry_run: dryRun })).catch(e => e);
        expect(error).toMatchObject({ kind: answer.kind, code, message: `refused: ${reason}` });
        if (reason === 'active_class_limit') {
          expect(error.data.active_classrooms).toEqual([
            { classroom: 'org-a/cur', name: 'Current' },
          ]);
        }
      }
    }
  );
});

describe('classroom_create, Ask Moji and View as', () => {
  it('is refused to Ask Moji and under View as, before anything is read', async () => {
    await expect(call('user-A', github(), { clientId: ASK_MOJI_CLIENT_ID })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NOT_ALLOWED',
    });
    await expect(call('user-A', github(), { impersonatedBy: 'admin-1' })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'IMPERSONATED',
    });
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.createGithub).not.toHaveBeenCalled();
    expect(hiddenFromClient('classroom_create', { clientId: ASK_MOJI_CLIENT_ID })).toBe(true);
  });

  it('is a destructive, open-world write with a description under 1,500 bytes', () => {
    expect(toolAnnotations(classroomCreateTool as never)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(Buffer.byteLength(classroomCreateTool.description)).toBeLessThan(1500);
  });
});

describe('classroom_create in a nested Gitlab group', () => {
  it('does not offer a reference the job tools cannot take yet', async () => {
    mocks.findConnection.mockResolvedValue(null);
    mocks.createGitlab.mockResolvedValue(created({ importJobId: 'job-1' }));
    setPrismaRows({
      classroom: {
        findUnique: {
          id: 'new-1',
          name: 'Intro',
          slug: 'intro',
          status: 'ACTIVE',
          git_organization: { login: 'school/dept', provider: 'GITLAB' },
        },
      },
      importJob: {
        findUnique: {
          id: 'job-1',
          status: 'RUNNING',
          phase: null,
          progress: { phases: {} },
          warnings: [],
          error: null,
          updated_at: new Date(),
        },
      },
    });
    const result = await call('user-A', {
      provider: 'gitlab',
      gitlab_group_id: '42',
      name: 'Intro',
      dry_run: false,
      import: { source: 'org-a/x' },
    });
    expect(result.classroom.classroom).toBe('school/dept/intro');
    expect(result.import.job).toMatchObject({ id: 'job-1', status: 'RUNNING' });
    expect(result.next).not.toContain('import_job_get');
    expect(result.next).toMatch(/web app/);
  });
});
