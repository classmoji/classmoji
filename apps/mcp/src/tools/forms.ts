/**
 * Forms tools — the MCP face of the Classmoji Forms surface.
 *
 * list_forms / form_get / form_create / form_update / form_publish /
 * form_delete / list_form_responses / form_response_get / form_response_create /
 * form_response_update.
 *
 * ROUTE-DERIVED TIER: the web surface is the forms subtree in apps/pages, gated
 * by `assertFormAdmin` (apps/pages/app/utils/formAuth.server.ts), which composes
 * `requireClassroomStaff` — OWNER | TEACHER — and then `assertProTier`. Both
 * gates are reproduced here, in that order: the registry applies the role tier
 * (FORMS_STAFF) before any handler runs, and every handler's first act is the
 * Pro check. ASSISTANT is deliberately excluded, exactly as on the web.
 *
 * THE PRO GATE APPLIES TO READS TOO. On the web, the responses loader and the
 * builder loader run through the same `assertFormAdmin`; a free-tier classroom
 * has no forms surface at all, not a read-only one.
 *
 * S1 (classroom scoping): every tool resolves its target through
 * `loadFormInClassroom`, comparing `form.classroom_id` against
 * `ctx.classroom.classroomId`. A missing form and another classroom's form
 * produce the identical `scopedNotFound('Form')`, so a probe cannot enumerate
 * another classroom's forms. Response-level tools then narrow the response id to
 * that form (see `loadResponseInForm`) — the same rule `scopeResponseIds` applies
 * on the web, one level down at the response. `formResponse.service` carries no
 * authorization by documented design, so it is only ever as scoped as its caller.
 *
 * RESPONSES ARE ALLOW-LISTED. `formResponse.listByFormId` selects through its
 * own `RESPONSE_SELECT`, which already omits `draft_token` (a bearer credential
 * for an anonymous server-side partial), but that is the service's guarantee to
 * keep, not this file's to rely on. The rule here is unchanged and independent:
 * never spread a service row or a service DTO. Every payload is built
 * field-by-field — `formSummary` / `responseSummary` mirror the web's
 * `toResponseRow`, and the create report is rebuilt key by key — so a column or
 * a debugging field added upstream cannot ship to clients by default.
 *
 * DEFINITIONS ROUND-TRIP, THEY ARE NOT RE-PARSED. `parseFormDefinition` mints
 * field ids; running a stored definition through it a second time would be a
 * different definition. Tools echo the STORED envelope
 * (`{ definition_version, fields }`) exactly as `form.service` wrote it, and the
 * only path that parses is the write path, inside the service.
 *
 * ANSWER INTERPRETATION. Answers key on field uuids, so a payload of answers is
 * unreadable without the field list. The read tools ship the CURRENT revision's
 * definition alongside — the same choice `responsesCsv.server.ts` documents for
 * the exports ("field ids are stable across revisions, so the current revision's
 * field list is the one column set that lines every response up"). Label-based
 * shaping itself is not duplicated here: it lives in apps/pages' components and
 * copying it into this app would be exactly the drift the audit standard exists
 * to prevent.
 *
 * IDENTITY QUESTIONS. A field flagged `identity_question: true` (gender, for
 * one) has its answers left out of every response payload here. Only
 * `form_response_get` includes them, for its one response, when the caller asks
 * with `include_identity_answers`; that request is recorded on the call's audit
 * row, with the response id as the row's `value`. The list never includes them.
 * Which fields are masked is decided by the shared
 * `formIdentity.identityMaskForForm`, the same rule the pages responses page and
 * its CSV use, so the two surfaces can't disagree. Masked keys are removed, not
 * nulled: a null would still say whether the question was answered. A response's
 * `name` that is its own answer to one of those questions is replaced too
 * (`formIdentity.responseNames`), and the list's name search reads the names
 * this tool returns.
 */

import { ClassmojiService } from '@classmoji/services';
import { withoutAnswers } from '@classmoji/services/form-contract';
import { withImpersonator } from '@classmoji/services/audit';
import { z } from 'zod';
import { isoDateTime, uuidString } from '@classmoji/utils/zod-formats';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { assertProTier } from '../authz/proTier.ts';
import { formStaffUrls, formUrl } from '../links.ts';
import {
  FORMS_STAFF,
  loadFormInClassroom as loadSharedFormInClassroom,
  ok,
  requireClassroomCtx,
  scopedNotFound,
  writeAudit,
  writeAuditOrFail,
} from './shared.ts';

/** Audit vocabulary, shared with the pages routes and the webapp redirect. */
const FORMS_RESOURCE = 'FORMS';

/**
 * AUDIT NAMING — deliberately the WEB's names, not the tool names.
 *
 * The AuditLog action enum is closed (CREATE/UPDATE/DELETE/ACCESS_DENIED/VIEW),
 * so the specific act is carried in `data.tool`. The forms surface already has a
 * vocabulary for those acts — `forms.new.create`, `forms.builder.publish`,
 * `forms.responses.view`, … — established by the pages routes. These tools reuse
 * it EXACTLY, so one query (`data.tool LIKE 'forms.%'`, or a filter on a single
 * act) returns everything that happened to a form, whoever did it and through
 * whichever surface. A parallel MCP-only vocabulary would silently split that
 * history in two and quietly drop agent activity out of any existing audit view.
 *
 * Agent activity is still distinguishable, by `data.via` = 'mcp' plus
 * `data.mcp_tool`, which names the tool that did it. Those two keys are the only
 * thing that differs from a browser row.
 */
const VIA_MCP = 'mcp' as const;

/**
 * The forms surface's in-handler gate — the one the registry cannot apply.
 * Mirrors `assertFormAdmin`'s second step; its first step (OWNER|TEACHER) is
 * the tool's declared `roles`.
 */
async function assertFormsSurfaceEnabled(ctx: ToolContext): Promise<void> {
  await assertProTier(ctx);
}

// ─── Service-error mapping ──────────────────────────────────────────────────

/**
 * The rules `form.service` and `formContract` own. Each throws an Error
 * carrying a `code`; surfacing the service's own message verbatim is what makes
 * "your definition is invalid because …" actionable to an agent instead of a
 * generic 500. Same list the builder action enumerates
 * (apps/pages/app/forms/admin/builder.tsx), plus the create-path slug codes.
 */
const FORM_RULE_CODES: ReadonlySet<string> = new Set([
  'FORM_DEFINITION_INVALID',
  'FORM_DEFINITION_TOO_LARGE',
  'FORM_FIELD_ACCESS_VIOLATION',
  'FORM_NOT_DRAFT',
  'FORM_ACCESS_FROZEN',
  'FORM_NO_FIELDS',
  'FORM_SLUG_RESERVED',
  'FORM_SLUG_UNAVAILABLE',
  'FORM_ROSTER_TOO_LARGE',
  'FORM_MANY_NEEDS_CLASSROOM',
  'FORM_RESPONSES_MODE_LOCKED',
  'FORM_MANY_HAS_TEAM_SETS',
  // …and the rules `formResponse.service` owns, reached by form_response_create.
  // Same treatment for the same reason: each is a documented refusal a caller can
  // act on — re-read and retry (STALE), raise the cap (CAP_REACHED), publish the
  // form (NOT_OPEN) — and its service message names the specific numbers. Kept as
  // literals rather than imported symbols, exactly like the form-service codes
  // above, so this file never pulls a module that opens a Prisma client.
  //
  // ONLY what `createResponses` can actually throw. The codes the fill path
  // raises — FORM_CLOSED (adding to a closed form is allowed here),
  // FORM_ALREADY_SUBMITTED (nothing is ever overwritten), and the two answer
  // codes (a bad answer set is a per-row `invalid` in the report, never an
  // exception) — are deliberately absent: listing an unreachable code invites
  // the next reader to write a handler for a case that cannot happen.
  // FORM_FIELD_ACCESS_VIOLATION is reachable from here too, and already
  // carried above.
  'FORM_NOT_OPEN',
  'FORM_CAP_REACHED',
  'FORM_REVISION_STALE',
  'FORM_ACCESS_MISMATCH',
  'FORM_BATCH_INVALID',
]);

