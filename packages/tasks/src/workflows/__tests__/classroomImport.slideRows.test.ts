/**
 * The clone-based import's slide rows, once a slide is not always a deck.
 *
 * This is the SECOND class-to-class import path — the one that copies the whole
 * content repository with one git clone and one force-push, rather than reading
 * it file by file (`contentImport.importClassroomContent` is the other, and has
 * its own tests). Both create the target's rows, and both have to carry what a
 * non-deck slide is actually made of: a row written with only the columns a
 * deck uses lands every FILE and LINK slide as an empty DECK — a slide that
 * opens on a blank reveal.js frame, with the uploaded document orphaned in the
 * repo and the link gone entirely.
 *
 * The other half is the file that may not have come along. The push carries the
 * tree it carries, so a FILE row whose document is not in it would name a path
 * that does not exist: a download that 404s, which is worse than a slide that
 * was never copied and said so.
 *
 * `@trigger.dev/sdk`, `@classmoji/database`, `@classmoji/services` and the
 * clone helper are mocked — no network, no DB. `@classmoji/services/import-
 * progress` is deliberately REAL, exactly as in the page-row tests: it is pure,
 * and `importedSourceIds` is what decides which rows a resume skips.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  contentAllowance: vi.fn(),
  slideFindMany: vi.fn(),
  slideCreate: vi.fn(),
  slideFindUnique: vi.fn(),
}));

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
      page: { createWithUniquePageSlug: vi.fn(), isPageSlugConflict: () => false },
      contentImport: { rewriteContentUrls: (value: unknown) => value },
      contentManifest: { saveManifest: vi.fn() },
      planLimits: {
        contentAllowance: (...a: unknown[]) => mocks.contentAllowance(...a),
        countsTowardSlideLimit: actual.countsTowardSlideLimit,
        skippedOverLimitText: actual.skippedOverLimitText,
      },
    },
    describeTokenMintError: vi.fn(),
    getGitProvider: vi.fn(),
  };
});

vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { importSlideRows, planSlideRows } = await import('../classroomImport.ts');
const { importedContentId } = await import('../../helpers/importContentPlan.ts');

type Args = Parameters<typeof importSlideRows>[0];

/** A source row as Prisma hands it over — every column the copy may need. */
const sourceSlide = (over: Record<string, unknown>) => ({
  id: 'src-1',
  title: 'Week 1',
  slug: 'week-1',
  content_path: 'slides/week-1',
  allow_team_edit: false,
  show_speaker_notes: false,
  kind: 'DECK',
  source_path: null,
  source_filename: null,
  source_mime: null,
  source_size: null,
  source_url: null,
  ...over,
});

const deck = sourceSlide({});

const file = sourceSlide({
  id: 'src-file',
  title: 'Lecture 1',
  slug: 'lecture-1',
  content_path: 'slides/lecture-1',
  kind: 'FILE',
  source_path: 'slides/lecture-1/lecture-1.pdf',
  source_filename: 'Lecture 1 — Intro.pdf',
  source_mime: 'application/pdf',
  source_size: 4_000_000,
});

const link = sourceSlide({
  id: 'src-link',
  title: 'Reading list',
  slug: 'reading-list',
  content_path: 'slides/reading-list',
  kind: 'LINK',
  source_url: 'https://example.com/reading',
});

/** The same minimal ProgressWriter stand-in the page-row tests use. */
function makeWriter() {
  const warnings: string[] = [];
  const idMaps: Record<string, string> = {};
  return {
    warnings,
    idMaps,
    progress: { phases: {}, id_maps: {} },
    patch: vi.fn(),
    mergeIdMaps: vi.fn((maps: { slides?: Record<string, string> }) =>
      Object.assign(idMaps, maps.slides ?? {})
    ),
    addWarnings: vi.fn((added: readonly string[]) => warnings.push(...added)),
  };
}

