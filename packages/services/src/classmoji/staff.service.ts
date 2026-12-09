/**
 * Teaching-staff Service
 *
 * Add / update / remove a classroom staff member at ASSISTANT, TEACHER or
 * OWNER. Shared by the web admin.$class.staff action and the MCP staff tools so
 * both take one code path (same precedent as roster.service.ts). Both callers
 * span the whole staff range.
 *
 * MULTI-ROLE SEMANTICS: memberships are unique on (classroom_id, user_id,
 * role), so a user may legitimately hold several roles in one classroom.
 * Adding a role to someone who already holds a DIFFERENT role therefore GRANTS
 * AN ADDITIONAL role — it never replaces the existing one, and the existing
 * row is left untouched. Every lookup here is scoped to the requested role for
 * the same reason: the idempotency pre-check, the update and the removal must
 * each see only the row they are about to act on. `resolveHighestMembership`
 * (packages/auth) means such a user is treated at their HIGHEST role.
 *
 * The GitHub profile is resolved SERVER-SIDE from the login: the web form used
 * to resolve it client-side with the instructor's octokit and post the profile,
 * which an MCP caller cannot do (it only has a login) and which let a client
 * choose the provider_id the membership is keyed to.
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

import { reportError } from '@classmoji/utils/error-report';
import getPrisma, {
  GIT_IDENTITY,
  gitScopeProvider,
  whereGitUsername,
  type GitUsernameScope,
} from '@classmoji/database';
import { accountProviderId, isNativeOrg, scopeGitlabId, withLogin } from '@classmoji/utils';
import { normalizeEmail } from '@classmoji/utils/email';
import { getGitProvider, ensureClassroomTeam } from '../git/index.ts';
import type { GitLabProvider } from '../git/GitLabProvider.ts';
import { buildRemoveUserPayload } from './removeUserPayload.ts';
import { auditResourceTypeNames } from './auditResourceTypes.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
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
export const STAFF_ROLES = ['ASSISTANT', 'TEACHER', 'OWNER'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export interface AddStaffResult {
  /** false when a membership at the REQUESTED role already existed (no-op, not an error). */
  created: boolean;
  alreadyExists: boolean;
  userId: string;
  login: string;
  name: string | null;
  /** The role that was granted (echoed back so callers can audit it). */
  role: StaffRole;
  /** true when the user was already in the GitHub org (team-added + activated). */
  alreadyOrgMember: boolean;
  /**
   * false when the user was already in the org and the run that accepts their
   * membership could not be queued: the membership is made, still pending.
   * Absent otherwise.
   */
  activationQueued?: false;
}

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
    | 'git_user_not_found'
    | 'staff_not_found'
    | 'no_org_configured'
    | 'login_conflict'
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

/** A git provider 404 — the login genuinely names nobody (same shape the providers throw). */
const isProviderNotFound = (error: unknown): boolean =>
  error instanceof Error &&
  'status' in error &&
  (error as Error & { status: number }).status === 404;

/** A Prisma unique-constraint violation (e.g. the membership already exists). */
const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/**
 * StaffRole is a TYPE, and types are gone at runtime — a caller reaching this
 * service directly (a script, a future route) can pass any string. Every entry
 * point asserts the role it was given is one this service manages, so STUDENT
 * memberships stay the roster service's business and cannot be created, flagged
 * or deleted through the staff path.
 */