/**
 * Translate a service/contract failure into a tool error, keeping the service's
 * `code` (clients branch on it) and its message (humans read it). Anything
 * unrecognized is returned unchanged for rethrow, so a genuine bug still
 * surfaces as an internal error rather than as bad user input.
 *
 * FORM_NOT_FOUND is mapped to the same non-leaking `not_found` every S1 check
 * raises: after `loadFormInClassroom` it can only mean the form was deleted
 * between the check and the write.
 */
function mapFormServiceError(error: unknown): unknown {
  const code = (error as { code?: string })?.code;
  if (!code) return error;
  if (code === 'FORM_NOT_FOUND') return scopedNotFound('Form');
  if (FORM_RULE_CODES.has(code)) {
    return new ToolError('invalid_params', (error as Error).message, code);
  }
  return error;
}

/** Run a service write, mapping its documented rule failures. */
async function withFormRules<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapFormServiceError(error);
  }
}

// ─── S1 loaders ─────────────────────────────────────────────────────────────

/** The form columns these tools read (a superset of what they echo). */
interface FormRow {
  id: string;
  classroom_id: string;
  title: string;
  slug: string;
  description?: string | null;
  access: string;
  status: string;
  draft_fields?: unknown;
  current_revision_id?: string | null;
  response_cap?: number | null;
  closes_at?: Date | string | null;
  responses_per_person?: 'ONE' | 'REPLACE' | 'MANY';
  save_partials?: boolean;
  confirmation_email?: boolean;
  created_at?: Date | string;
  updated_at?: Date | string;
}

/**
 * The S1 form loader (shared.ts — the team-set tools use the same one), typed
 * with this file's row.
 */
const loadFormInClassroom = (formId: string, ctx: ToolContext): Promise<FormRow> =>
  loadSharedFormInClassroom<FormRow>(formId, ctx);

/** The response columns these tools read. Mirrors the web's loader row. */
interface ResponseRow {
  id: string;
  form_id?: string;
  name: string | null;
  email: string;
  user_id: string | null;
  submitted_at: Date | string;
  verified_at: Date | string | null;
  updated_at: Date | string;
  submission_state: string;
  staff_status: string | null;
  staff_note: string | null;
  revision_id: string;
  answers: unknown;
  resolved_context: unknown;
  /** The staff user who typed this row in; null when the respondent filled it. */
  added_by?: string | null;
  /** Present on the service row and deliberately never echoed. */
  draft_token?: string | null;
  email_normalized?: string;
}

/**
 * Resolve one response id INSIDE a form that has already passed S1.
 *
 * One row, read by the id AND the form (`formResponse.findInForm`), with the
 * same staff columns `listByFormId` returns. A response id belonging to another
 * form — in this classroom or any other — matches nothing and gets the uniform
 * not-found, the rule the web's `scopeResponseIds` applies to a selection.
 */
async function loadResponseInForm(formId: string, responseId: string): Promise<ResponseRow> {
  const row = (await ClassmojiService.formResponse.findInForm(
    formId,
    responseId
  )) as ResponseRow | null;
  if (!row) throw scopedNotFound('Form response');
  return row;
}

// ─── Response allowlists ────────────────────────────────────────────────────

const iso = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
};

/** Explicit form allowlist. `draft_fields` is returned only by form_get. */
/**
 * Where the form opens: `url` its fill page, `edit_url` the builder and
 * `responses_url` its responses, in the pages app. These tools are the
 * owner's and teacher's, the roles the builder and responses admit.
 */
function formLinks(form: FormRow, ctx: ToolContext) {
  const classroomSlug = (requireClassroomCtx(ctx).classroom as unknown as { slug: string }).slug;
  return { url: formUrl(classroomSlug, form.slug), ...formStaffUrls(classroomSlug, form.slug) };
}

function formSummary(form: FormRow, ctx: ToolContext) {
  return {
    id: form.id,
    title: form.title,
    slug: form.slug,
    ...formLinks(form, ctx),
    description: form.description ?? null,
    access: form.access,
    status: form.status,
    published: Boolean(form.current_revision_id),
    current_revision_id: form.current_revision_id ?? null,
    response_cap: form.response_cap ?? null,
    closes_at: iso(form.closes_at),
    responses_per_person: form.responses_per_person ?? 'ONE',
    save_partials: form.save_partials ?? false,
    confirmation_email: form.confirmation_email ?? false,
    created_at: iso(form.created_at),
    updated_at: iso(form.updated_at),
  };
}

/**
 * Explicit response allowlist, mirroring the web's `toResponseRow`
 * (apps/pages/app/forms/admin/responsesData.server.ts) field for field.
 *
 * TWO COLUMNS ARE EXCLUDED ON PURPOSE, and both are on the service row:
 *   - `draft_token` — the opaque cookie value that IS the credential for an
 *     anonymous server-side partial. Echoing it would hand any reader the
 *     ability to resume somebody else's half-filled form.
 *   - `email_normalized` — the identity key behind the uniqueness index; the
 *     as-typed `email` is the one a human should read.
 *
 * And `resolved_context` is projected rather than echoed: the snapshot carries
 * each REVIEWEE's email address so the staff CSV can identify someone who has
 * left the course, and a peer-review form turns that into "every teammate's
 * address, once per response" in a payload an agent will read and may quote.
 * The reviewer's own `email` is right there above it; the reviewees are
 * identified by name and user id, which is what every read surface displays.
 *
 * `mask` is required. `hidden`: the answers of those fields are removed; callers
 * pass the identity-question ids (see `identityMask`), or an empty set only when
 * form_response_get was asked for identity answers. `names`: the name each row
 * shows, from `formIdentity.responseNames`; a row missing from it shows none.
 */
function responseSummary(row: ResponseRow, mask: ResponseMask) {
  return {
    id: row.id,
    name: mask.names.get(row.id) ?? null,
    email: row.email,
    user_id: row.user_id ?? null,
    submitted_at: iso(row.submitted_at),
    verified_at: iso(row.verified_at),
    updated_at: iso(row.updated_at),
    submission_state: row.submission_state,
    staff_status: row.staff_status ?? null,
    staff_note: row.staff_note ?? null,
    revision_id: row.revision_id,
    // Who wrote the row, when it was not the respondent. Null is the ordinary
    // case — somebody filled the form themselves — and a user id means staff
    // typed it in with form_response_create. A reader comparing two responses
    // has no other way to tell testimony from data entry: `revision_id` says
    // "what the person saw", which for a staff-added row is not true of anyone.
    added_by: row.added_by ?? null,
    answers: withoutAnswers((row.answers ?? {}) as Record<string, unknown>, mask.hidden),
    resolved_context: ClassmojiService.formTeam.withoutTargetEmails(row.resolved_context ?? null),
  };
}

