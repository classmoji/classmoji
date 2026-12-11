/**
 * The links phase orders the copied modules once per import, against a REAL
 * Postgres and the real `import-modules` and `import-links` tasks:
 *
 *   - after it has ordered them (`modules_ordered` on the job), the owner
 *     drags a module with the real reorder service and the phase runs again
 *     (a retry): nothing is written, the drag stays;
 *   - when the link copy fails after the ordering succeeded, the job records
 *     the ordering anyway (written before the phase fails), a Retry of the
 *     job keeps it, and the retried phase copies the links without ordering
 *     again, so a drag made in between stays;
 *   - "Week 1": REPO copies (at the column's default position) among a quiz
 *     with no repository, a quiz of a repository copied in the request, a
 *     form and a second repository's assignment come out in the source's
 *     order through the real tasks, and a control module beside it too.
 *
 * Only the link copy is wrapped, to fail on demand; everything else is the
 * real service. SAFETY: fixtures are namespaced with a fresh uuid and torn
 * down in afterAll (deleting the git organization cascades the classrooms).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  // The create request's and the Retry's hand-off: accepted, never run.
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const linkFail = vi.hoisted(() => ({ next: false }));
vi.mock('@classmoji/services', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/services')>();
  const importLinks = real.ClassmojiService.importLinks;
  return {
    ...real,
    ClassmojiService: {
      ...real.ClassmojiService,
      importLinks: {
        ...importLinks,
        copyImportLinks: async (...args: Parameters<typeof importLinks.copyImportLinks>) => {
          if (linkFail.next) {
            linkFail.next = false;
            throw new Error('links away');
          }
          return importLinks.copyImportLinks(...args);
        },
      },
    },
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('the links phase orders the copied modules once per import', () => {
  const suite = randomUUID().slice(0, 8);
  const MODULE = `Week ${suite}`;
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let services: (typeof import('@classmoji/services'))['ClassmojiService'];
  let applyPhaseUpdates: (typeof import('@classmoji/services/import-progress'))['applyPhaseUpdates'];
  let modulesTask: { run: (p: { importJobId: string }) => Promise<unknown> };
  let linksTask: { run: (p: { importJobId: string }) => Promise<unknown> };
  let orgId: string;
  let owner: string;
  let S: string;
  let R: string;
  const slugOf: Record<string, string> = {};
  let sourceOrder: string[];

  const makeClassroom = async (label: string) => {
    const slug = `ordertask-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Order task ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    slugOf[id] = slug;
    await prisma.classroomMembership.create({
      data: { classroom_id: id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: id } });
    return id;
  };

  /** The module's titles as the Modules page lists them. */
  const listed = async (classroomId: string) =>
    (
      await services.module.listForClassroom(slugOf[classroomId], {
        includeUnpublished: true,
        quizzesVisible: true,
      })
    )
      .find(m => m.title === MODULE)
      ?.assignments.map(a => a.title) ?? [];
  /** The module's rows: position and updated_at, by id. */
  const rowsOf = async (classroomId: string) =>
    Object.fromEntries(
      (
        await prisma.assignment.findMany({
          where: { module: { classroom_id: classroomId, title: MODULE } },
          select: { id: true, position: true, updated_at: true },
        })
      ).map(r => [r.id, `${r.position}@${r.updated_at.toISOString()}`])
    );
  const jobOf = (classroomId: string) =>
    prisma.importJob.findUniqueOrThrow({ where: { classroom_id: classroomId } });
  const orderedFlag = async (classroomId: string) =>
    ((await jobOf(classroomId)).progress as { modules_ordered?: boolean }).modules_ordered;

  /** The request, then the modules phase, as the orchestrator runs it. */
  const importInto = async (label: string) => {
    const T = await makeClassroom(label);
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: S,
      repositories: [{ id: R, includeQuizzes: false }],
      config: {},
      content: { modules: true, forms: true },
    });
    if ('error' in prepared) throw new Error(prepared.error);
    await services.classroomImport.run({
      state: prepared.state,
      classroom: { id: T, slug: slugOf[T] },
      gitOrgLogin: `ot-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
    });
    const job = await jobOf(T);
    await modulesTask.run({ importJobId: job.id });
    return { T, jobId: job.id };
  };

  /** Drag with the real reorder service: `order` is the titles, first to last. */
  const drag = async (classroomId: string, order: string[]) => {
    const rows = await prisma.assignment.findMany({
      where: { module: { classroom_id: classroomId, title: MODULE } },
      select: { id: true, title: true, module_id: true },
    });
    const byTitle = new Map(rows.map(r => [r.title, r.id]));
    await services.assignment.reorderInModule(
      rows[0].module_id,
      order.map(title => byTitle.get(title) as string),
      classroomId,
      null
    );
  };

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    prisma = (await import('@classmoji/database')).default();
    services = (await import('@classmoji/services')).ClassmojiService;
    ({ applyPhaseUpdates } = await import('@classmoji/services/import-progress'));
    const workflow = await import('../classroomImport.ts');
    modulesTask = workflow.importModulesTask as unknown as typeof modulesTask;
    linksTask = workflow.importLinksTask as unknown as typeof linksTask;

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `ordertask-${suite}`,
          login: `ot-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `ordertask-${suite}@example.test`, name: 'Order task owner' },
        select: { id: true },
      })
    ).id;
    S = await makeClassroom('source');
    R = (
      await prisma.repository.create({
        data: {
          classroom_id: S,
          title: `lab-${suite}`,
          slug: `lab-${suite}`,
          template: 'org/t',
          type: 'INDIVIDUAL',
        },
        select: { id: true },
      })
    ).id;
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: S, title: MODULE, slug: `week-${suite}` },
        select: { id: true },
      })
    ).id;
    const quiz = async (name: string) =>
      (
        await prisma.quiz.create({
          data: { classroom_id: S, name, rubric_prompt: 'Grade it.', status: 'PUBLISHED' },
          select: { id: true },
        })
      ).id;
    const form = (
      await prisma.form.create({
        data: {
          classroom_id: S,
          title: `Survey ${suite}`,
          slug: `survey-${suite}`,
          created_by: owner,
          draft_fields: { definition_version: 1, fields: [] },
        },
        select: { id: true },
      })
    ).id;
    // Quiz, form, REPO, quiz: the copy makes the form and the REPO first.
    const q1 = await quiz(`Quiz one ${suite}`);
    const q2 = await quiz(`Quiz two ${suite}`);
    for (const [position, data] of [
      { type: 'QUIZ' as const, quiz_id: q1, title: `Quiz one ${suite}` },
      { type: 'FORM' as const, form_id: form, title: `Survey ${suite}` },
      { type: 'REPO' as const, repository_id: R, title: 'Lab' },
      { type: 'QUIZ' as const, quiz_id: q2, title: `Quiz two ${suite}` },
    ].entries()) {
      await prisma.assignment.create({ data: { module_id: moduleId, position, ...data } });
    }
    sourceOrder = [`Quiz one ${suite}`, `Survey ${suite}`, 'Lab', `Quiz two ${suite}`];
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  it('a drag after the ordering survives a retry of the phase, which writes nothing', async () => {
    const { T, jobId } = await importInto('drag');
    await linksTask.run({ importJobId: jobId });
    expect(await listed(T)).toEqual(sourceOrder);
    expect(await orderedFlag(T)).toBe(true);

    const dragged = [`Quiz two ${suite}`, 'Lab', `Quiz one ${suite}`, `Survey ${suite}`];
    await drag(T, dragged);
    const before = await rowsOf(T);

    await linksTask.run({ importJobId: jobId });

    expect(await rowsOf(T)).toEqual(before);
    expect(await listed(T)).toEqual(dragged);
  });

  it('a link copy that fails after the ordering: recorded, kept by a Retry, not ordered again', async () => {
    const { T, jobId } = await importInto('linkfail');
    linkFail.next = true;
    await expect(linksTask.run({ importJobId: jobId })).rejects.toThrow('links away');
    // Written before the phase failed.
    expect(await orderedFlag(T)).toBe(true);
    expect(await listed(T)).toEqual(sourceOrder);

    // The orchestrator ends the job FAILED in `links`; the owner retries.
    const failed = await jobOf(T);
    await prisma.importJob.update({
      where: { id: jobId },
      data: {
        status: 'FAILED',
        phase: 'links',
        progress: applyPhaseUpdates(failed.progress as never, [
          { phase: 'links', status: 'failed' },
        ]) as unknown as object,
      },
    });
    const retried = await services.classroomImport.retry(await jobOf(T), {
      userId: owner,
      role: 'OWNER',
      tool: 'web:import_job.retry',
    });
    expect(retried.status).toBe(200);
    expect(await orderedFlag(T)).toBe(true);

    // The owner drags meanwhile; the retried phase copies the links only.
    const dragged = ['Lab', `Survey ${suite}`, `Quiz two ${suite}`, `Quiz one ${suite}`];
    await drag(T, dragged);
    const before = await rowsOf(T);
    await linksTask.run({ importJobId: jobId });
    expect(await rowsOf(T)).toEqual(before);
    expect(await listed(T)).toEqual(dragged);
  });

  it('"Week 1": REPO copies at position 0 among a quiz, a form and two repositories, in source order', async () => {
    // Every source row at position 0, never dragged: listed by deadline, and
    // made in another order than they list.
    const W = await makeClassroom('week-source');
    const repo = async (title: string) =>
      (
        await prisma.repository.create({
          data: { classroom_id: W, title, slug: title, template: 'org/t', type: 'INDIVIDUAL' },
          select: { id: true },
        })
      ).id;
    const labA = await repo(`lab-a-${suite}`);
    const projectB = await repo(`project-b-${suite}`);
    const WEEK1 = `Week 1 ${suite}`;
    const WEEK2 = `Week 2 ${suite}`;
    const mod = async (title: string, position: number) =>
      (
        await prisma.module.create({
          data: { classroom_id: W, title, slug: `${title.replace(/\W+/g, '-')}`, position },
          select: { id: true },
        })
      ).id;
    const week1 = await mod(WEEK1, 0);
    const week2 = await mod(WEEK2, 1);
    const quiz = async (name: string, repositoryId: string | null = null) =>
      (
        await prisma.quiz.create({
          data: {
            classroom_id: W,
            repository_id: repositoryId,
            name,
            rubric_prompt: 'Grade it.',
            status: 'PUBLISHED',
          },
          select: { id: true },
        })
      ).id;
    const qa = await quiz(`QA ${suite}`);
    const qb = await quiz(`QB ${suite}`, labA);
    const qc = await quiz(`QC ${suite}`);
    const form = (
      await prisma.form.create({
        data: {
          classroom_id: W,
          title: `Week survey ${suite}`,
          slug: `week-survey-${suite}`,
          created_by: owner,
          draft_fields: { definition_version: 1, fields: [] },
        },
        select: { id: true },
      })
    ).id;
    const day = (d: number) => new Date(Date.UTC(2026, 8, d));
    for (const data of [
      {
        module_id: week1,
        type: 'REPO' as const,
        repository_id: labA,
        title: 'Lab 2',
        student_deadline: day(2),
      },
      {
        module_id: week1,
        type: 'REPO' as const,
        repository_id: projectB,
        title: 'Project',
        student_deadline: day(6),
      },
      {
        module_id: week1,
        type: 'FORM' as const,
        form_id: form,
        title: `Week survey ${suite}`,
        student_deadline: day(4),
      },
      {
        module_id: week1,
        type: 'QUIZ' as const,
        quiz_id: qb,
        title: `QB ${suite}`,
        student_deadline: day(3),
      },
      {
        module_id: week1,
        type: 'QUIZ' as const,
        quiz_id: qa,
        title: `QA ${suite}`,
        student_deadline: day(1),
      },
      // Made after "Lab 2", and sorts before it by title.
      {
        module_id: week1,
        type: 'REPO' as const,
        repository_id: labA,
        title: 'Lab 10',
        student_deadline: day(5),
      },
      // The control: one REPO assignment and one quiz.
      {
        module_id: week2,
        type: 'REPO' as const,
        repository_id: labA,
        title: 'Lab 3',
        student_deadline: day(8),
      },
      {
        module_id: week2,
        type: 'QUIZ' as const,
        quiz_id: qc,
        title: `QC ${suite}`,
        student_deadline: day(7),
      },
    ]) {
      await prisma.assignment.create({ data: { ...data, position: 0 } });
    }
    const listAll = async (classroomId: string) =>
      Object.fromEntries(
        (
          await services.module.listForClassroom(slugOf[classroomId], {
            includeUnpublished: true,
            quizzesVisible: true,
          })
        ).map(m => [m.title, m.assignments.map(a => a.title)])
      );
    const source = await listAll(W);
    expect(source[WEEK1]).toEqual([
      `QA ${suite}`,
      'Lab 2',
      `QB ${suite}`,
      `Week survey ${suite}`,
      'Lab 10',
      'Project',
    ]);
    expect(source[WEEK2]).toEqual([`QC ${suite}`, 'Lab 3']);

    // The request (labA with its quizzes, projectB, modules and forms), then
    // the real modules and links tasks.
    const T = await makeClassroom('week-target');
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: W,
      repositories: [
        { id: labA, includeQuizzes: true },
        { id: projectB, includeQuizzes: false },
      ],
      config: {},
      content: { modules: true, forms: true },
    });
    if ('error' in prepared) throw new Error(prepared.error);
    await services.classroomImport.run({
      state: prepared.state,
      classroom: { id: T, slug: slugOf[T] },
      gitOrgLogin: `ot-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
    });
    const { id: jobId } = await jobOf(T);
    await modulesTask.run({ importJobId: jobId });
    await linksTask.run({ importJobId: jobId });

    const now = await listAll(T);
    expect(now[WEEK1]).toEqual(source[WEEK1]);
    expect(now[WEEK2]).toEqual(source[WEEK2]);
    expect(await orderedFlag(T)).toBe(true);
  });
});
