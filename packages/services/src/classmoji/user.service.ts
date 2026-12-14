import _ from 'lodash';
import { reportError } from '@classmoji/utils/error-report';
import getPrisma, {
  GIT_IDENTITY,
  USER_STAFF_VIEW_SELECT,
  gitScopeProvider,
  whereGitUsername,
  type GitUsernameScope,
} from '@classmoji/database';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { claimPendingInvites, type InviteClaimAudit } from './classroomInvite.service.ts';
import { refuseLaunchOnly } from './launchOnly.ts';
import { findClassroomGitProvider } from './classroomGitProvider.ts';
import type { GitProvider, Prisma, GitRepo } from '@classmoji/database/client';
import {
  accountProviderId,
  withLogin,
  type GitIdentityAccount,
  type Repository as GradeModule,
  type GitRepo as GradeRepository,
  type GitRepoAssignment as GradeRepositoryAssignment,
} from '@classmoji/utils';

interface StudentRepositoryClassroomContext {
  id: string;
  slug: string;
}

interface RepositoryModuleSummary extends GradeModule {
  id: string;
  title: string;
  type: string;
}

interface GitRepoAssignmentRelation extends GradeRepositoryAssignment {
  assignment: {
    id: string;
    weight: number;
    is_extra_credit?: boolean;
    type?: string;
  };
  [key: string]: unknown;
}

type RepositoryWithRelations = GitRepo &
  GradeRepository & {
    repository: RepositoryModuleSummary;
    assignments: GitRepoAssignmentRelation[];
  };

interface TeamMembershipWithRepositories {
  team: {
    git_repos: RepositoryWithRelations[];
  };
}

/**
 * A row of `findRepositoriesPerStudent`, which selects the staff view of each
 * user (`USER_STAFF_VIEW_SELECT`).
 *
 * The identity and contact columns are named here rather than left to the index
 * signature so a caller projecting this down to a payload can be type-checked
 * while doing it. `image` is the User column the avatar lives in — this
 * previously declared a non-existent `avatar_url`, which is a name only the
 * view layer uses.
 */
interface StudentRepositoriesRecord {
  id: string;
  name?: string | null;
  image?: string | null;
  accounts?: GitIdentityAccount[];
  email?: string | null;
  school_id?: string | null;
  git_repos?: RepositoryWithRelations[];
  team_memberships?: TeamMembershipWithRepositories[];
  [key: string]: unknown;
}

