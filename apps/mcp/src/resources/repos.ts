/**
 * `repos` + `grades-mine` — classmoji://{org}/{slug}/repos, …/grades-mine.
 *
 * Naming trap (plan §2): a `Repository` is the instructor-authored assignment
 * CONTAINER ("Lab 1"), not a git repo; `Assignment` is the due-dated slice
 * within it; the student's actual instance is a `GitRepoAssignment` on their
 * `GitRepo`.
 *
 * repos (any member — mirrors student.$class.repos allowedRoles):
 *   - Staff see every container + assignment incl. unpublished
 *     (repository.findByClassroomId, as the admin repos loader does), with
 *     every field repo_update edits (template, team settings, tag_id, project
 *     template) — staff view only; the student view does not carry them. Each
 *     assignment also names the module it belongs to (`module_id`, the value
 *     assignment_update moves), staff view only for the same reason.
 *   - Students see only is_published containers with is_published assignments
 *     (repository.findPublished), further narrowed — as the student route
 *     does — to containers they own a GitRepo for, each assignment annotated
 *     with their own submission. Grades appear ONLY when
 *     Assignment.grades_released (locked decision 7): the web loader ships
 *     unreleased grades and relies on the client not to render them — a data
 *     API must not.
 *   - The student nav flag show_repos=false returns {enabled:false} for
 *     students (nav parity; staff unaffected).
 *   - Staff rows carry each assignment's submission_mode and feedback_place
 *     (what assignment_update's feedback_place rule reads).
 *   - A student's own submission carries `feedback` (see below).
 *
 * grades-mine (STUDENT self):
 *   Repository submissions mirror the student dashboard's feedback list:
 *   filter = assignment.grades_released && (grades.length > 0 || it has an
 *   in-app feedback text the student may read) — grades_released is the SOLE
 *   visibility gate for them. An issue link alone does not list a submission
 *   (every ISSUE-mode submission has one); it rides on the entries listed. Same DTO fields (grader identity narrowed to id+name).
 *
 *   Submission feedback (both reads): `feedback` is built ONLY by
 *   `studentFeedbackView` (@classmoji/utils), the builder the web's
 *   Assignments page uses, over `submissionFeedback.releasedTextsForStudent`
 *   (the caller's own released in-app texts, ownership and release checked in
 *   its query again): null until the assignment's grades are released; then
 *   {place:'IN_APP', text, author_name, updated_at} when a text exists, or
 *   {place:'ISSUE', url} (the submission's issue). A failed read of the texts
 *   is reported and the rows go out without in-app feedback, as the web's
 *   Assignments page degrades (issue links are built without a read). Queries are classroom_id-scoped
 *   (not slug-scoped like helper.findAllAssignmentsForStudent) because slugs
 *   are only unique per git org.
 *
 *   Quiz scores (`quiz_grades`) show as soon as an attempt is scored, as on the
 *   web: one row per quiz item the grade engine counts for this student
 *   (quizGradeItems.loadQuizGradeItems, the loader every total uses), with the
 *   grade of the attempt that counts as the classroom's emoji (before the late
 *   penalty; no number, E6) and that attempt's late hours, as for
 *   repositories. A quiz whose deadline (plus the hours bought on it) passed
 *   with no attempt is a counted 0 (`counts_as_zero`). Gated on
 *   entitlement.quizzesVisibleOrThrow, the predicate the totals use: where
 *   quizzes are hidden the key is absent, and a failed lookup fails the read
 *   rather than dropping the quizzes.
 *
 *   final_grade / estimated_grade: the STUDENT caller gets the grade line the
 *   student dashboard shows, from the same entry point
 *   (`helper.gradeSummaryForStudent` over the submissions read above, which
 *   go through the same `findForUser` include as the dashboard's
 *   `findAllAssignmentsForStudent`). Where the owner released final grades
 *   and the student has one: `final_grade: {letter}` (the gradebook's Override
 *   where set, else its Letter) and no estimated_grade. Otherwise, where the
 *   owner turned on `show_grades_to_students`: `estimated_grade`, over
 *   released grades only and never the override; null when there is nothing
 *   to estimate or the read failed (logged), as on the dashboard. Both keys
 *   are absent where neither setting is on, with nothing read for them.
 */

