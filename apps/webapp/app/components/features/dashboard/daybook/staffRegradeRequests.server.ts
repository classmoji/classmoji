import { ClassmojiService } from '@classmoji/services';
import { recordView, type ViewGate } from '~/utils/viewAudit.server';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';

type RawStaffRegradeRequests = Awaited<
  ReturnType<typeof ClassmojiService.regradeRequest.findManyForDisplay>
>;

/**
 * Classroom-wide open regrade requests, the same scope every teaching-team
 * role sees on the dedicated regrade-requests page — admin.$class.dashboard
 * and assistant.$class_.dashboard built this identically from their own
 * loaders (fetch, audit, map to `StaffRegradeRequestItem`). Returns the raw
 * rows too: the assistant dashboard filters them again, by its own assigned
 * repo assignments, for its "on your assignments" callout.
 */
export const fetchStaffRegradeRequests = async (
  request: Request,
  gate: ViewGate,
  classroomId: string
): Promise<{ regradeRequests: StaffRegradeRequestItem[]; raw: RawStaffRegradeRequests }> => {
  const raw = await ClassmojiService.regradeRequest.findManyForDisplay(classroomId, {
    status: 'IN_REVIEW',
  });
  await recordView(request, gate, {
    resourceType: 'REGRADE_REQUEST',
    tool: 'web:dashboard.regrade_requests',
    data: { count: raw.length },
  });
  const regradeRequests: StaffRegradeRequestItem[] = raw.map(r => ({
    id: r.id,
    kind: r.quiz_attempt ? 'QUIZ' : 'REPO',
    assignmentTitle: r.quiz_attempt
      ? (r.quiz_attempt.quiz.name ?? 'Quiz')
      : (r.git_repo_assignment?.assignment?.title ?? 'Assignment'),
    attemptNumber: r.quiz_attempt?.attempt_number ?? null,
    status: r.status,
    createdAt: r.created_at,
    studentName: r.student?.name ?? null,
  }));
  return { regradeRequests, raw };
};
