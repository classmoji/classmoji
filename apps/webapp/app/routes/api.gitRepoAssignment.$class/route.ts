import { data as errorResponse } from 'react-router';
import { namedAction } from '~/utils/namedAction.server';

import { auth, tasks } from '@trigger.dev/sdk';
import { nanoid } from 'nanoid';

import { ClassmojiService, HelperService, OpenRegradeGradingRefusedError } from '@classmoji/services';
import { ActionTypes } from '~/constants';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
} from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { SUBMISSION_FEEDBACK_MAX_LABEL } from '~/utils/submissionFeedback';
import { isGitLabClassroom } from '~/utils/gitlabGuard.server';
import { repoDeleteMessage } from '~/utils/gitWeb';

/**
 * Load a GitRepoAssignment by id and confirm it belongs to `classroomId`.
 *
 * SECURITY: the request body is trusted only for the id — the record (and the
 * classroom it belongs to) is derived from the DB. A caller authorized for one
 * classroom must never be able to reach another classroom's submission by
 * posting its id/object. Returns `null` on a missing id, a missing record, or a
 * classroom mismatch so callers can respond with a 404.
 */
async function loadClassroomScopedGitRepoAssignment(id: unknown, classroomId: string) {
  if (typeof id !== 'string' || !id) return null;
  const record = await ClassmojiService.gitRepoAssignment.findById(id);
  if (!record || record.git_repo?.classroom_id !== classroomId) return null;
  return record;
}

/**
 * The grading writes. Each grading change is recorded by the service that
 * makes it, for the actor built from the intent's gate (`auditActor`); the
 * route writes no audit row of its own. Autograde starts a background run that
 * commits a workflow file to the student repos; the route records the
 * dispatch (one row, the repository and its repo count).
 */