const prisma = {
  slide: {
    findMany: (...a: unknown[]) => mocks.slideFindMany(...a),
    create: (...a: unknown[]) => mocks.slideCreate(...a),
    findUnique: (...a: unknown[]) => mocks.slideFindUnique(...a),
  },
};

const job = {
  id: 'job-1',
  classroom_id: 'target-class',
  source_classroom_id: 'source-class',
  requested_by: 'user-1',
};

const run = (writer: ReturnType<typeof makeWriter>, copied?: ReadonlySet<string>) =>
  importSlideRows({
    prisma: prisma as unknown as Args['prisma'],
    job: job as unknown as Args['job'],
    writer: writer as unknown as Args['writer'],
    ...(copied ? { copied } : {}),
  });

/** The `data` every `slide.create` was called with, in order. */
const createdRows = () =>
  mocks.slideCreate.mock.calls.map(([args]) => (args as { data: Record<string, unknown> }).data);

const wholeRepo = new Set(['slides/week-1/index.html', 'slides/lecture-1/lecture-1.pdf']);

beforeEach(() => {
  vi.clearAllMocks();
  // Default: a Pro target, no limit.
  mocks.contentAllowance.mockResolvedValue({ limit: null, used: 0, remaining: null });
  mocks.slideCreate.mockImplementation(async () => ({ id: 'new-slide' }));
  // Default: no row holds a planned id, so a unique violation is never adopted.
  mocks.slideFindUnique.mockResolvedValue(null);
});

describe('importSlideRows: what each kind is made of', () => {
  it('carries kind and the source columns, verbatim', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, file, link]);
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(3);

    const rows = createdRows();
    expect(rows.map(row => row.kind)).toEqual(['DECK', 'FILE', 'LINK']);
    // The document is at the SAME path in the target: this route pushes the
    // source tree unchanged and never dedupes a slug, so nothing is remapped.
    expect(rows[1]).toMatchObject({
      content_path: 'slides/lecture-1',
      source_path: 'slides/lecture-1/lecture-1.pdf',
      source_filename: 'Lecture 1 — Intro.pdf',
      source_mime: 'application/pdf',
      source_size: 4_000_000,
    });
    expect(rows[2]).toMatchObject({ source_url: 'https://example.com/reading' });
    // A deck keeps the empty source columns a deck has always had.
    expect(rows[0]).toMatchObject({ source_path: null, source_url: null });
    expect(writer.warnings).toEqual([]);
  });

  it('imports a link slide, which has no files in the copy at all', async () => {
    mocks.slideFindMany.mockResolvedValue([link]);
    const writer = makeWriter();

    // Zero copied paths is the NORMAL state for a link, and must not read as
    // "its file is missing".
    await expect(run(writer, new Set<string>())).resolves.toBe(1);
    expect(writer.warnings).toEqual([]);
    expect(writer.idMaps).toEqual({ 'src-link': 'new-slide' });
  });
});

describe('importSlideRows: a file whose document did not come along', () => {
  it('warns and creates no row, and keeps importing everything else', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, file, link]);
    const writer = makeWriter();

    // The push carried the decks but not the document — a pruned copy, or a
    // source repo that never had it.
    await expect(run(writer, new Set(['slides/week-1/index.html']))).resolves.toBe(2);

    expect(createdRows().map(row => row.kind)).toEqual(['DECK', 'LINK']);
    expect(writer.warnings).toHaveLength(1);
    expect(writer.warnings[0]).toContain('Lecture 1');
    expect(writer.warnings[0]).toContain('slides/lecture-1/lecture-1.pdf');
    // Skipped, not failed: the phase still finishes and the other rows land.
    expect(writer.idMaps).toEqual({ 'src-1': 'new-slide', 'src-link': 'new-slide' });
  });

  it('skips a FILE row that names no document at all', async () => {
    mocks.slideFindMany.mockResolvedValue([sourceSlide({ kind: 'FILE', source_path: null })]);
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(0);
    expect(mocks.slideCreate).not.toHaveBeenCalled();
    expect(writer.warnings[0]).toContain('no path');
  });

  it('creates the row on trust when the caller cannot say what was copied', async () => {
    // No set means "unknown", not "nothing" — the alternative is dropping every
    // file slide of an import whose caller did not hand the copy over.
    mocks.slideFindMany.mockResolvedValue([file]);
    const writer = makeWriter();

    await expect(run(writer)).resolves.toBe(1);
    expect(writer.warnings).toEqual([]);
  });
});

