/**
 * The class lexicon: a classroom's terms with a short definition, each
 * member's "Know it" ticks, and the pages that mark each term.
 *
 * The ONE rule source for every surface (the pages app, the MCP): who reads,
 * who writes and who ticks is `lexiconViewer`; what a viewer sees of a term is
 * `listTerms` / `getTerm` / `cardsForPage`. The gates themselves (role, a
 * LOCKED classroom, View as) are the callers' job, as for page sections.
 *
 * Every read and write is scoped by the classroom id the caller derived on the
 * server: a term id from another classroom answers NOT_FOUND (or is dropped
 * from a batch). Ids and inputs are checked before Prisma sees them, since
 * they arrive from the MCP and the pages API.
 *
 * Audit: each change writes its own row through `recordForActor` after it is
 * saved (resource LEXICON, ids, counts and lengths only; a create row also
 * carries the term, at most 80 characters). A call that changed nothing
 * writes none, and `actor: null` writes none.
 */
import getPrisma from '@classmoji/database';
import type { Role } from '@classmoji/database/client';
import { LEXICON_LIMITS, termIdsInBlocks } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';

import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { TEACHING_TEAM_ROLES } from './classroomStudents.ts';

export { termIdsInBlocks };

// ── Errors and ids ─────────────────────────────────────────────────────────

export type LexiconErrorCode = 'NOT_FOUND' | 'DUPLICATE_TERM' | 'INVALID' | 'LIMIT';

/** A lexicon call refused: a missing term, a taken term, bad input, or the classroom cap. */
export class LexiconError extends Error {
  readonly code: LexiconErrorCode;
  constructor(code: LexiconErrorCode, message: string) {
    super(message);
    this.name = 'LexiconError';
    this.code = code;
  }
}

export const isLexiconError = (error: unknown): error is LexiconError =>
  error instanceof LexiconError;

const ID_MAX_LENGTH = 255;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Longest search string read; the rest is ignored. */
const QUERY_MAX_CHARS = 200;
/** Most term ids one `cardsForPage` call resolves. */
const CARD_IDS_MAX = LEXICON_LIMITS.maxTermsPerClassroom;

/** A row id (classroom, user, module, page): a non-empty string of sane length. */
const isRowId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= ID_MAX_LENGTH;

/** A term id: the uuid a term row is created with. */
const isTermId = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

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
  /** The pages' draft rule (`SectionViewer.canViewDrafts`): may see draft pages and unpublished modules. */
  seesDrafts: boolean;
}

export const NO_LEXICON_VIEWER: Readonly<LexiconViewer> = Object.freeze({
  role: null,
  acceptedRole: null,
  canRead: false,
  canWrite: false,
  canKnow: false,
  seesDrafts: false,
});

/** Higher is more privileged (the order `pageSections.service.ts` uses). */
const ROLE_PRIORITY: Record<Role, number> = { OWNER: 4, TEACHER: 3, ASSISTANT: 2, STUDENT: 1 };

function highestRole(roles: readonly Role[]): Role | null {
  let best: Role | null = null;
  for (const role of roles) {
    if (best === null || (ROLE_PRIORITY[role] ?? 0) > (ROLE_PRIORITY[best] ?? 0)) best = role;
  }
  return best;
}

/**
 * The rule itself, from a user's membership rows in one classroom. With
 * `roleCeiling`, every row's role is first clamped down to it (never raised),
 * as `sectionViewer` does for an owner browsing as a lower role.
 */
export function lexiconViewerFromMemberships(
  memberships: ReadonlyArray<{ role: Role; has_accepted_invite: boolean }>,
  roleCeiling?: Role | null
): LexiconViewer {
  const rows = roleCeiling
    ? memberships.map(row => ({
        ...row,
        role:
          (ROLE_PRIORITY[row.role] ?? 0) > (ROLE_PRIORITY[roleCeiling] ?? 0)
            ? roleCeiling
            : row.role,
      }))
    : memberships;
  const role = highestRole(rows.map(row => row.role));
  const acceptedRole = highestRole(
    rows.filter(row => row.has_accepted_invite).map(row => row.role)
  );
  return {
    role,
    acceptedRole,
    canRead: role !== null,
    canWrite: acceptedRole !== null && TEACHING_TEAM_ROLES.includes(acceptedRole),
    canKnow: acceptedRole !== null,
    // `SectionViewer.canViewDrafts` (pageSections.service.ts); a test pins the two together.
    seesDrafts: role !== null && TEACHING_TEAM_ROLES.includes(role),
  };
}

