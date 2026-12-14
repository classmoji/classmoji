import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import {
  NO_SERVICE_AUDIT,
  addServiceAudit,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { LaunchOnlyRefusal } from './launchOnly.ts';
import { inviteIsStale, liftBlockInTx, recordLift } from './ltiBlock.service.ts';

/**
 * Who a person's own invite claim is recorded for: the surface (`tool`) and
 * the platform admin viewing as them, if any. The claimant is always the
 * person, as a STUDENT, the role they were invited as.
 */
export interface InviteClaimAudit {
  tool: string;
  impersonatedBy?: string | null;
}

/**
 * Create multiple invites (bulk) - used when instructor uploads roster
 * @param {Object[]} invites - Array of { school_email, student_name, student_id, classroom_id }
 * @param db - a transaction client, so a caller can commit the invites together
 *   with its other writes (roster.addStudents writes them with the memberships)
 * @returns {Promise<{count: number}>} the invites inserted
 *
 * An address the classroom has invited already (in any casing) keeps its row,
 * sent again: its `created_at` moves to now, since a claim honours only an
 * invite sent after the person's last removal (`ltiBlock.inviteIsStale`).
 */
export const createManyInvites = async (
  invites: {
    school_email: string;
    student_name: string;
    student_id?: string;
    classroom_id: string;
  }[],
  db: Prisma.TransactionClient = getPrisma()
): Promise<{ count: number }> => {
  if (invites.length === 0) return { count: 0 };
  const result = await db.classroomInvite.createMany({
    data: invites,
    skipDuplicates: true,
  });
  // A Date Prisma writes, as it fills the block rows' `created_at` (a raw
  // `now()` would be stored in the session's time zone).
  await db.classroomInvite.updateMany({
    where: {
      OR: invites.map(invite => ({
        classroom_id: invite.classroom_id,
        school_email: equalsIgnoringCase(invite.school_email),
      })),
    },
    data: { created_at: new Date() },
  });
  return result;
};

/**
 * Find invites for exactly any of the given emails, ignoring case.
 * Used during registration to claim invites issued to either the student's
 * school email or the email on their GitHub profile.
 */
export const findInvitesByAnyEmail = async (
  emails: (string | null | undefined)[]
): Promise<Prisma.ClassroomInviteGetPayload<{ include: { classroom: true } }>[]> => {
  const candidates = Array.from(
    new Set(emails.filter((e): e is string => !!e && e.trim().length > 0).map(e => e.trim()))
  );
  if (candidates.length === 0) return [];
  return getPrisma().classroomInvite.findMany({
    where: {
      OR: candidates.map(email => ({
        school_email: equalsIgnoringCase(email),
      })),
    },
    include: {
      classroom: true,
    },
  });
};

/**
 * Find all invites for a classroom - admin view
 * @param {string} classroomId - UUID of the Classroom
 * @returns {Promise<Object[]>}
 */
export const findInvitesByClassroomId = async (
  classroomId: string
): Promise<Prisma.ClassroomInviteGetPayload<Record<string, never>>[]> => {
  return getPrisma().classroomInvite.findMany({
    where: { classroom_id: classroomId },
    orderBy: { created_at: 'desc' },
  });
};

/**
 * Delete one pending invite of a classroom. The invite is deleted only where
 * it belongs to `classroomId`; `deleted: false` (nothing deleted) for an
 * invite of another classroom, an unknown id, or a value that is not a
 * non-empty string.
 *
 * A deleted invite is recorded for `actor` (STUDENT_ROSTER, DELETE, on the
 * invite's id: an invite names no user yet); nothing deleted records nothing.
 */
export const deleteInviteInClassroom = async (
  classroomId: string,
  id: unknown,
  actor: AuditActor | null
): Promise<{ deleted: boolean; audit: ServiceAudit }> => {
  if (typeof id !== 'string' || id === '' || !classroomId) {
    return { deleted: false, audit: NO_SERVICE_AUDIT };
  }
  const { count } = await getPrisma().classroomInvite.deleteMany({
    where: { id, classroom_id: classroomId },
  });
  if (count === 0) return { deleted: false, audit: NO_SERVICE_AUDIT };
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'STUDENT_ROSTER',
    resourceId: id,
    action: 'DELETE',
  });
  return { deleted: true, audit };
};

