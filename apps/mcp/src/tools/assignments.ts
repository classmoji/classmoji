/**
 * assignment_update — title / is_published / deadline / weight / grades_released /
 * grader_deadline / release_at / closes_at / tokens_per_hour / description /
 * module_id (the move to another module).
 *
 * Route-derived per-field tiers (plan §4.2, verified in the tree):
 *   - general edits (weight, …):   OWNER only, but see QUIZ below
 *                                  (admin.$class.assignments `update` →
 *                                  requireClassroomAdmin →
 *                                  assignment.updateInClassroom)
 *   - grader_deadline, release_at: OWNER only (release_at: see QUIZ below),
 *                                  same route — the only web
 *                                  route that edits either field on an existing
 *                                  assignment (classroom import copies/strips
 *                                  them at create time). AssignmentFormModal
 *                                  always posts to /admin/…/assignments?/update,
 *                                  even when opened from the /teacher detail
 *                                  page. An empty picker sends null, so both
 *                                  are clearable; no ordering rule between the
 *                                  dates is enforced anywhere.
 *   - grades_released flip:        OWNER + TEACHER (api.gitRepoAssignment.$class
 *                                  updateGradeRelease → ['OWNER','TEACHER'])
 *   - student_deadline move:       OWNER + TEACHER (admin.$class.calendar
 *                                  update_deadline → isAdmin = OWNER/TEACHER)
 *   - weight, release_at,          OWNER + TEACHER: teachers author quizzes,
 *     closes_at, tokens_per_hour   so a quiz's schedule and weight are theirs
 *     on a QUIZ assignment:        too (TEACHER_ASSIGNMENT_FIELDS in
 *                                  @classmoji/utils quizAssignment.ts); on a
 *                                  REPO or FORM row tokens_per_hour is OWNER
 *                                  only, as every other general edit
 *   - closes_at:                   QUIZ rows only. Repos ignore a close date and
 *                                  a form closes through form_update, so it is
 *                                  refused there for every role.
 *   - grades_released on a QUIZ:   refused for every role: a quiz's score shows
 *                                  as soon as an attempt completes.
 *   - description:                 OWNER only (the edit form's "Issue body" /
 *                                  instructions field, same route). It is
 *                                  read when an issue is opened, so a change
 *                                  reaches future issues only (#968).
 *   - title, is_published:         OWNER only (the assignment edit form,
 *                                  admin.$class.assignments `update`), except
 *                                  is_published on a QUIZ row, which a teacher
 *                                  flips with the rest of a quiz's schedule
 *                                  (TEACHER_ASSIGNMENT_FIELDS).
 *   - module_id (move):            OWNER only on REPO and FORM rows
 *                                  (admin.$class.modules `moveAssignment` →
 *                                  requireClassroomAdmin →
 *                                  assignment.moveToModule, the drag between
 *                                  module cards). Refused on a QUIZ row for
 *                                  every role: a quiz moves with quiz_update
 *                                  module_id, as it does in the quiz form.
 * The tool declares ['OWNER','TEACHER'] and enforces the OWNER-only fields
 * in-handler, per assignment type (ownerOnlyAssignmentFields), so the
 * assignment is loaded before the role check.
 *
 * Any assignment type can be updated (REPO, QUIZ, FORM), so the target is
 * resolved through its module (loadCourseworkAssignmentInClassroom), not its
 * repository. That matches the owner's web edit form (updateInClassroom) and
 * the calendar's deadline move, which both resolve through the module. The one
 * route that does not is the TEACHER's grades_released flip: it resolves
 * through the repository, so a quiz or form assignment is out of a teacher's
 * reach there, and grades_released on one is OWNER only here.
 *
 * Release into student repos: on a REPO row, an update that sets is_published
 * true or moves release_at (and does not unpublish) runs
 * openAssignmentInExistingRepos (@classmoji/tasks/assignment-release), the one
 * operation the web's module-card Publish and edit form run too: once the
 * assignment is released (releasedToRepos) and its repository published, every
 * existing student/team repo without its submission row gets one (and the
 * issue, in ISSUE mode), and the assignment is marked published. It creates no
 * missing repo (repo_sync / web Sync) and never publishes the repository (repo_publish).
 * assignment_create runs it when the assignment is created published.
 *
 * Backbone: ClassmojiService.assignment.updateWithPrevious (what `update`
 * runs) — the NOTIFYING path, which on a QUIZ row also writes the quiz's own
 * copy of its due date, weight and status in the same transaction (fires
 * ASSIGNMENT_DUE_DATE_CHANGED on deadline change), and answers the values it
 * replaced, read under the row's lock, so the audit row names only the fields
 * that changed, with their old values (`previous`), and none is written when
 * nothing did. grades_released is part of that one write (ASSIGNMENT_GRADED
 * on a false→true flip), so an update is never half applied; its row is
 * assignment.recordGradesReleased's, built from the same previous and updated
 * values, the row the web's release (assignment.setGradesReleased) writes.
 * email_students false (only with grades_released true, so under that field's
 * tiers) makes the release's ASSIGNMENT_GRADED notice bell-only, as the web's
 * "Release without emailing" does; the row then carries email_students: false.
 * Any other notice of the same write (a moved deadline) still emails.
 * Never assignment.releaseGrades, which is the same DB write with the
 * notification silently skipped (plan §5.2 gap 7).
 * updateInClassroom (the web path for the date fields) runs the same
 * notifyAfterUpdate, which ignores grader_deadline and release_at: neither
 * schedules anything in the service (the release above is the caller's
 * step, after the write). release_at is also read by the hourly
 * release cron (findReadyForRelease), the repo-provisioning filter, and the
 * student "locked" view; a null release_at is never auto-released.
 *
 * The move is NOT a column write. `Assignment.position` orders a module's
 * assignments, so module_id goes through assignment.moveToModuleEnd: one
 * transaction that puts the assignment at the end of the target and closes the
 * gap left in the source, with both modules locked so parallel moves into one
 * module do not collide (the drag's moveToModule needs the caller's full
 * ordering, which an agent does not hold). Nothing else about the assignment
 * changes (weight, deadlines, grades and submissions travel with it) and nobody
 * is notified.
 *
 * The move and the field edits are two writes, each audited as soon as it
 * lands, so a failure in the second never leaves the first unrecorded.
 *
 * feedback_place (where a REPO assignment's feedback reaches the student:
 * IN_APP, the teaching team's text in Classmoji, or ISSUE, the submission's
 * issue) is OWNER only, as on the web's assignment form, and follows the one
 * rule of @classmoji/utils (`feedbackPlaceRefusal`): refused on a QUIZ or FORM
 * row for every role, before the role check (they have no feedback place);
 * ISSUE refused unless the assignment is submitted by closing an issue, after
 * the role check (so a teacher is told the field is the owner's, whatever the
 * row's mode). The service applies the same rule again under the row's lock
 * (`FeedbackPlaceError`). It rides the ASSIGNMENT row's `fields`, `values` and
 * `previous` like any column, including when the service changed it itself.
 * Changing it never deletes a stored feedback text.
 */

