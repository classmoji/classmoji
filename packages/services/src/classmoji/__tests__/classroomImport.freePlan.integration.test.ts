/**
 * An import into a class on the Free plan copies everything (#1127), and
 * copying changes no gate, against a REAL Postgres:
 *
 *   - quizzes: the rows (quiz, its QUIZ assignment, the module it sits in)
 *     exist in the Free class, and `entitlement.quizzesVisible` still answers
 *     false there (true for the same import into a Pro class);
 *   - the Ask Moji switch: copied ON as stored, and `askMojiAvailable` still
 *     answers PRO_REQUIRED on Free (available on Pro);
 *   - the import says so once: `FREE_PLAN_COPY_NOTE` in its warnings and its
 *     success line on Free, never on Pro;
 *   - the page limit: a Free class holding more pages than the limit (as an
 *     import leaves it) is still refused a new one (`assertCanCreateContent`);
 *   - a module that holds only hidden quiz assignments cannot be deleted: the
 *     refusal is coded and says why, the module and its quiz assignment stay,
 *     and no audit row is written. Owner B of classroom Y cannot reach
 *     classroom X's module at all.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them;
 * deleting the users cascades their subscriptions). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database, like the other
 * integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { FREE_PLAN_COPY_NOTE } from '../importProgress.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('an import into a Free class copies everything, gates unchanged', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  // Loaded after the env below is set: the quiz runtime and the Ask Moji key
  // are read when asked, but keep the order obvious.
  let classroomImport: typeof import('../classroomImport.service.ts');
  let entitlement: typeof import('../entitlement.service.ts');
  let askMojiSession: typeof import('../askMojiSession.service.ts');
  let planLimits: typeof import('../planLimits.ts');
  let moduleService: typeof import('../module.service.ts');

  /** Owner A: on the Free plan. Owner B: on Pro. Both own the source class. */
  let ownerA: string;
  let ownerB: string;
  let sourceId: string;
  let sourceRepoId: string;
  /** Classroom X: A's, Free. Classroom Y: B's, Pro. */
  let X: string;
  let Y: string;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `freeimport-${label}-${++serial}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owners: string[]) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `freeimport-${label}-${suite}`,
        git_org_id: orgId,
        name: `Free import ${label} ${suite}`,
        content_namespace: `freeimport-${label}-${suite}`,
        content_repo: `content-freeimport-${label}-${suite}`,
      },
      select: { id: true },
    });
    for (const owner of owners) {
      await prisma.classroomMembership.create({
        data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
      });
    }
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  const importInto = (
    classroomId: string,
    owner: string,
    // `features` carries the Ask Moji switch; no content, so no job.
    config: Record<string, boolean> = { features: true }
  ) =>
    classroomImport
      .prepare(owner, {
        sourceClassroomId: sourceId,
        repositories: [{ id: sourceRepoId, includeQuizzes: true }],
        config,
        content: {},
      })
      .then(prepared => {
        if ('error' in prepared) throw new Error(prepared.error);
        return classroomImport.run({
          state: prepared.state,
          classroom: { id: classroomId, slug: `c-${classroomId.slice(0, 6)}` },
          gitOrgLogin: `fi-${suite}`,
          target: { provider: 'GITHUB', organizationId: null },
          actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
        });
      });

  /** The QUIZ assignments of `classroomId`, with their quiz and module. */
  const quizAssignmentsIn = (classroomId: string) =>
    prisma.assignment.findMany({
      where: { type: 'QUIZ', module: { classroom_id: classroomId } },
      select: { id: true, module_id: true, quiz: { select: { id: true, classroom_id: true } } },
    });

  let resultX: Awaited<ReturnType<typeof importInto>>;
  let resultY: Awaited<ReturnType<typeof importInto>>;

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-integration');
    classroomImport = await import('../classroomImport.service.ts');
    entitlement = await import('../entitlement.service.ts');
    askMojiSession = await import('../askMojiSession.service.ts');
    planLimits = await import('../planLimits.ts');
    moduleService = await import('../module.service.ts');

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `freeimport-${suite}`,
        login: `fi-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    await prisma.subscription.create({ data: { user_id: ownerB, tier: 'PRO' } });

    // The source: a repository whose quiz sits in a module of its own, through
    // its QUIZ assignment, and the Ask Moji switch on.
    sourceId = await makeClassroom('source', [ownerA, ownerB]);
    await prisma.classroomSettings.update({
      where: { classroom_id: sourceId },
      data: { syllabus_bot_enabled: true, quizzes_enabled: true },
    });
    const repo = await prisma.repository.create({
      data: {
        classroom_id: sourceId,
        title: `lab-${suite}`,
        slug: `lab-${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
      select: { id: true },
    });
    sourceRepoId = repo.id;
    const module = await prisma.module.create({
      data: { classroom_id: sourceId, title: `Quizzes ${suite}`, slug: `quizzes-${suite}` },
      select: { id: true },
    });
    const quiz = await prisma.quiz.create({
      data: {
        classroom_id: sourceId,
        repository_id: repo.id,
        name: `Recursion ${suite}`,
        rubric_prompt: 'Grade it.',
        status: 'PUBLISHED',
      },
      select: { id: true },
    });
    await prisma.assignment.create({
      data: {
        module_id: module.id,
        type: 'QUIZ',
        quiz_id: quiz.id,
        title: `Recursion ${suite}`,
      },
    });

    X = await makeClassroom('x', [ownerA]);
    Y = await makeClassroom('y', [ownerB]);
    resultX = await importInto(X, ownerA);
    resultY = await importInto(Y, ownerB);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('reads X as Free and Y as Pro', async () => {
    const { getProStateForClassroomId } = await import('../subscription.service.ts');
    expect((await getProStateForClassroomId(X)).isPro).toBe(false);
    expect((await getProStateForClassroomId(Y)).isPro).toBe(true);
  });

  it('copies the quiz, its assignment and its module into the Free class', async () => {
    const rows = await quizAssignmentsIn(X);
    expect(rows).toHaveLength(1);
    expect(rows[0].quiz?.classroom_id).toBe(X);
    expect(await prisma.quiz.count({ where: { classroom_id: X } })).toBe(1);
    expect(await prisma.module.count({ where: { classroom_id: X } })).toBe(1);
  });

  it('copies quizzes into a new Free class with no settings copied at all', async () => {
    // A new class's own stored switch (the schema default) is what decides.
    const Z = await makeClassroom('z', [ownerA]);
    const result = await importInto(Z, ownerA, {});

    expect(await quizAssignmentsIn(Z)).toHaveLength(1);
    expect(await entitlement.quizzesVisible(Z)).toBe(false);
    expect(result.importWarnings).toContain(FREE_PLAN_COPY_NOTE);
  });

  it('leaves the quiz hidden there: the visibility gate is unchanged', async () => {
    expect(await entitlement.quizzesVisible(X)).toBe(false);
    // The same import into a Pro class: copied and shown.
    expect(await quizAssignmentsIn(Y)).toHaveLength(1);
    expect(await entitlement.quizzesVisible(Y)).toBe(true);
  });

  it('copies the Ask Moji switch as stored, and Ask Moji stays off on Free', async () => {
    for (const id of [X, Y]) {
      const settings = await prisma.classroomSettings.findUnique({
        where: { classroom_id: id },
        select: { syllabus_bot_enabled: true },
      });
      expect(settings?.syllabus_bot_enabled).toBe(true);
    }
    expect(await askMojiSession.askMojiAvailable({ classroomId: X })).toEqual({
      available: false,
      reason: 'PRO_REQUIRED',
    });
    expect(await askMojiSession.askMojiAvailable({ classroomId: Y })).toEqual({
      available: true,
    });
  });

  it('notes it once on Free, and never on Pro', () => {
    expect(resultX.importWarnings.filter(w => w === FREE_PLAN_COPY_NOTE)).toHaveLength(1);
    expect(resultX.successMessage).toContain(FREE_PLAN_COPY_NOTE);
    expect(resultY.importWarnings).not.toContain(FREE_PLAN_COPY_NOTE);
    expect(resultY.successMessage).not.toContain(FREE_PLAN_COPY_NOTE);
  });

  it('still refuses a new page in a Free class an import left over the limit', async () => {
    const limit = planLimits.PLAN_CONTENT_LIMITS.FREE.pages!;
    await prisma.page.createMany({
      data: Array.from({ length: limit + 1 }, (_, i) => ({
        classroom_id: X,
        title: `Imported ${i} ${suite}`,
        content_path: `pages/imported-${i}-${suite}`,
        created_by: ownerA,
      })),
    });

    const refusal = await planLimits.assertCanCreateContent(X, 'pages').then(
      () => null,
      (error: unknown) => error
    );
    expect(planLimits.isContentLimitError(refusal)).toBe(true);
    // A Pro class is never counted.
    await expect(planLimits.assertCanCreateContent(Y, 'pages')).resolves.toBeUndefined();
  });

  describe('deleting a module held only by hidden quiz assignments', () => {
    const actorA = () => ({ userId: ownerA, role: 'OWNER' as const, tool: 'web:modules.delete' });
    const rowsIn = (classroomId: string) =>
      prisma.auditLog.count({ where: { classroom_id: classroomId, resource_type: 'MODULES' } });

    it('is refused in the Free class, saying why; the module and the quiz assignment stay', async () => {
      const [quizAssignment] = await quizAssignmentsIn(X);
      const before = await rowsIn(X);

      const refusal = await moduleService
        .deleteById(quizAssignment.module_id, X, { quizzesHidden: true }, actorA())
        .then(
          () => null,
          (error: unknown) => error
        );

      expect(moduleService.isHiddenQuizzesRefusal(refusal)).toBe(true);
      expect((refusal as Error).message).toBe(moduleService.MODULE_HIDDEN_QUIZZES_MESSAGE);
      expect(await prisma.module.findUnique({ where: { id: quizAssignment.module_id } })).not.toBe(
        null
      );
      expect(await quizAssignmentsIn(X)).toEqual([quizAssignment]);
      expect(await rowsIn(X)).toBe(before);
    });

    it('owner B of Y cannot reach X’s module through Y; X is untouched', async () => {
      const [quizAssignment] = await quizAssignmentsIn(X);

      await expect(
        moduleService.deleteById(
          quizAssignment.module_id,
          Y,
          { quizzesHidden: false },
          { userId: ownerB, role: 'OWNER', tool: 'web:modules.delete' }
        )
      ).rejects.toThrow('Module not found in classroom');
      expect(await quizAssignmentsIn(X)).toEqual([quizAssignment]);
    });
  });
});