/**
 * Claim every pending invite addressed to this user, under either address we
 * hold for them (a verified `email` and their Github account email).
 *
 * Called on login and whenever an email changes, NOT only at registration. An
 * invite issued to an address the student did not register with used to strand
 * them permanently: the single claim path ran once and never again, so the
 * membership was never created and the invite sat pending forever, with nothing
 * surfacing the failure to either party.
 *
 * Idempotent by construction, because both callers run repeatedly:
 * `createMany({ skipDuplicates: true })` against the
 * `(classroom_id, user_id, role)` unique key. A plain `create` throws P2002 the
 * second time, which is exactly what the registration loop used to do.
 *
 * The membership write and the invite delete share one transaction, so an
 * invite is never consumed without the membership landing.
 *
 * Deliberately does NOT filter by classroom status, matching `roster.addStudents`,
 * which enrols an existing user with no status check either — one rule for how a
 * student lands on a roster, whether or not they already had an account.
 *
 * Be precise about what that means, because the obvious reassurance is wrong:
 * `canEnterClassroom` only refuses UNPUBLISHED, so an ARCHIVED classroom's invite
 * really does resolve, and the student gets a card in the Archived section. That
 * is the same card `addStudents` would have given them.
 *
 * Each membership the claim created is recorded after the commit, for the
 * person themselves as a STUDENT under `audit.tool` (CLASSROOM_MEMBERSHIP,
 * CREATE, on the person, with the membership's id), one row per classroom;
 * an invite consumed for a classroom they were already in records nothing,
 * nor does `audit: null`. `exceptClassroomId`: a classroom whose membership
 * the caller records itself (the join link records its own join).
 *
 * A roster invite is the staff adding the student back: the claim lifts the
 * person's removal block in each classroom whose invite it consumes
 * (`ltiBlock`, in the same transaction, before the membership is written),
 * recorded for the person as their claim is. A classroom whose newest invite
 * to the person was sent before their removal there (`ltiBlock.inviteIsStale`)
 * is skipped: no membership, nothing lifted, its invites left in place, and
 * it is not in `claimed` or `classroomIds`. An account an LTI launch made
 * (launch-only) is refused with `LaunchOnlyRefusal` once there is an invite to
 * claim, and nothing is written.
 */
export const claimPendingInvites = async (
  userId: string,
  audit: InviteClaimAudit | null,
  { exceptClassroomId }: { exceptClassroomId?: string } = {}
): Promise<{ claimed: number; classroomIds: string[]; audit: ServiceAudit }> => {
  const prisma = getPrisma();

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailVerified: true,
      name: true,
      lti_created_at: true,
      accounts: { where: { provider_id: 'github' }, select: { email: true, username: true } },
    },
  });
  if (!user) return { claimed: 0, classroomIds: [], audit: NO_SERVICE_AUDIT };

  // An unverified `email` was typed, not proven: claiming on it would let anyone
  // take the invite by entering someone else's address.
  const invites = await findInvitesByAnyEmail([
    user.emailVerified ? user.email : null,
    ...user.accounts.map(account => account.email),
  ]);
  if (invites.length === 0) return { claimed: 0, classroomIds: [], audit: NO_SERVICE_AUDIT };
  if (user.lti_created_at != null) throw new LaunchOnlyRefusal();

  // One membership per classroom even if the same classroom invited both of the
  // user's addresses, or the same address under two casings — `school_email` is
  // stored as typed and its unique key is case-sensitive.
  const classroomIds = Array.from(new Set(invites.map(invite => invite.classroom_id)));

  // The name the instructor typed on the roster, for an account that has only
  // the login sign-in fell back to. A name the person has of their own is
  // theirs and stays.
  const rosterName = invites.map(invite => invite.student_name.trim()).find(Boolean);
  const hasOwnName =
    !!user.name?.trim() && !user.accounts.some(account => account.username === user.name);

  // The newest invite each classroom sent this person.
  const invitedAt = new Map<string, Date>();
  for (const invite of invites) {
    const seen = invitedAt.get(invite.classroom_id);
    if (!seen || invite.created_at > seen) invitedAt.set(invite.classroom_id, invite.created_at);
  }

  const { created, lifted, claimedIds } = await prisma.$transaction(async tx => {
    // The removal block first, under the locks a launch's enrolment takes,
    // before any membership row is written. Classrooms in a fixed order. An
    // invite sent before the person's removal is not honoured: no membership,
    // nothing lifted, and the invite stays for the staff to send again.
    const lifted: Array<{ classroomId: string; rows: number }> = [];
    const claimedIds: string[] = [];
    for (const classroomId of [...classroomIds].sort()) {
      if (await inviteIsStale(tx, classroomId, userId, invitedAt.get(classroomId)!)) continue;
      claimedIds.push(classroomId);
      const rows = await liftBlockInTx(tx, classroomId, userId);
      if (rows > 0) lifted.push({ classroomId, rows });
    }
    if (claimedIds.length === 0) return { created: [], lifted, claimedIds };
    if (rosterName && !hasOwnName) {
      await tx.user.update({ where: { id: userId }, data: { name: rosterName } });
    }
    const rows = await tx.classroomMembership.createManyAndReturn({
      data: claimedIds.map(classroom_id => ({
        classroom_id,
        user_id: userId,
        role: 'STUDENT' as const,
        has_accepted_invite: false,
      })),
      skipDuplicates: true,
      select: { id: true, classroom_id: true },
    });
    const claimed = new Set(claimedIds);
    await tx.classroomInvite.deleteMany({
      where: {
        id: { in: invites.filter(invite => claimed.has(invite.classroom_id)).map(i => i.id) },
      },
    });
    return { created: rows, lifted, claimedIds };
  });

  const actor: AuditActor | null = audit
    ? { userId, role: 'STUDENT', tool: audit.tool, impersonatedBy: audit.impersonatedBy ?? null }
    : null;
  let owed = NO_SERVICE_AUDIT;
  for (const membership of created) {
    if (membership.classroom_id === exceptClassroomId) continue;
    owed = addServiceAudit(
      owed,
      await recordForActor(actor, {
        classroomId: membership.classroom_id,
        resourceType: 'CLASSROOM_MEMBERSHIP',
        // The person, by user id; their new membership beside it.
        resourceId: userId,
        action: 'CREATE',
        data: { membership_id: membership.id },
      })
    );
  }
  for (const { classroomId, rows } of lifted) {
    owed = addServiceAudit(owed, await recordLift(actor, { classroomId, userId, rows }));
  }

  return { claimed: claimedIds.length, classroomIds: claimedIds, audit: owed };
};

