/**
 * Curriculum-content read surfaces:
 *   pages           — any member. The student Pages view
 *                     (student.$class.pages) lists the class's published
 *                     pages when it has no front page to dock
 *                     (page.findPublishedForClassroom: is_draft=false, by
 *                     title). The staff pages listing (admin.$class.pages,
 *                     and its teacher and assistant routes) returns every
 *                     page. Here: OWNER/TEACHER → full list, each page with the
 *                     editor's Copy link address (`share_url`, null for a
 *                     draft); ASSISTANT/STUDENT → the published pages, id
 *                     and title; students get {enabled:false} when
 *                     show_pages=false (nav parity).
 *   modules         — any member (mirrors student.$class.modules, which the
 *                     assistant route re-exports): show_modules=false →
 *                     {enabled:false}; staff see unpublished, students see
 *                     published modules with published items and published
 *                     assignments only (a REPO assignment only once its
 *                     repository is published too — module.listForClassroom
 *                     decides both). Each module carries its content `items`
 *                     AND its `assignments`, the placement the Modules page
 *                     shows. Staff get each assignment's target and grading
 *                     fields; a student gets only what their module row
 *                     renders (title, type, due date) — never the quiz or
 *                     form behind it, which may still be a draft. Quiz
 *                     assignments are dropped for every role unless
 *                     entitlement.quizzesVisible (quiz runtime configured,
 *                     Pro, quizzes on); legacy
 *                     QUIZ items are listed for nobody (a quiz is in a
 *                     module through its assignment). Legacy
 *                     REPOSITORY item rows are passed through unchanged: the
 *                     member screens no longer draw them, but the public
 *                     course site still does.
 *   quizzes         — roles OWNER/TEACHER/ASSISTANT/STUDENT, matching the quiz
 *                     routes. Gate order mirrors the routes: role check →
 *                     Pro-tier → quizzes_enabled → the quiz runtime
 *                     (Trigger): for students as part of
 *                     entitlement.quizzesVisibleOrThrow, for staff
 *                     entitlement.isQuizRuntimeConfigured. Students get the
 *                     published quizzes, closed ones included (as the web
 *                     list), with the
 *                     student route's field allowlist (no
 *                     system_prompt/rubric_prompt); staff get the admin one
 *                     without the two prompts (has_system_prompt instead),
 *                     so the list stays small.
 *   quiz            — teaching team: one quiz's staff row plus
 *                     system_prompt and rubric_prompt (quiz_get), behind the
 *                     staff branch's gates, found only in this classroom.
 *                     `source_material` (the linked pages and decks, in
 *                     order) is drafts-included for staff and published-only
 *                     for students — the service decides that per list.
 *   calendar        — any member; calendar.getClassroomCalendar already
 *                     expands recurrence and merges assignment deadlines. The
 *                     parameterless URI covers the current month in the
 *                     classroom's zone (web default shape);
 *                     …/calendar/{start}/{end} takes ISO dates, read as whole
 *                     days in that zone.
 */

import getPrisma from '@classmoji/database';
import { ClassmojiService, pageShareUrlFor } from '@classmoji/services';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import {
  assignmentNeedsGitAccount,
  countingQuizScore,
  effectiveDeadline,
  effectiveTokensPerHour,
  gitUsername,
  isRealCalendarDate,
  isReleased,
  localDayRange,
  localMonthGridRange,
  type ScorableQuizAttempt,
  type WithGitAccounts,
} from '@classmoji/utils';
import { ToolError } from '../mcp/errors.ts';
import { renderZone } from '../mcp/localTimes.ts';
import type { ResourceDefinition, ToolContext } from '../mcp/registry.ts';
import { assertProTier } from '../authz/proTier.ts';
import {
  emojiFor,
  loadQuizEmojiScale,
  studentQuizGradeView,
  type EmojiScale,
  type StudentAdjustedAttempt,
} from '../tools/quizGradeEmoji.ts';
import {
  MEMBER,
  QUIZ_ROLES,
  TEACHING_TEAM,
  classroomCtx,
  isStaff,
  quizPlacement,
  sanitizedSettings,
  type QuizPlacementSource,
} from './shape.ts';
import { findMySubmissions } from './repos.ts';
import { classroomLinks, pageUrl, type ClassroomLinks } from '../links.ts';

// ─── pages ───────────────────────────────────────────────────────────────────

interface PageRow {
  id: string;
  title: string;
  slug?: string | null;
  is_draft?: boolean;
  is_public?: boolean;
  created_at?: Date;
  updated_at?: Date;
}

export const pagesResource: ResourceDefinition = {
  name: 'pages',
  uriTemplate: 'classmoji://{org}/{slug}/pages',
  title: 'Pages',
  description:
    'Course pages, each with `url`, where it opens in the app for your role. OWNER/TEACHER see ' +
    "every page incl. drafts, each also with `share_url`, the address the editor's Copy link " +
    "gives (the class site's when it is live, else the pages app's; members-only for a private " +
    'page; null for a draft). Assistants and students see the published pages (id, title and ' +
    'url, by title).',
  scope: 'read',
  roles: MEMBER,
  handler: async (_vars, ctx) => {
    const { classroomId, role, status, classroom } = classroomCtx(ctx);

    // Full listing mirrors admin.$class.pages: OWNER + TEACHER (ASSISTANT excluded).
    if (role === 'OWNER' || role === 'TEACHER') {
      const { slug: classroomSlug, is_archived } = classroom as unknown as {
        slug?: string | null;
        is_archived?: boolean;
      };
      const [pages, shareUrlFor] = await Promise.all([
        ClassmojiService.page.findByClassroomId(classroomId) as Promise<PageRow[]>,
        // The editor's Copy link rule (`pageShareUrlFor`), resolved once for
        // the classroom and applied per row.
        classroomSlug
          ? pageShareUrlFor({ id: classroomId, status, is_archived }, classroomSlug)
          : null,
      ]);
      return {
        enabled: true,
        pages: pages.map(p => ({
          id: p.id,
          title: p.title,
          slug: p.slug ?? null,
          is_draft: p.is_draft ?? false,
          is_public: p.is_public ?? false,
          updated_at: p.updated_at ?? null,
          url: classroomSlug ? pageUrl(role, classroomSlug, p.id) : null,
          share_url: shareUrlFor
            ? shareUrlFor({
                id: p.id,
                slug: p.slug ?? null,
                is_draft: p.is_draft ?? false,
                is_public: p.is_public ?? false,
              })
            : null,
        })),
      };
    }

    if (role === 'STUDENT' && sanitizedSettings(ctx).show_pages === false) {
      return { enabled: false, pages: [] };
    }
    // Students + assistants: the published pages (id and title, by title).
    const pages = await ClassmojiService.page.findPublishedForClassroom(classroomId);
    const { slug: memberClassroomSlug } = classroom as unknown as { slug?: string | null };
    return {
      enabled: true,
      pages: pages.map(p => ({
        id: p.id,
        title: p.title,
        url: memberClassroomSlug ? pageUrl(role, memberClassroomSlug, p.id) : null,
      })),
    };
  },
};

