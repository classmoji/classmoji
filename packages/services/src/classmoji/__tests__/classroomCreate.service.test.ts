import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `classroomCreate.createGithub` and `createGitlab`: the create wizard's
 * sequence, moved from the webapp's create-classroom action (its tests moved
 * with it; the route's own job, building the actor and answering with the
 * outcome, stays tested there: apps/webapp `_user.create-classroom`
 * `action.test.ts`).
 *
 * The Free plan gate (`classroomCreateGate.ts`), the slug retry
 * (`classroomSlug.ts`), the content namespace pick and the org-admin read run
 * for real; the services they call, Github and Gitlab, and the database are
 * stubbed. What the import copies is `classroomImport`'s own tests.
 */

const mocks = vi.hoisted(() => ({
  // Database
  gitOrgFindUnique: vi.fn(),
  gitOrgCreate: vi.fn(),
  gitOrgUpdate: vi.fn(),
  classroomFindFirst: vi.fn(),
  classroomFindMany: vi.fn(),
  classroomUpdate: vi.fn(),
  classroomCreate: vi.fn(),
  settingsCreate: vi.fn(),
  membershipCreate: vi.fn(),
  transaction: vi.fn(),
  // Github
  graphql: vi.fn(),
  reposGet: vi.fn(),
  getUserOctokit: vi.fn(),
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn(),
  // Gitlab
  gitlabProviderArgs: vi.fn(),
  listGroups: vi.fn(),
  createSubgroup: vi.fn(),
  findForUser: vi.fn(),
  getConnectionToken: vi.fn(),
  hostFor: vi.fn(),
  // Services
  findUserById: vi.fn(),
  repairInstallation: vi.fn(),
  allowanceFor: vi.fn(),
  swapActive: vi.fn(),
  assertCanCreateActive: vi.fn(),
  prepare: vi.fn(),
  run: vi.fn(),
  deleteById: vi.fn(),
  ensureContentRepo: vi.fn(),
  recordForActor: vi.fn(),
  createWithUniqueClassroomSlug: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: {
      findUnique: (...a: unknown[]) => mocks.gitOrgFindUnique(...a),
      create: (...a: unknown[]) => mocks.gitOrgCreate(...a),
      update: (...a: unknown[]) => mocks.gitOrgUpdate(...a),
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
  GitLabProvider: class {
    constructor(...a: unknown[]) {
      mocks.gitlabProviderArgs(...a);
    }
    listGroups = (...a: unknown[]) => mocks.listGroups(...a);
    createSubgroup = (...a: unknown[]) => mocks.createSubgroup(...a);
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

const { createGithub, createGitlab, GITHUB_REQUIRED_MESSAGE } =
  await import('../classroomCreate.service.ts');
const { actorAuditRow } = await import('../audit.service.ts');
const realSlug = await vi.importActual<typeof import('../classroomSlug.ts')>('../classroomSlug.ts');

type Outcome = Awaited<ReturnType<typeof createGithub>>;

/** What `run` answers when it wrote no row (the background run writes its own). */
const NO_ROWS = { written: 0, missed: 0 };

const TOOLS = {
  import: 'web:classroom.import',
  archiveAndContinue: 'web:classroom.create_archive_and_continue',
};
/** The creator as the web builds them (`auditActor`, OWNER, `web:classroom.create`). */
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
  login: 'cs52-org',
  github_installation_id: '99',
};

const github = (input: Partial<Parameters<typeof createGithub>[0]> = {}) =>
  createGithub({
    userId: 'user-1',
    githubToken: 'gh-token',
    gitOrgId: 'org-1',
    name: 'Web Dev',
    actor: CREATOR,
    tools: TOOLS,
    ...input,
  });

const gitlab = (input: Partial<Parameters<typeof createGitlab>[0]> = {}) =>
  createGitlab({
    userId: 'user-1',
    groupId: '7',
    name: 'Web Dev',
    actor: CREATOR,
    tools: TOOLS,
    ...input,
  });

const refusal = (outcome: Outcome) => {
  if (outcome.ok) throw new Error('expected a refusal');
  return outcome;
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  mocks.getUserOctokit.mockReturnValue({
    graphql: (...a: unknown[]) => mocks.graphql(...a),
    rest: { repos: { get: (...a: unknown[]) => mocks.reposGet(...a) } },
  });
  mocks.graphql.mockResolvedValue({
    organization: { login: 'cs52-org', viewerCanAdminister: true },
  });
  // The content repo does not exist yet — the normal path to creation.
  mocks.reposGet.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));
  mocks.findUserById.mockResolvedValue({ id: 'user-1' });
  mocks.gitOrgFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id === 'org-1' ? { ...GIT_ORG } : null
  );
  mocks.classroomFindFirst.mockResolvedValue(null);
  mocks.classroomFindMany.mockResolvedValue([]);
  mocks.classroomCreate.mockResolvedValue({ id: 'class-new', slug: 'web-dev', status: 'ACTIVE' });
  mocks.settingsCreate.mockResolvedValue({});
  mocks.membershipCreate.mockResolvedValue({});
  mocks.classroomUpdate.mockResolvedValue({});
  mocks.createWithUniqueClassroomSlug.mockImplementation(realSlug.createWithUniqueClassroomSlug);
  mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });
  mocks.assertCanCreateActive.mockResolvedValue(undefined);
  mocks.swapActive.mockResolvedValue(undefined);
  mocks.prepare.mockResolvedValue({ state: NO_IMPORT });
  mocks.run.mockResolvedValue({
    successMessage: 'Classroom created successfully!',
    importJobId: null,
    importWarnings: [],
    unreachableSourceOrg: null,
    audit: NO_ROWS,
  });
  mocks.recordForActor.mockResolvedValue({ written: 1, missed: 0 });
  mocks.ensureClassroomTeam.mockResolvedValue(undefined);
  mocks.findForUser.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: null });
  mocks.hostFor.mockResolvedValue('https://gitlab.com');
  mocks.listGroups.mockResolvedValue([{ id: 7, full_path: 'school/cs' }]);
  mocks.createSubgroup.mockResolvedValue({ full_path: 'school/cs/web-dev' });
  mocks.gitOrgCreate.mockResolvedValue({ id: 'gl-org-1', login: 'school/cs' });
  mocks.ensureContentRepo.mockResolvedValue({ repoName: 'content-web-dev' });
});

