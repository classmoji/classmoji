/**
 * The orchestrator's one audit row per attempt: when the job reaches a final
 * state (COMPLETED, COMPLETED with item warnings, FAILED in a phase, FAILED
 * before any phase), `classroom-import` writes IMPORT_JOB / UPDATE on the job,
 * `event: 'import_finished'`, in the classroom imported INTO, for the
 * payload's actor, or as the system when the payload names no one. Counts
 * and codes only: no warning or error text. Never in the source classroom.
 *
 * The job row is a small in-memory store (reads answer its current state,
 * updates merge into it); the child phases are stubbed with `triggerAndWait`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

type Row = Record<string, unknown>;
let jobRow: Row | null = null;
let failUpdates = false;
const db = {
  importJob: {
    findUnique: vi.fn(async () => (jobRow ? { ...jobRow } : null)),
    update: vi.fn(async ({ data }: { data: Row }) => {
      if (failUpdates) throw new Error('database away');
      jobRow = { ...(jobRow ?? {}), ...data };
      return { ...jobRow };
    }),
  },
  classroomMembership: { findFirst: vi.fn() },
  // What the destination holds, for the Free-plan note's look at the class.
  quiz: { count: vi.fn(async (_args: unknown) => 0) },
  form: { count: vi.fn(async (_args: unknown) => 0) },
  mediaObject: { count: vi.fn(async (_args: unknown) => 0) },
};
vi.mock('@classmoji/database', () => ({ default: () => db }));

const recordForActor = vi.fn(async () => ({ written: 1, missed: 0 }));
const recordSystem = vi.fn(async () => ({ written: true }));
const proState = vi.fn();
const contentAllowance = vi.fn();
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    audit: { recordForActor, recordSystem },
    subscription: { getProStateForClassroomId: (...a: unknown[]) => proState(...a) },
    planLimits: { contentAllowance: (...a: unknown[]) => contentAllowance(...a) },
  },
}));
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());

const { API_KEYS_STRIPPED_NOTE, FREE_PLAN_COPY_NOTE } =
  await import('@classmoji/services/import-progress');
const { CLASSROOM_IMPORT_TASK_ID } = await import('@classmoji/services/classroom-import-contract');
const workflows = await import('../classroomImport.ts');
const { classroomImportTask, importModulesTask } = workflows;

const run = (payload: unknown) =>
  (classroomImportTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);
const modulesStep = vi.fn();
(importModulesTask as unknown as { triggerAndWait: unknown }).triggerAndWait = modulesStep;

const DESTINATION = 'classroom-new';
const SOURCE = 'classroom-old';
const ACTOR = { userId: 'owner-1', role: 'OWNER', tool: 'web:classroom.import' };

const skipped = { status: 'skipped' };
const freshJob = (overrides: Row = {}): Row => ({
  id: 'job-1',
  classroom_id: DESTINATION,
  source_classroom_id: SOURCE,
  requested_by: 'owner-1',
  status: 'PENDING',
  phase: null,
  selections: { content: { modules: true } },
  progress: {
    phases: {
      config: { status: 'done' },
      repositories: { status: 'done', done: 2, total: 2 },
      templates: skipped,
      pages: skipped,
      slides: skipped,
      modules: { status: 'pending' },
    },
    counts: { repositories: 2, assignments: 5, quizzes: 1, settings: true, grade_mappings: 3 },
  },
  warnings: [],
  error: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  failUpdates = false;
  jobRow = freshJob();
  // A Pro destination unless a test says otherwise: no limit, no note.
  proState.mockResolvedValue({ isPro: true });
  contentAllowance.mockResolvedValue({ limit: null, used: 0, remaining: null });
  db.classroomMembership.findFirst.mockResolvedValue({ id: 'membership-1' });
  modulesStep.mockImplementation(async () => {
    // The modules phase adds its own count, as the child does.
    const progress = jobRow!.progress as { counts: Row };
    jobRow = { ...jobRow, progress: { ...progress, counts: { ...progress.counts, modules: 4 } } };
    return { ok: true };
  });
});

const COUNTS = {
  settings: true,
  repositories: 2,
  assignments: 5,
  quizzes: 1,
  forms: 0,
  grade_mappings: 3,
  calendar_events: 0,
  pages: 0,
  slides: 0,
  lexicon_terms: 0,
  media_files: 0,
  modules: 4,
  duplicated_templates: 0,
  content_links: 0,
  calendar_links: 0,
};

/** The one row the run wrote for its actor. */
const actorRow = () => {
  expect(recordForActor).toHaveBeenCalledTimes(1);
  expect(recordSystem).not.toHaveBeenCalled();
  return recordForActor.mock.calls[0] as unknown as [unknown, Row];
};

