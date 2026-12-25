import { describe, it, expect, vi } from 'vitest';

/**
 * How many runs may call an LMS at the same moment: one per pair or per
 * course link, and few enough in all that one Canvas client, which is refused
 * at its 12th call at once, never gets there.
 */

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class AbortTaskRunError extends Error {},
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  task: (definition: unknown) => definition,
  schedules: { task: (definition: unknown) => definition },
  tasks: { batchTrigger: vi.fn() },
}));
vi.mock('@classmoji/services/lti-passback', () => ({
  LTI_GRADE_DEADLINE_TASK_ID: 'lti-grade-deadline-sync',
  LTI_GRADE_RECONCILE_TASK_ID: 'lti-grade-reconcile',
}));
vi.mock('@classmoji/services/lti-gradebook', () => ({
  LTI_COURSE_SYNC_TASK_ID: 'lti-course-sync',
  LTI_ROSTER_DAILY_TASK_ID: 'lti-roster-daily',
}));

interface Definition {
  queue: { name: string; concurrencyLimit?: number };
  concurrency?: { perKey?: number; total?: number };
}
const { ltiGradeSync } = await import('../ltiGradeSync.ts');
const { ltiCourseSync } = await import('../ltiGradebook.ts');
const grade = ltiGradeSync as unknown as Definition;
const course = ltiCourseSync as unknown as Definition;

describe('the runs that call an LMS', () => {
  it.each([
    ['lti-grade-sync', grade, 6],
    ['lti-course-sync', course, 2],
  ])('%s: one per key, a fixed number in all', (name, definition, total) => {
    // A deploy refuses a queue limit beside `concurrency`.
    expect(definition.queue).toEqual({ name });
    expect(definition.concurrency).toEqual({ perKey: 1, total });
  });

  it('together stay well under 12 calls at once', () => {
    expect(grade.concurrency!.total! + course.concurrency!.total!).toBeLessThanOrEqual(8);
  });
});