import { ClassmojiService } from '@classmoji/services';
import {
  FEEDBACK_PLACES_OFFERED,
  feedbackPlaceRefusal,
  ownerOnlyAssignmentFields,
  type FeedbackPlaceRefusal,
  type OfferedFeedbackPlace,
} from '@classmoji/utils';
import {
  openAssignmentInExistingRepos,
  type OpenAssignmentSkipReason,
} from '@classmoji/tasks/assignment-release';
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { z } from 'zod';
import { isoDateTime, uuidString } from '@classmoji/utils/zod-formats';
import { reportError } from '@classmoji/utils/error-report';
import { ToolError } from '../mcp/errors.ts';
import { linksFor } from '../links.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import {
  assertRowInClassroom,
  holdsRole,
  loadAssignmentInClassroom,
  loadCourseworkAssignmentInClassroom,
  loadRepositoryInClassroom,
  ok,
  OWNER_ONLY,
  OWNER_TEACHER,
  noteServiceAudit,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  writeAudit,
} from './shared.ts';

/** The columns assignment_update's own row records (grades_released has the service's row). */
type AssignmentUpdateField =
  | 'title'
  | 'is_published'
  | 'student_deadline'
  | 'weight'
  | 'grader_deadline'
  | 'release_at'
  | 'closes_at'
  | 'tokens_per_hour'
  | 'feedback_place'
  | 'description';

/** A stored value as an audit row records it: dates as ISO strings, absent as null. */
const recordedValue = (value: unknown): string | number | boolean | null =>
  value instanceof Date
    ? value.toISOString()
    : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? value
      : null;

/** Whether two stored values are the same (dates by their time). */
const sameValue = (a: unknown, b: unknown): boolean =>
  a instanceof Date || b instanceof Date
    ? a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    : (a ?? null) === (b ?? null);

/** What putting an assignment into the existing student repos did, for the response. */
interface ReleaseOutcome {
  opened_in_repos: number;
  release_note?: string;
  /** The run was refused by Trigger.dev; the write before it stands. */
  failed?: true;
}

/**
 * Put a REPO assignment into the student repos that already exist (see the
 * header). Called after the write succeeded: a trigger failure is reported in
 * the outcome, never thrown, so the tool does not fail on a write that landed.
 */
async function releaseIntoRepos(
  classroomId: string,
  assignmentId: string,
  isPublished: boolean,
  releaseAt: Date | string | null
): Promise<ReleaseOutcome> {
  try {
    const { queued, reason } = await openAssignmentInExistingRepos({ classroomId, assignmentId });
    if (queued > 0 || !reason) return { opened_in_repos: queued };
    return { opened_in_repos: 0, release_note: releaseNote(reason, isPublished, releaseAt) };
  } catch (error) {
    console.error('[mcp] opening an assignment in student repos failed:', error);
    reportError(error, {
      surface: 'mcp.trigger.open_assignment_in_repos',
      tags: { assignment_id: assignmentId },
    });
    return {
      opened_in_repos: 0,
      failed: true,
      release_note:
        'Saved, but it could not be added to student repositories. Retry with assignment_update ' +
        'is_published true, or run repo_sync on its repository.',
    };
  }
}

function releaseNote(
  reason: OpenAssignmentSkipReason,
  isPublished: boolean,
  releaseAt: Date | string | null
): string {
  switch (reason) {
    case 'repo_unpublished':
      return (
        'Not in student repositories: its repository is not published. repo_publish creates ' +
        'them with every released assignment.'
      );
    case 'not_released':
      return isPublished
        ? 'Not in student repositories yet: release_at is in the future. It opens within the ' +
            'hour of release_at (student repositories are created then if none exist yet); ' +
            'until then students see it as scheduled.'
        : releaseAt == null
          ? 'Not in student repositories: it is an undated draft. Set is_published true to release it.'
          : 'Not in student repositories yet: release_at is in the future. It is released within the hour of it.';
    case 'none_missing':
      return 'No existing student repository is missing it.';
    default:
      return 'Nothing to add to student repositories for this assignment.';
  }
}

/** Why a feedback place is refused, as the tools say it (`feedbackPlaceRefusal`). */
function feedbackPlaceMessage(reason: FeedbackPlaceRefusal): string {
  switch (reason) {
    case 'not_repo':
      return 'feedback_place is for repo assignments: a quiz or form assignment has none';
    case 'issue_needs_issue_mode':
      return (
        'feedback_place ISSUE needs submission_mode ISSUE: a push-mode assignment has no ' +
        'issue to give feedback on'
      );
    default:
      return `feedback_place must be one of: ${FEEDBACK_PLACES_OFFERED.join(', ')}`;
  }
}