// ─── modules ─────────────────────────────────────────────────────────────────

interface ModuleItemRow {
  id: string;
  item_type: string;
  position: number;
  page?: { id: string; title?: string | null; is_draft?: boolean } | null;
  slide?: { id: string; title?: string | null; is_draft?: boolean } | null;
  quiz?: { id: string; name?: string | null; status?: string } | null;
  repository?: { id: string; title?: string | null; is_published?: boolean } | null;
  /** Form is the fifth item type. It carries `title`, not `name`. */
  form?: {
    id: string;
    title?: string | null;
    slug?: string | null;
    status?: string;
    access?: string;
  } | null;
}

/** An assignment as `module.listForClassroom` loads it, with its target resolved. */
interface ModuleAssignmentRow {
  id: string;
  title: string;
  type: string;
  submission_mode?: string;
  weight: number;
  is_extra_credit?: boolean;
  is_published: boolean;
  student_deadline?: Date | null;
  release_at?: Date | null;
  repository?: { id: string; title?: string | null } | null;
  quiz?: { id: string; name?: string | null } | null;
  form?: { id: string; title?: string | null } | null;
  /** The pages and decks linked to the assignment, in their hand-arranged order. */
  pages?: Array<{ page: LinkedDoc | null }>;
  slides?: Array<{ slide: LinkedDoc | null }>;
}

interface LinkedDoc {
  id: string;
  title: string;
  is_draft: boolean;
  classroom_id: string;
}

interface ModuleRow {
  id: string;
  classroom_id: string;
  title: string;
  slug?: string | null;
  description?: string | null;
  position: number;
  is_published: boolean;
  items: ModuleItemRow[];
  assignments?: ModuleAssignmentRow[];
}

/**
 * One item, reduced to {type, target id, title}.
 *
 * Exactly one of the five target columns is populated per row (the item_type
 * names which), so the `??` chain resolves whichever it is. Forms are included:
 * `module.listForClassroom`'s ITEM_INCLUDE already loads `form: true`, and its
 * `isItemPublished` already hides a DRAFT form from students the same way it
 * hides a draft page — so nothing here has to re-decide visibility. A Form's
 * label lives in `title` (a Quiz is the odd one out with `name`).
 *
 * `position` is the item's place in the list as this caller sees it, not the
 * stored column. The stored numbers run over every row of the module, so where
 * quiz items are hidden a gap would say one sits there (exactly so after a
 * reorder, which renumbers 0..n-1 over the full list).
 */
function moduleItemSummary(
  item: ModuleItemRow,
  position: number,
  links: ClassroomLinks,
  /** The caller has no git account: a repository item has no link. */
  launchOnly = false
) {
  const target = item.page ?? item.slide ?? item.quiz ?? item.repository ?? item.form ?? null;
  const title =
    item.page?.title ??
    item.slide?.title ??
    item.quiz?.name ??
    item.repository?.title ??
    item.form?.title ??
    null;
  return {
    id: item.id,
    type: item.item_type,
    position,
    target_id: target?.id ?? null,
    title,
    url:
      item.repository && assignmentNeedsGitAccount('REPO', launchOnly)
        ? null
        : moduleItemUrl(item, links),
  };
}

/** Where a module item's target opens for this caller (null when it has none). */
function moduleItemUrl(item: ModuleItemRow, links: ClassroomLinks): string | null {
  if (item.page) return links.page(item.page.id);
  if (item.slide) return links.deck(item.slide.id);
  if (item.quiz) return links.quiz(item.quiz.id);
  if (item.repository?.title) return links.repository(item.repository.title);
  if (item.form?.slug) return links.form(item.form.slug);
  return null;
}

/**
 * The pages and decks linked to an assignment, pages first, as the Modules
 * page lists them under it. A student gets the published ones only, as their
 * module row shows them; staff get every one, each saying whether it is a
 * draft. One that belongs to another classroom is never listed, whatever row
 * it hangs off.
 *
 * A REPO or SUBMISSION assignment's resolved instructions page (lowest link
 * order — the explicit pin, when `assignment.service.pinInstructionsPage` set
 * one, else first created; the same ordering `page.findFirstLinkedByAssignmentIds`,
 * `student.$class.assignments_.$id` and `student.$class.handins.$id` read)
 * carries `primary: true` for whichever page that is, draft or not: a
 * teacher's pin is a promise about one specific page, not "whichever page is
 * published", so this never substitutes a different, lower-priority linked
 * page in its place. A student whose pinned page is still a draft is not
 * handed it marked primary, nor handed a substitute — `shown` below already
 * keeps a draft out of a student's own `materials` list entirely, so a
 * pinned draft simply carries no `primary` item for them, exactly matching
 * the "no instructions yet" the web page shows. Not computed for QUIZ/FORM:
 * this feature is REPO/SUBMISSION-only, and a flag here would wrongly imply
 * such a screen exists for those too.
 */
