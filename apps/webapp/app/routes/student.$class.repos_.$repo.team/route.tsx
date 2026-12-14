import { Button as AntdButton, Card, Input, Avatar, Empty } from 'antd';
import { IconUsers, IconUserPlus, IconLogout, IconPlus } from '@tabler/icons-react';
import { useState, useEffect, useContext } from 'react';
import { useFetcher } from 'react-router';
import { namedAction } from '~/utils/namedAction.server';
import type { Route } from './+types/route';
import {
  ClassmojiService,
  getGitProvider,
  TeamServiceError,
  teamServiceErrorText,
  type ProviderSkip,
} from '@classmoji/services';
import { Button, useCallout, Pill } from '@classmoji/ui-components';
import BackNavLink from '~/components/ui/links/BackNavLink';
import { ButtonNew, PageTitle } from '~/components';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { gitUsername, teamsNamespace } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import { tasks } from '@trigger.dev/sdk/v3';
import { auth } from '@trigger.dev/sdk';
import { nanoid } from 'nanoid';
import { FetcherContext } from '~/contexts';
import { useClassroomStatusModals } from '~/utils/classroomStatusModals';
import { gitTerms, teamProviderSkipReason } from '~/utils/gitWeb';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { learnerNamerFor, nameTeamMembers } from '@classmoji/services/learner-name';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';

/**
 * A student reaches a repository's team page only once the repository is
 * published, as on the other student repository screens; its owner and
 * teachers (who reach it too) see it either way.
 */
