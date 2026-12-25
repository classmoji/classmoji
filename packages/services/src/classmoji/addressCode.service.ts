/**
 * Address codes and the support confirmation link: the one place Classmoji
 * makes a one-time proof that someone can read an email address.
 *
 * Codes, each of one purpose:
 *   - `sign-up`: registration's address (sent to it);
 *   - `change-current`: settings' change, sent to the CURRENT address and
 *     keyed also by the new one, so it completes a change to that address only;
 *   - `change-new`: sent to the new address (settings' change);
 *   - `link`: links an LMS identity to an account (the LTI link screen); its
 *     row sits under the LTI prefix.
 *
 * A code is 8 digits from `randomInt`, lives 10 minutes, is used once, and is
 * bound to the asking browser by a random value in a cookie (the binding).
 * It is stored in `verification` only as an HMAC under a key derived from
 * `BETTER_AUTH_SECRET` (label `classmoji:address-code`), over its purpose,
 * user, address, new address, binding and the code itself, so a code never
 * passes for another purpose, user, address or browser.
 *
 * A check is ONE conditional UPDATE … RETURNING on the row: it compares the
 * HMAC and counts a wrong try in the same statement, and only while fewer
 * than five wrong tries were counted. Postgres re-checks `attempts < 5` on the
 * locked row, so parallel wrong tries never get past five, and the fifth wrong
 * try leaves the row dead. A right code uses no try: a matching `consume` sets
 * the count to 1000 (used); a matching `peek` leaves the row as it was
 * (registration's and settings' verify steps, and the support link's
 * confirmation page, so opening the link, however often, changes nothing).
 *
 * The support confirmation link (`support-change`, apps/admin's Change
 * address): a 32-byte random token, stored the same way, for one user and one
 * new address, 24 hours, used once, bound to no browser. Only the newest one
 * per user is kept. Its check counts no wrong try on the row: the link's user
 * id is no secret, so a count there would let anyone who knows it spend the
 * link. A 32-byte token needs no count; the per-IP ceiling still applies.
 *
 * Limits, in `address_code_counters` (fixed windows; keys are HMACs, never an
 * address or an IP): three sends per address and purpose per 10 minutes; ten
 * sends per user a day; 20 wrong tries per user an hour; 500 tries per IP an
 * hour, counted before each check runs. The limits on signing in by email
 * (packages/auth/src/emailSignInLimits.ts) are counted there too, in kinds
 * that start with `auth-`, over sliding windows (`countAttempt`).
 *
 * Importable from apps/admin on Workers: `node:crypto` only, Prisma read per
 * call (`getPrisma()`), and nothing runs at import.
 */

import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { tasks } from '@trigger.dev/sdk';
import getPrisma from '@classmoji/database';
import { Prisma } from '@classmoji/database/client';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { isValidEmail } from '@classmoji/utils/email';
import { reportError } from '@classmoji/utils/error-report';
import { clientIpHeader } from '@classmoji/utils/runtime';
import { authSecret } from './authSecret.ts';
import {
  addressChangedNoticeEmail,
  addressCodeEmail,
  supportChangeEmail,
  supportChangedNoticeEmail,
} from './authEmail.service.ts';
import { claimPendingInvites } from './classroomInvite.service.ts';
import type { LmsIdentity } from './ltiClaims.ts';
import { userHoldsStaffPowers } from './staffPowers.ts';

// ─── Purposes, prefixes, lifetimes ────────────────────────────────────────

export const ADDRESS_CODE_PURPOSES = ['sign-up', 'change-current', 'change-new', 'link'] as const;
export type AddressCodePurpose = (typeof ADDRESS_CODE_PURPOSES)[number];

/** `verification.identifier` prefix of every address code and link but `link`. */
export const ADDRESS_CODE_PREFIX = 'address-code:';
/** The LTI prefix: a `link` code's rows. */
export const LTI_ADDRESS_CODE_PREFIX = 'lti:address-code:';

export const ADDRESS_CODE_LENGTH = 8;
export const ADDRESS_CODE_TTL_MS = 10 * 60 * 1000;
export const SUPPORT_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;
/** Tries a code or link takes; the fifth wrong one leaves it dead. */
export const ADDRESS_CODE_MAX_TRIES = 5;
/** `attempts` of a used code or link. */
const USED = 1000;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Each limit: how many in one fixed window. */
export const ADDRESS_CODE_LIMITS = {
  sendsPerAddress: { kind: 'send-address', max: 3, windowMs: 10 * MINUTE },
  sendsPerUser: { kind: 'send-user', max: 10, windowMs: DAY },
  wrongTriesPerUser: { kind: 'wrong-user', max: 20, windowMs: HOUR },
  triesPerIp: { kind: 'try-ip', max: 500, windowMs: HOUR },
} as const;

