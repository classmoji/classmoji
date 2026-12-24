/**
 * better-auth's side of the LTI link screen (Classmoji accounts):
 *
 *  - `linkSignInRule` (a `hooks.before` rule on the sign-in and sign-up
 *    paths): a sign-in whose `callbackURL` is a link screen must name the
 *    state the browser's link cookie holds, live; a Github or Gitlab sign-in
 *    then carries that state across the provider round trip in the OAuth
 *    state's server context (which no client can set); an email sign-up
 *    there (the create path) records the address it typed on the state, and
 *    is refused in a LOCKED or archived class, and for an address the learner
 *    did not confirm when the link asks whose LMS login it is. A browser viewing as someone
 *    is refused.
 *  - `linkStampFor` (`session.create.before`): the stamp of a session made by
 *    such a sign-in (`/sign-in/email` naming the link screen, or a provider
 *    callback whose server context names the state), checked against the
 *    cookie again; a sign-in that names a link state it can't be stamped
 *    with is refused, so it never becomes a full session.
 *  - `refusesNewLinkUser` (`user.create.before`): a provider sign-in on the
 *    link screen makes no new account (only the email sign-up does).
 *  - `noteLinkSignUp` (`user.create.after`): the account that email sign-up
 *    made is recorded on the state; it is the only one the create path
 *    finishes.
 *  - `linkCallbackRefusal` (`hooks.after`): a provider callback carrying a
 *    link state that was refused goes back to the link screen with the
 *    refusal's fixed code, never a bare error page.
 *
 * Never for View as, and never for the LTI helper's own sessions (written
 * through Prisma, so no hook sees them).
 */

import { APIError, addOAuthServerContext, getOAuthState, isAPIError } from 'better-auth/api';
import * as z from 'zod';
import * as ltiLink from '@classmoji/services/lti-link';
import { refuseOAuthQuery } from '../appConnectionGuard.ts';
import { GITLAB_INSTANCE_CALLBACK_PATH } from '../gitlabInstances.ts';
import { AUTH_SECRET } from '../secret.ts';
import { SIGN_UP_PASSWORD_LENGTH } from '../signUpRules.ts';
import { requestViewingAs } from './confinedHooks.ts';
import { linkCookieName, readCookie } from './cookies.ts';

/** The webapp's link screen. */
export const LINK_SCREEN_PATH = '/lti/link';

export const LINK_EXPIRED_MESSAGE = 'This link has expired. Open the class from Canvas again.';
export const LINK_VIEWING_AS_MESSAGE = "This can't be done while viewing as someone.";
/** A LOCKED or archived class links only an account already in it: no new account there. */
export const LINK_CLASS_CLOSED_MESSAGE =
  "This class isn't taking new accounts. Sign in to the Classmoji account you use in it.";
/** The link asks whose LMS login it is, and this address was not confirmed (`confirmIdentity`). */
export const LINK_UNNAMED_MESSAGE = 'Confirm whose Canvas login this is first.';
export const LINK_NO_SIGN_UP_MESSAGE =
  'No Classmoji account uses this sign-in. Sign in with the account you use, or create one with your email and a password.';

/**
 * The codes a refused provider callback brings back to the link screen
 * (`?error=`), and what the screen says for each. Any other refusal there is
 * `refused`; an error better-auth's own callback reports keeps its own code,
 * which the screen answers with its generic line.
 */
export const LINK_CALLBACK_ERRORS = {
  expired: 'lti_link_expired',
  no_sign_up: 'lti_no_sign_up',
  refused: 'lti_sign_in_refused',
} as const;

const LINK_CALLBACK_MESSAGES: Record<string, string> = {
  [LINK_CALLBACK_ERRORS.expired]: LINK_EXPIRED_MESSAGE,
  [LINK_CALLBACK_ERRORS.no_sign_up]: LINK_NO_SIGN_UP_MESSAGE,
  [LINK_CALLBACK_ERRORS.refused]: "That sign-in can't be used here.",
};

/** What the link screen says for a `?error=` code a refused callback set, or null for any other. */
export function linkCallbackMessage(code: string | null | undefined): string | null {
  return code && Object.hasOwn(LINK_CALLBACK_MESSAGES, code) ? LINK_CALLBACK_MESSAGES[code]! : null;
}