function assignmentMaterials(
  assignment: ModuleAssignmentRow,
  staff: boolean,
  classroomId: string,
  links: ClassroomLinks
) {
  const shown = (doc: LinkedDoc | null): doc is LinkedDoc =>
    doc !== null && doc.classroom_id === classroomId && (staff || !doc.is_draft);
  const primaryPageId =
    assignment.type === 'REPO' || assignment.type === 'SUBMISSION'
      ? ((assignment.pages ?? [])
          .map(link => link.page)
          .find((doc): doc is LinkedDoc => doc !== null && doc.classroom_id === classroomId)?.id ??
        null)
      : null;
  const entry = (type: 'PAGE' | 'SLIDE', doc: LinkedDoc) => ({
    type,
    id: doc.id,
    title: doc.title,
    ...(staff ? { is_draft: doc.is_draft } : {}),
    ...(type === 'PAGE' && doc.id === primaryPageId ? { primary: true } : {}),
    url: type === 'PAGE' ? links.page(doc.id) : links.deck(doc.id),
  });
  return [
    ...(assignment.pages ?? [])
      .map(link => link.page)
      .filter(shown)
      .map(doc => entry('PAGE', doc)),
    ...(assignment.slides ?? [])
      .map(link => link.slide)
      .filter(shown)
      .map(doc => entry('SLIDE', doc)),
  ];
}

/**
 * One assignment of a module.
 *
 * A STUDENT gets what their module row renders and nothing else: the
 * assignment's own id and title, its type, its due date and the published
 * pages and decks linked to it (`materials`), plus where it stands for them
 * (`availability`), as the web Modules and Assignments pages show it:
 * SCHEDULED, published with its release date ahead (`opens_at` says when; no
 * materials until then); PREPARING, a released REPO assignment not in their
 * repository yet; NEEDS_GIT_ACCOUNT, a released REPO assignment for a learner
 * an LMS launch made, who has no Github or Gitlab account (no materials, as
 * every web screen shows it); OPEN otherwise. Not the target: the
 * service's student filter (`openToStudents`) already leaves out an assignment
 * whose quiz or form is a draft, but the target's own name is still not what a
 * student's module row shows. Not weight, extra credit or submission mode
 * either: list_repos gives a student those for the repositories they hold a
 * git repo in.
 *
 * Staff get the placement in full: the target the type points at, as one
 * generic pair rather than three nullable id columns (a classroom without
 * quizzes must not carry a key that names one), the grading fields, the
 * publish flag, and every linked page and deck, drafts included.
 *
 * The array order IS the display order (the service sorts by the hand-arranged
 * position, then deadline, then title), so no position is emitted: a stored
 * position is only meaningful through that tie-break.
 */
function moduleAssignmentSummary(
  assignment: ModuleAssignmentRow,
  staff: boolean,
  classroomId: string,
  links: ClassroomLinks,
  /** STUDENT only: the assignments already in the caller's own (or team's) repository. */
  inMyRepo: ReadonlySet<string> = new Set(),
  now: Date = new Date(),
  /** STUDENT only: the caller has no git account (`isLaunchOnlyUser`). */
  needsGitAccount = false
) {
  const base = {
    id: assignment.id,
    title: assignment.title,
    type: assignment.type,
    student_deadline: assignment.student_deadline ?? null,
  };
  if (!staff) {
    const inRepo = assignment.type === 'REPO' && inMyRepo.has(assignment.id);
    const released = isReleased(assignment.release_at, now);
    if (!released && !inRepo) {
      // Scheduled work shows its title and dates only, never a link.
      return {
        ...base,
        url: null,
        availability: 'SCHEDULED' as const,
        opens_at: assignment.release_at ?? null,
        materials: [],
      };
    }
    if (assignmentNeedsGitAccount(assignment.type, needsGitAccount)) {
      // No link either: the web gives this learner's row none.
      return {
        ...base,
        url: null,
        availability: 'NEEDS_GIT_ACCOUNT' as const,
        opens_at: null,
        materials: [],
      };
    }
    return {
      ...base,
      url: links.assignment({ ...assignment, quizId: assignment.quiz?.id }),
      availability:
        assignment.type === 'REPO' && !inRepo ? ('PREPARING' as const) : ('OPEN' as const),
      opens_at: null,
      materials: assignmentMaterials(assignment, staff, classroomId, links),
    };
  }
  const staffBase = {
    ...base,
    url: links.assignment({ ...assignment, quizId: assignment.quiz?.id }),
    materials: assignmentMaterials(assignment, staff, classroomId, links),
  };

  const target = assignment.repository ?? assignment.quiz ?? assignment.form ?? null;
  return {
    ...staffBase,
    target_id: target?.id ?? null,
    target_title:
      assignment.repository?.title ?? assignment.quiz?.name ?? assignment.form?.title ?? null,
    ...(assignment.type === 'REPO' ? { submission_mode: assignment.submission_mode ?? null } : {}),
    weight: assignment.weight,
    is_extra_credit: assignment.is_extra_credit ?? false,
    is_published: assignment.is_published,
  };
}

