import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeRepoName } from '@classmoji/utils';

/**
 * A dry run of `classroomCreate.createGithub` / `createGitlab`: every check
 * runs in the create's order and answers the create's refusals, and nothing
 * is written (no transaction, no organization row, no installation repair,
 * nothing on Gitlab, no import run, no audit row, no background run). The
 * plan it answers is what the create would make.
 *
 * The same harness as `classroomCreate.service.test.ts`: the gate, the slug
 * candidates, the content namespace pick and the org-admin read run for
 * real; Github, Gitlab, the database and the services they call are stubbed.
 * The import's plan is `classroomImport.planImport`'s own test, and the slug
 * a real create stores is pinned against Postgres in
 * `classroomCreate.dryRun.integration.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  gitOrgFindUnique: vi.fn(),
  gitOrgCreate: vi.fn(),
  gitOrgUpdate: vi.fn(),
  gitOrgUpsert: vi.fn(),
  classroomFindFirst: vi.fn(),
  classroomFindMany: vi.fn(),
  classroomUpdate: vi.fn(),
  classroomCreate: vi.fn(),
  settingsCreate: vi.fn(),
  membershipCreate: vi.fn(),
  transaction: vi.fn(),
  graphql: vi.fn(),
  reposGet: vi.fn(),
  getUserOctokit: vi.fn(),
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn(),
  listGroups: vi.fn(),
  createSubgroup: vi.fn(),
  getGroup: vi.fn(),
  repositoryExists: vi.fn(),
  listSubgroups: vi.fn(),
  /** Every Gitlab provider method called, by name. */
  gitlabCalls: [] as string[],
  findForUser: vi.fn(),
  getConnectionToken: vi.fn(),
  hostFor: vi.fn(),
  findUserById: vi.fn(),
  repairInstallation: vi.fn(),
  allowanceFor: vi.fn(),
  swapActive: vi.fn(),
  assertCanCreateActive: vi.fn(),
  prepare: vi.fn(),
  run: vi.fn(),
  planImport: vi.fn(),
  deleteById: vi.fn(),
  ensureContentRepo: vi.fn(),
  recordForActor: vi.fn(),
  createWithUniqueClassroomSlug: vi.fn(),
  trigger: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: mocks.trigger } }));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: {
      findUnique: (...a: unknown[]) => mocks.gitOrgFindUnique(...a),
      create: (...a: unknown[]) => mocks.gitOrgCreate(...a),
      update: (...a: unknown[]) => mocks.gitOrgUpdate(...a),
      upsert: (...a: unknown[]) => mocks.gitOrgUpsert(...a),
    },
    classroom: {
      findFirst: (...a: unknown[]) => mocks.classroomFindFirst(...a),
      findMany: (...a: unknown[]) => mocks.classroomFindMany(...a),
      update: (...a: unknown[]) => mocks.classroomUpdate(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => {
      mocks.transaction();
      return fn({
        classroom: { create: (...a: unknown[]) => mocks.classroomCreate(...a) },
        classroomSettings: { create: (...a: unknown[]) => mocks.settingsCreate(...a) },
        classroomMembership: { createMany: (...a: unknown[]) => mocks.membershipCreate(...a) },
      });
    },
  }),
}));

