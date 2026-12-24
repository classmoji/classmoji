/**
 * Ending a Classmoji-accounts pairing: the OWNER's undo, a platform admin's
 * undo, and the learner's report ("This isn't my account").
 *
 * A pairing is a classroom's `lti_classroom_identities` row naming an LMS user
 * key and a regular account (a Classmoji-accounts classroom only:
 * `lti_learner_accounts = 'classmoji'`). Ending it in a classroom, under the
 * launch's locks (`ltiLocks.ts`: the classroom and user, then each key):
 *   - clears the row's user and stamps `undone_at`, so the key's next launch
 *     there shows the link screen again;
 *   - deletes that key's and user's course identities and grade targets on
 *     the classroom's course links;
 *   - ends the user's confined sessions there (rows deleted, session epoch
 *     bumped).
 * Work, repositories, grades and memberships stay with the account, and no
 * other classroom's rows change. A removal's launch block on the user stays:
 * only the OWNER's lift paths (`ltiBlock`) end one. The OWNER's and a
 * platform admin's undo delete the block rows on the unpaired keys that were
 * written for that user (`unpairInTx`'s `clearKeyBlocks`), so the next
 * account a key links to does not inherit the user's removal; a learner's
 * report keeps them. A launch-only account's pairing is never ended: it would
 * leave that account with no way in.
 *
 * WHO (the surfaces gate; this module scopes every read and write to the ids
 * it is given):
 *   - `undoPairing`: the classroom's OWNER (Students page, MCP
 *     `lti_pairing_undo`). Keeps the key's `lti-linked` Account. "Undo and
 *     remove" then removes the student the way a roster removal does.
 *   - `undoPairingEverywhere`: a platform admin (apps/admin), every classroom,
 *     and every `lti-linked` Account of the user. Its platform row is written
 *     in the same transaction.
 *   - `reportPairing`: the learner, from the confined session of that
 *     classroom; deletes the key's `lti-linked` Account when it names them,
 *     and tells the classroom's OWNERs.
 *   - `reportEverywhere`: the learner, from their account page, for one of
 *     their linked identities: the report in every classroom that key pairs
 *     with them, then the Account.
 *
 * Audit: `LTI_CONNECTION` / DELETE on the person (`resource_id` their user
 * id), after the commit, for the caller's actor; ids and counts only, never a
 * key.
 */

import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import type { Prisma, Role } from '@classmoji/database/client';
import { gitUsername } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import { tasks } from '@trigger.dev/sdk';
import {
  NO_SERVICE_AUDIT,
  addServiceAudit,
  recordForActor,
  recordPlatformAudit,
  type AuditActor,
  type PlatformAuditRow,
  type ServiceAudit,
} from './audit.service.ts';
import {
  StudentRemovalRefusal,
  recordBlockWrite,
  staffMatchOf,
  writeBlockForRemoval,
} from './ltiBlock.service.ts';
import { PAIRING_PROVIDER } from './ltiLaunch.service.ts';
import { lockClassroomUser, lockClassroomUserKey, lockCourseRoster } from './ltiLocks.ts';
import { MASK_LOGIN_PROVIDERS, maskAccount, maskLogin } from './ltiMask.ts';
import { createNotifications } from './notification.service.ts';
import {
  REMOVAL_IDEMPOTENCY_TTL,
  RemovalTriggerTimeout,
  buildRemoveUserPayload,
  withinRemovalBudget,
} from './removeUserPayload.ts';
import { endLaunchSessions } from './sessionEpoch.ts';

type Tx = Prisma.TransactionClient;
type Db = ReturnType<typeof getPrisma>;

/** The Account that names a key's linked account across classrooms. */
const LINKED_PROVIDER = PAIRING_PROVIDER.classmoji;

// ─── Refusals ─────────────────────────────────────────────────────────────────

export type PairingRefusalCode =
  | 'not_classmoji_mode'
  | 'launch_only'
  | 'not_paired'
  | 'not_a_student'
  | 'not_removable'
  | 'no_session';

