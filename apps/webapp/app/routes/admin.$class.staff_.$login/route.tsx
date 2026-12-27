import { redirectWithoutRepos } from '~/utils/noRepos.server';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { IconUserSearch } from '@tabler/icons-react';

import {
  Avatar,
  avatarSeed,
  Button as ClassmojiButton,
  Pill,
  RolePill,
  useCallout,
} from '@classmoji/ui-components';
import { ClassmojiService } from '@classmoji/services';
import { resolveHighestMembership } from '@classmoji/auth/server';
import { authClient } from '@classmoji/auth/client';
import { BreadcrumbTrail, Eyebrow } from '~/components';
import { RingChart, StatItem } from '~/components/features/dashboard';
import Emoji from '~/components/ui/display/Emoji';
import { mayViewAs, requireClassroomAdmin } from '~/utils/routeAuth.server';
import { addAuditLog } from '~/utils/helpers';
import { rememberImpersonationReturn } from '~/utils/impersonationReturn';
import { useGitWeb } from '~/hooks/useGitWeb';
import type { Route } from './+types/route';

interface AssignmentSummary {
  id: string;
  studentName: string;
  studentLogin?: string | null;
  assignmentTitle: string;
  isGraded: boolean;
  gradeEmoji?: string | null;
}

interface RepositoryAssignmentsGroup {
  key: string;
  name: string;
  assignments: AssignmentSummary[];
}

/**
 * The roles this page describes. It is a GRADING-progress view, so it covers
 * the roles that grade — the grader pool draws from ASSISTANT and TEACHER
 * memberships. An OWNER row has no grading queue to show, and the list page
 * offers no click-through on one.
 */
const GRADING_ROLES = ['TEACHER', 'ASSISTANT'] as const;

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const { class: classSlug, login } = params;

  // OWNER-only, deliberately narrower than the list page's loader: this is the
  // detail view, and widening the list read must never widen this.
  const { classroom, userId } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'STAFF',
    action: 'view_staff_member',
  });
  // A grading-progress view of repository submissions.
  redirectWithoutRepos(classroom, url, 'staff');

  const staffUser = await ClassmojiService.user.findByGitUsername(
    login!,
    classroom.git_organization ?? 'GITHUB'
  );

  if (!staffUser) {
    throw new Response('Staff member not found', { status: 404 });
  }

  // Role-scoped on purpose: memberships are unique on (classroom, user, role),
  // so filtering by role is what keeps a multi-role user's OWNER row out of the
  // answer. HIGHEST-first rather than the service's unordered findFirst, which
  // handed back an arbitrary one of the two for somebody who is both a teacher
  // and an assistant here — and the role decides both the pill below and which
  // prefix "View as" lands on, so arbitrary there is arbitrary in the UI.
  const membership = await resolveHighestMembership(classroom.id, staffUser.id, [...GRADING_ROLES]);

  if (!membership) {
    throw new Response('User does not grade in this classroom', { status: 403 });
  }

  await addAuditLog({
    request,
    params,
    action: 'VIEW',
    resourceType: 'STAFF',
    resourceId: String(staffUser.id),
    metadata: { tool: 'web:staff.view' },
  });

  const assignedGraderItems = await ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(
    staffUser.id,
    classroom.id
  );

  const gradersProgress = await ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(
    classroom.id
  );
  const staffProgress = gradersProgress.find(g => g.login === login) || {
    total: 0,
    completed: 0,
    progress: 0,
  };

  // Grouped by repository, in name order, so the page reads the same way run
  // after run instead of in whatever order the query happened to answer.
  const groupsByRepository = new Map<string, RepositoryAssignmentsGroup>();
  assignedGraderItems.forEach(item => {
    const repoAssignment = item.git_repo_assignment;
    const repositoryName = repoAssignment?.git_repo?.repository?.title || 'Uncategorized';
    const repositoryId = repoAssignment?.git_repo?.repository?.id || 'uncategorized';

    const group = groupsByRepository.get(repositoryId) ?? {
      key: repositoryId,
      name: repositoryName,
      assignments: [],
    };
    group.assignments.push({
      id: repoAssignment.id,
      studentName:
        repoAssignment.git_repo?.student?.name || repoAssignment.git_repo?.team?.name || 'Unknown',
      studentLogin: repoAssignment.git_repo?.student?.login || repoAssignment.git_repo?.team?.slug,
      assignmentTitle: repoAssignment.assignment?.title || 'Unknown Assignment',
      isGraded: repoAssignment.grades?.length > 0,
      gradeEmoji: repoAssignment.grades?.[0]?.emoji,
    });
    groupsByRepository.set(repositoryId, group);
  });
  const groups = [...groupsByRepository.values()].sort((a, b) => a.name.localeCompare(b.name));

  // Field by field, not the raw rows: `user.findByGitUsername` returns the whole User
  // record (email, school_id, stripe_customer_id, the ban
  // fields) and the membership include carries a nested user + classroom. The
  // page needs an identity and two flags, so that is all it is handed.
  return {
    classroom: { slug: classroom.slug },
    staffMember: {
      id: staffUser.id,
      name: staffUser.name,
      login: staffUser.login,
      image: staffUser.image,
    },
    membership: {
      role: membership.role,
      is_grader: membership.is_grader,
      has_accepted_invite: membership.has_accepted_invite,
    },
    groups,
    stats: staffProgress,
    // "View as" is for platform admins only; the auth server refuses anyone
    // else, so the button is not offered to them.
    canViewAs: mayViewAs(userId),
  };
};

