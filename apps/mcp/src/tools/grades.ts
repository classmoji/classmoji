/**
 * Grading tools — grade_add / grade_remove / grade_remove_all.
 *
 * Mirrors apps/webapp/app/routes/api.gitRepoAssignment.$class (addGrade /
 * removeGrade): teaching-team INCLUDING TEACHER (['OWNER','TEACHER','ASSISTANT']).
 * grade_remove_all has no web route; per plan §6 it is OWNER-only.
 *
 * ALL grade mutations route through the top-level HelperService orchestrators
 * (plan §5.1): addGradeToGitRepoAssignment handles dedup and token minting
 * from EmojiMapping.extra_tokens (per-team-member for GROUP repos);
 * removeGradeFromGitRepoAssignment reverses the tokens. Calling the bare
 * assignmentGrade.addGrade/removeGrade would strand the token economy.
 *
 * Both refuse outright (OpenRegradeGradingRefusedError, mapped to `forbidden`
 * below) while the submission's latest regrade request is IN_REVIEW: the
 * grades change only through that regrade's own resolution
 * (`regrade_resolve`'s `final_grades`), never through these tools.
 *
 * S1: the target GitRepoAssignment (and, for removals, the grade row) is
 * derived from the DB and verified against the authorized classroom before
 * any mutation. studentId/teamId (the token recipients) come from the DB
 * git_repo row — NEVER from the request.
 *
 * Audit: the HelperService functions write the row of each change they make,
 * for the actor the tool passes (`serviceActor`), the same row the web's
 * grading writes; the tools write none of their own and report a row that
 * could not be written through `noteServiceAudit`. A refusal for an open
 * regrade is audited by the registry (mcp/refusalAudit.ts), from the
 * `forbidden`/`open_regrade` ToolError mapOpenRegradeError throws.
 */

import { ClassmojiService, HelperService } from '@classmoji/services';
import { gitUsername } from '@classmoji/utils';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import {
  loadGitRepoAssignmentInClassroom,
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  submissionIdSchema,
  TEACHING_TEAM,
} from './shared.ts';

/**
 * A grade write refused because the submission has an open regrade request
 * (`OpenRegradeGradingRefusedError`, thrown by the HelperService gate; matched
 * by name rather than `instanceof`, as mapQuizGradeError does, so it still
 * matches an error a mocked service reconstructs structurally) as a tool
 * error: `forbidden`, carrying `refusal: 'open_regrade'` so the registry
 * audits it (mcp/refusalAudit.ts), not the generic `internal` an uncaught
 * throw would otherwise answer. Anything else rethrows unchanged.
 */
function mapOpenRegradeError(error: unknown): never {
  const e = error as { name?: unknown; message?: unknown } | null;
  if (e?.name === 'OpenRegradeGradingRefusedError') {
    const message = typeof e.message === 'string' ? e.message : 'Refused';
    throw new ToolError('forbidden', message, 'OPEN_REGRADE', undefined, {
      refusal: 'open_regrade',
    });
  }
  throw error;
}

interface GradeAddArgs {
  classroom: string;
  git_repo_assignment_id: string;
  emoji: string;
}

/**
 * S9: the emoji must be part of the classroom's grading scale. The web UI
 * constrains this by construction (the grade picker lists mapped emojis);
 * MCP validates explicitly so an AI caller cannot invent junk grades.
 */
async function assertEmojiInScale(classroomId: string, emoji: string): Promise<void> {
  const mappings = (await ClassmojiService.emojiMapping.findByClassroomId(
    classroomId,
    true
  )) as Array<{ emoji: string }>;
  if (!mappings.some(m => m.emoji === emoji)) {
    const valid = mappings.map(m => m.emoji).join(' ');
    throw new ToolError(
      'invalid_params',
      `'${emoji}' is not in this classroom's grading scale. Valid emojis: ${valid || '(none configured)'}`
    );
  }
}

export const gradeAddTool: ToolDefinition<GradeAddArgs> = {
  name: 'grade_add',
  annotations: { destructive: false },
  title: 'Add a grade',
  description:
    'Adds a grade to a submission (a GitRepoAssignment — one assignment on one student/team ' +
    "repo). Use a submission id from the grading queue. The value must be in the classroom's " +
    'grading scale: on an emoji scale, one of the configured emojis (a grader may stack several; ' +
    'the submission grade is their mean); on the numeric scale, a `score-N` emoji (score-0 … ' +
    "score-100), where the call replaces the caller's previous score on that submission (its " +
    "tokens reversed) and other graders' scores stay. Token rewards from the mapping are minted " +
    'automatically (per team member for group repos). Refused while the submission has an open ' +
    "(IN_REVIEW) regrade request: resolve it with regrade_resolve's final_grades instead.",
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    git_repo_assignment_id: submissionIdSchema().describe('Submission (GitRepoAssignment) id'),
    emoji: z.string().min(1).max(16).describe('Emoji grade (must be in the grading scale)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const gra = await loadGitRepoAssignmentInClassroom(args.git_repo_assignment_id, ctx);
    await assertEmojiInScale(classroom.classroomId, args.emoji);

    // What THIS call changed, read inside the grade transaction: a call that
    // found its grade already there (a repeat, or the second of two identical
    // calls racing on the submission lock) changed nothing, and the service
    // records only a change.
    let outcome: Awaited<ReturnType<typeof HelperService.addGradeToGitRepoAssignment>>;
    try {
      outcome = await HelperService.addGradeToGitRepoAssignment({
        classroom: { id: classroom.classroomId },
        gitRepoAssignment: { id: gra.id },
        // Grade as the authenticated caller — never a client-supplied graderId.
        graderId: ctx.viewer.userId,
        grade: args.emoji,
        studentId: gra.git_repo.student_id ?? undefined,
        teamId: gra.git_repo.team_id ?? undefined,
        actor: serviceActor(ctx, 'grade_add'),
      });
    } catch (error) {
      mapOpenRegradeError(error);
    }
    noteServiceAudit(ctx, outcome.audit);

    const grades = await ClassmojiService.assignmentGrade.findByAssignmentId(gra.id);
    // No new row: the grade was already there and stays.
    const deduplicated = outcome.created === null;
    return ok({
      success: true,
      git_repo_assignment_id: gra.id,
      deduplicated,
      grades: grades.map(g => ({ id: g.id, emoji: g.emoji, grader: gitUsername(g.grader) })),
    });
  },
};

