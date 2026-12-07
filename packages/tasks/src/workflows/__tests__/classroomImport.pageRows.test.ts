/**
 * Unit tests for importPageRows' warn-vs-throw split.
 *
 * Focus: a page-row insert that fails is normally a warning and a skip — that
 * is what lets an import survive one bad page. A unique violation on the page
 * SLUG must not be. `createWithUniquePageSlug` already absorbs every 23505 it
 * can act on and exhausts into PAGE_SLUG_UNAVAILABLE, so a raw P2002 on
 * [classroom_id, slug] reaching this catch means the allocator's premise is
 * broken — most plausibly this code running against a database whose unique
 * index predates it. Warning would drop a page per collision and still finish
 * the job COMPLETED, which the retry endpoint refuses to replay: the instructor
 * is left with a silently incomplete classroom and no way back. Throwing fails
 * the phase (maxAttempts is 1) and keeps the job retryable.
 *
 * `@trigger.dev/sdk`, `@classmoji/database`, `@classmoji/services` and the
 * clone helper are mocked — no network, no DB. `@classmoji/services/import-
 * progress` is deliberately REAL: it is a pure module with no imports of its
 * own, and `importedSourceIds` is what decides which rows are skipped on
 * resume.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  contentAllowance: vi.fn(),
  createWithUniquePageSlug: vi.fn(),
  // Rest-typed so the `(...a: unknown[])` forwarder below typechecks. Never
  // actually called here — every fixture has a null header_image_url.
  rewriteContentUrls: vi.fn((...a: unknown[]) => a[0]),
  pageFindMany: vi.fn(),
  pageCreate: vi.fn(),
  pageFindUnique: vi.fn(),
}));

// `task()` normally returns a wrapped trigger handle; return the config itself,
// the same shim email.test.ts uses.
vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));

// The real plan-limit rule and wording (pinned in the services' planLimits.test.ts),
// so this test cannot drift from them; only the per-classroom count is mocked.
vi.mock('@classmoji/services', async () => {
  const actual = await vi.importActual<
    typeof import('../../../../services/src/classmoji/planLimits.ts')
  >('../../../../services/src/classmoji/planLimits.ts');
  // The real uuid v5, so the planned ids are the ones the task derives.
  const { uuidV5 } = await vi.importActual<
    typeof import('../../../../services/src/media/uuidV5.ts')
  >('../../../../services/src/media/uuidV5.ts');
  return {
    ClassmojiService: {
      media: { uuidV5 },
      page: {
        createWithUniquePageSlug: (...a: unknown[]) => mocks.createWithUniquePageSlug(...a),
        // A minimal but FAITHFUL stand-in: the point of the guard is that it is
        // not a bare `code === 'P2002'` test — `pages` carries a second composite
        // unique, on [classroom_id, title] — so a stub that ignored meta.target
        // would let the duplicate-title case below throw and the test would pass
        // for the wrong reason. The real discriminator (and its three meta.target
        // shapes) is pinned in services' page.service.test.ts.
        isPageSlugConflict: (error: unknown) => {
          if (!error || typeof error !== 'object') return false;
          if ((error as { code?: unknown }).code !== 'P2002') return false;
          const target = (error as { meta?: { target?: unknown } }).meta?.target;
          const tokens = (Array.isArray(target) ? target : []).map(t => String(t).toLowerCase());
          return [...tokens].sort().join(',') === 'classroom_id,slug';
        },
      },
      contentImport: { rewriteContentUrls: (...a: unknown[]) => mocks.rewriteContentUrls(...a) },
      contentManifest: { saveManifest: vi.fn() },
      planLimits: {
        contentAllowance: (...a: unknown[]) => mocks.contentAllowance(...a),
        skippedOverLimitText: actual.skippedOverLimitText,
      },
    },
    describeTokenMintError: vi.fn(),
    getGitProvider: vi.fn(),
  };
});

vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { importPageRows, planPageRows } = await import('../classroomImport.ts');
const { importedContentId } = await import('../../helpers/importContentPlan.ts');

type Args = Parameters<typeof importPageRows>[0];

const REPO = { orgLogin: 'uniglos', repo: 'content-cs52' };

const sourcePage = (id: string, title: string) => ({
  id,
  title,
  content_path: `pages/${title.toLowerCase().replace(/ /g, '-')}`,
  width: 'normal',
  show_in_student_menu: false,
  menu_order: 0,
  header_image_url: null,
  header_image_position: null,
});

/** Prisma's shape for a unique violation, as the guard reads it. */
const p2002 = (target: string[]) =>
  Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target } });