/** The service's refusal of a feedback place (`FeedbackPlaceError`), as invalid_params. */
function feedbackPlaceError(error: unknown): ToolError | null {
  if ((error as { name?: string } | null)?.name !== 'FeedbackPlaceError') return null;
  return new ToolError(
    'invalid_params',
    feedbackPlaceMessage((error as { reason: FeedbackPlaceRefusal }).reason)
  );
}

/** Prisma unique-violation (P2002) — Assignment is @@unique([repository_id, title]). */
function isUniqueTitleViolation(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: string }).code === 'P2002';
}

interface AssignmentUpdateArgs {
  classroom: string;
  assignment_id: string;
  title?: string;
  is_published?: boolean;
  student_deadline?: string;
  weight?: number;
  grades_released?: boolean;
  email_students?: boolean;
  grader_deadline?: string | null;
  release_at?: string | null;
  closes_at?: string | null;
  tokens_per_hour?: number | null;
  description?: string;
  module_id?: string;
  feedback_place?: OfferedFeedbackPlace;
  instructions_page_id?: string | null;
}

/**
 * Translate moveToModuleEnd's generic Errors. It re-checks both rows inside its
 * transaction, so a module or assignment deleted since the handler's own
 * checks gets the uniform not_found; an assignment another caller moved
 * somewhere else in the same instant is a retry.
 */
function translateMoveError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message === 'Module not found in classroom') throw scopedNotFound('Module');
    if (error.message === 'Assignment not found in classroom') throw scopedNotFound('Assignment');
    if (error.message === 'Assignment moved concurrently') {
      throw new ToolError(
        'internal',
        'The assignment was moved by another request at the same time. Check list_modules and retry.'
      );
    }
  }
  throw error;
}

