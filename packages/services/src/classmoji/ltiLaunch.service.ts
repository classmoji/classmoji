/**
 * The database side of an LTI launch: the signed state of the login step,
 * replay protection, rate limits, the single-use ticket and the short-lived
 * states of the screens after it, and every branch that decides where a
 * launch leads (proof, bind, staff, learner) up to the enrolment and the
 * confined session row. The id_token's signature is checked before any of
 * this runs (@classmoji/auth's launch verifier); nothing here logs a claim,
 * a hint, a ticket or a token.
 *
 * Rows: tickets and screen states live in better-auth's `verification` table
 * under the `lti:` prefix (its email-code endpoints never redeem them), keyed
 * by an HMAC of their id and bound to the browser by an HMAC of a cookie
 * value. Keys derive from BETTER_AUTH_SECRET with the LTI label, never a JWT
 * signed with it.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import getPrisma, { GIT_IDENTITY_PUBLIC } from '@classmoji/database';
import type { LtiPlatformKind, Prisma } from '@classmoji/database/client';
import {
  gitUsername,
  needsRegistration,
  openToStudents,
  studentsWithoutGit,
} from '@classmoji/utils';
import { canEnterClassroom } from '@classmoji/utils/classroom-entry';
import {
  COURSERA_ORIGIN,
  platformFrameOrigins,
  platformFrameResizeOrigins,
} from '@classmoji/utils/lti-frame';
import { reportError } from '@classmoji/utils/error-report';
import { DECK_LAUNCH_ITEM_SEARCH } from '@classmoji/utils/deck-back';
import { recordForActor, recordPlatformAudit, recordSystem } from './audit.service.ts';
import { authSecret } from './authSecret.ts';
import { quizzesVisible } from './entitlement.service.ts';
import {
  isLearnerLaunch,
  isPrincipalInstructor,
  launchClaimsFresh,
  linkIdentityRefusal,
  type LaunchClaims,
} from './ltiClaims.ts';
import { queueGradeSync, queueLaunchCourseSync, type GradeSyncScope } from './ltiGradeQueue.ts';
import { isBlocked } from './ltiBlock.service.ts';
import { lockClassroomUser, lockClassroomUserKey, lockOrganizationUser } from './ltiLocks.ts';
import {
  classmojiAccountsReady,
  classTakesLti,
  installApiOrigin,
  lockCourseLinks,
  ltiUserKey,
  platformStamp,
  provenApiOrigin,
} from './lti.service.ts';
import { endLaunchSessions } from './sessionEpoch.ts';
import { userHoldsStaffPowers } from './staffPowers.ts';
import type { LtiNoticeReason } from '@classmoji/utils/lti-notices';

type Db = ReturnType<typeof getPrisma>;
type Tx = Prisma.TransactionClient;

// ─── Keys and signed values ───────────────────────────────────────────────────

const ltiKey = () => `classmoji:lti-launch:${authSecret('LTI launch state')}`;

/** A keyed HMAC (hex) of `parts`, joined by NUL. */
export function ltiHmac(...parts: string[]): string {
  return createHmac('sha256', ltiKey()).update(parts.join('\u0000')).digest('hex');
}

const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');

/** `<payload>.<mac>`: a JSON payload signed with the LTI key. */
export function signValue(payload: Record<string, unknown>): string {
  const body = b64(JSON.stringify(payload));
  return `${body}.${b64(createHmac('sha256', ltiKey()).update(body).digest())}`;
}