/**
 * Stand-in for the private ProgressWriter. Only the four members the row loop
 * touches; `progress.id_maps` is what `importedSourceIds` reads for resume.
 */
function makeWriter() {
  const warnings: string[] = [];
  const idMaps: Record<string, string> = {};
  return {
    warnings,
    idMaps,
    progress: { phases: {}, id_maps: {} },
    patch: vi.fn(),
    mergeIdMaps: vi.fn((maps: { pages?: Record<string, string> }) =>
      Object.assign(idMaps, maps.pages ?? {})
    ),
    addWarnings: vi.fn((added: readonly string[]) => warnings.push(...added)),
  };
}

const prisma = {
  page: {
    findMany: (...a: unknown[]) => mocks.pageFindMany(...a),
    create: (...a: unknown[]) => mocks.pageCreate(...a),
    findUnique: (...a: unknown[]) => mocks.pageFindUnique(...a),
  },
};

const job = {
  id: 'job-1',
  classroom_id: 'target-class',
  source_classroom_id: 'source-class',
  requested_by: 'user-1',
};

const run = (writer: ReturnType<typeof makeWriter>) =>
  importPageRows({
    prisma: prisma as unknown as Args['prisma'],
    job: job as unknown as Args['job'],
    writer: writer as unknown as Args['writer'],
    source: REPO,
    target: REPO,
  });

beforeEach(() => {
  vi.clearAllMocks();
  // Default: a Pro target, no limit.
  mocks.contentAllowance.mockResolvedValue({ limit: null, used: 0, remaining: null });
  mocks.pageFindMany.mockResolvedValue([
    sourcePage('src-1', 'Lab 1'),
    sourcePage('src-2', 'Lab 2'),
  ]);
  // Default: the allocator behaves, handing the write its first candidate.
  mocks.createWithUniquePageSlug.mockImplementation(
    (title: string, write: (slug: string | null) => Promise<unknown>) =>
      write(title.toLowerCase().replace(/ /g, '-'))
  );
  mocks.pageCreate.mockImplementation(async () => ({ id: 'new-page' }));
  // Default: no row holds a planned id, so a unique violation is never adopted.
  mocks.pageFindUnique.mockResolvedValue(null);
});