vi.mock('../../git/index.ts', () => ({
  GitHubProvider: { getUserOctokit: (...a: unknown[]) => mocks.getUserOctokit(...a) },
  // Every method the create calls is recorded by name, so a test can say
  // which were used; one without a stub answers as a write would, by throwing.
  GitLabProvider: class {
    constructor() {
      const stubs: Record<string, (...a: unknown[]) => unknown> = {
        listGroups: (...a) => mocks.listGroups(...a),
        createSubgroup: (...a) => mocks.createSubgroup(...a),
        getGroup: (...a) => mocks.getGroup(...a),
        repositoryExists: (...a) => mocks.repositoryExists(...a),
        listSubgroups: (...a) => mocks.listSubgroups(...a),
      };
      return new Proxy(this, {
        get: (_target, name) =>
          typeof name !== 'string' || name === 'then'
            ? undefined
            : (...a: unknown[]) => {
                mocks.gitlabCalls.push(name);
                const stub = stubs[name];
                if (!stub) throw new Error(`unstubbed Gitlab call: ${name}`);
                return stub(...a);
              },
      });
    }
  },
  getGitProvider: (...a: unknown[]) => mocks.getGitProvider(...a),
  ensureClassroomTeam: (...a: unknown[]) => mocks.ensureClassroomTeam(...a),
}));
vi.mock('../user.service.ts', () => ({
  findById: (...a: unknown[]) => mocks.findUserById(...a),
}));
vi.mock('../gitOrganization.service.ts', () => ({
  repairInstallation: (...a: unknown[]) => mocks.repairInstallation(...a),
}));
vi.mock('../classroomLifecycle.service.ts', () => ({
  allowanceFor: (...a: unknown[]) => mocks.allowanceFor(...a),
  swapActive: (...a: unknown[]) => mocks.swapActive(...a),
  assertCanCreateActive: (...a: unknown[]) => mocks.assertCanCreateActive(...a),
  isActiveClassroomLimitError: (error: unknown) =>
    (error as { code?: unknown })?.code === 'ACTIVE_CLASSROOM_LIMIT',
}));
vi.mock('../classroomImport.service.ts', () => ({
  prepare: (...a: unknown[]) => mocks.prepare(...a),
  run: (...a: unknown[]) => mocks.run(...a),
  planImport: (...a: unknown[]) => mocks.planImport(...a),
}));
vi.mock('../classroom.service.ts', () => ({
  deleteById: (...a: unknown[]) => mocks.deleteById(...a),
}));
vi.mock('../page.service.ts', () => ({
  ensureContentRepo: (...a: unknown[]) => mocks.ensureContentRepo(...a),
}));
vi.mock('../gitlabConnection.service.ts', () => ({
  findForUser: (...a: unknown[]) => mocks.findForUser(...a),
  getConnectionToken: (...a: unknown[]) => mocks.getConnectionToken(...a),
}));
vi.mock('../gitlabInstance.service.ts', () => ({
  hostFor: (...a: unknown[]) => mocks.hostFor(...a),
}));
vi.mock('../audit.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../audit.service.ts')>()),
  recordForActor: (...a: unknown[]) => mocks.recordForActor(...a),
}));
vi.mock('../classroomSlug.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../classroomSlug.ts')>()),
  createWithUniqueClassroomSlug: (...a: unknown[]) => mocks.createWithUniqueClassroomSlug(...a),
}));

const { createGithub, createGitlab } = await import('../classroomCreate.service.ts');
const realSlug = await vi.importActual<typeof import('../classroomSlug.ts')>('../classroomSlug.ts');

const TOOLS = {
  import: 'web:classroom.import',
  archiveAndContinue: 'web:classroom.create_archive_and_continue',
};
const CREATOR = {
  userId: 'user-1',
  role: 'OWNER' as const,
  tool: 'web:classroom.create',
  impersonatedBy: null as string | null,
};
const NO_IMPORT = {
  preparedFor: 'user-1',
  sourceClassroomId: undefined,
  configSelections: {},
  contentSelections: {},
  anyConfigSelected: false,
  requestedRepos: [],
  importRequested: false,
  importWarnings: [],
  unreachableSourceOrg: null,
  githubUnavailableNote: null,
};
const GIT_ORG = {
  id: 'org-1',
  provider: 'GITHUB',
  login: 'example-org',
  github_installation_id: '99',
};

/** The slugs already taken, as the slug-candidate read sees them. */
let takenSlugs: string[] = [];

type GithubInput = Partial<Parameters<typeof createGithub>[0]>;
type GitlabInput = Partial<Parameters<typeof createGitlab>[0]>;

const githubArgs = (input: GithubInput = {}) => ({
  userId: 'user-1',
  githubToken: 'gh-token' as string | null,
  gitOrgId: 'org-1',
  name: 'Web Dev',
  actor: CREATOR,
  tools: TOOLS,
  ...input,
});
const gitlabArgs = (input: GitlabInput = {}) => ({
  userId: 'user-1',
  groupId: '7',
  name: 'Web Dev',
  actor: CREATOR,
  tools: TOOLS,
  ...input,
});
const github = (input: GithubInput = {}) => createGithub({ ...githubArgs(input), dryRun: false });
const githubDry = (input: GithubInput = {}) => createGithub({ ...githubArgs(input), dryRun: true });
const gitlab = (input: GitlabInput = {}) => createGitlab({ ...gitlabArgs(input), dryRun: false });
const gitlabDry = (input: GitlabInput = {}) => createGitlab({ ...gitlabArgs(input), dryRun: true });