/**
 * The stored definition envelope for a form's CURRENT revision, echoed exactly
 * as `form.service.publish` wrote it. Null for a form that has never been
 * published — its working field list lives in `draft_definition` instead.
 */
async function currentDefinition(form: FormRow): Promise<unknown> {
  if (!form.current_revision_id) return null;
  const revision = (await ClassmojiService.form.getCurrentRevision(form.id)) as {
    fields?: unknown;
  } | null;
  return revision?.fields ?? null;
}

/**
 * The ids of the questions whose answers are hidden by default, from the shared
 * rule (`formIdentity.identityMaskForForm`, which the pages responses page uses
 * too). Call it with a form that has already passed S1.
 *
 * Fails closed: the service throws FORM_DEFINITION_INVALID on a stored
 * definition it can't read, and that stays an internal error (it is not the
 * caller's input), so the tool returns nothing. FORM_NOT_FOUND can only mean the
 * form was deleted after the S1 check, and gets the same uniform not-found.
 */
async function identityMask(form: FormRow): Promise<Set<string>> {
  try {
    return await ClassmojiService.formIdentity.identityMaskForForm({ formId: form.id });
  } catch (error) {
    if ((error as { code?: string })?.code === 'FORM_NOT_FOUND') throw scopedNotFound('Form');
    throw error;
  }
}

/** What `responseSummary` withholds: answers by field id, and names by row. */
interface ResponseMask {
  hidden: ReadonlySet<string>;
  names: ReadonlyMap<string, string | null>;
}

/** The name each row shows, under the identity mask. */
const namesFor = (rows: readonly ResponseRow[], identityIds: ReadonlySet<string>) =>
  ClassmojiService.formIdentity.responseNames(rows, identityIds);

/**
 * What a response read withholds, and what its audit row records. Nothing is
 * withheld when the caller asked for identity answers (form_response_get only);
 * `revealed` is true only when that request actually returned identity answers,
 * i.e. the mask is not empty.
 */
function identityDisclosure(identityIds: Set<string>, include: boolean | undefined) {
  const revealed = include === true && identityIds.size > 0;
  return {
    revealed,
    hidden: include === true ? new Set<string>() : identityIds,
    payload:
      include === true || identityIds.size === 0
        ? {}
        : { hidden_identity_field_ids: [...identityIds] },
    audit: revealed
      ? { identity_answers: true, identity_field_ids: [...identityIds] }
      : { identity_answers: false },
  };
}

// ─── Shared input schemas ───────────────────────────────────────────────────

const classroomArg = z.string().describe("Classroom reference as 'org/slug'");
const formIdArg = uuidString().describe('Form id');

/**
 * The field list, deliberately typed loosely.
 *
 * `formContract.parseFormDefinition` is the ONLY validator: it accepts either a
 * bare array of fields or the `{ definition_version: 1, fields: [...] }`
 * envelope, mints a uuid for every field that lacks one, normalizes options, and
 * enforces the per-type rules and the size/count limits. Re-declaring any of
 * that as zod here would be a second, drifting copy of the contract — so the
 * shape is passed through and the contract's own precise message comes back on
 * failure.
 */
const fieldsArg = z
  .unknown()
  .describe(
    'Field list: either an array of field objects or { definition_version: 1, fields: [...] }. ' +
      'Each field is { type, label, help?, required?, options?, optionSource?, scale?, ranks?, ' +
      'matrix?, repeat?, fields?, identity_question?, options_from? }; an option is a string or ' +
      '{ label, description?, exclusive? }. Field and option ids are minted server-side, so omit them ' +
      'when authoring something NEW — but when EDITING an existing draft, send back the ids ' +
      'exactly as form_get returned them: answers key on those ids, and a field that comes back ' +
      'without one is minted a fresh id and orphans every response already collected for it. ' +
      'identity_question: true (top-level short_text, long_text, number, dropdown, multiselect, ' +
      'switch, opinion_scale) marks a question about the respondent, e.g. gender; response reads ' +
      'omit its answers except form_response_get for one response, on request. exclusive: true ' +
      '(multiselect options only): that choice can’t be combined with others. ' +
      'min_selections / max_selections: picks allowed (multiselect, multiple roster_select). ' +
      'options_from: <field id> (top-level dropdown only) copies the options, ids included, of a top-level ' +
      'ranked_choice or dropdown with no options_from, ' +
      'replacing any options sent; to link fields made in one call, give the source a uuid id. ' +
      'identity_question: false and exclusive: false are dropped. ' +
      'Validated and normalized by the same contract the builder uses — an invalid definition ' +
      'comes back as FORM_DEFINITION_INVALID with the precise reason.'
  );

const accessArg = z
  .enum(['PUBLIC', 'CLASSROOM'])
  .describe(
    'PUBLIC = anyone with the link (email-verified); CLASSROOM = signed-in members only, with ' +
      'roster-sourced and teammate-resolved field types available. Frozen once the form has been ' +
      'published even once — taking it back to DRAFT does NOT unfreeze it, because the published ' +
      'revision still holds the roster it was materialized with.'
  );

/**
 * One setting with three values, in the database's own spelling (like `access`
 * and `status`), so form_get's output can be sent back unchanged. It replaced
 * the `allow_multiple` boolean (true = REPLACE); a second input for the same
 * thing could contradict this one, so there is none.
 */
const responsesPerPersonArg = z
  .enum(['ONE', 'REPLACE', 'MANY'])
  .describe(
    'How many responses one person may give a CLASSROOM form. ONE: a second submit is ' +
      'refused (ONE is the default for a new form). REPLACE: they may replace their response ' +
      'until the form closes (team bidding). MANY: every submit is a new, separate response, ' +
      'each taking a response_cap slot; CLASSROOM forms only. A PUBLIC form keeps one response ' +
      'per verified email whatever this says: the person changes it through the link emailed ' +
      'to them. Switching to or from MANY is refused once the form has any response, drafts ' +
      'included (list_forms counts submitted ones only). Team sets (form_teams_*) need one ' +
      'response per person, so a MANY form cannot have one.'
  );

// ─── list_forms ─────────────────────────────────────────────────────────────

interface ListFormsArgs {
  classroom: string;
}

export const listFormsTool: ToolDefinition<ListFormsArgs> = {
  name: 'list_forms',
  title: 'List forms',
  description:
    'Lists every form in the classroom — waitlists, surveys, team bidding, peer reviews — with ' +
    'its access mode, status, verified response count, close date, last edit, and its links in ' +
    'the pages app: `url` (the fill page), `edit_url` (the builder), `responses_url`. Staff only ' +
    '(owner or teacher); requires a Pro subscription. Returns no response data: use ' +
    'list_form_responses for that.',
  scope: 'read',
  annotations: { openWorld: false },
  roles: FORMS_STAFF,
  inputSchema: { classroom: classroomArg },
  handler: async (_args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const { classroomId } = requireClassroomCtx(ctx);

    const forms = (await ClassmojiService.form.findByClassroomId(classroomId)) as Array<
      FormRow & { _count?: { responses?: number } }
    >;

    return ok({
      forms: forms.map(form => ({
        ...formSummary(form, ctx),
        // SUBMITTED rows only — the count the service selects, and the one that
        // means "responses", not "half-filled drafts".
        response_count: form._count?.responses ?? 0,
      })),
    });
  },
};