const MESSAGES: Record<PairingRefusalCode, string> = {
  not_classmoji_mode: 'This class does not link LMS learners to Classmoji accounts.',
  launch_only: 'This account was made by an LMS launch, so its LMS link cannot be undone.',
  not_paired: 'That account is not linked to an LMS user in this class.',
  not_a_student: 'That person is not a student in this class.',
  not_removable: "This is the owner's student view: it is not removed from the class.",
  no_session: 'Open this class from your LMS first.',
};

/**
 * What the web and the MCP answer an OWNER whose invite to the classroom is
 * not accepted, before undoing an LMS link (`undoPairing`): the undo is an
 * accepted owner's, as the rest of the LTI setup is. Recorded as `role`.
 */
export const UNDO_NOT_ACCEPTED_TEXT = 'Accept your invite to this class to undo an LMS link.';

/**
 * Whether the caller's membership may undo an LMS link, the one rule the web
 * and the MCP read before `undoPairing`: an accepted OWNER only. Answers
 * `not_accepted` (shown as `UNDO_NOT_ACCEPTED_TEXT`, recorded as `role`), or
 * null.
 */
export function undoPairingRefusal(
  membership: { role: string; has_accepted_invite: boolean } | null | undefined
): 'not_accepted' | null {
  return membership?.role === 'OWNER' && membership.has_accepted_invite ? null : 'not_accepted';
}

export class LtiPairingRefusal extends Error {
  readonly code: PairingRefusalCode;
  constructor(code: PairingRefusalCode) {
    super(MESSAGES[code]);
    this.name = 'LtiPairingRefusal';
    this.code = code;
  }
}

const refuse = (code: PairingRefusalCode): never => {
  throw new LtiPairingRefusal(code);
};

// ─── Ending one classroom's pairing ───────────────────────────────────────────

interface Unpaired {
  classroomId: string;
  /** How many LMS user keys the user paired with there (at most one). */
  keys: number;
  courseIdentities: number;
  gradeTargets: number;
  rosterMatches: number;
  endedSessions: number;
  /** Block rows on the keys that were written for this user (null: not asked to clear them). */
  keyBlocksCleared: number | null;
}

/**
 * Ends the user's pairing in one classroom, inside the caller's transaction,
 * under the launch's locks: the user's first, then (read after it, so no
 * launch pairs a new key meanwhile) each key's. `onlyKey` limits it to a
 * pairing with that key. Returns null when the user pairs with no key there
 * (or not with `onlyKey`): nothing is written.
 *
 * `clearKeyBlocks` (the OWNER's and a platform admin's undo) also deletes
 * every key's block row written for this user in the classroom: the paired
 * key's, and those of the logins staff had matched to them on a course roster
 * (`linkedKeys`, ./ltiBlock.service.ts), whose matches this clears. A key was
 * blocked only because it was this user's, and once it is no one's the next
 * account it links to must not inherit this user's removal. The user's own
 * row stays. A learner's report never clears them: a removed learner
 * could otherwise free their key and link another account.
 */
