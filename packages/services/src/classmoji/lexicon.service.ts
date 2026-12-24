/**
 * The class lexicon: a classroom's terms with a short definition, each
 * member's "Know it" ticks, and the pages that mark each term.
 *
 * The ONE rule source for every surface that reads or writes the lexicon:
 * who reads, who writes and who ticks is `lexiconViewer`; what a viewer sees
 * of a term is `listTerms` / `getTerm` / `cardsForPage`. The gates themselves
 * (role, a LOCKED classroom, View as) are the callers' job, as for page
 * sections.
 *
 * Every read and write is scoped by the classroom id the caller derived on the
 * server: a term id from another classroom answers NOT_FOUND (or is dropped
 * from a batch). Ids and inputs are checked before Prisma sees them, since
 * they arrive from outside callers (the MCP).
 *
 * Audit: each change writes its own row through `recordForActor` after it is
 * saved (resource LEXICON, ids, counts and lengths only; a create row also
 * carries the term, at most 80 characters). A call that changed nothing
 * writes none, and `actor: null` writes none.
 */
import getPrisma from '@classmoji/database';
import type { Role } from '@classmoji/database/client';
import {
  addedTermMarks,
  isTermId,
  LEXICON_LIMITS,
  lexiconViewerFromSection,
  termIdsInBlocks,
  type LexiconCard,
} from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';

import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { confinedMembershipWhere, type ConfinedScope } from './confinedScope.ts';
import { parseBlocksStrict } from './pageContentJson.ts';
import { clampToCeiling, sectionViewerFromMemberships } from './sectionViewerRule.ts';

// ── Errors and ids ─────────────────────────────────────────────────────────

export type LexiconErrorCode = 'NOT_FOUND' | 'DUPLICATE_TERM' | 'INVALID' | 'LIMIT';

/** A lexicon call refused: a missing term, a taken term, bad input, or the classroom cap. */
export class LexiconError extends Error {
  readonly code: LexiconErrorCode;
  /**
   * Set (true) only when the refusal is an id (the term itself, its
   * `module_id`, a `related_ids` entry) that names a row of ANOTHER
   * classroom, rather than no row at all. Code and message are the same
   * either way; a surface uses it to record the refusal as `other_classroom`.
   */
  readonly otherClassroom?: true;
  constructor(code: LexiconErrorCode, message: string, options?: { otherClassroom?: boolean }) {
    super(message);
    this.name = 'LexiconError';
    this.code = code;
    if (options?.otherClassroom) this.otherClassroom = true;
  }
}

export const isLexiconError = (error: unknown): error is LexiconError =>
  error instanceof LexiconError;

const ID_MAX_LENGTH = 255;
/** Longest search string read; the rest is ignored. */
const QUERY_MAX_CHARS = 200;
/** Most term ids one `cardsForPage` call resolves. */
const CARD_IDS_MAX = LEXICON_LIMITS.maxTermsPerClassroom;

/** A row id (classroom, user, module, page): a non-empty string of sane length. */
const isRowId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= ID_MAX_LENGTH;

const isUniqueConflict = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'P2002';

// ── Viewer ─────────────────────────────────────────────────────────────────

/** What a user may do with a classroom's lexicon. */
export interface LexiconViewer {
  /** Highest role, any invite state. */
  role: Role | null;
  /** Highest accepted role. */
  acceptedRole: Role | null;
  /** Any member role (pending included): reads every term. */
  canRead: boolean;
  /** Accepted OWNER, TEACHER or ASSISTANT: creates, edits and deletes terms. */
  canWrite: boolean;
  /** Accepted, any role: ticks "Know it". */
  canKnow: boolean;
  /**
   * `SectionViewer.canViewDrafts`, pending staff included: may see draft
   * pages and unpublished modules.
   */
  seesDrafts: boolean;
}

const NO_LEXICON_VIEWER: Readonly<LexiconViewer> = Object.freeze({
  role: null,
  acceptedRole: null,
  canRead: false,
  canWrite: false,
  canKnow: false,
  seesDrafts: false,
});

/**
 * The rule itself, from a user's membership rows in one classroom: read off
 * the page sections rule (`sectionViewerFromMemberships`). With `roleCeiling`,
 * every row's role is first clamped down to it (never raised), as
 * `sectionViewer` does for an owner browsing as a lower role.
 */
function lexiconViewerFromMemberships(
  memberships: ReadonlyArray<{ role: Role; has_accepted_invite: boolean }>,
  roleCeiling?: Role | null
): LexiconViewer {
  return lexiconViewerFromSection(
    sectionViewerFromMemberships(clampToCeiling(memberships, roleCeiling))
  );
}

/**
 * The calling user's `LexiconViewer` in one classroom (one membership read,
 * every invite state). `confined` is the caller's confined launch session (an
 * LMS learner's), else null: in its own classroom only its STUDENT rows count,
 * so it reads, and ticks "Know it" when accepted, like any student; in any
 * other it is no member.
 */
export const lexiconViewer = async ({
  userId,
  classroomId,
  roleCeiling,
  confined,
}: {
  userId: string;
  classroomId: string;
  roleCeiling?: Role | null;
  confined?: ConfinedScope | null;
}): Promise<LexiconViewer> => {
  if (!isRowId(userId) || !isRowId(classroomId)) return { ...NO_LEXICON_VIEWER };
  const scope = confinedMembershipWhere(confined, classroomId);
  if (!scope) return { ...NO_LEXICON_VIEWER };
  const rows = await getPrisma().classroomMembership.findMany({
    where: { user_id: userId, classroom_id: classroomId, ...scope },
    select: { role: true, has_accepted_invite: true },
  });
  return lexiconViewerFromMemberships(rows, roleCeiling);
};

