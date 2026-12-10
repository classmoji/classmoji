/**
 * The class lexicon over MCP: a classroom's terms, each with a short
 * definition, and each member's own "Know it" ticks.
 *
 *   - `lexicon_list` (any member, read): the terms as the caller sees them.
 *   - `lexicon_term_create` / `_update` / `_delete` (the accepted teaching
 *     team, write).
 *   - `lexicon_know_set` (any accepted member, write, reader state): tick or
 *     untick "Know it" for the caller.
 *
 * ── Who may do what ───────────────────────────────────────────────────────
 * One rule, `ClassmojiService.lexicon.lexiconViewer`, never
 * `ctx.classroom.role`: the registry's membership lookup does not filter on
 * `has_accepted_invite`, so a pending invitee passes the registry.
 *   - `canRead` (any member, pending invites included): every term.
 *   - `canWrite` (accepted OWNER, TEACHER, ASSISTANT): creates, edits,
 *     deletes. A pending teaching-team invite is refused (`role`).
 *   - `canKnow` (accepted, any role): ticks "Know it". A pending invite is
 *     refused (`role`).
 * A refusal the lexicon rule decides is recorded as the role that rule read
 * (`refusalRole`): the caller's accepted role, or for a caller with none,
 * their pending one; never a pending higher invite the registry picked. A
 * View as refusal and the registry's own LOCKED gate carry the registry's
 * role.
 * The read passes the token's role ceiling (Ask Moji opened as a lower role),
 * so the module, pages and drafts it shows are that view's.
 *
 * ── Classroom status ──────────────────────────────────────────────────────
 * The term writes follow the mutation rule: a LOCKED classroom is read-only
 * for non-owners. The registry's gate reads the registry's role, which may be
 * a pending OWNER invite, so the handlers run the same gate again with the
 * caller's ACCEPTED role. `lexicon_know_set` is a `readerState` write (the
 * caller's own progress, allowed in a LOCKED classroom, like
 * page_section_check).
 *
 * ── Scoping ───────────────────────────────────────────────────────────────
 * Every service call names the classroom the registry resolved; the service
 * answers NOT_FOUND for a term of another classroom, marked `otherClassroom`,
 * which the tool reads only to record it as `other_classroom`: a missing term
 * and another classroom's answer the same. `lexicon_term_delete` gets no
 * error to read (the service answers `deleted: false`), so it tells the two
 * apart with one id-only read on that refusal (`refuseUnknownTerm`). A module
 * or related term of another classroom given to a create or update is
 * answered as an id that exists nowhere (`INVALID_TERM`), recorded the same
 * way.
 *
 * ── Audit ─────────────────────────────────────────────────────────────────
 * The lexicon service writes each change's row (resource LEXICON, ids, counts
 * and lengths; never the definition) for the actor the tool passes: the
 * caller as their ACCEPTED role. A call that changed nothing writes none.
 * `lexicon_list` is course content and the caller's own ticks, and writes no
 * row, except under View as: when the list carries the viewed user's ticks,
 * one VIEW row (as the page reader's View as load writes).
 *
 * View as: every write is refused for a token minted while a platform admin
 * views as the user (`refuseViewAs`: `IMPERSONATED`, recorded
 * `impersonating`). Such a token is Ask Moji's and read-only, and better-auth
 * issues no `write` token then (`packages/auth/src/appConnectionGuard.ts`);
 * the handlers refuse it too.
 */

import { z } from 'zod';
import getPrisma from '@classmoji/database';
import type { Role } from '@classmoji/database/client';
import { ClassmojiService } from '@classmoji/services';
import { LEXICON_LIMITS } from '@classmoji/utils';
import { uuidString } from '@classmoji/utils/zod-formats';
import { assertMutationAllowed } from '../authz/pure.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { MEMBER } from '../resources/shape.ts';
import {
  TEACHING_TEAM,
  assertRowInClassroom,
  foreignNotFound,
  noteServiceAudit,
  ok,
  refuseViewAs,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  writeAudit,
} from './shared.ts';

