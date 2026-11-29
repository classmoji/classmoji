/**
 * The system row of a video whose optimising finished: what students are
 * served changes (the rendition, or the original kept after a failure), so
 * the write that moved the row off PENDING records it, once, in the file's
 * classroom. Written by the live job's DONE and FAILED writes and by the
 * reaper; a write that matched no PENDING row (a retry, a duplicate run, a
 * row deleted meanwhile) records nothing, and the count it answers is the
 * count it always answered.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateManyAndReturn: vi.fn(),
  findMany: vi.fn(),
  runsList: vi.fn(),
  recordSystem: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  usage: { getCurrent: vi.fn() },
  tags: { add: vi.fn(async () => {}) },
  runs: { list: (...a: unknown[]) => mocks.runsList(...a) },
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    mediaObject: {
      updateManyAndReturn: (...a: unknown[]) => mocks.updateManyAndReturn(...a),
      findMany: (...a: unknown[]) => mocks.findMany(...a),
    },
  }),
}));
vi.mock('@classmoji/services/audit', () => ({
  recordSystem: (...a: unknown[]) => mocks.recordSystem(...a),
}));

const { liveDeps, mediaVideoReaper } = await import('../mediaVideo.ts');

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.recordSystem.mockResolvedValue({ written: true });
});

const row = (classroomId: string, processing: 'DONE' | 'FAILED', source: string) => ({
  classroomId,
  action: 'UPDATE',
  resourceType: 'MEDIA',
  resourceId: 'media-1',
  source,
  data: { event: 'video_processed', processing },
});

describe('the live job', () => {
  it('a DONE write that matched records the file, in its own classroom', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([{ id: 'media-1', classroom_id: 'class-x' }]);

    expect(await liveDeps().commitDone('media-1', { rendition_key: 'k' } as never)).toBe(1);

    expect(mocks.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'media-1', status: 'READY', processing: 'PENDING' },
      data: { rendition_key: 'k', processing: 'DONE', processing_error: null },
      select: { id: true, classroom_id: true },
    });
    expect(mocks.recordSystem).toHaveBeenCalledWith(row('class-x', 'DONE', 'media-video-process'));
  });

  it('a FAILED write records the outcome, never the failure text', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([{ id: 'media-1', classroom_id: 'class-y' }]);
    expect(await liveDeps().recordFailure('media-1', 'ffmpeg said: secret path')).toBe(1);
    expect(mocks.recordSystem).toHaveBeenCalledWith(
      row('class-y', 'FAILED', 'media-video-process')
    );
    expect(JSON.stringify(mocks.recordSystem.mock.calls)).not.toContain('secret path');
  });

  it('a write that matched no PENDING row (a retry, a duplicate) answers 0 and records nothing', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([]);
    expect(await liveDeps().commitDone('media-1', {} as never)).toBe(0);
    expect(await liveDeps().recordFailure('media-1', 'x')).toBe(0);
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a failed audit write leaves the answered count as it was', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([{ id: 'media-1', classroom_id: 'class-x' }]);
    mocks.recordSystem.mockResolvedValue({ written: false });
    expect(await liveDeps().commitDone('media-1', {} as never)).toBe(1);
  });
});

describe('the reaper', () => {
  const runReaper = () =>
    (mediaVideoReaper as unknown as { run: () => Promise<unknown> }).run();

  it('records each video it marks failed, under its own task id', async () => {
    mocks.findMany.mockResolvedValue([{ id: 'media-1', ready_at: new Date(0) }]);
    mocks.runsList.mockResolvedValue({ data: [] });
    mocks.updateManyAndReturn.mockResolvedValue([{ id: 'media-1', classroom_id: 'class-x' }]);

    expect(await runReaper()).toEqual({ checked: 1, reaped: 1 });
    expect(mocks.recordSystem).toHaveBeenCalledWith(row('class-x', 'FAILED', 'media-video-reaper'));
  });

  it('a row another run finished first is not reaped and not recorded', async () => {
    mocks.findMany.mockResolvedValue([{ id: 'media-1', ready_at: new Date(0) }]);
    mocks.runsList.mockResolvedValue({ data: [] });
    mocks.updateManyAndReturn.mockResolvedValue([]);

    expect(await runReaper()).toEqual({ checked: 1, reaped: 0 });
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });
});