// ── Views ──────────────────────────────────────────────────────────────────

export interface LexiconTermView {
  id: string;
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  /** Null when the term has no module, or its module is unpublished and the viewer does not see drafts. */
  module: { id: string; title: string } | null;
  /** "See also", in the order the author set, terms of the same classroom only. */
  related: { id: string; term: string }[];
  /** Null unless the viewer may tick "Know it". */
  known: boolean | null;
  /** Pages marking the term that this viewer may open, by title. */
  pages: { id: string; title: string }[];
  /** ISO time of the last change. */
  updatedAt: string;
}

/** What a page reader's definition card shows (`@classmoji/utils`, so the pages reader shares it). */
export type { LexiconCard };

const TERM_SELECT = {
  id: true,
  term: true,
  aliases: true,
  definition: true,
  example: true,
  module_id: true,
  related_ids: true,
  updated_at: true,
  module: { select: { id: true, title: true, is_published: true } },
} as const;

type TermRow = {
  id: string;
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  module_id: string | null;
  related_ids: string[];
  updated_at: Date;
  module: { id: string; title: string; is_published: boolean } | null;
};

/** A to Z, then by id: rows whose terms compare equal keep one order, so offset pages agree. */
const byTerm = (a: { term: string; id: string }, b: { term: string; id: string }) =>
  a.term.localeCompare(b.term, undefined, { sensitivity: 'base' }) ||
  a.term.localeCompare(b.term) ||
  a.id.localeCompare(b.id);

/** id → term for the related ids of `rows` that are terms of `classroomId`. */
async function relatedNames(
  classroomId: string,
  rows: ReadonlyArray<Pick<TermRow, 'related_ids'>>,
  known: ReadonlyArray<Pick<TermRow, 'id' | 'term'>> = []
): Promise<Map<string, string>> {
  const names = new Map(known.map(row => [row.id, row.term]));
  const missing = [
    ...new Set(rows.flatMap(row => row.related_ids).filter(id => isTermId(id) && !names.has(id))),
  ];
  if (missing.length > 0) {
    const found = await getPrisma().lexiconTerm.findMany({
      where: { classroom_id: classroomId, id: { in: missing } },
      select: { id: true, term: true },
    });
    for (const row of found) names.set(row.id, row.term);
  }
  return names;
}

const relatedOf = (row: Pick<TermRow, 'related_ids'>, names: Map<string, string>) =>
  row.related_ids.flatMap(id => {
    const term = names.get(id);
    return term === undefined ? [] : [{ id, term }];
  });

/** The term ids among `termIds` this user ticked "Know it" on, in this classroom. */
async function knownIds(
  classroomId: string,
  userId: string,
  termIds: string[]
): Promise<Set<string>> {
  if (termIds.length === 0) return new Set();
  const rows = await getPrisma().lexiconTermKnow.findMany({
    where: { classroom_id: classroomId, user_id: userId, term_id: { in: termIds } },
    select: { term_id: true },
  });
  return new Set(rows.map(row => row.term_id));
}

/**
 * term id → the pages marking it that this viewer may open: the page route's
 * rule for a member (a draft only for those who see drafts; every viewer here
 * is a member or a writer, so members-only pages count).
 */