interface UserWithMemberships {
  classroom_memberships: Array<{
    classroom: {
      slug: string;
      status: 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
      is_archived: boolean;
      _count?: {
        repositories?: number;
      };
      memberships: unknown[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

/**
 * Which of these addresses belong to an existing account, under EITHER address
 * we hold (the user's `email` or the email their Github account gave us),
 * compared case-insensitively.
 *
 * Answers one question for the roster: is a pending invite waiting on someone
 * who has simply not signed up yet, or on an address nobody on Classmoji uses?
 * The second is the shape of a typo, and it is invisible today — a mistyped
 * invite looks exactly like a patient one.
 *
 * Returned lowercased, because that is the only form the caller can compare
 * against an invite's `school_email`, which is stored as the instructor typed it.
 */
export const findRegisteredEmails = async (emails: string[]): Promise<Set<string>> => {
  const candidates = Array.from(
    new Set(emails.filter(e => !!e && e.trim().length > 0).map(e => e.trim().toLowerCase()))
  );
  if (candidates.length === 0) return new Set();

  const users = await getPrisma().user.findMany({
    where: {
      OR: candidates.flatMap(email => [
        { email: equalsIgnoringCase(email) },
        {
          accounts: {
            some: {
              provider_id: 'github',
              email: equalsIgnoringCase(email),
            },
          },
        },
      ]),
    },
    select: {
      email: true,
      accounts: { where: { provider_id: 'github' }, select: { email: true } },
    },
  });

  const registered = new Set<string>();
  for (const user of users) {
    for (const address of [user.email, ...user.accounts.map(account => account.email)]) {
      const normalized = address?.trim().toLowerCase();
      if (normalized && candidates.includes(normalized)) registered.add(normalized);
    }
  }
  return registered;
};

export const findBy = ({ where }: { where: Prisma.UserWhereUniqueInput }) => {
  return getPrisma().user.findUnique({
    where,
  });
};

export const update = async (
  userId: string,
  updates: Prisma.UserUpdateInput,
  /**
   * Who an invite claimed after an email change is recorded for (see
   * `claimPendingInvites`): the surface the person changed it on.
   */
  { inviteClaim = null }: { inviteClaim?: InviteClaimAudit | null } = {}
) => {
  // An account an LMS launch made is never given an address
  // (`LaunchOnlyRefusal`), so it never claims an invite either; nor a school
  // id, which is the account's and every course that launches it shares.
  // Refused before anything is written.
  const setsEmail = updates.email !== undefined && updates.email !== null;
  const setsSchoolId = updates.school_id !== undefined && updates.school_id !== null;
  if (setsEmail || setsSchoolId) {
    await refuseLaunchOnly(userId);
  }
  const user = await getPrisma().user.update({
    where: { id: userId },
    data: updates,
  });

  // Correcting a mistyped address is exactly what someone does after noticing
  // they were invited to a classroom they never joined, so a pending invite for
  // the NEW address is claimed here rather than waiting for the next login
  // (#307). Never let it fail the update it is following.
  if (updates.email !== undefined) {
    try {
      await claimPendingInvites(userId, inviteClaim);
    } catch (error) {
      console.error('Failed to claim pending invites after email change:', error);
      reportError(error, { surface: 'user.claim_invites' });
    }
  }

  return user;
};

export const findRepositoriesPerStudent = async (
  classroom: StudentRepositoryClassroomContext,
  /** Leave out the test student ("Student view"): stats, leaderboard, export. */
  { realOnly = false }: { realOnly?: boolean } = {}
) => {
  const includeRepos = {
    git_repos: {
      // Scope to THIS classroom. A user's `git_repos` relation spans every
      // classroom they belong to (each student also has an auto-provisioned
      // `example-<login>` course), so without this filter a student's repos
      // from another classroom bleed into this classroom's grade computation —
      // and that other classroom's grade emojis (e.g. the example course's ⭐)
      // aren't in THIS classroom's EmojiMapping, so convertEmojiToNumber
      // returns undefined and NaN-poisons the student's entire final grade
      // (surfaces as a false `F` on the grades table / `null` on leaderboards).
      // Applies to both the student-owned query and the team query below.
      where: { classroom_id: classroom.id },
      include: {
        repository: true,
        assignments: {
          include: {
            token_transactions: true,
            assignment: true,
            grades: true,
          },
        },
      },
    },
  };

  // 1. find student repos
  // Scope by classroom_id, NOT slug. Classroom.slug is GLOBALLY unique today
  // (schema.prisma: `slug String @unique`), so a slug filter would no longer
  // match twin classrooms in different orgs — but the id is the classroom's
  // actual identity, and scoping by it keeps this query isolated by
  // construction rather than by a property of another column. The team query
  // below already scopes by classroom_id — keep both consistent.
  const studentWithRepos = await getPrisma().user.findMany({
    where: {
      classroom_memberships: {
        some: {
          classroom_id: classroom.id,
          role: 'STUDENT',
          ...(realOnly ? { is_test_student: false } : {}),
        },
      },
    },
    // The staff view of each student (identity and contact columns), never the
    // whole User row: a MOOC classroom holds thousands of them.
    select: { ...USER_STAFF_VIEW_SELECT, ...includeRepos },
  });

  // 2. find team repos that students belong to
  const studentsWithTeamRepos = await getPrisma().user.findMany({
    where: {
      team_memberships: {
        some: {
          team: {
            classroom_id: classroom.id,
          },
        },
      },
    },
    select: {
      ...USER_STAFF_VIEW_SELECT,
      // This classroom's teams only: another classroom's team brings no repo here.
      team_memberships: {
        where: { team: { classroom_id: classroom.id } },
        select: {
          team: {
            select: includeRepos,
          },
        },
      },
    },
  });

  // 3. combine results
  const combined = _(studentWithRepos as StudentRepositoriesRecord[])
    .concat(studentsWithTeamRepos as StudentRepositoriesRecord[]) // Combine arrays
    .groupBy('id') // Group by id
    .map(items => {
      const [studentData, teamData] = items as StudentRepositoriesRecord[];
      const teamRepos = (teamData?.team_memberships || []).map(
        ({ team }: TeamMembershipWithRepositories) => team.git_repos
      );

      return {
        ...studentData,
        git_repos: [...(studentData?.git_repos || []), ...teamRepos.flat()],
      };
    })
    .value();

  combined.sort((a, b) => {
    const lastNameA = a.name?.split(' ').pop() || '';
    const lastNameB = b.name?.split(' ').pop() || '';
    return lastNameA.localeCompare(lastNameB);
  });

  // A student's `login` here is their username on the classroom's provider:
  // the gradebook links to the student report by it, and the report looks the
  // student up on that provider.
  const provider = await findClassroomGitProvider(classroom.id);

  // Transform data to match expected shape for grades page
  // New schema: GitRepo.repository, GitRepo.assignments (GitRepoAssignment[])
  // Expected: gitRepo.assignment_id, gitRepo.assignment, gitRepo.issues
  return combined.map(student => ({
    ...withLogin(student, provider),
    git_repos: (student.git_repos || []).map((repo: RepositoryWithRelations) => ({
      ...repo,
      // Map repository to assignment for backward compatibility with grades UI
      assignment_id: repo.repository?.id,
      assignment: repo.repository
        ? {
            id: repo.repository.id,
            title: repo.repository.title,
            type: repo.repository.type,
          }
        : null,
      // GitRepoAssignments with their Assignment data
      repositoryAssignments: (repo.assignments || []).map(
        (repoAssignment: GitRepoAssignmentRelation) => ({
          ...repoAssignment,
          assignment_id: repoAssignment.assignment?.id,
          // Note: 'assignment' is already included via spread from Prisma include
        })
      ),
    })),
  }));
};

export const findById = async (id: string, options: { includeMemberships?: boolean } = {}) => {
  const { includeMemberships = false } = options;

  const found = await getPrisma().user.findUnique({
    where: { id },
    include: includeMemberships
      ? {
          ...GIT_IDENTITY,
          classroom_memberships: {
            include: {
              classroom: {
                include: {
                  git_organization: true,
                  memberships: {
                    where: { role: 'OWNER' },
                  },
                  _count: {
                    select: { repositories: true },
                  },
                },
              },
            },
          },
        }
      : GIT_IDENTITY,
  });

  if (!found) return null;
  const user = withLogin(found);

  // Transform to backward compatible format for UI if memberships included
  if (includeMemberships && 'classroom_memberships' in user) {
    const membershipUser = user as UserWithMemberships;
    return {
      ...user,
      memberships: membershipUser.classroom_memberships.map(m => ({
        ...m,
        organization: {
          ...m.classroom,
          login: m.classroom.slug, // Use slug as "login" for URL compatibility
          status: m.classroom.status,
          is_archived: m.classroom.is_archived,
          assignments: { _count: m.classroom._count?.repositories || 0 },
          memberships: m.classroom.memberships,
        },
      })),
    };
  }

  return user;
};

/**
 * Each user's username on a git provider, read from their connected account
 * (`Account.username`), keyed by user id. For batch work on a classroom's
 * provider (project names, project membership). Users without that provider
 * connected are absent.
 */
export const findProviderUsernames = async (
  userIds: string[],
  provider: GitProvider
): Promise<Map<string, string>> => {
  if (userIds.length === 0) return new Map();
  const accounts = await getPrisma().account.findMany({
    where: {
      user_id: { in: userIds },
      provider_id: accountProviderId(provider),
      username: { not: null },
    },
    select: { user_id: true, username: true },
  });
  return new Map(accounts.map(a => [a.user_id, a.username as string]));
};

/** The user's numeric Github id (`Account.account_id`), or null without a Github account. */
export const githubAccountId = async (userId: string): Promise<string | null> => {
  const account = await getPrisma().account.findFirst({
    where: { user_id: userId, provider_id: 'github' },
    select: { account_id: true },
  });
  return account?.account_id ?? null;
};

/**
 * A user's Github login as Github knows it now, read by their account id rather
 * than trusted from `Account.username`: a stored login goes stale when the user
 * renames, and once released it may belong to someone else.
 *
 * Returns `null` when Github no longer has the account (deleted or suspended).
 * Without a stored Github account, returns `fallback` unchanged. A renamed login
 * is written back to the account so later repo names and lookups use it.
 */
export const currentGithubLogin = async (
  provider: { getLoginById(id: string): Promise<string | null> },
  userId: string,
  fallback: string | null | undefined
): Promise<string | null> => {
  const account = await getPrisma().account.findFirst({
    where: { user_id: userId, provider_id: 'github' },
    select: { id: true, account_id: true, username: true },
  });
  if (!account?.account_id) return fallback ?? null;

  const login = await provider.getLoginById(account.account_id);
  if (login === null) {
    console.warn(
      `[user] Github account ${account.account_id} (stored as ${account.username}) no longer exists`
    );
    return null;
  }

  if (login !== account.username) {
    try {
      await getPrisma().account.update({ where: { id: account.id }, data: { username: login } });
    } catch (error: unknown) {
      // Another account still holds the new login (its own stale row): keep
      // going with the right login; that row is released when its owner signs in.
      console.warn(
        `[user] Could not store renamed Github login ${login}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return login;
};

const findByGitIdentity = async (where: Prisma.UserWhereInput, provider: GitProvider) => {
  const found = await getPrisma().user.findFirst({
    where,
    include: {
      ...GIT_IDENTITY,
      classroom_memberships: {
        include: {
          classroom: {
            include: {
              git_organization: true,
              memberships: {
                where: { role: 'OWNER' },
              },
              _count: {
                select: { repositories: true },
              },
            },
          },
        },
      },
    },
  });

  if (!found) return null;
  const user = withLogin(found, provider);

  // Transform to backward compatible format for UI
  // TODO: Update all consumers to use classroom_memberships directly
  return {
    ...user,
    memberships: user.classroom_memberships.map(m => ({
      ...m,
      organization: {
        ...m.classroom,
        login: m.classroom.slug, // Use slug as "login" for URL compatibility
        status: m.classroom.status,
        is_archived: m.classroom.is_archived,
        assignments: { _count: m.classroom._count?.repositories || 0 },
        memberships: m.classroom.memberships,
      },
    })),
  };
};

/**
 * By git username. Pass the classroom's git organization as `scope` when there
 * is one: a GitLab username is only unique on its own server.
 */
export const findByGitUsername = async (username: string, scope: GitUsernameScope = 'GITHUB') =>
  findByGitIdentity(whereGitUsername(username, scope), gitScopeProvider(scope) as GitProvider);

/** Same shape as `findByGitUsername`, keyed on the provider's user id (`Account.account_id`). */
export const findByGitAccountId = async (accountId: string, provider: GitProvider = 'GITHUB') =>
  findByGitIdentity(
    { accounts: { some: { provider_id: accountProviderId(provider), account_id: accountId } } },
    provider
  );
