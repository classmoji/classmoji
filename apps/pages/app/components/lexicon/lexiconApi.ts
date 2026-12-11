import { asLexiconCard, type LexiconCard } from './types.ts';

/**
 * The pages app's lexicon endpoints, called with a plain `fetch` (JSON body,
 * same-origin credentials) the way the reader's `/api/page-sections` calls
 * are, so a refusal or a network error stays with the caller and never
 * reaches the host's error page.
 *
 * - `POST /api/lexicon-know` `{ pageId, term_id, known }` → `{ known, changed }`
 * - `GET /api/lexicon?pageId=&all=1` → `{ terms, complete: true }` (every term
 *   of the class; `complete` says the answer is the whole lexicon)
 * - `POST /api/lexicon` `{ pageId, intent: 'create' | 'update', … }` → `{ term }`
 * - `POST /api/lexicon` `{ pageId, intent: 'delete', term_id }` → `{ deleted }`
 *
 * Each call names its classroom by a `LexiconLocator`: a page of it (the
 * editor and the reader) or its slug (the Lexicon page, which belongs to no
 * page). The server reads the classroom from it, never from anything else
 * the client sends.
 *
 * Errors come back as `{ error: sentence, code }`; the sentence is what the
 * person is shown.
 */

export const LEXICON_KNOW_PATH = '/api/lexicon-know';
export const LEXICON_PATH = '/api/lexicon';

/** How a call names its classroom: one of the two, never both. */
export type LexiconLocator = { pageId: string } | { classroom: string };

/** The locator's one field, for a request body. */
const locatorFields = (locator: LexiconLocator): Record<string, string> =>
  'pageId' in locator ? { pageId: locator.pageId } : { classroom: locator.classroom };

/** A lexicon call that did not do what was asked: the sentence to show. */
export class LexiconRequestError extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = 'LexiconRequestError';
    this.code = code;
  }
}

const NETWORK_FAILED = 'Couldn’t reach the server. Check your connection and try again.';
const TIMED_OUT = 'The server took too long to answer. Try again.';

/** How long a call may take before it ends in `TIMED_OUT`. */
export const LEXICON_REQUEST_TIMEOUT_MS = 15_000;

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const body = (await response.json().catch(() => null)) as unknown;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function refusal(body: Record<string, unknown> | null, fallback: string): LexiconRequestError {
  const message = typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
  const code = typeof body?.code === 'string' ? body.code : null;
  return new LexiconRequestError(message, code);
}

/**
 * One call to a lexicon endpoint: the answer's JSON object, or a
 * `LexiconRequestError` with the sentence to show (the server's, or
 * `fallback`; its own for a timeout or a network failure).
 */
async function send(url: string, init: RequestInit, fallback: string) {
  const signal = AbortSignal.timeout(LEXICON_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'same-origin', ...init, signal });
  } catch {
    throw new LexiconRequestError(signal.aborted ? TIMED_OUT : NETWORK_FAILED);
  }
  const body = await readJson(response);
  if (signal.aborted && !body) throw new LexiconRequestError(TIMED_OUT);
  if (!response.ok || !body || typeof body.error === 'string') throw refusal(body, fallback);
  return body;
}

/** Tick or untick "Know it". Resolves with the state the server now holds. */
export async function setTermKnown(
  apiBase: string,
  locator: LexiconLocator,
  termId: string,
  known: boolean
): Promise<boolean> {
  const body = await send(
    `${apiBase}${LEXICON_KNOW_PATH}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...locatorFields(locator), term_id: termId, known }),
    },
    'Couldn’t save “Know it”. Try again.'
  );
  return typeof body.known === 'boolean' ? body.known : known;
}

/**
 * Every term of the class, A to Z (`all=1`: up to the classroom's cap, so the
 * whole lexicon). `complete` is true only when the server says the answer is
 * the whole lexicon, so that a term missing from it is no longer in it; any
 * other answer (a server that caps the list) holds only some of the terms.
 */
export async function listLexiconTerms(
  apiBase: string,
  pageId: string
): Promise<{ terms: LexiconCard[]; complete: boolean }> {
  const params = new URLSearchParams({ pageId, all: '1' });
  const body = await send(
    `${apiBase}${LEXICON_PATH}?${params.toString()}`,
    { method: 'GET', headers: { accept: 'application/json' } },
    'Couldn’t load the class’s terms.'
  );
  const terms = Array.isArray(body.terms) ? body.terms : [];
  return {
    terms: terms.map(asLexiconCard).filter((card): card is LexiconCard => card !== null),
    complete: body.complete === true,
  };
}

export interface NewTermInput {
  term: string;
  definition: string;
  aliases?: string[];
  example?: string | null;
  /** The term's module (one of the class's), or null for none. */
  module_id?: string | null;
  /** "See also": terms of the same class, in order (at most `LEXICON_LIMITS.maxRelated`). */
  related_ids?: string[];
}

/** A change to a term: only the fields given change; `[]` clears "See also". */
export interface TermUpdateInput {
  term?: string;
  definition?: string;
  aliases?: string[];
  example?: string | null;
  /** null takes the term out of its module. */
  module_id?: string | null;
  related_ids?: string[];
}

const SAVE_FAILED = 'Couldn’t save the term. Try again.';

function postTerm(apiBase: string, payload: Record<string, unknown>, fallback: string) {
  return send(
    `${apiBase}${LEXICON_PATH}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    },
    fallback
  );
}

async function writeTerm(apiBase: string, payload: Record<string, unknown>) {
  const body = await postTerm(apiBase, payload, SAVE_FAILED);
  const card = asLexiconCard(body.term);
  if (!card) throw new LexiconRequestError(SAVE_FAILED);
  return card;
}

/** Make a term for the class. */
export function createLexiconTerm(
  apiBase: string,
  locator: LexiconLocator,
  input: NewTermInput
): Promise<LexiconCard> {
  return writeTerm(apiBase, { ...locatorFields(locator), intent: 'create', ...input });
}

/** Change a term (only the fields given). */
export function updateLexiconTerm(
  apiBase: string,
  locator: LexiconLocator,
  termId: string,
  input: TermUpdateInput
): Promise<LexiconCard> {
  return writeTerm(apiBase, {
    ...locatorFields(locator),
    intent: 'update',
    term_id: termId,
    ...input,
  });
}

/**
 * Delete a term (its marks on pages stay as plain words). A term no longer
 * there answers `NOT_FOUND`, as every write on it does.
 */
export async function deleteLexiconTerm(
  apiBase: string,
  locator: LexiconLocator,
  termId: string
): Promise<void> {
  await postTerm(
    apiBase,
    { ...locatorFields(locator), intent: 'delete', term_id: termId },
    'Couldn’t delete the term. Try again.'
  );
}

/** The error a write on a term answers when the term is not in the class (any more). */
export const isTermGone = (error: unknown): boolean =>
  error instanceof LexiconRequestError && error.code === 'NOT_FOUND';