export const ADDRESS_CODE_WRONG_MESSAGE = 'Invalid or expired code. Try resending.';
export const ADDRESS_CODE_TOO_MANY_TRIES_MESSAGE = 'Too many tries. Try again later.';
export const ADDRESS_CODE_SEND_LIMIT_MESSAGE = 'Too many codes requested. Try again later.';

// ─── The key ──────────────────────────────────────────────────────────────

const KEY_LABEL = 'classmoji:address-code';

/** The HMAC key, derived from `BETTER_AUTH_SECRET` (`authSecret`) with the address-code label. */
const addressCodeKey = (): Buffer =>
  createHmac('sha256', authSecret('address codes')).update(KEY_LABEL).digest();

/** Hex HMAC-SHA256 of `data` under the address-code key. */
const keyedHex = (data: string): string =>
  createHmac('sha256', addressCodeKey()).update(data).digest('hex');

/** The parts of one stored value or key, unambiguous whatever they contain. */
const parts = (...values: string[]): string => JSON.stringify(values);

/**
 * better-auth's emailOTP `storeOTP.hash`: its codes (address verification,
 * password reset) are stored as this keyed HMAC too.
 */
export const betterAuthOtpHash = async (otp: string): Promise<string> => keyedHex(otp);

// ─── The browser binding ──────────────────────────────────────────────────

const BINDING_RE = /^[A-Za-z0-9_-]{43}$/;
const cookiePrefix = () => process.env.COOKIE_PREFIX || 'classmoji';
/** `__Host-` and Secure whenever the webapp is served over https. */
const secureCookie = () => (process.env.WEBAPP_URL ?? '').startsWith('https://');

/**
 * The binding cookie's name: `__Host-<prefix>.address_code` over https; on a
 * plain-http local webapp, `<prefix>.address_code` without Secure (Safari
 * drops Secure cookies on http://localhost).
 */
export const addressCodeCookieName = (): string =>
  secureCookie() ? `__Host-${cookiePrefix()}.address_code` : `${cookiePrefix()}.address_code`;

/** A fresh binding: 32 random bytes, base64url. */
export const newBrowserBinding = (): string => randomBytes(32).toString('base64url');

/** The binding this request's browser holds, or null. */
export const readBrowserBinding = (request: Request | Headers): string | null => {
  const headers = request instanceof Headers ? request : request.headers;
  const name = addressCodeCookieName();
  for (const pair of (headers.get('cookie') ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at < 0 || pair.slice(0, at).trim() !== name) continue;
    const value = pair.slice(at + 1).trim();
    if (BINDING_RE.test(value)) return value;
  }
  return null;
};

