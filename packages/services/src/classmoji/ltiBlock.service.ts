/**
 * The removal block: a staff removal's block on LTI launches into a classroom
 * (`lti_launch_blocks`). Every staff removal of a student, in any classroom,
 * writes it in the removal request itself, before the request starts the
 * `remove_user_from_organization` run: one row for the user and one per LMS
 * user key the user pairs with in that classroom (`lti_classroom_identities`),
 * each written for that user. A launch enrols nobody a row names, and the
 * write ends the user's launch sessions in that classroom.
 *
 * The write and a launch's enrolment take the same locks (`ltiLocks.ts`: the
 * classroom and user, then each classroom and key) and the launch reads the
 * block inside its locked transaction (`isBlocked`), so a launch never
 * re-creates a membership a removal is deleting.
 *
 * Only the classroom's OWNER lifts a block: "Removed students" on the Students
 * page, MCP `roster_block_lift`, or adding the student back (the roster add
 * and the claim of a roster invite, which lift it inside their own
 * transaction through `liftBlockInTx`). Lifting deletes every row written for
 * that user in that classroom, and is recorded (STUDENT_ROSTER, DELETE, on the
 * person, `launch_block: 'lifted'`).
 *
 * The surfaces gate who may call these; the service scopes every read and
 * write to the classroom it is given.
 */

import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { lockClassroomUser, lockClassroomUserKey } from './ltiLocks.ts';
import { bumpSessionEpoch } from './sessionEpoch.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';

type Tx = Prisma.TransactionClient;
type Db = ReturnType<typeof getPrisma>;

/** Runs `work` in `db` when it is a transaction already, else in a new one. */
const inTransaction = <T>(db: Db | Tx, work: (tx: Tx) => Promise<T>): Promise<T> =>
  '$transaction' in db ? (db as Db).$transaction(work) : work(db as Tx);

/** The LMS user keys the user pairs with in the classroom, sorted (the lock order). */
const pairedKeys = async (tx: Tx, classroomId: string, userId: string) => {
  const rows = await tx.ltiClassroomIdentity.findMany({
    where: { classroom_id: classroomId, user_id: userId },
    select: { user_key: true },
  });
  return [...new Set(rows.map(row => row.user_key))].sort();
};

/**
 * Writes the block for a student's removal: one row for the user and one per
 * key the user pairs with in the classroom, each `written_for` the user. Takes
 * the user's lock first, then reads the keys and takes each key's lock, in
 * the transaction `db` is (or a new one). A row that exists already (for the
 * user, or for the key) is not written again. Returns how many rows it wrote
 * and how many keys the user pairs with there.
 */
export async function writeBlockForRemoval(
  db: Db | Tx,
  {
    classroomId,
    userId,
    writtenBy,
  }: { classroomId: string; userId: string; writtenBy: string | null }
): Promise<{ written: number; keys: number }> {
  return inTransaction(db, async tx => {
    await lockClassroomUser(tx, classroomId, userId);
    // Read after the user's lock: a launch pairing a new key with this user
    // holds that lock while it writes the pairing.
    const keys = await pairedKeys(tx, classroomId, userId);
    for (const key of keys) await lockClassroomUserKey(tx, classroomId, key);

    const existing = await tx.ltiLaunchBlock.findMany({
      where: {
        classroom_id: classroomId,
        OR: [{ user_id: userId }, ...(keys.length > 0 ? [{ user_key: { in: keys } }] : [])],
      },
      select: { user_id: true, user_key: true },
    });
    const blockedKeys = new Set(existing.map(row => row.user_key).filter(Boolean));
    const rows: Prisma.LtiLaunchBlockCreateManyInput[] = [];
    if (!existing.some(row => row.user_id === userId)) {
      rows.push({
        classroom_id: classroomId,
        user_id: userId,
        written_for: userId,
        written_by: writtenBy,
      });
    }
    for (const key of keys) {
      if (blockedKeys.has(key)) continue;
      rows.push({
        classroom_id: classroomId,
        user_key: key,
        written_for: userId,
        written_by: writtenBy,
      });
    }
    if (rows.length > 0) await tx.ltiLaunchBlock.createMany({ data: rows });
    // The removal ends the user's launch sessions in this classroom at once:
    // their rows go and the user's session epoch moves, under the same locks,
    // so no launch inserts one after this delete.
    const ended = await tx.$queryRaw<{ user_id: string }[]>`
      DELETE FROM sessions WHERE lti_classroom_id = ${classroomId} AND user_id = ${userId}
      RETURNING user_id`;
    if (ended.length > 0) await bumpSessionEpoch(userId, tx);
    return { written: rows.length, keys: keys.length };
  });
}

/**
 * True when a block names the user or the LMS user key in the classroom. A
 * launch calls it inside its transaction, after taking the locks.
 */
