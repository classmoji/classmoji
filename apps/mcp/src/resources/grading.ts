/**
 * Grading read surfaces:
 *   grading-queue          — teaching team (mirrors assistant.$class_.grading)
 *   submissions/{id}       — teaching team (mirrors admin.$class.submissions.$id,
 *                            which the assistant route re-exports)
 *   leaderboard            — OWNER ONLY (sole web caller is admin.$class.dashboard
 *                            behind requireClassroomAdmin)
 *   regrade-requests       — teaching team queue (mirrors
 *                            assistant.$class_.regrade-requests — the wider of the
 *                            two staff routes; the admin route is OWNER-gated but
 *                            serves the identical shape)
 *   regrade-requests/mine  — STUDENT self, with `grader_comment`: the staff reply
 *                            a resolution writes is shown to the student (quiz
 *                            regrade design, rev 2), so it is theirs to read.
 *
 * Submission feedback (the teaching team's one text per submission,
 * `submission_feedback`): get_submission / `submission` carry the assignment's
 * `feedback_place`, the issue link for an ISSUE place (`feedback_url`) and the
 * text with its author and time (`feedback`) through
 * `submissionFeedback.findForStaff`; the lists carry only `feedback_set`, from
 * ONE `idsWithFeedbackForStaff` call per list, never the text. The services
 * apply both rules themselves: a text is shown or counted only while the
 * assignment's place is IN_APP (one left from an earlier place stays hidden),
 * and a staff member's own submission is withheld while its grades are
 * unreleased. The place is checked here as well, before the read.
 *
 * A regrade request targets a repo submission (`submission`) or a quiz
 * attempt (`quiz`: the quiz, the attempt and its grade as emoji on the
 * classroom's scale, never a number). Where the classroom shows no quizzes,
 * quiz requests are left out: quizzes leave no trace there.
 */

import {
  assignmentNeedsGitAccount,
  gitWeb,
  isPastDeadlineIgnoringOverride,
  netExtensionHours,
  submissionCutoffMs,
  submissionLateHours,
  submittedCommit,
  type GitWebContext,
} from '@classmoji/utils';
import type { RegradeSummary, StaffFeedbackRead } from '@classmoji/services';
import getPrisma, { GIT_IDENTITY_PUBLIC } from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { ToolError } from '../mcp/errors.ts';
import type { ResourceDefinition, ToolContext } from '../mcp/registry.ts';
import { attemptGrade, loadQuizEmojiScale, type EmojiScale } from '../tools/quizGradeEmoji.ts';
import {
  OWNER_ONLY,
  STUDENT_ONLY,
  TEACHING_TEAM,
  classroomCtx,
  gradeRefs,
  graderRefs,
  issueUrl,
  orgGit,
  orgProvider,
  publicUser,
  repoUrl,
  type SubmissionLike,
} from './shape.ts';

/**
 * Compact queue row: identity narrowed, no token/transaction internals.
 * Exported so the `list_submissions` tool (tools/reads.ts) renders the SAME
 * per-submission shape as the grading-queue resource — the two must never drift.
 *
 * `extension_hours` is the net hours the student bought (never below 0), and
 * `is_late` follows the web's `is_late`: submitted after the deadline plus
 * those hours, or not submitted with that time passed; false under
 * `is_late_override`. Unlike the dashboard late count (`isCountedLate`),
 * which counts submitted work only, an unsubmitted row can be late here.
 * Every source must load `token_transactions`, refunds included.
 *
 * `feedback_set`: the assignment keeps its feedback in Classmoji and the
 * submission has a text the viewer may read (`feedbackIds`, from
 * `feedbackSetIds` for the whole list; never the text itself).
 *
 * `regrade`: the submission's latest request, whatever its status, id and
 * status only — the same compact signal the web's own queue/grading-page
 * caption shows ("Regrade"/"Regraded"), never the comment or reply text
 * (read those from `get_submission` or `list_regrade_requests`, which the
 * id here can be matched against). `regrades`, from `regradeSummaries` for
 * the whole list, is empty where a row has no request at all.
 */
