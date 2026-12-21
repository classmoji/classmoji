/**
 * Regrade tools — regrade_create (student self) / regrade_resolve (teaching team).
 *
 * Phase 3 email parity: both web routes wrap these mutations in Trigger.dev
 * tasks whose onSuccess hooks send the emails (grader "action required" on
 * create, student "resolved" on resolve). Per the locked gap policy — where a
 * task is already the orchestrator, MCP triggers the task exactly as the
 * routes do — these tools now fire the SAME tasks with the SAME re-derived
 * payloads (string-id `tasks.trigger`, the routes' idiom) and wait for the
 * run like the routes' waitForRunCompletion. Extracting the email into
 * packages/services instead would invert the dependency graph
 * (packages/tasks already imports @classmoji/services), so task-triggering is
 * the structurally cleaner parity path.
 *
 * regrade_create mirrors apps/webapp/app/routes/student.$class.regrade-requests.new:
 * requireStudentAccess (STUDENT only) + the action's IDOR check — the target
 * submission's git_repo.student_id must equal the authenticated user (derived
 * from the DB, never the request). Note: the web action rejects TEAM-owned
 * submissions (student_id is null on a team repo), even though its loader
 * lists team assignments in the dropdown — MCP mirrors the action. The
 * `previous_grade` String[] snapshot is built HERE from the submission's
 * current grades, exactly as the route builds it (plan §5.1). The task's run
 * is regradeRequest.create (fires the in-app grader notifications, and writes
 * the REGRADE_REQUEST row for the actor this tool puts in the payload); its
 * onSuccess emails the assigned graders.
 *
 * regrade_resolve mirrors api.$operation?action=updateRegradeRequest:
 * teaching-team (['OWNER','TEACHER','ASSISTANT']), authorization derived from
 * the RegradeRequest record's classroom, task payload re-derived from the DB
 * record (never the request). Statuses match the web UI: APPROVED | DENIED.
 *
 * QUIZ TARGET (quiz regrade design, D4/D7). regrade_create takes
 * `quiz_attempt_id` instead of a submission (exactly one of the two): the
 * attempt must be one of this classroom's (else the same not_found as an
 * unknown id), and `regradeRequest.createForQuizAttempt` enforces the rest
 * (the caller's own completed attempt, as a current student; an open request
 * on the attempt is returned instead of a second one, `created: false`). No
 * task runs: the service's in-app notice to the owners and teachers is the
 * staff email, so staff get one email per request. regrade_resolve on a quiz
 * request calls `regradeRequest.resolveQuiz` (APPROVED adjusts the attempt to
 * `emoji`, DENIED keeps it; the reply `comment` is required and stored as
 * grader_comment), then triggers `quiz_regrade_resolved`, which emails the
 * student from the database. Both services write their own audit rows
 * (`data.tool` = the tool name, impersonation included), so the quiz paths
 * write none here; a repo request is audited by `regradeRequest.create` in the
 * `request_regrade` run, for the `serviceActor` this tool puts in its payload,
 * and a repo resolution by `regradeRequest.resolveRepo` in the task, which
 * gets this tool's name beside its data. No tool here writes a row itself.
 * Asking and resolving are both refused where the classroom shows no quizzes (the
 * service's refusal, the one every quiz tool gives); such a classroom lists no
 * quiz requests either. A request already resolved is reported as such
 * before its arguments are checked, so a retry reads as already_resolved.
 */

import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { QUIZ_REGRADE_REPLY_MAX_LENGTH } from '@classmoji/utils';
import { runs, tasks } from '@trigger.dev/sdk';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { reportError } from '@classmoji/utils/error-report';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import {
  assertRowInClassroom,
  loadGitRepoAssignmentInClassroom,
  loadRegradeRequestInClassroom,
  noteServiceAudit,
  ok,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  submissionIdSchema,
  TEACHING_TEAM,
} from './shared.ts';
import { mapQuizGradeError } from './quizAttemptAdjust.ts';