describe('importPageRows', () => {
  it('creates a row per source page when nothing collides', async () => {
    const writer = makeWriter();
    await expect(run(writer)).resolves.toBe(2);
    expect(writer.warnings).toEqual([]);
  });

  it("copies every page into a class past the Free plan's page limit, warning nothing (#1127)", async () => {
    // A Free target with room for one more: both pages still come across. The
    // limit refuses only what is created afterwards; the finished import says
    // so (FREE_PLAN_COPY_NOTE, `freePlanNoteDue`).
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 9, remaining: 1 });
    const writer = makeWriter();

    await expect(run(writer)).resolves.toBe(2);

    // The plan reads no allowance at all.
    expect(mocks.contentAllowance).not.toHaveBeenCalled();
    expect(Object.keys(writer.idMaps)).toEqual(['src-1', 'src-2']);
    expect(writer.warnings).toEqual([]);
  });

  it('rethrows a slug P2002 rather than warning the page away', async () => {
    // Injected at the allocator boundary on purpose: the real walker can never
    // let a slug P2002 through (it absorbs them per candidate and exhausts into
    // PAGE_SLUG_UNAVAILABLE, which is not a P2002). A raw one here is exactly
    // the "index predates the code" shape being guarded.
    mocks.createWithUniquePageSlug.mockRejectedValue(p2002(['classroom_id', 'slug']));
    const writer = makeWriter();

    await expect(run(writer)).rejects.toMatchObject({ code: 'P2002' });

    // Stopped dead on the first page: nothing mapped, nothing warned, and the
    // trailing addWarnings flush never ran — so the phase cannot be marked done.
    expect(mocks.createWithUniquePageSlug).toHaveBeenCalledTimes(1);
    expect(writer.mergeIdMaps).not.toHaveBeenCalled();
    expect(writer.addWarnings).not.toHaveBeenCalled();
  });

  it('still warns for the OTHER composite unique on pages — a duplicate title', async () => {
    // The trap a bare `code === 'P2002'` test falls into. A colliding title is
    // an ordinary per-item failure: warn, skip, keep importing.
    mocks.createWithUniquePageSlug
      .mockImplementationOnce(() => Promise.reject(p2002(['classroom_id', 'title'])))
      .mockImplementationOnce((_t: string, write: (s: string | null) => Promise<unknown>) =>
        write('lab-2')
      );
    const writer = makeWriter();

    await expect(run(writer)).resolves.toBe(1);
    expect(writer.warnings).toEqual(['pages: DB row failed for "Lab 1": Unique constraint failed']);
  });

  it('still warns for an insert failure that is not a unique violation at all', async () => {
    mocks.pageCreate
      .mockImplementationOnce(() => Promise.reject(new Error('connection reset')))
      .mockImplementationOnce(async () => ({ id: 'new-page-2' }));
    const writer = makeWriter();

    await expect(run(writer)).resolves.toBe(1);
    expect(writer.warnings).toEqual(['pages: DB row failed for "Lab 1": connection reset']);
    expect(writer.idMaps).toEqual({ 'src-2': 'new-page-2' });
  });

  it('skips rows an earlier attempt already imported (resume), without warning about them', async () => {
    const writer = makeWriter();
    writer.progress.id_maps = { pages: { 'src-1': 'already-there' } } as never;

    await expect(run(writer)).resolves.toBe(1);
    expect(mocks.createWithUniquePageSlug).toHaveBeenCalledTimes(1);
    expect(writer.warnings).toEqual([]);
  });
});

/**
 * `header_image_url` is the one reference that does NOT live in the pushed
 * tree, so the clone's own rewrite pass never sees it. Without the copied-path
 * set and the residual counter reaching this column, a header image that a
 * chained import left pointing two repos back stayed pointing there — the tree
 * repaired, the row not.
 */
