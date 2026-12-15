/**
 * The launch's id_token check: RS256 over the platform's public keys, fetched
 * through `ltiFetch` (https on 443, a public address pinned at connect, no
 * redirects, 64 KB, the key set read by `ltiSigningKeys`) and cached per keys
 * URL. A platform uses cached keys only if they were fetched after its last
 * edit (`platformStamp`: its `updated_at`, which every edit moves), so keys
 * fetched before an edit are fetched again after it, in every process, once;
 * platforms sharing a keys URL share its fetch. An unknown `kid` or a
 * signature that fails refetches the keys once, then not again for a minute
 * (per keys URL, whatever the stamp), so a platform's key rotation is picked
 * up while a forged token cannot make us fetch on every request.
 *
 * Checks here: the signature, `iss`, `aud` holding the client ID, `azp` (equal
 * to it when present; required when `aud` names several), `exp`, `iat` within
 * ten minutes, and the nonce matching the login state. The claims themselves
 * (message type, version, target link, deployment, roles, product family) are
 * read by `readLaunchClaims`. Errors are reason codes only: the token, its
 * claims and the error text are never logged.
 */

import {
  createLocalJWKSet,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import {
  LTI_KEYS_MAX_BYTES,
  ltiFetchJson,
  LtiFetchError,
  ltiSigningKeys,
} from '@classmoji/services/lti-fetch';

export type IdTokenRefusal =
  | 'malformed'
  | 'bad_alg'
  | 'keys_unreachable'
  | 'no_key'
  | 'bad_signature'
  | 'bad_iss'
  | 'bad_aud'
  | 'bad_azp'
  | 'expired'
  | 'bad_iat'
  | 'bad_nonce';

export class IdTokenError extends Error {
  readonly code: IdTokenRefusal;
  constructor(code: IdTokenRefusal) {
    super(code);
    this.code = code;
    this.name = 'IdTokenError';
  }
}

/** How long fetched keys are kept; and the least time between refetches for one URL. */
export const KEYS_TTL_MS = 60 * 60 * 1000;
export const KEYS_REFETCH_MIN_MS = 60 * 1000;
/** The furthest back an `iat` may be (and the clock skew allowed ahead). */
export const IAT_MAX_AGE_S = 10 * 60;
const CLOCK_SKEW_S = 60;

interface KeysEntry {
  keys: ReturnType<typeof createLocalJWKSet>;
  fetchedAt: number;
  /**
   * The latest platform edit these keys were fetched after: the fetch's
   * start, or the stamp of the platform it was fetched for when that is
   * later (the database's clock may run ahead of this process's).
   */
  freshFor: number;
}

const keysCache = new Map<string, KeysEntry>();
/** Each keys URL's last fetch: when it started, and the latest edit it came after. */
const lastFetch = new Map<string, { at: number; freshFor: number }>();

/** Drops cached keys and the refetch clock (tests; a platform edit is seen through its stamp). */
export function forgetPlatformKeys(keysUrl?: string): void {
  if (keysUrl) {
    keysCache.delete(keysUrl);
    lastFetch.delete(keysUrl);
  } else {
    keysCache.clear();
    lastFetch.clear();
  }
}

type FetchKeys = (url: string) => Promise<unknown>;
const defaultFetchKeys: FetchKeys = url => ltiFetchJson(url, { maxBytes: LTI_KEYS_MAX_BYTES });

async function fetchKeys(keysUrl: string, stamp: number, fetcher: FetchKeys): Promise<KeysEntry> {
  const startedAt = Date.now();
  const freshFor = Math.max(startedAt, stamp);
  lastFetch.set(keysUrl, { at: startedAt, freshFor });
  let body: unknown;
  try {
    body = await fetcher(keysUrl);
  } catch (error) {
    if (error instanceof LtiFetchError || error instanceof Error)
      throw new IdTokenError('keys_unreachable');
    throw error;
  }
  const keys = ltiSigningKeys(body);
  if (!keys) throw new IdTokenError('keys_unreachable');
  const entry: KeysEntry = {
    keys: createLocalJWKSet({ keys } as JSONWebKeySet),
    fetchedAt: Date.now(),
    freshFor,
  };
  // A fetch that finishes after a later one (started for a later edit) does
  // not replace that one's keys.
  const stored = keysCache.get(keysUrl);
  if (!stored || stored.freshFor <= entry.freshFor) keysCache.set(keysUrl, entry);
  return entry;
}

/**
 * Whether the keys may be fetched now: a minute since this URL's last fetch,
 * or no fetch of it since the platform's last edit (the one fetch an edit
 * needs; edits are a platform admin's, never a launch's).
 */
const mayFetch = (keysUrl: string, stamp: number) => {
  const last = lastFetch.get(keysUrl);
  return !last || Date.now() - last.at >= KEYS_REFETCH_MIN_MS || last.freshFor < stamp;
};

export interface VerifyIdTokenInput {
  idToken: string;
  issuer: string;
  keysUrl: string;
  /** The platform's stamp (`platformStamp`); keys fetched before it are not used. */
  stamp: number;
  clientId: string;
  nonce: string;
  /** Tests only: the keys fetch. */
  fetchKeys?: FetchKeys;
  /** Tests only: the clock (ms). */
  now?: number;
}

/**
 * Verifies a launch id_token and answers its payload, or throws IdTokenError
 * with a reason code.
 */
export async function verifyIdToken(input: VerifyIdTokenInput): Promise<JWTPayload> {
  const { idToken, issuer, keysUrl, stamp, clientId, nonce } = input;
  if (typeof input.fetchKeys === 'function' && !process.env.VITEST) {
    throw new Error('verifyIdToken test seams are for tests only');
  }
  const fetcher = input.fetchKeys ?? defaultFetchKeys;
  if (typeof idToken !== 'string' || idToken.length > 16_384 || idToken.split('.').length !== 3) {
    throw new IdTokenError('malformed');
  }
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(idToken);
  } catch {
    throw new IdTokenError('malformed');
  }
  if (header.alg !== 'RS256') throw new IdTokenError('bad_alg');

  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const verifyWith = async (entry: KeysEntry) =>
    jwtVerify(idToken, entry.keys, {
      algorithms: ['RS256'],
      issuer,
      audience: clientId,
      clockTolerance: CLOCK_SKEW_S,
      currentDate: new Date(nowSeconds * 1000),
    });

  let entry = keysCache.get(keysUrl);
  // Fetched before the platform's last edit: never used.
  if (entry && entry.freshFor < stamp) entry = undefined;
  if (!entry || Date.now() - entry.fetchedAt > KEYS_TTL_MS) {
    if (mayFetch(keysUrl, stamp)) entry = await fetchKeys(keysUrl, stamp, fetcher);
    // A fetch failed less than a minute ago: wait it out rather than fetch per launch.
    else if (!entry) throw new IdTokenError('keys_unreachable');
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await verifyWith(entry));
  } catch (error) {
    const keyProblem =
      error instanceof errors.JWKSNoMatchingKey ||
      error instanceof errors.JWSSignatureVerificationFailed ||
      error instanceof errors.JWKSMultipleMatchingKeys;
    if (!keyProblem) throw refusalFor(error);
    if (!mayFetch(keysUrl, stamp)) {
      throw new IdTokenError(
        error instanceof errors.JWKSNoMatchingKey ? 'no_key' : 'bad_signature'
      );
    }
    entry = await fetchKeys(keysUrl, stamp, fetcher);
    try {
      ({ payload } = await verifyWith(entry));
    } catch (retryError) {
      throw refusalFor(retryError);
    }
  }

  // `azp`: equal to our client ID when present; required when `aud` names several.
  const aud = payload.aud;
  if (Array.isArray(aud) && aud.length > 1 && payload.azp === undefined) {
    throw new IdTokenError('bad_azp');
  }
  if (payload.azp !== undefined && payload.azp !== clientId) throw new IdTokenError('bad_azp');
  if (typeof payload.exp !== 'number') throw new IdTokenError('expired');
  if (
    typeof payload.iat !== 'number' ||
    payload.iat < nowSeconds - IAT_MAX_AGE_S ||
    payload.iat > nowSeconds + CLOCK_SKEW_S
  ) {
    throw new IdTokenError('bad_iat');
  }
  if (typeof payload.nonce !== 'string' || payload.nonce !== nonce)
    throw new IdTokenError('bad_nonce');
  return payload;
}

function refusalFor(error: unknown): IdTokenError {
  if (error instanceof IdTokenError) return error;
  if (error instanceof errors.JWTExpired) return new IdTokenError('expired');
  if (error instanceof errors.JWKSNoMatchingKey) return new IdTokenError('no_key');
  if (error instanceof errors.JWSSignatureVerificationFailed)
    return new IdTokenError('bad_signature');
  if (error instanceof errors.JWKSMultipleMatchingKeys) return new IdTokenError('bad_signature');
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === 'iss') return new IdTokenError('bad_iss');
    if (error.claim === 'aud') return new IdTokenError('bad_aud');
    if (error.claim === 'iat' || error.claim === 'nbf') return new IdTokenError('bad_iat');
    if (error.claim === 'exp') return new IdTokenError('expired');
  }
  if (error instanceof errors.JOSEAlgNotAllowed) return new IdTokenError('bad_alg');
  return new IdTokenError('malformed');
}