export const modulesResource: ResourceDefinition = {
  name: 'modules',
  uriTemplate: 'classmoji://{org}/{slug}/modules',
  title: 'Modules (curriculum lists)',
  description:
    'Ordered curriculum modules, each with its content items (pages, slides, forms) and ' +
    'the assignments that belong to it (REPO, QUIZ or FORM, in display order). Students see ' +
    'published modules, items and assignments only, each assignment by title, type, due ' +
    'date, its published linked pages/decks (`materials`) and `availability`: SCHEDULED ' +
    '(published, opens at `opens_at`; no materials yet), PREPARING (a released repo ' +
    'assignment not in their repository yet), NEEDS_GIT_ACCOUNT (a repo assignment for a ' +
    'learner with no Github or Gitlab account; no materials) or OPEN; staff also see unpublished, ' +
    'with each assignment’s target, grading fields and draft materials flagged is_draft. ' +
    'Modules, items, assignments and materials carry `url`, where each opens in the app for ' +
    'your role (null for a scheduled assignment, and for one that needs a git account). ' +
    'Returns {enabled:false} when the classroom hides modules (show_modules).',
  scope: 'read',
  roles: MEMBER,
  handler: async (vars, ctx) => {
    const { classroomId, role, classroom } = classroomCtx(ctx);
    // The web route returns {enabled:false} for every role when the flag is off.
    if (sanitizedSettings(ctx).show_modules === false) {
      return { enabled: false, modules: [] };
    }

    // Quizzes appear only where quizzes do (entitlement.quizzesVisible: the
    // quiz runtime configured, Pro, switched on) — the predicate the web app's
    // module screens filter on too. The answer goes to listForClassroom, which applies
    // the student-visibility rule to a student's assignments with it
    // (published, past Opens, quizzes shown); staff, who see unpublished rows
    // too, have quiz assignments dropped below where quizzes are hidden.
    const staff = isStaff(role);
    const quizzesVisible = await ClassmojiService.entitlement.quizzesVisible(classroomId);
    const [listed, mySubmissions, needsGitAccount] = await Promise.all([
      ClassmojiService.module.listForClassroom(vars.slug, {
        includeUnpublished: staff,
        quizzesVisible,
        // A student also gets what opens later, as SCHEDULED (title and dates).
        includeScheduled: true,
      }),
      // The caller's own submission rows, to tell a repo assignment that is in
      // their repository from one that is not yet. Read for a student only.
      staff ? Promise.resolve([]) : findMySubmissions(ctx),
      // An account an LMS launch made has no Github or Gitlab login yet: its
      // repo assignments say only that, as the web Modules page does.
      staff ? Promise.resolve(false) : isLaunchOnlyUser(ctx.viewer.userId),
    ]);
    const modules = listed as ModuleRow[];
    const inMyRepo = new Set(
      mySubmissions.flatMap(submission =>
        submission.assignment?.id ? [submission.assignment.id] : []
      )
    );
    const now = new Date();

    // listForClassroom resolves by BARE slug. The slug is globally unique
    // (schema.prisma: `slug String @unique`), so it agrees with the authorized
    // classroom by construction; the guard is kept as defense in depth — if the
    // slug ever resolved elsewhere, refuse rather than serve another
    // classroom's modules (S1).
    if (modules.some(m => m.classroom_id !== classroomId)) {
      throw new ToolError(
        'internal',
        `Classroom slug '${vars.slug}' is ambiguous across git orgs — modules unavailable for this classroom`
      );
    }

    const links = classroomLinks(role, (classroom as unknown as { slug: string }).slug);
    return {
      enabled: true,
      modules: modules.map(m => ({
        id: m.id,
        title: m.title,
        slug: m.slug ?? null,
        url: links.module(m.slug),
        description: m.description ?? null,
        position: m.position,
        ...(staff ? { is_published: m.is_published } : {}),
        // A quiz is in a module through its assignment: legacy QUIZ items are
        // listed for nobody (listForClassroom leaves them out too).
        items: m.items
          .filter(item => item.item_type !== 'QUIZ')
          .map((item, index) => moduleItemSummary(item, index, links, needsGitAccount)),
        assignments: (m.assignments ?? [])
          .filter(a => quizzesVisible || a.type !== 'QUIZ')
          .map(a =>
            moduleAssignmentSummary(a, staff, classroomId, links, inMyRepo, now, needsGitAccount)
          ),
      })),
    };
  },
};

// ─── quizzes ─────────────────────────────────────────────────────────────────

interface QuizRow extends QuizPlacementSource {
  id: string;
  name: string;
  status: string;
  due_date?: Date | null;
  /** The quiz's assignment: it owns the module, dates, weight and publish state. */
  assignment?:
    | (NonNullable<QuizPlacementSource['assignment']> & {
        id?: string;
        tokens_per_hour?: number | null;
      })
    | null;
  weight: number;
  question_count: number;
  max_attempts: number;
  grading_strategy: string;
  include_code_context: boolean;
  course_search_enabled?: boolean;
  excluded_paths?: string[];
  code_sandbox_enabled?: boolean;
  hint_cost?: number;
  max_answers?: number;
  repository_id?: string | null;
  source_material?: Array<{
    kind: string;
    id: string;
    title: string;
    is_draft: boolean;
    order: number;
  }>;
  system_prompt?: string | null;
  rubric_prompt?: string;
  subject?: string | null;
  difficulty_level?: string | null;
  attemptsCount?: number;
  avgScore?: number | null;
  attemptsSummary?: unknown;
  attemptCount?: number;
  /** The student list's own attempts (student branch only). */
  attempts?: Array<
    ScorableQuizAttempt &
      StudentAdjustedAttempt & { attempt_number?: number | null; attemptNumber?: number }
  >;
}

/**
 * The Pro gate this file APPLIES (in the quizzes resource below) and no longer
 * owns.
 *
 * It used to CARRY the gate: a hand-mirrored copy of the webapp's
 * `assertProTier` that reached into `subscription.getProStateForClassroomId`
 * itself and raised its own error. That copy is retired.
 * `@classmoji/auth/server`'s lifted `assertProTier` is now the single
 * implementation the webapp, apps/pages' forms subtree and this server all gate
 * on; `../authz/proTier.ts` does nothing but translate its thrown 403 Response
 * into a ToolError, and it takes the whole ToolContext (reading the
 * already-authorized classroom's slug off it) rather than a bare classroom id.
 *
 * An `export { assertProTier }` used to sit here, left over from that move: a
 * pass-through of a symbol this module does not define and that no module ever
 * imported from it — the quiz write tools and the forms tools both take it from
 * `../authz/proTier.ts` directly. A re-export nobody uses reads like a second
 * home for a decision that must have exactly one, so it is gone.
 */

/**
 * What a student needs to buy extension hours on a quiz and to read their
 * lateness, from the quiz's assignment: its id (what extension_purchase
 * takes), the price of an hour (the assignment's own, else the classroom's;
 * 0 = no extensions), the net hours this student bought, the due date those
 * hours give, and — inside `my_attempts` — the late hours of the attempt that
 * counts. The counting attempt is the grade engine's (`countingQuizScore`:
 * the strategy picks among late-penalised scores), and its grade is shown
 * unpenalised as the classroom's emoji (an adjustment's own emoji, with the
 * AI's original and the instructor's comment: `studentQuizGradeView`), never
 * a number (E6). A quiz in no module has no assignment: no price, no hours,
 * its own due date, and the service's counting attempt. `my_attempts.attempts`
 * lists every attempt of the caller's (as the web quiz list does), each with
 * its grade, whether it is the one that counts, the instructor's comment and
 * the id of its open regrade request, so regrade_create can target any of
 * them.
 *
 * `late_override`: staff waived this student's late penalty on the quiz
 * (`QuizLateWaiver`): no attempt is late (`lateHours` 0).
 *
 * Four narrow reads for the whole list (prices, hours, waivers, open
 * requests), never one per quiz.
 */