export const assignmentUpdateTool: ToolDefinition<AssignmentUpdateArgs> = {
  name: 'assignment_update',
  annotations: { destructive: false, openWorld: true },
  title: 'Update an assignment',
  description:
    'Updates an assignment (a due-dated, gradeable unit of a module): title, is_published, ' +
    'student_deadline, weight, grades_released, grader_deadline, release_at, closes_at, ' +
    'tokens_per_hour, feedback_place, description, instructions_page_id or module_id. ' +
    'Owners can update all; teachers only ' +
    'grades_released and student_deadline, and on a quiz assignment student_deadline, weight, ' +
    'release_at, closes_at, tokens_per_hour and is_published. title is unique per repository. ' +
    'Publishing a repo assignment, or moving its release_at, adds it to existing student ' +
    'repositories once released and its repository is published (an issue each in ISSUE ' +
    'mode); opened_in_repos counts them, release_note says why none. Releasing grades ' +
    'notifies graded students (bell and email; email_students false: no email); moving the ' +
    'student deadline notifies affected students. ' +
    'release_at: when a repo assignment opens in ' +
    'student repos (checked hourly) or a published quiz opens. ' +
    'closes_at (quiz only) stops new attempts. grades_released is refused on a quiz (its ' +
    'score shows at once); null clears grader_deadline, release_at or closes_at.\n' +
    'module_id MOVES the assignment to the end of another module (see list_modules; ' +
    'module_reorder sets the order): an assignment belongs to exactly one module. A quiz ' +
    'moves with quiz_update module_id. Only the module changes; weight, deadlines, grades and ' +
    'submissions travel with it and nobody is notified. Moving into an unpublished module ' +
    'hides it from students until that module is published.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    assignment_id: uuidString().describe('Assignment id'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('New title (unique per repository). Owner only'),
    is_published: z
      .boolean()
      .optional()
      .describe(
        'Publish (true) or unpublish (false) the assignment. Owner only, or a teacher on a quiz'
      ),
    student_deadline: isoDateTime()
      .optional()
      .describe('New student deadline (ISO 8601, e.g. 2026-07-20T23:59:00-04:00)'),
    // 0 is a real weight: a practice quiz or an ungraded check-in.
    weight: z.number().nonnegative().max(10000).optional().describe('Grading weight'),
    grades_released: z
      .boolean()
      .optional()
      .describe('Whether grades for this assignment are visible to students'),
    email_students: z
      .boolean()
      .optional()
      .describe(
        'Only with grades_released true. false: graded students get the in-app notice but no ' +
          'email. Default true. Other notices (a moved deadline) still email'
      ),
    // Nullable, unlike on assignment_create: the web edit form clears either
    // date by sending null (AssignmentFormModal toIso → updateInClassroom).
    grader_deadline: isoDateTime()
      .nullable()
      .optional()
      .describe('Grader due date (ISO 8601); null clears it. Owner only'),
    release_at: isoDateTime()
      .nullable()
      .optional()
      .describe(
        'Auto-release date (ISO 8601); null clears it. Owner only, or a teacher on a quiz assignment'
      ),
    closes_at: isoDateTime()
      .nullable()
      .optional()
      .describe('Quiz only: no new attempt from then on (ISO 8601); null reopens it'),
    tokens_per_hour: z
      .number()
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Extension tokens per extension hour; null = the classroom's default_tokens_per_hour, 0 = no extensions"
      ),
    description: z
      .string()
      .max(10000)
      .optional()
      .describe(
        'The issue body in ISSUE mode (REPO mode opens no issue); empty string clears it. ' +
          'Reaches issues opened from then on, never ones already open; list_repos shows it. ' +
          'Owner only'
      ),
    module_id: uuidString()
      .optional()
      .describe(
        'Module to move the assignment into (see list_modules). Owner only; a quiz moves with quiz_update'
      ),
    feedback_place: z
      .enum(FEEDBACK_PLACES_OFFERED)
      .optional()
      .describe(
        "Repo assignments only: where students read feedback once grades are released. IN_APP: the teaching team's text in Classmoji (submission_feedback_update). ISSUE: the submission's issue, only when submission_mode is ISSUE. Owner only"
      ),
    instructions_page_id: uuidString()
      .nullable()
      .optional()
      .describe(
        "Repo and hand-in (submission) assignments only: pins a linked page (must already be " +
          "linked) as this assignment's instructions page. null clears the pin, falling back to " +
          'the first linked page. Owner only'
      ),
  },
  handler: async (args, ctx) => {
    const updates: Prisma.AssignmentUpdateInput = {};
    // The new value of each changed field for the audit row, as the web
    // calendar's deadline move records its new_deadline. Dates as ISO strings,
    // cleared dates as null.
    const values: Record<string, string | number | boolean | null> = {};
    const toDate = (iso: string | null) => (iso === null ? null : new Date(iso));
    const setDate = (
      field: 'student_deadline' | 'grader_deadline' | 'release_at' | 'closes_at',
      iso: string | null
    ) => {
      const date = toDate(iso);
      updates[field] = date;
      values[field] = date?.toISOString() ?? null;
    };
    if (args.title !== undefined) updates.title = values.title = args.title;
    if (args.is_published !== undefined) {
      updates.is_published = values.is_published = args.is_published;
    }
    if (args.student_deadline !== undefined) setDate('student_deadline', args.student_deadline);
    if (args.weight !== undefined) updates.weight = values.weight = args.weight;
    if (args.grades_released !== undefined) updates.grades_released = args.grades_released;
    if (args.grader_deadline !== undefined) setDate('grader_deadline', args.grader_deadline);
    if (args.release_at !== undefined) setDate('release_at', args.release_at);
    if (args.closes_at !== undefined) setDate('closes_at', args.closes_at);
    if (args.tokens_per_hour !== undefined) {
      updates.tokens_per_hour = values.tokens_per_hour = args.tokens_per_hour;
    }
    // Up to 10,000 characters: the audit row records lengths, never the text.
    if (args.description !== undefined) updates.description = args.description;
    if (args.feedback_place !== undefined) {
      updates.feedback_place = values.feedback_place = args.feedback_place;
    }
    // Not a column: it says whether this call's release emails the students,
    // so it goes with a release and nothing else.
    if (args.email_students !== undefined && args.grades_released !== true) {
      throw new ToolError(
        'invalid_params',
        'email_students applies to a grades release: pass it with grades_released true'
      );
    }

    // What the caller asked to change, for the empty check and the role tier.
    // module_id and instructions_page_id are not column writes (see the
    // header), so they are counted here beside `updates` rather than inside it.
    const requested = [
      ...Object.keys(updates),
      ...(args.module_id !== undefined ? ['module_id'] : []),
      ...(args.instructions_page_id !== undefined ? ['instructions_page_id'] : []),
    ];
    if (requested.length === 0) {
      throw new ToolError(
        'invalid_params',
        'Provide at least one of: title, is_published, student_deadline, weight, ' +
          'grades_released, grader_deadline, release_at, closes_at, tokens_per_hour, module_id, ' +
          'feedback_place, description, instructions_page_id'
      );
    }

    // The per-field tier depends on the assignment's type, so the row is
    // loaded (S1) first; still nothing is written before the check.
    const classroom = requireClassroomCtx(ctx);
    const assignment = await loadCourseworkAssignmentInClassroom(args.assignment_id, ctx);

    // Fields that do not apply to this type, refused for every role before
    // the role check: a quiz's score shows as soon as an attempt completes, and
    // only a quiz has a close date (repos ignore one; a form closes through
    // form_update).
    if (assignment.type === 'QUIZ' && args.grades_released !== undefined) {
      throw new ToolError(
        'invalid_params',
        'A quiz shows its score as soon as an attempt completes: grades_released does not apply'
      );
    }
    // A quiz and its assignment move together, through the quiz.
    if (assignment.type === 'QUIZ' && args.module_id !== undefined) {
      throw new ToolError(
        'invalid_params',
        'A quiz is moved to another module with quiz_update module_id, not assignment_update'
      );
    }
    if (assignment.type !== 'QUIZ' && args.closes_at !== undefined) {
      throw new ToolError(
        'invalid_params',
        assignment.type === 'REPO'
          ? 'closes_at is for quiz assignments: repos ignore a close date'
          : 'closes_at is for quiz assignments: a form closes with form_update closes_at'
      );
    }
    // Only a repo assignment has a feedback place.
    if (assignment.type !== 'REPO' && args.feedback_place !== undefined) {
      throw new ToolError('invalid_params', feedbackPlaceMessage('not_repo'));
    }
    // Only REPO and SUBMISSION assignments have an instructions page
    // (student.$class.assignments_.$id and student.$class.handins.$id); QUIZ
    // and FORM keep their own dedicated screens untouched.
    if (
      assignment.type !== 'REPO' &&
      assignment.type !== 'SUBMISSION' &&
      args.instructions_page_id !== undefined
    ) {
      throw new ToolError(
        'invalid_params',
        'instructions_page_id is for repo and hand-in (submission) assignments only'
      );
    }

    // Per-field tier: OWNER-only fields for this type need an OWNER membership
    // (checked via holdsRole so a multi-role OWNER whose gate resolved as
    // TEACHER passes). The web's teacher-tier grades_released route resolves
    // through the repository, so it never reaches a quiz or form assignment:
    // grades_released there is OWNER only too, and gets its own message.
    const ownerOnlyFields = ownerOnlyAssignmentFields(assignment.type, requested);
    const gradesReleasedOffRepo = args.grades_released !== undefined && assignment.type === 'FORM';
    if (
      (ownerOnlyFields.length > 0 || gradesReleasedOffRepo) &&
      !(await holdsRole(ctx, ['OWNER']))
    ) {
      throw new ToolError(
        'forbidden',
        gradesReleasedOffRepo
          ? 'Only the classroom owner can update grades_released on a form assignment'
          : `Only the classroom owner can update: ${ownerOnlyFields.join(', ')}`,
        'INSUFFICIENT_ROLE'
      );
    }

    // The place against the row's own submission mode (the one rule), before
    // anything is written; the service checks it again under the row's lock.
    if (args.feedback_place !== undefined) {
      const reason = feedbackPlaceRefusal({
        type: assignment.type,
        submissionMode: assignment.submission_mode,
        place: args.feedback_place,
      });
      if (reason) throw new ToolError('invalid_params', feedbackPlaceMessage(reason));
    }

    // S1 for the move target, resolved before anything is written: the module
    // has to be in this classroom, and a foreign or unknown one gets the same
    // not_found. Naming the module the assignment is already in is not a move.
    let module = { id: assignment.module.id, title: assignment.module.title };
    let movedFromModuleId: string | null = null;
    if (args.module_id !== undefined && args.module_id !== assignment.module_id) {
      const target = await ClassmojiService.module.findById(args.module_id);
      assertRowInClassroom(target, target?.classroom_id, ctx, 'Module');
      let result;
      try {
        result = await ClassmojiService.assignment.moveToModuleEnd(
          assignment.id,
          target.id,
          classroom.classroomId
        );
      } catch (error) {
        translateMoveError(error);
      }
      module = { id: target.id, title: target.title };
      // `moved` is false when another call put it there first: this one wrote
      // nothing, so it records nothing.
      if (result.moved) {
        movedFromModuleId = result.fromModuleId;
        const moveValues = { module_id: target.id };
        await writeAudit(ctx, {
          resource_type: 'ASSIGNMENT',
          resource_id: assignment.id,
          action: 'UPDATE',
          data: {
            tool: 'assignment_update',
            fields: ['module_id'],
            values: moveValues,
            from_module_id: movedFromModuleId,
            value: JSON.stringify({ ...moveValues, from_module_id: movedFromModuleId }),
          },
        });
      }
    }

    // Pinned independently of the generic column write below (not a column
    // itself — see the header): which already-linked page is this repo
    // assignment's instructions page. `pinInstructionsPage` validates
    // membership itself (must be one of the assignment's own linked pages).
    if (args.instructions_page_id !== undefined) {
      try {
        await ClassmojiService.assignment.pinInstructionsPage(
          assignment.id,
          args.instructions_page_id
        );
      } catch (error) {
        throw new ToolError(
          'invalid_params',
          error instanceof Error ? error.message : String(error)
        );
      }
      await writeAudit(ctx, {
        resource_type: 'ASSIGNMENT',
        resource_id: assignment.id,
        action: 'UPDATE',
        data: {
          tool: 'assignment_update',
          fields: ['instructions_page_id'],
          values: { instructions_page_id: args.instructions_page_id },
          value: JSON.stringify({ instructions_page_id: args.instructions_page_id }),
        },
      });
    }

    // One write for every field, grades_released included, so the update is
    // never half applied. grades_released is recorded through
    // assignment.recordGradesReleased, from this write's previous and updated
    // values: the row the web's release writes. The other fields are this
    // tool's row.
    const columns = Object.keys(updates).filter(
      // The description is compared on its own below: its row records lengths, never the text.
      (field): field is AssignmentUpdateField =>
        field !== 'grades_released' && field !== 'description'
    );
    let updated: Pick<
      typeof assignment,
      | 'id'
      | 'title'
      | 'is_published'
      | 'student_deadline'
      | 'weight'
      | 'grades_released'
      | 'grader_deadline'
      | 'release_at'
      | 'closes_at'
      | 'tokens_per_hour'
      | 'feedback_place'
      | 'description'
    > = assignment;
    let release: ReleaseOutcome | null = null;
    if (Object.keys(updates).length > 0) {
      let previous: Awaited<
        ReturnType<typeof ClassmojiService.assignment.updateWithPrevious>
      >['previous'];
      try {
        ({ previous, updated } = await ClassmojiService.assignment.updateWithPrevious(
          assignment.id,
          updates,
          { emailGradedStudents: args.email_students !== false }
        ));
      } catch (error) {
        if (args.title !== undefined && isUniqueTitleViolation(error)) {
          throw new ToolError(
            'invalid_params',
            'An assignment with this title already exists in this repository.'
          );
        }
        throw feedbackPlaceError(error) ?? error;
      }
      // The service moves the place itself when the mode leaves ISSUE (a
      // reset): recorded like a place this call sent.
      if (
        !columns.includes('feedback_place') &&
        previous &&
        previous.feedback_place !== updated.feedback_place
      ) {
        columns.push('feedback_place');
        values.feedback_place = updated.feedback_place;
      }
      // The fields this write changed, from the values it replaced (read under
      // the row's lock): their new values, and the old ones beside them.
      const fields = columns.filter(
        field =>
          !sameValue(
            (previous as Record<string, unknown> | null)?.[field],
            (updated as Record<string, unknown>)[field]
          )
      );
      const previousValues: Record<string, string | number | boolean | null> = {};
      for (const field of fields) {
        previousValues[field] = recordedValue(
          (previous as Record<string, unknown> | null)?.[field]
        );
      }
      // The description, up to 10,000 characters of an owner's text: the row
      // says it changed and records both lengths, never either text.
      if (args.description !== undefined && previous?.description !== updated.description) {
        fields.push('description');
        values.description_length = updated.description?.length ?? 0;
        previousValues.description_length = previous?.description?.length ?? null;
      }
      // Published, or the release date moved: put it into the student repos
      // that exist (see the header). Never on an unpublish: a past release_at
      // would re-open and re-publish it at once.
      if (
        assignment.type === 'REPO' &&
        args.is_published !== false &&
        (args.is_published === true || args.release_at !== undefined)
      ) {
        release = await releaseIntoRepos(
          classroom.classroomId,
          assignment.id,
          updated.is_published,
          updated.release_at ?? null
        );
        // A released draft is published by it, and the audit row says so.
        if (release.opened_in_repos > 0 && !updated.is_published) {
          updated = { ...updated, is_published: true };
          values.is_published = true;
          if (!fields.includes('is_published')) {
            fields.push('is_published');
            previousValues.is_published = false;
          }
        }
      }
      const changedValues = Object.fromEntries(
        fields.map(field =>
          field === 'description'
            ? ['description_length', values.description_length ?? null]
            : [field, values[field] ?? null]
        )
      );
      // Only a write that changed something, or queued the assignment into
      // repos, is a row: the same values again change nothing.
      if (fields.length > 0 || (release?.opened_in_repos ?? 0) > 0) {
        await writeAudit(ctx, {
          resource_type: 'ASSIGNMENT',
          resource_id: assignment.id,
          action: 'UPDATE',
          // `value`: a digest of what was written, to tell edits apart in the log.
          data: {
            tool: 'assignment_update',
            fields,
            values: changedValues,
            value: JSON.stringify(changedValues),
            previous: previousValues,
            ...(release
              ? {
                  opened_in_repos: release.opened_in_repos,
                  ...(release.failed ? { open_in_repos_failed: true } : {}),
                }
              : {}),
          },
        });
      }
      if (args.grades_released !== undefined) {
        const released = await ClassmojiService.assignment.recordGradesReleased({
          assignmentId: assignment.id,
          classroomId: classroom.classroomId,
          previous,
          updated,
          emailStudents: args.email_students !== false,
          actor: serviceActor(ctx, 'assignment_update'),
        });
        noteServiceAudit(ctx, released.audit);
      }
    }

    return ok({
      success: true,
      assignment: {
        id: updated.id,
        title: updated.title,
        url: linksFor(ctx).assignment({
          id: updated.id,
          type: assignment.type,
          quizId: assignment.quiz?.id,
        }),
        is_published: updated.is_published,
        module_id: module.id,
        module_title: module.title,
        student_deadline: updated.student_deadline?.toISOString() ?? null,
        weight: updated.weight,
        grades_released: updated.grades_released,
        grader_deadline: updated.grader_deadline?.toISOString() ?? null,
        release_at: updated.release_at?.toISOString() ?? null,
        ...(assignment.type === 'QUIZ'
          ? { closes_at: updated.closes_at?.toISOString() ?? null }
          : {}),
        tokens_per_hour: updated.tokens_per_hour,
        ...(assignment.type === 'REPO' ? { feedback_place: updated.feedback_place } : {}),
        description: updated.description,
      },
      ...(movedFromModuleId ? { moved_from_module_id: movedFromModuleId } : {}),
      ...(release
        ? {
            opened_in_repos: release.opened_in_repos,
            ...(release.release_note ? { release_note: release.release_note } : {}),
          }
        : {}),
    });
  },
};