async function unpairInTx(
  tx: Tx,
  classroomId: string,
  userId: string,
  onlyKey?: string,
  { clearKeyBlocks = false }: { clearKeyBlocks?: boolean } = {}
): Promise<Unpaired | null> {
  await lockClassroomUser(tx, classroomId, userId);
  const rows = await tx.ltiClassroomIdentity.findMany({
    where: { classroom_id: classroomId, user_id: userId },
    select: { id: true, user_key: true },
  });
  const pairings = onlyKey ? rows.filter(row => row.user_key === onlyKey) : rows;
  if (pairings.length === 0) return null;
  const keys = [...new Set(pairings.map(row => row.user_key))].sort();
  // Read under the user's lock, which every removal holds while it writes them.
  const blockedKeys = clearKeyBlocks
    ? (
        await tx.ltiLaunchBlock.findMany({
          where: { classroom_id: classroomId, written_for: userId, user_key: { not: null } },
          select: { user_key: true },
        })
      ).map(row => row.user_key!)
    : [];
  for (const key of [...new Set([...keys, ...blockedKeys])].sort()) {
    await lockClassroomUserKey(tx, classroomId, key);
  }

  await tx.ltiClassroomIdentity.updateMany({
    where: { id: { in: pairings.map(row => row.id) } },
    data: { user_id: null, undone_at: new Date() },
  });
  const keyBlocks = clearKeyBlocks
    ? await tx.ltiLaunchBlock.deleteMany({
        where: { classroom_id: classroomId, user_key: { in: blockedKeys }, written_for: userId },
      })
    : null;
  const onClassroomLinks = { course_link: { classroom_id: classroomId } };
  const userOrKeys = [{ user_id: userId }, { user_key: { in: keys } }];
  // The course rosters' matches of the user or the keys are cleared (the
  // next course sync matches again), a held conflict that set the user aside
  // included, under each roster's lock, in id order.
  const links = await tx.ltiCourseLink.findMany({
    where: { classroom_id: classroomId },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const link of links) await lockCourseRoster(tx, link.id);
  const rosterMatches = await tx.ltiRosterMember.updateMany({
    where: {
      ...onClassroomLinks,
      OR: [
        { matched_user_id: userId },
        { proposed_user_id: userId },
        staffMatchOf(userId),
        { user_key: { in: keys }, match: { not: 'none' } },
      ],
    },
    data: {
      match: 'none',
      matched_user_id: null,
      proposed_user_id: null,
      candidate_user_ids: [],
      proposal_flagged: false,
      confirmed_by: null,
      confirmed_at: null,
    },
  });
  const courseIdentities = await tx.ltiCourseIdentity.deleteMany({
    where: { ...onClassroomLinks, OR: userOrKeys },
  });
  const gradeTargets = await tx.ltiGradeTarget.deleteMany({
    where: { ...onClassroomLinks, OR: userOrKeys },
  });
  // The user's launch sessions in this classroom end at once: their rows go
  // and the user's epoch moves, under the same locks, so no launch inserts
  // one after this delete.
  const [ended] = await endLaunchSessions({ classroomId, userId }, tx);
  return {
    classroomId,
    keys: keys.length,
    courseIdentities: courseIdentities.count,
    gradeTargets: gradeTargets.count,
    rosterMatches: rosterMatches.count,
    endedSessions: ended.sessions,
    keyBlocksCleared: keyBlocks ? keyBlocks.count : null,
  };
}

/** Deletes the key's `lti-linked` Account when it names this user (never another's). */
async function deleteLinkedAccount(tx: Tx, userId: string, userKey: string | null) {
  const { count } = await tx.account.deleteMany({
    where: {
      provider_id: LINKED_PROVIDER,
      user_id: userId,
      ...(userKey ? { account_id: userKey } : {}),
    },
  });
  return count;
}

/** Refuses a launch-only account (and a user that does not exist, as not paired). */
async function assertRegularAccount(db: Db | Tx, userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { lti_created_at: true },
  });
  if (!user) return refuse('not_paired');
  if (user.lti_created_at) refuse('launch_only');
}

/** Refuses a classroom that does not link LMS learners to Classmoji accounts. */
async function assertClassmojiMode(db: Db | Tx, classroomId: string) {
  const classroom = await db.classroom.findUnique({
    where: { id: classroomId },
    select: { lti_learner_accounts: true },
  });
  if (classroom?.lti_learner_accounts !== 'classmoji') refuse('not_classmoji_mode');
}

/** A pairing's audit data: counts only, never a key. */
const auditData = (unpaired: Unpaired, extra: Record<string, unknown>) => ({
  kind: 'pairing',
  keys: unpaired.keys,
  course_identities: unpaired.courseIdentities,
  grade_targets: unpaired.gradeTargets,
  roster_matches: unpaired.rosterMatches,
  ended_sessions: unpaired.endedSessions,
  ...(unpaired.keyBlocksCleared === null ? {} : { key_blocks_cleared: unpaired.keyBlocksCleared }),
  ...extra,
});

// ─── The OWNER's undo ─────────────────────────────────────────────────────────

/**
 * How "Undo and remove" started the removal: its run; `not_started` when
 * Trigger.dev refused it; `timed_out` when it did not answer within the
 * budget, so the removal may or may not have started.
 */
export type RemovalStart = { runId: string } | { error: 'not_started' | 'timed_out' };