async function pagesByTerm(
  classroomId: string,
  termIds: string[],
  viewer: Pick<LexiconViewer, 'seesDrafts'>
): Promise<Map<string, { id: string; title: string }[]>> {
  const out = new Map<string, { id: string; title: string }[]>();
  if (termIds.length === 0) return out;
  const uses = await getPrisma().lexiconTermUse.findMany({
    where: {
      classroom_id: classroomId,
      term_id: { in: termIds },
      page: {
        classroom_id: classroomId,
        ...(viewer.seesDrafts ? {} : { is_draft: false }),
      },
    },
    select: { term_id: true, page: { select: { id: true, title: true } } },
  });
  for (const use of uses) {
    const list = out.get(use.term_id) ?? [];
    list.push(use.page);
    out.set(use.term_id, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.title.localeCompare(b.title));
  return out;
}

/** The term's module, when it is published or the viewer sees drafts. */
const moduleFor = (row: TermRow, seesDrafts: boolean) =>
  row.module && (row.module.is_published || seesDrafts)
    ? { id: row.module.id, title: row.module.title }
    : null;

/** Views of `rows` for one viewer: related names, known, pages, each in one query. */
async function viewsOf(
  classroomId: string,
  rows: TermRow[],
  viewer: Pick<LexiconViewer, 'seesDrafts' | 'canKnow'>,
  userId: string | null | undefined,
  allTerms: ReadonlyArray<Pick<TermRow, 'id' | 'term'>> = rows
): Promise<LexiconTermView[]> {
  const ids = rows.map(row => row.id);
  const canKnow = viewer.canKnow && isRowId(userId);
  const [names, known, pages] = await Promise.all([
    relatedNames(classroomId, rows, allTerms),
    canKnow ? knownIds(classroomId, userId, ids) : Promise.resolve(null),
    pagesByTerm(classroomId, ids, viewer),
  ]);
  return rows.map(row => ({
    id: row.id,
    term: row.term,
    aliases: row.aliases,
    definition: row.definition,
    example: row.example,
    module: moduleFor(row, viewer.seesDrafts),
    related: relatedOf(row, names),
    known: known ? known.has(row.id) : null,
    pages: pages.get(row.id) ?? [],
    updatedAt: row.updated_at.toISOString(),
  }));
}

/** Whether `row` matches the search text (already lowercased): term, aliases or definition. */
const matches = (row: TermRow, needle: string) =>
  row.term.toLowerCase().includes(needle) ||
  row.definition.toLowerCase().includes(needle) ||
  row.aliases.some(alias => alias.toLowerCase().includes(needle));

/**
 * The classroom's terms as `viewer` sees them, A to Z: `total` matching
 * terms, of which `terms` is the page from `offset` (default 0), at most
 * `limit` long (default: every one). Nothing for a viewer who is not a member.
 *
 * `q` matches the term, its other names and its definition, case-insensitively,
 * as plain text (no wildcards: `%` and `_` are characters like any other).
 * `moduleId` keeps one module's terms; a module the viewer cannot see
 * (unpublished, without seesDrafts) keeps none.
 */
export const listTerms = async ({
  classroomId,
  viewer,
  userId,
  q,
  moduleId,
  limit,
  offset,
}: {
  classroomId: string;
  viewer: LexiconViewer;
  userId?: string | null;
  q?: string | null;
  moduleId?: string | null;
  limit?: number | null;
  offset?: number | null;
}): Promise<{ total: number; terms: LexiconTermView[] }> => {
  const none = { total: 0, terms: [] };
  if (!viewer?.canRead || !isRowId(classroomId)) return none;
  if (moduleId !== undefined && moduleId !== null && !isRowId(moduleId)) return none;

  // The whole lexicon is at most LEXICON_LIMITS.maxTermsPerClassroom rows, so
  // search runs here, on exact text, rather than as a LIKE pattern.
  const all = (await getPrisma().lexiconTerm.findMany({
    where: { classroom_id: classroomId },
    select: TERM_SELECT,
  })) as TermRow[];

  const needle = typeof q === 'string' ? q.slice(0, QUERY_MAX_CHARS).trim().toLowerCase() : '';
  const rows = all
    .filter(row => !moduleId || (row.module_id === moduleId && moduleFor(row, viewer.seesDrafts)))
    .filter(row => !needle || matches(row, needle))
    .sort(byTerm);
  const start = Number.isInteger(offset) && (offset as number) > 0 ? (offset as number) : 0;
  const size = Number.isInteger(limit) && (limit as number) > 0 ? (limit as number) : rows.length;
  // Only the page's terms are viewed: their ticks and pages are read, no others.
  const page = rows.slice(start, start + size);
  return { total: rows.length, terms: await viewsOf(classroomId, page, viewer, userId, all) };
};

/** One term as `viewer` sees it, or null (not a member, or no such term in this classroom). */
export const getTerm = async ({
  classroomId,
  termId,
  viewer,
  userId,
}: {
  classroomId: string;
  termId: string;
  viewer: LexiconViewer;
  userId?: string | null;
}): Promise<LexiconTermView | null> => {
  if (!viewer?.canRead || !isRowId(classroomId) || !isTermId(termId)) return null;
  const row = (await getPrisma().lexiconTerm.findFirst({
    where: { id: termId, classroom_id: classroomId },
    select: TERM_SELECT,
  })) as TermRow | null;
  if (!row) return null;
  const [view] = await viewsOf(classroomId, [row], viewer, userId);
  return view ?? null;
};

/**
 * The definition cards for `termIds`: one per id that is a term of this
 * classroom; any other id gets none.
 *
 * It checks no read rule (not even `canRead`): the caller does. Callers pass
 * only the ids from the document THIS viewer is shipped (after
 * `redactLockedSections` and every other redaction), never from the full
 * page, so a card never names a term marked only inside a body the viewer
 * does not get; and a non-null `viewer` is one the caller has gated for this
 * classroom.
 *
 * `viewer` null gets the definitions only: no module title, no "Know it"
 * state, and "See also" only for terms among these cards, so a reader outside
 * the class learns no term the page does not show. Otherwise the module title
 * follows `moduleFor` (a published module, or any module for a viewer who
 * sees drafts), "See also" names every related term of the classroom, and
 * `known` is set only when `viewer.canKnow` and `userId` are given (absent
 * otherwise).
 */
export const cardsForPage = async ({
  classroomId,
  termIds,
  viewer,
  userId,
}: {
  classroomId: string;
  termIds: readonly string[];
  viewer: LexiconViewer | null;
  userId?: string | null;
}): Promise<Record<string, LexiconCard>> => {
  if (!isRowId(classroomId) || !Array.isArray(termIds)) return {};
  const ids = [...new Set(termIds.filter(isTermId))].slice(0, CARD_IDS_MAX);
  if (ids.length === 0) return {};

  const rows = (await getPrisma().lexiconTerm.findMany({
    where: { classroom_id: classroomId, id: { in: ids } },
    select: TERM_SELECT,
  })) as TermRow[];
  if (rows.length === 0) return {};

  const withKnow = viewer?.canKnow === true && isRowId(userId);
  const [names, known] = await Promise.all([
    viewer
      ? relatedNames(classroomId, rows)
      : Promise.resolve(new Map(rows.map(row => [row.id, row.term]))),
    withKnow
      ? knownIds(
          classroomId,
          userId,
          rows.map(row => row.id)
        )
      : Promise.resolve(null),
  ]);
  const out: Record<string, LexiconCard> = {};
  for (const row of rows) out[row.id] = cardOf(row, names, viewer, known);
  return out;
};

/**
 * One term's card for `viewer` (null: definitions only). `known` is set only
 * when `ticked` is given (a viewer who may tick, with their ticks read).
 */
function cardOf(
  row: TermRow,
  names: Map<string, string>,
  viewer: Pick<LexiconViewer, 'seesDrafts'> | null,
  ticked: Set<string> | null
): LexiconCard {
  const shown = viewer ? moduleFor(row, viewer.seesDrafts) : null;
  return {
    id: row.id,
    term: row.term,
    aliases: row.aliases,
    definition: row.definition,
    example: row.example,
    moduleTitle: shown?.title ?? null,
    moduleId: shown?.id ?? null,
    related: relatedOf(row, names),
    ...(ticked ? { known: ticked.has(row.id) } : {}),
  };
}

/** A term view as its card, without "Know it" state: the answer to a term write. */
export const cardOfView = (view: LexiconTermView): LexiconCard => ({
  id: view.id,
  term: view.term,
  aliases: view.aliases,
  definition: view.definition,
  example: view.example,
  moduleTitle: view.module?.title ?? null,
  moduleId: view.module?.id ?? null,
  related: view.related,
});

/** Most cards one `listCards` call answers when the caller names no limit. */
const LIST_CARDS_MAX = LEXICON_LIMITS.maxTermsPerClassroom;

/**
 * The classroom's terms as cards, A to Z, for an editor's term picker: no
 * "Know it" state and no pages. `q` matches as `listTerms` does (the term,
 * its other names, its definition, as plain text); at most `limit` cards
 * (default: every term). Nothing for a viewer who is not a member.
 */
export const listCards = async ({
  classroomId,
  viewer,
  q,
  limit,
}: {
  classroomId: string;
  viewer: LexiconViewer;
  q?: string | null;
  limit?: number | null;
}): Promise<LexiconCard[]> => {
  if (!viewer?.canRead || !isRowId(classroomId)) return [];
  const all = (await getPrisma().lexiconTerm.findMany({
    where: { classroom_id: classroomId },
    select: TERM_SELECT,
  })) as TermRow[];
  const needle = typeof q === 'string' ? q.slice(0, QUERY_MAX_CHARS).trim().toLowerCase() : '';
  const size =
    Number.isInteger(limit) && (limit as number) > 0
      ? Math.min(limit as number, LIST_CARDS_MAX)
      : LIST_CARDS_MAX;
  const rows = all
    .filter(row => !needle || matches(row, needle))
    .sort(byTerm)
    .slice(0, size);
  const names = new Map(all.map(row => [row.id, row.term]));
  return rows.map(row => cardOf(row, names, viewer, null));
};

/**
 * Whether the classroom has at least one term (one indexed row read). For a
 * link to the Lexicon page shown only when there is something on it; the
 * caller's own gate decides who sees the link.
 */
export const hasTerms = async ({ classroomId }: { classroomId: string }): Promise<boolean> => {
  if (!isRowId(classroomId)) return false;
  const row = await getPrisma().lexiconTerm.findFirst({
    where: { classroom_id: classroomId },
    select: { id: true },
  });
  return row !== null;
};

/**
 * How many terms the classroom has (one indexed count), for the pages
 * sidebar's Lexicon row. The caller's own gate decides who sees it.
 */
export const countTerms = async ({ classroomId }: { classroomId: string }): Promise<number> => {
  if (!isRowId(classroomId)) return 0;
  return getPrisma().lexiconTerm.count({
    where: { classroom_id: classroomId },
  });
};

/**
 * The module choices of a term's form: every module of the classroom, drafts
 * included, in display order. For a caller who may define terms (the accepted
 * teaching team, who see drafts); the caller's own gate decides that.
 */
export const moduleChoices = async ({
  classroomId,
}: {
  classroomId: string;
}): Promise<{ id: string; title: string }[]> => {
  if (!isRowId(classroomId)) return [];
  return getPrisma().module.findMany({
    where: { classroom_id: classroomId },
    select: { id: true, title: true },
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
  });
};

// ── Input ──────────────────────────────────────────────────────────────────

/**
 * A term's fields as a writer sends them. On create, `term` and `definition`
 * are required and the rest default to empty. On update, an omitted field
 * keeps its value; `example: null` (or blank) and `module_id: null` clear.
 */
export interface LexiconTermInput {
  term: string;
  aliases?: string[];
  definition: string;
  example?: string | null;
  module_id?: string | null;
  related_ids?: string[];
}

type NormalizedTerm = {
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  module_id: string | null;
  related_ids: string[];
};

function invalid(message: string): never {
  throw new LexiconError('INVALID', message);
}

const hasNul = (value: string) => value.includes('\u0000');

function normalizeTermText(value: unknown): string {
  if (typeof value !== 'string') invalid('The term must be text');
  const term = (value as string).trim();
  if (term === '') invalid('The term is empty');
  if (term.length > LEXICON_LIMITS.termMaxChars || hasNul(term)) {
    invalid(`The term is longer than ${LEXICON_LIMITS.termMaxChars} characters`);
  }
  return term;
}

function normalizeDefinition(value: unknown): string {
  if (typeof value !== 'string') invalid('The definition must be text');
  const definition = (value as string).trim();
  if (definition === '') invalid('The definition is empty');
  if (definition.length > LEXICON_LIMITS.definitionMaxChars || hasNul(definition)) {
    invalid(`The definition is longer than ${LEXICON_LIMITS.definitionMaxChars} characters`);
  }
  return definition;
}

/** Code keeps its indentation: only blank lines around it and trailing space go. */
function normalizeExample(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') invalid('The example must be text');
  const example = (value as string).replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  if (example.trim() === '') return null;
  if (example.length > LEXICON_LIMITS.exampleMaxChars || hasNul(example)) {
    invalid(`The example is longer than ${LEXICON_LIMITS.exampleMaxChars} characters`);
  }
  return example;
}

/** Trimmed, blanks dropped, deduplicated whatever the case, never the term itself. */
function normalizeAliases(value: unknown, term: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid('Other names must be a list');
  const seen = new Set([term.toLowerCase()]);
  const out: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string') invalid('Each other name must be text');
    const alias = (item as string).trim();
    if (alias === '') continue;
    if (alias.length > LEXICON_LIMITS.aliasMaxChars || hasNul(alias)) {
      invalid(`An other name is longer than ${LEXICON_LIMITS.aliasMaxChars} characters`);
    }
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  if (out.length > LEXICON_LIMITS.maxAliases) {
    invalid(`A term has at most ${LEXICON_LIMITS.maxAliases} other names`);
  }
  return out;
}

async function normalizeModuleId(value: unknown, classroomId: string): Promise<string | null> {
  if (value === undefined || value === null || value === '') return null;
  if (!isRowId(value)) return invalid('Unknown module');
  const prisma = getPrisma();
  const module = await prisma.module.findFirst({
    where: { id: value, classroom_id: classroomId },
    select: { id: true },
  });
  if (!module) {
    // Only on the refusal path: whether the id names another classroom's module.
    const foreign = await prisma.module.findFirst({ where: { id: value }, select: { id: true } });
    throw new LexiconError('INVALID', 'Unknown module', { otherClassroom: Boolean(foreign) });
  }
  return value;
}

/** Deduplicated, the term itself dropped, each a term of this classroom. */
async function normalizeRelatedIds(
  value: unknown,
  classroomId: string,
  selfId: string | null
): Promise<string[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid('Related terms must be a list');
  const ids: string[] = [];
  for (const item of value as unknown[]) {
    if (!isTermId(item)) invalid('Unknown related term');
    const id = item as string;
    if (id === selfId || ids.includes(id)) continue;
    ids.push(id);
  }
  if (ids.length > LEXICON_LIMITS.maxRelated) {
    invalid(`A term has at most ${LEXICON_LIMITS.maxRelated} related terms`);
  }
  if (ids.length > 0) {
    const prisma = getPrisma();
    const found = await prisma.lexiconTerm.count({
      where: { classroom_id: classroomId, id: { in: ids } },
    });
    if (found !== ids.length) {
      // Only on the refusal path: whether any id names another classroom's term.
      const foreign = await prisma.lexiconTerm.findFirst({
        where: { id: { in: ids }, classroom_id: { not: classroomId } },
        select: { id: true },
      });
      throw new LexiconError('INVALID', 'Unknown related term', {
        otherClassroom: Boolean(foreign),
      });
    }
  }
  return ids;
}

/**
 * NOT_FOUND for a term id this classroom does not hold, marked
 * `otherClassroom` when it names a term of another classroom (one id-only
 * read, on this refusal path only).
 */
async function termNotFound(termId: string, classroomId: string): Promise<LexiconError> {
  const foreign = await getPrisma().lexiconTerm.findFirst({
    where: { id: termId, classroom_id: { not: classroomId } },
    select: { id: true },
  });
  return new LexiconError('NOT_FOUND', 'Term not found', { otherClassroom: Boolean(foreign) });
}

const inputObject = (input: unknown): Record<string, unknown> => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return invalid('Invalid term');
  }
  return input as Record<string, unknown>;
};

