/**
 * The locks an LTI launch's enrolment and a staff removal both take, so a
 * launch never re-creates a membership a removal is deleting, and a removal's
 * block is always seen by a launch that enrols after it.
 *
 * Transaction-scoped advisory locks, one per classroom and user and one per
 * classroom and LMS user key. Take them in this order (user, then key) inside
 * the transaction that reads the block and writes the membership.
 */

import type { Prisma } from '@classmoji/database/client';

type Tx = Pick<Prisma.TransactionClient, '$executeRaw'>;

/** Locks (classroom, user) until the caller's transaction ends. */
export async function lockClassroomUser(tx: Tx, classroomId: string, userId: string) {
  const key = `lti-classroom-user:${classroomId}:${userId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/**
 * Locks (git organization, user) until the caller's transaction ends: a
 * launch's decision that it alone put them in the class, and the clearing of it
 * (`clearLaunchEnrolment`). A launch takes it after the user and key locks.
 */
export async function lockOrganizationUser(tx: Tx, gitOrgId: string, userId: string) {
  const key = `lti-org-user:${gitOrgId}:${userId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/**
 * Locks a course link's LMS roster until the caller's transaction ends: the
 * course sync's roster write, a staff match and an undo's roster clear, so
 * none writes over another. After the user and key locks when taken together.
 */
export async function lockCourseRoster(tx: Tx, courseLinkId: string) {
  const key = `lti-roster:${courseLinkId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/** Locks (classroom, LMS user key) until the caller's transaction ends. */
export async function lockClassroomUserKey(tx: Tx, classroomId: string, userKey: string) {
  const key = `lti-classroom-key:${classroomId}:${userKey}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}
