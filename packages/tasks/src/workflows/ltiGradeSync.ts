/**
 * lti-grade-sync — post one (item, student) pair's score to the LMS line
 * items it goes to (LTI Advantage AGS). Queued by every path that changes a
 * grade (`@classmoji/services/lti-grade-queue`), with a trailing debounce per
 * pair and the pair as its concurrency key on a queue of one: a burst posts
 * once, and two runs of a pair never overlap. The run reads the score when it
 * starts, so the latest state wins.
 *
 * A failure an LMS may get past (a 5xx, a 429, a timeout, a token refused
 * while the LMS has not fetched a new key yet) throws and is retried; a
 * refusal no retry changes (an auditor who cannot be graded, a gone line
 * item) is logged and dropped. The run writes one system audit row per score
 * it posted (`syncGradePair`).
 *
 * lti-grade-sync-fanout — queue the sync of every pair a wide change touches
 * (a release, a scale or late-penalty change), in batches.
 *
 * NOT in `src/index.ts`: the services trigger both by id.
 */

import { AbortTaskRunError, logger, task, tasks } from '@trigger.dev/sdk';
import { AgsError } from '@classmoji/services/lti-ags';
import {
  isGradeSyncScope,
  LTI_GRADE_FANOUT_TASK_ID,
  LTI_GRADE_SYNC_TASK_ID,
  type GradePair,
  type GradeSyncScope,
} from '@classmoji/services/lti-grade-queue';
import { fanOutGradeSync, syncGradePair } from '@classmoji/services/lti-passback';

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
  queue: { name: 'lti-grade-sync', concurrencyLimit: 1 },
  retry: { maxAttempts: 6, minTimeoutInMs: 10_000, maxTimeoutInMs: 10 * 60_000, factor: 3 },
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