describe('importSlideRows: the behaviour it already had', () => {
  it('warns and skips one bad insert rather than failing the phase', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, link]);
    mocks.slideCreate
      .mockImplementationOnce(() => Promise.reject(new Error('connection reset')))
      .mockImplementationOnce(async () => ({ id: 'new-link' }));
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(1);
    expect(writer.warnings).toEqual(['slides: DB row failed for "Week 1": connection reset']);
    expect(writer.idMaps).toEqual({ 'src-link': 'new-link' });
  });

  it('skips rows an earlier attempt already imported, without warning about them', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, link]);
    const writer = makeWriter();
    writer.progress.id_maps = { slides: { 'src-1': 'already-there' } } as never;

    await expect(run(writer, wholeRepo)).resolves.toBe(1);
    expect(mocks.slideCreate).toHaveBeenCalledTimes(1);
    expect(writer.warnings).toEqual([]);
  });
});

describe("importSlideRows: a free target's slide limit counts decks only", () => {
  const deck2 = sourceSlide({ id: 'src-2', title: 'Week 2', slug: 'week-2' });
  const deck3 = sourceSlide({ id: 'src-3', title: 'Week 3', slug: 'week-3' });

  it('caps the decks, oldest first, and brings every file and link regardless', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 9, remaining: 1 });
    mocks.slideFindMany.mockResolvedValue([deck, file, deck2, link, deck3]);
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(3);

    expect(mocks.contentAllowance).toHaveBeenCalledWith('target-class', 'slides');
    expect(createdRows().map(row => [row.kind, row.title])).toEqual([
      ['DECK', 'Week 1'],
      ['FILE', 'Lecture 1'],
      ['LINK', 'Reading list'],
    ]);
    expect(writer.warnings).toEqual([
      'slides: skipped 2 slide decks. Free classes can have up to 10 slide decks. ' +
        "Uploaded files and links don't count. Upgrade to Pro for unlimited slide decks.",
    ]);
  });

  it('brings files and links into a target already over the deck limit', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 14, remaining: 0 });
    mocks.slideFindMany.mockResolvedValue([deck, file, link]);
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(2);

    expect(createdRows().map(row => row.kind)).toEqual(['FILE', 'LINK']);
    expect(writer.warnings).toEqual([
      'slides: skipped 1 slide deck. Free classes can have up to 10 slide decks. ' +
        "Uploaded files and links don't count. Upgrade to Pro for unlimited slide decks.",
    ]);
  });
});

/**
 * A FILE slide whose document is in MEDIA has nothing in the pushed tree — its
 * `media_id` names the source classroom's object. The row must name the COPY
 * in the target's media, and a slide whose object could not be copied is
 * skipped and said so: a row naming the source's object downloads nothing.
 */
