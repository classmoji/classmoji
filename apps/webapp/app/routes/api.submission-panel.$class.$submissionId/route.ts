import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { recordView } from '~/utils/viewAudit.server';
import { loadSubmissionPanel } from '../admin.$class.grades.submissions.$submissionId/panel.server';
import type { Route } from './+types/route';

/**
 * The same submission detail the gradebook's own panel loads
 * (`loadSubmissionPanel`), for the "Resolve regrade" drawers on the
 * per-assignment grading page and the grading queue — both open to the
 * teaching team (OWNER/TEACHER/ASSISTANT), unlike the gradebook's own panel
 * route, which only OWNER and TEACHER can reach. A plain JSON resource route
 * (no component), fetched on demand when a drawer opens rather than bundled
 * into either page's own loader, so a page with many open regrades does not
 * pay for every one of them up front.
 */
export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const gate = await requireClassroomTeachingTeam(request, params.class!, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    action: 'view_submission_panel',
  });
  const { userId, classroom, membership, impersonatedBy } = gate;

  // The id comes from the URL: it is matched against the gated classroom in
  // the query, and anything else reads as not found.
  const panel = await loadSubmissionPanel({
    classroomId: classroom.id,
    provider: classroom.git_organization?.provider,
    submissionId: params.submissionId!,
    viewerId: userId,
  });
  if (!panel) {
    throw new Response('Submission not found', { status: 404 });
  }

  // A staff read of a student's (or team's) submission.
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    resourceId: panel.submission.id,
    tool: 'web:grading.submission_detail',
    data: {
      assignment_id: panel.assignment.id,
      ...(panel.submission.student_id ? { student_id: panel.submission.student_id } : {}),
      ...(panel.submission.team_id ? { team_id: panel.submission.team_id } : {}),
    },
  });

  return {
    ...panel,
    // Resolve controls (and the picker, were this reused for one) show only
    // where the classroom takes changes — not ANDed with View as, matching
    // the gradebook panel's own rule for a regrade resolution.
    canMutate: canMutate(classroom, membership?.role),
    viewingAs: Boolean(impersonatedBy),
  };
};
