/**
 * The class lexicon's pages API: the editor's term picker and term form, the
 * reader's "Know it" tick, and the Lexicon page's term list.
 *
 *   GET  /api/lexicon?pageId=&q=&all=1           → `{ terms: LexiconCard[] }`
 *                            (≤ 50; with `all=1`, at most
 *                            `LEXICON_LIMITS.maxTermsPerClassroom`, and with
 *                            no `q` too, every term and `complete: true`)
 *   POST /api/lexicon        `{ pageId, intent: 'create', term, definition,
 *                               aliases?, example?, module_id?, related_ids? }`
 *                            `{ pageId, intent: 'update', term_id, …fields }`
 *                                                 → `{ term: LexiconCard }`
 *                            `{ pageId, intent: 'delete', term_id }`
 *                                                 → `{ deleted: true, term_id, used_on_pages }`
 *   POST /api/lexicon-know   `{ pageId, term_id, known }` → `{ known, changed }`
 *
 * Each call names its classroom by `pageId` (a page of it: the editor and the
 * reader) or by `classroom`, its slug (the Lexicon page, which belongs to no
 * page), never both. Either is read on the server; a classroom id the client
 * sends is never used.
 *
 * Every refusal is `{ error: <sentence>, code }`, `code` one of
 * DUPLICATE_TERM, INVALID, LIMIT, NOT_FOUND, CLASSROOM_LOCKED (or
 * CLASSROOM_UNPUBLISHED), IMPERSONATED, FORBIDDEN; anything unexpected is a
 * 500 with code INTERNAL.
 *
 * A term id of another classroom answers NOT_FOUND, exactly as a missing
 * one, and is recorded as `other_classroom`. The rule itself is
 * `ClassmojiService.lexicon.lexiconViewer` (read off the page sections rule):
 *   - the term list and term writes: the ACCEPTED teaching team, a draft page
 *     only for those who see drafts; writes also under the mutation rule (a
 *     LOCKED or UNPUBLISHED classroom is read-only for non-owners) and never
 *     under View as;
 *   - "Know it": an accepted member (any role), allowed while LOCKED (the
 *     entry rule, as section ticks), never under View as.
 * An LMS learner's confined launch session is a STUDENT in its own classroom
 * and no member in any other (the rule reads its classroom).
 * Every member refusal writes its ACCESS_DENIED row (`recordRefusal`, or the
 * non-member's daily row); a visibility 404 (a draft) and bad input write
 * none. The service writes each change's row for the actor built here
 * (`pages:lexicon.create` / `.update` / `.delete` / `.know`); a no-op writes
 * none.
 *
 * Pages host only: these paths are not in the class site's `SITE_API_PATHS`,
 * so a site subdomain never routes here, and a custom domain carries no
 * session.
 *
 * Pure on purpose, like `pageSections.server.ts`: the I/O comes in as
 * `LexiconApiDeps` (the route modules bind the real ones), so the unit suite
 * drives every role and status with fakes.
 */
import { LEXICON_LIMITS, type LexiconCard, type lexiconViewerFromSection } from '@classmoji/utils';
import { canMutateClassroom, type ClassroomStatusInput } from '@classmoji/auth/predicates';
import type { RefusedCaller, RefusalRow } from '@classmoji/auth/refusal-audit';
import type { AuditActor } from '@classmoji/services/audit';
import { reportError } from '@classmoji/utils/error-report';

import { TEACHING_TEAM_ROLES } from './mediaDownloads.ts';
import { checkOrigin, readCappedBody } from './originCheck.server.ts';
import {
  READER_API_JSON_HEADERS,
  classroomOpenFor,
  isForeignFetch,
  isJsonContentType,
} from './pageSections.server.ts';
import { isRowId } from './rowId.ts';

// ── Types ──────────────────────────────────────────────────────────────────

/** The classroom a call is about, with its status (the page's, or the named one's). */
export interface LexiconApiClassroom {
  id: string;
  status: string;
}

