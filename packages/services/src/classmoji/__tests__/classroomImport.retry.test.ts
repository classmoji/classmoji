/**
 * Retrying a failed classroom import (`classroomImport.retry`) writes one
 * audit row once the run is started: IMPORT_JOB / UPDATE on the job, in the
 * job's own classroom (the row the caller's gate authorized on), for the
 * actor retrying, with how many phases go back to be redone. A retry that is
 * refused (not failed, already claimed) writes none; one whose run could not
 * start writes the row of how that attempt ended (`import_finished`, failed at
 * `start`), as `run` does for a job it ends itself.
 *
 * Moved from the webapp's import-job route test; the route's own part (the
 * owner gate, the 404s, which job it hands over) stays there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUniqueOrThrow: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  trigger: vi.fn(),
  recordForActor: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    importJob: {
      findUniqueOrThrow: (...a: unknown[]) => mocks.findUniqueOrThrow(...a),
      updateMany: (...a: unknown[]) => mocks.updateMany(...a),
      update: (...a: unknown[]) => mocks.update(...a),
    },
  }),
}));
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));
// The real row builder; only the write is captured.
vi.mock('../audit.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../audit.service.ts')>()),
  recordForActor: (...a: unknown[]) => mocks.recordForActor(...a),
}));

const { retry } = await import('../classroomImport.service.ts');
const { actorAuditRow } = await import('../audit.service.ts');
const { CLASSROOM_IMPORT_TASK_ID } = await import('../classroomImport.contract.ts');

/** The person retrying, as the web builds them (`auditActor` over the owner gate). */
const OWNER = {
  userId: 'owner-1',
  role: 'OWNER' as const,
  tool: 'web:import_job.retry',
  impersonatedBy: null as string | null,
};

const failedJob = (classroomId = 'class-x') => ({
  id: 'job-1',
  classroom_id: classroomId,
  source_classroom_id: 'source-1',
  status: 'FAILED',
  phase: 'pages',
  progress: {
    phases: {
      config: { status: 'done' },
      pages: { status: 'failed' },
      slides: { status: 'failed' },
      modules: { status: 'pending' },
    },
  },
  warnings: [],
  error: 'boom',
  updated_at: new Date(),
});

/** The rows written, as stored: each captured call through the real row builder. */
const writtenRows = () =>
  mocks.recordForActor.mock.calls.map(([actor, row]) =>
    actorAuditRow(actor as Parameters<typeof actorAuditRow>[0], row as never)
  );

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findUniqueOrThrow.mockResolvedValue({ ...failedJob(), status: 'PENDING' });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.trigger.mockResolvedValue({ id: 'run-1' });
  mocks.recordForActor.mockResolvedValue({ written: 1, missed: 0 });
});

