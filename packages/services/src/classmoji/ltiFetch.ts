/**
 * Every call Classmoji makes to an LMS server (an LTI platform's keys, and
 * its token, grade and roster services) goes through `ltiFetch`, under the
 * rules of the media import's `safeUrlFetch`:
 *  - https on port 443 only, no credentials in the URL;
 *  - every address the host resolves to must be public, and the connection is
 *    pinned to the address checked (`@classmoji/services/public-address`), so
 *    a second DNS answer never reaches the socket;
 *  - no redirects (a 3xx is refused); a connect timeout (from the DNS lookup
 *    to the answer's status and headers), a body timeout (from those to the
 *    last byte) and an overall deadline; a byte cap on the bytes received,
 *    whatever `Content-Length` says;
 *  - a bearer token goes only to the origin it was issued for: a request that
 *    names a bearer for another origin is refused before anything is sent.
 *
 * On Node (the webapp, Trigger tasks, apps/admin on Fly) it is Node's own
 * `https` with a pinned `lookup`: it never follows a redirect and needs no
 * dependency beyond Node. On Cloudflare Workers (apps/admin, which probes a
 * platform's keys when it is saved) node:https refuses a `lookup` option, and
 * none is needed: a Worker's fetch() cannot reach private or loopback
 * addresses, whatever a name resolves to. There it is one fetch() with
 * redirects returned, not followed (and refused like any 3xx), under the same
 * URL rules, IP-literal check, timeouts and byte cap.
 *
 * Errors are `LtiFetchError` with a stable code; messages never carry a
 * response body, a token or a key.
 */

import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { isWorkerd } from '@classmoji/utils';
import {
  createPinnedLookup,
  defaultResolveAll,
  isBlockedAddress,
  type ResolveAll,
  type ResolvedAddress,
} from '../net/publicAddress.ts';

/** The largest key set Classmoji reads from a platform. */
export const LTI_KEYS_MAX_BYTES = 64 * 1024;
/** The most keys a platform's key set may hold. */
export const LTI_KEYS_MAX_COUNT = 50;

/** A public JSON Web Key, as a platform's key set publishes it. */
export type LtiPublicJwk = { kty: 'RSA'; n: string; e: string; [member: string]: unknown };

/** An RSA public key a launch could be signed with (no private members, not an encryption key). */
const isSigningJwk = (key: unknown): key is LtiPublicJwk => {
  if (!key || typeof key !== 'object') return false;
  const k = key as Record<string, unknown>;
  return (
    k.kty === 'RSA' &&
    typeof k.n === 'string' &&
    typeof k.e === 'string' &&
    (k.use === undefined || k.use === 'sig') &&
    k.d === undefined
  );
};

/**
 * The one check of a platform's key set, read by a platform save's probe and
 * by a launch's key fetch alike: the RSA signing keys of a JWKS answer, or
 * null when it is not a key set Classmoji accepts (no `keys` array, none, more
 * than LTI_KEYS_MAX_COUNT keys, or no RSA signing key among them). Keys of
 * other kinds, encryption keys and keys with private members are left out.
 */
export function ltiSigningKeys(body: unknown): LtiPublicJwk[] | null {
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > LTI_KEYS_MAX_COUNT) return null;
  const signing = keys.filter(isSigningJwk);
  return signing.length > 0 ? signing : null;
}
/** The largest page of a roster or line-item list. */
export const LTI_PAGE_MAX_BYTES = 1024 * 1024;
/** How many pages a paged read follows. */
export const LTI_PAGE_LIMIT = 50;

export type LtiFetchErrorCode =
  | 'BAD_URL'
  | 'BLOCKED_ADDRESS'
  | 'DNS_FAILED'
  | 'REDIRECT_REFUSED'
  | 'HTTP_ERROR'
  | 'TOO_LARGE'
  | 'TIMEOUT'
  | 'FETCH_FAILED'
  | 'BEARER_ORIGIN_REFUSED'
  | 'BAD_RESPONSE';

export class LtiFetchError extends Error {
  readonly code: LtiFetchErrorCode;
  readonly status?: number;
  /**
   * The start of a non-2xx answer's body, only when the caller asked for it
   * (`errorBodyMaxBytes`): at most that many bytes, cut there. Never logged.
   */
  get body(): string | undefined {
    return this.#body;
  }
  readonly #body: string | undefined;
  constructor(code: LtiFetchErrorCode, status?: number, body?: string) {
    super(`LMS request failed: ${code}${status ? ` (${status})` : ''}`);
    this.name = 'LtiFetchError';
    this.code = code;
    if (status !== undefined) this.status = status;
    this.#body = body;
  }
}

export interface LtiFetchResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** What `send` answers: status, headers and the body as received chunks. */
export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  chunks: AsyncIterable<Uint8Array | string>;
  destroy(): void;
}

