import { redirectWithoutRepos } from '~/utils/noRepos.server';
import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import { staffFeedbackView } from '~/utils/submissionFeedback';
import { canMutate } from '~/utils/mutationRefusal.server';
import RepositoryAssignmentsTable from './RepositoryAssignmentsTable';
import { GRADING_STATS } from './gradingStats';

export const loader = async ({ request, params, url }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  // Named so a denial is identifiable rather than the shared default
  // 'TEACHING_RESOURCE'/'access'. Served under /assistant and /teacher alike,
  // and the name describes the resource rather than the prefix.
  const gate = await requireClassroomTeachingTeam(request, classSlug!, {
    resourceType: 'GRADING_QUEUE',
    action: 'view_grading_queue',
  });
  const { userId, classroom, membership, impersonatedBy } = gate;
  redirectWithoutRepos(classroom, url);
  const assignedGraderItems = await ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(
    userId,
    classroom.id
  );
  const myRepositoryAssignmentsRaw = assignedGraderItems.map(item => item.git_repo_assignment);

  const allRepositoryAssignmentsRaw = await ClassmojiService.gitRepoAssignment.findByClassroomId(
    classroom.id
  );

  const repositoryAssignmentIds = [
    ...new Set([
      ...myRepositoryAssignmentsRaw.map(ra => ra.id),
      ...allRepositoryAssignmentsRaw.map(ra => ra.id),
    ]),
  ];
  // The in-app feedback texts, only where an assignment's feedback goes In
  // Classmoji (a text left from an earlier place is not read), and every
  // submission's latest regrade request (open or resolved) for the "Regrade"
  // / "Regraded" button; classroom-wide, since this table
  // spans every assignment at once. Covered by the page's VIEW row below.
  const [feedbackReads, regrades] = await Promise.all([
    ClassmojiService.submissionFeedback.findManyForStaff({
      classroomId: classroom.id,
      gitRepoAssignmentIds: repositoryAssignmentIds,
      viewerId: userId,
    }),
    ClassmojiService.regradeRequest.findLatestByGitRepoAssignmentIds(repositoryAssignmentIds),
  ]);
  function withFeedback<T extends { id: string; assignment: { feedback_place: string | null } }>(
    rows: T[]
  ) {
    return rows.map(row => ({
      ...row,
      staff_feedback: staffFeedbackView(row.assignment.feedback_place, feedbackReads.get(row.id)),
      regrade: regrades.get(row.id) ?? null,
    }));
  }
  const myRepositoryAssignments = withFeedback(myRepositoryAssignmentsRaw);
  const allRepositoryAssignments = withFeedback(allRepositoryAssignmentsRaw);
  const canWriteFeedback = canMutate(classroom, membership?.role) && !impersonatedBy;

  const [emojiMappings, classroomSettings] = await Promise.all([
    ClassmojiService.emojiMapping.findByClassroomId(classroom.id),
    // Only this one number reaches the client; the rest of the settings (secrets included) never do.
    ClassmojiService.classroom.getClassroomSettingsForServer(classroom.id),
  ]);
  const latePenaltyPointsPerHour = Number(classroomSettings?.late_penalty_points_per_hour ?? 0);

  // Dashboard widgets are owner/teacher only, matching the dashboard itself (assistants have none).
  const canSeeWidgets = membership?.role === 'OWNER' || membership?.role === 'TEACHER';
  const [
    gradingProgress,
    assignmentHealth,
    taOpsRows,
    classGradeSummary,
    lateSubmissionsPercent,
    lateRepoAssignments,
  ] = canSeeWidgets
    ? await (async () => {
        const [progress, health, taOps, gradersProgress, gradeSummary, lateCount] =
          await Promise.all([
            ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
            ClassmojiService.dashboard.assignmentHealth(classroom.id),
            ClassmojiService.dashboard.taOps(classroom.id),
            ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(classroom.id),
            ClassmojiService.dashboard.classGradeSummary(classroom, {
              viewerId: userId,
            }),
            // The dashboard's own Late tile, same source and formula.
            ClassmojiService.gitRepoAssignment.getLateCount(classSlug!),
          ]);
        // A TA with no grader assignments keeps a null progress, not 0%, so it reads as unassigned rather than ungraded.
        const progressById = new Map(gradersProgress.map(g => [g.id, g.progress]));
        const rows = taOps.map(row => ({
          ...row,
          progress: progressById.get(row.taId) ?? null,
        }));
        return [
          progress,
          health,
          rows,
          gradeSummary,
          ClassmojiService.gitRepoAssignment.latePercentage(lateCount),
          lateCount.late,
        ] as const;
      })()
    : [[], [], [], null, 0, 0];

  // Every submission in the classroom (the MCP's grading-queue row), and for an
  // owner or teacher the other people's data the stat cards read: each TA's
  // workload and the class's grades.
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    tool: 'web:grading.view',
    data: {
      count: allRepositoryAssignments.length,
      ...(canSeeWidgets ? { stats: GRADING_STATS.join(',') } : {}),
    },
  });

  // Reassigning graders is owner/teacher only; an assistant gets the read-only name the row already shows.
  const graderPool =
    membership?.role === 'OWNER' || membership?.role === 'TEACHER'
      ? // The grading pool plus the owners, who can grade by hand (#1060).
        (await ClassmojiService.gitRepoAssignmentGrader.findAssignableGraders(classroom.id)).map(
          ({ id, login, name, image }) => ({ id, login, name, image })
        )
      : [];

  return {
    allRepositoryAssignments,
    myRepositoryAssignments,
    emojiMappings,
    latePenaltyPointsPerHour,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
    classGradeSummary,
    lateSubmissionsPercent,
    lateRepoAssignments,
    graderPool,
    canWriteFeedback,
  };
};

const AssistantGrading = ({ loaderData }: Route.ComponentProps) => {
  const {
    myRepositoryAssignments,
    allRepositoryAssignments,
    emojiMappings,
    latePenaltyPointsPerHour,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
    classGradeSummary,
    lateSubmissionsPercent,
    lateRepoAssignments,
    graderPool,
    canWriteFeedback,
  } = loaderData;

  return (
    <div className="min-h-full">
      <RepositoryAssignmentsTable
        allRepositoryAssignments={allRepositoryAssignments}
        repositoryAssignments={myRepositoryAssignments}
        emojiMappings={emojiMappings}
        latePenaltyPointsPerHour={latePenaltyPointsPerHour}
        gradingProgress={gradingProgress}
        assignmentHealth={assignmentHealth}
        taOpsRows={taOpsRows}
        classGradeSummary={classGradeSummary}
        lateSubmissionsPercent={lateSubmissionsPercent}
        lateRepoAssignments={lateRepoAssignments}
        graderPool={graderPool}
        canWriteFeedback={canWriteFeedback}
      />
    </div>
  );
};

export default AssistantGrading;