/** The page row the handlers read (with its classroom's status). */
export interface LexiconApiPage {
  id: string;
  classroom_id: string;
  is_draft: boolean;
  classroom: LexiconApiClassroom;
}

/** What a call resolved to: its classroom, and whether it came through a draft page. */
interface LexiconApiTarget {
  classroom_id: string;
  is_draft: boolean;
  classroom: LexiconApiClassroom;
}

/** The signed-in user (and, when an admin is viewing as them, who). */
export interface LexiconApiSession {
  userId: string;
  impersonated: boolean;
  impersonatedBy: string | null;
  /**
   * An LMS learner's confined launch session: its classroom, else null. The
   * lexicon rule reads it as a STUDENT there and as no member anywhere else.
   */
  confined: { classroomId: string } | null;
}

/** `ClassmojiService.lexicon.lexiconViewer`'s answer (the one rule, `lexiconViewerFromSection`). */
export type LexiconApiViewer = ReturnType<typeof lexiconViewerFromSection<string>>;

/** A refusal the lexicon service threw (`LexiconError`). */
export interface LexiconApiServiceError {
  code: 'NOT_FOUND' | 'DUPLICATE_TERM' | 'INVALID' | 'LIMIT';
  message: string;
  otherClassroom?: true;
}

/** The term fields a writer sends (the service checks each one). */
export type LexiconApiTermInput = Record<string, unknown>;

export interface LexiconApiDeps<P extends LexiconApiPage = LexiconApiPage> {
  /** The signed-in user, or null when there is no session. Throws on a real failure. */
  getSession(request: Request): Promise<LexiconApiSession | null>;
  /** The page by id (with its classroom), or null. */
  findPage(pageId: string): Promise<P | null>;
  /** The classroom by slug, or null (the Lexicon page's calls). */
  findClassroomBySlug(slug: string): Promise<LexiconApiClassroom | null>;
  /** The one lexicon rule (`ClassmojiService.lexicon.lexiconViewer`). */
  lexiconViewer(args: {
    userId: string;
    classroomId: string;
    confined: { classroomId: string } | null;
  }): Promise<LexiconApiViewer>;
  listCards(args: {
    classroomId: string;
    viewer: LexiconApiViewer;
    q: string | null;
    limit: number;
  }): Promise<LexiconCard[]>;
  /** Create a term; the answer is its card (`ClassmojiService.lexicon.cardOfView`). */
  createTerm(args: {
    classroomId: string;
    input: LexiconApiTermInput;
    actor: AuditActor;
  }): Promise<LexiconCard>;
  /** Update a term; the answer is its card (`ClassmojiService.lexicon.cardOfView`). */
  updateTerm(args: {
    classroomId: string;
    termId: string;
    input: LexiconApiTermInput;
    actor: AuditActor;
  }): Promise<LexiconCard>;
  /**
   * Delete a term of this classroom (`ClassmojiService.lexicon.deleteTerm`).
   * Nothing deleted: `otherClassroom` (the service's) says whether the id
   * names another classroom's term.
   */
  deleteTerm(args: { classroomId: string; termId: string; actor: AuditActor }): Promise<{
    deleted: boolean;
    usedOnPages: number;
    otherClassroom?: boolean;
  }>;
  setKnown(args: {
    classroomId: string;
    termId: string;
    userId: string;
    known: boolean;
    actor: AuditActor;
  }): Promise<{ changed: boolean }>;
  /** `auditActor` (`@classmoji/auth/audit-actor`). */
  auditActor: (
    request: Request,
    gate: { userId: string; membership: { role: string } },
    tool: string
  ) => Promise<AuditActor>;
  /** `@classmoji/auth/refusal-audit`. */
  recordRefusal: (request: Request, caller: RefusedCaller, row: RefusalRow) => Promise<void>;
  recordMemberOrNonMemberRefusal: (
    request: Request,
    caller: RefusedCaller,
    row: RefusalRow
  ) => Promise<void>;
  recordMutationRefusal: (
    request: Request,
    caller: RefusedCaller & { classroom: { id: string; status?: string | null } },
    tool: string
  ) => Promise<void>;
  /** `pageMutationBlocked` (`~/utils/auth.server.ts`): the 403 a read-only classroom answers, or null. */
  pageMutationBlocked: (classroom: { status: string }, role: string) => Response | null;
  /** A lexicon refusal the service threw (`isLexiconError`). */
  isLexiconError(error: unknown): error is LexiconApiServiceError;
}