export function queueRow(
  s: SubmissionLike,
  git: GitWebContext | null,
  feedbackIds: ReadonlySet<string>,
  regrades: ReadonlyMap<string, RegradeSummary>
) {
  const lateness = {
    closed_at: s.closed_at ?? null,
    assignment: s.assignment ?? null,
    token_transactions: s.token_transactions ?? [],
  };
  return {
    id: s.id,
    status: s.status,
    closed_at: s.closed_at ?? null,
    is_late_override: s.is_late_override ?? false,
    extension_hours: netExtensionHours(s.token_transactions),
    is_late: !s.is_late_override && isPastDeadlineIgnoringOverride(lateness),
    assignment: s.assignment
      ? {
          id: s.assignment.id,
          title: s.assignment.title,
          submission_mode: s.assignment.submission_mode ?? 'ISSUE',
          student_deadline: s.assignment.student_deadline ?? null,
          grades_released: s.assignment.grades_released ?? false,
        }
      : null,
    repository_title: s.git_repo?.repository?.title ?? null,
    // The submission detail's row carries the git accounts: the login is the
    // one on the classroom's provider. A list row arrives with its login
    // already set by the service (Github first), and the provider is unused.
    student: publicUser(s.git_repo?.student, git?.provider),
    team: s.git_repo?.team ? { id: s.git_repo.team.id, name: s.git_repo.team.name ?? null } : null,
    grades: gradeRefs(s.grades),
    graders: graderRefs(s.graders),
    issue_url: issueUrl(git, s),
    repo_url: repoUrl(git, s),
    feedback_set: keepsFeedbackInApp(s) && feedbackIds.has(s.id),
    regrade: regradeSummaryRef(regrades.get(s.id)),
  };
}

/** The compact `id`/`status` pair `queueRow` and `get_submission` show for a
 * submission's latest regrade request; null where it has none at all. */
function regradeSummaryRef(summary: RegradeSummary | undefined) {
  return summary ? { id: summary.id, status: summary.status } : null;
}

/**
 * Whether the submission's assignment keeps its feedback in Classmoji. Strict:
 * a row without its assignment's place shows no text and counts none.
 */
function keepsFeedbackInApp(s: SubmissionLike): boolean {
  return s.assignment?.feedback_place === 'IN_APP';
}

/**
 * The submissions of `rows` with a feedback text the viewer may read, for
 * `queueRow`'s `feedback_set`: ONE `idsWithFeedbackForStaff` call for the
 * whole list (scoped to the authorized classroom, the viewer from the token),
 * over the rows whose assignment keeps its feedback in Classmoji only. No call
 * when none does.
 */
export async function feedbackSetIds(
  ctx: ToolContext,
  rows: readonly SubmissionLike[]
): Promise<Set<string>> {
  const ids = rows.filter(keepsFeedbackInApp).map(s => s.id);
  if (ids.length === 0) return new Set();
  return ClassmojiService.submissionFeedback.idsWithFeedbackForStaff({
    classroomId: classroomCtx(ctx).classroomId,
    gitRepoAssignmentIds: ids,
    viewerId: ctx.viewer.userId,
  });
}

/**
 * The latest regrade request (any status) of each of `rows`, for `queueRow`'s
 * compact `regrade` field — one bulk read for the whole list, the ids already
 * scoped to the caller's own classroom by `rows` itself.
 */
export async function regradeSummaries(
  rows: readonly SubmissionLike[]
): Promise<Map<string, RegradeSummary>> {
  const ids = rows.map(s => s.id);
  if (ids.length === 0) return new Map();
  return ClassmojiService.regradeRequest.findLatestByGitRepoAssignmentIds(ids);
}

/**
 * What get_submission shows of a submission's feedback, from the staff read
 * (`findForStaff`, null when no read was made): the text only while the place
 * is IN_APP and the viewer may read it (not their own unreleased submission).
 */
function staffFeedbackView(read: StaffFeedbackRead | null) {
  const feedback = read && !read.withheld ? read.feedback : null;
  return feedback
    ? {
        text: feedback.body,
        author: feedback.author ? { id: feedback.author.id, name: feedback.author.name } : null,
        updated_at: feedback.updatedAt,
      }
    : null;
}

export interface EmojiScaleRow {
  emoji: string;
  grade: number;
  extra_tokens: number;
  description: string;
}

