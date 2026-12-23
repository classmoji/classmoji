/**
 * Teaching-staff Service
 *
 * Update or remove a classroom staff member at ASSISTANT, TEACHER or OWNER.
 * Shared by the web admin.$class.staff action and the MCP staff tools so both
 * take one code path (same precedent as roster.service.ts). Both callers span
 * the whole staff range. People join by invitation: staffInvite.service.ts.
 *
 * MULTI-ROLE SEMANTICS: memberships are unique on (classroom_id, user_id,
 * role), so a user may legitimately hold several roles in one classroom.
 * Accepting a role when they already hold a DIFFERENT one therefore GRANTS
 * AN ADDITIONAL role — it never replaces the existing one, and the existing
 * row is left untouched. Every lookup here is scoped to the requested role for
 * the same reason: the update and the removal must each see only the row they
 * are about to act on. `resolveHighestMembership` (packages/auth) means such a
 * user is treated at their HIGHEST role.
 *
 * All non-student roles share ONE GitHub staff team ({slug}-assistants) — see
 * getTeamNameForClassroom in ../git/index.ts.
 *
 * Trigger.dev tasks are fired via the raw `@trigger.dev/sdk` string ids (this
 * package cannot import @classmoji/tasks — tasks already depends on services).
 * `removeStaff` returns the trigger HANDLE rather than awaiting it: the web
 * route streams progress with waitForRunCompletion, MCP fires and forgets.
 */
import { tasks } from '@trigger.dev/sdk';
import getPrisma, {
  GIT_IDENTITY,
  gitScopeProvider,
  whereGitUsername,
  type GitUsernameScope,
} from '@classmoji/database';
import {
  parseGitlabId,
  scopeGitlabId,
  STAFF_ROLES,
  withLogin,
  type StaffRole,
} from '@classmoji/utils';
import { getGitProvider } from '../git/index.ts';
import type { GitLabProvider } from '../git/GitLabProvider.ts';
import { buildRemoveUserPayload } from './removeUserPayload.ts';
import { auditResourceTypeNames } from './auditResourceTypes.ts';
import { NO_SERVICE_AUDIT, recordForActor, type AuditActor } from './audit.service.ts';
import * as classroomService from './classroom.service.ts';
import * as classroomMembershipService from './classroomMembership.service.ts';
import * as gitRepoAssignmentGraderService from './gitRepoAssignmentGrader.service.ts';
import * as planOwnerService from './planOwner.service.ts';
import { STAFF_REMOVE_FOLLOWUP_TOOL } from './staffAudit.ts';

// The rows of a staff removal, written by its callers once they know the
// outcome (the web Teaching Staff action and the MCP staff_remove).
export {
  STAFF_REMOVE_FOLLOWUP_TOOL,
  recordLeftoverSettled,
  recordStaffRemoval,
  type StaffRemovalAudit,
  type StaffRemovalState,
} from './staffAudit.ts';

/** The roles this service manages. STUDENT is the roster service's business. */
export { STAFF_ROLES, type StaffRole };

export interface RemoveStaffResult {
  userId: string;
  login: string;
  role: StaffRole;
  /** Trigger.dev run handle — await it (waitForRunCompletion) or ignore it. */
  runId: string;
}

/** Thrown for every caller-fixable failure so routes/tools can map it to a message. */
export class StaffServiceError extends Error {
  code:
    | 'classroom_not_found'
    | 'invalid_email'
    | 'invite_too_soon'
    | 'too_many_invites'
    | 'classroom_closed'
    | 'git_account_changed'
    | 'staff_not_found'
    | 'no_org_configured'
    | 'last_owner'
    | 'grader_flag_invalid'
    | 'invalid_role'
    | 'ungraded_choice_required';

  /** Set with `ungraded_choice_required`: how many ungraded slots need a decision. */
  ungradedCount?: number;

  constructor(
    code: StaffServiceError['code'],
    message: string,
    details: { ungradedCount?: number } = {}
  ) {
    super(message);
    this.name = 'StaffServiceError';
    this.code = code;
    if (details.ungradedCount !== undefined) this.ungradedCount = details.ungradedCount;
  }
}

