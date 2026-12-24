/**
 * The "Example Course" sandboxes: nothing makes one any more (the guided tour
 * that used them is gone). What is left here is the sweep that deletes the
 * ones made before, so every `is_example` classroom is gone three days after
 * it was made. Once none is left, this sweep, its task and the `is_example`
 * column and checks can go too.
 */

import getPrisma from '@classmoji/database';
import { purgeClassroomMedia } from '../media/index.ts';
import { purgeStoredFiles } from '../media/purgeStoredFiles.ts';
import { isMediaConfigured } from '../media/mediaConfig.ts';
import { CLASSROOM_DELETE_TX } from './classroom.service.ts';

// ───────── cleanup ─────────

/** How long a sandbox lives, used or not. */
export const ABANDONED_EXAMPLE_AGE_DAYS = 3;

export interface ExampleCleanupReport {
  /** Sandboxes older than the cutoff. */
  candidates: number;
  /** Of those, deleted. */
  deleted: number;
  /**
   * Of those, kept for now: their media purge failed, their delete did not
   * save, or the run had no time left to try (all retried next run).
   */
  kept: number;
}

/** How many sandboxes the sweep deletes in one transaction, with one row. */
export const SANDBOX_SWEEP_CHUNK = 5;

/**
 * How long one sweep may spend, from its start. The task that runs it
 * (`example-classroom-cleanup`) is stopped at 15 minutes (`maxDuration: 900`
 * in `packages/tasks/trigger.config.js`); 14 leaves a minute for the run's
 * start, its last rollback and its log line. It is sized so that a chunk that
 * runs out its whole limit (`CLASSROOM_DELETE_TX`, 10 minutes) and then a
 * lone retry that does too (`SANDBOX_RETRY_TX`, 2) still leave time for the
 * chunk-mates' retries.
 */
export const SANDBOX_SWEEP_BUDGET_MS = 14 * 60_000;

/**
 * The limit of a lone retry, after its chunk failed: shorter than a chunk's
 * (`CLASSROOM_DELETE_TX`), so one sandbox that cannot be deleted in time does
 * not use up the run its chunk-mates need.
 */
export const SANDBOX_RETRY_TX = { maxWait: 10_000, timeout: 2 * 60_000 };

/**
 * The shortest transaction limit the sweep still starts a piece of work with.
 * With less time than this left, it stops, and what is left waits for the
 * next run.
 */
export const SANDBOX_SWEEP_MIN_TX_MS = 60_000;

/**
 * Delete every example classroom older than the cutoff, whatever happened in
 * it. A sandbox was a tour prop, not a course: nothing done in one is kept.
 * (Counting "used" sandboxes kept all of them:
 * an admin rollout and the tour's own page views wrote audit rows into each.)
 *
 * The row delete cascades through memberships, repositories, git repos,
 * grades, and audit rows, as the danger-zone delete does for a real
 * classroom; there is no Github side to clean because the sandbox org has no
 * installation. A sandbox holding media goes through `purgeClassroomMedia`
 * first, as `classroom.deleteById` does, so no R2 object is left unnamed; one
 * whose purge fails stays until the next run. Each chunk is purged just before
 * its delete, so a backlog is worked through rather than re-purged.
 *
 * The sandboxes still due are deleted in chunks of `SANDBOX_SWEEP_CHUNK`
 * (oldest first), all-or-nothing per chunk, like `classroom.deleteById`: each
 * chunk is one transaction that deletes its sandboxes and writes one
 * `platform_audit_logs` row, `classroom.delete_sandboxes` (no actor: the
 * schedule), with how many classrooms that chunk deleted and how many audit
 * rows they held (counted just before the delete). A chunk that fails (its
 * row cannot be written, or its delete runs out of time) is retried once
 * every chunk has had its turn, one sandbox at a time, each in its own
 * transaction with its own row (one classroom and its audit rows) and the
 * shorter `SANDBOX_RETRY_TX` limit, so a sandbox that always fails keeps only
 * itself, not its chunk-mates or the chunks after it; one that fails alone is
 * logged and stays, with no row, for the next run. A delete that deletes
 * nothing writes no row.
 *
 * The whole run stays inside `budgetMs` (`SANDBOX_SWEEP_BUDGET_MS` by
 * default, measured with `clock`): no transaction may run past it (its limit
 * is cut to the time left, and set as the transaction's `statement_timeout`
 * too, since Prisma checks its own limit only between statements and the
 * cascade is one statement), and once less than `SANDBOX_SWEEP_MIN_TX_MS` is
 * left the sweep starts nothing more (no purge, no delete). What it did not
 * reach is kept for the next run.
 */
