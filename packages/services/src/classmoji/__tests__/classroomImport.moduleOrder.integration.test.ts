/**
 * The class-to-class import keeps each module's assignments in the source's
 * order, against a REAL Postgres.
 *
 * The copiers place assignments by kind as they run: the create request's
 * REPO copies at the column's default position (0), its quiz and FORM copies
 * after the module's last assignment, the modules phase's QUIZ copies later. `importLinks.orderImportedModuleAssignments`, run by
 * the request and again by the links phase, puts them back:
 *
 *   1. a source module of quiz, quiz, FORM, REPO, quiz (created out of order)
 *      reads in the source's order after the request and the background
 *      phases, through the listing the Modules page and MCP `list_modules`
 *      read (`module.listForClassroom`);
 *   2. a target assignment with no source counterpart goes after the matched
 *      ones;
 *   3. run again it writes nothing (`updated_at` unchanged, counts 0);
 *   4. an id map that points at another classroom's module, repository, quiz
 *      or form (Y) moves nothing there, nor in the target;
 *   5. two source modules are ordered each from its own source module;
 *   6. a source module never rearranged by hand (every row on one position,
 *      shown by deadline) reads in that order, though the copy's deadlines
 *      are stripped and its rows were created in another order;
 *   7. "Week 1": REPO copies at the column's default position, a quiz of a
 *      repository copied in the request, a form and a second repository's
 *      assignment, every source row at one position: the copy lists the six
 *      in source order, and a control module beside it too;
 *   8. the create request orders on its own: an import with no job, and one
 *      whose job could not be made;
 *   9. the order step's statements are held to its transaction's limit.
 *
 * The links phase orders once per import (`modules_ordered`, set by the task;
 * its retry and the drag it must keep are tested in packages/tasks against
 * the real task).
 *
 * The background phases are stood in for as the task runs them, from the job
 * row: the modules phase and the links phase through their services.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like the
 * other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import {
  withIdMaps,
  withModulesOrdered,
  type ImportProgress,
  type ImportIdMaps,
} from '../importProgress.ts';

// The background hand-off: accepted, never run (the test runs the phases).
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)("an import keeps each module's assignments in the source's order", () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;

  let classroomImport: typeof import('../classroomImport.service.ts');
  let configImport: typeof import('../classroomConfigImport.service.ts');
  let importLinks: typeof import('../importLinks.service.ts');
  let moduleService: typeof import('../module.service.ts');

  let ownerA: string;
  let ownerB: string;
  /** The source (A's), the target (A's), and B's classroom. */
  let S: string;
  let X: string;
  let Y: string;
  const slugOf: Record<string, string> = {};
  const src: Record<string, string> = {};
  const other: Record<string, string> = {};

  /** Titles of the target module, as the Modules page lists them, after each step. */
  let afterRequest: Record<string, string[]>;
  let beforeOrder: Record<string, string[]>;
  let afterLinks: Record<string, string[]>;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `modorder-${label}-${suite}@example.test`, name: `Person ${label}` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owner: string) => {
    const slug = `modorder-${label}-${suite}`;
    const row = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Module order ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    slugOf[row.id] = slug;
    await prisma.classroomMembership.create({
      data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  const repository = async (classroomId: string, title: string) =>
    (
      await prisma.repository.create({
        data: {
          classroom_id: classroomId,
          title,
          slug: title,
          template: 'org/t',
          type: 'INDIVIDUAL',
        },
        select: { id: true },
      })
    ).id;
  const quiz = async (classroomId: string, name: string) =>
    (
      await prisma.quiz.create({
        data: {
          classroom_id: classroomId,
          name,
          rubric_prompt: 'Grade it.',
          status: 'PUBLISHED',
          due_date: new Date('2026-12-01T00:00:00Z'),
        },
        select: { id: true },
      })
    ).id;
  const form = async (classroomId: string, title: string) =>
    (
      await prisma.form.create({
        data: {
          classroom_id: classroomId,
          title,
          slug: title.toLowerCase().replace(/\W+/g, '-'),
          created_by: ownerA,
          draft_fields: { definition_version: 1, fields: [] },
        },
        select: { id: true },
      })
    ).id;
  const module = async (classroomId: string, title: string, position: number) =>
    (
      await prisma.module.create({
        data: {
          classroom_id: classroomId,
          title,
          slug: title.toLowerCase().replace(/\W+/g, '-'),
          position,
        },
        select: { id: true },
      })
    ).id;
  const assignment = async (data: {
    module_id: string;
    type: 'REPO' | 'QUIZ' | 'FORM';
    title: string;
    position: number;
    repository_id?: string;
    quiz_id?: string;
    form_id?: string;
    student_deadline?: Date;
  }) => (await prisma.assignment.create({ data, select: { id: true } })).id;

  const jobOf = async (classroomId: string) => {
    const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: classroomId } });
    return { ...job, progress: job.progress as unknown as ImportProgress };
  };
  const mergeMaps = async (classroomId: string, maps: ImportIdMaps) => {
    const job = await jobOf(classroomId);
    await prisma.importJob.update({
      where: { id: job.id },
      data: { progress: withIdMaps(job.progress, maps) as unknown as object },
    });
  };

  /** What the `import-modules` child does, from the job row. */
  const runModulesPhase = async (classroomId: string) => {
    const job = await jobOf(classroomId);
    const maps = job.progress.id_maps ?? {};
    const summary = await configImport.importModules(
      job.source_classroom_id,
      classroomId,
      {
        repositories: maps.repositories ?? {},
        quizzes: maps.quizzes ?? {},
        pages: maps.pages ?? {},
        slides: maps.slides ?? {},
        forms: maps.forms ?? {},
        modules: maps.modules ?? {},
      },
      { quizzesImported: (job.selections as { quizzes?: boolean }).quizzes === true }
    );
    await mergeMaps(classroomId, summary.id_maps);
  };

  /** The job's maps as the links phase hands them to the order step. */
  const orderMapsOf = async (classroomId: string) => {
    const maps = (await jobOf(classroomId)).progress.id_maps ?? {};
    return {
      modules: maps.modules ?? {},
      repositories: maps.repositories ?? {},
      quizzes: maps.quizzes ?? {},
      forms: maps.forms ?? {},
    };
  };

  /**
   * What the `import-links` child does, from the job row: the links, then
   * the order once per import (skipped when `modules_ordered` is set, which
   * a successful ordering sets). Answers the order step's summary, or null
   * when it was skipped.
   */
  const runLinksPhase = async (classroomId: string) => {
    const job = await jobOf(classroomId);
    const maps = job.progress.id_maps ?? {};
    await importLinks.copyImportLinks({
      sourceClassroomId: job.source_classroom_id,
      targetClassroomId: classroomId,
      idMaps: {
        repositories: maps.repositories ?? {},
        quizzes: maps.quizzes ?? {},
        pages: maps.pages ?? {},
        slides: maps.slides ?? {},
        forms: maps.forms ?? {},
        calendar_events: maps.calendar_events ?? {},
      },
    });
    if (job.progress.modules_ordered) return null;
    const summary = await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: job.source_classroom_id,
      targetClassroomId: classroomId,
      idMaps: await orderMapsOf(classroomId),
    });
    const progress = withModulesOrdered((await jobOf(classroomId)).progress);
    await prisma.importJob.update({
      where: { id: job.id },
      data: { progress: progress as unknown as object },
    });
    return summary;
  };

  /** Each module's assignment titles in the order the Modules page shows them. */
  const listed = async (classroomId: string) =>
    Object.fromEntries(
      (
        await moduleService.listForClassroom(slugOf[classroomId], {
          includeUnpublished: true,
          quizzesVisible: true,
        })
      ).map(m => [m.title, m.assignments.map(a => a.title)])
    );

  /** Every assignment row of a classroom: id → position and updated_at. */
  const snapshot = async (classroomId: string) =>
    Object.fromEntries(
      (
        await prisma.assignment.findMany({
          where: { module: { classroom_id: classroomId } },
          select: { id: true, position: true, updated_at: true },
        })
      ).map(row => [row.id, { position: row.position, updated_at: row.updated_at.toISOString() }])
    );

  const HTML = `HTML ${suite}`;
  const CSS = `CSS ${suite}`;
  const JS = `JS ${suite}`;
  /** The source's order, as the source's own listing shows it. */
  let sourceListed: Record<string, string[]>;

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    classroomImport = await import('../classroomImport.service.ts');
    configImport = await import('../classroomConfigImport.service.ts');
    importLinks = await import('../importLinks.service.ts');
    moduleService = await import('../module.service.ts');

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `modorder-${suite}`,
        login: `mo-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    S = await makeClassroom('source', ownerA);

    // ── The source ─────────────────────────────────────────────────────────
    // HTML: quiz, quiz, FORM, REPO, quiz, created in another order than their
    // positions, so neither creation time nor kind gives the source's order.
    src.R1 = await repository(S, `lab-${suite}`);
    src.R2 = await repository(S, `project-${suite}`);
    src.M1 = await module(S, HTML, 0);
    src.M2 = await module(S, CSS, 1);
    src.A_REPO = await assignment({
      module_id: src.M1,
      type: 'REPO',
      repository_id: src.R1,
      title: 'Lab',
      position: 3,
    });
    src.Q3 = await quiz(S, `Quiz three ${suite}`);
    await assignment({
      module_id: src.M1,
      type: 'QUIZ',
      quiz_id: src.Q3,
      title: `Quiz three ${suite}`,
      position: 4,
    });
    src.F1 = await form(S, `Survey ${suite}`);
    await assignment({
      module_id: src.M1,
      type: 'FORM',
      form_id: src.F1,
      title: `Survey ${suite}`,
      position: 2,
    });
    src.Q1 = await quiz(S, `Quiz one ${suite}`);
    await assignment({
      module_id: src.M1,
      type: 'QUIZ',
      quiz_id: src.Q1,
      title: `Quiz one ${suite}`,
      position: 0,
    });
    src.Q2 = await quiz(S, `Quiz two ${suite}`);
    await assignment({
      module_id: src.M1,
      type: 'QUIZ',
      quiz_id: src.Q2,
      title: `Quiz two ${suite}`,
      position: 1,
    });
    // CSS: a quiz before a REPO assignment, on another repository.
    src.Q4 = await quiz(S, `Quiz four ${suite}`);
    await assignment({
      module_id: src.M2,
      type: 'QUIZ',
      quiz_id: src.Q4,
      title: `Quiz four ${suite}`,
      position: 0,
    });
    await assignment({
      module_id: src.M2,
      type: 'REPO',
      repository_id: src.R2,
      title: 'Project',
      position: 1,
    });
    // JS: never rearranged by hand, every row at position 0, so the source
    // shows them by deadline. Created in another order, and titled so that
    // neither title nor creation order gives the deadline order.
    src.R3 = await repository(S, `middle-${suite}`);
    src.M3 = await module(S, JS, 2);
    const sept = (day: number) => new Date(Date.UTC(2026, 8, day));
    src.Q5 = await quiz(S, `Alpha quiz ${suite}`);
    await assignment({
      module_id: src.M3,
      type: 'QUIZ',
      quiz_id: src.Q5,
      title: `Alpha quiz ${suite}`,
      position: 0,
      student_deadline: sept(15),
    });
    await assignment({
      module_id: src.M3,
      type: 'REPO',
      repository_id: src.R3,
      title: 'Middle lab',
      position: 0,
      student_deadline: sept(1),
    });
    src.Q6 = await quiz(S, `Beta quiz ${suite}`);
    await assignment({
      module_id: src.M3,
      type: 'QUIZ',
      quiz_id: src.Q6,
      title: `Beta quiz ${suite}`,
      position: 0,
      student_deadline: sept(8),
    });
    sourceListed = await listed(S);

    // ── Y: B's classroom, whose rows the poisoned maps name ───────────────
    Y = await makeClassroom('y', ownerB);
    other.R = await repository(Y, `lab-${suite}`);
    other.Q = await quiz(Y, `Quiz one ${suite}`);
    other.F = await form(Y, `Survey ${suite}`);
    other.M = await module(Y, HTML, 0);
    // Out of the source's order, and all on one position, on purpose: were
    // these maps trusted, the step would move them, or at least renumber them.
    other.A_REPO = await assignment({
      module_id: other.M,
      type: 'REPO',
      repository_id: other.R,
      title: 'Lab',
      position: 0,
    });
    other.A_FORM = await assignment({
      module_id: other.M,
      type: 'FORM',
      form_id: other.F,
      title: `Survey ${suite}`,
      position: 0,
    });
    other.A_QUIZ = await assignment({
      module_id: other.M,
      type: 'QUIZ',
      quiz_id: other.Q,
      title: `Quiz one ${suite}`,
      position: 0,
    });

    // ── X: A imports S's repositories, forms and modules ──────────────────
    X = await makeClassroom('x', ownerA);
    const prepared = await classroomImport.prepare(ownerA, {
      sourceClassroomId: S,
      repositories: [{ id: src.R1 }, { id: src.R2 }, { id: src.R3 }],
      config: {},
      content: { modules: true, forms: true },
    });
    if ('error' in prepared) throw new Error(prepared.error);
    await classroomImport.run({
      state: prepared.state,
      classroom: { id: X, slug: slugOf[X] },
      gitOrgLogin: `mo-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: ownerA, role: 'OWNER', tool: 'web:classroom.import' },
    });
    afterRequest = await listed(X);
    await runModulesPhase(X);

    // An assignment the source does not have, added in the CSS copy before
    // the links phase, at a position ahead of every other: it has no source
    // counterpart, so it goes after the matched ones.
    const cssCopy = (await orderMapsOf(X)).modules[src.M2];
    const r2Copy = (await orderMapsOf(X)).repositories[src.R2];
    await assignment({
      module_id: cssCopy,
      type: 'REPO',
      repository_id: r2Copy,
      title: 'Extra',
      position: -1,
    });
    beforeOrder = await listed(X);
    await runLinksPhase(X);
    afterLinks = await listed(X);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it("(1) a module of quizzes, a form and a repository assignment reads in the source's order", () => {
    expect(sourceListed[HTML]).toEqual([
      `Quiz one ${suite}`,
      `Quiz two ${suite}`,
      `Survey ${suite}`,
      'Lab',
      `Quiz three ${suite}`,
    ]);
    // The request made the REPO and FORM assignments only, in the source's
    // order between them; the modules phase then appended the quizzes.
    expect(afterRequest[HTML]).toEqual([`Survey ${suite}`, 'Lab']);
    expect(beforeOrder[HTML]).toEqual([
      `Survey ${suite}`,
      'Lab',
      `Quiz one ${suite}`,
      `Quiz two ${suite}`,
      `Quiz three ${suite}`,
    ]);
    expect(afterLinks[HTML]).toEqual(sourceListed[HTML]);
  });

  it('(2) an assignment with no source counterpart goes after the matched ones', () => {
    expect(beforeOrder[CSS][0]).toBe('Extra');
    expect(afterLinks[CSS]).toEqual([...sourceListed[CSS], 'Extra']);
  });

  it('(3) run again, it writes nothing', async () => {
    const before = await snapshot(X);
    // The links phase ordered once: its retry skips the order step.
    expect((await jobOf(X)).progress.modules_ordered).toBe(true);
    expect(await runLinksPhase(X)).toBeNull();
    expect(await snapshot(X)).toEqual(before);
    // And the step itself, with nothing recorded, writes nothing to a module
    // already in order.
    expect(
      await importLinks.orderImportedModuleAssignments({
        sourceClassroomId: S,
        targetClassroomId: X,
        idMaps: await orderMapsOf(X),
      })
    ).toEqual({ modules: 0, assignments: 0 });
    expect(await snapshot(X)).toEqual(before);
    expect(await listed(X)).toEqual(afterLinks);
    // Positions are 0..n-1 in display order.
    for (const m of await moduleService.listForClassroom(slugOf[X], {
      includeUnpublished: true,
      quizzesVisible: true,
    })) {
      expect(m.assignments.map(a => a.position)).toEqual(m.assignments.map((_, i) => i));
    }
  });

  it("(4) maps that name another classroom's rows move nothing, there or here", async () => {
    // Scramble X's HTML copy so a step that trusted the maps would have
    // something to do in X too.
    const htmlCopy = (await orderMapsOf(X)).modules[src.M1];
    const rows = await prisma.assignment.findMany({
      where: { module_id: htmlCopy },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    for (const [index, row] of [...rows].reverse().entries()) {
      await prisma.assignment.update({ where: { id: row.id }, data: { position: index } });
    }
    const beforeX = await snapshot(X);
    const beforeY = await snapshot(Y);
    const genuine = await orderMapsOf(X);

    // a) The source module's "copy" is Y's module; the other maps are
    // genuine, so the source's assignments do have counterparts (in X).
    const movedA = await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: X,
      idMaps: { ...genuine, modules: { [src.M1]: other.M } },
    });
    // a') Every map names Y's rows.
    const movedA2 = await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: X,
      idMaps: {
        modules: { [src.M1]: other.M },
        repositories: { [src.R1]: other.R },
        quizzes: { [src.Q1]: other.Q },
        forms: { [src.F1]: other.F },
      },
    });
    // b) The module map is genuine; the repository, quiz and form "copies"
    // are Y's rows.
    const movedB = await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: X,
      idMaps: {
        modules: genuine.modules,
        repositories: { [src.R1]: other.R, [src.R2]: other.R },
        quizzes: { [src.Q1]: other.Q, [src.Q2]: other.Q, [src.Q3]: other.Q, [src.Q4]: other.Q },
        forms: { [src.F1]: other.F },
      },
    });
    // c) Y named as the target: S's modules are not Y's to order.
    const movedC = await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: Y,
      idMaps: {
        modules: { [src.M1]: other.M },
        repositories: { [src.R1]: genuine.repositories[src.R1] },
        quizzes: { [src.Q1]: genuine.quizzes[src.Q1] },
        forms: { [src.F1]: genuine.forms[src.F1] },
      },
    });

    for (const moved of [movedA, movedA2, movedB, movedC]) {
      expect(moved).toEqual({ modules: 0, assignments: 0 });
    }
    expect(await snapshot(Y)).toEqual(beforeY);
    expect(await snapshot(X)).toEqual(beforeX);

    // And the genuine maps put X back.
    await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: X,
      idMaps: genuine,
    });
    expect((await listed(X))[HTML]).toEqual(sourceListed[HTML]);
  });

  it("(6) a module never rearranged by hand reads in the source's deadline order", () => {
    expect(sourceListed[JS]).toEqual(['Middle lab', `Beta quiz ${suite}`, `Alpha quiz ${suite}`]);
    // The copy's deadlines are stripped: before the step it listed the quizzes
    // in the order the modules phase appended them.
    expect(beforeOrder[JS]).toEqual(['Middle lab', `Alpha quiz ${suite}`, `Beta quiz ${suite}`]);
    expect(afterLinks[JS]).toEqual(sourceListed[JS]);
  });

  it('(5) two source modules are each ordered from their own source module', async () => {
    expect(afterLinks[HTML]).toEqual(sourceListed[HTML]);
    expect(afterLinks[CSS]).toEqual([...sourceListed[CSS], 'Extra']);
    // A module the source's other module maps onto is not this one's: an
    // assignment moved into the CSS copy from the HTML copy has its source in
    // HTML, so in CSS it counts as unmatched and goes last.
    const maps = await orderMapsOf(X);
    const lab = await prisma.assignment.findFirstOrThrow({
      where: { module_id: maps.modules[src.M1], title: 'Lab' },
      select: { id: true },
    });
    await prisma.assignment.update({
      where: { id: lab.id },
      data: { module_id: maps.modules[src.M2], position: -5 },
    });
    await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: S,
      targetClassroomId: X,
      idMaps: maps,
    });
    const now = await listed(X);
    expect(now[HTML]).toEqual(sourceListed[HTML].filter(title => title !== 'Lab'));
    expect(now[CSS]).toEqual([...sourceListed[CSS], 'Lab', 'Extra']);
  });
  describe('(7) "Week 1": the shape the creation-order rule got wrong', () => {
    const WEEK1 = `Week 1 ${suite}`;
    const WEEK2 = `Week 2 ${suite}`;
    const w: Record<string, string> = {};
    let W: string;
    let sourceWeek: Record<string, string[]>;
    const day = (d: number) => new Date(Date.UTC(2026, 8, d));
    const repoQuiz = async (classroomId: string, name: string, repositoryId: string) =>
      (
        await prisma.quiz.create({
          data: {
            classroom_id: classroomId,
            repository_id: repositoryId,
            name,
            rubric_prompt: 'Grade it.',
            status: 'PUBLISHED',
          },
          select: { id: true },
        })
      ).id;
    const PICKS = () => [
      { id: w.labA, includeQuizzes: true },
      { id: w.projectB, includeQuizzes: false },
    ];
    /** Import W into class T with `content`: the request only. */
    const importW = async (T: string, content: Record<string, boolean>) => {
      const prepared = await classroomImport.prepare(ownerA, {
        sourceClassroomId: W,
        repositories: PICKS(),
        config: {},
        content,
      });
      if ('error' in prepared) throw new Error(prepared.error);
      return classroomImport.run({
        state: prepared.state,
        classroom: { id: T, slug: slugOf[T] },
        gitOrgLogin: `mo-${suite}`,
        target: { provider: 'GITHUB', organizationId: null },
        actor: { userId: ownerA, role: 'OWNER', tool: 'web:classroom.import' },
      });
    };

    beforeAll(async () => {
      W = await makeClassroom('week-source', ownerA);
      w.labA = await repository(W, `lab-a-${suite}`);
      w.projectB = await repository(W, `project-b-${suite}`);
      w.week1 = await module(W, WEEK1, 0);
      w.week2 = await module(W, WEEK2, 1);
      // Every row at position 0, never dragged: listed by deadline. Made in
      // another order than they list.
      w.qa = await quiz(W, `QA ${suite}`);
      w.qb = await repoQuiz(W, `QB ${suite}`, w.labA);
      w.form = await form(W, `Week survey ${suite}`);
      const row = (data: Parameters<typeof assignment>[0]) => assignment(data);
      await row({
        module_id: w.week1,
        type: 'REPO',
        repository_id: w.labA,
        title: 'Lab 2',
        position: 0,
        student_deadline: day(2),
      });
      await row({
        module_id: w.week1,
        type: 'REPO',
        repository_id: w.projectB,
        title: 'Project',
        position: 0,
        student_deadline: day(6),
      });
      await row({
        module_id: w.week1,
        type: 'FORM',
        form_id: w.form,
        title: `Week survey ${suite}`,
        position: 0,
        student_deadline: day(4),
      });
      await row({
        module_id: w.week1,
        type: 'QUIZ',
        quiz_id: w.qb,
        title: `QB ${suite}`,
        position: 0,
        student_deadline: day(3),
      });
      await row({
        module_id: w.week1,
        type: 'QUIZ',
        quiz_id: w.qa,
        title: `QA ${suite}`,
        position: 0,
        student_deadline: day(1),
      });
      // Made after "Lab 2", and sorts before it by title.
      await row({
        module_id: w.week1,
        type: 'REPO',
        repository_id: w.labA,
        title: 'Lab 10',
        position: 0,
        student_deadline: day(5),
      });
      // The control: one REPO assignment and one quiz.
      w.qc = await quiz(W, `QC ${suite}`);
      await row({
        module_id: w.week2,
        type: 'REPO',
        repository_id: w.labA,
        title: 'Lab 3',
        position: 0,
        student_deadline: day(8),
      });
      await row({
        module_id: w.week2,
        type: 'QUIZ',
        quiz_id: w.qc,
        title: `QC ${suite}`,
        position: 0,
        student_deadline: day(7),
      });
      sourceWeek = await listed(W);
    });

    it('lists the six in source order after the request and the background phases', async () => {
      expect(sourceWeek[WEEK1]).toEqual([
        `QA ${suite}`,
        'Lab 2',
        `QB ${suite}`,
        `Week survey ${suite}`,
        'Lab 10',
        'Project',
      ]);
      expect(sourceWeek[WEEK2]).toEqual([`QC ${suite}`, 'Lab 3']);

      const T = await makeClassroom('week-t', ownerA);
      await importW(T, { modules: true, forms: true });
      await runModulesPhase(T);
      await runLinksPhase(T);

      const now = await listed(T);
      expect(now[WEEK1]).toEqual(sourceWeek[WEEK1]);
      expect(now[WEEK2]).toEqual(sourceWeek[WEEK2]);
    });

    it('(8) an import with no job is ordered by the create request', async () => {
      // Repositories and forms only: nothing for the background.
      const T = await makeClassroom('week-nojob', ownerA);
      await importW(T, { forms: true });
      expect(await prisma.importJob.count({ where: { classroom_id: T } })).toBe(0);
      const now = await listed(T);
      // QA has no repository and is placed: only the modules phase brings it,
      // and QC with it.
      expect(now[WEEK1]).toEqual(sourceWeek[WEEK1].filter(t => t !== `QA ${suite}`));
      expect(now[WEEK2]).toEqual(['Lab 3']);
    });

    it('(8) an import whose job could not be made is ordered by the create request', async () => {
      const T = await makeClassroom('week-nojobrow', ownerA);
      // A job row already there for this class: the request's own create fails.
      await prisma.importJob.create({
        data: {
          classroom_id: T,
          source_classroom_id: W,
          requested_by: ownerA,
          status: 'COMPLETED',
        },
      });
      const result = await importW(T, { modules: true, forms: true });
      expect(result.importWarnings).toContain('could not start the background import');
      const now = await listed(T);
      expect(now[WEEK1]).toEqual(sourceWeek[WEEK1].filter(t => t !== `QA ${suite}`));
    });
  });

  it("(9) holds the order step's statements to its transaction's limit, in Postgres", async () => {
    // Another transaction holds X's HTML copy's module row lock longer than
    // the limit; the order step's locked SELECT is cancelled at the limit.
    const maps = await orderMapsOf(X);
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>(resolve => (locked = resolve));
    const holder = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM modules WHERE id = ${maps.modules[src.M1]} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 }
    );
    await lockTaken;
    const safety = setTimeout(release, 4_000);
    const started = Date.now();
    try {
      const outcome = await importLinks
        .orderImportedModuleAssignments({
          sourceClassroomId: S,
          targetClassroomId: X,
          idMaps: maps,
          timeoutMs: 400,
        })
        .then(
          () => 'done',
          (error: unknown) => String((error as Error).message ?? error)
        );
      expect(outcome).toMatch(/statement timeout/i);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      clearTimeout(safety);
      release();
      await holder;
    }
  });
});
