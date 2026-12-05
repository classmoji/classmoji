/**
 * The media phase: `import-media` copies the source's media library after the
 * content, before the modules, and only for a job that carries the phase (a
 * job made before the library was copied has none; a job whose source has no
 * library, or that copies no pages or decks, has it skipped).
 *
 * The child opens the content phase's media copy again from the job row (the
 * source and target classrooms, the requester, the recorded pairs and the
 * job's id as the seed), copies the library, records each pair as it lands and
 * the files in place as `media_files`, and marks the phase done. A run that
 * reaches its time budget stops, keeps what it recorded, and fails the phase
 * so the retry continues it.
 *
 * The job row is a small in-memory store; the other children are stubbed with
 * `triggerAndWait`; the copy is a fake (the real one is tested against a real
 * database in packages/services). `@classmoji/services/import-progress` is
 * real.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

type Row = Record<string, unknown>;
let jobRow: Row | null = null;
const db = {
  importJob: {
    findUnique: vi.fn(async () => (jobRow ? structuredClone(jobRow) : null)),
    update: vi.fn(async ({ data }: { data: Row }) => {
      jobRow = { ...(jobRow ?? {}), ...structuredClone(data) };
      return { ...jobRow };
    }),
  },
  classroomMembership: { findFirst: vi.fn(async () => ({ id: 'membership-1' })) },
  quiz: { count: vi.fn(async () => 0) },
  form: { count: vi.fn(async () => 0) },
  mediaObject: { count: vi.fn(async () => 0) },
};
vi.mock('@classmoji/database', () => ({ default: () => db }));

type OpenArgs = {
  sourceClassroomId: string;
  targetClassroomId: string;
  importedBy: string;
  warn: (detail: string) => void;
  knownCopies: Record<string, string>;
  onCopied: (sourceId: string, copyId: string) => void;
  copyIdSeed: string;
};
type LibraryOptions = {
  shouldStop: () => boolean;
  onProgress: (progress: { done: number; total: number }) => void;
};
const opened: OpenArgs[] = [];
/** What the fake library pass does, given the session it was opened with. */
let libraryPass: (
  args: OpenArgs,
  options: LibraryOptions
) => Promise<{ total: number; inPlace: number; stopped: boolean; warnings: string[] }>;

const recordForActor = vi.fn(async () => ({ written: 1, missed: 0 }));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    contentImport: {
      openImportMediaCopy: (args: OpenArgs) => {
        opened.push(args);
        return { copyLibrary: (options: LibraryOptions) => libraryPass(args, options) };
      },
    },
    audit: { recordForActor, recordSystem: vi.fn() },
    subscription: { getProStateForClassroomId: async () => ({ isPro: true }) },
    planLimits: { contentAllowance: async () => ({ limit: null, used: 0 }) },
  },
  describeTokenMintError: vi.fn(),
  getGitProvider: vi.fn(),
}));
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { buildInitialProgress, withIdMaps } = await import('@classmoji/services/import-progress');
const {
  classroomImportTask,
  copyMediaLibrary,
  importContentRepoTask,
  importContentTask,
  importMediaTask,
  importModulesTask,
  importLinksTask,
  MEDIA_LIBRARY_BUDGET_MS,
} = await import('../classroomImport.ts');

const runOrchestrator = (payload: unknown) =>
  (classroomImportTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);
const runMedia = (payload: { importJobId: string }) =>
  (importMediaTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);

const order: string[] = [];
const step = (name: string) =>
  vi.fn(async () => {
    order.push(name);
    return { ok: true };
  });
const steps = {
  contentRepo: step('content-repo'),
  content: step('content'),
  media: step('media'),
  modules: step('modules'),
  links: step('links'),
};
const stub = (task: unknown, fn: unknown) =>
  ((task as { triggerAndWait: unknown }).triggerAndWait = fn);
stub(importContentRepoTask, steps.contentRepo);
stub(importContentTask, steps.content);
stub(importMediaTask, steps.media);
stub(importModulesTask, steps.modules);
stub(importLinksTask, steps.links);

const ACTOR = { userId: 'owner-1', role: 'OWNER', tool: 'web:classroom.import' };

