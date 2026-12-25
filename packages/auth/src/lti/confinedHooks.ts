/**
 * better-auth's side of the confined launch session (an LTI learner's session,
 * `sessions.lti_classroom_id` set):
 *
 *  - `frameSessionRule` (the first `hooks.before` rule): a request that reads
 *    the frame session cookie (`readsFrameCookie`: a launch session opened
 *    inside the LMS page's frame, under its own name) is read as the live
 *    launch session it names alone (`liveFrameSession`), or as signed out;
 *  - `confinedPathRule` (a `hooks.before` rule): a confined session reaches
 *    only `/get-session`, `/sign-out` and the LTI endpoints. A sign-in path
 *    ends it (its row deleted) and runs signed out, its session cookies
 *    stripped from the request (so a new session is not made a
 *    `dont_remember` one); every other path refuses it. A sign-in path from
 *    the LMS frame's jar (a request read as the frame's session) is refused.
 *  - `fixConfinedCookies` (`hooks.after`, every path, a thrown one included):
 *    when a response writes session cookies for a confined session, its
 *    `session_data` is expired and its token cookie set again without
 *    Max-Age, so it never gets a cookie cache or a lasting cookie; a launch
 *    session's again `SameSite=None` when Secure, as the LTI helper sets it;
 *    a response to a frame session's request writes the frame cookie only.
 *  - `redactConfinedGetSession` (`hooks.after` on /get-session): a confined
 *    session's user is handed out as id, name and image only, beside the
 *    session's `lti_classroom_id` and `lti_course_link_id` markers.
 *
 * The marker is read from the session row the token cookie names (an indexed
 * read, only when a session cookie is sent or written), never from a cookie
 * cache: a confined session never has one.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { APIError } from 'better-auth/api';
import getPrisma from '@classmoji/database';
import { endSessionByToken } from '@classmoji/services/lti-launch';
import { isLinkSession } from '@classmoji/services/lti-link';
import { AUTH_SECRET, COOKIE_PREFIX } from '../secret.ts';
import { launchSessionCookieAttributes, parseCookieHeader } from './cookies.ts';
import { LTI_ENDPOINT_PATHS } from './paths.ts';

export const CONFINED_REFUSED_MESSAGE = 'Open this class from your LMS, or sign in.';

/** The answer to a sign-in from the LMS frame's cookie jar. */
export const FRAME_SIGN_IN_REFUSED_MESSAGE = 'Open Classmoji in a new tab to sign in.';

/** The paths a confined session may reach (besides the sign-in paths, which end it). */
export const CONFINED_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/get-session',
  '/sign-out',
  ...LTI_ENDPOINT_PATHS,
]);

/**
 * Paths that start a sign-in (each a POST): a confined session ends there and
 * the request runs signed out. A provider's callback is not one: a sign-in
 * from this browser already ended the confined session when it started, and a
 * callback any site can link to must not end it (it is refused like any other
 * path).
 */
export function isSignInPath(path: string | undefined): boolean {
  if (!path) return false;
  return (
    path.startsWith('/sign-in/') ||
    path.startsWith('/sign-up/') ||
    path === '/gitlab-instance/sign-in' ||
    path === '/email-otp/verify-email'
  );
}

/**
 * The frame session cookie's name beside better-auth's token cookie name, its
 * `__Secure-` prefix kept: a launch session opened inside the LMS page's frame
 * lives under it (`Partitioned` when Secure), apart from better-auth's
 * `session_token`, so a frame never writes or expires the browser's
 * first-party session cookies. Only this exact name is read, as better-auth
 * reads only its exact `session_token` name.
 */
export const frameCookieName = (sessionTokenName: string) =>
  sessionTokenName.replace(/session_token$/, 'lti_frame_token');

/** Cookie stems a sign-in or the frame rule strips from a request, under either spelling. */
const SESSION_COOKIE_STEMS = [
  'session_token',
  'session_data',
  'dont_remember',
  'lti_frame_token',
].map(name => `${COOKIE_PREFIX}.${name}`);
const bareName = (name: string) => name.replace(/^__Secure-/, '');
const isSessionCookie = (name: string) =>
  SESSION_COOKIE_STEMS.some(stem => {
    const bare = bareName(name);
    return bare === stem || bare.startsWith(`${stem}.`);
  });