export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const data = await request.json();

  return namedAction(request, {
    async autograde() {
      const { classroom, userId, membership } = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'autograde',
        metadata: { repositoryId: data.repositoryId },
      });
      await recordMutationRefusal(
        request,
        { userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
      // Github: Actions workflow; GitLab: a .gitlab-ci.yml (needs a runner).

      // Verify the repository the task will act on belongs to this classroom
      // before triggering, and rebuild the payload explicitly — never spread the
      // raw body into the task (which would let a caller target another
      // classroom's repo or override the classroom slug).
      const repositoryId = data.repositoryId;
      const repository =
        typeof repositoryId === 'string' && repositoryId
          ? await ClassmojiService.repository.findById(repositoryId)
          : null;

      if (!repository || repository.classroom_id !== classroom.id) {
        return errorResponse(
          {
            action: 'AUTOGRADE_GIT_REPO_ASSIGNMENT',
            error: 'Repository not found for this classroom.',
          },
          { status: 404 }
        );
      }

      const provisionFailed = (error: unknown) => {
        console.error('dispatch_autograde_workflow failed:', error);
        return {
          action: 'AUTOGRADE_GIT_REPO_ASSIGNMENT',
          error:
            'Autograding failed to provision. Make sure the Classmoji app has the "workflows" permission for this organization, then try again.',
        };
      };

      // Queued, not awaited: one commit per student repo can take minutes, and
      // the progress callout counts them live from the session's runs.
      const sessionId = nanoid();
      try {
        await tasks.trigger(
          'dispatch_autograde_workflow',
          { repositoryId, classroomSlug: classSlug },
          { tags: [`session_${sessionId}`] }
        );
      } catch (error: unknown) {
        return provisionFailed(error);
      }

      // One row per dispatch, once the run is queued: the repository and how
      // many of its repos the run commits the workflow to. A repository with
      // no repos yet gets no workflow, so that dispatch writes none. A count
      // that cannot be read leaves it unknown and the row is written; the
      // dispatch stands either way.
      const repos = await ClassmojiService.gitRepo
        .countForRepository(classroom.id, repository.id)
        .catch((error: unknown) => {
          console.error('[autograde] Could not count the repos for the audit row:', error);
          return null;
        });
      if (repos !== 0) {
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'UPDATE',
          resourceType: 'REPOSITORIES',
          resourceId: repository.id,
          metadata: {
            tool: 'web:repos.autograde',
            repos,
          },
        });
      }

      try {
        const accessToken = await auth.createPublicToken({
          scopes: { read: { tags: [`session_${sessionId}`] } },
        });

        return { triggerSession: { accessToken, id: sessionId } };
      } catch (error: unknown) {
        return provisionFailed(error);
      }
    },

    async addGrade() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'add_grade',
        metadata: { git_repo_assignment_id: data.gitRepoAssignment?.id },
      });
      const { userId, classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const grade = data.grade;
      if (typeof grade !== 'string' || grade.trim().length === 0) {
        return errorResponse(
          { action: ActionTypes.ADD_GRADE_TO_GIT_REPO_ASSIGNMENT, error: 'A grade is required.' },
          { status: 400 }
        );
      }

      // Trust only the id from the body; derive the record, its classroom, and
      // the token recipient (student/team) from the DB.
      const gitRepoAssignment = await loadClassroomScopedGitRepoAssignment(
        data.gitRepoAssignment?.id,
        classroom.id
      );
      if (!gitRepoAssignment) {
        return errorResponse(
          {
            action: ActionTypes.ADD_GRADE_TO_GIT_REPO_ASSIGNMENT,
            error: 'Submission not found for this classroom.',
          },
          { status: 404 }
        );
      }

      try {
        await HelperService.addGradeToGitRepoAssignment({
          classroom,
          gitRepoAssignment: { id: gitRepoAssignment.id },
          // The UI always grades as the signed-in user; use the authenticated id
          // rather than a client-supplied graderId.
          graderId: userId,
          grade,
          studentId: gitRepoAssignment.git_repo.student_id ?? undefined,
          teamId: gitRepoAssignment.git_repo.team_id ?? undefined,
          actor: await auditActor(request, gate, 'web:grades.add'),
          // Set only by the regrade-resolution drawer's own staged queue
          // (`RegradeRequestedButton`): it has already computed the exact
          // add/remove pair needed to reach its staged set, kept rows
          // included, so the usual "replace while a regrade is open" rule
          // must not run a second time on this specific call.
          skipOpenRegradeReplace: data.skipOpenRegradeReplace === true,
        });
      } catch (error) {
        // Outside the classroom's grading scale: the caller's mistake, said
        // plainly instead of a 500.
        if (error instanceof Error && /grading scale/.test(error.message)) {
          return errorResponse(
            { action: ActionTypes.ADD_GRADE_TO_GIT_REPO_ASSIGNMENT, error: error.message },
            { status: 400 }
          );
        }
        // A submission with an open regrade request: refused, said plainly —
        // the grade changes only through that regrade's own Approve/Deny.
        if (error instanceof OpenRegradeGradingRefusedError) {
          return errorResponse(
            { action: ActionTypes.ADD_GRADE_TO_GIT_REPO_ASSIGNMENT, error: error.message },
            { status: 400 }
          );
        }
        throw error;
      }

      return {
        action: ActionTypes.ADD_GRADE_TO_GIT_REPO_ASSIGNMENT,
        // The regrade-resolution drawer's staged queue sends several of these
        // calls back to back on the one shared fetcher before its own final
        // resolve call; a `success` here would make that shared fetcher's
        // generic completion effect reset it mid-queue, dropping every call
        // after the first. `silent` opts out of the toast for that caller only.
        ...(data.silent === true ? {} : { success: 'Added grade successfully!' }),
      };
    },

    async removeGrade() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'remove_grade',
        metadata: { git_repo_assignment_id: data.gitRepoAssignment?.id },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const gitRepoAssignment = await loadClassroomScopedGitRepoAssignment(
        data.gitRepoAssignment?.id,
        classroom.id
      );
      if (!gitRepoAssignment) {
        return errorResponse(
          {
            action: ActionTypes.REMOVE_GRADE_FROM_GIT_REPO_ASSIGNMENT,
            error: 'Submission not found for this classroom.',
          },
          { status: 404 }
        );
      }

      // Load the grade by id and confirm it belongs to the (classroom-verified)
      // submission before deleting it / reversing tokens.
      const gradeId = data.grade?.id;
      if (typeof gradeId !== 'string' || !gradeId) {
        return errorResponse(
          {
            action: ActionTypes.REMOVE_GRADE_FROM_GIT_REPO_ASSIGNMENT,
            error: 'A grade is required.',
          },
          { status: 400 }
        );
      }

      const gradeRecord = await ClassmojiService.assignmentGrade.findById(gradeId);
      if (!gradeRecord || gradeRecord.git_repo_assignment_id !== gitRepoAssignment.id) {
        return errorResponse(
          {
            action: ActionTypes.REMOVE_GRADE_FROM_GIT_REPO_ASSIGNMENT,
            error: 'Grade not found for this submission.',
          },
          { status: 404 }
        );
      }

      try {
        await HelperService.removeGradeFromGitRepoAssignment({
          classroom,
          gitRepoAssignment: {
            id: gitRepoAssignment.id,
            studentId: gitRepoAssignment.git_repo.student_id ?? undefined,
            teamId: gitRepoAssignment.git_repo.team_id ?? undefined,
          },
          grade: gradeRecord,
          actor: await auditActor(request, gate, 'web:grades.remove'),
          // See the matching comment in addGrade: set only by the
          // regrade-resolution drawer's own staged queue, which has already
          // computed the exact add/remove pair its staged set needs.
          skipOpenRegradeReplace: data.skipOpenRegradeReplace === true,
        });
      } catch (error) {
        if (error instanceof OpenRegradeGradingRefusedError) {
          return errorResponse(
            { action: ActionTypes.REMOVE_GRADE_FROM_GIT_REPO_ASSIGNMENT, error: error.message },
            { status: 400 }
          );
        }
        throw error;
      }

      return {
        action: ActionTypes.REMOVE_GRADE_FROM_GIT_REPO_ASSIGNMENT,
        // See the matching comment in addGrade: `silent` is for the
        // regrade-resolution drawer's own queued calls only.
        ...(data.silent === true ? {} : { success: 'Removed grade successfully!' }),
      };
    },

    /**
     * Write, replace or clear (an empty text) the teaching team's one feedback
     * text on a submission, for an assignment whose feedback goes In
     * Classmoji. The teaching team grades, so it writes feedback, on any
     * submission of the classroom but its own. The service scopes the
     * submission to the gated classroom, refuses the caller's own submission
     * and a place other than In Classmoji, and records the change for the
     * actor; the route writes no audit row of its own.
     */
    async saveFeedback() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'save_feedback',
        metadata: { git_repo_assignment_id: data.gitRepoAssignmentId },
      });
      const { userId, classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const caller = {
        userId,
        classroom,
        role: membership?.role,
        impersonatedBy: gate.impersonatedBy ?? null,
      };
      // Students read the text under its author's name: a platform admin
      // viewing as a staff member would write it as them.
      if (gate.impersonatedBy) {
        await recordRefusal(request, caller, {
          tool: 'web:api.gitRepoAssignment',
          reason: 'impersonating',
        });
        return errorResponse(
          {
            action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
            error: "Writing feedback isn't available while viewing as another user.",
          },
          { status: 403 }
        );
      }

      // An empty text clears it; anything that is not text is refused rather
      // than read as empty.
      if (typeof data.feedback !== 'string') {
        return errorResponse(
          { action: ActionTypes.SAVE_SUBMISSION_FEEDBACK, error: 'Feedback must be text.' },
          { status: 400 }
        );
      }

      const notFound = () =>
        errorResponse(
          {
            action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
            error: 'Submission not found for this classroom.',
          },
          { status: 404 }
        );
      // Trust only the id from the body; the service matches it against the
      // gated classroom.
      const gitRepoAssignmentId = data.gitRepoAssignmentId;
      if (typeof gitRepoAssignmentId !== 'string' || !gitRepoAssignmentId) return notFound();

      const result = await ClassmojiService.submissionFeedback.setForSubmission({
        classroomId: classroom.id,
        gitRepoAssignmentId,
        body: data.feedback,
        actor: await auditActor(request, gate, 'web:submission_feedback.save'),
      });

      if (!result.ok) {
        switch (result.reason) {
          case 'not_found':
            return notFound();
          case 'self':
            await recordRefusal(request, caller, {
              tool: 'web:api.gitRepoAssignment',
              reason: 'self',
            });
            return errorResponse(
              {
                action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
                error: "You can't write feedback on your own submission.",
              },
              { status: 403 }
            );
          case 'too_long':
            return errorResponse(
              {
                action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
                error: `Feedback can be at most ${SUBMISSION_FEEDBACK_MAX_LABEL} characters.`,
              },
              { status: 400 }
            );
          default:
            return errorResponse(
              {
                action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
                error: "This assignment's feedback isn't written in Classmoji.",
              },
              { status: 400 }
            );
        }
      }

      const stored = result.feedback;
      return {
        action: ActionTypes.SAVE_SUBMISSION_FEEDBACK,
        success: !result.changed
          ? 'Feedback unchanged'
          : result.cleared
            ? 'Feedback removed'
            : 'Feedback saved',
        changed: result.changed,
        cleared: result.cleared,
        feedback: stored
          ? {
              text: stored.body,
              authorName: stored.author?.name ?? null,
              updatedAt: new Date(stored.updatedAt).toISOString(),
            }
          : null,
      };
    },

    async addGrader() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'add_grader',
        metadata: { git_repo_assignment_id: data.gitRepoAssignmentId },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const result = await HelperService.addGraderInClassroom({
        classroomId: classroom.id,
        gitOrganization: classroom.git_organization,
        gitRepoAssignmentId: data.gitRepoAssignmentId,
        graderId: data.graderId,
        actor: await auditActor(request, gate, 'web:graders.add'),
      });
      if (result.status === 'submission_not_found') {
        return errorResponse(
          { action: ActionTypes.ADD_GRADER, error: 'Submission not found for this classroom.' },
          { status: 404 }
        );
      }
      if (result.status === 'grader_not_eligible') {
        return errorResponse(
          {
            action: ActionTypes.ADD_GRADER,
            error: 'That person is not a grader in this classroom.',
          },
          { status: 400 }
        );
      }

      return {
        action: ActionTypes.ADD_GRADER,
        success: result.status === 'already_assigned' ? 'Already assigned' : 'Grader added',
      };
    },

    async removeGrader() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'remove_grader',
        metadata: { git_repo_assignment_id: data.gitRepoAssignmentId },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const result = await HelperService.removeGraderInClassroom({
        classroomId: classroom.id,
        gitOrganization: classroom.git_organization,
        gitRepoAssignmentId: data.gitRepoAssignmentId,
        graderId: data.graderId,
        actor: await auditActor(request, gate, 'web:graders.remove'),
      });
      if (result.status === 'submission_not_found') {
        return errorResponse(
          { action: ActionTypes.REMOVE_GRADER, error: 'Submission not found for this classroom.' },
          { status: 404 }
        );
      }
      if (result.status === 'grader_not_assigned') {
        return errorResponse(
          {
            action: ActionTypes.REMOVE_GRADER,
            error: 'That grader is not assigned to this submission.',
          },
          { status: 400 }
        );
      }

      return {
        action: ActionTypes.REMOVE_GRADER,
        success: 'Grader removed',
      };
    },

    async updateLateOverride() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'update_late_override',
        metadata: { git_repo_assignment_id: data.git_repo_assignment_id },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const { is_late_override } = data;

      const gitRepoAssignment = await loadClassroomScopedGitRepoAssignment(
        data.git_repo_assignment_id,
        classroom.id
      );
      if (!gitRepoAssignment) {
        return errorResponse(
          {
            action: ActionTypes.UPDATE_LATE_OVERRIDE,
            error: 'Submission not found for this classroom.',
          },
          { status: 404 }
        );
      }

      const message = is_late_override ? 'Added override' : 'Removed override';

      await ClassmojiService.gitRepoAssignment.setLateOverrideForSubmission({
        classroomId: classroom.id,
        gitRepoAssignmentId: gitRepoAssignment.id,
        isLateOverride: Boolean(is_late_override),
        actor: await auditActor(request, gate, 'web:grades.late_override'),
      });

      return {
        action: ActionTypes.UPDATE_LATE_OVERRIDE,
        success: message,
      };
    },

    /**
     * Remove one student's (or team's) submission row for an assignment. The
     * GitHub repository is left alone; only Classmoji's record of this
     * assignment against it goes, and its grades go with it by cascade.
     */
    async deleteSubmission() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'delete_git_repo_assignment',
        metadata: { git_repo_assignment_id: data.git_repo_assignment_id },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const gitRepoAssignment = await loadClassroomScopedGitRepoAssignment(
        data.git_repo_assignment_id,
        classroom.id
      );
      if (!gitRepoAssignment) {
        return errorResponse(
          {
            action: ActionTypes.DELETE_GIT_REPO_ASSIGNMENT,
            error: 'Submission not found for this classroom.',
          },
          { status: 404 }
        );
      }

      const actor = await auditActor(request, gate, 'web:grades.delete_submission');
      // Opt-in, mirroring team deletion: Classmoji's record always goes, the
      // GitHub repository only when explicitly asked. Removing the GitRepo
      // cascades to every assignment's submission on it, not just this one.
      if (data.delete_repository) {
        const full = await ClassmojiService.classroom.findById(classroom.id);
        const { providerSkipped } = await HelperService.deleteSubmission({
          classroomId: classroom.id,
          submission: gitRepoAssignment,
          repository: { gitOrganization: full!.git_organization },
          actor,
        });
        return {
          action: ActionTypes.DELETE_GIT_REPO_ASSIGNMENT,
          ...repoDeleteMessage(
            providerSkipped,
            isGitLabClassroom(full!),
            'Submission and repository deleted'
          ),
          providerSkipped,
        };
      }

      await HelperService.deleteSubmission({
        classroomId: classroom.id,
        submission: gitRepoAssignment,
        actor,
      });

      return {
        action: ActionTypes.DELETE_GIT_REPO_ASSIGNMENT,
        success: 'Submission deleted',
      };
    },

    async updateGradeRelease() {
      const gate = await assertClassroomAccess({
        request,
        classroomSlug: classSlug,
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'update_grade_release',
        metadata: { assignment_id: data.assignment_id },
      });
      const { classroom, membership } = gate;
      await recordMutationRefusal(
        request,
        { userId: gate.userId, classroom, role: membership?.role },
        'web:api.gitRepoAssignment'
      );
      assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

      const { assignment_id, grades_released } = data;
      // Only an explicit false skips the email ("Release without emailing");
      // anything else, a missing field from an older tab included, emails.
      const emailStudents = data.email_students !== false;

      // Load the assignment and verify it belongs to this classroom (via its
      // repository) before flipping the release flag.
      const assignment =
        typeof assignment_id === 'string' && assignment_id
          ? await ClassmojiService.assignment.findById(assignment_id)
          : null;

      if (!assignment || assignment.repository?.classroom_id !== classroom.id) {
        return errorResponse(
          {
            action: ActionTypes.UPDATE_GRADE_RELEASE,
            error: 'Assignment not found for this classroom.',
          },
          { status: 404 }
        );
      }

      const message = !grades_released
        ? 'Grades hidden from students'
        : emailStudents
          ? 'Grades released to students'
          : 'Grades released to students, without an email';

      await ClassmojiService.assignment.setGradesReleased({
        assignmentId: assignment.id,
        classroomId: classroom.id,
        released: Boolean(grades_released),
        emailStudents,
        actor: await auditActor(request, gate, 'web:grades.release'),
      });

      return {
        action: ActionTypes.UPDATE_GRADE_RELEASE,
        success: message,
      };
    },
  });
};