const planOf = (outcome: Awaited<ReturnType<typeof githubDry>>) => {
  if (!outcome.ok) throw new Error(`expected a plan, got ${outcome.reason}`);
  return outcome.plan;
};

/** Every write the create could make, and nothing a dry run may reach. */
const expectNothingWritten = () => {
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.createWithUniqueClassroomSlug).not.toHaveBeenCalled();
  expect(mocks.classroomCreate).not.toHaveBeenCalled();
  expect(mocks.classroomUpdate).not.toHaveBeenCalled();
  expect(mocks.gitOrgCreate).not.toHaveBeenCalled();
  expect(mocks.gitOrgUpdate).not.toHaveBeenCalled();
  expect(mocks.gitOrgUpsert).not.toHaveBeenCalled();
  expect(mocks.repairInstallation).not.toHaveBeenCalled();
  expect(mocks.createSubgroup).not.toHaveBeenCalled();
  expect(mocks.ensureContentRepo).not.toHaveBeenCalled();
  expect(mocks.ensureClassroomTeam).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.trigger).not.toHaveBeenCalled();
  expect(mocks.recordForActor).not.toHaveBeenCalled();
  expect(mocks.swapActive).not.toHaveBeenCalled();
  expect(mocks.deleteById).not.toHaveBeenCalled();
};

const defaults = () => {
  for (const m of Object.values(mocks)) if (typeof m === 'function') m.mockReset();
  mocks.gitlabCalls.length = 0;
  takenSlugs = [];
  mocks.getUserOctokit.mockReturnValue({
    graphql: (...a: unknown[]) => mocks.graphql(...a),
    rest: { repos: { get: (...a: unknown[]) => mocks.reposGet(...a) } },
  });
  mocks.graphql.mockResolvedValue({
    organization: { login: 'example-org', viewerCanAdminister: true },
  });
  mocks.reposGet.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));
  mocks.findUserById.mockResolvedValue({ id: 'user-1' });
  mocks.gitOrgFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id === 'org-1' ? { ...GIT_ORG } : null
  );
  mocks.classroomFindFirst.mockResolvedValue(null);
  // The content namespace pick and the slug candidates both read classrooms.
  mocks.classroomFindMany.mockImplementation(
    async ({ where }: { where: { slug?: { in: string[] } } }) =>
      where.slug ? where.slug.in.filter(s => takenSlugs.includes(s)).map(slug => ({ slug })) : []
  );
  mocks.classroomCreate.mockImplementation(async ({ data }: { data: { slug: string } }) => ({
    id: 'class-new',
    slug: data.slug,
    status: 'ACTIVE',
  }));
  mocks.settingsCreate.mockResolvedValue({});
  mocks.membershipCreate.mockResolvedValue({});
  mocks.classroomUpdate.mockResolvedValue({});
  mocks.createWithUniqueClassroomSlug.mockImplementation(realSlug.createWithUniqueClassroomSlug);
  mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });
  mocks.assertCanCreateActive.mockResolvedValue(undefined);
  mocks.swapActive.mockResolvedValue(undefined);
  mocks.prepare.mockResolvedValue({ state: NO_IMPORT });
  mocks.planImport.mockResolvedValue({ plan: null });
  mocks.run.mockResolvedValue({
    successMessage: 'Classroom created successfully!',
    importJobId: null,
    importWarnings: [],
    unreachableSourceOrg: null,
    audit: { written: 0, missed: 0 },
  });
  mocks.recordForActor.mockResolvedValue({ written: 1, missed: 0 });
  mocks.ensureClassroomTeam.mockResolvedValue(undefined);
  mocks.findForUser.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: null });
  mocks.hostFor.mockResolvedValue('https://gitlab.com');
  mocks.listGroups.mockResolvedValue([{ id: 7, full_path: 'school/cs' }]);
  mocks.createSubgroup.mockResolvedValue({ full_path: 'school/cs/web-dev' });
  // No group at the class subgroup's path.
  mocks.getGroup.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }));
  // Nor a project there, nor a subgroup of that name.
  mocks.repositoryExists.mockResolvedValue(false);
  mocks.listSubgroups.mockResolvedValue({ subgroups: [], complete: true });
  mocks.gitOrgCreate.mockResolvedValue({ id: 'gl-org-1', login: 'school/cs' });
  mocks.gitOrgUpdate.mockResolvedValue({ id: 'gl-org-1', login: 'school/cs' });
  mocks.ensureContentRepo.mockResolvedValue({ repoName: 'content-web-dev' });
};