/**
 * The session token in a signed `session_token` cookie value
 * (`<token>.<signature>`), read as better-auth reads it: one pair of
 * surrounding double quotes dropped, then URL-decoded. With `secret`, only a
 * value whose signature is that secret's (an HMAC-SHA256, as better-call signs
 * cookies) counts.
 */
export function tokenOfSignedValue(raw: string | null | undefined, secret?: string): string | null {
  if (!raw) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw.codePointAt(0) === 34 ? raw.slice(1, -1) : raw);
  } catch {
    return null;
  }
  const dot = value.lastIndexOf('.');
  const token = dot > 0 ? value.slice(0, dot) : '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
  if (secret === undefined) return token;
  const given = Buffer.from(value.slice(dot + 1), 'base64');
  const expected = createHmac('sha256', secret).update(token).digest();
  return given.length === expected.length && timingSafeEqual(given, expected) ? token : null;
}

/**
 * Every validly signed session token a request's cookie header carries, in
 * header order: under the one cookie `name` names (better-auth's configured
 * token name, or the frame cookie's), or without it the first-party
 * `session_token` under either spelling (with and without `__Secure-`).
 * better-auth reads one exact name, so the first-party rules below look at
 * both: a second cookie sent first cannot hide the one better-auth will read.
 * `secret` is the one better-auth signs with (`ctx.context.secret`).
 */
export function requestSessionTokens(
  headers: Headers | undefined,
  secret: string,
  { name }: { name?: string } = {}
): string[] {
  const stem = `${COOKIE_PREFIX}.session_token`;
  const tokens = parseCookieHeader(headers?.get('cookie'))
    .filter(([key]) => (name ? key === name : bareName(key) === stem))
    .map(([, value]) => tokenOfSignedValue(value, secret))
    .filter((token): token is string => token !== null);
  return [...new Set(tokens)];
}

/**
 * Whether any live session a request's cookies carry is View as (a platform
 * admin viewing as someone): the LTI link flow refuses such a browser at every
 * step. An expired row is no session, as better-auth reads it.
 */
export async function requestViewingAs(
  headers: Headers | undefined,
  secret: string
): Promise<boolean> {
  const tokens = requestSessionTokens(headers, secret);
  if (tokens.length === 0) return false;
  const viewing = await getPrisma().session.count({
    where: { token: { in: tokens }, impersonatedBy: { not: null }, expires_at: { gt: new Date() } },
  });
  return viewing > 0;
}

/**
 * What kind of confined session row `token` names: a launch session (the
 * confined session a launch opens), a link session (the LTI link screen's
 * sign-in, stamped with its nonce), or none.
 */
export async function confinedTokenKind(token: string | null): Promise<'launch' | 'link' | null> {
  if (!token) return null;
  const row = await getPrisma().session.findUnique({
    where: { token },
    select: { lti_classroom_id: true, lti_link_nonce: true },
  });
  if (!row?.lti_classroom_id) return null;
  return row.lti_link_nonce ? 'link' : 'launch';
}

/** Those of a request's session tokens that name a confined session row, in header order. */
export async function requestConfinedTokens(
  headers: Headers | undefined,
  secret: string,
  options: { name?: string } = {}
): Promise<string[]> {
  const tokens = requestSessionTokens(headers, secret, options);
  if (tokens.length === 0) return [];
  const rows = await getPrisma().session.findMany({
    where: { token: { in: tokens }, lti_classroom_id: { not: null } },
    select: { token: true },
  });
  const confined = new Set(rows.map(row => row.token));
  return tokens.filter(token => confined.has(token));
}

interface RuleContext {
  path?: string;
  headers?: Headers;
  /** better-auth's context; its `secret` signs the session cookies. */
  context?: {
    secret?: string;
    authCookies?: { sessionToken: { name: string }; dontRememberToken?: { name: string } };
  };
}

/**
 * Whether a request is a top-level navigation (`Sec-Fetch-Dest: document`).
 * A request that names no destination is not: collab's socket read forwards
 * the cookie header alone, and every browser that stores a frame cookie
 * sends `Sec-Fetch-Dest` on its navigations.
 */
export function isTopLevelRequest(headers: Headers | undefined | null): boolean {
  return headers?.get('sec-fetch-dest') === 'document';
}