// ─── The installation guard (moved from action.installationGuard.test.ts) ────

/**
 * The installation guard is the last thing standing between a
 * GitOrganization row with no `github_installation_id` and a half-built
 * classroom: `getGitProvider` throws on such a row, AFTER the transaction has
 * created the classroom. Two properties are pinned: the repair is asked with
 * `bypassCooldown` (a create is deliberate, not a poll), and a repaired row
 * whose `login` has MOVED is refused (the org-admin check ran on the old one).
 */
describe('createGithub: the installation guard', () => {
  /**
   * The name slugifies to nothing. The slug check sits immediately AFTER the
   * guard, so its refusal is the cheapest proof the guard let the create through.
   */
  const PAST_THE_GUARD =
    'That name has no letters or numbers to build a URL from — add some, or set a slug';

  beforeEach(() => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, github_installation_id: null });
    mocks.repairInstallation.mockResolvedValue({
      status: 'connected',
      org: { ...GIT_ORG, github_installation_id: '4242' },
    });
  });
  const guarded = () => github({ name: '???' });

  it('bypasses the local cooldown — a create is deliberate, not a poll', async () => {
    await guarded();
    expect(mocks.repairInstallation).toHaveBeenCalledWith('org-1', { bypassCooldown: true });
  });

  it('carries on once the repair hands back an installation id', async () => {
    expect(refusal(await guarded())).toEqual({
      ok: false,
      reason: 'empty_slug',
      message: PAST_THE_GUARD,
    });
  });

  it.each(['connected', 'already-connected'])(
    'refuses a repaired row that came back under a different login (%s)',
    async status => {
      mocks.repairInstallation.mockResolvedValue({
        status,
        org: { ...GIT_ORG, login: 'cs52-org-renamed', github_installation_id: '4242' },
      });
      expect(refusal(await guarded())).toEqual({
        ok: false,
        reason: 'github_org_renamed',
        message:
          'The Github organization for this classroom has changed name; reload and try again.',
      });
    }
  );

  it('names GitHub in the rate-limited message, since only GitHub can cause it now', async () => {
    mocks.repairInstallation.mockResolvedValue({ status: 'rate-limited', retryAfterSeconds: 37 });
    expect(refusal(await guarded())).toEqual({
      ok: false,
      reason: 'github_rate_limited',
      message: 'Github is rate limiting installation checks; try again in 37 seconds.',
    });
  });

  it('asks the owner to install the app on every other outcome', async () => {
    for (const status of ['not-installed', 'suspended', 'wrong-app', 'not-found', 'error']) {
      mocks.repairInstallation.mockResolvedValue({ status });
      expect(refusal(await guarded())).toEqual({
        ok: false,
        reason: 'github_app_not_connected',
        message: 'Connect the Classmoji Github app to cs52-org before creating a classroom.',
      });
    }
  });

  it('refuses a connected answer that carries no installation id', async () => {
    mocks.repairInstallation.mockResolvedValue({
      status: 'connected',
      org: { ...GIT_ORG, github_installation_id: null },
    });
    expect(refusal(await guarded()).reason).toBe('github_app_not_connected');
  });

  it('never asks about an org that already has an installation id', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG });
    expect(refusal(await guarded()).message).toBe(PAST_THE_GUARD);
    expect(mocks.repairInstallation).not.toHaveBeenCalled();
  });

  it('never asks about a non-GitHub org', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, provider: 'GITLAB' });
    await guarded();
    expect(mocks.repairInstallation).not.toHaveBeenCalled();
  });
});

/**
 * The creator's browser zone seeds the new classroom's time zone. The
 * transaction runs for real against a fake `tx`; the slug helper then reports
 * every slug taken, which stops the create right after the settings row.
 */