type LexiconViewer = Awaited<ReturnType<typeof ClassmojiService.lexicon.lexiconViewer>>;
type LexiconTermView = Awaited<
  ReturnType<typeof ClassmojiService.lexicon.listTerms>
>['terms'][number];

// ─── Shared pieces ──────────────────────────────────────────────────────────

const classroomArg = () => z.string().describe("Classroom reference as 'org/slug'");
const termIdArg = () => uuidString().describe('Term id (from lexicon_list)');

/** The caller's lexicon rule in the bound classroom (one membership read). */
async function viewerFor(ctx: ToolContext): Promise<LexiconViewer> {
  const { classroomId } = requireClassroomCtx(ctx);
  return ClassmojiService.lexicon.lexiconViewer({
    userId: ctx.viewer.userId,
    classroomId,
    roleCeiling: ctx.viewer.roleCeiling ?? null,
  });
}

/** No write under View as (a token minted while a platform admin views as the user). */
const VIEW_AS_REFUSAL = 'The class lexicon is read-only while viewing as someone else';

/** `error`, a refusal, recorded as `role` (the role the lexicon rule read). */
function recordedAs(error: unknown, role: Role): unknown {
  if (error instanceof ToolError) error.refusalRole = role;
  return error;
}

/**
 * A caller whose lexicon role is only a pending invite: refused (`role`) and
 * recorded as the role the rule read, the accepted one or else the pending
 * one, never the registry's.
 */
function inviteNotAccepted(viewer: LexiconViewer, message: string): ToolError {
  return new ToolError('forbidden', message, 'INVITE_NOT_ACCEPTED', undefined, {
    refusal: 'role',
    refusalRole: viewer.acceptedRole ?? viewer.role ?? undefined,
  });
}

/**
 * The accepted teaching team only, and the mutation rule as their ACCEPTED
 * role. Returns that role, the one the audit row is written as; a refusal is
 * recorded as it too.
 */
function writerRole(viewer: LexiconViewer, ctx: ToolContext) {
  const classroom = requireClassroomCtx(ctx);
  const role = viewer.acceptedRole;
  if (!viewer.canWrite || !role) {
    throw inviteNotAccepted(
      viewer,
      'Only accepted members of the teaching team can change the class lexicon. ' +
        'Accept the invitation to this class first.'
    );
  }
  try {
    assertMutationAllowed({ status: classroom.status, role });
  } catch (error) {
    throw recordedAs(error, role);
  }
  return role;
}

/**
 * Refuse a term id `deleteTerm` did not delete in this classroom: the same
 * answer for a missing term and another classroom's, the second recorded as
 * `other_classroom`, as the caller's accepted `role` (one id-only read, on
 * this path only). Always throws.
 */
async function refuseUnknownTerm(termId: string, ctx: ToolContext, role: Role): Promise<never> {
  const row = await getPrisma().lexiconTerm.findUnique({
    where: { id: termId },
    select: { classroom_id: true },
  });
  try {
    assertRowInClassroom(row, row?.classroom_id, ctx, 'Term');
  } catch (error) {
    throw recordedAs(error, role);
  }
  // A term of this classroom the service did not find: answered as missing,
  // and not recorded (no other classroom is involved).
  throw scopedNotFound('Term');
}

/**
 * A lexicon service refusal as the tool's answer (a recorded one as the
 * caller's accepted `role`); anything else is rethrown.
 */
function lexiconError(error: unknown, role: Role): unknown {
  if (!ClassmojiService.lexicon.isLexiconError(error)) return error;
  switch (error.code) {
    case 'NOT_FOUND':
      // Another classroom's term answers exactly as a missing one, and is
      // recorded; a missing term is not.
      return error.otherClassroom
        ? recordedAs(foreignNotFound('Term'), role)
        : scopedNotFound('Term');
    case 'DUPLICATE_TERM':
      return new ToolError('invalid_params', error.message, 'DUPLICATE_TERM');
    case 'LIMIT':
      return new ToolError('invalid_params', error.message, 'LEXICON_FULL');
    default:
      // A module or related term of another classroom answers as an id that
      // exists nowhere, and is recorded.
      return new ToolError(
        'invalid_params',
        error.message,
        'INVALID_TERM',
        undefined,
        error.otherClassroom ? { refusal: 'other_classroom', refusalRole: role } : undefined
      );
  }
}