interface GradeRemoveArgs {
  classroom: string;
  git_repo_assignment_id: string;
  grade_id: string;
}

export const gradeRemoveTool: ToolDefinition<GradeRemoveArgs> = {
  name: 'grade_remove',
  annotations: { destructive: true },
  title: 'Remove a grade',
  description:
    'Removes one emoji grade from a submission and reverses any token reward it minted. ' +
    "Get grade ids from grade_add's response or the grading views. Refused while the " +
    "submission has an open (IN_REVIEW) regrade request: resolve it with regrade_resolve's " +
    'final_grades instead.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    git_repo_assignment_id: submissionIdSchema().describe('Submission (GitRepoAssignment) id'),
    grade_id: uuidString().describe('AssignmentGrade id to remove'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const gra = await loadGitRepoAssignmentInClassroom(args.git_repo_assignment_id, ctx);

    // The grade must belong to the (classroom-verified) submission — same
    // derivation as the web route's removeGrade.
    const grade = await ClassmojiService.assignmentGrade.findById(args.grade_id);
    if (!grade || grade.git_repo_assignment_id !== gra.id) {
      throw scopedNotFound('Grade');
    }

    // `removed` is false when the grade was already gone (a concurrent
    // removal got there first): nothing changed, so nothing is audited.
    let outcome: Awaited<ReturnType<typeof HelperService.removeGradeFromGitRepoAssignment>>;
    try {
      outcome = await HelperService.removeGradeFromGitRepoAssignment({
        classroom: { id: classroom.classroomId },
        gitRepoAssignment: {
          id: gra.id,
          studentId: gra.git_repo.student_id ?? undefined,
          teamId: gra.git_repo.team_id ?? undefined,
        },
        grade,
        actor: serviceActor(ctx, 'grade_remove'),
      });
    } catch (error) {
      mapOpenRegradeError(error);
    }
    const { removed, audit } = outcome;
    noteServiceAudit(ctx, audit);

    return ok({
      success: true,
      removed: { id: grade.id, emoji: grade.emoji },
      already_removed: !removed,
    });
  },
};

interface GradeRemoveAllArgs {
  classroom: string;
  git_repo_assignment_id: string;
}

export const gradeRemoveAllTool: ToolDefinition<GradeRemoveAllArgs> = {
  name: 'grade_remove_all',
  annotations: { destructive: true },
  title: 'Remove all grades from a submission',
  description:
    'Removes every emoji grade from a submission and reverses their token rewards. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    git_repo_assignment_id: submissionIdSchema().describe('Submission (GitRepoAssignment) id'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const gra = await loadGitRepoAssignmentInClassroom(args.git_repo_assignment_id, ctx);

    // findByAssignmentId includes token_transaction — required by the
    // orchestrated removal to reverse tokens. A bare
    // assignmentGrade.removeAllGrades would delete rows but strand tokens.
    const grades = await ClassmojiService.assignmentGrade.findByAssignmentId(gra.id);
    const actor = serviceActor(ctx, 'grade_remove_all');
    let removedCount = 0;
    for (const grade of grades) {
      // U9: each real removal is audited as it lands (by the service, one row
      // per grade in grade_remove's shape), not once at the end — a mid-loop
      // failure still leaves every completed removal audited. A grade a
      // concurrent request already removed changed nothing here: not counted,
      // not audited.
      let outcome: Awaited<ReturnType<typeof HelperService.removeGradeFromGitRepoAssignment>>;
      try {
        outcome = await HelperService.removeGradeFromGitRepoAssignment({
          classroom: { id: classroom.classroomId },
          gitRepoAssignment: {
            id: gra.id,
            studentId: gra.git_repo.student_id ?? undefined,
            teamId: gra.git_repo.team_id ?? undefined,
          },
          grade,
          actor,
        });
      } catch (error) {
        mapOpenRegradeError(error);
      }
      noteServiceAudit(ctx, outcome.audit);
      if (outcome.removed) removedCount += 1;
    }

    return ok({ success: true, removed_count: removedCount });
  },
};