describe('createGithub: the initial time zone', () => {
  const createWith = async (timezone: unknown) => {
    mocks.createWithUniqueClassroomSlug.mockImplementation(
      async (_opts: unknown, build: (slug: string) => Promise<unknown>) => {
        await build('web-dev');
        throw new realSlug.ClassroomSlugUnavailableError('web-dev', ['web-dev']);
      }
    );
    expect(refusal(await github({ timezone })).reason).toBe('slug_taken');
    return (mocks.settingsCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
  };

  it("stores the creator's browser zone, canonicalized", async () => {
    expect(await createWith('america/new_york')).toEqual({
      classroom_id: 'class-new',
      timezone: 'America/New_York',
    });
  });

  it('starts with no zone when the browser sent none, or an invalid one', async () => {
    expect((await createWith(undefined)).timezone).toBeNull();
    mocks.settingsCreate.mockClear();
    expect((await createWith('Mars/Olympus')).timezone).toBeNull();
  });
});

// ─── The CREATE row (moved from createAudit.test.ts) ─────────────────────────

/**
 * A new classroom's first audit row: CLASSROOM / CREATE in that classroom,
 * for its creator as OWNER, under the actor's tool, once the classroom exists
 * (Github: after the creating transaction; Gitlab: once its subgroup is made,
 * since a classroom without one is undone) and before the import. One row per
 * classroom; a refused create, or a Gitlab create that is undone, writes none.
 */
describe('the CREATE row', () => {
  it('Github: one CLASSROOM / CREATE row in the new classroom, after the create, before the import', async () => {
    const order: string[] = [];
    mocks.classroomCreate.mockImplementation(async () => {
      order.push('create');
      return { id: 'class-new', slug: 'web-dev', status: 'ACTIVE' };
    });
    mocks.recordForActor.mockImplementation(async () => {
      order.push('audit');
      return { written: 1, missed: 0 };
    });
    mocks.run.mockImplementation(async () => {
      order.push('import');
      return { successMessage: 'ok', importJobId: null, importWarnings: [], audit: NO_ROWS };
    });

    const outcome = await github();

    expect(outcome).toMatchObject({ ok: true, classroom: { id: 'class-new', slug: 'web-dev' } });
    expect(order).toEqual(['create', 'audit', 'import']);
    expect(mocks.recordForActor).toHaveBeenCalledExactlyOnceWith(CREATOR, {
      classroomId: 'class-new',
      action: 'CREATE',
      resourceType: 'CLASSROOM',
      resourceId: 'class-new',
      data: {
        provider: 'GITHUB',
        git_organization_id: 'org-1',
        status: 'ACTIVE',
        creator_roles: 'OWNER,ASSISTANT,STUDENT(test)',
      },
    });
  });

  it('names the source classroom of an import', async () => {
    mocks.prepare.mockResolvedValue({
      state: { ...NO_IMPORT, sourceClassroomId: 'class-src', importRequested: true },
    });
    await github();
    expect(mocks.recordForActor.mock.calls[0][1].data).toMatchObject({
      import_source_classroom_id: 'class-src',
    });
  });

  it.each([
    ['Github', github],
    ['Gitlab', gitlab],
  ] as const)('%s: the outcome reports the written CREATE row', async (_provider, create) => {
    expect(await create()).toMatchObject({ ok: true, audit: { written: 1, missed: 0 } });
  });

  it.each([
    ['Github', github],
    ['Gitlab', gitlab],
  ] as const)(
    '%s: a CREATE row not written is reported as missed, and the create still succeeds',
    async (_provider, create) => {
      mocks.recordForActor.mockResolvedValue({ written: 0, missed: 1 });

      const outcome = await create();

      expect(outcome).toMatchObject({
        ok: true,
        classroom: { id: 'class-new', slug: 'web-dev' },
        successMessage: 'Classroom created successfully!',
        activationWarning: null,
        audit: { written: 0, missed: 1 },
      });
      expect(mocks.run).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['Github', github],
    ['Gitlab', gitlab],
  ] as const)(
    "%s: the outcome adds the import's rows to the CREATE row, written and missed",
    async (_provider, create) => {
      mocks.run.mockResolvedValue({
        successMessage: 'ok',
        importJobId: 'job-1',
        importWarnings: [],
        unreachableSourceOrg: null,
        audit: { written: 1, missed: 0 },
      });
      expect(await create()).toMatchObject({ ok: true, audit: { written: 2, missed: 0 } });

      mocks.recordForActor.mockResolvedValue({ written: 0, missed: 1 });
      mocks.run.mockResolvedValue({
        successMessage: 'ok',
        importJobId: 'job-1',
        importWarnings: [],
        unreachableSourceOrg: null,
        audit: { written: 0, missed: 1 },
      });
      expect(await create()).toMatchObject({ ok: true, audit: { written: 0, missed: 2 } });
    }
  );

  it('a refused create writes no row', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: false });
    expect(refusal(await github()).reason).toBe('active_class_limit');
    expect(mocks.classroomCreate).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it('Gitlab: one CLASSROOM / CREATE row once the class subgroup exists', async () => {
    const order: string[] = [];
    mocks.classroomUpdate.mockImplementation(async () => {
      order.push('subgroup');
      return {};
    });
    mocks.recordForActor.mockImplementation(async () => {
      order.push('audit');
      return { written: 1, missed: 0 };
    });
    mocks.run.mockImplementation(async () => {
      order.push('import');
      return { successMessage: 'ok', importJobId: null, importWarnings: [], audit: NO_ROWS };
    });

    expect(await gitlab()).toMatchObject({ ok: true, classroom: { slug: 'web-dev' } });
    expect(order).toEqual(['subgroup', 'audit', 'import']);
    expect(mocks.recordForActor).toHaveBeenCalledExactlyOnceWith(CREATOR, {
      classroomId: 'class-new',
      action: 'CREATE',
      resourceType: 'CLASSROOM',
      resourceId: 'class-new',
      data: {
        provider: 'GITLAB',
        git_organization_id: 'gl-org-1',
        status: 'ACTIVE',
        creator_roles: 'OWNER,ASSISTANT,STUDENT(test)',
      },
    });
  });

  it('Gitlab: a create undone for want of its subgroup writes no CREATE row', async () => {
    mocks.createSubgroup.mockRejectedValue(Object.assign(new Error('taken'), { status: 422 }));
    mocks.deleteById.mockResolvedValue(undefined);

    expect(refusal(await gitlab())).toEqual({
      ok: false,
      reason: 'gitlab_subgroup_exists',
      message:
        "A subgroup named 'web-dev' already exists in school/cs on Gitlab. Pick a different classroom name, or rename or remove that subgroup.",
    });
    expect(mocks.deleteById).toHaveBeenCalledExactlyOnceWith('class-new', {
      actorId: 'user-1',
      reason: 'create_rollback',
    });
    expect(mocks.recordForActor).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('Gitlab: a subgroup that fails otherwise says why', async () => {
    mocks.createSubgroup.mockRejectedValue(new Error('boom'));
    mocks.deleteById.mockResolvedValue(undefined);
    expect(refusal(await gitlab())).toEqual({
      ok: false,
      reason: 'gitlab_subgroup_failed',
      message: 'Could not create the class subgroup on Gitlab: boom',
    });
  });

  /**
   * The row the web's `addClassroomAuditLog` wrote before the move, under View
   * as, built by hand from its `writeAuditRow` shape: the same row must come
   * out of the actor the web now passes (`auditActor`, no `clientId`/`via`).
   */
  it('under View as, the row is the one addClassroomAuditLog wrote', async () => {
    const viewedAs = { ...CREATOR, impersonatedBy: 'admin-1' };
    await github({ actor: viewedAs });

    const [actor, row] = mocks.recordForActor.mock.calls[0];
    expect(actorAuditRow(actor, row)).toEqual({
      classroom_id: 'class-new',
      user_id: 'user-1',
      role: 'OWNER',
      resource_id: 'class-new',
      resource_type: 'CLASSROOM',
      action: 'CREATE',
      data: {
        tool: 'web:classroom.create',
        provider: 'GITHUB',
        git_organization_id: 'org-1',
        status: 'ACTIVE',
        creator_roles: 'OWNER,ASSISTANT,STUDENT(test)',
        impersonated_by: 'admin-1',
      },
    });
  });
});

// ─── The import (moved from action.quizImport.test.ts and createAudit.test.ts) ─

/**
 * The import's checks (`classroomImport.prepare`) run with the caller's
 * import config before the classroom exists, and can refuse the create; the
 * import itself (`classroomImport.run`) runs on the classroom just created,
 * after its owner membership exists, for the creator under `tools.import`.
 */
describe('the import', () => {
  const IMPORT_CONFIG = {
    sourceClassroomId: 'source-1',
    repositories: [{ id: 'repo-1', includeQuizzes: true }],
    config: {},
    content: { modules: true },
  };
  const STATE = { ...NO_IMPORT, sourceClassroomId: 'source-1', importRequested: true };

  it("Github: checks the import before the classroom exists, with the caller's import config", async () => {
    mocks.prepare.mockResolvedValue({ state: STATE });
    await github({ importConfig: IMPORT_CONFIG });

    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('user-1', IMPORT_CONFIG);
    expect(mocks.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.membershipCreate.mock.invocationCallOrder[0]
    );
  });

  it('Gitlab: passes no import config as null', async () => {
    await gitlab();
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith('user-1', null);
  });

  it.each([
    ['Github', () => github({ importConfig: IMPORT_CONFIG, studentsUseGit: false })],
    ['Gitlab', () => gitlab({ importConfig: IMPORT_CONFIG, studentsUseGit: false })],
  ])(
    '%s: refuses to copy repositories into a class whose students need no git account',
    async (_provider, create) => {
      mocks.prepare.mockResolvedValue({
        state: { ...STATE, requestedRepos: [{ repositoryId: 'repo-1' }] },
      });

      expect(refusal(await create())).toMatchObject({ ok: false, reason: 'import_refused' });
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.run).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['Github', () => github({ importConfig: IMPORT_CONFIG })],
    ['Gitlab', () => gitlab({ importConfig: IMPORT_CONFIG })],
  ])('%s: creates nothing when the import checks refuse', async (_provider, create) => {
    mocks.prepare.mockResolvedValue({
      error: 'You must own or teach the source classroom to import from it',
    });

    expect(refusal(await create())).toEqual({
      ok: false,
      reason: 'import_refused',
      message: 'You must own or teach the source classroom to import from it',
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.gitOrgCreate).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('Github: imports into the classroom just created, after its owner membership, for the creator under the import tool', async () => {
    mocks.prepare.mockResolvedValue({ state: STATE });
    mocks.run.mockResolvedValue({
      successMessage: 'Classroom created successfully!',
      importJobId: 'job-1',
      importWarnings: ['w'],
      unreachableSourceOrg: 'old-org',
      audit: NO_ROWS,
    });

    expect(await github({ importConfig: IMPORT_CONFIG })).toEqual({
      ok: true,
      classroom: { id: 'class-new', slug: 'web-dev' },
      successMessage: 'Classroom created successfully!',
      activationWarning: null,
      importJobId: 'job-1',
      importWarnings: ['w'],
      unreachableSourceOrg: 'old-org',
      audit: { written: 1, missed: 0 },
    });
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith({
      state: STATE,
      classroom: { id: 'class-new', slug: 'web-dev', status: 'ACTIVE' },
      gitOrgLogin: 'cs52-org',
      target: { provider: 'GITHUB', organizationId: 'org-1' },
      actor: { ...CREATOR, tool: 'web:classroom.import' },
      beforeBackground: expect.any(Function),
    });
    // The creator holds every role, plus a test student ("Student view").
    expect(mocks.membershipCreate).toHaveBeenCalledWith({
      data: [
        {
          classroom_id: 'class-new',
          user_id: 'user-1',
          role: 'OWNER',
          has_accepted_invite: true,
          is_test_student: false,
        },
        {
          classroom_id: 'class-new',
          user_id: 'user-1',
          role: 'ASSISTANT',
          has_accepted_invite: true,
          is_test_student: false,
        },
        {
          classroom_id: 'class-new',
          user_id: 'user-1',
          role: 'STUDENT',
          has_accepted_invite: true,
          is_test_student: true,
        },
      ],
    });
    expect(mocks.membershipCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.run.mock.invocationCallOrder[0]
    );
  });

  it("Github: the import's hand-off makes the classroom's two Github teams", async () => {
    mocks.getGitProvider.mockReturnValue('provider');
    mocks.run.mockImplementation(async ({ beforeBackground }) => {
      await beforeBackground();
      return { successMessage: 'ok', importJobId: null, importWarnings: [], audit: NO_ROWS };
    });
    await github();
    expect(mocks.ensureClassroomTeam.mock.calls.map(c => [c[0], c[1], c[3]])).toEqual([
      ['provider', 'cs52-org', 'STUDENT'],
      ['provider', 'cs52-org', 'ASSISTANT'],
    ]);
  });

  it('Gitlab: hands the import the creator under the import tool, with the viewing admin', async () => {
    const viewedAs = { ...CREATOR, impersonatedBy: 'admin-1' };
    await gitlab({ actor: viewedAs });
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith({
      state: NO_IMPORT,
      classroom: { id: 'class-new', slug: 'web-dev', status: 'ACTIVE' },
      gitOrgLogin: 'school/cs',
      target: { provider: 'GITLAB', organizationId: 'gl-org-1' },
      actor: { ...viewedAs, tool: 'web:classroom.import' },
    });
  });
});

// ─── Refusals, in each provider's order ──────────────────────────────────────

describe('createGithub refusals', () => {
  it('refuses without a Github token before reading anything', async () => {
    expect(refusal(await github({ githubToken: null }))).toEqual({
      ok: false,
      reason: 'no_github_token',
      message: GITHUB_REQUIRED_MESSAGE,
    });
    expect(GITHUB_REQUIRED_MESSAGE).toBe('Creating a classroom currently requires Github.');
    expect(mocks.findUserById).not.toHaveBeenCalled();
  });

  it.each([
    ['user_not_found', 'Unauthorized', () => mocks.findUserById.mockResolvedValue(null), {}],
    ['name_required', 'Classroom name is required', () => {}, { name: '' }],
    ['git_org_not_found', 'Github organization not found', () => {}, { gitOrgId: 'nope' }],
    [
      'content_repo_taken',
      "Content repo 'content-web-dev' is already used by classroom 'other' in this organization — pick a different name",
      () => mocks.classroomFindFirst.mockResolvedValue({ slug: 'other' }),
      {},
    ],
    [
      'content_repo_exists',
      "Repository 'content-web-dev' already exists in cs52-org — content repos must be created fresh; pick another name",
      () => mocks.reposGet.mockResolvedValue({ data: {} }),
      {},
    ],
    [
      'org_admin_check_failed',
      'Unable to verify organization membership',
      () => mocks.graphql.mockRejectedValue(new Error('401')),
      {},
    ],
  ] as const)('%s', async (reason, message, arrange, input) => {
    arrange();
    expect(refusal(await github(input))).toEqual({ ok: false, reason, message });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses a row that is not a Github organization as not found, before the admin check', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ ...GIT_ORG, provider: 'GITLAB' });

    expect(refusal(await github())).toEqual({
      ok: false,
      reason: 'git_org_not_found',
      message: 'Github organization not found',
    });
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.repairInstallation).not.toHaveBeenCalled();
    expect(mocks.classroomFindFirst).not.toHaveBeenCalled();
    expect(mocks.reposGet).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.allowanceFor).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it('asks Github about a Github organization row, and creates in it', async () => {
    expect(await github()).toMatchObject({ ok: true, classroom: { id: 'class-new' } });
    expect(mocks.gitOrgFindUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: 'org-1' } });
    expect(mocks.graphql).toHaveBeenCalledTimes(1);
    expect(mocks.classroomCreate.mock.calls[0][0].data.git_org_id).toBe('org-1');
  });

  it('uses the content repo the caller named, sanitized', async () => {
    await github({ contentRepo: 'My Content!' });
    expect(mocks.classroomCreate.mock.calls[0][0].data.content_repo).toBe('my-content');
  });

  it('answers the in-transaction limit with the classes that hold the slot (or none)', async () => {
    mocks.assertCanCreateActive.mockRejectedValue(
      Object.assign(new Error('limit'), { code: 'ACTIVE_CLASSROOM_LIMIT', activeClassrooms: null })
    );
    expect(refusal(await github())).toEqual({
      ok: false,
      reason: 'active_class_limit',
      message: 'limit',
      activeClassrooms: [],
    });
  });

  it('answers a content repo taken by a race (P2002) on Github only', async () => {
    mocks.classroomCreate.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    expect(refusal(await github()).reason).toBe('content_repo_race');
    mocks.classroomCreate.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(gitlab()).rejects.toThrow('dup');
  });

  it('rethrows what it does not expect', async () => {
    mocks.classroomCreate.mockRejectedValue(new Error('db down'));
    await expect(github()).rejects.toThrow('db down');
  });

  it('words a taken slug for Github', async () => {
    mocks.createWithUniqueClassroomSlug.mockRejectedValue(
      new realSlug.ClassroomSlugUnavailableError('web-dev', [])
    );
    expect(refusal(await github()).message).toBe(
      "'web-dev' and every variation of it are already taken — pick a different slug"
    );
  });

  it('refuses an actor that is not the creating OWNER, as a programmer error', async () => {
    await expect(github({ actor: { ...CREATOR, userId: 'user-2' } })).rejects.toThrow(
      'the actor must be the creating user'
    );
    await expect(gitlab({ actor: { ...CREATOR, role: 'TEACHER' } })).rejects.toThrow(
      'the actor must be the creating user'
    );
  });
});

describe('createGitlab refusals', () => {
  it.each([
    ['name_required', 'Classroom name is required', () => {}, { name: '   ' }],
    ['gitlab_group_required', 'Pick a Gitlab group', () => {}, { groupId: undefined }],
    [
      'gitlab_not_connected',
      'Connect Gitlab first.',
      () => mocks.findForUser.mockResolvedValue(null),
      {},
    ],
    [
      'gitlab_unreachable',
      'Gitlab said no',
      () => mocks.listGroups.mockRejectedValue(new Error('Gitlab said no')),
      {},
    ],
  ] as const)('%s', async (reason, message, arrange, input) => {
    arrange();
    expect(refusal(await gitlab(input))).toEqual({ ok: false, reason, message });
    expect(mocks.gitOrgCreate).not.toHaveBeenCalled();
  });

  it('records the group before it refuses an empty slug, worded for Gitlab', async () => {
    expect(refusal(await gitlab({ name: '???' }))).toEqual({
      ok: false,
      reason: 'empty_slug',
      message: 'That name has no letters or numbers to build a URL from — add some',
    });
    expect(mocks.gitOrgCreate).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('trims the name, and words a taken slug for Gitlab', async () => {
    mocks.createWithUniqueClassroomSlug.mockRejectedValue(
      new realSlug.ClassroomSlugUnavailableError('web-dev', [])
    );
    expect(refusal(await gitlab({ name: '  Web Dev  ' })).message).toBe(
      "'web-dev' and every variation of it are already taken — pick another name"
    );
  });

  it('keeps the backing connection of a group already recorded', async () => {
    mocks.gitOrgFindUnique.mockResolvedValue({ id: 'gl-org-1', gitlab_connection_id: 'conn-0' });
    mocks.gitOrgUpdate.mockResolvedValue({ id: 'gl-org-1', login: 'school/cs' });
    await gitlab();
    expect(mocks.gitOrgUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'gl-org-1' },
      data: { login: 'school/cs', base_url: 'https://gitlab.com' },
    });
  });
});

// ─── The Gitlab create's order, group row and subgroups ──────────────────────

/**
 * On Gitlab the import checks and the Free plan gate run before the group is
 * looked up among the groups the user's connection administers.
 */
describe('createGitlab: the checks before the group', () => {
  it('answers a refused import, not the group check, for a user with no rights on the group', async () => {
    mocks.prepare.mockResolvedValue({
      error: 'You must own or teach the source classroom to import from it',
    });
    mocks.listGroups.mockResolvedValue([]);

    expect(refusal(await gitlab({ importConfig: { sourceClassroomId: 'src' } }))).toEqual({
      ok: false,
      reason: 'import_refused',
      message: 'You must own or teach the source classroom to import from it',
    });
    expect(mocks.listGroups).not.toHaveBeenCalled();
    expect(mocks.allowanceFor).not.toHaveBeenCalled();
  });

  it('answers the active-class limit, not the group check, for a user with no rights on the group', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: false });
    mocks.listGroups.mockResolvedValue([]);

    expect(refusal(await gitlab()).reason).toBe('active_class_limit');
    expect(mocks.listGroups).not.toHaveBeenCalled();
  });

  it('reads the groups only after the import check and the gate', async () => {
    await gitlab();
    const listed = mocks.listGroups.mock.invocationCallOrder[0];
    expect(mocks.prepare.mock.invocationCallOrder[0]).toBeLessThan(listed);
    expect(mocks.allowanceFor.mock.invocationCallOrder[0]).toBeLessThan(listed);
  });
});