const ROLE_LABEL: Record<'TEACHER' | 'ASSISTANT', string> = {
  TEACHER: 'Teacher',
  ASSISTANT: 'Assistant',
};

const StaffReport = ({ loaderData }: Route.ComponentProps) => {
  const { classroom, staffMember, membership, groups, stats, canViewAs } = loaderData;
  const navigate = useNavigate();
  const { isGitLab } = useGitWeb();
  const [impersonating, setImpersonating] = useState(false);
  const callout = useCallout();
  const base = `/admin/${classroom.slug}`;

  const handleImpersonate = async () => {
    if (!staffMember.login) {
      callout.show({
        variant: 'error',
        title: `This staff member has not connected a ${isGitLab ? 'Gitlab' : 'Github'} account yet.`,
      });
      return;
    }

    setImpersonating(true);
    try {
      const { data: _data, error } = await authClient.admin.impersonateUser({
        userId: staffMember.id.toString(),
      });

      if (error) {
        throw new Error(error.message || 'Failed to view as this staff member');
      }

      // Record where "Stop viewing" should land, while still standing on it.
      rememberImpersonationReturn();

      // Land on the prefix that matches the role being impersonated: this
      // page covers TEACHER as well as ASSISTANT, and a teacher dropped on
      // /assistant would be looking at the wrong shell.
      const prefix = membership.role === 'TEACHER' ? 'teacher' : 'assistant';
      navigate(`/${prefix}/${classroom.slug}/dashboard`);
    } catch (error: unknown) {
      console.error('Impersonation failed:', error);
      callout.show({
        variant: 'error',
        title: error instanceof Error ? error.message : 'Failed to view as this staff member',
      });
    } finally {
      setImpersonating(false);
    }
  };

  const roleKey = membership.role === 'TEACHER' ? 'TEACHER' : 'ASSISTANT';

  return (
    <div className="min-h-full relative">
      <BreadcrumbTrail
        onBack={() => navigate(-1)}
        backLabel="Back"
        items={[
          { key: 'staff', label: 'Teaching Staff', to: `${base}/staff` },
          { key: 'current', label: staffMember.name ?? staffMember.login ?? 'Staff member' },
        ]}
      />

      <div className="flex items-start justify-between gap-4 mb-5 flex-wrap">
        <div className="flex items-center gap-4 min-w-0">
          <Avatar
            image={staffMember.image}
            name={staffMember.name}
            login={staffMember.login}
            seed={avatarSeed(staffMember)}
            size={48}
            ringClassName="ring-1 ring-line"
          />
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-ink-1 truncate">
              {staffMember.name ?? staffMember.login ?? 'Unnamed staff member'}
            </h1>
            <div className="flex items-center gap-2 text-sm text-ink-3 flex-wrap">
              {staffMember.login && <span>@{staffMember.login}</span>}
              <RolePill role={roleKey} label={ROLE_LABEL[roleKey]} />
              {membership.has_accepted_invite ? (
                <Pill hue="mint">Active</Pill>
              ) : (
                <Pill hue="honey">Pending</Pill>
              )}
              {membership.is_grader && <Pill hue="indigo">Grader</Pill>}
            </div>
          </div>
        </div>
        {canViewAs && (
          <ClassmojiButton
            variant="primary"
            onClick={handleImpersonate}
            disabled={impersonating}
            className="inline-flex items-center gap-1.5 shrink-0"
          >
            <IconUserSearch size={16} />
            {impersonating ? 'Opening…' : 'View as'}
          </ClassmojiButton>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 mb-5">
        <StatItem statKey="assigned" label="Assigned" value={stats.total} />
        <StatItem statKey="completed" label="Completed" value={stats.completed} />
        <StatItem
          statKey="progress"
          label="Grading progress"
          value={Math.round(stats.progress)}
          suffix="%"
          valueColor="#D4A289"
          accent={<RingChart pct={stats.progress} color="#D4A289" />}
        />
      </div>

      <div className="flex flex-col gap-2">
        {groups.length === 0 && (
          <div className="text-center py-12 text-ink-3">
            <div className="font-medium">No assignments assigned yet</div>
          </div>
        )}
        {groups.map(group => (
          <div key={group.key} className="flex flex-col gap-2">
            <Eyebrow as="h2" className="pt-3 pb-1">
              {group.name}
            </Eyebrow>
            <ul className="flex flex-col gap-2">
              {group.assignments.map(assignment => (
                <li
                  key={assignment.id}
                  className="grid grid-cols-[minmax(0,1fr)_9rem_4rem] items-center gap-4 px-4 py-3 rounded-xl bg-panel ring-1 ring-line"
                >
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <span className="font-semibold text-ink-1 truncate">
                      {assignment.studentName}
                    </span>
                    <span className="text-xs text-ink-3 truncate">{assignment.assignmentTitle}</span>
                  </div>
                  <div className="flex justify-end">
                    {assignment.isGraded ? (
                      <Pill hue="mint">Graded</Pill>
                    ) : (
                      <Pill hue="honey">Needs grading</Pill>
                    )}
                  </div>
                  <div className="flex justify-end">
                    {assignment.isGraded && assignment.gradeEmoji ? (
                      <Emoji emoji={assignment.gradeEmoji} fontSize={20} />
                    ) : (
                      <span className="text-sm text-ink-3">–</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
};

export default StaffReport;