/** Longest reply on a submission (repo) regrade request. */
const REPO_REPLY_MAX_LENGTH = 5000;

const RUN_POLL_INTERVAL_MS = 500;
const RUN_WAIT_TIMEOUT_MS = 60_000;

/** Success/terminal-failure sets from the SDK's RunStatus enum. */
const FAILED_RUN_STATUSES = new Set([
  'CANCELED',
  'FAILED',
  'CRASHED',
  'SYSTEM_FAILURE',
  'EXPIRED',
  'TIMED_OUT',
]);

/**
 * Wait for a triggered run to finish — the webapp's waitForRunCompletion
 * semantics (throw on any non-COMPLETED terminal status), implemented as
 * bounded polling so a stalled run can never hang the MCP request (S5).
 * Returns the run's output (the task run()'s return value).
 */
async function waitForRunCompletion(runId: string): Promise<unknown> {
  const deadline = Date.now() + RUN_WAIT_TIMEOUT_MS;
  for (;;) {
    const run = await runs.retrieve(runId);
    if (run.status === 'COMPLETED') {
      return run.output;
    }
    if (FAILED_RUN_STATUSES.has(run.status)) {
      throw new ToolError('internal', `Task failed with status: ${run.status}`);
    }
    if (Date.now() >= deadline) {
      throw new ToolError('internal', 'Timed out waiting for the background task to complete');
    }
    await new Promise(resolve => setTimeout(resolve, RUN_POLL_INTERVAL_MS));
  }
}

interface RegradeCreateArgs {
  classroom: string;
  git_repo_assignment_id?: string;
  quiz_attempt_id?: string;
  comment: string;
}

/** A quiz request's target, as the regrade tools return it. */
async function quizTarget(attemptId: string) {
  const attempt = await getPrisma().quizAttempt.findUnique({
    where: { id: attemptId },
    select: {
      id: true,
      attempt_number: true,
      quiz: { select: { id: true, name: true, classroom_id: true } },
    },
  });
  return attempt
    ? {
        quiz_id: attempt.quiz.id,
        quiz_name: attempt.quiz.name,
        attempt_id: attempt.id,
        attempt_number: attempt.attempt_number ?? null,
        classroom_id: attempt.quiz.classroom_id,
      }
    : null;
}

/** regrade_create on a quiz attempt: the service does the work and the audit. */
async function createQuizRegrade(attemptId: string, comment: string, ctx: ToolContext) {
  const { classroomId } = requireClassroomCtx(ctx);
  if (!(await ClassmojiService.entitlement.quizzesVisibleOrThrow(classroomId))) {
    throw new ToolError(
      'forbidden',
      'Quizzes are not available in this classroom',
      undefined,
      undefined,
      { refusal: 'feature_off' }
    );
  }
  // S1: an attempt of another classroom is the same not_found as no attempt.
  const target = await quizTarget(attemptId);
  assertRowInClassroom(target, target?.classroom_id, ctx, 'Quiz attempt');

  let result: Awaited<ReturnType<typeof ClassmojiService.regradeRequest.createForQuizAttempt>>;
  try {
    result = await ClassmojiService.regradeRequest.createForQuizAttempt({
      attemptId: target.attempt_id,
      comment,
      actorUserId: ctx.viewer.userId,
      tool: 'regrade_create',
      impersonatedBy: ctx.viewer.impersonatedBy ?? null,
    });
  } catch (error) {
    throw mapQuizGradeError(error, 'Quiz attempt');
  }

  const { classroom_id: _classroom, ...quiz } = target;
  return ok({
    success: true,
    created: result.created,
    ...(result.created
      ? {}
      : {
          note: 'This attempt already has an open regrade request; it was returned unchanged.',
        }),
    regrade_request: {
      id: result.request.id,
      status: result.request.status,
      target: 'quiz',
      student_comment: result.request.student_comment ?? null,
      previous_grade: result.request.previous_grade,
      quiz,
    },
  });
}