// ── The rule for the editor loader ─────────────────────────────────────────

/**
 * The term-write rule without a request: the accepted teaching team
 * (`teachingTeam`), the classroom writable for their accepted role
 * (`canMutateClassroom`), not under View as. What `POST /api/lexicon` lets
 * through, read by the page loader for the editor's `lexicon.canDefine` so
 * the editor never offers a form the API refuses.
 */
export function canDefineTerms({
  viewer,
  classroomStatus,
  impersonated,
}: {
  viewer: { teachingTeam: boolean; acceptedRole: string | null };
  classroomStatus: string | null | undefined;
  impersonated: boolean;
}): boolean {
  if (!viewer.teachingTeam || viewer.acceptedRole === null || impersonated) return false;
  return Boolean(
    classroomStatus &&
    canMutateClassroom({
      status: classroomStatus as ClassroomStatusInput['status'],
      role: viewer.acceptedRole as ClassroomStatusInput['role'],
    })
  );
}

/** Why "Know it" is refused, as the ACCESS_DENIED row's reason; null when it is allowed. */
export type KnowTermsRefusal = 'role' | 'classroom_unpublished' | 'impersonating';

/**
 * The "Know it" rule, in the order `POST /api/lexicon-know` refuses: an
 * accepted member (any role, `canKnow`), the classroom open to them (the
 * entry rule, `classroomOpenFor`: allowed while LOCKED), not under View as.
 */
export function knowTermsRefusal({
  viewer,
  classroomStatus,
  impersonated,
}: {
  viewer: Pick<LexiconApiViewer, 'canKnow' | 'acceptedRole' | 'role'>;
  classroomStatus: string | null | undefined;
  impersonated: boolean;
}): KnowTermsRefusal | null {
  if (!viewer.canKnow || viewer.acceptedRole === null) return 'role';
  if (!classroomOpenFor({ status: classroomStatus, viewer })) return 'classroom_unpublished';
  if (impersonated) return 'impersonating';
  return null;
}

/**
 * May this viewer tick "Know it" here (`knowTermsRefusal` refuses nothing)?
 * Read by the Lexicon page loader for its `canKnow`, so the page never offers
 * a tick the API refuses.
 */
export const canKnowTerms = (args: Parameters<typeof knowTermsRefusal>[0]): boolean =>
  knowTermsRefusal(args) === null;

// ── Transport ──────────────────────────────────────────────────────────────

/** Most cards one GET answers. */
export const LEXICON_SEARCH_LIMIT = 50;
/** Most cards a GET with `all=1` answers: the whole lexicon. */
export const LEXICON_ALL_LIMIT = LEXICON_LIMITS.maxTermsPerClassroom;
/** The longest classroom slug a call may name. */
const CLASSROOM_SLUG_MAX_LENGTH = 200;
/** The biggest POST read: a full term is under 6 KB even in four-byte characters. */
export const LEXICON_REQUEST_MAX_BYTES = 16 * 1024;

export type LexiconApiCode =
  | 'DUPLICATE_TERM'
  | 'INVALID'
  | 'LIMIT'
  | 'NOT_FOUND'
  | 'CLASSROOM_LOCKED'
  | 'CLASSROOM_UNPUBLISHED'
  | 'IMPERSONATED'
  | 'FORBIDDEN'
  | 'INTERNAL';

const hasOwn = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { ...READER_API_JSON_HEADERS } });
}

const fail = (status: number, code: LexiconApiCode, error: string) => json({ error, code }, status);