const holdsFrameCookie = (headers: Headers | undefined | null, sessionTokenName: string) => {
  const name = frameCookieName(sessionTokenName);
  return parseCookieHeader(headers?.get('cookie')).some(([key]) => key === name);
};

/**
 * Whether a request is read as the LMS frame's session: it carries the frame
 * cookie under its exact name (`frameCookieName` of better-auth's
 * `sessionTokenName`) and is not a top-level navigation. A partitioned frame
 * cookie never reaches a top-level document request to our hosts; one that
 * does was stored outside the LMS's partition, and is never read
 * (`frameCookieMiddleware` expires it).
 */
export const readsFrameCookie = (
  headers: Headers | undefined | null,
  sessionTokenName: string
): boolean => !isTopLevelRequest(headers) && holdsFrameCookie(headers, sessionTokenName);

/** Whether a top-level request carries the frame cookie: it is not read, and its response expires it. */
export const carriesTopLevelFrameCookie = (
  headers: Headers | undefined | null,
  sessionTokenName: string
): boolean => isTopLevelRequest(headers) && holdsFrameCookie(headers, sessionTokenName);

/** A value signed as better-call signs a cookie (`<value>.<HMAC-SHA256, base64>`, URL-encoded). */
const signedCookieValue = (value: string, secret: string) =>
  encodeURIComponent(`${value}.${createHmac('sha256', secret).update(value).digest('base64')}`);

/** A live launch session, or a frame's copy of one (`copy`). */
export interface LiveLaunchSession {
  id: string;
  token: string;
  userId: string;
  classroomId: string;
  /** Who acts in a Student View (all of a course's staff share one test student). */
  actingId: string | null;
  copy: boolean;
}

/**
 * The launch session `token` names when it is live: a confined session of a
 * course link (a launch session or a frame's copy of one), not a link
 * session, not ended or expired; a copy only while its source stands and has
 * not expired either. Null for any other session: a full session, a link
 * session, a session that is gone. With whose it is, its class, who acts in
 * it, and whether it is a frame's copy.
 */
export async function liveLaunchSession(token: string | null): Promise<LiveLaunchSession | null> {
  if (!token) return null;
  const now = new Date();
  const row = await getPrisma().session.findFirst({
    where: {
      token,
      lti_classroom_id: { not: null },
      lti_course_link_id: { not: null },
      lti_link_nonce: null,
      expires_at: { gt: now },
      OR: [
        { lti_source_session_id: null },
        { lti_source_session: { is: { expires_at: { gt: now } } } },
      ],
    },
    select: {
      id: true,
      token: true,
      user_id: true,
      lti_classroom_id: true,
      lti_acting_id: true,
      lti_source_session_id: true,
    },
  });
  if (!row?.lti_classroom_id) return null;
  return {
    id: row.id,
    token: row.token,
    userId: row.user_id,
    classroomId: row.lti_classroom_id,
    actingId: row.lti_acting_id,
    copy: row.lti_source_session_id !== null,
  };
}

/** The frame cookie values a request carries under the exact name, in header order. */
const frameCookieValues = (headers: Headers | undefined | null, sessionTokenName: string) => {
  const name = frameCookieName(sessionTokenName);
  return parseCookieHeader(headers?.get('cookie'))
    .filter(([key]) => key === name)
    .map(([, value]) => value);
};

/**
 * The live launch session (`liveLaunchSession`) a request's frame cookie
 * names, for a request read as the frame's session (`readsFrameCookie`), or
 * null. A frame cookie naming anything else (a full session, a link session,
 * an ended one, a value not signed with `secret`) gives nothing.
 */
export async function liveFrameSession(
  headers: Headers | undefined | null,
  sessionTokenName: string,
  secret: string
): Promise<(LiveLaunchSession & { value: string }) | null> {
  if (!readsFrameCookie(headers, sessionTokenName)) return null;
  for (const value of frameCookieValues(headers, sessionTokenName)) {
    const live = await liveLaunchSession(tokenOfSignedValue(value, secret));
    if (live) return { ...live, value };
  }
  return null;
}

type FrameAuthCookies = {
  sessionToken: { name: string; attributes: Record<string, unknown> };
};