// ─── form_get ───────────────────────────────────────────────────────────────

interface FormGetArgs {
  classroom: string;
  form_id: string;
}

export const formGetTool: ToolDefinition<FormGetArgs> = {
  name: 'form_get',
  title: 'Get a form',
  description:
    'Returns one form with its published definition (the current revision’s normalized field ' +
    'list), its working draft definition (what form_update edits), and the list of revisions. ' +
    'Staff only (owner or teacher); requires a Pro subscription. Field ids in the definition are ' +
    'the keys response answers are stored under. A field may carry identity_question: true ' +
    '(its answers are hidden on response reads by default), a dropdown options_from: <field id> ' +
    '(options copied from that field), and a multiselect option exclusive: true (not combinable ' +
    'with other choices); see form_update’s fields.',
  scope: 'read',
  annotations: { openWorld: false },
  roles: FORMS_STAFF,
  inputSchema: { classroom: classroomArg, form_id: formIdArg },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const form = await loadFormInClassroom(args.form_id, ctx);

    const [definition, revisions] = await Promise.all([
      currentDefinition(form),
      ClassmojiService.form.listRevisions(form.id) as Promise<
        Array<{ id: string; version: number; created_at: Date | string }>
      >,
    ]);

    return ok({
      form: formSummary(form, ctx),
      // Both envelopes are echoed exactly as stored — never re-parsed, which
      // would re-mint field ids and orphan every answer keyed on the old ones.
      definition,
      draft_definition: form.draft_fields ?? null,
      revisions: revisions.map(revision => ({
        id: revision.id,
        version: revision.version,
        created_at: iso(revision.created_at),
        is_current: revision.id === form.current_revision_id,
      })),
    });
  },
};

// ─── form_create ────────────────────────────────────────────────────────────

interface FormCreateArgs {
  classroom: string;
  title: string;
  access: 'PUBLIC' | 'CLASSROOM';
  description?: string;
  responses_per_person?: 'ONE' | 'REPLACE' | 'MANY';
  fields?: unknown;
}

export const formCreateTool: ToolDefinition<FormCreateArgs> = {
  name: 'form_create',
  // Creates one DRAFT row; nothing is removed and no external system is touched.
  annotations: { destructive: false, openWorld: false },
  title: 'Create a form',
  description:
    'Creates a form as a DRAFT — nobody can fill it until form_publish. Staff only (owner or ' +
    'teacher); requires a Pro subscription. `access` is a required choice and is FROZEN once the ' +
    'form has been published even once: CLASSROOM forms may use roster_select (intent: together or ' +
    'apart, what a pick means to form_teams) / repeat_group (teammate) fields, ' +
    'PUBLIC ones may not and are rejected at save if they try. The slug is derived from the title ' +
    'server-side and is the form’s permanent address — it cannot be supplied or changed. Optional ' +
    '`fields` seeds the draft field list; `responses_per_person` says whether a person answers ' +
    'once, may replace their answer, or may answer many times (MANY: CLASSROOM forms only).',
  scope: 'write',
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    title: z.string().min(1).max(200).describe('Form title — the slug is derived from it'),
    access: accessArg,
    description: z
      .string()
      .max(5000)
      .optional()
      .describe(
        'Intro text respondents read under the title on the fill page (students also see it ' +
          'on the calendar entry for the close date). Write it for them; notes for staff do ' +
          'not belong here'
      ),
    responses_per_person: responsesPerPersonArg.optional(),
    fields: fieldsArg.optional(),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    await assertFormsSurfaceEnabled(ctx);

    // classroomId and createdBy ALWAYS come from the authorized context, never
    // from arguments; status is the service's DRAFT default — publishing is
    // form_publish's job, because only that path snapshots a revision.
    const created = (await withFormRules(() =>
      ClassmojiService.form.create({
        classroomId,
        title: args.title,
        access: args.access,
        createdBy: ctx.viewer.userId,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.responses_per_person !== undefined
          ? { responses_per_person: args.responses_per_person }
          : {}),
        // Passing the key at all triggers validation, so an absent field list
        // must stay absent rather than become `undefined`.
        ...(args.fields !== undefined ? { fields: args.fields } : {}),
      })
    )) as FormRow;

    await writeAudit(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: created.id,
      action: 'CREATE',
      // Same act, same name as the New Form drawer's own audit row.
      data: {
        tool: 'forms.new.create',
        via: VIA_MCP,
        mcp_tool: 'form_create',
        title: created.title,
        slug: created.slug,
        access: created.access,
        responses_per_person: created.responses_per_person,
      },
    });

    return ok({
      success: true,
      form: formSummary(created, ctx),
      // The normalized definition the contract produced (ids minted), straight
      // off the stored row — this is what form_update would edit next.
      draft_definition: created.draft_fields ?? null,
    });
  },
};

// ─── form_update ────────────────────────────────────────────────────────────

/**
 * The subset of `form.service`'s update input these tools may write, in the
 * service's own vocabulary. Declaring it explicitly is what makes "never
 * forward caller args" checkable: an argument reaches the service only by being
 * copied into one of these named keys. `slug` is absent by design — it is the
 * form's public address, set once at create.
 */
interface FormServiceUpdate {
  title?: string;
  description?: string | null;
  access?: 'PUBLIC' | 'CLASSROOM';
  response_cap?: number | null;
  closes_at?: Date | null;
  responses_per_person?: 'ONE' | 'REPLACE' | 'MANY';
  save_partials?: boolean;
  confirmation_email?: boolean;
  fields?: unknown;
}

interface FormUpdateArgs {
  classroom: string;
  form_id: string;
  title?: string;
  description?: string | null;
  access?: 'PUBLIC' | 'CLASSROOM';
  response_cap?: number | null;
  closes_at?: string | null;
  responses_per_person?: 'ONE' | 'REPLACE' | 'MANY';
  save_partials?: boolean;
  confirmation_email?: boolean;
  fields?: unknown;
}

