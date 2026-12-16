/**
 * Shared helpers for write tools (Phase 2c).
 *
 * S1 (plan §4.3) — THE classroom-scoping invariant: every mutation re-verifies
 * that the target record belongs to the caller's authorized classroom BEFORE
 * mutating. The loaders here fetch the target WITH its classroom chain and
 * compare ids against `ctx.classroom.classroomId` (never slugs, never
 * request-supplied classroom ids). On a missing record OR a cross-classroom
 * record they throw the SAME `not_found` error, so a response never leaks
 * whether a foreign record exists.
 *
 * Classroom chains used (verified against schema.prisma):
 *   GitRepoAssignment → git_repo.classroom_id   (GitRepo carries classroom_id directly)
 *   Assignment        → repository.classroom_id  (REPO assignments, repo-submission tools)
 *                     → module.classroom_id      (any type: loadCourseworkAssignmentInClassroom)
 *   CalendarEvent     → classroom_id
 *   Page              → classroom_id
 *   RegradeRequest    → classroom_id
 * Module/ModuleItem writes go through the classroom-scoped service methods
 * (module.updateForClassroom / setPublished / addItem with classroomId), which
 * enforce the same invariant inside packages/services.
 */

import { ClassmojiService } from '@classmoji/services';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import { slideService } from '@classmoji/services/slides';
import { z } from 'zod';
import { ToolError } from '../mcp/errors.ts';
import { jsonText } from '../mcp/jsonText.ts';
import type { ToolContext, ToolResult } from '../mcp/registry.ts';
import type { ClassroomContext } from '../authz/classroomContext.ts';

// ─── Role tier constants (route-derived, plan §4.2) ─────────────────────────

/** Grading tier: api.gitRepoAssignment.$class addGrade/removeGrade — TEACHER included. */
export const TEACHING_TEAM = ['OWNER', 'TEACHER', 'ASSISTANT'] as const;
/** api.gitRepoAssignment.$class updateGradeRelease / admin calendar deadline-moves. */
export const OWNER_TEACHER = ['OWNER', 'TEACHER'] as const;
/** requireClassroomAdmin routes (modules, tokens, settings, grader assignment). */
export const OWNER_ONLY = ['OWNER'] as const;
/**
 * Quiz editors: the whole teaching team, the tier of quiz_update. Mirrors
 * QUIZ_ROLES in resources/shape.ts minus STUDENT, which has no write surface,
 * and QUIZ_EDITOR_ROLES in @classmoji/utils (quizAssignment.ts). An ASSISTANT
 * edits a quiz's content and name only; quiz_update refuses the assignment
 * fields to anyone who is not also a quiz author.
 */
export const QUIZ_STAFF = ['OWNER', 'TEACHER', 'ASSISTANT'] as const;
/**
 * Quiz authors: create, publish and delete a quiz, and change its assignment
 * (due date, weight, status). Same set as QUIZ_AUTHOR_ROLES in
 * @classmoji/utils (quizAssignment.ts); the quiz tool tests hold the two equal.
 */
export const QUIZ_AUTHORS = OWNER_TEACHER;
/**
 * Forms surface: apps/pages' `assertFormAdmin`
 * (apps/pages/app/utils/formAuth.server.ts) composes `requireClassroomStaff`,
 * which is OWNER | TEACHER — deliberately WITHOUT ASSISTANT, since form
 * responses are applicant PII and the triage columns are a staff workflow.
 * Same tier as OWNER_TEACHER; named separately so the forms batch documents
 * which route it was derived from.
 */
export const FORMS_STAFF = OWNER_TEACHER;

// ─── Submission ids ──────────────────────────────────────────────────────────

/**
 * The shape of a submission (GitRepoAssignment) id. The schema default is a
 * uuid, but ISSUE-mode provisioning (packages/tasks
 * createDatabaseRepositoryAssignment) sets the row id to the GitHub issue id, a
 * string of digits (id == provider_id, e.g. "5482151816"). REPO-mode rows,
 * seeds and the example classroom keep the generated uuid. An id is one or the
 * other, so a uuid rule alone would reject every ISSUE-mode submission.
 */
export const SUBMISSION_ID_PATTERN =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9]+)$/;