/**
 * The group's organization row: its provider id is the group id, scoped by
 * the connection's instance on a self-managed Gitlab (`scopeGitlabId`), and
 * bare on gitlab.com.
 */
describe('createGitlab: the organization row', () => {
  it('scopes the provider id and records the instance on a self-managed Gitlab', async () => {
    mocks.findForUser.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: 'inst-1' });
    mocks.hostFor.mockResolvedValue('https://gitlab.school.edu');

    await gitlab();

    expect(mocks.hostFor).toHaveBeenCalledExactlyOnceWith('inst-1');
    expect(mocks.gitOrgFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: 'inst-1:7' } },
    });
    expect(mocks.gitOrgCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        provider: 'GITLAB',
        provider_id: 'inst-1:7',
        login: 'school/cs',
        base_url: 'https://gitlab.school.edu',
        gitlab_instance_id: 'inst-1',
        gitlab_connection_id: 'conn-1',
      },
    });
  });

  it.each([null, ''])('uses the bare group id on gitlab.com (instance %j)', async instance => {
    mocks.findForUser.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: instance });

    await gitlab();

    expect(mocks.gitOrgFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: '7' } },
    });
    expect(mocks.gitOrgCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        provider: 'GITLAB',
        provider_id: '7',
        login: 'school/cs',
        base_url: 'https://gitlab.com',
        gitlab_instance_id: instance,
        gitlab_connection_id: 'conn-1',
      },
    });
  });
});

