/**
 * The create's dry run counts what the import then copies, against a REAL
 * Postgres: for the same request, `classroomImport.planImport`'s counts equal
 * the rows the import (`run`, then the background modules phase as the task
 * runs it) puts in a new classroom.
 *
 * Quizzes, the rule both read: a repository outside the source asks for no
 * quizzes, alone or beside one of the source picked without them; and the
 * mixed case (one repository with its quizzes, one without, the modules on).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// The background hand-off: accepted, never run (the modules phase is run here).
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn(async () => ({ id: 'run_1' })) } }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('the dry run counts what the import copies', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomImport: typeof import('../classroomImport.service.ts');
  let classroomConfigImport: typeof import('../classroomConfigImport.service.ts');
  let orgId: string;
  let owner: string;
  let S: string;
  const repo: Record<string, string> = {};
  let serial = 0;

  const makeClassroom = async (label: string) => {
    const slug = `planmatch-${label}-${suite}`;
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

  /** A request as the create hands it to `prepare`. */
  type Request = {
    repositories: Array<{ id: string; includeQuizzes: boolean }>;
    config?: Record<string, boolean>;
    content?: Record<string, boolean>;
  };

  /** What the dry run says the import would copy. */
  const planned = async (request: Request) => {
    const prepared = await classroomImport.prepare(owner, { sourceClassroomId: S, ...request });
    if ('error' in prepared) throw new Error(prepared.error);
    const plan = await classroomImport.planImport(prepared.state, owner);
    if ('error' in plan || !plan.plan) throw new Error('expected a plan');
    return plan.plan;
  };

  /** What the import copies: the create request, then the modules phase. */
  const imported = async (request: Request) => {
    const target = await makeClassroom(`t${++serial}`);
    const prepared = await classroomImport.prepare(owner, { sourceClassroomId: S, ...request });
    if ('error' in prepared) throw new Error(prepared.error);
    await classroomImport.run({
      state: prepared.state,
      classroom: { id: target, slug: `planmatch-t${serial}-${suite}` },
      gitOrgLogin: `pm-${suite}`,
      actor: { userId: owner, role: 'OWNER', tool: 'test:classroom.import' },
    });
    if (request.content?.modules) {
      const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: target } });
      const maps =
        (job.progress as { id_maps?: Record<string, Record<string, string>> }).id_maps ?? {};
      const selections = job.selections as {
        quizzes?: boolean;
        repositories?: Array<{ id: string; includeQuizzes?: boolean }>;
      };
      await classroomConfigImport.importModules(
        S,
        target,
        {
          repositories: maps.repositories ?? {},
          quizzes: maps.quizzes ?? {},
          pages: {},
          slides: {},
          forms: maps.forms ?? {},
          modules: maps.modules ?? {},
        },
        {
          quizzesImported: selections.quizzes === true,
          declinedQuizRepositoryIds: (selections.repositories ?? [])
            .filter(r => r.includeQuizzes !== true)
            .map(r => r.id),
        }
      );
    }
    return {
      quizzes: await prisma.quiz.count({ where: { classroom_id: target } }),
    };
  };

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    prisma = (await import('@classmoji/database')).default();
    classroomImport = await import('../classroomImport.service.ts');
    classroomConfigImport = await import('../classroomConfigImport.service.ts');

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `planmatch-${suite}`,
          login: `pm-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `planmatch-${suite}@example.test` },
        select: { id: true },
      })
    ).id;
    S = await makeClassroom('source');
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: S, title: `Week ${suite}`, slug: `week-${suite}` },
        select: { id: true },
      })
    ).id;
    // On R1, R2 and no repository: one quiz placed in the module, one in none.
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
              module_id: moduleId,
              type: 'QUIZ',
              quiz_id: quiz.id,
              title: `Quiz ${label ?? 'none'} ${suite}`,
              position: serial++,
            },
          });
        }
      }
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  const OUTSIDE = randomUUID();

  it.each<[string, () => Request]>([
    [
      'only a repository outside the source, with its quizzes',
      () => ({ repositories: [{ id: OUTSIDE, includeQuizzes: true }] }),
    ],
    [
      'one outside with its quizzes, and one of the source without',
      () => ({
        repositories: [
          { id: OUTSIDE, includeQuizzes: true },
          { id: repo.R1, includeQuizzes: false },
        ],
      }),
    ],
    [
      'one with its quizzes, one without, and the modules',
      () => ({
        repositories: [
          { id: repo.R1, includeQuizzes: true },
          { id: repo.R2, includeQuizzes: false },
        ],
        content: { modules: true },
      }),
    ],
  ])('quizzes: %s', async (_case, request) => {
    const plan = await planned(request());
    const copied = await imported(request());
    expect(plan.counts.quizzes).toBe(copied.quizzes);
  });
});
