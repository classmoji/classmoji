import { logger, metadata, task } from '@trigger.dev/sdk';
import { githubRateLimit, retryOnGitBlip } from '../helpers/gitRetry.ts';
import getPrisma from '@classmoji/database';
import { GITLAB_PROJECTS_SUBGROUP, gitUsername, studentsWithoutGit } from '@classmoji/utils';
import {
  ClassmojiService,
  getGitProvider,
  getTeamNameForClassroom,
  type GitHubProvider,
  type GitLabProvider,
} from '@classmoji/services';
import { parseAuditActor, type AuditActor } from '@classmoji/services/audit';
import { nanoid } from 'nanoid';
import { addCollaboratorsToRepoTask, createRepositoriesTask } from './gitRepo.ts';
import invariant from 'tiny-invariant';

interface MemberAddedPayload {
  membership: { user: { id?: number; login: string }; [key: string]: unknown };
  organization: { id: number; login: string; [key: string]: unknown };
  /** Who acted on Github (only the login is read, for the system rows). */
  sender?: { login?: unknown } | null;
  [key: string]: unknown;
}

/** The member-added webhook's task id, and the source of its system rows. */
const MEMBER_ADDED_SOURCE = 'webhook-member_added_handler';

interface ActivateMembershipPayload {
  /** The user's username on the organization's provider (older payloads carry only this). */
  login?: string;
  /** The Github user id (`Account.account_id`), preferred when present. */
  githubUserId?: string;
  gitOrganizationId: string;
  /** The person the run acts for (`auditActor(…)`), when its starter names one. */
  auditActor?: unknown;
  /**
   * The classroom whose gate resolved `auditActor`'s role. A membership the run
   * flips in another classroom (or in any, without this) is recorded as a
   * system row, unless the actor is the member.
   */
  classroomId?: string;
}

/** The activation task's id, and the source of its system rows. */
const ACTIVATE_MEMBERSHIP_SOURCE = 'activate_membership';

interface GitOrgData {
  id: string;
  login: string;
  provider: string;
  github_installation_id?: string | null;
  access_token?: string | null;
  base_url?: string | null;
  gitlab_group_id?: string | null;
}

interface RemoveUserPayload {
  user: { id: string; login: string | null; has_accepted_invite: boolean };
  gitOrganization?: GitOrgData;
  classroom?: { id: string; slug: string };
  organization?: { id: string; slug: string; git_organization?: GitOrgData };
  role?: 'OWNER' | 'TEACHER' | 'STUDENT' | 'ASSISTANT';
  /** Who asked for the removal; audits a plan-owner hand-off it causes. */
  actorUserId?: string | null;
  /** The platform admin viewing as that person ("View as"), for the same row. */
  impersonatedBy?: string | null;
  /**
   * Who the removal is recorded for once the membership row is deleted (a
   * student removal names one). A run queued without it records nothing.
   */
  auditActor?: unknown;
  payload?: RemoveUserPayload;
}

/**
 * Flip `has_accepted_invite` to true, provision any missing student repos and
 * restore the student's access to the ones they already have, for every
 * membership this user holds in the given git organization.
 *
 * This is the single source of truth for "the user is confirmed in the org, so
 * activate them." It is idempotent: repos that already exist are not re-created
 * and re-adding a collaborator changes nothing, so it is safe to call more than
 * once (webhook redelivery, retries, re-joins).
 *
 * Called from:
 *  - memberAddedHandlerTask — GitHub `member_added` webhook (brand-new org members)
 *  - the self-join / add-assistant flows when the user is ALREADY in the org, where
 *    no `member_added` webhook ever fires and they'd otherwise be stuck pending.
 */
