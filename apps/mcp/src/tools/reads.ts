/**
 * Read tools — the full read surface mirrored as TOOLS.
 *
 * WHY: tool-only MCP clients (e.g. claude.ai) can enumerate/call `tools/*` but
 * have NO access to `resources/list` / `resources/read`. The entire read
 * surface already exists as MCP *resources* (apps/mcp/src/resources/**); this
 * module re-exposes each one as a thin `scope: 'read'` tool so those clients
 * can reach the same data. The resources are UNCHANGED.
 *
 * NO-DRIFT GUARANTEE (the central requirement): every mirror tool calls the
 * resource's OWN handler with an identically-resolved `ClassroomContext`. The
 * registry resolves `ctx.classroom` from the tool's `roles` (which equal the
 * resource's `roles`) exactly as it does for the resource's URI, so every
 * in-handler guard — the leaderboard twin-guard, roster's OWNER-only field
 * split, the quizzes triple-gate, grades_released, PII-stripping — fires
 * identically. The tool then wraps the resource payload with `ok()`, which
 * serializes it with the same `jsonText()` (compact JSON) the resource read
 * uses. Resource and tool are therefore byte-identical by construction.
 *
 * Four tools are NOT pure mirrors:
 *   - list_submissions   adds server-side filters over the grading-queue data
 *     (shares loadGradingQueueData + queueRow with the grading-queue resource).
 *   - list_teaching_team is a NEW capability (no resource lists staff-with-ids)
 *     that resolves the grader_id an agent needs for grader_assign.
 *   - grading_report     is a NEW capability (per-TA grading oversight) on a
 *     TIGHTER tier than the rest: OWNER/TEACHER, since it exposes each TA's
 *     throughput and grading patterns to whoever reads it.
 *   - list_tags          is a NEW capability: list_teams names tags but carries
 *     no ids, while repo_create/repo_update's tag_id and team_create/
 *     team_tag_add's tag_ids take ids. Teaching team, like list_teaching_team.
 */

import { UriTemplate } from '@modelcontextprotocol/server';
import { ClassmojiService } from '@classmoji/services';
import { gitUsername, isAssignableGrader, type WithGitAccounts } from '@classmoji/utils';
import { IssueStatus, type Role } from '@classmoji/database/client';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import type { ResourceDefinition, ToolDefinition, ToolInputShape } from '../mcp/registry.ts';
import { parseClassroomRef } from '../authz/pure.ts';
import type { ClassroomContext } from '../authz/classroomContext.ts';
import { ToolError } from '../mcp/errors.ts';
import { idArgs, writeAudit, type ReadAudit } from '../mcp/audit.ts';
import {
  ok,
  OWNER_TEACHER,
  requireClassroomCtx,
  submissionIdSchema,
  TEACHING_TEAM,
} from './shared.ts';
import { MEMBER, orgGit, orgProvider, type SubmissionLike } from '../resources/shape.ts';
import { webappRolePrefix } from '@classmoji/utils/webapp-links';
import { meResource } from '../resources/me.ts';
import { classroomInfoResource } from '../resources/classroomInfo.ts';
import {
  ROSTER_PAGE_DEFAULT,
  ROSTER_PAGE_MAX,
  rosterResource,
  teamsResource,
} from '../resources/roster.ts';
import { reposResource, gradesMineResource, GRADES_MINE_DESCRIPTION } from '../resources/repos.ts';
import {
  feedbackSetIds,
  loadGradingQueueData,
  queueRow,
  regradeSummaries,
  leaderboardResource,
  submissionResource,
  regradeQueueResource,
  regradeMineResource,
} from '../resources/grading.ts';
import {
  quizzesResource,
  quizResource,
  pagesResource,
  modulesResource,
  calendarResource,
  calendarRangeResource,
  QUIZZES_DESCRIPTION,
  QUIZ_DESCRIPTION,
} from '../resources/content.ts';
import { tokensResource } from '../resources/tokens.ts';

// ─── Generic resource→tool adapter (the no-drift bridge) ────────────────────

interface MirrorConfig {
  /** The resource whose handler + role tier this tool reuses verbatim. */
  resource: ResourceDefinition;
  name: string;
  title: string;
  description: string;
  /** Zod inputs beyond `classroom` (e.g. submission_id, calendar start/end). */
  extraInput?: ToolInputShape;
  /** Map validated args → the resource's non-org/slug URI-template variables. */
  buildVars?: (args: Record<string, unknown>) => Record<string, string>;
}

/** A resource's read audit for its mirror tool: ids from the mapped URI variables. */
function mirroredAudit(audit: ReadAudit, buildVars: MirrorConfig['buildVars']): ReadAudit {
  const ids = audit.ids;
  return {
    ...audit,
    ...(ids
      ? {
          ids: (args: Record<string, unknown>, classroom: ClassroomContext) =>
            ids(buildVars ? buildVars(args) : {}, classroom),
        }
      : {}),
  };
}