/** The `Set-Cookie` value that gives the browser `binding` for the codes' lifetime. */
export const browserBindingCookie = (binding: string): string =>
  [
    `${addressCodeCookieName()}=${binding}`,
    'Path=/',
    `Max-Age=${ADDRESS_CODE_TTL_MS / 1000}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(secureCookie() ? ['Secure'] : []),
  ].join('; ');

/**
 * The binding a send uses: the browser's own when it has one, else a new one;
 * with the `Set-Cookie` value that (re)starts its lifetime.
 */
export const bindingForSend = (request: Request): { binding: string; setCookie: string } => {
  const binding = readBrowserBinding(request) ?? newBrowserBinding();
  return { binding, setCookie: browserBindingCookie(binding) };
};

/**
 * The client IP of a webapp request, for the per-IP limit: the platform's
 * header (Fly-Client-IP, or CF-Connecting-IP on Workers) in production only.
 * Elsewhere none, and the per-IP limit is skipped.
 */
export const requestIp = (request: Request): string | null => {
  if (process.env.NODE_ENV !== 'production') return null;
  return request.headers.get(clientIpHeader())?.trim() || null;
};

// ─── Rows and limits ──────────────────────────────────────────────────────

const normalize = (address: string): string => address.trim().toLowerCase();

const prefixFor = (purpose: AddressCodePurpose | 'support-change'): string =>
  purpose === 'link' ? LTI_ADDRESS_CODE_PREFIX : ADDRESS_CODE_PREFIX;

/** The start of every identifier of one user's rows of one purpose. */
const userPurposePrefix = (purpose: AddressCodePurpose | 'support-change', userId: string) =>
  `${prefixFor(purpose)}${purpose}:${userId}:`;

/** Every identifier prefix of one user's pending address codes and links. */
const userPrefixes = (userId: string): string[] =>
  [...ADDRESS_CODE_PURPOSES, 'support-change' as const].map(purpose =>
    userPurposePrefix(purpose, userId)
  );

const identifierFor = (
  purpose: AddressCodePurpose | 'support-change',
  userId: string,
  address: string,
  newAddress: string
) => `${userPurposePrefix(purpose, userId)}${keyedHex(parts('address', address, newAddress))}`;

/** A time as `timestamp(3)` (UTC, like Prisma's own writes), whatever the session's zone. */
const sqlTime = (date: Date) => Prisma.sql`${date.toISOString()}::timestamp`;

interface Limit {
  readonly kind: string;
  readonly max: number;
  readonly windowMs: number;
}

const windowStart = (limit: Limit, now: Date) =>
  new Date(Math.floor(now.getTime() / limit.windowMs) * limit.windowMs);

/** Counts one more in `limit`'s current window for `key`; answers the new count. */
async function bump(limit: Limit, key: string, now = new Date()): Promise<number> {
  const rows = await getPrisma().$queryRaw<{ count: number }[]>`
    INSERT INTO address_code_counters (id, kind, key, window_start, count)
    VALUES (${randomUUID()}, ${limit.kind}, ${keyedHex(parts(limit.kind, key))},
            ${sqlTime(windowStart(limit, now))}, 1)
    ON CONFLICT (kind, key, window_start)
    DO UPDATE SET count = address_code_counters.count + 1
    RETURNING count`;
  return Number(rows[0]?.count ?? 0);
}

/** Takes back one count `bump` made in the window of `now` (never below zero). */
async function unbump(limit: Limit, key: string, now: Date): Promise<void> {
  await getPrisma().$executeRaw`
    UPDATE address_code_counters SET count = count - 1
    WHERE kind = ${limit.kind} AND key = ${keyedHex(parts(limit.kind, key))}
      AND window_start = ${sqlTime(windowStart(limit, now))} AND count > 0`;
}

/** The count in `limit`'s current window for `key`, without counting. */
async function countIn(limit: Limit, key: string, now = new Date()): Promise<number> {
  const row = await getPrisma().addressCodeCounter.findUnique({
    where: {
      kind_key_window_start: {
        kind: limit.kind,
        key: keyedHex(parts(limit.kind, key)),
        window_start: windowStart(limit, now),
      },
    },
    select: { count: true },
  });
  return row?.count ?? 0;
}

/**
 * Drops counter rows no limit reads any more: an address code's after a day
 * (its longest window), an `auth-` one after two hours (an hour's window and
 * the one before it). A prune that fails is left to the next one.
 */
const pruneCounters = (now: Date) =>
  getPrisma()
    .addressCodeCounter.deleteMany({
      where: {
        OR: [
          { window_start: { lt: new Date(now.getTime() - DAY) } },
          {
            kind: { startsWith: 'auth-' },
            window_start: { lt: new Date(now.getTime() - 2 * HOUR) },
          },
        ],
      },
    })
    .catch(() => {});

// ─── Sliding limits ───────────────────────────────────────────────────────

/** How long a refusal is repeated without asking the database again. */
const REFUSED_FOR_MS = 1000;
const REFUSED_MAX = 10_000;
/** Counters that refused lately, and until when that is repeated. */
const refusedUntil = new Map<string, number>();

const counterOf = (limit: Limit, key: string[]) => keyedHex(parts(limit.kind, ...key));

/** Remembers a refusal; the map is emptied when full, which only asks again. */
function rememberRefusal(counter: string) {
  if (refusedUntil.size >= REFUSED_MAX) refusedUntil.clear();
  refusedUntil.set(counter, Date.now() + REFUSED_FOR_MS);
}

/** Whether `limit` refused `key` within the last second, on this machine. */
export const refusedJustNow = (limit: Limit, ...key: string[]): boolean =>
  (refusedUntil.get(counterOf(limit, key)) ?? 0) > Date.now();

/**
 * The window before the running one, as a sliding limit counts it: its hits
 * times the share of it that is within the last `windowMs`.
 */
const earlierHits = (limit: Limit, counter: string, now: Date) => {
  const start = windowStart(limit, now);
  const share = 1 - (now.getTime() - start.getTime()) / limit.windowMs;
  return Prisma.sql`
    SELECT COALESCE(SUM(count), 0) * ${share}::float8 AS hits FROM address_code_counters
    WHERE kind = ${limit.kind} AND key = ${counter}
      AND window_start = ${sqlTime(new Date(start.getTime() - limit.windowMs))}`;
};

/**
 * Counts one attempt on `key` toward a sliding limit. Answers how to give it
 * back (it counts for nothing then), or null when it is refused, which counts
 * nothing.
 *
 * The limit is on the running window's count plus the weighted count of the
 * one before (`earlierHits`), so a steady stream just under `max` per
 * `windowMs` passes. It takes the earlier hits as evenly spread: a burst late
 * in one window leaves some room early in the next, so a span of `windowMs`
 * across the two can hold more than `max`, and never twice it. No window holds more than `max`,
 * attempts made at once included: each is judged and counted in one statement.
 */
export async function countAttempt(
  limit: Limit,
  ...key: string[]
): Promise<(() => Promise<void>) | null> {
  const now = new Date();
  const counter = counterOf(limit, key);
  const start = sqlTime(windowStart(limit, now));
  if (Math.random() < 0.01) await pruneCounters(now);
  const rows = await getPrisma().$queryRaw<{ count: number }[]>`
    WITH earlier AS (${earlierHits(limit, counter, now)})
    INSERT INTO address_code_counters (id, kind, key, window_start, count)
    SELECT ${randomUUID()}, ${limit.kind}, ${counter}, ${start}, 1 FROM earlier
    WHERE hits + 1 <= ${limit.max}
    ON CONFLICT (kind, key, window_start) DO UPDATE SET count = address_code_counters.count + 1
      WHERE address_code_counters.count + 1 + (SELECT hits FROM earlier) <= ${limit.max}
    RETURNING count`;
  if (rows.length === 0) {
    rememberRefusal(counter);
    return null;
  }
  return async () => {
    await getPrisma().$executeRaw`
      UPDATE address_code_counters SET count = count - 1
      WHERE kind = ${limit.kind} AND key = ${counter} AND window_start = ${start} AND count > 0`;
  };
}

/** Whether a sliding limit would let one more attempt on `key` through; counts nothing. */
export async function hasRoom(limit: Limit, ...key: string[]): Promise<boolean> {
  const now = new Date();
  const counter = counterOf(limit, key);
  const [row] = await getPrisma().$queryRaw<{ room: boolean }[]>`
    WITH earlier AS (${earlierHits(limit, counter, now)})
    SELECT hits + 1 + COALESCE(
      (SELECT count FROM address_code_counters
       WHERE kind = ${limit.kind} AND key = ${counter}
         AND window_start = ${sqlTime(windowStart(limit, now))}), 0) <= ${limit.max} AS room
    FROM earlier`;
  if (!row?.room) rememberRefusal(counter);
  return row?.room === true;
}

/** Counts a try from `ip` before a check runs; false when the IP is over its ceiling. */
async function ipMayTry(ip: string | null | undefined): Promise<boolean> {
  if (!ip) return true;
  return (await bump(ADDRESS_CODE_LIMITS.triesPerIp, ip)) <= ADDRESS_CODE_LIMITS.triesPerIp.max;
}

/**
 * The one conditional update of a check (see the module comment). Answers
 * whether the row's value matched; a missing, expired, used or dead row
 * answers false. `consume` marks a match used; `peek` leaves a match as it
 * was. A wrong try is always counted, in the same statement; a right one never.
 */
async function tryRow(
  db: Pick<ReturnType<typeof getPrisma>, '$queryRaw'>,
  where: { identifier: string } | { id: string },
  expected: string,
  mode: 'consume' | 'peek'
): Promise<boolean> {
  const now = new Date();
  const target =
    'id' in where ? Prisma.sql`id = ${where.id}` : Prisma.sql`identifier = ${where.identifier}`;
  const onMatch = mode === 'consume' ? Prisma.sql`${USED}` : Prisma.sql`attempts`;
  const rows = await db.$queryRaw<{ matched: boolean }[]>`
    UPDATE verifications
    SET attempts = CASE WHEN value = ${expected} THEN ${onMatch} ELSE attempts + 1 END,
        updated_at = ${sqlTime(now)}
    WHERE ${target}
      AND expires_at > ${sqlTime(now)}
      AND attempts < ${ADDRESS_CODE_MAX_TRIES}
    RETURNING (value = ${expected}) AS matched`;
  return rows.some(row => row.matched === true);
}

/**
 * The support link's check: like `tryRow`, but a wrong token changes nothing
 * on the row. `consume` marks a match used; `peek` reads it.
 */
async function matchLink(
  db: Pick<ReturnType<typeof getPrisma>, '$queryRaw'>,
  id: string,
  expected: string,
  mode: 'consume' | 'peek'
): Promise<boolean> {
  const now = new Date();
  const live = Prisma.sql`id = ${id}
      AND value = ${expected}
      AND expires_at > ${sqlTime(now)}
      AND attempts < ${ADDRESS_CODE_MAX_TRIES}`;
  const rows =
    mode === 'consume'
      ? await db.$queryRaw<{ id: string }[]>`
          UPDATE verifications SET attempts = ${USED}, updated_at = ${sqlTime(now)}
          WHERE ${live} RETURNING id`
      : await db.$queryRaw<{ id: string }[]>`SELECT id FROM verifications WHERE ${live}`;
  return rows.length > 0;
}

// ─── Codes ────────────────────────────────────────────────────────────────

/** A fresh code: 8 digits from the crypto source, zero-padded. */
export const newAddressCode = (): string =>
  String(randomInt(0, 10 ** ADDRESS_CODE_LENGTH)).padStart(ADDRESS_CODE_LENGTH, '0');

interface CodeTarget {
  purpose: AddressCodePurpose;
  userId: string;
  /** Where the code is sent (for `change-current`, the current address). */
  address: string;
  /** `change-current` only: the address the change is to. */
  newAddress?: string;
  /** The asking browser's binding (`bindingForSend` / `readBrowserBinding`). */
  binding: string | null;
}

const codeValue = (
  target: Required<Omit<CodeTarget, 'binding'>> & { binding: string },
  code: string
) =>
  keyedHex(
    parts(
      'code',
      target.purpose,
      target.userId,
      target.address,
      target.newAddress,
      target.binding,
      code
    )
  );

const normalizedTarget = (target: CodeTarget) => ({
  purpose: target.purpose,
  userId: target.userId,
  address: normalize(target.address),
  newAddress: target.newAddress ? normalize(target.newAddress) : '',
  binding: target.binding ?? '',
});

export type AddressCodeSend =
  | { sent: true }
  | { sent: false; reason: 'address_limit' | 'user_limit'; error: string };

/**
 * Makes a fresh code for `target` (replacing that purpose's earlier one for
 * the same user and addresses) and mails it to `target.address`, unless the
 * address+purpose or the user is over its send limit, in which case nothing
 * is written or sent.
 *
 * Throws for an invalid address, a `change-current` with no new address, a
 * `link` with no classroom name or LMS identity, or a missing binding.
 */
export async function sendAddressCode(
  target: CodeTarget & { classroomName?: string; lmsIdentity?: LmsIdentity | null }
): Promise<AddressCodeSend> {
  const t = normalizedTarget(target);
  if (!isValidEmail(t.address) || (t.newAddress && !isValidEmail(t.newAddress))) {
    throw new Error('sendAddressCode: refusing an invalid address');
  }
  if (t.purpose === 'change-current' ? !t.newAddress : Boolean(t.newAddress)) {
    throw new Error('sendAddressCode: only change-current names a new address');
  }
  if (t.purpose === 'link' && !(target.classroomName && target.lmsIdentity)) {
    throw new Error('sendAddressCode: a link code names its classroom and LMS identity');
  }
  if (!t.binding) throw new Error('sendAddressCode: a code is bound to a browser');

  const now = new Date();
  await pruneCounters(now);
  const { sendsPerAddress, sendsPerUser } = ADDRESS_CODE_LIMITS;
  if ((await bump(sendsPerAddress, parts(t.purpose, t.address), now)) > sendsPerAddress.max) {
    return { sent: false, reason: 'address_limit', error: ADDRESS_CODE_SEND_LIMIT_MESSAGE };
  }
  if ((await bump(sendsPerUser, t.userId, now)) > sendsPerUser.max) {
    return { sent: false, reason: 'user_limit', error: ADDRESS_CODE_SEND_LIMIT_MESSAGE };
  }

  const code = newAddressCode();
  const identifier = identifierFor(t.purpose, t.userId, t.address, t.newAddress);
  const prisma = getPrisma();
  const [, created] = await prisma.$transaction([
    prisma.verification.deleteMany({ where: { identifier } }),
    prisma.verification.create({
      data: {
        identifier,
        value: codeValue(t, code),
        expires_at: new Date(now.getTime() + ADDRESS_CODE_TTL_MS),
      },
      select: { id: true },
    }),
  ]);
  const email = addressCodeEmail(t.purpose, code, {
    newAddress: t.newAddress || undefined,
    classroomName: target.classroomName,
    lmsIdentity: target.lmsIdentity,
  });
  try {
    await tasks.trigger('send_email', { to: t.address, subject: email.subject, html: email.html });
  } catch (error) {
    // The code never left: its row goes, and the two sends it counted are
    // taken back, so no code remains that nobody received.
    await prisma.verification.deleteMany({ where: { id: created.id } });
    await unbump(sendsPerAddress, parts(t.purpose, t.address), now);
    await unbump(sendsPerUser, t.userId, now);
    throw error;
  }
  return { sent: true };
}

export type AddressCodeCheck = { ok: true } | { ok: false; reason: 'wrong' | 'too_many_tries' };

/**
 * Checks `code` against `target`'s code. A wrong code is one try, counted on
 * the row and toward the user's wrong tries; a right one uses none. Every
 * check counts toward `ip`'s tries before it runs. `consume` uses a matching
 * code up; `peek` leaves it usable.
 */
export async function checkAddressCode(
  target: CodeTarget & { code: unknown; ip?: string | null; mode: 'consume' | 'peek' }
): Promise<AddressCodeCheck> {
  const t = normalizedTarget(target);
  if (!(await ipMayTry(target.ip))) return { ok: false, reason: 'too_many_tries' };
  const { wrongTriesPerUser } = ADDRESS_CODE_LIMITS;
  if ((await countIn(wrongTriesPerUser, t.userId)) >= wrongTriesPerUser.max) {
    return { ok: false, reason: 'too_many_tries' };
  }
  const code = typeof target.code === 'string' ? target.code.trim() : '';
  const matched = await tryRow(
    getPrisma(),
    { identifier: identifierFor(t.purpose, t.userId, t.address, t.newAddress) },
    codeValue(t, code),
    target.mode
  );
  if (matched) return { ok: true };
  await bump(wrongTriesPerUser, t.userId);
  return { ok: false, reason: 'wrong' };
}

/** The message a refused check shows. */
export const addressCodeCheckMessage = (check: Extract<AddressCodeCheck, { ok: false }>) =>
  check.reason === 'too_many_tries'
    ? ADDRESS_CODE_TOO_MANY_TRIES_MESSAGE
    : ADDRESS_CODE_WRONG_MESSAGE;

/** Deletes every pending address code and support link of `userId` (both prefixes). */
export async function burnPendingAddressCodes(
  userId: string,
  db: Pick<ReturnType<typeof getPrisma>, 'verification'> = getPrisma()
): Promise<number> {
  const { count } = await db.verification.deleteMany({
    where: { OR: userPrefixes(userId).map(prefix => ({ identifier: { startsWith: prefix } })) },
  });
  return count;
}

/** Mails the old address that the account's own settings change replaced it with `newAddress`. */
export async function sendAddressChangedNotice(oldAddress: string, newAddress: string) {
  const email = addressChangedNoticeEmail(newAddress);
  await tasks.trigger('send_email', { to: oldAddress, subject: email.subject, html: email.html });
}

// ─── The support confirmation link ───────────────────────────────────────

/** Why a support change is refused (`SupportChangeError.code`). */
export type SupportChangeRefusal =
  | 'not_found'
  | 'invalid_address'
  | 'same_address'
  | 'launch_only'
  | 'staff_powers'
  | 'address_taken';

export class SupportChangeError extends Error {
  readonly code: SupportChangeRefusal;
  constructor(code: SupportChangeRefusal) {
    super(`Support change refused: ${code}`);
    this.name = 'SupportChangeError';
    this.code = code;
  }
}

type RefusalDb = Pick<ReturnType<typeof getPrisma>, 'user' | 'classroomMembership'>;

/**
 * Why `userId` may not have their address changed to `newAddress` by
 * support, or null: an unknown user, an invalid address, the address they
 * already have, a launch-only account (`lti_created_at`), staff powers
 * anywhere (platform admins included), or an address another account holds.
 */
export async function supportChangeRefusal(
  { userId, newAddress }: { userId: string; newAddress: string },
  db: RefusalDb = getPrisma()
): Promise<SupportChangeRefusal | null> {
  const address = normalize(newAddress);
  if (!isValidEmail(address)) return 'invalid_address';
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true, lti_created_at: true },
  });
  if (!user) return 'not_found';
  if (user.lti_created_at) return 'launch_only';
  if (await userHoldsStaffPowers(userId, db)) return 'staff_powers';
  if (user.emailVerified && user.email && normalize(user.email) === address) return 'same_address';
  const holder = await db.user.findFirst({
    where: { email: equalsIgnoringCase(address), NOT: { id: userId } },
    select: { id: true },
  });
  return holder ? 'address_taken' : null;
}

const SUPPORT_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** Length of a hex HMAC, the part of a link row's value before `|<address>`. */
const HEX_LENGTH = 64;

const supportValue = (userId: string, newAddress: string, token: string) =>
  `${keyedHex(parts('support-change', userId, newAddress, token))}|${newAddress}`;

/** The confirmation page's address: `${WEBAPP_URL}/confirm-address#u=…&t=…`. */
const confirmLink = (userId: string, token: string) => {
  const base = (process.env.WEBAPP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}/confirm-address#u=${encodeURIComponent(userId)}&t=${token}`;
};

/**
 * Issues the support confirmation link for `userId` and `newAddress`, sent
 * only to the new address, and replaces any earlier one of that user. Throws
 * a `SupportChangeError` for every `supportChangeRefusal`. When the email
 * cannot be queued, the new link's row is deleted and the error thrown on.
 *
 * Writes no audit row: the caller (apps/admin's Change address) writes its
 * platform row first, and calls this only once that row is written.
 */
export async function issueSupportChange({
  userId,
  newAddress,
}: {
  userId: string;
  newAddress: string;
}): Promise<{ newAddress: string; expiresAt: Date }> {
  const address = normalize(newAddress);
  const refusal = await supportChangeRefusal({ userId, newAddress: address });
  if (refusal) throw new SupportChangeError(refusal);

  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SUPPORT_CHANGE_TTL_MS);
  const prisma = getPrisma();
  const [, created] = await prisma.$transaction([
    prisma.verification.deleteMany({
      where: { identifier: { startsWith: userPurposePrefix('support-change', userId) } },
    }),
    prisma.verification.create({
      data: {
        identifier: identifierFor('support-change', userId, address, ''),
        value: supportValue(userId, address, token),
        expires_at: expiresAt,
      },
      select: { id: true },
    }),
  ]);
  const email = supportChangeEmail(confirmLink(userId, token));
  try {
    await tasks.trigger('send_email', { to: address, subject: email.subject, html: email.html });
  } catch (error) {
    // The link never left: its row goes, so no pending link remains that nobody holds.
    await prisma.verification.deleteMany({ where: { id: created.id } });
    throw error;
  }
  return { newAddress: address, expiresAt };
}