/**
 * The Set-Cookie entries for the LMS frame's session cookie
 * (`frameCookieName`: better-auth's Domain, `SameSite=None; Secure;
 * Partitioned`, Lax on plain http), the one serializer every response uses:
 * holding `token`, signed as better-auth signs it; or, with `token` null,
 * expiring it under every variant a browser may hold (with and without the
 * Domain, with and without `Partitioned`), so a copy a browser stored outside
 * the LMS's partition, or host-only, is deleted too. It never names a
 * first-party session cookie.
 */
export function frameSessionSetCookies(
  authCookies: FrameAuthCookies,
  secret: string,
  token: string | null
): string[] {
  const name = frameCookieName(authCookies.sessionToken.name);
  const attributes = launchSessionCookieAttributes(authCookies.sessionToken.attributes, {
    partitioned: true,
  });
  const sameSite = String(attributes.sameSite ?? 'lax');
  const entry = (domain: unknown, partitioned: boolean) =>
    [
      `${name}=${token ? signedCookieValue(token, secret) : ''}`,
      ...(token ? [] : ['Max-Age=0']),
      ...(domain ? [`Domain=${domain}`] : []),
      `Path=${attributes.path ?? '/'}`,
      ...(attributes.httpOnly ? ['HttpOnly'] : []),
      ...(attributes.secure ? ['Secure'] : []),
      `SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1)}`,
      ...(partitioned ? ['Partitioned'] : []),
    ].join('; ');
  const partitioned = Boolean(attributes.partitioned);
  if (token) return [entry(attributes.domain, partitioned)];
  const domains = attributes.domain ? [attributes.domain, null] : [null];
  const partitions = partitioned ? [true, false] : [false];
  return domains.flatMap(domain => partitions.map(p => entry(domain, p)));
}

/** Whether a response's Set-Cookie entries already set or expire the frame cookie. */
export const writesFrameCookie = (setCookies: readonly string[], sessionTokenName: string) => {
  const name = frameCookieName(sessionTokenName);
  return setCookies.some(entry => entry.startsWith(`${name}=`));
};

/**
 * The `hooks.before` rule (BEFORE_HOOK_RULES `lti-frame-session`), first, on
 * every path: a request that reads the frame session cookie
 * (`readsFrameCookie`) is read as the live launch session it names
 * (`liveFrameSession`) alone. That cookie's value becomes the request's
 * `session_token` (better-auth reads one name), with a signed
 * `dont_remember` (a launch session is never refreshed); every other session
 * cookie is dropped. A frame cookie that names no live launch session reads
 * as signed out: every session cookie is dropped and none is added (the
 * root middleware, `frameCookieMiddleware`, expires it). The frame cookie
 * stays in both cases, so `fixConfinedCookies` knows whose jar the response
 * writes to.
 */
export async function frameSessionRule(ctx: RuleContext) {
  const authCookies = ctx.context?.authCookies;
  if (!authCookies || !readsFrameCookie(ctx.headers, authCookies.sessionToken.name)) {
    return undefined;
  }
  const frameName = frameCookieName(authCookies.sessionToken.name);
  const secret = ctx.context?.secret ?? AUTH_SECRET;
  const live = await liveFrameSession(ctx.headers, authCookies.sessionToken.name, secret);
  const kept = parseCookieHeader(ctx.headers?.get('cookie'))
    .filter(([name]) => name === frameName || !isSessionCookie(name))
    .map(([name, value]) => `${name}=${value}`);
  if (live) {
    kept.push(`${authCookies.sessionToken.name}=${live.value}`);
    if (authCookies.dontRememberToken) {
      kept.push(`${authCookies.dontRememberToken.name}=${signedCookieValue('true', secret)}`);
    }
  }
  return { context: { headers: new Headers({ cookie: kept.join('; ') }) } };
}

