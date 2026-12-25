/**
 * The limits on signing up and signing in by email, for a class on one
 * school network: many people behind one client address, each trying little.
 *
 * Each request counts, before anything is looked up, against:
 *   - its email AND its client address (`PER_EMAIL`), so guessing one
 *     person's password or code stays slow, and nobody on another address can
 *     use up a person's tries;
 *   - its client address, in all (`requests`), per path;
 *   - its client address, over an hour, for a sign-up (`signUps`) and for a
 *     request that mails a code (`mails`);
 *   - its client address, for a password or code tried (`failures`). That one
 *     is taken before the try and given back when it succeeds, so tries sent
 *     at once are held to it as well.
 *
 * A refusal is one answer for every limit and every email, decided from the
 * counts alone: it says nothing of whether the email has an account.
 *
 * Each `max` holds over the running window and the one before (`countAttempt`),
 * so over any span of `windowMs`. The counts are in the database, one for all
 * of the app's machines, and keyed by HMAC. When they cannot be read or
 * written the request fails: the endpoints need the same database.
 *
 * On wherever better-auth's own limiter is (production), for requests only: a
 * call inside the server (`auth.api.*`) is not counted.
 */

import { APIError, getIP, isAPIError } from 'better-auth/api';
import { countAttempt } from '@classmoji/services/address-code';
import { reportError } from '@classmoji/utils/error-report';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Tries a minute for one email from one client address, by path. */
const PER_EMAIL: Record<string, number> = {
  '/sign-in/email': 5,
  '/sign-up/email': 3,
  '/email-otp/send-verification-otp': 3,
  '/email-otp/request-password-reset': 3,
  '/email-otp/verify-email': 5,
  '/email-otp/reset-password': 5,
};

/** The limits of one client address. */
export const EMAIL_SIGN_IN_LIMITS = {
  /** Per path: a steady 100 a minute. */
  requests: { kind: 'auth-ip', max: 200, windowMs: MINUTE },
  /** Two lectures of 500. */
  signUps: { kind: 'auth-sign-up-ip', max: 1000, windowMs: HOUR },
  /** Their codes, and a second one for every other person. */
  mails: { kind: 'auth-mail-ip', max: 1500, windowMs: HOUR },
  /**
   * Wrong passwords and codes together: a steady 15 a minute. A class of 100
   * signing in within two minutes stays under it with one in ten mistyping
   * both. Tries still being checked count too: 30 at the same instant fill it
   * until they answer.
   */
  failures: { kind: 'auth-failed-ip', max: 30, windowMs: MINUTE },
} as const;

/** The paths the limits are on. */
export const EMAIL_SIGN_IN_PATHS: ReadonlySet<string> = new Set(Object.keys(PER_EMAIL));

const MAIL_PATHS = new Set([
  '/email-otp/send-verification-otp',
  '/email-otp/request-password-reset',
]);
const GUESS_PATHS = new Set([
  '/sign-in/email',
  '/email-otp/verify-email',
  '/email-otp/reset-password',
]);

/** better-auth's own limiter's words, which the sign-in screens show. */
export const TOO_MANY_REQUESTS_MESSAGE = 'Too many requests. Please try again later.';

interface HookContext {
  path?: string;
  request?: Request;
  body?: unknown;
  context: object;
}

/** Gives back a request's hit on `failures`, until its sign-in has answered. */
const pendingTries = new WeakMap<Request, () => Promise<void>>();

async function take(limit: Parameters<typeof countAttempt>[0], ...key: string[]) {
  const giveBack = await countAttempt(limit, ...key);
  if (!giveBack) throw new APIError('TOO_MANY_REQUESTS', { message: TOO_MANY_REQUESTS_MESSAGE });
  return giveBack;
}

/** The `hooks.before` rule (BEFORE_HOOK_RULES `email-sign-in-limits`). */
export async function limitEmailSignIn({ path, request, body, context }: HookContext) {
  const { rateLimit, options } = context as {
    rateLimit: { enabled: boolean };
    options: Parameters<typeof getIP>[1];
  };
  if (!path || !request || !rateLimit.enabled) return;
  // The address better-auth's limiter would count (an IPv6 one by its network).
  const ip = getIP(request, options) ?? 'unknown';
  const { email } = (body ?? {}) as { email?: unknown };
  const giveBackRequest = await take(EMAIL_SIGN_IN_LIMITS.requests, path, ip);
  if (typeof email === 'string') {
    const limit = { kind: 'auth-email-ip', max: PER_EMAIL[path]!, windowMs: MINUTE };
    try {
      await take(limit, path, email.trim().toLowerCase(), ip);
    } catch (refusal) {
      // One person's refused tries take nothing from the class.
      await giveBackRequest();
      throw refusal;
    }
  }
  if (path === '/sign-up/email') await take(EMAIL_SIGN_IN_LIMITS.signUps, ip);
  if (MAIL_PATHS.has(path)) await take(EMAIL_SIGN_IN_LIMITS.mails, ip);
  if (GUESS_PATHS.has(path))
    pendingTries.set(request, await take(EMAIL_SIGN_IN_LIMITS.failures, ip));
}

/**
 * `hooks.after`: a password or code that was right is no failure. A right
 * password for an email not confirmed yet stays counted: it signs nobody in,
 * and mails a code each time.
 */
export async function settleEmailSignIn(ctx: {
  request?: Request;
  context: { returned?: unknown };
}): Promise<void> {
  const giveBack = ctx.request && pendingTries.get(ctx.request);
  if (!giveBack || ctx.context.returned === undefined || isAPIError(ctx.context.returned)) return;
  // The person is signed in; a hit left behind goes with its window.
  await giveBack().catch(error => reportError(error, { surface: 'auth.email_sign_in_limit' }));
}
