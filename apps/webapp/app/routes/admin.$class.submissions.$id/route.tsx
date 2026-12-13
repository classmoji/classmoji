import { Link, useLocation } from 'react-router';
import { useState } from 'react';
import { Alert } from 'antd';
import { IconChevronLeft } from '@tabler/icons-react';

import { Button } from '@classmoji/ui-components';
import { ClassmojiService } from '@classmoji/services';
import getPrisma from '@classmoji/database';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import {
  GitHubStatsPanel,
  type GitHubStatsSnapshot,
  type EligibleStudent,
} from '~/components/features/analytics';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const repoAssignmentId = params.id!;

  const gate = await requireClassroomTeachingTeam(request, classSlug, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    action: 'view_submission_analytics',
  });
  const { classroom } = gate;

  const repoAssignment = await getPrisma().gitRepoAssignment.findUnique({
    where: { id: repoAssignmentId },
    include: {
      assignment: true,
      git_repo: {
        include: {
          student: true,
          team: true,
          repository: true,
        },
      },
      analytics_snapshot: true,
    },
  });

  if (!repoAssignment || repoAssignment.git_repo.classroom_id !== classroom.id) {
    throw new Response('Submission not found', { status: 404 });
  }

  const studentMemberships = await ClassmojiService.classroomMembership.findStudents(classroom.id);
  const students: EligibleStudent[] = studentMemberships.map(m => ({
    id: m.user.id,
    name: m.user.name ?? m.user.login ?? 'Unknown',
    login: m.user.login ?? null,
  }));

  const snapshot = repoAssignment.analytics_snapshot as unknown as GitHubStatsSnapshot | null;

  // One submission (the MCP's get_submission row).
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    resourceId: repoAssignment.id,
    tool: 'web:submission.view',
  });

  return {
    classSlug,
    repoAssignmentId,
    repoName: repoAssignment.git_repo.name,
    assignmentTitle: repoAssignment.assignment.title,
    deadline: repoAssignment.assignment.student_deadline?.toISOString() ?? null,
    repositoryId: repoAssignment.git_repo.id,
    snapshot,
    students,
  };
};

const SubmissionAnalytics = ({ loaderData }: Route.ComponentProps) => {
  const {
    classSlug,
    repoAssignmentId,
    repoName,
    assignmentTitle,
    deadline,
    repositoryId,
    snapshot,
    students,
  } = loaderData;

  const { pathname } = useLocation();
  // Where "back" goes depends on where the viewer came from, because the
  // prefixes do not serve the same list. /admin is the owner namespace, so a
  // teacher or an assistant sent there lands on a 403; both return to the
  // grading queue, which is the list their own prefix serves and the one they
  // reached this submission from.
  const rolePrefix = pathname.split('/')[1];
  const backHref =
    rolePrefix === 'assistant' || rolePrefix === 'teacher'
      ? `/${rolePrefix}/${classSlug}/grading`
      : `/admin/${classSlug}/grades`;

  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const onRefresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await fetch(`/api/repos/${repoAssignmentId}/refresh`, {
        method: 'POST',
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Refresh failed (${res.status})`);
      }
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="submission-analytics">
      <div className="flex items-center gap-2">
        <Link to={backHref}>
          <Button className="btn-sm flex items-center">
            <IconChevronLeft size={14} />
            Back
          </Button>
        </Link>
        <h1 className="text-base font-semibold text-ink-0">
          {assignmentTitle} <span className="font-mono text-sm text-ink-3">· {repoName}</span>
        </h1>
      </div>

      {refreshError ? <Alert type="error" title={refreshError} closable /> : null}

      <GitHubStatsPanel
        snapshot={snapshot}
        deadline={deadline}
        onRefresh={onRefresh}
        refreshing={refreshing}
        repositoryId={repositoryId}
        students={students}
      />
    </div>
  );
};

export default SubmissionAnalytics;
