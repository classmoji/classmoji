/**
 * Classmoji's calls to an LMS's grade service (LTI Advantage AGS): the access
 * token (OAuth client credentials, with a client assertion signed by
 * Classmoji's tool key, for one scope), a score posted to a line item, and
 * the course's line items (found by the assignment id they are tagged with,
 * or made). Every request goes through `ltiFetch` (public https only, pinned
 * address, no redirects, byte caps), and a bearer goes only to the origin its
 * caller hands it (`apiOrigin`): the URL's own, as `lmsCallOrigin` allows it.
 * A URL comes from a signed claim, or from the LMS's answer on the origin
 * called (a line item it finds or makes, a roster's next page).
 *
 * Nothing here logs or returns a token, an assertion or a key: errors carry a
 * fixed code and, for an HTTP answer, its status.
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { importJWK, SignJWT } from 'jose';
import { AGS_SCORE_SCOPE } from './ltiClaims.ts';
import {
  LTI_PAGE_LIMIT,
  LTI_PAGE_MAX_BYTES,
  LtiFetchError,
  ltiFetch,
  ltiFetchJson,
  type LtiFetchOptions,
} from './ltiFetch.ts';
import { dropRetiredPrivateHalves } from './ltiToolKeyRetire.ts';
import { openPrivateJwk, type ToolKeyJwk } from './ltiToolKeySeal.ts';

export { AGS_SCORE_SCOPE };
/**
 * The AGS scope that lets a tool list and make the course's line items
 * (gradebook columns): asked for by gradebook sync only.
 */
export const AGS_LINEITEM_SCOPE = 'https://purl.imsglobal.org/spec/lti-ags/scope/lineitem';
/**
 * The AGS scope that lets a tool read line items and change none: asked for by
 * the read after a score's 404 that decides whether its line item is gone.
 */
export const AGS_LINEITEM_READ_SCOPE =
  'https://purl.imsglobal.org/spec/lti-ags/scope/lineitem.readonly';
/** The scope that lets a tool read the course's roster (Names and Role Provisioning). */
export const NRPS_SCOPE =
  'https://purl.imsglobal.org/spec/lti-nrps/scope/contextmembership.readonly';
/** The scopes Classmoji asks a token for, one at a time. */
export type AgsScope =
  | typeof AGS_SCORE_SCOPE
  | typeof AGS_LINEITEM_SCOPE
  | typeof AGS_LINEITEM_READ_SCOPE
  | typeof NRPS_SCOPE;
/** The highest score Classmoji posts: grades are 0-100 everywhere in Classmoji. */
export const SCORE_MAXIMUM = 100;

const TOKEN_MAX_BYTES = 64 * 1024;
const SCORE_MAX_BYTES = 64 * 1024;
/** How much of a refused call's answer is read for its reason. */
const ERROR_BODY_BYTES = 4096;
const ASSERTION_TTL_S = 5 * 60;
/** A cached token is dropped this long before the LMS says it expires. */
const TOKEN_EARLY_EXPIRY_MS = 60 * 1000;

/** Why a call to the LMS did not go through. `retry` says whether trying later may help. */
export class AgsError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retry: boolean;
  constructor(code: string, { status, retry }: { status?: number; retry: boolean }) {
    super(`LMS grade service: ${code}${status ? ` (${status})` : ''}`);
    this.name = 'AgsError';
    this.code = code;
    this.retry = retry;
    if (status !== undefined) this.status = status;
  }
}

/** Test seams for ltiFetch, passed through (refused outside Vitest by ltiFetch itself). */
export type AgsFetchSeams = LtiFetchOptions['__testOnly'];

// ─── The tool key and the client assertion ────────────────────────────────────

export type KeyDb = Pick<ReturnType<typeof getPrisma>, 'ltiToolKey'>;

/**
 * The key Classmoji signs with now: one whose `signs_from` has come, that has
 * not retired, and whose private half opens under the current secret (the
 * newest such). Null when there is none. A retired key's private half is
 * dropped first (`dropRetiredPrivateHalves`, as a key made does).
 */
