import { logger, metadata } from '@trigger.dev/sdk';

/**
 * What a unit of work (one student repository) is doing right now, for the
 * instructor's operation banner.
 *
 * Kept on the run's own metadata as `current`. The banner already subscribes
 * to every run carrying the session tag, and metadata arrives with the run, so
 * no extra plumbing is needed on the way to the browser.
 *
 * Best-effort: the status line is decoration, it never fails the work.
 */
export const reportStatus = async (current: string) => {
  try {
    metadata.set('current', current);
    await metadata.flush();
  } catch (error: unknown) {
    logger.warn('Could not report status', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/**
 * Why a unit of work failed, in a word the instructor's panel can group by
 * and say plainly. Set just before the run throws; a later attempt that
 * succeeds makes it moot, since the panel reads it only from failed runs.
 */
export type FailureReason =
  | 'permission_denied'
  | 'template_not_found'
  | 'github_unreachable'
  | 'repository_deleted'
  | 'github_account_gone'
  | 'github_account_suspended'
  | 'repo_name_taken'
  | 'repo_name_too_long'
  | 'repo_missing'
  | 'team_not_own';

/**
 * `detail` is what the panel shows beside the student or team in that group
 * (the names a repo could not take); a reason without one clears an earlier
 * attempt's.
 */
export const reportFailureReason = async (reason: FailureReason, detail?: string) => {
  try {
    metadata.set('reason', reason);
    metadata.set('detail', detail ?? null);
    await metadata.flush();
  } catch (error: unknown) {
    logger.warn('Could not report failure reason', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/**
 * Why a unit of work ended without doing anything, though nothing failed, in a
 * word the instructor's panel can group by: a repo whose set-up has not
 * finished, skipped by an update; a repo another run is setting up, left to
 * it. The panel reads it only from completed runs.
 */
export type SkipReason = 'setup_not_finished' | 'set_up_elsewhere';

export const reportSkipped = async (reason: SkipReason) => {
  try {
    metadata.set('skipped', reason);
    await metadata.flush();
  } catch (error: unknown) {
    logger.warn('Could not report a skip', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