/** The provider sign-ins a link screen offers, and the email sign-in and sign-up. */
export const LINK_SIGN_IN_PATHS: ReadonlySet<string> = new Set([
  '/sign-in/social',
  '/gitlab-instance/sign-in',
  '/sign-in/email',
  '/sign-up/email',
]);

const OAUTH_SIGN_IN_PATHS = new Set(['/sign-in/social', '/gitlab-instance/sign-in']);
const CALLBACK_PATHS = new Set(['/callback/:id', GITLAB_INSTANCE_CALLBACK_PATH]);

/** The link state a `callbackURL` names (`/lti/link?state=…`, on any origin), or null. */
export function linkStateOfCallback(callbackURL: unknown): string | null {
  if (typeof callbackURL !== 'string' || callbackURL.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(callbackURL, 'http://link.invalid');
  } catch {
    return null;
  }
  // Any spelling of the path counts (a trailing slash, case): the stricter reading.
  const path = url.pathname.replace(/\/+$/, '').toLowerCase();
  if (path !== LINK_SCREEN_PATH) return null;
  return url.searchParams.get('state') ?? '';
}

/** The browser's link cookie: its state id and nonce, or null. */
export function linkCookieOf(headers: Headers | undefined | null) {
  return ltiLink.parseLinkCookie(readCookie(headers, linkCookieName()));
}

/**
 * Whether better-auth's sign-up would go on to make or answer an account for
 * this body: an address it reads as one (`z.email()`, as the sign-up checks
 * it) and a password of a length it takes. A body it refuses notes nothing.
 */
function signUpWouldRun(body: { email?: unknown; password?: unknown } | undefined): boolean {
  const password = body?.password;
  return (
    z.email().safeParse(body?.email).success &&
    typeof password === 'string' &&
    password.length >= SIGN_UP_PASSWORD_LENGTH.min &&
    password.length <= SIGN_UP_PASSWORD_LENGTH.max
  );
}

interface RuleContext {
  path?: string;
  headers?: Headers;
  body?: unknown;
}

const callbackOf = (body: unknown) =>
  body && typeof body === 'object' ? (body as { callbackURL?: unknown }).callbackURL : undefined;

/** The `hooks.before` rule (BEFORE_HOOK_RULES `lti-link-sign-in`). */
export async function linkSignInRule(ctx: RuleContext) {
  const stateId = linkStateOfCallback(callbackOf(ctx.body));
  if (stateId === null) return undefined;
  // The session it makes is confined (a link session): it resumes no app
  // connection, here or after a provider round trip.
  refuseOAuthQuery(ctx);
  // Never under View as: no sign-in, sign-up or account is made for the link
  // screen in a browser viewing as someone.
  if (await requestViewingAs(ctx.headers, AUTH_SECRET)) {
    throw new APIError('FORBIDDEN', { message: LINK_VIEWING_AS_MESSAGE });
  }
  const cookie = linkCookieOf(ctx.headers);
  if (!cookie || cookie.stateId !== stateId || !(await ltiLink.readLink(stateId, cookie.nonce))) {
    throw new APIError('FORBIDDEN', { message: LINK_EXPIRED_MESSAGE });
  }
  if (ctx.path && OAUTH_SIGN_IN_PATHS.has(ctx.path)) {
    await addOAuthServerContext({ ltiLink: stateId });
  }
  // The create path: the state keeps the address and name the sign-up typed
  // (the sign-up itself answers as it always does). A sign-up better-auth
  // refuses (an address it does not read as one, a password too short or too
  // long) notes nothing, so the screen offers no code for it.
  if (ctx.path === '/sign-up/email') {
    const body = ctx.body as { email?: unknown; name?: unknown; password?: unknown } | undefined;
    if (!signUpWouldRun(body)) return undefined;
    const noted = await ltiLink.noteTypedAddress(
      stateId,
      cookie.nonce,
      body?.email,
      undefined,
      body?.name
    );
    if (noted === 'closed') {
      throw new APIError('FORBIDDEN', { message: LINK_CLASS_CLOSED_MESSAGE });
    }
    if (noted === 'unnamed') {
      throw new APIError('FORBIDDEN', { message: LINK_UNNAMED_MESSAGE });
    }
    if (noted !== 'noted') throw new APIError('FORBIDDEN', { message: LINK_EXPIRED_MESSAGE });
  }
  return undefined;
}