/** The payload of a value `signValue` made, or null (bad MAC, malformed). */
export function readSignedValue(value: string | null | undefined): Record<string, unknown> | null {
  if (!value || value.length > 4096) return null;
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  const mac = Buffer.from(value.slice(dot + 1), 'base64url');
  const expected = createHmac('sha256', ltiKey()).update(body).digest();
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A random URL-safe id (`bytes` of entropy). */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

// ─── Rate limits ──────────────────────────────────────────────────────────────

/** The launch limits: above a campus NAT, per IP before verification, per install after. */
export const LTI_LIMITS = {
  login_ip: { windowSeconds: 60, max: 600 },
  launch_ip: { windowSeconds: 60, max: 600 },
  /**
   * Each step after a launch (continue, "Continue as", Join, the staff
   * landing), per step and IP. Twice `launch_ip`, since a launch may reach a
   * step in a later minute than the one it was let in: its ticket lives two
   * minutes, the other steps' states ten.
   */
  step_ip: { windowSeconds: 60, max: 1200 },
  launch_install: { windowSeconds: 60, max: 3000 },
  /** `link` code sends per LMS user key. */
  link_send_key: { windowSeconds: 3600, max: 10 },
  /** `link` code sends per install: past it the admins are alerted; nothing is refused. */
  link_send_install: { windowSeconds: 3600, max: 2000 },
  /** Create-path code tries per LMS user key, counted whether or not an account holds the address. */
  link_create_verify: { windowSeconds: 3600, max: 20 },
  /** Link notices per LMS user key and per address (an HMAC of it). */
  link_notice_key: { windowSeconds: 24 * 3600, max: 5 },
  link_notice_address: { windowSeconds: 24 * 3600, max: 5 },
  /** Course syncs staff start per course link ("Sync now", MCP `lti_course_sync`). */
  course_sync_request: { windowSeconds: 60, max: 1 },
} as const;
export type LtiLimitKind = keyof typeof LTI_LIMITS;

/**
 * Counts one hit in a fixed window (`lti_counters`) and answers whether it is
 * within the limit. `key` is hashed for IPs by the caller (`ltiHmac`).
 */
export async function hitLimit(kind: LtiLimitKind, key: string, db: Db = getPrisma()) {
  return (await countHit(kind, key, db)).within;
}

/**
 * `hitLimit`, also answering the window the hit was counted in, for a caller
 * that may take it back (`releaseLimit`). A hit over the limit is not
 * counted: the count stops at `max`, so a release always takes back a hit
 * that was let through, and one released leaves room for the next.
 */
export async function countHit(
  kind: LtiLimitKind,
  key: string,
  db: Db = getPrisma()
): Promise<{ within: boolean; windowStart: Date }> {
  const { windowSeconds, max } = LTI_LIMITS[kind];
  const now = Date.now();
  const windowStart = new Date(now - (now % (windowSeconds * 1000)));
  const rows = await db.$queryRaw<{ count: number }[]>`
    INSERT INTO lti_counters (id, kind, key, window_start, count)
    VALUES (${randomUUID()}, ${kind}, ${key}, ${windowStart}, 1)
    ON CONFLICT (kind, key, window_start) DO UPDATE SET count = lti_counters.count + 1
      WHERE lti_counters.count < ${max}
    RETURNING count`;
  // Old windows go as new ones are counted (cheap, indexed).
  if (Math.random() < 0.01) {
    await db.ltiCounter
      .deleteMany({ where: { window_start: { lt: new Date(now - 24 * 3600 * 1000) } } })
      .catch(() => {});
  }
  // No row back: the window was full, and this hit is not counted.
  return { within: rows.length > 0, windowStart };
}

/**
 * Takes back one hit of the window it was counted in (`countHit`'s
 * `windowStart`: what it counted did not happen). A release that comes after
 * that window ended leaves the next window's count alone.
 */
export async function releaseLimit(
  kind: LtiLimitKind,
  key: string,
  windowStart: Date,
  db: Db = getPrisma()
) {
  await db.ltiCounter.updateMany({
    where: { kind, key, window_start: windowStart, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
}

// ─── Nonces ───────────────────────────────────────────────────────────────────

/**
 * Records a launch's nonce once (after its signature checked). False when it
 * was used before: a replayed id_token. Expired nonces are deleted on insert.
 */
export async function useNonce(nonce: string, expiresAt: Date, db: Db = getPrisma()) {
  await db.ltiUsedNonce.deleteMany({ where: { expires_at: { lt: new Date() } } });
  const inserted = await db.$executeRaw`
    INSERT INTO lti_used_nonces (nonce, expires_at) VALUES (${nonce}, ${expiresAt})
    ON CONFLICT (nonce) DO NOTHING`;
  return inserted === 1;
}

// ─── Tickets and screen states ────────────────────────────────────────────────

export const TICKET_TTL_MS = 2 * 60 * 1000;
export const STATE_TTL_MS = 10 * 60 * 1000;

type StateKind =
  | 'ticket'
  | 'confirm'
  | 'bind'
  | 'continue-as'
  | 'staff-landing'
  | 'link'
  | 'join'
  | 'staff'
  | 'handoff'
  | 'frame-check'
  | 'deep-link'
  | 'deep-link-frame'
  | 'deep-link-picks';

const identifierFor = (kind: StateKind, id: string) => `lti:${kind}:${ltiHmac(kind, id)}`;

/**
 * The public mark of a binding (8 hex digits of an HMAC): it names the ticket
 * cookie that holds the binding, and starts the id of every state stored under
 * it, so a request naming a state finds the one cookie it is bound to
 * (`stateMark`). It opens nothing: `readState` compares the binding itself.
 */
export const bindingMark = (binding: string) => ltiHmac('binding-mark', binding).slice(0, 8);

/** The mark a state id starts with (`bindingMark` of what it was stored under). */
export const stateMark = (id: string) => id.slice(0, 8);

/**
 * Stores `data` under a new id for `ttlMs`, bound to the browser by `binding`
 * (the value its ticket cookie holds; only its HMAC is stored). The id is the
 * binding's mark, then 18 random bytes. Expired LTI rows are deleted on insert.
 */
export async function storeState(
  kind: StateKind,
  data: Record<string, unknown>,
  binding: string,
  ttlMs: number,
  db: Db = getPrisma()
): Promise<string> {
  const id = `${bindingMark(binding)}${randomToken(18)}`;
  await storeStateAt(kind, id, data, binding, ttlMs, db);
  return id;
}

/**
 * Stores `data` under the given `id` (replacing what it held), as
 * `storeState` does: for a row whose id another state already names.
 */
export async function storeStateAt(
  kind: StateKind,
  id: string,
  data: Record<string, unknown>,
  binding: string,
  ttlMs: number,
  db: Db = getPrisma()
): Promise<void> {
  await db.verification.deleteMany({
    where: {
      OR: [
        { identifier: { startsWith: 'lti:' }, expires_at: { lt: new Date() } },
        { identifier: identifierFor(kind, id) },
      ],
    },
  });
  await db.verification.create({
    data: {
      identifier: identifierFor(kind, id),
      value: JSON.stringify({ binding: ltiHmac('binding', binding), data }),
      expires_at: new Date(Date.now() + ttlMs),
    },
  });
}

/**
 * The data stored under `id`, when the browser's binding matches and it has
 * not expired. `consume` deletes it in the same statement, so it is used once.
 */
export async function readState<T extends Record<string, unknown>>(
  kind: StateKind,
  id: string | null | undefined,
  binding: string | null | undefined,
  { consume }: { consume: boolean },
  db: Db | Tx = getPrisma()
): Promise<T | null> {
  if (!id || !binding || id.length > 100) return null;
  const identifier = identifierFor(kind, id);
  const rows = consume
    ? await db.$queryRaw<{ value: string }[]>`
        DELETE FROM verifications WHERE identifier = ${identifier} AND expires_at > now()
        RETURNING value`
    : await db.$queryRaw<{ value: string }[]>`
        SELECT value FROM verifications WHERE identifier = ${identifier} AND expires_at > now()`;
  const row = rows[0];
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as { binding: string; data: T };
    const expected = Buffer.from(ltiHmac('binding', binding));
    const stored = Buffer.from(parsed.binding);
    if (stored.length !== expected.length || !timingSafeEqual(stored, expected)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Replaces the data of a state the browser's binding holds, keeping its id
 * and expiry. False when it is gone, expired or bound to another browser.
 */
export async function rewriteState(
  kind: StateKind,
  id: string,
  binding: string,
  data: Record<string, unknown>,
  db: Db | Tx = getPrisma()
): Promise<boolean> {
  if (!(await readState(kind, id, binding, { consume: false }, db))) return false;
  const { count } = await db.verification.updateMany({
    where: { identifier: identifierFor(kind, id), expires_at: { gt: new Date() } },
    data: { value: JSON.stringify({ binding: ltiHmac('binding', binding), data }) },
  });
  return count === 1;
}

/**
 * Replaces the data of a state the browser's binding holds with `data`, only
 * while it still holds `previous` (as `readState` answered it), keeping its id
 * and expiry: of two requests at once, one replaces it. False otherwise.
 */
export async function replaceState(
  kind: StateKind,
  id: string,
  binding: string,
  previous: Record<string, unknown>,
  data: Record<string, unknown>,
  db: Db = getPrisma()
): Promise<boolean> {
  const bound = ltiHmac('binding', binding);
  const { count } = await db.verification.updateMany({
    where: {
      identifier: identifierFor(kind, id),
      expires_at: { gt: new Date() },
      value: JSON.stringify({ binding: bound, data: previous }),
    },
    data: { value: JSON.stringify({ binding: bound, data }) },
  });
  return count === 1;
}

/** Deletes a state (a screen finished or refused). */
export async function dropState(kind: StateKind, id: string, db: Db = getPrisma()) {
  await db.verification.deleteMany({ where: { identifier: identifierFor(kind, id) } });
}

// ─── Registry reads for the login and launch steps ────────────────────────────

export type LaunchPlatform = {
  id: string;
  kind: LtiPlatformKind;
  issuer: string;
  auth_url: string;
  keys_url: string;
  multi_tenant: boolean;
  api_origin: string;
  token_url: string;
  disabled_at: Date | null;
  updated_at: Date;
};

export const findPlatformByIssuer = (issuer: string, db: Db = getPrisma()) =>
  db.ltiPlatform.findUnique({ where: { issuer } }) as Promise<LaunchPlatform | null>;

export const findPlatformById = (id: string, db: Db = getPrisma()) =>
  db.ltiPlatform.findUnique({ where: { id } }) as Promise<LaunchPlatform | null>;

/**
 * Whether `clientId` belongs to an approved install of the platform, or to
 * one awaiting its proof launch (the login step's check; no deployment id is
 * known yet).
 */
export async function clientKnown(platformId: string, clientId: string, db: Db = getPrisma()) {
  const install = await db.ltiInstall.findFirst({
    where: {
      platform_id: platformId,
      client_id: clientId,
      disabled_at: null,
      OR: [{ approved_at: { not: null } }, { proven_at: null }],
    },
    select: { id: true },
  });
  return install !== null;
}

/**
 * The origins that may frame a launch's pages before its id_token is
 * verified (the login's and the launch's platform storage pages): the frame
 * origins (`platformFrameOrigins`) of the platform's proven, switched-on
 * installs of `clientIds`, read from their stored pins only, never from the
 * request. These pages carry nothing but the browser's own login state.
 */
export async function clientFrameOrigins(
  platform: { id: string; kind: string },
  clientIds: readonly string[],
  db: Db = getPrisma()
): Promise<string[]> {
  if (platform.kind === 'coursera') return platformFrameOrigins(platform);
  if (platform.kind !== 'canvas' || clientIds.length === 0) return [];
  const installs = await db.ltiInstall.findMany({
    where: {
      platform_id: platform.id,
      client_id: { in: clientIds.slice(0, 5) },
      proven_at: { not: null },
      disabled_at: null,
    },
    select: { api_origin: true, tenant: true },
    take: 50,
  });
  return [...new Set(installs.flatMap(install => platformFrameOrigins(platform, install)))];
}

/**
 * The origins that may show a refused login's or launch's notice in the
 * platform's frame, a page with no action in it: Coursera's, or, for Canvas,
 * `origin` (the page that sent it), when a proven install of the client
 * pinned it, switched off or not, or the platform's API pattern covers it
 * (`https://*.instructure.com`). No other address of the client is named.
 */
export async function noticeFrameOrigins(
  platform: { id: string; kind: string; api_origin: string },
  clientIds: readonly string[],
  origin: string | null,
  db: Db = getPrisma()
): Promise<string[]> {
  if (platform.kind === 'coursera') return platformFrameOrigins(platform);
  const exact = exactHttpsOrigin(origin);
  if (platform.kind !== 'canvas' || !exact) return [];
  if (
    platform.api_origin.startsWith('https://*.') &&
    exact.endsWith(platform.api_origin.slice('https://*'.length))
  ) {
    return [exact];
  }
  const installs = await db.ltiInstall.findMany({
    where: {
      platform_id: platform.id,
      client_id: { in: [...clientIds] },
      proven_at: { not: null },
    },
    select: { api_origin: true, tenant: true },
    take: 50,
  });
  return installs.some(install => platformFrameOrigins(platform, install).includes(exact))
    ? [exact]
    : [];
}

/**
 * Whether every switched-on install of a Canvas client was registered with no
 * Canvas address and awaits its proof launch: registering it again with one is
 * the way on.
 */
export async function clientHasNoAddress(
  platformId: string,
  clientId: string,
  db: Db = getPrisma()
): Promise<boolean> {
  const addressed = await db.ltiInstall.findFirst({
    where: {
      platform_id: platformId,
      client_id: clientId,
      disabled_at: null,
      OR: [{ proven_at: { not: null } }, { canvas_host: { not: null } }],
    },
    select: { id: true },
  });
  return addressed === null;
}

/** The exact https origin `value` is (no path, no trailing slash), or null. */
export const exactHttpsOrigin = (value: string | null | undefined): string | null => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? url.origin : null;
  } catch {
    return null;
  }
};

/**
 * Whether a login initiation's `Origin` header is one the platform's own
 * pages send. Every initiation is asked (`/lti/login` takes a POST only):
 *  - Coursera: its site (`COURSERA_ORIGIN`). Its plugin host frames
 *    `/lti/embed` and never initiates, so it is not accepted here.
 *  - Canvas: the origins the client's proven, switched-on installs pinned
 *    (`platformFrameOrigins`, the frame checks' source). A client with no
 *    such pin takes the address the OWNER registered with an install of it
 *    awaiting its proof launch (`https://<canvas_host>`), exactly.
 * The header must be the exact origin; `null`, a path, a port or http never pass
 * here (a Coursera `null` is asked about instead: `initiationOriginAsks`).
 */
export async function initiationOriginAllowed(
  platform: Pick<LaunchPlatform, 'id' | 'kind' | 'api_origin'>,
  clientId: string,
  origin: string | null,
  db: Db = getPrisma()
): Promise<boolean> {
  const exact = exactHttpsOrigin(origin);
  if (!exact) return false;
  if (platform.kind === 'coursera') return exact === COURSERA_ORIGIN;
  const client = { platform_id: platform.id, client_id: clientId, disabled_at: null };
  const proven = await db.ltiInstall.findMany({
    where: { ...client, proven_at: { not: null } },
    select: { api_origin: true, tenant: true },
    distinct: ['api_origin', 'tenant'],
    take: 50,
  });
  const pins = proven.flatMap(install => platformFrameOrigins(platform, install));
  if (pins.length > 0) return pins.includes(exact);
  const awaiting = await db.ltiInstall.findFirst({
    where: { ...client, proven_at: null, canvas_host: new URL(exact).host },
    select: { id: true },
  });
  return awaiting !== null;
}

/**
 * Whether a login initiation is taken unconfirmed: a Coursera POST whose
 * `Origin` is exactly `null`, which Safari sends for Coursera's own form in a
 * tab opened from a page whose referrer policy is `no-referrer` or
 * `same-origin`. Its launch asks "Continue as …?" before anything opens.
 */
export const initiationOriginAsks = (kind: string, origin: string | null) =>
  kind === 'coursera' && origin === 'null';

/** The proven install for (platform, client, deployment), or the pending ones. */
export async function installsFor(
  claims: Pick<LaunchClaims, 'platformId' | 'clientId' | 'deploymentId'>,
  db: Db = getPrisma()
) {
  const rows = await db.ltiInstall.findMany({
    where: {
      platform_id: claims.platformId,
      client_id: claims.clientId,
      deployment_id: claims.deploymentId,
    },
  });
  const proven = rows.find(r => r.proven_at) ?? null;
  return { proven, pending: proven ? [] : rows };
}

/**
 * Whether a verified launch can lead anywhere, so a ticket is worth storing:
 * an approved install with an approved link, a course with no approved link
 * (a bind), or an install awaiting its proof (a principal Instructor or
 * Administrator). Everything else answers `notice` (`not_set_up`, or that the
 * course's link waits for approval: `waitingNotice`) with nothing stored.
 * Disabled rows lead nowhere.
 * `className`: the class an approved link opens (what "Continue as …?" names
 * when the launch leads past every notice, `launchBeforeAsking`).
 */
export async function launchCanLead(
  claims: LaunchClaims,
  platform: LaunchPlatform,
  db: Db = getPrisma()
): Promise<{
  lead: boolean;
  installId: string | null;
  className?: string;
  notice?: NoticeReason;
}> {
  if (platform.disabled_at) return { lead: false, installId: null };
  const { proven, pending } = await installsFor(claims, db);
  if (!proven) {
    // Only an install switched on can be proven (`decideLaunch` reads the same).
    const provable = pending.some(p => !p.disabled_at);
    return { lead: provable && isPrincipalInstructor(claims.roles), installId: null };
  }
  if (proven.disabled_at) return { lead: false, installId: proven.id };
  // The tenant rule `decideLaunch` applies.
  if (platform.multi_tenant && proven.tenant !== claims.tenant) {
    return { lead: false, installId: proven.id };
  }
  if (!proven.approved_at) return { lead: false, installId: proven.id };
  const link = await approvedLinkFor(claims, proven.tenant ?? '', db);
  if (link)
    return { lead: !link.disabled_at, installId: proven.id, className: link.classroom.name };
  if (isPrincipalInstructor(claims.roles)) return { lead: true, installId: proven.id };
  const waiting = await waitingLinksFor(claims, proven, db);
  return {
    lead: false,
    installId: proven.id,
    ...(waiting.length > 0 ? { notice: waitingNotice(claims) } : {}),
  };
}

/** The course's links through this install that wait for approval (a class may each ask for one). */
const waitingLinksFor = (
  claims: Pick<LaunchClaims, 'platformId' | 'courseKey'>,
  install: { id: string; tenant: string | null },
  db: Db | Tx
) =>
  db.ltiCourseLink.findMany({
    where: {
      platform_id: claims.platformId,
      tenant: install.tenant ?? '',
      course_key: claims.courseKey,
      install_id: install.id,
      approved_at: null,
      disabled_at: null,
    },
    select: { classroom_id: true },
  });

/** What a launch from a course whose link waits for approval says: staff wait for it, learners ask. */
const waitingNotice = (claims: Pick<LaunchClaims, 'roles'>): NoticeReason =>
  isLearnerLaunch(claims.roles) ? 'class_not_open' : 'bind_waiting';

const approvedLinkFor = (
  claims: Pick<LaunchClaims, 'platformId' | 'courseKey'>,
  tenant: string,
  db: Db | Tx
) =>
  db.ltiCourseLink.findFirst({
    where: {
      platform_id: claims.platformId,
      tenant,
      course_key: claims.courseKey,
      approved_at: { not: null },
    },
    include: { classroom: true, install: true },
  });

// ─── Where a launch leads ─────────────────────────────────────────────────────

export type NoticeReason = LtiNoticeReason;

/** Who the browser is, as the continue step sees it. */
export interface LaunchViewer {
  userId: string | null;
  /** The session is a confined launch session. */
  confined: boolean;
  /** A platform admin is viewing as the user. */
  viewingAs: boolean;
}

export type LaunchOutcome =
  /**
   * `classroomId`: set on a `class_not_open` notice only when the person
   * refused is the browser's own signed-in user (the continue step records
   * that refusal): the staff launch's user, or the user a learner launch
   * opens. Never for another person's launch in that browser.
   *
   * `bySession`: another browser session could have led this launch to a
   * screen or a way in (a registrant's proof, an owner's bind or entry), so
   * a launch inside the LMS page's frame, which sees none of the browser's
   * own sessions, shows it in a new tab (`noticeShowsInFrame`).
   */
  | { kind: 'notice'; reason: NoticeReason; classroomId?: string; bySession?: true }
  | {
      kind: 'bind';
      classrooms: { id: string; name: string; slug: string }[];
      installId: string;
      tenant: string;
    }
  | { kind: 'staff'; classroomId: string; classroomSlug: string; endConfined: boolean }
  /** `own`: the browser's sign-in is this learner's, and opens no class without git (`ownSessionOpens`). */
  | { kind: 'continue_as'; targetName: string; own?: true }
  | { kind: 'open'; userId: string | null; test: boolean; linkId: string }
  /** Classmoji accounts: no account pairs with this LMS user here yet. */
  | { kind: 'link'; linkId: string; classroomId: string; userKey: string }
  /** Classmoji accounts: the key's linked account is not in this classroom yet. */
  | { kind: 'join'; linkId: string; userId: string; classroomId: string; userKey: string }
  /**
   * Classmoji accounts: the linked account holds staff powers (never a launch
   * session). `paired`: the key pairs with them in this classroom.
   */
  | {
      kind: 'staff_powers';
      userId: string;
      classroomId: string;
      classroomSlug: string;
      linkId: string;
      userKey: string;
      paired: boolean;
    };

/**
 * Whether a launch inside the LMS page's frame shows this notice in the frame:
 * one only the claims and Classmoji's records decide, which no session of the
 * browser could turn into a screen or a way in. Every other outcome, and a
 * notice `decideLaunch` marks `bySession`, goes to a new tab, where the launch
 * runs again with the browser's own session.
 */
export const noticeShowsInFrame = (outcome: LaunchOutcome): boolean =>
  outcome.kind === 'notice' && outcome.bySession !== true;

/** A notice another browser session could have turned into a screen or a way in. */
const bySessionNotice = (reason: NoticeReason): LaunchOutcome => ({
  kind: 'notice',
  reason,
  bySession: true,
});

/** The ids a resolved, approved launch reaches (the course link's, never `custom`'s). */
interface ResolvedLink {
  id: string;
  classroom: {
    id: string;
    slug: string;
    status: string;
    is_archived: boolean;
    lti_learner_accounts: LearnerAccountsMode | null;
  };
  install: { id: string };
  embedded: boolean;
  test_student_id: string | null;
}

/**
 * The continue step's branches, in the order they apply, for a ticket's
 * claims and the browser's session. Writes only the proof (an install's first
 * launch by a registrant) and a staff launch's endpoint refresh, and neither
 * with `write: false`; the bind, the enrolment and the session are the
 * caller's next step.
 */
export async function decideLaunch(
  claims: LaunchClaims,
  viewer: LaunchViewer,
  db: Db = getPrisma(),
  { write = true }: { write?: boolean } = {}
): Promise<LaunchOutcome> {
  if (viewer.viewingAs) return bySessionNotice('viewing_as');
  // Claims carried forward past their age lead nowhere (`launchClaimsFresh`).
  if (!launchClaimsFresh(claims)) return { kind: 'notice', reason: 'expired' };
  const platform = await findPlatformById(claims.platformId, db);
  if (!platform || platform.disabled_at) {
    return { kind: 'notice', reason: 'not_set_up' };
  }
  const { proven, pending } = await installsFor(claims, db);

  // Install not yet proven: a principal Instructor or Administrator signed in
  // as one of its registrants proves it.
  if (!proven) {
    const principal = isPrincipalInstructor(claims.roles);
    const mine =
      principal && viewer.userId && !viewer.confined
        ? pending.find(p => p.registered_by === viewer.userId && !p.disabled_at)
        : undefined;
    if (!mine) {
      // A registrant's own session could prove an enabled one.
      return principal && pending.some(p => !p.disabled_at)
        ? bySessionNotice('not_set_up')
        : { kind: 'notice', reason: 'not_set_up' };
    }
    // A Canvas proof launch comes from the address its owner registered: the
    // signed return URL's host is that address, or nothing is proven.
    if (platform.kind === 'canvas') {
      if (!mine.canvas_host) return bySessionNotice('register_again');
      if (claims.returnHost !== mine.canvas_host) return bySessionNotice('wrong_address');
    }
    if (!write) return bySessionNotice('not_set_up');
    const proof = await proveInstall(mine.id, claims, viewer.userId!, db);
    return bySessionNotice(proof);
  }
  if (proven.disabled_at) return { kind: 'notice', reason: 'not_set_up' };
  if (platform.multi_tenant && proven.tenant !== claims.tenant) {
    return { kind: 'notice', reason: 'not_set_up' };
  }

  const tenant = proven.tenant ?? '';
  const link = await approvedLinkFor(claims, tenant, db);

  // Course not bound: a principal Instructor signed in as OWNER of a class
  // that can take it gets the bind screen.
  if (!link) {
    if (!proven.approved_at) return { kind: 'notice', reason: 'not_set_up' };
    const waiting = await waitingLinksFor(claims, proven, db);
    const reason = waiting.length > 0 ? waitingNotice(claims) : 'not_set_up';
    if (!isPrincipalInstructor(claims.roles)) return { kind: 'notice', reason };
    // An owner's own session could get the bind screen.
    if (!viewer.userId || viewer.confined) return bySessionNotice(reason);
    // Verified before a platform edit: no bind screen (the bind checks again).
    if (platformStamp(platform) !== claims.platformStamp) {
      return { kind: 'notice', reason: 'expired' };
    }
    const classrooms = await bindableClassrooms(viewer.userId, db);
    // An owner whose class asked for this course may choose again (the screen
    // shows the choice that waits); an owner of another class may ask too.
    if (classrooms.length === 0) return bySessionNotice(reason);
    return { kind: 'bind', classrooms, installId: proven.id, tenant };
  }

  if (!proven.approved_at || link.disabled_at || link.install_id !== proven.id) {
    return { kind: 'notice', reason: 'not_set_up' };
  }
  const learner = isLearnerLaunch(claims.roles);
  const resolved = link as unknown as ResolvedLink;
  const userKey = ltiUserKey(platform, claims.sub, platform.multi_tenant ? tenant : null);
  /**
   * The class refuses `refusedUserId` (a staff launch's browser user, or the
   * user a learner launch opens): the notice names the classroom, so the
   * continue step records the refusal, only when that is the browser's own
   * user. Alice's browser refused Bob's launch, or a Student View refused
   * for the test student, records nothing for Alice or the staffer.
   */
  const classNotOpen = (refusedUserId: string | null): LaunchOutcome => ({
    kind: 'notice',
    reason: 'class_not_open',
    ...(viewer.userId !== null && !viewer.confined && refusedUserId === viewer.userId
      ? { classroomId: link.classroom_id }
      : {}),
    // A staff launch: an accepted owner's own session enters. A Student
    // View: a browser signed in as the class's staff lands as their staff.
    ...(learner && !claims.roles.testUser ? {} : { bySession: true as const }),
  });
  /**
   * A learner's notice. For a Student View, a session of the browser's own
   * (signed in as the class's staff) lands as their staff launch instead
   * (decided before the learner's checks), so it is shown in a new tab
   * (`bySession`).
   */
  const learnerNotice = (reason: NoticeReason): LaunchOutcome =>
    claims.roles.testUser ? bySessionNotice(reason) : { kind: 'notice', reason };

  const status = link.classroom.status;
  // Student View in a browser signed in as accepted staff of this class (the
  // tab a framed Student View opens, or one the LMS opens top level): their
  // own sign-in is kept, and the class opens as their own role, as a staff
  // launch does, under the staff entry rule (`canEnterClassroom` with that
  // role), whatever the test student's own standing there. A staffer that
  // rule refuses goes on as any Student View does.
  if (learner && claims.roles.testUser && viewer.userId !== null && !viewer.confined) {
    const role = await acceptedStaffRole(viewer.userId, link.classroom_id, db);
    if (role && canEnterClassroom({ status, role })) {
      return {
        kind: 'staff',
        classroomId: link.classroom_id,
        classroomSlug: link.classroom.slug,
        endConfined: false,
      };
    }
  }

  // The app's entry rule (`canEnterClassroom`): a class closed to all but its
  // owners opens only to an accepted OWNER's staff launch, the role it enters as.
  if (!canEnterClassroom({ status, role: null })) {
    const ownerLaunch =
      !learner &&
      viewer.userId !== null &&
      !viewer.confined &&
      (await holdsAcceptedOwner(viewer.userId, link.classroom_id, db));
    if (!canEnterClassroom({ status, role: ownerLaunch ? 'OWNER' : null })) {
      // Whom a learner launch opens is read only to decide whether the
      // refusal is the signed-in browser's own.
      const refused = !learner
        ? viewer.userId
        : viewer.userId === null || viewer.confined
          ? null
          : claims.roles.testUser
            ? resolved.test_student_id
            : resolved.classroom.lti_learner_accounts
              ? (
                  await pairedUser(
                    link.classroom_id,
                    userKey,
                    resolved.classroom.lti_learner_accounts,
                    db
                  )
                ).userId
              : null;
      return classNotOpen(refused);
    }
  }

  if (!learner) {
    if (write) await refreshEndpoints(link, claims, proven, platform, db);
    return {
      kind: 'staff',
      classroomId: link.classroom_id,
      classroomSlug: link.classroom.slug,
      endConfined: viewer.confined,
    };
  }

  // The classroom's approved mode decides which pairing the launch reads; a
  // Classmoji-accounts classroom links only on a `canvas` platform.
  const mode = resolved.classroom.lti_learner_accounts;
  if (!launchModeHolds(mode, platform.kind)) return learnerNotice('not_set_up');

  // Blocked by key (the user's own block is checked once the user is known,
  // and again inside the enrolment's locks).
  if (await isBlocked(db, { classroomId: link.classroom_id, userKey })) {
    return learnerNotice('ask_instructor');
  }

  // The user this launch opens: the course's test student (the same `sub` for
  // every staffer, so never anyone's own account), the classroom pairing, the
  // key's launch-only account, or one made at the enrolment (null here).
  let userId: string | null;
  let pairedHere = false;
  if (claims.roles.testUser) {
    userId = resolved.test_student_id;
  } else {
    const pairing = await pairedUser(link.classroom_id, userKey, mode!, db);
    userId = pairing.userId;
    pairedHere = pairing.paired;
  }
  if (userId) {
    if (await isBlocked(db, { classroomId: link.classroom_id, userId })) {
      return learnerNotice('ask_instructor');
    }
  }
  // A LOCKED or archived class opens to its members only (read-only when
  // LOCKED, which the mutation gates enforce), as the join link takes no one
  // into it: a learner with no STUDENT row there is not enrolled. In a
  // Classmoji-accounts class it is decided once the account is known: a key
  // that pairs with no one still gets the link screen (its confirm applies
  // the rule), and a linked staff user goes on as staff, never enrolled.
  const takesLearner = async () =>
    classroomTakesNewcomers(resolved.classroom) ||
    (userId !== null && (await holdsStudentRow(userId, link.classroom_id, db)));
  const classmojiLearner = mode === 'classmoji' && !claims.roles.testUser;
  if (!classmojiLearner && !(await takesLearner())) {
    return classNotOpen(userId);
  }

  if (classmojiLearner) {
    // No account pairs with this LMS user here: the link screen.
    if (!userId) {
      // A link names whose LMS login it is: one the LMS names in no way has none.
      const unnamed = linkIdentityRefusal(claims);
      if (unnamed) return learnerNotice(unnamed);
      return { kind: 'link', linkId: link.id, classroomId: link.classroom_id, userKey };
    }
    // A launch-only account never pairs in a Classmoji-accounts classroom.
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { lti_created_at: true },
    });
    if (!user || user.lti_created_at) return { kind: 'notice', reason: 'refused' };
    // Staff and launch sessions never meet.
    if (await userHoldsStaffPowers(userId, db)) {
      return {
        kind: 'staff_powers',
        userId,
        classroomId: link.classroom_id,
        classroomSlug: link.classroom.slug,
        linkId: link.id,
        userKey,
        paired: pairedHere,
      };
    }
    if (!(await takesLearner())) return classNotOpen(userId);
    // The key's linked account, not in this classroom yet: the Join screen
    // (it names the account before any staff of this class sees it).
    if (!pairedHere && !(await isAcceptedStudent(link.classroom_id, userId, db))) {
      return { kind: 'join', linkId: link.id, userId, classroomId: link.classroom_id, userKey };
    }
  }

  // Never a silent swap of a person's own sign-in: a browser with a full
  // session as someone else is asked first, and so is one signed in as this
  // learner when that session does not open the class. Another learner's launch session
  // is replaced: the LMS has just vouched for this learner, and the open
  // ends every launch session the request's own cookie jar sends (in the LMS
  // page's frame, the frame's session, which no new tab could end).
  if (viewer.userId && !viewer.confined) {
    const own = viewer.userId === userId;
    if (!own || !(await ownSessionOpens(link.classroom_id, viewer.userId, db))) {
      return {
        kind: 'continue_as',
        targetName: claims.roles.testUser ? TEST_STUDENT_NAME : (claims.name ?? 'this learner'),
        ...(own ? { own } : {}),
      };
    }
  }
  return { kind: 'open', userId, test: claims.roles.testUser, linkId: link.id };
}

/**
 * Whether a learner's own full sign-in opens the class: it has a Github or
 * Gitlab account, or the class's students need none. Otherwise the webapp
 * sends that session to connect one, and only a launch session opens the
 * class (`accountSetupRedirect` in the webapp's root).
 */
export async function ownSessionOpens(
  classroomId: string,
  userId: string,
  db: Db = getPrisma()
): Promise<boolean> {
  const [classroom, user] = await Promise.all([
    db.classroom.findUnique({ where: { id: classroomId }, select: { students_use_git: true } }),
    db.user.findUnique({ where: { id: userId }, select: GIT_IDENTITY_PUBLIC }),
  ]);
  return (
    studentsWithoutGit(classroom) ||
    gitUsername(user, 'GITHUB') !== null ||
    gitUsername(user, 'GITLAB') !== null
  );
}

/**
 * What an unconfirmed launch's question may say, from `decideLaunch` for a
 * browser with no session, writing nothing: `notice`, a notice no session
 * could turn into a screen or a way in (`noticeShowsInFrame`: a class not
 * open to learners, a blocked key, a mode the platform cannot take), which
 * refuses it before any question; else `namesClass`, whether it leads past every notice (another session's notice,
 * such as a class closed to all but its owners, names no class).
 */
export async function launchBeforeAsking(
  claims: LaunchClaims,
  db: Db = getPrisma()
): Promise<{ notice: NoticeReason } | { namesClass: boolean }> {
  const outcome = await decideLaunch(
    claims,
    { userId: null, confined: false, viewingAs: false },
    db,
    { write: false }
  );
  if (outcome.kind !== 'notice') return { namesClass: true };
  return noticeShowsInFrame(outcome) ? { notice: outcome.reason } : { namesClass: false };
}

/**
 * Whether a launch may enrol someone new: an ACTIVE class that is not
 * archived. A LOCKED or archived one takes its members only, as the join link
 * refuses those classes.
 */
export const classroomTakesNewcomers = (classroom: { status: string; is_archived: boolean }) =>
  classroom.status === 'ACTIVE' && !classroom.is_archived;

/** Whether the user has a STUDENT row in the classroom, a pending one included (a launch accepts it). */
const holdsStudentRow = async (userId: string, classroomId: string, db: Db | Tx) =>
  (await db.classroomMembership.count({
    where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
  })) > 0;

/**
 * Whether a linked account with staff powers elsewhere, landing in a
 * Classmoji-accounts classroom from its launch, is offered the Join screen
 * there (it never gets a launch session): `join` when it holds no role there
 * (no membership, or only a pending STUDENT one, which the Join accepts);
 * `closed` when it holds none and the class takes no newcomers; null when it
 * holds a role (an accepted one, or a pending staff one), and lands as it.
 */
export async function staffJoinOffer(
  classroomId: string,
  userId: string,
  db: Db | Tx = getPrisma()
): Promise<'join' | 'closed' | null> {
  const [rows, classroom] = await Promise.all([
    db.classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: userId },
      select: { role: true, has_accepted_invite: true },
    }),
    db.classroom.findUnique({
      where: { id: classroomId },
      select: { status: true, is_archived: true },
    }),
  ]);
  if (!classroom) return null;
  if (rows.some(row => row.role !== 'STUDENT' || row.has_accepted_invite)) return null;
  if (rows.length > 0) return 'join';
  return classroomTakesNewcomers(classroom) ? 'join' : 'closed';
}