/**
 * assignment_create, type SUBMISSION: a file upload assignment. No repository,
 * submission mode or feedback place; the service checks the module and the
 * team set against the classroom (`createInClassroom`).
 */
async function createFileUploadAssignment(args: AssignmentCreateArgs, ctx: ToolContext) {
  for (const field of ['repository_id', 'submission_mode', 'feedback_place'] as const) {
    if (args[field] !== undefined) {
      throw new ToolError(
        'invalid_params',
        `${field} is for a REPO assignment: a file upload assignment (type SUBMISSION) takes none.`
      );
    }
  }
  // S1: the module is of this classroom, or the uniform not_found (recorded).
  const classroom = requireClassroomCtx(ctx);
  const module = await ClassmojiService.module.findById(args.module_id);
  assertRowInClassroom(module, module?.classroom_id, ctx, 'Module');

  let created;
  try {
    created = await ClassmojiService.assignment.createInClassroom(classroom.classroomId, {
      module_id: module.id,
      type: 'SUBMISSION',
      ...(args.team_tag_id !== undefined ? { team_tag_id: args.team_tag_id } : {}),
      title: args.title,
      ...(args.weight !== undefined ? { weight: args.weight } : {}),
      ...(args.is_extra_credit !== undefined ? { is_extra_credit: args.is_extra_credit } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.student_deadline !== undefined
        ? { student_deadline: new Date(args.student_deadline) }
        : {}),
      ...(args.grader_deadline !== undefined
        ? { grader_deadline: new Date(args.grader_deadline) }
        : {}),
      ...(args.tokens_per_hour !== undefined ? { tokens_per_hour: args.tokens_per_hour } : {}),
      ...(args.release_at !== undefined ? { release_at: new Date(args.release_at) } : {}),
      ...(args.is_published !== undefined ? { is_published: args.is_published } : {}),
    });
  } catch (error) {
    if (error instanceof ClassmojiService.assignment.TeamAssignmentError) {
      // A tag of another classroom answers as a missing one.
      throw new ToolError('invalid_params', 'team_tag_id: team set not found (see list_tags).');
    }
    throw error;
  }

  await writeAudit(ctx, {
    resource_type: 'ASSIGNMENT',
    resource_id: created.id,
    action: 'CREATE',
    data: {
      tool: 'assignment_create',
      type: 'SUBMISSION',
      title: args.title,
      ...(created.team_tag_id ? { team_tag_id: created.team_tag_id } : {}),
    },
  });

  return ok({
    success: true,
    assignment: {
      id: created.id,
      title: created.title,
      url: linksFor(ctx).assignment({ id: created.id, type: created.type }),
      module_id: created.module_id,
      type: created.type,
      team_tag_id: created.team_tag_id,
      weight: created.weight,
      is_extra_credit: created.is_extra_credit,
      is_published: created.is_published,
      student_deadline: created.student_deadline?.toISOString() ?? null,
    },
  });
}

