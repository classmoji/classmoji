/**
 * The create's dry run counts what the import then copies, against a REAL
 * Postgres: for the same request, `classroomImport.planImport`'s counts equal
 * the rows the import's request (`run`) puts in a new classroom. With the
 * Modules switch on, the real modules task runs too: that is the tasks
 * package's `classroomImport.planMatchesModules.integration.test.ts`.
 *
 * Quizzes, the rule both read: a repository outside the source asks for no
 * quizzes, alone or beside one of the source picked without them; and one
 * repository with its quizzes beside one without.
 * Then every other count: repositories and their assignments, forms,
 * calendar events and grade mappings against the rows copied; pages, decks
 * and the media library's files, which the background run copies, against
 * the totals the import writes onto its job; and, with no background service,
 * none of those.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// The background hand-off: accepted, never run (the modules phase is run here).
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn(async () => ({ id: 'run_1' })) } }));
// The source organization can be read here (the pre-flight's token mint).
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => ({ getAccessToken: async () => 'token' }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('the dry run counts what the import copies', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomImport: typeof import('../classroomImport.service.ts');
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
    /** As a request sends them: `includeQuizzes` of any value. */
    repositories: Array<{ id: string; includeQuizzes?: unknown }>;
    config?: Record<string, boolean>;
    content?: Record<string, boolean>;
  };

  /** What the dry run says the import would copy. */
  const planned = async (request: Request) => {
    const prepared = await classroomImport.prepare(owner, { sourceClassroomId: S, ...request });
    if ('error' in prepared) throw new Error(prepared.error);
    const plan = await classroomImport.planImport(prepared.state, owner, {
      provider: 'GITHUB',
      organizationId: null,
      // Where `imported` makes the new classroom: the source's organization.
      login: `pm-${suite}`,
    });
    if ('error' in plan || !plan.plan) throw new Error('expected a plan');
    return plan.plan;
  };

  /** What the import copies: the create request, then the modules phase. */
  const imported = async (request: Request) => {
    const target = await makeClassroom(`t${++serial}`);
    const prepared = await classroomImport.prepare(owner, { sourceClassroomId: S, ...request });
    if ('error' in prepared) throw new Error(prepared.error);
    const result = await classroomImport.run({
      state: prepared.state,
      classroom: { id: target, slug: `planmatch-t${serial}-${suite}` },
      gitOrgLogin: `pm-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'test:classroom.import' },
    });
    const job = await prisma.importJob.findUnique({ where: { classroom_id: target } });
    const phases = (job?.progress as { phases?: Record<string, { total?: number }> } | undefined)
      ?.phases;
    return {
      quizzes: await prisma.quiz.count({ where: { classroom_id: target } }),
      modules: await prisma.module.count({ where: { classroom_id: target } }),
      repositories: await prisma.repository.count({ where: { classroom_id: target } }),
      repositoryAssignments: await prisma.assignment.count({
        where: { repository: { classroom_id: target } },
      }),
      forms: await prisma.form.count({ where: { classroom_id: target } }),
      calendarEvents: await prisma.calendarEvent.count({ where: { classroom_id: target } }),
      gradeMappings:
        (await prisma.emojiMapping.count({ where: { classroom_id: target } })) +
        (await prisma.letterGradeMapping.count({ where: { classroom_id: target } })),
      // Copied by the background run; what the import sized it to copy.
      pages: phases?.pages?.total ?? 0,
      slides: phases?.slides?.total ?? 0,
      mediaFiles: phases?.media?.total ?? 0,
      // What the import answered the create with.
      warnings: result.importWarnings,
      /** The new classroom, for a phase this test runs itself. */
      target,
    };
  };

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    prisma = (await import('@classmoji/database')).default();
    classroomImport = await import('../classroomImport.service.ts');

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

  beforeAll(async () => {
    // What the other counts read: an assignment on R1, two forms, three pages,
    // a deck, two calendar events and a grade scale.
    const moduleId = (await prisma.module.findFirstOrThrow({ where: { classroom_id: S } })).id;
    await prisma.assignment.create({
      data: { module_id: moduleId, repository_id: repo.R1, type: 'REPO', title: `HW ${suite}` },
    });
    for (const n of [1, 2]) {
      await prisma.form.create({
        data: {
          classroom_id: S,
          title: `Form ${n}`,
          slug: `form-${n}-${suite}`,
          created_by: owner,
        },
      });
      const start = new Date(Date.UTC(2027, 0, n, 15));
      await prisma.calendarEvent.create({
        data: {
          classroom_id: S,
          title: `Event ${n}`,
          start_time: start,
          end_time: new Date(start.getTime() + 3_600_000),
          created_by: owner,
        },
      });
    }
    for (const n of [1, 2, 3]) {
      await prisma.page.create({
        data: {
          classroom_id: S,
          title: `Page ${n}`,
          content_path: `pages/planmatch-${n}-${suite}`,
          created_by: owner,
        },
      });
    }
    await prisma.slide.create({
      data: {
        classroom_id: S,
        title: 'Deck',
        slug: `deck-${suite}`,
        content_path: `slides/planmatch-${suite}`,
        created_by: owner,
      },
    });
    await prisma.emojiMapping.createMany({
      data: [
        { classroom_id: S, emoji: 'star', grade: 100 },
        { classroom_id: S, emoji: 'ok', grade: 70 },
      ],
    });
    await prisma.letterGradeMapping.create({
      data: { classroom_id: S, letter_grade: 'A', min_grade: 90 },
    });
    // The media library: two READY files the copy takes, one deleted and one
    // still uploading that it leaves (`libraryRowsWhere`).
    for (const [n, status] of [
      [1, 'READY'],
      [2, 'READY'],
      [3, 'DELETED'],
      [4, 'UPLOADING'],
    ] as const) {
      await prisma.mediaObject.create({
        data: {
          classroom_id: S,
          kind: 'IMAGE',
          filename: `file-${n}-${suite}.png`,
          ext: 'png',
          content_type: 'image/png',
          size_bytes: BigInt(100),
          status,
          uploaded_by: owner,
          ...(status === 'READY' ? { ready_at: new Date() } : {}),
          ...(status === 'DELETED' ? { deleted_at: new Date() } : {}),
        },
      });
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  const OUTSIDE = randomUUID();

  // The last column: whether the quizzes-left note is due (a repository of
  // the source picked, or the modules copied, and some of the six left).
  it.each<[string, () => Request, boolean]>([
    [
      'only a repository outside the source, with its quizzes',
      () => ({ repositories: [{ id: OUTSIDE, includeQuizzes: true }] }),
      // No coursework of the source asked for: no note.
      false,
    ],
    [
      'one outside with its quizzes, and one of the source without',
      () => ({
        repositories: [
          { id: OUTSIDE, includeQuizzes: true },
          { id: repo.R1, includeQuizzes: false },
        ],
      }),
      true,
    ],
    [
      'one with its quizzes, one without',
      () => ({
        repositories: [
          { id: repo.R1, includeQuizzes: true },
          { id: repo.R2, includeQuizzes: false },
        ],
      }),
      true,
    ],
    [
      // Read once; the later entry asking for quizzes turns them on.
      'a repository named twice, the second time with its quizzes',
      () => ({
        repositories: [
          { id: repo.R1, includeQuizzes: false },
          { id: repo.R1, includeQuizzes: true },
        ],
      }),
      true,
    ],
    [
      // Not `true`: no quizzes, in the plan and the copy alike.
      'includeQuizzes that is truthy but not true',
      () => ({ repositories: [{ id: repo.R1, includeQuizzes: 'yes' }] }),
      true,
    ],
  ])('quizzes: %s', async (_case, request, noteDue) => {
    const plan = await planned(request());
    const copied = await imported(request());
    expect(plan.counts.quizzes).toBe(copied.quizzes);
    expect(plan.counts.modules).toBe(copied.modules);
    expect(plan.counts.repositories).toBe(copied.repositories);
    expect(plan.counts.repositoryAssignments).toBe(copied.repositoryAssignments);
    // The quizzes left behind, said the same way by both.
    const quizzesLeft = (warnings: string[]) =>
      warnings.filter(w => w.startsWith('Quizzes not copied: '));
    expect(quizzesLeft(plan.warnings)).toEqual(quizzesLeft(copied.warnings));
    expect(quizzesLeft(plan.warnings)).toHaveLength(noteDue ? 1 : 0);
  });

  const EVERYTHING = (): Request => ({
    repositories: [
      { id: repo.R1, includeQuizzes: false },
      { id: repo.R2, includeQuizzes: false },
    ],
    config: { gradeScales: true, calendar: true },
    content: { forms: true, pages: true, slides: true },
  });

  it('every other count: what the request copies, and what the background is sized to', async () => {
    const plan = await planned(EVERYTHING());
    const copied = await imported(EVERYTHING());

    expect(plan.counts).toMatchObject({
      repositories: copied.repositories,
      repositoryAssignments: copied.repositoryAssignments,
      forms: copied.forms,
      calendarEvents: copied.calendarEvents,
      gradeMappings: copied.gradeMappings,
      pages: copied.pages,
      slides: copied.slides,
      mediaFiles: copied.mediaFiles,
      // Modules off: the one the repository copy places its assignment in.
      modules: copied.modules,
    });
    // Not vacuous: each kind is there to copy.
    expect(copied).toMatchObject({
      repositories: 2,
      repositoryAssignments: 1,
      forms: 2,
      calendarEvents: 2,
      gradeMappings: 3,
      pages: 3,
      slides: 1,
      mediaFiles: 2,
      modules: 1,
    });
  });

  it('template copies: the plan names each template no copy can read, as the copy then does', async () => {
    // R1 and R2 are made from 'org/t': an organization that is neither the
    // source's nor the new class's, so no installation of the import reads it.
    const request = (): Request => ({
      repositories: [{ id: repo.R1 }, { id: repo.R2 }],
      content: { duplicateTemplates: true },
    });
    const plan = await planned(request());
    const copied = await imported(request());
    // The template phase, as the background run runs it, on the copies.
    const copies = await prisma.repository.findMany({
      where: { classroom_id: copied.target },
      select: { id: true },
    });
    const { duplicateImportedTemplates } = await import('../templateImport.service.ts');
    const phase = await duplicateImportedTemplates(
      S,
      copied.target,
      copies.map(c => c.id)
    );
    expect(phase.warnings).toEqual([
      `template org/t: not readable from pm-${suite} — keeping the original link`,
    ]);
    expect(plan.warnings).toEqual(expect.arrayContaining(phase.warnings));
  });

  it('with no background service, promises none of what it copies, and says so as the import does', async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', '');
    try {
      const plan = await planned(EVERYTHING());
      const copied = await imported(EVERYTHING());

      expect(plan.backgroundAvailable).toBe(false);
      expect(plan.counts).toMatchObject({ pages: 0, slides: 0, mediaFiles: 0 });
      // The import made its job and failed it at once: nothing is copied.
      const note = 'background import service unavailable — import not started';
      expect(plan.warnings).toContain(note);
      expect(copied.warnings).toContain(note);
      // What the request copies is unchanged.
      expect(plan.counts).toMatchObject({
        forms: copied.forms,
        calendarEvents: copied.calendarEvents,
        gradeMappings: copied.gradeMappings,
        modules: copied.modules,
      });
    } finally {
      vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    }
  });
});
