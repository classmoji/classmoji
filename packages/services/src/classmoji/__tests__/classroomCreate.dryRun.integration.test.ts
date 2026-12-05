/**
 * A dry run of the create against a REAL Postgres (Github and Gitlab stubbed,
 * nothing else):
 *
 *   - the slug it calls likely is the slug the real create then stores, on
 *     both providers, with the bare slug already taken (so the likely one is
 *     a suffixed candidate);
 *   - it writes nothing: no classroom, no organization row, no import job, no
 *     audit row;
 *   - its import plan (`classroomImport.planImport`) reads the source for the
 *     user `prepare` checked: user A's plan of A's classroom X counts what the
 *     import copies, and a state naming X for user B (owner of Y) is refused.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organizations cascades classrooms and everything in
 * them; deleting the users cascades their rows). Skipped unless DATABASE_URL
 * names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const git = vi.hoisted(() => ({ groups: [] as Array<{ id: number; full_path: string }> }));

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
    listGroups = async () => git.groups;
    // No group at any class subgroup path.
    getGroup = async () => Promise.reject(Object.assign(new Error('404'), { status: 404 }));
    createSubgroup = async (parent: string, _name: string, path: string) => ({
      full_path: `${parent}/${path}`,
    });
  },
  getGitProvider: () => ({}),
  ensureClassroomTeam: async () => undefined,
}));
vi.mock('../page.service.ts', () => ({ ensureContentRepo: async () => ({}) }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('a dry run of the create, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomCreate: typeof import('../classroomCreate.service.ts');
  let classroomImport: typeof import('../classroomImport.service.ts');
  let githubOrg: { id: string; login: string };

  const TOOLS = { import: 'test:classroom.import', archiveAndContinue: 'test:classroom.swap' };
  const actorFor = (userId: string) => ({
    userId,
    role: 'OWNER' as const,
    tool: 'test:classroom.create',
  });

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `dryrun-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (orgId: string, slug: string) => {
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: slug,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    return id;
  };

  /** What a dry run must not have written for `userId`. */
  const written = async (userId: string) => ({
    classrooms: await prisma.classroom.count({ where: { created_by: userId } }),
    importJobs: await prisma.importJob.count({ where: { requested_by: userId } }),
    auditRows: await prisma.auditLog.count({ where: { user_id: userId } }),
  });

  /**
   * Every table of the public schema, read from the database (so a table
   * added later is in it): its row count and the newest transaction that
   * wrote a row of it (`xmin`), so an update shows as well as an insert.
   */
  const everyTable = async () => {
    const tables = await prisma.$queryRawUnsafe<Array<{ tablename: string }>>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const rows = await prisma.$queryRawUnsafe<Array<{ t: string; n: bigint; x: bigint | null }>>(
      tables
        .map(
          ({ tablename }) =>
            `SELECT '${tablename.replace(/'/g, "''")}' AS t, count(*) AS n, ` +
            `max(xmin::text::bigint) AS x FROM "${tablename.replace(/"/g, '""')}"`
        )
        .join(' UNION ALL ')
    );
    return Object.fromEntries(rows.map(r => [r.t, `${r.n}:${r.x ?? ''}`]));
  };

  /**
   * Runs `dryRun` between two reads of every table and answers the tables
   * that changed, or none. Other test files write while this one runs, so a
   * window with a change is tried again: a write of the dry run's own shows
   * in every window, another file's rarely twice in a row.
   */
  const tablesChangedBy = async (dryRun: () => Promise<unknown>) => {
    let changed: string[] = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = await everyTable();
      await dryRun();
      const after = await everyTable();
      changed = Object.keys(after).filter(t => after[t] !== before[t]);
      if (changed.length === 0) return [];
    }
    return changed;
  };

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    vi.stubEnv('GITLAB_CLIENT_ID', 'client');
    vi.stubEnv('GITLAB_CLIENT_SECRET', 'secret');
    vi.stubEnv('GITLAB_ISSUER', '');
    vi.stubEnv('GITLAB_URL', 'https://gitlab.example.edu');
    prisma = (await import('@classmoji/database')).default();
    classroomCreate = await import('../classroomCreate.service.ts');
    classroomImport = await import('../classroomImport.service.ts');

    githubOrg = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `dryrun-${suite}`,
        login: `dryrun-org-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
      select: { id: true, login: true },
    });
    orgIds.push(githubOrg.id);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (userIds.length) {
      await prisma.auditLog.deleteMany({ where: { user_id: { in: userIds } } });
    }
    const gitlabOrgs = await prisma.gitOrganization.findMany({
      where: { provider: 'GITLAB', login: { startsWith: `school-${suite}` } },
      select: { id: true },
    });
    for (const id of [...orgIds, ...gitlabOrgs.map(o => o.id)]) {
      await prisma.gitOrganization.delete({ where: { id } }).catch(() => {});
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('Github: the likely slug is the one the create stores, and the dry run wrote nothing', async () => {
    const creator = await makeUser('gh');
    const name = `Dry ${suite}`;
    // The bare slug is taken (in any organization: slugs are global).
    await makeClassroom(githubOrg.id, `dry-${suite}`);
    const args = {
      userId: creator,
      githubToken: 'gh-token',
      gitOrgId: githubOrg.id,
      name,
      timezone: 'America/New_York',
      actor: actorFor(creator),
      tools: TOOLS,
    };

    const dry = await classroomCreate.createGithub({ ...args, dryRun: true });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.slug).toEqual({
      requested: `dry-${suite}`,
      likely: `dry-${suite}-dryrun-org-${suite}`,
    });
    expect(await written(creator)).toEqual({ classrooms: 0, importJobs: 0, auditRows: 0 });

    const real = await classroomCreate.createGithub(args);
    if (!real.ok) throw new Error(real.message);
    expect(real.classroom.slug).toBe(dry.plan.slug.likely);
    const stored = await prisma.classroom.findUniqueOrThrow({
      where: { id: real.classroom.id },
      select: { content_repo: true, status: true, settings: { select: { timezone: true } } },
    });
    expect(stored).toEqual({
      content_repo: dry.plan.contentRepo,
      status: dry.plan.status,
      settings: { timezone: dry.plan.timeZone },
    });
  });

  it("Gitlab: the likely slug and subgroup are the create's, and the group is not recorded", async () => {
    const creator = await makeUser('gl');
    await prisma.gitLabConnection.create({
      data: {
        user_id: creator,
        gitlab_user_id: `gl-${suite}`,
        gitlab_username: `gl-user-${suite}`,
        access_token: 'token',
      },
    });
    git.groups = [{ id: 4242, full_path: `school-${suite}/cs` }];
    const name = `Lab ${suite}`;
    await makeClassroom(githubOrg.id, `lab-${suite}`);
    const args = {
      userId: creator,
      groupId: '4242',
      name,
      actor: actorFor(creator),
      tools: TOOLS,
    };

    const dry = await classroomCreate.createGitlab({ ...args, dryRun: true });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.slug).toEqual({ requested: `lab-${suite}`, likely: `lab-${suite}-cs` });
    expect(dry.plan.subgroupPath).toBe(`school-${suite}/cs/lab-${suite}-cs`);
    expect(dry.plan.checks.organizationRow).toBe('made_at_create');
    expect(dry.plan.checks.subgroup).toBe('available');
    expect(
      await prisma.gitOrganization.count({
        where: { provider: 'GITLAB', login: `school-${suite}/cs` },
      })
    ).toBe(0);
    expect(await written(creator)).toEqual({ classrooms: 0, importJobs: 0, auditRows: 0 });

    const real = await classroomCreate.createGitlab(args);
    if (!real.ok) throw new Error(real.message);
    expect(real.classroom.slug).toBe(dry.plan.slug.likely);
    const stored = await prisma.classroom.findUniqueOrThrow({
      where: { id: real.classroom.id },
      select: { git_namespace: true },
    });
    expect(stored.git_namespace).toBe(dry.plan.subgroupPath);
  });

  it('a dry run writes to no table, on Github or on Gitlab', async () => {
    const creator = await makeUser('every-table');
    await prisma.gitLabConnection.create({
      data: {
        user_id: creator,
        gitlab_user_id: `gl-every-${suite}`,
        gitlab_username: `gl-every-${suite}`,
        access_token: 'token',
      },
    });
    git.groups = [{ id: 4343, full_path: `school-${suite}/every` }];

    // The check sees a write that changes no row count: an update.
    const before = await everyTable();
    await prisma.user.update({ where: { id: creator }, data: { name: `Every ${suite}` } });
    const after = await everyTable();
    expect(Object.keys(after).filter(t => after[t] !== before[t])).toContain('users');

    const common = {
      userId: creator,
      actor: actorFor(creator),
      tools: TOOLS,
      dryRun: true as const,
    };

    expect(
      await tablesChangedBy(async () => {
        const dry = await classroomCreate.createGithub({
          ...common,
          githubToken: 'gh-token',
          gitOrgId: githubOrg.id,
          name: `Every ${suite}`,
        });
        if (!dry.ok) throw new Error(dry.message);
      })
    ).toEqual([]);
    expect(
      await tablesChangedBy(async () => {
        const dry = await classroomCreate.createGitlab({
          ...common,
          groupId: '4343',
          name: `Every ${suite}`,
        });
        if (!dry.ok) throw new Error(dry.message);
      })
    ).toEqual([]);
  });

  describe('the import plan', () => {
    let ownerA: string;
    let ownerB: string;
    let X: string;
    let repoX: string;

    beforeAll(async () => {
      ownerA = await makeUser('a');
      ownerB = await makeUser('b');
      X = await makeClassroom(githubOrg.id, `plan-x-${suite}`);
      const Y = await makeClassroom(githubOrg.id, `plan-y-${suite}`);
      await prisma.classroomMembership.createMany({
        data: [
          { classroom_id: X, user_id: ownerA, role: 'OWNER', has_accepted_invite: true },
          { classroom_id: Y, user_id: ownerB, role: 'OWNER', has_accepted_invite: true },
        ],
      });
      await prisma.classroomSettings.create({ data: { classroom_id: X } });
      const moduleId = (
        await prisma.module.create({
          data: { classroom_id: X, title: `Week ${suite}`, slug: `week-${suite}` },
          select: { id: true },
        })
      ).id;
      repoX = (
        await prisma.repository.create({
          data: {
            classroom_id: X,
            title: `hw-${suite}`,
            slug: `hw-${suite}`,
            template: 'org/hw',
            type: 'INDIVIDUAL',
          },
          select: { id: true },
        })
      ).id;
      await prisma.assignment.create({
        data: { module_id: moduleId, repository_id: repoX, type: 'REPO', title: `HW ${suite}` },
      });
      // On the repository, one in the module and one in none; on none, one placed.
      for (const [repository, placed] of [
        [repoX, true],
        [repoX, false],
        [null, true],
      ] as const) {
        const quiz = await prisma.quiz.create({
          data: {
            classroom_id: X,
            repository_id: repository,
            name: `${repository ? 'repo' : 'none'} ${placed} ${suite}`,
            rubric_prompt: 'Grade it.',
            status: 'PUBLISHED',
          },
          select: { id: true },
        });
        if (placed) {
          await prisma.assignment.create({
            data: { module_id: moduleId, quiz_id: quiz.id, type: 'QUIZ', title: `Q ${suite}` },
          });
        }
      }
      await prisma.page.create({
        data: {
          classroom_id: X,
          title: `Page ${suite}`,
          content_path: `pages/dryrun-${suite}`,
          created_by: ownerA,
        },
      });
    });

    const importConfig = (source: string) => ({
      sourceClassroomId: source,
      repositories: [
        { id: 'not-in-the-source', includeQuizzes: true },
        { id: repoX, includeQuizzes: true },
      ],
      config: { grading: true, apiKeys: true },
      content: { modules: true, forms: true },
    });

    it("plans user A's import of classroom X", async () => {
      const prepared = await classroomImport.prepare(ownerA, importConfig(X));
      if ('error' in prepared) throw new Error(prepared.error);

      expect(await classroomImport.planImport(prepared.state, ownerA)).toEqual({
        plan: {
          source: {
            id: X,
            slug: `plan-x-${suite}`,
            name: `plan-x-${suite}`,
            organization: githubOrg.login,
          },
          repositories: [{ id: repoX, title: `hw-${suite}`, quizzes: true }],
          repositoriesOutsideSource: 1,
          settings: { grading: true, apiKeys: true },
          content: { modules: true, forms: true },
          counts: {
            repositories: 1,
            repositoryAssignments: 1,
            // Both of the repository's, and the one placed on none (modules).
            quizzes: 3,
            forms: 0,
            pages: 0,
            slides: 0,
            modules: 1,
            calendarEvents: 0,
            gradeMappings: 0,
          },
          warnings: [],
          runsInBackground: true,
          backgroundAvailable: true,
        },
      });
      expect(await written(ownerA)).toEqual({ classrooms: 0, importJobs: 0, auditRows: 0 });
    });

    it('refuses user B classroom X, in prepare and in the plan', async () => {
      expect(await classroomImport.prepare(ownerB, importConfig(X))).toEqual({
        error: 'You must own or teach the source classroom to import from it',
      });
      const prepared = await classroomImport.prepare(ownerA, importConfig(X));
      if ('error' in prepared) throw new Error(prepared.error);
      expect(
        await classroomImport.planImport({ ...prepared.state, preparedFor: ownerB }, ownerB)
      ).toEqual({
        error: 'You must own or teach the source classroom to import from it',
      });
      // A state handed in for another user than the one it was checked for.
      await expect(classroomImport.planImport(prepared.state, ownerB)).rejects.toThrow(
        'the state was prepared for another user'
      );
    });

    it('a dry run with an import writes no job and no row', async () => {
      const dry = await classroomCreate.createGithub({
        userId: ownerA,
        githubToken: 'gh-token',
        gitOrgId: githubOrg.id,
        name: `Copy ${suite}`,
        importConfig: importConfig(X),
        actor: actorFor(ownerA),
        tools: TOOLS,
        dryRun: true,
      });
      if (!dry.ok) throw new Error(dry.message);
      expect(dry.plan.import?.counts.quizzes).toBe(3);
      expect(await written(ownerA)).toEqual({ classrooms: 0, importJobs: 0, auditRows: 0 });
    });
  });
});