/**
 * A submission id argument: a non-empty string of at most 64 characters, a
 * uuid or all digits. Every tool input naming a GitRepoAssignment uses this;
 * ids of other records (users, assignments, grades, regrade requests) are
 * uuids and keep `z.guid()`. Lookups compare the id as a plain string inside the
 * classroom scope, so the shape changes nothing downstream.
 *
 * A numeric id looks like a number, so a client may send it as a JSON number
 * (5482151816) rather than a string. A non-negative safe integer is turned
 * into its digit string before validation; anything else (negative, fractional,
 * past 2^53, where the digits would already be wrong) is left as is and fails
 * the string check. The preprocess is invisible in the published JSON Schema,
 * which still advertises a string with the pattern — the form ids come back in
 * from list_submissions, and the one clients should send.
 *
 * A function, not a shared constant: the JSON Schema converter publishes a
 * zod instance met twice in one tool as a `$ref` to its first use
 * (submission_late_override's single id and its id list), which not every
 * MCP client resolves. A fresh schema per use keeps every one inline.
 */
export function submissionIdSchema() {
  return z.preprocess(
    value =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : value,
    z
      .string()
      .min(1)
      .max(64)
      .regex(SUBMISSION_ID_PATTERN, 'Must be a submission id: a uuid or a numeric id')
  );
}

// ─── Results & errors ────────────────────────────────────────────────────────

/** Compact success payload. */
export function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: jsonText(payload) }] };
}

/**
 * Uniform S1 rejection: identical for "does not exist" and "exists in another
 * classroom", so cross-classroom probes cannot enumerate foreign records.
 */
export function scopedNotFound(what: string): ToolError {
  return new ToolError('not_found', `${what} not found in this classroom`);
}

/** The registry guarantees ctx.classroom for role-gated tools; assert + narrow. */
export function requireClassroomCtx(ctx: ToolContext): ClassroomContext {
  if (!ctx.classroom) {
    throw new ToolError('internal', 'Classroom context missing (tool misregistered?)');
  }
  return ctx.classroom;
}

/**
 * Compare a target record's classroom id against the viewer's authorized
 * classroom (S1). `what` names the resource in the non-leaking error.
 */
export function assertBelongsToClassroom(
  recordClassroomId: string | null | undefined,
  ctx: ToolContext,
  what: string
): void {
  const classroom = requireClassroomCtx(ctx);
  if (!recordClassroomId) throw scopedNotFound(what);
  if (recordClassroomId !== classroom.classroomId) throw foreignNotFound(what);
}

/**
 * The S1 rejection of a row that exists in ANOTHER classroom: the same answer
 * as `scopedNotFound` (kind, message), marked so the registry records the
 * refusal in the caller's classroom (reason `other_classroom`, never the row's
 * id; mcp/refusalAudit.ts).
 */
export function foreignNotFound(what: string): ToolError {
  return new ToolError('not_found', `${what} not found in this classroom`, undefined, undefined, {
    refusal: 'other_classroom',
  });
}

/**
 * The S1 check of a loaded row: refused unless it exists and belongs to the
 * authorized classroom. A missing row, or one with no classroom, is
 * `scopedNotFound`; a row of another classroom is `foreignNotFound` (the same
 * answer, recorded). For a row a tool loads itself.
 */
export function assertRowInClassroom<T>(
  record: T | null | undefined,
  recordClassroomId: string | null | undefined,
  ctx: ToolContext,
  what: string
): asserts record is T {
  if (!record) throw scopedNotFound(what);
  assertBelongsToClassroom(recordClassroomId, ctx, what);
}

/**
 * Refuse a call made by Ask Moji, or by a token minted while a platform admin
 * views as the user. For tools that act for the person themselves on their
 * account as a whole (creating a classroom, its import): never something a
 * course assistant does, nor something done in someone else's name. The
 * registry already hides these tools from Ask Moji (`ASK_MOJI_HIDDEN_TOOLS`);
 * this is the same rule in the handler. A refusal in a classroom is recorded
 * there (`not_allowed`, `impersonating`); without one it writes nothing.
 */
export function refuseAgentOrViewAs(ctx: ToolContext): void {
  refuseAgent(ctx);
  refuseViewAs(ctx);
}

/**
 * Refuse the Ask Moji client (`NOT_ALLOWED`), for a tool hidden from it
 * (`ASK_MOJI_HIDDEN_TOOLS`) whose reads a token minted under View as may
 * still make.
 */