import getPrisma from '@classmoji/database';
import { reportError } from '@classmoji/utils/error-report';
import { ClassmojiService } from '@classmoji/services';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import {
  assignmentNeedsGitAccount,
  countingQuizScore,
  effectiveDeadline,
  effectiveTokensPerHour,
  isReleased,
  studentFeedbackView,
  type GitWebContext,
  type StoredSubmissionFeedback,
} from '@classmoji/utils';
import type { ResourceDefinition, ToolContext } from '../mcp/registry.ts';
import { classroomLinks } from '../links.ts';
import { emojiFor, loadQuizEmojiScale, studentQuizGradeView } from '../tools/quizGradeEmoji.ts';
import {
  MEMBER,
  STUDENT_ONLY,
  classroomCtx,
  gradeRefs,
  graderRefs,
  isStaff,
  issueUrl,
  orgGit,
  sanitizedSettings,
  type SubmissionLike,
} from './shape.ts';

interface AssignmentRow {
  id: string;
  module_id?: string | null;
  title: string;
  slug?: string | null;
  weight: number;
  is_extra_credit?: boolean;
  is_published: boolean;
  description?: string | null;
  student_deadline?: Date | null;
  grader_deadline?: Date | null;
  /** Empty = the classroom's default price. */
  tokens_per_hour: number | null;
  release_at?: Date | null;
  grades_released: boolean;
  submission_mode?: string | null;
  feedback_place?: string | null;
}

interface RepositoryRow {
  id: string;
  title: string;
  slug?: string | null;
  description?: string | null;
  is_published: boolean;
  type: string;
  template?: string | null;
  tag_id?: string | null;
  team_formation_mode?: string | null;
  team_formation_deadline?: Date | null;
  max_team_size?: number | null;
  project_template_id?: string | null;
  project_template_title?: string | null;
  assignments: AssignmentRow[];
  tag?: { id?: string; name?: string | null } | null;
}

/** grades-mine's description; my_grades (tools/reads.ts) carries the same text. */
export const GRADES_MINE_DESCRIPTION =
  'Your own grades in this classroom. Repository submissions appear only once their grades ' +
  'are released (Assignment.grades_released). Quiz grades (quiz_grades) appear as soon as an ' +
  "attempt is scored: emoji, the grade of the attempt that counts on the classroom's scale " +
  '(a score-N badge on the numeric scale, never a number), before any late penalty, with how ' +
  'many hours late it was (after any hours you bought); adjusted and original_emoji when ' +
  'staff changed it, and instructor_comment with instructor_name; or the emoji for 0 with ' +
  'counts_as_zero when the deadline passed with no attempt; late_override when staff waived ' +
  'your late penalty (late_hours 0; a quiz you never took still counts 0). final_grade {letter}, present once the instructor releases final grades, ' +
  'is your final course grade. Otherwise estimated_grade, present only where the instructor ' +
  'shows it, is the estimate on your dashboard from released grades: {kind:"letter",letter,' +
  'count} or {kind:"emoji",emoji,count}; null when there is none. Each submission has ' +
  'feedback once released: {place:"IN_APP",text,author_name,updated_at}, {place:"ISSUE",url} ' +
  '(read it on the issue) or null; one with an in-app text and no grade is listed too. ' +
  'Students only.';

/** The viewer's own GitRepoAssignments in this classroom (individual + team). */
export async function findMySubmissions(ctx: ToolContext): Promise<SubmissionLike[]> {
  const { classroomId } = classroomCtx(ctx);
  // Same service call the webapp's helper uses, but scoped by classroom_id
  // instead of slug (slug is ambiguous across git orgs).
  return (await ClassmojiService.gitRepoAssignment.findForUser({
    git_repo: {
      classroom_id: classroomId,
      OR: [
        { student_id: ctx.viewer.userId },
        { team: { memberships: { some: { user_id: ctx.viewer.userId } } } },
      ],
    },
  })) as SubmissionLike[];
}

/**
 * The feedback the caller may read on each of their own submissions, keyed by
 * submission id (see the header): one read of their released in-app texts for
 * all of `submissions`, then the one builder per submission.
 */