async function studentQuizExtensions(ctx: ToolContext, quizzes: QuizRow[], scale: EmojiScale) {
  const { classroomId } = classroomCtx(ctx);
  const settings = sanitizedSettings(ctx);
  const classroomPrice = Number(settings.default_tokens_per_hour ?? 0) || 0;
  const penalty = Number(settings.late_penalty_points_per_hour ?? 0) || 0;
  const assignmentIds = quizzes.flatMap(q => (q.assignment?.id ? [q.assignment.id] : []));

  // The caller's own open requests on their own attempts in this classroom.
  const attemptIds = quizzes.flatMap(q => (q.attempts ?? []).map(attempt => attempt.id));
  const openRequests =
    attemptIds.length === 0
      ? []
      : await getPrisma().regradeRequest.findMany({
          where: {
            classroom_id: classroomId,
            student_id: ctx.viewer.userId,
            status: 'IN_REVIEW',
            quiz_attempt_id: { in: attemptIds },
          },
          select: { id: true, quiz_attempt_id: true },
        });
  const openRequestOf = new Map(openRequests.map(r => [r.quiz_attempt_id, r.id]));

  const [prices, hours, waived] =
    assignmentIds.length === 0
      ? [[], new Map<string, number>(), new Set<string>()]
      : await Promise.all([
          getPrisma().assignment.findMany({
            where: { id: { in: assignmentIds }, module: { classroom_id: classroomId } },
            select: { id: true, tokens_per_hour: true },
          }),
          ClassmojiService.quizGradeItems.netQuizExtensionHours({
            classroomId,
            studentId: ctx.viewer.userId,
            assignmentIds,
          }),
          ClassmojiService.quizLateWaiver.waivedAssignmentIdsForStudent({
            classroomId,
            studentId: ctx.viewer.userId,
            assignmentIds,
          }),
        ]);
  const priceOf = new Map(prices.map(p => [p.id, p.tokens_per_hour]));

  return {
    fieldsOf(q: QuizRow) {
      const a = q.assignment;
      if (!a?.id) {
        return {
          assignment_id: null,
          effective_tokens_per_hour: 0,
          extension_hours: 0,
          effective_due_date: q.due_date ?? null,
          late_override: false,
        };
      }
      const bought = hours.get(a.id) ?? 0;
      return {
        assignment_id: a.id,
        effective_tokens_per_hour: effectiveTokensPerHour(priceOf.get(a.id), classroomPrice),
        extension_hours: Math.max(0, bought),
        effective_due_date: effectiveDeadline(a.student_deadline, bought),
        late_override: waived.has(a.id),
      };
    },
    attemptsOf(q: QuizRow) {
      const summary = (q.attemptsSummary ?? null) as Record<string, unknown> | null;
      if (!summary) return null;
      // The service's scores are numbers: none of them leaves (E6).
      const { currentScore: _current, bestScore: _best, ...rest } = summary;
      const attempts = Array.isArray(q.attempts) ? q.attempts : [];
      const a = q.assignment;
      const late =
        a?.id && Array.isArray(q.attempts)
          ? countingQuizScore(q.attempts, q.grading_strategy, {
              studentDeadline: a.student_deadline,
              extensionHours: hours.get(a.id) ?? 0,
              lateWaived: waived.has(a.id),
              latePenaltyPerHour: penalty,
              emojiScale: scale,
            })
          : null;
      const countingId = late
        ? late.counting_attempt_id
        : typeof rest.countingAttemptId === 'string'
          ? rest.countingAttemptId
          : null;
      const counting = attempts.find(attempt => attempt.id === countingId) ?? null;
      const grade = studentQuizGradeView(counting, scale);
      return {
        ...rest,
        ...(late
          ? { countingAttemptId: late.counting_attempt_id, lateHours: late.late_hours }
          : {}),
        // The attempt the grade counts, as an emoji before any late penalty.
        current_emoji: grade.emoji,
        adjusted: grade.adjusted,
        original_emoji: grade.original_emoji,
        instructor_comment: grade.instructor_comment,
        instructor_name: grade.instructor_name,
        // Every attempt, newest first, as regrade_create targets.
        attempts: attempts.map(attempt => {
          const own = studentQuizGradeView(attempt, scale);
          return {
            id: attempt.id,
            attempt_number: attempt.attempt_number ?? attempt.attemptNumber ?? null,
            completed_at: attempt.completed_at ?? null,
            grade_emoji: own.emoji,
            adjusted: own.adjusted,
            original_emoji: own.original_emoji,
            instructor_comment: own.instructor_comment,
            instructor_name: own.instructor_name,
            open_regrade_request_id: openRequestOf.get(attempt.id) ?? null,
            // Whether this is the attempt the grade counts (E15, the web's
            // "Doesn't count toward your grade"); null when none counts yet.
            counts_toward_grade: countingId ? attempt.id === countingId : null,
          };
        }),
      };
    },
  };
}

/** The quizzes resource's description; list_quizzes (tools/reads.ts) carries the same text. */
export const QUIZZES_DESCRIPTION =
  'AI-graded quizzes with their source material (linked pages and decks, in order), each ' +
  'with `url`, where it opens in the app for your role. Staff ' +
  '(OWNER/TEACHER/ASSISTANT) see all quizzes incl. drafts, with has_system_prompt; ' +
  "a quiz's system_prompt and rubric_prompt are in quiz_get. Students see " +
  'published quizzes (closed ones too, as CLOSED), published material and their own attempt ' +
  'summary. For a student each quiz also has assignment_id (what extension_purchase takes), ' +
  'effective_tokens_per_hour (price of one extension hour; 0 = none), extension_hours ' +
  'bought, effective_due_date (due date plus those hours), late_override (staff waived your ' +
  'late penalty: lateHours 0, and no extension hours can be bought) and my_attempts: lateHours (hours ' +
  'late of the attempt that counts), current_emoji (its grade before the late penalty), ' +
  'adjusted with original_emoji when staff changed the grade, instructor_comment and ' +
  'instructor_name, and attempts: every attempt (id, attempt_number, completed_at, ' +
  'grade_emoji, adjusted, original_emoji, instructor_comment, instructor_name, ' +
  'open_regrade_request_id, counts_toward_grade), the ids regrade_create takes. ' +
  "Grades are emoji on the classroom's scale (score-N badges on the " +
  'numeric scale), never numbers; staff get avg_emoji. Requires a Pro subscription, ' +
  'quizzes_enabled and a server with quizzes set up.';

