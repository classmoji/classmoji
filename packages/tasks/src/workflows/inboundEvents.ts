import { idempotencyKeys, logger, schedules, task } from '@trigger.dev/sdk';
import { ClassmojiService } from '@classmoji/services';
import { handleGitlabInstanceEvent } from '../webhooks/gitlab.ts';
import { retryOnDatabaseBlip } from '../helpers/databaseRetry.ts';
import { ingestAutogradeReportTask } from './autograde.ts';

/**
 * Deliveries the web app accepted and stored (`inbound_events`): a school
 * Gitlab's webhook (`/api/webhooks/gitlab/<id>`) and a student repo's
 * autograding report (`/api/autograde`). The web app answers the sender once
 * the row is written and the task for it is started; when that start fails,
 * `inbound-events-dispatch` starts it from the row. Either way the task gets
 * only the row's id, and the key below makes two starts of one row one run.
 */

/** The idempotency key for the run of one stored delivery (the web app uses the same). */
export const inboundEventRunKey = (eventId: string): string => `inbound-event:${eventId}`;

/**
 * One stored delivery from a school's own Gitlab. The receiver already
 * checked it against that Gitlab's token or signature; the handler checks the
 * event is about one of that Gitlab's projects and asks "is this ours".
 */
export const gitlabInstanceWebhookTask = task({
  id: 'webhook-gitlab-instance',
  machine: 'small-1x',
  // Handlers are safe to repeat; a blip (the database, Trigger.dev's API)
  // tries again.
  retry: {
    maxAttempts: 4,
    minTimeoutInMs: 2_000,
    maxTimeoutInMs: 60_000,
    factor: 3,
    randomize: true,
  },
  maxDuration: 120,
  run: async ({ eventId }: { eventId: string }) => {
    const event = await ClassmojiService.inboundEvent.findById(eventId);
    if (!event || event.source !== 'gitlab') {
      logger.warn('No such stored Gitlab delivery', { eventId });
      return { handled: false };
    }
    const handled = await handleGitlabInstanceEvent(
      event.scope_id,
      event.event,
      event.payload,
      event.received_at
    );
    if (!handled) {
      logger.info('Gitlab event ignored: not about a project of the Gitlab that sent it', {
        eventId,
      });
    }
    return { handled };
  },
});

/** Rows this old with no run started are picked up; the web app starts most within a second. */
const DISPATCH_AFTER_MS = 60_000;
const DISPATCH_BATCH = 200;
/** Rows are kept this long (to read back what was delivered), then dropped. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Start the run for every stored delivery the web app could not start one
 * for, and drop old handed-over rows.
 */
export const dispatchInboundEventsTask = schedules.task({
  id: 'inbound-events-dispatch',
  // Every run is billed and this is the rare path (the web app starts the
  // run itself), so not often. `window`: Trigger.dev starts each scheduled
  // run at a fixed offset inside a window after its cron time, which it set
  // to an hour for this task until a shorter one was given.
  cron: { pattern: '*/30 * * * *', window: '1m' },
  ...retryOnDatabaseBlip,
  run: async () => {
    const rows = await ClassmojiService.inboundEvent.findUndispatched(
      new Date(Date.now() - DISPATCH_AFTER_MS),
      DISPATCH_BATCH
    );
    let started = 0;
    let failed = 0;
    for (const row of rows) {
      const target =
        row.source === 'gitlab'
          ? gitlabInstanceWebhookTask
          : row.source === 'autograde'
            ? ingestAutogradeReportTask
            : null;
      if (!target) {
        // Nothing handles this source: clear it so it cannot fill the batch.
        logger.error('Stored delivery of an unknown source', {
          eventId: row.id,
          source: row.source,
        });
        await ClassmojiService.inboundEvent.markDispatched(row.id);
        continue;
      }
      try {
        await target.trigger(
          { eventId: row.id },
          {
            // Global: the web app may have started this run and failed only
            // to record it.
            idempotencyKey: await idempotencyKeys.create(inboundEventRunKey(row.id), {
              scope: 'global',
            }),
            idempotencyKeyTTL: '24h',
          }
        );
        await ClassmojiService.inboundEvent.markDispatched(row.id);
        started += 1;
      } catch (error: unknown) {
        failed += 1;
        logger.error('Could not start the run for a stored delivery', { eventId: row.id, error });
      }
    }
    const { count: pruned, undispatched } = await ClassmojiService.inboundEvent.prune(
      new Date(Date.now() - KEEP_MS)
    );
    if (undispatched) {
      logger.error('Stored deliveries dropped without a run ever starting', { undispatched });
    }
    // A row that could not be started stays for the next run; fail this one so
    // the failure is seen.
    if (failed) throw new Error(`${failed} stored deliveries could not be started`);
    return { started, pruned };
  },
});
