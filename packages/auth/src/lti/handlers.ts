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
 * Inside the LMS page's frame (`isFramedRequest`) the login state and ticket
 * cookies are partitioned, and a login naming `lti_storage_target` also
 * stores the state in the platform's storage (`storagePutPage`). A framed
 * launch whose state cookie did not come back reads it from there
 * (`storageGetPage`) and posts again with it; that second post is taken only
 * from this site's own page (`sameOriginPost`), so a state from another
 * browser's login never stands in for this browser's.
 *
 *  - `handleLtiResume` (POST /lti/resume): the new tab's half of a framed
 *    launch that needs a screen a frame may not show (./handoff.ts).
 *
 * Every refusal is a fixed reason code. The query of these paths (login hints),
 * the form, the id_token, its claims and error texts are never logged.
 */

import { decodeJwt } from 'jose';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import {
  hostOf,
  readDeepLinkingClaims,
  readLaunchClaims,
  type DeepLinkClaims,
  type DeepLinkRefusal,
} from '@classmoji/services/lti-claims';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { ltiToolUrls, platformStamp } from '@classmoji/services/lti';
import * as ltiLink from '@classmoji/services/lti-link';
import { clientIp } from '../clientIp.ts';
import { AUTH_SECRET } from '../secret.ts';
import { requestSessionTokens, requestViewingAs } from './confinedHooks.ts';
import { sameOriginPost } from './crossSite.ts';
import {
  expiredStateCookie,
  isFramedRequest,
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
import {
  escapeHtml,
  framedPage,
  noticePage,
  STORAGE_TARGET_RE,
  STORAGE_VALUE_MAX,
  storageGetPage,
  storageOrigin,
  storagePutPage,
} from './framePages.ts';
import { openInNewTab, takeHandoff, verifiedLaunchFrameOrigins } from './handoff.ts';
import { IdTokenError, verifyIdToken } from './verifyIdToken.ts';

/** What the link screen says for a refused provider callback's `?error=` code (./linkHooks.ts). */
export { linkCallbackMessage } from './linkHooks.ts';
/** The deep linking screens' pages (the webapp's picker, response and finish routes). */
export { deepLinkResponsePage, escapeHtml, framedPage, noticePage } from './framePages.ts';
/** The one check that a POST came from a page of the webapp itself. */
export { sameOriginPost } from './crossSite.ts';
export {
  expiredPickerStateCookie,
  pickerStateCookie,
  pickerStateCookieName,
  readCookie,
} from './cookies.ts';

/** The origins that may frame a deep linking request's pages (its own platform's). */
export const deepLinkFrameOrigins = (claims: DeepLinkClaims) =>
  verifiedLaunchFrameOrigins({ ...claims, returnHost: hostOf(claims.returnUrl) });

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
  if (code.startsWith('deep_link_')) return code as ltiLaunch.NoticeReason;
  if (code === 'rate_limited') return 'busy';
  if (code === 'no_state' || code === 'expired' || code === 'bad_iat') return 'expired';
  if (code === 'keys_unreachable' || code === 'lms_unreachable') return 'lms_unreachable';
  if (code === 'not_set_up' || code === 'unknown_platform' || code === 'unknown_client')
    return 'not_set_up';
  return 'refused';
}

/**
 * A refusal: a redirect to the notice screen, or, for a request inside the
 * LMS page's frame whose platform is known (`frameSources`, its origins), the
 * same notice as a page that frame may show (the notice screen may not).
 */