export type SupportLinkResult =
  | { ok: true; newAddress: string }
  | {
      ok: false;
      reason: 'invalid' | 'too_many_tries' | 'launch_only' | 'staff_powers' | 'address_taken';
    };

/** The user's pending link row and the address it is for, or null. */
async function findSupportRow(
  db: Pick<ReturnType<typeof getPrisma>, 'verification'>,
  userId: string
) {
  const row = await db.verification.findFirst({
    where: { identifier: { startsWith: userPurposePrefix('support-change', userId) } },
    orderBy: { created_at: 'desc' },
    select: { id: true, value: true },
  });
  if (!row || row.value.length <= HEX_LENGTH + 1 || row.value[HEX_LENGTH] !== '|') return null;
  return { id: row.id, newAddress: row.value.slice(HEX_LENGTH + 1) };
}

// A link's user id is matched as a prefix (a LIKE), so `%`, `_` and `\` are
// refused with `:`: an id never holds them.
const wellFormedLink = (userId: unknown, token: unknown): userId is string =>
  typeof userId === 'string' &&
  userId.length > 0 &&
  userId.length <= 128 &&
  !/[:%_\\]/.test(userId) &&
  typeof token === 'string' &&
  SUPPORT_TOKEN_RE.test(token);

/**
 * What the confirmation page shows: the link's new address, if `token` is
 * that user's live link. Neither a wrong token nor the right one changes the
 * link (opening it is not using it). Counted toward `ip`'s tries either way.
 */