/**
 * The class subgroup is made fresh (never adopted) and marked as made, then
 * the CREATE row, then the group's Templates subgroup, the class's Projects
 * and Teams subgroups and its Content project, then the import.
 */
describe('createGitlab: the subgroups', () => {
  it('makes the class subgroup fresh, marks it made, then the rest of the layout', async () => {
    const order: string[] = [];
    mocks.createSubgroup.mockImplementation(async (_parent: string, title: string) => {
      order.push(`subgroup:${title}`);
      return { full_path: 'school/cs/web-dev' };
    });
    mocks.classroomUpdate.mockImplementation(async () => {
      order.push('update');
      return {};
    });
    mocks.recordForActor.mockImplementation(async () => {
      order.push('audit');
      return { written: 1, missed: 0 };
    });
    mocks.ensureContentRepo.mockImplementation(async () => {
      order.push('content');
      return { repoName: 'content-web-dev' };
    });
    mocks.run.mockImplementation(async () => {
      order.push('import');
      return { successMessage: 'ok', importJobId: null, importWarnings: [], audit: NO_ROWS };
    });

    expect(await gitlab()).toMatchObject({ ok: true });

    expect(mocks.createSubgroup.mock.calls).toEqual([
      ['school/cs', 'Web Dev', 'web-dev', { adopt: false }],
      ['school/cs', 'Templates', 'templates'],
      ['school/cs/web-dev', 'Projects', 'projects'],
      ['school/cs/web-dev', 'Teams', 'teams'],
    ]);
    expect(mocks.classroomUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'class-new' },
      data: { git_namespace: 'school/cs/web-dev', git_namespace_created: true },
    });
    expect(mocks.ensureContentRepo).toHaveBeenCalledExactlyOnceWith('class-new');
    expect(order).toEqual([
      'subgroup:Web Dev',
      'update',
      'audit',
      'subgroup:Templates',
      'subgroup:Projects',
      'subgroup:Teams',
      'content',
      'import',
    ]);
  });

  it('carries on when the Templates, Projects, Teams subgroups or the Content project fail', async () => {
    mocks.createSubgroup.mockImplementation(async (_parent: string, title: string) => {
      if (title === 'Web Dev') return { full_path: 'school/cs/web-dev' };
      throw new Error(`${title} failed`);
    });
    mocks.ensureContentRepo.mockRejectedValue(new Error('content failed'));

    expect(await gitlab()).toMatchObject({ ok: true, classroom: { id: 'class-new' } });
    expect(mocks.createSubgroup).toHaveBeenCalledTimes(4);
    expect(mocks.deleteById).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it('under View as, undoes a create whose subgroup failed as the creator alone, and writes no CREATE row', async () => {
    mocks.createSubgroup.mockRejectedValue(new Error('boom'));
    mocks.deleteById.mockResolvedValue(undefined);

    const outcome = await gitlab({ actor: { ...CREATOR, impersonatedBy: 'admin-1' } });

    expect(refusal(outcome)).toEqual({
      ok: false,
      reason: 'gitlab_subgroup_failed',
      message: 'Could not create the class subgroup on Gitlab: boom',
    });
    expect(mocks.deleteById).toHaveBeenCalledExactlyOnceWith('class-new', {
      actorId: 'user-1',
      reason: 'create_rollback',
    });
    expect(mocks.classroomUpdate).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

// ─── Archive X and continue ──────────────────────────────────────────────────

describe('archive and continue', () => {
  const OLD = { id: 'class-old', name: 'Old', slug: 'old' };

  it.each([
    ['Github', github],
    ['Gitlab', gitlab],
  ] as const)(
    '%s: creates LOCKED, then swaps under the tool the caller named, with the viewing admin',
    async (_provider, create) => {
      mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [OLD], canCreate: false });
      const viewedAs = { ...CREATOR, impersonatedBy: 'admin-1' };

      const outcome = await create({ archiveClassroomId: 'class-old', actor: viewedAs });

      expect(outcome).toMatchObject({ ok: true, activationWarning: null });
      expect(mocks.classroomCreate.mock.calls[0][0].data.status).toBe('LOCKED');
      expect(mocks.assertCanCreateActive).not.toHaveBeenCalled();
      expect(mocks.swapActive).toHaveBeenCalledExactlyOnceWith({
        activateClassroomId: 'class-new',
        archiveClassroomId: 'class-old',
        actorUserId: 'user-1',
        tool: 'web:classroom.create_archive_and_continue',
        impersonatedBy: 'admin-1',
      });
      expect(mocks.swapActive.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.run.mock.invocationCallOrder[0]
      );
    }
  );

  it('says so when the swap fails, and the class stays created', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [OLD], canCreate: false });
    mocks.swapActive.mockRejectedValue(new Error('race'));
    const outcome = await github({ archiveClassroomId: 'class-old' });
    expect(outcome).toMatchObject({ ok: true });
    expect((outcome as { activationWarning: string }).activationWarning).toContain('still locked');
  });

  it('answers the limit with the classes holding the slot when none was picked', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [OLD], canCreate: false });
    expect(refusal(await gitlab())).toEqual({
      ok: false,
      reason: 'active_class_limit',
      message:
        'The Free plan includes one active class at a time. Archive your current class to start another, or upgrade to Pro.',
      activeClassrooms: [OLD],
    });
  });
});