describe('classroom-import: the task', () => {
  it('is registered under the id the service starts it by', () => {
    expect((classroomImportTask as unknown as { id: string }).id).toBe(CLASSROOM_IMPORT_TASK_ID);
    expect(CLASSROOM_IMPORT_TASK_ID).toBe('classroom-import');
  });
});

describe('classroom-import: the row of a finished attempt', () => {
  it('completed: one row for the actor, in the destination, with the counts', async () => {
    await run({ importJobId: 'job-1', auditActor: ACTOR });

    const [actor, row] = actorRow();
    expect(actor).toEqual(ACTOR);
    expect(row).toEqual({
      classroomId: DESTINATION,
      resourceType: 'IMPORT_JOB',
      resourceId: 'job-1',
      action: 'UPDATE',
      data: {
        event: 'import_finished',
        status: 'completed',
        source_classroom_id: SOURCE,
        counts: COUNTS,
        warnings: 0,
        notes: 0,
      },
    });
  });

  it('partial: completed with item warnings, counted, never their text', async () => {
    jobRow = freshJob({ warnings: ['modules: 2 items could not be remapped', 'page "Secret"'] });

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'partial', warnings: 2 });
    expect(JSON.stringify(row)).not.toContain('Secret');
  });

  it('a note alone (the API keys were not copied) leaves a complete import completed', async () => {
    jobRow = freshJob({ warnings: [API_KEYS_STRIPPED_NOTE] });

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'completed', warnings: 1, notes: 1 });
  });

  it('failed in a phase: the phase name, no error text', async () => {
    modulesStep.mockResolvedValue({ ok: false, error: new Error('token ghp_secret refused') });

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(jobRow).toMatchObject({ status: 'FAILED', phase: 'modules' });
    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'modules' });
    expect(JSON.stringify(row)).not.toContain('ghp_secret');
  });

  it('failed before any phase (source access lost): failed_phase start, and the run still fails', async () => {
    db.classroomMembership.findFirst.mockResolvedValue(null);

    await expect(run({ importJobId: 'job-1', auditActor: ACTOR })).rejects.toThrow(
      'no longer has access'
    );

    expect(modulesStep).not.toHaveBeenCalled();
    const [, row] = actorRow();
    expect(row.classroomId).toBe(DESTINATION);
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'start' });
    expect(JSON.stringify(row)).not.toContain('no longer has access');
  });

  it.each([
    ['repositories that are not a list', { repositories: { id: 'repo-1' } }],
    ['a repository id that is not text', { repositories: [{ id: 7 }] }],
    ['content that is a list', { content: ['modules'] }],
  ])(
    'stored selections holding %s: FAILED before any phase, and the run still fails',
    async (_label, selections) => {
      jobRow = freshJob({ selections });

      await expect(run({ importJobId: 'job-1', auditActor: ACTOR })).rejects.toThrow(
        'selections of an unexpected shape'
      );

      expect(modulesStep).not.toHaveBeenCalled();
      expect(db.classroomMembership.findFirst).not.toHaveBeenCalled();
      expect(jobRow).toMatchObject({ status: 'FAILED' });
      const [, row] = actorRow();
      expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'start' });
    }
  );

  it('a stored switch that is not a boolean: FAILED before any phase, not a phase left pending', async () => {
    jobRow = freshJob({ selections: { content: { modules: 'yes' } } });

    await expect(run({ importJobId: 'job-1', auditActor: ACTOR })).rejects.toThrow(
      'selections of an unexpected shape'
    );

    expect(modulesStep).not.toHaveBeenCalled();
    expect(jobRow).toMatchObject({ status: 'FAILED' });
    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'failed', failed_phase: 'start' });
  });

  it('a stored switch that is false runs no phase, and the job completes', async () => {
    jobRow = freshJob({ selections: { content: { modules: false } } });

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(modulesStep).not.toHaveBeenCalled();
    expect(jobRow).toMatchObject({ status: 'COMPLETED' });
  });

  it('without an actor (an older payload): one system row under the task id, with the requester', async () => {
    await run({ importJobId: 'job-1' });

    expect(recordForActor).not.toHaveBeenCalled();
    expect(recordSystem).toHaveBeenCalledTimes(1);
    expect(recordSystem).toHaveBeenCalledWith({
      classroomId: DESTINATION,
      resourceType: 'IMPORT_JOB',
      resourceId: 'job-1',
      action: 'UPDATE',
      source: 'classroom-import',
      data: {
        event: 'import_finished',
        status: 'completed',
        source_classroom_id: SOURCE,
        counts: COUNTS,
        warnings: 0,
        notes: 0,
        requested_by: 'owner-1',
      },
    });
  });

  it('an actor that does not parse is no actor: a system row, not a row for a made-up person', async () => {
    await run({ importJobId: 'job-1', auditActor: { userId: 'x', role: 'ROOT', tool: 't' } });

    expect(recordForActor).not.toHaveBeenCalled();
    expect(recordSystem).toHaveBeenCalledTimes(1);
  });

  it('never writes in the source classroom', async () => {
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    modulesStep.mockResolvedValue({ ok: false, error: new Error('x') });
    jobRow = freshJob();
    await run({ importJobId: 'job-1' });

    const classrooms = [
      ...recordForActor.mock.calls.map(c => (c as unknown as [unknown, Row])[1].classroomId),
      ...recordSystem.mock.calls.map(c => (c as unknown as [Row])[0].classroomId),
    ];
    expect(classrooms).toEqual([DESTINATION, DESTINATION]);
  });

  it('a retry that finishes writes its own row, for the person retrying', async () => {
    modulesStep.mockResolvedValueOnce({ ok: false, error: new Error('x') });
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    // The retry endpoint put the failed phase back to pending.
    const progress = jobRow!.progress as { phases: Row };
    jobRow = {
      ...jobRow,
      status: 'PENDING',
      progress: { ...progress, phases: { ...progress.phases, modules: { status: 'pending' } } },
    };
    const retrier = { userId: 'owner-2', role: 'OWNER', tool: 'web:import_job.retry' };
    await run({ importJobId: 'job-1', auditActor: retrier });

    expect(recordForActor).toHaveBeenCalledTimes(2);
    const [first, second] = recordForActor.mock.calls as unknown as Array<[unknown, Row]>;
    expect(first[0]).toEqual(ACTOR);
    expect(first[1].data).toMatchObject({ status: 'failed', failed_phase: 'modules' });
    expect(second[0]).toEqual(retrier);
    expect(second[1].data).toMatchObject({ status: 'completed' });
  });

  it('no row when the final state could not be saved', async () => {
    db.classroomMembership.findFirst.mockResolvedValue(null);
    failUpdates = true;

    await expect(run({ importJobId: 'job-1', auditActor: ACTOR })).rejects.toThrow();

    expect(jobRow).toMatchObject({ status: 'PENDING' });
    expect(recordForActor).not.toHaveBeenCalled();
    expect(recordSystem).not.toHaveBeenCalled();
  });

  it('a row that cannot be written does not turn a finished import into a failed one', async () => {
    recordForActor.mockRejectedValueOnce(new Error('audit away'));

    await expect(run({ importJobId: 'job-1', auditActor: ACTOR })).resolves.toMatchObject({
      status: 'COMPLETED',
    });
    expect(jobRow).toMatchObject({ status: 'COMPLETED' });
  });
});