export interface UndoResult {
  keys: number;
  endedSessions: number;
  /** "Undo and remove" only: how its removal started (null for a plain undo). */
  removal: RemovalStart | null;
  /** "Undo and remove": the removal block is written (false for a plain undo). */
  blocked: boolean;
  /**
   * "Undo and remove" of a member of the teaching team: only the STUDENT row
   * goes, their staff role stays, and the block waits on it (`isBlocked`).
   */
  staff: boolean;
  audit: ServiceAudit;
}

/**
 * The OWNER's undo in one classroom, for a student or former student (no
 * membership is needed: a removed student may still be paired). Refused in a
 * classroom that does not link LMS learners to Classmoji accounts
 * (`not_classmoji_mode`), for a user with no pairing there (`not_paired`:
 * any id not paired here, whether or not it names an account), for a
 * launch-only account paired there (`launch_only`); with `remove`, for a user
 * who is not a STUDENT there (`not_a_student`) or whose STUDENT row is the
 * OWNER's student view (`not_removable`, `studentRemovalKind`), before
 * anything changes.
 *
 * `remove: true` ("Undo and remove") also writes the removal block in the
 * same transaction, after the pairing is cleared (so it names the user and no
 * key; for a member of the teaching team it waits on their staff role, which
 * stays), records it, and starts the `remove_user_from_organization` run with
 * the payload a roster removal builds (the same idempotency key as MCP
 * `roster_remove_student`, so a retry does not start a second run), once and
 * within the roster removal's budget. The run records the removal itself;
 * the caller decides whether to wait for it.
 */
export async function undoPairing({
  classroomId,
  userId,
  actor,
  remove = false,
}: {
  classroomId: string;
  userId: string;
  actor: AuditActor | null;
  remove?: boolean;
}): Promise<UndoResult> {
  const prisma = getPrisma();
  await assertClassmojiMode(prisma, classroomId);
  // The pairing in this classroom first: an id that is not paired here
  // answers the same whatever account it names.
  const pairing = await prisma.ltiClassroomIdentity.findFirst({
    where: { classroom_id: classroomId, user_id: userId },
    select: { user: { select: { lti_created_at: true } } },
  });
  if (!pairing) refuse('not_paired');
  if (pairing?.user?.lti_created_at) refuse('launch_only');
  const membership = remove
    ? await prisma.classroomMembership.findFirst({
        where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
        select: { id: true, has_accepted_invite: true },
      })
    : null;
  if (remove && !membership) refuse('not_a_student');

  const { unpaired, blockRows, staff } = await prisma.$transaction(async tx => {
    const unpaired = await unpairInTx(tx, classroomId, userId, undefined, {
      clearKeyBlocks: true,
    });
    if (!unpaired) return refuse('not_paired');
    // The block write refuses the OWNER's student view (the rule every
    // student removal reads), and the unpairing rolls back with it.
    const block = remove
      ? await writeBlockForRemoval(tx, {
          classroomId,
          userId,
          writtenBy: actor?.userId ?? null,
        }).catch(error => {
          if (error instanceof StudentRemovalRefusal) refuse('not_removable');
          throw error;
        })
      : null;
    return { unpaired, blockRows: block?.written ?? 0, staff: block?.staff ?? false };
  });

  let audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: userId,
    action: 'DELETE',
    data: auditData(unpaired, { user_id: userId, removed: remove }),
  });
  if (!remove || !membership) {
    return {
      keys: unpaired.keys,
      endedSessions: unpaired.endedSessions,
      removal: null,
      blocked: false,
      staff: false,
      audit,
    };
  }
  // The block is on record before the run is asked for, as a roster removal's.
  audit = addServiceAudit(
    audit,
    await recordBlockWrite(actor, { classroomId, userId, rows: blockRows })
  );
  // The run a roster removal starts (same idempotency key as MCP
  // `roster_remove_student`), asked for once within its budget. A trigger
  // that fails or runs out of time is logged and reported; the block stays.
  let removal: RemovalStart = { error: 'not_started' };
  try {
    const payload = await removalPayload({ classroomId, userId, membership, actor });
    if (payload) {
      const run = await withinRemovalBudget(
        tasks.trigger(
          'remove_user_from_organization',
          { payload },
          {
            idempotencyKey: `roster-remove-student:${classroomId}:${membership.id}`,
            idempotencyKeyTTL: REMOVAL_IDEMPOTENCY_TTL,
          },
          { retry: { maxAttempts: 1 } }
        )
      );
      removal = { runId: run.id };
    }
  } catch (error) {
    console.error('[lti-pairing] the removal run did not start:', error);
    reportError(error, { surface: 'lti.pairing.removal', tags: { user_id: userId } });
    if (error instanceof RemovalTriggerTimeout) removal = { error: 'timed_out' };
  }
  return {
    keys: unpaired.keys,
    endedSessions: unpaired.endedSessions,
    removal,
    blocked: true,
    staff,
    audit,
  };
}