export const regradeCreateTool: ToolDefinition<RegradeCreateArgs> = {
  name: 'regrade_create',
  // Creates a permanent record about the student (a request staff see and
  // answer), so clients confirm before calling it.
  annotations: { destructive: true, idempotent: false, openWorld: false },
  title: 'Request regrade/resubmit',
  description:
    'Submits a regrade (resubmit) request on YOUR OWN work: a graded submission ' +
    '(git_repo_assignment_id) or a completed quiz attempt (quiz_attempt_id, e.g. ' +
    'counting_attempt_id from my_grades); give exactly one. Students only. Snapshots your ' +
    'current grade (emoji) as previous_grade. A submission notifies its assigned graders, a ' +
    "quiz the classroom's owners and teachers (in-app and by email). Returns created: true " +
    'for a new request; if the target already has an open request, that one is returned ' +
    '(created: false). You may ask again after a request is resolved. Quiz attempt ids: ' +
    'list_quizzes my_attempts.attempts. Follow it with my_regrade_requests.',
  scope: 'write',
  roles: ['STUDENT'],
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    git_repo_assignment_id: submissionIdSchema()
      .optional()
      .describe('Your submission (GitRepoAssignment) id; or give quiz_attempt_id'),
    quiz_attempt_id: uuidString()
      .optional()
      .describe('Your completed quiz attempt id; or give git_repo_assignment_id'),
    comment: z.string().min(1).max(2000).describe('Why the work should be regraded'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const hasSubmission = args.git_repo_assignment_id !== undefined;
    const hasQuiz = args.quiz_attempt_id !== undefined;
    if (hasSubmission === hasQuiz) {
      throw new ToolError(
        'invalid_params',
        'Give exactly one of git_repo_assignment_id or quiz_attempt_id'
      );
    }
    if (args.quiz_attempt_id !== undefined) {
      return createQuizRegrade(args.quiz_attempt_id, args.comment, ctx);
    }
    const gra = await loadGitRepoAssignmentInClassroom(args.git_repo_assignment_id as string, ctx);

    // Self-scoping (assertClassroomAccess resourceOwnerId semantics): the
    // submission must belong to the calling student. Same non-leaking error
    // as a cross-classroom miss.
    if (gra.git_repo.student_id !== ctx.viewer.userId) {
      throw scopedNotFound('Submission');
    }

    // Idempotency: if this submission already has an OPEN (IN_REVIEW) regrade
    // request for this student, return it instead of enqueuing a second run. A
    // slow `request_regrade` run can materialize the RegradeRequest only AFTER
    // the 60s client poll below times out; a client retry would then create a
    // duplicate IN_REVIEW row and a duplicate grader email. This GRA is always
    // an individual submission (team repos were rejected above, student_id set),
    // so an open request on it belongs to this student — the student_id check is
    // defense-in-depth against a shared GRA.
    const existing = await ClassmojiService.regradeRequest.findOpenByAssignmentId(gra.id);
    if (existing && existing.student_id === ctx.viewer.userId) {
      return ok({
        success: true,
        created: false,
        note: 'This submission already has an open regrade request; it was returned unchanged.',
        regrade_request: {
          id: existing.id,
          status: existing.status,
          previous_grade: existing.previous_grade,
        },
      });
    }

    // Build the previous_grade snapshot from the DB — exactly as the route does.
    const previousGrade = gra.grades.map(g => g.emoji);

    // Same task + payload as the web action (post payload-key fix): the task's
    // run() is regradeRequest.create; onSuccess emails the assigned graders.
    // Known limitation: the 60s wait below is a client-side timeout, NOT a
    // cancel — a run that finishes after it still creates the request (the
    // idempotency guard above absorbs the resulting retry).
    // The submission as the task reads it (ids, titles, repo name, the
    // graders' emails), from its own select rather than the row above.
    const submission = await ClassmojiService.gitRepoAssignment.findForRegradeRequest(gra.id);
    if (!submission) throw scopedNotFound('Submission');
    const run = await tasks.trigger('request_regrade', {
      classroom_id: classroom.classroomId,
      gitRepoAssignment: ClassmojiService.gitRepoAssignment.regradeTaskSubmission(submission),
      student_id: ctx.viewer.userId,
      student_comment: args.comment,
      previous_grade: previousGrade,
      // The run's regradeRequest.create records the request for this caller.
      auditActor: serviceActor(ctx, 'regrade_create'),
    });
    const output = (await waitForRunCompletion(run.id)) as {
      id?: string;
      status?: string;
      previous_grade?: string[];
      audit?: { written?: unknown; missed?: unknown };
    } | null;
    // The run says whether the row it owed was written. A request the run
    // returned without `audit` came from a worker that records none, so the
    // row is missing; no output at all (read back from the database below)
    // says nothing either way and leaves the call unmarked.
    if (output && typeof output.audit?.missed === 'number') {
      noteServiceAudit(ctx, {
        written: Number(output.audit.written) || 0,
        missed: output.audit.missed,
      });
    } else if (output && output.id) {
      noteServiceAudit(ctx, { written: 0, missed: 1 });
    }

    // The run returns the created RegradeRequest; fall back to the DB if the
    // output was not materialized in the retrieve response.
    let request = output && output.id ? output : null;
    if (!request) {
      const candidates = await ClassmojiService.regradeRequest.findMany({
        git_repo_assignment_id: gra.id,
        student_id: ctx.viewer.userId,
      });
      const newest = [...candidates].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )[0];
      if (!newest) {
        throw new ToolError('internal', 'Regrade request was not created');
      }
      request = { id: newest.id, status: newest.status, previous_grade: newest.previous_grade };
    }

    return ok({
      success: true,
      created: true,
      regrade_request: {
        id: request.id,
        status: request.status,
        previous_grade: request.previous_grade,
      },
    });
  },
};