// ── Writes ─────────────────────────────────────────────────────────────────

/** Lengths and counts of a term's fields, for its audit rows (never the text). */
const auditShape = (term: NormalizedTerm) => ({
  term_length: term.term.length,
  definition_length: term.definition.length,
  example_length: term.example?.length ?? 0,
  alias_count: term.aliases.length,
  related_count: term.related_ids.length,
  module_id: term.module_id,
});

const writerViewer = (actor: AuditActor | null): LexiconViewer => ({
  role: actor?.role ?? null,
  acceptedRole: actor?.role ?? null,
  canRead: true,
  canWrite: true,
  canKnow: Boolean(actor),
  seesDrafts: true,
});

async function loadView(
  classroomId: string,
  termId: string,
  actor: AuditActor | null
): Promise<LexiconTermView> {
  const view = await getTerm({
    classroomId,
    termId,
    viewer: writerViewer(actor),
    userId: actor?.userId ?? null,
  });
  if (!view) throw new LexiconError('NOT_FOUND', 'Term not found');
  return view;
}

/**
 * Create a term. DUPLICATE_TERM when the classroom has that term already
 * (whatever its case), LIMIT at the classroom's cap, INVALID for bad input.
 */
export const createTerm = async ({
  classroomId,
  input,
  actor,
}: {
  classroomId: string;
  input: LexiconTermInput;
  actor: AuditActor | null;
}): Promise<LexiconTermView & { audit: ServiceAudit }> => {
  if (!isRowId(classroomId)) throw new LexiconError('NOT_FOUND', 'Classroom not found');
  const raw = inputObject(input);
  const term = normalizeTermText(raw.term);
  const normalized: NormalizedTerm = {
    term,
    aliases: normalizeAliases(raw.aliases, term),
    definition: normalizeDefinition(raw.definition),
    example: normalizeExample(raw.example),
    module_id: await normalizeModuleId(raw.module_id, classroomId),
    related_ids: await normalizeRelatedIds(raw.related_ids, classroomId, null),
  };

  let id: string;
  try {
    // The count and the insert under one per-classroom lock, so two creates
    // at the cap cannot both pass the count. Released at commit or rollback.
    id = await getPrisma().$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lexicon-terms:${classroomId}`}))`;
      const count = await tx.lexiconTerm.count({ where: { classroom_id: classroomId } });
      if (count >= LEXICON_LIMITS.maxTermsPerClassroom) {
        throw new LexiconError(
          'LIMIT',
          `A class lexicon holds at most ${LEXICON_LIMITS.maxTermsPerClassroom} terms`
        );
      }
      const row = await tx.lexiconTerm.create({
        data: {
          classroom_id: classroomId,
          ...normalized,
          created_by_id: actor?.userId ?? null,
          updated_by_id: actor?.userId ?? null,
        },
        select: { id: true },
      });
      return row.id;
    });
  } catch (error) {
    if (isUniqueConflict(error)) {
      throw new LexiconError('DUPLICATE_TERM', 'This class already has that term');
    }
    throw error;
  }

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LEXICON',
    resourceId: id,
    action: 'CREATE',
    data: {
      term_id: id,
      term: normalized.term,
      ...auditShape(normalized),
    },
  });
  return { ...(await loadView(classroomId, id, actor)), audit };
};

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * Change a term's fields; an omitted field keeps its value. `changed: false`
 * (and no write, no row) when nothing differs. NOT_FOUND for a term not in
 * this classroom (`otherClassroom` when it is another classroom's).
 */
export const updateTerm = async ({
  classroomId,
  termId,
  input,
  actor,
}: {
  classroomId: string;
  termId: string;
  input: Partial<LexiconTermInput>;
  actor: AuditActor | null;
}): Promise<{
  term: LexiconTermView;
  changed: boolean;
  audit: ServiceAudit;
}> => {
  if (!isRowId(classroomId) || !isTermId(termId)) {
    throw new LexiconError('NOT_FOUND', 'Term not found');
  }
  const raw = inputObject(input);
  const prisma = getPrisma();
  const current = await prisma.lexiconTerm.findFirst({
    where: { id: termId, classroom_id: classroomId },
    select: {
      term: true,
      aliases: true,
      definition: true,
      example: true,
      module_id: true,
      related_ids: true,
    },
  });
  if (!current) throw await termNotFound(termId, classroomId);

  const term = raw.term === undefined ? current.term : normalizeTermText(raw.term);
  const next: NormalizedTerm = {
    term,
    aliases:
      raw.aliases === undefined
        ? // The term may have become one of its own other names.
          current.aliases.filter(alias => alias.toLowerCase() !== term.toLowerCase())
        : normalizeAliases(raw.aliases, term),
    definition:
      raw.definition === undefined ? current.definition : normalizeDefinition(raw.definition),
    example: raw.example === undefined ? current.example : normalizeExample(raw.example),
    module_id:
      raw.module_id === undefined
        ? current.module_id
        : await normalizeModuleId(raw.module_id, classroomId),
    related_ids:
      raw.related_ids === undefined
        ? current.related_ids
        : await normalizeRelatedIds(raw.related_ids, classroomId, termId),
  };

  const fields = (
    [
      ['term', next.term === current.term],
      ['aliases', sameList(next.aliases, current.aliases)],
      ['definition', next.definition === current.definition],
      ['example', next.example === current.example],
      ['module_id', next.module_id === current.module_id],
      ['related_ids', sameList(next.related_ids, current.related_ids)],
    ] as const
  )
    .filter(([, same]) => !same)
    .map(([field]) => field);

  if (fields.length === 0) {
    return {
      term: await loadView(classroomId, termId, actor),
      changed: false,
      audit: NO_SERVICE_AUDIT,
    };
  }

  let count: number;
  try {
    ({ count } = await prisma.lexiconTerm.updateMany({
      where: { id: termId, classroom_id: classroomId },
      data: { ...next, updated_by_id: actor?.userId ?? null },
    }));
  } catch (error) {
    if (isUniqueConflict(error)) {
      throw new LexiconError('DUPLICATE_TERM', 'This class already has that term');
    }
    throw error;
  }
  // Deleted between the read and the write.
  if (count === 0) throw new LexiconError('NOT_FOUND', 'Term not found');

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LEXICON',
    resourceId: termId,
    action: 'UPDATE',
    data: { term_id: termId, fields: [...fields], ...auditShape(next) },
  });
  return {
    term: await loadView(classroomId, termId, actor),
    changed: true,
    audit,
  };
};