export async function signingKey(
  now = new Date(),
  db: KeyDb = getPrisma()
): Promise<{ kid: string; jwk: ToolKeyJwk } | null> {
  await dropRetiredPrivateHalves(now, db);
  const rows = await db.ltiToolKey.findMany({
    where: {
      private_key: { not: null },
      signs_from: { lte: now },
      OR: [{ retired_at: null }, { retired_at: { gt: now } }],
    },
    orderBy: { signs_from: 'desc' },
    select: { kid: true, private_key: true },
  });
  for (const row of rows) {
    try {
      return { kid: row.kid, jwk: openPrivateJwk(row.private_key!) };
    } catch {
      // Sealed under an earlier secret: it cannot sign.
    }
  }
  return null;
}

/** A JWT of `payload`, signed RS256 with the tool key `key` (header `kid` names it). */
export async function signWithToolKey(
  payload: Record<string, unknown>,
  key: { kid: string; jwk: ToolKeyJwk }
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: key.kid })
    .sign(await importJWK(key.jwk, 'RS256'));
}

/**
 * The client assertion of a client-credentials token request (RFC 7523, as
 * LTI's security framework asks): RS256, `iss` and `sub` the client ID, `aud`
 * the token URL, a short `exp` and a fresh `jti`.
 */
export async function signClientAssertion({
  clientId,
  tokenUrl,
  key,
  now = new Date(),
}: {
  clientId: string;
  tokenUrl: string;
  key: { kid: string; jwk: ToolKeyJwk };
  now?: Date;
}): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return signWithToolKey(
    {
      iss: clientId,
      sub: clientId,
      aud: tokenUrl,
      iat,
      exp: iat + ASSERTION_TTL_S,
      jti: randomUUID(),
    },
    key
  );
}

// ─── The access token ─────────────────────────────────────────────────────────

/**
 * Tokens per install and scope, kept in this process until shortly before they
 * expire. Each is good only for the platform stamp, client ID and token URL it
 * was asked with: a platform edit moves the stamp, so every process asks again.
 */
const tokenCache = new Map<
  string,
  { token: string; expiresAt: number; stamp: number; clientId: string; tokenUrl: string }
>();

/** Forgets every cached token (tests; and a platform answering 401 to one). */
export function clearTokenCache(installId?: string) {
  if (!installId) return tokenCache.clear();
  for (const key of tokenCache.keys()) if (key.startsWith(`${installId}|`)) tokenCache.delete(key);
}

/**
 * Whether a refusal is Canvas's rate limit: a 403 (a 429 only where the school
 * turned that on) whose plain-text body is `403 Forbidden (Rate Limit
 * Exceeded)`. The body is the only sign: its `X-Rate-Limit-Remaining` is on
 * every answer, and can show room left on a refused one. Read only when the
 * call asked for the error body (`ERROR_BODY_BYTES`), as every call here does.
 */
const rateLimited = (error: LtiFetchError): boolean =>
  error.status === 429 ||
  (error.status === 403 && /\brate limit exceeded\b/i.test(error.body ?? ''));

/** Whether an ltiFetch failure may pass on a later try. */
const retryable = (error: LtiFetchError): boolean => {
  if (error.code === 'TIMEOUT' || error.code === 'FETCH_FAILED' || error.code === 'DNS_FAILED') {
    return true;
  }
  if (error.code !== 'HTTP_ERROR') return false;
  const status = error.status ?? 0;
  return status === 401 || status === 408 || status >= 500 || rateLimited(error);
};

/**
 * The install a grade service call is made for: its client ID and token URL,
 * and its platform's stamp (`platformStamp`).
 */
export interface AgsInstall {
  id: string;
  client_id: string;
  token_url: string;
  stamp: number;
}

/**
 * An access token for one of the install's services (`scope`, the score scope
 * when omitted): from the cache, else asked of its token URL with a fresh
 * client assertion. Throws `AgsError`:
 * `no_tool_key` (no key can sign, not retried), or the token request's
 * failure (retried when the LMS may answer later: a 401 while it has not yet
 * fetched a new key, a rate limit, a 5xx, a timeout).
 */
