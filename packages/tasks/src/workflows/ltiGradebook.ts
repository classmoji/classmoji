/**
 * lti-course-sync — one LMS course link's gradebook sync (Canvas): its roster
 * pulled and matched to the class's students, its gradebook columns made, and
 * its column targets brought in line (`syncCourseLink`). Each new target's
 * pair is queued to `lti-grade-sync`, which posts the score. Started by the
 * daily run, by "Sync now" (Gradebook → LMS, MCP `lti_course_sync`), by
 * turning gradebook sync on, and soon after a learner's first launch in the
 * course (debounced: `queueLaunchCourseSync`). One run at a time per link (its concurrency
 * key), and two in all: they call the same LMS client as the score posts,
 * whose limit counts on it (`ltiGradeSync.ts`). What an LMS refused or
 * failed to answer is stored on the link as a fixed code and the run ends:
 * the next daily run is the retry. A retry of the run's own failure also
 * queues every column target of the link nothing was sent to yet. The run
 * writes one system row when it changed something.
 *
 * lti-roster-daily — daily: queues one `lti-course-sync` per link that syncs,
 * and clears the LMS emails kept on rosters of links that no longer do.
 *
 * NOT in `src/index.ts`: the services trigger the first by id, and the second
 * runs on its schedule.
 */

import { AbortTaskRunError, logger, schedules, task, tasks } from '@trigger.dev/sdk';
import { LTI_COURSE_SYNC_TASK_ID } from '@classmoji/services/lti-grade-queue';
import {
  LTI_ROSTER_DAILY_TASK_ID,
  queueCoursePairs,
  queueDailyCourseSyncs,
  syncCourseLink,
} from '@classmoji/services/lti-gradebook';

export const ltiCourseSync = task({
  id: LTI_COURSE_SYNC_TASK_ID,
  // One run per link at a time (the trigger's concurrency key is the link).
  queue: { name: 'lti-course-sync' },
  concurrency: { perKey: 1, total: 2 },
  // An LMS's failure is stored on the link and the daily run tries again;
  // a retry here is for this run's own failures (the database, Trigger).
  retry: { maxAttempts: 3, minTimeoutInMs: 30_000, maxTimeoutInMs: 5 * 60_000, factor: 3 },
  // The run stops calling the LMS well before this (`syncCourseLink`'s LMS
  // budget), so it writes what it did and queues what it made.
  maxDuration: 15 * 60,
  run: async (payload: { courseLinkId: string }, { ctx }) => {
    if (!payload || typeof payload.courseLinkId !== 'string') {
      throw new AbortTaskRunError('Invalid payload');
    }
    // A retry also queues what an earlier attempt made and lost before queueing.
    const report = await syncCourseLink(payload.courseLinkId, {
      requeueUnsent: ctx.attempt.number > 1,
    });
    await queueCoursePairs(report.pairs, (id, items) => tasks.batchTrigger(id, items as never));
    // Ids and counts only: never a name or an email.
    const summary = {
      source: LTI_COURSE_SYNC_TASK_ID,
      course_link_id: payload.courseLinkId,
      skipped: report.skipped ?? null,
      error: report.error,
      complete: report.complete,
      ...report.roster,
      columns_made: report.columnsMade,
      columns_restored: report.columnsRestored,
      targets_made: report.targetsMade,
      targets_deleted: report.targetsDeleted,
      queued: report.pairs.length,
    };
    logger.info('Synced an LMS course link', summary);
    return summary;
  },
});

export const ltiRosterDaily = schedules.task({
  id: LTI_ROSTER_DAILY_TASK_ID,
  // The next day's run is the retry.
  retry: { maxAttempts: 1 },
  queue: { concurrencyLimit: 1 },
  // Daily at 02:20 UTC, before the reconcile run (02:50) and clear of the
  // hourly runs (:01, :17, :35).
  cron: '20 2 * * *',
  run: async () => {
    const result = await queueDailyCourseSyncs((id, items) =>
      tasks.batchTrigger(id, items as never)
    );
    logger.info('Queued the daily LMS course syncs', {
      source: LTI_ROSTER_DAILY_TASK_ID,
      ...result,
    });
    return result;
  },
});
