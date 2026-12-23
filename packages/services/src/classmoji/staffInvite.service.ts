/**
 * Invitations to a classroom's teaching staff, by email (`staff_invites`).
 *
 * An invitation is open until it is accepted, cancelled or expires, and
 * belongs to no account meanwhile. Two people may accept it: one whose
 * confirmed address (`users.email` with `emailVerified`) is the invited one,
 * and one who came by the emailed link. Accepting is what makes the membership.
 *
 * The link is a signed token (`signStaffInviteToken`, @classmoji/auth) naming
 * the invitation and its expiry, so it works until any of those three and a
 * newer email replaces it. The address is the owner's to read: no answer here
 * says whether it has a Classmoji account, except for someone who is already on
 * the staff at that role, whom the owner's own list names.
 */
import { tasks } from '@trigger.dev/sdk';
import type { Prisma } from '@classmoji/database/client';
import getPrisma, { GIT_IDENTITY_PUBLIC } from '@classmoji/database';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { displayUsername, STAFF_ROLE_NOUN } from '@classmoji/utils';
import { normalizeEmail } from '@classmoji/utils/email';
import { reportError } from '@classmoji/utils/error-report';
import { escapeVars, inviteLandingUrl } from '../emails/escape.ts';
import {
  NO_SERVICE_AUDIT,
  addServiceAudit,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { refuseLaunchOnly } from './launchOnly.ts';
import { inviteIsStale } from './ltiBlock.service.ts';
import { assertStaffRole, StaffServiceError, type StaffRole } from './staff.service.ts';

/** How long an invitation and its link last, from the last email. */
export const STAFF_INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Invitations one classroom may have at a time, expired ones included. */
export const STAFF_INVITES_MAX = 50;
/** The shortest time between two emails of one invitation. */
export const STAFF_INVITE_INTERVAL_MS = 60 * 1000;

/** What a link names, as `verifyStaffInviteToken` answers it. */
export interface StaffInviteLink {
  inviteId: string;
  classroomId: string;
  expiresAt: Date;
}

/** Signs a link. Injected: signing lives in @classmoji/auth, which depends on this package. */
type SignLink = (link: StaffInviteLink) => string;

/** Which send of which invitation an email is, for `markNotSent`. */
interface StaffInviteSend {
  id: string;
  sentAt: string;
}

/** Classrooms that take new staff: the Example Course has no organization to join. */
const TAKES_STAFF = { is_archived: false, is_example: false } as const;

export type InviteStaffResult =
  | {
      status: 'invited' | 'resent';
      inviteId: string;
      /** False when the email could not be queued: the invitation is there, "Not sent". */
      emailSent: boolean;
      audit: ServiceAudit;
    }
  /** They hold the role already: named as the owner's Staff page names them. */
  | { status: 'already_member'; member: string };

/**
 * Invite `email` to a classroom's teaching staff at `role` and send the email,
 * or, when it is invited there already, send it again: the invitation then
 * lasts from now and the earlier link stops working. Recorded for `actor`
 * (STAFF, CREATE or UPDATE, on the invitation).
 */
export const inviteStaff = async ({
  classroomId,
  email,
  role,
  name,
  signLink,
  actor,
}: {
  classroomId: string;
  email: string;
  role: StaffRole;
  name?: string | null;
  signLink: SignLink;
  /** The owner inviting, who the email names. */
  actor: AuditActor;
}): Promise<InviteStaffResult> => {
  assertStaffRole(role);
  const address = normalizeEmail(email);
  if (!address) throw new StaffServiceError('invalid_email', '[staff] not a deliverable address');

  const prisma = getPrisma();
  const inviter = await prisma.user.findUnique({
    where: { id: actor.userId },
    select: { name: true, ...GIT_IDENTITY_PUBLIC },
  });
  const outcome = await prisma.$transaction(async tx => {
    // Invitations of one classroom are made one at a time: the limits hold.
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroomId} FOR NO KEY UPDATE`;
    const classroom = await tx.classroom.findFirst({
      where: { id: classroomId, ...TAKES_STAFF },
      select: { name: true },
    });
    if (!classroom) {
      throw new StaffServiceError('classroom_closed', '[staff] archived, or the Example Course');
    }
    const member = await tx.user.findFirst({
      where: {
        email: equalsIgnoringCase(address),
        emailVerified: true,
        classroom_memberships: { some: { classroom_id: classroomId, role } },
      },
      select: { name: true, ...GIT_IDENTITY_PUBLIC },
    });
    if (member) return { member: member.name || displayUsername(member) || address };

    const key = { classroom_id: classroomId, email: address, role };
    const open = await tx.staffInvite.findUnique({ where: { classroom_id_email_role: key } });
    if (
      !open &&
      (await tx.staffInvite.count({ where: { classroom_id: classroomId } })) >= STAFF_INVITES_MAX
    ) {
      throw new StaffServiceError('too_many_invites', '[staff] too many open staff invitations');
    }
    const now = new Date();
    // One that was not sent (`sent_at` null) may go out again at once.
    if (open?.sent_at && +now - +open.sent_at < STAFF_INVITE_INTERVAL_MS) {
      throw new StaffServiceError('invite_too_soon', '[staff] mailed less than a minute ago');
    }
    const sent = {
      invited_by_id: actor.userId,
      sent_at: now,
      expires_at: new Date(+now + STAFF_INVITE_TTL_MS),
      ...(name?.trim() ? { name: name.trim().slice(0, 200) } : {}),
    };
    const invite = await tx.staffInvite.upsert({
      where: { classroom_id_email_role: key },
      create: { ...key, ...sent },
      update: sent,
    });
    return { invite, sentAt: now, resent: !!open, classroomName: classroom.name };
  });
  if ('member' in outcome) return { status: 'already_member', member: outcome.member as string };

  const { invite, sentAt, resent, classroomName } = outcome;
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'STAFF',
    resourceId: invite.id,
    action: resent ? 'UPDATE' : 'CREATE',
    data: { event: resent ? 'invite_resent' : 'invited', invite_id: invite.id, role },
  });
  const emailSent = await sendInvite({
    to: address,
    template: {
      id: 'staff-invited',
      // Names people typed, and Resend injects variables raw.
      variables: escapeVars({
        PERSON_NAME: invite.name || 'there',
        INVITED_BY: inviter?.name || displayUsername(inviter) || 'The owner',
        CLASSROOM_NAME: classroomName,
        ROLE: STAFF_ROLE_NOUN[role],
        APP_URL: inviteLandingUrl(
          signLink({ inviteId: invite.id, classroomId, expiresAt: invite.expires_at })
        ),
      }),
    },
    staffInvite: { id: invite.id, sentAt: sentAt.toISOString() },
  });
  return { status: resent ? 'resent' : 'invited', inviteId: invite.id, emailSent, audit };
};

/** Queue the email (by task id: @classmoji/tasks depends on this package). */
const sendInvite = async (email: {
  to: string;
  template: { id: string; variables: Record<string, string> };
  staffInvite: StaffInviteSend;
}): Promise<boolean> => {
  try {
    await tasks.trigger('send_email', email);
    return true;
  } catch (error: unknown) {
    reportError(error, {
      surface: 'staff.invite_email',
      extra: { inviteId: email.staffInvite.id },
    });
    await markNotSent(email.staffInvite);
    return false;
  }
};

/** The email of that send never left: the owner sees so, and may send another. */
export const markNotSent = ({ id, sentAt }: StaffInviteSend) =>
  getPrisma().staffInvite.updateMany({
    where: { id, sent_at: new Date(sentAt) },
    data: { sent_at: null },
  });

export type StaffInviteState = 'invited' | 'expired' | 'not_sent';

/** A classroom's invitations, newest first. `email` is for its owner only. */
export const listInvites = async (classroomId: string) => {
  const rows = await getPrisma().staffInvite.findMany({
    where: { classroom_id: classroomId },
    orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
    select: { id: true, role: true, name: true, email: true, sent_at: true, expires_at: true },
  });
  return rows.map(({ sent_at, expires_at, ...row }) => ({
    ...row,
    role: row.role as StaffRole,
    state: (+expires_at <= Date.now()
      ? 'expired'
      : sent_at
        ? 'invited'
        : 'not_sent') satisfies StaffInviteState as StaffInviteState,
    sentAt: sent_at,
  }));
};

/**
 * Cancel the invitations of a classroom that `which` names: their links and
 * cards stop working. Each is recorded for `actor` (STAFF, DELETE). Answers how
 * many there were; one accepted meanwhile is not among them.
 */
export const cancelInvites = async (
  classroomId: string,
  which: { ids: string[] } | { email: string; role: StaffRole },
  actor: AuditActor
): Promise<{ cancelled: number; audit: ServiceAudit }> => {
  const prisma = getPrisma();
  const rows = await prisma.staffInvite.findMany({
    where: {
      classroom_id: classroomId,
      ...('ids' in which
        ? { id: { in: which.ids } }
        : { email: which.email.trim().toLowerCase(), role: which.role }),
    },
    select: { id: true, role: true },
  });
  let cancelled = 0;
  let audit = NO_SERVICE_AUDIT;
  for (const { id, role } of rows) {
    const { count } = await prisma.staffInvite.deleteMany({ where: { id } });
    if (count === 0) continue;
    cancelled += 1;
    const row = await recordForActor(actor, {
      classroomId,
      resourceType: 'STAFF',
      resourceId: id,
      action: 'DELETE',
      data: { event: 'invite_cancelled', invite_id: id, role },
    });
    audit = addServiceAudit(audit, row);
  }
  return { cancelled, audit };
};

const FOR_THE_PERSON = {
  id: true,
  role: true,
  expires_at: true,
  invited_by: { select: { name: true } },
  classroom: { include: { git_organization: true } },
} satisfies Prisma.StaffInviteSelect;

/**
 * The invitations sent to a person's confirmed address, expired ones too, but
 * for roles they hold. None for an account an LMS launch made.
 */
export const findForAddress = async (userId: string) => {
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true, lti_created_at: true },
  });
  if (!user?.email || !user.emailVerified || user.lti_created_at) return [];
  const rows = await getPrisma().staffInvite.findMany({
    where: { email: user.email.trim().toLowerCase(), classroom: TAKES_STAFF },
    orderBy: { created_at: 'desc' },
    select: {
      ...FOR_THE_PERSON,
      classroom: {
        include: {
          git_organization: true,
          memberships: { where: { user_id: userId }, select: { role: true } },
        },
      },
    },
  });
  return rows.filter(row => !row.classroom.memberships.some(m => m.role === row.role));
};

const openAt = (link: StaffInviteLink): Prisma.StaffInviteWhereInput => ({
  id: link.inviteId,
  expires_at: { equals: link.expiresAt, gt: new Date() },
  classroom: TAKES_STAFF,
});

/** The invitation a link is for, while it is open and the link its latest; else null. */
export const findByLink = (link: StaffInviteLink) =>
  getPrisma().staffInvite.findFirst({ where: openAt(link), select: FOR_THE_PERSON });

/**
 * Accept the invitation a link is for: the membership is made and the
 * invitation used up, together, or neither. Null when it is not open any more;
 * `already_held`, with the invitation left as it is, for someone who has the
 * role in that class. An account an LMS launch made is refused
 * (`LaunchOnlyRefusal`), and an invitation last sent before the person was
 * removed there as a student is answered as not open (`inviteIsStale`, under
 * the lock a removal and a launch take); both leave the invitation. The
 * removal's block stays, and waits while they hold the role.
 * Holding the link is the right to accept (the class picker gives one to a
 * person whose confirmed address was invited). The caller refuses View as.
 *
 * The membership is pending until the git side is done, as a student's is
 * (`joinGitOrganization` in the webapp). Recorded for the person
 * (CLASSROOM_MEMBERSHIP, CREATE, with the invitation's id).
 */
export const acceptInvite = async (userId: string, link: StaffInviteLink, tool: string) => {
  const accepted = await getPrisma().$transaction(async tx => {
    const invite = await tx.staffInvite.findFirst({ where: openAt(link) });
    if (!invite) return null;
    await refuseLaunchOnly(userId, tx);
    // Every send sets the expiry; `sent_at` is empty when the email did not go out.
    const sentAt = invite.sent_at ?? new Date(+invite.expires_at - STAFF_INVITE_TTL_MS);
    const stale = await inviteIsStale(tx, invite.classroom_id, userId, sentAt);
    const key = { classroom_id: invite.classroom_id, user_id: userId, role: invite.role };
    const held = await tx.classroomMembership.count({ where: key });
    if (held > 0) return 'already_held' as const;
    if (stale) return null;
    // The delete takes the row: of two people, or an accept and a cancel, one gets it.
    const { count } = await tx.staffInvite.deleteMany({ where: openAt(link) });
    if (count === 0) return null;
    return tx.classroomMembership.upsert({
      where: { classroom_id_user_id_role: key },
      create: { ...key, has_accepted_invite: false },
      update: {},
      select: { id: true, role: true, classroom_id: true },
    });
  });
  if (!accepted || accepted === 'already_held') return accepted;
  await recordForActor(
    { userId, role: accepted.role, tool },
    {
      classroomId: accepted.classroom_id,
      resourceType: 'CLASSROOM_MEMBERSHIP',
      resourceId: userId,
      action: 'CREATE',
      data: {
        event: 'staff_invite_accepted',
        invite_id: link.inviteId,
        membership_id: accepted.id,
        role: accepted.role,
      },
    }
  );
  return { id: accepted.id, role: accepted.role as StaffRole };
};