const repositoryVisibleTo = (
  repository: { is_published: boolean },
  role: string | null | undefined
): boolean => repository.is_published || role === 'OWNER' || role === 'TEACHER';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const moduleSlug = params.repo!;

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['STUDENT', 'OWNER', 'TEACHER'],
    resourceType: 'TEAMS',
    attemptedAction: 'view_teams',
  });
  const terms = gitTerms(classroom.git_organization?.provider === 'GITLAB');

  // Get the repository
  const repository = await ClassmojiService.repository.findByClassroomSlugAndModuleSlug(
    classSlug,
    moduleSlug
  );

  if (!repository || !repositoryVisibleTo(repository, membership?.role)) {
    throw new Response(`${terms.Repo} not found`, { status: 404 });
  }

  // Only allow for GROUP repositories with SELF_FORMED mode
  if (repository.type !== 'GROUP' || repository.team_formation_mode !== 'SELF_FORMED') {
    throw new Response(`Team formation not available for this ${terms.repo}`, { status: 400 });
  }

  // A learner with no git account (one an LMS launch made) cannot be on a
  // team's repository: the page says only that, and lists no teams.
  const needsGitAccount =
    membership?.role === 'STUDENT' && (await isLaunchOnlyUser(userId).catch(() => false));

  // Get the tag for this repository (if it exists)
  const tag = needsGitAccount
    ? null
    : await ClassmojiService.organizationTag.findByClassroomIdAndName(
        classroom.id,
        repository.slug!
      );

  // Get all teams for this repository (by tag), each member's name as this
  // viewer gets it: a learner sees other learners in the classroom's
  // learner-name mode; staff see full names.
  const [tagTeams, namer] = await Promise.all([
    tag ? ClassmojiService.team.findByTagId(classroom.id, tag.id) : [],
    learnerNamerFor({ classroomId: classroom.id, viewerId: userId }),
  ]);
  // Logins follow the names: withheld wherever a name is shortened, except
  // among the viewer's own teammates, who see each other's.
  const teams = tagTeams.map(team => {
    const named = nameTeamMembers(team, namer);
    const teammate = team.memberships.some(m => m.user_id === userId);
    return {
      ...named,
      memberships: named.memberships.map(membership => ({
        ...membership,
        user: {
          ...membership.user,
          login: namer.login(membership.user.id, membership.user.login, { teammate }),
        },
      })),
    };
  });

  // Find user's current team
  const userTeam = teams.find(team => team.memberships.some(m => m.user_id === userId));

  // Check if deadline has passed
  const deadlinePassed = repository.team_formation_deadline
    ? new Date() > new Date(repository.team_formation_deadline)
    : false;

  return {
    // What the page shows of the repository: its title.
    repository: { title: repository.title },
    needsGitAccount,
    teams,
    userTeam,
    userId,
    classSlug,
    maxTeamSize: repository.max_team_size,
    deadlinePassed,
    deadline: repository.team_formation_deadline,
  };
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const moduleSlug = params.repo!;

  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['STUDENT', 'OWNER', 'TEACHER'],
    resourceType: 'TEAMS',
    attemptedAction: 'modify_team',
  });
  const { userId, classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:student.repos_.$repo.team'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  const terms = gitTerms(classroom.git_organization?.provider === 'GITLAB');

  // Get the repository
  const repository = await ClassmojiService.repository.findByClassroomSlugAndModuleSlug(
    classSlug,
    moduleSlug
  );

  if (
    !repository ||
    !repositoryVisibleTo(repository, membership?.role) ||
    repository.type !== 'GROUP' ||
    repository.team_formation_mode !== 'SELF_FORMED'
  ) {
    return { error: `Team formation not available for this ${terms.repo}` };
  }

  // Check deadline
  if (
    repository.team_formation_deadline &&
    new Date() > new Date(repository.team_formation_deadline)
  ) {
    return { error: 'Team formation deadline has passed' };
  }

  // A learner with no git account (one an LMS launch made) forms no team,
  // refused before anything is written.
  if (membership?.role === 'STUDENT' && (await isLaunchOnlyUser(userId))) {
    return { error: NEEDS_GIT_ACCOUNT_MESSAGE };
  }

  // Get or create tag for this repository (the tag service records one it creates)
  const { tag } = await ClassmojiService.organizationTag.findOrCreate(
    classroom.id,
    repository.slug!,
    await auditActor(request, gate, 'web:team_formation.tag')
  );

  // Get classroom with git organization for provider operations
  const classroomWithOrg = await ClassmojiService.classroom.findById(classroom.id);
  const gitProvider = getGitProvider(
    classroomWithOrg!.git_organization as {
      provider: string;
      github_installation_id?: string;
      access_token?: string;
      base_url?: string;
      login?: string;
    }
  );
  // Where teams live: the org on Github, `<class subgroup>/teams` on GitLab.
  const orgLogin = teamsNamespace(classroomWithOrg!) ?? classroomWithOrg!.git_organization.login;
  const provider = classroomWithOrg!.git_organization.provider;
  const isGitLab = provider === 'GITLAB';
  const providerName = isGitLab ? 'Gitlab' : 'Github';
  // Told to the student when the change was made in Classmoji but not on the
  // provider: the team has no team there of its own (only on Github), or the
  // call failed.
  const providerAccessNote = (why: ProviderSkip | 'failed') =>
    why === 'failed'
      ? `Your ${providerName} team access couldn't be updated. Let your instructor know.`
      : `${teamProviderSkipReason(why)}, so your ${providerName} access didn't change. Let your instructor know.`;
  /**
   * The team's own provider team, found by the id on its row, before the
   * membership changes, so the row the change writes says when Github is left
   * alone. A check that fails answers null: the change is still made in
   * Classmoji, recorded `unreachable`, and the student is told their access
   * did not change.
   */
  const checkTeam = async (team: {
    slug: string;
    provider: string | null;
    provider_id: string | null;
  }) => {
    try {
      return await ClassmojiService.teamAdmin.checkProviderTeam(
        gitProvider,
        classroomWithOrg!.git_organization,
        team
      );
    } catch (error: unknown) {
      console.error('Failed to look up the provider team:', error);
      reportError(error, {
        surface: 'team.check.github',
        tags: { classroom_id: classroom.id, provider },
      });
      return null;
    }
  };
  /** What the row records when Github is left alone: a failed check is `unreachable`. */
  const skippedFor = (own: Awaited<ReturnType<typeof checkTeam>>) =>
    !own ? ('unreachable' as const) : own.state !== 'own' ? own.state : null;

  const identity = await getPrisma().user.findUnique({
    where: { id: userId },
    select: GIT_IDENTITY,
  });
  const username = gitUsername(identity, provider);
  if (!username) {
    return { error: `Connect your ${providerName} account before joining a team.` };
  }

  return namedAction(request, {
    async create() {
      const formData = await request.formData();
      const teamName = formData.get('teamName') as string | null;

      if (!teamName || teamName.trim().length === 0) {
        return { error: 'Team name is required' };
      }

      // Check if user is already on a team for this repository
      const userCurrentTeam = await ClassmojiService.team.findUserTeamByTag(
        classroom.id,
        tag.id,
        userId
      );

      if (userCurrentTeam) {
        return { error: 'You are already on a team. Leave your current team first.' };
      }

      // The provider team and the row, with the student as its first member
      // and the repository's tag; the service refuses a name that is not
      // available and records the create (TEAMS / CREATE).
      let slug: string;
      try {
        ({
          team: { slug },
        } = await ClassmojiService.teamAdmin.createStudentTeam({
          classroomId: classroom.id,
          name: teamName,
          userId,
          tagId: tag.id,
          actor: await auditActor(request, gate, 'web:team_formation.create'),
        }));
      } catch (error: unknown) {
        if (error instanceof TeamServiceError) {
          return { error: teamServiceErrorText(error) };
        }
        console.error('Failed to create the team:', error);
        reportError(error, {
          surface: 'team.create.github',
          tags: { classroom_id: classroom.id, provider },
        });
        return {
          error: `Failed to create team on ${terms.platform}. Please try again or contact your instructor.`,
        };
      }

      // Add the student to the team just made on the provider. The team
      // exists either way; a failure is told to them.
      let note: string | undefined;
      try {
        await gitProvider.addTeamMember(orgLogin, slug, username);
      } catch (error: unknown) {
        console.error('Failed to add user to the provider team:', error);
        reportError(error, {
          surface: 'team.create.add_member',
          tags: { classroom_id: classroom.id, provider },
        });
        note = providerAccessNote('failed');
      }

      // Trigger repository creation workflow. Keyed by classroom like every
      // other caller: without a key, team creations from every classroom
      // share one run at a time.
      const sessionId = nanoid();
      await tasks.trigger(
        'create_git_repos',
        {
          logins: [slug],
          assignmentTitle: repository.title,
          org: classSlug,
          sessionId,
        },
        { concurrencyKey: classSlug }
      );
      // Read-only and scoped to this one batch's tag, so the progress panel can
      // show the repository being created and nothing else.
      const accessToken = await auth.createPublicToken({
        scopes: { read: { tags: [`session_${sessionId}`] } },
      });

      return {
        success: `Team "${teamName.trim()}" created.`,
        note,
        triggerSession: { id: sessionId, accessToken },
      };
    },

    async join() {
      const formData = await request.formData();
      const teamId = formData.get('teamId') as string | null;

      if (!teamId) {
        return { error: 'Team ID is required' };
      }

      // Check if user is already on a team for this repository
      const userCurrentTeam = await ClassmojiService.team.findUserTeamByTag(
        classroom.id,
        tag.id,
        userId
      );

      if (userCurrentTeam) {
        return { error: 'You are already on a team. Leave your current team first.' };
      }

      // Get the team. teamId comes from the request body, so the row is scoped
      // to THIS classroom before it is used — an id naming a team in another
      // classroom resolves to nothing, exactly like an id naming nothing.
      const team = await ClassmojiService.team.findById(teamId);

      if (!team || team.classroom_id !== classroom.id) {
        return { error: 'Team not found' };
      }

      // Check if team is for this repository
      if (!team.tags.some(t => t.tag_id === tag.id)) {
        return { error: `This team is not for this ${terms.repo}` };
      }

      // Check if team is full
      if (repository.max_team_size && team.memberships.length >= repository.max_team_size) {
        return { error: 'This team is full' };
      }

      // The student joins the team's own provider team, found by the id on
      // its row (another class's team of the same name is never joined). A
      // team with none (not linked, or deleted there) is joined in Classmoji
      // only: the row says so (`provider_skipped`), and so does the note.
      const own = await checkTeam(team);
      const skipped = skippedFor(own);

      // Add user to team — the RESOLVED row, not the raw body value. The
      // membership service records the join (TEAMS / UPDATE).
      await ClassmojiService.teamMembership.addMemberToTeam(
        team,
        userId,
        await auditActor(request, gate, 'web:team_formation.join'),
        skipped
      );

      let note: string | undefined;
      if (!own) note = providerAccessNote('failed');
      else if (own.state !== 'own') note = providerAccessNote(own.state);
      else {
        try {
          await gitProvider.addTeamMember(orgLogin, own.slug, username);
        } catch (error: unknown) {
          console.error('Failed to add user to the provider team:', error);
          reportError(error, {
            surface: 'team.join.github',
            tags: { classroom_id: classroom.id, team_id: team.id, provider },
          });
          note = providerAccessNote('failed');
        }
      }

      return { success: `You have joined "${team.name}"`, note };
    },

    async leave() {
      // Find user's current team for this repository
      const userTeam = await ClassmojiService.team.findUserTeamByTag(classroom.id, tag.id, userId);

      if (!userTeam) {
        return { error: 'You are not on a team' };
      }

      // The student leaves the team's own provider team, checked first as
      // on a join, so the row says when Github is left alone.
      const own = await checkTeam(userTeam);
      const skipped = skippedFor(own);

      // Remove user from team; the membership service records the leave.
      await ClassmojiService.teamMembership.removeMemberFromTeam(
        userTeam,
        userId,
        await auditActor(request, gate, 'web:team_formation.leave'),
        skipped
      );

      let note: string | undefined;
      if (!own) note = providerAccessNote('failed');
      else if (own.state !== 'own') note = providerAccessNote(own.state);
      else {
        try {
          await gitProvider.removeTeamMember(orgLogin, own.slug, username);
        } catch (error: unknown) {
          console.error('Failed to remove user from the provider team:', error);
          reportError(error, {
            surface: 'team.leave.github',
            tags: { classroom_id: classroom.id, team_id: userTeam.id, provider },
          });
          note = providerAccessNote('failed');
        }
      }

      return { success: `You have left "${userTeam.name}"`, note };
    },
  });
};