/**
 * Wrap a ResourceDefinition as a read tool. The tool inherits the resource's
 * exact role tier and calls the resource's handler with the same ctx + vars.
 */
function mirrorResourceTool(config: MirrorConfig): ToolDefinition {
  const { resource, name, title, description, extraInput = {}, buildVars } = config;
  const classroomScoped = resource.roles !== null;
  const template = new UriTemplate(resource.uriTemplate);
  const audit = resource.auditRead;

  const inputSchema: ToolInputShape = {
    ...(classroomScoped
      ? { classroom: z.string().describe("Classroom reference as 'org/slug'") }
      : {}),
    ...extraInput,
  };

  return {
    name,
    title,
    description,
    scope: 'read',
    roles: resource.roles,
    inputSchema,
    // The resource's read audit, with its ids read from the URI variables this
    // tool's args map to — the same row under the tool's own name.
    ...(audit ? { auditRead: mirroredAudit(audit, buildVars) } : {}),
    handler: async (args: Record<string, unknown>, ctx) => {
      let vars: Record<string, string> = {};
      if (classroomScoped) {
        // The registry already validated `classroom` while resolving
        // ctx.classroom; re-parse to get the raw org/slug the resource's URI
        // handler would see (twin-guards key off vars.slug).
        const { org, slug } = parseClassroomRef(args.classroom);
        vars = { org, slug, ...(buildVars ? buildVars(args) : {}) };
      } else if (buildVars) {
        vars = buildVars(args);
      }
      const uri = new URL(
        UriTemplate.isTemplate(resource.uriTemplate) ? template.expand(vars) : resource.uriTemplate
      );
      const payload = await resource.handler(vars, ctx, uri);
      return ok(payload);
    },
  };
}

// ─── Pure mirrors (one per read resource) ───────────────────────────────────

export const myClassroomsTool = mirrorResourceTool({
  resource: meResource,
  name: 'my_classrooms',
  title: 'My identity & classrooms',
  description:
    'Returns the authenticated user (id, login, name), granted scopes, and every classroom as ' +
    "'org/slug': one entry per classroom, with every role held there in `roles` (highest first; " +
    "`role` is the highest), status, archive flags and `url` (the classroom's home in the app). " +
    'Call this first to discover the ' +
    "'org/slug' classroom reference every other tool needs. whoami returns the same plus " +
    'example questions to offer the user. Takes no arguments.',
});

export const getClassroomInfoTool = mirrorResourceTool({
  resource: classroomInfoResource,
  name: 'get_classroom_info',
  title: 'Get classroom info',
  description:
    'Classroom name, status, archive flag, sanitized settings (feature flags, model choices, ' +
    'has_anthropic_key/has_openai_key booleans — never raw keys), your role in it, its time ' +
    "zone (UTC when unset), learner_names (how learners see each other's names), " +
    'code_exercises_enabled (readers can run code exercises), code_exercises_available (this ' +
    'server has a runner for them) and `url`, ' +
    "the classroom's home in the app for your role. Any member.",
});

export const getRosterTool = mirrorResourceTool({
  resource: rosterResource,
  name: 'get_roster',
  title: 'Get student roster',
  description:
    'Students enrolled in the classroom (teaching team only), one page at a time in user id ' +
    `order: up to \`limit\` (default ${ROSTER_PAGE_DEFAULT}, at most ${ROSTER_PAGE_MAX}); pass ` +
    "the answer's next_cursor as `cursor` for the next page (null on the last). count is the " +
    'total. OWNER additionally sees contact fields (email, school_id), lms_linked (an LMS ' +
    'link lti_pairing_undo can undo) and, on the first page, removed_students (user_id, name, ' +
    'removed_at, still_enrolled, on_teaching_team: students whose account, and any LMS login ' +
    'linked to it here, a removal blocks from joining, once they hold no staff role here; ' +
    'roster_block_lift lets one back in). ' +
    'OWNER and TEACHER also see each letter_grade override and ' +
    'comment, the private staff note (set with student_grade_update); assistants see identity + ' +
    'grader/invite flags only.',
  extraInput: {
    cursor: uuidString()
      .optional()
      .describe("The previous page's next_cursor (a user id); omit for the first page"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ROSTER_PAGE_MAX)
      .optional()
      .describe(`Students per page (default ${ROSTER_PAGE_DEFAULT})`),
  },
  buildVars: args => ({
    ...(typeof args.cursor === 'string' && args.cursor ? { cursor: args.cursor } : {}),
    ...(typeof args.limit === 'number' ? { limit: String(args.limit) } : {}),
  }),
});

export const listTeamsTool = mirrorResourceTool({
  resource: teamsResource,
  name: 'list_teams',
  title: 'List teams',
  // Kept in step with teamsResource by hand: mirrorResourceTool copies the
  // resource's roles and handler but keeps its OWN description, and on MCP the
  // description IS the contract the client reasons about. When the resource's
  // policy changes, change this string too.
  description:
    'Teams in the classroom with member identities (id, name, login — no contact PII), the team ' +
    'sets each belongs to (team_sets) and its repositories. Students see the teams they belong ' +
    "to, and only those, with other learners' names as the classroom shows them to learners " +
    '(first name and last initial where it is set so); the teaching team sees every team, with ' +
    'full names.',
});