export async function deleteAbandonedExampleClassrooms(
  options: {
    olderThanDays?: number;
    now?: Date;
    chunkSize?: number;
    /** Milliseconds since the epoch; `Date.now` by default. Tests drive it. */
    clock?: () => number;
    budgetMs?: number;
  } = {}
): Promise<ExampleCleanupReport> {
  const days = options.olderThanDays ?? ABANDONED_EXAMPLE_AGE_DAYS;
  const now = options.now ?? new Date();
  const chunkSize = Math.max(1, options.chunkSize ?? SANDBOX_SWEEP_CHUNK);
  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? SANDBOX_SWEEP_BUDGET_MS);
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const prisma = getPrisma();

  /**
   * The limit a transaction may start with now: `limit`, cut so that its wait
   * for a connection and its run end by the deadline; null when too little
   * time is left to start one.
   */
  const txLimit = (limit: { maxWait: number; timeout: number }) => {
    const timeout = Math.min(limit.timeout, deadline - clock() - limit.maxWait);
    return timeout < SANDBOX_SWEEP_MIN_TX_MS ? null : { maxWait: limit.maxWait, timeout };
  };
  let outOfTime = false;
  const stop = () => {
    if (!outOfTime) {
      outOfTime = true;
      console.warn('[exampleClassroom] sweep out of time; the rest is kept until next run');
    }
  };

  const candidates = await prisma.classroom.findMany({
    where: { is_example: true, created_at: { lt: cutoff } },
    select: { id: true, _count: { select: { media_objects: true } } },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });

  /** Delete `ids` and write their one row, in one transaction; how many went. */
  const deleteRecorded = (ids: string[], limit: { maxWait: number; timeout: number }) =>
    prisma.$transaction(async tx => {
      // Prisma notices its limit only when a statement returns: the cascade,
      // one statement, would run on past it. Postgres ends it at the limit
      // (for this transaction only).
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(limit.timeout)}, true)`;
      const auditRows = await tx.auditLog.count({ where: { classroom_id: { in: ids } } });
      const result = await tx.classroom.deleteMany({
        where: { id: { in: ids }, is_example: true },
      });
      if (result.count > 0) {
        await tx.platformAuditLog.create({
          data: {
            actor_id: null,
            action: 'classroom.delete_sandboxes',
            target_type: 'classrooms',
            target_id: null,
            classroom_id: null,
            data: { classrooms: result.count, audit_rows: auditRows },
          },
        });
      }
      return result.count;
    }, limit);

  const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

  // The bucket first, outside the transactions (it calls the store): its media
  // and its hand-in files (`purgeStoredFiles`, which lists `h/` whenever there
  // is a bucket). Purged a chunk at a time, each chunk deleted right after its
  // purge, so a run with a backlog deletes as it goes instead of spending its
  // budget purging sandboxes it then has no time to delete (and purging them
  // again next run). A purge starts only while there is still time for it and
  // its chunk's delete. A sandbox whose purge fails is kept for the next run,
  // and so is one there is no time left to purge. With no bucket and no media
  // row there is nothing to call.
  const bucket = isMediaConfigured();
  const purgeReserve = CLASSROOM_DELETE_TX.maxWait + 2 * SANDBOX_SWEEP_MIN_TX_MS;
  /** Purge a sandbox's bucket objects; whether it may now be deleted. */
  const purged = async (c: (typeof candidates)[number]): Promise<boolean> => {
    const media = c._count.media_objects ?? 0;
    if (!bucket && media === 0) return true;
    if (outOfTime || deadline - clock() < purgeReserve) {
      stop();
      return false;
    }
    try {
      await purgeStoredFiles(c.id);
      if (media > 0) await purgeClassroomMedia(c.id);
      return true;
    } catch (error: unknown) {
      console.error('[exampleClassroom] bucket purge failed; kept until next run', {
        classroomId: c.id,
        error: errorMessage(error),
      });
      return false;
    }
  };

  let deleted = 0;
  // Sandboxes of the chunks that failed, retried once every chunk has gone.
  const retry: string[] = [];
  for (let i = 0; i < candidates.length && !outOfTime; i += chunkSize) {
    const chunk: string[] = [];
    for (const c of candidates.slice(i, i + chunkSize)) {
      if (await purged(c)) chunk.push(c.id);
    }
    if (chunk.length === 0) continue;
    const limit = txLimit(CLASSROOM_DELETE_TX);
    if (!limit) {
      stop();
      break;
    }
    try {
      deleted += await deleteRecorded(chunk, limit);
    } catch (error: unknown) {
      if (chunk.length === 1) {
        console.error('[exampleClassroom] sandbox delete failed; kept until next run', {
          classroomIds: chunk,
          error: errorMessage(error),
        });
        continue;
      }
      console.error('[exampleClassroom] sandbox chunk delete failed; retrying one by one', {
        classroomIds: chunk,
        error: errorMessage(error),
      });
      retry.push(...chunk);
    }
  }

  // Each sandbox of a failed chunk on its own.
  for (const id of outOfTime ? [] : retry) {
    const limit = txLimit(SANDBOX_RETRY_TX);
    if (!limit) {
      stop();
      break;
    }
    try {
      deleted += await deleteRecorded([id], limit);
    } catch (error: unknown) {
      console.error('[exampleClassroom] sandbox delete failed; kept until next run', {
        classroomIds: [id],
        error: errorMessage(error),
      });
    }
  }

  return { candidates: candidates.length, deleted, kept: candidates.length - deleted };
}
