/**
 * A classroom import whose run died without recording FAILED (a crash, a killed
 * process) used to stay RUNNING forever: the banner polled it and the retry
 * endpoint refused it. Two quiet hours now make it read as FAILED and retryable,
 * and the retry redoes the phases that were mid-run.
 *
 * Moved from the webapp's import-job route test; the route's own part (the
 * gate, the 404s) stays there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUniqueOrThrow: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  trigger: vi.fn(),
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
// The retry's row has its own tests (classroomImport.retry.test.ts).
vi.mock('../audit.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../audit.service.ts')>()),
  recordForActor: vi.fn(async () => ({ written: 1, missed: 0 })),
}));

const { isStalled, retry, STALLED_AFTER_MS, viewOfJob } =
  await import('../classroomImport.service.ts');

const HOUR = 60 * 60 * 1000;
const ACTOR = { userId: 'owner-1', role: 'OWNER' as const, tool: 'web:import_job.retry' };
const job = (status: string, quietFor: number) => ({
  id: 'job-1',
  classroom_id: 'class-1',
  status,
  phase: 'content',
  progress: {
    phases: {
      config: { status: 'done' },
      pages: { status: 'running', done: 3, total: 10 },
      modules: { status: 'pending' },
    },
  },
  warnings: [],
  error: null,
  updated_at: new Date(Date.now() - quietFor),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updateMany.mockResolvedValue({ count: 1 });
});

describe('isStalled', () => {
  it('only counts a live status that has been quiet past the limit', () => {
    expect(isStalled(job('RUNNING', STALLED_AFTER_MS + 1000))).toBe(true);
    expect(isStalled(job('PENDING', STALLED_AFTER_MS + 1000))).toBe(true);
    expect(isStalled(job('RUNNING', HOUR))).toBe(false);
    expect(isStalled(job('FAILED', 10 * HOUR))).toBe(false);
    expect(isStalled(job('COMPLETED', 10 * HOUR))).toBe(false);
  });
});

describe('a stalled import', () => {
  it('reads as FAILED so the banner offers Retry', () => {
    const body = viewOfJob(job('RUNNING', 3 * HOUR));
    expect(body.status).toBe('FAILED');
    expect(body.error).toMatch(/stopped responding/);
  });

  it('can be retried, claimed on the row it read, and redoes the phase that was running', async () => {
    const stalled = job('RUNNING', 3 * HOUR);
    mocks.findUniqueOrThrow.mockResolvedValue({ ...stalled, status: 'PENDING' });

    const res = await retry(stalled, ACTOR);

    expect(res.status).toBe(200);
    const claim = mocks.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({
      id: 'job-1',
      classroom_id: 'class-1',
      status: 'RUNNING',
      updated_at: stalled.updated_at,
    });
    expect(claim.data.progress.phases.pages.status).toBe('pending');
    expect(claim.data.progress.phases.config.status).toBe('done');
    expect(mocks.trigger).toHaveBeenCalledWith(
      'classroom-import',
      expect.objectContaining({ importJobId: 'job-1' })
    );
  });

  it('still refuses a job that is running and recently active', async () => {
    const res = await retry(job('RUNNING', HOUR), ACTOR);
    expect(res.status).toBe(409);
    expect(mocks.trigger).not.toHaveBeenCalled();
  });
});