beforeEach(() => {
  defaults();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

/** What a passed dry run leaves possible with no import and no class to archive. */
const GITHUB_STILL_POSSIBLE = [
  'active_class_limit',
  'slug_taken',
  'no_github_token',
  'user_not_found',
  'git_org_not_found',
  'not_org_admin',
  'org_admin_check_failed',
  'github_app_not_connected',
  'github_org_renamed',
  'github_rate_limited',
  'content_repo_taken',
  'content_repo_exists',
  'content_repo_race',
];
const GITLAB_STILL_POSSIBLE = [
  'active_class_limit',
  'slug_taken',
  'gitlab_not_connected',
  'gitlab_unreachable',
  'not_group_admin',
  'gitlab_subgroup_exists',
  'gitlab_subgroup_failed',
];

const ALL_TAKEN = () => {
  // The real create learns it from the inserts; the dry run from the read.
  takenSlugs = realSlug.classroomSlugCandidates('web-dev', 'example-org');
  mocks.createWithUniqueClassroomSlug.mockImplementation(async () => {
    throw new realSlug.ClassroomSlugUnavailableError('web-dev', takenSlugs);
  });
};
const ALL_TAKEN_GITLAB = () => {
  takenSlugs = realSlug.classroomSlugCandidates('web-dev', 'cs');
  mocks.createWithUniqueClassroomSlug.mockImplementation(async () => {
    throw new realSlug.ClassroomSlugUnavailableError('web-dev', takenSlugs);
  });
};
const IMPORT_REFUSED = () =>
  mocks.prepare.mockResolvedValue({
    error: 'You must own or teach the source classroom to import from it',
  });
const NO_SLOT = () =>
  mocks.allowanceFor.mockResolvedValue({
    limit: 1,
    active: [{ id: 'class-old', name: 'Old', slug: 'old' }],
    canCreate: false,
  });

describe('a dry run gives every refusal the create gives, with the same reason and message', () => {
  const GITHUB_CASES: Array<[string, () => void, GithubInput?]> = [
    ['no_github_token', () => {}, { githubToken: null }],
    ['user_not_found', () => mocks.findUserById.mockResolvedValue(null)],
    ['name_required', () => {}, { name: '' }],
    ['git_org_not_found', () => {}, { gitOrgId: 'nope' }],
    [
      'git_org_not_found',
      () => mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, provider: 'GITLAB' }),
    ],
    [
      'not_org_admin',
      () =>
        mocks.graphql.mockResolvedValue({
          organization: { login: 'example-org', viewerCanAdminister: false },
        }),
    ],
    ['org_admin_check_failed', () => mocks.graphql.mockRejectedValue(new Error('401'))],
    ['empty_slug', () => {}, { name: '!!!' }],
    ['content_repo_taken', () => mocks.classroomFindFirst.mockResolvedValue({ slug: 'other' })],
    ['content_repo_exists', () => mocks.reposGet.mockResolvedValue({ data: {} })],
    ['import_refused', IMPORT_REFUSED, { importConfig: { sourceClassroomId: 'class-b' } }],
    ['active_class_limit', NO_SLOT],
    ['not_active_class', NO_SLOT, { archiveClassroomId: 'class-not-mine' }],
    ['slug_taken', ALL_TAKEN],
  ];

  it.each(GITHUB_CASES)('Github: %s', async (reason, setup, input = {}) => {
    setup();
    const real = await github(input);
    defaults();
    setup();
    const dry = await githubDry(input);

    expect(real).toMatchObject({ ok: false, reason });
    expect(dry).toEqual(real);
    expectNothingWritten();
  });

  const GITLAB_CASES: Array<[string, () => void, GitlabInput?]> = [
    ['name_required', () => {}, { name: '  ' }],
    ['gitlab_group_required', () => {}, { groupId: '' }],
    ['gitlab_not_connected', () => mocks.findForUser.mockResolvedValue(null)],
    ['import_refused', IMPORT_REFUSED, { importConfig: { sourceClassroomId: 'class-b' } }],
    ['active_class_limit', NO_SLOT],
    ['not_active_class', NO_SLOT, { archiveClassroomId: 'class-not-mine' }],
    ['gitlab_unreachable', () => mocks.listGroups.mockRejectedValue(new Error('Gitlab down'))],
    ['not_group_admin', () => mocks.listGroups.mockResolvedValue([{ id: 8, full_path: 'x' }])],
    ['empty_slug', () => {}, { name: '!!!' }],
    ['slug_taken', ALL_TAKEN_GITLAB],
  ];

  it.each(GITLAB_CASES)('Gitlab: %s', async (reason, setup, input = {}) => {
    setup();
    const real = await gitlab(input);
    defaults();
    setup();
    const dry = await gitlabDry(input);

    expect(real).toMatchObject({ ok: false, reason });
    expect(dry).toEqual(real);
    expectNothingWritten();
  });

  it.each([{ name: 42 }, { name: 42, slug: 'web-dev' }])(
    'Github: a name that is not a string is refused as name_required, as the create refuses it (%o)',
    async input => {
      const real = await github(input);
      defaults();
      const dry = await githubDry(input);
      expect(real).toEqual({
        ok: false,
        reason: 'name_required',
        message: 'Classroom name is required',
      });
      expect(dry).toEqual(real);
      expectNothingWritten();
    }
  );

  it('answers the refusal of an import whose source can no longer be read', async () => {
    mocks.planImport.mockResolvedValue({
      error: 'You must own or teach the source classroom to import from it',
    });
    expect(await githubDry()).toEqual({
      ok: false,
      reason: 'import_refused',
      message: 'You must own or teach the source classroom to import from it',
    });
  });
});