export const listReposTool = mirrorResourceTool({
  resource: reposResource,
  name: 'list_repos',
  title: 'List repositories',
  description:
    'Repositories (the storage: a template plus one git repo per student/team) with the ' +
    'assignments that submit through them. A repository has no module or weight of its own; each ' +
    'assignment and submission carries its submission_mode (REPO = push, ISSUE = close the issue) ' +
    'and repo_url. Staff see all incl. unpublished, with the template, team settings, tag_id and ' +
    'project template repo_update edits, and each assignment’s module_id (assignment_update ' +
    'moves it) and feedback_place; students see published-only repositories they ' +
    'have a git repo for, with their own submission status per assignment (grades and ' +
    'feedback only after release: {place:"IN_APP",text,author_name,updated_at}, ' +
    '{place:"ISSUE",url} or null) and its availability (OPEN; SCHEDULED, opening at opens_at; ' +
    'PREPARING, not in their repository yet; NEEDS_GIT_ACCOUNT, no Github or Gitlab account, so ' +
    'no links). A repository whose assignments are all still scheduled is not listed: see ' +
    'list_modules. Each assignment has tokens_per_hour (its own extension price; null = the ' +
    "classroom's default) and effective_tokens_per_hour (what one extension hour costs). " +
    'Repositories and assignments carry `url`, where each opens in the app for your role (null ' +
    'for a scheduled assignment). Any member.',
});

export const myGradesTool = mirrorResourceTool({
  resource: gradesMineResource,
  name: 'my_grades',
  title: 'My grades',
  description: GRADES_MINE_DESCRIPTION,
});

export const getSubmissionTool = mirrorResourceTool({
  resource: submissionResource,
  name: 'get_submission',
  title: 'Get submission detail',
  description:
    'One submission (a GitRepoAssignment) with its grades, graders, extension_hours (net of ' +
    'refunds), is_late (past student_deadline plus extension_hours, submitted or not, unlike ' +
    'the dashboard late count, which counts submitted work only) and analytics snapshot if ' +
    'present; num_late_hours (submitted work, net of extension_hours); assignment weight, ' +
    'is_extra_credit and module_title; team_members on a team submission; submitted_commit ' +
    "(push mode: the student's newest commit by closed_at, else by the deadline plus " +
    'extension_hours); autograding (the run on that commit, else the latest by that time; ' +
    'advisory, never a grade); regrade (compact {id, status} or null, the same signal ' +
    'list_submissions carries); regrade_request (the latest request, whatever its status: ' +
    '{id, status, student_comment, grader_comment, resolved_by_name, resolved_at, ' +
    'previous_grade, created_at}, or null for none; an IN_REVIEW one resolves with ' +
    'regrade_resolve); feedback_place, feedback_url (the issue, ISSUE place) and feedback ({text, ' +
    'author, updated_at} or null; IN_APP place only, null on your own submission until ' +
    'released; write it with submission_feedback_update). Teaching team only. ' +
    '`submission_id` comes from list_submissions; it is also the id that grade_add, ' +
    'grade_remove, grader_assign, submission_late_override and submission_feedback_update ' +
    'consume.',
  extraInput: {
    submission_id: submissionIdSchema().describe('Submission (GitRepoAssignment) id'),
  },
  buildVars: args => ({ submissionId: String(args.submission_id) }),
});

export const getLeaderboardTool = mirrorResourceTool({
  resource: leaderboardResource,
  name: 'get_leaderboard',
  title: 'Get class leaderboard',
  description:
    'Computed final-grade leaderboard for every student (id, name, login, grade), sorted ' +
    'ascending by grade. OWNER only.',
});

export const listRegradeRequestsTool = mirrorResourceTool({
  resource: regradeQueueResource,
  name: 'list_regrade_requests',
  title: 'List regrade requests',
  description:
    'All regrade requests in the classroom: status, target (submission or quiz), student ' +
    'comment, grader_comment (the staff reply) with resolved_by_name and resolved_at, ' +
    'previous_grade and new_grade (emoji, new once ' +
    'resolved), and the submission or the quiz attempt (quiz_id, quiz_name, attempt_id, ' +
    'attempt_number, current_emoji, adjusted, original_emoji; an open one also late_hours ' +
    'and counted_emoji, its grade after the late penalty, and late_override: true when staff ' +
    'waived the late penalty). Grades are emoji, never ' +
    'numbers; quiz requests only where the classroom shows quizzes. Teaching team only. ' +
    'Resolve them with regrade_resolve.',
});