async function myFeedback(
  ctx: ToolContext,
  submissions: readonly SubmissionLike[],
  git: GitWebContext | null
) {
  let texts: Map<string, StoredSubmissionFeedback>;
  try {
    texts = await ClassmojiService.submissionFeedback.releasedTextsForStudent({
      userId: ctx.viewer.userId,
      submissions,
    });
  } catch (error: unknown) {
    const { classroomId } = classroomCtx(ctx);
    console.error('[mcp] student feedback read failed', { classroomId }, error);
    reportError(error, {
      surface: 'mcp.student_feedback.read',
      tags: { classroom_id: classroomId },
    });
    texts = new Map();
  }
  return new Map(
    submissions.map(s => {
      const view = studentFeedbackView({
        assignment: s.assignment,
        feedback: texts.get(s.id) ?? null,
        issueUrl: issueUrl(git, s),
      });
      return [
        s.id,
        view === null
          ? null
          : view.place === 'IN_APP'
            ? {
                place: view.place,
                text: view.text,
                author_name: view.authorName,
                updated_at: view.updatedAt,
              }
            : { place: view.place, url: view.url },
      ] as const;
    })
  );
}

export const reposResource: ResourceDefinition = {
  name: 'repos',
  uriTemplate: 'classmoji://{org}/{slug}/repos',
  title: 'Assignment containers (repos)',
  description:
    'Assignment containers ("repos") with their due-dated assignments. Staff see all incl. ' +
    'unpublished, each assignment with the module_id it belongs to, its submission_mode and ' +
    'feedback_place; students see published-only ' +
    'containers they have a git repo for, with their own submission status per assignment ' +
    '(grades and feedback only after release) and its `availability` (OPEN, SCHEDULED with ' +
    '`opens_at`, PREPARING: released, not in their repository yet, or NEEDS_GIT_ACCOUNT: the ' +
    'learner has no Github or Gitlab account). Repos and assignments carry `url`, where each ' +
    'opens in the app for your role (null for a scheduled assignment, and with no git account).',
  scope: 'read',
  roles: MEMBER,
  handler: async (_vars, ctx) => {
    const { classroomId, role, classroom } = classroomCtx(ctx);
    const staff = isStaff(role);
    const links = classroomLinks(role, (classroom as unknown as { slug: string }).slug);
    // An assignment without its own extension price pays the classroom's.
    // tokens_per_hour stays the assignment's own value (null = follows the
    // classroom), the same as every other tool reports and assignment_update
    // writes, so reading it back and writing it never pins the classroom's
    // price onto the assignment. effective_tokens_per_hour is what one hour
    // actually costs.
    const classroomTokensPerHour =
      (classroom as unknown as { settings?: { default_tokens_per_hour?: number } | null }).settings
        ?.default_tokens_per_hour ?? 0;
    const price = (own: number | null) => ({
      tokens_per_hour: own,
      effective_tokens_per_hour: effectiveTokensPerHour(own, classroomTokensPerHour),
    });

    if (!staff) {
      const settings = (classroom as unknown as { settings?: { show_repos?: boolean } | null })
        .settings;
      if (settings?.show_repos === false) {
        return { enabled: false, repositories: [] };
      }
    }

    if (staff) {
      const repos = (await ClassmojiService.repository.findByClassroomId(
        classroomId
      )) as RepositoryRow[];
      return {
        enabled: true,
        repositories: repos.map(r => ({
          id: r.id,
          title: r.title,
          slug: r.slug ?? null,
          url: links.repository(r.title),
          description: r.description ?? null,
          type: r.type,
          is_published: r.is_published,
          // Everything repo_update edits, so an agent can read before it writes.
          template: r.template ?? null,
          team_formation_mode: r.team_formation_mode ?? null,
          team_formation_deadline: r.team_formation_deadline ?? null,
          max_team_size: r.max_team_size ?? null,
          project_template_id: r.project_template_id ?? null,
          project_template_title: r.project_template_title ?? null,
          // `tag` stays the name (existing shape); `tag_id` is what the write
          // tools take.
          tag: r.tag?.name ?? null,
          tag_id: r.tag_id ?? null,
          assignments: r.assignments.map(a => ({
            id: a.id,
            title: a.title,
            slug: a.slug ?? null,
            url: links.assignment({ id: a.id, type: 'REPO' }),
            // The module the assignment lives in (see list_modules);
            // assignment_update with module_id moves it.
            module_id: a.module_id ?? null,
            weight: a.weight,
            is_extra_credit: a.is_extra_credit ?? false,
            is_published: a.is_published,
            student_deadline: a.student_deadline ?? null,
            grader_deadline: a.grader_deadline ?? null,
            release_at: a.release_at ?? null,
            grades_released: a.grades_released,
            // How it is submitted, and where its feedback reaches the student
            // (ISSUE only with submission_mode ISSUE).
            submission_mode: a.submission_mode ?? null,
            feedback_place: a.feedback_place ?? null,
            ...price(a.tokens_per_hour),
            // What assignment_update description edits: the issue body in
            // ISSUE mode (REPO mode opens no issue).
            description: a.description ?? null,
          })),
        })),
      };
    }

    // STUDENT: published containers/assignments only, narrowed to owned repos.
    const [repos, submissions, launchOnly] = await Promise.all([
      ClassmojiService.repository.findPublished(classroomId) as Promise<RepositoryRow[]>,
      findMySubmissions(ctx),
      isLaunchOnlyUser(ctx.viewer.userId),
    ]);
    // A learner with no git account can be on a team that has a repository:
    // its work stays listed, with no address on the git host or in the app.
    const needsGit = assignmentNeedsGitAccount('REPO', launchOnly);
    const git = needsGit ? null : orgGit(ctx);
    const ownedRepositoryIds = new Set(
      submissions.map(s => s.git_repo?.repository_id).filter(Boolean)
    );
    const byAssignment = new Map(submissions.map(s => [s.assignment?.id, s]));
    const feedback = await myFeedback(ctx, submissions, git);
    const now = new Date();

    return {
      enabled: true,
      repositories: repos
        .filter(r => ownedRepositoryIds.has(r.id))
        .map(r => ({
          id: r.id,
          title: r.title,
          slug: r.slug ?? null,
          url: needsGit ? null : links.repository(r.title),
          description: r.description ?? null,
          type: r.type,
          assignments: r.assignments.map(a => {
            const mine = byAssignment.get(a.id);
            const scheduled = !mine && !isReleased(a.release_at, now);
            return {
              id: a.id,
              title: a.title,
              slug: a.slug ?? null,
              // Scheduled work shows its title and dates only, never a link.
              // Nor work that needs an account the learner does not have.
              url: scheduled || needsGit ? null : links.assignment({ id: a.id, type: 'REPO' }),
              weight: a.weight,
              is_extra_credit: a.is_extra_credit ?? false,
              student_deadline: a.student_deadline ?? null,
              // Where it stands for the caller, as list_modules reports it:
              // in their repository (OPEN), opening later (SCHEDULED, with
              // opens_at), released and not in their repository yet, or for a
              // learner with no git account NEEDS_GIT_ACCOUNT once released.
              availability: scheduled
                ? 'SCHEDULED'
                : needsGit
                  ? 'NEEDS_GIT_ACCOUNT'
                  : mine
                    ? 'OPEN'
                    : 'PREPARING',
              opens_at: scheduled ? (a.release_at ?? null) : null,
              grades_released: a.grades_released,
              ...price(a.tokens_per_hour),
              my_submission: mine
                ? {
                    id: mine.id,
                    status: mine.status,
                    closed_at: mine.closed_at ?? null,
                    is_late_override: mine.is_late_override ?? false,
                    issue_url: issueUrl(git, mine),
                    // Locked decision 7: grades only after release.
                    grades: a.grades_released ? gradeRefs(mine.grades) : [],
                    graders: graderRefs(mine.graders),
                    // Null until release, by the one builder (see the header).
                    feedback: feedback.get(mine.id) ?? null,
                  }
                : null,
            };
          }),
        })),
    };
  },
};