export interface StaffRemovalPreview {
  userId: string;
  login: string;
  name: string | null;
  role: StaffRole;
  /** true when another grader-flagged ASSISTANT or TEACHER membership remains. */
  remainsGrader: boolean;
  /** Ungraded grader slots that need a decision; 0 whenever remainsGrader. */
  ungradedCount: number;
  /** Ungraded grader slots they hold here at all, at stake or not. */
  heldUngradedCount: number;
}

/**
 * StaffRole is a TYPE, and types are gone at runtime — a caller reaching this
 * service directly (a script, a future route) can pass any string. Every entry
 * point asserts the role it was given is one this service manages, so STUDENT
 * memberships stay the roster service's business and cannot be created, flagged
 * or deleted through the staff path.
 */
export const assertStaffRole = (role: string): void => {
  if (!(STAFF_ROLES as readonly string[]).includes(role)) {
    throw new StaffServiceError(
      'invalid_role',
      `[staff] ${role} is not a teaching-staff role (expected one of ${STAFF_ROLES.join(', ')})`
    );
  }
};

/**
 * Resolve a user by git login, matching case-insensitively.
 *
 * Git logins are case-insensitive while Postgres is not, and accounts store the
 * canonical casing the provider hands back — which is often not what the caller
 * typed.
 */
const findUserByLoginInsensitive = async (login: string, scope: GitUsernameScope = 'GITHUB') => {
  const cleanLogin = login.replace('@', '').trim();
  const user = await getPrisma().user.findFirst({
    where: whereGitUsername(cleanLogin, scope),
    select: { id: true, name: true, ...GIT_IDENTITY },
  });
  return user ? withLogin(user, gitScopeProvider(scope)) : null;
};

/** The git provider of a classroom's organization, which decides whose username `login` is. */
/** Where staff logins in this classroom are looked up (provider, and GitLab server). */
const classroomProvider = async (classroomId: string): Promise<GitUsernameScope> => {
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: { git_organization: { select: { provider: true, gitlab_instance_id: true } } },
  });
  return classroom?.git_organization ?? 'GITHUB';
};

const loadClassroom = async (classroomId: string) => {
  const classroom = await classroomService.findById(classroomId);
  if (!classroom) {
    throw new StaffServiceError(
      'classroom_not_found',
      `[staff] classroom ${classroomId} not found`
    );
  }
  if (!classroom.git_organization) {
    throw new StaffServiceError(
      'no_org_configured',
      `[staff] classroom ${classroomId} has no git organization`
    );
  }
  return classroom;
};

/**
 * GitLab access level per staff role on the class subgroup. Members inherit
 * every student project in it; teachers can also manage project settings.
 */
export const GITLAB_STAFF_ACCESS: Record<StaffRole, number> = {
  OWNER: 40, // Maintainer
  TEACHER: 40, // Maintainer
  ASSISTANT: 30, // Developer
};

/**
 * Add a member of a Gitlab classroom's staff to the class subgroup, the
 * counterpart of the Github staff team, at the highest staff role they hold.
 * Gitlab adds people at once: there is no invitation to accept.
 *
 * They are added as the Gitlab account they connected on this classroom's
 * server. Its username is only as fresh as their last sign-in, so it must still
 * name the same Gitlab user: a stranger may hold it by now.
 */
export const grantGitLabStaffAccess = async (
  classroom: {
    id: string;
    git_namespace: string | null;
    git_organization: Parameters<typeof getGitProvider>[0] & { gitlab_instance_id?: string | null };
  },
  userId: string
): Promise<void> => {
  if (!classroom.git_namespace) {
    throw new StaffServiceError(
      'no_org_configured',
      `[staff] classroom ${classroom.id} has no Gitlab class subgroup`
    );
  }
  const instanceId = classroom.git_organization.gitlab_instance_id ?? null;
  const user = await getPrisma().user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      accounts: {
        where: { provider_id: 'gitlab', username: { not: null } },
        select: { account_id: true, username: true },
      },
      classroom_memberships: {
        where: { classroom_id: classroom.id, role: { in: [...STAFF_ROLES] } },
        select: { role: true },
      },
    },
  });
  const account = user.accounts.find(a => parseGitlabId(a.account_id).instanceId === instanceId);
  const provider = getGitProvider(classroom.git_organization) as GitLabProvider;
  const gitlabUser = account?.username ? await provider.getUserByLogin(account.username) : null;
  if (!gitlabUser || scopeGitlabId(instanceId, gitlabUser.id) !== account?.account_id) {
    throw new StaffServiceError(
      'git_account_changed',
      `[staff] user ${userId} has no current Gitlab account on this classroom's server`
    );
  }
  await provider.addGroupMember(
    classroom.git_namespace,
    gitlabUser.username,
    Math.max(...user.classroom_memberships.map(m => GITLAB_STAFF_ACCESS[m.role as StaffRole]))
  );
};

