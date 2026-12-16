/**
 * The launch's first two requests, as plain Request → Response handlers for
 * the webapp's resource routes (React Router's origin check skips resource
 * routes; better-auth's router refuses a form post carrying a cookie):
 *
 *  - `handleLtiLogin` (GET|POST /lti/login): the platform's login initiation.
 *    Finds the platform by `iss`, checks the client ID belongs to an approved
 *    install or one awaiting its proof, sets a signed login-state cookie and
 *    redirects to the platform's auth URL. No database write.
 *  - `handleLtiLaunch` (POST /lti/launch): verifies the id_token against the
 *    state cookie, records its nonce once, reads the claims, and when the
 *    launch can lead somewhere stores a 2-minute ticket bound to a Lax cookie
 *    and sends the browser to `/api/auth/lti/continue`.
 *
 * Every refusal is a fixed reason code. The query of these paths (login hints),
 * the form, the id_token, its claims and error texts are never logged.
 */

import * as ltiLaunch from '@classmoji/services/lti-launch';
import { readLaunchClaims } from '@classmoji/services/lti-claims';
import { ltiToolUrls, platformStamp } from '@classmoji/services/lti';
import * as ltiLink from '@classmoji/services/lti-link';
import { clientIp } from '../clientIp.ts';
import { AUTH_SECRET } from '../secret.ts';
import { requestSessionTokens, requestViewingAs } from './confinedHooks.ts';
import {
  expiredStateCookie,
  linkCookieName,
  LTI_BINDING_RE,
  LTI_STATE_TTL_S,
  MAX_LOGIN_STATES,
  readCookie,
  stateCookie,
  stateCookieName,
  stateCookiesOf,
  ticketCookie,
  ticketCookieName,
} from './cookies.ts';
import { IdTokenError, verifyIdToken } from './verifyIdToken.ts';

/** What the link screen says for a refused provider callback's `?error=` code (./linkHooks.ts). */
export { linkCallbackMessage } from './linkHooks.ts';

/** The launch form's size limit. */
export const LTI_LAUNCH_MAX_BYTES = 64 * 1024;

export type LaunchRefusal =
  | 'rate_limited'
  | 'bad_request'
  | 'unknown_platform'
  | 'unknown_client'
  | 'no_state'
  | 'platform_error'
  | 'too_large'
  | 'replayed'
  | 'not_set_up'
  | 'lms_unreachable'
  | string;

/** What the browser is shown for a refusal (the notice screen's reasons). */
function noticeFor(code: LaunchRefusal): ltiLaunch.NoticeReason {
  if (code === 'rate_limited') return 'busy';
  if (code === 'no_state' || code === 'expired' || code === 'bad_iat') return 'expired';
  if (code === 'keys_unreachable' || code === 'lms_unreachable') return 'lms_unreachable';
  if (code === 'not_set_up' || code === 'unknown_platform' || code === 'unknown_client')
    return 'not_set_up';
  return 'refused';
}