const notFound = () => fail(404, 'NOT_FOUND', 'Not found');
const termNotFound = () => fail(404, 'NOT_FOUND', 'Term not found');
const impersonating = () =>
  fail(403, 'IMPERSONATED', 'Not available while viewing as another user');

/** A no-store 500 for anything unexpected (the session store, the database). */
async function guarded(label: string, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    console.error(`[lexicon] ${label} failed:`, error);
    reportError(error, { surface: 'pages.lexicon', tags: { op: label } });
    return fail(500, 'INTERNAL', 'Something went wrong');
  }
}

/** The term fields a create or update may carry; anything else is ignored. */
const TERM_FIELDS = ['term', 'definition', 'aliases', 'example', 'module_id', 'related_ids'];

function termInput(body: Record<string, unknown>): LexiconApiTermInput {
  const input: LexiconApiTermInput = {};
  for (const field of TERM_FIELDS) if (hasOwn(body, field)) input[field] = body[field];
  return input;
}

/** A refused-call tool name for the ACCESS_DENIED rows. */
const DEFINE_TOOL = 'pages.lexicon';
const KNOW_TOOL = 'pages.lexicon.know';

/** The tool each term write's row names (the service writes it for this actor). */
const WRITE_TOOLS = {
  create: 'pages:lexicon.create',
  update: 'pages:lexicon.update',
  delete: 'pages:lexicon.delete',
} as const;
type WriteIntent = keyof typeof WRITE_TOOLS;

/** How a call names its classroom: `pageId` or `classroom` (a slug), as sent. */
interface Locator {
  pageId: unknown;
  classroom: unknown;
}

const sent = (value: unknown) => value !== undefined && value !== null;

/** The classroom (and draft flag) a locator names, or the answer refusing it. */
async function resolveTarget<P extends LexiconApiPage>(
  deps: LexiconApiDeps<P>,
  { pageId, classroom }: Locator
): Promise<{ ok: true; target: LexiconApiTarget } | { ok: false; response: Response }> {
  if (sent(pageId) === sent(classroom)) {
    return { ok: false, response: fail(400, 'INVALID', 'Invalid request') };
  }
  if (sent(pageId)) {
    if (!isRowId(pageId)) return { ok: false, response: fail(400, 'INVALID', 'Invalid request') };
    const page = await deps.findPage(pageId);
    return page ? { ok: true, target: page } : { ok: false, response: notFound() };
  }
  if (
    typeof classroom !== 'string' ||
    classroom === '' ||
    classroom.length > CLASSROOM_SLUG_MAX_LENGTH
  ) {
    return { ok: false, response: fail(400, 'INVALID', 'Invalid request') };
  }
  const found = await deps.findClassroomBySlug(classroom);
  if (!found) return { ok: false, response: notFound() };
  return { ok: true, target: { classroom_id: found.id, is_draft: false, classroom: found } };
}

/** The classroom, the session and the viewer every call starts from, or the answer that ends it. */
type Resolved =
  | { ok: true; session: LexiconApiSession; page: LexiconApiTarget; viewer: LexiconApiViewer }
  | { ok: false; response: Response };

async function resolveCaller<P extends LexiconApiPage>(
  request: Request,
  deps: LexiconApiDeps<P>,
  locator: Locator,
  tool: string
): Promise<Resolved> {
  const session = await deps.getSession(request);
  if (!session) return { ok: false, response: fail(401, 'FORBIDDEN', 'Sign in to continue') };
  const resolved = await resolveTarget(deps, locator);
  if (!resolved.ok) return resolved;
  const page = resolved.target;
  const viewer = await deps.lexiconViewer({
    userId: session.userId,
    classroomId: page.classroom_id,
    confined: session.confined,
  });
  // A stranger to the classroom: the day's non-member row, one answer for
  // every page they cannot see.
  if (!viewer.canRead) {
    await deps.recordMemberOrNonMemberRefusal(
      request,
      { userId: session.userId, classroom: { id: page.classroom_id }, role: null },
      { tool, reason: 'role' }
    );
    return { ok: false, response: fail(403, 'FORBIDDEN', 'You are not a member of this class') };
  }
  // A draft page answers as missing to those who may not see drafts (no row).
  if (page.is_draft && !viewer.seesDrafts) return { ok: false, response: notFound() };
  return { ok: true, session, page, viewer };
}