/** Longest `final_grades` a single resolution may set. */
const FINAL_GRADES_MAX_COUNT = 20;

interface RegradeResolveArgs {
  classroom: string;
  regrade_request_id: string;
  resolution: 'APPROVED' | 'DENIED';
  emoji?: string;
  comment?: string;
  final_grades?: string[];
}

/** regrade_resolve on a quiz request: the service writes and audits; the task emails. */
async function resolveQuizRegrade(
  request: Awaited<ReturnType<typeof loadRegradeRequestInClassroom>>,
  args: RegradeResolveArgs,
  ctx: ToolContext
) {
  // The request was loaded within this classroom (loadRegradeRequestInClassroom).
  // A request already resolved is reported before the arguments are checked:
  // the service returns it as it is (already_resolved), so a retry with the
  // reply or emoji left out reads as the resolution it already has.
  const settled = request.status !== 'IN_REVIEW';
  const comment = args.comment?.trim() ?? '';
  if (!settled) {
    if (!comment) {
      throw new ToolError(
        'invalid_params',
        'A quiz regrade needs a reply to the student (comment)'
      );
    }
    if (comment.length > QUIZ_REGRADE_REPLY_MAX_LENGTH) {
      throw new ToolError(
        'invalid_params',
        `The reply is longer than ${QUIZ_REGRADE_REPLY_MAX_LENGTH} characters`
      );
    }
    if (args.resolution === 'APPROVED' && args.emoji === undefined) {
      throw new ToolError(
        'invalid_params',
        "APPROVED on a quiz request needs emoji: the new grade, on the classroom's scale"
      );
    }
    if (args.resolution === 'DENIED' && args.emoji !== undefined) {
      throw new ToolError('invalid_params', 'DENIED keeps the grade: give no emoji');
    }
  }

  let result: Awaited<ReturnType<typeof ClassmojiService.regradeRequest.resolveQuiz>>;
  try {
    result = await ClassmojiService.regradeRequest.resolveQuiz({
      requestId: request.id,
      resolution: args.resolution,
      ...(args.emoji !== undefined ? { emoji: args.emoji } : {}),
      comment,
      actorUserId: ctx.viewer.userId,
      tool: 'regrade_resolve',
      impersonatedBy: ctx.viewer.impersonatedBy ?? null,
    });
  } catch (error) {
    throw mapQuizGradeError(error, 'Regrade request');
  }

  // The email reads the resolved request from the database. The resolution is
  // already written, so a failed enqueue is reported, not thrown.
  let emailQueued = false;
  if (!result.alreadyResolved) {
    try {
      await tasks.trigger('quiz_regrade_resolved', { request_id: request.id });
      emailQueued = true;
    } catch (error) {
      console.error('[mcp regrade_resolve] resolution email enqueue failed', {
        requestId: request.id,
        error,
      });
      reportError(error, {
        surface: 'mcp.trigger.quiz_regrade_resolved',
        tags: { request_id: request.id },
      });
    }
  }

  const attempt = request.quiz_attempt;
  // APPROVED with the grade the attempt already shows is a Keep (DENIED).
  const kept =
    !result.alreadyResolved && args.resolution === 'APPROVED' && result.request.status === 'DENIED';
  return ok({
    success: true,
    ...(result.alreadyResolved ? { already_resolved: true } : { email_queued: emailQueued }),
    ...(kept
      ? { note: 'That emoji is the grade the attempt already shows: the score was kept (DENIED).' }
      : {}),
    regrade_request: {
      id: result.request.id,
      status: result.request.status,
      target: 'quiz',
      grader_comment: result.request.grader_comment ?? null,
      previous_grade: result.request.previous_grade,
      // The grade the resolution set or kept.
      new_grade: result.request.resolved_emoji ? [result.request.resolved_emoji] : [],
      quiz: {
        quiz_id: result.quiz.id,
        quiz_name: result.quiz.name,
        attempt_id: result.attempt.id,
        attempt_number: attempt?.attempt_number ?? null,
      },
    },
    // The attempt's grade now: emoji only (E6).
    attempt_grade: {
      grade_emoji: result.grade.effective.emoji,
      original_emoji: result.grade.original.emoji,
      adjusted: result.grade.adjusted,
    },
  });
}

