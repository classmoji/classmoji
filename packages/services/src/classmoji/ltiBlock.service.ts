/**
 * The removal block: a staff removal's block on the ways back into a
 * classroom (`lti_launch_blocks`). Every staff removal of a student, in any
 * classroom, writes it in the removal request itself, before the request
 * starts the `remove_user_from_organization` run: one row for the user and one
 * per LMS user key linked to the user in that classroom (`linkedKeys`: the
 * keys they pair with, and the keys staff matched to them on an LMS course's
 * roster), each written for that user. The write ends the user's launch
 * sessions in that classroom.
 *
 * It blocks a person's Classmoji account and those LMS logins, not the person:
 * someone still in the LMS course whose login was never linked here may join
 * with another account.
 *
 * A row takes effect once the user it was written for holds no staff row in
 * that classroom (any role but STUDENT, one whose git step is not done included):
 * a member of the teaching team removed as a student keeps their staff role,
 * and is blocked once their last staff row there goes, whichever came first.
 * Nothing is written then: a launch, the link screen and the class invite
 * link ask `isBlocked`, which reads both, and enrol nobody a row in effect
 * names. A Github Classroom import asks `hasBlockRow` instead and enrols
 * nobody with a row, in effect or not: it would otherwise make a waiting
 * row's teaching-team member a student again.
 *
 * The write and a launch's enrolment take the same locks (`ltiLocks.ts`: the
 * classroom and user, then each classroom and key) and the launch reads the
 * block inside its locked transaction (`isBlocked`), so a launch never
 * re-creates a membership a removal is deleting.
 *
 * An undo of an LMS link (`ltiPairing`) deletes the key rows written for the
 * user it unlinks (and whose roster matches it clears), so each key's next
 * account is not blocked for them; that is
 * not a lift, since the user's own row stays.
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
import type { Prisma, Role } from '@classmoji/database/client';
import { rolesLeavingWith } from './classroomMembership.service.ts';
import { lockClassroomUser, lockClassroomUserKey } from './ltiLocks.ts';
import { endLaunchSessions } from './sessionEpoch.ts';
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

// ─── Who a student removal may name ───────────────────────────────────────────

/**
 * Why a STUDENT row is not removed at all: it is the OWNER's student view
 * (`is_test_student`), which belongs to the owner's account.
 */
export type StudentRemovalRefusalCode = 'test_student';

const REMOVAL_MESSAGES: Record<StudentRemovalRefusalCode, string> = {
  test_student: "This is the owner's student view: it is not removed from the class.",
};

export class StudentRemovalRefusal extends Error {
  readonly code: StudentRemovalRefusalCode;
  constructor(code: StudentRemovalRefusalCode) {
    super(REMOVAL_MESSAGES[code]);
    this.name = 'StudentRemovalRefusal';
    this.code = code;
  }
}

/**
 * How a STUDENT row is removed, the one rule every student removal reads (the
 * Students page, MCP `roster_remove_student`, "Undo and remove") through
 * `writeBlockForRemoval`, before anything is written:
 * - `test_student`: not at all (the OWNER's student view);
 * - `staff_member`: the user is on the class's teaching team (any staff row,
 *   one whose git step is not done included). Only the STUDENT row goes and the
 *   staff role stays; the block is written, and takes effect once their last
 *   staff row there goes;
 * - `student`: the block is written, in effect at once.
 */
export type StudentRemovalKind = 'test_student' | 'staff_member' | 'student';

export async function studentRemovalKind(
  db: Pick<Db, 'classroomMembership'> | Pick<Tx, 'classroomMembership'>,
  classroomId: string,
  userId: string
): Promise<StudentRemovalKind> {
  const rows = await db.classroomMembership.findMany({
    where: { classroom_id: classroomId, user_id: userId },
    select: { role: true, is_test_student: true },
  });
  if (rows.some(row => row.role === 'STUDENT' && row.is_test_student)) return 'test_student';
  if (rows.some(row => row.role !== 'STUDENT')) return 'staff_member';
  return 'student';
}