export interface LtiFetchOptions {
  method?: 'GET' | 'POST';
  /** Sent as is; never an `authorization` header (use `bearer`). */
  headers?: Record<string, string>;
  body?: string;
  maxBytes: number;
  /** From the DNS lookup to the answer's status and headers (`CONNECT_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
  /** From the answer's status and headers to its last byte (`BODY_TIMEOUT_MS`). */
  bodyTimeoutMs?: number;
  /** The whole request, DNS to the last byte (the two above together, unless set). */
  timeoutMs?: number;
  /** A bearer token and the one origin it may go to. */
  bearer?: { token: string; origin: string };
  /**
   * Read this many bytes at most of a non-2xx answer's body into the
   * `HTTP_ERROR`'s `body` (an uncompressed one only), for a caller that tells
   * refusals apart by what the LMS said. Unset: the body is not read.
   */
  errorBodyMaxBytes?: number;
  /** Test seams, refused outside Vitest. */
  __testOnly?: {
    resolveAll?: ResolveAll;
    send?: (url: URL, pinned: ResolvedAddress, init: SendInit) => Promise<RawResponse>;
  };
}

interface SendInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/**
 * The connect and body timeouts. The connect timeout runs to the answer's
 * headers, so it is the LMS's time to answer (a roster page it builds slowly
 * included); the body of at most 1 MB then has 5 s. Together (15 s) they bound
 * one request. A course sync bounds its requests together by its own LMS
 * budget (`COURSE_SYNC_LMS_BUDGET_MS`), inside its task's 15-minute run.
 */
const CONNECT_TIMEOUT_MS = 10_000;
const BODY_TIMEOUT_MS = 5_000;
const MAX_URL_LENGTH = 4096;

function parseUrl(raw: string): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new LtiFetchError('BAD_URL');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LtiFetchError('BAD_URL');
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) {
    throw new LtiFetchError('BAD_URL');
  }
  if (!url.hostname) throw new LtiFetchError('BAD_URL');
  return url;
}

/** The IP literal a URL names, when it names one (`[…]` stripped). */
const literalHost = (hostname: string) =>
  hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

async function resolvePublic(hostname: string, resolveAll: ResolveAll): Promise<ResolvedAddress> {
  const host = literalHost(hostname);
  const literal = isIP(host);
  if (literal !== 0) {
    if (isBlockedAddress(host)) throw new LtiFetchError('BLOCKED_ADDRESS');
    return { address: host, family: literal === 6 ? 6 : 4 };
  }
  let records: ResolvedAddress[];
  try {
    records = await resolveAll(host);
  } catch {
    throw new LtiFetchError('DNS_FAILED');
  }
  if (!Array.isArray(records) || records.length === 0) throw new LtiFetchError('DNS_FAILED');
  if (records.some(r => isBlockedAddress(r.address))) throw new LtiFetchError('BLOCKED_ADDRESS');
  return records.find(r => r.family === 4) ?? records[0]!;
}

/** One https request over a connection pinned to `pinned` (Node). */
async function send(url: URL, pinned: ResolvedAddress, init: SendInit): Promise<RawResponse> {
  const { request: httpsRequest } = await import('node:https');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: init.method,
        headers: init.headers,
        lookup: createPinnedLookup(url.hostname, pinned) as never,
        signal: init.signal,
        agent: false,
      },
      res => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          chunks: res,
          destroy: () => res.destroy(),
        });
      }
    );
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/**
 * One request through the platform's fetch() (Cloudflare Workers): redirects
 * come back as they are, and the body is read as it streams. fetch() there
 * decodes a compressed body itself, so the encoding and length it was sent
 * with are dropped from the headers (the byte cap counts the decoded bytes).
 */
async function sendWithFetch(url: URL, init: SendInit): Promise<RawResponse> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    redirect: 'manual',
  });
  const headers: IncomingHttpHeaders = {};
  response.headers.forEach((value, name) => {
    if (name !== 'content-encoding' && name !== 'content-length') headers[name] = value;
  });
  const body = response.body;
  return {
    status: response.status,
    headers,
    chunks: body ?? (async function* () {})(),
    destroy: () => {
      body?.cancel().catch(() => {});
    },
  };
}

/**
 * Fetches `raw` under the rules above and answers its status, headers and
 * body (text). A non-2xx status is refused as `HTTP_ERROR` with the status.
 */