/** A member the handler refused: who, where, and the role the refusing check read. */
interface RefusedMember {
  session: LexiconApiSession;
  page: LexiconApiTarget;
  role: string | null;
}

/** Write a member's ACCESS_DENIED row. */
function recordMember(
  request: Request,
  deps: Pick<LexiconApiDeps, 'recordRefusal'>,
  caller: RefusedMember,
  row: RefusalRow
): Promise<void> {
  return deps.recordRefusal(
    request,
    {
      userId: caller.session.userId,
      classroom: { id: caller.page.classroom_id },
      role: caller.role,
      impersonatedBy: caller.session.impersonatedBy,
    },
    row
  );
}

/** Record and answer a refusal of a member. */
async function refuse(
  request: Request,
  deps: Pick<LexiconApiDeps, 'recordRefusal'>,
  caller: RefusedMember,
  row: RefusalRow,
  response: Response
): Promise<Response> {
  await recordMember(request, deps, caller, row);
  return response;
}

/** How a POST body names its classroom. */
const locatorOf = (body: Record<string, unknown>): Locator => ({
  pageId: body.pageId,
  classroom: body.classroom,
});

/** Read a JSON POST body (origin, type and size checked first), or the answer refusing it. */
async function readJsonBody(
  request: Request
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  if (request.method !== 'POST') {
    return { ok: false, response: fail(405, 'INVALID', 'Method not allowed') };
  }
  const origin = checkOrigin(request);
  if (!origin.ok) {
    console.warn('[lexicon] refused cross-site request:', origin.reason, origin.origin);
    return { ok: false, response: fail(403, 'FORBIDDEN', 'Forbidden') };
  }
  if (!isJsonContentType(request)) {
    return { ok: false, response: fail(415, 'INVALID', 'Send JSON') };
  }
  const text = await readCappedBody(request, LEXICON_REQUEST_MAX_BYTES);
  if (text === null) return { ok: false, response: fail(413, 'INVALID', 'Request too large') };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, response: fail(400, 'INVALID', 'Invalid request') };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: fail(400, 'INVALID', 'Invalid request') };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

// ── GET /api/lexicon ───────────────────────────────────────────────────────

/**
 * `?pageId=&q=` (or `?classroom=`): the classroom's terms as cards, A to Z,
 * at most `LEXICON_SEARCH_LIMIT`, for the editor's term picker; with `all=1`,
 * at most `LEXICON_ALL_LIMIT` (the whole lexicon: the editor's refresh). The
 * accepted teaching team (any classroom status: a read). Not audited: the
 * classroom's own terms, no one's data. A request the browser marks as set
 * off by another site (`Sec-Fetch-Site` present and not same-origin) is
 * refused before anything is read or recorded.
 */
export function handleLexiconGet<P extends LexiconApiPage>(
  request: Request,
  deps: LexiconApiDeps<P>
): Promise<Response> {
  return guarded('GET', async () => {
    if (isForeignFetch(request)) return fail(403, 'FORBIDDEN', 'Forbidden');
    const url = new URL(request.url);
    const resolved = await resolveCaller(
      request,
      deps,
      { pageId: url.searchParams.get('pageId'), classroom: url.searchParams.get('classroom') },
      DEFINE_TOOL
    );
    if (!resolved.ok) return resolved.response;
    const { session, page, viewer } = resolved;
    if (!viewer.canWrite) {
      return refuse(
        request,
        deps,
        { session, page, role: viewer.acceptedRole ?? viewer.role },
        { tool: DEFINE_TOOL, reason: 'role' },
        fail(403, 'FORBIDDEN', 'Only the teaching team can define terms')
      );
    }
    const all = url.searchParams.get('all') === '1';
    const q = url.searchParams.get('q');
    const terms = await deps.listCards({
      classroomId: page.classroom_id,
      viewer,
      q,
      limit: all ? LEXICON_ALL_LIMIT : LEXICON_SEARCH_LIMIT,
    });
    // `complete`: this answer is the whole lexicon (every term, no search),
    // so a term missing from it is no longer in it.
    const whole = all && !q?.trim();
    return json(whole ? { terms, complete: true } : { terms });
  });
}