function refuse(code: LaunchRefusal, extraCookies: string[] = []): Response {
  console.info(`[lti] launch refused: ${code}`);
  const headers = new Headers({
    location: `/lti/notice?reason=${noticeFor(code)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of extraCookies) headers.append('set-cookie', cookie);
  // A rate-limited launch too: a browser follows no Location on a 429, and
  // the learner would see a blank page in the LMS.
  return new Response(null, { status: 303, headers });
}

const ipKey = (request: Request) => ltiLaunch.ltiHmac('ip', clientIp(request.headers) ?? 'unknown');

/** The request's parameters: the query on a GET, the form on a POST. */
async function readParams(
  request: Request,
  maxBytes: number
): Promise<URLSearchParams | 'too_large' | null> {
  if (request.method === 'GET') return new URL(request.url).searchParams;
  if (request.method !== 'POST') return null;
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > maxBytes) return 'too_large';
  const type = request.headers.get('content-type') ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded')) return null;
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return 'too_large';
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

const param = (params: URLSearchParams, name: string, max = 2048) => {
  const value = params.get(name);
  return value && value.length <= max ? value : null;
};

/** The browser's ticket binding (the screens' loaders read their states with it), or null. */
export function ticketBinding(request: Request): string | null {
  const value = readCookie(request.headers, ticketCookieName());
  return value && LTI_BINDING_RE.test(value) ? value : null;
}

/**
 * The link screen's state for its loader (Classmoji accounts): the browser's
 * link cookie must hold `stateId`, live. `userId` is the user of this
 * state's link session, when the browser holds one (any other session,
 * full or confined, reads as signed out here). `prefillEmail` is the launch's
 * email claim for the create form, on the first signed-out load only (the
 * state's one-use prefill mark). Null when there is no state; `'viewing_as'`
 * when the browser is viewing as someone (the link flow never runs then).
 */
export async function linkScreen(request: Request, stateId: string | null) {
  if (await requestViewingAs(request.headers, AUTH_SECRET)) return 'viewing_as' as const;
  const cookie = ltiLink.parseLinkCookie(readCookie(request.headers, linkCookieName()));
  if (!stateId || !cookie || cookie.stateId !== stateId) return null;
  const state = await ltiLink.readLink(cookie.stateId, cookie.nonce);
  if (!state) return null;
  let userId: string | null = null;
  for (const token of requestSessionTokens(request.headers, AUTH_SECRET)) {
    userId = await ltiLink.linkSessionUser(token, state, cookie.nonce);
    if (userId) break;
  }
  const prefillEmail =
    userId === null ? await ltiLink.takePrefill(stateId, cookie.nonce, state) : null;
  return { stateId, state, userId, prefillEmail };
}

/** GET|POST /lti/login. */
export async function handleLtiLogin(request: Request): Promise<Response> {
  if (!(await ltiLaunch.hitLimit('login_ip', ipKey(request)))) return refuse('rate_limited');
  const params = await readParams(request, 16 * 1024);
  if (params === 'too_large') return refuse('too_large');
  if (!params) return refuse('bad_request');
  const issuer = param(params, 'iss', 255);
  const loginHint = param(params, 'login_hint');
  const clientId = param(params, 'client_id', 255);
  if (!issuer || !loginHint || !clientId) return refuse('bad_request');
  const platform = await ltiLaunch.findPlatformByIssuer(issuer);
  if (!platform || platform.disabled_at) return refuse('unknown_platform');
  if (!(await ltiLaunch.clientKnown(platform.id, clientId))) return refuse('unknown_client');

  const state = ltiLaunch.randomToken(24);
  const nonce = ltiLaunch.randomToken(24);
  const value = ltiLaunch.signValue({
    s: state,
    n: nonce,
    p: platform.id,
    c: clientId,
    e: Date.now() + LTI_STATE_TTL_S * 1000,
  });
  const urls = ltiToolUrls();
  if (!urls) return refuse('not_set_up');
  const target = new URL(platform.auth_url);
  target.searchParams.set('scope', 'openid');
  target.searchParams.set('response_type', 'id_token');
  target.searchParams.set('response_mode', 'form_post');
  target.searchParams.set('prompt', 'none');
  target.searchParams.set('client_id', clientId);
  // Always the fixed launch URL, whatever the request names.
  target.searchParams.set('redirect_uri', urls.redirectUrl);
  target.searchParams.set('login_hint', loginHint);
  const messageHint = param(params, 'lti_message_hint');
  if (messageHint) target.searchParams.set('lti_message_hint', messageHint);
  target.searchParams.set('state', state);
  target.searchParams.set('nonce', nonce);

  const headers = new Headers({
    location: target.toString(),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  // At most five login states: the oldest go first.
  const existing = stateCookiesOf(request.headers);
  for (const [name] of existing.slice(0, Math.max(0, existing.length - (MAX_LOGIN_STATES - 1)))) {
    headers.append('set-cookie', expiredStateCookie(name));
  }
  headers.append('set-cookie', stateCookie(state, value));
  return new Response(null, { status: 302, headers });
}

/** POST /lti/launch. */
export async function handleLtiLaunch(request: Request): Promise<Response> {
  if (request.method !== 'POST') return refuse('bad_request');
  if (!(await ltiLaunch.hitLimit('launch_ip', ipKey(request)))) return refuse('rate_limited');
  const params = await readParams(request, LTI_LAUNCH_MAX_BYTES);
  if (params === 'too_large') return refuse('too_large');
  if (!params) return refuse('bad_request');
  if (params.get('error')) return refuse('platform_error');

  const stateId = param(params, 'state', 64);
  if (!stateId || !LTI_BINDING_RE.test(stateId)) return refuse('no_state');
  const cookieName = stateCookieName(stateId);
  const expire = [expiredStateCookie(cookieName)];
  const raw = stateCookiesOf(request.headers).find(([name]) => name === cookieName)?.[1];
  const state = ltiLaunch.readSignedValue(raw ? decodeURIComponent(raw) : null);
  if (
    !state ||
    state.s !== stateId ||
    typeof state.n !== 'string' ||
    typeof state.p !== 'string' ||
    typeof state.c !== 'string' ||
    typeof state.e !== 'number' ||
    state.e < Date.now()
  ) {
    return refuse('no_state', expire);
  }
  const idToken = param(params, 'id_token', 16_384);
  if (!idToken) return refuse('bad_request', expire);

  const platform = await ltiLaunch.findPlatformById(state.p);
  if (!platform || platform.disabled_at) return refuse('not_set_up', expire);

  // The stamp the token is verified under travels with its claims.
  const stamp = platformStamp(platform);
  let payload: Record<string, unknown>;
  try {
    payload = (await verifyIdToken({
      idToken,
      issuer: platform.issuer,
      keysUrl: platform.keys_url,
      stamp,
      clientId: state.c,
      nonce: state.n,
    })) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof IdTokenError) return refuse(error.code, expire);
    throw error;
  }

  const urls = ltiToolUrls();
  if (!urls) return refuse('not_set_up', expire);
  const claims = readLaunchClaims(payload, platform, {
    clientId: state.c,
    launchUrl: urls.targetLinkUrl,
    platformStamp: stamp,
  });
  if ('refused' in claims) return refuse(claims.refused, expire);

  const expiresAt = new Date(((payload.exp as number) + 60) * 1000);
  if (!(await ltiLaunch.useNonce(state.n, expiresAt))) return refuse('replayed', expire);

  const installKey = `${claims.platformId}|${claims.clientId}|${claims.deploymentId}`;
  if (!(await ltiLaunch.hitLimit('launch_install', ltiLaunch.ltiHmac('install', installKey)))) {
    return refuse('rate_limited', expire);
  }

  // A ticket only when the launch can lead somewhere.
  const lead = await ltiLaunch.launchCanLead(claims, platform);
  if (!lead.lead) return refuse('not_set_up', expire);

  const binding = ltiLaunch.randomToken(32);
  const ticket = await ltiLaunch.storeState('ticket', { claims }, binding, ltiLaunch.TICKET_TTL_MS);
  const headers = new Headers({
    location: `/api/auth/lti/continue?ticket=${encodeURIComponent(ticket)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of expire) headers.append('set-cookie', cookie);
  headers.append('set-cookie', ticketCookie(binding));
  return new Response(null, { status: 303, headers });
}
