/**
 * better-auth's side of the confined launch session (an LTI learner's session,
 * `sessions.lti_classroom_id` set):
 *
 *  - `confinedPathRule` (a `hooks.before` rule): a confined session reaches
 *    only `/get-session`, `/sign-out` and the LTI endpoints. A sign-in path
 *    ends it (its row deleted) and runs signed out, its session cookies
 *    stripped from the request (so a new session is not made a
 *    `dont_remember` one); every other path refuses it.
 *  - `fixConfinedCookies` (`hooks.after`, every path, a thrown one included):
 *    when a response writes session cookies for a confined session, its
 *    `session_data` is expired and its token cookie set again without
 *    Max-Age, so it never gets a cookie cache or a lasting cookie; a launch
 *    session's again `SameSite=None` when Secure, as the LTI helper sets it.
 *  - `redactConfinedGetSession` (`hooks.after` on /get-session): a confined
 *    session's user is handed out as id, name and image only.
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
import { parseCookieHeader } from './cookies.ts';
import { LTI_ENDPOINT_PATHS, launchSessionCookieAttributes } from './plugin.ts';

export const CONFINED_REFUSED_MESSAGE = 'Open this class from your LMS, or sign in.';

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

const SESSION_COOKIE_STEMS = ['session_token', 'session_data', 'dont_remember'].map(
  name => `${COOKIE_PREFIX}.${name}`
);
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
 * Every validly signed session token a request's cookie header carries, under
 * either cookie name (with and without `__Secure-`), in header order.
 * better-auth reads one exact name, so the rules below look at all of them: a
 * second cookie sent first cannot hide the one better-auth will read.
 * `secret` is the one better-auth signs with (`ctx.context.secret`).
 */
export function requestSessionTokens(headers: Headers | undefined, secret: string): string[] {
  const stem = `${COOKIE_PREFIX}.session_token`;
  const tokens = parseCookieHeader(headers?.get('cookie'))
    .filter(([name]) => bareName(name) === stem)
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
  secret: string
): Promise<string[]> {
  const tokens = requestSessionTokens(headers, secret);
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
  context?: { secret?: string };
}

/** The `hooks.before` rule (BEFORE_HOOK_RULES `lti-confined`), on every path but CONFINED_ALLOWED_PATHS. */
export async function confinedPathRule(ctx: RuleContext) {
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

const isPartitioned = (entry: string) => /;\s*partitioned(\s*;|$)/i.test(entry);

/**
 * A response that expires the session token also expires the partitioned
 * copies of the session cookies (a launch inside the LMS page's frame sets
 * them partitioned, and a cookie is expired only by a Set-Cookie of its own
 * partition). Harmless where there is none.
 */
function expirePartitionedTwins(ctx: AfterContext) {
  const { sessionToken, dontRememberToken } = ctx.context.authCookies;
  const entries = setCookiesOf(ctx);
  for (const cookie of [sessionToken, dontRememberToken]) {
    if (!cookie || !cookie.attributes.secure) continue;
    const own = entries.filter(e => e.startsWith(`${cookie.name}=`));
    if (own.some(isPartitioned) || !own.some(expires)) continue;
    ctx.setCookie(cookie.name, '', { ...cookie.attributes, maxAge: 0, partitioned: true });
  }
}

/**
 * `hooks.after`: for the session token a response leaves (one it sets, else
 * the request's; never one it expires), when it is a confined session's and
 * the response writes session cookies, expire `session_data` and set the token
 * cookie again without Max-Age, partitioned when the response's own set was
 * (a launch inside the LMS page's frame). A response that expires the token
 * expires its partitioned copies too (`expirePartitionedTwins`).
 */
export async function fixConfinedCookies(ctx: AfterContext): Promise<void> {
  const { sessionToken, sessionData } = ctx.context.authCookies;
  const entries = setCookiesOf(ctx);
  if (entries.length === 0) return;
  const tokenEntries = entries.filter(e => e.startsWith(`${sessionToken.name}=`));
  const lastToken = tokenEntries.at(-1);
  const writesData = entries.some(
    e =>
      (e.startsWith(`${sessionData.name}=`) || e.startsWith(`${sessionData.name}.`)) && !expires(e)
  );
  if (!lastToken && !writesData) return;
  if (lastToken && expires(lastToken)) {
    expirePartitionedTwins(ctx);
    return;
  }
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
    // and keeps better-auth's attributes. A launch session set partitioned
    // (inside the LMS page's frame) stays partitioned.
    const partitioned = isPartitioned(lastToken);
    const attributesOf = (attributes: Record<string, unknown>) => {
      if (kind === 'launch') return launchSessionCookieAttributes(attributes, { partitioned });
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
          ? launchSessionCookieAttributes(dontRememberToken.attributes, { partitioned })
          : dontRememberToken.attributes
      );
    }
  }
}

/**
 * `hooks.after` on /get-session: a confined session's user as id, name and
 * image only; a link session (the LTI link screen's sign-in) as no session.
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