/** A term as a tool answers it. `known` only for a caller who may tick it. */
function presentTerm(view: LexiconTermView) {
  return {
    id: view.id,
    term: view.term,
    aliases: view.aliases,
    definition: view.definition,
    example: view.example,
    module: view.module,
    related: view.related,
    ...(view.known === null ? {} : { known: view.known }),
    pages: view.pages,
    updated_at: view.updatedAt,
  };
}

// The term's fields, as lexicon_term_create and lexicon_term_update take them.
const termText = () =>
  z.string().min(1).max(LEXICON_LIMITS.termMaxChars).describe('The term, as it reads on a page');
const aliasesArg = () =>
  z
    .array(z.string().max(LEXICON_LIMITS.aliasMaxChars))
    .max(LEXICON_LIMITS.maxAliases)
    .describe('Other names for the term (plurals, abbreviations); replaces the list');
const definitionArg = () =>
  z
    .string()
    .min(1)
    .max(LEXICON_LIMITS.definitionMaxChars)
    .describe('A short definition, plain text');
const exampleArg = () =>
  z
    .string()
    .max(LEXICON_LIMITS.exampleMaxChars)
    .nullable()
    .describe('A short code example, shown as written; null or "" clears it');
const moduleIdArg = () =>
  uuidString()
    .nullable()
    .describe('The module the term belongs to (from list_modules); null clears it');
const relatedIdsArg = () =>
  z
    .array(uuidString())
    .max(LEXICON_LIMITS.maxRelated)
    .describe('"See also": ids of other terms of this class, in order; replaces the list');

// ─── lexicon_list ───────────────────────────────────────────────────────────

interface ListArgs {
  classroom: string;
  q?: string;
  module?: string;
  limit?: number;
  offset?: number;
}

/** Terms one `lexicon_list` call returns unless it names a `limit`. */
const LIST_DEFAULT_LIMIT = 100;