/** The `hooks.before` rule (BEFORE_HOOK_RULES `lti-confined`), on every path but CONFINED_ALLOWED_PATHS. */
export async function confinedPathRule(ctx: RuleContext) {
  // A sign-in never runs from the LMS frame's jar: its session cookies would
  // be written where the frame cannot read them, or, carried to the frame
  // cookie, put a full session in the frame. Sign-in pages open in a new tab.
  const tokenName = ctx.context?.authCookies?.sessionToken.name;
  if (isSignInPath(ctx.path) && tokenName && readsFrameCookie(ctx.headers, tokenName)) {
    throw new APIError('FORBIDDEN', { message: FRAME_SIGN_IN_REFUSED_MESSAGE });
  }
  const tokens = await requestConfinedTokens(ctx.headers, ctx.context?.secret ?? AUTH_SECRET);
  if (tokens.length === 0) return undefined;
  if (!isSignInPath(ctx.path)) {
    throw new APIError('FORBIDDEN', { message: CONFINED_REFUSED_MESSAGE });
  }
  // A sign-in from a confined browser: every confined session it sent ends
  // (its row deleted, its user's session epoch bumped), and the sign-in runs
  // as if no session were sent.
  for (const token of tokens) await endSessionByToken(token);
  const kept = parseCookieHeader(ctx.headers?.get('cookie'))
    .filter(([name]) => !isSessionCookie(name))
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  return { context: { headers: new Headers({ cookie: kept }) } };
}

interface AfterContext {
  path?: string;
  headers?: Headers;
  responseHeaders?: Headers;
  context: {
    responseHeaders?: Headers;
    returned?: unknown;
    secret: string;
    authCookies: {
      sessionToken: { name: string; attributes: Record<string, unknown> };
      sessionData: { name: string; attributes: Record<string, unknown> };
      dontRememberToken?: { name: string; attributes: Record<string, unknown> };
    };
  };
  setCookie: (name: string, value: string, attributes?: Record<string, unknown>) => unknown;
  setSignedCookie: (
    name: string,
    value: string,
    secret: string,
    attributes?: Record<string, unknown>
  ) => Promise<unknown>;
  json: (body: unknown) => unknown;
}

const setCookiesOf = (ctx: AfterContext): string[] =>
  ctx.context.responseHeaders?.getSetCookie?.() ?? [];

const expires = (entry: string) => /;\s*max-age=0(\s*;|$)/i.test(entry);

/** Removes the response's Set-Cookie entries for `name` (and its chunks). */
function scrubSetCookie(ctx: AfterContext, name: string) {
  const targets = new Set<Headers>();
  if (ctx.responseHeaders) targets.add(ctx.responseHeaders);
  if (ctx.context.responseHeaders) targets.add(ctx.context.responseHeaders);
  for (const headers of targets) {
    const entries = headers.getSetCookie();
    const kept = entries.filter(e => !e.startsWith(`${name}=`) && !e.startsWith(`${name}.`));
    if (kept.length === entries.length) continue;
    headers.delete('set-cookie');
    for (const entry of kept) headers.append('set-cookie', entry);
  }
}

/** Appends Set-Cookie `entries` to a hook's or endpoint's response headers. */
export function appendSetCookies(
  ctx: { responseHeaders?: Headers; context: { responseHeaders?: Headers } },
  entries: readonly string[]
) {
  const target = ctx.responseHeaders ?? ctx.context.responseHeaders;
  if (!target) throw new Error('No response headers to write cookies to');
  for (const entry of entries) target.append('set-cookie', entry);
}

/**
 * A response to a request read as its frame session (`frameSessionRule`)
 * writes only the frame jar: its `session_token`, `session_data` and
 * `dont_remember` entries are dropped, and the last token entry is carried
 * to the frame cookie (`frameSessionSetCookies`), set or expired; set only
 * for a launch session's token.
 */
async function keepInFrameJar(ctx: AfterContext) {
  const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
  const firstParty = [sessionToken.name, sessionData.name, dontRememberToken?.name].filter(
    (name): name is string => Boolean(name)
  );
  const entries = setCookiesOf(ctx);
  const touched = entries.filter(e =>
    firstParty.some(n => e.startsWith(`${n}=`) || e.startsWith(`${n}.`))
  );
  if (touched.length === 0) return;
  const lastToken = entries.filter(e => e.startsWith(`${sessionToken.name}=`)).at(-1);
  for (const name of firstParty) scrubSetCookie(ctx, name);
  if (!lastToken) return;
  scrubSetCookie(ctx, frameCookieName(sessionToken.name));
  const token = expires(lastToken)
    ? null
    : tokenOfSignedValue(lastToken.slice(sessionToken.name.length + 1).split(';')[0]);
  if (!expires(lastToken) && !token) return;
  // The frame cookie holds a launch session only: any other session token a
  // frame response sets is dropped with the first-party entries.
  if (token && (await confinedTokenKind(token)) !== 'launch') return;
  appendSetCookies(ctx, frameSessionSetCookies(ctx.context.authCookies, ctx.context.secret, token));
}

