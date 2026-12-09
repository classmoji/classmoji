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
    /** The source; `S` unless given. */
    source?: string;
  };

  /** The quizzes-left note among warnings, if any. */
  const quizzesLeft = (warnings: string[]) =>
    warnings.filter(w => w.startsWith('Quizzes not copied: '));

  const planned = async ({ source = S, ...request }: Request) => {
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: source,
      config: {},
      ...request,
    });
    if ('error' in prepared) throw new Error(prepared.error);
    const plan = await services.classroomImport.planImport(prepared.state, owner, {
      provider: 'GITHUB',
      organizationId: null,
      login: `pmods-${suite}`,
    });
    if ('error' in plan || !plan.plan) throw new Error('expected a plan');
    return { ...plan.plan.counts, warnings: plan.plan.warnings };
  };

  /** The create request, then the real modules task, as the orchestrator runs it. */
  const imported = async ({ source = S, ...request }: Request) => {
    const target = await makeClassroom(`t${++serial}`);
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: source,
      config: {},
      ...request,
    });
    if ('error' in prepared) throw new Error(prepared.error);
    const result = await services.classroomImport.run({
      state: prepared.state,
      classroom: { id: target, slug: `planmods-t${serial}-${suite}` },
      gitOrgLogin: `pmods-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'test:classroom.import' },
    });
    // No job when nothing runs in the background (the modules off).
    const job = await prisma.importJob.findUnique({ where: { classroom_id: target } });
    if (job) await modulesTask.run({ importJobId: job.id });
    const finished = job
      ? await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: target } })
      : { progress: { counts: { quizzes: 0 } } };
    return {
      copied: {
        quizzes: await prisma.quiz.count({ where: { classroom_id: target } }),
        modules: await prisma.module.count({ where: { classroom_id: target } }),
      },
      /** The create's answer (the web's toast, the MCP's `message`). */
      message: result.successMessage,
      warnings: result.importWarnings,
      /** The job's count once the modules phase is done (`import_job_get`, the banner). */
      jobQuizzes: (finished.progress as { counts?: { quizzes?: number } }).counts?.quizzes ?? 0,
    };
  };

  /**
   * Every quiz the create's message accounts for: those it says were
   * imported, and those it says the modules bring.
   */
  const quizzesInMessage = (message: string) => {
    // The first sentence lists what was imported, in any order.
    const imported = /^Classroom created with (.*?) imported!/.exec(message)?.[1] ?? '';
    return [
      /(?:^|, )(\d+) quiz(?:zes)?(?:,|$)/.exec(imported)?.[1],
      /modules bring (\d+)(?: more)? quiz/.exec(message)?.[1],
    ].reduce((sum, n) => sum + Number(n ?? 0), 0);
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
    const { warnings: planWarnings, ...plan } = await planned(request());
    const { copied, message, warnings, jobQuizzes } = await imported(request());
    expect(copied).toEqual(expected);
    expect(plan).toMatchObject(expected);
    // The quizzes-left note: there exactly when some of the six stay, and the
    // same in the dry run and the commit.
    expect(quizzesLeft(planWarnings)).toHaveLength(expected.quizzes < 6 ? 1 : 0);
    expect(quizzesLeft(warnings)).toEqual(quizzesLeft(planWarnings));
    // The create's first answer, the finished job and the dry run agree on
    // the quizzes: the message names those the modules bring beside those
    // already copied.
    expect(jobQuizzes).toBe(expected.quizzes);
    expect(quizzesInMessage(message)).toBe(expected.quizzes);
  });

  it('says how many quizzes the modules bring, after those already copied', async () => {
    const { message } = await imported({
      repositories: [
        { id: repo.R1, includeQuizzes: true },
        { id: repo.R2, includeQuizzes: false },
      ],
      content: { modules: true },
    });
    // R1's two and the loose one on no repository now; the placed one on no
    // repository with the modules.
    expect(message).toMatch(/^Classroom created with 2 repositories, 1 assignment, 3 quizzes /);
    expect(message).toContain('The modules bring 1 more quiz.');
  });

  it('says nothing of the modules when, copied, they bring no quiz', async () => {
    // A source whose one quiz is placed in a module and on its repository,
    // which is picked with it: the modules run and bring nothing more.
    const source = await makeClassroom('only');
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: source, title: `Only ${suite}`, slug: `only-${suite}` },
        select: { id: true },
      })
    ).id;
    const repositoryId = (
      await prisma.repository.create({
        data: {
          classroom_id: source,
          title: `only-${suite}`,
          slug: `only-${suite}`,
          template: 'org/t',
          type: 'INDIVIDUAL',
        },
        select: { id: true },
      })
    ).id;
    const quiz = await prisma.quiz.create({
      data: {
        classroom_id: source,
        repository_id: repositoryId,
        name: `only ${suite}`,
        rubric_prompt: 'Grade it.',
        status: 'PUBLISHED',
      },
      select: { id: true },
    });
    await prisma.assignment.create({
      data: { module_id: moduleId, type: 'QUIZ', quiz_id: quiz.id, title: `Only ${suite}` },
    });
    const { message, jobQuizzes } = await imported({
      source,
      repositories: [{ id: repositoryId, includeQuizzes: true }],
      content: { modules: true },
    });
    expect(message).toContain('1 quiz');
    expect(message).not.toContain('modules bring');
    // The job did run its modules phase, and counts the one quiz.
    expect(jobQuizzes).toBe(1);
  });
});
