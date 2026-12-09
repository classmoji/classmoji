/**
 * The wizard's quiz count equals what the import copies, against a REAL
 * Postgres: for each combination of picked repositories (with or without
 * their quizzes, or none) and the modules, the number `quizzesToImport`
 * computes from the loader's counts (`loadImportableClassrooms`) is the
 * number of quizzes the new classroom holds once the create request and the
 * modules phase have run.
 *
 * The source holds, for each of R1, R2, R3 and no repository, one quiz
 * placed in a module and one in none. The background modules phase is run
 * here as the task runs it, from the job row.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The background hand-off: accepted, never run (the modules phase is run here).
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)("the wizard's quiz count is what the import copies", () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let services: (typeof import('@classmoji/services'))['ClassmojiService'];
  let loadImportableClassrooms: (typeof import('../importSources.server.ts'))['loadImportableClassrooms'];
  let quizzesToImport: (typeof import('../utils.ts'))['quizzesToImport'];
  let orgId: string;
  let owner: string;
  let S: string;
  const repo: Record<string, string> = {};
  let serial = 0;

  const makeClassroom = async (label: string) => {
    const slug = `quizcount-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Quiz count ${label} ${suite}`,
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

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    prisma = (await import('@classmoji/database')).default();
    services = (await import('@classmoji/services')).ClassmojiService;
    ({ loadImportableClassrooms } = await import('../importSources.server.ts'));
    ({ quizzesToImport } = await import('../utils.ts'));

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `quizcount-${suite}`,
          login: `qc-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `quizcount-${suite}@example.test`, name: 'Quiz count owner' },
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
    // One placed and one unplaced quiz on each repository, and on none.
    for (const label of ['R1', 'R2', 'R3', null] as const) {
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
        const name = `${label ?? 'none'} ${placed ? 'placed' : 'loose'} ${suite}`;
        const quiz = await prisma.quiz.create({
          data: {
            classroom_id: S,
            repository_id: repositoryId,
            name,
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
              title: name,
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

  /** What the server copies: the create request, then the modules phase. */
  const imported = async (picked: Array<[string, boolean]>, modules: boolean, features = false) => {
    const target = await makeClassroom(`t${++serial}`);
    const repositories = picked.map(([label, includeQuizzes]) => ({
      id: repo[label],
      includeQuizzes,
    }));
    const prepared = await services.classroomImport.prepare(owner, {
      sourceClassroomId: S,
      repositories,
      config: features ? { features: true } : {},
      content: modules ? { modules: true } : {},
    });
    if ('error' in prepared) throw new Error(prepared.error);
    await services.classroomImport.run({
      state: prepared.state,
      classroom: { id: target, slug: `quizcount-t${serial}-${suite}` },
      gitOrgLogin: `qc-${suite}`,
      target: { provider: 'GITHUB', organizationId: null },
      actor: { userId: owner, role: 'OWNER', tool: 'web:classroom.import' },
    });
    if (modules) {
      const job = await prisma.importJob.findUniqueOrThrow({ where: { classroom_id: target } });
      const maps =
        (job.progress as { id_maps?: Record<string, Record<string, string>> }).id_maps ?? {};
      const selections = job.selections as {
        quizzes?: boolean;
        repositories?: Array<{ id: string; includeQuizzes?: boolean }>;
      };
      await services.classroomConfigImport.importModules(
        S,
        target,
        {
          repositories: maps.repositories ?? {},
          quizzes: maps.quizzes ?? {},
          pages: {},
          slides: {},
          forms: {},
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
    const copies = await prisma.quiz.findMany({
      where: { classroom_id: target },
      select: { repository_id: true, repository: { select: { classroom_id: true } } },
    });
    // Never a repository outside the target.
    for (const copy of copies) {
      if (copy.repository_id) expect(copy.repository?.classroom_id).toBe(target);
    }
    return copies.length;
  };

  /** What the wizard shows for the same picks. */
  const shown = async (picked: Array<[string, boolean]>, modules: boolean, features = false) => {
    const source = (await loadImportableClassrooms(owner)).find(c => c.id === S);
    return quizzesToImport({
      source,
      selectedModules: new Map(
        picked.map(([label, includeQuizzes]) => [repo[label], { includeQuizzes }])
      ),
      quizzesOffered: true,
      modulesSelected: modules,
      featuresSelected: features,
    });
  };

  // [name, picks, modules, the count]: each repository and "none" holds one
  // placed quiz and one in no module.
  const COMBINATIONS: Array<[string, Array<[string, boolean]>, boolean, number]> = [
    // R1 both, R3 both (not picked), none both; R2's stay behind.
    [
      'R1 with, R2 without, modules',
      [
        ['R1', true],
        ['R2', false],
      ],
      true,
      6,
    ],
    // R1 both (its copy), R3's and none's in no module.
    [
      'R1 with, R2 without, no modules',
      [
        ['R1', true],
        ['R2', false],
      ],
      false,
      4,
    ],
    ['no repository, modules', [], true, 8],
    ['R2 without, modules', [['R2', false]], true, 6],
    ['R2 without, no modules (nothing copies quizzes)', [['R2', false]], false, 0],
    ['no repository, no modules', [], false, 0],
  ];

  it.each(COMBINATIONS)('%s', async (_name, picked, modules, count) => {
    expect(await shown(picked, modules)).toBe(count);
    expect(await imported(picked, modules)).toBe(count);
  });

  describe('a source with quizzes switched off', () => {
    beforeAll(async () => {
      await prisma.classroomSettings.update({
        where: { classroom_id: S },
        data: { quizzes_enabled: false },
      });
    });
    afterAll(async () => {
      await prisma.classroomSettings.update({
        where: { classroom_id: S },
        data: { quizzes_enabled: true },
      });
    });

    it('its settings copied (features): the switch comes too, and no quiz', async () => {
      expect(await shown([['R1', true]], true, true)).toBe(0);
      expect(await imported([['R1', true]], true, true)).toBe(0);
    });

    it('its settings not copied: the new class keeps quizzes on, and they come', async () => {
      expect(await shown([], true, false)).toBe(8);
      expect(await imported([], true, false)).toBe(8);
    });
  });

  it('counts what the loader reads per repository and for none', async () => {
    const source = (await loadImportableClassrooms(owner)).find(c => c.id === S);
    expect(source?.quizzes_in_no_module).toBe(1);
    expect(source?.placed_quizzes_without_repository).toBe(1);
    for (const repository of source?.repositories ?? []) {
      expect(repository._count.quizzes).toBe(2);
      expect(repository.quizzes_in_no_module).toBe(1);
    }
  });
});