export async function serviceToken(
  install: AgsInstall,
  {
    now = new Date(),
    db,
    __testOnly,
    scope = AGS_SCORE_SCOPE,
  }: { now?: Date; db?: KeyDb; __testOnly?: AgsFetchSeams; scope?: AgsScope } = {}
): Promise<string> {
  const cacheKey = `${install.id}|${scope}`;
  const cached = tokenCache.get(cacheKey);
  if (
    cached &&
    cached.expiresAt > now.getTime() &&
    cached.stamp === install.stamp &&
    cached.clientId === install.client_id &&
    cached.tokenUrl === install.token_url
  ) {
    return cached.token;
  }

  const key = await signingKey(now, db);
  if (!key) throw new AgsError('no_tool_key', { retry: false });
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: await signClientAssertion({
      clientId: install.client_id,
      tokenUrl: install.token_url,
      key,
      now,
    }),
    scope,
  }).toString();

  let answer: { access_token?: unknown; expires_in?: unknown };
  try {
    answer = await ltiFetchJson(install.token_url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      maxBytes: TOKEN_MAX_BYTES,
      errorBodyMaxBytes: ERROR_BODY_BYTES,
      ...(__testOnly ? { __testOnly } : {}),
    });
  } catch (error) {
    if (error instanceof LtiFetchError) {
      throw new AgsError(`token_${error.code.toLowerCase()}`, {
        status: error.status,
        retry: retryable(error),
      });
    }
    throw error;
  }
  const token = typeof answer?.access_token === 'string' ? answer.access_token : '';
  if (!token || token.length > 8192) throw new AgsError('token_bad_response', { retry: true });
  const seconds =
    typeof answer.expires_in === 'number' && Number.isFinite(answer.expires_in)
      ? answer.expires_in
      : 3600;
  tokenCache.set(cacheKey, {
    token,
    expiresAt: now.getTime() + Math.max(seconds * 1000 - TOKEN_EARLY_EXPIRY_MS, 0),
    stamp: install.stamp,
    clientId: install.client_id,
    tokenUrl: install.token_url,
  });
  return token;
}

// ─── Scores ───────────────────────────────────────────────────────────────────