export const myRegradeRequestsTool = mirrorResourceTool({
  resource: regradeMineResource,
  name: 'my_regrade_requests',
  title: 'My regrade requests',
  description:
    'Your own regrade requests in this classroom: status, target (submission or quiz), your ' +
    'comment, grader_comment (the staff reply) with resolved_by_name and resolved_at (who ' +
    'replied, when), previous_grade and new_grade (emoji), and the ' +
    'submission or the quiz attempt (quiz_id, quiz_name, attempt_id, attempt_number, ' +
    'current_emoji, adjusted, original_emoji). Grades are emoji, never numbers. A repo ' +
    "submission's issue_url is null until you have a Github or Gitlab account. Ask with " +
    'regrade_create. Students only.',
});

export const listQuizzesTool = mirrorResourceTool({
  resource: quizzesResource,
  name: 'list_quizzes',
  title: 'List quizzes',
  description: QUIZZES_DESCRIPTION,
});

export const getQuizTool = mirrorResourceTool({
  resource: quizResource,
  name: 'quiz_get',
  title: 'Get quiz detail',
  description: QUIZ_DESCRIPTION,
  extraInput: {
    quiz_id: uuidString().describe('Quiz id (see list_quizzes)'),
  },
  buildVars: args => ({ quizId: String(args.quiz_id) }),
});

export const listPagesTool = mirrorResourceTool({
  resource: pagesResource,
  name: 'list_pages',
  title: 'List pages',
  description:
    'Course pages, each with `url`: where it opens in the app for your role. OWNER/TEACHER see ' +
    'every page incl. drafts, each also with `share_url`: the address to share (the class ' +
    "site's when it is live, else the pages app's; members-only for a private page; null for a " +
    'draft). Assistants and students see the published pages (id, title, url). Any member.',
});

export const listModulesTool = mirrorResourceTool({
  resource: modulesResource,
  name: 'list_modules',
  title: 'List modules',
  description:
    'Ordered curriculum modules, each with its content `items` (pages, slides, forms) ' +
    'and its `assignments` (REPO, QUIZ or FORM, in display order). An assignment belongs to ' +
    'exactly one module; an owner moves it with assignment_update module_id, and an owner or ' +
    'teacher moves a quiz with quiz_update module_id. Staff see ' +
    'unpublished modules, items and assignments too, and for each assignment the repository, ' +
    'quiz or form it points at (target_id), weight and publish state. Students see published ' +
    'ones only, each assignment by title, type, due date and availability: OPEN, SCHEDULED ' +
    '(published, opens at opens_at, no materials yet), PREPARING (a released repo ' +
    'assignment not in their repository yet) or NEEDS_GIT_ACCOUNT (a repo assignment for a ' +
    'learner with no Github or Gitlab account; no materials). Every assignment lists its linked ' +
    'pages/decks as `materials` ({type, id, title}; students published only, staff all with ' +
    'is_draft). A REPO assignment’s materials mark its one instructions page, if it has one, ' +
    '`primary: true` (the explicit pin, when a teacher set one, else the first linked page, ' +
    'lowest link order): the same page the student’s windowed instructions screen opens when ' +
    'they click the assignment. A pin is a promise about one specific page, so staff always see ' +
    'the true pin marked `primary`, draft or not; a student never does, since a draft is ' +
    'already left out of their own `materials` list entirely. Modules, items, assignments ' +
    'and materials each carry `url`, where it opens in the app for your role (an owner gets ' +
    "the module's own page, others the modules list; null for a SCHEDULED or NEEDS_GIT_ACCOUNT one). " +
    'Returns {enabled:false} when the classroom hides modules. Any member.',
});

export const listCalendarTool = mirrorResourceTool({
  resource: calendarResource,
  name: 'list_calendar',
  title: 'List calendar (current month)',
  description:
    "Calendar events for the current month's grid in the classroom's time zone: whole weeks, " +
    'so it starts a few days before the 1st and ends a few days after the last day, like the ' +
    'month view. `range` gives the exact window; leave out events outside the month when the ' +
    'user asks about the month itself. Recurring events expanded, assignment deadlines merged ' +
    'in. Use list_calendar_range for another window. Event ' +
    'times and deadlines have a `<field>_local` rendering in that zone; quote those, not raw UTC. ' +
    'Any member; ' +
    'staff reads also include ' +
    'linked draft pages/decks and links to unpublished assignments, flagged as such. ' +
    'needs_git_account: true marks a repo deadline or linked assignment you need a Github or Gitlab account for; it ' +
    'has no links. ' +
    '`featured_resource` is the one link the month view shows under an event, or null. Staff ' +
    "set an occurrence's links and star with calendar_event_links_set.",
});