export function refuseAgent(ctx: ToolContext): void {
  if (ctx.viewer.clientId === ASK_MOJI_CLIENT_ID) {
    throw new ToolError(
      'forbidden',
      'This tool is not available to Ask Moji.',
      'NOT_ALLOWED',
      undefined,
      {
        refusal: 'not_allowed',
      }
    );
  }
}

/**
 * Refuse a call made with a token minted while a platform admin views as the
 * user (`IMPERSONATED`, recorded `impersonating` in a classroom, as the
 * registry's role). `message` says what is refused.
 */
export function refuseViewAs(
  ctx: ToolContext,
  message = 'This tool is not available while a platform admin views as you.'
): void {
  if (ctx.viewer.impersonatedBy) {
    throw new ToolError('forbidden', message, 'IMPERSONATED', undefined, {
      refusal: 'impersonating',
    });
  }
}

// ─── Audit (plan §5.1 — EVERY mutation writes an audit row) ─────────────────

// Lives in mcp/audit.ts so the registry can write read rows without importing
// this module (and the slides engine it pulls in).
export {
  noteServiceAudit,
  serviceActor,
  viewingAs,
  writeAudit,
  writeAuditOrFail,
  type AuditEntry,
} from '../mcp/audit.ts';

// ─── S1 loaders (fetch target WITH classroom chain, compare ids) ────────────

type GitRepoAssignmentRecord = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.gitRepoAssignment.findById>>
>;

/**
 * Load a GitRepoAssignment (a submission) and verify it belongs to the
 * authorized classroom via git_repo.classroom_id — the same derivation the
 * web route uses (api.gitRepoAssignment.$class loadClassroomScopedGitRepoAssignment).
 */
export async function loadGitRepoAssignmentInClassroom(
  id: string,
  ctx: ToolContext
): Promise<GitRepoAssignmentRecord> {
  const record = await ClassmojiService.gitRepoAssignment.findById(id);
  assertRowInClassroom(record, record?.git_repo?.classroom_id, ctx, 'Submission');
  return record;
}

type AssignmentRecord = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.assignment.findById>>
>;

/**
 * Load an Assignment and verify it via repository.classroom_id. A quiz or form
 * assignment has no repository, so it is not_found here: this is the loader for
 * tools that act on repo submissions (graders, late overrides, delete).
 */
export async function loadAssignmentInClassroom(
  id: string,
  ctx: ToolContext
): Promise<AssignmentRecord> {
  const record = await ClassmojiService.assignment.findById(id);
  assertRowInClassroom(record, record?.repository?.classroom_id, ctx, 'Assignment');
  return record;
}

/**
 * Load an Assignment of ANY type (REPO, QUIZ, FORM) and verify it via
 * module.classroom_id: every assignment has a module, only a REPO one has a
 * repository. A REPO assignment's repository has to agree with its module, so a
 * row straddling two classrooms is refused rather than served.
 *
 * A QUIZ assignment is not_found where the classroom shows no quizzes
 * (`entitlement.quizzesVisible`: quiz runtime configured, Pro, quizzes on), the
 * predicate list_modules drops it on: a tool
 * must not name a row no read surface lists.
 */
export async function loadCourseworkAssignmentInClassroom(
  id: string,
  ctx: ToolContext
): Promise<AssignmentRecord> {
  const { classroomId } = requireClassroomCtx(ctx);
  const record = await ClassmojiService.assignment.findById(id);
  assertRowInClassroom(record, record?.module?.classroom_id, ctx, 'Assignment');
  if (record.repository) {
    assertBelongsToClassroom(record.repository.classroom_id, ctx, 'Assignment');
  }
  if (record.type === 'QUIZ' && !(await ClassmojiService.entitlement.quizzesVisible(classroomId))) {
    throw scopedNotFound('Assignment');
  }
  return record;
}

type CalendarEventRecord = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.calendar.getEventById>>
>;

/** Load a CalendarEvent and verify its classroom_id. */
export async function loadCalendarEventInClassroom(
  id: string,
  ctx: ToolContext
): Promise<CalendarEventRecord> {
  const record = await ClassmojiService.calendar.getEventById(id);
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Calendar event');
  return record;
}

type PageRecord = NonNullable<Awaited<ReturnType<typeof ClassmojiService.page.findById>>>;

/** Load a Page and verify its classroom_id. */
export async function loadPageInClassroom(id: string, ctx: ToolContext): Promise<PageRecord> {
  const record = await ClassmojiService.page.findById(id, { includeClassroom: false });
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Page');
  return record;
}

