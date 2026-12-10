import { LEXICON_KNOW_PATH, LEXICON_PATH, LexiconRequestError } from '../lexiconApi.ts';

/**
 * The Lexicon page's calls to the lexicon API. The page belongs to no page of
 * the class, so it names its classroom by slug (`classroom`); the server
 * reads the classroom from it and applies the same rules as for a page.
 *
 * - `POST /api/lexicon` `{ classroom, intent: 'create' | 'update' | 'delete', … }`
 * - `POST /api/lexicon-know` `{ classroom, term_id, known }`
 *
 * A refusal throws `LexiconRequestError` with the server's sentence.
 */

const NETWORK_FAILED = 'Couldn’t reach the server. Check your connection and try again.';
const TIMED_OUT = 'The server took too long to answer. Try again.';
const TIMEOUT_MS = 15_000;

async function post(
  path: string,
  payload: Record<string, unknown>,
  fallback: string
): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  } catch {
    throw new LexiconRequestError(signal.aborted ? TIMED_OUT : NETWORK_FAILED);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !body || typeof body !== 'object' || typeof body.error === 'string') {
    const message = typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
    throw new LexiconRequestError(message, typeof body?.code === 'string' ? body.code : null);
  }
  return body;
}

/** The term fields the page's form sends (the server checks each one). */
export interface LexiconPageTermInput {
  term: string;
  definition: string;
  aliases: string[];
  example: string | null;
  /** Omitted: the module stays as it is (an update). Null: no module. */
  module_id?: string | null;
}

const SAVE_FAILED = 'Couldn’t save the term. Try again.';

export async function createTerm(classroom: string, input: LexiconPageTermInput): Promise<void> {
  await post(LEXICON_PATH, { classroom, intent: 'create', ...input }, SAVE_FAILED);
}

export async function updateTerm(
  classroom: string,
  termId: string,
  input: LexiconPageTermInput
): Promise<void> {
  await post(LEXICON_PATH, { classroom, intent: 'update', term_id: termId, ...input }, SAVE_FAILED);
}

export async function deleteTerm(classroom: string, termId: string): Promise<void> {
  await post(
    LEXICON_PATH,
    { classroom, intent: 'delete', term_id: termId },
    'Couldn’t delete the term. Try again.'
  );
}

/** Tick or untick "Know it"; resolves with the state the server now holds. */
export async function setKnown(
  classroom: string,
  termId: string,
  known: boolean
): Promise<boolean> {
  const body = await post(
    LEXICON_KNOW_PATH,
    { classroom, term_id: termId, known },
    'Couldn’t save “Know it”. Try again.'
  );
  return typeof body.known === 'boolean' ? body.known : known;
}