/** Whether the user is an accepted OWNER of the classroom. */
const holdsAcceptedOwner = async (userId: string, classroomId: string, db: Db | Tx) =>
  (await db.classroomMembership.count({
    where: { classroom_id: classroomId, user_id: userId, role: 'OWNER', has_accepted_invite: true },
  })) > 0;

const STAFF_ROLES = ['OWNER', 'TEACHER', 'ASSISTANT'] as const;

/** The user's highest accepted staff role in the classroom (OWNER, TEACHER, ASSISTANT), or null. */
const acceptedStaffRole = async (userId: string, classroomId: string, db: Db | Tx) => {
  const rows = await db.classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      user_id: userId,
      role: { in: [...STAFF_ROLES] },
      has_accepted_invite: true,
    },
    select: { role: true },
  });
  return STAFF_ROLES.find(role => rows.some(row => row.role === role)) ?? null;
};

/** The test student's name (one per course link). */
export const TEST_STUDENT_NAME = 'Test student';

/** A classroom's learner-account mode (`classrooms.lti_learner_accounts`). */
export type LearnerAccountsMode = 'lms_only' | 'classmoji';

/**
 * Whether a learner launch may use the classroom's mode on this platform: a
 * mode is set (an approved link set it), and Classmoji accounts only on a
 * `canvas` platform.
 */
