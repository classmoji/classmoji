/**
 * The class-to-class import copies the links between coursework and content,
 * the calendar events' links, and the quizzes in no module (#1127), against a
 * REAL Postgres:
 *
 *   - a page's or deck's link to a repository, an assignment (REPO, QUIZ and
 *     FORM: each found from its repository and title, its quiz, its form) or a
 *     quiz (its source material, in order; decks only) is copied once both of
 *     its ends are in the target, and left out otherwise;
 *   - a calendar event's links to pages, decks and assignments come across
 *     with their occurrence date, order and the month view's star; a date that
 *     already has a star in the target keeps it;
 *   - nothing in the target names a source id or another classroom's id: a
 *     source link whose other end is in a third classroom is never read, and a
 *     poisoned id map entry (a "copy" in another classroom) is dropped;
 *   - the links phase run again writes nothing twice, and restores what a
 *     failed first run missed;
 *   - with no background run (calendar and repositories only) the create
 *     request copies the links whose ends it made, and makes no job;
 *   - the quizzes in no module are copied wherever quizzes are, by the
 *     modules phase's rule: all but those of a repository picked without its
 *     quizzes (once only for those the repository copy brought), as drafts,
 *     with no assignment, on their repository's copy or on none, never on a
 *     repository outside the target;
 *   - someone who neither owns nor teaches the source (B) is refused before
 *     anything is copied; B's own import into Y gets only Y's links.
 *
 * The background phases are stood in for here as the task runs them, from the
 * job row: the content phase by writing the target's page and deck rows and
 * their id maps (the git push is not what this tests), then the modules phase
 * and the links phase through their services.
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
  withCounts,
  withIdMaps,
  type ImportProgress,
  type ImportIdMaps,
} from '../importProgress.ts';

// The background hand-off: accepted, never run (the test runs the phases
// itself, as the task does).
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));
// The create request's Github pre-flight: the fixture org's token mints, so
// pages and decks stay selected (the copy itself is stood in for below).
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('an import copies the links between coursework and content', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let serial = 0;

  let classroomImport: typeof import('../classroomImport.service.ts');
  let configImport: typeof import('../classroomConfigImport.service.ts');
  let importLinks: typeof import('../importLinks.service.ts');

  let ownerA: string;
  let ownerB: string;
  /** The source (A's), another classroom of A's, and B's own classroom. */
  let S: string;
  let O: string;
  let W: string;
  /** Targets: X (A, from S), Y (B, from W), Z (A, from S, no background run). */
  let X: string;
  let Y: string;
  let Z: string;

  /** Source rows, by name. */
  const src: Record<string, string> = {};
  /** Every id of S, O and W: none may appear on a link of X, Y or Z. */
  const foreignIds = new Set<string>();

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `linkimport-${label}-${++serial}-${suite}@example.test`,
        name: `Person ${label} ${suite}`,
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owner: string) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `linkimport-${label}-${suite}`,
        git_org_id: orgId,
        name: `Link import ${label} ${suite}`,
        content_namespace: `linkimport-${label}-${suite}`,
        content_repo: `content-linkimport-${label}-${suite}`,
      },
      select: { id: true },
    });
    await prisma.classroomMembership.create({
      data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  const page = async (classroomId: string, title: string) => {
    const { id } = await prisma.page.create({
      data: {
        classroom_id: classroomId,
        title: `${title} ${suite}`,
        slug: `${title.toLowerCase().replace(/\W+/g, '-')}-${suite}`,
        content_path: `pages/${title}-${suite}`,
        created_by: ownerA,
      },
      select: { id: true },
    });
    return id;
  };
  const slide = async (classroomId: string, title: string, kind: 'DECK' | 'FILE' = 'DECK') => {
    const { id } = await prisma.slide.create({
      data: {
        classroom_id: classroomId,
        title: `${title} ${suite}`,
        slug: `${title.toLowerCase().replace(/\W+/g, '-')}-${suite}`,
        content_path: `slides/${title}-${suite}`,
        created_by: ownerA,
        kind,
      },
      select: { id: true },
    });
    return id;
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
  const quiz = async (classroomId: string, name: string, repositoryId: string | null = null) =>
    (
      await prisma.quiz.create({
        data: {
          classroom_id: classroomId,
          repository_id: repositoryId,
          name: `${name} ${suite}`,
          rubric_prompt: 'Grade it.',
          status: 'PUBLISHED',
          due_date: new Date('2026-12-01T00:00:00Z'),
        },
        select: { id: true },
      })
    ).id;

  const importInto = async (
    classroomId: string,
    owner: string,
    sourceClassroomId: string,
    {
      repositories = [] as Array<{ id: string; includeQuizzes?: boolean }>,
      config = { calendar: true } as Record<string, boolean>,
      content = { pages: true, slides: true, modules: true, forms: true } as Record<
        string,
        boolean
      >,
    } = {}
  ): Promise<{ error: string } | Awaited<ReturnType<typeof classroomImport.run>>> => {
    const prepared = await classroomImport.prepare(owner, {
      sourceClassroomId,
      repositories,
      config,
      content,
    });
    if ('error' in prepared) return prepared;
    return classroomImport.run({
      state: prepared.state,
      classroom: { id: classroomId, slug: `c-${classroomId.slice(0, 6)}` },
      gitOrgLogin: `li-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
    });
  };

  /** The job the create request left, with its progress typed. */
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

  /**
   * The content phase, as far as links care: a copy of each named source page
   * and deck in the target, recorded in the job's id maps.
   */
  const runContentPhase = async (
    classroomId: string,
    pageIds: string[],
    slideIds: string[]
  ): Promise<{ pages: Record<string, string>; slides: Record<string, string> }> => {
    const pages: Record<string, string> = {};
    const slides: Record<string, string> = {};
    for (const id of pageIds) {
      const row = await prisma.page.findUniqueOrThrow({ where: { id } });
      pages[id] = (
        await prisma.page.create({
          data: {
            classroom_id: classroomId,
            title: row.title,
            slug: row.slug,
            content_path: row.content_path,
            created_by: ownerA,
          },
          select: { id: true },
        })
      ).id;
    }
    for (const id of slideIds) {
      const row = await prisma.slide.findUniqueOrThrow({ where: { id } });
      slides[id] = (
        await prisma.slide.create({
          data: {
            classroom_id: classroomId,
            title: row.title,
            slug: row.slug,
            content_path: row.content_path,
            created_by: ownerA,
            kind: row.kind,
          },
          select: { id: true },
        })
      ).id;
    }
    await mergeMaps(classroomId, { pages, slides });
    return { pages, slides };
  };

  /** What the `import-modules` child does, from the job row. */
  const runModulesPhase = async (classroomId: string) => {
    const job = await jobOf(classroomId);
    const maps = job.progress.id_maps ?? {};
    const repositories =
      (job.selections as { repositories?: Array<{ id: string; includeQuizzes?: boolean }> })
        .repositories ?? [];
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
      {
        quizzesImported: (job.selections as { quizzes?: boolean }).quizzes === true,
        declinedQuizRepositoryIds: repositories.filter(r => !r.includeQuizzes).map(r => r.id),
      }
    );
    await mergeMaps(classroomId, summary.id_maps);
  };

  /** What the `import-links` child does, from the job row, its counts included. */
  const runLinksPhase = async (classroomId: string) => {
    const job = await jobOf(classroomId);
    const maps = job.progress.id_maps ?? {};
    const summary = await importLinks.copyImportLinks({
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
    await importLinks.orderImportedModuleAssignments({
      sourceClassroomId: job.source_classroom_id,
      targetClassroomId: classroomId,
      idMaps: {
        modules: maps.modules ?? {},
        repositories: maps.repositories ?? {},
        quizzes: maps.quizzes ?? {},
        forms: maps.forms ?? {},
      },
    });
    if (job.progress.start_page_source_id) {
      await importLinks.placeStartPage({
        targetClassroomId: classroomId,
        sourcePageId: job.progress.start_page_source_id,
        pages: maps.pages,
      });
    }
    // The task's `writer.mergeCounts`: `withCounts`, which replaces a key.
    const after = withCounts((await jobOf(classroomId)).progress, {
      content_links: summary.content_links,
      calendar_links: summary.calendar_links,
    });
    await prisma.importJob.update({
      where: { id: job.id },
      data: { progress: after as unknown as object },
    });
    return summary;
  };

  /** Every link row whose page, deck or event is in `classroomId`, both ends read. */
  const linksOf = async (classroomId: string) => {
    const inClass = { classroom_id: classroomId };
    const ends = {
      repository: { select: { classroom_id: true } },
      assignment: { select: { module: { select: { classroom_id: true } } } },
      quiz: { select: { classroom_id: true } },
    };
    return {
      pageLinks: await prisma.pageLink.findMany({
        where: { page: inClass },
        include: { ...ends, page: { select: { classroom_id: true } } },
      }),
      slideLinks: await prisma.slideLink.findMany({
        where: { slide: inClass },
        include: { ...ends, slide: { select: { classroom_id: true } } },
      }),
      eventPageLinks: await prisma.calendarEventPageLink.findMany({
        where: { event: inClass },
        include: { page: { select: { classroom_id: true } } },
      }),
      eventSlideLinks: await prisma.calendarEventSlideLink.findMany({
        where: { event: inClass },
        include: { slide: { select: { classroom_id: true } } },
      }),
      eventAssignmentLinks: await prisma.calendarEventAssignmentLink.findMany({
        where: { event: inClass },
        include: { assignment: { select: { module: { select: { classroom_id: true } } } } },
      }),
    };
  };

  /**
   * The sweep: every link of `classroomId` has BOTH ends in it, and none names
   * an id of another classroom. Returns the links for further checks.
   */
  const assertContained = async (classroomId: string) => {
    const links = await linksOf(classroomId);
    for (const link of [...links.pageLinks, ...links.slideLinks]) {
      const ends = [
        link.repository?.classroom_id,
        link.assignment?.module.classroom_id,
        link.quiz?.classroom_id,
      ].filter(Boolean);
      expect(ends).toEqual([classroomId]);
      for (const id of [link.repository_id, link.assignment_id, link.quiz_id]) {
        if (id) expect(foreignIds.has(id)).toBe(false);
      }
    }
    for (const link of links.eventPageLinks) {
      expect(link.page.classroom_id).toBe(classroomId);
      expect(foreignIds.has(link.page_id)).toBe(false);
    }
    for (const link of links.eventSlideLinks) {
      expect(link.slide.classroom_id).toBe(classroomId);
      expect(foreignIds.has(link.slide_id)).toBe(false);
    }
    for (const link of links.eventAssignmentLinks) {
      expect(link.assignment.module.classroom_id).toBe(classroomId);
      expect(foreignIds.has(link.assignment_id)).toBe(false);
    }

    // And from the other end: every link whose coursework end, page, deck or
    // assignment is in the classroom has its document or event in it too.
    const inClass = { classroom_id: classroomId };
    const courseworkInClass = [
      { repository: inClass },
      { assignment: { module: inClass } },
      { quiz: inClass },
    ];
    for (const link of await prisma.pageLink.findMany({
      where: { OR: courseworkInClass },
      include: { page: { select: { classroom_id: true } } },
    })) {
      expect(link.page.classroom_id).toBe(classroomId);
    }
    for (const link of await prisma.slideLink.findMany({
      where: { OR: courseworkInClass },
      include: { slide: { select: { classroom_id: true } } },
    })) {
      expect(link.slide.classroom_id).toBe(classroomId);
    }
    const eventOf = { event: { select: { classroom_id: true } } };
    for (const link of [
      ...(await prisma.calendarEventPageLink.findMany({
        where: { page: inClass },
        include: eventOf,
      })),
      ...(await prisma.calendarEventSlideLink.findMany({
        where: { slide: inClass },
        include: eventOf,
      })),
      ...(await prisma.calendarEventAssignmentLink.findMany({
        where: { assignment: { module: inClass } },
        include: eventOf,
      })),
    ]) {
      expect(link.event.classroom_id).toBe(classroomId);
    }
    return links;
  };

  /** Target counterparts, by the source row's name. */
  const inTarget: Record<string, Record<string, string>> = {};
  let firstRun: Awaited<ReturnType<typeof runLinksPhase>>;
  /** X right after its create request, before any background phase. */
  let afterRequest: {
    counts: ImportProgress['counts'];
    eventAssignmentLinkIds: string[];
    contentLinks: number;
  };
  let refused: Awaited<ReturnType<typeof importInto>>;

  const D1 = new Date('2026-09-08T00:00:00Z');
  const D2 = new Date('2026-09-15T00:00:00Z');

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    classroomImport = await import('../classroomImport.service.ts');
    configImport = await import('../classroomConfigImport.service.ts');
    importLinks = await import('../importLinks.service.ts');

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `linkimport-${suite}`,
        login: `li-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    S = await makeClassroom('source', ownerA);
    O = await makeClassroom('other', ownerA);
    W = await makeClassroom('bs-own', ownerB);

    // ── The source ─────────────────────────────────────────────────────────
    src.P1 = await page(S, 'Syllabus');
    src.P2 = await page(S, 'Lab guide');
    src.P3 = await page(S, 'Not copied');
    src.D1 = await slide(S, 'Lecture one');
    src.F1 = await slide(S, 'Handout', 'FILE');
    src.R1 = await repository(S, `lab-${suite}`);
    src.R2 = await repository(S, `declined-${suite}`);
    src.R3 = await repository(S, `unpicked-${suite}`);
    const M1 = await prisma.module.create({
      data: { classroom_id: S, title: `Week 1 ${suite}`, slug: `week-1-${suite}` },
      select: { id: true },
    });
    src.M1 = M1.id;
    src.A1 = (
      await prisma.assignment.create({
        data: {
          module_id: M1.id,
          type: 'REPO',
          repository_id: src.R1,
          title: 'Lab 1',
          weight: 10,
        },
        select: { id: true },
      })
    ).id;
    // Q1: repo-less, placed (the modules phase brings it). Q2: on R1, placed
    // (the repository copy brings it).
    src.Q1 = await quiz(S, 'Quiz one');
    src.Q1A = (
      await prisma.assignment.create({
        data: { module_id: M1.id, type: 'QUIZ', quiz_id: src.Q1, title: `Quiz one ${suite}` },
        select: { id: true },
      })
    ).id;
    src.Q2 = await quiz(S, 'Quiz two', src.R1);
    src.Q2A = (
      await prisma.assignment.create({
        data: { module_id: M1.id, type: 'QUIZ', quiz_id: src.Q2, title: `Quiz two ${suite}` },
        select: { id: true },
      })
    ).id;
    // In no module: repo-less, on a repository picked without its quizzes,
    // on one not picked, on one picked with them.
    src.QL1 = await quiz(S, 'Loose');
    src.QL2 = await quiz(S, 'Loose declined', src.R2);
    src.QL3 = await quiz(S, 'Loose unpicked', src.R3);
    src.QL4 = await quiz(S, 'Loose picked', src.R1);
    src.FORM = (
      await prisma.form.create({
        data: {
          classroom_id: S,
          title: `Survey ${suite}`,
          slug: `survey-${suite}`,
          created_by: ownerA,
          draft_fields: { definition_version: 1, fields: [] },
        },
        select: { id: true },
      })
    ).id;
    src.FA = (
      await prisma.assignment.create({
        data: { module_id: M1.id, type: 'FORM', form_id: src.FORM, title: `Survey ${suite}` },
        select: { id: true },
      })
    ).id;

    // Content links: repository, assignment (REPO, QUIZ, FORM), quiz material.
    const pl = (data: Record<string, unknown>) =>
      prisma.pageLink.create({ data: data as never, select: { id: true } });
    const sl = (data: Record<string, unknown>) =>
      prisma.slideLink.create({ data: data as never, select: { id: true } });
    await pl({ page_id: src.P1, repository_id: src.R1 });
    await pl({ page_id: src.P2, assignment_id: src.A1 });
    await pl({ page_id: src.P1, assignment_id: src.Q1A });
    await pl({ page_id: src.P2, assignment_id: src.FA });
    await pl({ page_id: src.P1, quiz_id: src.Q1, order: 0 });
    await sl({ slide_id: src.D1, quiz_id: src.Q1, order: 1 });
    await pl({ page_id: src.P2, quiz_id: src.QL1, order: 0 });
    await sl({ slide_id: src.D1, assignment_id: src.A1 });
    // Left out: a page not copied, a repository not picked, a quiz not
    // copied, a FILE deck as quiz material.
    await pl({ page_id: src.P3, repository_id: src.R1 });
    await pl({ page_id: src.P1, repository_id: src.R3 });
    await pl({ page_id: src.P1, quiz_id: src.QL2, order: 0 });
    await sl({ slide_id: src.F1, quiz_id: src.Q1, order: 2 });

    // Poison: a page of ANOTHER classroom linked to the source's repository,
    // and a source page linked to another classroom's repository. Neither is
    // the source's link; neither may be read.
    src.OP = await page(O, 'Other page');
    src.OR = await repository(O, `other-${suite}`);
    // The rest of O's rows, for the poisoned maps below.
    src.OD = await slide(O, 'Other deck');
    src.OQ = await quiz(O, 'Other quiz');
    src.OF = (
      await prisma.form.create({
        data: {
          classroom_id: O,
          title: `Other form ${suite}`,
          slug: `other-form-${suite}`,
          created_by: ownerA,
          draft_fields: { definition_version: 1, fields: [] },
        },
        select: { id: true },
      })
    ).id;
    src.OE = (
      await prisma.calendarEvent.create({
        data: {
          classroom_id: O,
          title: `Other event ${suite}`,
          start_time: new Date('2026-09-08T14:00:00Z'),
          end_time: new Date('2026-09-08T15:00:00Z'),
          created_by: ownerA,
        },
        select: { id: true },
      })
    ).id;
    await pl({ page_id: src.OP, repository_id: src.R1 });
    await pl({ page_id: src.P1, repository_id: src.OR });

    // Calendar: a one-off event and a weekly one, starred per date.
    const event = (title: string, recurring = false) =>
      prisma.calendarEvent.create({
        data: {
          classroom_id: S,
          title: `${title} ${suite}`,
          start_time: new Date('2026-09-08T14:00:00Z'),
          end_time: new Date('2026-09-08T15:00:00Z'),
          is_recurring: recurring,
          ...(recurring ? { recurrence_rule: { freq: 'WEEKLY', count: 10 } } : {}),
          created_by: ownerA,
        },
        select: { id: true },
      });
    src.E1 = (await event('Kickoff')).id;
    src.E2 = (await event('Lecture', true)).id;
    await prisma.calendarEventPageLink.create({
      data: { event_id: src.E1, page_id: src.P1, order: 0, featured: true },
    });
    await prisma.calendarEventSlideLink.create({
      data: { event_id: src.E1, slide_id: src.D1, order: 0 },
    });
    await prisma.calendarEventAssignmentLink.create({
      data: { event_id: src.E1, assignment_id: src.A1, order: 0 },
    });
    await prisma.calendarEventAssignmentLink.create({
      data: { event_id: src.E1, assignment_id: src.Q1A, order: 1 },
    });
    await prisma.calendarEventPageLink.create({
      data: { event_id: src.E2, page_id: src.P2, occurrence_date: D1, order: 0, featured: true },
    });
    await prisma.calendarEventAssignmentLink.create({
      data: { event_id: src.E2, assignment_id: src.A1, occurrence_date: D2, featured: true },
    });
    // Left out: a page not copied.
    await prisma.calendarEventPageLink.create({
      data: { event_id: src.E2, page_id: src.P3, occurrence_date: D2, order: 1 },
    });

    // B's own classroom W, with a link of its own.
    src.WP = await page(W, 'B page');
    src.WR = await repository(W, `b-lab-${suite}`);
    await pl({ page_id: src.WP, repository_id: src.WR });

    for (const id of Object.values(src)) foreignIds.add(id);
    for (const cls of [S, O, W]) foreignIds.add(cls);
    const sourceEvents = await prisma.calendarEvent.findMany({
      where: { classroom_id: { in: [S, O, W] } },
      select: { id: true },
    });
    for (const { id } of sourceEvents) foreignIds.add(id);

    // ── X: A imports S, everything, with R1 with its quizzes, R2 without ──
    X = await makeClassroom('x', ownerA);
    const result = await importInto(X, ownerA, S, {
      repositories: [
        { id: src.R1, includeQuizzes: true },
        { id: src.R2, includeQuizzes: false },
      ],
    });
    if ('error' in result) throw new Error(result.error);
    const requested = await linksOf(X);
    afterRequest = {
      counts: (await jobOf(X)).progress.counts,
      eventAssignmentLinkIds: requested.eventAssignmentLinks.map(l => l.id).sort(),
      contentLinks: requested.pageLinks.length + requested.slideLinks.length,
    };
    const content = await runContentPhase(X, [src.P1, src.P2], [src.D1, src.F1]);
    // A poisoned entry: P3's "copy" is a page of another classroom.
    await mergeMaps(X, { pages: { [src.P3]: src.OP } });
    await runModulesPhase(X);
    firstRun = await runLinksPhase(X);

    const job = await jobOf(X);
    const maps = job.progress.id_maps ?? {};
    inTarget.X = {
      ...Object.fromEntries(Object.entries(content.pages).map(([s, t]) => [s, t])),
      ...content.slides,
      ...(maps.repositories ?? {}),
      ...(maps.quizzes ?? {}),
      ...(maps.forms ?? {}),
      ...(maps.calendar_events ?? {}),
    };
    const targetAssignment = async (where: Record<string, unknown>) =>
      (
        await prisma.assignment.findFirstOrThrow({
          where: { ...where, module: { classroom_id: X } },
          select: { id: true },
        })
      ).id;
    inTarget.X[src.A1] = await targetAssignment({
      repository_id: inTarget.X[src.R1],
      title: 'Lab 1',
    });
    inTarget.X[src.Q1A] = await targetAssignment({ quiz_id: inTarget.X[src.Q1] });
    inTarget.X[src.FA] = await targetAssignment({ form_id: inTarget.X[src.FORM] });

    // ── B may not import from S; B imports W into Y ────────────────────────
    refused = await importInto(randomUUID(), ownerB, S);
    Y = await makeClassroom('y', ownerB);
    const resultY = await importInto(Y, ownerB, W, {
      repositories: [{ id: src.WR }],
      config: {},
      content: { pages: true },
    });
    if ('error' in resultY) throw new Error(resultY.error);
    await runContentPhase(Y, [src.WP], []);
    await runLinksPhase(Y);

    // ── Z: A imports S's calendar and repositories only: no background run ─
    Z = await makeClassroom('z', ownerA);
    const resultZ = await importInto(Z, ownerA, S, {
      repositories: [{ id: src.R1, includeQuizzes: true }],
      content: {},
    });
    if ('error' in resultZ) throw new Error(resultZ.error);
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('copies each content link whose two ends were copied, onto the copies', async () => {
    const { pageLinks, slideLinks } = await assertContained(X);
    const t = inTarget.X;
    const shape = (link: {
      page_id?: string;
      slide_id?: string;
      repository_id: string | null;
      assignment_id: string | null;
      quiz_id: string | null;
      order: number;
    }) => ({
      doc: link.page_id ?? link.slide_id,
      to: link.repository_id ?? link.assignment_id ?? link.quiz_id,
      order: link.order,
    });
    expect(pageLinks.map(shape)).toEqual(
      expect.arrayContaining([
        { doc: t[src.P1], to: t[src.R1], order: 0 },
        { doc: t[src.P2], to: t[src.A1], order: 0 },
        { doc: t[src.P1], to: t[src.Q1A], order: 0 },
        { doc: t[src.P2], to: t[src.FA], order: 0 },
        { doc: t[src.P1], to: t[src.Q1], order: 0 },
        { doc: t[src.P2], to: t[src.QL1], order: 0 },
      ])
    );
    expect(pageLinks).toHaveLength(6);
    expect(slideLinks.map(shape)).toEqual(
      expect.arrayContaining([
        { doc: t[src.D1], to: t[src.Q1], order: 1 },
        { doc: t[src.D1], to: t[src.A1], order: 0 },
      ])
    );
    // The FILE deck is never quiz material.
    expect(slideLinks).toHaveLength(2);
    expect(firstRun.content_links).toBe(8);
  });

  it('copies the calendar links with their dates, order and stars', async () => {
    const links = await assertContained(X);
    const t = inTarget.X;
    const dated = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    expect(
      links.eventPageLinks.map(l => [l.event_id, l.page_id, dated(l.occurrence_date), l.featured])
    ).toEqual(
      expect.arrayContaining([
        [t[src.E1], t[src.P1], null, true],
        [t[src.E2], t[src.P2], '2026-09-08', true],
      ])
    );
    expect(links.eventPageLinks).toHaveLength(2);
    expect(links.eventSlideLinks.map(l => [l.event_id, l.slide_id, l.featured])).toEqual([
      [t[src.E1], t[src.D1], false],
    ]);
    expect(
      links.eventAssignmentLinks.map(l => [
        l.event_id,
        l.assignment_id,
        dated(l.occurrence_date),
        l.order,
        l.featured,
      ])
    ).toEqual(
      expect.arrayContaining([
        [t[src.E1], t[src.A1], null, 0, false],
        [t[src.E1], t[src.Q1A], null, 1, false],
        [t[src.E2], t[src.A1], '2026-09-15', 0, true],
      ])
    );
    expect(links.eventAssignmentLinks).toHaveLength(3);
    expect(firstRun.calendar_links).toBe(6);
    // Left out, never warned: the three links to what was not copied.
    expect(firstRun.left_out).toBeGreaterThanOrEqual(3);
  });

  it('never reads a link of another classroom, nor writes through a poisoned map entry', async () => {
    const all = await linksOf(X);
    expect(all.pageLinks.some(l => l.page_id === src.OP)).toBe(false);
    // The poisoned "copy" of P3 got nothing.
    expect(await prisma.pageLink.count({ where: { page_id: src.OP } })).toBe(1);
    // The source and the other classroom are untouched.
    expect(await prisma.pageLink.count({ where: { page: { classroom_id: S } } })).toBe(10);
    expect(await prisma.pageLink.count({ where: { page: { classroom_id: O } } })).toBe(1);
  });

  it('writes nothing through a map whose every "copy" is in another classroom, of any kind', async () => {
    const V = await makeClassroom('v', ownerA);
    const countOn = async () =>
      (await prisma.pageLink.count({ where: { page_id: src.OP } })) +
      (await prisma.pageLink.count({ where: { repository_id: src.OR } })) +
      (await prisma.pageLink.count({ where: { quiz_id: src.OQ } })) +
      (await prisma.slideLink.count({ where: { slide_id: src.OD } })) +
      (await prisma.calendarEventPageLink.count({ where: { event_id: src.OE } })) +
      (await prisma.calendarEventAssignmentLink.count({ where: { event_id: src.OE } })) +
      (await prisma.assignment.count({ where: { form_id: src.OF } }));
    const before = await countOn();

    const summary = await importLinks.copyImportLinks({
      sourceClassroomId: S,
      targetClassroomId: V,
      idMaps: {
        pages: { [src.P1]: src.OP, [src.P2]: src.OP },
        slides: { [src.D1]: src.OD },
        repositories: { [src.R1]: src.OR },
        quizzes: { [src.Q1]: src.OQ, [src.QL1]: src.OQ },
        forms: { [src.FORM]: src.OF },
        calendar_events: { [src.E1]: src.OE, [src.E2]: src.OE },
      },
    });

    expect(summary).toMatchObject({ content_links: 0, placed_links: 0, calendar_links: 0 });
    expect(await countOn()).toBe(before);
    const links = await assertContained(V);
    for (const rows of Object.values(links)) expect(rows).toHaveLength(0);
  });

  it('the links phase run again writes nothing twice', async () => {
    const before = await linksOf(X);
    const again = await runLinksPhase(X);
    const after = await linksOf(X);
    expect(again).toEqual(firstRun);
    for (const key of Object.keys(before) as Array<keyof typeof before>) {
      expect(after[key].map(l => l.id).sort()).toEqual(before[key].map(l => l.id).sort());
    }
  });

  it('a retry restores what a failed first run missed, under the same ids, keeping a star set since', async () => {
    const before = await linksOf(X);
    const t = inTarget.X;
    const lost = before.pageLinks.find(l => l.quiz_id === t[src.Q1]);
    const starred = before.eventPageLinks.find(l => l.event_id === t[src.E1]);
    if (!lost || !starred) throw new Error('fixture: the copied links are missing');
    await prisma.pageLink.delete({ where: { id: lost.id } });
    await prisma.calendarEventPageLink.delete({ where: { id: starred.id } });
    // Someone stars the deck on that date in the meantime.
    await prisma.calendarEventSlideLink.updateMany({
      where: { event_id: t[src.E1] },
      data: { featured: true },
    });

    await runLinksPhase(X);

    const after = await assertContained(X);
    expect(after.pageLinks.find(l => l.id === lost.id)).toMatchObject({
      page_id: lost.page_id,
      quiz_id: lost.quiz_id,
      order: lost.order,
    });
    // Back, under its id, without the star the date has since given the deck.
    expect(after.eventPageLinks.find(l => l.id === starred.id)).toMatchObject({
      featured: false,
    });
    expect(after.eventSlideLinks.find(l => l.event_id === t[src.E1])?.featured).toBe(true);
    expect(after.pageLinks).toHaveLength(before.pageLinks.length);
    expect(after.eventPageLinks).toHaveLength(before.eventPageLinks.length);
  });

  it('copies in the request what it can, and the links phase adds the rest once, counting the total', async () => {
    // The request, with a links phase still to come, copied the events'
    // links to the repository's assignment (both ends were its own): an
    // older worker that never runs the phase still leaves them in place.
    expect(afterRequest.eventAssignmentLinkIds).toHaveLength(2);
    expect(afterRequest.contentLinks).toBe(0);
    expect(afterRequest.counts).toMatchObject({ content_links: 0, calendar_links: 2 });

    // After the links phase: those rows are still the same rows, nothing is
    // there twice, and the job counts what is in place, not request + phase.
    const links = await linksOf(X);
    const ids = Object.values(links).flatMap(rows => rows.map(l => l.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(links.eventAssignmentLinks.map(l => l.id)).toEqual(
      expect.arrayContaining(afterRequest.eventAssignmentLinkIds)
    );
    const calendar =
      links.eventPageLinks.length +
      links.eventSlideLinks.length +
      links.eventAssignmentLinks.length;
    const content = links.pageLinks.length + links.slideLinks.length;
    const job = await jobOf(X);
    expect(job.progress.counts).toMatchObject({
      content_links: content,
      calendar_links: calendar,
    });
    expect([content, calendar]).toEqual([8, 6]);
  });

  it("holds the calendar links' statements to the transaction's limit, in Postgres", async () => {
    // Another transaction holds the event's row lock longer than the limit.
    // Prisma would notice its own timeout only once the locked SELECT
    // returned; the statement_timeout set in the transaction ends it at the
    // limit instead.
    const t = inTarget.X;
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>(resolve => (locked = resolve));
    const holder = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM calendar_events WHERE id = ${t[src.E1]} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 }
    );
    await lockTaken;
    // Without the limit the write would wait for the lock: let it go after a
    // while, so that case fails rather than hangs.
    const safety = setTimeout(release, 4_000);
    const started = Date.now();
    try {
      const outcome = await importLinks
        .writeCalendarLinks(
          prisma,
          X,
          {
            pages: [
              {
                id: randomUUID(),
                event_id: t[src.E1],
                page_id: t[src.P2],
                occurrence_date: null,
                order: 7,
                featured: false,
                created_at: new Date(),
              },
            ],
            slides: [],
            assignments: [],
          },
          { timeoutMs: 400 }
        )
        .then(
          () => 'written',
          (error: unknown) => String((error as Error).message ?? error)
        );
      const elapsed = Date.now() - started;
      // Cancelled by Postgres (57014) at about the limit, while the lock is
      // still held, not when it is released.
      expect(outcome).toMatch(/statement timeout/i);
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      clearTimeout(safety);
      release();
      await holder;
    }
  });

  it('drops the calendar links of an event deleted since, and writes the rest', async () => {
    const t = inTarget.X;
    const gone = await prisma.calendarEvent.create({
      data: {
        classroom_id: X,
        title: `Deleted since ${suite}`,
        start_time: new Date('2026-09-08T14:00:00Z'),
        end_time: new Date('2026-09-08T15:00:00Z'),
        created_by: ownerA,
      },
      select: { id: true },
    });
    await prisma.calendarEvent.delete({ where: { id: gone.id } });
    const row = (eventId: string) => ({
      id: randomUUID(),
      event_id: eventId,
      page_id: t[src.P2],
      occurrence_date: null,
      order: 9,
      featured: false,
      created_at: new Date(),
    });
    const live = row(t[src.E1]);
    const dead = row(gone.id);

    const kept = await importLinks.writeCalendarLinks(prisma, X, {
      pages: [live, dead],
      slides: [],
      assignments: [],
    });

    expect(kept).toBe(1);
    expect(await prisma.calendarEventPageLink.count({ where: { id: live.id } })).toBe(1);
    expect(await prisma.calendarEventPageLink.count({ where: { id: dead.id } })).toBe(0);
    // An event of another classroom is not "live" for X either.
    expect(
      await importLinks.writeCalendarLinks(prisma, X, {
        pages: [{ ...row(src.E1), page_id: t[src.P2] }],
        slides: [],
        assignments: [],
      })
    ).toBe(0);
    await prisma.calendarEventPageLink.delete({ where: { id: live.id } });
  });

  it('copies the quizzes in no module where quizzes are copied, as drafts with no assignment', async () => {
    // A retried modules phase brings no quiz twice.
    await runModulesPhase(X);
    const copies = await prisma.quiz.findMany({
      where: { classroom_id: X },
      include: { assignment: true },
    });
    const named = (name: string) => copies.filter(q => q.name === `${name} ${suite}`);
    expect(named('Loose')).toHaveLength(1);
    // The modules phase's rule: a repository picked without its quizzes:
    // left out. Not picked: comes, on no repository. Picked with them: once,
    // on its copy.
    expect(named('Loose declined')).toHaveLength(0);
    expect(named('Loose unpicked')).toHaveLength(1);
    expect(named('Loose picked')).toHaveLength(1);
    for (const copy of [...named('Loose'), ...named('Loose unpicked'), ...named('Loose picked')]) {
      expect(copy).toMatchObject({ status: 'DRAFT', due_date: null, assignment: null });
    }
    expect(named('Loose')[0].repository_id).toBeNull();
    expect(named('Loose unpicked')[0].repository_id).toBeNull();
    expect(named('Loose picked')[0].repository_id).toBe(inTarget.X[src.R1]);
    // The placed quizzes came as before, once each.
    expect(named('Quiz one')).toHaveLength(1);
    expect(named('Quiz two')).toHaveLength(1);
    // Every quiz of X is X's own row, none a source id.
    for (const copy of copies) expect(foreignIds.has(copy.id)).toBe(false);
  });

  it('after a failed repository copy, brings every quiz but the declined ones, on no repository', async () => {
    // As the request calls it when the repository copy failed: no copies, R1
    // still picked with its quizzes, R2 without.
    const T = await makeClassroom('t', ownerA);
    const repositoryImport = await import('../repositoryImport.service.ts');
    const result = await repositoryImport.copyQuizzesInNoModule({
      sourceClassroomId: S,
      targetClassroomId: T,
      declinedRepositoryIds: [src.R2],
      repositoryCopies: {},
      alreadyCopied: {},
    });
    const copies = await prisma.quiz.findMany({
      where: { classroom_id: T },
      orderBy: { name: 'asc' },
    });
    expect(result.quizzes).toBe(3);
    expect(copies.map(q => [q.name, q.repository_id])).toEqual([
      [`Loose ${suite}`, null],
      [`Loose picked ${suite}`, null],
      [`Loose unpicked ${suite}`, null],
    ]);
  });

  it("never lands a quiz on a repository outside the target, the source's own included", async () => {
    // Repository "copies" that are a source repository and another
    // classroom's: neither is the target's, so the quizzes land on none.
    const T = await makeClassroom('t2', ownerA);
    const repositoryImport = await import('../repositoryImport.service.ts');
    await repositoryImport.copyQuizzesInNoModule({
      sourceClassroomId: S,
      targetClassroomId: T,
      declinedRepositoryIds: [src.R2],
      repositoryCopies: { [src.R1]: src.R1, [src.R3]: src.OR },
      alreadyCopied: {},
    });
    const copies = await prisma.quiz.findMany({ where: { classroom_id: T } });
    expect(copies).toHaveLength(3);
    for (const copy of copies) expect(copy.repository_id).toBeNull();
  });

  it('hands the links phase its maps on the job, and seeds the phase', async () => {
    const job = await jobOf(X);
    expect(job.progress.phases.links?.status).toBe('pending');
    expect(Object.keys(job.progress.id_maps?.calendar_events ?? {}).sort()).toEqual(
      [src.E1, src.E2].sort()
    );
    // The request's quiz count holds the quizzes in no module it copied:
    // Quiz two and Loose picked with R1, Loose, and Loose unpicked (R3 not
    // picked).
    expect(job.progress.counts?.quizzes).toBe(4);
  });

  describe('the student start page', () => {
    const startPageOf = async (classroomId: string) =>
      (
        await prisma.classroomSettings.findUniqueOrThrow({
          where: { classroom_id: classroomId },
          select: { default_student_page: true },
        })
      ).default_student_page;
    /** A target that copies S's settings (features) and, when asked, its pages. */
    const importStartPage = async (label: string, pages: boolean) => {
      const T = await makeClassroom(label, ownerA);
      const result = await importInto(T, ownerA, S, {
        config: { features: true },
        content: pages ? { pages: true } : {},
      });
      if ('error' in result) throw new Error(result.error);
      return T;
    };

    beforeAll(async () => {
      await prisma.classroomSettings.update({
        where: { classroom_id: S },
        data: { default_student_page: `page:${src.P1}` },
      });
    });
    afterAll(async () => {
      await prisma.classroomSettings.update({
        where: { classroom_id: S },
        data: { default_student_page: 'dashboard' },
      });
    });

    it('never stores the source page: the dashboard first, then the copy of that page', async () => {
      const T = await importStartPage('sp-mapped', true);
      // An older worker never runs the links phase: the dashboard, never S's id.
      expect(await startPageOf(T)).toBe('dashboard');
      expect((await jobOf(T)).progress.start_page_source_id).toBe(src.P1);

      const { pages } = await runContentPhase(T, [src.P1], []);
      await runLinksPhase(T);
      expect(await startPageOf(T)).toBe(`page:${pages[src.P1]}`);
    });

    it('stays the dashboard when the page was not copied, or its "copy" is in another classroom', async () => {
      const T = await importStartPage('sp-not-copied', true);
      await runContentPhase(T, [src.P2], []);
      await runLinksPhase(T);
      expect(await startPageOf(T)).toBe('dashboard');

      // A poisoned map: P1's "copy" is a page of another classroom.
      await mergeMaps(T, { pages: { [src.P1]: src.OP } });
      await runLinksPhase(T);
      expect(await startPageOf(T)).toBe('dashboard');
    });

    it('is the dashboard when pages are not copied, with no job at all', async () => {
      const T = await importStartPage('sp-no-pages', false);
      expect(await prisma.importJob.count({ where: { classroom_id: T } })).toBe(0);
      expect(await startPageOf(T)).toBe('dashboard');
    });

    it("keeps the owner's own pick made while the import ran", async () => {
      const T = await importStartPage('sp-owner', true);
      const { pages } = await runContentPhase(T, [src.P1, src.P2], []);
      await prisma.classroomSettings.update({
        where: { classroom_id: T },
        data: { default_student_page: `page:${pages[src.P2]}` },
      });
      await runLinksPhase(T);
      expect(await startPageOf(T)).toBe(`page:${pages[src.P2]}`);
    });
  });

  it('refuses B on a source B neither owns nor teaches, before anything is copied', async () => {
    expect(refused).toEqual({ error: expect.stringMatching(/own or teach/) });
  });

  it("gives B's import only its own classroom's links", async () => {
    const links = await assertContained(Y);
    expect(links.pageLinks).toHaveLength(1);
    expect(links.eventPageLinks).toHaveLength(0);
    // Nothing of A's source reached Y.
    expect(await prisma.quiz.count({ where: { classroom_id: Y } })).toBe(0);
    expect(await prisma.calendarEvent.count({ where: { classroom_id: Y } })).toBe(0);
  });

  it('copies the links of what the request made when no background run follows, and makes no job', async () => {
    expect(await prisma.importJob.count({ where: { classroom_id: Z } })).toBe(0);
    const links = await assertContained(Z);
    // Pages, decks and modules were not copied: only the events' links to the
    // repository's assignment (Quiz one, placed in a module, did not come).
    expect(links.pageLinks).toHaveLength(0);
    expect(links.eventPageLinks).toHaveLength(0);
    const repoAssignment = await prisma.assignment.findFirstOrThrow({
      where: { module: { classroom_id: Z }, type: 'REPO', title: 'Lab 1' },
      select: { id: true },
    });
    expect(links.eventAssignmentLinks.map(l => l.assignment_id).sort()).toEqual(
      [repoAssignment.id, repoAssignment.id].sort()
    );
  });
});
