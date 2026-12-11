/**
 * A class-to-class import keeps the source's slugs, against a REAL Postgres.
 *
 *   - Pages (`createWithUniquePageSlug` with `keep`, what both page importers
 *     call): the source page's slug when the target leaves it free, else the
 *     title's slug as before; a source page with no slug gets the title's.
 *     The unique index decides "free", so these run against it.
 *   - Assignments (repository, quiz and form ones): the source assignment's
 *     slug, which nothing makes unique. A source REPO assignment with none
 *     gives none; a quiz or form one with none gets its title's, as before.
 *
 * The Trigger page-row phase (retries included) is in packages/tasks'
 * `classroomImport.pageSlugs.integration.test.ts`.
 *
 * SAFETY: every fixture is namespaced with a fresh uuid and torn down in
 * `afterAll` by deleting the git organization (cascades the classrooms and
 * everything in them) and the user. Nothing is truncated.
 *
 * Skipped unless DATABASE_URL names a LOCAL database, and the SHARED dev
 * database only with CONTENT_INDEX_INTEGRATION=1 (the house rule; see
 * contentIndex.integration.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const optedIn = process.env.CONTENT_INDEX_INTEGRATION === '1';
const RUN = Boolean(DATABASE_URL) && isLocal && (!isSharedDevDb || optedIn);

const getPrisma = (await import('@classmoji/database')).default;
const { createWithUniquePageSlug, PAGE_SLUG_UNAVAILABLE } = await import('../page.service.ts');
const { cloneModulesWithRelations } = await import('../repositoryImport.service.ts');
const { importModules } = await import('../classroomConfigImport.service.ts');
const { copyFormsForImport } = await import('../formImport.service.ts');

describe.skipIf(!RUN)('class-to-class import keeps slugs (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let userId: string;
  let serial = 0;

  const classroom = async () => {
    const slug = `slugs-${++serial}-${suite}`;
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

  /** A page row as an import writes it: through the walker, keeping `keep`. */
  const importPage = (classroomId: string, title: string, keep: string | null) =>
    createWithUniquePageSlug(
      title,
      slug =>
        prisma.page.create({
          data: {
            classroom_id: classroomId,
            title,
            slug,
            content_path: `pages/${randomUUID()}`,
            created_by: userId,
          },
          select: { id: true, slug: true },
        }),
      { keep }
    );

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `slugs-${suite}`, login: `slugs-${suite}` },
      })
    ).id;
    userId = (
      await prisma.user.create({
        data: { email: `slugs-${suite}@example.test`, name: `Slugs ${suite}` },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  });

  describe('pages', () => {
    it("keeps the source page's slug when the target leaves it free", async () => {
      const target = await classroom();
      // Renamed after it was made: its title no longer gives its slug.
      const row = await importPage(target, 'SA Wordle Part 2 API', 'sa-wordle-api');
      expect(row.slug).toBe('sa-wordle-api');
    });

    it("falls back to the title's slug when the source's is taken, losing nothing", async () => {
      const target = await classroom();
      await importPage(target, 'Final Demos', 'final-demos');
      const row = await importPage(target, 'Final Demos (2)', 'final-demos');
      expect(row.slug).toBe('final-demos-2');
      // And past a taken title slug, down its numbered candidates.
      const third = await importPage(target, 'Final Demos 2', 'final-demos');
      expect(third.slug).toBe('final-demos-2-2');
      expect(await prisma.page.count({ where: { classroom_id: target } })).toBe(3);
    });

    it("gives a page with no source slug its title's, as before", async () => {
      const target = await classroom();
      const row = await importPage(target, 'Reading Notes', null);
      expect(row.slug).toBe('reading-notes');
    });

    it('does not keep a reserved slug', async () => {
      const target = await classroom();
      const row = await importPage(target, 'Course Schedule', 'schedule');
      expect(row.slug).toBe('course-schedule');
    });

    it('writes NULL when the kept slug is taken and the title gives none', async () => {
      const target = await classroom();
      await importPage(target, 'Week 1', 'week-1');
      const row = await importPage(target, '🎉', 'week-1');
      expect(row.slug).toBeNull();
    });

    it('still gives up with PAGE_SLUG_UNAVAILABLE, and still throws a duplicate title', async () => {
      const target = await classroom();
      await importPage(target, 'Lab', 'lab');
      // A title taken is the caller's to see, never walked past.
      await expect(importPage(target, 'Lab', 'other-lab')).rejects.toMatchObject({
        code: 'P2002',
      });
      expect(await prisma.page.count({ where: { classroom_id: target, slug: 'other-lab' } })).toBe(
        0
      );
      // Every candidate taken: the kept one and the title's 50.
      const taken = ['kept', 'lab-x', ...Array.from({ length: 49 }, (_, i) => `lab-x-${i + 2}`)];
      await prisma.page.createMany({
        data: taken.map(slug => ({
          classroom_id: target,
          title: `t-${slug}`,
          slug,
          content_path: `pages/${slug}`,
          created_by: userId,
        })),
      });
      await expect(importPage(target, 'Lab X', 'kept')).rejects.toMatchObject({
        code: PAGE_SLUG_UNAVAILABLE,
      });
    });
  });

  describe('assignments', () => {
    let source: string;
    let target: string;
    let repoId: string;

    beforeAll(async () => {
      source = await classroom();
      target = await classroom();
      const week = await prisma.module.create({
        data: { classroom_id: source, title: 'Week 1', slug: 'week-1', position: 0 },
      });
      const repo = await prisma.repository.create({
        data: {
          classroom_id: source,
          title: 'lab',
          slug: 'lab',
          template: 'org/lab',
          type: 'INDIVIDUAL',
        },
      });
      repoId = repo.id;
      // Renamed since it was made, and one from before slugs were written.
      await prisma.assignment.create({
        data: {
          module_id: week.id,
          type: 'REPO',
          repository_id: repo.id,
          title: 'Lab 1: Pointers',
          slug: 'lab-1',
        },
      });
      await prisma.assignment.create({
        data: { module_id: week.id, type: 'REPO', repository_id: repo.id, title: 'Lab 0' },
      });

      const quiz = (name: string, repositoryId: string | null) =>
        prisma.quiz.create({
          data: { classroom_id: source, repository_id: repositoryId, name, rubric_prompt: 'r' },
        });
      const onRepo = await quiz('Pointers check', repo.id);
      const loose = await quiz('Loose check', null);
      const bare = await quiz('Bare check', null);
      await prisma.assignment.createMany({
        data: [
          { module_id: week.id, type: 'QUIZ', quiz_id: onRepo.id, title: onRepo.name, slug: 'q1' },
          { module_id: week.id, type: 'QUIZ', quiz_id: loose.id, title: loose.name, slug: 'q2' },
          { module_id: week.id, type: 'QUIZ', quiz_id: bare.id, title: bare.name },
        ],
      });

      const form = (title: string) =>
        prisma.form.create({
          data: { classroom_id: source, title, slug: titleSlug(title), created_by: userId },
        });
      const survey = await form('Team survey');
      const intro = await form('Intro form');
      await prisma.assignment.createMany({
        data: [
          {
            module_id: week.id,
            type: 'FORM',
            form_id: survey.id,
            title: 'Team survey',
            slug: 'f1',
          },
          { module_id: week.id, type: 'FORM', form_id: intro.id, title: 'Intro form' },
        ],
      });
    });

    const titleSlug = (title: string) => title.toLowerCase().replace(/ /g, '-');

    const targetSlugs = async () =>
      Object.fromEntries(
        (
          await prisma.assignment.findMany({
            where: { module: { classroom_id: target } },
            select: { title: true, slug: true },
          })
        ).map(a => [a.title, a.slug])
      );

    it("keeps each source assignment's slug; one without keeps its import's old rule", async () => {
      const repoCopy = await cloneModulesWithRelations(target, [
        { id: repoId, includeQuizzes: true },
      ]);
      const forms = await copyFormsForImport({
        sourceClassroomId: source,
        targetClassroomId: target,
        importedBy: userId,
        idMaps: { repositories: repoCopy.idMaps.repositories, modules: repoCopy.idMaps.modules },
      });
      await importModules(
        source,
        target,
        {
          repositories: repoCopy.idMaps.repositories,
          quizzes: repoCopy.idMaps.quizzes,
          pages: {},
          slides: {},
          forms: forms.idMaps.forms,
          modules: { ...repoCopy.idMaps.modules, ...forms.idMaps.modules },
        },
        { quizzesImported: true, declinedQuizRepositoryIds: [] }
      );

      expect(await targetSlugs()).toEqual({
        // Repository assignments (cloneAssignment).
        'Lab 1: Pointers': 'lab-1',
        'Lab 0': null,
        // Quiz assignments: the repository copy's and the modules phase's.
        'Pointers check': 'q1',
        'Loose check': 'q2',
        'Bare check': 'bare-check',
        // Form assignments.
        'Team survey': 'f1',
        'Intro form': 'intro-form',
      });
    });
  });
});