/** What every viewer of a quiz reads (students and staff, list and detail). */
function quizBase(q: QuizRow, now: Date, links: ClassroomLinks) {
  return {
    id: q.id,
    name: q.name,
    url: links.quiz(q.id),
    ...quizPlacement(q, now),
    question_count: q.question_count,
    max_attempts: q.max_attempts,
    grading_strategy: q.grading_strategy,
    include_code_context: q.include_code_context,
    course_search_enabled: q.course_search_enabled ?? false,
    // Students too, as on the web quiz list: the quiz may ask questions
    // answered in a code sandbox.
    code_sandbox_enabled: q.code_sandbox_enabled ?? false,
    // Students too, as the quiz chat states them when an attempt starts:
    // points off each answer after a hint, and answers per question. A
    // started attempt keeps the values it pinned.
    hint_cost: q.hint_cost ?? null,
    max_answers: q.max_answers ?? null,
    repository_id: q.repository_id ?? null,
    // Field by field. The service already dropped drafts for the student list.
    source_material: (q.source_material ?? []).map(doc => ({
      kind: doc.kind,
      id: doc.id,
      title: doc.title,
      url: doc.kind === 'slide' ? links.deck(doc.id) : links.page(doc.id),
      is_draft: doc.is_draft,
      order: doc.order,
    })),
  };
}

export const quizzesResource: ResourceDefinition = {
  name: 'quizzes',
  uriTemplate: 'classmoji://{org}/{slug}/quizzes',
  title: 'Quizzes',
  description: QUIZZES_DESCRIPTION,
  scope: 'read',
  roles: QUIZ_ROLES,
  handler: async (vars, ctx) => {
    const { classroomId, role, membership, classroom } = classroomCtx(ctx);
    const classroomSlug = (classroom as unknown as { slug: string }).slug;

    // Gate order mirrors the routes: access (done) → Pro tier → quizzes_enabled,
    // then the quiz runtime (below, per branch).
    await assertProTier(ctx);
    if (sanitizedSettings(ctx).quizzes_enabled === false) {
      throw new ToolError(
        'forbidden',
        'Quizzes are currently disabled for this classroom',
        undefined,
        undefined,
        { refusal: 'feature_off' }
      );
    }

    // Where a quiz sits and when (module, status, published, Opens, due and
    // close dates, weight) is read from its assignment, as of now; a quiz in
    // no module keeps its own (as on the web).
    const now = new Date();
    const links = classroomLinks(role, classroomSlug);
    const base = (q: QuizRow) => quizBase(q, now, links);

    if (role === 'STUDENT') {
      // A student sees quizzes where the classroom's pages show them: the same
      // predicate extension_purchase and my_grades use (Pro, switched on, and
      // the quiz runtime configured). A failed lookup fails the read.
      if (!(await ClassmojiService.entitlement.quizzesVisibleOrThrow(classroomId))) {
        throw new ToolError(
          'forbidden',
          'Quizzes are not available in this classroom',
          undefined,
          undefined,
          { refusal: 'feature_off' }
        );
      }
      // Closed quizzes too, as the web list shows them: a student keeps the
      // quiz they finished and its score, and a closed one reads as CLOSED.
      const quizzes = (await ClassmojiService.quiz.getQuizzesForStudent(
        classroomId,
        ctx.viewer.userId,
        membership as never,
        { includeClosed: true }
      )) as QuizRow[];
      const extensions = await studentQuizExtensions(
        ctx,
        quizzes,
        await loadQuizEmojiScale(classroomId)
      );
      // Student allowlist (mirrors the student route's .map): NO system_prompt,
      // rubric_prompt, subject, difficulty_level, or class-wide stats.
      return {
        quizzes: quizzes.map(q => ({
          ...base(q),
          ...extensions.fieldsOf(q),
          my_attempts: extensions.attemptsOf(q),
        })),
      };
    }

    // Staff: the quiz runtime too (Trigger configured in this process), the
    // half of entitlement.quizzesVisible the gates above do not cover. Without
    // it the web's staff quiz screens 404, so this read refuses as the student
    // branch does, before any quiz is read.
    if (!ClassmojiService.entitlement.isQuizRuntimeConfigured()) {
      throw new ToolError(
        'forbidden',
        'Quizzes are not available in this classroom',
        undefined,
        undefined,
        { refusal: 'feature_off' }
      );
    }

    const [quizzes, scale] = await Promise.all([
      ClassmojiService.quiz.findByClassroom(classroomId, membership as never) as Promise<QuizRow[]>,
      loadQuizEmojiScale(classroomId),
    ]);
    // Without the prompts: the whole list stays small enough to read in one
    // go (a 9-quiz class passed 80k characters with them). quiz_get (the quiz
    // resource below) has one quiz with its prompts.
    return {
      quizzes: quizzes.map(q => ({
        ...base(q),
        ...staffQuizFields(q, scale),
        has_system_prompt: Boolean(q.system_prompt?.trim()),
      })),
    };
  },
};

/** What staff read of a quiz besides `base`, prompts aside (the list and quiz_get both). */
function staffQuizFields(q: QuizRow, scale: EmojiScale) {
  return {
    subject: q.subject ?? null,
    difficulty_level: q.difficulty_level ?? null,
    // Staff only, like the prompts: quiz configuration.
    excluded_paths: q.excluded_paths ?? [],
    // Null = the classroom's default_tokens_per_hour.
    tokens_per_hour: q.assignment?.tokens_per_hour ?? null,
    attempts_count: q.attemptsCount ?? 0,
    // The class average (effective scores) as the scale's nearest emoji.
    avg_emoji: emojiFor(q.avgScore, scale),
  };
}

export const QUIZ_DESCRIPTION =
  'One quiz with everything list_quizzes shows staff, plus its prompts: system_prompt (the ' +
  "instructor's guidance to the quiz agent) and rubric_prompt (what the questions assess, " +
  'which quiz_update changes), and its `url` in the app. Staff (OWNER/TEACHER/ASSISTANT) only, drafts included. quiz_id ' +
  'comes from list_quizzes. Requires a Pro subscription, quizzes_enabled and a server with ' +
  'quizzes set up.';

