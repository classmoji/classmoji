/**
 * The content phase's page rows keep the source pages' slugs, against a REAL
 * Postgres and the real `importPageRows` / `planPageRows` / slug walker.
 *
 *   - A source slug the target leaves free is kept, whatever the page's title
 *     says now; a taken one falls back to the title's slug, and no page is
 *     lost; a page with no source slug gets its title's. A page that falls
 *     back never takes a slug a later page of the same import keeps.
 *   - A retry never collides with its first attempt's rows and never
 *     duplicates them: rows recorded in `id_maps`, rows that never reached it
 *     (found by their derived ids), and rows a stale plan inserts again
 *     (adopted after the unique violation, whichever index Postgres names).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades the classrooms and their pages).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  tasks: { trigger: vi.fn() },
}));
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

type Rows = typeof import('../classroomImport.ts');
type Args = Parameters<Rows['importPageRows']>[0];

describe.skipIf(!RUN)('content phase: page rows keep their slugs (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let rows: Rows;
  let orgId: string;
  let owner: string;
  let S: string;
  let serial = 0;

  const REPO = { orgLogin: `pslug-${suite}`, repo: 'content' };

  const makeClassroom = async () => {
    const slug = `pslug-${++serial}-${suite}`;
    return (
      await prisma.classroom.create({
        data: {
          slug,
          git_org_id: orgId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { id: true },
      })
    ).id;
  };

  const page = (
    classroomId: string,
    title: string,
    slug: string | null,
    folder: string,
    createdAt?: Date
  ) =>
    prisma.page.create({
      data: {
        classroom_id: classroomId,
        title,
        slug,
        content_path: `pages/${folder}`,
        created_by: owner,
        ...(createdAt ? { created_at: createdAt } : {}),
      },
    });

  /** The four members of the ProgressWriter the row phase touches. */
  const writerWith = (idMaps: Record<string, string> = {}) => {
    const recorded: Record<string, string> = {};
    const warnings: string[] = [];
    return {
      recorded,
      warnings,
      progress: { phases: {}, id_maps: { pages: { ...idMaps } } },
      patch: vi.fn(),
      mergeIdMaps: (maps: { pages?: Record<string, string> }) =>
        Object.assign(recorded, maps.pages ?? {}),
      addWarnings: (added: readonly string[]) => warnings.push(...added),
    };
  };

  const jobFor = (target: string) => ({
    id: randomUUID(),
    classroom_id: target,
    source_classroom_id: S,
    requested_by: owner,
  });

  const run = (
    job: ReturnType<typeof jobFor>,
    writer: ReturnType<typeof writerWith>,
    plan?: Args['plan']
  ) =>
    rows.importPageRows({
      prisma: prisma as unknown as Args['prisma'],
      job: job as unknown as Args['job'],
      writer: writer as unknown as Args['writer'],
      source: REPO,
      target: REPO,
      ...(plan ? { plan } : {}),
    });

  const slugsIn = async (classroomId: string) =>
    Object.fromEntries(
      (
        await prisma.page.findMany({
          where: { classroom_id: classroomId },
          select: { title: true, slug: true },
        })
      ).map(p => [p.title, p.slug])
    );

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    rows = await import('../classroomImport.ts');
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `pslug-${suite}`, login: `pslug-${suite}` },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `pslug-${suite}@example.test`, name: `Page slugs ${suite}` },
      })
    ).id;

    S = await makeClassroom();
    // Renamed since they were made (the production cases), one from before
    // slugs, and one whose slug the target below already holds.
    await page(S, 'SA Wordle Part 2 API', 'sa-wordle-api', 'sa-wordle-api');
    await page(S, 'Final Demos', 'project-6-final-demos', 'project-6-final-demos');
    await page(S, 'Reading Notes', null, 'reading-notes');
    await page(S, 'Taken Elsewhere', 'taken', 'taken');
  });

  afterAll(async () => {
    await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  const EXPECTED = {
    'SA Wordle Part 2 API': 'sa-wordle-api',
    'Final Demos': 'project-6-final-demos',
    'Reading Notes': 'reading-notes',
    'Taken Elsewhere': 'taken-elsewhere',
  };

  it('keeps free source slugs, falls back on a taken one, and loses no page', async () => {
    const T = await makeClassroom();
    await page(T, 'Existing', 'taken', 'existing');
    const writer = writerWith();

    await expect(run(jobFor(T), writer)).resolves.toBe(4);

    expect(writer.warnings).toEqual([]);
    expect(await slugsIn(T)).toEqual({ Existing: 'taken', ...EXPECTED });
  });

  it('never lets a page that falls back take the slug a later page keeps', async () => {
    const source = await makeClassroom();
    // Imported first (oldest): its own slug is reserved now, so it falls back
    // to its title's, and the first of those is the next page's own slug. The
    // import takes pages oldest first (`planPageRows`), so the order is set
    // here rather than left to two default timestamps that can tie.
    await page(source, 'Lab 1', 'schedule', 'old-schedule', new Date('2026-01-01T00:00:00Z'));
    await page(source, 'Week', 'lab-1', 'lab-1', new Date('2026-01-01T00:00:05Z'));
    const T = await makeClassroom();
    const writer = writerWith();

    await expect(run({ ...jobFor(T), source_classroom_id: source }, writer)).resolves.toBe(2);

    expect(writer.warnings).toEqual([]);
    expect(await slugsIn(T)).toEqual({ 'Lab 1': 'lab-1-2', Week: 'lab-1' });
  });

  describe('a retry', () => {
    let T: string;
    let job: ReturnType<typeof jobFor>;
    let first: ReturnType<typeof writerWith>;

    beforeAll(async () => {
      T = await makeClassroom();
      await page(T, 'Existing', 'taken', 'existing');
      job = jobFor(T);
      first = writerWith();
      await run(job, first);
    });

    it('skips the rows its first attempt recorded', async () => {
      const writer = writerWith(first.recorded);
      await expect(run(job, writer)).resolves.toBe(0);
      expect(writer.warnings).toEqual([]);
      expect(await prisma.page.count({ where: { classroom_id: T } })).toBe(5);
      expect(await slugsIn(T)).toEqual({ Existing: 'taken', ...EXPECTED });
    });

    it('records, without writing again, the rows that never reached id_maps', async () => {
      const writer = writerWith();
      await expect(run(job, writer)).resolves.toBe(4);
      expect(writer.recorded).toEqual(first.recorded);
      expect(writer.warnings).toEqual([]);
      expect(await prisma.page.count({ where: { classroom_id: T } })).toBe(5);
      expect(await slugsIn(T)).toEqual({ Existing: 'taken', ...EXPECTED });
    });
  });

  it('adopts the rows a stale plan inserts again, writing no second copy', async () => {
    const T = await makeClassroom();
    const job = jobFor(T);
    // Planned before any row exists, as the clone plans: every insert of the
    // second run collides with the first run's row (id, title and slug).
    const plan = await rows.planPageRows(
      prisma as unknown as Args['prisma'],
      job as unknown as Args['job'],
      writerWith().progress as never
    );
    const first = writerWith();
    await expect(run(job, first, plan)).resolves.toBe(4);

    const again = writerWith();
    await expect(run(job, again, plan)).resolves.toBe(4);

    expect(again.warnings).toEqual([]);
    expect(again.recorded).toEqual(first.recorded);
    expect(await prisma.page.count({ where: { classroom_id: T } })).toBe(4);
    expect(await slugsIn(T)).toEqual({ ...EXPECTED, 'Taken Elsewhere': 'taken' });
  });
});