/**
 * A roster row staff matched to this user: `confirmed`, or their match a later
 * conflict set aside (`confirmed_at` kept, the user its candidate), as the
 * course sync leaves it once the user is no longer a student.
 */
export const staffMatchOf = (userId: string): Prisma.LtiRosterMemberWhereInput => ({
  OR: [
    { match: 'confirmed', matched_user_id: userId },
    { match: 'conflict', confirmed_at: { not: null }, candidate_user_ids: { has: userId } },
  ],
});

/**
 * The LMS user keys linked to the user in the classroom, sorted (the lock
 * order): the ones they pair with, and the ones staff matched to them on the
 * roster of an LMS course of this classroom (`staffMatchOf`; never a proposal,
 * a plain conflict or an unmatched row, which nobody has said is them). Left
 * out: a matched key that is someone else's (it pairs with them here, or is
 * linked to their account), and a match set aside for a user who pairs with
 * another key here (their own launch says that match was not them).
 */
const linkedKeys = async (tx: Tx, classroomId: string, userId: string) => {
  const paired = (
    await tx.ltiClassroomIdentity.findMany({
      where: { classroom_id: classroomId, user_id: userId },
      select: { user_key: true },
    })
  ).map(row => row.user_key);
  const matched = (
    await tx.ltiRosterMember.findMany({
      where: { ...staffMatchOf(userId), course_link: { classroom_id: classroomId } },
      select: { user_key: true, match: true },
    })
  )
    .filter(row => row.match === 'confirmed' || paired.length === 0)
    .map(row => row.user_key);
  if (matched.length === 0) return [...new Set(paired)].sort();
  const [pairings, accounts] = await Promise.all([
    tx.ltiClassroomIdentity.findMany({
      where: {
        classroom_id: classroomId,
        user_key: { in: matched },
        user_id: { not: null },
        NOT: { user_id: userId },
      },
      select: { user_key: true },
    }),
    tx.account.findMany({
      where: {
        provider_id: 'lti-linked',
        account_id: { in: matched },
        user_id: { not: userId },
      },
      select: { account_id: true },
    }),
  ]);
  const theirs = new Set([
    ...pairings.map(row => row.user_key),
    ...accounts.map(row => row.account_id),
  ]);
  return [...new Set([...paired, ...matched.filter(key => !theirs.has(key))])].sort();
};

/**
 * Staff changed who a roster row's LMS login is: its key is no longer blocked
 * for a student nobody here says it is. After the row is written, for `now`
 * (the student it names; null: no one) and `before` (the one it named): deletes
 * the key's block rows written for anyone but `now` (all of them, since a row
 * removed with its learner and made again no longer knows whom it named), or,
 * naming no one, the one written for `before`. A block stays while the login is
 * that student's by a launch (it pairs with them here, or their account holds
 * the link a launch made in any class), while another row of
 * the classroom names them for it (`staffMatchOf`), and, for anyone but
 * `before`, when a launch linked the login here and that link was undone or
 * reported. The caller holds the key's lock. Returns how many rows went.
 */