/**
 * One quiz for staff, with its prompts: the list's staff row (the same
 * placement, settings and class stats, built by the same service mapping)
 * plus system_prompt and rubric_prompt. The same gates as the quizzes
 * resource's staff branch, in the same order. The read is scoped to this quiz
 * id and this classroom (`quiz.findOneForStaff`), so it loads only this
 * quiz's attempts and an id from another classroom is not found.
 */
export const quizResource: ResourceDefinition = {
  name: 'quiz',
  uriTemplate: 'classmoji://{org}/{slug}/quizzes/{quizId}',
  title: 'Quiz detail',
  description: QUIZ_DESCRIPTION,
  scope: 'read',
  roles: TEACHING_TEAM,
  handler: async (vars, ctx) => {
    const { classroomId, membership, role, classroom } = classroomCtx(ctx);
    await assertProTier(ctx);
    if (sanitizedSettings(ctx).quizzes_enabled === false) {
      throw new ToolError(
        'forbidden',
        'Quizzes are currently disabled for this classroom',
        undefined,
        undefined,
        { refusal: 'feature_off' }
      );
    }
    if (!ClassmojiService.entitlement.isQuizRuntimeConfigured()) {
      throw new ToolError(
        'forbidden',
        'Quizzes are not available in this classroom',
        undefined,
        undefined,
        { refusal: 'feature_off' }
      );
    }
    // This quiz only, scoped to the authorized classroom in the query: only its
    // own attempts are loaded, and another classroom's id finds nothing.
    const [quiz, scale] = await Promise.all([
      ClassmojiService.quiz.findOneForStaff(
        classroomId,
        String(vars.quizId),
        membership as never
      ) as Promise<QuizRow | null>,
      loadQuizEmojiScale(classroomId),
    ]);
    if (!quiz) throw new ToolError('not_found', `Quiz '${vars.quizId}' not found`);
    return {
      quiz: {
        ...quizBase(
          quiz,
          new Date(),
          classroomLinks(role, (classroom as unknown as { slug: string }).slug)
        ),
        ...staffQuizFields(quiz, scale),
        system_prompt: quiz.system_prompt ?? null,
        rubric_prompt: quiz.rubric_prompt ?? null,
      },
    };
  },
};

// ─── calendar ────────────────────────────────────────────────────────────────

interface CalendarLinkedPage {
  page?: { id: string; title?: string | null; is_draft?: boolean } | null;
}
interface CalendarLinkedSlide {
  slide?: { id: string; title?: string | null; is_draft?: boolean } | null;
}
interface CalendarLinkedAssignment {
  assignment?: {
    id: string;
    title?: string | null;
    slug?: string | null;
    is_published?: boolean;
    needs_git_account?: boolean;
  } | null;
  repository?: {
    id: string;
    title?: string | null;
    slug?: string | null;
    is_published?: boolean;
  } | null;
}

/**
 * The one linked resource the web calendar draws under an event in month view.
 *
 * The service has already decided it for the viewer being answered — a student
 * whose event stars a draft gets null, not a withheld title — and the shaping
 * below applies the staff-only rule a second time, as it does to every other
 * piece of linked content here.
 */
interface CalendarFeaturedResource {
  kind: string;
  id: string;
  title?: string | null;
  is_draft?: boolean;
}

/** Union row shape: expanded CalendarEvents + synthesized deadline items. */
interface CalendarRow {
  id: string;
  event_type: string;
  title: string;
  description?: string | null;
  start_time: Date | string;
  end_time: Date | string;
  location?: string | null;
  meeting_link?: string | null;
  is_recurring?: boolean;
  recurrence_rule?: unknown;
  occurrence_date?: Date | string;
  creator?: (WithGitAccounts & { id: string; name?: string | null; login?: string | null }) | null;
  is_deadline?: boolean;
  is_unpublished?: boolean;
  assignment_id?: string;
  repository_id?: string;
  github_issue_url?: string | null;
  needs_git_account?: boolean;
  pages?: CalendarLinkedPage[];
  slides?: CalendarLinkedSlide[];
  assignments?: CalendarLinkedAssignment[];
  featured_resource?: CalendarFeaturedResource | null;
}

/**
 * Allowlist shaping for calendar rows: emit only what the web calendar shows —
 * the event's own fields and the display-mapped linked content.
 *
 * The service builds its display arrays for the viewer it was told about
 * (`canSeeDrafts`, passed below). This shaping is the second, independent pass:
 * it names the keys that may leave this server, and it re-applies the
 * staff-only rule to the linked content it emits, so a row that arrives with a
 * draft page, a draft deck or an unpublished assignment on it still does not
 * reach a student through here.
 *
 * A staff payload keeps the publication flags alongside the titles. Staff are
 * shown unpublished linked content, and a title on its own does not say that
 * the class cannot see it yet — the web calendar marks those with a Draft pill
 * for the same reason. A student's rows carry no such content, so the flags
 * would be a constant `false` there and are left off.
 *
 * `featured_resource` — which ONE of those links the web calendar shows under
 * the event in month view — is emitted for both, in the form the viewer's own
 * calendar would draw: null where nothing is starred, and null for a student
 * whose event stars something they may not see.
 */
