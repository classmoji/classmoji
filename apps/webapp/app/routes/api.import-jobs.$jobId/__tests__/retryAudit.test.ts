/**
 * Retrying a failed classroom import writes one audit row once the run is
 * started: IMPORT_JOB / UPDATE on the job, in the job's own classroom (the
 * classroom its gate authorized), for its owner, with how many phases go back
 * to be redone. A retry that is refused (not failed, already claimed, not the
 * owner) or whose run could not start writes none.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  trigger: vi.fn(),
  gate: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    importJob: {
      findUnique: (...a: unknown[]) => mocks.findUnique(...a),
      findUniqueOrThrow: (...a: unknown[]) => mocks.findUniqueOrThrow(...a),
      updateMany: (...a: unknown[]) => mocks.updateMany(...a),
      update: (...a: unknown[]) => mocks.update(...a),
    },
  }),
}));
vi.mock('@classmoji/tasks', () => ({
  default: { classroomImportTask: { trigger: (...a: unknown[]) => mocks.trigger(...a) } },
}));
vi.mock('~/utils/routeAuth.server', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
}));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

const { action } = await import('../route');

const failedJob = (classroomId = 'class-x') => ({
  id: 'job-1',
  classroom_id: classroomId,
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

const retry = () =>
  action({
    params: { jobId: 'job-1' },
    request: new Request('http://test/api/import-jobs/job-1', { method: 'POST' }),
  } as never) as Promise<Response>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findUnique.mockResolvedValue(failedJob());
  mocks.findUniqueOrThrow.mockResolvedValue({ ...failedJob(), status: 'PENDING' });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.trigger.mockResolvedValue({ id: 'run-1' });
  // The gate answers for the classroom the job names.
  mocks.gate.mockImplementation(async ({ classroomId }: { classroomId: string }) => ({
    userId: 'owner-1',
    classroom: { id: classroomId },
    membership: { role: 'OWNER' },
  }));
});

describe('import retry audit', () => {
  it("writes one row after the run starts, in the job's classroom", async () => {
    const order: string[] = [];
    mocks.trigger.mockImplementation(async () => {
      order.push('trigger');
      return { id: 'run-1' };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });

    const res = await retry();

    expect(res.status).toBe(200);
    expect(order).toEqual(['trigger', 'audit']);
    expect(mocks.gate).toHaveBeenCalledWith(expect.objectContaining({ classroomId: 'class-x' }));
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toEqual({
      request: expect.any(Request),
      classroomId: 'class-x',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'IMPORT_JOB',
      resourceId: 'job-1',
      metadata: { tool: 'web:import_job.retry', phases_reset: 2, stalled: false },
    });
  });

  it("is bound to the job's own classroom, never another the caller holds", async () => {
    mocks.findUnique.mockResolvedValue(failedJob('class-y'));
    await retry();
    expect(mocks.gate).toHaveBeenCalledWith(expect.objectContaining({ classroomId: 'class-y' }));
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].classroomId).toBe('class-y');
  });

  it('writes none when the gate refuses', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(retry()).rejects.toBeInstanceOf(Response);
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('writes none for a job that is not failed, or one already claimed', async () => {
    mocks.findUnique.mockResolvedValue({ ...failedJob(), status: 'COMPLETED' });
    expect((await retry()).status).toBe(409);
    mocks.findUnique.mockResolvedValue(failedJob());
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect((await retry()).status).toBe(409);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('writes none when the run could not start, and answers as before', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.trigger.mockRejectedValue(new Error('trigger down'));
    mocks.update.mockResolvedValue({ ...failedJob(), error: 'Could not restart the import: x' });
    expect((await retry()).status).toBe(502);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});