/**
 * The caller's quiz rows for grades-mine, or null where quizzes are hidden.
 * Which quizzes have a row, and which are a counted 0, comes from the grade
 * loader; the counting attempt is re-derived from the same inputs with the
 * same rule (`countingQuizScore`: the strategy picks among late-penalised
 * scores), so the row names the attempt the total counts.
 */
async function myQuizGrades(ctx: ToolContext) {
  const { classroomId } = classroomCtx(ctx);
  const quizzesVisible = await ClassmojiService.entitlement.quizzesVisibleOrThrow(classroomId);
  if (!quizzesVisible) return null;

  const studentId = ctx.viewer.userId;
  const now = new Date();
  const items =
    (
      await ClassmojiService.quizGradeItems.loadQuizGradeItems({
        classroomId,
        quizzesVisible,
        userIds: [studentId],
        now,
      })
    ).get(studentId) ?? [];
  if (items.length === 0) return [];

  const itemByAssignment = new Map(items.map(item => [item.assignment_id, item]));
  const assignmentIds = [...itemByAssignment.keys()];
  const assignments = await getPrisma().assignment.findMany({
    where: { id: { in: assignmentIds }, type: 'QUIZ', module: { classroom_id: classroomId } },
    select: {
      id: true,
      title: true,
      quiz_id: true,
      student_deadline: true,
      module: { select: { id: true, title: true } },
      quiz: { select: { grading_strategy: true } },
    },
    orderBy: [{ student_deadline: 'asc' }, { title: 'asc' }],
  });
  const quizIds = assignments.flatMap(a => (a.quiz_id ? [a.quiz_id] : []));
  const [attempts, hours, waived, scale] = await Promise.all([
    ClassmojiService.quizAttempt.findForUserByQuizIds(studentId, quizIds),
    ClassmojiService.quizGradeItems.netQuizExtensionHours({
      classroomId,
      studentId,
      assignmentIds,
    }),
    // The grade loader read the same waivers; the row names them.
    ClassmojiService.quizLateWaiver.waivedAssignmentIdsForStudent({
      classroomId,
      studentId,
      assignmentIds,
    }),
    loadQuizEmojiScale(classroomId),
  ]);
  const penalty = Number(sanitizedSettings(ctx).late_penalty_points_per_hour ?? 0) || 0;

  const scored = assignments.map(a => {
    const item = itemByAssignment.get(a.id);
    const extensionHours = hours.get(a.id) ?? 0;
    const score =
      !item || item.counts_as_zero
        ? null
        : countingQuizScore(
            attempts.filter(t => t.quiz_id === a.quiz_id),
            a.quiz?.grading_strategy,
            {
              studentDeadline: a.student_deadline,
              extensionHours,
              lateWaived: waived.has(a.id),
              latePenaltyPerHour: penalty,
              emojiScale: scale,
            }
          );
    return { a, item, extensionHours, score };
  });

  // The counting attempts' comment to the student and its author's name (D6),
  // the caller's own attempts only.
  const countingIds = scored.flatMap(({ score }) =>
    score?.counting_attempt_id ? [score.counting_attempt_id] : []
  );
  const notes = new Map(
    countingIds.length === 0
      ? []
      : (
          await getPrisma().quizAttempt.findMany({
            where: { id: { in: countingIds }, user_id: studentId },
            select: { id: true, instructor_comment: true, comment_by: { select: { name: true } } },
          })
        ).map(row => [row.id, row])
  );

  return scored.flatMap(({ a, item, extensionHours, score }) => {
    if (!item) return [];
    const counting = score?.counting ?? null;
    const note = counting ? notes.get(counting.id) : undefined;
    const grade = studentQuizGradeView(
      counting
        ? {
            ...counting,
            instructor_comment: note?.instructor_comment ?? null,
            comment_by: note?.comment_by ?? null,
          }
        : null,
      scale
    );
    return [
      {
        assignment_id: a.id,
        quiz_id: a.quiz_id,
        title: a.title,
        module: a.module ? { id: a.module.id, title: a.module.title } : null,
        student_deadline: a.student_deadline ?? null,
        // The due date with the hours this student bought on it.
        effective_deadline: effectiveDeadline(a.student_deadline, extensionHours),
        // The grade of the attempt that counts, before the late penalty, as
        // an emoji (an adjustment's own); the emoji for 0 for a counted zero.
        emoji: item.counts_as_zero ? emojiFor(0, scale) : grade.emoji,
        adjusted: grade.adjusted,
        original_emoji: grade.original_emoji,
        instructor_comment: grade.instructor_comment,
        instructor_name: grade.instructor_name,
        late_hours: score?.late_hours ?? 0,
        counts_as_zero: item.counts_as_zero,
        // Staff waived this student's late penalty on the quiz.
        late_override: waived.has(a.id),
        counting_attempt_id: score?.counting_attempt_id ?? null,
        completed_at: score?.counting?.completed_at ?? null,
      },
    ];
  });
}