const assertStaffRole = (role: string): void => {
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
 * Git logins are case-insensitive while Postgres is not, and addStaff stores the
 * canonical casing the provider hands back — which is often not what the caller
 * typed. Looking the same person up again therefore has to match the way
 * addStaff matched, or 'ada' would not find the user stored as 'Ada'.
 */
const findUserByLoginInsensitive = async (
  login: string,
  scope: GitUsernameScope = 'GITHUB',
  classroomId?: string
) => {
  // A git-less classroom names its people by user id (`memberPathKey`), and
  // only a member of that classroom resolves.
  if (typeof scope === 'object' && scope && isNativeOrg(scope.provider)) {
    if (!classroomId) return null;
    const member = await getPrisma().user.findFirst({
      where: {
        id: login.trim(),
        classroom_memberships: { some: { classroom_id: classroomId } },
      },
      select: { id: true, name: true, ...GIT_IDENTITY },
    });
    return member ? { ...member, login: null as string | null } : null;
  }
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
 * Add a GitHub user to a classroom's teaching staff at `role`.
 *
 * Resolves the login against the git provider, ensures the classroom staff
 * team exists, adds (already-org-members) or invites (everyone else) them, then
 * upserts the User + Account and creates the membership at the requested role.
 *
 * Idempotent PER ROLE: an existing membership at THIS role in this classroom
 * returns `{ created: false, alreadyExists: true }` instead of a
 * unique-constraint error. A membership at a DIFFERENT role is not a conflict —
 * the new role is granted alongside it. `name`/`email` are the
 * instructor-supplied overrides from the web form; when omitted the git
 * profile's name and email are used.
 */
/**
 * Report a failed staff org invite, unless it is the provider saying no (a
 * 4xx: an invite already pending, say), which is an answer, not a fault.
 */
export const reportOrgInviteFailure = (error: unknown): void => {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) return;
  reportError(error, {
    surface: 'staff.org_invite',
    tags: { status: typeof status === 'number' ? status : undefined },
  });
};

export const addStaff = async ({
  actor,
  ...input
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
  name?: string | null;
  email?: string | null;
  /**
   * Who the new membership is recorded for (STAFF, CREATE, on the person);
   * null records nothing. A call that finds the role already held writes no
   * row.
   */
  actor: AuditActor | null;
}): Promise<AddStaffResult & { audit: ServiceAudit }> => {
  const result = await addStaffMembership(input);
  if (!result.created) return { ...result, audit: NO_SERVICE_AUDIT };
  const audit = await recordForActor(actor, {
    classroomId: input.classroomId,
    resourceType: 'STAFF',
    resourceId: result.userId,
    action: 'CREATE',
    data: {
      user_id: result.userId,
      login: result.login,
      role: result.role,
      already_org_member: result.alreadyOrgMember,
      ...(result.activationQueued === false ? { activation_queued: false } : {}),
    },
  });
  return { ...result, audit };
};

const addStaffMembership = async ({
  classroomId,
  login,
  role,
  name,
  email,
}: {
  classroomId: string;
  login: string;
  role: StaffRole;
  name?: string | null;
  email?: string | null;
}): Promise<AddStaffResult> => {
  assertStaffRole(role);

  const classroom = await loadClassroom(classroomId);
  const gitOrganization = classroom.git_organization;

  if (isNativeOrg(gitOrganization)) {
    return addNativeStaff({ classroomId: classroom.id, email: login, role });
  }

  const cleanLogin = login.replace('@', '').trim();

  if (gitOrganization.provider === 'GITLAB') {
    return addGitLabStaff({ classroom, username: cleanLogin, role, name, email });
  }

  // Idempotency BEFORE any GitHub write: re-inviting existing staff would
  // re-add them to the team and then still fail on the unique constraint.
  // Scoped to the REQUESTED role: another role held here is an additional
  // grant, not a no-op.
  const existingUser = await findUserByLoginInsensitive(cleanLogin, gitOrganization);
  if (existingUser) {
    const existingMembership = await classroomMembershipService.findByClassroomAndUser(
      classroomId,
      existingUser.id,
      role
    );
    if (existingMembership) {
      return {
        created: false,
        alreadyExists: true,
        userId: existingUser.id,
        login: existingUser.login ?? cleanLogin,
        name: existingUser.name,
        role,
        alreadyOrgMember: true,
      };
    }
  }

  const gitProvider = getGitProvider(gitOrganization);

  let gitUser: {
    id: number | string;
    login: string;
    name?: string | null;
    email?: string | null;
    avatar_url?: string | null;
  };
  try {
    const found = await gitProvider.getUserByLogin(cleanLogin);
    // GitLab names the field `username`; Github names it `login`.
    gitUser = found && { ...found, login: found.login ?? found.username };
  } catch (error: unknown) {
    // Only a 404 means the username is wrong. A rate limit, a network blip or a
    // bad token must surface as itself — telling the operator "no such user"
    // would send them off fixing a name that was never the problem.
    if (!isProviderNotFound(error)) throw error;
    throw new StaffServiceError('git_user_not_found', `[staff] git user ${cleanLogin} not found`);
  }
  if (!gitUser?.login) {
    throw new StaffServiceError('git_user_not_found', `[staff] git user ${cleanLogin} not found`);
  }

  // The provider hands back the canonical casing, which may differ from what the
  // caller typed. Re-check with it BEFORE any GitHub write (ensureClassroomTeam
  // creates the team) so a differently-cased login is still a no-op.
  const providerId = accountProviderId(gitOrganization.provider);
  const gitUserId = String(gitUser.id);
  const canonicalAccount =
    (await getPrisma().account.findUnique({
      where: { provider_id_account_id: { provider_id: providerId, account_id: gitUserId } },
      select: { id: true, account_id: true, user: { select: { id: true, name: true } } },
    })) ??
    (await getPrisma().account.findFirst({
      where: {
        provider_id: providerId,
        username: { equals: gitUser.login, mode: 'insensitive' },
      },
      select: { id: true, account_id: true, user: { select: { id: true, name: true } } },
    }));
  const canonicalUser = canonicalAccount?.user ?? null;

  if (canonicalAccount && canonicalUser) {
    // The stored row is keyed to a different provider account than the one this
    // login resolves to today — refuse rather than relink the existing record.
    // A placeholder (`unresolved:`) account has no id yet and is claimed below.
    const storedId = canonicalAccount.account_id;
    if (!storedId.startsWith('unresolved:') && storedId !== gitUserId) {
      throw new StaffServiceError(
        'login_conflict',
        `[staff] login ${gitUser.login} resolves to a different provider account than the stored user record`
      );
    }

    const existingMembership = await classroomMembershipService.findByClassroomAndUser(
      classroomId,
      canonicalUser.id,
      role
    );
    if (existingMembership) {
      return {
        created: false,
        alreadyExists: true,
        userId: canonicalUser.id,
        login: gitUser.login,
        name: canonicalUser.name,
        role,
        alreadyOrgMember: true,
      };
    }
  }

  // Every non-student role shares the one staff team, so this is the same team
  // whether the new member is an assistant, a teacher or a co-owner.
  const team = await ensureClassroomTeam(gitProvider, gitOrganization.login, classroom, role);

  // If they are already in the org, a fresh invite 422s and no `member_added`
  // webhook fires — so just add them to the staff team and activate them below.
  // Otherwise send the org invite as usual.
  const alreadyMember = await gitProvider.isUserMemberOfOrganization(
    gitOrganization.login,
    gitUser.login
  );

  if (alreadyMember) {
    await gitProvider.addTeamMember(gitOrganization.login, team.slug, gitUser.login);
  } else {
    try {
      await gitProvider.inviteToOrganization(gitOrganization.login, String(gitUser.id), [team.id]);
    } catch (error: unknown) {
      console.error('Error inviting staff member to organization:', error);
      reportOrgInviteFailure(error);
    }
  }

  // Resolve user and account, then create the membership at the requested role.
  // An already-known user is left as it is — adding someone as staff must not
  // rewrite any field of a user record that already exists — apart from
  // resolving a placeholder account to the provider's real id.
  let user: { id: string; name: string | null };
  if (canonicalAccount && canonicalUser) {
    user = canonicalUser;
    if (canonicalAccount.account_id !== gitUserId) {
      await getPrisma().account.update({
        where: { id: canonicalAccount.id },
        data: { account_id: gitUserId, username: gitUser.login },
      });
    }
  } else {
    user = await getPrisma().user.create({
      data: {
        name: name || gitUser.name || gitUser.login,
        role: 'user',
        email: email ?? null,
        image: gitUser.avatar_url ?? null,
        accounts: {
          create: {
            provider_id: providerId,
            account_id: gitUserId,
            username: gitUser.login,
            email: gitUser.email ?? null,
            image: gitUser.avatar_url ?? null,
          },
        },
      },
      select: { id: true, name: true },
    });
  }

  try {
    await getPrisma().classroomMembership.create({
      data: {
        classroom_id: classroom.id,
        user_id: user.id,
        role,
      },
    });
  } catch (error: unknown) {
    // Last line of defence for the idempotency contract: if the membership row
    // turned up anyway (a concurrent add, or a lookup that missed it), report
    // the same already-exists result rather than a generic failure.
    if (!isUniqueViolation(error)) throw error;
    return {
      created: false,
      alreadyExists: true,
      userId: user.id,
      login: gitUser.login,
      name: user.name,
      role,
      alreadyOrgMember: alreadyMember,
    };
  }

  // Already-in-org staff get no `member_added` webhook, so flip
  // has_accepted_invite now that the membership exists. The membership is
  // made: a run that cannot be queued does not undo the add. It is reported,
  // and the membership stays pending; in an active, non-archived Github class
  // (not the example) the class picker accepts it on the person's next visit.
  let activationQueued = true;
  if (alreadyMember) {
    try {
      await tasks.trigger('activate_membership', {
        login: gitUser.login,
        ...(gitOrganization.provider === 'GITHUB' ? { githubUserId: gitUserId } : {}),
        gitOrganizationId: gitOrganization.id,
      });
    } catch (error: unknown) {
      activationQueued = false;
      reportError(error, {
        surface: 'staff.activate',
        tags: { classroom_id: classroom.id, user_id: user.id },
      });
    }
  }

  return {
    created: true,
    alreadyExists: false,
    userId: user.id,
    login: gitUser.login,
    name: user.name,
    role,
    alreadyOrgMember: alreadyMember,
    ...(activationQueued ? {} : { activationQueued: false as const }),
  };
};

/**
 * GitLab access level per staff role on the class subgroup. Members inherit
 * every student project in it; teachers can also manage project settings.
 */
/**
 * addStaff in a git-less classroom: `email` names an existing Classmoji
 * account by its verified address (no git host to look anyone up on, and no
 * account is made here). The membership is made pending, like every staff
 * add, until the person accepts it themselves (the class picker's Accept).
 * Nobody with that address: `git_user_not_found`. `login` in the answer (and
 * so in the audit row) is the user id, never the address, and `name` is null:
 * the owner typed an address, and the answer must not tell them whose account
 * it is.
 */
const addNativeStaff = async ({
  classroomId,
  email,
  role,
}: {
  classroomId: string;
  email: string;
  role: StaffRole;
}): Promise<AddStaffResult> => {
  const address = normalizeEmail(email);
  const user = address
    ? await getPrisma().user.findFirst({
        where: {
          email: { equals: address, mode: 'insensitive' },
          emailVerified: true,
        },
        select: { id: true },
      })
    : null;
  if (!user) {
    throw new StaffServiceError('git_user_not_found', '[staff] no account with that email');
  }
  const answer = (created: boolean): AddStaffResult => ({
    created,
    alreadyExists: !created,
    userId: user.id,
    login: user.id,
    name: null,
    role,
    alreadyOrgMember: false,
  });
  const existing = await classroomMembershipService.findByClassroomAndUser(
    classroomId,
    user.id,
    role
  );
  if (existing) return answer(false);
  try {
    await getPrisma().classroomMembership.create({
      data: { classroom_id: classroomId, user_id: user.id, role },
    });
  } catch (error: unknown) {
    if (!isUniqueViolation(error)) throw error;
    return answer(false);
  }
  return answer(true);
};

export const GITLAB_STAFF_ACCESS: Record<StaffRole, number> = {
  OWNER: 40, // Maintainer
  TEACHER: 40, // Maintainer
  ASSISTANT: 30, // Developer
};

/**
 * `addStaff` for a GitLab classroom. The counterpart of the Github staff team
 * is the class subgroup itself: the person becomes a member of it and inherits
 * every student project. GitLab adds members immediately (no invite to accept,
 * no webhook), so the membership starts accepted.
 *
 * The person is identified by their GitLab account, never by `User.login`
 * (which holds the Github username when Github is connected, and can name a
 * different person). Someone not yet in Classmoji is pre-provisioned with a
 * GitLab account row, which their first GitLab sign-in then resolves to.
 */
const addGitLabStaff = async ({
  classroom,
  username,
  role,
  name,
  email,
}: {
  classroom: Awaited<ReturnType<typeof loadClassroom>>;
  username: string;
  role: StaffRole;
  name?: string | null;
  email?: string | null;
}): Promise<AddStaffResult> => {
  if (!classroom.git_namespace) {
    throw new StaffServiceError(
      'no_org_configured',
      `[staff] classroom ${classroom.id} has no Gitlab class subgroup`
    );
  }
  const provider = getGitProvider(classroom.git_organization) as GitLabProvider;
  const gitlabUser = await provider.getUserByLogin(username);
  if (!gitlabUser) {
    throw new StaffServiceError('git_user_not_found', `[staff] Gitlab user ${username} not found`);
  }
  // Instance-scoped for a self-managed GitLab: the form sign-in stores too.
  const gitlabId = scopeGitlabId(classroom.git_organization.gitlab_instance_id, gitlabUser.id);

  const account = await getPrisma().account.findUnique({
    where: { provider_id_account_id: { provider_id: 'gitlab', account_id: gitlabId } },
    select: { user: { select: { id: true, name: true } } },
  });
  let user = account?.user ?? null;

  if (user) {
    const existing = await classroomMembershipService.findByClassroomAndUser(
      classroom.id,
      user.id,
      role
    );
    if (existing) {
      return {
        created: false,
        alreadyExists: true,
        userId: user.id,
        login: gitlabUser.username,
        name: user.name,
        role,
        alreadyOrgMember: true,
      };
    }
  } else {
    // Usernames are unique per provider and server. One held by another
    // account on this Gitlab is stale (that account renamed): release it, as a
    // sign-in would (packages/auth/src/providerProfile.ts).
    const gitlabInstanceId = classroom.git_organization.gitlab_instance_id ?? '';
    await getPrisma().account.updateMany({
      where: {
        provider_id: 'gitlab',
        gitlab_instance_id: gitlabInstanceId,
        username: { equals: gitlabUser.username, mode: 'insensitive' },
        NOT: { account_id: gitlabId },
      },
      data: { username: null },
    });
    user = await getPrisma().user.create({
      data: {
        // Their Gitlab name and picture, as a Gitlab sign-in would record them.
        name: name || gitlabUser.name || gitlabUser.username,
        image: gitlabUser.avatar_url ?? null,
        role: 'user',
        email: email ? email.toLowerCase() : null,
        // Git identity lives on the account; their first Gitlab sign-in lands
        // on it through better-auth's (provider_id, account_id) lookup.
        accounts: {
          create: {
            provider_id: 'gitlab',
            account_id: gitlabId,
            gitlab_instance_id: gitlabInstanceId,
            username: gitlabUser.username,
            image: gitlabUser.avatar_url ?? null,
          },
        },
      },
      select: { id: true, name: true },
    });
  }

  await provider.addGroupMember(
    classroom.git_namespace,
    gitlabUser.username,
    GITLAB_STAFF_ACCESS[role]
  );

  try {
    await getPrisma().classroomMembership.create({
      data: { classroom_id: classroom.id, user_id: user.id, role, has_accepted_invite: true },
    });
  } catch (error: unknown) {
    if (!isUniqueViolation(error)) throw error;
    return {
      created: false,
      alreadyExists: true,
      userId: user.id,
      login: gitlabUser.username,
      name: user.name,
      role,
      alreadyOrgMember: true,
    };
  }

  // Added as an accepted owner straight away (no invite on Gitlab).
  if (role === 'OWNER') {
    await planOwnerService.onOwnerAccepted(user.id);
    await classroomMembershipService.grantOwnerCompanions(classroom.id, user.id);
  }

  return {
    created: true,
    alreadyExists: false,
    userId: user.id,
    login: gitlabUser.username,
    name: user.name,
    role,
    alreadyOrgMember: true,
  };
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

  const user = await findUserByLoginInsensitive(
    login,
    await classroomProvider(classroomId),
    classroomId
  );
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

  const user = await findUserByLoginInsensitive(
    login,
    await classroomProvider(classroomId),
    classroomId
  );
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

  const user = await findUserByLoginInsensitive(
    login,
    await classroomProvider(classroomId),
    classroomId
  );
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

  const user = await findUserByLoginInsensitive(login, classroom.git_organization, classroomId);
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