describe('classroom-import: the Free-plan note at the finish (#1127)', () => {
  const free = () => {
    proState.mockResolvedValue({ isPro: false });
    contentAllowance.mockResolvedValue({ limit: 10, used: 0, remaining: 10 });
  };
  const notes = () => (jobRow!.warnings as string[]).filter(w => w === FREE_PLAN_COPY_NOTE);

  it('adds it once to a Free class that got quizzes, and the import stays completed', async () => {
    free();

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(proState).toHaveBeenCalledWith(DESTINATION);
    expect(jobRow!.status).toBe('COMPLETED');
    expect(notes()).toHaveLength(1);
    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'completed', warnings: 1, notes: 1 });
    expect(JSON.stringify(row.data)).not.toContain('Free plan');
  });

  it('keeps it to one when the create request already added it (and on a retry)', async () => {
    free();
    jobRow = freshJob({ warnings: [FREE_PLAN_COPY_NOTE] });

    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);

    // Run again over the finished row: still one.
    jobRow = { ...jobRow, status: 'FAILED' };
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
  });

  it('adds it for media copied, or for pages or decks past the limits, with no quizzes', async () => {
    free();
    const noQuizzes = (extra: Row) => {
      const job = freshJob();
      const progress = job.progress as Row & { counts: Row };
      return freshJob({
        progress: { ...progress, counts: { ...progress.counts, quizzes: 0 }, ...extra },
      });
    };

    jobRow = noQuizzes({ id_maps: { media: { 'src-media': 'copy-media' } } });
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);

    jobRow = noQuizzes({});
    contentAllowance.mockImplementation(async (_id: string, kind: string) =>
      kind === 'slides'
        ? { limit: 10, used: 12, remaining: 0 }
        : { limit: 10, used: 3, remaining: 7 }
    );
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
  });

  it('adds it on a retry whose records are empty, from what the class holds', async () => {
    free();
    const noRecords = () => {
      const job = freshJob();
      const progress = job.progress as Row & { counts: Row };
      return freshJob({ progress: { ...progress, counts: { ...progress.counts, quizzes: 0 } } });
    };

    // Quizzes an earlier attempt made: adopted, so this attempt counted none.
    jobRow = noRecords();
    db.quiz.count.mockResolvedValueOnce(2);
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
    expect(db.quiz.count).toHaveBeenCalledWith({ where: { classroom_id: DESTINATION } });

    // Media an earlier attempt copied: found again, so never recorded.
    jobRow = noRecords();
    db.mediaObject.count.mockResolvedValueOnce(1);
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
    expect(db.mediaObject.count).toHaveBeenCalledWith({
      where: { classroom_id: DESTINATION, status: 'READY' },
    });
  });

  it('adds it for forms copied, or for forms the class holds on a retry', async () => {
    free();
    const noQuizzes = (counts: Row) => {
      const job = freshJob();
      const progress = job.progress as Row & { counts: Row };
      return freshJob({
        progress: { ...progress, counts: { ...progress.counts, quizzes: 0, ...counts } },
      });
    };

    // The create request copied forms and counted them.
    jobRow = noQuizzes({ forms: 2 });
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
    expect(db.form.count).not.toHaveBeenCalled();

    // No count on the row: the class holds forms, which only an import gives
    // a Free class.
    jobRow = noQuizzes({});
    db.form.count.mockResolvedValueOnce(3);
    await run({ importJobId: 'job-1', auditActor: ACTOR });
    expect(notes()).toHaveLength(1);
    expect(db.form.count).toHaveBeenCalledWith({ where: { classroom_id: DESTINATION } });
  });

  it('adds nothing to a Free class that got nothing needing Pro', async () => {
    free();
    const job = freshJob();
    const progress = job.progress as Row & { counts: Row };
    jobRow = freshJob({ progress: { ...progress, counts: { ...progress.counts, quizzes: 0 } } });

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(notes()).toHaveLength(0);
    expect(contentAllowance).toHaveBeenCalledTimes(2);
  });

  it('adds nothing to a Pro class, whatever it got', async () => {
    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(notes()).toHaveLength(0);
    expect(contentAllowance).not.toHaveBeenCalled();
    const [, row] = actorRow();
    expect(row.data).toMatchObject({ status: 'completed', warnings: 0, notes: 0 });
  });

  it('a failed plan lookup adds nothing and the import still completes', async () => {
    proState.mockRejectedValue(new Error('db down'));

    await run({ importJobId: 'job-1', auditActor: ACTOR });

    expect(jobRow!.status).toBe('COMPLETED');
    expect(notes()).toHaveLength(0);
  });
});