/** The link state a provider callback carries in its OAuth state's server context, or null. */
async function callbackLinkState(path: string | undefined): Promise<string | null> {
  if (!path || !CALLBACK_PATHS.has(path)) return null;
  const value = (await getOAuthState())?.serverContext?.ltiLink;
  return typeof value === 'string' ? value : null;
}

interface HookContext {
  path?: string;
  headers?: Headers;
  body?: unknown;
}

/**
 * The stamp for a session a link-screen sign-in makes (`session.create.before`),
 * or null for any other session. Throws when the sign-in names a link state
 * whose cookie or row is gone: it never becomes a full session.
 */
export async function linkStampFor(
  ctx: HookContext | undefined,
  { impersonated }: { impersonated: boolean }
): Promise<Awaited<ReturnType<typeof ltiLink.linkStamp>>> {
  if (!ctx || impersonated) return null;
  const stateId =
    ctx.path === '/sign-in/email'
      ? linkStateOfCallback(callbackOf(ctx.body))
      : await callbackLinkState(ctx.path);
  if (stateId === null) return null;
  const cookie = linkCookieOf(ctx.headers);
  const stamp =
    cookie && cookie.stateId === stateId ? await ltiLink.linkStamp(stateId, cookie.nonce) : null;
  if (!stamp) throw new APIError('FORBIDDEN', { message: LINK_EXPIRED_MESSAGE });
  return stamp;
}

/**
 * `user.create.after`: an email sign-up on the link screen (the create path)
 * records the account it made on the state. Nothing for any other new account.
 */
export async function noteLinkSignUp(
  user: { id?: unknown; email?: unknown },
  ctx: HookContext | null | undefined
): Promise<void> {
  if (!ctx || ctx.path !== '/sign-up/email') return;
  const stateId = linkStateOfCallback(callbackOf(ctx.body));
  if (stateId === null) return;
  const cookie = linkCookieOf(ctx.headers);
  if (!cookie || cookie.stateId !== stateId) return;
  if (typeof user.id !== 'string' || typeof user.email !== 'string') return;
  await ltiLink.noteCreatedUser(stateId, cookie.nonce, { id: user.id, email: user.email });
}

/**
 * `user.create.before`: true when a link-screen sign-in would make a new
 * account. Only the email sign-up (the create path) makes one there.
 */
export async function refusesNewLinkUser(ctx: HookContext | undefined): Promise<boolean> {
  if (!ctx || ctx.path === '/sign-up/email') return false;
  if (ctx.path === '/sign-in/email') return linkStateOfCallback(callbackOf(ctx.body)) !== null;
  return (await callbackLinkState(ctx.path)) !== null;
}

interface AfterContext {
  path?: string;
  responseHeaders?: Headers;
  context: { returned?: unknown; responseHeaders?: Headers };
}

/**
 * `hooks.after` on a provider callback: when the callback carries a link
 * state (its OAuth state's server context, which only the link screen's
 * sign-in sets) and was refused (a 4xx or 5xx `APIError`, a hook's refusal:
 * the link expired, no account uses this sign-in, or any other), the address
 * the browser goes to instead: the link screen with the refusal's fixed code.
 * Null for every other answer, a redirect better-auth's callback already
 * made included. The caller sends it with no Set-Cookie (`dropSetCookies`).
 */
export async function linkCallbackRefusal(ctx: AfterContext): Promise<string | null> {
  const returned = ctx.context.returned;
  if (!isAPIError(returned) || returned.statusCode < 400) return null;
  const stateId = await callbackLinkState(ctx.path);
  if (stateId === null) return null;
  const message = (returned.body as { message?: unknown } | undefined)?.message;
  const code =
    message === LINK_EXPIRED_MESSAGE
      ? LINK_CALLBACK_ERRORS.expired
      : message === LINK_NO_SIGN_UP_MESSAGE
        ? LINK_CALLBACK_ERRORS.no_sign_up
        : LINK_CALLBACK_ERRORS.refused;
  const params = new URLSearchParams({ state: stateId, error: code });
  return `${LINK_SCREEN_PATH}?${params}`;
}

/**
 * Removes every Set-Cookie the response has gathered so far: the refused
 * callback's redirect leaves with none, so no cookie a step before the
 * refusal set (a session's included) reaches the browser.
 */
export function dropSetCookies(ctx: AfterContext): void {
  ctx.responseHeaders?.delete('set-cookie');
  ctx.context.responseHeaders?.delete('set-cookie');
}