export async function describeSupportChange({
  userId,
  token,
  ip,
}: {
  userId: unknown;
  token: unknown;
  ip?: string | null;
}): Promise<SupportLinkResult> {
  if (!(await ipMayTry(ip))) return { ok: false, reason: 'too_many_tries' };
  if (!wellFormedLink(userId, token)) return { ok: false, reason: 'invalid' };
  const prisma = getPrisma();
  const row = await findSupportRow(prisma, userId);
  if (!row) return { ok: false, reason: 'invalid' };
  const matched = await matchLink(
    prisma,
    row.id,
    supportValue(userId, row.newAddress, token as string),
    'peek'
  );
  return matched ? { ok: true, newAddress: row.newAddress } : { ok: false, reason: 'invalid' };
}

/**
 * Thrown inside the confirm transaction to roll it back on a refusal the
 * re-check finds, or on the address taken meanwhile (the write's unique index).
 */
class SupportConfirmRefused extends Error {
  readonly reason: 'launch_only' | 'staff_powers' | 'address_taken' | 'invalid';
  constructor(reason: SupportConfirmRefused['reason']) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Confirms the link: in ONE transaction, uses the link (a wrong or dead one
 * answers `invalid` and changes nothing), checks every refusal again (staff
 * powers gained, a launch-only account, the address taken by another account
 * since the send: answered with the transaction rolled back, so the link is
 * not spent and the account is unchanged), stores
 * the new address verified, deletes the user's other pending address codes
 * and links, and writes the user's own `platform_audit_logs` row
 * (`address.support_change.confirm`, ids only): no row, no change.
 *
 * After the commit: the notice to the old address and the claim of pending
 * invites for the new one. It ends no session and leaves the password as it
 * is.
 */
export async function confirmSupportChange({
  userId,
  token,
  ip,
}: {
  userId: unknown;
  token: unknown;
  ip?: string | null;
}): Promise<SupportLinkResult> {
  if (!(await ipMayTry(ip))) return { ok: false, reason: 'too_many_tries' };
  if (!wellFormedLink(userId, token)) return { ok: false, reason: 'invalid' };

  let outcome:
    | { ok: true; newAddress: string; oldAddress: string | null }
    | Extract<SupportLinkResult, { ok: false }>;
  try {
    outcome = await getPrisma().$transaction(async tx => {
      const row = await findSupportRow(tx, userId);
      if (!row) return { ok: false, reason: 'invalid' } as const;
      const matched = await matchLink(
        tx,
        row.id,
        supportValue(userId, row.newAddress, token as string),
        'consume'
      );
      if (!matched) return { ok: false, reason: 'invalid' } as const;

      // A refusal the re-check finds rolls the transaction back, as a taken
      // address found by the write does: the link is not spent, and nothing
      // changes.
      const refusal = await supportChangeRefusal({ userId, newAddress: row.newAddress }, tx);
      if (refusal === 'launch_only' || refusal === 'staff_powers' || refusal === 'address_taken') {
        throw new SupportConfirmRefused(refusal);
      }
      if (refusal === 'not_found' || refusal === 'invalid_address') {
        throw new SupportConfirmRefused('invalid');
      }
      const before = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (refusal !== 'same_address') {
        try {
          await tx.user.update({
            where: { id: userId },
            data: { email: row.newAddress, emailVerified: true },
          });
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new SupportConfirmRefused('address_taken');
          }
          throw error;
        }
      }
      await burnPendingAddressCodes(userId, tx);
      await tx.platformAuditLog.create({
        data: {
          actor_id: userId,
          action: 'address.support_change.confirm',
          target_type: 'user',
          target_id: userId,
          classroom_id: null,
          data: { tool: 'web:address.support_change_confirm' },
        },
      });
      return { ok: true, newAddress: row.newAddress, oldAddress: before?.email ?? null } as const;
    });
  } catch (error) {
    if (error instanceof SupportConfirmRefused) return { ok: false, reason: error.reason };
    throw error;
  }
  if (!outcome.ok) return outcome;

  const { oldAddress, newAddress } = outcome;
  if (oldAddress && normalize(oldAddress) !== newAddress) {
    try {
      const email = supportChangedNoticeEmail();
      await tasks.trigger('send_email', {
        to: oldAddress,
        subject: email.subject,
        html: email.html,
      });
    } catch (error) {
      reportError(error, { surface: 'address_code.support_notice' });
    }
  }
  // As after any address change (user.update): a pending invite for the new
  // address is claimed now, recorded for this person. Never fails the change.
  try {
    await claimPendingInvites(userId, { tool: 'web:roster.invite_email', impersonatedBy: null });
  } catch (error) {
    reportError(error, { surface: 'address_code.claim_invites' });
  }
  return { ok: true, newAddress };
}
