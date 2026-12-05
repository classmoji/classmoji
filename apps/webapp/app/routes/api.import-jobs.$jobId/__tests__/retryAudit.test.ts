/**
 * The import-job route's own part: an unknown job is a 404 before any auth
 * work; the job's own classroom is what the OWNER gate authorizes, never
 * another the caller holds; and the retry is handed exactly the row the gate
 * authorized on, with the actor of the person retrying
 * (`web:import_job.retry`), so every row it writes goes in that classroom. A
 * refused gate retries nothing. What a retry does and records is the
 * service's own tests (packages/services `classroomImport.retry.test.ts`).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  gate: vi.fn(),
  retry: vi.fn(),
  viewOfJob: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    importJob: { findUnique: (...a: unknown[]) => mocks.findUnique(...a) },
  }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomImport: {
      retry: (...a: unknown[]) => mocks.retry(...a),
      viewOfJob: (...a: unknown[]) => mocks.viewOfJob(...a),
    },
  },
}));
vi.mock('~/utils/routeAuth.server', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
}));
vi.mock('~/utils/auditActor.server', () => ({
  auditActor: async (
    _request: Request,
    gate: { userId: string; membership: { role: string } },
    tool: string
  ) => ({ userId: gate.userId, role: gate.membership.role, tool, impersonatedBy: null }),
}));

const { action, loader } = await import('../route');

const failedJob = (classroomId = 'class-x') => ({
  id: 'job-1',
  classroom_id: classroomId,
  source_classroom_id: 'source-1',
  status: 'FAILED',
  phase: 'pages',
  progress: { phases: {} },
  warnings: [],
  error: 'boom',
  updated_at: new Date(),
});

const args = (method: string) =>
  ({
    params: { jobId: 'job-1' },
    request: new Request('http://test/api/import-jobs/job-1', { method }),
  }) as never;

const retry = () => action(args('POST')) as Promise<Response>;

const OWNER_ACTOR = {
  userId: 'owner-1',
  role: 'OWNER',
  tool: 'web:import_job.retry',
  impersonatedBy: null,
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findUnique.mockResolvedValue(failedJob());
  mocks.retry.mockResolvedValue({ status: 200, body: { id: 'job-1', status: 'PENDING' } });
  // The gate answers for the classroom the job names.
  mocks.gate.mockImplementation(async ({ classroomId }: { classroomId: string }) => ({
    userId: 'owner-1',
    classroom: { id: classroomId },
    membership: { role: 'OWNER' },
  }));
});

describe('import job route', () => {
  it('404s an unknown job before any auth work, on a read and on a retry', async () => {
    mocks.findUnique.mockResolvedValue(null);

    await expect(retry()).rejects.toMatchObject({ status: 404 });
    await expect(loader(args('GET'))).rejects.toMatchObject({ status: 404 });
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('answers 405 to anything but a POST', async () => {
    await expect(action(args('PUT'))).rejects.toMatchObject({ status: 405 });
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('retries nothing when the gate refuses', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(retry()).rejects.toBeInstanceOf(Response);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("is bound to the job's own classroom, never another the caller holds", async () => {
    const job = failedJob('class-y');
    mocks.findUnique.mockResolvedValue(job);

    await retry();

    expect(mocks.gate).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-y', allowedRoles: ['OWNER'] })
    );
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(job, OWNER_ACTOR);
  });

  it("answers with the retry's status and body", async () => {
    let res = await retry();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'job-1', status: 'PENDING' });

    mocks.retry.mockResolvedValue({ status: 409, body: { error: 'already retried' } });
    res = await retry();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already retried' });

    mocks.retry.mockResolvedValue({ status: 502, body: { id: 'job-1', status: 'FAILED' } });
    res = await retry();
    expect(res.status).toBe(502);
  });

  it("reads the job's view after the same gate", async () => {
    const job = failedJob('class-y');
    mocks.findUnique.mockResolvedValue(job);
    mocks.viewOfJob.mockReturnValue({ id: 'job-1', status: 'FAILED' });

    const res = (await loader(args('GET'))) as Response;

    expect(mocks.gate).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-y', allowedRoles: ['OWNER'] })
    );
    expect(mocks.viewOfJob).toHaveBeenCalledExactlyOnceWith(job);
    expect(await res.json()).toEqual({ id: 'job-1', status: 'FAILED' });
  });
});