/** The calling user's `LexiconViewer` in one classroom (one membership read, every invite state). */
export const lexiconViewer = async ({
  userId,
  classroomId,
  roleCeiling,
}: {
  userId: string;
  classroomId: string;
  roleCeiling?: Role | null;
}): Promise<LexiconViewer> => {
  if (!isRowId(userId) || !isRowId(classroomId)) return { ...NO_LEXICON_VIEWER };
  const rows = await getPrisma().classroomMembership.findMany({
    where: { user_id: userId, classroom_id: classroomId },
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

/** What a page reader's definition card shows. */
export interface LexiconCard {
  id: string;
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  /** The term's module title, only when that module is published. */
  moduleTitle: string | null;
  related: { id: string; term: string }[];
  /** Null unless `canKnow`. */
  known: boolean | null;
}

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

const byTerm = (a: { term: string }, b: { term: string }) =>
  a.term.localeCompare(b.term, undefined, { sensitivity: 'base' }) || a.term.localeCompare(b.term);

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
 * rule (a draft only for those who see drafts; a members-only page only for
 * a member).
 */
async function pagesByTerm(
  classroomId: string,
  termIds: string[],
  viewer: Pick<LexiconViewer, 'role' | 'seesDrafts'>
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
        ...(viewer.role ? {} : { is_public: true }),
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

const moduleFor = (row: TermRow, seesDrafts: boolean) =>
  row.module && (row.module.is_published || seesDrafts)
    ? { id: row.module.id, title: row.module.title }
    : null;

/** Views of `rows` for one viewer: related names, known, pages, each in one query. */
async function viewsOf(
  classroomId: string,
  rows: TermRow[],
  viewer: Pick<LexiconViewer, 'role' | 'seesDrafts' | 'canKnow'>,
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
 * The classroom's terms as `viewer` sees them, A to Z. Nothing for a viewer
 * who is not a member.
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
}: {
  classroomId: string;
  viewer: LexiconViewer;
  userId?: string | null;
  q?: string | null;
  moduleId?: string | null;
}): Promise<LexiconTermView[]> => {
  if (!viewer?.canRead || !isRowId(classroomId)) return [];
  if (moduleId !== undefined && moduleId !== null && !isRowId(moduleId)) return [];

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
  return viewsOf(classroomId, rows, viewer, userId, all);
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
 * The definition cards for the term ids a page marks: only ids that are terms
 * of this classroom (any other id is left out, and renders as plain text).
 * `known` is filled only when `canKnow` and `userId` are given.
 */
export const cardsForPage = async ({
  classroomId,
  termIds,
  userId,
  canKnow,
}: {
  classroomId: string;
  termIds: readonly string[];
  userId?: string | null;
  canKnow: boolean;
}): Promise<Record<string, LexiconCard>> => {
  if (!isRowId(classroomId) || !Array.isArray(termIds)) return {};
  const ids = [...new Set(termIds.filter(isTermId))].slice(0, CARD_IDS_MAX);
  if (ids.length === 0) return {};

  const rows = (await getPrisma().lexiconTerm.findMany({
    where: { classroom_id: classroomId, id: { in: ids } },
    select: TERM_SELECT,
  })) as TermRow[];
  if (rows.length === 0) return {};

  const withKnow = canKnow === true && isRowId(userId);
  const [names, known] = await Promise.all([
    relatedNames(classroomId, rows),
    withKnow
      ? knownIds(
          classroomId,
          userId,
          rows.map(row => row.id)
        )
      : Promise.resolve(null),
  ]);
  const out: Record<string, LexiconCard> = {};
  for (const row of rows) {
    out[row.id] = {
      id: row.id,
      term: row.term,
      aliases: row.aliases,
      definition: row.definition,
      example: row.example,
      moduleTitle: row.module?.is_published ? row.module.title : null,
      related: relatedOf(row, names),
      known: known ? known.has(row.id) : null,
    };
  }
  return out;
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
  const module = await getPrisma().module.findFirst({
    where: { id: value, classroom_id: classroomId },
    select: { id: true },
  });
  if (!module) invalid('Unknown module');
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
    const found = await getPrisma().lexiconTerm.count({
      where: { classroom_id: classroomId, id: { in: ids } },
    });
    if (found !== ids.length) invalid('Unknown related term');
  }
  return ids;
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

  const prisma = getPrisma();
  const count = await prisma.lexiconTerm.count({ where: { classroom_id: classroomId } });
  if (count >= LEXICON_LIMITS.maxTermsPerClassroom) {
    throw new LexiconError(
      'LIMIT',
      `A class lexicon holds at most ${LEXICON_LIMITS.maxTermsPerClassroom} terms`
    );
  }

  let id: string;
  try {
    const row = await prisma.lexiconTerm.create({
      data: {
        classroom_id: classroomId,
        ...normalized,
        created_by_id: actor?.userId ?? null,
        updated_by_id: actor?.userId ?? null,
      },
      select: { id: true },
    });
    id = row.id;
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
      term: normalized.term.slice(0, LEXICON_LIMITS.termMaxChars),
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
 * this classroom.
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
}): Promise<{ term: LexiconTermView; changed: boolean; audit: ServiceAudit }> => {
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
  if (!current) throw new LexiconError('NOT_FOUND', 'Term not found');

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
  return { term: await loadView(classroomId, termId, actor), changed: true, audit };
};

/**
 * Delete a term: its marks on pages then render as plain text. `usedOnPages`
 * is how many pages marked it (read before the delete). The term also leaves
 * other terms' "See also". `deleted: false` (and no row) when there was no
 * such term in this classroom.
 */
export const deleteTerm = async ({
  classroomId,
  termId,
  actor,
}: {
  classroomId: string;
  termId: string;
  actor: AuditActor | null;
}): Promise<{ deleted: boolean; usedOnPages: number; audit: ServiceAudit }> => {
  if (!isRowId(classroomId) || !isTermId(termId)) {
    return { deleted: false, usedOnPages: 0, audit: NO_SERVICE_AUDIT };
  }
  const prisma = getPrisma();
  const usedOnPages = await prisma.lexiconTermUse.count({
    where: { term_id: termId, classroom_id: classroomId },
  });
  const [{ count }] = await prisma.$transaction([
    prisma.lexiconTerm.deleteMany({ where: { id: termId, classroom_id: classroomId } }),
    prisma.$executeRaw`
      UPDATE "lexicon_terms"
         SET "related_ids" = array_remove("related_ids", ${termId})
       WHERE "classroom_id" = ${classroomId} AND ${termId} = ANY("related_ids")`,
  ]);
  if (count === 0) return { deleted: false, usedOnPages: 0, audit: NO_SERVICE_AUDIT };

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LEXICON',
    resourceId: termId,
    action: 'DELETE',
    data: { term_id: termId, used_on_pages: usedOnPages },
  });
  return { deleted: true, usedOnPages, audit };
};

/**
 * Tick or untick "Know it" for one user. `changed` says whether a row was made
 * or removed; a row (CREATE or DELETE) is written only then. NOT_FOUND for a
 * term not in this classroom. Who may tick is the caller's gate
 * (`viewer.canKnow`).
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
  if (!term) throw new LexiconError('NOT_FOUND', 'Term not found');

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

// ── Term uses ──────────────────────────────────────────────────────────────

/**
 * Rewrite which terms one page marks, from its blocks: only ids that are terms
 * of this classroom, and only for a page of this classroom. Never throws: a
 * failure is reported and the save it follows stands.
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
    if (!isRowId(classroomId) || !isRowId(pageId)) return;
    const prisma = getPrisma();
    const ids = termIdsInBlocks(blocks).slice(0, LEXICON_LIMITS.maxTermsPerClassroom);
    const [page, terms] = await Promise.all([
      prisma.page.findFirst({
        where: { id: pageId, classroom_id: classroomId },
        select: { id: true },
      }),
      ids.length > 0
        ? prisma.lexiconTerm.findMany({
            where: { classroom_id: classroomId, id: { in: ids } },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);
    if (!page) return;

    const clear = prisma.lexiconTermUse.deleteMany({ where: { page_id: pageId } });
    if (terms.length === 0) {
      await clear;
      return;
    }
    await prisma.$transaction([
      clear,
      prisma.lexiconTermUse.createMany({
        data: terms.map(term => ({ term_id: term.id, page_id: pageId, classroom_id: classroomId })),
        skipDuplicates: true,
      }),
    ]);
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
 * or a bare blocks array). Text that is not a page document records nothing,
 * so a bad read never clears a page's uses. Never throws.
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
  let blocks: unknown;
  try {
    const parsed: unknown = JSON.parse(content);
    if (Array.isArray(parsed)) blocks = parsed;
    else if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { blocks?: unknown }).blocks)
    ) {
      blocks = (parsed as { blocks: unknown[] }).blocks;
    } else return;
  } catch {
    return;
  }
  await recordTermUses({ classroomId, pageId, blocks });
};