export const listCalendarRangeTool = mirrorResourceTool({
  resource: calendarRangeResource,
  name: 'list_calendar_range',
  title: 'List calendar (date range)',
  description:
    'Calendar events for an explicit date range. `start` and `end` are ISO dates ' +
    '(YYYY-MM-DD, e.g. 2026-07-01 / 2026-08-31), start before end, read as whole days in the ' +
    "classroom's time zone. Recurring events expanded, deadlines merged. Event times and " +
    'deadlines have a `<field>_local` rendering in that zone. Any member; staff reads also include linked draft ' +
    'pages/decks and links ' +
    'to unpublished assignments, flagged as such. needs_git_account: true marks a repo deadline ' +
    'or linked assignment you need a Github or Gitlab account for; it has no links. ' +
    '`featured_resource` is the one link the month ' +
    "view shows under an event, or null. Staff set an occurrence's links and star with " +
    'calendar_event_links_set.',
  extraInput: {
    start: z.string().describe('Range start, ISO date YYYY-MM-DD'),
    end: z.string().describe('Range end, ISO date YYYY-MM-DD (must be after start)'),
  },
  buildVars: args => ({ start: String(args.start), end: String(args.end) }),
});

export const myTokensTool = mirrorResourceTool({
  resource: tokensResource,
  name: 'my_tokens',
  title: 'My token ledger',
  description:
    'Your token balance and transaction history in this classroom (grants, purchases, refunds, ' +
    'removals). Each row names the assignment it is about (assignment_id, assignment_title), ' +
    'quiz extensions included. Students only.',
});

// ─── my_recently_viewed ──────────────────────────────────────────────────────

const RECENTLY_VIEWED_LIMIT_DEFAULT = 6;
const RECENTLY_VIEWED_LIMIT_MAX = 20;

/** Matches pageRender.ts's and deck.ts's own PAGES_URL/SLIDES_URL resolution. */
const pagesOrigin = () =>
  (
    process.env.PAGES_URL?.trim() ||
    (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:7100')
  ).replace(/\/+$/, '');
const slidesOrigin = () =>
  (
    process.env.SLIDES_URL?.trim() ||
    (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:6500')
  ).replace(/\/+$/, '');

interface MyRecentlyViewedArgs {
  classroom: string;
  limit?: number;
}

/**
 * The owner's "Recently Viewed" switch (`recently_viewed_enabled`), read the
 * way the three web dashboards read it: off, both tools answer an empty list,
 * as the dashboard shows no card.
 */
const recentlyViewedOn = (classroom: ClassroomContext): boolean =>
  ClassmojiService.resourceView.resourceViewFlags(
    (classroom.classroom as { settings?: Record<string, unknown> | null } | null)?.settings
  ).recentlyViewed;

const RECENTLY_VIEWED_OFF = {
  count: 0,
  items: [],
  recently_viewed_enabled: false,
} as const;

/**
 * View as: the list is the viewed user's own history, read by someone else,
 * so it is recorded, as the web dashboards record it. Counts only.
 */
const auditRecentReadUnderViewAs = async (
  ctx: Parameters<ToolDefinition<MyRecentlyViewedArgs>['handler']>[1],
  classroomId: string,
  tool: string,
  count: number
) => {
  if (!ctx.viewer.impersonatedBy) return;
  await writeAudit(ctx, {
    resource_type: 'DASHBOARD',
    resource_id: classroomId,
    action: 'VIEW',
    data: { tool, count },
  });
};

export const myRecentlyViewedTool: ToolDefinition<MyRecentlyViewedArgs> = {
  name: 'my_recently_viewed',
  title: 'My recently viewed content',
  description:
    'Your own recently-viewed content in this classroom: individual pages, slide decks, ' +
    "assignment pages, quizzes and forms, newest first — the same list the dashboard's " +
    '"Recently Viewed" card shows you. Never a high-level list page (Pages, Modules, ' +
    'Assignments, Grading, the dashboard itself, …): those have no second path segment and ' +
    'are filtered out. A draft, unpublished, or SCHEDULED (published but not yet released) ' +
    'item never appears for a student, even one they opened before it changed that way; the ' +
    'teaching team (owner, teacher, assistant) sees drafts and scheduled items too. Each row ' +
    'has kind (page|slide|assignment|quiz|form), id, title, href (a relative Classmoji path ' +
    'for a page, assignment or quiz; an absolute URL for a slide deck or form, which live on ' +
    'another app — external says which; null, with needs_git_account: true, for a repo ' +
    'assignment when you have no Github or Gitlab account), viewed_at, and assignment_type ' +
    '(REPO|QUIZ|FORM) for an assignment row. An empty list with recently_viewed_enabled: false means the owner ' +
    'turned Recently Viewed off for this classroom. Not audited: this is only ever your own ' +
    'history (a View as read of it is recorded).',
  scope: 'read',
  roles: MEMBER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    limit: z
      .number()
      .int()
      .positive()
      .max(RECENTLY_VIEWED_LIMIT_MAX)
      .optional()
      .describe(`Max items to return (default ${RECENTLY_VIEWED_LIMIT_DEFAULT})`),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    if (!classroom.classroom) {
      throw new ToolError('internal', 'Classroom context missing (tool misregistered?)');
    }
    if (!recentlyViewedOn(classroom)) return ok(RECENTLY_VIEWED_OFF);
    const items = await ClassmojiService.resourceView.getRecentlyViewedByUser({
      userId: ctx.viewer.userId,
      classroomId: classroom.classroomId,
      rolePrefix: webappRolePrefix(classroom.role),
      classSlug: classroom.classroom.slug as string,
      pagesUrl: pagesOrigin(),
      slidesUrl: slidesOrigin(),
      // The teaching team previews drafts and scheduled work everywhere else
      // in the app; a student never does, even for something they opened
      // before it changed under them.
      includeDrafts: classroom.role !== 'STUDENT',
      limit: args.limit ?? RECENTLY_VIEWED_LIMIT_DEFAULT,
    });
    await auditRecentReadUnderViewAs(
      ctx,
      classroom.classroomId,
      'my_recently_viewed',
      items.length
    );
    return ok({
      count: items.length,
      items: items.map(item => ({
        kind: item.kind,
        id: item.id,
        title: item.title,
        href: item.href,
        external: item.external,
        viewed_at: item.viewedAt,
        assignment_type: item.assignmentType,
        ...(item.needsGitAccount ? { needs_git_account: true } : {}),
      })),
    });
  },
};

// ─── my_recently_edited ──────────────────────────────────────────────────────

interface MyRecentlyEditedArgs {
  classroom: string;
  limit?: number;
}

export const myRecentlyEditedTool: ToolDefinition<MyRecentlyEditedArgs> = {
  name: 'my_recently_edited',
  title: 'My recently edited content',
  description:
    'Your own recently-edited content in this classroom: individual pages, slide decks, ' +
    'assignment pages, quizzes and forms, newest first, sourced from your own create/update ' +
    'audit history — the same list the dashboard\'s "Recently edited" tab shows you. Same row ' +
    'shape and exclusions as my_recently_viewed (no high-level list page; kind, id, title, ' +
    'href, edited_at, and assignment_type for an assignment row). Owner only, matching the ' +
    'dashboard card, and empty (recently_viewed_enabled: false) when Recently Viewed is off. ' +
    'Not audited: this is only ever your own history (a View as read of it is recorded).',
  scope: 'read',
  roles: ['OWNER'],
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    limit: z
      .number()
      .int()
      .positive()
      .max(RECENTLY_VIEWED_LIMIT_MAX)
      .optional()
      .describe(`Max items to return (default ${RECENTLY_VIEWED_LIMIT_DEFAULT})`),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    if (!classroom.classroom) {
      throw new ToolError('internal', 'Classroom context missing (tool misregistered?)');
    }
    if (!recentlyViewedOn(classroom)) return ok(RECENTLY_VIEWED_OFF);
    const items = await ClassmojiService.resourceView.getRecentlyEditedByUser({
      userId: ctx.viewer.userId,
      classroomId: classroom.classroomId,
      rolePrefix: webappRolePrefix(classroom.role),
      classSlug: classroom.classroom.slug as string,
      pagesUrl: pagesOrigin(),
      slidesUrl: slidesOrigin(),
      limit: args.limit ?? RECENTLY_VIEWED_LIMIT_DEFAULT,
    });
    await auditRecentReadUnderViewAs(
      ctx,
      classroom.classroomId,
      'my_recently_edited',
      items.length
    );
    return ok({
      count: items.length,
      items: items.map(item => ({
        kind: item.kind,
        id: item.id,
        title: item.title,
        href: item.href,
        external: item.external,
        edited_at: item.editedAt,
        assignment_type: item.assignmentType,
      })),
    });
  },
};

