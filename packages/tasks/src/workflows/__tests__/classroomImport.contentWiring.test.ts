/**
 * The content task's wiring: the ids the rows are created with are the ids the
 * pushed content links to.
 *
 * The planner, the clone's link rewrite and the row loops are each tested on
 * their own; this pins what joins them in `importContentTask.run`: the clone
 * is handed `links` with the source and target slugs the right way round and
 * the planner's id maps, and the row loops create exactly those ids from the
 * SAME plan (the source rows are read once, not re-planned after the push).
 *
 * `@trigger.dev/sdk`, `@classmoji/database`, `@classmoji/services` and the
 * clone helper are mocked; `@classmoji/services/import-progress` is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

const db = {
  importJob: { findUnique: vi.fn(), update: vi.fn() },
  classroom: { findUnique: vi.fn(), findMany: vi.fn() },
  page: { findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
  slide: { findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
};
vi.mock('@classmoji/database', () => ({ default: () => db }));
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());

const clone = vi.hoisted(() => ({ cloneContentRepo: vi.fn() }));
const lexiconImport = vi.hoisted(() => ({ recordImportedTermUses: vi.fn() }));
vi.mock('../../helpers/cloneContentRepo.ts', () => clone);

vi.mock('@classmoji/services', async () => {
  const { uuidV5 } = await vi.importActual<
    typeof import('../../../../services/src/media/uuidV5.ts')
  >('../../../../services/src/media/uuidV5.ts');
  const { ownHostsOf } = await vi.importActual<
    typeof import('../../../../services/src/classmoji/contentImportLinks.ts')
  >('../../../../services/src/classmoji/contentImportLinks.ts');
  const planLimits = await vi.importActual<
    typeof import('../../../../services/src/classmoji/planLimits.ts')
  >('../../../../services/src/classmoji/planLimits.ts');
  return {
    ClassmojiService: {
      media: { uuidV5 },
      contentImport: {
        ownHostsOf,
        rewriteContentUrls: (text: string) => text,
        openImportMediaCopy: () => ({
          prepare: async () => {},
          rewrite: (text: string) => text,
          copyObject: async () => null,
        }),
      },
      page: {
        createWithUniquePageSlug: (_title: string, write: (slug: string | null) => unknown) =>
          write('slug'),
        isPageSlugConflict: () => false,
      },
      planLimits: {
        contentAllowance: async () => ({ limit: null, used: 0, remaining: null }),
        countsTowardSlideLimit: planLimits.countsTowardSlideLimit,
        skippedOverLimitText: planLimits.skippedOverLimitText,
      },
      contentManifest: { saveManifest: vi.fn() },
      lexiconImport,
    },
    getGitProvider: () => ({ getAccessToken: async () => 'token' }),
    describeTokenMintError: (_org: string, error: unknown) => String(error),
  };
});

const { importContentTask, importTermMap, TERM_USES_WARNING } =
  await import('../classroomImport.ts');
const { importedContentId } = await import('../../helpers/importContentPlan.ts');

const runTask = (importContentTask as unknown as { run: (p: unknown) => Promise<unknown> }).run;

const SOURCE_PAGES = [
  {
    id: 'page-1',
    title: 'Example page',
    content_path: 'pages/example-page',
    header_image_url: null,
  },
  {
    id: 'page-2',
    title: 'Another page',
    content_path: 'pages/another-page',
    header_image_url: null,
  },
];
const SOURCE_SLIDES = [
  {
    id: 'deck-1',
    title: 'Example deck',
    slug: 'example-deck',
    content_path: 'slides/example-deck',
    kind: 'DECK',
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBAPP_URL', 'https://app.example-product.test');
  vi.stubEnv('PAGES_URL', 'https://pages.example-product.test');
  vi.stubEnv('SLIDES_URL', 'https://slides.example-product.test:8443');

  db.importJob.findUnique.mockResolvedValue({
    id: 'job-1',
    classroom_id: 'target-classroom',
    source_classroom_id: 'source-classroom',
    requested_by: 'user-1',
    status: 'RUNNING',
    phase: null,
    selections: {},
    progress: { phases: {}, id_maps: {} },
    warnings: [],
  });
  db.importJob.update.mockResolvedValue({});
  db.classroom.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id,
    content_repo: `${where.id}-content`,
    git_namespace: null,
    git_organization: { login: 'example-org', provider: 'GITHUB' },
  }));
  db.classroom.findMany.mockResolvedValue([
    { id: 'target-classroom', slug: 'target-class' },
    { id: 'source-classroom', slug: 'source-class' },
  ]);
  // Source rows for the source classroom; no earlier rows in the target.
  db.page.findMany.mockImplementation(async ({ where }: { where: { classroom_id: string } }) =>
    where.classroom_id === 'source-classroom' ? SOURCE_PAGES : []
  );
  db.slide.findMany.mockImplementation(async ({ where }: { where: { classroom_id: string } }) =>
    where.classroom_id === 'source-classroom' ? SOURCE_SLIDES : []
  );
  db.page.create.mockImplementation(async ({ data }: { data: { id: string } }) => ({
    id: data.id,
  }));
  db.slide.create.mockImplementation(async ({ data }: { data: { id: string } }) => ({
    id: data.id,
  }));
  clone.cloneContentRepo.mockResolvedValue({
    pushed: true,
    rewritten: 0,
    files: 3,
    copied: new Set<string>(),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('importContentTask: the clone and the rows share one plan', () => {
  it('hands the clone the slugs and the planner’s ids, and creates the rows with those ids', async () => {
    await runTask({ importJobId: 'job-1' });

    expect(clone.cloneContentRepo).toHaveBeenCalledTimes(1);
    const { links } = clone.cloneContentRepo.mock.calls[0][0];
    expect(links.sourceSlug).toBe('source-class');
    expect(links.targetSlug).toBe('target-class');
    expect([...links.pages]).toEqual([
      ['page-1', importedContentId('job-1', 'page', 'page-1')],
      ['page-2', importedContentId('job-1', 'page', 'page-2')],
    ]);
    expect([...links.slides]).toEqual([['deck-1', importedContentId('job-1', 'slide', 'deck-1')]]);
    expect([...links.ownHosts].sort()).toEqual([
      'app.example-product.test',
      'pages.example-product.test',
      'slides.example-product.test:8443',
    ]);

    // The rows are created with exactly the ids the content links to.
    const pageIds = db.page.create.mock.calls.map(([args]) => args.data.id);
    const slideIds = db.slide.create.mock.calls.map(([args]) => args.data.id);
    expect(pageIds).toEqual([...links.pages.values()]);
    expect(slideIds).toEqual([...links.slides.values()]);

    // One plan: the source rows were read once, before the push, and not again.
    const sourceReads = (mock: typeof db.page.findMany) =>
      mock.mock.calls.filter(([args]) => args.where.classroom_id === 'source-classroom');
    expect(sourceReads(db.page.findMany)).toHaveLength(1);
    expect(sourceReads(db.slide.findMany)).toHaveLength(1);
  });

  it('passes no links when the target classroom’s slug cannot be read', async () => {
    db.classroom.findMany.mockResolvedValue([{ id: 'source-classroom', slug: 'source-class' }]);

    await runTask({ importJobId: 'job-1' });

    expect(clone.cloneContentRepo.mock.calls[0][0]).not.toHaveProperty('links');
    // The rows are still created, with their planned ids.
    expect(db.page.create.mock.calls.map(([args]) => args.data.id)).toEqual([
      importedContentId('job-1', 'page', 'page-1'),
      importedContentId('job-1', 'page', 'page-2'),
    ]);
  });
});

describe('importContentTask: the pages\u2019 term marks', () => {
  const TERM = '0a0a0a0a-1111-4111-8111-111111111111';
  const COPY = 'a0a0a0a0-0000-5000-8000-00000000000a';
  const jobWith = (progress: Record<string, unknown>) =>
    db.importJob.findUnique.mockResolvedValue({
      id: 'job-1',
      classroom_id: 'target-classroom',
      source_classroom_id: 'source-classroom',
      requested_by: 'user-1',
      status: 'RUNNING',
      phase: null,
      selections: {},
      progress,
      warnings: [],
    });

  it('hands the clone the copied terms and records the pushed pages\u2019 uses', async () => {
    jobWith({
      phases: { lexicon: { status: 'done' } },
      id_maps: { lexicon_terms: { [TERM.toUpperCase()]: COPY } },
    });
    clone.cloneContentRepo.mockResolvedValue({
      pushed: true,
      rewritten: 1,
      files: 3,
      copied: new Set<string>(),
      termUses: new Map([['pages/example-page', [COPY]]]),
    });

    await runTask({ importJobId: 'job-1' });

    const { links } = clone.cloneContentRepo.mock.calls[0][0];
    expect([...links.terms]).toEqual([[TERM, COPY]]);
    expect(lexiconImport.recordImportedTermUses).toHaveBeenCalledWith({
      classroomId: 'target-classroom',
      uses: [
        { pageId: importedContentId('job-1', 'page', 'page-1'), termIds: [COPY] },
        { pageId: importedContentId('job-1', 'page', 'page-2'), termIds: [] },
      ],
    });
  });

  it('a failed record is one warning in fixed text, and the pages are still copied', async () => {
    jobWith({
      phases: { lexicon: { status: 'done' } },
      id_maps: { lexicon_terms: { [TERM]: COPY } },
    });
    clone.cloneContentRepo.mockResolvedValue({
      pushed: true,
      rewritten: 1,
      files: 3,
      copied: new Set<string>(),
      termUses: new Map([['pages/example-page', [COPY]]]),
    });
    lexiconImport.recordImportedTermUses.mockRejectedValue(
      new Error('connection to db-internal.example refused')
    );

    await runTask({ importJobId: 'job-1' });

    const written = JSON.stringify(db.importJob.update.mock.calls);
    expect(written).toContain(TERM_USES_WARNING);
    expect(written).not.toContain('db-internal.example');
    expect(db.page.create).toHaveBeenCalledTimes(2);
  });

  it('drops every mark when the lexicon is not copied, even with no target slug', async () => {
    jobWith({ phases: { lexicon: { status: 'skipped' } }, id_maps: {} });
    db.classroom.findMany.mockResolvedValue([{ id: 'source-classroom', slug: 'source-class' }]);

    await runTask({ importJobId: 'job-1' });

    const { links } = clone.cloneContentRepo.mock.calls[0][0];
    expect(links.terms.size).toBe(0);
    // No link is built without the target's slug: only the marks are rewritten.
    expect(links.targetSlug).toBe('');
    expect(links.pages.size).toBe(0);
    expect(links.slides.size).toBe(0);
    expect(lexiconImport.recordImportedTermUses).not.toHaveBeenCalled();
  });

  it('leaves the marks alone for a job made before the lexicon phase', async () => {
    await runTask({ importJobId: 'job-1' });
    expect(clone.cloneContentRepo.mock.calls[0][0].links).not.toHaveProperty('terms');
    expect(lexiconImport.recordImportedTermUses).not.toHaveBeenCalled();
  });
});

describe('importTermMap', () => {
  const phases = (lexicon?: { status: string }) =>
    ({ phases: lexicon ? { lexicon } : {} }) as unknown as Parameters<typeof importTermMap>[0];
  it('is undefined without the phase, empty when skipped, the copies otherwise', () => {
    expect(importTermMap(phases())).toBeUndefined();
    expect(importTermMap(phases({ status: 'skipped' }))?.size).toBe(0);
    expect([
      ...importTermMap({
        ...phases({ status: 'done' }),
        id_maps: { lexicon_terms: { AB: 'x' } },
      })!,
    ]).toEqual([['ab', 'x']]);
  });
});
