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
  const repositories = await ClassmojiService.repository.findByClassroomSlug(classSlug!);

  const allRepositoryAssignments = await ClassmojiService.gitRepoAssignment.findByClassroomId(
    classroom.id
  );

  const [emojiMappings, instructionPages] = await Promise.all([
    ClassmojiService.emojiMapping.findByClassroomId(classroom.id),
    // The Assignment cell links to the assignment's first linked page, its
    // instructions. Every assigned row is also in the classroom-wide list.
    ClassmojiService.page.findFirstLinkedByAssignmentIds([
      ...new Set(allRepositoryAssignments.map(ra => ra.assignment_id)),
    ]),
  ]);

  // The owner dashboard's own cards (Grading progress, Assignment Health,
  // TA Operations), owner/teacher only — an assistant's own grading queue
  // doesn't carry classroom-wide operational data, matching the dashboard
  // itself (assistants have no dashboard).
  const canSeeWidgets = membership?.role === 'OWNER' || membership?.role === 'TEACHER';
  const [gradingProgress, assignmentHealth, taOpsRows] = canSeeWidgets
    ? await (async () => {
        const [progress, health, taOps, gradersProgress] = await Promise.all([
          ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
          ClassmojiService.dashboard.assignmentHealth(classroom.id),
          ClassmojiService.dashboard.taOps(classroom.id),
          ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(classroom.id),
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
        return [progress, health, rows] as const;
      })()
    : [[], [], []];

  // Every submission in the classroom (the MCP's grading-queue row).
  await recordView(request, gate, {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    tool: 'web:grading.view',
    data: { count: allRepositoryAssignments.length },
  });

  return {
    allRepositoryAssignments,
    myRepositoryAssignments,
    repositories,
    emojiMappings,
    instructionPages,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
  };
};

const AssistantGrading = ({ loaderData }: Route.ComponentProps) => {
  const {
    myRepositoryAssignments,
    repositories,
    allRepositoryAssignments,
    emojiMappings,
    instructionPages,
    gradingProgress,
    assignmentHealth,
    taOpsRows,
  } = loaderData;

  return (
    <div className="min-h-full">
      <RepositoryAssignmentsTable
        allRepositoryAssignments={allRepositoryAssignments}
        repositoryAssignments={myRepositoryAssignments}
        repositories={repositories}
        emojiMappings={emojiMappings}
        instructionPages={instructionPages}
        gradingProgress={gradingProgress}
        assignmentHealth={assignmentHealth}
        taOpsRows={taOpsRows}
      />
    </div>
  );
};

export default AssistantGrading;