interface AssignmentCreateArgs {
  classroom: string;
  module_id: string;
  type?: 'REPO' | 'SUBMISSION';
  repository_id?: string;
  team_tag_id?: string;
  submission_mode?: 'ISSUE' | 'REPO';
  title: string;
  weight?: number;
  is_extra_credit?: boolean;
  description?: string;
  student_deadline?: string;
  grader_deadline?: string;
  tokens_per_hour?: number | null;
  release_at?: string;
  is_published?: boolean;
  feedback_place?: OfferedFeedbackPlace;
}

export const assignmentCreateTool: ToolDefinition<AssignmentCreateArgs> = {
  name: 'assignment_create',
  annotations: { destructive: false, openWorld: true },
  title: 'Create an assignment',
  description:
    'Creates an assignment (due-dated, gradeable) in a module. type SUBMISSION is a file ' +
    'upload assignment: students submit files and/or notes in Classmoji (no repository; ' +
    'works in every classroom, also where students need no git account), each on their own ' +
    'or, with team_tag_id (a team set, see list_tags; fixed at creation), one submission per ' +
    'team; read and grade them with handins_list. type REPO (default) submits through an ' +
    'existing repository (repository_id, see list_repos). submission_mode REPO (default): the last push to the ' +
    'student repo before the deadline is the submission, no issue is opened. ISSUE: Classmoji opens an issue (Github or Gitlab) in each ' +
    'student repo and closing it submits. Owner only. Created as a draft unless is_published ' +
    'is set. Created published (and released) in a published repo, it is added to the existing ' +
    'student repositories (an issue each in ISSUE mode); opened_in_repos counts them, ' +
    'release_note says why none. Student repositories are created by repo_publish with every ' +
    'released assignment, or here when the repo is published and has none yet because this is ' +
    'its first released assignment. A draft goes out when published, or within the hour of ' +
    'its release_at. feedback_place: where students read feedback once grades are released, ' +
    'IN_APP (default, the text submission_feedback_update writes) or ISSUE (ISSUE mode only).',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    module_id: uuidString().describe('Module the assignment belongs to (see list_modules)'),
    type: z
      .enum(['REPO', 'SUBMISSION'])
      .optional()
      .describe(
        'REPO (default): submitted through a repository. SUBMISSION: a file upload assignment, submitted in Classmoji'
      ),
    repository_id: uuidString()
      .optional()
      .describe('REPO only, required: the repository students submit through (see list_repos)'),
    team_tag_id: uuidString()
      .optional()
      .describe(
        'SUBMISSION only: the team set (tag id in list_tags) whose teams submit together. Left out: each student submits their own. Cannot be changed later'
      ),
    submission_mode: z
      .enum(['ISSUE', 'REPO'])
      .optional()
      .describe(
        'REPO (default): a push submits. ISSUE: closing the assignment issue (Github or Gitlab) submits.'
      ),
    title: z
      .string()
      .min(1)
      .max(200)
      .describe('Assignment title (a REPO one: unique per repository)'),
    // 0 is a real weight: an ungraded check-in.
    weight: z.number().nonnegative().max(10000).optional().describe('Grading weight (default 100)'),
    is_extra_credit: z
      .boolean()
      .optional()
      .describe('Extra credit: adds to the course grade without adding to its denominator'),
    description: z.string().max(10000).optional(),
    student_deadline: isoDateTime()
      .optional()
      .describe('Student due date (ISO 8601, e.g. 2026-07-20T23:59:00-04:00)'),
    grader_deadline: isoDateTime().optional().describe('Grader due date (ISO 8601)'),
    tokens_per_hour: z
      .number()
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Extension token cost per extension hour; omit or null to use the classroom's default_tokens_per_hour, 0 = no extensions"
      ),
    release_at: isoDateTime().optional().describe('Auto-release date (ISO 8601)'),
    is_published: z.boolean().optional().describe('Publish immediately (default false = draft)'),
    feedback_place: z
      .enum(FEEDBACK_PLACES_OFFERED)
      .optional()
      .describe(
        "Where students read feedback once grades are released. IN_APP (default): the teaching team's text in Classmoji (submission_feedback_update). ISSUE: the submission's issue, only with submission_mode ISSUE"
      ),
  },
  handler: async (args, ctx) => {
    if (args.type === 'SUBMISSION') return createFileUploadAssignment(args, ctx);
    if (args.team_tag_id !== undefined) {
      throw new ToolError(
        'invalid_params',
        'team_tag_id is for a file upload assignment (type SUBMISSION) only.'
      );
    }
    if (!args.repository_id) {
      throw new ToolError(
        'invalid_params',
        'repository_id is required for a REPO assignment (see list_repos); a file upload ' +
          'assignment is type SUBMISSION.'
      );
    }
    const submissionMode = args.submission_mode ?? 'REPO';
    // The one rule, before anything is read or written: ISSUE needs issue
    // submission (this tool's own default is push). The service checks again.
    if (args.feedback_place !== undefined) {
      const reason = feedbackPlaceRefusal({
        type: 'REPO',
        submissionMode,
        place: args.feedback_place,
      });
      if (reason) throw new ToolError('invalid_params', feedbackPlaceMessage(reason));
    }

    // S1: the assignment row does not exist yet, so verify BOTH cross-record
    // references belong to this classroom: the module it lives in and the
    // repository it submits through. Never trust request input for scope.
    const classroom = requireClassroomCtx(ctx);
    const module = await ClassmojiService.module.findById(args.module_id);
    assertRowInClassroom(module, module?.classroom_id, ctx, 'Module');
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);

    // The tool creates REPO assignments only (quiz/form assignments are a
    // later phase).
    const data: Prisma.AssignmentUncheckedCreateInput = {
      module_id: module.id,
      type: 'REPO',
      submission_mode: submissionMode,
      // Left out: the column default (IN_APP).
      ...(args.feedback_place !== undefined ? { feedback_place: args.feedback_place } : {}),
      repository_id: repository.id,
      title: args.title,
      ...(args.weight !== undefined ? { weight: args.weight } : {}),
      ...(args.is_extra_credit !== undefined ? { is_extra_credit: args.is_extra_credit } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.student_deadline !== undefined
        ? { student_deadline: new Date(args.student_deadline) }
        : {}),
      ...(args.grader_deadline !== undefined
        ? { grader_deadline: new Date(args.grader_deadline) }
        : {}),
      ...(args.tokens_per_hour !== undefined ? { tokens_per_hour: args.tokens_per_hour } : {}),
      ...(args.release_at !== undefined ? { release_at: new Date(args.release_at) } : {}),
      ...(args.is_published !== undefined ? { is_published: args.is_published } : {}),
    };

    let created;
    try {
      created = await ClassmojiService.assignment.create(data);
    } catch (error) {
      if (isUniqueTitleViolation(error)) {
        throw new ToolError(
          'invalid_params',
          'An assignment with this title already exists in this repository.'
        );
      }
      throw feedbackPlaceError(error) ?? error;
    }

    // Created published: put it into the student repos that already exist
    // (see assignment_update's header), after the write and before the audit
    // row, which records how many it reached.
    const release = created.is_published
      ? await releaseIntoRepos(classroom.classroomId, created.id, true, created.release_at ?? null)
      : null;

    await writeAudit(ctx, {
      resource_type: 'ASSIGNMENT',
      resource_id: created.id,
      action: 'CREATE',
      data: {
        tool: 'assignment_create',
        repository_id: repository.id,
        title: args.title,
        submission_mode: submissionMode,
        feedback_place: created.feedback_place,
        ...(release
          ? {
              opened_in_repos: release.opened_in_repos,
              ...(release.failed ? { open_in_repos_failed: true } : {}),
            }
          : {}),
      },
    });

    return ok({
      success: true,
      assignment: {
        id: created.id,
        title: created.title,
        url: linksFor(ctx).assignment({ ...created, quizId: created.quiz_id }),
        module_id: created.module_id,
        type: created.type,
        submission_mode: created.submission_mode,
        feedback_place: created.feedback_place,
        repository_id: created.repository_id,
        weight: created.weight,
        is_extra_credit: created.is_extra_credit,
        is_published: created.is_published,
        student_deadline: created.student_deadline?.toISOString() ?? null,
      },
      ...(release
        ? {
            opened_in_repos: release.opened_in_repos,
            ...(release.release_note ? { release_note: release.release_note } : {}),
          }
        : {}),
    });
  },
};