/**
 * One team in a list. antd 6 deprecates `List`, so this is the markup and the
 * spacing antd 5's `List.Item` + `List.Item.Meta` drew: a 12px row padding, a
 * hairline between rows, a 32px avatar 16px from the text, and the action
 * 48px clear of it with antd's trailing 8px.
 */
const TeamRow = ({
  title,
  description,
  action,
}: {
  title: React.ReactNode;
  description: React.ReactNode;
  action?: React.ReactNode;
}) => (
  // Pixel values, not the spacing scale: the root font size is 17px here, so
  // `py-3` would be 12.75px rather than antd's 12px.
  <li className="flex items-center justify-between py-[12px] border-b border-[rgba(5,5,5,0.06)] dark:border-[#404040] last:border-b-0 text-[14px] leading-[1.5714]">
    <div className="flex flex-1 items-start max-w-full">
      <div className="me-[16px]">
        <Avatar icon={<IconUsers size={16} />} />
      </div>
      <div className="flex-[1_0] w-0">
        <div className="mb-[4px] text-[rgba(20,21,26,0.88)] dark:text-[#e5e5e5]">{title}</div>
        <div className="text-[rgba(20,21,26,0.45)] dark:text-[#a3a3a3]">{description}</div>
      </div>
    </div>
    {action && <div className="flex-none ms-[48px] pe-[8px]">{action}</div>}
  </li>
);

