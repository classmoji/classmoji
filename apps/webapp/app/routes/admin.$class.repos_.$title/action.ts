import { namedAction } from '~/utils/namedAction.server';
import { isGitLabClassroom } from '~/utils/gitlabGuard.server';
import { startContributionsCalculation } from '~/utils/repoContributions.server';
import { gitTerms, repoDeleteMessage } from '~/utils/gitWeb';
import { ClassmojiService, HelperService } from '@classmoji/services';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { ActionTypes } from '~/constants';
import { auditActor } from '~/utils/auditActor.server';
import { addClassroomAuditLog } from '~/utils/helpers';
import { tasks } from '@trigger.dev/sdk/v3';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

const REPO_NOT_FOUND = 'Repository not found.';
const SUBMISSION_NOT_FOUND = 'Submission not found.';

/**
 * The repository page's writes. The request body names things only by id; each
 * one is loaded from the authorized classroom before it is used, and the names
 * that reach GitHub (repo names, logins, issue numbers) are the stored ones.
 */
export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'REPOSITORIES',
    action: 'repository_action',
  });
  const { classroom, userId, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.repos_.$title'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  // The repository this page is for, found by the title in the URL the same way
  // the loader finds it. Student repos and submissions are narrowed to it.
  const loadPageRepository = () =>
    params.title
      ? ClassmojiService.repository.findByClassroomAndTitle(classroom.id, params.title)
      : Promise.resolve(null);

  return namedAction(request, {
    async calculateContributions() {
      const repository = await ClassmojiService.repository.findByIdInClassroom(
        data?.repository?.id,
        classroom.id
      );
      if (!repository) return { action: 'CALCULATE_REPO_CONTRIBUTIONS', error: REPO_NOT_FOUND };

      return startContributionsCalculation({
        request,
        classroom,
        repositoryId: repository.id,
        userId,
        role: membership!.role,
      });
    },
    async deleteRepo() {
      const pageRepository = await loadPageRepository();
      const gitRepo = pageRepository
        ? await ClassmojiService.gitRepo.findByIdInClassroom(data?.repo?.id, classroom.id, {
            repositoryId: pageRepository.id,
          })
        : null;
      if (!gitRepo) return { action: ActionTypes.DELETE_REPO, error: REPO_NOT_FOUND };

      // Found on the provider by the id on its row. The service records the
      // delete (REPOSITORY / DELETE on the student repo) and says when the
      // provider's repo was left.
      const { providerSkipped } = await HelperService.deleteRepository({
        id: gitRepo.id,
        name: gitRepo.name,
        gitOrganization: classroom.git_organization,
        classroomId: classroom.id,
        deleteFromGithub: true,
        repositoryId: pageRepository?.id ?? null,
        actor: await auditActor(request, gate, 'web:repos.delete_student_repo'),
      });
      const isGitLab = isGitLabClassroom(classroom);
      return {
        action: ActionTypes.DELETE_REPO,
        ...repoDeleteMessage(providerSkipped, isGitLab, `${gitTerms(isGitLab).Repo} deleted`),
        providerSkipped,
      };
    },

    async addGrader() {
      const pageRepository = await loadPageRepository();
      if (!pageRepository) return { action: ActionTypes.ADD_GRADER, error: SUBMISSION_NOT_FOUND };

      const result = await HelperService.addGraderInClassroom({
        classroomId: classroom.id,
        gitOrganization: classroom.git_organization,
        gitRepoAssignmentId: data?.repoAssignmentId,
        graderId: data?.graderId,
        repositoryId: pageRepository.id,
        actor: await auditActor(request, gate, 'web:graders.add'),
      });
      if (result.status === 'submission_not_found') {
        return { action: ActionTypes.ADD_GRADER, error: SUBMISSION_NOT_FOUND };
      }
      if (result.status === 'grader_not_eligible') {
        return {
          action: ActionTypes.ADD_GRADER,
          error: 'That person is not a grader in this classroom.',
        };
      }

      return {
        action: ActionTypes.ADD_GRADER,
        success: result.status === 'already_assigned' ? 'Already assigned' : 'Grader added',
      };
    },

    async removeGrader() {
      const pageRepository = await loadPageRepository();
      if (!pageRepository) {
        return { action: ActionTypes.REMOVE_GRADER, error: SUBMISSION_NOT_FOUND };
      }

      const result = await HelperService.removeGraderInClassroom({
        classroomId: classroom.id,
        gitOrganization: classroom.git_organization,
        gitRepoAssignmentId: data?.repoAssignmentId,
        graderId: data?.graderId,
        repositoryId: pageRepository.id,
        actor: await auditActor(request, gate, 'web:graders.remove'),
      });
      if (result.status === 'submission_not_found') {
        return { action: ActionTypes.REMOVE_GRADER, error: SUBMISSION_NOT_FOUND };
      }
      if (result.status === 'grader_not_assigned') {
        return {
          action: ActionTypes.REMOVE_GRADER,
          error: 'That grader is not assigned to this submission.',
        };
      }

      return {
        action: ActionTypes.REMOVE_GRADER,
        success: 'Grader removed',
      };
    },

    async createProjects() {
      // Github Projects only: Gitlab has no counterpart, and the task would
      // fail on every repo.
      if (classroom.git_organization?.provider !== 'GITHUB') {
        return {
          action: 'CREATE_PROJECTS',
          error: 'Project boards are only available for Github classrooms.',
        };
      }
      const repository = await ClassmojiService.repository.findByIdInClassroom(
        data?.repositoryId,
        classroom.id
      );
      if (!repository) return { action: 'CREATE_PROJECTS', error: REPO_NOT_FOUND };

      // The repos the run will make a board for, counted before it starts
      // (it sets each one's project as it goes). Unknown if it cannot be read.
      const repos = await ClassmojiService.gitRepo
        .countForRepository(classroom.id, repository.id, { withoutProject: true })
        .catch((error: unknown) => {
          console.error('[createProjects] Could not count the repos for the audit row:', error);
          return null;
        });

      // Trigger the backfill task to create projects for repos without them
      const handle = await tasks.trigger('gh-create_projects_for_repository', {
        repositoryId: repository.id,
        classroomSlug: classSlug,
      });

      // One row per backfill, once its run is queued. When every repo has a
      // board already the run makes none, and nothing is recorded; a count
      // that cannot be read leaves it unknown and the row is written.
      if (repos !== 0) {
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'CREATE',
          resourceType: 'GITHUB_PROJECTS',
          resourceId: repository.id,
          metadata: { tool: 'web:repos.create_projects', repos },
        });
      }

      return {
        action: 'CREATE_PROJECTS',
        success: 'Project creation started',
        taskId: handle.id,
      };
    },
  });
};