/** A line item's score service: `<line item>/scores`, before any query string. */
export function scoresUrl(lineitemUrl: string): string {
  const url = new URL(lineitemUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/scores`;
  return url.toString();
}

/** Canvas's own part of a score: what the score says about the submission. */
export const CANVAS_SUBMISSION_KEY = 'https://canvas.instructure.com/lti/submission';

/**
 * The AGS score body: a number posts it out of `SCORE_MAXIMUM`, fully graded;
 * null clears what was posted (no `scoreGiven`, not ready).
 *
 * `handedInAt` is when the scored work was handed in, sent as the submission's
 * time. Without it Canvas takes each score for a new submission made as the
 * score arrives: on-time work graded after the due date shows late (and loses
 * points to the course's late penalty), and each new score uses up an attempt. For a
 * score with no work behind it (null: a missed deadline's 0), Canvas is told
 * that nothing was submitted (`canvas`; another LMS gets the score alone).
 * A time ahead of the score's own (a commit dated by a wrong clock) is sent as
 * the score's: Canvas refuses a score whose submission is in the future.
 */
export function scoreBody(
  {
    lmsUserId,
    score,
    handedInAt,
    canvas,
  }: { lmsUserId: string; score: number | null; handedInAt: Date | null; canvas: boolean },
  timestamp: Date
) {
  return score === null
    ? {
        userId: lmsUserId,
        activityProgress: 'Initialized',
        gradingProgress: 'NotReady',
        timestamp: timestamp.toISOString(),
      }
    : {
        userId: lmsUserId,
        scoreGiven: score,
        scoreMaximum: SCORE_MAXIMUM,
        activityProgress: 'Completed',
        gradingProgress: 'FullyGraded',
        timestamp: timestamp.toISOString(),
        ...(handedInAt
          ? {
              submission: {
                submittedAt: (handedInAt < timestamp ? handedInAt : timestamp).toISOString(),
              },
            }
          : {}),
        ...(!handedInAt && canvas ? { [CANVAS_SUBMISSION_KEY]: { new_submission: false } } : {}),
      };
}

export type PostScoreOutcome =
  | { posted: true }
  /** Refused for good (an auditor who cannot be graded, a gone line item, a refused URL): not retried. */
  | { posted: false; refused: string; status?: number };

/**
 * Whether a refusal is the LMS's answer about the score itself (a 4xx other
 * than 401 and 403: a 400, a 404 for a gone line item, a 422), which the
 * target keeps for staff to see. An auth or permission answer (401, 403) is
 * about the call, not the score, nor is a refusal with no HTTP status (the
 * URL, the address or the answer refused by `ltiFetch`).
 */
export function refusesScore({ status }: { status?: number }): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403;
}

/**
 * Posts one score to a line item for one LMS user. A 401 drops the cached
 * token and tries once more with a new one. A refusal no retry can fix (a
 * 4xx other than 401, 408 and a rate limit; a URL or origin ltiFetch refuses)
 * answers `refused`; anything a later try may fix throws a retryable `AgsError`.
 */
export async function postScore(
  {
    install,
    apiOrigin,
    lineitemUrl,
    lmsUserId,
    score,
    handedInAt,
    canvas,
    timestamp,
  }: {
    install: AgsInstall;
    apiOrigin: string;
    lineitemUrl: string;
    lmsUserId: string;
    score: number | null;
    /** When the scored work was handed in; null for none (`scoreBody`). */
    handedInAt: Date | null;
    /** The platform is Canvas (`scoreBody`). */
    canvas: boolean;
    timestamp: Date;
  },
  options: { now?: Date; db?: KeyDb; __testOnly?: AgsFetchSeams } = {}
): Promise<PostScoreOutcome> {
  let url: string;
  try {
    url = scoresUrl(lineitemUrl);
  } catch {
    return { posted: false, refused: 'bad_url' };
  }
  const body = JSON.stringify(scoreBody({ lmsUserId, score, handedInAt, canvas }, timestamp));
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await serviceToken(install, options);
    try {
      await ltiFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.ims.lis.v1.score+json' },
        body,
        bearer: { token, origin: apiOrigin },
        maxBytes: SCORE_MAX_BYTES,
        errorBodyMaxBytes: ERROR_BODY_BYTES,
        ...(options.__testOnly ? { __testOnly: options.__testOnly } : {}),
      });
      return { posted: true };
    } catch (error) {
      if (!(error instanceof LtiFetchError)) throw error;
      if (error.code === 'HTTP_ERROR' && error.status === 401 && attempt === 0) {
        clearTokenCache(install.id);
        continue;
      }
      if (retryable(error)) {
        throw new AgsError(`score_${error.code.toLowerCase()}`, {
          status: error.status,
          retry: true,
        });
      }
      return {
        posted: false,
        refused: unpublishedRefusal(error) ? 'unpublished' : error.code.toLowerCase(),
        ...(error.status ? { status: error.status } : {}),
      };
    }
  }
  throw new AgsError('score_unauthorized', { status: 401, retry: true });
}

/**
 * Whether a refused score's answer says the LMS assignment is not published:
 * Canvas answers such a score with a 422 whose error message names it
 * (`{"errors":{"message":"This assignment is still unpublished"}}`). The same
 * status answers other refusals (a user who is not a student, a concluded
 * course), so only that message counts; anything else is a plain refusal.
 */
function unpublishedRefusal(error: LtiFetchError): boolean {
  if (error.status !== 422 || !error.body) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.body);
  } catch {
    return false;
  }
  const errors = (parsed as { errors?: unknown } | null)?.errors;
  const message =
    errors && typeof errors === 'object' && !Array.isArray(errors)
      ? (errors as { message?: unknown }).message
      : undefined;
  return typeof message === 'string' && /\bunpublished\b/i.test(message);
}

// ─── Paged reads and line items ───────────────────────────────────────────────

/** The `rel="next"` URL of an RFC 8288 `Link` header, or null. */
export function nextLink(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return null;
  for (const part of value.split(/,(?=\s*<)/)) {
    const match = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
    if (!match) continue;
    const rels = /(?:^|;)\s*rel\s*=\s*"?([^";]+)"?/i.exec(match[2]!);
    if (rels && rels[1]!.split(/\s+/).some(rel => rel.toLowerCase() === 'next')) return match[1]!;
  }
  return null;
}

/** An ltiFetch failure of a call under `scope`, as a retryable or final `AgsError`. */
function callError(prefix: string, error: unknown): unknown {
  if (!(error instanceof LtiFetchError)) return error;
  return new AgsError(`${prefix}_${error.code.toLowerCase()}`, {
    status: error.status,
    retry: retryable(error),
  });
}

/**
 * Every page of a paged service read (`Link: rel="next"`), each with a bearer
 * for `scope`: at most `maxPages` (`LTI_PAGE_LIMIT`) pages of at most
 * `LTI_PAGE_MAX_BYTES`, and no page once `maxTotalBytes` have been read. A
 * next page off the origin called is refused (`ltiFetch` sends no bearer there).
 * `complete` is false when pages were left unread at a limit, or once
 * `outOfTime` answers true (the caller's time budget). A 401 drops the cached
 * token and asks once more.
 */
export async function readPages(
  {
    install,
    apiOrigin,
    url,
    scope,
    accept,
    prefix,
    maxPages = LTI_PAGE_LIMIT,
    maxTotalBytes = Infinity,
  }: {
    install: AgsInstall;
    apiOrigin: string;
    url: string;
    scope: AgsScope;
    accept: string;
    /** The error codes' prefix (`roster`, `lineitems`). */
    prefix: string;
    maxPages?: number;
    maxTotalBytes?: number;
  },
  options: {
    now?: Date;
    db?: KeyDb;
    outOfTime?: () => boolean;
    __testOnly?: AgsFetchSeams;
  } = {}
): Promise<{ pages: unknown[]; complete: boolean }> {
  const pages: unknown[] = [];
  let next: string | null = url;
  let retried = false;
  let bytes = 0;
  const { outOfTime, ...callOptions } = options;
  while (
    next &&
    pages.length < Math.min(maxPages, LTI_PAGE_LIMIT) &&
    bytes < maxTotalBytes &&
    !outOfTime?.()
  ) {
    const token = await serviceToken(install, { ...callOptions, scope });
    let response;
    try {
      response = await ltiFetch(next, {
        headers: { accept },
        bearer: { token, origin: apiOrigin },
        maxBytes: LTI_PAGE_MAX_BYTES,
        errorBodyMaxBytes: ERROR_BODY_BYTES,
        ...(options.__testOnly ? { __testOnly: options.__testOnly } : {}),
      });
    } catch (error) {
      if (error instanceof LtiFetchError && error.status === 401 && !retried) {
        retried = true;
        clearTokenCache(install.id);
        continue;
      }
      throw callError(prefix, error);
    }
    bytes += Buffer.byteLength(response.body);
    try {
      pages.push(JSON.parse(response.body));
    } catch {
      throw new AgsError(`${prefix}_bad_response`, { retry: true });
    }
    next = nextLink(response.headers.link);
  }
  return { pages, complete: next === null };
}

const LINEITEM_TYPE = 'application/vnd.ims.lis.v2.lineitem+json';
const LINEITEM_CONTAINER_TYPE = 'application/vnd.ims.lis.v2.lineitemcontainer+json';
const LINEITEM_MAX_BYTES = 64 * 1024;

/** A line item as Classmoji reads it: its URL, and the resource id and tag it was made with. */
export interface LineItem {
  id: string;
  resourceId: string | null;
  tag: string | null;
}

const asLineItem = (value: unknown): LineItem | null => {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || item.id.length > 2048) return null;
  return {
    id: item.id,
    resourceId: typeof item.resourceId === 'string' ? item.resourceId : null,
    tag: typeof item.tag === 'string' ? item.tag : null,
  };
};

/**
 * The course's line item made for `resourceId` with `tag` (AGS's `resource_id`
 * and `tag` filters, which a platform must support; each answer checked again
 * here), whose URL is on the origin called; null when there is none, and
 * refused (`lineitem_off_origin`) when the only one is off it.
 * Only the first page is read: a filtered answer holds at most the one item.
 */
export async function findLineItem(
  {
    install,
    apiOrigin,
    lineitemsUrl,
    resourceId,
    tag,
  }: {
    install: AgsInstall;
    apiOrigin: string;
    lineitemsUrl: string;
    resourceId: string;
    tag: string;
  },
  options: { now?: Date; db?: KeyDb; __testOnly?: AgsFetchSeams } = {}
): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(lineitemsUrl);
  } catch {
    throw new AgsError('lineitems_bad_url', { retry: false });
  }
  url.searchParams.set('resource_id', resourceId);
  url.searchParams.set('tag', tag);
  const { pages } = await readPages(
    {
      install,
      apiOrigin,
      url: url.toString(),
      scope: AGS_LINEITEM_SCOPE,
      accept: LINEITEM_CONTAINER_TYPE,
      prefix: 'lineitems',
      maxPages: 1,
    },
    options
  );
  let offOrigin = false;
  for (const page of pages) {
    if (!Array.isArray(page)) continue;
    for (const raw of page) {
      const item = asLineItem(raw);
      if (!item || item.resourceId !== resourceId || item.tag !== tag) continue;
      if (onOrigin(item.id, apiOrigin)) return item.id;
      offOrigin = true;
    }
  }
  // The item exists, off the origin called: no score could be posted there, and
  // making another would only add a column each run.
  if (offOrigin) throw new AgsError('lineitem_off_origin', { retry: false });
  return null;
}

const onOrigin = (value: string, origin: string) => {
  try {
    return new URL(value).origin === new URL(origin).origin;
  } catch {
    return false;
  }
};

/**
 * Makes a line item (a gradebook column) out of `SCORE_MAXIMUM`, labelled
 * `label` and tagged with `resourceId` and `tag`; answers its URL. An answer
 * whose URL is off the origin called is refused (`lineitem_off_origin`): no
 * score could be posted there.
 */
export async function createLineItem(
  {
    install,
    apiOrigin,
    lineitemsUrl,
    label,
    resourceId,
    tag,
  }: {
    install: AgsInstall;
    apiOrigin: string;
    lineitemsUrl: string;
    label: string;
    resourceId: string;
    tag: string;
  },
  options: { now?: Date; db?: KeyDb; __testOnly?: AgsFetchSeams } = {}
): Promise<string> {
  const body = JSON.stringify({
    scoreMaximum: SCORE_MAXIMUM,
    label: label.trim().slice(0, 255) || 'Assignment',
    resourceId,
    tag,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await serviceToken(install, { ...options, scope: AGS_LINEITEM_SCOPE });
    let response;
    try {
      response = await ltiFetch(lineitemsUrl, {
        method: 'POST',
        headers: { 'content-type': LINEITEM_TYPE, accept: LINEITEM_TYPE },
        body,
        bearer: { token, origin: apiOrigin },
        maxBytes: LINEITEM_MAX_BYTES,
        errorBodyMaxBytes: ERROR_BODY_BYTES,
        ...(options.__testOnly ? { __testOnly: options.__testOnly } : {}),
      });
    } catch (error) {
      if (error instanceof LtiFetchError && error.status === 401 && attempt === 0) {
        clearTokenCache(install.id);
        continue;
      }
      throw callError('lineitem', error);
    }
    let item: LineItem | null = null;
    try {
      item = asLineItem(JSON.parse(response.body));
    } catch {
      // not JSON
    }
    if (!item) throw new AgsError('lineitem_bad_response', { retry: true });
    if (!onOrigin(item.id, apiOrigin)) {
      throw new AgsError('lineitem_off_origin', { retry: false });
    }
    return item.id;
  }
  throw new AgsError('lineitem_unauthorized', { status: 401, retry: true });
}

/**
 * Whether a line item is still in the LMS: a read of it answers it (true) or
 * a 404 (false). Any other refusal or failure throws its `AgsError` (a token
 * request for a scope the install was not granted included), so only the
 * LMS's own "not found" ever marks a line item gone. Read with the read-only
 * line-item scope unless `scope` names the full one (gradebook sync, which
 * holds it already).
 */
export async function lineItemExists(
  {
    install,
    apiOrigin,
    lineitemUrl,
  }: { install: AgsInstall; apiOrigin: string; lineitemUrl: string },
  {
    scope = AGS_LINEITEM_READ_SCOPE,
    ...options
  }: {
    now?: Date;
    db?: KeyDb;
    __testOnly?: AgsFetchSeams;
    scope?: typeof AGS_LINEITEM_READ_SCOPE | typeof AGS_LINEITEM_SCOPE;
  } = {}
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await serviceToken(install, { ...options, scope });
    try {
      await ltiFetch(lineitemUrl, {
        headers: { accept: LINEITEM_TYPE },
        bearer: { token, origin: apiOrigin },
        maxBytes: LINEITEM_MAX_BYTES,
        errorBodyMaxBytes: ERROR_BODY_BYTES,
        ...(options.__testOnly ? { __testOnly: options.__testOnly } : {}),
      });
      return true;
    } catch (error) {
      if (error instanceof LtiFetchError && error.status === 401 && attempt === 0) {
        clearTokenCache(install.id);
        continue;
      }
      if (error instanceof LtiFetchError && error.code === 'HTTP_ERROR' && error.status === 404) {
        return false;
      }
      throw callError('lineitem', error);
    }
  }
  throw new AgsError('lineitem_unauthorized', { status: 401, retry: true });
}
