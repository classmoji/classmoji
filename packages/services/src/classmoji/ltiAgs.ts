/**
 * Classmoji's calls to an LMS's grade service (LTI Advantage AGS): the access
 * token (OAuth client credentials, with a client assertion signed by
 * Classmoji's tool key) and a score posted to a line item. Every request goes
 * through `ltiFetch` (public https only, pinned address, no redirects, byte
 * caps), and a bearer goes only to the install's API origin.
 *
 * Nothing here logs or returns a token, an assertion or a key: errors carry a
 * fixed code and, for an HTTP answer, its status.
 */

import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { AGS_SCORE_SCOPE } from './ltiClaims.ts';
import { LtiFetchError, ltiFetch, ltiFetchJson, type LtiFetchOptions } from './ltiFetch.ts';
import { dropRetiredPrivateHalves } from './ltiToolKeyRetire.ts';
import { openPrivateJwk, type ToolKeyJwk } from './ltiToolKeySeal.ts';

export { AGS_SCORE_SCOPE };
/** The highest score Classmoji posts: grades are 0-100 everywhere in Classmoji. */
export const SCORE_MAXIMUM = 100;

const TOKEN_MAX_BYTES = 64 * 1024;
const SCORE_MAX_BYTES = 64 * 1024;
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

type KeyDb = Pick<ReturnType<typeof getPrisma>, 'ltiToolKey'>;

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

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/**
 * The client assertion of a client-credentials token request (RFC 7523, as
 * LTI's security framework asks): RS256, `iss` and `sub` the client ID, `aud`
 * the token URL, a short `exp` and a fresh `jti`.
 */
export function signClientAssertion({
  clientId,
  tokenUrl,
  key,
  now = new Date(),
}: {
  clientId: string;
  tokenUrl: string;
  key: { kid: string; jwk: ToolKeyJwk };
  now?: Date;
}): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
  const payload = {
    iss: clientId,
    sub: clientId,
    aud: tokenUrl,
    iat,
    exp: iat + ASSERTION_TTL_S,
    jti: randomUUID(),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const privateKey = createPrivateKey({ key: key.jwk as never, format: 'jwk' });
  return `${input}.${b64url(sign('RSA-SHA256', Buffer.from(input), privateKey))}`;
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

/** Whether an ltiFetch failure may pass on a later try. */
const retryable = (error: LtiFetchError): boolean => {
  if (error.code === 'TIMEOUT' || error.code === 'FETCH_FAILED' || error.code === 'DNS_FAILED') {
    return true;
  }
  if (error.code !== 'HTTP_ERROR') return false;
  const status = error.status ?? 0;
  return status === 401 || status === 408 || status === 429 || status >= 500;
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
 * An access token for the install's grade service: from the cache, else asked
 * of its token URL with a fresh client assertion. Throws `AgsError`:
 * `no_tool_key` (no key can sign, not retried), or the token request's
 * failure (retried when the LMS may answer later: a 401 while it has not yet
 * fetched a new key, a 429, a 5xx, a timeout).
 */
export async function serviceToken(
  install: AgsInstall,
  { now = new Date(), db, __testOnly }: { now?: Date; db?: KeyDb; __testOnly?: AgsFetchSeams } = {}
): Promise<string> {
  const cacheKey = `${install.id}|${AGS_SCORE_SCOPE}`;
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
    client_assertion: signClientAssertion({
      clientId: install.client_id,
      tokenUrl: install.token_url,
      key,
      now,
    }),
    scope: AGS_SCORE_SCOPE,
  }).toString();

  let answer: { access_token?: unknown; expires_in?: unknown };
  try {
    answer = await ltiFetchJson(install.token_url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      maxBytes: TOKEN_MAX_BYTES,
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

/**
 * The AGS score body: a number posts it out of `SCORE_MAXIMUM`, fully graded;
 * null clears what was posted (no `scoreGiven`, not ready).
 */
export function scoreBody(
  { lmsUserId, score }: { lmsUserId: string; score: number | null },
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
      };
}

export type PostScoreOutcome =
  | { posted: true }
  /** Refused for good (an auditor who cannot be graded, a gone line item, a refused URL): not retried. */
  | { posted: false; refused: string; status?: number };

/**
 * Whether a refusal is the LMS's answer about the score itself (a 4xx other
 * than 401 and 403: a 400, a 404 for a gone line item, a 422), so sending that
 * same score to that line item again would be refused again. An auth or
 * permission answer (401, 403) is not, nor a refusal with no HTTP status (the
 * URL, the address or the answer refused by `ltiFetch`).
 */
export function refusesScore({ status }: { status?: number }): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403;
}

/**
 * Posts one score to a line item for one LMS user. A 401 drops the cached
 * token and tries once more with a new one. A refusal no retry can fix (a
 * 4xx other than 401, 408 and 429; a URL or origin ltiFetch refuses) answers
 * `refused`; anything a later try may fix throws a retryable `AgsError`.
 */
export async function postScore(
  {
    install,
    apiOrigin,
    lineitemUrl,
    lmsUserId,
    score,
    timestamp,
  }: {
    install: AgsInstall;
    apiOrigin: string;
    lineitemUrl: string;
    lmsUserId: string;
    score: number | null;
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
  const body = JSON.stringify(scoreBody({ lmsUserId, score }, timestamp));
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await serviceToken(install, options);
    try {
      await ltiFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.ims.lis.v1.score+json' },
        body,
        bearer: { token, origin: apiOrigin },
        maxBytes: SCORE_MAX_BYTES,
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
        refused: error.code.toLowerCase(),
        ...(error.status ? { status: error.status } : {}),
      };
    }
  }
  throw new AgsError('score_unauthorized', { status: 401, retry: true });
}