/**
 * `hooks.after`: for the session token a response leaves (one it sets, else
 * the request's; never one it expires), when it is a confined session's and
 * the response writes session cookies, expire `session_data` and set the token
 * cookie again without Max-Age. A request read as its frame session gets
 * its response's session cookies in the frame jar only (`keepInFrameJar`).
 */
export async function fixConfinedCookies(ctx: AfterContext): Promise<void> {
  const { sessionToken, sessionData } = ctx.context.authCookies;
  const entries = setCookiesOf(ctx);
  if (entries.length === 0) return;
  if (readsFrameCookie(ctx.headers, sessionToken.name)) return keepInFrameJar(ctx);
  const tokenEntries = entries.filter(e => e.startsWith(`${sessionToken.name}=`));
  const lastToken = tokenEntries.at(-1);
  const writesData = entries.some(
    e =>
      (e.startsWith(`${sessionData.name}=`) || e.startsWith(`${sessionData.name}.`)) && !expires(e)
  );
  if (!lastToken && !writesData) return;
  if (lastToken && expires(lastToken)) return;
  const token = lastToken
    ? tokenOfSignedValue(lastToken.slice(sessionToken.name.length + 1).split(';')[0])
    : ((await requestConfinedTokens(ctx.headers, ctx.context.secret))[0] ?? null);
  const kind = await confinedTokenKind(token);
  if (!kind) return;

  scrubSetCookie(ctx, sessionData.name);
  ctx.setCookie(sessionData.name, '', { ...sessionData.attributes, maxAge: 0 });
  if (lastToken) {
    // A launch session's cookies are cross-site (`SameSite=None` when
    // Secure); a link session is a sign-in on a screen that refuses frames,
    // and keeps better-auth's attributes.
    const attributesOf = (attributes: Record<string, unknown>) => {
      if (kind === 'launch') return launchSessionCookieAttributes(attributes);
      const { maxAge: _maxAge, ...rest } = attributes;
      return rest;
    };
    scrubSetCookie(ctx, sessionToken.name);
    await ctx.setSignedCookie(
      sessionToken.name,
      token!,
      ctx.context.secret,
      attributesOf(sessionToken.attributes)
    );
    // A sign-in's session stamped as a link session gets `dont_remember`
    // too, so no read refreshes it (the LTI helper sets it on its own).
    const { dontRememberToken } = ctx.context.authCookies;
    if (dontRememberToken) {
      scrubSetCookie(ctx, dontRememberToken.name);
      await ctx.setSignedCookie(
        dontRememberToken.name,
        'true',
        ctx.context.secret,
        kind === 'launch'
          ? launchSessionCookieAttributes(dontRememberToken.attributes)
          : dontRememberToken.attributes
      );
    }
  }
}

/**
 * `hooks.after` on /get-session: a confined session's user as id, name and
 * image only, and its session with its two markers (the classroom and course
 * link it opened); a link session (the LTI link screen's sign-in) as no
 * session.
 */
export async function redactConfinedGetSession(ctx: AfterContext): Promise<unknown> {
  if (ctx.path !== '/get-session') return undefined;
  const body = ctx.context.returned as
    | { session?: Record<string, unknown>; user?: Record<string, unknown> }
    | null
    | undefined;
  const session = body?.session;
  if (!session?.lti_classroom_id || !body?.user) return undefined;
  if (typeof session.id === 'string' && (await isLinkSession({ id: session.id }))) {
    return ctx.json(null);
  }
  return ctx.json({
    session: {
      id: session.id,
      userId: session.userId,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      lti_classroom_id: session.lti_classroom_id,
      lti_course_link_id: session.lti_course_link_id ?? null,
    },
    user: {
      id: body.user.id,
      name: body.user.name,
      image: body.user.image ?? null,
      createdAt: body.user.createdAt,
      updatedAt: body.user.updatedAt,
    },
  });
}
