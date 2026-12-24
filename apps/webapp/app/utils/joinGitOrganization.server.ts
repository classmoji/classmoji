import { tasks } from '@trigger.dev/sdk';
import type { Prisma, Role } from '@classmoji/database/client';
import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import {
  ClassmojiService,
  getGitProvider,
  ensureClassroomTeam,
  StaffServiceError,
} from '@classmoji/services';
import { gitAccountId, gitUsername, studentsWithoutGit } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import { describeInviteFailure } from '~/routes/_user.select-organization/inviteError.server';

/**
 * The git half of joining a classroom, once the membership exists (a
 * student's, or a staff member's, owners included): the Github org invite
 * (or a team add, for someone already in the org), or Gitlab activation.
 * Shared by the picker's "Accept", the picker's Github step on each page
 * load and the invite link (`/join/:code`), so all take one path and write the same
 * audit row.
 *
 * On Github the result carries `invitationUrl`, Github's own page for the open
 * invitation. Sending the student there right away is the point: Github emails
 * the invitation to the address on their Github account, often a personal one
 * the instructor never had, and students lost track of which inbox held which
 * invite.
 */

export type GitJoinResult =
  | {
      ok: true;
      /**
       * `already_invited`: Github still holds an open invitation, so nothing
       * was sent and no audit row written (the class picker asks on every
       * load). `already_joined`: a student membership that needs no git and
       * was already accepted; nothing changed and no row was written.
       */
      outcome: 'joined' | 'added_to_team' | 'invited' | 'already_invited' | 'already_joined';
      message: string;
      invitationUrl?: string;
    }
  | { ok: false; reason: 'needs_connect'; provider: 'GITHUB' | 'GITLAB'; message: string }
  | { ok: false; reason: 'failed'; message: string };

type GitOrganizationRow = Prisma.GitOrganizationGetPayload<Record<string, never>>;

/**
 * Github answers a join with these when the student, not Classmoji, has to
 * act: no such account (404), already a member or invited (422), rate limited
 * (429, or a 403 that says so). The student's message says what to do; they
 * are not reported as failures. Anything else (no status, 401, other 403s,
 * 5xx) is our side: a broken installation, Github down.
 */
const studentSideInviteFailure = (status: number | null, githubMessage: string | null) =>
  status === 404 ||
  status === 422 ||
  status === 429 ||
  /rate limit|invitations? limit/i.test(githubMessage ?? '');

export const githubInvitationUrl = (orgLogin: string) =>
  `https://github.com/orgs/${encodeURIComponent(orgLogin)}/invitation`;