type SummaryInput = Parameters<typeof ClassmojiService.helper.gradeSummaryForStudent>[0];

/** Whether the caller is shown a grade line: the student dashboard's predicate. */
function showsGradeSummary(ctx: ToolContext): boolean {
  return ClassmojiService.helper.showsGradeSummary(
    classroomCtx(ctx).role,
    sanitizedSettings(ctx) as SummaryInput['settings']
  );
}

/**
 * The caller's grade line, from the same entry point and inputs as the
 * student dashboard. Fails soft as the dashboard does: a failed read is
 * logged and gives null, never a failed my_grades.
 */
async function myGradeSummary(ctx: ToolContext, submissions: SubmissionLike[]) {
  const { classroomId, membership, role } = classroomCtx(ctx);
  const userId = ctx.viewer.userId;
  try {
    return await ClassmojiService.helper.gradeSummaryForStudent({
      role,
      classroomId,
      userId,
      // findForUser rows: the assignment, grades and the computed lateness
      // fields the grade reads are all loaded (SubmissionLike narrows them).
      submissions: submissions as unknown as SummaryInput['submissions'],
      letterOverride: membership.letter_grade,
      settings: sanitizedSettings(ctx) as SummaryInput['settings'],
    });
  } catch (error: unknown) {
    console.error('[mcp grades-mine] grade summary failed', { classroomId, userId }, error);
    reportError(error, { surface: 'mcp.grades_mine.summary', tags: { classroom_id: classroomId } });
    return null;
  }
}