interface AssignmentDeleteArgs {
  classroom: string;
  assignment_id: string;
}

export const assignmentDeleteTool: ToolDefinition<AssignmentDeleteArgs> = {
  name: 'assignment_delete',
  annotations: { destructive: true },
  title: 'Delete an assignment',
  description:
    'Permanently deletes an assignment. Owner only. THIS CANNOT BE UNDONE and cascades: it ' +
    'deletes every student/team submission for this assignment along with all their grades, ' +
    'feedback texts, grader assignments, regrade requests, token transactions, and analytics, plus its ' +
    'page/slide/calendar links. A file upload assignment goes with every submission handed in ' +
    'on it (their files, grades, feedback and comment threads). For an ISSUE-mode assignment it does NOT remove the issues on Github/Gitlab ' +
    'already created in student repos (they are orphaned), and it does NOT reconcile student ' +
    'token balances. A quiz assignment is refused: it goes with its quiz (quiz_delete), or ' +
    'moves with quiz_update module_id.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    assignment_id: uuidString().describe('Assignment id'),
  },
  handler: async (args, ctx) => {
    // A quiz's assignment is part of the quiz: refused by name, where the
    // classroom lists quizzes (elsewhere it is not found, like any row no read
    // surface shows).
    const record = await ClassmojiService.assignment.findById(args.assignment_id);
    if (
      record?.type === 'QUIZ' &&
      record.module?.classroom_id === requireClassroomCtx(ctx).classroomId
    ) {
      await loadCourseworkAssignmentInClassroom(args.assignment_id, ctx);
      throw new ToolError(
        'invalid_params',
        'A quiz’s assignment goes with the quiz: delete the quiz (quiz_delete), or move it to ' +
          'another module (quiz_update module_id).'
      );
    }
    // A file upload assignment has no repository: it is resolved through its
    // module. Every other type through its repository, as before.
    const assignment =
      record?.type === 'SUBMISSION'
        ? await loadCourseworkAssignmentInClassroom(args.assignment_id, ctx)
        : await loadAssignmentInClassroom(args.assignment_id, ctx);
    // Blast-radius count for the audit trail (findById includes the repo
    // submissions; a file upload assignment's hand-ins are counted).
    const submissionsDeleted =
      assignment.type === 'SUBMISSION'
        ? await getPrisma().assignmentSubmission.count({
            where: {
              assignment_id: assignment.id,
              classroom_id: requireClassroomCtx(ctx).classroomId,
            },
          })
        : (assignment.git_repo_assignments?.length ?? 0);

    await ClassmojiService.assignment.deleteById(assignment.id);

    await writeAudit(ctx, {
      resource_type: 'ASSIGNMENT',
      resource_id: assignment.id,
      action: 'DELETE',
      data: {
        tool: 'assignment_delete',
        title: assignment.title,
        submissions_deleted: submissionsDeleted,
      },
    });

    return ok({
      success: true,
      deleted_assignment_id: assignment.id,
      submissions_deleted: submissionsDeleted,
    });
  },
};