/**
 * Shared load for the grading-queue read surface: every submission
 * (GitRepoAssignment) in the classroom plus the classroom emoji scale.
 *
 * Factored out of gradingQueueResource so the `list_submissions` tool builds on
 * exactly the same query + emoji-scale shaping (the tool then filters the raw
 * rows in-memory and maps them through `queueRow`). Returns RAW SubmissionLike
 * rows so callers can filter before shaping.
 */
export async function loadGradingQueueData(
  classroomId: string
): Promise<{ emoji_scale: EmojiScaleRow[]; all: SubmissionLike[] }> {
  const [all, emojiMappings] = await Promise.all([
    ClassmojiService.gitRepoAssignment.findByClassroomId(classroomId) as unknown as Promise<
      SubmissionLike[]
    >,
    // includeExtraTokens=true returns the full mapping rows (the default
    // shape is a bare emoji→grade record).
    ClassmojiService.emojiMapping.findByClassroomId(classroomId, true) as Promise<EmojiScaleRow[]>,
  ]);
  return {
    emoji_scale: emojiMappings.map(m => ({
      emoji: m.emoji,
      grade: m.grade,
      extra_tokens: m.extra_tokens,
      description: m.description,
    })),
    all,
  };
}

/**
 * Shared leaderboard computation with the twin-classroom guard (S1).
 *
 * helper.calculateClassLeaderboard resolves by BARE slug (findBySlug). The slug
 * is globally unique (schema.prisma: `slug String @unique`), so that lookup and
 * the authorized classroom agree by construction. The guard is kept as defense
 * in depth — if the bare slug ever resolves to a different classroom than the
 * org/slug the caller was authorized for, refuse rather than return another
 * classroom's leaderboard. Both the leaderboard resource and the
 * `get_leaderboard` tool call this so the guard never drifts.
 */
export async function computeLeaderboard(
  slug: string,
  classroomId: string
): Promise<{
  count: number;
  leaderboard: Awaited<ReturnType<typeof ClassmojiService.helper.calculateClassLeaderboard>>;
}> {
  const bySlug = await ClassmojiService.classroom.findBySlug(slug);
  if (!bySlug || bySlug.id !== classroomId) {
    throw new ToolError(
      'internal',
      `Classroom slug '${slug}' is ambiguous across git orgs — leaderboard unavailable for this classroom`
    );
  }
  const leaderboard = await ClassmojiService.helper.calculateClassLeaderboard(slug);
  return { count: leaderboard.length, leaderboard };
}

export const gradingQueueResource: ResourceDefinition = {
  name: 'grading-queue',
  uriTemplate: 'classmoji://{org}/{slug}/grading-queue',
  title: 'Grading queue',
  description:
    'All submissions (GitRepoAssignments) in the classroom plus the subset assigned to you as ' +
    'grader, with grade emojis, grader assignments, and the classroom emoji scale. Each row ' +
    'has extension_hours (hours bought with tokens, net of refunds) and is_late (past ' +
    'student_deadline plus extension_hours; false when is_late_override). is_late includes ' +
    'unsubmitted rows past that time, unlike the dashboard late count, which counts submitted ' +
    'work only. feedback_set: the submission has an in-app feedback text (the text is in ' +
    "the submission detail). regrade: the submission's latest regrade request, as {id, status} " +
    '(IN_REVIEW/APPROVED/DENIED), or null for none; the comment and reply are in the submission ' +
    'detail or list_regrade_requests. Teaching team only.',
  scope: 'read',
  roles: TEACHING_TEAM,
  // Every student's submissions: a staff read of student data.
  auditRead: { resourceType: 'GIT_REPO_ASSIGNMENT' },
  handler: async (_vars, ctx) => {
    const { classroomId } = classroomCtx(ctx);
    const git = orgGit(ctx);
    const [assignedToMe, { emoji_scale, all }] = await Promise.all([
      // Rows are GitRepoAssignmentGrader records wrapping the submission.
      ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(
        ctx.viewer.userId,
        classroomId
      ) as unknown as Promise<Array<{ git_repo_assignment: SubmissionLike }>>,
      // Shared with the list_submissions tool (tools/reads.ts) — one query +
      // emoji-scale shaping so the two surfaces cannot drift.
      loadGradingQueueData(classroomId),
    ]);

    const mine = assignedToMe.map(g => g.git_repo_assignment).filter(Boolean);
    // One read for both lists (the assigned rows are rows of `all`).
    const combined = [...all, ...mine];
    const [feedbackIds, regrades] = await Promise.all([
      feedbackSetIds(ctx, combined),
      regradeSummaries(combined),
    ]);

    return {
      emoji_scale,
      assigned_to_me: mine.map(s => queueRow(s, git, feedbackIds, regrades)),
      all: all.map(s => queueRow(s, git, feedbackIds, regrades)),
    };
  },
};