/**
 * Delete a term: its marks on pages then render as plain text. `usedOnPages`
 * is how many pages marked it. The term's "Know it" ticks go with it, and it
 * leaves other terms' "See also"; the audit row counts both. `deleted: false`
 * (and no row) when there was no such term in this classroom, with
 * `otherClassroom: true` when the id names a term of another classroom (one
 * id-only read, on that path only), so a caller records it and answers it
 * exactly as a missing one.
 */
export const deleteTerm = async ({
  classroomId,
  termId,
  actor,
}: {
  classroomId: string;
  termId: string;
  actor: AuditActor | null;
}): Promise<{
  deleted: boolean;
  usedOnPages: number;
  otherClassroom?: true;
  audit: ServiceAudit;
}> => {
  if (!isRowId(classroomId) || !isTermId(termId)) {
    return { deleted: false, usedOnPages: 0, audit: NO_SERVICE_AUDIT };
  }
  const prisma = getPrisma();
  // The uses and ticks are removed explicitly (the cascade would take them
  // too) so the delete itself says how many there were. A term of another
  // classroom has none in this one, so nothing of it is touched.
  const where = { term_id: termId, classroom_id: classroomId };
  const [uses, knows, { count }, relatedUpdated] = await prisma.$transaction([
    prisma.lexiconTermUse.deleteMany({ where }),
    prisma.lexiconTermKnow.deleteMany({ where }),
    prisma.lexiconTerm.deleteMany({
      where: { id: termId, classroom_id: classroomId },
    }),
    prisma.$executeRaw`
      UPDATE "lexicon_terms"
         SET "related_ids" = array_remove("related_ids", ${termId})
       WHERE "classroom_id" = ${classroomId} AND ${termId} = ANY("related_ids")`,
  ]);
  if (count === 0) {
    const { otherClassroom } = await termNotFound(termId, classroomId);
    return {
      deleted: false,
      usedOnPages: 0,
      ...(otherClassroom ? { otherClassroom } : {}),
      audit: NO_SERVICE_AUDIT,
    };
  }
  const usedOnPages = uses.count;

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LEXICON',
    resourceId: termId,
    action: 'DELETE',
    data: {
      term_id: termId,
      used_on_pages: usedOnPages,
      knows_removed: knows.count,
      related_terms_updated: relatedUpdated,
    },
  });
  return { deleted: true, usedOnPages, audit };
};