const jobWith = (progress: unknown): Row => ({
  id: 'job-1',
  classroom_id: 'target',
  source_classroom_id: 'source',
  requested_by: 'owner-1',
  status: 'PENDING',
  phase: null,
  selections: { content: { pages: true, modules: true } },
  progress,
  warnings: [],
  error: null,
});

const progressOf = () =>
  jobRow?.progress as {
    phases: Record<string, { status: string; done?: number; total?: number }>;
    id_maps?: { media?: Record<string, string> };
    counts?: Record<string, number>;
  };

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  opened.length = 0;
  libraryPass = async () => ({ total: 0, inPlace: 0, stopped: false, warnings: [] });
});

describe('classroom-import: the media phase in the plan', () => {
  it('runs after the content and before the modules, for a job that carries the phase', async () => {
    jobRow = jobWith(
      buildInitialProgress({ pages: true, media: true, modules: true, links: true }, { media: 3 })
    );
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content', 'media', 'modules', 'links']);
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it('is not planned when the phase is skipped (no pages or decks, or no library)', async () => {
    jobRow = jobWith(buildInitialProgress({ modules: true }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['modules']);
    expect(steps.media).not.toHaveBeenCalled();

    order.length = 0;
    jobRow = jobWith(buildInitialProgress({ pages: true, modules: true }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content', 'modules']);
  });

  it('is never planned for a job made before the library was copied, which completes as before', async () => {
    const progress = buildInitialProgress({ pages: true, modules: true });
    const { media: _media, ...phases } = progress.phases;
    jobRow = jobWith({ ...progress, phases });
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content', 'modules']);
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it('runs on resume even when the content chips are done, and is skipped once it is', async () => {
    const selected = { pages: true, slides: true, media: true, modules: true };
    const progress = buildInitialProgress(selected);
    progress.phases.pages = { status: 'done', done: 1, total: 1 };
    progress.phases.slides = { status: 'done', done: 1, total: 1 };
    jobRow = jobWith(progress);
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['media', 'modules']);

    order.length = 0;
    const finished = buildInitialProgress(selected);
    finished.phases.pages = { status: 'done', done: 1, total: 1 };
    finished.phases.slides = { status: 'done', done: 1, total: 1 };
    finished.phases.media = { status: 'done', done: 2, total: 2 };
    jobRow = jobWith(finished);
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['modules']);
  });

  it('a failure fails the job in `media`, leaves the later phases pending, and the finished row says so', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true, media: true, modules: true }));
    steps.media.mockImplementationOnce(async () => ({ ok: false, error: new Error('stopped') }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(jobRow).toMatchObject({ status: 'FAILED', phase: 'media', error: 'stopped' });
    expect(progressOf().phases.media.status).toBe('failed');
    expect(progressOf().phases.modules.status).toBe('pending');
    expect(steps.modules).not.toHaveBeenCalled();
    const [, row] = recordForActor.mock.calls[0] as unknown as [unknown, Row];
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'media' });
  });
});

describe('import-media: the child', () => {
  it("opens the content phase's copy from the job row and records what it copies", async () => {
    const seeded = withIdMaps(
      buildInitialProgress({ pages: true, media: true }, { media: 3 }),
      { media: { 'src-ref': 'copy-ref' } }
    );
    jobRow = {
      ...jobWith(seeded),
      // A content warning, and what an earlier attempt of this phase said.
      warnings: [
        'media: Skipped image "chart.png": full',
        'media library: 3 files (…) not copied: full',
        'modules: something',
      ],
    };
    libraryPass = async (args, options) => {
      options.onProgress({ done: 1, total: 3 });
      args.onCopied('src-a', 'copy-a');
      options.onProgress({ done: 2, total: 3 });
      return {
        total: 3,
        inPlace: 2,
        stopped: false,
        warnings: ['document "big.pdf" not copied: full'],
      };
    };

    await expect(runMedia({ importJobId: 'job-1' })).resolves.toEqual({ total: 3, inPlace: 2 });

    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      sourceClassroomId: 'source',
      targetClassroomId: 'target',
      importedBy: 'owner-1',
      knownCopies: { 'src-ref': 'copy-ref' },
      copyIdSeed: 'job-1',
    });
    const progress = progressOf();
    // The chip reads the files in place, as the summary does.
    expect(progress.phases.media).toEqual({ status: 'done', done: 2, total: 3 });
    expect(progress.id_maps?.media).toEqual({ 'src-ref': 'copy-ref', 'src-a': 'copy-a' });
    expect(progress.counts?.media_files).toBe(2);
    // This run's summary in place of the earlier attempt's; the rest kept.
    expect(jobRow?.warnings).toEqual([
      'media: Skipped image "chart.png": full',
      'media library: document "big.pdf" not copied: full',
      'modules: something',
    ]);
  });

  it('three attempts in a row leave one summary per reason', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true, media: true }, { media: 60 }));
    libraryPass = async () => ({
      total: 60,
      inPlace: 0,
      stopped: false,
      warnings: ['60 files (…) not copied: storage refused', '1 file not copied: full'],
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await runMedia({ importJobId: 'job-1' });
    }
    expect(jobRow?.warnings).toEqual([
      'media library: 60 files (…) not copied: storage refused',
      'media library: 1 file not copied: full',
    ]);
  });

  it('stops well inside its own time limit', () => {
    const maxDuration = (importMediaTask as unknown as { maxDuration: number }).maxDuration;
    expect(MEDIA_LIBRARY_BUDGET_MS).toBeLessThan(maxDuration * 1000);
    // Room for the last copy started before the budget ran out (one 2 GB file).
    expect(maxDuration * 1000 - MEDIA_LIBRARY_BUDGET_MS).toBeGreaterThanOrEqual(5 * 60 * 1000);
  });

  it('stops at its budget: keeps what it recorded, and fails so the retry continues', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true, media: true }, { media: 5 }));
    let clock = 1_000;
    libraryPass = async (args, options) => {
      expect(options.shouldStop()).toBe(false);
      args.onCopied('src-a', 'copy-a');
      clock = 1_000 + MEDIA_LIBRARY_BUDGET_MS;
      expect(options.shouldStop()).toBe(true);
      return { total: 5, inPlace: 1, stopped: true, warnings: ['x not copied: full'] };
    };
    const writer = {
      progress: jobRow.progress,
      patch: vi.fn(),
      mergeCounts: vi.fn(),
      mergeIdMaps: vi.fn(),
      addWarnings: vi.fn(),
      setMediaLibraryWarnings: vi.fn(),
      flush: vi.fn(async () => {}),
    };

    await expect(
      copyMediaLibrary({
        job: jobRow as never,
        writer,
        deadline: 1_000 + MEDIA_LIBRARY_BUDGET_MS,
        now: () => clock,
      })
    ).rejects.toThrow('Copied 1 of 5 media files. Retry the import to copy the rest.');
    expect(writer.mergeIdMaps).toHaveBeenCalledWith({ media: { 'src-a': 'copy-a' } });
    expect(writer.mergeCounts).toHaveBeenCalledWith({ media_files: 1 });
    // A stopped run's summaries replace the earlier ones too.
    expect(writer.setMediaLibraryWarnings).toHaveBeenCalledWith(['x not copied: full']);
    // Never marked done; flushed before the throw.
    expect(writer.patch).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }));
    expect(writer.flush).toHaveBeenCalled();
  });

  it('a stopped run, through the task: the pairs reach the row and the run fails', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true, media: true }, { media: 2 }));
    libraryPass = async args => {
      args.onCopied('src-a', 'copy-a');
      return { total: 2, inPlace: 1, stopped: true, warnings: [] };
    };
    await expect(runMedia({ importJobId: 'job-1' })).rejects.toThrow('Copied 1 of 2 media files');
    expect(progressOf().id_maps?.media).toEqual({ 'src-a': 'copy-a' });
    expect(progressOf().phases.media.status).toBe('running');
  });

  it('a failed read of the library fails the run, with the pairs already recorded on the row', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true, media: true }, { media: 2 }));
    libraryPass = async args => {
      args.onCopied('src-a', 'copy-a');
      throw new Error('database went away');
    };
    await expect(runMedia({ importJobId: 'job-1' })).rejects.toThrow('database went away');
    expect(progressOf().id_maps?.media).toEqual({ 'src-a': 'copy-a' });
  });
});