describe('importSlideRows: a document in media', () => {
  const OLD = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const NEW = '44444444-4444-4444-8444-444444444444';
  const inMedia = sourceSlide({
    id: 'src-media',
    title: 'Big Lecture',
    slug: 'big-lecture',
    content_path: 'slides/big-lecture',
    kind: 'FILE',
    source_path: null,
    source_filename: 'Big Lecture.pdf',
    source_mime: 'application/pdf',
    source_size: 90_000_000,
    media_id: OLD,
  });

  const withMedia = (
    writer: ReturnType<typeof makeWriter>,
    copyObject: () => Promise<unknown>,
    prepare = vi.fn()
  ) =>
    importSlideRows({
      prisma: prisma as unknown as Args['prisma'],
      job: job as unknown as Args['job'],
      writer: writer as unknown as Args['writer'],
      copied: new Set<string>(),
      media: {
        prepare,
        rewrite: (text: string) => text,
        copyObject: vi.fn(copyObject) as never,
      },
    });

  it('names the copy, although its document is not in the tree', async () => {
    mocks.slideFindMany.mockResolvedValue([inMedia]);
    const writer = makeWriter();

    const prepare = vi.fn();
    await expect(withMedia(writer, async () => NEW, prepare)).resolves.toBe(1);
    // Proven in one pass up front; the per-slide call only looks it up.
    expect(prepare).toHaveBeenCalledWith([`media://${OLD}`]);
    expect(createdRows()[0]).toMatchObject({ kind: 'FILE', media_id: NEW, source_path: null });
    expect(writer.warnings).toEqual([]);
  });

  it('skips the slide, warned, when its object could not be copied', async () => {
    mocks.slideFindMany.mockResolvedValue([inMedia, link]);
    const writer = makeWriter();

    await expect(withMedia(writer, async () => null)).resolves.toBe(1);
    expect(createdRows().map(row => row.kind)).toEqual(['LINK']);
    expect(writer.warnings).toEqual([
      'slides: skipped "Big Lecture" — its file is in media storage and could not be copied into this class',
    ]);
  });

  it('skips it too when the caller has no media copy to offer', async () => {
    mocks.slideFindMany.mockResolvedValue([inMedia]);
    const writer = makeWriter();

    await expect(run(writer, new Set<string>())).resolves.toBe(0);
    expect(writer.warnings).toHaveLength(1);
  });
});

/**
 * The slide ids are decided before the clone, by the same planner the row loop
 * reads, so the decks the pushed content links to are exactly the rows made.
 */
