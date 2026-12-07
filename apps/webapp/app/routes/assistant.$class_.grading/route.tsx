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
  const { userId, classroom } = gate;
  const assignedGraderItems = await ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(
    userId,
    classroom.id
  );
  const myRepositoryAssignments = assignedGraderItems.map(item => item.git_repo_assignment);
  const repositories = await ClassmojiService.repository.findByClassroomSlug(classSlug!);

  const allRepositoryAssignments = await ClassmojiService.gitRepoAssignment.findByClassroomId(
    classroom.id
  );

  const emojiMappings = await ClassmojiService.emojiMapping.findByClassroomId(classroom.id);

  // The Assignment cell links to the assignment's first linked page, its
  // instructions. Every assigned row is also in the classroom-wide list.
  const instructionPages = await ClassmojiService.page.findFirstLinkedByAssignmentIds([
    ...new Set(allRepositoryAssignments.map(ra => ra.assignment_id)),
  ]);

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
  };
};

const AssistantGrading = ({ loaderData }: Route.ComponentProps) => {
  const {
    myRepositoryAssignments,
    repositories,
    allRepositoryAssignments,
    emojiMappings,
    instructionPages,
  } = loaderData;

  return (
    <div className="min-h-full">
      <RepositoryAssignmentsTable
        allRepositoryAssignments={allRepositoryAssignments}
        repositoryAssignments={myRepositoryAssignments}
        repositories={repositories}
        emojiMappings={emojiMappings}
        instructionPages={instructionPages}
      />
    </div>
  );
};

export default AssistantGrading;