describe('a dry run writes nothing', () => {
  it('Github: checks the organization, the content repo, the import and the gate, then stops', async () => {
    const importConfig = { sourceClassroomId: 'class-src' };
    expect((await githubDry({ importConfig })).ok).toBe(true);

    expect(mocks.graphql).toHaveBeenCalledTimes(1);
    expect(mocks.reposGet).toHaveBeenCalledTimes(1);
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('user-1', importConfig);
    expect(mocks.allowanceFor).toHaveBeenCalledExactlyOnceWith('user-1');
    // The new classroom's organization, for the project template notes, and
    // its login, for the template copies' warnings.
    expect(mocks.planImport).toHaveBeenCalledExactlyOnceWith(NO_IMPORT, 'user-1', {
      provider: 'GITHUB',
      organizationId: 'org-1',
      login: 'example-org',
    });
    expectNothingWritten();
  });

  it('Github: skips the installation repair and says the app would be reconnected', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, github_installation_id: null });

    const plan = planOf(await githubDry());

    expect(plan.checks.app).toBe('will_reconnect');
    expectNothingWritten();
  });

  it('Gitlab: neither records the group nor makes anything on Gitlab', async () => {
    const plan = planOf(await gitlabDry());

    expect(mocks.listGroups).toHaveBeenCalledTimes(1);
    expect(plan.checks.organizationRow).toBe('made_at_create');
    expectNothingWritten();
  });

  it('Gitlab: a group already recorded is read, not updated', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({
      id: 'gl-org-1',
      provider: 'GITLAB',
      login: 'school/cs',
      gitlab_connection_id: 'conn-1',
    });

    expect(planOf(await gitlabDry()).checks.organizationRow).toBe('exists');
    expectNothingWritten();
  });
});