function shapeCalendarRow(row: CalendarRow, staff: boolean) {
  const pages = (row.pages ?? [])
    .map(l => l.page)
    .filter((p): p is NonNullable<CalendarLinkedPage['page']> =>
      Boolean(p && (staff || p.is_draft !== true))
    )
    .map(p => ({
      id: p.id,
      title: p.title ?? null,
      ...(staff ? { is_draft: p.is_draft === true } : {}),
    }));
  const slides = (row.slides ?? [])
    .map(l => l.slide)
    .filter((s): s is NonNullable<CalendarLinkedSlide['slide']> =>
      Boolean(s && (staff || s.is_draft !== true))
    )
    .map(s => ({
      id: s.id,
      title: s.title ?? null,
      ...(staff ? { is_draft: s.is_draft === true } : {}),
    }));
  const assignments = (row.assignments ?? []).flatMap(l =>
    l.assignment &&
    (staff || (l.assignment.is_published !== false && l.repository?.is_published !== false))
      ? [
          {
            assignment: {
              id: l.assignment.id,
              title: l.assignment.title ?? null,
              slug: l.assignment.slug ?? null,
              ...(l.assignment.needs_git_account ? { needs_git_account: true } : {}),
              ...(staff ? { is_published: l.assignment.is_published !== false } : {}),
            },
            repository: l.repository
              ? {
                  id: l.repository.id,
                  title: l.repository.title ?? null,
                  slug: l.repository.slug ?? null,
                  ...(staff ? { is_published: l.repository.is_published !== false } : {}),
                }
              : null,
          },
        ]
      : []
  );

  // The starred resource follows the same two rules as the arrays above: the
  // staff-only filter is re-applied here, and the publication flag travels only
  // with a staff payload, where it is what marks the Draft treatment.
  const featured = row.featured_resource;
  const featured_resource =
    featured && (staff || featured.is_draft !== true)
      ? {
          kind: featured.kind,
          id: featured.id,
          title: featured.title ?? null,
          ...(staff ? { is_draft: featured.is_draft === true } : {}),
        }
      : null;

  return {
    id: row.id,
    event_type: row.event_type,
    title: row.title,
    description: row.description ?? null,
    start_time: row.start_time,
    end_time: row.end_time,
    location: row.location ?? null,
    meeting_link: row.meeting_link ?? null,
    is_recurring: row.is_recurring ?? false,
    recurrence_rule: row.recurrence_rule ?? null,
    occurrence_date: row.occurrence_date ?? null,
    creator: row.creator
      ? { id: row.creator.id, name: row.creator.name ?? null, login: gitUsername(row.creator) }
      : null,
    ...(row.is_deadline
      ? {
          is_deadline: true,
          assignment_id: row.assignment_id ?? null,
          repository_id: row.repository_id ?? null,
          github_issue_url: row.github_issue_url ?? null,
          // A repo deadline for a learner with no git account: no links on it.
          ...(row.needs_git_account ? { needs_git_account: true } : {}),
          ...(staff ? { is_unpublished: row.is_unpublished ?? false } : {}),
        }
      : {}),
    pages,
    slides,
    assignments,
    featured_resource,
  };
}

/**
 * The zone this request renders in (classroom setting, else the caller's hint,
 * else UTC — see ClassroomContext.effectiveTimezone). Calendar windows are
 * whole days in it: a Sun 11:59 PM EDT deadline is Mon 03:59Z, and a window of
 * UTC days ending on that Sunday would silently drop it.
 */
function classroomZone(ctx: ToolContext): string | null {
  const effective = classroomCtx(ctx).effectiveTimezone;
  return effective ? renderZone(effective) : null;
}

async function loadCalendar(ctx: ToolContext, start: Date, end: Date) {
  const { classroomId, role } = classroomCtx(ctx);
  const staff = isStaff(role);
  // Mirrors the routes: students get published-only deadlines scoped to
  // themselves; staff see unpublished ones too, and staff alone see draft
  // pages, draft decks and links to unpublished assignments (`canSeeDrafts`).
  // Raw link rows are an edit-UI concern and stay off.
  const events = (await ClassmojiService.calendar.getClassroomCalendar(
    classroomId,
    start,
    end,
    staff ? null : ctx.viewer.userId,
    false,
    staff,
    { canSeeDrafts: staff }
  )) as CalendarRow[];
  return {
    range: { start: start.toISOString(), end: end.toISOString() },
    count: events.length,
    events: events.map(e => shapeCalendarRow(e, staff)),
  };
}

export const calendarResource: ResourceDefinition = {
  name: 'calendar',
  uriTemplate: 'classmoji://{org}/{slug}/calendar',
  title: 'Calendar (current month)',
  description:
    "Calendar events for the current month's grid: whole weeks, so a few days either side of " +
    'the month (`range` gives the exact window) — recurring events expanded, assignment ' +
    'deadlines merged in. Use …/calendar/{start}/{end} (ISO dates) for another range.',
  scope: 'read',
  roles: MEMBER,
  handler: async (_vars, ctx) => {
    // The current month in the CLASS zone, widened to grid weeks ±1 day (web
    // default shape), so the last evening of a month is still that month.
    const { start, end } = localMonthGridRange(new Date(), classroomZone(ctx));
    return loadCalendar(ctx, start, end);
  },
};

/**
 * The pre-zone reading, kept for a caller that passes full ISO date-times rather
 * than the documented bare dates: exact instants, end widened to the end of its
 * UTC day as before. Null when either is unparseable or start is not before end.
 */
function exactRange(startRaw: string, endRaw: string): { start: Date; end: Date } | null {
  // Full date-times only, on real calendar dates: Date silently rolls a bare or
  // impossible date (`2026-02-30`) into the next month, which must be refused.
  const realDateTime = (raw: string) =>
    /^\d{4}-\d{2}-\d{2}T/.test(raw) && isRealCalendarDate(raw.slice(0, 10));
  if (!realDateTime(startRaw) || !realDateTime(endRaw)) return null;
  const start = new Date(startRaw);
  const end = new Date(endRaw);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) return null;
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
}

export const calendarRangeResource: ResourceDefinition = {
  name: 'calendar-range',
  uriTemplate: 'classmoji://{org}/{slug}/calendar/{start}/{end}',
  title: 'Calendar (date range)',
  description:
    'Calendar events for an explicit date range; {start} and {end} are ISO dates ' +
    '(e.g. 2026-07-01/2026-08-31). Recurring events expanded, deadlines merged.',
  scope: 'read',
  roles: MEMBER,
  handler: async (vars, ctx) => {
    // Whole days in the class zone: local 00:00 on `start` to local
    // 23:59:59.999 on `end`. A bare date means a day on the course's calendar.
    const range =
      localDayRange(vars.start, vars.end, classroomZone(ctx)) ?? exactRange(vars.start, vars.end);
    if (!range) {
      throw new ToolError(
        'invalid_params',
        'start/end must be ISO dates (YYYY-MM-DD) with start before end'
      );
    }
    return loadCalendar(ctx, range.start, range.end);
  },
};