/**
 * Flip the is_grader flag on a user's membership at `role`.
 *
 * Role-scoped on purpose: the membership unique key is
 * (classroom_id, user_id, role), so a user who is both OWNER and ASSISTANT has
 * two rows and the generic membership update (findFirst, no role filter) could
 * pick the wrong one.
 *
 * `is_grader` is only meaningful for people who grade, and the RANDOM
 * bulk-assignment pool draws from ASSISTANT + TEACHER rows only — so flagging
 * an OWNER row would set a flag nothing reads. Refused with `grader_flag_invalid`.
 *
 * A flag already at `isGrader` is left as it is and records nothing; a change
 * is recorded for `actor` (STAFF, UPDATE, on the person) after it is saved.
 */
export const updateStaff = async ({
  classroomId,
  login,
  role,
  isGrader,
  actor,
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
  isGrader: boolean;
  /** Who the change is recorded for; null records nothing. */
  actor: AuditActor | null;
}) => {
  assertStaffRole(role);

  if (role === 'OWNER') {
    throw new StaffServiceError(
      'grader_flag_invalid',
      '[staff] is_grader applies to ASSISTANT and TEACHER memberships only'
    );
  }

  const user = await findUserByLoginInsensitive(login, await classroomProvider(classroomId));
  if (!user) {
    throw new StaffServiceError('staff_not_found', `[staff] user ${login} not found`);
  }

  const membership = await classroomMembershipService.findByClassroomAndUser(
    classroomId,
    user.id,
    role
  );
  if (!membership) {
    throw new StaffServiceError(
      'staff_not_found',
      `[staff] ${login} does not hold the ${role} role in classroom ${classroomId}`
    );
  }

  if (membership.is_grader === isGrader) {
    return { membership, changed: false, audit: NO_SERVICE_AUDIT };
  }

  const updated = await classroomMembershipService.updateById(membership.id, {
    is_grader: isGrader,
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'STAFF',
    resourceId: updated.user_id,
    action: 'UPDATE',
    data: { user_id: updated.user_id, login, role, is_grader: isGrader },
  });
  return { membership: updated, changed: true, audit };
};

/**
 * What removing `role` from this person would leave behind on the grading side.
 *
 * Roles are additive, so the question is asked about the classroom AFTER this
 * one (classroom, user, role) row is gone: do they still hold ASSISTANT or
 * TEACHER here WITH is_grader set — i.e. are they still in the pool the
 * pickers and reassignment draw from? If so nothing needs deciding. If not —
 * including someone who stays an OWNER (owners are not in the pool) or keeps
 * a non-grading assistant row — their ungraded slots are counted. Asking with
 * the removed row excluded gives the same answer whether or not the background
 * removal has deleted it yet. It cannot see ANOTHER removal still in flight,
 * which is why callers wait for a run whenever the person holds ungraded slots
 * at all (`heldUngradedCount`) — a second removal then sees the first done.
 *
 * Read-only; throws the same staff_not_found / invalid_role / last_owner as
 * removeStaff, so callers refuse BEFORE asking any question about slots.
 */