// ─── Isolation: user A vs user B ─────────────────────────────────────────────

/**
 * Every read and write is scoped by what the acting user's own credentials
 * prove, never by an id alone: A cannot archive B's class, nor create in a
 * Github organization or a Gitlab group A does not administer.
 */
describe('isolation between users', () => {
  const A = { ...CREATOR, userId: 'user-a' };
  const B_CLASS = { id: 'class-b', name: "B's class", slug: 'b' };
  const A_CLASS = { id: 'class-a', name: "A's class", slug: 'a' };

  beforeEach(() => {
    mocks.findUserById.mockImplementation(async (id: string) => ({ id }));
    mocks.prepare.mockImplementation(async (userId: string) => ({
      state: { ...NO_IMPORT, preparedFor: userId },
    }));
    // Each user's own active classes: A holds A's, B holds B's.
    mocks.allowanceFor.mockImplementation(async (userId: string) => ({
      limit: 1,
      active: userId === 'user-a' ? [A_CLASS] : [B_CLASS],
      canCreate: false,
    }));
  });

  it.each([
    ['Github', () => github({ userId: 'user-a', actor: A, archiveClassroomId: 'class-b' })],
    ['Gitlab', () => gitlab({ userId: 'user-a', actor: A, archiveClassroomId: 'class-b' })],
  ])("%s: user A cannot archive user B's class", async (_provider, create) => {
    expect(refusal(await create())).toEqual({
      ok: false,
      reason: 'not_active_class',
      message: 'That class is not one of your active classes.',
    });
    expect(mocks.allowanceFor).toHaveBeenCalledExactlyOnceWith('user-a');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.swapActive).not.toHaveBeenCalled();
  });

  it("Github: user A's own class is the one archived, as A", async () => {
    await github({ userId: 'user-a', actor: A, archiveClassroomId: 'class-a' });
    expect(mocks.swapActive).toHaveBeenCalledWith(
      expect.objectContaining({ archiveClassroomId: 'class-a', actorUserId: 'user-a' })
    );
  });

  it('Github: user A cannot create in an organization A does not administer', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });
    mocks.getUserOctokit.mockImplementation((token: string) => ({
      // Github answers for the token's own user: only B administers cs52-org.
      graphql: async () => ({
        organization: { login: 'cs52-org', viewerCanAdminister: token === 'token-b' },
      }),
      rest: { repos: { get: (...a: unknown[]) => mocks.reposGet(...a) } },
    }));

    expect(refusal(await github({ userId: 'user-a', actor: A, githubToken: 'token-a' }))).toEqual({
      ok: false,
      reason: 'not_org_admin',
      message: 'You must be an organization admin to create a classroom',
    });
    expect(mocks.getUserOctokit).toHaveBeenCalledExactlyOnceWith('token-a');
    expect(mocks.repairInstallation).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it("Gitlab: user A cannot create in a group only B's connection administers", async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });
    mocks.findForUser.mockImplementation(async (userId: string) => ({
      id: `conn-${userId}`,
      gitlab_instance_id: null,
    }));
    // Each connection lists only the groups its own user administers.
    mocks.getConnectionToken.mockImplementation(async (id: string) => `token-of-${id}`);
    let connectionOfProvider: (() => Promise<string>) | null = null;
    mocks.gitlabProviderArgs.mockImplementation((_g, _p, token: () => Promise<string>) => {
      connectionOfProvider = token;
    });
    mocks.listGroups.mockImplementation(async () =>
      (await connectionOfProvider?.()) === 'token-of-conn-user-b'
        ? [{ id: 7, full_path: 'school/cs' }]
        : []
    );

    expect(refusal(await gitlab({ userId: 'user-a', actor: A, groupId: '7' }))).toEqual({
      ok: false,
      reason: 'not_group_admin',
      message: 'You need to be an Owner or Maintainer of that Gitlab group.',
    });
    expect(mocks.findForUser).toHaveBeenCalledExactlyOnceWith('user-a');
    expect(mocks.getConnectionToken).toHaveBeenCalledWith('conn-user-a');
    expect(mocks.gitOrgFindUnique).not.toHaveBeenCalled();
    expect(mocks.gitOrgCreate).not.toHaveBeenCalled();
    expect(mocks.gitOrgUpdate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('checks the import for the acting user, and writes every row as them', async () => {
    mocks.allowanceFor.mockResolvedValue({ limit: 1, active: [], canCreate: true });
    await github({ userId: 'user-a', actor: A });
    expect(mocks.prepare).toHaveBeenCalledWith('user-a', undefined);
    expect(mocks.classroomCreate.mock.calls[0][0].data).toMatchObject({
      created_by: 'user-a',
      plan_owner_id: 'user-a',
      git_org_id: 'org-1',
    });
    expect(
      mocks.membershipCreate.mock.calls[0][0].data.every(
        (row: { user_id: string }) => row.user_id === 'user-a'
      )
    ).toBe(true);
    expect(mocks.assertCanCreateActive.mock.calls[0][1]).toBe('user-a');
    expect(mocks.recordForActor.mock.calls[0][0]).toBe(A);
  });
});

