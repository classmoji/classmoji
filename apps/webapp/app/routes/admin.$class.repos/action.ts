import { namedAction } from '~/utils/namedAction.server';

import { isGitLabClassroom } from '~/utils/gitlabGuard.server';
import { ClassmojiService } from '@classmoji/services';
import { needsTeamTag } from '@classmoji/utils';
import { gitTerms } from '~/utils/gitWeb';
import {
  RepositorySyncNotFoundError,
  RepositorySyncPartialError,
} from '@classmoji/tasks/repo-sync';
import {
  publishAssignment,
  publishAssignmentAndRepository,
  syncAssignment,
  teamTagRefusal,
} from './helpers';
import { startContributionsCalculation } from '~/utils/repoContributions.server';
import { ActionTypes } from '~/constants';
import { addClassroomAuditLog } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'REPOSITORIES',
    action: 'manage_repositories',
  });
  const { classroom, userId, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.repos'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const terms = gitTerms(isGitLabClassroom(classroom));
  // Every action here names one record by `assignment_id`; anything else is
  // answered in the route's error shape rather than failing further down.
  let data: unknown;
  try {
    data = await request.json();
  } catch {
    return { error: 'Invalid request.' };
  }
  const assignmentId =
    typeof data === 'object' && data !== null
      ? (data as { assignment_id?: unknown }).assignment_id
      : undefined;
  if (typeof assignmentId !== 'string' || !assignmentId) return { error: 'Invalid request.' };

  // One audit row per repository action that changed something or queued work
  // (AGENTS.md audit rule), named like the MCP repo tools' rows, and written on the
  // same rule, so both surfaces read together.
  const auditRepository = (
    action: 'UPDATE' | 'DELETE',
    tool: string,
    metadata: Record<string, unknown> = {}
  ) =>
    addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action,
      resourceType: 'REPOSITORIES',
      resourceId: assignmentId,
      metadata: { tool, ...metadata },
    });

  return namedAction(request, {
    async delete() {
      // The service records the delete with counts of what it removed.
      await ClassmojiService.repository.deleteById(
        assignmentId,
        classroom.id,
        await auditActor(request, gate, 'web:repos.delete')
      );

      return {
        success: `${terms.Repo} deleted`,
        action: ActionTypes.DELETE_ASSIGNMENT,
      };
    },

    async publish() {
      const outcome = { changed: false };
      const result = await publishAssignment(
        classSlug,
        classroom.id,
        assignmentId,
        userId,
        outcome
      );
      if (!('error' in result)) {
        const session = 'triggerSession' in result ? result.triggerSession : null;
        // A row only when this publish changed something or queued
        // provisioning (MCP repo_publish's rule); a repeat answers the same.
        if (outcome.changed || session) {
          await auditRepository('UPDATE', 'web:repos.publish', {
            is_published: true,
            ...(session ? { repos_to_create: session.numReposToCreate / 2 } : {}),
          });
        }
      }
      return result;
    },

    // One assignment, plus its repository when that still needs provisioning.
    // `assignment_id` really is an assignment id here, unlike the repository-
    // scoped actions around it.
    async publishAssignment() {
      const result = await publishAssignmentAndRepository(
        classSlug,
        classroom.id,
        assignmentId,
        userId
      );
      if (!('error' in result)) {
        const session = 'triggerSession' in result ? result.triggerSession : null;
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'UPDATE',
          resourceType: 'ASSIGNMENT',
          resourceId: assignmentId,
          metadata: {
            tool: 'web:repos.publish_assignment',
            is_published: true,
            // Repos provisioned (the assignment arrives with them), or the
            // assignment queued into repos that already existed. Either way
            // the session counts two runs per item (Github + database).
            ...(session && session.numReposToCreate > 0
              ? { repos_to_create: session.numReposToCreate / 2 }
              : {}),
            ...(session && session.numReposToCreate === 0
              ? { opened_in_repos: session.numIssuesToCreate / 2 }
              : {}),
          },
        });
      }
      return result;
    },

    async unpublish() {
      const { changed } = await ClassmojiService.repository.setPublished(
        assignmentId,
        false,
        classroom.id
      );
      // Already unpublished: nothing changed, so no row (the answer is the same).
      if (changed) await auditRepository('UPDATE', 'web:repos.unpublish', { is_published: false });
      return { success: `${terms.Repo} unpublished` };
    },

    async sync() {
      // An instructor-assigned team repository with no tag and no team
      // repositories has none to make (needsTeamTag): say so instead. One
      // with team repositories syncs as before.
      const repository = await ClassmojiService.repository.findByIdInClassroom(
        assignmentId,
        classroom.id
      );
      const teamRepositories = () =>
        ClassmojiService.gitRepo
          .findByRepository(classroom.slug, assignmentId)
          .then(repos => repos.length);
      if (repository && (await needsTeamTag(repository, teamRepositories))) {
        return teamTagRefusal(terms.repo);
      }
      let res: Awaited<ReturnType<typeof syncAssignment>>;
      try {
        res = await syncAssignment(classSlug, classroom.id, assignmentId, userId);
      } catch (error: unknown) {
        if (error instanceof RepositorySyncNotFoundError)
          return { error: `${terms.Repo} not found.` };
        console.error('[admin.repos] Sync failed:', error);
        // Part of the work was queued before the failure: record what was.
        if (error instanceof RepositorySyncPartialError) {
          await auditRepository('UPDATE', 'web:repos.sync', {
            partial: true,
            repos_to_create: error.reposToCreate,
            assignments_to_add: error.assignmentsToAdd,
          });
        }
        return { error: 'Sync could not finish. Try again in a minute.' };
      }
      const {
        triggerSession: { numReposToCreate, numIssuesToCreate },
      } = res;
      // The session counts two runs per repo and per issue (Github + database).
      // Already in sync: nothing was queued, so no row (MCP repo_sync's rule).
      if (numReposToCreate + numIssuesToCreate > 0) {
        await auditRepository('UPDATE', 'web:repos.sync', {
          repos_to_create: numReposToCreate / 2,
          assignments_to_add: numIssuesToCreate / 2,
        });
      }

      if (numReposToCreate + numIssuesToCreate == 0)
        return {
          info: 'No missing repo or issue',
        };

      return res;
    },

    // Group repos only: fan out one contribution-stats task per team repo.
    async calculateContributions() {
      const repository = await ClassmojiService.repository.findByIdInClassroom(
        assignmentId,
        classroom.id
      );
      if (!repository) {
        return { action: 'CALCULATE_REPO_CONTRIBUTIONS', error: 'Repository not found.' };
      }
      return startContributionsCalculation({
        request,
        classroom,
        repositoryId: repository.id,
        userId,
        role: membership!.role,
      });
    },
  });
};
