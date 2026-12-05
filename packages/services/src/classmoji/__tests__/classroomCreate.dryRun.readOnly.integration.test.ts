/**
 * A dry run of the create writes nothing to the database, checked so it
 * cannot go stale: in this file every connection the services open
 * (`getPrisma()`) starts read-only (`default_transaction_read_only`, through
 * node-postgres' `PGOPTIONS`), so ANY write a dry run made, to any table, a
 * table added later included, would fail it. The fixtures are written through
 * a client of their own. Against a REAL Postgres; Github and Gitlab stubbed.
 *
 * Not row counts: other test files write to the same database while this one
 * runs, so a count before and after cannot tell their writes from a dry run's.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organizations cascades classrooms and everything in them;
 * deleting the users cascades their rows). Skipped unless DATABASE_URL names a
 * LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
    searchSubgroups = async () => [];
    createSubgroup = async () => {
      throw new Error('a dry run makes nothing on Gitlab');
    };
  },
  // The source organization can be read here (the import's pre-flight).
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
  ensureClassroomTeam: async () => undefined,
}));
vi.mock('../page.service.ts', () => ({ ensureContentRepo: async () => ({}) }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('a dry run on a read-only database session', () => {
  const suite = randomUUID().slice(0, 8);
  let fixtures: import('@classmoji/database/client').PrismaClient;
  let readOnly: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomCreate: typeof import('../classroomCreate.service.ts');
  let creator: string;
  let githubOrgId: string;
  let sourceId: string;
  let repoId: string;

  const TOOLS = { import: 'test:classroom.import', archiveAndContinue: 'test:classroom.swap' };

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

    creator = (
      await fixtures.user.create({
        data: { email: `dryrun-ro-${suite}@example.test` },
        select: { id: true },
      })
    ).id;
    await fixtures.gitLabConnection.create({
      data: {
        user_id: creator,
        gitlab_user_id: `gl-ro-${suite}`,
        gitlab_username: `gl-ro-${suite}`,
        access_token: 'token',
      },
    });
    githubOrgId = (
      await fixtures.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `dryrun-ro-${suite}`,
          login: `dryrun-ro-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
        select: { id: true },
      })
    ).id;
    const slug = `dryrun-ro-src-${suite}`;
    sourceId = (
      await fixtures.classroom.create({
        data: {
          slug,
          git_org_id: githubOrgId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { id: true },
      })
    ).id;
    await fixtures.classroomMembership.create({
      data: { classroom_id: sourceId, user_id: creator, role: 'OWNER', has_accepted_invite: true },
    });
    await fixtures.classroomSettings.create({ data: { classroom_id: sourceId } });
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
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!fixtures) return;
    if (githubOrgId) {
      await fixtures.gitOrganization.delete({ where: { id: githubOrgId } }).catch(() => {});
    }
    if (creator) await fixtures.user.delete({ where: { id: creator } }).catch(() => {});
    await fixtures.$disconnect();
  });

  const common = () => ({
    userId: creator,
    actor: { userId: creator, role: 'OWNER' as const, tool: 'test:classroom.create' },
    tools: TOOLS,
    dryRun: true as const,
  });

  it('the services’ session refuses a write here (the check is live)', async () => {
    await expect(
      readOnly.user.update({ where: { id: creator }, data: { name: 'written' } })
    ).rejects.toThrow(/read-only transaction/);
  });

  it('Github, with an import: plans, on a session that cannot write', async () => {
    const dry = await classroomCreate.createGithub({
      ...common(),
      githubToken: 'gh-token',
      gitOrgId: githubOrgId,
      name: `Read only ${suite}`,
      timezone: 'America/New_York',
      importConfig: {
        sourceClassroomId: sourceId,
        repositories: [{ id: repoId, includeQuizzes: true }],
        config: { grading: true, gradeScales: true, calendar: true },
        content: { pages: true, slides: true, modules: true, forms: true },
      },
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.import?.repositories).toEqual([
      { id: repoId, title: `hw-${suite}`, quizzes: true },
    ]);
  });

  it('Gitlab, for a group not yet recorded: plans, on a session that cannot write', async () => {
    const dry = await classroomCreate.createGitlab({
      ...common(),
      groupId: '5151',
      name: `Read only ${suite}`,
    });
    if (!dry.ok) throw new Error(dry.message);
    expect(dry.plan.checks).toMatchObject({
      organizationRow: 'made_at_create',
      subgroup: 'available',
    });
  });
});