describe('importPageRows: header_image_url rewriting', () => {
  const withHeader = { ...sourcePage('src-1', 'Lab 1'), header_image_url: 'pages/lab-1/hero.png' };

  beforeEach(() => {
    mocks.pageFindMany.mockResolvedValue([withHeader]);
  });

  it('hands the rewriter the clone’s copied set and a residual counter', async () => {
    const writer = makeWriter();
    const copied = new Set(['pages/lab-1/hero.png']);

    await importPageRows({
      prisma: prisma as unknown as Args['prisma'],
      job: job as unknown as Args['job'],
      writer: writer as unknown as Args['writer'],
      source: REPO,
      target: REPO,
      copied,
    });

    const [ref, ctx] = mocks.rewriteContentUrls.mock.calls[0] as [
      string,
      { targetHasPath?: (p: string) => boolean; onUncopiedRef?: (r: string) => void },
    ];
    expect(ref).toBe('pages/lab-1/hero.png');
    // The SAME answer the clone gated its file rewrites on, not a fresh guess.
    expect(ctx.targetHasPath?.('pages/lab-1/hero.png')).toBe(true);
    expect(ctx.targetHasPath?.('pages/lab-9/gone.png')).toBe(false);
    expect(typeof ctx.onUncopiedRef).toBe('function');
  });

  it('reports uncopied header references ONCE, not once per page', async () => {
    mocks.pageFindMany.mockResolvedValue([
      withHeader,
      { ...sourcePage('src-2', 'Lab 2'), header_image_url: 'pages/lab-2/hero.png' },
    ]);
    // Stand in for the real rewriter leaving a chained reference alone.
    mocks.rewriteContentUrls.mockImplementation((...a: unknown[]) => {
      (a[1] as { onUncopiedRef?: (r: string) => void }).onUncopiedRef?.('ref');
      return a[0];
    });
    const writer = makeWriter();

    await importPageRows({
      prisma: prisma as unknown as Args['prisma'],
      job: job as unknown as Args['job'],
      writer: writer as unknown as Args['writer'],
      source: REPO,
      target: REPO,
      copied: new Set<string>(),
    });

    const residual = writer.warnings.filter(w => w.includes('header image reference'));
    expect(residual).toHaveLength(1);
    expect(residual[0]).toContain('left 2 header image reference(s)');
  });

  it('omits the predicate entirely when no copied set is given', async () => {
    // No set means the caller cannot say what the copy carries, and the
    // rewriter must then do no chained rewriting at all rather than guess.
    const writer = makeWriter();
    await run(writer);

    const [, ctx] = mocks.rewriteContentUrls.mock.calls[0] as [string, { targetHasPath?: unknown }];
    expect(ctx.targetHasPath).toBeUndefined();
  });
});

/**
 * A cover can be a media object (`media://{id}`), which the pushed tree does
 * not carry. The content phase's media copy copies it into the target before
 * the row is written, and the rewriter repoints it through the same copy — or
 * leaves it as it was when the copy could not be made.
 */
describe('importPageRows: a media cover', () => {
  const OLD = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const NEW = '44444444-4444-4444-8444-444444444444';

  it('copies the covers of the pages it is about to write, then repoints them', async () => {
    mocks.pageFindMany.mockResolvedValue([
      { ...sourcePage('src-1', 'Lab 1'), header_image_url: `media://${OLD}` },
      { ...sourcePage('src-2', 'Lab 2'), header_image_url: `media://${OLD}` },
    ]);
    mocks.rewriteContentUrls.mockImplementation((...a: unknown[]) => {
      const [text, ctx] = a as [string, { rewriteMedia?: (t: string) => string }];
      return ctx.rewriteMedia ? ctx.rewriteMedia(text) : text;
    });
    const order: string[] = [];
    const media = {
      prepare: vi.fn(async () => {
        order.push('prepare');
      }),
      rewrite: (text: string) => text.replace(OLD, NEW),
      copyObject: vi.fn(),
    };
    mocks.pageCreate.mockImplementation(async () => {
      order.push('create');
      return { id: 'new-page' };
    });
    const writer = makeWriter();
    // Resume: src-2 already exists, so its cover is not copied again.
    writer.progress.id_maps = { pages: { 'src-2': 'already-there' } } as never;

    await expect(
      importPageRows({
        prisma: prisma as unknown as Args['prisma'],
        job: job as unknown as Args['job'],
        writer: writer as unknown as Args['writer'],
        source: REPO,
        target: REPO,
        media,
      })
    ).resolves.toBe(1);

    expect(order).toEqual(['prepare', 'create']);
    expect(media.prepare).toHaveBeenCalledWith([`media://${OLD}`]);
    expect(mocks.pageCreate.mock.calls[0][0].data.header_image_url).toBe(`media://${NEW}`);
  });
});

/**
 * The ids are decided before the clone (so the pushed content can link to
 * them) by ONE planner, and the row loop creates exactly those rows with
 * exactly those ids.
 */