describe('importSlideRows: planned ids', () => {
  const planned = (sourceId: string) => importedContentId('job-1', 'slide', sourceId);
  const deck2 = sourceSlide({
    id: 'src-2',
    title: 'Week 2',
    slug: 'week-2',
    content_path: 'slides/week-2',
  });

  beforeEach(() => {
    mocks.slideCreate.mockImplementation(async ({ data }: { data: { id: string } }) => ({
      id: data.id,
    }));
  });

  it('creates each row with its planned id', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, file, link]);
    const writer = makeWriter();

    await expect(run(writer, wholeRepo)).resolves.toBe(3);
    expect(createdRows().map(row => row.id)).toEqual([
      planned('src-1'),
      planned('src-file'),
      planned('src-link'),
    ]);
    expect(writer.idMaps).toEqual({
      'src-1': planned('src-1'),
      'src-file': planned('src-file'),
      'src-link': planned('src-link'),
    });
  });

  it('the plan and the rows agree on the deck cut-off; files and links always planned', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 9, remaining: 1 });
    mocks.slideFindMany.mockResolvedValue([deck, file, deck2, link]);
    const writer = makeWriter();

    const plan = await planSlideRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect([...plan.ids.keys()]).toEqual(['src-1', 'src-file', 'src-link']);
    expect(plan.overLimit).toBe(1);

    mocks.slideFindMany.mockClear();
    await expect(
      importSlideRows({
        prisma: prisma as unknown as Args['prisma'],
        job: job as unknown as Args['job'],
        writer: writer as unknown as Args['writer'],
        copied: wholeRepo,
        plan,
      })
    ).resolves.toBe(3);
    expect(mocks.slideFindMany).not.toHaveBeenCalled();
    expect(Object.entries(writer.idMaps)).toEqual([...plan.ids]);
    expect(writer.warnings).toHaveLength(1);
  });

  it('an id an earlier attempt recorded wins over the derived one', async () => {
    mocks.slideFindMany.mockResolvedValue([deck, link]);
    const writer = makeWriter();
    writer.progress.id_maps = { slides: { 'src-1': 'recorded-id' } } as never;

    const plan = await planSlideRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect(plan.ids.get('src-1')).toBe('recorded-id');
    expect(plan.ids.get('src-link')).toBe(planned('src-link'));

    await expect(run(writer, wholeRepo)).resolves.toBe(1);
    expect(createdRows().map(row => row.id)).toEqual([planned('src-link')]);
  });

  describe('a unique violation on the planned id', () => {
    const conflict = () =>
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: ['id'] },
      });

    it('adopts the earlier attempt’s row in the target classroom at the same content path', async () => {
      mocks.slideFindMany.mockResolvedValue([deck, link]);
      mocks.slideCreate.mockImplementationOnce(() => Promise.reject(conflict()));
      mocks.slideFindUnique.mockResolvedValueOnce({
        classroom_id: 'target-class',
        content_path: 'slides/week-1',
      });
      const writer = makeWriter();

      await expect(run(writer, wholeRepo)).resolves.toBe(2);
      expect(mocks.slideFindUnique).toHaveBeenCalledWith({
        where: { id: planned('src-1') },
        select: { classroom_id: true, content_path: true },
      });
      expect(writer.idMaps).toEqual({ 'src-1': planned('src-1'), 'src-link': planned('src-link') });
      expect(writer.warnings).toEqual([]);
    });

    it.each([
      ['another classroom', { classroom_id: 'other-class', content_path: 'slides/week-1' }],
      ['another content path', { classroom_id: 'target-class', content_path: 'slides/week-9' }],
      ['no row at that id (a slug clash)', null],
    ])('fails like any insert when the row is in %s', async (_label, existing) => {
      mocks.slideFindMany.mockResolvedValue([deck, link]);
      mocks.slideCreate.mockImplementationOnce(() => Promise.reject(conflict()));
      mocks.slideFindUnique.mockResolvedValueOnce(existing);
      const writer = makeWriter();

      await expect(run(writer, wholeRepo)).resolves.toBe(1);
      expect(writer.idMaps).toEqual({ 'src-link': planned('src-link') });
      expect(writer.warnings).toEqual([
        'slides: DB row failed for "Week 1": Unique constraint failed',
      ]);
    });
  });
});

describe('importSlideRows: a retry after a crash before id_maps was saved', () => {
  const planned = (sourceId: string) => importedContentId('job-1', 'slide', sourceId);
  const eight = Array.from({ length: 8 }, (_, i) =>
    sourceSlide({
      id: `src-${i + 1}`,
      title: `Week ${i + 1}`,
      slug: `week-${i + 1}`,
      content_path: `slides/week-${i + 1}`,
    })
  );

  it('records all 8 earlier decks, creates nothing and warns about nothing (limit 10, 2 left)', async () => {
    mocks.contentAllowance.mockResolvedValue({ limit: 10, used: 8, remaining: 2 });
    mocks.slideFindMany.mockImplementation(async (args: { where: { id?: { in: string[] } } }) => {
      if (!args.where.id) return eight;
      return eight
        .filter(slide => args.where.id!.in.includes(planned(slide.id)))
        .map(slide => ({ id: planned(slide.id), content_path: slide.content_path }));
    });
    const writer = makeWriter();

    const plan = await planSlideRows(
      prisma as unknown as Args['prisma'],
      job,
      writer.progress as never
    );
    expect(plan.recovered.size).toBe(8);
    expect(plan.overLimit).toBe(0);
    expect(mocks.slideFindMany).toHaveBeenCalledWith({
      where: { classroom_id: 'target-class', id: { in: eight.map(s => planned(s.id)) } },
      select: { id: true, content_path: true },
    });

    await expect(run(writer, wholeRepo)).resolves.toBe(8);
    expect(mocks.slideCreate).not.toHaveBeenCalled();
    expect(writer.idMaps).toEqual(Object.fromEntries(eight.map(s => [s.id, planned(s.id)])));
    expect(writer.warnings).toEqual([]);
  });
});
