import { Outlet } from 'react-router';

import type { Route } from './+types/route';
import { assignmentNeedsGitAccount } from '@classmoji/utils';
import { ClassmojiService } from '@classmoji/services';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { RegradeRequestsTable } from '~/components/';
import { requireStudentAccess } from '~/utils/helpers';
import { loadStudentRegradeRows } from '~/utils/regradeRequestRows.server';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { userId, classroom } = await requireStudentAccess(request, params.class!, {
    resourceType: 'REGRADE_REQUEST',
    action: 'view_regrade_requests',
  });

  // The student's own requests only (session user + the gate's classroom).
  // Quiz attempts reach the page as the classroom's emoji, never a number.
  const scale = await ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id);
  const regradeRequests = await loadStudentRegradeRows({
    classroomId: classroom.id,
    studentId: userId,
    scale,
  });
  // The table links a repository request to the git host only when it has the
  // organization: a learner with no git account gets no such link.
  const launchOnly = await isLaunchOnlyUser(userId).catch(() => false);
  return {
    regradeRequests,
    org: assignmentNeedsGitAccount('REPO', launchOnly)
      ? null
      : (classroom.git_organization?.login ?? null),
  };
};

const StudentRegradeRequests = ({ loaderData }: Route.ComponentProps) => {
  const { regradeRequests, org } = loaderData;
  return (
    <>
      <Outlet />
      <RegradeRequestsTable requests={regradeRequests} org={org} />
    </>
  );
};

export default StudentRegradeRequests;
