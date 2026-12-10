import { asLexiconCard, type LexiconCard } from './types.ts';

/**
 * The pages app's lexicon endpoints, called with a plain `fetch` (JSON body,
 * same-origin credentials) the way the reader's `/api/page-sections` calls
 * are, so a refusal or a network error stays with the caller and never
 * reaches the host's error page.
 *
 * - `POST /api/lexicon-know` `{ pageId, term_id, known }` → `{ known, changed }`
 * - `GET /api/lexicon?pageId=&all=1` → `{ terms }` (every term of the class)
 * - `POST /api/lexicon` `{ pageId, intent: 'create' | 'update', … }` → `{ term }`
 *
 * The page names the classroom: the server reads it from the page, never
 * from anything else the client sends.
 *
 * Errors come back as `{ error: sentence, code }`; the sentence is what the
 * person is shown.
 */

export const LEXICON_KNOW_PATH = '/api/lexicon-know';
export const LEXICON_PATH = '/api/lexicon';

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
  pageId: string,
  termId: string,
  known: boolean
): Promise<boolean> {
  const body = await send(
    `${apiBase}${LEXICON_KNOW_PATH}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pageId, term_id: termId, known }),
    },
    'Couldn’t save “Know it”. Try again.'
  );
  return typeof body.known === 'boolean' ? body.known : known;
}

/**
 * Every term of the class, A to Z (`all=1`: up to the classroom's cap, so the
 * whole lexicon): a term missing from the answer is no longer in it.
 */
export async function listLexiconTerms(apiBase: string, pageId: string): Promise<LexiconCard[]> {
  const params = new URLSearchParams({ pageId, all: '1' });
  const body = await send(
    `${apiBase}${LEXICON_PATH}?${params.toString()}`,
    { method: 'GET', headers: { accept: 'application/json' } },
    'Couldn’t load the class’s terms.'
  );
  const terms = Array.isArray(body.terms) ? body.terms : [];
  return terms.map(asLexiconCard).filter((card): card is LexiconCard => card !== null);
}

export interface NewTermInput {
  term: string;
  definition: string;
  aliases?: string[];
  example?: string | null;
  /** The term's module (one of the class's), or null for none. */
  module_id?: string | null;
}

export interface TermUpdateInput {
  term?: string;
  definition?: string;
  aliases?: string[];
  example?: string | null;
  /** null takes the term out of its module. */
  module_id?: string | null;
}

async function writeTerm(apiBase: string, payload: Record<string, unknown>, fallback: string) {
  const body = await send(
    `${apiBase}${LEXICON_PATH}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    },
    fallback
  );
  const card = asLexiconCard(body.term);
  if (!card) throw new LexiconRequestError(fallback);
  return card;
}

/** Make a term for the page's class. */
export function createLexiconTerm(
  apiBase: string,
  pageId: string,
  input: NewTermInput
): Promise<LexiconCard> {
  return writeTerm(
    apiBase,
    { pageId, intent: 'create', ...input },
    'Couldn’t save the term. Try again.'
  );
}

/** Change a term (only the fields given). */
export function updateLexiconTerm(
  apiBase: string,
  pageId: string,
  termId: string,
  input: TermUpdateInput
): Promise<LexiconCard> {
  return writeTerm(
    apiBase,
    { pageId, intent: 'update', term_id: termId, ...input },
    'Couldn’t save the term. Try again.'
  );
}