export const formUpdateTool: ToolDefinition<FormUpdateArgs> = {
  name: 'form_update',
  annotations: { destructive: false, openWorld: false },
  title: 'Update a form',
  description:
    'Updates a form’s settings and, while it is a DRAFT, its field list. Staff only (owner or ' +
    'teacher); requires a Pro subscription. Provide at least one field. Three rules the service ' +
    'enforces: the FIELD LIST may only be edited in DRAFT (on a published form, take it back to ' +
    'DRAFT with form_publish action "draft", edit, then publish again — that is the new-version ' +
    'flow, and it creates revision N+1 rather than rewriting the one people already answered); ' +
    '`access` is FROZEN once the form has been published even once — coming back to DRAFT does ' +
    'not reopen it, since the published revision still holds the roster it was built with; and ' +
    'the slug is immutable, so it cannot be ' +
    'set here at all. Editing the draft field list does NOT change what fillers see until you ' +
    'publish. responses_per_person has rules of its own (see the field); it replaced ' +
    'allow_multiple, which is no longer accepted (true = REPLACE, false = ONE).',
  scope: 'write',
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    title: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Form title (the slug does not follow it)'),
    description: z
      .string()
      .max(5000)
      .nullable()
      .optional()
      .describe(
        'Intro text respondents read under the title, and students on the close-date ' +
          'calendar entry (not a note for staff). Editable on a published form without a new ' +
          'version; null clears it'
      ),
    access: accessArg.optional(),
    response_cap: z
      .number()
      .int()
      .min(1)
      .nullable()
      .optional()
      .describe('Maximum verified responses; null = uncapped'),
    closes_at: isoDateTime()
      .nullable()
      .optional()
      .describe('When the form stops accepting responses (ISO 8601); null clears it'),
    responses_per_person: responsesPerPersonArg.optional(),
    save_partials: z
      .boolean()
      .optional()
      .describe('Autosave anonymous partial responses server-side (shows an on-form disclosure)'),
    confirmation_email: z
      .boolean()
      .optional()
      .describe('Email the filler a confirmation on submit'),
    fields: fieldsArg.optional(),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);

    // Explicit field-by-field mapping: nothing the caller sends is forwarded
    // wholesale, and `fields` is handed straight to the contract, unread.
    const updates: FormServiceUpdate = {};
    const changed: string[] = [];
    const set = <K extends keyof FormServiceUpdate>(
      field: string,
      key: K,
      value: FormServiceUpdate[K] | undefined
    ) => {
      if (value === undefined) return;
      updates[key] = value;
      changed.push(field);
    };
    set('title', 'title', args.title);
    set('description', 'description', args.description);
    set('access', 'access', args.access);
    set('response_cap', 'response_cap', args.response_cap);
    set('responses_per_person', 'responses_per_person', args.responses_per_person);
    set('save_partials', 'save_partials', args.save_partials);
    set('confirmation_email', 'confirmation_email', args.confirmation_email);
    if (args.closes_at !== undefined) {
      set('closes_at', 'closes_at', args.closes_at === null ? null : new Date(args.closes_at));
    }
    if (args.fields !== undefined) {
      updates.fields = args.fields;
      changed.push('fields');
    }

    if (changed.length === 0) {
      throw new ToolError('invalid_params', 'Provide at least one field to update');
    }

    // S1 before any write.
    const form = await loadFormInClassroom(args.form_id, ctx);

    const updated = (await withFormRules(() =>
      ClassmojiService.form.update(form.id, updates)
    )) as FormRow;

    await writeAudit(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: form.id,
      action: 'UPDATE',
      // The builder splits the same two acts this way: a field-list save and a
      // settings save are different rows on the web, so they are here too.
      data: {
        tool: changed.includes('fields') ? 'forms.builder.save-fields' : 'forms.builder.save-meta',
        via: VIA_MCP,
        mcp_tool: 'form_update',
        slug: form.slug,
        fields: changed,
        // The new value when it changed: a switch to or from MANY becomes
        // one-way once anyone responds, so the row says which way it went.
        ...(updated.responses_per_person !== undefined &&
        updated.responses_per_person !== form.responses_per_person
          ? { responses_per_person: updated.responses_per_person }
          : {}),
      },
    });

    return ok({
      success: true,
      form: formSummary(updated, ctx),
      draft_definition: updated.draft_fields ?? null,
    });
  },
};

// ─── form_publish ───────────────────────────────────────────────────────────

interface FormPublishArgs {
  classroom: string;
  form_id: string;
  action?: 'publish' | 'close' | 'reopen' | 'draft';
}

export const formPublishTool: ToolDefinition<FormPublishArgs> = {
  name: 'form_publish',
  // Publishing/closing/reopening removes nothing and touches no external system.
  // NOT idempotent: `publish` snapshots a NEW revision on every call.
  annotations: { destructive: false, idempotent: false, openWorld: false },
  title: 'Publish, close or reopen a form',
  description:
    'Moves a form through its lifecycle. Staff only (owner or teacher); requires a Pro ' +
    'subscription. action:\n' +
    '• "publish" (default) — validates the draft field list, freezes roster-sourced options ' +
    'against the live roster, snapshots it as a NEW immutable revision, and sets the form OPEN. ' +
    'Calling it again publishes another revision; responses stay attached to the revision they ' +
    'were filled against. Re-publishing is also how you pick up students who enrolled since.\n' +
    '• "close" — stop accepting responses. Nothing collected is touched.\n' +
    '• "reopen" — accept responses again. Refused on a form that was never published.\n' +
    '• "draft" — take the form down for editing. This is the first step of the new-version flow: ' +
    'draft → form_update with new fields → publish.',
  scope: 'write',
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    action: z
      .enum(['publish', 'close', 'reopen', 'draft'])
      .optional()
      .describe('Default "publish". See the description for what each does'),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const form = await loadFormInClassroom(args.form_id, ctx);
    const action = args.action ?? 'publish';

    if (action !== 'publish') {
      // close/reopen/draft are pure status moves. `reopen` refuses a form with
      // no revision (the service's one guard), which is the honest error: an
      // OPEN form with nothing to render would fail every submission instead.
      const updated = (await withFormRules(() => {
        if (action === 'close') return ClassmojiService.form.close(form.id);
        if (action === 'reopen') return ClassmojiService.form.reopen(form.id);
        return ClassmojiService.form.quickUpdate(form.id, { status: 'DRAFT' });
      })) as FormRow;

      await writeAudit(ctx, {
        resource_type: FORMS_RESOURCE,
        resource_id: form.id,
        action: 'UPDATE',
        // Same act as the admin list's tri-state Draft/Open/Closed select.
        data: {
          tool: 'forms.list.update-status',
          via: VIA_MCP,
          mcp_tool: 'form_publish',
          form_action: action,
          previous_status: form.status,
          status: updated.status,
        },
      });

      return ok({
        success: true,
        form: formSummary(updated, ctx),
        previous_status: form.status,
      });
    }

    const { form: published, revision } = (await withFormRules(() =>
      ClassmojiService.form.publish(form.id)
    )) as { form: FormRow; revision: { id: string; version: number; fields: unknown } };

    await writeAudit(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: form.id,
      action: 'UPDATE',
      data: {
        tool: 'forms.builder.publish',
        via: VIA_MCP,
        mcp_tool: 'form_publish',
        form_action: 'publish',
        previous_status: form.status,
        version: revision.version,
      },
    });

    return ok({
      success: true,
      form: formSummary(published, ctx),
      previous_status: form.status,
      revision: { id: revision.id, version: revision.version },
      // The published envelope as stored, roster-sourced options materialized.
      definition: revision.fields ?? null,
    });
  },
};

// ─── form_delete ────────────────────────────────────────────────────────────

interface FormDeleteArgs {
  classroom: string;
  form_id: string;
  confirm: true;
}

export const formDeleteTool: ToolDefinition<FormDeleteArgs> = {
  name: 'form_delete',
  // Cascade-deletes every revision, response and magic token → destructive,
  // confirm-gated by the schema.
  annotations: { destructive: true, openWorld: false },
  title: 'Delete a form',
  description:
    'Permanently deletes a form. Staff only (owner or teacher), destructive, requires ' +
    'confirm:true; requires a Pro subscription. THIS CANNOT BE UNDONE and cascades: every ' +
    'revision, every response — including applicant names, emails, answers and the staff triage ' +
    'notes — and every outstanding magic link is deleted with it. To stop collecting responses ' +
    'without destroying what was collected, use form_publish with action "close".',
  scope: 'write',
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    confirm: z
      .literal(true)
      .describe('Must be true — acknowledges that every response and its PII is deleted too'),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const form = await loadFormInClassroom(args.form_id, ctx);

    // Blast radius for the audit trail. Counted, never echoed as rows.
    const responses = (await ClassmojiService.formResponse.listByFormId(form.id)) as ResponseRow[];
    const responsesDeleted = responses.length;

    await withFormRules(() => ClassmojiService.form.deleteForm(form.id));

    await writeAudit(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: form.id,
      action: 'DELETE',
      data: {
        tool: 'forms.list.delete',
        via: VIA_MCP,
        mcp_tool: 'form_delete',
        title: form.title,
        slug: form.slug,
        responses_deleted: responsesDeleted,
      },
    });

    return ok({
      success: true,
      deleted_form_id: form.id,
      title: form.title,
      slug: form.slug,
      responses_deleted: responsesDeleted,
    });
  },
};