// ─── list_submissions (grading-queue data + server-side filters) ────────────

const LIST_SUBMISSIONS_LIMIT_DEFAULT = 100;
const LIST_SUBMISSIONS_LIMIT_MAX = 500;

interface ListSubmissionsArgs {
  classroom: string;
  repository_id?: string;
  assignment_id?: string;
  grader_id?: string;
  status?: IssueStatus;
  limit?: number;
}

export const listSubmissionsTool: ToolDefinition<ListSubmissionsArgs> = {
  name: 'list_submissions',
  title: 'List submissions',
  description:
    'All submissions (GitRepoAssignments) in the classroom with grade emojis, grader assignments, ' +
    'student/team, and the classroom emoji scale — the same per-submission shape as the ' +
    'grading-queue. Each row has extension_hours (hours the student bought with tokens, net of ' +
    'refunds) and is_late (past student_deadline plus extension_hours; false when ' +
    'is_late_override). is_late includes unsubmitted rows past that time, unlike the dashboard ' +
    'late count, which counts submitted work only. ' +
    'feedback_set: it has an in-app feedback text (read it with get_submission). ' +
    "regrade: the submission's latest regrade request as {id, status} (IN_REVIEW/APPROVED/" +
    'DENIED), or null for none (read the comment/reply with get_submission or ' +
    'list_regrade_requests). ' +
    'Optional filters: repository_id, assignment_id, grader_id, status (OPEN|CLOSED). ' +
    'The returned `id` is the submission id that grade_add, grade_remove, grader_assign, ' +
    'submission_late_override and submission_feedback_update consume. Teaching team only.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: {
    resourceType: 'GIT_REPO_ASSIGNMENT',
    ids: args => ({ data: idArgs(args, ['repository_id', 'assignment_id', 'grader_id']) }),
  },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString()
      .optional()
      .describe('Filter to one assignment container (Repository) id'),
    assignment_id: uuidString().optional().describe('Filter to one Assignment id'),
    grader_id: uuidString()
      .optional()
      .describe('Filter to submissions this grader (user id) is assigned to'),
    status: z
      .nativeEnum(IssueStatus)
      .optional()
      .describe('Filter by submission status: OPEN or CLOSED'),
    limit: z
      .number()
      .int()
      .positive()
      .max(LIST_SUBMISSIONS_LIMIT_MAX)
      .optional()
      .describe(`Max submissions to return (default ${LIST_SUBMISSIONS_LIMIT_DEFAULT})`),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const git = orgGit(ctx);
    // Shared with the grading-queue resource: one query + emoji-scale shaping.
    const { emoji_scale, all } = await loadGradingQueueData(classroomId);

    // The service method has no filter params (gitRepoAssignment.findByClassroomId
    // takes only classroomId), so the filters are applied in-memory over the raw
    // rows before shaping. Each is derived from DB columns, never request data.
    let filtered: SubmissionLike[] = all;
    if (args.repository_id) {
      filtered = filtered.filter(s => s.git_repo?.repository_id === args.repository_id);
    }
    if (args.assignment_id) {
      filtered = filtered.filter(s => s.assignment?.id === args.assignment_id);
    }
    if (args.grader_id) {
      filtered = filtered.filter(s => (s.graders ?? []).some(g => g.grader?.id === args.grader_id));
    }
    if (args.status) {
      filtered = filtered.filter(s => s.status === args.status);
    }

    const limit = Math.min(
      args.limit ?? LIST_SUBMISSIONS_LIMIT_DEFAULT,
      LIST_SUBMISSIONS_LIMIT_MAX
    );
    const page = filtered.slice(0, limit);
    // One read for the page returned: which rows have a feedback text, and
    // each row's latest regrade request (any status), if it has one.
    const [feedbackIds, regrades] = await Promise.all([
      feedbackSetIds(ctx, page),
      regradeSummaries(page),
    ]);

    return ok({
      count: page.length,
      total_matched: filtered.length,
      truncated: filtered.length > page.length,
      emoji_scale,
      submissions: page.map(s => queueRow(s, git, feedbackIds, regrades)),
    });
  },
};