export const joinGitOrganization = async ({
  userId,
  membership,
  classroom,
  tool,
  impersonatedBy = null,
}: {
  userId: string;
  membership: { id: string; role: string };
  classroom: {
    id: string;
    slug: string;
    name: string;
    git_namespace: string | null;
    students_use_git?: boolean | null;
    git_organization: GitOrganizationRow;
  };
  /** `data.tool` on the audit row: which surface the join came from. */
  tool: string;
  /**
   * The platform admin viewing as the user ("View as"), for the audit rows
   * (the join's, and a plan-owner claim's when an owner is accepted).
   * The join link and the class picker's automatic invites never run under
   * View as; the picker's Accept can.
   */
  impersonatedBy?: string | null;
}): Promise<GitJoinResult> => {
  const org = classroom.git_organization;

  // A student of a classroom whose students need no git account joins no
  // organization: the membership is accepted here, with nothing asked of any
  // git host. Staff of such a class take the usual path. Only the person
  // themselves accepts (never an admin viewing as them: that would enroll
  // them), and only a row still
  // pending: the write is conditional, so an accepted membership (or a second
  // request racing this one) changes nothing and writes no row.
  if (membership.role === 'STUDENT' && studentsWithoutGit(classroom)) {
    if (impersonatedBy) {
      return {
        ok: false,
        reason: 'failed',
        message: 'Only the person invited can accept this class. Stop viewing as them first.',
      };
    }
    // The shared accept: the conditional write and the row (for the person
    // themselves, with this membership's role).
    const { accepted } = await ClassmojiService.classroomMembership.acceptPendingInvite(
      membership.id,
      {
        source: tool,
        actor: { userId, role: membership.role as Role, tool },
        data: { outcome: 'joined', without_git: true },
      },
      { scope: { userId, classroomId: classroom.id } }
    );
    if (!accepted) {
      return { ok: true, outcome: 'already_joined', message: "You're already in this class." };
    }
    return { ok: true, outcome: 'joined', message: "You're in." };
  }

  const courseProvider = org.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
  const identity = await getPrisma().user.findUnique({
    where: { id: userId },
    select: GIT_IDENTITY,
  });
  // The student's username on the course's own provider. A Github username is
  // never sent to a Gitlab group or the other way round: it would name a
  // stranger who holds that username there.
  let studentLogin = gitUsername(identity, courseProvider);

  // One audit row per join step that changed something (joined, added to the
  // team, invited; a team add whose activation then failed is still recorded,
  // `activation_queued: false`). A step that failed changed nothing and writes no row: it
  // is logged (and reported when the fault is ours), and the provider's error
  // text never goes into the audit log. A failed write must not fail the
  // join: it is reported (`audit_miss`) and the join goes on. The step also
  // ends a launch's claim to have put them in the class alone
  // (`clearLaunchEnrolment`); a failure there is reported too, and the
  // activation that follows ends it again.
  const auditJoin = async (
    outcome: 'joined' | 'added_to_team' | 'invited',
    detail: { activation_queued?: boolean } = {}
  ) => {
    try {
      await ClassmojiService.classroomMembership.clearLaunchEnrolment(org.id, userId);
    } catch (error: unknown) {
      reportError(error, {
        surface: 'join.launch_flag',
        tags: { classroom_id: classroom.id, tool },
      });
    }
    await ClassmojiService.audit.record({
      user_id: userId,
      classroom_id: classroom.id,
      role: membership.role,
      action: 'UPDATE',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      // The person, by user id; the membership the step is for beside it.
      resource_id: userId,
      data: {
        tool,
        membership_id: membership.id,
        outcome,
        provider: courseProvider,
        organization: org.login,
        login: studentLogin ?? null,
        ...detail,
        ...(impersonatedBy ? { impersonated_by: impersonatedBy } : {}),
      } as Parameters<typeof ClassmojiService.audit.record>[0]['data'],
    });
  };

  // GitLab course: the student needs GitLab connected (their project is
  // named after, and shared with, their GitLab username). They never join
  // the GitLab group: group members inherit every project in it, which would
  // expose classmates' repos. Activation creates their projects straight
  // away, since GitLab has no invite to accept and no webhook to wait for.
  // Staff do join it, for that reach, and are accepted once they are in.
  if (courseProvider === 'GITLAB') {
    if (!studentLogin) {
      return {
        ok: false,
        reason: 'needs_connect',
        provider: 'GITLAB',
        message: 'This course uses Gitlab. Connect your Gitlab account to join it.',
      };
    }
    const isStudent = membership.role === 'STUDENT';
    try {
      if (isStudent) {
        await tasks.trigger('activate_membership', {
          login: studentLogin,
          gitOrganizationId: org.id,
        });
      } else {
        await ClassmojiService.staff.grantGitLabStaffAccess(classroom, userId);
        await ClassmojiService.classroomMembership.updateById(
          membership.id,
          { has_accepted_invite: true },
          { actorUserId: userId, impersonatedBy }
        );
      }
    } catch (error: unknown) {
      if (error instanceof StaffServiceError && error.code === 'git_account_changed') {
        return {
          ok: false,
          reason: 'needs_connect',
          provider: 'GITLAB',
          message: 'Sign in with the Gitlab account you use for this class, then try again.',
        };
      }
      // Queueing the activation failed (Trigger unreachable or misconfigured);
      // nothing changed, so the student can simply try again.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Gitlab join failed (${tool}):`, {
        classroom_id: classroom.id,
        organization: org.login,
        login: studentLogin,
        message,
      });
      reportError(error, {
        surface: 'join.gitlab.activate',
        tags: { classroom_id: classroom.id, tool },
      });
      return {
        ok: false,
        reason: 'failed',
        message: 'Could not join the class right now. Try again in a minute.',
      };
    }
    await auditJoin('joined');
    return {
      ok: true,
      outcome: 'joined',
      message: isStudent ? "You're in. Your Gitlab repositories are being created." : "You're in.",
    };
  }

  if (!studentLogin) {
    return {
      ok: false,
      reason: 'needs_connect',
      provider: 'GITHUB',
      message: 'Connect your Github account before joining this classroom.',
    };
  }

  const purpose = membership.role === 'STUDENT' ? 'to get your repositories' : 'to finish joining';

  // What the active-member path got done before a later step failed: the
  // team membership on Github stands, so it is recorded even then.
  let addedToTeam = false;
  let activationQueued = false;
  try {
    const gitProvider = getGitProvider(
      org as {
        provider: string;
        github_installation_id?: string;
        access_token?: string;
        base_url?: string;
        login?: string;
      }
    );
    // The stored username is only as fresh as their last sign-in, and somebody
    // else may hold it by now: Github says who the stored account id is.
    studentLogin = await ClassmojiService.user.currentGithubLogin(
      gitProvider as Parameters<typeof ClassmojiService.user.currentGithubLogin>[0],
      userId,
      studentLogin
    );
    if (!studentLogin) {
      return {
        ok: false,
        reason: 'failed',
        message:
          'Github cannot find the account you connected: it may be deleted or suspended. Nothing was sent. Write to hello@classmoji.io to connect another one.',
      };
    }
    // Github is the record of where the student stands. An ACTIVE member
    // (common when migrating from Github Classroom) would get a 422 on a fresh
    // invitation, so they go straight onto the class team. A PENDING one already
    // has an open invitation: sending another is refused too, and they only
    // need to accept it. Anyone else gets one, including after an invitation
    // expired (Github drops them after 7 days).
    const state = await gitProvider.orgMembershipState(org.login, studentLogin);

    if (state === 'pending') {
      // The open invitation may be another class's in this organization, whose
      // staff team is the only one it names: add them to this class's too.
      if (membership.role !== 'STUDENT') {
        const team = await ensureClassroomTeam(gitProvider, org.login, classroom, membership.role);
        await gitProvider.addTeamMember(org.login, team.slug, studentLogin);
      }
      return {
        ok: true,
        outcome: 'already_invited',
        message: `Your invite is waiting. Accept it on Github ${purpose}.`,
        invitationUrl: githubInvitationUrl(org.login),
      };
    }

    // The membership's own team: students in the student team, every staff
    // role in the staff team (it used to be the student team for everyone).
    const team = await ensureClassroomTeam(gitProvider, org.login, classroom, membership.role);
    if (state === 'active') {
      await gitProvider.addTeamMember(org.login, team.slug, studentLogin);
      addedToTeam = true;
      // No `member_added` webhook fires for users already in the org, so activate the
      // membership here (flip has_accepted_invite + provision repos) — otherwise they
      // stay stuck pending and never receive their assignment repos.
      await tasks.trigger('activate_membership', {
        login: studentLogin,
        githubUserId: gitAccountId(identity, org.provider),
        gitOrganizationId: org.id,
      });
      activationQueued = true;
      // Accept this membership here too, so the class picker they land on next
      // shows their role, not "Pending invite" until the task gets to it (the
      // task sets the same flag; its job is the repos). After the trigger, so a
      // failed trigger leaves them pending and able to try again.
      await ClassmojiService.classroomMembership.updateById(
        membership.id,
        { has_accepted_invite: true },
        // The user accepts their own invite: a classroom an owner claims on
        // the way is audited as them, naming any admin viewing as them.
        { actorUserId: userId, impersonatedBy }
      );
      await auditJoin('added_to_team');
      return {
        ok: true,
        outcome: 'added_to_team',
        message: 'Already in the organization — added you to the class.',
      };
    }

    // By account id, which never changes hands.
    const accountId = gitAccountId(identity, 'GITHUB');
    if (!accountId) throw new Error('Github account without an id');
    await gitProvider.inviteToOrganization(org.login, accountId, [team.id]);
    await auditJoin('invited');

    return {
      ok: true,
      outcome: 'invited',
      message: `Invite sent. Accept it on Github ${purpose}.`,
      invitationUrl: githubInvitationUrl(org.login),
    };
  } catch (error: unknown) {
    // Uncaught, this reached the root error boundary as a full-page
    // "Unexpected Server Error". Turn it into a message that says why.
    const failure = describeInviteFailure(
      error,
      org.login,
      membership.role === 'STUDENT' ? 'your instructor' : 'an owner of this class'
    );
    console.error(`Github invite failed (${tool}):`, {
      classroom_id: classroom.id,
      organization: org.login,
      login: studentLogin,
      status: failure.status,
      githubMessage: failure.githubMessage,
    });
    if (!studentSideInviteFailure(failure.status, failure.githubMessage)) {
      reportError(error, {
        surface: 'join.github.invite',
        tags: { classroom_id: classroom.id, tool, status: failure.status ?? undefined },
      });
    }
    // Github's team add went through before the failure: that membership
    // exists, so its row is written, saying whether the activation was
    // queued (never the provider's error text).
    if (addedToTeam) await auditJoin('added_to_team', { activation_queued: activationQueued });
    return { ok: false, reason: 'failed', message: failure.message };
  }
};