describe('importPageRows: planned ids', () => {
  const planned = (sourceId: string) => importedContentId('job-1', 'page', sourceId);
  /** The `data` every `page.create` was called with, in order. */
  const createdRows = () =>
    mocks.pageCreate.mock.calls.map(([args]) => (args as { data: Record<string, unknown> }).data);

  beforeEach(() => {
    // The row echoes the id it was created with, as Postgres does.
    mocks.pageCreate.mockImplementation(async ({ data }: { data: { id: string } }) => ({
      id: data.id,
    }));
  });

  it('derives a stable id per job and source page', () => {
    expect(planned('src-1')).toBe(importedContentId('job-1', 'page', 'src-1'));
    expect(planned('src-1')).not.toBe(planned('src-2'));
    expect(planned('src-1')).not.toBe(importedContentId('job-2', 'page', 'src-1'));
    expect(planned('src-1')).not.toBe(importedContentId('job-1', 'slide', 'src-1'));
    expect(planned('src-1')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it('creates each row with its planned id and records that pair', async () => {
    const writer = makeWriter();
    await expect(run(writer)).resolves.toBe(2);
    expect(createdRows().map(row => row.id)).toEqual([planned('src-1'), planned('src-2')]);
    expect(writer.idMaps).toEqual({ 'src-1': planned('src-1'), 'src-2': planned('src-2') });
  });

  it('the plan and the rows agree: every page is planned, whatever the plan', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 9, remaining: 1 });
    const writer = makeWriter();

    const plan = await planPageRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect([...plan.ids]).toEqual([
      ['src-1', planned('src-1')],
      ['src-2', planned('src-2')],
    ]);
    expect(plan.overLimit).toBe(0);

    // Handed the plan, the loop re-plans nothing and creates exactly it.
    mocks.pageFindMany.mockClear();
    mocks.contentAllowance.mockClear();
    await expect(
      importPageRows({
        prisma: prisma as unknown as Args['prisma'],
        job: job as unknown as Args['job'],
        writer: writer as unknown as Args['writer'],
        source: REPO,
        target: REPO,
        plan,
      })
    ).resolves.toBe(2);
    expect(mocks.pageFindMany).not.toHaveBeenCalled();
    expect(mocks.contentAllowance).not.toHaveBeenCalled();
    expect(Object.entries(writer.idMaps)).toEqual([...plan.ids]);
    expect(writer.warnings).toEqual([]);

    // Without a plan it plans the same way itself.
    const fresh = makeWriter();
    mocks.pageCreate.mockClear();
    await expect(run(fresh)).resolves.toBe(2);
    expect(Object.entries(fresh.idMaps)).toEqual([...plan.ids]);
  });

  it('an id an earlier attempt recorded wins over the derived one', async () => {
    const writer = makeWriter();
    writer.progress.id_maps = { pages: { 'src-1': 'recorded-id' } } as never;

    const plan = await planPageRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect(plan.ids.get('src-1')).toBe('recorded-id');
    expect(plan.ids.get('src-2')).toBe(planned('src-2'));

    await expect(run(writer)).resolves.toBe(1);
    expect(createdRows().map(row => row.id)).toEqual([planned('src-2')]);
  });

  describe('a unique violation on the planned id (an earlier attempt’s row)', () => {
    const pkey = () =>
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { driverAdapterError: { cause: { constraint: { index: 'pages_pkey' } } } },
      });

    it('adopts the row when it is in the target classroom at the same content path', async () => {
      mocks.pageCreate.mockImplementationOnce(() => Promise.reject(pkey()));
      mocks.pageFindUnique.mockResolvedValueOnce({
        classroom_id: 'target-class',
        content_path: 'pages/lab-1',
      });
      const writer = makeWriter();

      await expect(run(writer)).resolves.toBe(2);
      expect(mocks.pageFindUnique).toHaveBeenCalledWith({
        where: { id: planned('src-1') },
        select: { classroom_id: true, content_path: true },
      });
      expect(writer.idMaps).toEqual({ 'src-1': planned('src-1'), 'src-2': planned('src-2') });
      expect(writer.warnings).toEqual([]);
    });

    it.each([
      ['another classroom', { classroom_id: 'other-class', content_path: 'pages/lab-1' }],
      ['another content path', { classroom_id: 'target-class', content_path: 'pages/lab-9' }],
      ['no row at that id (a title clash)', null],
    ])('fails like any insert when the row is in %s', async (_label, existing) => {
      mocks.pageCreate.mockImplementationOnce(() => Promise.reject(pkey()));
      mocks.pageFindUnique.mockResolvedValueOnce(existing);
      const writer = makeWriter();

      await expect(run(writer)).resolves.toBe(1);
      expect(writer.idMaps).toEqual({ 'src-2': planned('src-2') });
      expect(writer.warnings).toEqual([
        'pages: DB row failed for "Lab 1": Unique constraint failed',
      ]);
    });

    it('never adopts on an error that is not a unique violation', async () => {
      mocks.pageCreate.mockImplementationOnce(() => Promise.reject(new Error('connection reset')));
      mocks.pageFindUnique.mockResolvedValue({
        classroom_id: 'target-class',
        content_path: 'pages/lab-1',
      });
      const writer = makeWriter();

      await expect(run(writer)).resolves.toBe(1);
      expect(mocks.pageFindUnique).not.toHaveBeenCalled();
      expect(writer.warnings).toEqual(['pages: DB row failed for "Lab 1": connection reset']);
    });
  });
});