/**
 * The roster removal payload for a STUDENT, built field by field from
 * database records (`buildRemoveUserPayload`), or null when the classroom is
 * gone.
 */
async function removalPayload({
  classroomId,
  userId,
  membership,
  actor,
}: {
  classroomId: string;
  userId: string;
  membership: { id: string; has_accepted_invite: boolean };
  actor: AuditActor | null;
}) {
  const prisma = getPrisma();
  const [classroom, identity] = await Promise.all([
    prisma.classroom.findUnique({
      where: { id: classroomId },
      include: { git_organization: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: GIT_IDENTITY }),
  ]);
  if (!classroom) return null;
  return buildRemoveUserPayload({
    user: {
      id: userId,
      login: gitUsername(identity, classroom.git_organization?.provider),
      has_accepted_invite: membership.has_accepted_invite,
    },
    classroom,
    role: 'STUDENT',
    auditActor: actor,
  });
}

// ─── A platform admin's undo ──────────────────────────────────────────────────

/**
 * Ends the user's pairing in every Classmoji-accounts classroom where they
 * pair (only with `userKey` when given), then deletes their `lti-linked`
 * Account for that key (every one of theirs without a key), inside the
 * caller's transaction. `not_paired` when there was nothing to end.
 */
async function unpairEverywhereInTx(
  tx: Tx,
  userId: string,
  userKey: string | null,
  clearKeyBlocks: boolean
) {
  const classroomIds = await classmojiClassroomsPairing(tx, userId, userKey);
  const unpaired: Unpaired[] = [];
  for (const classroomId of classroomIds) {
    const one = await unpairInTx(tx, classroomId, userId, userKey ?? undefined, {
      clearKeyBlocks,
    });
    if (one) unpaired.push(one);
  }
  const linkedAccounts = await deleteLinkedAccount(tx, userId, userKey);
  if (unpaired.length === 0 && linkedAccounts === 0) return refuse('not_paired');
  return { unpaired, linkedAccounts };
}

/**
 * A platform admin's undo: the OWNER's undo in every Classmoji-accounts
 * classroom where the user pairs, and every `lti-linked` Account of theirs.
 * The platform row (`lti.pairing.undo`, ids and counts) is written in the
 * same transaction: both or neither. Refused for a launch-only account;
 * `not_paired` when there was nothing to end.
 */
export async function undoPairingEverywhere({
  userId,
  adminId,
}: {
  userId: string;
  adminId: string;
}): Promise<{ classrooms: number; endedSessions: number; linkedAccounts: number }> {
  const prisma = getPrisma();
  await assertRegularAccount(prisma, userId);
  return prisma.$transaction(async tx => {
    const { unpaired, linkedAccounts } = await unpairEverywhereInTx(tx, userId, null, true);
    const endedSessions = unpaired.reduce((sum, one) => sum + one.endedSessions, 0);
    const row: PlatformAuditRow = {
      actor_id: adminId,
      action: 'lti.pairing.undo',
      target_type: 'user',
      target_id: userId,
      classroom_id: null,
      data: {
        classroom_ids: unpaired.map(one => one.classroomId),
        ended_sessions: endedSessions,
        linked_accounts: linkedAccounts,
        key_blocks_cleared: unpaired.reduce((sum, one) => sum + (one.keyBlocksCleared ?? 0), 0),
      },
    };
    await tx.platformAuditLog.create({ data: row });
    return { classrooms: unpaired.length, endedSessions, linkedAccounts };
  });
}

/** The Classmoji-accounts classrooms where the user pairs (with `userKey` when given), sorted. */
async function classmojiClassroomsPairing(tx: Tx, userId: string, userKey: string | null) {
  const rows = await tx.ltiClassroomIdentity.findMany({
    where: {
      user_id: userId,
      ...(userKey ? { user_key: userKey } : {}),
      classroom: { lti_learner_accounts: 'classmoji' },
    },
    select: { classroom_id: true },
  });
  return [...new Set(rows.map(row => row.classroom_id))].sort();
}

// ─── The learner's report ─────────────────────────────────────────────────────

/** The bell notice each OWNER gets for a report (fixed text: no name, no key). */
export const REPORT_NOTICE_TITLE =
  'A student said an LMS launch opened an account that is not theirs. Its LMS link was undone.';

/** The classroom's accepted OWNERs. */
async function ownersOf(classroomId: string) {
  const rows = await getPrisma().classroomMembership.findMany({
    where: { classroom_id: classroomId, role: 'OWNER', has_accepted_invite: true },
    select: { user_id: true },
  });
  return [...new Set(rows.map(row => row.user_id))];
}

/** Tells the classroom's OWNERs a learner reported their pairing; never throws. */
async function noticeOwners(classroomId: string, userId: string) {
  try {
    await createNotifications({
      type: 'LTI_PAIRING_REPORTED',
      classroomId,
      recipientUserIds: await ownersOf(classroomId),
      resourceType: 'lti_pairing',
      resourceId: userId,
      title: REPORT_NOTICE_TITLE,
      email: false,
    });
  } catch (error) {
    reportError(error, { surface: 'lti.pairing.notice', tags: { classroom_id: classroomId } });
  }
}

const ROLE_ORDER: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

/** The user's highest role in each classroom (STUDENT where they hold none). */
async function rolesIn(classroomIds: string[], userId: string) {
  const rows = await getPrisma().classroomMembership.findMany({
    where: { classroom_id: { in: classroomIds }, user_id: userId },
    select: { classroom_id: true, role: true },
  });
  return new Map(
    classroomIds.map(id => [
      id,
      ROLE_ORDER.find(role => rows.some(r => r.classroom_id === id && r.role === role)) ??
        ('STUDENT' as Role),
    ])
  );
}

/**
 * The learner's "This isn't my account", from the confined session of a
 * launch into a regular account. All four ids are the session's own (the
 * caller never takes them from the request). In that classroom it ends the
 * pairing as the OWNER's undo does, deletes the key's `lti-linked` Account
 * when it names this user, sends each OWNER a bell notice, and records it
 * with the learner as their own actor (STUDENT, `lti:report`). The key's
 * pairings in other classrooms stay.
 *
 * Refused: the session no longer standing for that classroom, user and key
 * (`no_session`), a classroom that is not in Classmoji-accounts mode, a
 * launch-only account, and a key that does not pair with this user there.
 */
export async function reportPairing({
  classroomId,
  userId,
  userKey,
  sessionId,
}: {
  classroomId: string;
  userId: string;
  userKey: string;
  sessionId: string;
}): Promise<{ endedSessions: number; linkedAccount: boolean; audit: ServiceAudit }> {
  const prisma = getPrisma();
  const session = await prisma.session.findFirst({
    where: {
      id: sessionId,
      user_id: userId,
      lti_classroom_id: classroomId,
      lti_user_key: userKey,
    },
    select: { id: true },
  });
  if (!session) refuse('no_session');
  await assertClassmojiMode(prisma, classroomId);
  await assertRegularAccount(prisma, userId);

  const { unpaired, linkedAccounts } = await prisma.$transaction(async tx => {
    const unpaired = await unpairInTx(tx, classroomId, userId, userKey);
    if (!unpaired) return refuse('not_paired');
    const linkedAccounts = await deleteLinkedAccount(tx, userId, userKey);
    return { unpaired, linkedAccounts };
  });

  await noticeOwners(classroomId, userId);
  const audit = await recordForActor(
    { userId, role: 'STUDENT', tool: 'lti:report' },
    {
      classroomId,
      resourceType: 'LTI_CONNECTION',
      resourceId: userId,
      action: 'DELETE',
      data: auditData(unpaired, {
        user_id: userId,
        reported: true,
        linked_account: linkedAccounts > 0 ? 'deleted' : 'kept',
      }),
    }
  );
  return { endedSessions: unpaired.endedSessions, linkedAccount: linkedAccounts > 0, audit };
}

/**
 * The account page's "This isn't me" on one of the user's linked identities:
 * the report in every Classmoji-accounts classroom where that key pairs with
 * the user (each recorded in its classroom for the user, with their role
 * there, and each classroom's OWNERs told), then the key's `lti-linked`
 * Account, recorded as a platform row (`lti.linked_account.report`, the user
 * acting on their own). Refused for a launch-only account, and `not_paired`
 * when the key neither pairs with the user anywhere nor names them.
 */
export async function reportEverywhere({
  userId,
  userKey,
  tool = 'web:settings.lti_report',
}: {
  userId: string;
  userKey: string;
  tool?: string;
}): Promise<{ classrooms: number; linkedAccount: boolean; audit: ServiceAudit }> {
  const prisma = getPrisma();
  await assertRegularAccount(prisma, userId);
  const { unpaired, linkedAccounts } = await prisma.$transaction(tx =>
    unpairEverywhereInTx(tx, userId, userKey, false)
  );

  const roles = await rolesIn(
    unpaired.map(one => one.classroomId),
    userId
  );
  const linkedAccount = linkedAccounts > 0 ? 'deleted' : 'kept';
  let audit = NO_SERVICE_AUDIT;
  for (const one of unpaired) {
    await noticeOwners(one.classroomId, userId);
    audit = addServiceAudit(
      audit,
      await recordForActor(
        { userId, role: roles.get(one.classroomId) ?? 'STUDENT', tool },
        {
          classroomId: one.classroomId,
          resourceType: 'LTI_CONNECTION',
          resourceId: userId,
          action: 'DELETE',
          data: auditData(one, { user_id: userId, reported: true, linked_account: linkedAccount }),
        }
      )
    );
  }
  if (linkedAccounts > 0) {
    // The Account belongs to no classroom: its row is a platform one, the
    // user acting on their own.
    const { written } = await recordPlatformAudit({
      actor_id: userId,
      action: 'lti.linked_account.report',
      target_type: 'user',
      target_id: userId,
      classroom_id: null,
      data: { tool, classrooms: unpaired.length, linked_accounts: linkedAccounts },
    });
    audit = addServiceAudit(audit, written ? { written: 1, missed: 0 } : { written: 0, missed: 1 });
  }
  return { classrooms: unpaired.length, linkedAccount: linkedAccounts > 0, audit };
}

// ─── What the surfaces list ───────────────────────────────────────────────────

/** The platform id an LMS user key names (`<platform id>|…`, `ltiUserKey`). */
const platformIdOf = (userKey: string) => userKey.split('|', 1)[0] ?? '';

/** Platform names by id, for the keys given. */
async function platformNames(userKeys: string[]) {
  const ids = [...new Set(userKeys.map(platformIdOf).filter(Boolean))];
  if (ids.length === 0) return new Map<string, string>();
  const rows = await getPrisma().ltiPlatform.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(rows.map(row => [row.id, row.name]));
}

/**
 * The members of a Classmoji-accounts classroom whose pairing the OWNER may
 * undo there (regular accounts paired now, with a membership there: the
 * roster the surfaces show), as user ids; empty in any other classroom. With
 * `userIds`, among those users only (a page of the roster). For the
 * classroom's OWNER only: the surfaces gate it.
 */
export async function undoableUserIds(
  classroomId: string,
  { userIds }: { userIds?: string[] } = {}
): Promise<Set<string>> {
  if (userIds && userIds.length === 0) return new Set();
  const prisma = getPrisma();
  const classroom = await prisma.classroom.findUnique({
    where: { id: classroomId },
    select: { lti_learner_accounts: true },
  });
  if (classroom?.lti_learner_accounts !== 'classmoji') return new Set();
  const rows = await prisma.ltiClassroomIdentity.findMany({
    where: {
      classroom_id: classroomId,
      user_id: userIds ? { in: userIds } : { not: null },
      user: {
        lti_created_at: null,
        classroom_memberships: { some: { classroom_id: classroomId } },
      },
    },
    select: { user_id: true },
  });
  return new Set(rows.flatMap(row => (row.user_id ? [row.user_id] : [])));
}

/**
 * A person's Classmoji-accounts pairings, for apps/admin's person page: the
 * classroom and the platform's name, never the key or anything the LMS sent;
 * and how many `lti-linked` Accounts name them.
 */
export async function pairingsForAdmin(userId: string) {
  const prisma = getPrisma();
  const [rows, linkedAccounts] = await Promise.all([
    prisma.ltiClassroomIdentity.findMany({
      where: { user_id: userId, classroom: { lti_learner_accounts: 'classmoji' } },
      orderBy: { first_launch_at: 'asc' },
      select: {
        user_key: true,
        first_launch_at: true,
        classroom: { select: { id: true, slug: true, name: true } },
      },
    }),
    prisma.account.count({ where: { provider_id: LINKED_PROVIDER, user_id: userId } }),
  ]);
  const names = await platformNames(rows.map(row => row.user_key));
  return {
    pairings: rows.map(row => ({
      classroomId: row.classroom.id,
      classroomSlug: row.classroom.slug,
      classroomName: row.classroom.name,
      platformName: names.get(platformIdOf(row.user_key)) ?? null,
      since: row.first_launch_at,
    })),
    linkedAccounts,
  };
}

/**
 * The user's own linked LMS identities, for their account page: each
 * `lti-linked` Account's row id (what the page posts back), its platform's
 * name and the classrooms where that key pairs with them. Never the key.
 */
export async function linkedIdentitiesForUser(userId: string) {
  const prisma = getPrisma();
  const accounts = await prisma.account.findMany({
    where: { provider_id: LINKED_PROVIDER, user_id: userId },
    orderBy: { created_at: 'asc' },
    select: { id: true, account_id: true, created_at: true },
  });
  if (accounts.length === 0) return [];
  const keys = accounts.map(account => account.account_id);
  const [pairings, names] = await Promise.all([
    prisma.ltiClassroomIdentity.findMany({
      where: { user_id: userId, user_key: { in: keys } },
      select: { user_key: true, classroom: { select: { name: true } } },
    }),
    platformNames(keys),
  ]);
  return accounts.map(account => ({
    id: account.id,
    platformName: names.get(platformIdOf(account.account_id)) ?? null,
    classrooms: pairings
      .filter(row => row.user_key === account.account_id)
      .map(row => row.classroom.name),
    since: account.created_at,
  }));
}

/** The key of one of the user's own `lti-linked` Accounts, by its row id, or null. */
export async function linkedKeyOf(userId: string, accountId: string): Promise<string | null> {
  const row = await getPrisma().account.findFirst({
    where: { id: accountId, user_id: userId, provider_id: LINKED_PROVIDER },
    select: { account_id: true },
  });
  return row?.account_id ?? null;
}

/**
 * How a launch session's account is shown to the learner in the launch's
 * chrome (the account menu, the header of a framed launch, a deck's account
 * line): the user's name, whether an LMS launch made it (`launchOnly`: such
 * an account has nothing to report), and for a regular account its masked
 * form (`maskAccount`), never its address.
 */
export async function launchAccountView(
  userId: string
): Promise<{ name: string | null; launchOnly: boolean; masked: string | null }> {
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      email: true,
      lti_created_at: true,
      accounts: {
        where: { provider_id: { in: [...MASK_LOGIN_PROVIDERS] } },
        select: { provider_id: true, username: true },
      },
    },
  });
  if (!user) return { name: null, launchOnly: true, masked: null };
  if (user.lti_created_at) return { name: user.name, launchOnly: true, masked: null };
  return {
    name: user.name,
    launchOnly: false,
    masked: maskAccount({ login: maskLogin(user.accounts), email: user.email }),
  };
}
