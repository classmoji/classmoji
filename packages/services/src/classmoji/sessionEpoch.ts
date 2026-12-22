/**
 * The session epoch (`users.session_epoch`): better-auth's cookie cache
 * version for a user (`session.cookieCache.version` in @classmoji/auth).
 * better-auth writes the version into every `session_data` cookie it sets and
 * compares it on each cached read, reading the session row again when it
 * differs. Every event that ends a user's sessions bumps it together with the
 * row deletes, so a browser still holding an ended session's unexpired cookie
 * cache is read from the database on its next request, and finds no row.
 *
 * The events: a sign-out, a View as stopped, a password reset, a password
 * change that signs out the other sessions, a revoke of one, several or the
 * other sessions, a ban, an unconfirmed sign-up's reset of an unverified
 * account, a proven address that clears or leaves the account it was on
 * (`applyProvenAddress` in @classmoji/auth), and each change that ends launch sessions (`endLaunchSessions`: a
 * course link unbound, rejected, deleted by another link's approval or
 * switched off, an install or platform switched off, a platform's issuer,
 * auth URL, keys URL or `multi_tenant` edited, a classroom deleted, a learner
 * removed from a classroom or their LMS pairing in it undone, and one
 * confined session replaced, signed in over or found no longer standing).
 */

import getPrisma from '@classmoji/database';
import { Prisma } from '@classmoji/database/client';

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

/** Which launch sessions `endLaunchSessions` ends. */
export type LaunchSessionScope =
  /** One user's launch sessions in the classroom (a removal, a pairing undone). */
  | { classroomId: string; userId: string }
  /** Every launch session in the classroom (by the classroom or one of its course links). */
  | { classroomId: string }
  /**
   * One launch session, by its id or its token (one a launch, a sign-in or a
   * read found ended); a session that is not a launch session is left alone.
   */
  | { sessionId: string }
  | { token: string }
  /** The sessions under these course links. */
  | { linkIds: readonly string[] }
  /** The sessions under every course link of an install. */
  | { installId: string }
  /** The sessions under every course link of a platform. */
  | { platformId: string };

function launchSessionWhere(scope: LaunchSessionScope): Prisma.Sql {
  if ('userId' in scope) {
    return Prisma.sql`user_id = ${scope.userId} AND (${classroomSessions(scope.classroomId)})`;
  }
  if ('classroomId' in scope) return classroomSessions(scope.classroomId);
  if ('sessionId' in scope) {
    return Prisma.sql`id = ${scope.sessionId} AND lti_classroom_id IS NOT NULL`;
  }
  if ('token' in scope) return Prisma.sql`token = ${scope.token} AND lti_classroom_id IS NOT NULL`;
  if ('linkIds' in scope) {
    return Prisma.sql`lti_course_link_id = ANY(${[...scope.linkIds]}::text[])`;
  }
  if ('installId' in scope) {
    return Prisma.sql`lti_course_link_id IN
      (SELECT id FROM lti_course_links WHERE install_id = ${scope.installId})`;
  }
  return Prisma.sql`lti_course_link_id IN
    (SELECT id FROM lti_course_links WHERE platform_id = ${scope.platformId})`;
}

function classroomSessions(classroomId: string): Prisma.Sql {
  return Prisma.sql`lti_classroom_id = ${classroomId}
    OR lti_course_link_id IN (SELECT id FROM lti_course_links WHERE classroom_id = ${classroomId})`;
}

/**
 * The one way launch sessions end: deletes the sessions in `scope` and bumps
 * each of their users' epochs (so no cached copy is trusted again), in ONE
 * statement. A session made meanwhile is either deleted with its user bumped
 * or left alone, and the statement can sit in an interactive transaction or a
 * batch one (a classroom's delete puts it before the delete, whose cascade
 * would otherwise remove the rows with no bump). Resolves to one row: how
 * many sessions ended, and how many users were bumped.
 */
export const endLaunchSessions = (
  scope: LaunchSessionScope,
  db: Pick<ReturnType<typeof getPrisma>, '$queryRaw'> = getPrisma()
) => db.$queryRaw<[{ sessions: number; users: number }]>`
  WITH ended AS (
    DELETE FROM sessions WHERE ${launchSessionWhere(scope)}
    RETURNING user_id
  ), bumped AS (
    UPDATE users SET session_epoch = session_epoch + 1
    WHERE id IN (SELECT user_id FROM ended)
    RETURNING id
  )
  SELECT (SELECT count(*) FROM ended)::int AS sessions,
    (SELECT count(*) FROM bumped)::int AS users`;

/**
 * The cache version for one session: the user's epoch when the session's row
 * still exists, else a version no cookie carries. Read in one statement, so a
 * cookie cache written after its session ended (the row read, then a switch-off
 * deleting it and bumping the epoch, then the cache written with the new
 * epoch) never matches.
 */
export async function readSessionEpochFor(
  userId: string,
  sessionToken: string,
  db: Pick<ReturnType<typeof getPrisma>, '$queryRaw'> = getPrisma()
): Promise<string> {
  const rows = await db.$queryRaw<{ session_epoch: number; live: boolean }[]>`
    SELECT u.session_epoch,
           EXISTS (SELECT 1 FROM sessions s WHERE s.token = ${sessionToken} AND s.user_id = u.id) AS live
    FROM users u WHERE u.id = ${userId}`;
  const row = rows[0];
  return row?.live ? `e${row.session_epoch}` : 'none';
}