export async function isBlocked(
  db: Db | Tx,
  { classroomId, userId, userKey }: { classroomId: string; userId?: string; userKey?: string }
): Promise<boolean> {
  const subjects: Prisma.LtiLaunchBlockWhereInput[] = [];
  if (userId) subjects.push({ user_id: userId });
  if (userKey) subjects.push({ user_key: userKey });
  if (subjects.length === 0) return false;
  const row = await db.ltiLaunchBlock.findFirst({
    where: { classroom_id: classroomId, OR: subjects },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Deletes every block row written for the user in the classroom, inside the
 * caller's transaction, under the same locks (the user's, then each key's the
 * rows name). Returns how many rows it deleted; the caller records the lift
 * after its transaction commits (`recordLift`).
 */
export async function liftBlockInTx(tx: Tx, classroomId: string, userId: string) {
  await lockClassroomUser(tx, classroomId, userId);
  const rows = await tx.ltiLaunchBlock.findMany({
    where: { classroom_id: classroomId, written_for: userId },
    select: { user_key: true },
  });
  if (rows.length === 0) return 0;
  const keys = [
    ...new Set(rows.map(row => row.user_key).filter((key): key is string => !!key)),
  ].sort();
  for (const key of keys) await lockClassroomUserKey(tx, classroomId, key);
  const { count } = await tx.ltiLaunchBlock.deleteMany({
    where: { classroom_id: classroomId, written_for: userId },
  });
  return count;
}

/**
 * True when an invite sent at `invitedAt` predates the person's removal from
 * the classroom (no later than the newest block row written for them). Only
 * an invite sent after the removal is the staff adding them back; a claim
 * enrols nobody from a stale one and lifts nothing. Takes the user's lock
 * before reading, as a launch does, inside the caller's transaction.
 */
export async function inviteIsStale(
  tx: Tx,
  classroomId: string,
  userId: string,
  invitedAt: Date
): Promise<boolean> {
  await lockClassroomUser(tx, classroomId, userId);
  const newest = await tx.ltiLaunchBlock.findFirst({
    where: { classroom_id: classroomId, written_for: userId },
    orderBy: { created_at: 'desc' },
    select: { created_at: true },
  });
  return newest !== null && invitedAt.getTime() <= newest.created_at.getTime();
}

/**
 * Records a removal's block that wrote `rows` rows, for `actor` (nothing when
 * none was written). The removal request writes it once the block commits and
 * before it starts the removal run, so the block is on record whatever the
 * run does: a run that fails or never starts leaves the block in place (the
 * student stays enrolled, and launches stay refused until the removal goes
 * through or the OWNER lifts it).
 */
export function recordBlockWrite(
  actor: AuditActor | null,
  { classroomId, userId, rows }: { classroomId: string; userId: string; rows: number }
): Promise<ServiceAudit> {
  if (rows === 0) return Promise.resolve(NO_SERVICE_AUDIT);
  return recordForActor(actor, {
    classroomId,
    resourceType: 'STUDENT_ROSTER',
    resourceId: userId,
    action: 'UPDATE',
    data: { user_id: userId, launch_block: 'written', rows },
  });
}

/** Records a lift that deleted `rows` rows, for `actor` (nothing when none was deleted). */
export function recordLift(
  actor: AuditActor | null,
  { classroomId, userId, rows }: { classroomId: string; userId: string; rows: number }
): Promise<ServiceAudit> {
  if (rows === 0) return Promise.resolve(NO_SERVICE_AUDIT);
  return recordForActor(actor, {
    classroomId,
    resourceType: 'STUDENT_ROSTER',
    resourceId: userId,
    action: 'DELETE',
    data: { user_id: userId, launch_block: 'lifted', rows },
  });
}

/**
 * The OWNER's lift ("Let back in", MCP `roster_block_lift`): deletes every row
 * written for the user in the classroom and records it for `actor`. Lifting a
 * user with no block deletes and records nothing (`lifted: 0`).
 */
export async function liftBlock({
  classroomId,
  userId,
  actor,
}: {
  classroomId: string;
  userId: string;
  actor: AuditActor | null;
}): Promise<{ lifted: number; audit: ServiceAudit }> {
  const lifted = await getPrisma().$transaction(tx => liftBlockInTx(tx, classroomId, userId));
  const audit = await recordLift(actor, { classroomId, userId, rows: lifted });
  return { lifted, audit };
}

export interface BlockedStudent {
  userId: string;
  name: string | null;
  image: string | null;
  /** When the first of the user's rows was written. */
  removedAt: Date;
  /** Whether the user is still a STUDENT in the classroom (a removal not finished). */
  hasMembership: boolean;
}

/**
 * The students blocked in the classroom, one entry per user a removal wrote
 * rows for, oldest first. For the classroom's OWNER only: the surfaces gate it.
 */
export async function listBlockedForOwner(classroomId: string): Promise<BlockedStudent[]> {
  const prisma = getPrisma();
  const rows = await prisma.ltiLaunchBlock.findMany({
    where: { classroom_id: classroomId, written_for: { not: null } },
    select: { written_for: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });
  const firstWritten = new Map<string, Date>();
  for (const row of rows) {
    if (row.written_for && !firstWritten.has(row.written_for)) {
      firstWritten.set(row.written_for, row.created_at);
    }
  }
  const userIds = [...firstWritten.keys()];
  if (userIds.length === 0) return [];
  const [users, memberships] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, image: true },
    }),
    prisma.classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: { in: userIds }, role: 'STUDENT' },
      select: { user_id: true },
    }),
  ]);
  const byId = new Map(users.map(user => [user.id, user]));
  const members = new Set(memberships.map(m => m.user_id));
  return userIds.map(userId => ({
    userId,
    name: byId.get(userId)?.name ?? null,
    image: byId.get(userId)?.image ?? null,
    removedAt: firstWritten.get(userId)!,
    hasMembership: members.has(userId),
  }));
}