async function activateMembership(
  { login, githubUserId, gitOrganizationId }: ActivateMembershipPayload,
  /**
   * Who each invite this run accepts is recorded for (one row per membership
   * it flips, in that membership's classroom): `actor` when the run acts for
   * a person (in `actorClassroomId`, the classroom of their gate, or wherever
   * they are the member), else a system row under `source` (the member-added
   * webhook, or an activation run whose starter named no person).
   */
  audit: {
    source: string;
    sender?: unknown;
    actor?: AuditActor | null;
    actorClassroomId?: string | null;
  }
) {
  const gitOrganization = await ClassmojiService.gitOrganization.findById(gitOrganizationId);
  if (!gitOrganization) {
    console.log(`[activateMembership] GitOrganization not found: ${gitOrganizationId}`);
    return;
  }

  // The Github user id is the stable key; a login-only payload (runs queued
  // before ids were sent, or a non-Github org) falls back to the username.
  const user =
    (githubUserId
      ? await ClassmojiService.user.findByGitAccountId(githubUserId, 'GITHUB')
      : null) ??
    (login ? await ClassmojiService.user.findByGitUsername(login, gitOrganization) : null);
  if (!user) {
    console.log(
      `[activateMembership] User not found for ${githubUserId ? `Github id ${githubUserId}` : `login ${login}`}`
    );
    return;
  }
  const username = gitUsername(user, gitOrganization.provider);

  // Find all user's memberships in classrooms linked to this git organization
  const userMemberships = await ClassmojiService.classroomMembership.findByUserId(user.id);
  // Never a student of a class whose students need no git account: joining
  // the organization for another class or role is not accepting that one.
  const relevantMemberships = userMemberships.filter(
    m =>
      m.classroom.git_org_id === gitOrganizationId &&
      !(m.role === 'STUDENT' && studentsWithoutGit(m.classroom))
  );

  if (relevantMemberships.length === 0) {
    console.log(
      `[activateMembership] No memberships found for ${username ?? user.id} in git org ${gitOrganization.login}`
    );
    return;
  }

  // They are in the organization now, so a removal treats them as any other
  // student. A student a launch enrolled gets here with no git step: adding
  // them to a team invites them to the organization. Missing this only leaves
  // them in it after a removal, so it never costs anyone their classes or repos.
  try {
    await ClassmojiService.classroomMembership.clearLaunchEnrolment(gitOrganizationId, user.id);
  } catch (error: unknown) {
    logger.error('Could not record that a student joined the git organization', {
      userId: user.id,
      gitOrganizationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  for (const membership of relevantMemberships) {
    // The acceptance is written first only while the invite is still
    // pending, and recorded then (a redelivery, or an invite already
    // accepted, records nothing); the update below writes the same flag.
    await ClassmojiService.classroomMembership.acceptPendingInvite(membership.id, audit);
    // By id: the loop already holds each membership row, and a user may hold
    // several roles in one classroom — resolving by (classroom, user) again
    // would activate whichever row came back first, once per iteration.
    try {
      await ClassmojiService.classroomMembership.updateById(membership.id, {
        has_accepted_invite: true,
      });
    } catch (error: unknown) {
      // Removed since this run read it: nothing of it comes back, and their
      // other classes go on.
      if ((error as { code?: unknown })?.code !== 'P2025') throw error;
      continue;
    }

    // Only students get assignment repos. The class creator's test student
    // ("Student view") gets its repos from the normal create/release flow; joining
    // the git organization is not what admits it.
    if (membership.role !== 'STUDENT' || membership.is_test_student) {
      continue;
    }

    // The login a repo is made and shared under: the student's username on
    // the classroom's provider (on a self-managed Gitlab, on its server), read
    // for this one student, as repo creation reads it. With none there (a
    // Gitlab account on another server only), nothing is provisioned.
    const [student] = await ClassmojiService.classroomMembership.findStudentsWithGitLogin(
      membership.classroom_id,
      { userId: user.id }
    );
    const studentLogin = student?.login;
    if (!studentLogin) continue;

    // Published INDIVIDUAL repositories are what a joining student owes work on.
    // `type` is a field on Repository and never on Assignment, so the previous
    // per-assignment `'type' in assignment` test was always false at runtime and
    // this branch silently provisioned nothing. Selecting on the repository also
    // covers a repository published before any assignment exists (pre-term
    // staging): the student still needs the repo, and the assignment issues are
    // filed later when each assignment releases.
    const repositories = await ClassmojiService.repository.findByClassroomSlug(
      membership.classroom.slug
    );
    const publishedIndividualRepositories = repositories.filter(
      repository => repository.is_published === true && repository.type === 'INDIVIDUAL'
    );

    // A repository with no template cannot be copied for anyone; trying would
    // fail once for every student who joins. Leave it out and say so once.
    const unusable = publishedIndividualRepositories.filter(r => !r.template?.trim());
    if (unusable.length > 0) {
      logger.warn('Skipping published repositories with no template for a joining student', {
        classroomSlug: membership.classroom.slug,
        repositories: unusable.map(r => r.title),
      });
    }
    const provisionable = publishedIndividualRepositories.filter(r => r.template?.trim());

    // Skip repositories whose student repo already exists so re-runs (webhook
    // redelivery, retries, re-joins, users already in the org) don't re-create
    // repos they already have. A repo still being set up (`setUpOnly`: its
    // create stopped after claiming the name) is created again, which reuses
    // the row and finishes it.
    const missingRepositories = [];
    const ownedRepos = [];
    for (const repository of provisionable) {
      const existingRepos = await ClassmojiService.gitRepo.findByRepository(
        membership.classroom.slug,
        repository.id,
        { setUpOnly: true }
      );
      const own = existingRepos.find(repo => repo.student_id === user.id);
      if (own) {
        ownedRepos.push({ repository, repoName: own.name });
      } else {
        missingRepositories.push(repository);
      }
    }

    // A repo created before the student joined the org was shared through a
    // repository invitation, and Github expires those after 7 days. Joining the
    // org does not bring the invitation back, so a late joiner would have the
    // repo in Classmoji and a 404 on Github. Add them again: as an org member
    // the add takes effect at once, and re-adding a collaborator changes nothing.
    // Gitlab adds students to their project directly, with no invitation.
    if (gitOrganization.provider === 'GITHUB') {
      const classroom = {
        id: membership.classroom.id,
        slug: membership.classroom.slug,
        git_namespace: membership.classroom.git_namespace,
        git_organization: membership.classroom.git_organization,
      };
      await Promise.all(
        ownedRepos.map(({ repository, repoName }) =>
          addCollaboratorsToRepoTask.trigger({
            repoName,
            classroom,
            repository: {
              id: repository.id,
              title: repository.title,
              slug: repository.slug,
              type: repository.type,
              template: repository.template,
              project_template_id: repository.project_template_id,
              assignments: [],
            },
            student: { id: user.id, login: studentLogin },
          })
        )
      );
    }

    // Reuse the same provisioning pipeline that publish and Sync drive, scoped to
    // this one student, rather than re-implementing the fanout here. It resolves
    // the template, token and org plan itself and files issues for assignments
    // that have already released. `provisionOnly` keeps the run read-only with
    // respect to publish state: a student joining must never re-publish a repo
    // the instructor unpublished, nor release a draft assignment.
    await Promise.all(
      missingRepositories.map(repository =>
        createRepositoriesTask.trigger(
          {
            logins: [studentLogin],
            assignmentTitle: repository.title,
            org: membership.classroom.slug,
            sessionId: nanoid(),
            provisionOnly: true,
          },
          { concurrencyKey: membership.classroom.slug }
        )
      )
    );
  }
}

/**
 * Task wrapper so non-task callers (webapp routes) can activate a membership via
 * `tasks.trigger('activate_membership', { login, githubUserId?, gitOrganizationId })`. Used by the
 * self-join and add-assistant flows when the user is already in the org.
 */
/**
 * A student leaving a GitLab classroom: their own projects drop to Reporter
 * (read-only) and they leave every team of the class. Best effort per project
 * and team: one failure is logged and the rest still run.
 */
async function leaveGitLabClassAsStudent(
  classroomId: string,
  userId: string,
  gitOrganization: Parameters<typeof getGitProvider>[0]
): Promise<void> {
  const [classroomRow, usernames] = await Promise.all([
    ClassmojiService.classroom.findById(classroomId),
    ClassmojiService.user.findProviderUsernames([userId], 'GITLAB'),
  ]);
  const gitlabUsername = usernames.get(userId);
  const namespace = classroomRow?.git_namespace
    ? `${classroomRow.git_namespace}/${GITLAB_PROJECTS_SUBGROUP}`
    : null;
  if (!namespace || !gitlabUsername) return;
  const provider = getGitProvider(gitOrganization) as GitLabProvider;

  const repos = await getPrisma().gitRepo.findMany({
    where: { classroom_id: classroomId, student_id: userId, provider: 'GITLAB' },
    select: { name: true },
  });
  for (const repo of repos) {
    try {
      await provider.setProjectMemberAccess(namespace, repo.name, gitlabUsername, 'reporter');
    } catch (error: unknown) {
      console.error(`[remove_user] could not make ${namespace}/${repo.name} read-only`, error);
    }
  }

  const user = await ClassmojiService.user.findById(userId);
  const teams = await getPrisma().team.findMany({
    where: { classroom_id: classroomId, memberships: { some: { user_id: userId } } },
    select: { id: true },
  });
  for (const team of teams) {
    try {
      // Part of the student's removal, which its own completion row records.
      await ClassmojiService.teamAdmin.removeTeamMember({
        classroomId,
        slugOrId: team.id,
        login: user?.login ?? gitlabUsername,
        actor: null,
      });
    } catch (error: unknown) {
      console.error(`[remove_user] could not remove the student from team ${team.id}`, error);
    }
  }
}

export const activateMembershipTask = task({
  id: ACTIVATE_MEMBERSHIP_SOURCE,
  // On failure the student stayed pending with no repository. Safe to repeat:
  // activation is idempotent and its children resume.
  ...retryOnGitBlip,
  run: async (payload: ActivateMembershipPayload) => {
    await activateMembership(payload, {
      source: ACTIVATE_MEMBERSHIP_SOURCE,
      actor: parseAuditActor(payload.auditActor),
      actorClassroomId: typeof payload.classroomId === 'string' ? payload.classroomId : null,
    });
  },
});

export const memberAddedHandlerTask = task({
  id: MEMBER_ADDED_SOURCE,
  // Github does not redeliver a webhook whose task failed; same activation as above.
  ...retryOnGitBlip,
  run: async (payload: MemberAddedPayload) => {
    const {
      membership: { user: githubUser },
      organization: githubOrg,
    } = payload;

    // Look up GitOrganization by GitHub's provider_id
    const gitOrganization = await ClassmojiService.gitOrganization.findByProviderId(
      'GITHUB',
      String(githubOrg.id)
    );

    if (!gitOrganization) {
      console.log(`[member_added] GitOrganization not found for GitHub org: ${githubOrg.login}`);
      return;
    }

    await activateMembership(
      {
        login: githubUser.login,
        githubUserId: githubUser.id != null ? String(githubUser.id) : undefined,
        gitOrganizationId: gitOrganization.id,
      },
      { source: MEMBER_ADDED_SOURCE, sender: payload.sender?.login }
    );
  },
});

/**
 * A refusal by Github that trying again would not change: a 4xx that is no rate
 * limit. Anything else (an outage, the database, a bug of ours) is a failure.
 */
const githubRefused = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && !githubRateLimit(error);
};

/** Why Github's part of a removal was not (all) done: for its audit row and the run's output. */
type GithubSkip = 'github_refused' | 'github_team_refused' | 'github_not_installed';

/** On the run: an attempt found their invitation to the organization still open. */
const INVITATION_SEEN = 'organization_invitation_seen';

/** Github's answer when there is nothing (left) to remove. */
const alreadyGone = (error: unknown) => {
  if ((error as { status?: unknown })?.status !== 404) throw error;
};

/**
 * The Github side of a removal: the person leaves the class's team, then the
 * organization when no other class of theirs is in it. Where they stand there
 * is Github's to say, since our own `has_accepted_invite` may be behind:
 *  - an owner of the organization, or someone invited as one, stays: Classmoji
 *    never invites at that role;
 *  - an open invitation is withdrawn. Github does not say here who sent it, so
 *    one the owner sent by hand goes too;
 *  - an active member is removed when we count them as joined, or when this run
 *    found their invitation open and they accepted it since. Any other is left
 *    there: Classmoji may not be what brought them in.
 * Throws what Github refuses, except that there is nothing to remove. A refusal
 * about the team alone (one synced from elsewhere, say) is answered.
 */
async function leaveOnGithub({
  user,
  gitOrganization,
  classroom,
  role = 'STUDENT',
}: {
  user: RemoveUserPayload['user'];
  gitOrganization: GitOrgData;
  classroom: { id: string; slug: string };
  role?: RemoveUserPayload['role'];
}): Promise<GithubSkip | null> {
  const gitProvider = getGitProvider(gitOrganization) as GitHubProvider;
  const orgLogin = gitOrganization.login;
  // By the stored account id: the person may have renamed their account, and
  // somebody else may hold the old name. The payload's login covers a user
  // with no stored account.
  const username = await ClassmojiService.user.currentGithubLogin(gitProvider, user.id, user.login);
  if (!username) {
    console.log(`[remove_user] User ${user.id} has no Github account, skipping git removal`);
    return null;
  }

  // Step 1: Remove user from classroom-specific team, unless another role
  // they still hold in this classroom maps to the SAME team. Every
  // non-student role shares one staff team ({slug}-assistants — see
  // getTeamNameForClassroom), and that team is what grants the staff their
  // repository permission, so it must survive while any of those roles does.
  // The role being removed is excluded from the check by construction, so
  // the answer is the same whether it runs before or after the membership
  // row is deleted.
  const teamSlug = getTeamNameForClassroom(classroom, role);

  // Removing OWNER takes the ASSISTANT row with it.
  const leaving = ClassmojiService.classroomMembership.rolesLeavingWith(role);
  const rolesSharingTeam = (['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const).filter(
    other => !leaving.includes(other) && getTeamNameForClassroom(classroom, other) === teamSlug
  );
  const keepsTeam =
    rolesSharingTeam.length > 0 &&
    (await ClassmojiService.classroomMembership.hasRole(classroom.id, user.id, rolesSharingTeam));

  // Step 2: only out of the organization with no other classroom of theirs in
  // it. Read before anything is changed, so that a later attempt of this run
  // knows of an invitation accepted in between.
  const leavesOrg = await ClassmojiService.classroomMembership.shouldRemoveFromGitOrg(
    gitOrganization.id,
    user.id,
    classroom.id,
    role
  );
  const standing = leavesOrg ? await gitProvider.orgMembership(orgLogin, username) : null;
  if (standing?.state === 'pending') metadata.set(INVITATION_SEEN, true);
  if (!leavesOrg) {
    console.log(
      `[remove_user] User ${username} has other classroom memberships in ${orgLogin}, keeping in org`
    );
  }

  let skipped: GithubSkip | null = null;
  if (keepsTeam) {
    console.log(
      `[remove_user] User ${username} holds another role in ${classroom.slug} that shares team ${teamSlug}, keeping in team`
    );
  } else {
    try {
      await gitProvider.removeTeamMember(orgLogin, teamSlug, username);
    } catch (error: unknown) {
      if (!githubRefused(error)) throw error;
      // A 404: no such team, or they are not in it.
      if ((error as { status?: unknown }).status !== 404) skipped = 'github_team_refused';
      console.log(
        `[remove_user] Could not remove ${username} from team ${teamSlug}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  if (!standing || standing.role === 'admin') return skipped;
  if (standing.state === 'pending') {
    // Also right when they accept meanwhile: the call then removes the member.
    await gitProvider.withdrawOrganizationInvitation(orgLogin, username).catch(alreadyGone);
  } else if (user.has_accepted_invite || metadata.get(INVITATION_SEEN) === true) {
    await gitProvider.removeFromOrganization(orgLogin, username).catch(alreadyGone);
  }
  return skipped;
}

export const removeUserFromOrganizationTask = task({
  id: 'remove_user_from_organization',
  queue: {
    concurrencyLimit: 6,
  },
  // A Github 5xx used to leave the membership in place. Safe to repeat: a 404
  // counts as already removed, and the membership row is deleted last.
  ...retryOnGitBlip,
  run: async (arg: RemoveUserPayload) => {
    const payload = arg?.payload ? arg.payload : arg;

    const { user, gitOrganization, classroom, organization, role, actorUserId } = payload;
    const impersonatedBy =
      typeof payload.impersonatedBy === 'string' && payload.impersonatedBy
        ? payload.impersonatedBy
        : null;
    // The removal's own row: written by classroomMembership.remove after the
    // delete, for the actor the payload names (read field by field; an
    // invalid one records nothing rather than fail the run after its change).
    const actor = {
      ...(impersonatedBy ? { actorUserId, impersonatedBy } : { actorUserId }),
      audit: parseAuditActor(payload.auditActor),
      hadAcceptedInvite: payload.user?.has_accepted_invite === true,
    };

    // Support both new (classroom/gitOrganization) and legacy (organization) params
    const classroomData = classroom || organization;
    const gitOrgData = gitOrganization || organization?.git_organization;

    invariant(classroomData, '[remove_user] Missing classroom data in payload');
    invariant(gitOrgData, '[remove_user] Missing git organization data in payload');

    // A student of a classroom whose students have no git account was never
    // invited to the organization: only the membership goes, as at the end of
    // every other path. Staff there take the usual path.
    const withoutGit =
      (role || 'STUDENT') === 'STUDENT' &&
      studentsWithoutGit(
        await getPrisma().classroom.findUnique({
          where: { id: classroomData.id },
          select: { students_use_git: true },
        })
      );
    if (withoutGit) {
      return ClassmojiService.classroomMembership.remove(
        classroomData.id,
        user.id,
        role || 'STUDENT',
        actor
      );
    }

    // GitLab: staff access is membership of the class subgroup (no teams, no
    // org invite), set to the highest staff role the person still holds here.
    // A student who leaves keeps READ access to their own projects (their work
    // stays theirs to see, as on Github) but can no longer push, and leaves
    // the class's teams (which also removes them from team projects).
    if (gitOrgData.provider === 'GITLAB') {
      const userRole = role || 'STUDENT';
      if (userRole === 'STUDENT') {
        await leaveGitLabClassAsStudent(classroomData.id, user.id, gitOrgData);
      } else {
        const [classroomRow, usernames] = await Promise.all([
          ClassmojiService.classroom.findById(classroomData.id),
          ClassmojiService.user.findProviderUsernames([user.id], 'GITLAB'),
        ]);
        const gitlabUsername = usernames.get(user.id);
        const namespace = classroomRow?.git_namespace;
        if (namespace && gitlabUsername) {
          const provider = getGitProvider(gitOrgData) as GitLabProvider;
          // Removing OWNER takes the ASSISTANT row with it.
          const leaving = ClassmojiService.classroomMembership.rolesLeavingWith(userRole);
          const remaining = (['OWNER', 'TEACHER', 'ASSISTANT'] as const).filter(
            other => !leaving.includes(other)
          );
          const stillHeld: Array<(typeof remaining)[number]> = [];
          for (const other of remaining) {
            if (
              await ClassmojiService.classroomMembership.hasRole(classroomData.id, user.id, [other])
            ) {
              stillHeld.push(other);
            }
          }
          if (stillHeld.length === 0) {
            await provider.removeGroupMember(namespace, gitlabUsername);
          } else {
            const level = Math.max(
              ...stillHeld.map(r => ClassmojiService.staff.GITLAB_STAFF_ACCESS[r])
            );
            await provider.addGroupMember(namespace, gitlabUsername, level);
          }
        }
      }
      return ClassmojiService.classroomMembership.remove(
        classroomData.id,
        user.id,
        userRole,
        actor
      );
    }

    // Someone we count as joined stays until Github has let them go. One who is
    // not leaves the class all the same when Github refuses for good, and the
    // removal says so.
    let skipped: GithubSkip | null = null;
    // Someone with no Github account at all (a learner an LMS launch enrolled)
    // has nothing there: Github is not asked, and nothing was skipped.
    const onGithub =
      Boolean(user.login) || (await ClassmojiService.user.githubAccountId(user.id)) !== null;
    // An LMS launch marks its student as joined with nothing done on Github:
    // that alone does not count.
    const joinedThere =
      user.has_accepted_invite &&
      !(
        onGithub &&
        (role || 'STUDENT') === 'STUDENT' &&
        (await ClassmojiService.classroomMembership.enrolledByLaunchAlone(
          classroomData.id,
          user.id
        ))
      );
    if (!onGithub) {
      console.log(`[remove_user] User ${user.id} has no Github account, skipping git removal`);
    } else if (!joinedThere && !gitOrgData.github_installation_id) {
      skipped = 'github_not_installed';
    } else {
      try {
        skipped = await leaveOnGithub({
          user: { ...user, has_accepted_invite: joinedThere },
          gitOrganization: gitOrgData,
          classroom: classroomData,
          role,
        });
      } catch (error: unknown) {
        if (joinedThere || !githubRefused(error)) throw error;
        skipped = 'github_refused';
        logger.warn('Github refused its part of a pending member’s removal', {
          userId: user.id,
          organization: gitOrgData.login,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const removed = await ClassmojiService.classroomMembership.remove(
      classroomData.id,
      user.id,
      role || 'STUDENT',
      { ...actor, ...(skipped ? { providerSkipped: skipped } : {}) }
    );
    return { ...removed, ...(skipped ? { provider_skipped: skipped } : {}) };
  },
});