// ── POST /api/lexicon ──────────────────────────────────────────────────────

/** Create, update or delete one term of the classroom. */
export function handleLexiconPost<P extends LexiconApiPage>(
  request: Request,
  deps: LexiconApiDeps<P>
): Promise<Response> {
  return guarded('POST', async () => {
    const read = await readJsonBody(request);
    if (!read.ok) return read.response;
    const { body } = read;
    const intent = body.intent;
    if (intent !== 'create' && intent !== 'update' && intent !== 'delete') {
      return fail(400, 'INVALID', 'Invalid request');
    }
    if ((intent === 'update' || intent === 'delete') && !isRowId(body.term_id)) {
      return fail(400, 'INVALID', 'Invalid request');
    }

    const resolved = await resolveCaller(request, deps, locatorOf(body), DEFINE_TOOL);
    if (!resolved.ok) return resolved.response;
    const { session, page, viewer } = resolved;

    if (!viewer.canWrite) {
      return refuse(
        request,
        deps,
        { session, page, role: viewer.acceptedRole ?? viewer.role },
        { tool: DEFINE_TOOL, reason: 'role' },
        fail(
          403,
          'FORBIDDEN',
          viewer.acceptedRole === null &&
            viewer.role !== null &&
            TEACHING_TEAM_ROLES.has(viewer.role)
            ? 'Accept your invitation to this class to define terms'
            : 'Only the teaching team can define terms'
        )
      );
    }
    // From here the caller is the accepted teaching team, and every check
    // reads their ACCEPTED role.
    const role = viewer.acceptedRole as string;
    const caller = { session, page, role };
    if (session.impersonated) {
      return refuse(
        request,
        deps,
        caller,
        { tool: DEFINE_TOOL, reason: 'impersonating' },
        impersonating()
      );
    }
    const { recordMutationRefusal, pageMutationBlocked } = deps;
    await recordMutationRefusal(
      request,
      {
        userId: session.userId,
        classroom: page.classroom,
        role,
        impersonatedBy: session.impersonatedBy,
      },
      DEFINE_TOOL
    );
    const blocked = pageMutationBlocked(page.classroom, role);
    if (blocked) return classroomRefusal(blocked);

    const actor = await deps.auditActor(
      request,
      { userId: session.userId, membership: { role } },
      WRITE_TOOLS[intent as WriteIntent]
    );
    if (intent === 'delete') {
      const termId = body.term_id as string;
      const { deleted, usedOnPages, otherClassroom } = await deps.deleteTerm({
        classroomId: page.classroom_id,
        termId,
        actor,
      });
      if (!deleted) {
        // Another classroom's term answers exactly as a missing one, recorded.
        if (otherClassroom) {
          await recordMember(request, deps, caller, {
            tool: DEFINE_TOOL,
            reason: 'other_classroom',
          });
        }
        return termNotFound();
      }
      return json({ deleted: true, term_id: termId, used_on_pages: usedOnPages });
    }
    try {
      const term =
        intent === 'create'
          ? await deps.createTerm({
              classroomId: page.classroom_id,
              input: termInput(body),
              actor,
            })
          : await deps.updateTerm({
              classroomId: page.classroom_id,
              termId: body.term_id as string,
              input: termInput(body),
              actor,
            });
      return json({ term });
    } catch (error) {
      if (!deps.isLexiconError(error)) throw error;
      return lexiconRefusal(request, deps, caller, error, DEFINE_TOOL);
    }
  });
}