describe('import retry audit', () => {
  it("writes one row after the run starts, in the job's classroom", async () => {
    const order: string[] = [];
    mocks.trigger.mockImplementation(async () => {
      order.push('trigger');
      return { id: 'run-1' };
    });
    mocks.recordForActor.mockImplementation(async () => {
      order.push('audit');
      return { written: 1, missed: 0 };
    });

    const res = await retry(failedJob(), OWNER);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'job-1', status: 'PENDING' });
    expect(res.audit).toEqual({ written: 1, missed: 0 });
    expect(order).toEqual(['trigger', 'audit']);
    expect(writtenRows()).toEqual([
      {
        user_id: 'owner-1',
        classroom_id: 'class-x',
        role: 'OWNER',
        action: 'UPDATE',
        resource_type: 'IMPORT_JOB',
        resource_id: 'job-1',
        data: { tool: 'web:import_job.retry', phases_reset: 2, stalled: false },
      },
    ]);
  });

  it('hands the run the actor of the person retrying, whose row records how this attempt ends', async () => {
    await retry(failedJob(), OWNER);
    expect(mocks.trigger).toHaveBeenCalledExactlyOnceWith(CLASSROOM_IMPORT_TASK_ID, {
      importJobId: 'job-1',
      auditActor: OWNER,
    });
  });

  it("writes in the job's own classroom", async () => {
    await retry(failedJob('class-y'), OWNER);
    expect(writtenRows().map(row => row.classroom_id)).toEqual(['class-y']);
  });

  it('under View as: the row carries the viewing admin', async () => {
    await retry(failedJob(), { ...OWNER, impersonatedBy: 'admin-1' });
    expect(writtenRows()[0].data).toEqual({
      tool: 'web:import_job.retry',
      phases_reset: 2,
      stalled: false,
      impersonated_by: 'admin-1',
    });
  });

  it('answers a row it owed and could not write as missed, beside the body', async () => {
    mocks.recordForActor.mockResolvedValue({ written: 0, missed: 1 });
    const res = await retry(failedJob(), OWNER);
    expect(res.status).toBe(200);
    expect(res.audit).toEqual({ written: 0, missed: 1 });
    expect(res.body).not.toHaveProperty('audit');
  });

  it('writes none for a job that is not failed, or one already claimed', async () => {
    expect(await retry({ ...failedJob(), status: 'COMPLETED' }, OWNER)).toEqual({
      status: 409,
      body: { error: 'Only a failed import can be retried (this one is COMPLETED).' },
      audit: { written: 0, missed: 0 },
    });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect(await retry(failedJob(), OWNER)).toEqual({
      status: 409,
      body: { error: 'This import was already retried — poll for its current status.' },
      audit: { written: 0, missed: 0 },
    });
    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it('clears the phase with the error when it claims the row, so this attempt starts from none', async () => {
    await retry(failedJob(), OWNER);
    expect(mocks.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'job-1', status: 'FAILED' },
      data: { status: 'PENDING', phase: null, error: null },
    });
  });

  it('claims the job only in the classroom its rows are written in', async () => {
    // The caller gates on the job's own classroom. A row handed in with another
    // classroom's id must claim nothing: the WHERE names both, so the database
    // matches no row and nothing is retried or recorded under that classroom.
    await retry(failedJob('class-y'), OWNER);
    expect(mocks.updateMany.mock.calls[0][0].where).toEqual({
      id: 'job-1',
      classroom_id: 'class-y',
      status: 'FAILED',
    });

    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const res = await retry(failedJob('class-other'), OWNER);
    expect(res.status).toBe(409);
    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(mocks.recordForActor).not.toHaveBeenCalled();
  });

  it('records how the attempt ended when its run could not start, and answers as before', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.trigger.mockRejectedValue(new Error('trigger down'));
    // The row as the claim left it: no phase has run in this attempt.
    mocks.update.mockResolvedValue({
      ...failedJob(),
      phase: null,
      warnings: ['pages: one page skipped'],
      error: 'Could not restart the import: trigger down',
    });

    const res = await retry(failedJob(), OWNER);

    expect(res.status).toBe(502);
    expect(res.audit).toEqual({ written: 1, missed: 0 });
    expect(res.body).toMatchObject({
      id: 'job-1',
      status: 'FAILED',
      error: 'Could not restart the import: trigger down',
    });
    expect(mocks.update.mock.calls[0][0].data).toEqual({
      status: 'FAILED',
      error: 'Could not restart the import: trigger down',
    });
    expect(writtenRows()).toEqual([
      {
        user_id: 'owner-1',
        classroom_id: 'class-x',
        role: 'OWNER',
        action: 'UPDATE',
        resource_type: 'IMPORT_JOB',
        resource_id: 'job-1',
        data: {
          tool: 'web:import_job.retry',
          event: 'import_finished',
          status: 'failed',
          source_classroom_id: 'source-1',
          counts: {
            settings: false,
            repositories: 0,
            assignments: 0,
            quizzes: 0,
            forms: 0,
            grade_mappings: 0,
            calendar_events: 0,
            pages: 0,
            slides: 0,
            lexicon_terms: 0,
            media_files: 0,
            modules: 0,
            duplicated_templates: 0,
            content_links: 0,
            calendar_links: 0,
          },
          warnings: 1,
          notes: 0,
          failed_phase: 'start',
        },
      },
    ]);
    // Nothing of the warning or error text.
    expect(JSON.stringify(mocks.recordForActor.mock.calls)).not.toMatch(/trigger down|skipped/);
  });
});