function refuse(
  code: LaunchRefusal,
  extraCookies: string[] = [],
  frameSources: readonly string[] | null = null
): Response {
  console.info(`[lti] launch refused: ${code}`);
  if (frameSources?.length) {
    const response = noticePage({ reason: noticeFor(code), frameSources });
    for (const cookie of extraCookies) response.headers.append('set-cookie', cookie);
    return response;
  }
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

  const framed = isFramedRequest(request.headers);
  const cookies: string[] = [];
  // At most five login states: the oldest go first.
  const existing = stateCookiesOf(request.headers);
  for (const [name] of existing.slice(0, Math.max(0, existing.length - (MAX_LOGIN_STATES - 1)))) {
    cookies.push(expiredStateCookie(name, { framed }));
  }
  cookies.push(stateCookie(state, value, { framed }));

  // Framed, with a storage target the platform names: the state also goes
  // to the platform's storage, from a page on the frame origins the
  // platform's stored pins allow. Without one, the cookie alone.
  const storageTarget = framed ? param(params, 'lti_storage_target', 64) : null;
  const origin = storageOrigin(platform.auth_url);
  if (storageTarget && STORAGE_TARGET_RE.test(storageTarget) && origin) {
    const frameSources = await ltiLaunch.clientFrameOrigins(platform, [clientId]);
    if (frameSources.length > 0) {
      const response = storagePutPage({
        target: storageTarget,
        origin,
        state,
        value,
        next: target.toString(),
        frameSources,
      });
      for (const cookie of cookies) response.headers.append('set-cookie', cookie);
      return response;
    }
  }

  const headers = new Headers({
    location: target.toString(),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
}

/**
 * The platform an unverified id_token names, and the origins its client's
 * installs frame Classmoji under (`clientFrameOrigins`): only to choose the
 * platform's storage origin and the frame list of a page answering a framed
 * launch before its token is verified. Null when the token names no enabled
 * platform. The issuer and audiences are capped as the launch caps them.
 */
async function unverifiedPlatform(idToken: string | null) {
  if (!idToken) return null;
  let payload: { iss?: unknown; aud?: unknown };
  try {
    payload = decodeJwt(idToken);
  } catch {
    return null;
  }
  if (typeof payload.iss !== 'string' || payload.iss.length > 255) return null;
  const aud = (Array.isArray(payload.aud) ? payload.aud : [payload.aud])
    .filter((value): value is string => typeof value === 'string' && value.length <= 255)
    .slice(0, 5);
  const platform = await ltiLaunch.findPlatformByIssuer(payload.iss);
  if (!platform || platform.disabled_at) return null;
  return {
    platform,
    frameSources: await ltiLaunch.clientFrameOrigins(platform, aud),
  };
}

/**
 * A framed launch with no state cookie, on a platform with storage: the page
 * that reads the state from the platform's storage and posts the launch again
 * (`storageGetPage`). Null when there is no such path (the launch is refused
 * as having no state). The unverified token only chooses the platform's
 * storage origin and frame list; the second post verifies all.
 */
async function storageReadPage(
  params: URLSearchParams,
  stateId: string,
  named: Awaited<ReturnType<typeof unverifiedPlatform>>
): Promise<Response | null> {
  const target = param(params, 'lti_storage_target', 64);
  const idToken = param(params, 'id_token', 16_384);
  if (!target || !STORAGE_TARGET_RE.test(target) || !idToken || !named) return null;
  const origin = storageOrigin(named.platform.auth_url);
  if (!origin || named.frameSources.length === 0) return null;
  return storageGetPage({
    target,
    origin,
    state: stateId,
    idToken,
    frameSources: named.frameSources,
  });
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
  const framed = isFramedRequest(request.headers);
  const cookieName = stateCookieName(stateId);
  const expire = [expiredStateCookie(cookieName, { framed })];
  const idToken = param(params, 'id_token', 16_384);
  // Inside the LMS's frame, a refusal is a notice that frame may show: until
  // the state is read, framed by the installs of the client the unverified
  // token names (as the storage pages are); then by the login's own client's.
  let named: Awaited<ReturnType<typeof unverifiedPlatform>> | undefined;
  const unverifiedSources = async () => {
    if (!framed) return null;
    named ??= await unverifiedPlatform(idToken);
    return named?.frameSources ?? null;
  };
  let raw: string | null;
  const fromStorage = params.get('lti_storage_state');
  if (fromStorage !== null) {
    // The platform storage's value, posted by this site's own page only.
    if (!sameOriginPost(request) || fromStorage.length > STORAGE_VALUE_MAX) {
      return refuse('no_state', expire);
    }
    raw = fromStorage;
  } else {
    const cookie = stateCookiesOf(request.headers).find(([name]) => name === cookieName)?.[1];
    if (!cookie && framed) {
      await unverifiedSources();
      const read = await storageReadPage(params, stateId, named ?? null);
      if (read) return read;
    }
    raw = cookie ? decodeURIComponent(cookie) : null;
  }
  const state = ltiLaunch.readSignedValue(raw);
  if (
    !state ||
    state.s !== stateId ||
    typeof state.n !== 'string' ||
    typeof state.p !== 'string' ||
    typeof state.c !== 'string' ||
    typeof state.e !== 'number' ||
    state.e < Date.now()
  ) {
    return refuse('no_state', expire, await unverifiedSources());
  }
  // The login's own platform and client frame every refusal from here. A
  // platform gone or switched off frames nothing: its refusal is the notice
  // screen, which no frame shows.
  const platform = await ltiLaunch.findPlatformById(state.p);
  if (!platform || platform.disabled_at) return refuse('not_set_up', expire);
  const clientId = state.c;
  const clientSources = async () =>
    framed ? ltiLaunch.clientFrameOrigins(platform, [clientId]) : null;
  if (!idToken) return refuse('bad_request', expire, await clientSources());

  // The stamp the token is verified under travels with its claims.
  const stamp = platformStamp(platform);
  let payload: Record<string, unknown>;
  try {
    payload = (await verifyIdToken({
      idToken,
      issuer: platform.issuer,
      keysUrl: platform.keys_url,
      stamp,
      clientId,
      nonce: state.n,
    })) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof IdTokenError) return refuse(error.code, expire, await clientSources());
    throw error;
  }

  const urls = ltiToolUrls();
  if (!urls) return refuse('not_set_up', expire, await clientSources());
  if (payload[MESSAGE_TYPE] === 'LtiDeepLinkingRequest') {
    return deepLinkLaunch(
      payload,
      platform,
      { nonce: state.n, clientId, stamp },
      {
        framed,
        expire,
      }
    );
  }
  const claims = readLaunchClaims(payload, platform, {
    clientId,
    launchUrl: urls.targetLinkUrl,
    platformStamp: stamp,
  });
  if ('refused' in claims) return refuse(claims.refused, expire, await clientSources());
  // From here, framed by the verified launch's own platform.
  const launchSources = async () => (framed ? verifiedLaunchFrameOrigins(claims) : null);

  const expiresAt = new Date(((payload.exp as number) + 60) * 1000);
  if (!(await ltiLaunch.useNonce(state.n, expiresAt))) {
    return refuse('replayed', expire, await launchSources());
  }

  const installKey = `${claims.platformId}|${claims.clientId}|${claims.deploymentId}`;
  if (!(await ltiLaunch.hitLimit('launch_install', ltiLaunch.ltiHmac('install', installKey)))) {
    return refuse('rate_limited', expire, await launchSources());
  }

  // A ticket only when the launch can lead somewhere.
  const lead = await ltiLaunch.launchCanLead(claims, platform);
  if (!lead.lead) return refuse('not_set_up', expire, await launchSources());

  const binding = ltiLaunch.randomToken(32);
  const ticket = await ltiLaunch.storeState('ticket', { claims }, binding, ltiLaunch.TICKET_TTL_MS);
  const headers = new Headers({
    location: `/api/auth/lti/continue?ticket=${encodeURIComponent(ticket)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of expire) headers.append('set-cookie', cookie);
  headers.append('set-cookie', ticketCookie(binding, { framed }));
  return new Response(null, { status: 303, headers });
}

const MESSAGE_TYPE = 'https://purl.imsglobal.org/spec/lti/claim/message_type';

/** What a deep linking request's refused claims tell the instructor (any other: `deep_link_refused`). */
const DEEP_LINK_CLAIM_NOTICES: Partial<Record<DeepLinkRefusal, ltiLaunch.NoticeReason>> = {
  learner: 'deep_link_learner',
  bad_settings: 'deep_link_unsupported',
  no_return_url: 'deep_link_unreadable',
  bad_data: 'deep_link_unreadable',
};

/**
 * A verified deep linking request (`LtiDeepLinkingRequest`): read on its own
 * path (`readDeepLinkingClaims`), its nonce used once, rate limited per
 * install like a launch, and led only where `deepLinkTarget` allows. Then the
 * picker, bound to this browser's ticket cookie. Inside the LMS page's frame
 * the picker opens in a new tab, and the frame keeps its own state (bound to
 * its partitioned ticket cookie) for "Finish".
 */
async function deepLinkLaunch(
  payload: Record<string, unknown>,
  platform: NonNullable<Awaited<ReturnType<typeof ltiLaunch.findPlatformById>>>,
  verified: { nonce: string; clientId: string; stamp: number },
  { framed, expire }: { framed: boolean; expire: string[] }
): Promise<Response> {
  const claims = readDeepLinkingClaims(payload, platform, {
    clientId: verified.clientId,
    platformStamp: verified.stamp,
  });
  if ('refused' in claims) {
    const sources = framed
      ? await ltiLaunch.clientFrameOrigins(platform, [verified.clientId])
      : null;
    return refuse(DEEP_LINK_CLAIM_NOTICES[claims.refused] ?? 'deep_link_refused', expire, sources);
  }
  const sources = framed ? await deepLinkFrameOrigins(claims) : null;
  const expiresAt = new Date(((payload.exp as number) + 60) * 1000);
  if (!(await ltiLaunch.useNonce(verified.nonce, expiresAt))) {
    return refuse('deep_link_refused', expire, sources);
  }
  const installKey = `${claims.platformId}|${claims.clientId}|${claims.deploymentId}`;
  if (!(await ltiLaunch.hitLimit('launch_install', ltiLaunch.ltiHmac('install', installKey)))) {
    return refuse('rate_limited', expire, sources);
  }
  const target = await ltiDeepLink.deepLinkTarget(claims);
  if ('refused' in target) {
    return refuse(ltiDeepLink.DEEP_LINK_TARGET_NOTICES[target.refused], expire, sources);
  }

  const state: ltiDeepLink.DeepLinkState = { claims, ...target };
  const binding = ltiLaunch.randomToken(32);
  if (framed) {
    const frameStateId = await ltiLaunch.storeState(
      'deep-link',
      state,
      binding,
      ltiLaunch.STATE_TTL_MS
    );
    const response = await openInNewTab(
      { to: 'deep-link', state: { ...state, frameStateId } },
      { ...claims, returnHost: hostOf(claims.returnUrl) },
      { finish: frameStateId }
    );
    for (const cookie of expire) response.headers.append('set-cookie', cookie);
    response.headers.append('set-cookie', ticketCookie(binding, { framed: true }));
    return response;
  }
  const id = await ltiLaunch.storeState('deep-link', state, binding, ltiLaunch.STATE_TTL_MS);
  const headers = new Headers({
    location: `/lti/deep-link?state=${encodeURIComponent(id)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of expire) headers.append('set-cookie', cookie);
  headers.append('set-cookie', ticketCookie(binding));
  return new Response(null, { status: 303, headers });
}

/** The form body of a POST from this site's own page, or null. */
async function sameOriginForm(request: Request): Promise<URLSearchParams | null> {
  if (request.method !== 'POST' || !sameOriginPost(request)) return null;
  const params = await readParams(request, 8 * 1024);
  return params && params !== 'too_large' ? params : null;
}

/**
 * POST /lti/resume: the new tab's half of a framed launch (./handoff.ts).
 * Takes the handoff only from a same-origin post, consumes it, binds a new
 * ticket (or deep-linking state) to a fresh first-party ticket cookie, and
 * goes on to it. The answer is a page that moves on by itself (not a
 * redirect), so the next request starts from this site's own top-level page
 * and carries the browser's Lax session cookie.
 */
export async function handleLtiResume(request: Request): Promise<Response> {
  if (!(await ltiLaunch.hitLimit('launch_ip', ipKey(request)))) return refuse('rate_limited');
  const params = await sameOriginForm(request);
  if (!params) return refuse('bad_request');
  const data = await takeHandoff(param(params, 'handoff', 100));
  if (!data) return refuse('expired');

  const binding = ltiLaunch.randomToken(32);
  let next: string;
  if (data.to === 'continue') {
    const ticket = await ltiLaunch.storeState(
      'ticket',
      { claims: data.claims },
      binding,
      ltiLaunch.TICKET_TTL_MS
    );
    next = `/api/auth/lti/continue?ticket=${encodeURIComponent(ticket)}`;
  } else {
    const state = await ltiLaunch.storeState(
      'deep-link',
      data.state,
      binding,
      ltiLaunch.STATE_TTL_MS
    );
    next = `/lti/deep-link?state=${encodeURIComponent(state)}`;
  }
  const response = framedPage(`<p><a href="${escapeHtml(next)}">Continue</a></p>`, {
    frameSources: [],
    head: `\n<meta http-equiv="refresh" content="0;url=${escapeHtml(next)}">`,
    referrerPolicy: 'no-referrer',
  });
  // The new tab is first party: the ticket cookie as an unframed launch sets it.
  response.headers.append('set-cookie', ticketCookie(binding));
  return response;
}
