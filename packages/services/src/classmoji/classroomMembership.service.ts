import getPrisma, {
  GIT_IDENTITY,
  USER_STAFF_VIEW_SELECT,
  gitAccountFilter,
  HAS_GIT_ACCOUNT,
  gitScopeProvider,
  whereGitUsername,
} from '@classmoji/database';
import { withLogin, withLogins } from '@classmoji/utils';
import { findClassroomGitProvider, findClassroomGitScope } from './classroomGitProvider.ts';
import * as planOwnerService from './planOwner.service.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  recordSystem,
  type AuditActor,
} from './audit.service.ts';
import { auditSender } from './auditLabel.ts';
import { queueTeamSync } from './ltiGradeQueue.ts';
import type { Prisma, Role } from '@classmoji/database/client';

interface ClassroomMembershipUpsertData {
  role: Role;
  is_grader?: boolean;
  has_accepted_invite?: boolean;
  letter_grade?: string | null;
  comment?: string | null;
}

/**
 * Resolve the target role from a Prisma update input, which may be a bare enum
 * value or a `{ set }` wrapper. Returns undefined when the update leaves role
 * untouched.
 */
const resolveRoleUpdate = (
  roleInput: Prisma.ClassroomMembershipUpdateInput['role']
): Role | undefined => {
  if (typeof roleInput === 'string') return roleInput as Role;
  if (roleInput && typeof roleInput === 'object' && 'set' in roleInput) {
    return (roleInput as { set?: Role }).set ?? undefined;
  }
  return undefined;
};

/** Who is acting on a membership, for the audit row a plan-owner change writes. */
export interface MembershipActor {
  actorUserId?: string | null;
  /** The platform admin viewing as the actor ("View as"), for that row. */
  impersonatedBy?: string | null;
  /** The surface the change came from, as that row's `data.tool`. */
  tool?: string | null;
}

/**
 * The View as admin for the rows of an accepted owner's claims, which are
 * audited as the accepted user: only when that user is the actor, since the
 * admin was viewing as the actor.
 */
const acceptedBy = (
  { actorUserId, impersonatedBy }: MembershipActor,
  acceptedUserId: string
): { impersonatedBy?: string | null } =>
  actorUserId === acceptedUserId && impersonatedBy ? { impersonatedBy } : {};

/**
 * Run `write`, the step that ends `userId`'s OWNER membership (a removal or a
 * demotion), with everything that has to hold around it in ONE transaction:
 *
 *  - a row lock on the classroom, so two owners leaving at once serialize and
 *    the second sees the owners the first left behind;
 *  - `assertOwnerRemains`: an owner who has accepted must remain (a pending
 *    invitation does not keep a classroom owned);
 *  - the plan-owner hand-off, when they were the plan owner.
 *
 * The hand-off is audited after the commit, as `actorUserId`.
 */
