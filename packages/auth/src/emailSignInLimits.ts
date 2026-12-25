/**
 * The limits on signing up and signing in by email, for a class on one
 * school network: many people behind one client address, each trying little.
 *
 * Before anything is looked up, a request counts against:
 *   - its client address, per path (`requests`);
 *   - its email AND its client address (`PER_EMAIL`), so guessing one
 *     person's password or code stays slow, and nobody on another address can
 *     use up a person's tries;
 *   - for a password or code about to be checked, its client address
 *     (`failures`). That one is taken before the check and given back when
 *     the try was right, or the endpoint refused it with nothing checked, so
 *     tries sent at once are held to it as well.
 * And over an hour, per client address, the sign-ups (`signUps`) and the
 * requests for a mailed code (`mails`) that the endpoint accepted. These are
 * counted once it has, so requests on their way at the same time can pass the
 * cap together, as many as `requests` lets through on the paths it covers.
 *
 * A request that a limit refuses counts toward none. Every refusal is one
 * answer, decided from the counts alone: it says nothing of whether the email
 * has an account.
 *
 * The windows slide (`countAttempt`). The counts are in the database, one for
 * all of the app's machines, and keyed by HMAC. When they cannot be read or
 * written the request fails: the endpoints need the same database.
 *
 * On wherever better-auth's own limiter is (production), for requests only: a
 * call inside the server (`auth.api.*`) is not counted.
 */

import { APIError, formCsrfMiddleware, getIP, isAPIError } from 'better-auth/api';
import { countAttempt, hasRoom, refusedJustNow } from '@classmoji/services/address-code';
import { reportError } from '@classmoji/utils/error-report';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Requests a minute for one email from one client address, by path. */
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
  /** Per path: two classes of 100 in the same two minutes, with room to spare. */
  requests: { kind: 'auth-ip', max: 150, windowMs: MINUTE },
  /** Two lectures of 500. */
  signUps: { kind: 'auth-sign-up-ip', max: 1000, windowMs: HOUR },
  /** Their codes, and a second one for every other person. */
  mails: { kind: 'auth-mail-ip', max: 1500, windowMs: HOUR },
  /**
   * Wrong passwords and codes together: two classes of 100 signing in within
   * two minutes stay under it with one in ten mistyping both. Tries still
   * being checked count too: 30 in the same instant fill it until they answer.
   */
  failures: { kind: 'auth-failed-ip', max: 30, windowMs: MINUTE },
} as const;

/** The paths the limits are on. */
export const EMAIL_SIGN_IN_PATHS: ReadonlySet<string> = new Set(Object.keys(PER_EMAIL));

/** The paths that check a password or a code. */
export const EMAIL_TRY_PATHS: ReadonlySet<string> = new Set([
  '/sign-in/email',
  '/email-otp/verify-email',
  '/email-otp/reset-password',
]);

/** The hourly cap a path counts toward. */
const HOURLY: Record<string, Limit | undefined> = {
  '/sign-up/email': EMAIL_SIGN_IN_LIMITS.signUps,
  '/email-otp/send-verification-otp': EMAIL_SIGN_IN_LIMITS.mails,
  '/email-otp/request-password-reset': EMAIL_SIGN_IN_LIMITS.mails,
};

/**
 * The endpoints' refusals of a try whose password or code they did not check.
 * (A reset's code may be checked before the endpoint runs, by the
 * `address-proof` rule: a wrong one is refused there, and stays counted.)
 */
const NOTHING_CHECKED = new Set([
  'VALIDATION_ERROR',
  'INVALID_EMAIL',
  'PASSWORD_TOO_SHORT',
  'PASSWORD_TOO_LONG',
]);

/** better-auth's own limiter's words, which the sign-in screens show. */
const TOO_MANY_REQUESTS_MESSAGE = 'Too many requests. Please try again later.';

type Limit = Parameters<typeof countAttempt>[0];

interface HookContext {
  path?: string;
  request?: Request;
  body?: unknown;
  context: object;
}

