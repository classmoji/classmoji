/**
 * The session epoch (`users.session_epoch`): better-auth's cookie cache
 * version for a user (`session.cookieCache.version` in @classmoji/auth).
 * better-auth writes the version into every `session_data` cookie it sets and
 * compares it on each cached read, reading the session row again when it
 * differs. Every event that ends a user's sessions bumps it together with the
 * row deletes, so a browser still holding an ended session's unexpired cookie
 * cache is read from the database on its next request, and finds no row.
 *
 * The events: a password reset, a password change that signs out the other
 * sessions, a revoke of one, several or the other sessions, a ban, an
 * unconfirmed sign-up's reset of an unverified account, and each change that
 * ends launch sessions (a course link unbound, rejected, deleted by another
 * link's approval or switched off, an install or platform switched off, a
 * classroom deleted).
 */

import getPrisma from '@classmoji/database';

type EpochWriter = Pick<ReturnType<typeof getPrisma>, 'user'>;

/** Bumps the session epoch of each user named (none: nothing is written). */
export async function bumpSessionEpoch(
  userIds: string | readonly string[],
  db: EpochWriter = getPrisma()
): Promise<number> {
  const ids = [...new Set(typeof userIds === 'string' ? [userIds] : userIds)].filter(Boolean);
  if (ids.length === 0) return 0;
  const { count } = await db.user.updateMany({
    where: { id: { in: ids } },
    data: { session_epoch: { increment: 1 } },
  });
  return count;
}

/**
 * The user's current epoch as better-auth's cache version: `e<epoch>`. The
 * prefix keeps it apart from `"1"`, the version better-auth writes when none
 * is configured, so no cookie written before the epoch existed ever matches.
 */
export async function readSessionEpoch(
  userId: string,
  db: EpochWriter = getPrisma()
): Promise<string> {
  const row = await db.user.findUnique({
    where: { id: userId },
    select: { session_epoch: true },
  });
  // A user with no row has no live session: a version no cookie carries.
  return row ? `e${row.session_epoch}` : 'none';
}

/**
 * Ends every launch session in a classroom (by its classroom or one of its
 * course links) and bumps those users' epochs, in ONE statement, so it can sit
 * in a batch transaction before the classroom's delete (whose cascade would
 * otherwise remove the rows with no bump).
 */
export const endClassroomLaunchSessions = (
  classroomId: string,
  db: Pick<ReturnType<typeof getPrisma>, '$executeRaw'> = getPrisma()
) => db.$executeRaw`
  WITH ended AS (
    DELETE FROM sessions
    WHERE lti_classroom_id = ${classroomId}
       OR lti_course_link_id IN (SELECT id FROM lti_course_links WHERE classroom_id = ${classroomId})
    RETURNING user_id
  )
  UPDATE users SET session_epoch = session_epoch + 1
  WHERE id IN (SELECT user_id FROM ended)`;