/**
 * Tick or untick "Know it" for one user. `changed` says whether a row was made
 * or removed; a row (CREATE or DELETE) is written only then. NOT_FOUND for a
 * term not in this classroom (`otherClassroom` when it is another
 * classroom's). Who may tick is the caller's gate (`viewer.canKnow`).
 */
export const setKnown = async ({
  classroomId,
  termId,
  userId,
  known,
  actor,
}: {
  classroomId: string;
  termId: string;
  userId: string;
  known: boolean;
  actor: AuditActor | null;
}): Promise<{ changed: boolean; audit: ServiceAudit }> => {
  if (!isRowId(classroomId) || !isTermId(termId)) {
    throw new LexiconError('NOT_FOUND', 'Term not found');
  }
  if (!isRowId(userId)) invalid('Invalid user');
  if (typeof known !== 'boolean') invalid('Invalid known value');

  const prisma = getPrisma();
  const term = await prisma.lexiconTerm.findFirst({
    where: { id: termId, classroom_id: classroomId },
    select: { id: true },
  });
  if (!term) throw await termNotFound(termId, classroomId);

  let changed: boolean;
  if (known) {
    // skipDuplicates: a tick already there (or a concurrent one) is no change.
    const { count } = await prisma.lexiconTermKnow.createMany({
      data: [{ term_id: termId, user_id: userId, classroom_id: classroomId }],
      skipDuplicates: true,
    });
    changed = count > 0;
  } else {
    const { count } = await prisma.lexiconTermKnow.deleteMany({
      where: { term_id: termId, user_id: userId, classroom_id: classroomId },
    });
    changed = count > 0;
  }
  if (!changed) return { changed, audit: NO_SERVICE_AUDIT };

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LEXICON',
    resourceId: termId,
    action: known ? 'CREATE' : 'DELETE',
    data: { term_id: termId, known },
  });
  return { changed, audit };
};