// ─── list_form_responses ────────────────────────────────────────────────────

const submissionStateArg = z
  .enum(['DRAFT', 'PENDING_VERIFICATION', 'SUBMITTED'])
  .describe(
    'SUBMITTED = a real response. PENDING_VERIFICATION = a public fill awaiting its magic-link ' +
      'click. DRAFT = a saved partial that was never submitted.'
  );

const includeIdentityAnswersArg = z
  .boolean()
  .optional()
  .describe(
    'Default false: answers to identity questions (fields with identity_question: true) are ' +
      'left out and their field ids listed in hidden_identity_field_ids. true includes this ' +
      'response’s answers to them, and the audit row records it. Set it only when the user ' +
      'asks for this person’s answers.'
  );

interface ListFormResponsesArgs {
  classroom: string;
  form_id: string;
  submission_state?: 'DRAFT' | 'PENDING_VERIFICATION' | 'SUBMITTED';
  staff_status?: string | null;
  search?: string;
  limit?: number;
  offset?: number;
}

export const listFormResponsesTool: ToolDefinition<ListFormResponsesArgs> = {
  name: 'list_form_responses',
  title: 'List form responses',
  description:
    'The staff view of a form’s responses, oldest first (the order a waitlist is worked). Staff ' +
    'only (owner or teacher); requires a Pro subscription.\n' +
    'CONTAINS PERSONAL DATA: respondent names, email addresses and everything they wrote, plus ' +
    'the staff-only triage label and note that the respondent never sees. Handle accordingly — ' +
    'do not repeat it into anywhere it does not belong, and every call is audit-logged.\n' +
    'Answers key on FIELD IDS, so the current revision’s definition is returned alongside; join ' +
    'them to read an answer. Filterable by submission_state, staff_status (pass null for ' +
    '"unlabelled") and a name/email search. On a form whose responses_per_person is MANY one ' +
    'person can have several rows, each its own response.\n' +
    'Answers to identity questions are always left out (their field ids are in ' +
    'hidden_identity_field_ids); form_response_get can include them for one response.',
  scope: 'read',
  annotations: { openWorld: false },
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    submission_state: submissionStateArg.optional(),
    staff_status: z
      .string()
      .nullable()
      .optional()
      .describe('Exact triage label to filter by; null matches responses with no label'),
    search: z.string().max(200).optional().describe('Substring match on respondent name or email'),
    limit: z.number().int().min(1).max(200).optional().describe('Page size (default 50, max 200)'),
    offset: z.number().int().min(0).optional().describe('Rows to skip, for paging'),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const form = await loadFormInClassroom(args.form_id, ctx);

    // Always masked: this tool has no include flag.
    const identityIds = await identityMask(form);
    const identity = identityDisclosure(identityIds, false);

    const take = args.limit ?? 50;
    const filters = {
      ...(args.submission_state !== undefined ? { submissionState: args.submission_state } : {}),
      ...(args.staff_status !== undefined ? { staffStatus: args.staff_status } : {}),
    };
    let rows: ResponseRow[];
    let names: Map<string, string | null>;
    if (args.search !== undefined && identityIds.size > 0) {
      // A stored name can be an identity answer (see `responseNames`), so the
      // search reads the names this tool returns, then pages, in the service's
      // order and with its case-insensitive substring rule.
      const all = (await ClassmojiService.formResponse.listByFormId(
        form.id,
        filters
      )) as ResponseRow[];
      names = await namesFor(all, identityIds);
      const needle = args.search.toLowerCase();
      const offset = args.offset ?? 0;
      rows = all
        .filter(
          row =>
            (names.get(row.id) ?? '').toLowerCase().includes(needle) ||
            row.email.toLowerCase().includes(needle)
        )
        .slice(offset, offset + take);
    } else {
      rows = (await ClassmojiService.formResponse.listByFormId(form.id, {
        ...filters,
        ...(args.search !== undefined ? { search: args.search } : {}),
        take,
        ...(args.offset !== undefined ? { skip: args.offset } : {}),
      })) as ResponseRow[];
      names = await namesFor(rows, identityIds);
    }

    const [definition, labels] = await Promise.all([
      currentDefinition(form),
      ClassmojiService.formResponse.statusLabelSuggestions(form.id) as Promise<
        Array<{ label: string; count: number }>
      >,
    ]);

    // Reading other people's submissions is itself an act worth recording —
    // the same reason the web's responses loader audits its own VIEW.
    await writeAuditOrFail(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: form.id,
      action: 'VIEW',
      data: {
        tool: 'forms.responses.view',
        via: VIA_MCP,
        mcp_tool: 'list_form_responses',
        form_id: form.id,
        form_slug: form.slug,
        count: rows.length,
        filters: {
          submission_state: args.submission_state ?? null,
          staff_status: args.staff_status === undefined ? undefined : args.staff_status,
          search: args.search ?? null,
        },
        ...identity.audit,
      },
    });

    return ok({
      form: formSummary(form, ctx),
      definition,
      staff_status_labels: labels,
      responses: rows.map(row => responseSummary(row, { hidden: identity.hidden, names })),
      ...identity.payload,
      returned: rows.length,
      limit: take,
      offset: args.offset ?? 0,
    });
  },
};

// ─── form_response_get ──────────────────────────────────────────────────────

interface FormResponseGetArgs {
  classroom: string;
  form_id: string;
  response_id: string;
  include_identity_answers?: boolean;
}

export const formResponseGetTool: ToolDefinition<FormResponseGetArgs> = {
  name: 'form_response_get',
  title: 'Get one form response',
  description:
    'One response in full: the respondent’s identity, every answer, the staff-only triage label ' +
    'and note, and — for peer-review forms — the resolved_context snapshot naming the teammates ' +
    'the repeat-group answers are keyed by. Staff only (owner or teacher); requires a Pro ' +
    'subscription.\n' +
    'CONTAINS PERSONAL DATA, and the call is audit-logged. The current revision’s definition is ' +
    'returned alongside so field ids in the answers can be read as questions. Answers to ' +
    'identity questions are left out unless include_identity_answers is true.',
  scope: 'read',
  annotations: { openWorld: false },
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    response_id: uuidString().describe('Response id, from list_form_responses'),
    include_identity_answers: includeIdentityAnswersArg,
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);
    const form = await loadFormInClassroom(args.form_id, ctx);
    const row = await loadResponseInForm(form.id, args.response_id);

    const [definition, identityIds] = await Promise.all([
      currentDefinition(form),
      identityMask(form),
    ]);
    const identity = identityDisclosure(identityIds, args.include_identity_answers);
    const names = await namesFor([row], identityIds);

    await writeAuditOrFail(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: row.id,
      action: 'VIEW',
      data: {
        tool: 'forms.responses.view',
        via: VIA_MCP,
        mcp_tool: 'form_response_get',
        form_id: form.id,
        form_slug: form.slug,
        response_id: row.id,
        // The response id as the value: which response was revealed.
        ...(identity.revealed ? { value: row.id } : {}),
        ...identity.audit,
      },
    });

    return ok({
      form: formSummary(form, ctx),
      definition,
      response: responseSummary(row, { hidden: identity.hidden, names }),
      ...identity.payload,
    });
  },
};