export function launchModeHolds(
  mode: LearnerAccountsMode | null | undefined,
  kind: LtiPlatformKind
): boolean {
  if (mode === 'lms_only') return true;
  return mode === 'classmoji' && kind === 'canvas';
}

/** The Account provider of each mode's pairing: one launch-only and one linked account per key. */
export const PAIRING_PROVIDER: Record<LearnerAccountsMode, 'lti' | 'lti-linked'> = {
  lms_only: 'lti',
  classmoji: 'lti-linked',
};

/**
 * The user `userKey` opens in the classroom: its pairing there (`paired`),
 * else the key's account for the classroom's mode (the `lti` Account on an
 * LMS-only classroom, the `lti-linked` one on a Classmoji-accounts
 * classroom), else none. A Classmoji-accounts pairing an undo or a report
 * cleared reads as none, without the key's linked Account, so the next launch
 * links again.
 */
export async function pairedUser(
  classroomId: string,
  userKey: string,
  mode: LearnerAccountsMode,
  db: Db | Tx = getPrisma()
): Promise<{ userId: string | null; paired: boolean }> {
  const identity = await db.ltiClassroomIdentity.findUnique({
    where: { classroom_id_user_key: { classroom_id: classroomId, user_key: userKey } },
    select: { user_id: true },
  });
  if (identity?.user_id) return { userId: identity.user_id, paired: true };
  if (identity && mode === 'classmoji') return { userId: null, paired: false };
  const account = await db.account.findFirst({
    where: { provider_id: PAIRING_PROVIDER[mode], account_id: userKey },
    select: { user_id: true },
  });
  return { userId: account?.user_id ?? null, paired: false };
}

const ROLE_ORDER = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const;

/** The user's highest role in the classroom (STUDENT when they hold none there). */
async function highestRoleIn(classroomId: string, userId: string, db: Db | Tx) {
  const rows = await db.classroomMembership.findMany({
    where: { classroom_id: classroomId, user_id: userId },
    select: { role: true },
  });
  return ROLE_ORDER.find(role => rows.some(row => row.role === role)) ?? 'STUDENT';
}

/** Whether the user is an accepted STUDENT of the classroom. */
export async function isAcceptedStudent(classroomId: string, userId: string, db: Db | Tx) {
  const row = await db.classroomMembership.findFirst({
    where: {
      classroom_id: classroomId,
      user_id: userId,
      role: 'STUDENT',
      has_accepted_invite: true,
    },
    select: { id: true },
  });
  return row !== null;
}

/** Classrooms the user owns that may take a course link: active, not archived, not an example. */
export async function bindableClassrooms(userId: string, db: Db | Tx = getPrisma()) {
  const rows = await db.classroomMembership.findMany({
    where: {
      user_id: userId,
      role: 'OWNER',
      has_accepted_invite: true,
      classroom: { status: 'ACTIVE', is_archived: false, is_example: false },
    },
    select: { classroom: { select: { id: true, name: true, slug: true } } },
    orderBy: { classroom: { name: 'asc' } },
  });
  return rows.map(r => r.classroom);
}

/**
 * Of the classes a bind screen offers, those a link of its course waits for
 * approval with, and whether the request is the screen's own user's.
 */
export async function waitingClassrooms(state: BindState, db: Db = getPrisma()) {
  const links = await db.ltiCourseLink.findMany({
    where: {
      platform_id: state.claims.platformId,
      tenant: state.tenant,
      course_key: state.claims.courseKey,
      classroom_id: { in: Object.keys(state.offered) },
      approved_at: null,
      disabled_at: null,
    },
    select: { classroom_id: true, bound_by: true },
  });
  return new Map(links.map(l => [l.classroom_id, l.bound_by === state.issuedTo]));
}

const proofRecord = (claims: LaunchClaims) => ({
  name: claims.name,
  roles: claims.roles.context,
  teaching_assistant: claims.roles.teachingAssistant,
  tenant: claims.tenant,
  host: claims.returnHost,
  at: new Date().toISOString(),
});

/**
 * An install's proof launch: marks it proven, pins its tenant, its API origin
 * and token URL, stores what the launch showed (no email), and deletes the
 * other owners' pending registrations of the same client and deployment
 * (the first proof wins). Platform-audited for the prover.
 *
 * Inside its transaction it reads the platform row FOR SHARE before locking
 * the installs (the order a platform edit takes them), and pins from that
 * row: an edit in progress is waited for, and one that switched the platform
 * off proves nothing. A launch verified under
 * another platform stamp (the platform edited since) proves nothing either
 * (`expired`). The install must still be switched on.
 */
async function proveInstall(
  installId: string,
  claims: LaunchClaims,
  userId: string,
  db: Db
): Promise<'proven' | 'not_set_up' | 'expired'> {
  const removed = await db.$transaction(async tx => {
    const [platform] = await tx.$queryRaw<
      {
        kind: string;
        multi_tenant: boolean;
        api_origin: string;
        token_url: string;
        disabled_at: Date | null;
        updated_at: Date;
      }[]
    >`
      SELECT kind, multi_tenant, api_origin, token_url, disabled_at, updated_at
      FROM lti_platforms WHERE id = ${claims.platformId} FOR SHARE`;
    if (!platform || platform.disabled_at) return null;
    // Verified under another stamp: the platform was edited since.
    if (platformStamp(platform) !== claims.platformStamp) return 'expired' as const;
    // Every registration of this client and deployment, locked in one order,
    // so two owners' proof launches at once queue rather than deadlock; the
    // second finds its row deleted or another proven, and proves nothing.
    const locked = await tx.$queryRaw<
      {
        id: string;
        proven_at: Date | null;
        disabled_at: Date | null;
        canvas_host: string | null;
      }[]
    >`
      SELECT id, proven_at, disabled_at, canvas_host FROM lti_installs
      WHERE platform_id = ${claims.platformId} AND client_id = ${claims.clientId}
        AND deployment_id = ${claims.deploymentId}
      ORDER BY id FOR UPDATE`;
    const mine = locked.find(row => row.id === installId);
    if (!mine || mine.disabled_at || locked.some(row => row.proven_at)) return null;
    const others = await tx.ltiInstall.deleteMany({
      where: {
        platform_id: claims.platformId,
        client_id: claims.clientId,
        deployment_id: claims.deploymentId,
        proven_at: null,
        id: { not: installId },
      },
    });
    await tx.ltiInstall.update({
      where: { id: installId },
      data: {
        proven_at: new Date(),
        tenant: platform.multi_tenant ? claims.tenant : null,
        api_origin: provenApiOrigin(platform, mine, claims.returnHost),
        token_url: platform.token_url,
        proof_launch: proofRecord(claims),
      },
    });
    return others.count;
  });
  if (removed === null) return 'not_set_up';
  if (removed === 'expired') return 'expired';
  await recordPlatformAudit({
    actor_id: userId,
    action: 'lti.install.prove',
    target_type: 'lti_install',
    target_id: installId,
    classroom_id: null,
    data: { platform_id: claims.platformId, removed_pending: removed },
  });
  return 'proven';
}

/**
 * The one origin Classmoji calls an install's LMS services on (and sends its
 * bearer to): the install's own, else the platform's when that is a single
 * origin, not a pattern. Null when there is none.
 */
export function lmsApiOrigin(
  install: { api_origin: string | null },
  platform: { api_origin: string }
): string | null {
  return install.api_origin ?? (platform.api_origin.includes('*') ? null : platform.api_origin);
}

/**
 * The origin a grade or roster call to `url` (an address from a signed claim,
 * or the LMS's answer on the origin called) goes to, its bearer included: the
 * install's API origin (`lmsApiOrigin`).
 * A Canvas install whose API origin is its school's own address, outside the
 * platform's host pattern, also calls a host the pattern covers
 * (`https://*.instructure.com`): Canvas builds those URLs on the school's
 * primary domain. Null for any other URL.
 */
export function lmsCallOrigin(
  url: string | null,
  install: { api_origin: string | null },
  platform: { api_origin: string; kind: string }
): string | null {
  const origin = lmsApiOrigin(install, platform);
  if (!url || !origin) return null;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.origin === origin) return origin;
  if (
    platform.kind !== 'canvas' ||
    !install.api_origin ||
    !platform.api_origin.startsWith('https://*.') ||
    installApiOrigin(platform, new URL(install.api_origin).hostname) !== null ||
    target.protocol !== 'https:' ||
    target.port !== ''
  ) {
    return null;
  }
  return installApiOrigin(platform, target.hostname) === target.origin ? target.origin : null;
}

/**
 * The grade and roster addresses a verified launch carries, each kept only
 * where `lmsCallOrigin` would call it: what a course link stores.
 */
const linkEndpoints = (
  claims: Pick<LaunchClaims, 'agsLineitems' | 'nrpsMemberships'>,
  install: { api_origin: string | null },
  platform: { api_origin: string; kind: string }
) => {
  const kept = (url: string | null) => (lmsCallOrigin(url, install, platform) ? url : null);
  return {
    ags_lineitems_url: kept(claims.agsLineitems),
    nrps_memberships_url: kept(claims.nrpsMemberships),
  };
};

/**
 * A staff launch refreshes the course link's grade and roster endpoints
 * (`linkEndpoints`). A change is written only over the values
 * it read, and only while the platform still has the stamp the launch was
 * verified under, read FOR SHARE in the write's transaction: an edit in
 * progress is waited for, and a launch verified before a platform edit
 * writes nothing. It is recorded as a system row (the launch proves an LMS
 * user, not a Classmoji person), with what changed and never the addresses.
 */
async function refreshEndpoints(
  link: {
    id: string;
    classroom_id: string;
    ags_lineitems_url: string | null;
    nrps_memberships_url: string | null;
  },
  claims: LaunchClaims,
  install: { api_origin: string | null },
  platform: LaunchPlatform,
  db: Db
) {
  const { ags_lineitems_url: lineitems, nrps_memberships_url: memberships } = linkEndpoints(
    claims,
    install,
    platform
  );
  if (lineitems === link.ags_lineitems_url && memberships === link.nrps_memberships_url) return;
  const changed = await db.$transaction(async tx => {
    // The platform row as it stands once any edit holding it has finished.
    const [held] = await tx.$queryRaw<{ updated_at: Date }[]>`
      SELECT updated_at FROM lti_platforms WHERE id = ${claims.platformId} FOR SHARE`;
    // Verified under another stamp: the platform was edited since.
    if (!held || platformStamp(held) !== claims.platformStamp) return 0;
    const { count } = await tx.ltiCourseLink.updateMany({
      where: {
        id: link.id,
        ags_lineitems_url: link.ags_lineitems_url,
        nrps_memberships_url: link.nrps_memberships_url,
      },
      data: { ags_lineitems_url: lineitems, nrps_memberships_url: memberships },
    });
    return count;
  });
  if (changed === 0) return;
  const change = (before: string | null, after: string | null) =>
    before === after ? 'unchanged' : after === null ? 'cleared' : 'set';
  await recordSystem({
    classroomId: link.classroom_id,
    action: 'UPDATE',
    resourceType: 'LTI_CONNECTION',
    resourceId: link.id,
    source: 'lti:launch',
    data: {
      kind: 'course_link_endpoints',
      lineitems: change(link.ags_lineitems_url, lineitems),
      memberships: change(link.nrps_memberships_url, memberships),
    },
  });
}

// ─── The bind ─────────────────────────────────────────────────────────────────

export type BindRefusal =
  | 'expired'
  | 'not_owner'
  | 'unconfirmed'
  | 'class_not_open'
  | 'course_bound'
  | 'mode_changed'
  | 'mode_not_offered'
  | 'not_set_up';

