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
  madeSince: vi.fn(),
  prepare: vi.fn(),
  planImport: vi.fn(),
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
      classroomImport: {
        toAgentJobView: actual.ClassmojiService.classroomImport.toAgentJobView,
        agentText: actual.ClassmojiService.classroomImport.agentText,
        agentWarnings: actual.ClassmojiService.classroomImport.agentWarnings,
        prepare: mocks.prepare,
        planImport: mocks.planImport,
      },
    },
  };
});

vi.mock('../classroomCreateGuard.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../classroomCreateGuard.ts')>()),
  recentSameNameClassroom: mocks.recentSameName,
  classroomMadeSince: mocks.madeSince,
}));

const { setPrismaRows, resetPrismaStub, prismaCallsFor } =
  await import('../../__tests__/prismaSchemaStub.ts');
const { classroomCreateTool, CREATE_REFUSAL_ANSWERS, COMMIT_RATE_LIMIT } =
  await import('../classroomCreate.ts');
const { resetCreateLocks, CREATE_LOCK_WAIT_MS } = await import('../classroomCreateGuard.ts');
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

/** An import plan as `classroomImport.planImport` answers it. */
const PLANNED_IMPORT = {
  source: { id: 'x', slug: 'x', name: 'X', organization: 'org-a' },
  repositories: [{ id: REPO_1, title: 'Lab 1', quizzes: true }],
  repositoriesOutsideSource: 0,
  settings: { grading: true, apiKeys: false },
  content: { pages: true, lexicon: true },
  counts: {
    repositories: 1,
    repositoryAssignments: 2,
    quizzes: 2,
    forms: 1,
    pages: 4,
    slides: 0,
    lexiconTerms: 7,
    mediaFiles: 3,
    modules: 1,
    calendarEvents: 0,
    gradeMappings: 5,
  },
  warnings: ['a note'],
  runsInBackground: true,
  backgroundAvailable: true,
};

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
  mocks.madeSince.mockResolvedValue(false);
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
    expect(result).toMatchObject({ dry_run: true, would_create: null, import: null });
    expect(result.checks.organization_row).toBe('made_at_create');
    expect(mocks.createGithub).not.toHaveBeenCalled();
    expect(mocks.syncInstallations).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('a dry run for an organization not recorded yet still plans the import, for the caller', async () => {
    mocks.listInstallations.mockResolvedValue([
      { provider_id: '99', login: 'org-new', github_installation_id: '9', avatar_url: '' },
    ]);
    mocks.prepare.mockResolvedValue({ state: { preparedFor: 'user-A' } });
    mocks.planImport.mockResolvedValue({ plan: PLANNED_IMPORT });
    const result = await call(
      'user-A',
      github({ github_organization: 'org-new', dry_run: true, import: { source: 'org-a/x' } })
    );
    expect(mocks.prepare).toHaveBeenCalledWith(
      'user-A',
      expect.objectContaining({ sourceClassroomId: 'x' })
    );
    // An organization not recorded is not the source's (project template
    // notes); its login is where the template copies go.
    expect(mocks.planImport).toHaveBeenCalledWith({ preparedFor: 'user-A' }, 'user-A', {
      provider: 'GITHUB',
      organizationId: null,
      login: 'org-new',
    });
    expect(result).toMatchObject({
      would_create: null,
      import: {
        source: { classroom: 'org-a/x', name: 'X' },
        content: { pages: true, lexicon: true },
        counts: { repositories: 1, quizzes: 2, media_files: 3, lexicon_terms: 7 },
        warnings: ['a note'],
      },
    });
    expect(mocks.createGithub).not.toHaveBeenCalled();

    // The import refused there is refused as the create refuses it.
    mocks.prepare.mockResolvedValue({ error: 'You must own or teach the source classroom' });
    await expect(
      call(
        'user-A',
        github({ github_organization: 'org-new', dry_run: true, import: { source: 'org-a/x' } })
      )
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'IMPORT_REFUSED' });
  });

  it("answers Github's rate limit as rate_limited", async () => {
    const limited = Object.assign(new Error('API rate limit exceeded'), {
      status: 403,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    mocks.getAuthenticated.mockRejectedValue(limited);
    await expect(call('user-A', github())).rejects.toMatchObject({
      kind: 'rate_limited',
      code: 'GITHUB_RATE_LIMITED',
    });
    mocks.getAuthenticated.mockResolvedValue({ data: {} });
    mocks.listInstallations.mockRejectedValue(Object.assign(new Error('x'), { status: 429 }));
    await expect(call('user-A', github())).rejects.toMatchObject({ kind: 'rate_limited' });
    mocks.listInstallations.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }));
    await expect(call('user-A', github())).rejects.toMatchObject({
      kind: 'internal',
      code: 'GITHUB_UNREACHABLE',
    });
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

  it("bounds the dry run's and the commit's warnings alike: at most 50, each cut", async () => {
    // 60 warnings of 400 characters, one with a line break in it.
    const many = Array.from({ length: 60 }, (_, n) => `w${n}\n${'x'.repeat(398)}`);
    const bounded = (warnings: string[]) => {
      expect(warnings).toHaveLength(50);
      for (const warning of warnings) {
        expect(Array.from(warning).length).toBeLessThanOrEqual(300);
        expect(warning).not.toContain('\n');
      }
      expect(warnings[0].startsWith('w0 ')).toBe(true);
    };
    mocks.createGithub.mockResolvedValue({
      ok: true,
      dryRun: true,
      plan: { ...plan, import: { ...PLANNED_IMPORT, warnings: many } },
    });
    bounded(
      (await call('user-A', github({ dry_run: true, import: { source: 'org-a/x' } }))).import
        .warnings
    );
    mocks.createGithub.mockResolvedValue(created({ importWarnings: many }));
    bounded((await call('user-A', github({ import: { source: 'org-a/x' } }))).import.warnings);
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
      content: {
        pages: true,
        slides: true,
        modules: true,
        forms: true,
        duplicateTemplates: true,
        lexicon: true,
      },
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

  it('resolves no class to archive while the plan has a free slot, and says so', async () => {
    const dry = await call('user-A', github({ dry_run: true, archive_classroom: 'org-a/cur' }));
    expect(mocks.createGithub).toHaveBeenCalledWith(
      expect.objectContaining({ archiveClassroomId: undefined })
    );
    expect(dry.notes).toEqual([expect.stringMatching(/'org-a\/cur' was not archived.*free slot/)]);
    // Still possible: the slot can be taken before the create.
    expect(dry.refusals_still_possible).toContain('NOT_ACTIVE_CLASS');
    expect(dry.would_create.archive_classroom).toBeNull();

    const made = await call('user-A', github({ archive_classroom: 'org-a/cur' }));
    expect(made).toMatchObject({ created: true, notes: [expect.stringMatching(/not archived/)] });
  });

  it('bounds the class name it echoes back', async () => {
    const named = `org-a/${'c'.repeat(200)}\u202e\u0007`;
    const dry = await call('user-A', github({ dry_run: true, archive_classroom: named }));
    expect(dry.notes[0]).toContain(`org-a/${'c'.repeat(200)}`);
    expect(dry.notes[0]).not.toContain('\u202e');
    expect(dry.notes[0]).not.toContain('\u0007');

    mocks.allowance.mockResolvedValue({
      limit: 1,
      canCreate: false,
      active: [{ id: 'act-1', name: 'Current', slug: 'cur' }],
    });
    mocks.createGithub.mockResolvedValue({
      ok: true,
      dryRun: true,
      plan: { ...plan, archiveClassroomId: 'act-1' },
    });
    const archived = await call(
      'user-A',
      github({ dry_run: true, archive_classroom: 'Org-A/cur' })
    );
    expect(archived.would_create.archive_classroom).toBe('Org-A/cur');
  });

  it('lists NOT_ACTIVE_CLASS only when the request names a class to archive', async () => {
    const dry = await call('user-A', github({ dry_run: true }));
    expect(dry.refusals_still_possible).not.toContain('NOT_ACTIVE_CLASS');
    expect(dry.notes).toBeUndefined();
  });

  it('matches the organization of a reference whatever its case, the slug exactly', async () => {
    await call('user-A', github({ dry_run: true, import: { source: 'ORG-A/x' } }));
    expect(mocks.loadSource).toHaveBeenCalledWith('user-A', 'x');
    await expect(
      call('user-A', github({ dry_run: true, import: { source: 'org-a/X' } }))
    ).rejects.toMatchObject({ code: 'IMPORT_SOURCE_NOT_FOUND' });
    mocks.allowance.mockResolvedValue({
      limit: 1,
      canCreate: false,
      active: [{ id: 'act-1', name: 'Current', slug: 'cur' }],
    });
    await call('user-A', github({ dry_run: true, archive_classroom: 'Org-A/cur' }));
    expect(mocks.createGithub).toHaveBeenLastCalledWith(
      expect.objectContaining({ archiveClassroomId: 'act-1' })
    );
  });

  it('treats an import that asks for nothing as no import', async () => {
    const off = (names: string[]) => Object.fromEntries(names.map(name => [name, false]));
    const result = await call(
      'user-A',
      github({
        import: {
          source: 'org-a/x',
          settings: off(['grading', 'grade_scales', 'tokens', 'features', 'ai_config']),
          content: off(['pages', 'slides', 'modules', 'forms', 'duplicate_templates', 'lexicon']),
        },
      })
    );
    expect(mocks.createGithub.mock.calls[0][0].importConfig).toBeNull();
    expect(result.import).toBeNull();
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

  it('gives the budget back when a create is refused or fails', async () => {
    mocks.createGithub.mockResolvedValue({ ok: false, reason: 'slug_taken', message: 'taken' });
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity + 2; i++) {
      await expect(call('user-A', github())).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
    }
    mocks.createGithub.mockRejectedValue(new Error('provider down'));
    await expect(call('user-A', github())).rejects.toThrow('provider down');
    // A refusal of the request itself (a source that is not theirs) too.
    await expect(call('user-A', github({ import: { source: 'org-b/y' } }))).rejects.toMatchObject({
      code: 'IMPORT_SOURCE_NOT_FOUND',
    });
    mocks.createGithub.mockResolvedValue(created());
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
      expect((await call('user-A', github())).created).toBe(true);
    }
    await expect(call('user-A', github())).rejects.toMatchObject({ code: 'CREATE_RATE_LIMITED' });
  });

  it('keeps the budget spent for a create that made the classroom and then threw', async () => {
    mocks.createGithub.mockRejectedValue(new Error('failed after the classroom was saved'));
    mocks.madeSince.mockResolvedValue(true);
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
      await expect(call('user-A', github({ allow_same_name: true }))).rejects.toThrow(
        'failed after the classroom was saved'
      );
    }
    expect(mocks.madeSince).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-A', gitOrgId: 'org-row-a', name: 'Intro to CS' })
    );
    mocks.createGithub.mockResolvedValue(created());
    await expect(call('user-A', github({ allow_same_name: true }))).rejects.toMatchObject({
      code: 'CREATE_RATE_LIMITED',
    });
  });

  it('keeps the budget spent when the lookup after a throw fails, and gives it back when it finds none', async () => {
    mocks.createGithub.mockRejectedValue(new Error('failed after the save'));
    // The organization row is read once inside the create; the lookup after
    // the throw then fails.
    let reads = 0;
    setPrismaRows({
      gitOrganization: {
        findUnique: () => {
          reads += 1;
          if (reads % 2 === 0) throw new Error('database unavailable');
          return { id: 'org-row-a' };
        },
      },
    });
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
      await expect(call('user-A', github({ allow_same_name: true }))).rejects.toThrow(
        'failed after the save'
      );
    }
    expect(mocks.madeSince).not.toHaveBeenCalled();
    await expect(call('user-A', github({ allow_same_name: true }))).rejects.toMatchObject({
      code: 'CREATE_RATE_LIMITED',
    });

    // A lookup that answers "none made": every throw gives the budget back.
    resetRateLimits();
    setPrismaRows({ gitOrganization: { findUnique: { id: 'org-row-a' } } });
    mocks.madeSince.mockResolvedValue(false);
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity + 2; i++) {
      await expect(call('user-A', github({ allow_same_name: true }))).rejects.toThrow(
        'failed after the save'
      );
    }
  });

  it.each(['gitlab_subgroup_failed', 'gitlab_subgroup_exists'] as const)(
    'keeps the budget spent for %s when the classroom was left in place',
    async reason => {
      mocks.findConnection.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: null });
      setPrismaRows({ gitOrganization: { findUnique: { id: 'gl-row' } } });
      mocks.createGitlab.mockResolvedValue({ ok: false, reason, message: 'subgroup refused' });
      const gitlab = { provider: 'gitlab', gitlab_group_id: '42', name: 'Intro', dry_run: false };

      // The undo removed it: the budget comes back each time.
      mocks.madeSince.mockResolvedValue(false);
      for (let i = 0; i < COMMIT_RATE_LIMIT.capacity + 2; i++) {
        await expect(call('user-A', gitlab)).rejects.toMatchObject({ code: reason.toUpperCase() });
      }
      // The classroom stayed: the budget is spent.
      mocks.madeSince.mockResolvedValue(true);
      for (let i = 0; i < COMMIT_RATE_LIMIT.capacity; i++) {
        await expect(call('user-A', gitlab)).rejects.toMatchObject({ code: reason.toUpperCase() });
      }
      expect(mocks.madeSince).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-A', gitOrgId: 'gl-row', name: 'Intro' })
      );
      await expect(call('user-A', gitlab)).rejects.toMatchObject({ code: 'CREATE_RATE_LIMITED' });
    }
  );

  it('gives the budget back for any other refusal without looking for a classroom', async () => {
    mocks.createGithub.mockResolvedValue({ ok: false, reason: 'not_org_admin', message: 'no' });
    for (let i = 0; i < COMMIT_RATE_LIMIT.capacity + 2; i++) {
      await expect(call('user-A', github())).rejects.toMatchObject({ code: 'NOT_ORG_ADMIN' });
    }
    expect(mocks.madeSince).not.toHaveBeenCalled();
  });

  it('replays a create that archived a class, before the archived class is resolved again', async () => {
    // After the first create the class it archived is no longer an active one.
    mocks.allowance.mockResolvedValue({ limit: 1, canCreate: false, active: [] });
    mocks.recentSameName.mockResolvedValue({
      id: 'new-1',
      name: 'Intro to CS',
      slug: 'intro-to-cs',
      status: 'ACTIVE',
      created_at: new Date(),
    });
    const result = await call('user-A', github({ archive_classroom: 'org-a/cur' }));
    expect(result).toMatchObject({ already_created: true, classroom: { id: 'new-1' } });
    expect(mocks.createGithub).not.toHaveBeenCalled();
  });

  it('answers CREATE_IN_PROGRESS when a create of the same user is still running', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      mocks.createGithub.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = () => resolve(created());
          })
      );
      const first = call('user-A', github());
      const second = call('user-A', github({ allow_same_name: true })).catch(e => e);
      await vi.advanceTimersByTimeAsync(CREATE_LOCK_WAIT_MS);
      expect(await second).toMatchObject({ kind: 'rate_limited', code: 'CREATE_IN_PROGRESS' });
      finish();
      expect((await first).created).toBe(true);
      expect(mocks.createGithub).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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
  /** Each refusal's answer, written out: kind and code. */
  const EXPECTED: Record<string, [string, string]> = {
    name_required: ['invalid_params', 'NAME_REQUIRED'],
    import_refused: ['forbidden', 'IMPORT_REFUSED'],
    active_class_limit: ['forbidden', 'ACTIVE_CLASS_LIMIT'],
    not_active_class: ['forbidden', 'NOT_ACTIVE_CLASS'],
    empty_slug: ['invalid_params', 'EMPTY_SLUG'],
    slug_taken: ['invalid_params', 'SLUG_TAKEN'],
    no_github_token: ['forbidden', 'GITHUB_SIGN_IN_REQUIRED'],
    user_not_found: ['internal', 'USER_NOT_FOUND'],
    git_org_not_found: ['not_found', 'GIT_ORG_NOT_FOUND'],
    not_org_admin: ['forbidden', 'NOT_ORG_ADMIN'],
    org_admin_check_failed: ['internal', 'ORG_ADMIN_CHECK_FAILED'],
    github_app_not_connected: ['invalid_params', 'GITHUB_APP_NOT_CONNECTED'],
    github_org_renamed: ['invalid_params', 'GITHUB_ORG_RENAMED'],
    github_rate_limited: ['rate_limited', 'GITHUB_RATE_LIMITED'],
    content_repo_taken: ['invalid_params', 'CONTENT_REPO_TAKEN'],
    content_repo_exists: ['invalid_params', 'CONTENT_REPO_EXISTS'],
    content_repo_race: ['invalid_params', 'CONTENT_REPO_RACE'],
    gitlab_group_required: ['invalid_params', 'GITLAB_GROUP_REQUIRED'],
    gitlab_not_connected: ['forbidden', 'GITLAB_NOT_CONNECTED'],
    gitlab_unreachable: ['internal', 'GITLAB_UNREACHABLE'],
    not_group_admin: ['forbidden', 'NOT_GROUP_ADMIN'],
    gitlab_subgroup_exists: ['invalid_params', 'GITLAB_SUBGROUP_EXISTS'],
    gitlab_subgroup_failed: ['internal', 'GITLAB_SUBGROUP_FAILED'],
  };
  const WITH_SETUP_URL = new Set(['github_app_not_connected', 'gitlab_not_connected']);

  it('answers every refusal reason of the service, and no other', () => {
    expect(Object.keys(CREATE_REFUSAL_ANSWERS).sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
    expect(Object.keys(EXPECTED).sort()).toEqual([...CREATE_REFUSAL_REASONS].sort());
  });

  const cases = [...CREATE_REFUSAL_REASONS].flatMap(reason =>
    (['github', 'gitlab'] as const).map(provider => [reason, provider] as const)
  );
  it.each(cases)('maps %s on %s, the same for a dry run and a create', async (reason, provider) => {
    const refusal = {
      ok: false,
      reason,
      message: `refused: ${reason}`,
      ...(reason === 'active_class_limit'
        ? { activeClassrooms: [{ id: 'act-1', name: 'Current', slug: 'cur' }] }
        : {}),
    };
    mocks.createGithub.mockResolvedValue(refusal);
    mocks.createGitlab.mockResolvedValue(refusal);
    const [kind, code] = EXPECTED[reason];
    const args = (dryRun: boolean) =>
      provider === 'github'
        ? github({ dry_run: dryRun })
        : { provider: 'gitlab', gitlab_group_id: '42', name: 'Intro', dry_run: dryRun };
    for (const dryRun of [true, false]) {
      resetRateLimits();
      const error = await call('user-A', args(dryRun)).catch(e => e);
      expect(error).toMatchObject({ kind, code, message: `refused: ${reason}` });
      expect(Boolean(error.data?.setup_url)).toBe(WITH_SETUP_URL.has(reason));
      if (reason === 'active_class_limit') {
        expect(error.data.active_classrooms).toEqual([{ classroom: 'org-a/cur', name: 'Current' }]);
      }
    }
  });

  it("bounds a Gitlab group's path wherever the answer carries it", async () => {
    const long = `school/${'d'.repeat(1000)}`;
    mocks.createGitlab.mockImplementation(async (args: { dryRun?: boolean }) =>
      args.dryRun
        ? {
            ok: true,
            dryRun: true,
            plan: {
              ...plan,
              provider: 'GITLAB',
              organization: long,
              contentRepo: null,
              subgroupPath: `${long}/intro`,
              import: {
                ...PLANNED_IMPORT,
                source: { ...PLANNED_IMPORT.source, organization: long },
              },
            },
          }
        : created({ importJobId: null, unreachableSourceOrg: long })
    );
    const gitlab = (extra: Record<string, unknown>) => ({
      provider: 'gitlab',
      gitlab_group_id: '42',
      name: 'Intro',
      import: { source: 'org-a/x' },
      ...extra,
    });
    const dry = await call('user-A', gitlab({ dry_run: true }));
    for (const text of [
      dry.would_create.organization,
      dry.would_create.subgroup_path,
      dry.import.source.classroom,
    ]) {
      expect(Array.from(text as string).length).toBeLessThanOrEqual(300);
    }
    const made = await call('user-A', gitlab({ dry_run: false }));
    expect(Array.from(made.import.unreachable_source as string).length).toBeLessThanOrEqual(300);
  });

  it("bounds a refusal's text, which can carry a provider's answer", async () => {
    const page = `<html>${'x'.repeat(5000)}</html>\u0000\u202e`;
    mocks.createGitlab.mockResolvedValue({
      ok: false,
      reason: 'gitlab_unreachable',
      message: page,
    });
    const error = await call('user-A', {
      provider: 'gitlab',
      gitlab_group_id: '42',
      name: 'Intro',
      dry_run: true,
    }).catch(e => e);
    expect(error.code).toBe('GITLAB_UNREACHABLE');
    expect(Array.from(error.message as string).length).toBeLessThanOrEqual(500);
    expect(error.message).not.toContain('\u0000');
    expect(error.message).not.toContain('\u202e');
  });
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
  it('offers the nested group reference to poll the import with', async () => {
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
    expect(result.next).toBe(
      "Poll import_job_get with classroom 'school/dept/intro' until its status is COMPLETED or FAILED."
    );
  });
});
