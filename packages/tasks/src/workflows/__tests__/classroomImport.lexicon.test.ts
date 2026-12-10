/**
 * The lexicon phase: `import-lexicon` copies the source's terms before the
 * content (whose pushed pages name the copies), only for a job that carries
 * the phase (a job made before the lexicon was copied has none; one that did
 * not ask for it has it skipped). The child records the term map and count,
 * warns for terms past the cap, and the modules phase then fills in the
 * modules the copied terms could not have yet.
 *
 * The job row is a small in-memory store; the other children are stubbed with
 * `triggerAndWait`; the lexicon service is a fake (the real one is tested
 * against a real database in packages/services). `@classmoji/services/
 * import-progress` is real.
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

const lexiconImport = vi.hoisted(() => ({
  copyTermsForImport: vi.fn(),
  placeImportedTermModules: vi.fn(async () => 0),
}));
const importModules = vi.hoisted(() => vi.fn());
const recordForActor = vi.fn(async () => ({ written: 1, missed: 0 }));
vi.mock('@classmoji/services', async () => {
  const { uuidV5 } = await vi.importActual<
    typeof import('../../../../services/src/media/uuidV5.ts')
  >('../../../../services/src/media/uuidV5.ts');
  return {
    ClassmojiService: {
      media: { uuidV5 },
      lexiconImport,
      classroomConfigImport: { importModules },
      audit: { recordForActor, recordSystem: vi.fn() },
      subscription: { getProStateForClassroomId: async () => ({ isPro: true }) },
      planLimits: { contentAllowance: async () => ({ limit: null, used: 0 }) },
    },
    describeTokenMintError: vi.fn(),
    getGitProvider: vi.fn(),
  };
});
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { buildInitialProgress, withIdMaps } = await import('@classmoji/services/import-progress');
const {
  classroomImportTask,
  importContentRepoTask,
  importContentTask,
  importLexiconTask,
  importModulesTask,
  importLinksTask,
  TERM_MODULES_WARNING,
} = await import('../classroomImport.ts');
const { importedContentId } = await import('../../helpers/importContentPlan.ts');

const run = (task: unknown, payload: unknown) =>
  (task as { run: (p: unknown) => Promise<unknown> }).run(payload);

const order: string[] = [];
const step = (name: string) =>
  vi.fn(async () => {
    order.push(name);
    return { ok: true };
  });
const steps = {
  contentRepo: step('content-repo'),
  lexicon: step('lexicon'),
  content: step('content'),
  modules: step('modules'),
  links: step('links'),
};
const stub = (task: unknown, fn: unknown) =>
  ((task as { triggerAndWait: unknown }).triggerAndWait = fn);
stub(importContentRepoTask, steps.contentRepo);
stub(importLexiconTask, steps.lexicon);
stub(importContentTask, steps.content);
stub(importModulesTask, steps.modules);
stub(importLinksTask, steps.links);

const ACTOR = { userId: 'owner-1', role: 'OWNER', tool: 'web:classroom.import' };

const jobWith = (
  progress: unknown,
  content: Record<string, boolean> = { pages: true, modules: true, lexicon: true }
): Row => ({
  id: 'job-1',
  classroom_id: 'target',
  source_classroom_id: 'source',
  requested_by: 'owner-1',
  status: 'PENDING',
  phase: null,
  selections: { content },
  progress,
  warnings: [],
  error: null,
});

const progressOf = () =>
  jobRow?.progress as {
    phases: Record<string, { status: string; summary?: string }>;
    id_maps?: { lexicon_terms?: Record<string, string>; modules?: Record<string, string> };
    counts?: Record<string, number>;
  };

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
});

describe('classroom-import: the lexicon phase in the plan', () => {
  it('runs before the content, for a job that carries the phase', async () => {
    jobRow = jobWith(buildInitialProgress({ lexicon: true, pages: true, modules: true }));
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'lexicon', 'content', 'modules']);
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it('runs alone when it is all the job asked for', async () => {
    jobRow = jobWith(buildInitialProgress({ lexicon: true }), { lexicon: true });
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['lexicon']);
  });

  it('is not planned when skipped, nor for a job made before it existed', async () => {
    jobRow = jobWith(buildInitialProgress({ pages: true }), { pages: true });
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content']);

    order.length = 0;
    const progress = buildInitialProgress({ pages: true });
    const { lexicon: _lexicon, ...phases } = progress.phases;
    jobRow = jobWith({ ...progress, phases }, { pages: true });
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content']);
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it('is skipped on resume once done', async () => {
    const progress = buildInitialProgress({ lexicon: true, pages: true });
    progress.phases.lexicon = { status: 'done', summary: '2 terms' };
    jobRow = jobWith(progress, { pages: true, lexicon: true });
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['content-repo', 'content']);
  });

  it('a failure fails the job in `lexicon`, before any content', async () => {
    jobRow = jobWith(buildInitialProgress({ lexicon: true, pages: true }));
    steps.lexicon.mockImplementationOnce(async () => ({ ok: false, error: new Error('blip') }));
    await run(classroomImportTask, { importJobId: 'job-1', auditActor: ACTOR });
    expect(jobRow).toMatchObject({ status: 'FAILED', phase: 'lexicon', error: 'blip' });
    expect(progressOf().phases.lexicon.status).toBe('failed');
    expect(progressOf().phases.pages.status).toBe('pending');
    expect(steps.content).not.toHaveBeenCalled();
    const [, row] = recordForActor.mock.calls[0] as unknown as [unknown, Row];
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'lexicon' });
  });
});

describe('import-lexicon: the child', () => {
  it('copies with derived ids and the known maps, and records the map, count and summary', async () => {
    const seeded = withIdMaps(buildInitialProgress({ lexicon: true }), {
      modules: { 'module-src': 'module-copy' },
      lexicon_terms: { 'term-earlier': 'copy-earlier' },
    });
    jobRow = jobWith(seeded);
    lexiconImport.copyTermsForImport.mockResolvedValue({
      idMap: { 'term-earlier': 'copy-earlier', 'term-new': 'copy-new' },
      created: 1,
      adopted: 0,
      overLimit: 2,
    });

    await run(importLexiconTask, { importJobId: 'job-1' });

    const [args] = lexiconImport.copyTermsForImport.mock.calls[0];
    expect(args).toMatchObject({
      sourceClassroomId: 'source',
      targetClassroomId: 'target',
      importedBy: 'owner-1',
      known: { 'term-earlier': 'copy-earlier' },
      modules: { 'module-src': 'module-copy' },
    });
    expect(args.deriveId('term-new')).toBe(importedContentId('job-1', 'term', 'term-new'));
    expect(progressOf().id_maps?.lexicon_terms).toEqual({
      'term-earlier': 'copy-earlier',
      'term-new': 'copy-new',
    });
    expect(progressOf().counts?.lexicon_terms).toBe(2);
    expect(progressOf().phases.lexicon).toEqual({ status: 'done', summary: '2 terms' });
    expect(jobRow?.warnings).toEqual([
      'lexicon: 2 terms not copied — a class lexicon holds at most 500 terms',
    ]);
  });
});

describe('import-modules: the copied terms’ modules', () => {
  const summary = {
    id_maps: { modules: { 'm-2': 'm-2-copy' } },
    quizzes: 0,
    modules: 1,
    items: 0,
    skipped_items: 0,
  };

  it('fills them in from every copied module once the modules exist', async () => {
    jobRow = jobWith(
      withIdMaps(buildInitialProgress({ modules: true }), {
        modules: { 'm-1': 'm-1-copy' },
        lexicon_terms: { 't-1': 'c-1' },
      })
    );
    importModules.mockResolvedValue(summary);
    await run(importModulesTask, { importJobId: 'job-1' });
    const [args] = lexiconImport.placeImportedTermModules.mock.calls[0] as unknown as [
      {
        modules: Record<string, string>;
        terms: Record<string, string>;
        deriveId: (id: string) => string;
      },
    ];
    expect(args).toMatchObject({
      sourceClassroomId: 'source',
      targetClassroomId: 'target',
      terms: { 't-1': 'c-1' },
      modules: { 'm-1': 'm-1-copy', 'm-2': 'm-2-copy' },
    });
    expect(args.deriveId('t-1')).toBe(importedContentId('job-1', 'term', 't-1'));
  });

  it('a failed fill-in is one warning in fixed text, and the modules phase still finishes', async () => {
    jobRow = jobWith(
      withIdMaps(buildInitialProgress({ modules: true }), {
        modules: { 'm-1': 'm-1-copy' },
        lexicon_terms: { 't-1': 'c-1' },
      })
    );
    importModules.mockResolvedValue(summary);
    lexiconImport.placeImportedTermModules.mockRejectedValueOnce(
      new Error('connection to db-internal.example refused')
    );

    await run(importModulesTask, { importJobId: 'job-1' });

    expect(jobRow?.warnings).toEqual([TERM_MODULES_WARNING]);
    expect(progressOf().phases.modules).toMatchObject({ status: 'done' });
    expect(progressOf().id_maps?.modules).toEqual({ 'm-1': 'm-1-copy', 'm-2': 'm-2-copy' });
  });

  it('does nothing for a job that copied no terms', async () => {
    jobRow = jobWith(buildInitialProgress({ modules: true }));
    importModules.mockResolvedValue(summary);
    await run(importModulesTask, { importJobId: 'job-1' });
    expect(lexiconImport.placeImportedTermModules).not.toHaveBeenCalled();
  });
});