export async function freeUnmatchedKeyInTx(
  tx: Tx,
  {
    classroomId,
    userKey,
    before,
    now,
  }: { classroomId: string; userKey: string; before: string | null; now: string | null }
): Promise<number> {
  const blocks = await tx.ltiLaunchBlock.findMany({
    where: { classroom_id: classroomId, user_key: userKey, written_for: { not: null } },
    select: { id: true, written_for: true },
  });
  const candidates = blocks.filter(row =>
    now === null ? row.written_for === before : row.written_for !== now
  );
  if (candidates.length === 0) return 0;
  const pairing = await tx.ltiClassroomIdentity.findUnique({
    where: { classroom_id_user_key: { classroom_id: classroomId, user_key: userKey } },
    select: { user_id: true },
  });
  const linked = await tx.account.findFirst({
    where: { provider_id: 'lti-linked', account_id: userKey },
    select: { user_id: true },
  });
  const free: string[] = [];
  for (const { id, written_for } of candidates) {
    const userId = written_for!;
    if (pairing?.user_id === userId || linked?.user_id === userId) continue;
    if (pairing && pairing.user_id === null && userId !== before) continue;
    const named = await tx.ltiRosterMember.findFirst({
      where: {
        ...staffMatchOf(userId),
        user_key: userKey,
        course_link: { classroom_id: classroomId },
      },
      select: { id: true },
    });
    if (!named) free.push(id);
  }
  if (free.length === 0) return 0;
  return (await tx.ltiLaunchBlock.deleteMany({ where: { id: { in: free } } })).count;
}

/**
 * Writes the block for a student's removal: one row for the user and one per
 * key linked to the user in the classroom (`linkedKeys`), each `written_for`
 * the user. Takes
 * the user's lock first, then reads the keys and takes each key's lock, in
 * the transaction `db` is (or a new one). A row already written for this user
 * is not written again, but takes this removal's date; a key blocked for someone else too gets this user's
 * own row, so letting one of them back in frees nothing of the other's. Ends the user's launch sessions
 * in the classroom. Returns how many rows it wrote, how many keys are linked
 * to the user there, and whether the user is on the teaching team (`staff`:
 * the rows wait on their staff role, `isBlocked`). Throws
 * `StudentRemovalRefusal`, writing nothing, for the OWNER's student view.
 */