// ── Term marks a page save adds ────────────────────────────────────────────

/**
 * A page save refused because it adds a term mark (a `term` text style) that
 * names no term of the page's own classroom: an id of no term, of another
 * classroom's term, or a value that is not a term id. Nothing is written.
 * `status` is 422, never 409, so no caller takes it for a stale save to merge.
 *
 * `otherClassroom` is set (true) only when an added id names a term of
 * ANOTHER classroom: code and message are the same either way, and a surface
 * uses it to record the refusal as `other_classroom`.
 */
export class PageTermNotInClassroomError extends Error {
  readonly status = 422 as const;
  readonly code = 'UNKNOWN_TERM' as const;
  readonly otherClassroom?: true;
  constructor(options?: { otherClassroom?: boolean }) {
    super("This page names a term that isn't in this class's lexicon.");
    this.name = 'PageTermNotInClassroomError';
    if (options?.otherClassroom) this.otherClassroom = true;
  }
}

/**
 * The term-mark rule of every page save: `incoming` may keep any term mark
 * `held` (the stored document it builds on) holds, whatever it names, and
 * every mark it ADDS (`addedTermMarks`, values compared as written) must be
 * the id of a term of `classroomId`, the page's own classroom, read from the
 * page row. One query, scoped by classroom, and only when a mark is added;
 * a second id-only read on the refusal path tells another classroom's term
 * from none. Throws `PageTermNotInClassroomError` otherwise.
 *
 * Fails closed: without a classroom id it throws (a caller's bug) rather than
 * pass a mark unchecked.
 */