/**
 * A Page loaded WITH the classroom chain the content repo lives under.
 * Structurally satisfies pageContent.service's PageWithContentRepo, so the
 * record can be handed straight to loadPageContent/savePageContent and the
 * preview helpers.
 */
export interface PageWithRepoRecord {
  id: string;
  classroom_id: string;
  title: string;
  slug: string | null;
  content_path: string;
  is_draft: boolean;
  classroom: {
    id: string;
    /** Stored content repo name — never re-derived from org + namespace. */
    content_repo: string;
    git_organization: {
      provider: string;
      login: string;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Load a Page WITH its classroom + git organization (the content-repo chain)
 * and verify it belongs to the authorized classroom (S1 — by-id compare, same
 * non-leaking rejection as every other loader). Content tools need the git
 * org to locate the per-classroom content repo, so a classroom without one is
 * an internal misconfiguration, reported only AFTER the S1 check passes.
 */
export async function loadPageWithRepoInClassroom(
  id: string,
  ctx: ToolContext
): Promise<PageWithRepoRecord> {
  const record = (await ClassmojiService.page.findById(id, {
    includeClassroom: true,
  })) as PageWithRepoRecord | null;
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Page');
  if (!record.classroom?.git_organization?.login) {
    throw new ToolError('internal', 'Classroom git organization is not configured');
  }
  return record;
}

/**
 * A Slide loaded WITH the classroom chain the content repo lives under.
 * Structurally satisfies slideContent.service's SlideContentTarget, so the
 * record can be handed straight to loadDeck/saveDeck and the deck preview
 * helpers.
 */
export interface SlideWithRepoRecord {
  id: string;
  classroom_id: string;
  title: string;
  slug: string;
  content_path: string;
  is_draft: boolean;
  is_public: boolean;
  allow_team_edit: boolean;
  show_speaker_notes: boolean;
  created_by: string;
  updated_at: Date | string;
  classroom: {
    id: string;
    /** Stored content repo name — never re-derived from org + namespace. */
    content_repo: string | null;
    git_organization: {
      provider: string;
      login: string;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Load a Slide WITH its classroom + git organization (the content-repo chain)
 * and verify it belongs to the authorized classroom (S1 — by-id compare, same
 * non-leaking rejection as every other loader). Deck tools need the git org
 * to locate the per-classroom content repo, so a classroom without one is an
 * internal misconfiguration, reported only AFTER the S1 check passes.
 */
export async function loadSlideInClassroom(
  id: string,
  ctx: ToolContext
): Promise<SlideWithRepoRecord> {
  const record = (await slideService.findById(id, {
    includeClassroom: true,
  })) as SlideWithRepoRecord | null;
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Slide');
  if (!record.classroom?.git_organization?.login) {
    throw new ToolError('internal', 'Classroom git organization is not configured');
  }
  return record;
}

/**
 * The slide-write sub-gate, mirroring the web's assertSlideAccess edit tier
 * (auth/server.ts): OWNER/TEACHER may edit any deck; an ASSISTANT only decks
 * they created or decks with allow_team_edit. Checked with holdsRole so a
 * multi-role OWNER/TEACHER whose registry gate happened to resolve as
 * ASSISTANT is not wrongly denied.
 */
export async function assertSlideEditable(
  slide: SlideWithRepoRecord,
  ctx: ToolContext
): Promise<void> {
  if (await holdsRole(ctx, ['OWNER', 'TEACHER'])) return;
  if (String(slide.created_by) === String(ctx.viewer.userId) || slide.allow_team_edit) return;
  throw new ToolError(
    'forbidden',
    'Assistants can only edit slide decks they created or decks with allow_team_edit enabled',
    'INSUFFICIENT_ROLE',
    undefined,
    { refusal: 'not_owner' }
  );
}

type RegradeRequestRecord = Awaited<
  ReturnType<typeof ClassmojiService.regradeRequest.findMany>
>[number];

/** Load a RegradeRequest and verify its classroom_id. */
export async function loadRegradeRequestInClassroom(
  id: string,
  ctx: ToolContext
): Promise<RegradeRequestRecord> {
  const [record] = await ClassmojiService.regradeRequest.findMany({ id });
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Regrade request');
  return record;
}

type RepositoryRecord = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.repository.findById>>
>;

/**
 * Load a Repository (an assignment container) and verify its classroom_id.
 * Used as the parent-container S1 check by repo_publish/repo_unpublish and by
 * assignment_create (whose target row does not exist yet, so ownership is
 * re-verified against the parent container instead).
 */
export async function loadRepositoryInClassroom(
  id: string,
  ctx: ToolContext
): Promise<RepositoryRecord> {
  const record = await ClassmojiService.repository.findById(id);
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Repo');
  return record;
}

/** The Form columns every forms-surface loader relies on; callers type the rest. */
export interface FormRecord {
  id: string;
  classroom_id: string;
  current_revision_id?: string | null;
}

/**
 * Load a Form and verify its classroom_id (S1). Form carries classroom_id
 * directly, so the comparison is a single hop — same uniform rejection as every
 * other loader in this server, so an unknown id and another classroom's form are
 * indistinguishable to the caller. Shared by the forms tools and the team-set
 * tools, which are two faces of one surface.
 *
 * `includeCreator` is never requested: it attaches the full creator User row.
 * `T` lets a caller name the wider row it reads (the service returns the whole
 * Form row); the check itself only reads `classroom_id`.
 */
export async function loadFormInClassroom<T extends FormRecord = FormRecord>(
  formId: string,
  ctx: ToolContext
): Promise<T> {
  const form = (await ClassmojiService.form.findById(formId)) as T | null;
  assertRowInClassroom(form, form?.classroom_id, ctx, 'Form');
  return form;
}

type QuizRecord = NonNullable<Awaited<ReturnType<typeof ClassmojiService.quiz.findById>>>;

/**
 * Load a Quiz and verify its classroom_id (S1). Quiz carries classroom_id
 * directly, so the comparison is a single hop — same uniform rejection as every
 * other loader, so an unknown id and another classroom's quiz are
 * indistinguishable to the caller.
 */
export async function loadQuizInClassroom(id: string, ctx: ToolContext): Promise<QuizRecord> {
  const record = await ClassmojiService.quiz.findById(id);
  assertRowInClassroom(record, record?.classroom_id, ctx, 'Quiz');
  return record;
}

// ─── Semantic-merge error mapping (deck + page preview accept tools) ────────

/**
 * Map semantic-merge failures from a preview accept/resolve to tool errors:
 * - PreviewResolutionError with code CONTENT_CONFLICT (the report the choices
 *   were pinned to went stale) → the same CONTENT_CONFLICT tool error a plain
 *   mid-merge 409 produces, so clients branch on one code.
 * - Any other PreviewResolutionError (bad/incomplete resolutions, main file
 *   deleted) → invalid_params carrying the service's `code` and offending
 *   `ids`, so MCP clients get exactly what the web actions return.
 * - A bare 409 (main moved while merging) → CONTENT_CONFLICT.
 * Anything else is returned unchanged for rethrow.
 */
export function mapSemanticMergeError(error: unknown, tool: string): unknown {
  const named = error as {
    name?: string;
    message?: string;
    status?: number;
    code?: string;
    ids?: string[];
  };
  if (named?.name === 'PreviewResolutionError') {
    if (named.code === 'CONTENT_CONFLICT') {
      return new ToolError(
        'invalid_params',
        named.message ?? `Content changed since the conflict report — call ${tool} again`,
        'CONTENT_CONFLICT'
      );
    }
    return new ToolError(
      'invalid_params',
      named.message ?? 'Invalid resolutions',
      named.code,
      named.ids?.length ? { ids: named.ids } : undefined
    );
  }
  if (named?.status === 409) {
    return new ToolError(
      'invalid_params',
      `Main changed while merging — call ${tool} again`,
      'CONTENT_CONFLICT'
    );
  }
  return error;
}

// ─── Misc shared utilities ───────────────────────────────────────────────────

/**
 * Multi-role escape hatch: ClassroomMembership is unique on
 * (classroom_id, user_id, role), so the membership the registry resolved may
 * not be the caller's HIGHEST role. Before denying an in-handler OWNER/TEACHER
 * sub-gate, check whether the caller also holds one of `roles`.
 */
export async function holdsRole(
  ctx: ToolContext,
  roles: readonly ('OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT')[]
): Promise<boolean> {
  const classroom = requireClassroomCtx(ctx);
  if (roles.includes(classroom.role as (typeof roles)[number])) return true;
  const membership = await ClassmojiService.classroomMembership.findByClassroomAndUser(
    classroom.classroomId,
    ctx.viewer.userId,
    [...roles]
  );
  return Boolean(membership);
}
