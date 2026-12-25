/**
 * lti-grade-sync — post one (item, student) pair's score to the LMS line
 * items it goes to (LTI Advantage AGS). Queued by every path that changes a
 * grade (`@classmoji/services/lti-grade-queue`), with a trailing debounce per
 * pair and the pair as its concurrency key, one run per key: a burst posts
 * once, and two runs of a pair never overlap. The run reads the score when it
 * starts, so the latest state wins.
 *
 * At most 6 runs at once in all, each making one LMS call at a time. Canvas
 * holds 50 of a client's 600 units for each call under way, so its 12th at
 * once is refused; with the course sync's 2 (`ltiGradebook.ts`) a client gets
 * at most 8. A run waiting for its turn uses none of its attempts, and one
 * waiting to try again holds no slot: Trigger keeps it only through a delay
 * under 30 s, and the shortest here is 60 s.
 *
 * A failure an LMS may get past (a 5xx, a rate limit, a timeout, a token
 * refused while the LMS has not fetched a new key yet), and a page body read
 * that failed, throw and are retried; a refusal no retry changes (an auditor
 * who cannot be graded, a gone line item) is logged and dropped; a refusal of
 * the score itself is kept on the target for staff to see, and the reconcile
 * run sends it again unless the LMS removed the line item (`line_item_gone`).
 * The run writes one system audit row per score it posted (`syncGradePair`).
 *
 * lti-grade-sync-fanout — queue the sync of every pair a wide change touches
 * (a release, a scale or late-penalty change), in batches.
 *
 * lti-grade-deadline-sync — hourly: queue the sync of each student with
 * missing work (a REPO submission still open, a quiz with no completed
 * attempt) once an assignment's deadline (plus the hours they bought) has
 * passed, so the LMS gets the gradebook's "Missing" 0 (`queueDeadlineSyncs`).
 * A student with no submission row is not queued: the gradebook shows nothing
 * there. One run at a time; each target is marked with the deadline it
 * handled, so no deadline is queued twice. A target behind a closed gate
 * stays unmarked until it opens.
 *
 * lti-grade-reconcile — daily: score every grade target again and queue the
 * sync where it differs from the last score sent (`reconcileGradeTargets`),
 * so a score that moved with nothing queued (a page published, a link switched
 * back on, Pro regained, a student added back, a sync that failed every retry)
 * still reaches the LMS. An item it cannot score is logged and the run goes
 * on. It writes nothing; one run at a time.
 *
 * NOT in `src/index.ts`: the services trigger the first two by id, and the
 * last two run on their schedules.
 */

import { AbortTaskRunError, logger, schedules, task, tasks } from '@trigger.dev/sdk';
import { AgsError } from '@classmoji/services/lti-ags';
import {
  isGradeSyncScope,
  LTI_GRADE_FANOUT_TASK_ID,
  LTI_GRADE_SYNC_TASK_ID,
  type GradePair,
  type GradeSyncScope,
} from '@classmoji/services/lti-grade-queue';
import {
  fanOutGradeSync,
  LTI_GRADE_DEADLINE_TASK_ID,
  LTI_GRADE_RECONCILE_TASK_ID,
  queueDeadlineSyncs,
  reconcileGradeTargets,
  syncGradePair,
} from '@classmoji/services/lti-passback';

const isPair = (payload: unknown): payload is GradePair => {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  return (
    typeof p.userId === 'string' &&
    (typeof p.assignmentId === 'string') !== (typeof p.pageId === 'string')
  );
};

export const ltiGradeSync = task({
  id: LTI_GRADE_SYNC_TASK_ID,
  queue: { name: 'lti-grade-sync' },
  concurrency: { perKey: 1, total: 6 },
  retry: { maxAttempts: 6, minTimeoutInMs: 60_000, maxTimeoutInMs: 10 * 60_000, factor: 2 },
  run: async (payload: GradePair) => {
    if (!isPair(payload)) throw new AbortTaskRunError('Invalid payload');
    try {
      const outcomes = await syncGradePair(payload);
      for (const outcome of outcomes) {
        if (outcome.result === 'refused') {
          logger.info('LMS refused a score', {
            source: LTI_GRADE_SYNC_TASK_ID,
            target: outcome.targetId,
            reason: outcome.reason,
            status: outcome.status,
          });
        }
        // A line item off the install's API origin: no bearer goes there.
        if (outcome.reason === 'off_origin') {
          logger.warn('Grade target off the API origin: not posted', {
            source: LTI_GRADE_SYNC_TASK_ID,
            target: outcome.targetId,
            reason: outcome.reason,
          });
        }
      }
      return { posted: outcomes.filter(o => o.result === 'posted').length };
    } catch (error) {
      if (error instanceof AgsError && !error.retry) {
        throw new AbortTaskRunError(error.message);
      }
      throw error;
    }
  },
});

export const ltiGradeSyncFanout = task({
  id: LTI_GRADE_FANOUT_TASK_ID,
  retry: { maxAttempts: 3 },
  run: async (scope: GradeSyncScope) => {
    if (!isGradeSyncScope(scope)) throw new AbortTaskRunError('Not a grade sync scope');
    return fanOutGradeSync(scope, {
      batchTrigger: (id, items) => tasks.batchTrigger(id, items as never),
    });
  },
});

export const ltiGradeDeadlineSync = schedules.task({
  id: LTI_GRADE_DEADLINE_TASK_ID,
  // Runs again on its schedule, and that next run is the retry (a batch that
  // fails leaves no mark: its marks and its queueing share one transaction).
  retry: { maxAttempts: 1 },
  // One run at a time: a run that outlasts the hour is not joined by the next.
  queue: { concurrencyLimit: 1 },
  // Every hour, off the release job's minute.
  cron: '17 * * * *',
  run: async () => {
    const result = await queueDeadlineSyncs({
      batchTrigger: (id, items) => tasks.batchTrigger(id, items as never),
    });
    logger.info('Queued the LMS sync of missing work past its deadline', {
      source: LTI_GRADE_DEADLINE_TASK_ID,
      ...result,
    });
    return result;
  },
});

/** The reconcile run stops reading new targets after this, inside its `maxDuration`. */
const RECONCILE_BUDGET_MS = 25 * 60_000;

export const ltiGradeReconcile = schedules.task({
  id: LTI_GRADE_RECONCILE_TASK_ID,
  // Runs again on its schedule, and that next run is the retry: it writes
  // nothing, and queueing a pair twice posts once.
  retry: { maxAttempts: 1 },
  queue: { concurrencyLimit: 1 },
  maxDuration: 30 * 60,
  // Daily at 02:50 UTC, clear of the hourly runs (:01, :17, :35) and the
  // other daily jobs.
  cron: '50 2 * * *',
  run: async () => {
    const report = await reconcileGradeTargets({
      batchTrigger: (id, items) => tasks.batchTrigger(id, items as never),
      budgetMs: RECONCILE_BUDGET_MS,
      // Ids and the error's name only: a message can carry a repo path.
      onScoreError: (error, item) =>
        logger.warn('Could not score a grade item: its targets wait for the next run', {
          source: LTI_GRADE_RECONCILE_TASK_ID,
          ...item,
          error: error instanceof Error ? error.name : typeof error,
        }),
    });
    logger.info('Reconciled LMS grade targets', {
      source: LTI_GRADE_RECONCILE_TASK_ID,
      ...report,
    });
    return report;
  },
});
