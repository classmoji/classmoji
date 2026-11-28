/**
 * classmoji error relay: the browsers' first-party Sentry tunnel.
 *
 * The browser SDK (`tunnel` option) posts each envelope here instead of to
 * Sentry's ingest host, which ad and privacy blockers refuse. This Worker
 * checks that the envelope names OUR Sentry project and forwards the bytes to
 * that project's ingest, unchanged, carrying nothing that identifies the
 * visitor. It is not a general relay: any other DSN is refused, so it cannot be
 * used to send data to someone else's Sentry project.
 *
 *   POST    /e   an envelope (the SDK's plain-text POST)
 *   OPTIONS /e   CORS preflight
 *   anything else: 404 (unknown path) or 405 (other method on /e)
 *
 * Kept apart from `index.ts` because workerd reads every named export of the
 * entry module as a handler: a constant exported from there fails the deploy.
 */
import { clientKey } from './clientKey.ts';
import { configuredDsn, ingestUrl, parseDsn, sameDsn } from './dsn.ts';
import { envelopeHeader, readCappedBody } from './envelope.ts';

/** The one path served. Chosen so no generic EasyPrivacy/uBlock rule matches it. */
export const TUNNEL_PATH = '/e';

/** How long Sentry's ingest gets before the browser is told 502. */
export const UPSTREAM_TIMEOUT_MS = 10_000;

/** Seconds a rate-limited client is told to wait (the binding's period). */
export const RATE_LIMIT_RETRY_AFTER = '60';

/** A Workers rate-limit binding (wrangler.jsonc `ratelimits`). */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Bindings, vars and secrets declared in `wrangler.jsonc`. */
export interface Env {
  /** The Sentry DSN envelopes must name (secret, from Infisical's root `SENTRY_DSN`). */
  SENTRY_DSN?: string;
  /** Per-client limit: 600 envelopes a minute per address (IPv6 by /64). Absent locally. */
  ERRORS_RATE_LIMIT?: RateLimitBinding;
  /** The deployed version, echoed as `X-Worker-Version` so CI can tell which one answers. */
  CF_VERSION_METADATA?: { id?: string };
}

/**
 * Headers the SDK reads from the reply to back off (`makeFetchTransport` in
 * `@sentry/browser`). A cross-origin fetch only exposes them when listed.
 */
const PASSED_THROUGH = ['X-Sentry-Rate-Limits', 'Retry-After'];

/**
 * Every response's headers. CORS is `*` without credentials: the SDK never
 * sends cookies or auth (its fetch is cross-origin with the default
 * `credentials: same-origin`), the guard is the DSN check, not the caller's
 * origin, and an allowlist would have to track every app host, devport and
 * environment. CORS is on refusals too, or the browser would see a network
 * error instead of the status and `Retry-After`.
 */
function finalize(response: Response, env: Env): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', PASSED_THROUGH.join(', '));
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  const version = env.CF_VERSION_METADATA?.id;
  if (version) headers.set('X-Worker-Version', version);
  return new Response(response.body, { status: response.status, headers });
}

/** A short plain-text refusal. Never echoes anything the request sent. */
function refuse(status: number, reason: string, extra: Record<string, string> = {}): Response {
  return new Response(`${reason}\n`, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...extra },
  });
}

/** One log line per refusal: the reason only, never the address, DSN or body. */
function logRefusal(status: number, reason: string): void {
  console.warn(`[errors] ${status} ${reason}`);
}

/**
 * What an unexpected error is logged as: its name only. A message can quote
 * what it failed on (a URL with the DSN's key, a header, part of the body),
 * and these lines are kept by Cloudflare's logs.
 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function overLimit(env: Env, request: Request): Promise<boolean> {
  const binding = env.ERRORS_RATE_LIMIT;
  // No binding (local `wrangler dev` without one, tests): no limit.
  if (!binding || typeof binding.limit !== 'function') return false;
  try {
    const { success } = await binding.limit({ key: clientKey(request.headers) });
    return !success;
  } catch (error) {
    // A failing limiter must not drop error reports; the DSN check still holds.
    console.error(`[errors] rate limit binding failed (${errorName(error)}); request allowed`);
    return false;
  }
}

/**
 * A fresh header set for Sentry: the content type, and the request's `Origin`
 * when it has one. The Origin names the page's site (one of ours), not the
 * visitor, and Sentry's per-project "Allowed Domains" filter reads it; without
 * it that filter could not apply to relayed events. Nothing else from the
 * request: no cookie, Referer, User-Agent, X-Forwarded-For, X-Real-IP or
 * cf-connecting-ip. Sentry takes the browser from the event itself
 * (`request.headers.User-Agent` on errors, `user_agent.original` on spans),
 * and the SDK marks every envelope `infer_ip: never`, so nothing is lost. The
 * platform adds only `CF-Worker` (our zone) to a subrequest to a
 * non-Cloudflare origin such as Sentry's ingest; the client-IP headers are
 * ours to send, and we send none.
 */
function upstreamHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-sentry-envelope' };
  const origin = request.headers.get('Origin');
  if (origin) headers.Origin = origin;
  return headers;
}

async function handle(request: Request, env: Env): Promise<Response> {
  const dsn = configuredDsn(env.SENTRY_DSN);
  // Fail closed: without a DSN there is no project to check against.
  if (!dsn) return refuse(503, 'not configured');

  const { pathname } = new URL(request.url);
  if (pathname !== TUNNEL_PATH) return refuse(404, 'not found');

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  if (request.method !== 'POST') {
    return refuse(405, 'method not allowed', { Allow: 'POST, OPTIONS' });
  }

  if (await overLimit(env, request)) {
    logRefusal(429, 'rate-limited');
    return refuse(429, 'too many requests', { 'Retry-After': RATE_LIMIT_RETRY_AFTER });
  }

  const body = await readCappedBody(request);
  if (!body.ok) {
    logRefusal(413, 'too-large');
    return refuse(413, 'envelope too large');
  }

  const header = envelopeHeader(body.bytes);
  if (!header) {
    logRefusal(400, 'malformed');
    return refuse(400, 'malformed envelope');
  }
  if (header.dsn === undefined) {
    logRefusal(400, 'no-dsn');
    return refuse(400, 'envelope names no dsn');
  }
  const named = parseDsn(header.dsn);
  if (!named || !sameDsn(named, dsn)) {
    logRefusal(403, 'dsn-not-allowed');
    return refuse(403, 'dsn not allowed');
  }

  let upstream: Response;
  try {
    upstream = await fetch(ingestUrl(dsn), {
      method: 'POST',
      headers: upstreamHeaders(request),
      body: body.bytes,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed';
    logRefusal(502, `upstream-${reason}`);
    return refuse(502, 'upstream unavailable');
  }

  // The status and the back-off headers go back to the SDK; Sentry's body
  // (an event id) is not needed and is not passed on.
  await upstream.body?.cancel().catch(() => {});
  const headers: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  if (upstream.status >= 500) logRefusal(upstream.status, 'upstream-error');
  return new Response(null, { status: upstream.status, headers });
}

/** The Worker's handler (`src/index.ts` exports it as the default). */
export const relay = {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return finalize(await handle(request, env), env);
    } catch (error) {
      console.error(`[errors] unhandled error (${errorName(error)})`);
      return finalize(refuse(500, 'internal error'), env);
    }
  },
} satisfies ExportedHandler<Env>;
