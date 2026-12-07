/**
 * The links phase: `import-links` runs last, after modules, and only for a job
 * that carries the phase. A job made before links were copied has none: the
 * orchestrator never plans it and finishes the job as before (whichever of the
 * web app and the worker was deployed first). The child hands the service
 * every id map on the job (`calendar_events` included) and saves the counts it
 * answers, the links in place; a failure fails the job in `links`, and the
 * finished row says so. It also puts each copied module's assignments back
 * in the source's order, from the job's module, repository, quiz and form maps.
 *
 * The job row is a small in-memory store; the other children are stubbed with
 * `triggerAndWait`. `@classmoji/services/import-progress` is real.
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
    findUnique: vi.fn(async () => (jobRow ? { ...jobRow } : null)),
    update: vi.fn(async ({ data }: { data: Row }) => {
      jobRow = { ...(jobRow ?? {}), ...data };
      return { ...jobRow };
    }),
  },
  classroomMembership: { findFirst: vi.fn(async () => ({ id: 'membership-1' })) },
  quiz: { count: vi.fn(async () => 0) },
  form: { count: vi.fn(async () => 0) },
  mediaObject: { count: vi.fn(async () => 0) },
};
vi.mock('@classmoji/database', () => ({ default: () => db }));

const copyImportLinks = vi.fn();
const placeStartPage = vi.fn(async () => true);
const orderImportedModuleAssignments = vi.fn(async () => ({ modules: 0, assignments: 0 }));
const saveManifest = vi.fn(async (_classroomId: string) => true);
const recordForActor = vi.fn(async () => ({ written: 1, missed: 0 }));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    importLinks: {
      copyImportLinks: (...a: unknown[]) => copyImportLinks(...a),
      placeStartPage: (...a: unknown[]) => placeStartPage(...(a as [])),
      orderImportedModuleAssignments: (...a: unknown[]) =>
        orderImportedModuleAssignments(...(a as [])),
    },
    contentManifest: { saveManifest: (id: string) => saveManifest(id) },
    audit: { recordForActor, recordSystem: vi.fn() },
    subscription: { getProStateForClassroomId: async () => ({ isPro: true }) },
    planLimits: { contentAllowance: async () => ({ limit: null, used: 0 }) },
  },
  describeTokenMintError: vi.fn(),
  getGitProvider: vi.fn(),
}));
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { buildInitialProgress, withCounts, withIdMaps } =
  await import('@classmoji/services/import-progress');
const { classroomImportTask, importModulesTask, importLinksTask } =
  await import('../classroomImport.ts');

const runOrchestrator = (payload: unknown) =>
  (classroomImportTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);
const runLinks = (payload: { importJobId: string }) =>
  (importLinksTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);

const order: string[] = [];
const modulesStep = vi.fn(async () => {
  order.push('modules');
  return { ok: true };
});
const linksStep = vi.fn(async () => {
  order.push('links');
  return { ok: true };
});
(importModulesTask as unknown as { triggerAndWait: unknown }).triggerAndWait = modulesStep;
(importLinksTask as unknown as { triggerAndWait: unknown }).triggerAndWait = linksStep;

const ACTOR = { userId: 'owner-1', role: 'OWNER', tool: 'web:classroom.import' };

const jobWith = (progress: unknown): Row => ({
  id: 'job-1',
  classroom_id: 'target',
  source_classroom_id: 'source',
  requested_by: 'owner-1',
  status: 'PENDING',
  phase: null,
  selections: { content: { modules: true } },
  progress,
  warnings: [],
  error: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
});

describe('classroom-import: the links phase in the plan', () => {
  it('runs last, after modules, for a job that carries the phase', async () => {
    jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['modules', 'links']);
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it("keeps the start page's source page on the row through the run's own writes", async () => {
    jobRow = jobWith({
      ...buildInitialProgress({ modules: true, links: true }),
      start_page_source_id: 'p-src',
    });
    let seenByLinks: unknown;
    linksStep.mockImplementationOnce(async () => {
      seenByLinks = (jobRow?.progress as { start_page_source_id?: string }).start_page_source_id;
      return { ok: true };
    });
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(seenByLinks).toBe('p-src');
    expect((jobRow?.progress as { start_page_source_id?: string }).start_page_source_id).toBe(
      'p-src'
    );
  });

  it("keeps the links child's ordering record through the job's FAILED and COMPLETED writes", async () => {
    for (const outcome of [{ ok: false, error: new Error('links away') }, { ok: true }] as const) {
      jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
      // The child records the ordering on the row, then succeeds or fails.
      linksStep.mockImplementationOnce(async () => {
        jobRow = {
          ...jobRow,
          progress: { ...(jobRow?.progress as object), modules_ordered: true },
        };
        return outcome;
      });
      await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
      expect(jobRow?.status).toBe(outcome.ok ? 'COMPLETED' : 'FAILED');
      expect((jobRow?.progress as { modules_ordered?: boolean }).modules_ordered).toBe(true);
    }
  });

  it('is never planned for a job made before links were copied, which completes as before', async () => {
    const progress = buildInitialProgress({ modules: true });
    const { links: _links, ...phases } = progress.phases;
    jobRow = jobWith({ ...progress, phases });
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual(['modules']);
    expect(linksStep).not.toHaveBeenCalled();
    expect(jobRow?.status).toBe('COMPLETED');
  });

  it('is not planned when the phase is skipped', async () => {
    jobRow = jobWith(buildInitialProgress({ modules: true }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(linksStep).not.toHaveBeenCalled();
  });

  it('is skipped on resume once done', async () => {
    jobRow = jobWith(
      buildInitialProgress({ modules: true, links: true }) as unknown as Record<string, unknown>
    );
    const progress = jobRow.progress as { phases: Record<string, unknown> };
    progress.phases.modules = { status: 'done' };
    progress.phases.links = { status: 'done' };
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(order).toEqual([]);
  });

  it('a failure fails the job in `links`, and the finished row says so', async () => {
    jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
    linksStep.mockImplementationOnce(async () => ({ ok: false, error: new Error('db away') }));
    await runOrchestrator({ importJobId: 'job-1', auditActor: ACTOR });
    expect(jobRow).toMatchObject({ status: 'FAILED', phase: 'links' });
    const progress = jobRow?.progress as { phases: { links: { status: string } } } | undefined;
    expect(progress?.phases.links.status).toBe('failed');
    const [, row] = recordForActor.mock.calls[0] as unknown as [unknown, Row];
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'links' });
  });
});

describe('import-links: the child', () => {
  it('hands the service every id map on the job and saves the links in place', async () => {
    jobRow = jobWith(
      withIdMaps(buildInitialProgress({ modules: true, links: true }), {
        repositories: { r: 'r2' },
        quizzes: { q: 'q2' },
        pages: { p: 'p2' },
        slides: { s: 's2' },
        forms: { f: 'f2' },
        calendar_events: { e: 'e2' },
        modules: { m: 'm2' },
      })
    );
    copyImportLinks.mockResolvedValue({
      content_links: 5,
      placed_links: 3,
      calendar_links: 2,
      left_out: 1,
    });

    await runLinks({ importJobId: 'job-1' });

    expect(copyImportLinks).toHaveBeenCalledWith({
      sourceClassroomId: 'source',
      targetClassroomId: 'target',
      idMaps: {
        repositories: { r: 'r2' },
        quizzes: { q: 'q2' },
        pages: { p: 'p2' },
        slides: { s: 's2' },
        forms: { f: 'f2' },
        calendar_events: { e: 'e2' },
      },
    });
    const progress = jobRow?.progress as {
      phases: { links: { status: string } };
      counts: Record<string, number>;
    };
    expect(progress.phases.links.status).toBe('done');
    expect(progress.counts).toMatchObject({ content_links: 5, calendar_links: 2 });
    // Left out by design is not a warning.
    expect(jobRow?.warnings).toEqual([]);
    // Pages and decks were placed on coursework: the manifest is rebuilt.
    expect(saveManifest).toHaveBeenCalledWith('target');
  });

  it('leaves the manifest alone when nothing was placed (quiz material and calendar links only)', async () => {
    jobRow = jobWith(buildInitialProgress({ links: true }));
    copyImportLinks.mockResolvedValue({
      content_links: 2,
      placed_links: 0,
      calendar_links: 4,
      left_out: 0,
    });
    await runLinks({ importJobId: 'job-1' });
    expect(saveManifest).not.toHaveBeenCalled();
  });

  describe('a manifest that cannot be rebuilt is a warning, never a failed phase', () => {
    const rebuild = async () => {
      jobRow = jobWith(buildInitialProgress({ links: true }));
      copyImportLinks.mockResolvedValue({
        content_links: 1,
        placed_links: 1,
        calendar_links: 0,
        left_out: 0,
      });
      await runLinks({ importJobId: 'job-1' });
      const progress = jobRow?.progress as { phases: { links: { status: string } } } | undefined;
      expect(progress?.phases.links.status).toBe('done');
    };

    it('when the push fails, which saveManifest answers with false', async () => {
      saveManifest.mockResolvedValueOnce(false);
      await rebuild();
      expect(jobRow?.warnings).toEqual(['manifest: failed to refresh target manifest']);
    });

    it('when it throws', async () => {
      saveManifest.mockRejectedValueOnce(new Error('github away'));
      await rebuild();
      expect(jobRow?.warnings).toEqual([
        'manifest: failed to refresh target manifest: github away',
      ]);
    });

    it('and no warning when it lands', async () => {
      await rebuild();
      expect(jobRow?.warnings).toEqual([]);
    });
  });

  it("replaces the request's seeded link counts with the links in place, never adds to them", async () => {
    // The create request copied 2 calendar links itself and seeded them.
    jobRow = jobWith(
      withCounts(buildInitialProgress({ links: true }), { content_links: 0, calendar_links: 2 })
    );
    copyImportLinks.mockResolvedValue({
      content_links: 3,
      placed_links: 0,
      calendar_links: 6,
      left_out: 0,
    });
    await runLinks({ importJobId: 'job-1' });
    const progress = jobRow?.progress as { counts: Record<string, number> };
    expect(progress.counts).toMatchObject({ content_links: 3, calendar_links: 6 });
  });

  it("points the start page at the page's copy when the job carries the source page", async () => {
    jobRow = jobWith({
      ...withIdMaps(buildInitialProgress({ pages: true, links: true }), {
        pages: { 'p-src': 'p-copy' },
      }),
      start_page_source_id: 'p-src',
    });
    copyImportLinks.mockResolvedValue({
      content_links: 0,
      placed_links: 0,
      calendar_links: 0,
      left_out: 0,
    });
    await runLinks({ importJobId: 'job-1' });
    expect(placeStartPage).toHaveBeenCalledWith({
      targetClassroomId: 'target',
      sourcePageId: 'p-src',
      pages: { 'p-src': 'p-copy' },
    });
  });

  it('leaves the start page alone when the job carries none', async () => {
    jobRow = jobWith(buildInitialProgress({ links: true }));
    copyImportLinks.mockResolvedValue({
      content_links: 0,
      placed_links: 0,
      calendar_links: 0,
      left_out: 0,
    });
    await runLinks({ importJobId: 'job-1' });
    expect(placeStartPage).not.toHaveBeenCalled();
  });

  it("orders each copied module's assignments from the job's maps, after the links", async () => {
    jobRow = jobWith(
      withIdMaps(buildInitialProgress({ modules: true, links: true }), {
        repositories: { r: 'r2' },
        quizzes: { q: 'q2' },
        pages: { p: 'p2' },
        forms: { f: 'f2' },
        calendar_events: { e: 'e2' },
        modules: { m: 'm2' },
      })
    );
    const calls: string[] = [];
    copyImportLinks.mockImplementationOnce(async () => {
      calls.push('links');
      return { content_links: 0, placed_links: 0, calendar_links: 0, left_out: 0 };
    });
    orderImportedModuleAssignments.mockImplementationOnce(async () => {
      calls.push('order');
      return { modules: 1, assignments: 3 };
    });
    await runLinks({ importJobId: 'job-1' });
    expect(calls).toEqual(['links', 'order']);
    expect(orderImportedModuleAssignments).toHaveBeenCalledWith({
      sourceClassroomId: 'source',
      targetClassroomId: 'target',
      idMaps: {
        modules: { m: 'm2' },
        repositories: { r: 'r2' },
        quizzes: { q: 'q2' },
        forms: { f: 'f2' },
      },
    });
    // No count of its own: the counts are the links'.
    const progress = jobRow?.progress as { counts: Record<string, number> };
    expect(Object.keys(progress.counts ?? {}).sort()).toEqual(['calendar_links', 'content_links']);
  });

  describe('the link copy, the ordering and the start page never skip one another', () => {
    const withStartPage = () =>
      jobWith({
        ...withCounts(
          withIdMaps(buildInitialProgress({ pages: true, links: true }), {
            pages: { 'p-src': 'p-copy' },
          }),
          { content_links: 1, calendar_links: 2 }
        ),
        start_page_source_id: 'p-src',
      });
    const phase = () =>
      (jobRow?.progress as { phases: { links: { status: string } } }).phases.links.status;
    const counts = () => (jobRow?.progress as { counts: Record<string, number> }).counts;

    it('a failed link copy still orders and sets the start page, then fails the phase', async () => {
      jobRow = withStartPage();
      copyImportLinks.mockRejectedValueOnce(new Error('links away'));
      await expect(runLinks({ importJobId: 'job-1' })).rejects.toThrow('links away');
      expect(orderImportedModuleAssignments).toHaveBeenCalledTimes(1);
      expect(placeStartPage).toHaveBeenCalledTimes(1);
      // Failed, so the job can be retried (a COMPLETED one cannot); no warning
      // to go stale once a retry copies them.
      expect(jobRow?.warnings).toEqual([]);
      expect(phase()).not.toBe('done');
      // The counts the create request seeded stay.
      expect(counts()).toMatchObject({ content_links: 1, calendar_links: 2 });
      expect(saveManifest).not.toHaveBeenCalled();
    });

    it('a failed start page still copies the links, and warns; the phase is done', async () => {
      jobRow = withStartPage();
      copyImportLinks.mockResolvedValue({
        content_links: 4,
        placed_links: 0,
        calendar_links: 5,
        left_out: 0,
      });
      placeStartPage.mockRejectedValueOnce(new Error('settings away'));
      await runLinks({ importJobId: 'job-1' });
      expect(copyImportLinks).toHaveBeenCalledTimes(1);
      expect(jobRow?.warnings).toEqual(['start page: failed to set the start page: settings away']);
      expect(phase()).toBe('done');
      expect(counts()).toMatchObject({ content_links: 4, calendar_links: 5 });
    });

    it('both failing: the phase fails on the links, with no start-page warning its retry would leave stale', async () => {
      jobRow = withStartPage();
      copyImportLinks.mockRejectedValueOnce(new Error('links away'));
      placeStartPage.mockRejectedValueOnce(new Error('settings away'));
      await expect(runLinks({ importJobId: 'job-1' })).rejects.toThrow('links away');
      expect(placeStartPage).toHaveBeenCalledTimes(1);
      expect(jobRow?.warnings).toEqual([]);
    });

    it('a failed ordering is a warning: the links are copied, the start page set, the phase done', async () => {
      jobRow = withStartPage();
      copyImportLinks.mockResolvedValue({
        content_links: 3,
        placed_links: 0,
        calendar_links: 0,
        left_out: 0,
      });
      orderImportedModuleAssignments.mockRejectedValueOnce(new Error('db away'));
      await runLinks({ importJobId: 'job-1' });
      expect(copyImportLinks).toHaveBeenCalledTimes(1);
      expect(placeStartPage).toHaveBeenCalledTimes(1);
      expect(jobRow?.warnings).toEqual([
        "Some modules' assignments could not be put in the source class's order.",
      ]);
      expect(phase()).toBe('done');
      expect(counts()).toMatchObject({ content_links: 3 });
    });

    it('a failed ordering beside a failed link copy: the phase fails on the links, no warning', async () => {
      jobRow = withStartPage();
      copyImportLinks.mockRejectedValueOnce(new Error('links away'));
      orderImportedModuleAssignments.mockRejectedValueOnce(new Error('db away'));
      await expect(runLinks({ importJobId: 'job-1' })).rejects.toThrow('links away');
      expect(jobRow?.warnings).toEqual([]);
    });
  });

  describe('orders the copied modules once per import (`modules_ordered`)', () => {
    const ordered = () => (jobRow?.progress as { modules_ordered?: boolean }).modules_ordered;
    const LINKS = { content_links: 0, placed_links: 0, calendar_links: 0, left_out: 0 };

    it('records it after a successful ordering', async () => {
      jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
      copyImportLinks.mockResolvedValue(LINKS);
      await runLinks({ importJobId: 'job-1' });
      expect(orderImportedModuleAssignments).toHaveBeenCalledTimes(1);
      expect(ordered()).toBe(true);
    });

    it('saves it on the row before the start-page step runs', async () => {
      jobRow = jobWith({
        ...buildInitialProgress({ pages: true, links: true }),
        start_page_source_id: 'p-src',
      });
      copyImportLinks.mockResolvedValue(LINKS);
      let storedWhenStartPage: unknown;
      placeStartPage.mockImplementationOnce(async () => {
        // What the row holds now, not what the writer holds in memory.
        storedWhenStartPage = (jobRow?.progress as { modules_ordered?: boolean }).modules_ordered;
        throw new Error('settings away');
      });
      await runLinks({ importJobId: 'job-1' });
      expect(storedWhenStartPage).toBe(true);
    });

    it('records nothing when the ordering throws', async () => {
      jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
      copyImportLinks.mockResolvedValue(LINKS);
      orderImportedModuleAssignments.mockRejectedValueOnce(new Error('db away'));
      await runLinks({ importJobId: 'job-1' });
      expect(ordered()).toBeUndefined();
    });

    it('records it even when the link copy then fails the phase', async () => {
      jobRow = jobWith(buildInitialProgress({ modules: true, links: true }));
      copyImportLinks.mockRejectedValueOnce(new Error('links away'));
      await expect(runLinks({ importJobId: 'job-1' })).rejects.toThrow('links away');
      expect(ordered()).toBe(true);
    });

    it('skips the ordering when an earlier run recorded it (a retry)', async () => {
      jobRow = jobWith({
        ...buildInitialProgress({ modules: true, links: true }),
        modules_ordered: true,
      });
      copyImportLinks.mockResolvedValue(LINKS);
      await runLinks({ importJobId: 'job-1' });
      expect(orderImportedModuleAssignments).not.toHaveBeenCalled();
      expect(copyImportLinks).toHaveBeenCalledTimes(1);
      expect(ordered()).toBe(true);
    });
  });

  it('reads a job with no maps as empty ones', async () => {
    jobRow = jobWith(buildInitialProgress({ links: true }));
    copyImportLinks.mockResolvedValue({
      content_links: 0,
      placed_links: 0,
      calendar_links: 0,
      left_out: 0,
    });
    await runLinks({ importJobId: 'job-1' });
    expect(copyImportLinks.mock.calls[0][0]).toMatchObject({
      idMaps: { pages: {}, slides: {}, calendar_events: {} },
    });
    expect(orderImportedModuleAssignments.mock.calls[0]).toEqual([
      {
        sourceClassroomId: 'source',
        targetClassroomId: 'target',
        idMaps: { modules: {}, repositories: {}, quizzes: {}, forms: {} },
      },
    ]);
  });
});