/** `pageMutationBlocked`'s 403, as this API's `{ error, code }`. */
async function classroomRefusal(blocked: Response): Promise<Response> {
  let code: LexiconApiCode = 'CLASSROOM_LOCKED';
  let message = 'This class is read-only';
  try {
    const body = (await blocked.clone().json()) as { error?: unknown; message?: unknown };
    if (body.error === 'CLASSROOM_UNPUBLISHED') code = 'CLASSROOM_UNPUBLISHED';
    if (typeof body.message === 'string' && body.message) message = body.message;
  } catch {
    // Not JSON: the defaults stand.
  }
  return fail(403, code, message);
}

/**
 * A `LexiconError` as this API's answer. A term, module or "See also" id of
 * another classroom (`otherClassroom`) answers exactly as a missing one, and
 * is recorded first.
 */
async function lexiconRefusal<P extends LexiconApiPage>(
  request: Request,
  deps: LexiconApiDeps<P>,
  caller: RefusedMember,
  error: LexiconApiServiceError,
  tool: string
): Promise<Response> {
  if (error.otherClassroom) {
    await recordMember(request, deps, caller, { tool, reason: 'other_classroom' });
  }
  switch (error.code) {
    case 'NOT_FOUND':
      return termNotFound();
    case 'INVALID':
      return fail(400, 'INVALID', error.message);
    case 'DUPLICATE_TERM':
      return fail(409, 'DUPLICATE_TERM', error.message);
    case 'LIMIT':
      return fail(409, 'LIMIT', error.message);
  }
}

// ── POST /api/lexicon-know ─────────────────────────────────────────────────

/**
 * `{ pageId | classroom, term_id, known }`: tick or untick "Know it" for the
 * signed-in reader. An accepted member of the classroom; allowed while LOCKED
 * (it is their own reader state, not an edit), refused in an UNPUBLISHED
 * classroom for non-owners (the entry rule) and under View as.
 */
export function handleLexiconKnowPost<P extends LexiconApiPage>(
  request: Request,
  deps: LexiconApiDeps<P>
): Promise<Response> {
  return guarded('POST know', async () => {
    const read = await readJsonBody(request);
    if (!read.ok) return read.response;
    const { body } = read;
    if (!isRowId(body.term_id) || typeof body.known !== 'boolean') {
      return fail(400, 'INVALID', 'Invalid request');
    }

    const resolved = await resolveCaller(request, deps, locatorOf(body), KNOW_TOOL);
    if (!resolved.ok) return resolved.response;
    const { session, page, viewer } = resolved;

    const refusal = knowTermsRefusal({
      viewer,
      classroomStatus: page.classroom.status,
      impersonated: session.impersonated,
    });
    if (refusal === 'role' || viewer.acceptedRole === null) {
      // A pending invite: a member, refused on their (pending) role.
      return refuse(
        request,
        deps,
        { session, page, role: viewer.role },
        { tool: KNOW_TOOL, reason: 'role' },
        fail(403, 'FORBIDDEN', 'Accept your invitation to this class to keep track of terms')
      );
    }
    const role = viewer.acceptedRole;
    const caller = { session, page, role };
    if (refusal === 'classroom_unpublished') {
      return refuse(
        request,
        deps,
        caller,
        { tool: KNOW_TOOL, reason: 'classroom_unpublished' },
        fail(403, 'CLASSROOM_UNPUBLISHED', 'This classroom is not open yet')
      );
    }
    if (refusal === 'impersonating') {
      return refuse(
        request,
        deps,
        caller,
        { tool: KNOW_TOOL, reason: 'impersonating' },
        impersonating()
      );
    }

    const actor = await deps.auditActor(
      request,
      { userId: session.userId, membership: { role } },
      'pages:lexicon.know'
    );
    try {
      const { changed } = await deps.setKnown({
        classroomId: page.classroom_id,
        termId: body.term_id,
        userId: session.userId,
        known: body.known,
        actor,
      });
      return json({ known: body.known, changed });
    } catch (error) {
      if (!deps.isLexiconError(error)) throw error;
      return lexiconRefusal(request, deps, caller, error, KNOW_TOOL);
    }
  });
}