const leaveOwnership = async <T>(
  classroomId: string,
  userId: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  { actorUserId, impersonatedBy, tool }: MembershipActor = {}
): Promise<T> => {
  const { result, change } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroomId} FOR UPDATE`;
    await planOwnerService.assertOwnerRemains(tx, classroomId, userId);
    const change = await planOwnerService.handOffPlanOwnership(tx, classroomId, userId);
    return { result: await write(tx), change };
  });
  if (change) {
    await planOwnerService.auditPlanOwnerChange(change, {
      actorUserId,
      impersonatedBy,
      reason: 'owner_left',
      tool,
    });
  }
  return result;
};

/** Whether an update input sets `has_accepted_invite` to true. */
const acceptsInvite = (updates: Prisma.ClassroomMembershipUpdateInput): boolean => {
  const value = updates.has_accepted_invite;
  if (value === true) return true;
  return typeof value === 'object' && value !== null && 'set' in value && value.set === true;
};

/** Higher is more privileged: `@classmoji/auth`'s ROLE_PRIORITY (auth depends on this package). */
const ROLE_PRIORITY: Record<Role, number> = {
  OWNER: 4,
  TEACHER: 3,
  ASSISTANT: 2,
  STUDENT: 1,
};

/**
 * Find a membership by classroom and user
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @returns {Promise<Object|null>}
 */
export const findByClassroomAndUser = async (
  classroomId: string,
  userId: string,
  roles: Role | Role[] | null = null
) => {
  const rolesFilter = roles ? { role: { in: Array.isArray(roles) ? roles : [roles] } } : {};
  // A person may hold several rows here (a class creator holds every role):
  // answer the highest-role one, never whichever row the database returns first.
  const rows = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      user_id: userId,
      ...rolesFilter,
    },
    include: {
      user: { include: GIT_IDENTITY },
      classroom: true,
    },
  });
  const highest = rows.reduce<(typeof rows)[number] | null>(
    (best, row) =>
      best === null || ROLE_PRIORITY[row.role] > ROLE_PRIORITY[best.role] ? row : best,
    null
  );
  return withLogins(highest);
};

/**
 * Find one STUDENT membership in a classroom by the student's login, projected
 * to the identity a staff-facing drawer renders.
 *
 * Deliberately NOT `user.findByLogin` + a separate membership lookup. That
 * pairing has two problems this shape does not:
 *
 *  - `findByLogin` is a GLOBAL lookup that includes the user's memberships,
 *    each one's classroom and each classroom's git_organization row. Returning
 *    it from a route serialises every OTHER classroom the student belongs to
 *    into the page, credentials included. Here the classroom is part of the
 *    query, and the select names the four fields the caller may have.
 *  - Resolving the user first and the membership second leaves the ROLE
 *    unpinned. ClassroomMembership is unique on (classroom_id, user_id, role),
 *    so one person routinely holds several rows in the same classroom, and an
 *    unfiltered `findFirst` returns an arbitrary one — which is then read from
 *    and written back to. The role is in the `where` here.
 *
 * Returns null when no such student is enrolled, which a caller should answer
 * as a 404 rather than dereferencing.
 *
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} login - The student's git provider login, or their user id
 * @returns {Promise<Object|null>}
 */
export const findStudentByLoginInClassroom = async (classroomId: string, login: string) => {
  const scope = await findClassroomGitScope(classroomId);
  const membership = await getPrisma().classroomMembership.findFirst({
    where: {
      classroom_id: classroomId,
      role: 'STUDENT',
      // Their user id, or else their git username in this classroom: a student
      // with no username here (one who needs no git account) is
      // addressed by id (`memberPathKey` in @classmoji/utils).
      user: (await isStudentId(classroomId, login))
        ? { id: login }
        : whereGitUsername(login, scope),
    },
    select: studentReportSelect(),
  });
  return membership && toStudentReport(membership, gitScopeProvider(scope));
};

/** What the student report lookup selects (built per call, not at import). */
const studentReportSelect = () =>
  ({
    id: true,
    comment: true,
    letter_grade: true,
    // Pending or accepted: the report offers no quiz late shield while pending.
    has_accepted_invite: true,
    is_test_student: true,
    user: {
      // `school_id` is owner-only contact info (see
      // apps/webapp/app/utils/studentFields.server.ts). Selected here because
      // the student detail drawer shows it, but callers still choose what to
      // return — the grades drawer projects it away.
      select: {
        id: true,
        name: true,
        image: true,
        school_id: true,
        lti_created_at: true,
        ...GIT_IDENTITY,
      },
    },
  }) as const;

type StudentReportRow = Prisma.ClassroomMembershipGetPayload<{
  select: ReturnType<typeof studentReportSelect>;
}>;

/** A report row with the identity flattened to `login` and `launch_only`. */
const toStudentReport = (membership: StudentReportRow, provider: string) => {
  const { lti_created_at, ...user } = membership.user;
  return {
    ...membership,
    user: { ...withLogin(user, provider), launch_only: lti_created_at !== null },
  };
};

/**
 * The students of a classroom who can own a repository there: a git account on
 * the classroom's provider (on a self-managed Gitlab, on its server), read in
 * the query itself. A learner an LMS launch enrolled, or a Gitlab classroom's
 * student with no Gitlab account yet, is no row, so the repository tasks (repo
 * creation, the hourly release, Sync) do no work for them, however many there
 * are. `login` is the username on that provider. `acceptedOnly` keeps students
 * who accepted their invite; `userId` reads that one student (a student
 * joining the git organization), so a join reads no roster.
 */
export const findStudentsWithGitLogin = async (
  classroomId: string,
  { acceptedOnly = false, userId }: { acceptedOnly?: boolean; userId?: string } = {}
): Promise<Array<{ id: string; login: string; has_accepted_invite: boolean }>> => {
  const scope = await findClassroomGitScope(classroomId);
  const account = { ...gitAccountFilter(scope), username: { not: null } };
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      role: 'STUDENT',
      ...(acceptedOnly ? { has_accepted_invite: true } : {}),
      ...(userId !== undefined ? { user_id: userId } : {}),
      user: { accounts: { some: account } },
    },
    select: {
      has_accepted_invite: true,
      user: {
        select: {
          id: true,
          accounts: { where: account, select: { username: true }, take: 1 },
        },
      },
    },
  });
  return memberships.flatMap(({ has_accepted_invite, user }) => {
    const login = user.accounts[0]?.username;
    return login ? [{ id: user.id, login, has_accepted_invite }] : [];
  });
};

/**
 * How many students of a classroom have a git sign-in account (Github or
 * Gitlab) but none on the classroom's provider: on a Gitlab classroom, those
 * who have yet to connect Gitlab there. A learner with no git account at all
 * (an LMS launch enrolled them) is not counted. One count, whatever their
 * number.
 */
export const countStudentsWithoutGitLogin = async (classroomId: string): Promise<number> => {
  const scope = await findClassroomGitScope(classroomId);
  const account = { ...gitAccountFilter(scope), username: { not: null } };
  return getPrisma().classroomMembership.count({
    where: {
      classroom_id: classroomId,
      role: 'STUDENT',
      user: { ...HAS_GIT_ACCOUNT, NOT: { accounts: { some: account } } },
    },
  });
};

/** Whether `key` is the user id of a student of this classroom. */
const isStudentId = async (classroomId: string, key: string): Promise<boolean> =>
  (await getPrisma().classroomMembership.findFirst({
    where: { classroom_id: classroomId, role: 'STUDENT', user_id: key },
    select: { id: true },
  })) !== null;

/**
 * Find all memberships for a user
 * @param {string} userId - UUID of the User
 * @returns {Promise<Object[]>}
 */
export const findByUserId = async (userId: string) => {
  return getPrisma().classroomMembership.findMany({
    where: { user_id: userId },
    include: {
      classroom: {
        include: {
          git_organization: true,
        },
      },
    },
  });
};

/**
 * Find all memberships for a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} [role] - Optional role filter
 * @returns {Promise<Object[]>}
 */
export const findByClassroomId = async (classroomId: string, role: Role | null = null) => {
  const where: Prisma.ClassroomMembershipWhereInput = { classroom_id: classroomId };
  if (role) where.role = role;

  const memberships = await getPrisma().classroomMembership.findMany({
    where,
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
    orderBy: {
      user: {
        name: 'asc',
      },
    },
  });
  return withLogins(memberships, await findClassroomGitProvider(classroomId));
};

/**
 * Find all students in a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @returns {Promise<Object[]>}
 */
export const findStudents = async (classroomId: string) => {
  return findByClassroomId(classroomId, 'STUDENT');
};

/**
 * Find all teachers/owners in a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @returns {Promise<Object[]>}
 */
export const findStaff = async (classroomId: string) => {
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      role: { in: ['OWNER', 'TEACHER'] satisfies Role[] },
    },
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
  });
  return withLogins(memberships, await findClassroomGitProvider(classroomId));
};

/**
 * Find all graders in a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @returns {Promise<Object[]>}
 */
export const findGraders = async (classroomId: string) => {
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      is_grader: true,
    },
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
  });
  return withLogins(memberships, await findClassroomGitProvider(classroomId));
};

/**
 * Create a membership
 * @param {Object} data - Membership data
 * @param {string} data.classroom_id - UUID of the Classroom
 * @param {string} data.user_id - UUID of the User
 * @param {string} data.role - Role (OWNER, TEACHER, STUDENT)
 * @param {boolean} [data.is_grader] - Whether user is a grader
 * @param {boolean} [data.has_accepted_invite] - Whether user has accepted invite
 * @returns {Promise<Object>}
 */
export const create = async (data: Prisma.ClassroomMembershipUncheckedCreateInput) => {
  return withLogins(
    await getPrisma().classroomMembership.create({
      data,
      include: {
        user: { include: GIT_IDENTITY },
        classroom: true,
      },
    })
  );
};

/**
 * Create or update a membership (upsert)
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @param {Object} data - Membership data
 * @returns {Promise<Object>}
 */
export const upsert = async (
  classroomId: string,
  userId: string,
  data: ClassroomMembershipUpsertData
) => {
  return withLogins(
    await getPrisma().classroomMembership.upsert({
      where: {
        classroom_id_user_id_role: {
          classroom_id: classroomId,
          user_id: userId,
          role: data.role,
        },
      },
      create: {
        classroom_id: classroomId,
        user_id: userId,
        ...data,
      },
      update: data,
      include: {
        user: { include: GIT_IDENTITY },
        classroom: true,
      },
    })
  );
};

/**
 * Update a membership
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>}
 */
export const update = async (
  classroomId: string,
  userId: string,
  updates: Prisma.ClassroomMembershipUpdateInput,
  actor: MembershipActor = {}
) => {
  const membership = await getPrisma().classroomMembership.findFirst({
    where: { classroom_id: classroomId, user_id: userId },
  });
  if (!membership) return null;

  const write = (db: Prisma.TransactionClient) =>
    db.classroomMembership.update({
      where: { id: membership.id },
      data: updates,
      include: {
        user: { include: GIT_IDENTITY },
        classroom: true,
      },
    });

  const newRole = resolveRoleUpdate(updates.role);
  const updated =
    membership.role === 'OWNER' && newRole && newRole !== 'OWNER'
      ? await leaveOwnership(classroomId, userId, write, actor)
      : await write(getPrisma());

  if (updated.role === 'OWNER' && acceptsInvite(updates)) {
    await planOwnerService.onOwnerAccepted(userId, acceptedBy(actor, userId));
    await grantOwnerCompanions(classroomId, userId);
  }
  return withLogins(updated);
};

/**
 * Accept a pending membership (its invite), only while it is still pending,
 * and record that as one row (CLASSROOM_MEMBERSHIP / UPDATE on the person,
 * `event: 'invite_accepted'`, in the membership's own classroom) straight
 * after the write: for `audit.actor` when the run acts for a person, else a
 * system row under `audit.source` (Github's `member_added`, or an activation
 * run with no person named). An actor who is not the member holds a role only
 * in the classroom their gate was resolved for (`audit.actorClassroomId`):
 * the row is theirs there, and a system row in every other classroom (and in
 * every classroom when that classroom is not known). The member accepting
 * their own invite is recorded for themselves, with this membership's role,
 * wherever it is. Answers whether this call accepted it: an
 * accepted membership, or a redelivered event, changes nothing and records
 * nothing. The caller's own `updateById` then writes the same flag (and runs
 * its owner hand-off).
 *
 * `scope` narrows the write to that person's row in that classroom (a caller
 * holding ids it resolved itself, as the Accept of a student who needs no git
 * account does); `data` adds ids and codes to the row.
 */
export const acceptPendingInvite = async (
  membershipId: string,
  audit: {
    source: string;
    sender?: unknown;
    actor?: AuditActor | null;
    /** The classroom whose gate resolved `actor.role`. */
    actorClassroomId?: string | null;
    /** Ids and codes added to the row's data. */
    data?: Record<string, unknown>;
  },
  { scope }: { scope?: { userId: string; classroomId: string } } = {}
): Promise<{ accepted: boolean }> => {
  const [row] = await getPrisma().classroomMembership.updateManyAndReturn({
    where: {
      id: membershipId,
      ...(scope ? { user_id: scope.userId, classroom_id: scope.classroomId } : {}),
      has_accepted_invite: false,
    },
    data: { has_accepted_invite: true },
    select: { id: true, classroom_id: true, user_id: true, role: true },
  });
  if (!row) return { accepted: false };
  const { actor } = audit;
  const self = Boolean(actor && actor.userId === row.user_id);
  const change = {
    classroomId: row.classroom_id,
    action: 'UPDATE' as const,
    resourceType: 'CLASSROOM_MEMBERSHIP' as const,
    resourceId: row.user_id,
    data: {
      event: 'invite_accepted',
      membership_id: row.id,
      role: row.role,
      ...audit.data,
    },
  };
  const accepted = { accepted: true };
  if (actor && self) {
    // The person accepting their own invite holds this membership's role here.
    await recordForActor({ ...actor, role: row.role }, change);
    return accepted;
  }
  if (actor && audit.actorClassroomId && audit.actorClassroomId === row.classroom_id) {
    await recordForActor(actor, change);
    return accepted;
  }
  const sender = auditSender(audit.sender);
  await recordSystem({
    ...change,
    source: audit.source,
    data: { ...change.data, ...(sender ? { sender } : {}) },
  });
  return accepted;
};

/** The tools of the rows an LMS launch writes when it enrols a student (./ltiLaunch.service.ts). */
const LAUNCH_ENROL_TOOLS = ['lti:launch', 'lti:link', 'lti:join'];
/** What the git step records when it did something (`joinGitOrganization`, the webapp). */
const GIT_STEP_OUTCOMES = ['joined', 'added_to_team', 'invited'];

/**
 * Whether an LMS launch alone made or accepted this person's STUDENT
 * membership: `has_accepted_invite` then says nothing about the class's git
 * organization, since Classmoji never invited them there or added them to it.
 * Read from the audit rows those two steps write, so it is false for any other
 * way of joining: the launch's row, no older than the membership, and no git
 * step of theirs in any class of that organization.
 */
export const enrolledByLaunchAlone = async (
  classroomId: string,
  userId: string
): Promise<boolean> => {
  const prisma = getPrisma();
  const membership = await prisma.classroomMembership.findUnique({
    where: {
      classroom_id_user_id_role: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
    },
    select: { created_at: true, classroom: { select: { git_org_id: true } } },
  });
  if (!membership) return false;
  const rows = { user_id: userId, resource_type: 'CLASSROOM_MEMBERSHIP', resource_id: userId };
  const launched = await prisma.auditLog.findFirst({
    where: {
      ...rows,
      classroom_id: classroomId,
      action: { in: ['CREATE', 'UPDATE'] },
      timestamp: { gte: membership.created_at },
      OR: LAUNCH_ENROL_TOOLS.map(tool => ({ data: { path: ['tool'], equals: tool } })),
    },
    select: { id: true },
  });
  if (!launched) return false;
  const gitStep = await prisma.auditLog.findFirst({
    where: {
      ...rows,
      classroom: { git_org_id: membership.classroom.git_org_id },
      OR: GIT_STEP_OUTCOMES.map(outcome => ({ data: { path: ['outcome'], equals: outcome } })),
    },
    select: { id: true },
  });
  return !gitStep;
};

/**
 * Update a membership by ID
 * @param {string} id - UUID of the membership
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>}
 */
export const updateById = async (
  id: string,
  updates: Prisma.ClassroomMembershipUpdateInput,
  actor: MembershipActor = {}
) => {
  const write = (db: Prisma.TransactionClient) =>
    db.classroomMembership.update({
      where: { id },
      data: updates,
      include: {
        user: { include: GIT_IDENTITY },
        classroom: true,
      },
    });

  const newRole = resolveRoleUpdate(updates.role);
  const membership =
    newRole && newRole !== 'OWNER'
      ? await getPrisma().classroomMembership.findUnique({ where: { id } })
      : null;

  const updated =
    membership?.role === 'OWNER'
      ? await leaveOwnership(membership.classroom_id, membership.user_id, write, actor)
      : await write(getPrisma());

  if (updated.role === 'OWNER' && acceptsInvite(updates)) {
    await planOwnerService.onOwnerAccepted(updated.user_id, acceptedBy(actor, updated.user_id));
    await grantOwnerCompanions(updated.classroom_id, updated.user_id);
  }
  return withLogins(updated);
};

/**
 * Update a membership by id, BOUND TO THE CLASSROOM IT MUST BELONG TO.
 *
 * `updateById` above resolves by primary key alone, which is right for callers
 * that already hold a membership they resolved themselves. It is the wrong
 * shape for a caller that authorized against a classroom in the URL and then
 * takes the membership id from a request body: there, the two have to be tied
 * together in the query itself, or the write is free to land outside the
 * classroom the caller was authorized for.
 *
 * Same shape as the page and quiz writes — bound to `{ id, classroom_id }`,
 * and it only counts when it matched exactly one row. Returns false otherwise,
 * so an unknown id and another classroom's membership are indistinguishable to
 * the caller.
 *
 * This is opt-in: `updateById` and all of its existing callers are unchanged.
 *
 * The payload is an ALLOWLIST, enforced at runtime rather than only in the
 * type. `Omit<...>` is erased at compile time and every caller's payload
 * originates in `request.json()`, whose type is `any` — so the type says
 * nothing about what actually arrives. What the allowlist keeps out:
 *
 * - `role`, because the last-owner guard lives in `updateById`/`update` and a
 *   second copy of it would be a second place to forget it.
 * - `id`, `classroom_id` and `user_id`, because they are what the binding is
 *   made of. This is an updateMany, so a `classroom_id` in `data` would match
 *   inside the authorized classroom and then re-parent the row out of it —
 *   precisely the move this function exists to prevent.
 *
 * An unexpected key THROWS rather than being dropped: silently ignoring one
 * would turn a future `is_grader` write into a no-op that still reported
 * success. To add a field here, add it to UPDATABLE_FIELDS deliberately.
 *
 * @param {string} id - UUID of the membership
 * @param {string} classroomId - UUID of the Classroom the membership must be in
 * @param {Object} updates - Fields to update, from UPDATABLE_FIELDS
 * @returns {Promise<boolean>} - true when exactly one row was updated
 */
const UPDATABLE_FIELDS = ['letter_grade', 'comment'] as const;

type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

export const updateInClassroom = async (
  id: string,
  classroomId: string,
  updates: Pick<Prisma.ClassroomMembershipUncheckedUpdateInput, UpdatableField>,
  /**
   * Bind the write to a membership of this role too. The gradebook sends a
   * membership id from the page and writes to STUDENT rows only, so another
   * role's row of the same classroom answers like a missing one.
   */
  options: { role?: Role } = {}
) => {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(updates)) {
    if (!(UPDATABLE_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`updateInClassroom cannot update "${key}"`);
    }
    data[key] = value;
  }

  const { count } = await getPrisma().classroomMembership.updateMany({
    where: { id, classroom_id: classroomId, ...(options.role ? { role: options.role } : {}) },
    data,
  });
  return count === 1;
};

/**
 * The user a membership of `classroomId` belongs to, or null when `id` is no
 * membership of that classroom: bound to both, like `updateInClassroom`.
 */
export const findUserIdInClassroom = async (
  id: string,
  classroomId: string
): Promise<string | null> => {
  const row = await getPrisma().classroomMembership.findFirst({
    where: { id, classroom_id: classroomId },
    select: { user_id: true },
  });
  return row?.user_id ?? null;
};

/** `remove`'s actor: the plan-owner hand-off's, and the removal's own row. */
export interface MembershipRemovalActor extends MembershipActor {
  /**
   * Who the removal of a named role is recorded for, once its row is deleted
   * (STUDENT_ROSTER for a student, STAFF for a staff role; DELETE, on the
   * person): the person who asked for it. None records nothing, and neither
   * does a call that deleted nothing.
   */
  audit?: AuditActor | null;
  /** Whether the membership removed had been accepted, for that row. */
  hadAcceptedInvite?: boolean;
  /** Why Github's part of the removal was not (all) done, a code, for that row. */
  providerSkipped?: string;
}

/**
 * Delete a membership
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @param {Role} [role] - Optional role to remove; omit to remove every role
 * @returns {Promise<Object>}
 */
/**
 * Whether `userId` holds the class creator's test student ("Student view") in
 * this classroom. Their own test work is not "their own work" for the
 * self-grading refusals: grading it is how a creator tries grading out.
 */
export const isTestStudent = async (
  classroomId: string,
  userId: string,
  db: Pick<Prisma.TransactionClient, 'classroomMembership'> = getPrisma()
): Promise<boolean> =>
  (await db.classroomMembership.count({
    where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT', is_test_student: true },
  })) > 0;

/**
 * Every accepted owner holds an ASSISTANT row and a test student ("Student
 * view"), as a class creator does, so any owner can use View as. Rows they
 * already hold are kept (a real STUDENT row stays real).
 */
export const grantOwnerCompanions = (classroomId: string, userId: string) =>
  getPrisma().classroomMembership.createMany({
    data: (['ASSISTANT', 'STUDENT'] as const).map(role => ({
      classroom_id: classroomId,
      user_id: userId,
      role,
      has_accepted_invite: true,
      is_test_student: role === 'STUDENT',
    })),
    skipDuplicates: true,
  });

/** The rows that leave with a person's OWNER row: their ASSISTANT row and test student (a creator's). */
export const OWNER_COMPANION_ROWS: Prisma.ClassroomMembershipWhereInput = {
  OR: [{ role: 'ASSISTANT' }, { role: 'STUDENT', is_test_student: true }],
};

/** Removing `role`, these roles of the same person leave with it (OWNER takes ASSISTANT). */
export const rolesLeavingWith = (role: Role): Role[] =>
  role === 'OWNER' ? ['OWNER', 'ASSISTANT'] : [role];

export const remove = async (
  classroomId: string,
  userId: string,
  role?: Role,
  actor: MembershipRemovalActor = {}
) => {
  // Ownership takes the person's ASSISTANT row and test student with it,
  // so removing an owner ends their access as it did before creators held
  // every role. A real STUDENT row stays.
  let otherRowsRemoved = 0;
  // The teams they leave: their teammates' scores can move with them (a team
  // hand-in counts the most hours any member bought).
  let leftTeamIds: string[] = [];
  const deleteRows = async (db: Prisma.TransactionClient) => {
    const deleted = await db.classroomMembership.deleteMany({
      where: { classroom_id: classroomId, user_id: userId, ...(role ? { role } : {}) },
    });
    if (role === 'OWNER' && deleted.count > 0) {
      otherRowsRemoved = (
        await db.classroomMembership.deleteMany({
          where: { classroom_id: classroomId, user_id: userId, ...OWNER_COMPANION_ROWS },
        })
      ).count;
    }
    // A student who leaves the class leaves its teams in Classmoji too, so a
    // team's members, hours and notices are its current students'. (The
    // provider's team is the removal task's.) Someone who still holds a
    // STUDENT row, or was never a student, keeps their teams.
    if (deleted.count > 0 && (!role || role === 'STUDENT' || role === 'OWNER')) {
      const leaving = {
        user_id: userId,
        team: { classroom_id: classroomId },
        user: {
          classroom_memberships: { none: { classroom_id: classroomId, role: 'STUDENT' as const } },
        },
      };
      leftTeamIds = (
        await db.teamMembership.findMany({ where: leaving, select: { team_id: true } })
      ).map(m => m.team_id);
      if (leftTeamIds.length > 0) await db.teamMembership.deleteMany({ where: leaving });
    }
    return deleted;
  };

  const deleted = await (async () => {
    // Removing a named non-owner role cannot change the owners, so it takes
    // the plain delete.
    if (role && role !== 'OWNER') return deleteRows(getPrisma());

    const ownerMembership = await getPrisma().classroomMembership.findFirst({
      where: { classroom_id: classroomId, user_id: userId, role: 'OWNER' },
      select: { id: true },
    });
    if (!ownerMembership) return deleteRows(getPrisma());

    // The hand-off's row names the removal's surface when its actor has one.
    return leaveOwnership(classroomId, userId, deleteRows, {
      ...actor,
      tool: actor.tool ?? actor.audit?.tool,
    });
  })();

  for (const teamId of leftTeamIds) await queueTeamSync(teamId);

  // Recorded after the delete has committed, and only when it deleted a row.
  const audit =
    role && deleted.count > 0
      ? await recordForActor(actor.audit ?? null, {
          classroomId,
          resourceType: role === 'STUDENT' ? 'STUDENT_ROSTER' : 'STAFF',
          resourceId: userId,
          action: 'DELETE',
          data: {
            user_id: userId,
            role,
            ...(actor.hadAcceptedInvite !== undefined
              ? { had_accepted_invite: actor.hadAcceptedInvite }
              : {}),
            ...(actor.providerSkipped ? { provider_skipped: actor.providerSkipped } : {}),
            removal: 'completed',
            ...(otherRowsRemoved > 0 ? { companion_rows_removed: otherRowsRemoved } : {}),
          },
        })
      : NO_SERVICE_AUDIT;
  return { count: deleted.count, audit };
};

/**
 * Delete a membership by ID
 * @param {string} id - UUID of the membership
 * @returns {Promise<Object>}
 */
export const removeById = async (id: string, actor: MembershipActor = {}) => {
  const deleteRow = (db: Prisma.TransactionClient) =>
    db.classroomMembership.delete({
      where: { id },
    });

  const membership = await getPrisma().classroomMembership.findUnique({ where: { id } });
  if (membership?.role === 'OWNER') {
    return leaveOwnership(membership.classroom_id, membership.user_id, deleteRow, actor);
  }
  return deleteRow(getPrisma());
};

/**
 * Count user's memberships in a GitOrganization
 * Used to determine if user should be removed from GitHub org
 * @param {string} gitOrgId - UUID of the GitOrganization
 * @param {string} userId - UUID of the User
 * @param {string} [excludeClassroomId] - Optional classroom to exclude from count
 * @param {Role} [excludeRole] - Optional role to exclude within the classroom
 * @returns {Promise<number>}
 */
export const countUserMembershipsInGitOrg = async (
  gitOrgId: string,
  userId: string,
  excludeClassroomId: string | null = null,
  excludeRole?: Role
) => {
  const where: Prisma.ClassroomMembershipWhereInput = {
    user_id: userId,
    classroom: {
      git_org_id: gitOrgId,
    },
  };

  if (excludeClassroomId && excludeRole) {
    where.NOT =
      excludeRole === 'OWNER'
        ? {
            classroom_id: excludeClassroomId,
            OR: [
              { role: { in: rolesLeavingWith('OWNER') } },
              { role: 'STUDENT', is_test_student: true },
            ],
          }
        : { classroom_id: excludeClassroomId, role: excludeRole };
  } else if (excludeClassroomId) {
    where.classroom_id = { not: excludeClassroomId };
  }

  return getPrisma().classroomMembership.count({ where });
};

/**
 * Check if user should be removed from GitHub org
 * Returns true if user has no other classroom memberships in the GitOrg
 * @param {string} gitOrgId - UUID of the GitOrganization
 * @param {string} userId - UUID of the User
 * @param {string} classroomId - UUID of the classroom being removed from
 * @param {Role} [role] - Optional role being removed within the classroom
 * @returns {Promise<boolean>}
 */
export const shouldRemoveFromGitOrg = async (
  gitOrgId: string,
  userId: string,
  classroomId: string,
  role?: Role
) => {
  const otherMemberships = await countUserMembershipsInGitOrg(gitOrgId, userId, classroomId, role);
  return otherMemberships === 0;
};

/**
 * Get users by role in a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} role - Role to filter by
 * @param {Object} [filters] - Additional filters
 * @returns {Promise<Object[]>}
 */
export const findUsersByRole = async (
  classroomId: string,
  role: Role,
  filters: Prisma.ClassroomMembershipWhereInput = {},
  /**
   * One page instead of everyone: at most `take` rows in user id order,
   * after the user id `after` when given (keyset paging, so a page costs the
   * same however deep it is). Without it, every row in name order.
   */
  page?: { take: number; after?: string | null }
) => {
  const provider = await findClassroomGitProvider(classroomId);
  const orderBy: Prisma.ClassroomMembershipOrderByWithRelationInput = page
    ? { user_id: 'asc' }
    : { user: { name: 'asc' } };
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      role,
      ...filters,
      ...(page?.after ? { user_id: { gt: page.after } } : {}),
    },
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
    orderBy,
    take: page?.take,
  });

  return memberships.map(
    ({ user, is_grader, has_accepted_invite, letter_grade, comment, is_test_student }) => ({
      ...withLogin(user, provider),
      is_grader,
      has_accepted_invite,
      letter_grade,
      comment,
      // The class creator's own "Student view" row: enrolled, but callers that
      // count or list real students drop it, and the UI tags it.
      is_test_student,
    })
  );
};

/** How many members of a classroom hold `role`: one count, whatever their number. */
export const countByRole = async (classroomId: string, role: Role): Promise<number> =>
  getPrisma().classroomMembership.count({ where: { classroom_id: classroomId, role } });

/**
 * Get users holding ANY of several roles in a classroom.
 *
 * Same shape as findUsersByRole (which stays single-role for its ~20 callers);
 * this variant exists for pools that span roles — notably the grader pool,
 * which draws from ASSISTANT and TEACHER memberships alike. A user holding two
 * of the listed roles has two membership rows, so they are de-duplicated by
 * user id. is_grader is sorted first, so the surviving row is the one that sets
 * it — otherwise the tiebreak would be name order, which says nothing about
 * which membership the caller means.
 *
 * @param {string} classroomId - UUID of the Classroom
 * @param {Role[]} roles - Roles to include
 * @param {Object} [filters] - Additional filters
 * @returns {Promise<Object[]>}
 */
export const findUsersByRoles = async (
  classroomId: string,
  roles: Role[],
  filters: Prisma.ClassroomMembershipWhereInput = {}
) => {
  const provider = await findClassroomGitProvider(classroomId);
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      role: { in: roles },
      ...filters,
    },
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
    orderBy: [{ is_grader: 'desc' }, { user: { name: 'asc' } }],
  });

  const seen = new Set<string>();
  return memberships
    .filter(({ user_id }) => {
      if (seen.has(user_id)) return false;
      seen.add(user_id);
      return true;
    })
    .map(({ user, is_grader, has_accepted_invite, letter_grade, comment, is_test_student }) => ({
      ...withLogin(user, provider),
      is_grader,
      has_accepted_invite,
      letter_grade,
      comment,
      is_test_student,
    }));
};

/**
 * Bulk create memberships
 * @param {Object[]} memberships - Array of membership data
 * @returns {Promise<{count: number}>}
 */
export const createMany = async (memberships: Prisma.ClassroomMembershipCreateManyInput[]) => {
  return getPrisma().classroomMembership.createMany({
    data: memberships,
    skipDuplicates: true,
  });
};

/**
 * Check if user is a member of a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @returns {Promise<boolean>}
 */
export const isMember = async (classroomId: string, userId: string) => {
  const membership = await getPrisma().classroomMembership.findFirst({
    where: { classroom_id: classroomId, user_id: userId },
    select: { id: true },
  });
  return Boolean(membership);
};

/**
 * Every role `userId` holds in `classroomId`, pending invitations included (a
 * pending role is held, as the gates read it), or null when there is no such
 * classroom. One read.
 */
export const rolesInClassroom = async (
  classroomId: string,
  userId: string
): Promise<Role[] | null> => {
  if (!classroomId || !userId) return null;
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: { memberships: { where: { user_id: userId }, select: { role: true } } },
  });
  return classroom ? classroom.memberships.map(m => m.role) : null;
};

/**
 * Of `userIds`, the users holding a STUDENT membership in `classroomId`, as
 * `{ id, name, login }` (login on the classroom's git provider), in the order
 * given and each once. Anything that is not a non-empty string is dropped.
 */
export const studentsInClassroomByIds = async (
  classroomId: string,
  userIds: readonly unknown[]
): Promise<{ id: string; name: string | null; login: string | null }[]> => {
  const wanted = [
    ...new Set(userIds.filter((id): id is string => typeof id === 'string' && id !== '')),
  ];
  if (!classroomId || wanted.length === 0) return [];
  const rows = await getPrisma().classroomMembership.findMany({
    where: { classroom_id: classroomId, role: 'STUDENT', user_id: { in: wanted } },
    select: { user: { select: { id: true, name: true, ...GIT_IDENTITY } } },
  });
  const provider = await findClassroomGitProvider(classroomId);
  const byId = new Map(
    rows.map(({ user }) => {
      const { id, name, login } = withLogin(user, provider);
      return [id, { id, name, login }] as const;
    })
  );
  return wanted.flatMap(id => byId.get(id) ?? []);
};

/**
 * Check if user has a specific role in a classroom
 * @param {string} classroomId - UUID of the Classroom
 * @param {string} userId - UUID of the User
 * @param {string|string[]} roles - Role or array of roles to check
 * @returns {Promise<boolean>}
 */
export const hasRole = async (classroomId: string, userId: string, roles: Role | Role[]) => {
  const roleArray = Array.isArray(roles) ? roles : [roles];
  const membership = await getPrisma().classroomMembership.findFirst({
    where: { classroom_id: classroomId, user_id: userId, role: { in: roleArray } },
    select: { id: true },
  });
  return Boolean(membership);
};