// ─── form_response_create ───────────────────────────────────────────────────

/**
 * Rows one call may carry.
 *
 * The literal, not the import: `CREATE_RESPONSES_MAX` is exported by
 * `formResponse.service` but not re-exported by the `@classmoji/services`
 * barrel, and reaching it through `ClassmojiService.formResponse` at module
 * scope would make this schema depend on a service namespace being present
 * before any handler runs. The service asserts the same bound itself and throws
 * FORM_BATCH_INVALID, so the two cannot silently disagree in the dangerous
 * direction — this one only ever refuses earlier.
 */
const CREATE_RESPONSES_MAX = 200;

/** 2 MB across the whole batch; the contract's own per-response limit is 256 KiB. */
const CREATE_RESPONSES_MAX_BYTES = 2 * 1024 * 1024;

/**
 * The report `formResponse.createResponses` returns, mirrored locally.
 *
 * Declared here rather than imported for the same reason `FormRow` and
 * `ResponseRow` are: the barrel exports `ClassmojiService`, not the service
 * modules' types. It is what the service hands back — NOT what this tool
 * returns. The payload is rebuilt from it key by key below, on the same
 * allow-list rule every other payload in this file follows.
 */
interface CreateResponsesReport {
  outcome: 'dry_run' | 'committed' | 'rejected';
  revision_id: string;
  counts: { would_create: number; created: number; duplicate: number; invalid: number };
  rows: Array<{
    input_index: number;
    email: string;
    disposition: 'would_create' | 'created' | 'duplicate' | 'invalid';
    response_id?: string;
    existing_state?: string;
    issues?: Array<{
      code: string;
      field_id?: string;
      label?: string;
      path: string;
      message: string;
    }>;
  }>;
}

interface FormResponseCreateArgs {
  classroom: string;
  form_id: string;
  revision_id?: string;
  responses: Array<{
    email: string;
    name?: string;
    answers: Record<string, unknown>;
    submitted_at?: string;
    staff_status?: string;
    staff_note?: string;
  }>;
  dry_run?: boolean;
}

export const formResponseCreateTool: ToolDefinition<FormResponseCreateArgs> = {
  name: 'form_response_create',
  // destructive false: nothing is ever overwritten — an existing row for the same
  // email is reported, not replaced. idempotent true: the same batch twice creates
  // nothing the second time. openWorld false: no mail, nothing leaves the DB.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Add responses to a form',
  // Kept SHORT on purpose. A tool description over ~2 KB is dropped by the
  // claude.ai connector — on 2026-09-10 this one shipped at 2,051 bytes and the
  // tool simply never appeared in the client's list while its nine siblings
  // loaded. Per-field detail belongs in the schema's `.describe()` strings, not
  // here; forms.test.ts holds the byte guard.
  description:
    'Creates one or many responses on a PUBLIC form as if each respondent filled it in. ' +
    'Staff only (owner or teacher); requires Pro. ' +
    "Answers are validated by the fill page's contract: required fields required, values " +
    'contract-shaped (numbers, booleans, option ids); ids from form_get. ' +
    'No email, no magic link. ' +
    'An address already on the form is never overwritten: it returns as a duplicate with its ' +
    'state. Two rows sharing an address in one call reject the batch. ' +
    'All or nothing; run with dry_run first. ' +
    'Respects response_cap for the batch (raise it with form_update). ' +
    'Allowed on OPEN and CLOSED forms; refused on DRAFT and CLASSROOM-access. ' +
    'Created rows record the staff user as added_by and are stamped verified: no courtesy ' +
    'verification email if that address is later typed into the open form (they can still ' +
    'submit and get a link). ' +
    'No undo tool: remove rows one at a time in the web responses view.',
  scope: 'write',
  roles: FORMS_STAFF,
  // One call can write up to two hundred rows and holds the form's row lock the
  // whole time — every public submitter queues behind it — so the default
  // 20-burst / 30-per-minute bucket is far more than this tool should be
  // allowed. 10 burst / 6 per minute still leaves room for the intended
  // dry-run → fix → dry-run → commit loop.
  rateLimit: { capacity: 10, refillPerSecond: 0.1 },
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    revision_id: uuidString()
      .optional()
      .describe(
        'From form_get. When given, the form must still be on this revision or the call fails ' +
          'with FORM_REVISION_STALE. Pass it on a commit that follows a dry run.'
      ),
    responses: z
      .array(
        z.strictObject({
          email: z
            .string()
            .email()
            .describe('Respondent email; the identity key. One response per email per form.'),
          name: z.string().min(1).max(200).optional(),
          // An OBJECT keyed by field id — the contract owns the values, so they
          // stay `unknown`. Typed here rather than left wholly unknown so that
          // a row with no `answers` at all is a schema error the caller sees
          // immediately, instead of a batch the service has to reject row by row.
          answers: z
            .record(z.string(), z.unknown())
            .describe(
              'Keyed by field id from form_get, contract-shaped: real numbers, real booleans, ' +
                'option ids not labels. Validated exactly as the fill page validates.'
            ),
          submitted_at: isoDateTime()
            .optional()
            .describe(
              'ISO 8601 date-time, with Z or an offset. Orders the responses list. Defaults to ' +
                'now. Future timestamps are rejected.'
            ),
          staff_status: z.string().max(200).optional(),
          staff_note: z.string().max(5000).optional(),
        })
      )
      .min(1)
      .max(CREATE_RESPONSES_MAX)
      .describe('One to 200 responses. A single response is a batch of one.'),
    dry_run: z
      .boolean()
      .optional()
      .describe('Validate every row, check duplicates and the cap, write nothing. Run this first.'),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);

    // The aggregate cap. The raw zod shape the registry hands the SDK cannot
    // carry a cross-field rule, so it is applied in-handler (the same place
    // staff_add applies its OWNER-only confirm rule) — and before the form is
    // read, so an oversized payload costs one measurement, not a query.
    //
    // BYTES, not string length: a name in Chinese or an emoji in an answer is
    // several bytes per character, and the thing being capped is what goes
    // over the wire and into the column. `formContract.answersByteSize` sizes
    // the per-response limit exactly this way.
    if (
      new TextEncoder().encode(JSON.stringify(args.responses)).length > CREATE_RESPONSES_MAX_BYTES
    ) {
      throw new ToolError('invalid_params', 'Payload exceeds 2 MB');
    }

    // S1 first: `formResponse.service` carries no authorization by documented
    // design, so the form id it is handed has to be one this classroom owns.
    const form = await loadFormInClassroom(args.form_id, ctx);
    const classroom = requireClassroomCtx(ctx);

    // Field by field, in the service's own vocabulary — no caller argument is
    // ever forwarded as an object. `addedBy` and the audit's actor come from
    // the authorized context, never from input.
    const report = (await withFormRules(() =>
      ClassmojiService.formResponse.createResponses({
        formId: form.id,
        revisionId: args.revision_id,
        responses: args.responses.map(row => ({
          email: row.email,
          name: row.name ?? null,
          answers: row.answers,
          submittedAt: row.submitted_at ?? null,
          staffStatus: row.staff_status ?? null,
          staffNote: row.staff_note ?? null,
        })),
        dryRun: args.dry_run ?? false,
        addedBy: ctx.viewer.userId,
        // The CREATE row is written INSIDE the service's transaction — up to
        // two hundred responses commit with their audit or not at all — so
        // this tool does NOT call writeAudit for it. Passed on every call,
        // dry runs included: the parameter is required (there is no unaudited
        // batch), and the service writes the row only when it actually created
        // something. The names are the web's `forms.*` vocabulary, tagged
        // `via: 'mcp'`, exactly as every other tool here.
        audit: {
          user_id: ctx.viewer.userId,
          classroom_id: classroom.classroomId,
          role: classroom.role,
          // The service writes this row inside its own transaction, not
          // through writeAudit: the client and View as are named here.
          data: withImpersonator(
            {
              tool: 'forms.responses.create',
              via: VIA_MCP,
              client_id: ctx.viewer.clientId,
              mcp_tool: 'form_response_create',
              form_slug: form.slug,
            },
            ctx.viewer.impersonatedBy
          ),
        },
      })
    )) as CreateResponsesReport;

    /**
     * The call that wrote nothing is still a READ, and reads of other people's
     * submissions are recorded here — the same doctrine behind the VIEW audits
     * on list_form_responses and form_response_get.
     *
     * A dry run answers, for every address the caller supplies, "is this person
     * already on the form, and in what state" — with the existing row's id. That
     * is per-address membership in an applicant list, obtainable in one call for
     * two hundred addresses, and it would otherwise leave no trace at all. A
     * commit that created nothing (every address already present) discloses
     * exactly the same thing, and the service deliberately writes no CREATE row
     * for it, so this is the only record it gets.
     *
     * Counts and ids ONLY — never the addresses themselves. The audit log is not
     * the place to make a second copy of the list.
     *
     * A `rejected` outcome is not audited: it returns before any database
     * lookup, so it reveals nothing about who is on the form.
     */
    const dryRun = report.outcome === 'dry_run';
    if (dryRun || (report.outcome === 'committed' && report.counts.created === 0)) {
      await writeAuditOrFail(ctx, {
        resource_type: FORMS_RESOURCE,
        resource_id: form.id,
        action: 'VIEW',
        data: {
          tool: 'forms.responses.create',
          via: VIA_MCP,
          mcp_tool: 'form_response_create',
          form_slug: form.slug,
          dry_run: dryRun,
          counts: report.counts,
        },
      });
    }

    // Built key by key, like every other payload in this file, and NOT spread
    // from the report. The service's return value is a DTO today, but "it is
    // safe to spread because of what it currently contains" is exactly the
    // assumption this module's allow-list rule exists to refuse: a debugging
    // field added to the service's row — a normalized address, a trace id —
    // would otherwise ship to clients the moment it was added, with nothing
    // here changing to say so.
    return ok({
      success: report.outcome !== 'rejected',
      outcome: report.outcome,
      revision_id: report.revision_id,
      counts: {
        would_create: report.counts.would_create,
        created: report.counts.created,
        duplicate: report.counts.duplicate,
        invalid: report.counts.invalid,
      },
      rows: report.rows.map(row => ({
        input_index: row.input_index,
        email: row.email,
        disposition: row.disposition,
        ...(row.response_id !== undefined ? { response_id: row.response_id } : {}),
        ...(row.existing_state !== undefined ? { existing_state: row.existing_state } : {}),
        ...(row.issues
          ? {
              issues: row.issues.map(issue => ({
                code: issue.code,
                field_id: issue.field_id,
                label: issue.label,
                path: issue.path,
                message: issue.message,
              })),
            }
          : {}),
      })),
    });
  },
};