export async function writeBlockForRemoval(
  db: Db | Tx,
  {
    classroomId,
    userId,
    writtenBy,
  }: { classroomId: string; userId: string; writtenBy: string | null }
): Promise<{ written: number; keys: number; staff: boolean }> {
  return inTransaction(db, async tx => {
    await lockClassroomUser(tx, classroomId, userId);
    // Read under the lock, before anything is written.
    const kind = await studentRemovalKind(tx, classroomId, userId);
    if (kind === 'test_student') throw new StudentRemovalRefusal(kind);
    // Read after the user's lock: a launch pairing a new key with this user
    // holds that lock while it writes the pairing.
    const found = await linkedKeys(tx, classroomId, userId);
    for (const key of found) await lockClassroomUserKey(tx, classroomId, key);
    // Again under their locks: staff may have corrected a match meanwhile.
    const linked = new Set(await linkedKeys(tx, classroomId, userId));
    const keys = found.filter(key => linked.has(key));

    const existing = await tx.ltiLaunchBlock.findMany({
      where: { classroom_id: classroomId, written_for: userId },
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
    // A removal again renews the date an invitation is held against (`inviteIsStale`).
    if (existing.length > 0) {
      await tx.ltiLaunchBlock.updateMany({
        where: { classroom_id: classroomId, written_for: userId },
        data: { created_at: new Date() },
      });
    }
    if (rows.length > 0) await tx.ltiLaunchBlock.createMany({ data: rows });
    // The removal ends the user's launch sessions in this classroom at once
    // (`endLaunchSessions`: their rows go and the user's session epoch moves),
    // under the same locks, so no launch inserts one after this delete.
    await endLaunchSessions({ classroomId, userId }, tx);
    return { written: rows.length, keys: keys.length, staff: kind === 'staff_member' };
  });
}

/**
 * The rows in effect in the classroom: those written for a user who holds no
 * staff row there (any role but STUDENT, one whose git step is not
 * done included). A row written for no one is always in effect.
 */
const inEffect = (classroomId: string): Prisma.LtiLaunchBlockWhereInput => ({
  OR: [
    { written_for: null },
    {
      written_for_user: {
        classroom_memberships: { none: { classroom_id: classroomId, role: { not: 'STUDENT' } } },
      },
    },
  ],
});

/**
 * True when a row in effect (`inEffect`) names the user or the LMS user key in
 * the classroom: a launch asks it inside its transaction after taking the
 * locks, and so do the link screen, the class invite link and a launch
 * session's every read (`liveConfinedSession`).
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
    where: { classroom_id: classroomId, AND: [{ OR: subjects }, inEffect(classroomId)] },
    select: { id: true },
  });
  return row !== null;
}

/**
 * True when the classroom holds a block row naming the user or written for
 * them, in effect or not (a teaching-team member's waits on their staff role).
 * The Github Classroom import skips such a user, and removing a staff role
 * says when it makes such a row apply.
 */
export async function hasBlockRow(
  db: Db | Tx,
  { classroomId, userId }: { classroomId: string; userId: string }
): Promise<boolean> {
  const row = await db.ltiLaunchBlock.findFirst({
    where: { classroom_id: classroomId, OR: [{ user_id: userId }, { written_for: userId }] },
    select: { id: true },
  });
  return row !== null;
}

/**
 * What removing a staff role does to a removal block written for the person:
 * `null` when it makes none apply; `'applies'` when the block applies and
 * their removal as a student went through; `'applies_enrolled'` when it
 * applies while their STUDENT row is still there (that removal never
 * finished), so they stay on the roster and every launch is refused.
 */
export type StaffRemovalBlock = 'applies' | 'applies_enrolled' | null;

/**
 * Whether removing the user's staff role `role` makes a block row for them
 * apply: they have one (`hasBlockRow`) and hold no staff row in the classroom
 * beyond the rows that leave with `role` (`rolesLeavingWith`: an OWNER row
 * takes the ASSISTANT one), one whose git step is not done included; and whether
 * a STUDENT row of theirs (not a creator's test student) is still there.
 *
 * Read after the removal is queued: it counts neither the rows the removal
 * deletes nor the STUDENT row it leaves, so it answers the same whether or not
 * the run has finished. The web Staff page and MCP `staff_remove` say so in
 * their answer.
 */
export async function staffRemovalAppliesBlock(
  { classroomId, userId, role }: { classroomId: string; userId: string; role: Role },
  db: Db | Tx = getPrisma()
): Promise<StaffRemovalBlock> {
  const [row, otherStaff, studentRows] = await Promise.all([
    hasBlockRow(db, { classroomId, userId }),
    db.classroomMembership.count({
      where: {
        classroom_id: classroomId,
        user_id: userId,
        role: { notIn: ['STUDENT', ...rolesLeavingWith(role)] },
      },
    }),
    db.classroomMembership.count({
      where: {
        classroom_id: classroomId,
        user_id: userId,
        role: 'STUDENT',
        is_test_student: false,
      },
    }),
  ]);
  if (!row || otherStaff > 0) return null;
  return studentRows > 0 ? 'applies_enrolled' : 'applies';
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
  /** Whether the user holds a staff row there: the block waits on it (`isBlocked`). */
  staff: boolean;
}

/**
 * The students blocked in the classroom, one entry per user a removal wrote
 * rows for (a member of the teaching team included, `staff`), oldest first. For the classroom's OWNER only: the surfaces gate it.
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
      where: { classroom_id: classroomId, user_id: { in: userIds } },
      select: { user_id: true, role: true },
    }),
  ]);
  const byId = new Map(users.map(user => [user.id, user]));
  const members = new Set(memberships.filter(m => m.role === 'STUDENT').map(m => m.user_id));
  const staff = new Set(memberships.filter(m => m.role !== 'STUDENT').map(m => m.user_id));
  return userIds.map(userId => ({
    userId,
    name: byId.get(userId)?.name ?? null,
    image: byId.get(userId)?.image ?? null,
    removedAt: firstWritten.get(userId)!,
    hasMembership: members.has(userId),
    staff: staff.has(userId),
  }));
}