export const lexiconListTool: ToolDefinition<ListArgs> = {
  name: 'lexicon_list',
  title: 'List the class lexicon',
  description:
    'Lists the class lexicon: its terms, A to Z, each with its other names (aliases), a short ' +
    'definition, an optional code example, its module, related terms ("see also") and the pages ' +
    'that mark it. `known` is your own "Know it" tick (accepted members only). `q` searches ' +
    "terms, other names and definitions; `module` keeps one module's terms. `total` counts " +
    `every match; \`limit\` (default ${LIST_DEFAULT_LIMIT}, max ` +
    `${LEXICON_LIMITS.maxTermsPerClassroom}) and \`offset\` page through them. Any member.`,
  scope: 'read',
  roles: MEMBER,
  inputSchema: {
    classroom: classroomArg(),
    q: z.string().max(200).optional().describe('Search text (plain, case-insensitive)'),
    module: uuidString().optional().describe('Module id (from list_modules)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LEXICON_LIMITS.maxTermsPerClassroom)
      .optional()
      .describe(
        `Terms to return (default ${LIST_DEFAULT_LIMIT}, max ${LEXICON_LIMITS.maxTermsPerClassroom})`
      ),
    offset: z.number().int().min(0).optional().describe('Terms to skip, for paging'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    const viewer = await viewerFor(ctx);
    const { total, terms } = await ClassmojiService.lexicon.listTerms({
      classroomId,
      viewer,
      userId: ctx.viewer.userId,
      q: args.q ?? null,
      moduleId: args.module ?? null,
      limit: args.limit ?? LIST_DEFAULT_LIMIT,
      offset: args.offset ?? 0,
    });
    // View as: the list carries the viewed user's own ticks (an accepted
    // member's), so the read is recorded, as their accepted role. Ids and
    // counts only, never the search text. A list without ticks writes none.
    if (ctx.viewer.impersonatedBy && viewer.canKnow && viewer.acceptedRole) {
      await writeAudit(ctx, {
        role: viewer.acceptedRole,
        resource_type: 'LEXICON',
        resource_id: classroomId,
        action: 'VIEW',
        data: {
          tool: 'lexicon_list',
          term_count: terms.length,
          ...(args.module ? { module_id: args.module } : {}),
        },
      });
    }
    return ok({ total, count: terms.length, terms: terms.map(presentTerm) });
  },
};

// ─── lexicon_term_create ────────────────────────────────────────────────────

interface CreateArgs {
  classroom: string;
  term: string;
  definition: string;
  aliases?: string[];
  example?: string | null;
  module_id?: string | null;
  related_ids?: string[];
}

export const lexiconTermCreateTool: ToolDefinition<CreateArgs> = {
  name: 'lexicon_term_create',
  title: 'Add a term to the class lexicon',
  annotations: { destructive: false, idempotent: false, openWorld: false },
  description:
    'Adds a term to the class lexicon. `term` and `definition` (plain text) are required; ' +
    '`aliases` are other names for it, `example` a short code example, `module_id` the module ' +
    'it belongs to, `related_ids` other terms of this class to show as "see also". A class ' +
    'has each term once, whatever its case. Accepted teaching team only (owner, teacher, ' +
    'assistant). Adding a term marks nothing on any page.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg(),
    term: termText(),
    definition: definitionArg(),
    aliases: aliasesArg().optional(),
    example: exampleArg().optional(),
    module_id: moduleIdArg().optional(),
    related_ids: relatedIdsArg().optional(),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_REFUSAL);
    const viewer = await viewerFor(ctx);
    const role = writerRole(viewer, ctx);
    try {
      // An omitted (undefined) field takes the service's default.
      const { audit, ...term } = await ClassmojiService.lexicon.createTerm({
        classroomId,
        input: {
          term: args.term,
          definition: args.definition,
          aliases: args.aliases,
          example: args.example,
          module_id: args.module_id,
          related_ids: args.related_ids,
        },
        actor: { ...serviceActor(ctx, 'lexicon_term_create'), role },
      });
      noteServiceAudit(ctx, audit);
      return ok({ term: presentTerm(term) });
    } catch (error) {
      throw lexiconError(error, role);
    }
  },
};

// ─── lexicon_term_update ────────────────────────────────────────────────────

interface UpdateArgs {
  classroom: string;
  term_id: string;
  term?: string;
  definition?: string;
  aliases?: string[];
  example?: string | null;
  module_id?: string | null;
  related_ids?: string[];
}

export const lexiconTermUpdateTool: ToolDefinition<UpdateArgs> = {
  name: 'lexicon_term_update',
  title: 'Edit a term of the class lexicon',
  // Sets fields to the values given (an edit, not a removal); the same call
  // again changes nothing.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  description:
    'Edits a term of the class lexicon: send only the fields to change. `aliases` and ' +
    '`related_ids` replace their lists; `example: null` and `module_id: null` clear them. ' +
    'Marks on pages keep pointing at the term, so a rename shows on every page that marks it. ' +
    'Accepted teaching team only (owner, teacher, assistant). `changed: false` when nothing ' +
    'differed.',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg(),
    term_id: termIdArg(),
    term: termText().optional(),
    definition: definitionArg().optional(),
    aliases: aliasesArg().optional(),
    example: exampleArg().optional(),
    module_id: moduleIdArg().optional(),
    related_ids: relatedIdsArg().optional(),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_REFUSAL);
    const viewer = await viewerFor(ctx);
    const role = writerRole(viewer, ctx);
    const termId = args.term_id;
    try {
      // An omitted (undefined) field keeps its value.
      const { term, changed, audit } = await ClassmojiService.lexicon.updateTerm({
        classroomId,
        termId,
        input: {
          term: args.term,
          definition: args.definition,
          aliases: args.aliases,
          example: args.example,
          module_id: args.module_id,
          related_ids: args.related_ids,
        },
        actor: { ...serviceActor(ctx, 'lexicon_term_update'), role },
      });
      noteServiceAudit(ctx, audit);
      return ok({ term: presentTerm(term), changed });
    } catch (error) {
      throw lexiconError(error, role);
    }
  },
};