// ─── form_response_update ───────────────────────────────────────────────────

interface FormResponseUpdateArgs {
  classroom: string;
  form_id: string;
  response_id: string;
  staff_status?: string | null;
  staff_note?: string | null;
}

export const formResponseUpdateTool: ToolDefinition<FormResponseUpdateArgs> = {
  name: 'form_response_update',
  // Writes two staff-only columns; nothing is removed. Setting the same values
  // again changes nothing → idempotent.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Set a response’s staff status or note',
  description:
    'Sets the staff-only triage label and/or note on one response — the workflow columns that ' +
    'replace a spreadsheet Status property ("responded to", "on roster", "declined": free text, ' +
    'no fixed vocabulary). Staff only (owner or teacher); requires a Pro subscription. NEITHER ' +
    'IS EVER VISIBLE TO THE RESPONDENT, on any surface. This tool NEVER touches the submitted ' +
    'answers — those are the respondent’s record. Pass null (or an empty/whitespace string) to ' +
    'clear a field; omit it to leave it alone. To act on a response — adding a waitlist ' +
    'applicant to the roster, say — use roster_add_student and then label the response here. ' +
    'The returned row never includes answers to identity questions.',
  scope: 'write',
  roles: FORMS_STAFF,
  inputSchema: {
    classroom: classroomArg,
    form_id: formIdArg,
    response_id: uuidString().describe('Response id, from list_form_responses'),
    staff_status: z
      .string()
      .max(200)
      .nullable()
      .optional()
      .describe('Free-text triage label; null or blank clears it'),
    staff_note: z
      .string()
      .max(5000)
      .nullable()
      .optional()
      .describe('Free-text staff note living with the submission; null or blank clears it'),
  },
  handler: async (args, ctx) => {
    await assertFormsSurfaceEnabled(ctx);

    if (args.staff_status === undefined && args.staff_note === undefined) {
      throw new ToolError('invalid_params', 'Provide staff_status and/or staff_note');
    }

    // S1, then the response is narrowed to THIS form before the unauthorized
    // service function is handed its id.
    const form = await loadFormInClassroom(args.form_id, ctx);
    const row = await loadResponseInForm(form.id, args.response_id);

    // The returned row is always masked (this tool has no include flag). The
    // mask is computed before the write, so a definition it can't read refuses
    // the call instead of writing and then failing.
    const identityIds = await identityMask(form);
    const identity = identityDisclosure(identityIds, false);

    // Only the two staff columns are ever passed; `answers` has no route here.
    // The service applies the trim-to-null rule the inline editors rely on.
    const updated = (await ClassmojiService.formResponse.updateStaff({
      responseId: row.id,
      ...(args.staff_status !== undefined ? { staff_status: args.staff_status } : {}),
      ...(args.staff_note !== undefined ? { staff_note: args.staff_note } : {}),
    })) as ResponseRow;

    await writeAudit(ctx, {
      resource_type: FORMS_RESOURCE,
      resource_id: row.id,
      action: 'UPDATE',
      data: {
        tool: 'forms.responses.staff_update',
        via: VIA_MCP,
        mcp_tool: 'form_response_update',
        form_id: form.id,
        form_slug: form.slug,
        fields: [
          ...(args.staff_status !== undefined ? ['staff_status'] : []),
          ...(args.staff_note !== undefined ? ['staff_note'] : []),
        ],
      },
    });

    return ok({
      success: true,
      response: responseSummary(updated, {
        hidden: identity.hidden,
        names: await namesFor([updated], identityIds),
      }),
      ...identity.payload,
    });
  },
};