/**
 * Claim the one invite a verified roster-invite token names, for a signed-in
 * user whose own addresses do not include the invited one (#849).
 *
 * The token proves its holder could read the invited inbox (see
 * `@classmoji/auth/invite-token`); registration already accepts it in place of
 * a code. A student who registered first, with another address, gets the same
 * proof applied one step later, instead of being stranded on the picker.
 *
 * Only the invite row for `(email, classroomId)` is claimed, and only while it
 * still exists: the row is deleted first, inside the transaction, so a revoked
 * or already-claimed invite (by this user or anyone else) enrols nobody, and
 * two concurrent claims cannot both win. The caller verifies the token, gates
 * impersonation and audits.
 *
 * Like `claimPendingInvites`, the claim lifts the person's removal block in
 * that classroom (`blocksLifted`: the rows deleted, for the caller to record
 * with `ltiBlock.recordLift`), an invite sent before the person's removal
 * there claims nothing and stays, and an account an LTI launch made is
 * refused with `LaunchOnlyRefusal` before the invite is consumed.
 *
 * Returns the classroom and new membership's id when this call claimed it.
 */
export const claimInviteByToken = async (
  userId: string,
  invite: { email: string; classroomId: string }
): Promise<
  | { claimed: false }
  | { claimed: true; classroomId: string; membershipId: string; blocksLifted: number }
> => {
  const prisma = getPrisma();
  const email = invite.email.trim();
  if (!email || !invite.classroomId) return { claimed: false };

  return prisma.$transaction(async tx => {
    // Every casing of the address in that classroom: `school_email` is stored
    // as typed, but a mailbox is one mailbox.
    const rows = await tx.classroomInvite.findMany({
      where: {
        classroom_id: invite.classroomId,
        school_email: equalsIgnoringCase(email),
      },
      select: { id: true, student_name: true, created_at: true },
    });
    if (rows.length === 0) return { claimed: false as const };

    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        name: true,
        lti_created_at: true,
        accounts: { where: { provider_id: 'github' }, select: { username: true } },
      },
    });
    if (!user) throw new Error('User not found');
    if (user.lti_created_at != null) throw new LaunchOnlyRefusal();

    // An invite sent before the person's removal is not honoured, and stays.
    const invitedAt = rows.reduce(
      (newest, row) => (row.created_at > newest ? row.created_at : newest),
      rows[0].created_at
    );
    if (await inviteIsStale(tx, invite.classroomId, userId, invitedAt)) {
      return { claimed: false as const };
    }

    // Delete first: a concurrent claim that read the same rows deletes none
    // and stops here.
    const { count } = await tx.classroomInvite.deleteMany({
      where: { id: { in: rows.map(row => row.id) } },
    });
    if (count === 0) return { claimed: false as const };

    // The removal block before the membership, under a launch's locks.
    const blocksLifted = await liftBlockInTx(tx, invite.classroomId, userId);

    // Same naming rule as claimPendingInvites.
    const rosterName = rows.map(row => row.student_name.trim()).find(Boolean);
    const hasOwnName =
      !!user.name?.trim() && !user.accounts.some(account => account.username === user.name);
    if (rosterName && !hasOwnName) {
      await tx.user.update({ where: { id: userId }, data: { name: rosterName } });
    }

    // An existing membership (any role) stays as it is; the invite is still
    // consumed, as claimPendingInvites does with skipDuplicates.
    const membership = await tx.classroomMembership.upsert({
      where: {
        classroom_id_user_id_role: {
          classroom_id: invite.classroomId,
          user_id: userId,
          role: 'STUDENT',
        },
      },
      create: {
        classroom_id: invite.classroomId,
        user_id: userId,
        role: 'STUDENT',
        has_accepted_invite: false,
      },
      update: {},
      select: { id: true },
    });

    return {
      claimed: true as const,
      classroomId: invite.classroomId,
      membershipId: membership.id,
      blocksLifted,
    };
  });
};
