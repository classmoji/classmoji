import { describe, it, expect, vi } from 'vitest';

/**
 * `lti-course-sync`: the run's log line (also its return value) counts what
 * the course sync did, ids and counts only.
 */

const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class AbortTaskRunError extends Error {},
  logger,
  task: (definition: unknown) => definition,
  schedules: { task: (definition: unknown) => definition },
  tasks: { batchTrigger: vi.fn() },
}));

const syncCourseLink = vi.hoisted(() => vi.fn());
const queueCoursePairs = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@classmoji/services/lti-gradebook', () => ({
  LTI_COURSE_SYNC_TASK_ID: 'lti-course-sync',
  LTI_ROSTER_DAILY_TASK_ID: 'lti-roster-daily',
  queueCoursePairs,
  queueDailyCourseSyncs: vi.fn(),
  syncCourseLink,
}));

const { ltiCourseSync } = await import('../ltiGradebook.ts');

const report = {
  skipped: null,
  error: null,
  complete: true,
  roster: { read: 0, added: 0, updated: 0, dropped: 0, deleted: 0 },
  columnsMade: 0,
  columnsRestored: 0,
  targetsMade: 0,
  targetsDeleted: 0,
  pairs: [],
};

describe('lti-course-sync', () => {
  it('a retried attempt also queues what an earlier one left unsent; a first attempt does not', async () => {
    syncCourseLink.mockResolvedValue(report);
    const { run } = ltiCourseSync as unknown as {
      run: (payload: unknown, params: unknown) => Promise<unknown>;
    };
    await run({ courseLinkId: 'link-1' }, { ctx: { attempt: { number: 1 } } });
    await run({ courseLinkId: 'link-1' }, { ctx: { attempt: { number: 2 } } });
    expect(syncCourseLink.mock.calls).toEqual([
      ['link-1', { requeueUnsent: false }],
      ['link-1', { requeueUnsent: true }],
    ]);
  });

  it('logs the columns it restored beside the ones it made', async () => {
    syncCourseLink.mockResolvedValueOnce({
      skipped: null,
      error: null,
      complete: true,
      roster: { read: 2, added: 0, updated: 0, dropped: 0, deleted: 0 },
      columnsMade: 1,
      columnsRestored: 2,
      targetsMade: 3,
      targetsDeleted: 0,
      pairs: [{ assignmentId: 'a', userId: 'u' }],
    });
    const { run } = ltiCourseSync as unknown as {
      run: (payload: unknown, params: unknown) => Promise<unknown>;
    };
    const summary = await run({ courseLinkId: 'link-1' }, { ctx: { attempt: { number: 1 } } });
    expect(summary).toMatchObject({
      course_link_id: 'link-1',
      columns_made: 1,
      columns_restored: 2,
      targets_made: 3,
      queued: 1,
    });
    expect(logger.info).toHaveBeenCalledWith(
      'Synced an LMS course link',
      expect.objectContaining({ columns_restored: 2 })
    );
  });
});
