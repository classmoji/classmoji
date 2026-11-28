import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { assertClassroomAccess } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

/**
 * GET /api/repos/:id/analytics
 *
 * `:id` is the RepositoryAssignment.id. Returns:
 * `{ snapshot, deadline, repositoryId, students }` where `snapshot` is the
 * persisted `RepoAnalyticsSnapshot` (or `null` if none yet), `students`
 * is the classroom's STUDENT roster formatted for `ContributorBreakdown`.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const repoAssignmentId = params.id!;

  const repoAssignment = await getPrisma().gitRepoAssignment.findUnique({
    where: { id: repoAssignmentId },
    include: {
      assignment: true,
      git_repo: {
        select: { id: true, classroom_id: true },
      },
      analytics_snapshot: true,
    },
  });

  if (!repoAssignment) {
    return new Response('Repository assignment not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  // Authorize on the repo's own classroom id. Authorizing against its slug had
  // the auth layer resolve a classroom a second time, so the roster and snapshot
  // returned below were never proven to belong to the classroom that was checked.
  const gate = await assertClassroomAccess({
    request,
    classroomId: repoAssignment.git_repo.classroom_id,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'GIT_REPO_ASSIGNMENT',
    attemptedAction: 'view_submission_analytics',
    metadata: { git_repo_assignment_id: repoAssignmentId },
  });

  const studentMemberships = await ClassmojiService.classroomMembership.findStudents(
    repoAssignment.git_repo.classroom_id
  );
  const students = studentMemberships.map(m => ({
    id: m.user.id,
    name: m.user.name ?? m.user.login ?? 'Unknown',
    login: m.user.login ?? null,
  }));

  // One submission's analytics (the MCP's get_submission row).
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    resourceId: repoAssignment.id,
    tool: 'web:submission.analytics',
  });

  return Response.json({
    snapshot: repoAssignment.analytics_snapshot,
    deadline: repoAssignment.assignment.student_deadline?.toISOString() ?? null,
    repositoryId: repoAssignment.git_repo.id,
    students,
  });
};