const StudentTeamPage = ({ loaderData }: Route.ComponentProps) => {
  const { repository, teams, userTeam, maxTeamSize, deadlinePassed, deadline, classSlug } =
    loaderData;
  const fetcher = useFetcher();
  const [teamName, setTeamName] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const callout = useCallout();
  const { showStatusErrorFromResponse } = useClassroomStatusModals();
  const { startOperation } = useContext(FetcherContext);

  const isSubmitting = fetcher.state !== 'idle';

  // Show feedback from action
  useEffect(() => {
    showStatusErrorFromResponse(fetcher.data as { error?: string } | undefined);
    if (fetcher.data?.success) {
      // A note (the change reached Classmoji but not Github) stays until read.
      const note = (fetcher.data as { note?: string }).note;
      callout.show({
        variant: 'success',
        title: fetcher.data.success,
        ...(note ? { message: note, autoDismissMs: null } : { autoDismissMs: 3000 }),
      });
      // Closed only once the team exists: closing on submit took the
      // spinning Create button away while the provider team was created.
      setTeamName('');
      setShowCreateForm(false);
    }
    // The repository is created in the background; the progress panel shows it
    // being made, then that it is there.
    const session = (fetcher.data as { triggerSession?: { id: string; accessToken: string } })
      ?.triggerSession;
    if (session) startOperation({ session, kind: 'TEAM_REPO' });
    if (fetcher.data?.error) {
      callout.show({ variant: 'error', title: fetcher.data.error, autoDismissMs: 3000 });
    }
  }, [fetcher.data]);

  const handleCreateTeam = () => {
    if (!teamName.trim()) {
      callout.show({ variant: 'error', title: 'Please enter a team name' });
      return;
    }
    fetcher.submit({ teamName }, { method: 'post', action: '?/create' });
  };

  const handleJoinTeam = (teamId: string) => {
    fetcher.submit({ teamId }, { method: 'post', action: '?/join' });
  };

  const handleLeaveTeam = () => {
    fetcher.submit({}, { method: 'post', action: '?/leave' });
  };

  // Every other team is listed, full ones included (marked, with Join
  // disabled), so a student can see who has formed what.
  const availableTeams = teams.filter(team => !(userTeam && team.id === userTeam.id));
  const isFull = (team: { memberships: unknown[] }) =>
    Boolean(maxTeamSize && team.memberships.length >= maxTeamSize);

  if (loaderData.needsGitAccount) {
    return (
      <div className="max-w-4xl mx-auto">
        <BackNavLink to={`/student/${classSlug}/dashboard`} className="mb-4">
          Back to dashboard
        </BackNavLink>
        <div className="flex items-center justify-between gap-3 mt-2 mb-4">
          <PageTitle className="truncate">Team Formation: {repository.title}</PageTitle>
        </div>
        <p className="text-sm text-ink-2" data-testid="team-needs-git-account">
          {NEEDS_GIT_ACCOUNT_MESSAGE}
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto">
      <BackNavLink to={`/student/${classSlug}/dashboard`} className="mb-4">
        Back to dashboard
      </BackNavLink>

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle className="truncate">Team Formation: {repository.title}</PageTitle>
      </div>

      {deadline && (
        <div
          className={`mb-6 p-4 rounded-lg ${deadlinePassed ? 'bg-red-50 border border-red-200' : 'bg-blue-50 border border-blue-200'}`}
        >
          <span className={deadlinePassed ? 'text-red-700' : 'text-blue-700'}>
            {deadlinePassed ? 'Deadline passed: ' : 'Team formation deadline: '}
            {new Date(deadline).toLocaleString()}
          </span>
        </div>
      )}

      {/* User's Current Team */}
      {userTeam && (
        <Card
          className="shadow-sm mb-6 rounded-lg overflow-hidden"
          title={
            <span className="flex items-center gap-2">
              <IconUsers size={18} />
              Your Team
            </span>
          }
        >
          <div className="flex justify-between items-start">
            <div>
              <div className="flex items-center gap-2 mb-4">
                <h3 className="text-base font-semibold m-0">{userTeam.name}</h3>
                <Pill hue={isFull(userTeam) ? 'amber' : 'neutral'} className="m-0">
                  {userTeam.memberships.length}
                  {maxTeamSize ? `/${maxTeamSize}` : ''} members
                  {isFull(userTeam) && ' (Full)'}
                </Pill>
              </div>
              <div className="flex gap-3">
                {userTeam.memberships.map(membership => (
                  <div key={membership.user_id} className="flex items-center gap-2">
                    <Avatar src={membership.user.image ?? undefined} size={32}>
                      {membership.user.name?.[0] || membership.user.login?.[0]}
                    </Avatar>
                    <span className="text-sm">{membership.user.name || membership.user.login}</span>
                  </div>
                ))}
              </div>
            </div>
            {!deadlinePassed && (
              <AntdButton
                type="primary"
                danger
                className="btn btn-danger"
                icon={<IconLogout size={16} />}
                onClick={handleLeaveTeam}
                loading={isSubmitting}
              >
                Leave Team
              </AntdButton>
            )}
          </div>
        </Card>
      )}

      {/* Create or Join Team */}
      {!userTeam && !deadlinePassed && (
        <>
          {/* Create Team Section */}
          <Card
            className="shadow-sm rounded-lg overflow-hidden"
            style={{ marginBottom: '2rem' }}
            title={
              <span className="flex items-center gap-2">
                <IconPlus size={18} />
                Create a Team
              </span>
            }
          >
            {showCreateForm ? (
              <div className="flex gap-2">
                <Input
                  placeholder="Enter team name"
                  value={teamName}
                  onChange={e => setTeamName(e.target.value)}
                  onPressEnter={handleCreateTeam}
                  disabled={isSubmitting}
                />
                <AntdButton type="primary" onClick={handleCreateTeam} loading={isSubmitting}>
                  Create
                </AntdButton>
                <Button onClick={() => setShowCreateForm(false)} disabled={isSubmitting}>
                  Cancel
                </Button>
              </div>
            ) : (
              <ButtonNew action={() => setShowCreateForm(true)}>New team</ButtonNew>
            )}
          </Card>

          {/* Available Teams */}
          <Card
            className="shadow-sm rounded-lg overflow-hidden"
            title={
              <span className="flex items-center gap-2">
                <IconUserPlus size={18} />
                Join a Team
              </span>
            }
          >
            {availableTeams.length === 0 ? (
              <div className="text-center py-12 text-gray-500">
                <div className="font-medium">No teams available to join yet</div>
                <div className="text-sm">Create a new team to get started!</div>
              </div>
            ) : (
              <ul className="m-0 p-0 list-none">
                {availableTeams.map(team => (
                  <TeamRow
                    key={team.id}
                    title={team.name}
                    action={
                      <AntdButton
                        type="primary"
                        onClick={() => handleJoinTeam(team.id)}
                        loading={isSubmitting}
                        disabled={isFull(team)}
                      >
                        {isFull(team) ? 'Full' : 'Join'}
                      </AntdButton>
                    }
                    description={
                      <div className="flex items-center gap-3">
                        <Pill hue={isFull(team) ? 'amber' : 'neutral'}>
                          {team.memberships.length}
                          {maxTeamSize ? `/${maxTeamSize}` : ''} members
                          {isFull(team) && ' (Full)'}
                        </Pill>
                        <div className="flex items-center gap-2">
                          {team.memberships.map(m => (
                            <Avatar key={m.user_id} src={m.user.image ?? undefined} size={24}>
                              {m.user.name?.[0] || m.user.login?.[0]}
                            </Avatar>
                          ))}
                        </div>
                      </div>
                    }
                  />
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      {/* Deadline Passed Message */}
      {!userTeam && deadlinePassed && (
        <Card>
          <Empty
            description={
              <span className="text-red-600 mb-8">
                Team formation deadline has passed. Contact your instructor if you need assistance.
              </span>
            }
          />
        </Card>
      )}

      {/* All Teams (for reference) */}
      {userTeam && teams.length > 1 && (
        // The gap lives on this wrapper, not on the Card's own className: antd's
        // `.ant-card` styles are unlayered and Tailwind's utilities sit in a
        // cascade layer, so an `mt-*` utility on the Card loses to antd's margin
        // and the two cards render flush against each other.
        <div className="mt-6">
          <Card title="All Teams">
            <ul className="m-0 p-0 list-none">
              {teams
                .filter(t => t.id !== userTeam.id)
                .map(team => (
                  <TeamRow
                    key={team.id}
                    title={team.name}
                    description={
                      <Pill
                        hue={
                          maxTeamSize && team.memberships.length >= maxTeamSize
                            ? 'amber'
                            : 'neutral'
                        }
                      >
                        {team.memberships.length}
                        {maxTeamSize ? `/${maxTeamSize}` : ''} members
                        {maxTeamSize && team.memberships.length >= maxTeamSize && ' (Full)'}
                      </Pill>
                    }
                  />
                ))}
            </ul>
          </Card>
        </div>
      )}
    </div>
  );
};

export default StudentTeamPage;