export const submissionResource: ResourceDefinition = {
  name: 'submission',
  uriTemplate: 'classmoji://{org}/{slug}/submissions/{submissionId}',
  title: 'Submission detail',
  description:
    'One submission (GitRepoAssignment) with its grades, graders, extension_hours (net of ' +
    'refunds), is_late (past student_deadline plus extension_hours, submitted or not, unlike ' +
    'the dashboard late count, which counts submitted work only) and analytics snapshot if ' +
    'present; num_late_hours (submitted work, net of extension_hours); assignment weight, ' +
    'is_extra_credit and module_title; team_members on a team submission; submitted_commit ' +
    "(push mode: the student's newest commit by closed_at, else by the deadline plus " +
    'extension_hours); autograding (the run on that commit, else the latest by that time; ' +
    'advisory, never a grade); open_regrade_request (or null); feedback_place, feedback_url ' +
    '(the issue, ISSUE place) and feedback ({text, author, updated_at} or null; IN_APP place ' +
    'only, null on your own submission until released). Teaching team only. ' +
    'submissionId comes from the grading-queue resource.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    ids: vars => ({ resourceId: String(vars.submissionId) }),
  },
  handler: async (vars, ctx) => {
    const { classroomId } = classroomCtx(ctx);
    // Mirrors the admin.$class.submissions.$id loader, which is itself a raw
    // Prisma read (no service accessor includes analytics_snapshot). S1: the
    // classroom scope is enforced IN the query — an id from another
    // classroom simply doesn't match. Ids are compared as plain strings
    // (a uuid, or the numeric GitHub issue id of an ISSUE-mode submission).
    const submission = (await getPrisma().gitRepoAssignment.findFirst({
      where: { id: vars.submissionId, git_repo: { classroom_id: classroomId } },
      include: {
        assignment: { include: { module: { select: { title: true } } } },
        git_repo: {
          include: {
            // The student and a team's members, by public identity only
            // (publicUser below). The git accounts carry the login.
            student: { select: { id: true, name: true, image: true, ...GIT_IDENTITY_PUBLIC } },
            team: {
              include: {
                memberships: {
                  select: {
                    user: {
                      select: { id: true, name: true, image: true, ...GIT_IDENTITY_PUBLIC },
                    },
                  },
                },
              },
            },
            repository: true,
          },
        },
        grades: { include: { grader: true } },
        graders: { include: { grader: true } },
        // Purchased extension hours, for queueRow's lateness fields.
        token_transactions: { select: { hours_purchased: true } },
        analytics_snapshot: true,
      },
    })) as (SubmissionLike & { analytics_snapshot?: { commits?: unknown } | null }) | null;

    if (!submission) {
      throw new ToolError('not_found', `Submission '${vars.submissionId}' not found`);
    }

    const git = orgGit(ctx);
    const repo = submission.git_repo as {
      id?: string;
      name?: string | null;
      created_at?: Date | string | null;
      team?: { memberships?: Array<{ user: Parameters<typeof publicUser>[0] }> } | null;
    } | null;
    const assignment = submission.assignment as
      | (NonNullable<SubmissionLike['assignment']> & {
          weight?: number;
          is_extra_credit?: boolean;
          module?: { title?: string | null } | null;
        })
      | null
      | undefined;
    const repoName = repo?.name ?? null;
    // The gradebook panel's rules: the work is read at the submission time,
    // else the deadline plus extension hours; the commit is the student's own.
    const cutoff = {
      closed_at: submission.closed_at,
      student_deadline: assignment?.student_deadline,
      token_transactions: submission.token_transactions,
    };
    const commit =
      assignment?.submission_mode === 'REPO'
        ? submittedCommit(submission.analytics_snapshot?.commits, {
            ...cutoff,
            repo_created_at: repo?.created_at,
          })
        : null;
    // Same rule as autogradingResult.findForSubmission (the panel's read): the
    // run on the submitted commit, else the latest reported by the cutoff.
    const cutoffMs = submissionCutoffMs(cutoff);
    const autograding = repo?.id
      ? ((commit
          ? await getPrisma().autogradingResult.findFirst({
              where: { git_repo_id: repo.id, commit_sha: commit.sha },
              orderBy: { reported_at: 'desc' },
            })
          : null) ??
        (await getPrisma().autogradingResult.findFirst({
          where: {
            git_repo_id: repo.id,
            ...(cutoffMs === null ? {} : { reported_at: { lte: new Date(cutoffMs) } }),
          },
          orderBy: { reported_at: 'desc' },
        })))
      : null;
    const provider = orgProvider(ctx);
    // The submission's latest request, whatever its status — the gradebook
    // panel reads the same `findLatestByGitRepoAssignmentId` for the
    // resolved outcome, not just the open fields an older read here carried.
    const regrade = await ClassmojiService.regradeRequest.findLatestByGitRepoAssignmentId(
      submission.id
    );

    // The feedback text, read only where the assignment keeps it in Classmoji
    // (a text left from an earlier place stays hidden), as the viewer may read
    // it; its `feedback_set` in the row comes from the same read.
    const feedbackPlace = assignment?.feedback_place ?? null;
    const feedbackRead =
      feedbackPlace === 'IN_APP'
        ? await ClassmojiService.submissionFeedback.findForStaff({
            classroomId,
            gitRepoAssignmentId: submission.id,
            viewerId: ctx.viewer.userId,
          })
        : null;
    const feedback = staffFeedbackView(feedbackRead);

    const row = queueRow(
      submission,
      git,
      new Set(feedback ? [submission.id] : []),
      new Map(regrade ? [[submission.id, regrade]] : [])
    );
    return {
      ...row,
      // What the panel shows beside the title, and the late hours it shows
      // once the work is in (they count to now before that).
      assignment: row.assignment
        ? {
            ...row.assignment,
            weight: assignment?.weight ?? null,
            is_extra_credit: assignment?.is_extra_credit ?? false,
            module_title: assignment?.module?.title ?? null,
          }
        : null,
      num_late_hours: submission.closed_at
        ? submissionLateHours({
            closed_at: submission.closed_at,
            assignment: assignment ?? null,
            token_transactions: submission.token_transactions,
          })
        : null,
      git_repo_name: repoName,
      // Logins on the classroom's provider (Gitlab usernames on a Gitlab class).
      team_members: repo?.team
        ? (repo.team.memberships ?? []).map(m => publicUser(m.user, provider))
        : null,
      analytics_snapshot: submission.analytics_snapshot ?? null,
      submitted_commit: commit,
      autograding: autograding
        ? {
            conclusion: autograding.conclusion,
            passed_tests: autograding.passed_tests,
            total_tests: autograding.total_tests,
            commit_sha: autograding.commit_sha,
            reported_at: autograding.reported_at,
            run_url:
              git?.login && repoName && autograding.run_id
                ? gitWeb(git).actionsRun(repoName, autograding.run_id)
                : null,
          }
        : null,
      // The latest request, whatever its status (null: never had one) — an
      // open one a grader can still resolve, or a resolved one whose outcome
      // (status, grader_comment, resolved_by_name, resolved_at) still shows.
      regrade_request: regrade
        ? {
            id: regrade.id,
            status: regrade.status,
            student_comment: regrade.student_comment ?? null,
            grader_comment: regrade.grader_comment ?? null,
            resolved_by_name: regrade.resolved_by?.name ?? null,
            resolved_at: regrade.resolved_at ?? null,
            previous_grade: regrade.previous_grade,
            created_at: regrade.created_at,
          }
        : null,
      // Where the student reads the feedback, and what staff read of it here.
      feedback_place: feedbackPlace,
      feedback_url: feedbackPlace === 'ISSUE' ? row.issue_url : null,
      feedback,
    };
  },
};