describe('the plan is what the create would make', () => {
  it('Github: the slug and content repository the create then stores', async () => {
    takenSlugs = ['web-dev'];
    const plan = planOf(await githubDry());
    defaults();
    takenSlugs = ['web-dev'];
    // The insert refuses the taken slug as the database would.
    mocks.classroomCreate.mockImplementation(async ({ data }: { data: { slug: string } }) => {
      if (takenSlugs.includes(data.slug)) {
        throw Object.assign(new Error('dup'), {
          code: 'P2002',
          meta: { target: ['slug'] },
        });
      }
      return { id: 'class-new', slug: data.slug, status: 'ACTIVE' };
    });
    await github();
    const stored = mocks.classroomCreate.mock.calls.at(-1)?.[0].data;

    expect(plan).toEqual({
      provider: 'GITHUB',
      organization: 'example-org',
      name: 'Web Dev',
      slug: { requested: 'web-dev', likely: 'web-dev-example-org' },
      status: 'ACTIVE',
      contentRepo: stored.content_repo,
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
      refusalsStillPossible: GITHUB_STILL_POSSIBLE,
    });
    expect(stored.slug).toBe(plan.slug.likely);
  });

  it('Github: the content repository the caller named, and a check Github could not answer', async () => {
    mocks.reposGet.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    const plan = planOf(await githubDry({ contentRepo: 'Course Content!' }));
    expect(plan.contentRepo).toBe(sanitizeRepoName('Course Content!'));
    expect(plan.checks.contentRepo).toBe('unverified');
  });

  it('Gitlab: the class subgroup under the group, on the likely slug', async () => {
    takenSlugs = ['web-dev'];
    const plan = planOf(await gitlabDry());
    expect(plan).toMatchObject({
      provider: 'GITLAB',
      organization: 'school/cs',
      slug: { requested: 'web-dev', likely: 'web-dev-cs' },
      subgroupPath: 'school/cs/web-dev-cs',
      contentRepo: null,
      checks: {
        organizationAdmin: true,
        app: null,
        contentRepo: null,
        subgroup: 'path_available',
      },
    });
    // Reads of the path, a project there and the name, and nothing made.
    expect(mocks.getGroup).toHaveBeenCalledExactlyOnceWith('school/cs/web-dev-cs');
    expect(mocks.repositoryExists).toHaveBeenCalledExactlyOnceWith('school/cs', 'web-dev-cs');
    expect(mocks.listSubgroups).toHaveBeenCalledExactlyOnceWith('school/cs');
    expect([...new Set(mocks.gitlabCalls)].sort()).toEqual([
      'getGroup',
      'listGroups',
      'listSubgroups',
      'repositoryExists',
    ]);
    expectNothingWritten();
  });

  it('Gitlab: a project at the class subgroup path is refused as the create refuses it', async () => {
    mocks.repositoryExists.mockResolvedValue(true);
    const dry = await gitlabDry();
    expectNothingWritten();

    defaults();
    mocks.createSubgroup.mockRejectedValue(Object.assign(new Error('taken'), { status: 422 }));
    mocks.deleteById.mockResolvedValue(undefined);
    expect(dry).toEqual(await gitlab());
    expect(dry).toMatchObject({ ok: false, reason: 'gitlab_subgroup_exists' });
  });

  it.each([
    ['the same name', 'Web Dev'],
    ['the same name but for case', 'web dev'],
  ])(
    'Gitlab: a subgroup with %s at another path is unverified, never path_available',
    async (_case, existing) => {
      mocks.listSubgroups.mockResolvedValue({
        subgroups: [
          { id: 3, path: 'fall-term', name: existing },
          { id: 4, path: 'other', name: 'Web Development' },
        ],
        complete: true,
      });
      expect(planOf(await gitlabDry()).checks.subgroup).toBe('unverified');
      expectNothingWritten();
    }
  );

  it('Gitlab: a name that only contains the classroom name is no clash', async () => {
    mocks.listSubgroups.mockResolvedValue({
      subgroups: [{ id: 4, path: 'other', name: 'Web Development' }],
      complete: true,
    });
    expect(planOf(await gitlabDry()).checks.subgroup).toBe('path_available');
  });

  it('Gitlab: a listing cut off at its page cap is unverified, a same-name sibling may be past it', async () => {
    mocks.listSubgroups.mockResolvedValue({
      subgroups: [{ id: 4, path: 'other', name: 'Other' }],
      complete: false,
    });
    expect(planOf(await gitlabDry()).checks.subgroup).toBe('unverified');
  });

  it.each([
    ['the project read', () => mocks.repositoryExists.mockRejectedValue(new Error('502'))],
    ['the subgroup listing', () => mocks.listSubgroups.mockRejectedValue(new Error('502'))],
  ])('Gitlab: %s failing leaves the check unverified', async (_read, fail) => {
    fail();
    expect(planOf(await gitlabDry()).checks.subgroup).toBe('unverified');
    expectNothingWritten();
  });

  it('Gitlab: a group already at the class subgroup path is refused as the create refuses it', async () => {
    mocks.getGroup.mockResolvedValue({ id: 9, full_path: 'school/cs/web-dev' });
    const dry = await gitlabDry();
    expectNothingWritten();

    defaults();
    mocks.createSubgroup.mockRejectedValue(Object.assign(new Error('taken'), { status: 422 }));
    mocks.deleteById.mockResolvedValue(undefined);
    const real = await gitlab();

    expect(real).toMatchObject({ ok: false, reason: 'gitlab_subgroup_exists' });
    expect(dry).toEqual(real);
  });

  it('Gitlab: a lookup Gitlab does not answer leaves the subgroup check unverified', async () => {
    mocks.getGroup.mockRejectedValue(Object.assign(new Error('boom'), { status: 502 }));
    expect(planOf(await gitlabDry()).checks.subgroup).toBe('unverified');
    mocks.getGroup.mockRejectedValue(new Error('network'));
    expect(planOf(await gitlabDry()).checks.subgroup).toBe('unverified');
    expectNothingWritten();
  });

  it.each([
    ['Github', githubDry],
    ['Gitlab', gitlabDry],
  ] as const)('%s: the time zone, canonical, or none for one that is not', async (_p, dry) => {
    expect(planOf(await dry({ timezone: 'america/new_york' })).timeZone).toBe('America/New_York');
    expect(planOf(await dry({ timezone: 'Mars/Olympus' })).timeZone).toBeNull();
  });

  it.each([
    ['Github', githubDry],
    ['Gitlab', gitlabDry],
  ] as const)(
    '%s: "Archive X and continue" plans the ACTIVE class a successful swap leaves, and names the one archived',
    async (_p, dry) => {
      NO_SLOT();
      const plan = planOf(await dry({ archiveClassroomId: 'class-old' }));
      expect(plan.status).toBe('ACTIVE');
      expect(plan.archiveClassroomId).toBe('class-old');
      expect(mocks.swapActive).not.toHaveBeenCalled();
    }
  );

  it('Github: the same list whatever the installation check says', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, github_installation_id: null });
    expect(planOf(await githubDry()).refusalsStillPossible).toEqual(GITHUB_STILL_POSSIBLE);
  });

  it('Gitlab: the subgroup outcomes whatever the subgroup check says', async () => {
    expect(planOf(await gitlabDry()).refusalsStillPossible).toEqual(GITLAB_STILL_POSSIBLE);
    mocks.getGroup.mockRejectedValue(new Error('network'));
    expect(planOf(await gitlabDry()).refusalsStillPossible).toEqual(GITLAB_STILL_POSSIBLE);
  });

  it.each([
    ['Github', githubDry, GITHUB_STILL_POSSIBLE],
    ['Gitlab', gitlabDry, GITLAB_STILL_POSSIBLE],
  ] as const)(
    '%s: an import adds import_refused, a class to archive not_active_class',
    async (_p, dry, plain) => {
      mocks.planImport.mockResolvedValue({ plan: { source: { id: 'class-src' } } });
      NO_SLOT();
      const list = planOf(await dry({ archiveClassroomId: 'class-old' })).refusalsStillPossible;
      expect(list).toEqual(
        expect.arrayContaining([...plain, 'import_refused', 'not_active_class'])
      );
      expect(list).toHaveLength(plain.length + 2);
    }
  );

  it.each([
    ['Github', githubDry, github],
    ['Gitlab', gitlabDry, gitlab],
  ] as const)(
    '%s: a class to archive named with a free slot still lists not_active_class',
    async (_p, dry, real) => {
      // A free slot: the gate archives nothing, and the dry run passes.
      const plan = planOf(await dry({ archiveClassroomId: 'class-a' }));
      expect(plan).toMatchObject({ status: 'ACTIVE', archiveClassroomId: null });
      expect(plan.refusalsStillPossible).toContain('not_active_class');

      // Meanwhile the slot is taken by another class: the create refuses the one named.
      NO_SLOT();
      expect(await real({ archiveClassroomId: 'class-a' })).toMatchObject({
        ok: false,
        reason: 'not_active_class',
      });
    }
  );

  it('an empty class to archive is no class named', async () => {
    expect(planOf(await githubDry({ archiveClassroomId: '' })).refusalsStillPossible).not.toContain(
      'not_active_class'
    );
  });

  it("carries the import's plan as `planImport` answers it", async () => {
    const importPlan = { source: { id: 'class-src' }, counts: { quizzes: 3 } };
    mocks.planImport.mockResolvedValue({ plan: importPlan });
    expect(planOf(await githubDry()).import).toBe(importPlan);
  });
});
