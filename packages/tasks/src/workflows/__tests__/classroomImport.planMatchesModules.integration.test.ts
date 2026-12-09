/**
 * The create's dry run counts what the import copies when the modules phase
 * runs, against a REAL Postgres and the real `import-modules` task: for the
 * same request, `classroomImport.planImport`'s quiz and module counts equal
 * the quizzes and modules in the new classroom once the create request and
 * that task have run. (The request-only cases are services'
 * `classroomImport.planMatchesCopy.integration.test.ts`.)
 *
 * The source has, on R1, R2 and no repository, one quiz placed in a module
 * and one in none, and a REPO assignment of R1 in a second module.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  // The create request's hand-off: accepted, never run (the task is run here).
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('the dry run counts what the modules phase copies', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let services: (typeof import('@classmoji/services'))['ClassmojiService'];
  let modulesTask: { run: (payload: { importJobId: string }) => Promise<unknown> };
  let orgId: string;
  let owner: string;
  let S: string;
  const repo: Record<string, string> = {};
  let serial = 0;

  const makeClassroom = async (label: string) => {
    const slug = `planmods-${label}-${suite}`;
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
    await prisma.classroomMembership.create({
      data: { classroom_id: id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: id } });
    return id;
  };

  type Request = {
    repositories: Array<{ id: string; includeQuizzes: boolean }>;
    content: Record<string, boolean>;
  };

  const planned = async (request: Request) => {
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: S,
      config: {},
      ...request,
    });
    if ('error' in prepared) throw new Error(prepared.error);
    const plan = await services.classroomImport.planImport(prepared.state, owner, {
      provider: 'GITHUB',
      organizationId: null,
    });
    if ('error' in plan || !plan.plan) throw new Error('expected a plan');
    return plan.plan.counts;
  };

  /** The create request, then the real modules task, as the orchestrator runs it. */
  const imported = async (request: Request) => {
    const target = await makeClassroom(`t${++serial}`);
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: S,
      config: {},
      ...request,
    });
    if ('error' in prepared) throw new Error(prepared.error);
    await services.classroomImport.run({
      state: prepared.state,
      classroom: { id: target, slug: `planmods-t${serial}-${suite}` },
      gitOrgLogin: `pmods-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'test:classroom.import' },
    });
    const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: target } });
    await modulesTask.run({ importJobId: job.id });
    return {
      quizzes: await prisma.quiz.count({ where: { classroom_id: target } }),
      modules: await prisma.module.count({ where: { classroom_id: target } }),
    };
  };

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    prisma = (await import('@classmoji/database')).default();
    services = (await import('@classmoji/services')).ClassmojiService;
    modulesTask = (await import('../classroomImport.ts')).importModulesTask as unknown as {
      run: (payload: { importJobId: string }) => Promise<unknown>;
    };

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `planmods-${suite}`,
          login: `pmods-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `planmods-${suite}@example.test` },
        select: { id: true },
      })
    ).id;
    S = await makeClassroom('source');
    const [week, homework] = await Promise.all(
      ['Week', 'Homework'].map(async (title, position) => {
        const { id } = await prisma.module.create({
          data: {
            classroom_id: S,
            title: `${title} ${suite}`,
            slug: `${title}-${suite}`,
            position,
          },
          select: { id: true },
        });
        return id;
      })
    );
    for (const label of ['R1', 'R2', null] as const) {
      const repositoryId = label
        ? (repo[label] = (
            await prisma.repository.create({
              data: {
                classroom_id: S,
                title: `${label.toLowerCase()}-${suite}`,
                slug: `${label.toLowerCase()}-${suite}`,
                template: 'org/t',
                type: 'INDIVIDUAL',
              },
              select: { id: true },
            })
          ).id)
        : null;
      for (const placed of [true, false]) {
        const quiz = await prisma.quiz.create({
          data: {
            classroom_id: S,
            repository_id: repositoryId,
            name: `${label ?? 'none'} ${placed ? 'placed' : 'loose'} ${suite}`,
            rubric_prompt: 'Grade it.',
            status: 'PUBLISHED',
          },
          select: { id: true },
        });
        if (placed) {
          await prisma.assignment.create({
            data: {
              module_id: week,
              type: 'QUIZ',
              quiz_id: quiz.id,
              title: `Quiz ${label ?? 'none'} ${suite}`,
              position: serial++,
            },
          });
        }
      }
    }
    await prisma.assignment.create({
      data: { module_id: homework, repository_id: repo.R1, type: 'REPO', title: `HW ${suite}` },
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  // The counts each case must copy, fixed by the fixture, so a comparison of
  // two zeros cannot pass: R1's two quizzes, R2's two, and the placed and
  // loose quiz on no repository; the Week and Homework modules.
  it.each<[string, () => Request, { quizzes: number; modules: number }]>([
    [
      // R1 with its quizzes (2); R2 picked without them (none of its own);
      // on no repository, the loose one and, with the modules, the placed one.
      'one repository with its quizzes, one without, and the modules',
      () => ({
        repositories: [
          { id: repo.R1, includeQuizzes: true },
          { id: repo.R2, includeQuizzes: false },
        ],
        content: { modules: true },
      }),
      { quizzes: 4, modules: 2 },
    ],
    [
      // No repository picked: every quiz comes, placed ones with the modules.
      'the modules alone',
      () => ({ repositories: [], content: { modules: true } }),
      { quizzes: 6, modules: 2 },
    ],
  ])('%s', async (_case, request, expected) => {
    const plan = await planned(request());
    const copied = await imported(request());
    expect(copied).toEqual(expected);
    expect(plan).toMatchObject(expected);
  });
});