/** What a request has counted so far: how to give each hit back. */
interface Turn {
  ip: string;
  taken: (() => Promise<void>)[];
  giveBackTry?: () => Promise<void>;
}
const turns = new WeakMap<Request, Turn>();

/** A count that could not be put right goes with its window: the answer stands. */
const settled = (work: Promise<unknown>) =>
  work.catch(error => reportError(error, { surface: 'auth.email_sign_in_limit' }));

const tooMany = () => new APIError('TOO_MANY_REQUESTS', { message: TOO_MANY_REQUESTS_MESSAGE });

/** Refuses the request, and gives back what it had counted. */
async function refuse(turn: Turn): Promise<never> {
  await settled(Promise.all(turn.taken.map(giveBack => giveBack())));
  throw tooMany();
}

/** Counts the request toward `limit`, or refuses it. */
async function take(turn: Turn, limit: Limit, ...key: string[]) {
  const giveBack = (await countAttempt(limit, ...key)) ?? (await refuse(turn));
  turn.taken.push(giveBack);
  return giveBack;
}

/** The `hooks.before` rule (BEFORE_HOOK_RULES `email-sign-in-limits`). */
export async function limitEmailSignIn(ctx: HookContext): Promise<void> {
  const { path, request, body } = ctx;
  const { rateLimit, options } = ctx.context as {
    rateLimit: { enabled: boolean };
    options: Parameters<typeof getIP>[1];
  };
  if (!path || !request || !rateLimit.enabled) return;
  // A request another site set off is refused uncounted. better-auth's own
  // check, which some of these endpoints run, and only after the hooks.
  await formCsrfMiddleware(ctx as Parameters<typeof formCsrfMiddleware>[0]);

  // The address better-auth's limiter would count (an IPv6 one by its network).
  const ip = getIP(request, options) ?? 'unknown';
  const { email } = (body ?? {}) as { email?: unknown };
  const counts: [Limit, ...string[]][] = [[EMAIL_SIGN_IN_LIMITS.requests, path, ip]];
  if (typeof email === 'string') {
    const limit = { kind: 'auth-email-ip', max: PER_EMAIL[path] ?? 0, windowMs: MINUTE };
    counts.push([limit, path, email.trim().toLowerCase(), ip]);
  }
  // The limit counted later on: a request it has no room for stops here.
  const later = EMAIL_TRY_PATHS.has(path) ? EMAIL_SIGN_IN_LIMITS.failures : HOURLY[path];
  if (counts.some(count => refusedJustNow(...count)) || (later && refusedJustNow(later, ip)))
    throw tooMany();

  const turn: Turn = { ip, taken: [] };
  for (const count of counts) await take(turn, ...count);
  if (later && !(await hasRoom(later, ip))) await refuse(turn);
  turns.set(request, turn);
}

/** The `hooks.before` rule (BEFORE_HOOK_RULES `email-sign-in-tries`). */
export async function limitEmailTries({ request }: HookContext): Promise<void> {
  const turn = request && turns.get(request);
  if (turn) turn.giveBackTry = await take(turn, EMAIL_SIGN_IN_LIMITS.failures, turn.ip);
}

/**
 * `hooks.after`: gives back a try that was right or that nothing was checked
 * for, and counts an accepted sign-up or code request toward its hourly cap.
 * A right password for an email not confirmed yet stays counted as a failed
 * try: it signs nobody in, and mails a code each time.
 */
export async function settleEmailSignIn({
  path,
  request,
  context: { returned },
}: {
  path?: string;
  request?: Request;
  context: { returned?: unknown };
}): Promise<void> {
  const turn = request && turns.get(request);
  if (!turn || !path) return;
  const refusal = isAPIError(returned) ? String(returned.body?.code) : null;
  if (turn.giveBackTry && (refusal === null || NOTHING_CHECKED.has(refusal)))
    await settled(turn.giveBackTry());
  const hourly = HOURLY[path];
  if (hourly && refusal === null) await settled(countAttempt(hourly, turn.ip));
}