export const assertTermMarksAddable = async ({
  classroomId,
  incoming,
  held,
}: {
  classroomId: unknown;
  incoming: unknown;
  held: unknown;
}): Promise<void> => {
  const added = addedTermMarks(incoming, held);
  if (added.length === 0) return;
  if (!isRowId(classroomId)) {
    throw new Error('assertTermMarksAddable: the page row carries no classroom id');
  }
  // A value that is not a term id, or more new ids than a lexicon can hold:
  // some of them are no term of this classroom, so nothing is read.
  if (!added.every(isTermId) || added.length > LEXICON_LIMITS.maxTermsPerClassroom) {
    throw new PageTermNotInClassroomError();
  }
  const ids = added as string[];
  const prisma = getPrisma();
  const found = await prisma.lexiconTerm.findMany({
    where: { classroom_id: classroomId, id: { in: ids } },
    select: { id: true },
  });
  if (found.length === ids.length) return;
  const here = new Set(found.map(row => row.id));
  const foreign = await prisma.lexiconTerm.findFirst({
    where: { id: { in: ids.filter(id => !here.has(id)) } },
    select: { id: true },
  });
  throw new PageTermNotInClassroomError({ otherClassroom: Boolean(foreign) });
};

// ── Term uses ──────────────────────────────────────────────────────────────

/**
 * Replace which terms each page marks ("Appears on"): every listed page's
 * rows in this classroom are cleared, then one row per id that is a term of
 * this classroom (each page's ids deduplicated and capped at
 * `LEXICON_LIMITS.maxTermsPerClassroom`). Page ids that are not row ids are
 * skipped; a term id that is no term of this classroom matches nothing. One term read and one transaction for the whole batch. Answers how
 * many uses it wrote.
 *
 * The one writer of term uses: a page save (`recordTermUses`) and the
 * class-to-class import (`lexiconImport.recordImportedTermUses`) both call
 * it. Each `pageId` must be a page of `classroomId`, which the caller knows
 * (the page it just saved, or the import's own copies). Throws on a failed
 * write: each caller decides what a failure means.
 */
export const replaceTermUses = async (
  classroomId: string,
  uses: ReadonlyArray<{ pageId: string; termIds: readonly string[] }>
): Promise<number> => {
  if (!isRowId(classroomId)) return 0;
  const pages = uses
    .filter(use => isRowId(use.pageId))
    .map(use => ({
      pageId: use.pageId,
      termIds: [...new Set(use.termIds)].slice(0, LEXICON_LIMITS.maxTermsPerClassroom),
    }));
  if (pages.length === 0) return 0;
  const prisma = getPrisma();
  const wanted = [...new Set(pages.flatMap(page => page.termIds))];
  const terms =
    wanted.length > 0
      ? await prisma.lexiconTerm.findMany({
          where: { classroom_id: classroomId, id: { in: wanted } },
          select: { id: true },
        })
      : [];
  const known = new Set(terms.map(term => term.id));
  const rows = pages.flatMap(page =>
    page.termIds
      .filter(id => known.has(id))
      .map(termId => ({ term_id: termId, page_id: page.pageId, classroom_id: classroomId }))
  );

  const clear = prisma.lexiconTermUse.deleteMany({
    where: { page_id: { in: pages.map(page => page.pageId) }, classroom_id: classroomId },
  });
  if (rows.length === 0) {
    await clear;
    return 0;
  }
  await prisma.$transaction([
    clear,
    prisma.lexiconTermUse.createMany({ data: rows, skipDuplicates: true }),
  ]);
  return rows.length;
};

/**
 * Rewrite which terms one page marks, from its blocks (`replaceTermUses`):
 * only ids that are terms of this classroom. Marks inside locked section
 * bodies count like any other, so "Appears on" can name a page for a term
 * only its locked section uses.
 *
 * `pageId` and `classroomId` come from the same page row (every caller has
 * just saved or created that page); the reads join `page.classroom_id`, so a
 * use is listed only in the page's own classroom. Never throws: a failure is
 * reported and the save it follows stands.
 */
export const recordTermUses = async ({
  classroomId,
  pageId,
  blocks,
}: {
  classroomId: string;
  pageId: string;
  blocks: unknown;
}): Promise<void> => {
  try {
    await replaceTermUses(classroomId, [{ pageId, termIds: termIdsInBlocks(blocks) }]);
  } catch (error) {
    reportError(error, {
      surface: 'lexicon.term_uses',
      level: 'warning',
      tags: { classroomId, pageId },
    });
  }
};

/**
 * `recordTermUses` from a page's `content.json` text (the `{ blocks }` wrapper
 * or a bare blocks array, read by `parseBlocksStrict`). Text that is not a
 * page document records nothing, so a bad read never clears a page's uses.
 * Never throws.
 */
export const recordTermUsesFromContent = async ({
  classroomId,
  pageId,
  content,
}: {
  classroomId: string;
  pageId: string;
  content: string | null | undefined;
}): Promise<void> => {
  if (typeof content !== 'string' || content === '') return;
  const blocks = parseBlocksStrict(content);
  if (!blocks) return;
  await recordTermUses({ classroomId, pageId, blocks });
};
