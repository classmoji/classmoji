/**
 * A dry run of the create writes nothing to the database, checked so it
 * cannot go stale: in this file every connection the services open
 * (`getPrisma()`) starts read-only (`default_transaction_read_only`, through
 * node-postgres' `PGOPTIONS`), so ANY write a dry run made, to any table, a
 * table added later included, would fail it. The fixtures are written through
 * a client of their own. Against a REAL Postgres; Github and Gitlab stubbed.
 *
 * Three places on the dry run's path swallow an error (the source token
 * pre-flight's catch, the class subgroup reads' catches, the audit funnel's
 * retry), so a write added inside one would fail quietly here. Hence, besides
 * the plan: no import warning, the kinds the source has counted, the subgroup
 * check `path_available`, and the audit writers never called.
 *
 * Not row counts: other test files write to the same database while this one
 * runs, so a count before and after cannot tell their writes from a dry run's.
 *
 * What this cannot see: a Gitlab dry run's one write, a refreshed connection
 * token (`gitlabConnection.getConnectionToken` saves a rotated pair on the
 * connection row when the token is near expiry). The Gitlab provider is
 * replaced here, so no token is read; that write is accepted, and the dry
 * run's documentation says so.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organizations cascades classrooms and everything in them;
 * deleting the users cascades their rows). Skipped unless DATABASE_URL names a
 * LOCAL, non-shared database.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  GitHubProvider: {
    getUserOctokit: () => ({
      graphql: async (_query: string, { login }: { login: string }) => ({
        organization: { login, databaseId: 1, viewerCanAdminister: true },
      }),
      rest: {
        repos: { get: async () => Promise.reject(Object.assign(new Error('nf'), { status: 404 })) },
      },
    }),
  },
  GitLabProvider: class {
    listGroups = async () => [{ id: 5151, full_path: 'school-ro/cs' }];
    getGroup = async () => Promise.reject(Object.assign(new Error('404'), { status: 404 }));
    repositoryExists = async () => false;
    listSubgroups = async () => ({ subgroups: [], complete: true });
    createSubgroup = async () => {
      throw new Error('a dry run makes nothing on Gitlab');
    };
  },
  // The source organization can be read here (the import's pre-flight).
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
  ensureClassroomTeam: async () => undefined,
}));
vi.mock('../page.service.ts', () => ({ ensureContentRepo: async () => ({}) }));
// The Free plan's active-class limit is off (null) as shipped; one here, so
// "Archive X and continue" runs (the creator holds no slot, the archiver one).
vi.mock('../planLimits.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../planLimits.ts')>()),
  PLAN_ACTIVE_CLASSROOM_LIMITS: { FREE: 1, PRO: null },
}));
// Every audit writer, passed through and watched.
const audit = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../audit.service.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../audit.service.ts')>();
  const watched = <F extends (...a: never[]) => unknown>(name: string, fn: F) =>
    ((...a: Parameters<F>) => {
      audit.calls.push(name);
      return fn(...a);
    }) as F;
  return {
    ...real,
    create: watched('create', real.create),
    record: watched('record', real.record),
    recordForActor: watched('recordForActor', real.recordForActor),
    recordSystem: watched('recordSystem', real.recordSystem),
    recordPlatformAudit: watched('recordPlatformAudit', real.recordPlatformAudit),
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;
const { FREE_PLAN_COPY_NOTE } = await import('../importProgress.ts');

describe.skipIf(!RUN)('a dry run on a read-only database session', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let fixtures: import('@classmoji/database/client').PrismaClient;
  let readOnly: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomCreate: typeof import('../classroomCreate.service.ts');
  let creator: string;
  /** A Free-plan creator whose one active class holds the slot. */
  let archiver: string;
  let archiverClass: string;
  let githubOrgId: string;
  /** A Github organization whose row has lost its installation id. */
  let uninstalledOrgId: string;
  let sourceId: string;
  let repoId: string;
  let sourceContentRepo: string;

  const TOOLS = { import: 'test:classroom.import', archiveAndContinue: 'test:classroom.swap' };

  const makeUser = async (label: string) => {
    const { id } = await fixtures.user.create({
      data: { email: `dryrun-ro-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeOrg = async (label: string, installed: boolean) => {
    const { id } = await fixtures.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `dryrun-ro-${label}-${suite}`,
        login: `dryrun-ro-${label}-${suite}`,
        github_installation_id: installed ? `inst-${suite}` : null,
      },
      select: { id: true },
    });
    orgIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string, owner: string, planOwner: boolean) => {
    const slug = `dryrun-ro-${label}-${suite}`;
    const { id } = await fixtures.classroom.create({
      data: {
        slug,
        git_org_id: githubOrgId,
        name: slug,
        content_namespace: slug,
        content_repo: `content-${slug}`,
        status: 'ACTIVE',
        ...(planOwner ? { plan_owner_id: owner, created_by: owner } : {}),
      },
      select: { id: true },
    });
    await fixtures.classroomMembership.create({
      data: { classroom_id: id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await fixtures.classroomSettings.create({ data: { classroom_id: id } });
    return id;
  };

  beforeAll(async () => {
    // Before the services' client opens its first connection.
    vi.stubEnv('PGOPTIONS', '-c default_transaction_read_only=on');
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    vi.stubEnv('GITLAB_CLIENT_ID', 'client');
    vi.stubEnv('GITLAB_CLIENT_SECRET', 'secret');

    const { createPgPrismaClient } = await import('@classmoji/database/pg-client');
    fixtures = createPgPrismaClient(DATABASE_URL, {
      max: 2,
      options: '-c default_transaction_read_only=off',
    });
    readOnly = (await import('@classmoji/database')).default();
    classroomCreate = await import('../classroomCreate.service.ts');

    creator = await makeUser('creator');
    archiver = await makeUser('archiver');
    for (const userId of [creator, archiver]) {
      await fixtures.gitLabConnection.create({
        data: {
          user_id: userId,
          gitlab_user_id: `gl-ro-${userId}`,
          gitlab_username: `gl-ro-${userId}`,
          access_token: 'token',
        },
      });
    }
    githubOrgId = await makeOrg('org', true);
    uninstalledOrgId = await makeOrg('uninstalled', false);

    // The source: one of each kind an import copies.
    sourceId = await makeClassroom('src', creator, false);
    sourceContentRepo = `content-dryrun-ro-src-${suite}`;
    const moduleId = (
      await fixtures.module.create({
        data: { classroom_id: sourceId, title: `Week ${suite}`, slug: `week-${suite}` },
        select: { id: true },
      })
    ).id;
    repoId = (
      await fixtures.repository.create({
        data: {
          classroom_id: sourceId,
          title: `hw-${suite}`,
          slug: `hw-${suite}`,
          template: 'org/hw',
          type: 'INDIVIDUAL',
        },
        select: { id: true },
      })
    ).id;
    await fixtures.assignment.create({
      data: { module_id: moduleId, repository_id: repoId, type: 'REPO', title: `HW ${suite}` },
    });
    await fixtures.quiz.create({
      data: {
        classroom_id: sourceId,
        repository_id: repoId,
        name: `Quiz ${suite}`,
        rubric_prompt: 'Grade it.',
        status: 'PUBLISHED',
      },
    });
    await fixtures.page.create({
      data: {
        classroom_id: sourceId,
        title: `Page ${suite}`,
        content_path: `pages/dryrun-ro-${suite}`,
        created_by: creator,
      },
    });
    await fixtures.slide.create({
      data: {
        classroom_id: sourceId,
        title: 'Deck',
        slug: `deck-${suite}`,
        content_path: `slides/dryrun-ro-${suite}`,
        created_by: creator,
      },
    });
    await fixtures.form.create({
      data: { classroom_id: sourceId, title: 'Form', slug: `form-${suite}`, created_by: creator },
    });

    archiverClass = await makeClassroom('active', archiver, true);
  });

  afterEach(() => {
    // Nothing on a dry run's path writes an audit row, even one that fails.
    expect(audit.calls).toEqual([]);
    audit.calls.length = 0;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!fixtures) return;
    for (const id of orgIds) {
      await fixtures.gitOrganization.delete({ where: { id } }).catch(() => {});
    }
    if (userIds.length) {
      await fixtures.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
    }
    await fixtures.$disconnect();
  });

  const common = (userId = creator) => ({
    userId,
    actor: { userId, role: 'OWNER' as const, tool: 'test:classroom.create' },
    tools: TOOLS,
    dryRun: true as const,
  });

  const EVERYTHING = () => ({
    sourceClassroomId: sourceId,
    repositories: [{ id: repoId, includeQuizzes: true }],
    config: { grading: true, gradeScales: true, calendar: true },
    content: { pages: true, slides: true, modules: true, forms: true },
  });

  /**
   * An import's plan here: no warning but the Free-plan note (the creator is on
   * the Free plan and quizzes are copied; no swallowed failure), each kind
   * counted.
   */
  const expectWholeImport = (plan: { import: unknown }) =>
    expect(plan.import).toMatchObject({
      warnings: [FREE_PLAN_COPY_NOTE],
      repositories: [{ id: repoId, title: `hw-${suite}`, quizzes: true }],
      counts: {
        repositories: 1,
        repositoryAssignments: 1,
        quizzes: 1,
        forms: 1,
        pages: 1,
        slides: 1,
        // The source has no media library.
        mediaFiles: 0,
        modules: 1,
      },
    });

  it('the services’ session refuses a write here (the check is live)', async () => {
    await expect(
      readOnly.user.update({ where: { id: creator }, data: { name: 'written' } })
    ).rejects.toThrow(/read-only transaction/);
  });

  it('the audit writers are watched (the check is live)', async () => {
    const services = await import('../audit.service.ts');
    // No person acting: writes nothing, and is still seen.
    await services.recordForActor(null, {
      classroomId: sourceId,
      action: 'UPDATE',
      resourceType: 'CLASSROOM',
    });
    expect(audit.calls).toEqual(['recordForActor']);
    audit.calls.length = 0;
  });

  it('Github, with an import', async () => {
    const dry = await classroomCreate.createGithub({
      ...common(),
      githubToken: 'gh-token',
      gitOrgId: githubOrgId,
      name: `Read only ${suite}`,
      timezone: 'America/New_York',
      importConfig: EVERYTHING(),
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.checks.app).toBe('installed');
    expectWholeImport(dry.plan);
  });

  it('Github, an organization whose app the create would reconnect', async () => {
    const dry = await classroomCreate.createGithub({
      ...common(),
      githubToken: 'gh-token',
      gitOrgId: uninstalledOrgId,
      name: `Reconnect ${suite}`,
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.checks.app).toBe('will_reconnect');
  });

  it('Github, "Archive X and continue" on the Free plan', async () => {
    const dry = await classroomCreate.createGithub({
      ...common(archiver),
      githubToken: 'gh-token',
      gitOrgId: githubOrgId,
      name: `Swap ${suite}`,
      archiveClassroomId: archiverClass,
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan).toMatchObject({ status: 'ACTIVE', archiveClassroomId: archiverClass });
  });

  it('Github, a refusal (a content repository another class uses)', async () => {
    expect(
      await classroomCreate.createGithub({
        ...common(),
        githubToken: 'gh-token',
        gitOrgId: githubOrgId,
        name: `Clash ${suite}`,
        contentRepo: sourceContentRepo,
      })
    ).toMatchObject({ ok: false, reason: 'content_repo_taken' });
  });

  it('Gitlab, for a group not yet recorded', async () => {
    const dry = await classroomCreate.createGitlab({
      ...common(),
      groupId: '5151',
      name: `Read only ${suite}`,
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.checks).toMatchObject({
      organizationRow: 'made_at_create',
      subgroup: 'path_available',
    });
  });

  it('Gitlab, with an import', async () => {
    const dry = await classroomCreate.createGitlab({
      ...common(),
      groupId: '5151',
      name: `Import ${suite}`,
      importConfig: EVERYTHING(),
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.checks.subgroup).toBe('path_available');
    expectWholeImport(dry.plan);
  });

  it('Gitlab, "Archive X and continue" on the Free plan', async () => {
    const dry = await classroomCreate.createGitlab({
      ...common(archiver),
      groupId: '5151',
      name: `Swap ${suite}`,
      archiveClassroomId: archiverClass,
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan).toMatchObject({ status: 'ACTIVE', archiveClassroomId: archiverClass });
  });

  it('Gitlab, a refusal (a group the connection does not administer)', async () => {
    expect(
      await classroomCreate.createGitlab({ ...common(), groupId: '9999', name: `No ${suite}` })
    ).toMatchObject({ ok: false, reason: 'not_group_admin' });
  });
});