/**
 * The payload keys for a grade line: `final_grade` when the student has a
 * released final grade; else `estimated_grade` (null allowed) where the
 * estimate is on; else none.
 */
function gradeSummaryKeys(
  ctx: ToolContext,
  summary: Awaited<ReturnType<typeof myGradeSummary>> | undefined
) {
  if (summary === undefined) return {};
  if (summary?.kind === 'final') return { final_grade: { letter: summary.letter } };
  if (sanitizedSettings(ctx).show_grades_to_students === true) {
    return { estimated_grade: summary };
  }
  return {};
}

export const gradesMineResource: ResourceDefinition = {
  name: 'grades-mine',
  uriTemplate: 'classmoji://{org}/{slug}/grades-mine',
  title: 'My grades',
  description: GRADES_MINE_DESCRIPTION,
  scope: 'read',
  roles: STUDENT_ONLY,
  handler: async (_vars, ctx) => {
    const submissionsPromise = findMySubmissions(ctx);
    const [submissions, launchOnly, quizGrades, gradeSummary] = await Promise.all([
      submissionsPromise,
      isLaunchOnlyUser(ctx.viewer.userId),
      myQuizGrades(ctx),
      // Started as soon as the submissions arrive; nothing is read when off.
      showsGradeSummary(ctx)
        ? submissionsPromise.then(rows => myGradeSummary(ctx, rows))
        : Promise.resolve(undefined),
    ]);
    // No issue link for a learner with no git account, as in list_repos.
    const git = assignmentNeedsGitAccount('REPO', launchOnly) ? null : orgGit(ctx);
    const feedback = await myFeedback(ctx, submissions, git);

    // Released, AND graded or carrying an in-app text the student may read
    // (the builder answers null before release, so a text never shows an
    // unreleased submission). An issue link alone lists nothing: every
    // ISSUE-mode submission has one.
    const released = submissions.filter(
      s =>
        s.assignment?.grades_released &&
        ((s.grades?.length ?? 0) > 0 || feedback.get(s.id)?.place === 'IN_APP')
    );

    return {
      count: released.length,
      grades: released.map(s => ({
        id: s.id,
        assignment_title: s.assignment?.title ?? null,
        repository_title: s.git_repo?.repository?.title ?? null,
        team: s.git_repo?.team ? { id: s.git_repo.team.id, name: s.git_repo.team.name } : null,
        status: s.status,
        closed_at: s.closed_at ?? null,
        grades: gradeRefs(s.grades),
        graders: graderRefs(s.graders),
        issue_url: issueUrl(git, s),
        feedback: feedback.get(s.id) ?? null,
      })),
      // Absent where the classroom hides quizzes: no trace of them.
      ...(quizGrades ? { quiz_grades: quizGrades } : {}),
      // Absent where the classroom shows students neither a final grade nor an estimate.
      ...gradeSummaryKeys(ctx, gradeSummary),
    };
  },
};