// ─── lexicon_term_delete ────────────────────────────────────────────────────

interface DeleteArgs {
  classroom: string;
  term_id: string;
}

export const lexiconTermDeleteTool: ToolDefinition<DeleteArgs> = {
  name: 'lexicon_term_delete',
  title: 'Delete a term from the class lexicon',
  annotations: { destructive: true, idempotent: false, openWorld: false },
  description:
    'Deletes a term from the class lexicon, with every member\'s "Know it" tick on it. Pages ' +
    'that mark it keep the text, shown as plain text; `used_on_pages` says how many pages ' +
    'marked it. Cannot be undone, so confirm first. Accepted teaching team only (owner, ' +
    'teacher, assistant).',
  scope: 'write',
  roles: TEACHING_TEAM,
  inputSchema: {
    classroom: classroomArg(),
    term_id: termIdArg(),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_REFUSAL);
    const viewer = await viewerFor(ctx);
    const role = writerRole(viewer, ctx);
    const { deleted, usedOnPages, audit } = await ClassmojiService.lexicon.deleteTerm({
      classroomId,
      termId: args.term_id,
      actor: { ...serviceActor(ctx, 'lexicon_term_delete'), role },
    });
    noteServiceAudit(ctx, audit);
    // Nothing deleted: no such term in this classroom (or already gone).
    if (!deleted) await refuseUnknownTerm(args.term_id, ctx, role);
    return ok({ term_id: args.term_id, deleted, used_on_pages: usedOnPages });
  },
};

// ─── lexicon_know_set ───────────────────────────────────────────────────────

interface KnowArgs {
  classroom: string;
  term_id: string;
  known: boolean;
}

export const lexiconKnowSetTool: ToolDefinition<KnowArgs> = {
  name: 'lexicon_know_set',
  title: 'Mark a lexicon term known or not',
  // The caller's own progress mark, reversible by calling again.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  description:
    'Marks a term of the class lexicon as known (known: true) or not (known: false) for YOU, ' +
    'the same as its "Know it" tick. Accepted members only.',
  scope: 'write',
  roles: MEMBER,
  // The caller's own progress, not the classroom's content (archived: allowed).
  readerState: true,
  inputSchema: {
    classroom: classroomArg(),
    term_id: termIdArg(),
    known: z.boolean().describe('true = known, false = not known'),
  },
  handler: async (args, ctx) => {
    const { classroomId } = requireClassroomCtx(ctx);
    refuseViewAs(ctx, VIEW_AS_REFUSAL);
    const viewer = await viewerFor(ctx);
    // Accepted members only: a pending invite reads the lexicon but keeps no
    // ticks.
    const role = viewer.acceptedRole;
    if (!viewer.canKnow || !role) {
      throw inviteNotAccepted(
        viewer,
        'Only accepted members of this class can mark terms known. ' +
          'Accept the invitation to this class first.'
      );
    }
    try {
      const { changed, audit } = await ClassmojiService.lexicon.setKnown({
        classroomId,
        termId: args.term_id,
        userId: ctx.viewer.userId,
        known: args.known,
        actor: { ...serviceActor(ctx, 'lexicon_know_set'), role },
      });
      noteServiceAudit(ctx, audit);
      return ok({ term_id: args.term_id, known: args.known, changed });
    } catch (error) {
      throw lexiconError(error, role);
    }
  },
};