// ─── list_teaching_team (NEW — resolves grader_id for grader_assign) ────────

interface ListTeachingTeamArgs {
  classroom: string;
}

interface TeachingMembershipRow {
  role: Role;
  is_grader?: boolean | null;
  user?: (WithGitAccounts & { id: string; login?: string | null; name?: string | null }) | null;
}

const TEACHING_ROLE_SET: ReadonlySet<Role> = new Set(TEACHING_TEAM);

export const listTeachingTeamTool: ToolDefinition<ListTeachingTeamArgs> = {
  name: 'list_teaching_team',
  title: 'List teaching team',
  description:
    "The classroom's staff — OWNER, TEACHER, and ASSISTANT members — each with { id, login, name, " +
    'roles[], grader_eligible }. One person may hold several roles; those are returned in their ' +
    '`roles` array. grader_eligible is true when they are an OWNER, or hold ASSISTANT or ' +
    'TEACHER marked as a grader (is_grader), and have a login: only those can be the ' +
    '`grader_id` for grader_assign. Owners are never drawn by grader_assign_bulk RANDOM; ' +
    'staff_update sets is_grader. Any currently assigned grader can be removed with ' +
    'grader_unassign. `invitations` lists the people invited who have not accepted: { role, ' +
    'name, state (invited, expired or not_sent), sent_at }, plus their email for an owner. They ' +
    'hold no role yet; staff_add sends one again and staff_remove cancels one. Teaching team only.',
  scope: 'read',
  roles: TEACHING_TEAM,
  // An owner's copy carries the addresses people were invited at.
  auditRead: { resourceType: 'STAFF', when: classroom => classroom.role === 'OWNER' },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
  },
  handler: async (_args, ctx) => {
    const { classroomId, role: callerRole } = requireClassroomCtx(ctx);
    // One query for all memberships (includes STUDENT, filtered out below).
    // ClassroomMembership is unique on (classroom_id, user_id, role), so a
    // multi-role person appears as multiple rows — aggregate to one row per
    // user with a `roles` array (cleaner for resolving a single grader_id).
    const memberships = (await ClassmojiService.classroomMembership.findByClassroomId(
      classroomId
    )) as TeachingMembershipRow[];

    const byUser = new Map<
      string,
      {
        id: string;
        login: string | null;
        name: string | null;
        roles: Role[];
        grader_eligible: boolean;
      }
    >();
    const provider = orgProvider(ctx);
    for (const m of memberships) {
      if (!TEACHING_ROLE_SET.has(m.role) || !m.user) continue;
      const login = gitUsername(m.user, provider);
      // The same test findEligibleGrader applies: an owner, or a grader-role
      // membership with is_grader, and a stored login to assign on GitHub.
      const eligibleHere = isAssignableGrader(m) && !!login;
      const existing = byUser.get(m.user.id);
      if (existing) {
        if (!existing.roles.includes(m.role)) existing.roles.push(m.role);
        existing.grader_eligible ||= eligibleHere;
      } else {
        byUser.set(m.user.id, {
          id: m.user.id,
          login,
          name: m.user.name ?? null,
          roles: [m.role],
          grader_eligible: eligibleHere,
        });
      }
    }

    const members = [...byUser.values()];
    const invitations = (await ClassmojiService.staffInvite.listInvites(classroomId)).map(
      ({ role, name, email, state, sentAt }) => ({
        role,
        name,
        state,
        sent_at: sentAt?.toISOString() ?? null,
        ...(callerRole === 'OWNER' ? { email } : {}),
      })
    );
    return ok({ count: members.length, members, invitations });
  },
};

