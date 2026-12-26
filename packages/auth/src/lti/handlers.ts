/**
 * The launch's first two requests, as plain Request → Response handlers for
 * the webapp's resource routes (React Router's origin check skips resource
 * routes; better-auth's router refuses a form post carrying a cookie):
 *
 *  - `handleLtiLogin` (POST /lti/login): the platform's login initiation.
 *    Finds the platform by `iss`, checks the client ID belongs to an approved
 *    install or one awaiting its proof, sets a signed login-state cookie and
 *    redirects to the platform's auth URL. Its one database write is its
 *    per-IP rate counter.
 *  - `handleLtiLaunch` (POST /lti/launch): verifies the id_token against the
 *    state cookie, records its nonce once, reads the claims, and when the
 *    launch can lead somewhere stores a 2-minute ticket bound to a Lax cookie
 *    and sends the browser to `/api/auth/lti/continue`.
 *  - `handleLtiConfirm` (POST /lti/confirm): the answer to "Continue as …?",
 *    which a launch whose login was taken unconfirmed (a Coursera initiation
 *    with `Origin: null`) asks before anything opens.
 *
 * Inside the LMS page's frame (`isFramedRequest`) the login state and ticket
 * cookies are partitioned, and a login naming `lti_storage_target` also
 * stores the state in the platform's storage (`storagePutPage`). A framed
 * launch whose state cookie did not come back reads it from there
 * (`storageGetPage`) and posts again with it; that second post is taken only
 * from this site's own page (`sameOriginPost`), so a state from another
 * browser's login never stands in for this browser's.
 *
 *  - `handleLtiFrameCheck` (POST /lti/frame-check): a framed launch's ticket,
 *    and the frame session its continue step opens, are each set by a page
 *    that posts a check of the cookie (`frameCheckPage`); a cookie that did
 *    not come back turns the frame into "Open in a new tab".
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
  launchDisplayName,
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
import { requestSessionTokens, requestViewingAs, type LiveLaunchSession } from './confinedHooks.ts';
import { sameOriginPost } from './crossSite.ts';
import {
  expiredStateCookie,
  heldBinding,
  holdsTicketCookie,
  isFramedRequest,
  linkCookieName,
  LTI_BINDING_RE,
  LTI_STATE_TTL_S,
  MAX_LOGIN_STATES,
  readCookie,
  renewedTicketCookies,
  staleTicketCookies,
  stateCookie,
  stateCookieName,
  stateCookiesOf,
  ticketCookies,
  ticketPerson,
} from './cookies.ts';
import {
  confirmPage,
  escapeHtml,
  framedPage,
  noticePage,
  STORAGE_TARGET_RE,
  STORAGE_VALUE_MAX,
  storageGetPage,
  storageOrigin,
  storagePutPage,
} from './framePages.ts';
import {
  claimFrameCheck,
  frameCheck,
  handoffPerson,
  openInNewTab,
  readFrameCheck,
  readFrameClaims,
  takeHandoff,
  verifiedLaunchFrameOrigins,
  type FrameCheck,
  type FrameClaims,
  type HandoffData,
} from './handoff.ts';
import { IdTokenError, verifyIdToken } from './verifyIdToken.ts';

/** What the link screen says for a refused provider callback's `?error=` code (./linkHooks.ts). */
export { linkCallbackMessage } from './linkHooks.ts';
/** The deep linking screens' pages (the webapp's picker, response and finish routes). */
export { deepLinkResponsePage, escapeHtml, framedPage, noticePage } from './framePages.ts';
/** The one check that a POST came from a page of the webapp itself. */
export { sameOriginPost } from './crossSite.ts';
export {
  expiredPickerStateCookie,
  isFramedRequest,
  pickerStateCookie,
  pickerStateCookieName,
  readCookie,
  staleTicketCookies,
} from './cookies.ts';

/** The origins that may frame a deep linking request's pages (its own platform's). */
export const deepLinkFrameOrigins = (claims: DeepLinkClaims) =>
  verifiedLaunchFrameOrigins({ ...claims, returnHost: hostOf(claims.returnUrl) });

/** The login form's size limit. */
const LTI_LOGIN_MAX_BYTES = 16 * 1024;

/** The launch form's size limit. */
export const LTI_LAUNCH_MAX_BYTES = 64 * 1024;