export const previewRemoval = async ({
  classroomId,
  login,
  role,
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
}): Promise<StaffRemovalPreview> => {
  assertStaffRole(role);

  const user = await findUserByLoginInsensitive(login, await classroomProvider(classroomId));
  if (!user) {
    throw new StaffServiceError('staff_not_found', `[staff] user ${login} not found`);
  }

  const membership = await classroomMembershipService.findByClassroomAndUser(
    classroomId,
    user.id,
    role
  );
  if (!membership) {
    throw new StaffServiceError(
      'staff_not_found',
      `[staff] ${login} does not hold the ${role} role in classroom ${classroomId}`
    );
  }

  if (role === 'OWNER') await assertNotLastOwner(classroomId, user.id, login);

  const otherGraderRoles = gitRepoAssignmentGraderService.GRADER_ROLES.filter(r => r !== role);
  const remainsGrader =
    otherGraderRoles.length > 0 &&
    (await getPrisma().classroomMembership.count({
      where: {
        classroom_id: classroomId,
        user_id: user.id,
        role: { in: [...otherGraderRoles] },
        is_grader: true,
      },
    })) > 0;

  const heldUngradedCount = await gitRepoAssignmentGraderService.countUngradedSlotsForGrader(
    classroomId,
    user.id
  );

  return {
    userId: user.id,
    login: user.login ?? login,
    name: user.name,
    role,
    remainsGrader,
    ungradedCount: remainsGrader ? 0 : heldUngradedCount,
    heldUngradedCount,
  };
};

/**
 * Ungraded slots stranded right now: 0 while they still hold a grader-flagged
 * ASSISTANT/TEACHER role here, otherwise every ungraded slot they hold. Used to
 * re-check after a removal finishes, when a parallel removal of their other
 * role may have left nothing behind them.
 */
export const countStrandedSlots = async (classroomId: string, userId: string) => {
  const stillGrader =
    (await getPrisma().classroomMembership.count({
      where: {
        classroom_id: classroomId,
        user_id: userId,
        role: { in: [...gitRepoAssignmentGraderService.GRADER_ROLES] },
        is_grader: true,
      },
    })) > 0;
  if (stillGrader) return 0;
  return gitRepoAssignmentGraderService.countUngradedSlotsForGrader(classroomId, userId);
};

/** How long a staff_remove follow-up stays open after the removal it finishes. */
export const LEFTOVER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The staff_remove audit markers that leave a removal open for a follow-up
 * call with a choice: the removal was still running (`removal: 'pending'`), it
 * finished but a parallel removal left the slots needing a decision
 * (`needs_decision`), or it finished with too little time left to move them
 * (`settle_deferred`).
 */
const FOLLOWUP_MARKERS = [
  { data: { path: ['removal'], equals: 'pending' } },
  { data: { path: ['needs_decision'], equals: true } },
  { data: { path: ['settle_deferred'], equals: true } },
];

/**
 * The follow-up to a staff_remove that could not finish settling: ungraded
 * slots left behind by a removal of `role` that has since completed. ALL of:
 *   - the person no longer holds `role` in this classroom;
 *   - a staff_remove audit row for this classroom, this user and this role,
 *     carrying one of the follow-up markers, is less than 24h old;
 *   - they hold no grader-flagged ASSISTANT/TEACHER role here now;
 *   - they still hold ungraded slots here.
 * Anything else is staff_not_found — the same answer as any other miss, so the
 * path cannot be used to act on someone who was never mid-removal.
 */
export const previewLeftoverSlots = async ({
  classroomId,
  login,
  role,
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
}): Promise<{ userId: string; login: string; name: string | null; ungradedCount: number }> => {
  assertStaffRole(role);
  const notFound = new StaffServiceError(
    'staff_not_found',
    `[staff] ${login} has no open ${role} removal in classroom ${classroomId}`
  );

  const user = await findUserByLoginInsensitive(login, await classroomProvider(classroomId));
  if (!user) throw notFound;

  const stillHoldsRole = await classroomMembershipService.findByClassroomAndUser(
    classroomId,
    user.id,
    role
  );
  if (stillHoldsRole) throw notFound;

  const openRemoval = await getPrisma().auditLog.findFirst({
    where: {
      classroom_id: classroomId,
      // Every name the STAFF type has had, so the filter accepts each of them.
      resource_type: { in: auditResourceTypeNames('STAFF') },
      resource_id: user.id,
      action: 'DELETE',
      timestamp: { gte: new Date(Date.now() - LEFTOVER_WINDOW_MS) },
      AND: [
        { data: { path: ['tool'], equals: STAFF_REMOVE_FOLLOWUP_TOOL } },
        { data: { path: ['role'], equals: role } },
        { OR: FOLLOWUP_MARKERS },
      ],
    },
    select: { id: true },
  });
  if (!openRemoval) throw notFound;

  const ungradedCount = await countStrandedSlots(classroomId, user.id);
  if (ungradedCount === 0) throw notFound;

  return { userId: user.id, login: user.login ?? login, name: user.name, ungradedCount };
};

