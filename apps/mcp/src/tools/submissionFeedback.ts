/**
 * submission_feedback_update — write, replace or clear the teaching team's one
 * shared feedback text on a submission (`submission_feedback`), for an
 * assignment whose feedback place is In Classmoji (`feedback_place` IN_APP).
 * Not the platform feedback board (feedback.ts).
 *
 * Mirrors the web's `saveFeedback` intent on api.gitRepoAssignment.$class (the
 * gradebook panel's and the grading page's feedback editor): the teaching team
 * (OWNER, TEACHER, ASSISTANT), any submission of the classroom, as grade_add.
 * The registry applies the role gate, Ask Moji's role ceiling and the mutation
 * rule (a LOCKED classroom is read-only for non-owners). Nobody writes the
 * feedback on their own submission (staff who are also enrolled, as its
 * student or on its team): refused as `self` and recorded. Refused while a
 * platform admin views as the user (`impersonatedBy`), as on the web, before
 * anything is read: unreachable with today's read-only Ask Moji tokens, but
 * the rule holds here too.
 *
 * Length: the service's rule (`too_long` once CRLF is normalised, NULs
 * stripped and the text trimmed, against `SUBMISSION_FEEDBACK_MAX_CHARS`). The
 * schema only bounds the transport (`FEEDBACK_TRANSPORT_MAX_CHARS`), so a
 * text the web accepts, trailing whitespace included, is accepted here.
 *
 * S1: the submission is loaded inside the authorized classroom
 * (loadGitRepoAssignmentInClassroom: a foreign id answers exactly like a
 * missing one and is recorded), and the service is scoped by the classroom id
 * from the registry context again, under the submission row's lock.
 *
 * The student reads the text once the assignment's grades are released
 * (`studentFeedbackView` in @classmoji/utils; list_repos and my_grades).
 *
 * Audit: the service (`submissionFeedback.setForSubmission`) writes the
 * GIT_REPO_ASSIGNMENT / UPDATE row for the actor the tool passes
 * (`field: 'feedback'`, `cleared`, the new and previous lengths, never the
 * text), only when the text changed. The tool writes none of its own and
 * reports a row that could not be written through `noteServiceAudit`. The
 * answer never carries the text either.
 */

import { ClassmojiService } from '@classmoji/services';
import { SUBMISSION_FEEDBACK_MAX_CHARS } from '@classmoji/utils';
import { z } from 'zod';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import {
  loadGitRepoAssignmentInClassroom,
  noteServiceAudit,
  ok,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  submissionIdSchema,
  TEACHING_TEAM,
} from './shared.ts';

// The one bound every surface applies (re-exported for the tests).
export { SUBMISSION_FEEDBACK_MAX_CHARS };

/**
 * What the schema lets through before the service measures the text: twice
 * the stored limit, room for any whitespace or line endings the service
 * normalises away, and still a bound on the request.
 */
export const FEEDBACK_TRANSPORT_MAX_CHARS = SUBMISSION_FEEDBACK_MAX_CHARS * 2;

interface SubmissionFeedbackUpdateArgs {
  classroom: string;
  git_repo_assignment_id: string;
  feedback: string;
}

/** Where an assignment's feedback goes instead, for the `wrong_place` refusal. */
function placeHint(place: string | undefined): string {
  switch (place) {
    case 'ISSUE':
      return "its feedback goes on the submission's issue (feedback_url in get_submission)";
    case 'PULL_REQUEST':
      return "its feedback goes on the repository's Feedback pull request";
    default:
      return 'its feedback does not go in Classmoji';
  }
}

export const submissionFeedbackUpdateTool: ToolDefinition<SubmissionFeedbackUpdateArgs> = {
  name: 'submission_feedback_update',
  // Overwrites the previous text (gone for good) that a student will read, so
  // a client asks first. Sending the same text again changes nothing.
  annotations: { destructive: true, idempotent: true, openWorld: false },
  title: "Set a submission's feedback",
  description:
    'Writes, replaces or clears the feedback text on one submission (a GitRepoAssignment), as ' +
    "the gradebook's feedback editor does: one shared text per submission, written by the " +
    'teaching team. Works only when the assignment keeps its feedback in Classmoji ' +
    '(feedback_place IN_APP, see get_submission); refused otherwise. The student sees it ' +
    "once the assignment's grades are released (grades_released), with the name of who last " +
    'wrote it; until then it is staff-only. feedback replaces the previous text; an empty ' +
    `string clears it; at most ${SUBMISSION_FEEDBACK_MAX_CHARS} characters, trimmed. Refused ` +
    'on your own submission. Use a submission id from list_submissions. Returns whether a ' +
    'text is set, its length and time, and whether this call changed it, never the text.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    git_repo_assignment_id: submissionIdSchema().describe('Submission (GitRepoAssignment) id'),
    feedback: z
      .string()
      .max(FEEDBACK_TRANSPORT_MAX_CHARS)
      .describe(
        `The feedback text (at most ${SUBMISSION_FEEDBACK_MAX_CHARS} characters once trimmed); "" clears it`
      ),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    // Nobody writes feedback a student will read while viewing as someone, as
    // on the web (a write token is never issued then; refused here too).
    if (ctx.viewer.impersonatedBy) {
      throw new ToolError(
        'forbidden',
        'Feedback is read-only while viewing as someone else',
        'IMPERSONATED',
        undefined,
        { refusal: 'impersonating' }
      );
    }
    // S1: in this classroom, or the uniform not_found (a foreign row recorded).
    const gra = await loadGitRepoAssignmentInClassroom(args.git_repo_assignment_id, ctx);

    const outcome = await ClassmojiService.submissionFeedback.setForSubmission({
      classroomId,
      gitRepoAssignmentId: gra.id,
      body: args.feedback,
      // The caller, from the token: the service refuses their own submission
      // and records the change for them.
      actor: serviceActor(ctx, 'submission_feedback_update'),
    });
    noteServiceAudit(ctx, outcome.audit);

    if (!outcome.ok) {
      switch (outcome.reason) {
        case 'self':
          throw new ToolError(
            'forbidden',
            'You cannot write the feedback on your own submission',
            undefined,
            undefined,
            { refusal: 'self' }
          );
        case 'wrong_place':
          throw new ToolError(
            'invalid_params',
            `This assignment does not keep its feedback in Classmoji: ${placeHint(outcome.place)}. ` +
              'An owner can set feedback_place IN_APP with assignment_update.'
          );
        case 'too_long':
          throw new ToolError(
            'invalid_params',
            `Feedback is at most ${SUBMISSION_FEEDBACK_MAX_CHARS} characters`
          );
        default:
          // Gone between the load and the write: the same answer as a missing one.
          throw scopedNotFound('Submission');
      }
    }

    return ok({
      success: true,
      submission_id: gra.id,
      feedback_set: outcome.feedback !== null,
      length: outcome.feedback?.body.length ?? 0,
      updated_at: outcome.feedback?.updatedAt ?? null,
      changed: outcome.changed,
    });
  },
};