// ─── The request's other fields, by their types ──────────────────────────────

describe('createGithub reads each field by its type', () => {
  it.each<unknown>([42, true, {}, ['Web Dev'], { toString: 'Web Dev' }])(
    'refuses a name that is not text (%j) as no name, before reading the organization',
    async name => {
      expect(refusal(await github({ name }))).toEqual({
        ok: false,
        reason: 'name_required',
        message: 'Classroom name is required',
      });
      expect(mocks.gitOrgFindUnique).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
    }
  );

  it('keeps a text name as sent (not trimmed)', async () => {
    await github({ name: '  Web Dev  ' });
    expect(mocks.classroomCreate.mock.calls[0][0].data.name).toBe('  Web Dev  ');
  });

  it.each<unknown>([undefined, null, '', 42, { id: 'org-1' }, ['org-1']])(
    'refuses an organization id that is not text (%j) as not found, before reading it',
    async gitOrgId => {
      expect(refusal(await github({ gitOrgId }))).toEqual({
        ok: false,
        reason: 'git_org_not_found',
        message: 'Github organization not found',
      });
      expect(mocks.gitOrgFindUnique).not.toHaveBeenCalled();
      expect(mocks.graphql).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
    }
  );

  it.each<unknown>([42, {}, ['x']])('reads a slug that is not text (%j) as none', async slug => {
    await github({ slug });
    expect(mocks.classroomCreate.mock.calls[0][0].data.slug).toBe('web-dev');
  });

  it.each<unknown>([42, {}, ['x']])(
    'reads a content repo that is not text (%j) as none',
    async contentRepo => {
      await github({ contentRepo });
      expect(mocks.classroomCreate.mock.calls[0][0].data.content_repo).toBe('content-web-dev');
    }
  );

  it.each<unknown>([42, {}, ['America/New_York']])(
    'reads a time zone that is not text (%j) as none',
    async timezone => {
      await github({ timezone });
      expect(mocks.settingsCreate.mock.calls[0][0].data.timezone).toBeNull();
    }
  );

  it.each<unknown>([42, {}, ['class-old']])(
    'reads a class to archive that is not text (%j) as none',
    async archiveClassroomId => {
      mocks.allowanceFor.mockResolvedValue({
        limit: 1,
        active: [{ id: 'class-old', name: 'Old', slug: 'old' }],
        canCreate: false,
      });
      expect(refusal(await github({ archiveClassroomId })).reason).toBe('active_class_limit');
      expect(mocks.transaction).not.toHaveBeenCalled();
    }
  );
});