export type LaunchRefusal =
  | 'rate_limited'
  | 'bad_request'
  | 'unknown_platform'
  | 'unknown_client'
  | 'initiation_origin'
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
  // A Canvas admin's "Act as": opening it again fails the same way until they stop.
  if (code === 'act_as') return 'act_as';
  // The course's tool is set up without the act-as field: every launch fails
  // the same way until the course's setup changes, so a relaunch never helps.
  if (code === 'no_act_as_field') return 'misconfigured';
  // No course role (a concluded enrollment): opening it again fails alike.
  if (code === 'no_course_role') return 'not_enrolled';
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
  return noticeAnswer(noticeFor(code), extraCookies, frameSources);
}

/** `refuse`'s answer for the notice `reason` names, unlogged. */
function noticeAnswer(
  reason: ltiLaunch.NoticeReason,
  extraCookies: string[] = [],
  frameSources: readonly string[] | null = null
): Response {
  if (frameSources?.length) {
    const response = noticePage({ reason, frameSources });
    for (const cookie of extraCookies) response.headers.append('set-cookie', cookie);
    return response;
  }
  const headers = new Headers({
    location: `/lti/notice?reason=${encodeURIComponent(reason)}`,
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

/**
 * The binding the browser's ticket cookie holds for the state `stateId` names
 * (the screens read their states with it), or null.
 */
export const ticketBinding = (
  request: Request,
  stateId: string | null | undefined
): string | null => heldBinding(request.headers, stateId);

/**
 * Whether any live session the browser's cookies carry, under either cookie
 * name, is View as: the LTI screens of the Classmoji-accounts flow (link,
 * Join, "Continue as") never show then.
 */
export const browserViewingAs = (request: Request) =>
  requestViewingAs(request.headers, AUTH_SECRET);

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
  if (await browserViewingAs(request)) return 'viewing_as' as const;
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

/** What the signed login state keeps of a Canvas `login_hint`. */
const loginHintMark = (hint: string) => ltiLaunch.ltiHmac('login_hint', hint);

/**
 * What frames the busy notice of a login past its address's limit: for a
 * request inside the LMS's frame, the page that sent it, when the platform and
 * client its form names hold that page (`noticeFrameOrigins`), as for the
 * login's later refusals. Null for any other: the notice screen. At most two
 * indexed reads, and the bounded form.
 */
async function busyLoginSources(request: Request): Promise<string[] | null> {
  if (!isFramedRequest(request.headers)) return null;
  const params = await readParams(request, LTI_LOGIN_MAX_BYTES);
  if (!params || params === 'too_large') return null;
  const issuer = param(params, 'iss', 255);
  const clientId = param(params, 'client_id', 255);
  const platform = issuer && clientId ? await ltiLaunch.findPlatformByIssuer(issuer) : null;
  if (!platform || !clientId) return null;
  return ltiLaunch.noticeFrameOrigins(platform, [clientId], request.headers.get('origin'));
}

/** POST /lti/login (a GET is refused with the generic notice). */
export async function handleLtiLogin(request: Request): Promise<Response> {
  if (!(await ltiLaunch.hitLimit('login_ip', ipKey(request)))) {
    return refuse('rate_limited', [], await busyLoginSources(request));
  }
  const params = await readParams(request, LTI_LOGIN_MAX_BYTES);
  if (params === 'too_large') return refuse('too_large');
  if (!params) return refuse('bad_request');
  const issuer = param(params, 'iss', 255);
  const loginHint = param(params, 'login_hint');
  const clientId = param(params, 'client_id', 255);
  if (!issuer || !loginHint || !clientId) return refuse('bad_request');
  const platform = await ltiLaunch.findPlatformByIssuer(issuer);
  if (!platform) return refuse('unknown_platform');
  const framed = isFramedRequest(request.headers);
  const initiatedFrom = request.headers.get('origin');
  // Inside the LMS's frame, a refusal is a notice that frame may show.
  const noticeSources = async () =>
    framed ? ltiLaunch.noticeFrameOrigins(platform, [clientId], initiatedFrom) : null;
  if (platform.disabled_at) return refuse('unknown_platform', [], await noticeSources());
  if (!(await ltiLaunch.clientKnown(platform.id, clientId))) {
    return refuse('unknown_client', [], await noticeSources());
  }
  // An LMS initiates with a POST from its own pages: anything else is
  // refused before a state is made, except a
  // top-level Coursera POST whose Origin is `null`, taken unconfirmed: its
  // launch asks "Continue as …?" before anything opens (`u` in the state).
  let unconfirmed = false;
  if (request.method !== 'POST') return refuse('initiation_origin');
  if (!framed && ltiLaunch.initiationOriginAsks(platform.kind, initiatedFrom)) {
    unconfirmed = true;
  } else if (!(await ltiLaunch.initiationOriginAllowed(platform, clientId, initiatedFrom))) {
    // A Canvas page, by its address, that no install of the client names, or
    // a client registered with none: opening it again fails alike, so the
    // notice says why.
    if (platform.kind === 'canvas' && ltiLaunch.exactHttpsOrigin(initiatedFrom)) {
      console.info('[lti] launch refused: initiation_origin');
      const reason = (await ltiLaunch.clientHasNoAddress(platform.id, clientId))
        ? 'register_again'
        : 'other_address';
      return noticeAnswer(reason, [], await noticeSources());
    }
    return refuse('initiation_origin', [], await noticeSources());
  }

  const state = ltiLaunch.randomToken(24);
  const nonce = ltiLaunch.randomToken(24);
  const value = ltiLaunch.signValue({
    s: state,
    n: nonce,
    p: platform.id,
    c: clientId,
    e: Date.now() + LTI_STATE_TTL_S * 1000,
    ...(unconfirmed ? { u: 1 } : {}),
    // The page that sent a framed login: a refused launch's notice may show there.
    ...(framed && initiatedFrom ? { o: initiatedFrom } : {}),
    // Canvas: the login's hint, keyed-hashed, for the launch to compare with
    // its token's LTI 1.1 user id (`LaunchClaims.loginMatches`). Never the hint.
    ...(platform.kind === 'canvas' ? { h: loginHintMark(loginHint) } : {}),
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
 * The platform and clients an unverified id_token names: only to choose the
 * platform's storage origin and what may frame a page answering a framed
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
  return { platform, aud };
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
  const frameSources = await ltiLaunch.clientFrameOrigins(named.platform, named.aud);
  if (!origin || frameSources.length === 0) return null;
  return storageGetPage({
    target,
    origin,
    state: stateId,
    idToken,
    frameSources,
  });
}

/**
 * The signed login state a launch post carries, unread: from the platform's
 * storage (`lti_storage_state`), which only this site's own page may post, or
 * from the state's cookie. Null when it carries none.
 */
function postedLoginState(
  request: Request,
  params: URLSearchParams,
  stateId: string
): string | null {
  const fromStorage = params.get('lti_storage_state');
  if (fromStorage === null) return readCookie(request.headers, stateCookieName(stateId));
  return sameOriginPost(request) && fromStorage.length <= STORAGE_VALUE_MAX ? fromStorage : null;
}

/** What the signed login state says (`handleLtiLogin`), as its launch reads it. */
interface LoginState extends Record<string, unknown> {
  /** Its nonce, platform id and client id. */
  n: string;
  p: string;
  c: string;
}

/** The login state `raw` holds for the state id a launch post names, or null: unreadable, another's or expired. */
function readLoginState(raw: string | null, stateId: string): LoginState | null {
  const state = ltiLaunch.readSignedValue(raw);
  return state &&
    state.s === stateId &&
    typeof state.n === 'string' &&
    typeof state.p === 'string' &&
    typeof state.c === 'string' &&
    typeof state.e === 'number' &&
    state.e >= Date.now()
    ? (state as LoginState)
    : null;
}

/**
 * What frames the notice of a framed launch post whose claims are not verified
 * yet: the page its login came from, once its login state is read, else the
 * page that sent the post, each only when the platform and client the state,
 * or the unverified token, names hold it (`noticeFrameOrigins`). The state's
 * platform may be switched off. Null for any other post, for a platform gone,
 * and for a switched-off one only the token names:
 * the notice screen, which no frame shows (a post from our own storage page
 * names no LMS page, so it gets that too). At most two indexed reads.
 */
async function unverifiedLaunchSources(
  request: Request,
  state: LoginState | null,
  idToken: string | null
): Promise<string[] | null> {
  if (!isFramedRequest(request.headers)) return null;
  if (state) {
    const platform = await ltiLaunch.findPlatformById(state.p);
    const sentFrom = typeof state.o === 'string' ? state.o : null;
    return platform ? ltiLaunch.noticeFrameOrigins(platform, [state.c], sentFrom) : null;
  }
  const named = await unverifiedPlatform(idToken);
  return named
    ? ltiLaunch.noticeFrameOrigins(named.platform, named.aud, request.headers.get('origin'))
    : null;
}

/**
 * What frames the busy notice of a launch past its address's limit
 * (`unverifiedLaunchSources`). Nothing is used up; the form's size is bounded.
 */
async function busyLaunchSources(request: Request): Promise<string[] | null> {
  if (!isFramedRequest(request.headers)) return null;
  const params = await readParams(request, LTI_LAUNCH_MAX_BYTES);
  if (!params || params === 'too_large') return null;
  const stateId = param(params, 'state', 64);
  const state =
    stateId && LTI_BINDING_RE.test(stateId)
      ? readLoginState(postedLoginState(request, params, stateId), stateId)
      : null;
  return unverifiedLaunchSources(request, state, param(params, 'id_token', 16_384));
}

/** POST /lti/launch. */
export async function handleLtiLaunch(request: Request): Promise<Response> {
  if (request.method !== 'POST') return refuse('bad_request');
  if (!(await ltiLaunch.hitLimit('launch_ip', ipKey(request)))) {
    return refuse('rate_limited', [], await busyLaunchSources(request));
  }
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
  const raw = postedLoginState(request, params, stateId);
  if (raw === null && params.has('lti_storage_state')) return refuse('no_state', expire);
  if (!raw && framed && !params.has('lti_storage_state')) {
    const read = await storageReadPage(params, stateId, await unverifiedPlatform(idToken));
    if (read) return read;
  }
  const state = readLoginState(raw, stateId);
  // Inside the LMS's frame, a refusal is a notice that frame may show.
  const clientSources = () => unverifiedLaunchSources(request, state, idToken);
  if (!state) return refuse('no_state', expire, await clientSources());
  const platform = await ltiLaunch.findPlatformById(state.p);
  if (!platform) return refuse('not_set_up', expire);
  const clientId = state.c;
  if (platform.disabled_at) return refuse('not_set_up', expire, await clientSources());
  if (!idToken) return refuse('bad_request', expire, await clientSources());
  // A login taken unconfirmed asks first, at top level only: never in a frame.
  const unconfirmed = state.u === 1;
  if (unconfirmed && framed) return refuse('initiation_origin', expire, await clientSources());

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
        headers: request.headers,
        framed,
        expire,
        clientSources,
        confirmName: unconfirmed ? launchDisplayName(payload) : undefined,
      }
    );
  }
  const claims = readLaunchClaims(payload, platform, {
    clientId,
    launchUrl: urls.targetLinkUrl,
    platformStamp: stamp,
    isLoginHint: value => loginHintMark(value) === state.h,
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
  if (!lead.lead) {
    if (lead.notice) {
      console.info(`[lti] launch refused: ${lead.notice}`);
      return noticeAnswer(lead.notice, expire, await launchSources());
    }
    // A switched-off install frames no other page; its notice shows.
    const own = await launchSources();
    return refuse('not_set_up', expire, own?.length ? own : await clientSources());
  }

  const binding = ltiLaunch.randomToken(32);
  const setTicket = ticketCookies(
    request.headers,
    { binding, person: ticketPerson(claims), waits: unconfirmed },
    { framed }
  );
  if (unconfirmed) {
    // Refused before the question when no session could change the answer
    // (the notice the continue step gives a browser with none), and the class
    // named only for a launch that leads past every notice, so a refused
    // launch never shows the class's name; nothing is written for either.
    const before = await ltiLaunch.launchBeforeAsking(claims);
    if ('notice' in before) {
      console.info(`[lti] launch refused: ${before.notice}`);
      return noticeAnswer(before.notice, expire);
    }
    const className = before.namesClass ? lead.className : undefined;
    return askFirst(
      { to: 'continue', claims },
      { name: launchDisplayName(payload), className: className ?? claims.contextTitle },
      binding,
      [...expire, ...setTicket]
    );
  }
  const ticket = await ltiLaunch.storeState('ticket', { claims }, binding, ltiLaunch.TICKET_TTL_MS);
  const next = `/api/auth/lti/continue?ticket=${encodeURIComponent(ticket)}`;
  // Inside the LMS's frame, the next request checks the partitioned ticket
  // cookie came back (`handleLtiFrameCheck`) before going on.
  if (framed) {
    const page = await frameCheck({ kind: 'ticket', ticketId: ticket, next, claims });
    for (const cookie of [...expire, ...setTicket]) page.headers.append('set-cookie', cookie);
    return page;
  }
  const headers = new Headers({
    location: next,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of [...expire, ...setTicket]) headers.append('set-cookie', cookie);
  return new Response(null, { status: 303, headers });
}

const MESSAGE_TYPE = 'https://purl.imsglobal.org/spec/lti/claim/message_type';

/**
 * A verified launch whose login was taken unconfirmed: nothing opens yet. Its
 * next step (`HandoffData`: the continue step, or the deep linking picker) is
 * stored as a `confirm` state bound to a new Lax ticket cookie, for as long
 * as a login state lasts, and the browser is asked "Continue as <name>?"
 * (`confirmPage`), whose answer `/lti/confirm` takes (`handleLtiConfirm`).
 * `cookies`: the login state's expiry and the ticket cookie holding `binding`.
 */
async function askFirst(
  next: HandoffData,
  shown: { name: string | null; className: string | null },
  binding: string,
  cookies: string[]
): Promise<Response> {
  const confirm = await ltiLaunch.storeState('confirm', next, binding, ltiLaunch.STATE_TTL_MS);
  console.info('[lti] launch unconfirmed: asked');
  const page = confirmPage({ confirm, ...shown });
  for (const cookie of cookies) page.headers.append('set-cookie', cookie);
  return page;
}

/** Where "Not me" goes. */
const NOT_ME_NEXT = '/lti/notice?reason=not_me';

/** A `confirm` state once answered: where its first answer went, and whose launch it was. */
type AnsweredConfirm = { used: true; next: string; person: string };

/**
 * POST /lti/confirm: the answer to "Continue as …?" (`askFirst`), from this
 * site's own page only (`sameOriginForm`), counted against the address's
 * launch limit as `/lti/resume` is, for the `confirm` state the browser's
 * ticket cookie holds. Continue goes on exactly as a launch with a confirmed
 * login does: a ticket (or the deep linking picker's state) bound to the same
 * cookie, sent again with its full ten minutes so every step after it gets
 * its own time, and the continue step. "Not me" opens nothing (`not_me`
 * notice). Either answer ends the tickets and screens another person's launch
 * left open in the browser (`staleTicketCookies`). The first answer replaces
 * the state with a mark of where it went, keeping its expiry, so the same
 * browser's later post of it (a double click, two at once) goes to the same
 * place, whatever answer it carries; of two posts at once one is the first,
 * and the other drops what it stored. A state that is gone or bound to another
 * browser gets the expired notice.
 */
export async function handleLtiConfirm(request: Request): Promise<Response> {
  const params = await sameOriginForm(request);
  if (!params) return refuse('bad_request');
  if (!(await ltiLaunch.hitLimit('launch_ip', ipKey(request)))) return refuse('rate_limited');
  const answer = param(params, 'answer', 16);
  if (answer !== 'continue' && answer !== 'not_me') return refuse('bad_request');
  const id = param(params, 'confirm', 64);
  const binding = ticketBinding(request, id);
  const read = () =>
    ltiLaunch.readState<HandoffData | AnsweredConfirm>('confirm', id, binding, {
      consume: false,
    });
  const data = await read();
  if (!data || !binding || !id) return refuse('expired');
  if ('used' in data) return answeredBefore(request, id, data);
  if (data.to !== 'continue' && data.to !== 'deep-link') return refuse('expired');

  let next = NOT_ME_NEXT;
  let stored: { kind: 'ticket' | 'deep-link'; id: string } | null = null;
  if (answer === 'continue' && data.to === 'continue') {
    const ticket = await ltiLaunch.storeState(
      'ticket',
      { claims: data.claims },
      binding,
      ltiLaunch.TICKET_TTL_MS
    );
    stored = { kind: 'ticket', id: ticket };
    next = `/api/auth/lti/continue?ticket=${encodeURIComponent(ticket)}`;
  } else if (answer === 'continue' && data.to === 'deep-link') {
    const state = await ltiLaunch.storeState(
      'deep-link',
      data.state,
      binding,
      ltiLaunch.STATE_TTL_MS
    );
    stored = { kind: 'deep-link', id: state };
    next = `/lti/deep-link?state=${encodeURIComponent(state)}`;
  }
  const mark: AnsweredConfirm = { used: true, next, person: handoffPerson(data) };
  if (!(await ltiLaunch.replaceState('confirm', id, binding, data, mark))) {
    // Another post of it was first: answered from its mark.
    if (stored) await ltiLaunch.dropState(stored.kind, stored.id);
    const first = await read();
    return first && 'used' in first ? answeredBefore(request, id, first) : refuse('expired');
  }
  console.info(`[lti] launch unconfirmed: ${answer === 'continue' ? 'continued' : 'not_me'}`);
  return confirmAnswer(request, id, mark);
}

/** A later post of an answered `confirm` state: where the first answer went. */
function answeredBefore(request: Request, id: string, mark: AnsweredConfirm): Response {
  if (mark.used !== true || typeof mark.next !== 'string') return refuse('expired');
  return confirmAnswer(request, id, mark);
}

/**
 * On to `next`, ending the ticket cookies the launch by `person` leaves no
 * room for; on from Continue, its own is sent again (its full ten minutes).
 */
function confirmAnswer(request: Request, id: string, { next, person }: AnsweredConfirm): Response {
  const headers = new Headers({
    location: next,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of [
    ...staleTicketCookies(request.headers, { person, stateId: id }),
    ...(next === NOT_ME_NEXT ? [] : renewedTicketCookies(request.headers, id)),
  ]) {
    headers.append('set-cookie', cookie);
  }
  return new Response(null, { status: 303, headers });
}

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
  {
    headers,
    framed,
    expire,
    clientSources,
    confirmName,
  }: {
    /** The request's own. */
    headers: Headers;
    framed: boolean;
    expire: string[];
    /** What frames the notice of a request its claims refuse: the login's own page. */
    clientSources: () => Promise<string[] | null>;
    /** Set (the token's name, or null) when the login was taken unconfirmed. */
    confirmName?: string | null;
  }
): Promise<Response> {
  const claims = readDeepLinkingClaims(payload, platform, {
    clientId: verified.clientId,
    platformStamp: verified.stamp,
  });
  if ('refused' in claims) {
    return refuse(
      DEEP_LINK_CLAIM_NOTICES[claims.refused] ?? 'deep_link_refused',
      expire,
      await clientSources()
    );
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

  const person = ticketPerson({
    platformId: platform.id,
    sub: typeof payload.sub === 'string' ? payload.sub : '',
  });
  const state: ltiDeepLink.DeepLinkState = { claims, ...target, person };
  const binding = ltiLaunch.randomToken(32);
  const cookies = [
    ...expire,
    ...ticketCookies(headers, { binding, person, waits: !framed }, { framed }),
  ];
  if (framed) {
    const frameStateId = await ltiLaunch.storeState(
      'deep-link',
      state,
      binding,
      ltiLaunch.STATE_TTL_MS
    );
    const frameClaims: FrameClaims = {
      platformId: claims.platformId,
      clientId: claims.clientId,
      deploymentId: claims.deploymentId,
      returnHost: hostOf(claims.returnUrl),
    };
    // What frames Finish's answer when the frame kept no ticket cookie.
    await ltiLaunch.storeStateAt(
      'deep-link-frame',
      frameStateId,
      { claims: frameClaims },
      frameStateId,
      ltiLaunch.STATE_TTL_MS
    );
    const response = await openInNewTab(
      { to: 'deep-link', state: { ...state, frameStateId } },
      frameClaims,
      { finish: frameStateId }
    );
    for (const cookie of cookies) response.headers.append('set-cookie', cookie);
    return response;
  }
  if (confirmName !== undefined) {
    return askFirst(
      { to: 'deep-link', state },
      // The LMS course's title: the class is named only past the picker's gate.
      { name: confirmName, className: claims.contextTitle },
      binding,
      cookies
    );
  }
  const id = await ltiLaunch.storeState('deep-link', state, binding, ltiLaunch.STATE_TTL_MS);
  const answer = new Headers({
    location: `/lti/deep-link?state=${encodeURIComponent(id)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  for (const cookie of cookies) answer.append('set-cookie', cookie);
  return new Response(null, { status: 303, headers: answer });
}

/** What Finish says in a frame that kept no ticket cookie (`deepLinkFinishWithoutTicket`). */
export const DEEP_LINK_NO_TICKET_TEXT =
  "Your browser couldn't finish adding this. Add it from Chrome, Firefox or a newer Safari.";

/**
 * "Finish" posted from inside the LMS page's frame with no ticket cookie (a
 * browser that keeps no cookie of this site in the LMS's frame): a notice in
 * the frame, framed by the request's platform, for a deep linking request made
 * there (`stateId`, the frame's state). Null for anything else.
 */
export async function deepLinkFinishWithoutTicket(
  request: Request,
  stateId: string
): Promise<Response | null> {
  if (!isFramedRequest(request.headers) || holdsTicketCookie(request.headers)) return null;
  const frame = await ltiLaunch.readState<{ claims: FrameClaims }>(
    'deep-link-frame',
    stateId,
    stateId,
    { consume: false }
  );
  if (!frame?.claims) return null;
  const frameSources = await verifiedLaunchFrameOrigins(frame.claims);
  if (!frameSources.length) return null;
  return noticePage({ text: DEEP_LINK_NO_TICKET_TEXT, frameSources });
}

/**
 * "Finish" posted from inside the LMS page's frame whose deep linking state
 * is gone (its ten minutes over, or another frame's ticket): the expired
 * notice in the frame of the request the form's signed frame claims name
 * (`signFrameClaims`, carried by the open-tab page's Finish form). Null for a
 * request that is not framed or carries no such claims.
 */
export async function deepLinkFinishExpired(
  request: Request,
  frame: string | null
): Promise<Response | null> {
  if (!isFramedRequest(request.headers)) return null;
  const claims = readFrameClaims(frame);
  if (!claims) return null;
  const frameSources = await verifiedLaunchFrameOrigins(claims);
  if (!frameSources.length) return null;
  return noticePage({ reason: 'expired', frameSources });
}

/**
 * The form body of a POST from this site's own page, or null
 * (`sameOriginPost`; `fromFramedPage` for the new tab a framed page opens).
 */
async function sameOriginForm(
  request: Request,
  { fromFramedPage = false }: { fromFramedPage?: boolean } = {}
): Promise<URLSearchParams | null> {
  if (request.method !== 'POST' || !sameOriginPost(request, process.env, { fromFramedPage })) {
    return null;
  }
  const params = await readParams(request, 8 * 1024);
  return params && params !== 'too_large' ? params : null;
}

/**
 * POST /lti/frame-check: the request after a launch step inside the LMS
 * page's frame set a partitioned cookie (`frameCheckPage`). Takes the check
 * only from a same-origin post and reads whether the cookie came back: the
 * ticket cookie (`ticket`), or the frame session cookie (`session`, read
 * through `frameSession`) naming the session the step opened, or another one
 * a launch made for the same user in the same class (`sessionCameBack`). It
 * did: on to the step's next address. It did not (a browser that keeps no cookie of this
 * site inside the LMS's frame): the ticket is dropped, or the session ended,
 * and the frame offers the launch in a new tab (`openInNewTab`), which reruns
 * it first party. Its first use replaces the check with a mark of where it
 * went (`claimFrameCheck`, the check's own two minutes), so a later post of
 * it (a click on the page's button while it posts itself, or two at once)
 * goes on to the same next address. A post of a check that is used without
 * its cookie, gone or unknown gets the expired notice, inside the frame of
 * the launch the form's signed frame claims name when the request is framed.
 */
export async function handleLtiFrameCheck(
  request: Request,
  frameSession: (request: Request) => Promise<LiveLaunchSession | null>
): Promise<Response> {
  const params = await sameOriginForm(request);
  if (!params) return refuse('bad_request');
  const frameClaims = readFrameClaims(param(params, 'frame', 2000));
  const expired = async () =>
    refuse(
      'expired',
      [],
      frameClaims && isFramedRequest(request.headers)
        ? await verifiedLaunchFrameOrigins(frameClaims)
        : null
    );
  const value = param(params, 'check', 100);
  const read = await readFrameCheck(value);
  if (!read) return expired();
  if ('used' in read) return read.used.next ? goOnTo(read.used.next) : expired();
  const { check } = read;
  const back =
    check.kind === 'ticket'
      ? (await ltiLaunch.readState(
          'ticket',
          check.ticketId,
          ticketBinding(request, check.ticketId),
          { consume: false }
        )) !== null
      : sessionCameBack(check, await frameSession(request));
  if (!(await claimFrameCheck(read, back ? check.next : null))) {
    // Another post of the check was first: answered from its mark.
    const first = await readFrameCheck(value);
    return first && 'used' in first && first.used.next ? goOnTo(first.used.next) : expired();
  }
  if (back) return goOnTo(check.next);
  // Either the browser kept no cookie of ours in the frame, or what it names
  // ended first (a ticket past its two minutes): the check cannot tell them
  // apart, and both rerun in a new tab.
  console.info(`[lti] frame check found no ${check.kind}: cookie not kept, or ended`);
  if (check.kind === 'ticket') await ltiLaunch.dropState('ticket', check.ticketId);
  else await ltiLaunch.endSessionRow(check.sessionId);
  return openInNewTab(
    {
      to: 'continue',
      claims: check.claims,
      ...(check.claims.roles.testUser ? { studentView: 'browser' as const } : {}),
    },
    check.claims
  );
}

/**
 * Whether `held`, the live launch session this browser's own frame cookie
 * names, answers a session check: the one the step opened, or, when a launch
 * of the same person at the same moment set the cookie after it, that
 * launch's: the same user, the same class, and no frame copy. A Student View's
 * user is the course's test student, whoever acts, so there the same person
 * acts too (`lti_acting_id`), and one that names nobody takes its own session
 * alone. The session the step opened then stays as it is, held by no cookie,
 * until it expires: another launch under way may be refreshing it.
 */
function sessionCameBack(
  check: Extract<FrameCheck, { kind: 'session' }>,
  held: LiveLaunchSession | null
): boolean {
  if (!held) return false;
  if (held.id === check.sessionId) return true;
  if (held.copy || held.userId !== check.userId || held.classroomId !== check.classroomId) {
    return false;
  }
  const { roles, actingId } = check.claims;
  return roles.testUser ? actingId !== null && held.actingId === actingId : !held.actingId;
}

/** The frame check's answer when the cookie came back: on to the step's next address. */
function goOnTo(next: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: next, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

/**
 * POST /lti/resume: the new tab's half of a framed launch (./handoff.ts).
 * Takes the handoff only from a page of this site (`sameOriginForm` with
 * `fromFramedPage`), consumes it, binds a new
 * ticket (or deep-linking state) to a fresh first-party ticket cookie, and
 * goes on to it. The answer is a page that moves on by itself (not a
 * redirect), so the next request starts from this site's own top-level page
 * and carries the browser's Lax session cookie.
 */
export async function handleLtiResume(request: Request): Promise<Response> {
  // The handoff is posted from the LMS's frame to a new tab. Another site's
  // post is refused before it counts against the address's launch limit.
  const params = await sameOriginForm(request, { fromFramedPage: true });
  if (!params) return refuse('bad_request');
  if (!(await ltiLaunch.hitLimit('launch_ip', ipKey(request)))) return refuse('rate_limited');
  const data = await takeHandoff(param(params, 'handoff', 100));
  if (!data) return refuse('expired');

  const binding = ltiLaunch.randomToken(32);
  let next: string;
  if (data.to === 'continue') {
    // `studentView`: why a Student View the LMS page's frame could not open
    // there left it.
    const ticket = await ltiLaunch.storeState(
      'ticket',
      { claims: data.claims, ...(data.studentView ? { studentView: data.studentView } : {}) },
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
  for (const cookie of ticketCookies(request.headers, { binding, person: handoffPerson(data) })) {
    response.headers.append('set-cookie', cookie);
  }
  return response;
}