/** What a bind screen's state holds (signed into a state row, bound to the browser). */
export interface BindState extends Record<string, unknown> {
  /** The user the screen was issued to: only they may post it. */
  issuedTo: string;
  claims: LaunchClaims;
  installId: string;
  tenant: string;
  /** The classrooms the screen listed, each with the modes it offered. */
  offered: Record<string, ('lms_only' | 'classmoji')[]>;
}

/**
 * The mode in force for a bind into each classroom: the classroom's mode,
 * else its pending links' mode, else null (the bind chooses).
 */
export async function modesInForce(classroomIds: string[], db: Db | Tx = getPrisma()) {
  const [classrooms, pending] = await Promise.all([
    db.classroom.findMany({
      where: { id: { in: classroomIds } },
      select: { id: true, lti_learner_accounts: true },
    }),
    db.ltiCourseLink.findMany({
      where: { classroom_id: { in: classroomIds }, approved_at: null },
      select: { classroom_id: true, learner_accounts: true },
    }),
  ]);
  const modes: Record<string, LearnerAccountsMode | null> = {};
  for (const id of classroomIds) {
    const set = classrooms.find(c => c.id === id)?.lti_learner_accounts;
    const requested = pending.find(p => p.classroom_id === id)?.learner_accounts;
    modes[id] = set ?? requested ?? null;
  }
  return modes;
}

/**
 * The modes a bind screen offers for each classroom: the mode in force when
 * there is one; else, on a `canvas` platform once Classmoji accounts may be
 * chosen, LMS only and Classmoji accounts; else LMS only. A classroom whose
 * mode in force is Classmoji accounts is left out on another platform kind
 * (its bind would be refused): only modes the bind accepts are offered.
 */
export async function bindOffers(
  classroomIds: string[],
  kind: LtiPlatformKind,
  db: Db | Tx = getPrisma()
): Promise<Record<string, LearnerAccountsMode[]>> {
  const inForce = await modesInForce(classroomIds, db);
  const free: LearnerAccountsMode[] =
    kind === 'canvas' && classmojiAccountsReady() ? ['lms_only', 'classmoji'] : ['lms_only'];
  const offers: Record<string, LearnerAccountsMode[]> = {};
  for (const id of classroomIds) {
    const mode = inForce[id];
    if (mode === 'classmoji' && kind !== 'canvas') continue;
    offers[id] = mode ? [mode] : free;
  }
  return offers;
}

/**
 * Binds the launch's course to `classroomId` as a pending link "waiting for
 * Classmoji approval", under the classroom's row lock. The caller has checked
 * the session is the classroom's OWNER (and full, not confined or View as).
 * Refused while the owner has registration left to do (no confirmed address or
 * no name), when the mode in force is not one the screen offered (the screen is
 * shown again), when the course already has an approved link, when the
 * classroom is not open. The link stores the launch's grade and roster
 * addresses (`linkEndpoints`), so its first sync needs no other launch.
 * A link of the course to this classroom that waits for approval is kept and
 * takes this launch's install, proof and addresses, and its binder: what an
 * admin approves is the launch made last. The owner's own waiting links of the
 * course to other classrooms they own are deleted: this choice takes their
 * place. An approved link never moves (the course is `course_bound`). Audited
 * for the owner, in each classroom changed.
 */
export async function bindCourse(
  {
    state,
    classroomId,
    mode,
    userId,
  }: { state: BindState; classroomId: string; mode: string; userId: string },
  db: Db = getPrisma()
): Promise<{ linkId: string } | { refused: BindRefusal }> {
  const offered = state.offered[classroomId];
  if (!offered) return { refused: 'not_owner' };
  if (mode !== 'lms_only' && mode !== 'classmoji') return { refused: 'mode_not_offered' };
  if (!offered.includes(mode)) return { refused: 'mode_not_offered' };
  const { claims } = state;
  const result = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroomId} FOR UPDATE`;
    const classroom = await tx.classroom.findUnique({
      where: { id: classroomId },
      select: { status: true, is_archived: true, is_example: true, lti_learner_accounts: true },
    });
    if (!classroom) return { refused: 'not_owner' as const };
    if (!classTakesLti(classroom)) return { refused: 'class_not_open' as const };
    const owner = await tx.classroomMembership.findFirst({
      where: {
        classroom_id: classroomId,
        user_id: userId,
        role: 'OWNER',
        has_accepted_invite: true,
      },
      select: { user: { select: { email: true, emailVerified: true, name: true } } },
    });
    if (!owner) return { refused: 'not_owner' as const };
    if (needsRegistration(owner.user)) return { refused: 'unconfirmed' as const };
    const install = await tx.ltiInstall.findUnique({
      where: { id: state.installId },
      include: { platform: true },
    });
    if (!install || !install.approved_at || install.disabled_at || install.platform.disabled_at) {
      return { refused: 'not_set_up' as const };
    }
    // The platform held while the bind writes, so an edit queues behind it or
    // ahead of it; a screen whose launch was verified before an edit binds
    // nothing.
    const [held] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM lti_platforms WHERE id = ${install.platform_id} FOR SHARE`;
    const platform = held
      ? await tx.ltiPlatform.findUnique({ where: { id: install.platform_id } })
      : null;
    if (!platform || platformStamp(platform) !== claims.platformStamp) {
      return { refused: 'expired' as const };
    }
    // The classroom's mode, else its pending links' mode, decides; with
    // neither, the bind chooses among what its screen offered.
    const inForce = (await modesInForce([classroomId], tx))[classroomId];
    // A screen that showed one mode in force, when none is now (or another
    // is), is shown again with what holds now.
    if (inForce ? inForce !== mode : offered.length === 1 && offered[0] !== 'lms_only') {
      return { refused: 'mode_changed' as const };
    }
    if (
      mode === 'classmoji' &&
      (install.platform.kind !== 'canvas' || (!inForce && !classmojiAccountsReady()))
    ) {
      return { refused: 'mode_not_offered' as const };
    }
    const fromLaunch = {
      install_id: install.id,
      bound_by: userId,
      bind_launch: { ...proofRecord(claims), course_title: claims.contextTitle },
      ...linkEndpoints(claims, install, platform),
    };
    const course = {
      platform_id: claims.platformId,
      tenant: state.tenant,
      course_key: claims.courseKey,
    };
    await lockCourseLinks(tx, course);
    if (await approvedLinkFor(claims, state.tenant, tx))
      return { refused: 'course_bound' as const };
    const replaced: { id: string; classroom_id: string }[] = [];
    for (const other of await tx.ltiCourseLink.findMany({
      where: {
        ...course,
        classroom_id: { not: classroomId },
        approved_at: null,
        disabled_at: null,
        bound_by: userId,
        classroom: {
          memberships: { some: { user_id: userId, role: 'OWNER', has_accepted_invite: true } },
        },
      },
      select: { id: true, classroom_id: true },
    })) {
      const { count } = await tx.ltiCourseLink.deleteMany({
        where: { id: other.id, approved_at: null },
      });
      if (count > 0) replaced.push(other);
    }
    // Waiting for approval, since the course has no approved link; an approval
    // of it waits for the course's links, held here.
    const existing = await tx.ltiCourseLink.findFirst({
      where: { ...course, classroom_id: classroomId },
      select: { id: true },
    });
    if (existing) {
      await tx.ltiCourseLink.update({ where: { id: existing.id }, data: fromLaunch });
      return { linkId: existing.id, installId: install.id, created: false, replaced };
    }
    const link = await tx.ltiCourseLink.create({
      data: {
        ...fromLaunch,
        ...course,
        classroom_id: classroomId,
        learner_accounts: mode,
      },
    });
    return { linkId: link.id, installId: install.id, created: true, replaced };
  });
  if ('refused' in result) return result;
  const actor = { userId, role: 'OWNER' as const, tool: 'lti:bind' };
  for (const link of result.replaced) {
    await recordForActor(actor, {
      classroomId: link.classroom_id,
      resourceType: 'LTI_CONNECTION',
      resourceId: link.id,
      action: 'DELETE',
      data: { kind: 'course_link', platform_id: claims.platformId },
    });
  }
  await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: result.linkId,
    action: result.created ? 'CREATE' : 'UPDATE',
    data: {
      kind: 'course_link',
      platform_id: claims.platformId,
      install_id: result.installId,
      learner_accounts: mode,
    },
  });
  return { linkId: result.linkId };
}

// ─── The enrolment and the confined session ───────────────────────────────────

/** A confined launch session's fixed lifetime. */
export const CONFINED_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * How long after a launch session got its token a relaunch keeps that token
 * (`refreshSessions`): as long as a launch has to open. Two launches of one
 * learner at the same moment then share a session, and the requests the first
 * has under way (its frame check, its page) are not signed out by the second.
 */
export const RELAUNCH_KEEP_TOKEN_MS = TICKET_TTL_MS;

export type OpenRefusal =
  /**
   * The platform was edited after the launch's id_token was verified, or the
   * claims are past their age (`launchClaimsFresh`).
   */
  | 'expired'
  | 'not_set_up'
  | 'class_not_open'
  | 'ask_instructor'
  | 'refused'
  | 'staff_account'
  | 'needs_join'
  | 'other_identity';

export interface OpenedSession {
  userId: string;
  /** Null when the browser's own full session for this user was kept. */
  sessionId: string | null;
  /** One of the browser's own launch sessions (`refreshSessions`) was refreshed or kept, not replaced. */
  refreshed?: true;
  /**
   * The opened session's token: the caller's `token`, or the one a session
   * opened moments ago keeps (`refreshSessions`). Null when no session was
   * opened (`sessionId` null).
   */
  token: string | null;
  expiresAt: Date;
  classroomId: string;
  path: string;
  /**
   * Classmoji accounts: a staff-powered user was linked, or joined, and opens
   * no launch session (they go on in their own full session).
   */
  staff?: { classroomSlug: string };
}

/** What a Classmoji-accounts open adds to a launch's. */
export interface LinkedOpenOptions {
  /**
   * The link's confirm: point the key's `lti-linked` Account at this user and
   * fill the classroom pairing (the key must not pair with anyone here).
   */
  pairWith?: string;
  /** The Join screen was accepted for the key's linked account. */
  joined?: boolean;
  /**
   * The Join screen was accepted by a linked account with staff powers
   * elsewhere, in its own full session (with `joined`): the STUDENT row is
   * added as for any Join, and no session is opened.
   */
  staffJoin?: boolean;
  /**
   * The account the Join screen was shown for (with `joined`): the key must
   * still lead to it, read under the locks, or the open is refused as
   * expired; a Join never enrols an account the key moved to meanwhile.
   */
  expectUser?: string;
  /** The browser holds a full session for this user the link flow did not make: keep it. */
  keepSessionOf?: string | null;
  /**
   * The launch sessions the browser's own cookie jar holds (a relaunch), each
   * with the token the request read it under: the first that is this
   * learner's live launch session of this course link (not a test student's,
   * a frame copy, a link session or one viewed as), still under that token,
   * is refreshed in place of a new one: the same row under the new token. Of
   * two relaunches at once with the same token, one refreshes it and the
   * other opens a new session.
   *
   * One that got its token less than `RELAUNCH_KEEP_TOKEN_MS` ago is kept as
   * it is, token and expiry, a test student's included when the same person
   * acts (`lti_acting_id`).
   */
  refreshSessions?: readonly { id: string; token: string }[];
}

/**
 * Opens the launch: in one transaction holding the platform, install and
 * course link rows, in that order (`lockLinkChain`; so a switch-off running at
 * the same time either ends this session too or refuses it, and a platform
 * edit queues behind it or ahead of it) and the removal block's locks, it resolves the
 * learner (the classroom pairing, the key's launch-only account, or a new one;
 * the course's test student), checks the block again, enrols them as an
 * accepted STUDENT with their course and classroom identities, and inserts the
 * confined session row. `token` is the new session's token (the caller sets
 * the cookie). The learner is their own actor for the membership row.
 */
export async function openLaunch(
  claims: LaunchClaims,
  options: {
    linkId: string;
    test: boolean;
    token: string;
    ip: string | null;
    userAgent: string | null;
  } & LinkedOpenOptions,
  db: Db = getPrisma()
): Promise<OpenedSession | { refused: OpenRefusal }> {
  if (!launchClaimsFresh(claims)) return { refused: 'expired' };
  // The course's test student is made, once, in its own short transaction: a
  // write to the course link inside the enrolment (which holds the link FOR
  // SHARE) would deadlock two first launches at once.
  const madeTestStudent = options.test ? await ensureTestStudent(options.linkId, db) : false;
  // A pairing that moved between its unlocked read and its read under the
  // locks starts the enrolment over (at most twice), so the locks are always
  // taken in their order.
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await enrolOnce(claims, options, madeTestStudent, db);
    if (outcome !== 'retry') return outcome;
  }
  return { refused: 'refused' };
}

/**
 * Makes the course link's test student when it has none and its class takes
 * newcomers. True when it made one.
 */