describe('createGitlab reads each field by its type', () => {
  it.each<unknown>([42, true, {}, ['Web Dev']])(
    'refuses a name that is not text (%j) as no name',
    async name => {
      expect(refusal(await gitlab({ name })).reason).toBe('name_required');
      expect(mocks.findForUser).not.toHaveBeenCalled();
    }
  );

  it.each<unknown>([undefined, null, '', true, {}, ['7'], { id: '7' }])(
    'refuses a group id that is neither text nor a number (%j)',
    async groupId => {
      expect(refusal(await gitlab({ groupId }))).toEqual({
        ok: false,
        reason: 'gitlab_group_required',
        message: 'Pick a Gitlab group',
      });
      expect(mocks.findForUser).not.toHaveBeenCalled();
      expect(mocks.listGroups).not.toHaveBeenCalled();
    }
  );

  it('takes a numeric group id as its text', async () => {
    expect(await gitlab({ groupId: 7 })).toMatchObject({ ok: true });
  });

  it.each<unknown>([42, {}, ['x']])('reads a slug that is not text (%j) as none', async slug => {
    await gitlab({ slug });
    expect(mocks.classroomCreate.mock.calls[0][0].data.slug).toBe('web-dev');
  });

  it.each<unknown>([42, {}, ['America/New_York']])(
    'reads a time zone that is not text (%j) as none',
    async timezone => {
      await gitlab({ timezone });
      expect(mocks.settingsCreate.mock.calls[0][0].data.timezone).toBeNull();
    }
  );
});