export const leaderboardResource: ResourceDefinition = {
  name: 'leaderboard',
  uriTemplate: 'classmoji://{org}/{slug}/leaderboard',
  title: 'Class leaderboard',
  description:
    'Computed final-grade leaderboard for every student (id, name, login, grade), sorted ' +
    'ascending by grade as the web dashboard receives it. OWNER only.',
  scope: 'read',
  roles: OWNER_ONLY,
  auditRead: { resourceType: 'GRADES' },
  handler: async (vars, ctx) => {
    const { classroomId } = classroomCtx(ctx);
    // Shared with the get_leaderboard tool (tools/reads.ts): the twin-classroom
    // guard + computation live in one place so they cannot drift.
    return computeLeaderboard(vars.slug, classroomId);
  },
};

interface RegradeRow {
  id: string;
  status: string;
  student_comment?: string | null;
  grader_comment?: string | null;
  previous_grade: string[];
  /** A quiz request's resolution grade (the emoji set or kept); null while open and on older rows. */
  resolved_emoji?: string | null;
  created_at: Date | string;
  updated_at?: Date | string;
  /** Who resolved it and when; null while open and on rows resolved before it was recorded. */
  resolved_at?: Date | string | null;
  resolved_by?: { id: string; name?: string | null } | null;
  student?: { id: string; name?: string | null; login?: string | null; image?: string | null };
  git_repo_assignment?: SubmissionLike | null;
  /** A quiz request's attempt (regradeRequest.findMany), null on a repo request. */
  quiz_attempt?: {
    id: string;
    attempt_number?: number | null;
    partial_credit_percentage: number | null;
    adjusted_emoji: string | null;
    quiz?: {
      id: string;
      name?: string | null;
      assignment?: { id: string; title?: string | null } | null;
    } | null;
  } | null;
}

