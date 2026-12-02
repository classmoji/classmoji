import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import RepositoryAssignmentsTable from './RepositoryAssignmentsTable';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  // Named so a denial is identifiable rather than the shared default
  // 'TEACHING_RESOURCE'/'access'. Served under /assistant and /teacher alike,
  // and the name describes the resource rather than the prefix.
  const gate = await requireClassroomTeachingTeam(request, classSlug!, {
    resourceType: 'GRADING_QUEUE',
    action: 'view_grading_queue',
  });
  const { userId, classroom, membership } = gate;
  const assignedGraderItems = await ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(
    userId,
    classroom.id
  );
  const myRepositoryAssignments = assignedGraderItems.map(item => item.git_repo_assignment);

  const allRepositoryAssignments = await ClassmojiService.gitRepoAssignment.findByClassroomId(
    classroom.id
  );

  const [emojiMappings, instructionPages, classroomSettings] = await Promise.all([
    ClassmojiService.emojiMapping.findByClassroomId(classroom.id),
    // The Assignment cell links to the assignment's first linked page, its
    // instructions. Every assigned row is also in the classroom-wide list.
    ClassmojiService.page.findFirstLinkedByAssignmentIds([
      ...new Set(allRepositoryAssignments.map(ra => ra.assignment_id)),
    ]),
    // Only this one number reaches the client — getClassroomSettingsForServer's
    // own result (secrets included) never does.
    ClassmojiService.classroom.getClassroomSettingsForServer(classroom.id),
  ]);
  const latePenaltyPointsPerHour = Number(classroomSettings?.late_penalty_points_per_hour ?? 0);

  // The owner dashboard's own cards (Grading progress, Assignment Health,
  // TA Operations), owner/teacher only — an assistant's own grading queue
  // doesn't carry classroom-wide operational data, matching the dashboard
  // itself (assistants have no dashboard).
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
            ClassmojiService.dashboard.classGradeSummary(classroom),
            // The dashboard's own Late tile, same source and formula.
            ClassmojiService.gitRepoAssignment.getLateCount(classSlug!),
          ]);
        // One row per TA: the dashboard's own operational metrics, plus this
        // classroom's grading-queue progress (% of their assigned rows
        // graded), joined by user id — a TA with no explicit grader
        // assignments keeps a null progress rather than a 0%, so it reads as
        // "nothing assigned" and not "nothing graded".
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

  // Every submission in the classroom (the MCP's grading-queue row).
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    tool: 'web:grading.view',
    data: { count: allRepositoryAssignments.length },
  });

  // Reassigning graders is an owner/teacher call — the pool is fetched, and
  // reassignment offered, for OWNER and TEACHER; an assistant gets the
  // read-only name (or dash) the row already shows.
  const graderPool =
    membership?.role === 'OWNER' || membership?.role === 'TEACHER'
      ? (
          await ClassmojiService.classroomMembership.findUsersByRoles(
            classroom.id,
            ['ASSISTANT', 'TEACHER'],
            { is_grader: true }
          )
        )
          .filter(({ is_grader }) => is_grader)
          .map(({ id, login, name, image }) => ({ id, login, name, image }))
      : [];

  return {
    allRepositoryAssignments,
    myRepositoryAssignments,
    emojiMappings,
    latePenaltyPointsPerHour,
    instructionPages,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
    classGradeSummary,
    lateSubmissionsPercent,
    lateRepoAssignments,
    graderPool,
  };
};

const AssistantGrading = ({ loaderData }: Route.ComponentProps) => {
  const {
    myRepositoryAssignments,
    allRepositoryAssignments,
    emojiMappings,
    latePenaltyPointsPerHour,
    instructionPages,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
    classGradeSummary,
    lateSubmissionsPercent,
    lateRepoAssignments,
    graderPool,
  } = loaderData;

  return (
    <div className="min-h-full">
      <RepositoryAssignmentsTable
        allRepositoryAssignments={allRepositoryAssignments}
        repositoryAssignments={myRepositoryAssignments}
        emojiMappings={emojiMappings}
        latePenaltyPointsPerHour={latePenaltyPointsPerHour}
        instructionPages={instructionPages}
        gradingProgress={gradingProgress}
        assignmentHealth={assignmentHealth}
        taOpsRows={taOpsRows}
        classGradeSummary={classGradeSummary}
        lateSubmissionsPercent={lateSubmissionsPercent}
        lateRepoAssignments={lateRepoAssignments}
        graderPool={graderPool}
      />
    </div>
  );
};

export default AssistantGrading;