async function ensureTestStudent(linkId: string, db: Db): Promise<boolean> {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<
      { test_student_id: string | null; status: string; is_archived: boolean }[]
    >`
      SELECT l.test_student_id, c.status::text AS status, c.is_archived
      FROM lti_course_links l JOIN classrooms c ON c.id = l.classroom_id
      WHERE l.id = ${linkId} FOR UPDATE OF l`;
    const row = rows[0];
    // A class that takes no newcomers gets no new test student (enrolOnce refuses it).
    if (!row || row.test_student_id || !classroomTakesNewcomers(row)) return false;
    const user = await tx.user.create({
      data: { name: TEST_STUDENT_NAME, lti_created_at: new Date() },
      select: { id: true },
    });
    await tx.ltiCourseLink.update({ where: { id: linkId }, data: { test_student_id: user.id } });
    return true;
  });
}

/**
 * Holds a course link's platform, install and link rows FOR SHARE, taken in
 * that order, one statement each: the order a platform edit and a proof
 * launch take them (platform, then installs), so a launch and an edit at once
 * queue rather than deadlock. False when the link is gone.
 */
async function lockLinkChain(tx: Tx, linkId: string): Promise<boolean> {
  const [link] = await tx.$queryRaw<{ install_id: string; platform_id: string }[]>`
    SELECT install_id, platform_id FROM lti_course_links WHERE id = ${linkId}`;
  if (!link) return false;
  await tx.$queryRaw`SELECT id FROM lti_platforms WHERE id = ${link.platform_id} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM lti_installs WHERE id = ${link.install_id} FOR SHARE`;
  const held = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM lti_course_links WHERE id = ${linkId} FOR SHARE`;
  return held.length > 0;
}

async function enrolOnce(
  claims: LaunchClaims,
  {
    linkId,
    test,
    token,
    ip,
    userAgent,
    pairWith,
    joined,
    staffJoin,
    expectUser,
    keepSessionOf,
    refreshSessions,
  }: {
    linkId: string;
    test: boolean;
    token: string;
    ip: string | null;
    userAgent: string | null;
  } & LinkedOpenOptions,
  madeTestStudent: boolean,
  db: Db
): Promise<OpenedSession | { refused: OpenRefusal } | 'retry'> {
  const wholeClass = launchNamesNoItem(claims);
  // This launch is the learner's first in this LMS course.
  let firstInCourse = false;
  const outcome = await db.$transaction(
    async tx => {
      if (!(await lockLinkChain(tx, linkId))) return { refused: 'not_set_up' as const };
      const link = await tx.ltiCourseLink.findUnique({
        where: { id: linkId },
        include: { classroom: true, install: true, platform: true },
      });
      if (
        !link ||
        !link.approved_at ||
        link.disabled_at ||
        !link.install.approved_at ||
        link.install.disabled_at ||
        link.platform.disabled_at
      ) {
        return { refused: 'not_set_up' as const };
      }
      // Verified under another stamp: the platform was edited since.
      if (platformStamp(link.platform) !== claims.platformStamp) {
        return { refused: 'expired' as const };
      }
      // The entry rule for the learner (or test student) it enrols.
      if (!canEnterClassroom({ status: link.classroom.status, role: 'STUDENT' })) {
        return { refused: 'class_not_open' as const };
      }
      const platform = link.platform as unknown as LaunchPlatform;
      const userKey = ltiUserKey(platform, claims.sub, platform.multi_tenant ? link.tenant : null);
      const classroomId = link.classroom_id;
      // The mode, read under the locks: it decides which pairing is read, and
      // a Classmoji-accounts classroom never makes or reads a launch-only one.
      const mode = link.classroom.lti_learner_accounts;
      if (!launchModeHolds(mode, platform.kind)) return { refused: 'not_set_up' as const };
      const linked = mode === 'classmoji' && !test;
      if (!linked && (pairWith || joined)) return { refused: 'refused' as const };
      if (staffJoin && (!joined || pairWith)) return { refused: 'refused' as const };
      if (expectUser && (!joined || test)) return { refused: 'refused' as const };
      // A LOCKED or archived class: members only, decided before anyone, any
      // account or any identity is made.
      const membersOnly = !classroomTakesNewcomers(link.classroom);
      const notMember = async (id: string | null) =>
        membersOnly && !(id && (await holdsStudentRow(id, classroomId, tx)));

      let userId: string;
      let createdUser = false;
      let pairedHere = false;
      if (test) {
        if (await notMember(link.test_student_id)) return { refused: 'class_not_open' as const };
        if (!link.test_student_id) return { refused: 'not_set_up' as const };
        userId = link.test_student_id;
        createdUser = madeTestStudent;
      } else {
        // The lock order is the user's, then the key's (ltiLocks.ts), as the
        // removal block takes them. The pairing is read first without a lock,
        // then again under both; a pairing that moved in between starts over.
        const seen = await pairedUser(classroomId, userKey, mode!, tx);
        // The confirm's user is locked in place of the key's earlier account:
        // the key must not pair with anyone here, so no other user's lock matters.
        const lockUser = pairWith ?? seen.userId;
        if (lockUser) await lockClassroomUser(tx, classroomId, lockUser);
        await lockClassroomUserKey(tx, classroomId, userKey);
        const pairing = await pairedUser(classroomId, userKey, mode!, tx);
        if (pairing.userId !== seen.userId) return { retry: true as const };
        if (expectUser && pairing.userId !== expectUser) return { refused: 'expired' as const };
        if (pairWith) {
          // The confirm links only a key that pairs with nobody here.
          if (pairing.paired) return { refused: 'refused' as const };
          // Members only: a staff member of this class links too (no STUDENT
          // row is made for one).
          if (
            membersOnly &&
            (await tx.classroomMembership.count({
              where: { classroom_id: classroomId, user_id: pairWith },
            })) === 0
          ) {
            return { refused: 'class_not_open' as const };
          }
          userId = pairWith;
        } else if (await notMember(pairing.userId)) {
          return { refused: 'class_not_open' as const };
        } else if (pairing.userId) {
          userId = pairing.userId;
          pairedHere = pairing.paired;
        } else if (linked) {
          // Classmoji accounts: no account is made by a launch.
          return { refused: 'not_set_up' as const };
        } else {
          const user = await tx.user.create({
            data: { name: claims.name ?? 'Learner', lti_created_at: new Date() },
            select: { id: true },
          });
          await tx.account.create({
            data: { user_id: user.id, provider_id: 'lti', account_id: userKey },
          });
          userId = user.id;
          createdUser = true;
        }
      }

      // The removal block's locks, and the block read inside them. Both are
      // held already for a paired user (re-entrant); a user made just now is
      // in no other transaction, so its lock taken after the key's waits on
      // no one.
      await lockClassroomUser(tx, classroomId, userId);
      if (!test) await lockClassroomUserKey(tx, classroomId, userKey);
      // The staff role first: a staff row removed between the two reads then
      // leaves the block in effect for the block read, which refuses.
      const staff = await userHoldsStaffPowers(userId, tx);
      if (await isBlocked(tx, { classroomId, userId, userKey: test ? undefined : userKey })) {
        return { refused: 'ask_instructor' as const };
      }

      // Each mode's account only: a launch-only account on an LMS-only link
      // (and the test student), a regular account on a Classmoji-accounts one.
      const account = await tx.user.findUnique({
        where: { id: userId },
        select: { lti_created_at: true },
      });
      if (!account || Boolean(account.lti_created_at) === linked) {
        return { refused: 'refused' as const };
      }
      if (staff && !(linked && (pairWith || staffJoin))) {
        return { refused: 'staff_account' as const };
      }

      if (!test) {
        const otherKey = await tx.ltiClassroomIdentity.findFirst({
          where: { classroom_id: classroomId, user_id: userId, user_key: { not: userKey } },
          select: { id: true },
        });
        if (otherKey)
          return { refused: linked ? ('other_identity' as const) : ('refused' as const) };
        if (linked && pairWith) {
          // The confirm: the key's linked account is this user (one per key),
          // and the classroom pairing names them.
          await tx.account.upsert({
            where: {
              provider_id_account_id: { provider_id: 'lti-linked', account_id: userKey },
            },
            create: { user_id: userId, provider_id: 'lti-linked', account_id: userKey },
            update: { user_id: userId },
          });
          await tx.ltiClassroomIdentity.upsert({
            where: { classroom_id_user_key: { classroom_id: classroomId, user_key: userKey } },
            create: { classroom_id: classroomId, user_id: userId, user_key: userKey },
            update: { user_id: userId, undone_at: null, first_launch_at: new Date() },
          });
          // A staff user is linked and goes on as staff: no STUDENT row, no launch session.
          if (staff) return { staffLinked: true as const, userId, link };
        } else if (linked && !pairedHere && !joined) {
          // The key's linked account joins a new classroom only through the Join screen.
          if (!(await isAcceptedStudent(classroomId, userId, tx))) {
            return { refused: 'needs_join' as const };
          }
        }
        const otherCourseUser = await tx.ltiCourseIdentity.findFirst({
          where: {
            course_link_id: link.id,
            OR: [
              { user_key: userKey, user_id: { not: userId } },
              { user_id: userId, user_key: { not: userKey } },
            ],
          },
          select: { id: true },
        });
        if (otherCourseUser) return { refused: 'refused' as const };
        await tx.ltiClassroomIdentity.upsert({
          where: { classroom_id_user_key: { classroom_id: classroomId, user_key: userKey } },
          create: { classroom_id: classroomId, user_id: userId, user_key: userKey },
          update: {},
        });
        const { count } = await tx.ltiCourseIdentity.createMany({
          data: [{ course_link_id: link.id, user_id: userId, user_key: userKey }],
          skipDuplicates: true,
        });
        firstInCourse = count > 0;
      }

      const gitOrgId = link.classroom.git_org_id;
      await lockOrganizationUser(tx, gitOrgId, userId);
      const existing = await tx.classroomMembership.findFirst({
        where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
        select: { id: true, has_accepted_invite: true },
      });
      let membershipId: string | null = null;
      let acceptedNow = false;
      if (!existing) {
        // The launch alone puts them in the class, unless they are in one of
        // this git organization some other way, a pending invite included: that
        // may have brought them into the organization (`enrolledByLaunchAlone`).
        // Not so a class whose students need no git account (its staff do),
        // nor one they own: its creator's rows are made with no git step.
        const otherWay = await tx.classroomMembership.findFirst({
          where: {
            user_id: userId,
            enrolled_by_launch: false,
            NOT: { role: 'STUDENT', classroom: { students_use_git: false } },
            classroom: {
              git_org_id: gitOrgId,
              memberships: { none: { user_id: userId, role: 'OWNER' } },
            },
          },
          select: { id: true },
        });
        const created = await tx.classroomMembership.create({
          data: {
            classroom_id: classroomId,
            user_id: userId,
            role: 'STUDENT',
            has_accepted_invite: true,
            enrolled_by_launch: !otherWay,
            is_test_student: test,
          },
          select: { id: true },
        });
        membershipId = created.id;
      } else if (!existing.has_accepted_invite) {
        await tx.classroomMembership.update({
          where: { id: existing.id },
          data: { has_accepted_invite: true },
        });
        acceptedNow = true;
      }

      const expiresAt = new Date(Date.now() + CONFINED_SESSION_TTL_MS);
      // A staff-powered account's Join: enrolled, and it goes on in its own
      // full session (staff and launch sessions never meet).
      if (staffJoin) {
        return {
          userId,
          sessionId: null,
          expiresAt,
          classroomId,
          membershipId,
          acceptedNow,
          createdUser,
          link,
          staffJoined: true as const,
        };
      }
      // A full session the browser holds for this same user, made outside the
      // link flow, is kept: it opens the class as it is.
      if (linked && keepSessionOf === userId) {
        return {
          userId,
          sessionId: null,
          expiresAt,
          classroomId,
          membershipId,
          acceptedNow,
          createdUser,
          link,
        };
      }
      // A relaunch by the same learner of the same course link, in a browser
      // that holds that learner's live launch session of it: the session is
      // refreshed (the same row, so its frame copies stay; a new token, so
      // the old one stops working; its expiry moved, and its copies' with
      // it, since they carry its expiry). One that got its token moments ago
      // keeps it, and its expiry, so another launch still under way in that
      // browser is not signed out. A test student's session is only ever
      // kept so, never refreshed. Anything else is a new session.
      if (refreshSessions?.length && (!test || claims.actingId)) {
        // This learner's launch sessions of this course link the jar holds
        // (`refreshSessions`), each still under the token the request read.
        const own = {
          user_id: userId,
          lti_classroom_id: classroomId,
          lti_course_link_id: link.id,
          lti_user_key: test ? null : userKey,
          lti_acting_id: test ? claims.actingId : null,
          lti_link_nonce: null,
          lti_source_session_id: null,
          impersonatedBy: null,
          expires_at: { gt: new Date() },
        };
        const held = await tx.session.findMany({
          where: { ...own, OR: refreshSessions.map(({ id, token }) => ({ id, token })) },
          select: { id: true, token: true, expires_at: true },
        });
        const first = refreshSessions
          .map(c => held.find(r => r.id === c.id && r.token === c.token))
          .find(r => r !== undefined);
        // A launch session's expiry moves only with its token, so it says
        // when the token was given.
        const keeps =
          first !== undefined &&
          first.expires_at.getTime() > expiresAt.getTime() - RELAUNCH_KEEP_TOKEN_MS;
        const mine = keeps || !test ? first : undefined;
        // Matched on its token too, a second guard behind the read above
        // (made under the learner's lock): a relaunch that refreshed it
        // first changed it, and this one opens a new session.
        const { count } = mine
          ? await tx.session.updateMany({
              where: { ...own, id: mine.id, token: mine.token },
              data: {
                ...(keeps ? {} : { token, expires_at: expiresAt }),
                ip_address: ip,
                user_agent: userAgent?.slice(0, 500) ?? null,
                lti_whole_class: wholeClass,
              },
            })
          : { count: 0 };
        if (mine && count === 1) {
          if (!keeps) {
            await tx.session.updateMany({
              where: { lti_source_session_id: mine.id },
              data: { expires_at: expiresAt },
            });
          }
          return {
            userId,
            sessionId: mine.id,
            refreshed: true as const,
            token: keeps ? mine.token : token,
            expiresAt: keeps ? mine.expires_at : expiresAt,
            classroomId,
            membershipId,
            acceptedNow,
            createdUser,
            link,
          };
        }
      }
      const sessionId = randomUUID();
      await tx.session.create({
        data: {
          id: sessionId,
          user_id: userId,
          token,
          expires_at: expiresAt,
          ip_address: ip,
          user_agent: userAgent?.slice(0, 500) ?? null,
          lti_classroom_id: classroomId,
          lti_course_link_id: link.id,
          lti_user_key: test ? null : userKey,
          lti_acting_id: test ? claims.actingId : null,
          lti_whole_class: wholeClass,
        },
      });
      return {
        userId,
        sessionId,
        expiresAt,
        classroomId,
        membershipId,
        acceptedNow,
        createdUser,
        link,
      };
    },
    { timeout: 15_000 }
  );
  if ('retry' in outcome) return 'retry';
  if ('refused' in outcome && outcome.refused) return { refused: outcome.refused };
  if (pairWith) {
    // The link: the learner, as their own actor, paired their LMS identity with this account.
    await recordForActor(
      {
        userId: outcome.userId,
        role:
          'staffLinked' in outcome
            ? await highestRoleIn(outcome.link.classroom_id, outcome.userId, db)
            : 'STUDENT',
        tool: 'lti:link',
      },
      {
        classroomId: 'staffLinked' in outcome ? outcome.link.classroom_id : outcome.classroomId,
        resourceType: 'LTI_CONNECTION',
        resourceId: outcome.userId,
        action: 'CREATE',
        data: {
          kind: 'pairing',
          user_id: outcome.userId,
          course_link_id: outcome.link.id,
          staff: 'staffLinked' in outcome,
        },
      }
    );
  }
  if ('staffLinked' in outcome) {
    return {
      userId: outcome.userId,
      sessionId: null,
      token: null,
      expiresAt: new Date(),
      classroomId: outcome.link.classroom_id,
      path: `/student/${encodeURIComponent(outcome.link.classroom.slug)}`,
      staff: { classroomSlug: outcome.link.classroom.slug },
    };
  }

  // The learner is their own actor. A membership made, or turned accepted,
  // is a row; so is every Student View launch, so each staffer behind the
  // test student is named by the platform's act-as field.
  const actor = {
    userId: outcome.userId,
    role: 'STUDENT' as const,
    tool: pairWith ? 'lti:link' : joined ? 'lti:join' : 'lti:launch',
  };
  const via = pairWith ? { via: 'link' } : joined ? { via: 'join' } : {};
  const testData = test ? { test_student: true, acting_id: claims.actingId } : {};
  if (outcome.membershipId) {
    await recordForActor(actor, {
      classroomId: outcome.classroomId,
      resourceType: 'CLASSROOM_MEMBERSHIP',
      resourceId: outcome.userId,
      action: 'CREATE',
      data: {
        course_link_id: outcome.link.id,
        new_account: outcome.createdUser,
        ...via,
        ...testData,
      },
    });
  } else if (outcome.acceptedNow) {
    await recordForActor(actor, {
      classroomId: outcome.classroomId,
      resourceType: 'CLASSROOM_MEMBERSHIP',
      resourceId: outcome.userId,
      action: 'UPDATE',
      data: { course_link_id: outcome.link.id, has_accepted_invite: true, ...via, ...testData },
    });
  } else if (test) {
    await recordForActor(actor, {
      classroomId: outcome.classroomId,
      resourceType: 'CLASSROOM_MEMBERSHIP',
      resourceId: outcome.userId,
      action: 'VIEW',
      data: { course_link_id: outcome.link.id, ...testData },
    });
  }
  const { path, item } = await resolveItem(outcome.link, claims, db);
  const pair = await recordGradeTarget(outcome.userId, outcome.link, claims, item, db);
  // Every launch with a grade target queues its pair: the first posts what is
  // there already, and a page with nothing to tick is complete once opened.
  // The learner is on the LMS gradebook's columns only once a course sync has
  // matched them, so their first launch in the course queues one.
  await Promise.all([
    pair ? queueGradeSync(pair) : null,
    firstInCourse ? queueLaunchCourseSync(outcome.link) : null,
  ]);
  return {
    userId: outcome.userId,
    sessionId: outcome.sessionId,
    ...('refreshed' in outcome && outcome.refreshed ? { refreshed: true as const } : {}),
    token: outcome.sessionId === null ? null : (outcome.token ?? token),
    expiresAt: outcome.expiresAt,
    classroomId: outcome.classroomId,
    path,
    ...('staffJoined' in outcome ? { staff: { classroomSlug: outcome.link.classroom.slug } } : {}),
  };
}

// ─── The grade target ─────────────────────────────────────────────────────────

/**
 * Records where this learner's score for the launched item goes: the launch's
 * resource link and line item (only when the launch granted the AGS score
 * scope and the line item is on the install's API origin), for an item the
 * launch resolved in the classroom. A target that moved (another user, line
 * item, item or course link) forgets what was last sent to it, refused and
 * handled at a deadline. One that did not move forgets only a refusal stored
 * as `gone`: the launch names that line item, so the LMS has it again (Canvas
 * keeps a restored assignment's line item). Answers the pair to queue, or
 * null. A failure here never fails the launch.
 */
async function recordGradeTarget(
  userId: string,
  link: {
    id: string;
    tenant: string;
    install: { api_origin: string | null };
    platform: { api_origin: string; kind: string };
  },
  claims: LaunchClaims,
  item: LaunchItem | null,
  db: Db
): Promise<GradeSyncScope | null> {
  if (!item || !claims.resourceLinkId || !claims.agsLineitem) return null;
  if (!lmsCallOrigin(claims.agsLineitem, link.install, link.platform)) return null;
  const lineitem = claims.agsLineitem;
  const platform = link.platform as unknown as LaunchPlatform;
  const userKey = ltiUserKey(platform, claims.sub, platform.multi_tenant ? link.tenant : null);
  const fields = {
    user_id: userId,
    lms_user_id: claims.sub,
    course_link_id: link.id,
    lineitem_url: lineitem,
    assignment_id: 'assignmentId' in item ? item.assignmentId : null,
    page_id: 'pageId' in item ? item.pageId : null,
  };
  try {
    const where = {
      user_key_resource_link_id: { user_key: userKey, resource_link_id: claims.resourceLinkId },
    };
    const existing = await db.ltiGradeTarget.findUnique({ where });
    if (!existing) {
      await db.ltiGradeTarget.create({
        data: { ...fields, user_key: userKey, resource_link_id: claims.resourceLinkId },
      });
    } else if (
      (Object.keys(fields) as (keyof typeof fields)[]).some(key => existing[key] !== fields[key])
    ) {
      await db.ltiGradeTarget.update({
        where,
        data: {
          ...fields,
          last_score_sent: null,
          last_sent_at: null,
          refused_score: null,
          refused_at: null,
          refused_reason: null,
          deadline_handled_for: null,
          // Now a target of another item: first opened by this launch, which
          // is a page's hand-in time when it has nothing to tick.
          ...(existing.page_id !== fields.page_id ? { created_at: new Date() } : {}),
        },
      });
    } else if (existing.refused_reason === 'gone') {
      await db.ltiGradeTarget.update({
        where,
        data: { refused_score: null, refused_at: null, refused_reason: null },
      });
    }
  } catch (error) {
    reportError(error, { surface: 'lti.grade_target' });
    return null;
  }
  return 'assignmentId' in item
    ? { assignmentId: item.assignmentId, userIds: [userId] }
    : { pageId: item.pageId, userIds: [userId] };
}

// ─── The item a launch opens ──────────────────────────────────────────────────

/** The item a learner launch opened: the assignment or page its path names. */
export type LaunchItem = { assignmentId: string } | { pageId: string };

/** The slides app's origin (`SLIDES_URL`). */
const slidesOrigin = () => new URL(process.env.SLIDES_URL || 'http://localhost:6500').origin;

/**
 * A deck's viewer on the slides app: where a launch or plugin item naming it
 * lands, marked as the launch's own item (`DECK_LAUNCH_ITEM_SEARCH`), so the
 * viewer at the top of the LMS page's frame shows no back arrow.
 */
export const deckLandingUrl = (slideId: string) =>
  `${slidesOrigin()}/${encodeURIComponent(slideId)}${DECK_LAUNCH_ITEM_SEARCH}`;

const DECK_PATH_RE = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `value` is a deck's viewer address (`deckLandingUrl`) and nothing else. */
export function isDeckLanding(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === slidesOrigin() &&
      DECK_PATH_RE.test(url.pathname) &&
      url.search === DECK_LAUNCH_ITEM_SEARCH &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/**
 * The launch names no item (no `page`, `pageId`, `deck`, `assignment` or
 * `quiz_id` custom field): an LMS course navigation link, which opens the
 * whole class. A launch that names an item opens that item, or the class home
 * when the item is not there (`resolveItem`), and is still a single item's.
 */
export function launchNamesNoItem(claims: Pick<LaunchClaims, 'custom'>): boolean {
  const { page, pageId, deck, assignment, quizId } = claims.custom;
  return !page && !pageId && !deck && !assignment && !quizId;
}

/**
 * Where a learner launch lands (`path`): the item named by the launch's custom
 * fields when it is in the bound classroom and open to students, else the
 * class home. A page (`page` slug or `page_id`) comes first, then a deck
 * (`deck` slug: its viewer on the slides app, `deckLandingUrl`), then an
 * assignment (`assignment` slug) or a quiz (`quiz_id`). `item` is the row it
 * opened (the assignment, a quiz's own assignment for a quiz, or the page),
 * null for a deck and the class home: neither has a grade. Only ids of rows
 * resolved in the classroom reach the path; the classroom is the course
 * link's, never `custom`'s.
 */
export async function resolveItem(
  link: { classroom_id: string; classroom: { slug: string } },
  claims: Pick<LaunchClaims, 'custom'>,
  db: Db | Tx = getPrisma()
): Promise<{ path: string; item: LaunchItem | null }> {
  const classroomId = link.classroom_id;
  const base = `/student/${encodeURIComponent(link.classroom.slug)}`;
  const home = { path: base, item: null };
  const { page, pageId, deck, assignment, quizId } = claims.custom;

  if (page || pageId) {
    const row = await db.page.findFirst({
      where: {
        classroom_id: classroomId,
        is_draft: false,
        ...(pageId ? { id: pageId } : { slug: page! }),
      },
      select: { id: true },
    });
    if (row) return { path: `${base}/pages/${row.id}`, item: { pageId: row.id } };
  }
  if (deck) {
    const row = await db.slide.findFirst({
      where: { classroom_id: classroomId, slug: deck, is_draft: false },
      select: { id: true },
    });
    if (row) return { path: deckLandingUrl(row.id), item: null };
  }
  if (!assignment && !quizId) return home;
  const now = new Date();
  const context = { quizzesVisible: await quizzesVisible(classroomId) };
  const include = {
    repository: { select: { is_published: true } },
    form: { select: { status: true } },
  } as const;
  if (assignment) {
    // The slug is nullable and not unique, so a picked item may name the id:
    // only exactly one published match counts.
    const rows = await db.assignment.findMany({
      where: {
        OR: [{ slug: assignment }, { id: assignment }],
        is_published: true,
        module: { classroom_id: classroomId },
      },
      include,
      take: 2,
    });
    const row = rows.length === 1 ? rows[0]! : null;
    if (row && openToStudents(row, now, context)) {
      return {
        path: `${base}/${assignmentSubpath(row)}`,
        item: { assignmentId: row.id },
      };
    }
  }
  if (quizId) {
    const row = await db.assignment.findFirst({
      where: { quiz_id: quizId, module: { classroom_id: classroomId } },
      include,
    });
    if (row && openToStudents(row, now, context)) {
      return { path: `${base}/quizzes/${quizId}`, item: { assignmentId: row.id } };
    }
  }
  return home;
}

const LINK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The name of the class an approved, enabled course link opens (its install
 * approved, and neither it nor the platform switched off), for the plugin
 * item's card (`/lti/embed`: "Open <class> once"); null when `linkId` names no
 * such link. A course link id is unguessable: the plugin's frame
 * holds one because the course's author put it there.
 */
export async function embedClassName(
  linkId: string | null,
  db: Db = getPrisma()
): Promise<string | null> {
  if (!linkId || !LINK_ID_RE.test(linkId)) return null;
  const link = await db.ltiCourseLink.findFirst({
    where: {
      id: linkId,
      approved_at: { not: null },
      disabled_at: null,
      install: { approved_at: { not: null }, disabled_at: null },
      platform: { disabled_at: null },
    },
    select: { classroom: { select: { name: true } } },
  });
  return link?.classroom.name ?? null;
}

/**
 * Where a plugin item sends a confined session of its course link
 * (`/lti/embed`): the page its `page` slug names, or else the deck its `deck`
 * slug names, as an LTI item's would (`resolveItem`), in the session's own
 * classroom; else that classroom's home. The slugs are looked up only in that
 * classroom, and only ids of rows found there reach the answer.
 */
export async function resolveEmbedItem(
  confined: { classroomId: string; classroomSlug: string },
  item: { page: string | null; deck: string | null },
  db: Db | Tx = getPrisma()
): Promise<string> {
  const link = {
    classroom_id: confined.classroomId,
    classroom: { slug: confined.classroomSlug },
  };
  const { path } = await resolveItem(
    link,
    {
      custom: {
        page: item.page,
        deck: item.deck,
        pageId: null,
        assignment: null,
        quizId: null,
      },
    },
    db
  );
  return path;
}

/** Where an assignment opens, under any role's prefix: a quiz's or hand-in's own page, else the assignment's. */
const assignmentSubpath = (row: { id: string; type: string; quiz_id: string | null }): string => {
  if (row.type === 'QUIZ' && row.quiz_id) return `quizzes/${row.quiz_id}`;
  return `${row.type === 'SUBMISSION' ? 'handins' : 'assignments'}/${row.id}`;
};

/** The section of the app each staff role works in. */
const STAFF_SECTIONS = { OWNER: 'admin', TEACHER: 'teacher', ASSISTANT: 'assistant' } as const;

/**
 * The item a staff launch names, as the subpath of a classroom screen
 * (`pages/<id>`, `quizzes/<id>`, `assignments/<id>`), or a deck's viewer
 * (`{ deck }`), or null; in `resolveItem`'s order. Staff see drafts and
 * unpublished work, so nothing here asks whether students can open it yet;
 * the row must still be in the course link's classroom.
 */
async function staffItemSubpath(
  classroomId: string,
  claims: Pick<LaunchClaims, 'custom'>,
  db: Db
): Promise<string | { deck: string } | null> {
  const { page, pageId, deck, assignment, quizId } = claims.custom;
  if (page || pageId) {
    const row = await db.page.findFirst({
      where: { classroom_id: classroomId, ...(pageId ? { id: pageId } : { slug: page! }) },
      select: { id: true },
    });
    if (row) return `pages/${row.id}`;
  }
  if (deck) {
    const row = await db.slide.findFirst({
      where: { classroom_id: classroomId, slug: deck },
      select: { id: true },
    });
    if (row) return { deck: deckLandingUrl(row.id) };
  }
  if (assignment) {
    // As `resolveItem` names one: by slug or by id, only exactly one match.
    const rows = await db.assignment.findMany({
      where: {
        OR: [{ slug: assignment }, { id: assignment }],
        module: { classroom_id: classroomId },
      },
      select: { id: true, type: true, quiz_id: true },
      take: 2,
    });
    const row = rows.length === 1 ? rows[0]! : null;
    if (row) {
      return assignmentSubpath(row);
    }
  }
  if (quizId) {
    const row = await db.quiz.findFirst({
      where: { id: quizId, classroom_id: classroomId },
      select: { id: true },
    });
    if (row) return `quizzes/${row.id}`;
  }
  return null;
}

/**
 * Where a staff launch lands: the one rule for every staff landing, signed in
 * at the launch or after the sign-in it sends a signed-out browser through.
 * `viewer.role` is the caller's highest ACCEPTED role in the course link's
 * classroom (null when they hold none), so a user who is staff and STUDENT
 * there lands the same way every time.
 *
 * - A staff role: the item in that role's own section (a deck: its viewer),
 *   else its dashboard.
 * - STUDENT: the learner's landing (`resolveItem`), under the learner's rules.
 * - No role: the class's student home, whose gate refuses them; nothing is
 *   looked up for them, so no draft or hidden item's id reaches them.
 */
export async function staffLaunchPath(
  link: { classroomId: string; classroomSlug: string },
  claims: Pick<LaunchClaims, 'custom'>,
  viewer: { role: string | null },
  db: Db = getPrisma()
): Promise<string> {
  const slug = encodeURIComponent(link.classroomSlug);
  const { role } = viewer;
  if (role === 'STUDENT') {
    const learnerLink = { classroom_id: link.classroomId, classroom: { slug: link.classroomSlug } };
    return (await resolveItem(learnerLink, claims, db)).path;
  }
  if (role === 'OWNER' || role === 'TEACHER' || role === 'ASSISTANT') {
    const sub = await staffItemSubpath(link.classroomId, claims, db);
    if (sub && typeof sub === 'object') return sub.deck;
    return `/${STAFF_SECTIONS[role]}/${slug}/${sub ?? 'dashboard'}`;
  }
  return `/student/${slug}`;
}

// ─── The confined session, as readers see it ──────────────────────────────────

export interface ConfinedSessionInfo {
  sessionId: string;
  /**
   * The launch session this is: its own id, or for a frame copy the id of the
   * launch session it copies. The same for both, so what is bound to a launch
   * holds in its frame too.
   */
  launchId: string;
  userId: string;
  classroomId: string;
  classroomSlug: string;
  courseLinkId: string;
  userKey: string | null;
  embedded: boolean;
  /** The origins its course link's platform frames Classmoji under (`platformFrameOrigins`). */
  frameOrigins: string[];
  /**
   * Its platform partitions a framed launch's cookies (Canvas: launched in its
   * frame, the session lives only under Canvas's site), so a new tab of ours
   * is signed out and its links to our hosts stay in the frame
   * (`keepOwnLinksInFrame`). A Coursera launch session's cookies are not
   * partitioned: its new tabs keep it, and a plugin frame's partitioned copy
   * of it has the first-party session beside it in a new tab.
   */
  linksStayInFrame: boolean;
  /**
   * The origins its platform takes frame messages from
   * (`platformFrameResizeOrigins`: Canvas's), empty for any other platform. A
   * framed page there fits its frame to the platform's window
   * (`startCanvasFrameFit`).
   */
  frameResizeOrigins: string[];
  /**
   * Its launch named no item (`launchNamesNoItem`: an LMS course navigation
   * link), so the class shows its own navigation in the frame; false for a
   * single item's launch and for a frame copy.
   */
  wholeClass: boolean;
  /** Its user is a launch-only account (else a Classmoji account linked in a Classmoji-accounts classroom). */
  launchOnly: boolean;
}

/**
 * A confined session's live state, or null when it no longer stands: its row
 * gone or expired, its course link, install or platform switched off or
 * unapproved, the classroom unpublished, its user no longer an accepted STUDENT
 * there or named by a removal's block in effect, or its user holding staff powers
 * anywhere (a staff role granted ends it). Its user is a launch-only account,
 * or, in a Classmoji-accounts classroom on a `canvas` platform, the account
 * the session's LMS user still pairs with there (an undo or a report ends it).
 */
export async function liveConfinedSession(
  sessionId: string,
  db: Db | Tx = getPrisma()
): Promise<ConfinedSessionInfo | null> {
  const row = await db.session.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      user_id: true,
      expires_at: true,
      lti_classroom_id: true,
      lti_course_link_id: true,
      lti_user_key: true,
      lti_link_nonce: true,
      lti_source_session_id: true,
      lti_whole_class: true,
      lti_source_session: { select: { expires_at: true } },
      lti_course_link: {
        select: {
          embedded: true,
          approved_at: true,
          disabled_at: true,
          classroom_id: true,
          install: {
            select: { approved_at: true, disabled_at: true, api_origin: true, tenant: true },
          },
          platform: { select: { disabled_at: true, kind: true } },
        },
      },
      lti_classroom: { select: { slug: true, status: true, lti_learner_accounts: true } },
      user: { select: { lti_created_at: true } },
    },
  });
  // A link session (the link screen's sign-in) is never a launch session:
  // only the link flow's own endpoints read it (ltiLink.service.ts).
  if (row?.lti_link_nonce) return null;
  // A frame copy stands only while the launch session it copies does (its
  // row is deleted with the source; an expired source ends it too).
  if (
    row?.lti_source_session_id &&
    (!row.lti_source_session || row.lti_source_session.expires_at <= new Date())
  ) {
    return null;
  }
  if (row?.lti_classroom_id) {
    // The membership removed, or a removal's block in effect (the rule every
    // way in reads, `isBlocked`): it no longer stands.
    const [membership, block] = await Promise.all([
      db.classroomMembership.findFirst({
        where: {
          classroom_id: row.lti_classroom_id,
          user_id: row.user_id,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
        select: { id: true },
      }),
      isBlocked(db, {
        classroomId: row.lti_classroom_id,
        userId: row.user_id,
        userKey: row.lti_user_key ?? undefined,
      }),
    ]);
    if (!membership || block) return null;
  }
  const link = row?.lti_course_link;
  if (
    !row ||
    row.expires_at <= new Date() ||
    !row.lti_classroom_id ||
    !link ||
    !row.lti_classroom ||
    link.classroom_id !== row.lti_classroom_id ||
    !link.approved_at ||
    link.disabled_at ||
    !link.install.approved_at ||
    link.install.disabled_at ||
    link.platform.disabled_at ||
    !canEnterClassroom({ status: row.lti_classroom.status, role: 'STUDENT' })
  ) {
    return null;
  }
  const launchOnly = row.user.lti_created_at !== null;
  if (!launchOnly) {
    // A Classmoji account's launch session stands only while its pairing does.
    if (
      !launchModeHolds(row.lti_classroom.lti_learner_accounts, link.platform.kind) ||
      row.lti_classroom.lti_learner_accounts !== 'classmoji' ||
      !row.lti_user_key
    ) {
      return null;
    }
    const pairing = await db.ltiClassroomIdentity.findFirst({
      where: {
        classroom_id: row.lti_classroom_id,
        user_key: row.lti_user_key,
        user_id: row.user_id,
      },
      select: { id: true },
    });
    if (!pairing) return null;
  }
  if (await userHoldsStaffPowers(row.user_id, db)) return null;
  return {
    sessionId: row.id,
    launchId: row.lti_source_session_id ?? row.id,
    userId: row.user_id,
    classroomId: row.lti_classroom_id,
    classroomSlug: row.lti_classroom.slug,
    courseLinkId: row.lti_course_link_id!,
    userKey: row.lti_user_key,
    embedded: link.embedded,
    frameOrigins: platformFrameOrigins(link.platform, link.install),
    linksStayInFrame: link.platform.kind === 'canvas',
    frameResizeOrigins: platformFrameResizeOrigins(link.platform, link.install),
    wholeClass: row.lti_whole_class,
    launchOnly,
  };
}

/**
 * The token of the Coursera plugin frame's copy of a launch session
 * (`/lti/embed`), made on first use: a session row of its own, never the
 * source's token, with the source's user, classroom, course link, LMS key and
 * act-as field and its expiry, marked with the source's id. One copy per
 * source (a unique column: a later call gets the same copy); it is deleted
 * with the source and stands only while the source does
 * (`liveConfinedSession`). Null when the source no longer stands, or is itself
 * a copy.
 */
export async function frameCopyOf(
  sourceSessionId: string,
  db: Db = getPrisma()
): Promise<string | null> {
  if (!(await liveConfinedSession(sourceSessionId, db))) return null;
  const source = await db.session.findUnique({
    where: { id: sourceSessionId },
    select: {
      id: true,
      user_id: true,
      expires_at: true,
      ip_address: true,
      user_agent: true,
      lti_classroom_id: true,
      lti_course_link_id: true,
      lti_user_key: true,
      lti_acting_id: true,
      lti_source_session_id: true,
    },
  });
  if (!source || source.lti_source_session_id) return null;
  try {
    const copy = await db.session.create({
      data: {
        id: randomUUID(),
        user_id: source.user_id,
        token: randomToken(),
        expires_at: source.expires_at,
        ip_address: source.ip_address,
        user_agent: source.user_agent,
        lti_classroom_id: source.lti_classroom_id,
        lti_course_link_id: source.lti_course_link_id,
        lti_user_key: source.lti_user_key,
        lti_acting_id: source.lti_acting_id,
        lti_source_session_id: source.id,
      },
      select: { token: true },
    });
    return copy.token;
  } catch (error) {
    // The copy is there already (the unique source id: a reload whose frame
    // lost its cookie, or two loads at once), or the source ended meanwhile
    // (its foreign key).
    const code = (error as { code?: unknown }).code;
    if (code !== 'P2002' && code !== 'P2003') throw error;
    // The copy keeps its source's expiry: one made with the expiry a relaunch
    // moved meanwhile takes the source's again here.
    const current = await db.session.findUnique({
      where: { id: source.id },
      select: { expires_at: true },
    });
    if (!current) return null;
    await db.session.updateMany({
      where: { lti_source_session_id: source.id, NOT: { expires_at: current.expires_at } },
      data: { expires_at: current.expires_at },
    });
    const made = await db.session.findUnique({
      where: { lti_source_session_id: source.id },
      select: { token: true },
    });
    return made?.token ?? null;
  }
}

/**
 * Ends one session (a confined session that no longer stands, or one
 * replaced) through `endLaunchSessions`: its row deleted and its user's
 * session epoch bumped, in one statement.
 */
export async function endSessionRow(sessionId: string, db: Db = getPrisma()) {
  await endLaunchSessions({ sessionId }, db);
}

/** Ends a session by its token (a confined session a sign-in or a staff launch replaces). */
export async function endSessionByToken(token: string, db: Db = getPrisma()) {
  await endLaunchSessions({ token }, db);
}