function regradeRow(
  r: RegradeRow,
  git: GitWebContext | null,
  scale: EmojiScale,
  feedbackIds: ReadonlySet<string>,
  lateness?: { lateHours: number | null; countedEmoji: string | null; lateWaived?: boolean }
) {
  const submission = r.git_repo_assignment;
  const attempt = r.quiz_attempt;
  const grade = attempt ? attemptGrade(attempt, scale) : null;
  // A quiz request's new grade is what its resolution set or kept (the
  // snapshot), the attempt's grade now only on a row resolved before it.
  const quizNewEmoji = r.resolved_emoji ?? grade?.effective.emoji ?? null;
  const currentGrade = attempt
    ? quizNewEmoji
      ? [quizNewEmoji]
      : []
    : submission
      ? gradeRefs(submission.grades).map(g => g.emoji)
      : [];
  return {
    id: r.id,
    status: r.status,
    target: attempt ? 'quiz' : 'submission',
    student: publicUser(r.student),
    student_comment: r.student_comment ?? null,
    // The staff reply written when the request was resolved, and who wrote
    // it when (name only; null on requests resolved before it was recorded).
    grader_comment: r.grader_comment ?? null,
    resolved_by_name: r.resolved_by?.name ?? null,
    resolved_at: r.resolved_at ?? null,
    previous_grade: r.previous_grade,
    // Once resolved: a quiz request's resolution grade, a submission's grades
    // now; null while open.
    new_grade: r.status === 'IN_REVIEW' ? null : currentGrade,
    created_at: r.created_at,
    submission: submission
      ? {
          id: submission.id,
          assignment_title: submission.assignment?.title ?? null,
          repository_title: submission.git_repo?.repository?.title ?? null,
          current_grades: gradeRefs(submission.grades),
          issue_url: issueUrl(git, submission),
          // Same rule as the grading-queue resource's queueRow: the text
          // itself is never here, only whether one exists to read.
          feedback_set: keepsFeedbackInApp(submission) && feedbackIds.has(submission.id),
        }
      : null,
    quiz:
      attempt && grade
        ? {
            quiz_id: attempt.quiz?.id ?? null,
            quiz_name: attempt.quiz?.name ?? null,
            assignment_title: attempt.quiz?.assignment?.title ?? null,
            attempt_id: attempt.id,
            attempt_number: attempt.attempt_number ?? null,
            current_emoji: grade.effective.emoji,
            adjusted: grade.adjusted,
            original_emoji: grade.adjusted ? grade.original.emoji : null,
            // Staff queue, open requests: as the resolve modal shows them.
            ...(lateness
              ? {
                  late_hours: lateness.lateHours,
                  counted_emoji: lateness.countedEmoji,
                  // Staff waived this student's late penalty on the quiz.
                  ...(lateness.lateWaived ? { late_override: true } : {}),
                }
              : {}),
          }
        : null,
  };
}