export async function ltiFetch(raw: string, opts: LtiFetchOptions): Promise<LtiFetchResponse> {
  const { maxBytes } = opts;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('ltiFetch: maxBytes must be a positive integer');
  }
  if (opts.__testOnly && process.env.VITEST !== 'true') {
    throw new Error('ltiFetch: test seams are only available under test');
  }
  const url = parseUrl(raw);
  const headers: Record<string, string> = {
    'user-agent': 'Classmoji-LTI/1.0 (+https://classmoji.io)',
    accept: 'application/json',
    'accept-encoding': 'identity',
  };
  for (const [name, value] of Object.entries(opts.headers ?? {})) {
    if (name.toLowerCase() === 'authorization' || name.toLowerCase() === 'cookie') {
      throw new TypeError('ltiFetch: pass a bearer through `bearer`, never as a header');
    }
    headers[name.toLowerCase()] = value;
  }
  if (opts.bearer) {
    if (url.origin !== new URL(opts.bearer.origin).origin) {
      throw new LtiFetchError('BEARER_ORIGIN_REFUSED');
    }
    headers.authorization = `Bearer ${opts.bearer.token}`;
  }

  // Each timeout aborts the request: the connect one until the answer's
  // headers arrive, then the body one; the overall deadline throughout.
  const deadline = new AbortController();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const abortAfter = (ms: number) => {
    const timer = setTimeout(() => deadline.abort(), ms);
    timer.unref?.();
    timers.push(timer);
    return timer;
  };
  const connectMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const bodyMs = opts.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  abortAfter(opts.timeoutMs ?? connectMs + bodyMs);
  const connectTimer = abortAfter(connectMs);
  let response: RawResponse | null = null;
  try {
    const init: SendInit = {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body,
      signal: deadline.signal,
    };
    const onWorkers = isWorkerd() && !opts.__testOnly?.send;
    if (onWorkers) {
      // An IP literal never goes through DNS: check it here. A name needs no
      // check, as a Worker's fetch() reaches public addresses only.
      const host = literalHost(url.hostname);
      if (isIP(host) !== 0 && isBlockedAddress(host)) throw new LtiFetchError('BLOCKED_ADDRESS');
    }
    const pinned = onWorkers
      ? null
      : await Promise.race([
          resolvePublic(url.hostname, opts.__testOnly?.resolveAll ?? defaultResolveAll),
          new Promise<never>((_, reject) =>
            deadline.signal.addEventListener('abort', () => reject(new LtiFetchError('TIMEOUT')), {
              once: true,
            })
          ),
        ]);
    try {
      response =
        pinned === null
          ? await sendWithFetch(url, init)
          : await (opts.__testOnly?.send ?? send)(url, pinned, init);
    } catch (error) {
      if (error instanceof LtiFetchError) throw error;
      throw new LtiFetchError(deadline.signal.aborted ? 'TIMEOUT' : 'FETCH_FAILED');
    }
    // Connected: the body has its own time from here.
    clearTimeout(connectTimer);
    abortAfter(bodyMs);
    const { status } = response;
    if (status >= 300 && status < 400) throw new LtiFetchError('REDIRECT_REFUSED', status);
    if (status < 200 || status >= 300) {
      const start = opts.errorBodyMaxBytes
        ? await bodyStart(response, opts.errorBodyMaxBytes)
        : null;
      throw new LtiFetchError('HTTP_ERROR', status, start ?? undefined);
    }
    const encoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
    if (encoding.split(',').some(token => token.trim() !== 'identity' && token.trim() !== '')) {
      throw new LtiFetchError('BAD_RESPONSE');
    }
    const declared = Number(response.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) throw new LtiFetchError('TOO_LARGE');

    const parts: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of response.chunks) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
        total += bytes.byteLength;
        if (total > maxBytes) throw new LtiFetchError('TOO_LARGE');
        parts.push(bytes);
      }
    } catch (error) {
      if (error instanceof LtiFetchError) throw error;
      throw new LtiFetchError(deadline.signal.aborted ? 'TIMEOUT' : 'FETCH_FAILED');
    }
    return { status, headers: response.headers, body: Buffer.concat(parts).toString('utf8') };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    try {
      response?.destroy();
    } catch {
      // already closed
    }
  }
}

/**
 * The first `max` bytes of an answer's body as text, or null when it is
 * compressed or its read fails. Stops reading at `max`.
 */
async function bodyStart(response: RawResponse, max: number): Promise<string | null> {
  const encoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (encoding.split(',').some(token => token.trim() !== 'identity' && token.trim() !== '')) {
    return null;
  }
  const parts: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response.chunks) {
      const bytes = Buffer.from(chunk);
      parts.push(bytes.subarray(0, max - total));
      total += bytes.byteLength;
      if (total >= max) break;
    }
  } catch {
    return null;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** `ltiFetch`, then the body parsed as JSON (`BAD_RESPONSE` when it is not). */
export async function ltiFetchJson<T = unknown>(raw: string, opts: LtiFetchOptions): Promise<T> {
  const response = await ltiFetch(raw, opts);
  try {
    return JSON.parse(response.body) as T;
  } catch {
    throw new LtiFetchError('BAD_RESPONSE');
  }
}