/**
 * Refuse to orphan the classroom — shared by previewRemoval and removeStaff.
 * The same rule as the removal itself (`planOwner.assertOwnerRemains`): an
 * accepted owner must remain, and a pending invitation does not count.
 */
const assertNotLastOwner = async (classroomId: string, userId: string, login: string) => {
  try {
    await planOwnerService.assertOwnerRemains(getPrisma(), classroomId, userId);
  } catch (error) {
    if (error instanceof Error && error.message === planOwnerService.LAST_OWNER_ERROR) {
      throw new StaffServiceError(
        'last_owner',
        `[staff] ${login} is the only accepted owner of classroom ${classroomId}`
      );
    }
    throw error;
  }
};

/**
 * Queue removal of a staff member's `role` membership from a classroom.
 *
 * The `remove_user_from_organization` task is the single source of truth and is
 * role-aware: it removes the classroom's staff team membership on GitHub,
 * removes the user from the GitHub org ONLY when they hold no other membership
 * in that org (the (classroom, role) pair being removed is the only one excluded
 * from the count — any other row in the same classroom keeps them in), and
 * deletes only the membership row at that role.
 *
 * LAST-OWNER PRE-CHECK: the removal itself runs asynchronously, so the
 * downstream `assertNotLastOwner` guard inside classroomMembership.remove would
 * throw inside the task long after this call reported success. Check the owner
 * count HERE, before triggering, so the caller learns about it. The downstream
 * guard stays as well — belt and braces.
 *
 * The payload is built ENTIRELY from resolved DB records — `has_accepted_invite`
 * is a MEMBERSHIP field, not a user field — and field by field via
 * buildRemoveUserPayload, so it carries only what the task reads. Returns the
 * run handle; the caller decides whether to await it.
 */
export const removeStaff = async ({
  classroomId,
  login,
  role,
  actor,
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
  /**
   * The owner asking. The run records the membership it deleted for them
   * (STAFF / DELETE, `removal: 'completed'`, written by
   * classroomMembership.remove once the row is gone, as for a student) and a
   * plan-owner hand-off the removal causes (with the admin viewing as them).
   * The caller's own row, with what became of the ungraded submissions, is
   * written once it knows the outcome (`recordStaffRemoval`; none for a
   * removal it saw complete with nothing at stake).
   */
  actor: AuditActor | null;
}): Promise<RemoveStaffResult> => {
  assertStaffRole(role);

  const classroom = await loadClassroom(classroomId);

  const user = await findUserByLoginInsensitive(login, classroom.git_organization);
  if (!user) {
    throw new StaffServiceError('staff_not_found', `[staff] user ${login} not found`);
  }

  // The target must hold THIS role in THIS classroom — never touch the
  // memberships another role of the same user holds here.
  const membership = await classroomMembershipService.findByClassroomAndUser(
    classroomId,
    user.id,
    role
  );
  if (!membership) {
    throw new StaffServiceError(
      'staff_not_found',
      `[staff] ${login} does not hold the ${role} role in classroom ${classroomId}`
    );
  }

  // Refuse to orphan the classroom BEFORE the fire-and-forget trigger.
  if (role === 'OWNER') await assertNotLastOwner(classroomId, user.id, login);

  const run = await tasks.trigger('remove_user_from_organization', {
    payload: buildRemoveUserPayload({
      user: {
        id: user.id,
        login: user.login,
        has_accepted_invite: membership.has_accepted_invite,
      },
      classroom,
      role,
      actorUserId: actor?.userId ?? null,
      impersonatedBy: actor?.impersonatedBy ?? null,
      // Optional in the payload: a worker that predates it records no
      // completion row and removes the same.
      auditActor: actor,
    }),
  });

  return { userId: user.id, login: user.login ?? login, role, runId: run.id };
};