/**
 * The classroom's regrade requests as rows. `findManyForDisplay` already left
 * quiz requests out where the classroom shows no quizzes (the predicate every
 * quiz surface uses); the scale is read once for their emoji. `withLateness`
 * (the staff queue) adds an open quiz request's late hours and counted emoji,
 * as the web resolve modal shows them. Each submission-target row's own
 * `feedback_set` is one `feedbackSetIds` call for the whole list, the same
 * helper `queueRow` uses.
 */
async function regradeRows(
  ctx: ToolContext,
  requests: RegradeRow[],
  {
    withLateness = false,
    learnerId = null,
  }: {
    withLateness?: boolean;
    /** The student reading their own requests; null for staff. */
    learnerId?: string | null;
  } = {}
) {
  const { classroomId } = classroomCtx(ctx);
  const hasQuiz = requests.some(r => r.quiz_attempt);
  const scale = hasQuiz ? await loadQuizEmojiScale(classroomId) : {};
  const lateness =
    withLateness && hasQuiz
      ? await ClassmojiService.regradeRequest.openQuizRequestLateness(
          classroomId,
          // findManyForDisplay rows: the fields RegradeRow leaves untyped are there.
          requests as unknown as Parameters<
            typeof ClassmojiService.regradeRequest.openQuizRequestLateness
          >[1],
          scale
        )
      : new Map<
          string,
          { lateHours: number | null; countedEmoji: string | null; lateWaived?: boolean }
        >();
  // No issue link for a learner with no git account, as in list_repos.
  const needsGit =
    learnerId !== null &&
    requests.some(r => r.git_repo_assignment) &&
    assignmentNeedsGitAccount('REPO', await isLaunchOnlyUser(learnerId));
  const feedbackIds = await feedbackSetIds(
    ctx,
    requests.flatMap(r => (r.git_repo_assignment ? [r.git_repo_assignment] : []))
  );
  const git = needsGit ? null : orgGit(ctx);
  return requests.map(r => regradeRow(r, git, scale, feedbackIds, lateness.get(r.id)));
}

export const regradeQueueResource: ResourceDefinition = {
  name: 'regrade-requests',
  uriTemplate: 'classmoji://{org}/{slug}/regrade-requests',
  title: 'Regrade request queue',
  description:
    'All regrade requests in the classroom with student + grader comments and the affected ' +
    'submission or quiz attempt (grades as emoji, and feedback_set: the submission has an ' +
    'in-app feedback text). Teaching team only.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: { resourceType: 'REGRADE_REQUEST' },
  handler: async (_vars, ctx) => {
    const { classroomId } = classroomCtx(ctx);
    const requests = (await ClassmojiService.regradeRequest.findManyForDisplay(
      classroomId,
      {}
    )) as RegradeRow[];
    const rows = await regradeRows(ctx, requests, { withLateness: true });
    return { count: rows.length, requests: rows };
  },
};

export const regradeMineResource: ResourceDefinition = {
  name: 'regrade-requests-mine',
  uriTemplate: 'classmoji://{org}/{slug}/regrade-requests/mine',
  title: 'My regrade requests',
  description:
    'Your own regrade requests in this classroom (status, your comment, the staff reply, the ' +
    'affected submission or quiz attempt, grades as emoji). Students only.',
  scope: 'read',
  roles: STUDENT_ONLY,
  handler: async (_vars, ctx) => {
    const { classroomId } = classroomCtx(ctx);
    const requests = (await ClassmojiService.regradeRequest.findManyForDisplay(classroomId, {
      student_id: ctx.viewer.userId,
    })) as RegradeRow[];
    const rows = await regradeRows(ctx, requests, { learnerId: ctx.viewer.userId });
    return { count: rows.length, requests: rows };
  },
};