export const regradeResolveTool: ToolDefinition<RegradeResolveArgs> = {
  name: 'regrade_resolve',
  annotations: { destructive: true, idempotent: true, openWorld: false },
  title: 'Resolve a regrade request',
  description:
    'Resolves a pending regrade request (APPROVED or DENIED) and emails the student (best ' +
    'effort: email_queued says whether it was queued; the resolution stands either way). ' +
    'comment is your reply, which the student reads (required for a quiz request; at most ' +
    `${QUIZ_REGRADE_REPLY_MAX_LENGTH} characters on a quiz request, ${REPO_REPLY_MAX_LENGTH} on a ` +
    'submission request). A submission request: grade_add and grade_remove refuse outright ' +
    'while the request is IN_REVIEW, so set the submission\'s resulting grades here instead, ' +
    'with final_grades (every emoji from your classroom scale that should remain or be added; ' +
    'a prior grade you leave out is removed and its tokens reversed, one not already present is ' +
    'added and paid once, and one named in both is left untouched) — applied atomically with ' +
    'the resolution, whichever way you resolve it. Omit final_grades to leave the submission\'s ' +
    'grades exactly as they are. A quiz request (target quiz in ' +
    'list_regrade_requests): APPROVED needs emoji, the new grade on the classroom scale ' +
    "(get_quiz_attempt's emoji_scale), which becomes the attempt's " +
    'grade ("Score adjusted"); the grade_emoji it already shows keeps the score and resolves ' +
    'DENIED. DENIED keeps the grade ("Score kept"). Grades come back as emoji only. A request ' +
    'already resolved is returned unchanged (already_resolved). Teaching team; audited.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    regrade_request_id: uuidString().describe('RegradeRequest id'),
    resolution: z.enum(['APPROVED', 'DENIED']).describe('The resolution status'),
    emoji: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Quiz requests, APPROVED only: the new grade, an emoji on the classroom's scale"),
    // The longer cap of the two targets; a quiz request is held to its own
    // (QUIZ_REGRADE_REPLY_MAX_LENGTH) in resolveQuizRegrade.
    comment: z
      .string()
      .max(REPO_REPLY_MAX_LENGTH, `The reply is longer than ${REPO_REPLY_MAX_LENGTH} characters`)
      .optional()
      .describe(
        `Your reply to the student (required for quiz requests): at most ${QUIZ_REGRADE_REPLY_MAX_LENGTH} ` +
          `characters on a quiz request, ${REPO_REPLY_MAX_LENGTH} on a submission request`
      ),
    final_grades: z
      .array(z.string().min(1).max(100))
      .max(FINAL_GRADES_MAX_COUNT)
      .optional()
      .describe(
        'Submission requests only: the resulting grade set, applied atomically with this ' +
          "resolution. Every emoji must be in the classroom's grading scale; leave it out to " +
          "leave the submission's grades untouched."
      ),
  },
  handler: async (args, ctx) => {
    const request = await loadRegradeRequestInClassroom(args.regrade_request_id, ctx);
    if (request.quiz_attempt_id) {
      return resolveQuizRegrade(request, args, ctx);
    }
    if (request.status === 'IN_REVIEW' && args.emoji !== undefined) {
      throw new ToolError(
        'invalid_params',
        'emoji is for quiz requests; set the submission\'s grades with final_grades'
      );
    }
    const finalGrades = args.final_grades;
    const reply = args.comment?.trim() || null;

    // Idempotency (U11): waitForRunCompletion below is a 60s client-side
    // timeout, not a cancel — the update_regrade_request run can flip the row
    // and email the student AFTER the MCP request has timed out. A client retry
    // would re-trigger the task and send a SECOND resolution email. Once the
    // request leaves IN_REVIEW it is terminal, so return its recorded
    // resolution without re-triggering. (Mirrors regrade_create's F1 guard.)
    if (request.status !== 'IN_REVIEW') {
      return ok({
        success: true,
        regrade_request: { id: request.id, status: request.status },
        already_resolved: true,
      });
    }

    // Same task + payload as api.$operation updateRegradeRequest: the status
    // update and the resolution email use values re-derived from the DB
    // record, never the request body. onSuccess emails the student.
    const run = await tasks.trigger('update_regrade_request', {
      request: {
        id: request.id,
        student: {
          email: request.student?.email,
        },
        git_repo_assignment: {
          assignment: {
            title: request.git_repo_assignment?.assignment?.title,
          },
        },
      },
      data: {
        status: args.resolution,
        // The reply the student reads, when one is given.
        ...(reply ? { grader_comment: reply } : {}),
        // The submission's resulting grades, applied atomically with this
        // resolution by the task (resolveRepo -> applyRegradeResolutionGrades).
        ...(finalGrades ? { final_grades: finalGrades } : {}),
      },
      // Who resolved it: the token's user, whom the teaching-team gate
      // admitted; and this tool, for the audit row resolveRepo writes.
      resolved_by_id: ctx.viewer.userId,
      tool: 'regrade_resolve',
      impersonated_by: ctx.viewer.impersonatedBy ?? null,
    });
    // The task's output: the request as stored, which a resolution that
    // landed first (alreadyResolved) may have left with another status.
    const output = (await waitForRunCompletion(run.id)) as {
      request?: { status?: unknown } | null;
      alreadyResolved?: unknown;
    } | null;
    const stored = output?.request?.status;
    const alreadyResolved = output?.alreadyResolved === true;

    return ok({
      success: true,
      regrade_request: {
        id: request.id,
        status: typeof stored === 'string' ? stored : args.resolution,
      },
      ...(alreadyResolved ? { already_resolved: true } : {}),
    });
  },
};