// ─── list_tags (NEW — resolves the tag ids the team/repo tools take) ────────

interface ListTagsArgs {
  classroom: string;
}

export const listTagsTool: ToolDefinition<ListTagsArgs> = {
  name: 'list_tags',
  title: 'List tags',
  description:
    "The classroom's team tags, each with { id, name, team_count, repository_count }. Use an id " +
    'as tag_id for repo_create / repo_update (instructor-assigned GROUP repos) and in tag_ids for ' +
    'team_create / team_tag_add. list_teams shows tag names only; create a missing tag with ' +
    'tag_create. Teaching team only.',
  scope: 'read',
  // Tags are not sensitive, but only staff tools consume their ids; students
  // have no call that takes one.
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
  },
  handler: async (_args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const tags = await ClassmojiService.organizationTag.findByClassroomIdWithCounts(classroomId);
    return ok({
      count: tags.length,
      tags: tags.map(tag => ({
        id: tag.id,
        name: tag.name,
        team_count: tag._count.teams,
        repository_count: tag._count.repositories,
      })),
    });
  },
};

// ─── grading_report (TA grading oversight) ──────────────────────────────────

interface GradingReportArgs {
  classroom: string;
  assignment_id?: string;
  grader_id?: string;
}

export const gradingReportTool: ToolDefinition<GradingReportArgs> = {
  name: 'grading_report',
  title: 'Grading report (per TA, per assignment)',
  description:
    'Per-TA per-assignment grading oversight: who is assigned to grade what (assigned_count), how ' +
    'many of those they have actually graded (graded_count), the emoji grade distribution they ' +
    'are handing out, and when they last graded (last_graded_at). Optional filters: assignment_id ' +
    '(from list_repos) and grader_id (from list_teaching_team). A grader who graded a submission ' +
    'without being formally assigned to it still gets a row, with assigned_count 0 — real work is ' +
    'never hidden. OWNER and TEACHER only.',
  scope: 'read',
  // Personnel oversight: this exposes a TA's own throughput and grading
  // patterns, so assistants must not read their peers' stats through MCP.
  roles: OWNER_TEACHER,
  // Each TA's grading of students' work.
  auditRead: {
    resourceType: 'GIT_REPO_ASSIGNMENT_GRADER',
    ids: args => ({ data: idArgs(args, ['assignment_id', 'grader_id']) }),
  },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    assignment_id: uuidString().optional().describe('Limit the report to one Assignment id'),
    grader_id: uuidString().optional().describe('Limit the report to one grader (user id)'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    // The service scopes every query by classroomId, so an unknown or
    // cross-classroom assignment_id/grader_id simply matches nothing. For a
    // read that is the right answer — empty rows, no existence signal.
    const rows = await ClassmojiService.gitRepoAssignmentGrader.gradingReport({
      classroomId,
      assignmentId: args.assignment_id ?? null,
      graderId: args.grader_id ?? null,
    });

    return ok({
      total_rows: rows.length,
      graders: new Set(rows.map(row => row.grader.id)).size,
      rows: rows.map(row => ({
        ...row,
        last_graded_at: row.last_graded_at ? new Date(row.last_graded_at).toISOString() : null,
      })),
    });
  },
};

// ─── Manifest (registration + listing order) ────────────────────────────────

export const readTools: ToolDefinition<never>[] = [
  myClassroomsTool,
  getClassroomInfoTool,
  getRosterTool,
  listTeamsTool,
  listTagsTool,
  listReposTool,
  myGradesTool,
  listSubmissionsTool,
  getSubmissionTool,
  getLeaderboardTool,
  listRegradeRequestsTool,
  myRegradeRequestsTool,
  listTeachingTeamTool,
  gradingReportTool,
  listQuizzesTool,
  getQuizTool,
  listPagesTool,
  listModulesTool,
  listCalendarTool,
  listCalendarRangeTool,
  myTokensTool,
  myRecentlyViewedTool,
  myRecentlyEditedTool,
];