/**
 * A retry after a crash that came before the id pairs were saved: the rows
 * exist but `id_maps` does not name them. They must be found and recorded, not
 * planned again (a second insert under the same derived id).
 */
describe('importPageRows: a retry after a crash before id_maps was saved', () => {
  const planned = (sourceId: string) => importedContentId('job-1', 'page', sourceId);
  const eight = Array.from({ length: 8 }, (_, i) => sourcePage(`src-${i + 1}`, `Lab ${i + 1}`));

  it('records all 8 earlier rows, creates nothing and warns about nothing (even on Free, 2 left)', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 8, remaining: 2 });
    mocks.pageFindMany.mockImplementation(async (args: { where: { id?: { in: string[] } } }) => {
      if (!args.where.id) return eight;
      // The target's rows at those ids, at the copy's content paths.
      return eight
        .filter(page => args.where.id!.in.includes(planned(page.id)))
        .map(page => ({ id: planned(page.id), content_path: page.content_path }));
    });
    const writer = makeWriter();

    const plan = await planPageRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect(plan.recovered.size).toBe(8);
    expect(plan.planned.size).toBe(0);
    expect(plan.overLimit).toBe(0);
    expect([...plan.ids.values()]).toEqual(eight.map(page => planned(page.id)));
    // The lookup is scoped to the TARGET classroom.
    expect(mocks.pageFindMany).toHaveBeenCalledWith({
      where: { classroom_id: 'target-class', id: { in: eight.map(page => planned(page.id)) } },
      select: { id: true, content_path: true },
    });

    await expect(run(writer)).resolves.toBe(8);
    expect(mocks.pageCreate).not.toHaveBeenCalled();
    expect(writer.idMaps).toEqual(Object.fromEntries(eight.map(p => [p.id, planned(p.id)])));
    expect(writer.warnings).toEqual([]);
  });

  it('does not take a row at another content path', async () => {
    mocks.pageFindMany.mockImplementation(async (args: { where: { id?: { in: string[] } } }) =>
      args.where.id
        ? [{ id: planned('src-1'), content_path: 'pages/somewhere-else' }]
        : [sourcePage('src-1', 'Lab 1')]
    );
    const writer = makeWriter();
    const plan = await planPageRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect(plan.recovered.size).toBe(0);
    expect(plan.planned.get('src-1')).toBe(planned('src-1'));
  });
});
