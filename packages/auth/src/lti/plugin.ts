/**
 * The LTI launch's better-auth endpoints, after `/lti/launch` has verified the
 * id_token and stored a ticket:
 *
 *  - GET  /lti/continue?ticket=   consumes the ticket (its cookie must match)
 *    and follows the launch's branches (`decideLaunch`): a notice, the proof,
 *    the bind screen, a staff launch, "Continue as B?", or the learner's
 *    enrolment and confined session.
 *  - POST /lti/continue-as        signs the current session out and opens the
 *    launch as the learner it names (JSON: `{ state }`).
 *  - POST /lti/bind               binds the course to a classroom the session
 *    owns, waiting for Classmoji approval (JSON: `{ state, classroomId, mode }`).
 *
 * Each screen's state is a row bound to the browser's ticket cookie. These
 * endpoints set their `__Host-` cookies themselves (no Domain), and the
 * confined session's cookies through `setConfinedSessionCookies`: a token
 * cookie with better-auth's attributes but no Max-Age, the `dont_remember`
 * cookie (so no read refreshes it or writes a cookie cache), both
 * `SameSite=None` when Secure, and any `session_data` expired.
 */

import { APIError, createAuthEndpoint } from 'better-auth/api';
import { createSessionStore, expireCookie } from 'better-auth/cookies';
import type { BetterAuthPlugin } from 'better-auth';
import type { GenericEndpointContext } from '@better-auth/core';
import { generateId } from 'better-auth';
import * as z from 'zod';
import getPrisma from '@classmoji/database';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import { launchClaimsFresh, type LaunchClaims } from '@classmoji/services/lti-claims';
import { findClassroomRole } from '../classroomRole.ts';
import { clientIp } from '../clientIp.ts';
import { recordMemberOrNonMemberRefusal, type WebRefusalReason } from '../refusalAudit.ts';
import { isSafeRelativePath } from '../siteReturnToken.ts';
import * as ltiLink from '@classmoji/services/lti-link';
import { reportError } from '@classmoji/utils/error-report';
import {
  studentViewCauseOf,
  withStudentViewNote,
  type StudentViewCause,
} from '@classmoji/utils/lti-notices';
import {
  appendSetCookies,
  frameSessionSetCookies,
  liveFrameSession,
  readsFrameCookie,
  requestConfinedTokens,
  requestSessionTokens,
  requestViewingAs,
} from './confinedHooks.ts';
import { noticePage } from './framePages.ts';
import { frameCheck, openInNewTab, verifiedLaunchFrameOrigins } from './handoff.ts';
import {
  heldBinding,
  isFramedRequest,
  readCookie,
  staleTicketCookies,
  ticketCookies,
  ticketPerson,
  LTI_BINDING_RE,
  LTI_LINK_COOKIE_TTL_S,
  linkCookieAttributes,
  linkCookieName,
  launchSessionCookieAttributes,
} from './cookies.ts';
export { launchSessionCookieAttributes } from './cookies.ts';

// The endpoint paths live in ./paths.ts, which the confined-session hooks
// import too (never this module, which imports them).
import {
  LTI_BIND_PATH,
  LTI_CONTINUE_AS_PATH,
  LTI_CONTINUE_PATH,
  LTI_JOIN_PATH,
  LTI_LINK_CANCEL_PATH,
  LTI_LINK_CONFIRM_PATH,
  LTI_LINK_NAME_PATH,
  LTI_LINK_SEND_PATH,
  LTI_LINK_VERIFY_PATH,
  LTI_STAFF_LANDING_PATH,
  type LTI_STEP_PATHS,
} from './paths.ts';
export {
  LTI_BIND_PATH,
  LTI_CONTINUE_AS_PATH,
  LTI_CONTINUE_PATH,
  LTI_ENDPOINT_PATHS,
  LTI_JOIN_PATH,
  LTI_LINK_CANCEL_PATH,
  LTI_LINK_CONFIRM_PATH,
  LTI_LINK_NAME_PATH,
  LTI_LINK_SEND_PATH,
  LTI_LINK_VERIFY_PATH,
  LTI_STAFF_LANDING_PATH,
} from './paths.ts';

/** The webapp's screens these endpoints send the browser to. */
export const LTI_NOTICE_PATH = '/lti/notice';
export const LTI_BIND_SCREEN_PATH = '/lti/bind';
export const LTI_CONTINUE_AS_SCREEN_PATH = '/lti/continue-as';
export const LTI_LINK_SCREEN_PATH = '/lti/link';
export const LTI_JOIN_SCREEN_PATH = '/lti/join';

type Ctx = GenericEndpointContext;

const notice = (reason: ltiLaunch.NoticeReason) =>
  `${LTI_NOTICE_PATH}?reason=${encodeURIComponent(reason)}`;

/** The binding the browser's ticket cookie holds for the state `stateId` names, or null. */
const bindingOf = (ctx: Ctx, stateId: string | undefined) => heldBinding(ctx.headers, stateId);

/**
 * Why a request to one of the launch steps (`LTI_STEP_PATHS`) goes no further,
 * or null. `expired`: no well-formed state id, or no ticket cookie for it, so no
 * state to read; not counted. Any other request counts against its address (`step_ip`),
 * and past the limit is `busy`. Asked before the step reads its state, so a
 * launch refused as busy keeps it for the next try.
 */
async function stepRefusal(
  ctx: Ctx,
  path: (typeof LTI_STEP_PATHS)[number],
  stateId: string | undefined
): Promise<'expired' | 'busy' | null> {
  if (!stateId || !LTI_BINDING_RE.test(stateId) || !bindingOf(ctx, stateId)) return 'expired';
  const ip = (ctx.headers && clientIp(ctx.headers)) ?? 'unknown';
  if (await ltiLaunch.hitLimit('step_ip', ltiLaunch.ltiHmac('ip', `${path}|${ip}`))) return null;
  console.info('[lti] launch refused: rate_limited');
  return 'busy';
}

interface BrowserSession {
  id: string;
  token: string;
  userId: string;
  confined: boolean;
  viewingAs: boolean;
  /** The platform admin viewing as the user, or null. */
  impersonatedBy: string | null;
  /** Every live launch session the jar's cookies name, each with its token, in cookie order. */
  launches: { id: string; token: string }[];
}

/** Whether the request is read as the LMS frame's session (`readsFrameCookie`). */
const readsFrame = (ctx: Ctx) =>
  readsFrameCookie(ctx.headers, ctx.context.authCookies.sessionToken.name);

/**
 * Whose cookies a request answers to: the frame's (a request inside the LMS
 * page's frame, or one read as the frame session) or the browser's
 * first-party ones. Each is read, ended and written only by its own requests.
 */
const inFrameJar = (ctx: Ctx) => isFramedRequest(ctx.headers) || readsFrame(ctx);

/**
 * The browser's session, read from the database: of the live (unexpired)
 * rows its token cookies name, a full session first, else the first confined
 * one. A link session left from an earlier link screen is ended (a new launch
 * ends it) and never returned. Inside the LMS page's frame only the frame
 * session counts: a first-party cookie sent into the frame belongs to the
 * browser's own sign-in, which the frame never reads or replaces.
 */
async function browserSession(ctx: Ctx): Promise<BrowserSession | null> {
  if (isFramedRequest(ctx.headers) && !readsFrame(ctx)) return null;
  // The session cookie better-auth reads (its one configured name); a
  // request read as the frame session carries that session under it
  // (`frameSessionRule`).
  const tokens = requestSessionTokens(ctx.headers, ctx.context.secret, {
    name: ctx.context.authCookies.sessionToken.name,
  });
  if (tokens.length === 0) return null;
  const rows = await getPrisma().session.findMany({
    where: { token: { in: tokens } },
    select: {
      id: true,
      token: true,
      user_id: true,
      expires_at: true,
      impersonatedBy: true,
      lti_classroom_id: true,
      lti_link_nonce: true,
    },
  });
  const now = new Date();
  const live: typeof rows = [];
  for (const token of tokens) {
    const row = rows.find(r => r.token === token);
    if (!row || row.expires_at <= now) continue;
    if (row.lti_link_nonce) {
      await ltiLaunch.endSessionRow(row.id);
      continue;
    }
    live.push(row);
  }
  const row = live.find(r => r.lti_classroom_id === null) ?? live[0];
  if (!row) return null;
  return {
    id: row.id,
    token: row.token,
    userId: row.user_id,
    confined: row.lti_classroom_id !== null,
    viewingAs: Boolean(row.impersonatedBy),
    impersonatedBy: row.impersonatedBy ?? null,
    launches: live
      .filter(r => r.lti_classroom_id !== null)
      .map(r => ({ id: r.id, token: r.token })),
  };
}

/**
 * Sets a confined session's cookies (`launchSessionCookieAttributes`), with
 * better-auth's Domain (so the pages and slides hosts see them). Inside the
 * LMS page's frame (`framed`), the frame session cookie alone, `Partitioned`
 * when Secure: no first-party session cookie is written. Otherwise the token
 * cookie and `dont_remember`, and every `session_data` chunk expired.
 */
export async function setConfinedSessionCookies(
  ctx: Ctx,
  token: string,
  { framed = false }: { framed?: boolean } = {}
): Promise<void> {
  const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
  if (framed) {
    appendSetCookies(
      ctx as never,
      frameSessionSetCookies(ctx.context.authCookies as never, ctx.context.secret, token)
    );
    return;
  }
  await ctx.setSignedCookie(
    sessionToken.name,
    token,
    ctx.context.secret,
    launchSessionCookieAttributes(sessionToken.attributes as Record<string, unknown>) as never
  );
  await ctx.setSignedCookie(
    dontRememberToken.name,
    'true',
    ctx.context.secret,
    launchSessionCookieAttributes(dontRememberToken.attributes as Record<string, unknown>) as never
  );
  expireCookie(ctx, sessionData);
  const store = createSessionStore(sessionData.name, sessionData.attributes, ctx);
  store.setCookies(store.clean());
}

/**
 * Ends every confined session the request's own jar carries (`inFrameJar`:
 * the live launch session the frame cookie names inside the LMS page's frame,
 * else the first-party token cookies under either name), but the one whose
 * token is `keep`, through `endLaunchSessions` (each row deleted and its
 * user's session epoch moved). The other jar's sessions are never ended here.
 */
async function endRequestConfinedSessions(ctx: Ctx, { keep }: { keep?: string } = {}) {
  if (inFrameJar(ctx)) {
    const { authCookies, secret } = ctx.context;
    const live = await liveFrameSession(ctx.headers, authCookies.sessionToken.name, secret);
    if (live && live.token !== keep) await ltiLaunch.endSessionByToken(live.token);
    return;
  }
  for (const token of await requestConfinedTokens(ctx.headers, ctx.context.secret)) {
    if (token !== keep) await ltiLaunch.endSessionByToken(token);
  }
}

/**
 * Signs the browser out: its full session through better-auth (so its hooks
 * run), every confined session it carries (`endRequestConfinedSessions`) but
 * `keep`, and, with `clearCookies`, its session cookies.
 */
async function endBrowserSession(
  ctx: Ctx,
  session: BrowserSession | null,
  { clearCookies, keep }: { clearCookies: boolean; keep?: string }
) {
  if (session && !session.confined) await ctx.context.internalAdapter.deleteSession(session.token);
  await endRequestConfinedSessions(ctx, { keep });
  if (clearCookies) {
    const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
    expireCookie(ctx, sessionToken);
    expireCookie(ctx, sessionData);
    expireCookie(ctx, dontRememberToken);
  }
}

/**
 * Ends the sessions the browser holds before a new one replaces them (its
 * cookies are overwritten next), all but the launch session `keep` names (a
 * refreshed one). A failure is reported and the open goes on.
 */
async function endReplacedSession(
  ctx: Ctx,
  session: BrowserSession | null,
  { keep }: { keep?: string } = {}
) {
  await endBrowserSession(ctx, session, { clearCookies: false, keep }).catch(error =>
    reportError(error, {
      surface: 'lti.session_end',
      tags: { session_id: session?.id, confined: session?.confined },
    })
  );
}

const noticeOfRefusal = (refused: ltiLaunch.OpenRefusal): ltiLaunch.NoticeReason =>
  refused === 'expired'
    ? 'expired'
    : refused === 'ask_instructor'
      ? 'ask_instructor'
      : refused === 'class_not_open'
        ? 'class_not_open'
        : refused === 'not_set_up'
          ? 'not_set_up'
          : 'refused';

/** A full session the browser holds (not confined, not View as), whose user the launch may keep. */
const fullSessionUser = (current: BrowserSession | null) =>
  current && !current.confined && !current.viewingAs ? current.userId : null;

/**
 * The bind refusals that are refusals of a person: not an owner of the
 * classroom, or a class that is not open. A state conflict (the course bound
 * or the mode set meanwhile, the connection switched off) and crafted input
 * (a mode the screen did not offer) record nothing, and neither does an owner
 * with registration left to do, who finishes it and links again. View as never reaches a
 * bind screen (the launch answers it with its own notice), so a bind posted
 * under View as is refused and records nothing either.
 */
const BIND_REFUSALS_RECORDED = ['not_owner', 'class_not_open'] as const;
type BindRefusalRecorded = Extract<WebRefusalReason, (typeof BIND_REFUSALS_RECORDED)[number]>;
const isRecordedBindRefusal = (reason: string): reason is BindRefusalRecorded =>
  (BIND_REFUSALS_RECORDED as readonly string[]).includes(reason);

/**
 * Records a bind the screen offered for `classroomId` and then refused, for
 * the signed-in caller: their highest accepted role there (the bind's own
 * owner check reads it), or the day's non-member row when they hold none.
 * Only a classroom the bind's state listed, and only for the user the state
 * was issued to: a client-sent id never decides where a row lands, and a
 * browser now signed in (or viewing) as someone else writes none.
 */
async function recordBindRefusal(
  ctx: Ctx,
  current: BrowserSession,
  state: ltiLaunch.BindState,
  classroomId: string,
  reason: BindRefusalRecorded
) {
  if (state.offered[classroomId] === undefined) return;
  if (state.issuedTo !== current.userId) return;
  await recordViewerRefusal(ctx, current, classroomId, 'lti:bind', reason);
}

/**
 * One ACCESS_DENIED row for the browser's user, refused in `classroomId`:
 * under their highest accepted role there, or the classroom's per-day
 * non-member row.
 */
async function recordViewerRefusal(
  ctx: Ctx,
  current: BrowserSession,
  classroomId: string,
  tool: 'lti:bind' | 'lti:launch',
  reason: WebRefusalReason
) {
  if (!ctx.request) return;
  const role = await findClassroomRole({
    userId: current.userId,
    classroomId,
    acceptedOnly: true,
  });
  await recordMemberOrNonMemberRefusal(
    ctx.request,
    {
      userId: current.userId,
      classroom: { id: classroomId },
      role,
      impersonatedBy: current.impersonatedBy,
    },
    { tool, reason }
  );
}

/**
 * Whether a launch may send the browser to `path`: a path on this site, or a
 * deck's viewer on the slides app (`isDeckLanding`).
 */
const landingAllowed = (path: string) =>
  isSafeRelativePath(path, 2048) || ltiLaunch.isDeckLanding(path);

/**
 * A notice for a launch inside the LMS page's frame: the notice page, framed
 * by the verified launch's platform (`verifiedLaunchFrameOrigins`). With no
 * origin to frame it, the notice screen, which no frame shows.
 */
async function noticeInFrame(
  ctx: Ctx,
  reason: ltiLaunch.NoticeReason,
  claims: LaunchClaims
): Promise<Response> {
  const frameSources = await verifiedLaunchFrameOrigins(claims);
  if (frameSources.length === 0) throw ctx.redirect(notice(reason));
  return noticePage({ reason, frameSources });
}

/**
 * Opens a learner launch: enrols them and replaces any session the browser
 * holds with a confined one (`openLaunch`), then sends the browser to the item.
 * In a Classmoji-accounts classroom a full session the browser already holds
 * for the same user is kept as it is (one that does not open the class,
 * `ownSessionOpens`, is asked about first, on the "Continue as" screen).
 */
async function openForBrowser(
  ctx: Ctx,
  claims: LaunchClaims,
  outcome: { linkId: string; test: boolean },
  current: BrowserSession | null,
  extra: { joined?: boolean; expectUser?: string; framed?: boolean; replace?: boolean } = {}
): Promise<string> {
  const opened = await openLaunchForBrowser(ctx, claims, outcome, current, extra);
  return 'notice' in opened ? notice(opened.notice) : opened.path;
}

/** The launch session an open left the browser with, and whose it is. */
type OpenedFor = { id: string; userId: string; classroomId: string };

/**
 * `openForBrowser`'s open: the item's path and the launch session it opened
 * (null when the browser's own full session is kept), or the notice of a
 * refusal.
 */
async function openLaunchForBrowser(
  ctx: Ctx,
  claims: LaunchClaims,
  outcome: { linkId: string; test: boolean },
  current: BrowserSession | null,
  extra: {
    joined?: boolean;
    expectUser?: string;
    framed?: boolean;
    refresh?: boolean;
    /** The browser's full session ends whoever holds it: they agreed on "Continue as". */
    replace?: boolean;
  }
): Promise<{ path: string; session: OpenedFor | null } | { notice: ltiLaunch.NoticeReason }> {
  const token = generateId(32);
  // A launch (`refresh`) may refresh one of the launch sessions the jar holds
  // (a jar with a full session has it replaced): the learner's own of this
  // course link, wherever it sits in the jar.
  const ownLaunches =
    extra.refresh && current?.confined && !current.viewingAs ? current.launches : [];
  const opened = await ltiLaunch.openLaunch(claims, {
    linkId: outcome.linkId,
    test: outcome.test,
    token,
    ip: ctx.headers ? clientIp(ctx.headers) : null,
    userAgent: ctx.headers?.get('user-agent') ?? null,
    joined: extra.joined,
    expectUser: extra.expectUser,
    keepSessionOf: extra.replace ? null : fullSessionUser(current),
    refreshSessions: ownLaunches,
  });
  if ('refused' in opened) {
    console.info(`[lti] open refused: ${opened.refused}`);
    return { notice: noticeOfRefusal(opened.refused) };
  }
  const path = landingAllowed(opened.path) ? opened.path : '/';
  if (opened.sessionId === null) return { path, session: null };
  const session = { id: opened.sessionId, userId: opened.userId, classroomId: opened.classroomId };
  const refreshed = opened.refreshed
    ? ownLaunches.find(launch => launch.id === opened.sessionId)
    : undefined;
  if (refreshed) {
    // The same learner's launch session of this course link, refreshed or
    // kept: every other launch session the jar carries ends, and its cookie
    // is set to the session's token.
    await endReplacedSession(ctx, null, { keep: refreshed.token });
    await setConfinedSessionCookies(ctx, opened.token ?? token, { framed: extra.framed });
    return { path, session };
  }
  // Replaces the sessions of the request's own jar: its full one, and every
  // launch session it carries (each through `endLaunchSessions`).
  await endReplacedSession(ctx, current);
  await setConfinedSessionCookies(ctx, token, { framed: extra.framed });
  return { path, session };
}

/** The staff landing state: what the launch named, read again once the role is known. */
interface StaffLandingState extends Record<string, unknown> {
  classroomId: string;
  classroomSlug: string;
  custom: LaunchClaims['custom'];
  /** The linked account the launch names (Classmoji accounts): only its sign-in lands. */
  userId: string | null;
  /**
   * A linked account with staff powers (Classmoji accounts): what its Join
   * screen needs when it holds no role in the classroom (`linkedStaffLanding`).
   */
  linked?: LinkedLanding;
}

/** What a staff-powered linked account's Join screen needs: the launch, its LMS address left out. */
interface LinkedLanding extends Record<string, unknown> {
  linkId: string;
  claims: LaunchClaims;
  /** The key pairs with the account in this classroom already. */
  paired: boolean;
}

/** A new binding in a ticket cookie of its own, as a launch sets it (the link screen outlives the launch's). */
function newBinding(ctx: Ctx, claims: LaunchClaims): string {
  const binding = ltiLaunch.randomToken(32);
  appendSetCookies(
    ctx as never,
    ticketCookies(ctx.headers, { binding, person: ticketPerson(claims) })
  );
  return binding;
}

/**
 * The address a signed-out staff launch signs in through: the sign-in page,
 * then the landing endpoint, which reads the role once the user is known.
 * Its address carries an opaque state, never an item's id, bound to `binding`
 * (the launch's ticket cookie's).
 */
async function staffSignIn(landing: StaffLandingState, binding: string): Promise<string> {
  const state = await ltiLaunch.storeState(
    'staff-landing',
    landing,
    binding,
    ltiLaunch.STATE_TTL_MS
  );
  const back = `/api/auth${LTI_STAFF_LANDING_PATH}?state=${encodeURIComponent(state)}`;
  return `/?redirect=${encodeURIComponent(back)}`;
}

/**
 * Where a staff launch sends `userId` (signed in, full session): the one rule,
 * `staffLaunchPath`, over their highest accepted role in the classroom.
 */
async function staffLanding(
  link: { classroomId: string; classroomSlug: string },
  claims: Pick<LaunchClaims, 'custom'>,
  userId: string | null
): Promise<string> {
  const role = userId
    ? await findClassroomRole({ userId, classroomId: link.classroomId, acceptedOnly: true })
    : null;
  const path = await ltiLaunch.staffLaunchPath(link, claims, { role });
  return landingAllowed(path) ? path : `/student/${encodeURIComponent(link.classroomSlug)}`;
}

/**
 * Where a linked account with staff powers lands (Classmoji accounts), signed
 * in to its own full session: holding no role in the classroom, the Join
 * screen, which enrols it as a STUDENT the way a learner's Join does and then
 * lands it in that role (a class that takes no newcomers: the notice); else
 * as its role there (`staffLanding`). Never a launch session.
 */
async function linkedStaffLanding(
  link: { classroomId: string; classroomSlug: string },
  linked: LinkedLanding,
  userId: string,
  binding: string
): Promise<string> {
  // No new state from claims past their age (`launchClaimsFresh`).
  if (!launchClaimsFresh(linked.claims)) return notice('expired');
  const offer = await ltiLaunch.staffJoinOffer(link.classroomId, userId);
  if (offer === 'closed') return notice('class_not_open');
  if (offer === null) return staffLanding(link, linked.claims, userId);
  const state = await ltiLaunch.storeState(
    'join',
    {
      claims: linked.claims,
      linkId: linked.linkId,
      userId,
      staff: { paired: linked.paired },
    } satisfies ltiLink.JoinState,
    binding,
    ltiLaunch.STATE_TTL_MS
  );
  return `${LTI_JOIN_SCREEN_PATH}?state=${encodeURIComponent(state)}`;
}

/** Sets (or, with null, clears) the link state's cookie. */
function setLinkCookie(ctx: Ctx, value: string | null) {
  ctx.setCookie(
    linkCookieName(),
    value ?? '',
    linkCookieAttributes(value ? LTI_LINK_COOKIE_TTL_S : 0)
  );
}

/** The session token the browser's cookie names (any session: the link endpoints check it). */
const browserToken = (ctx: Ctx) =>
  ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);

/** The state and nonce the browser's link cookie holds, if any. */
const linkCookieOf = (ctx: Ctx) =>
  ltiLink.parseLinkCookie(readCookie(ctx.headers, linkCookieName()));

/**
 * The link state of a link endpoint's request: the cookie must hold the state
 * the body names, live. Null when it doesn't.
 */
async function linkRequest(ctx: Ctx, stateId: string) {
  const cookie = linkCookieOf(ctx);
  if (!cookie || cookie.stateId !== stateId) return null;
  const state = await ltiLink.readLink(cookie.stateId, cookie.nonce);
  if (!state) return null;
  const token = await browserToken(ctx);
  const userId = await ltiLink.linkSessionUser(token || null, state, cookie.nonce);
  return { ...cookie, state, userId, token: token || null };
}

/**
 * A link endpoint's refusal: its code and message, and `final`. A wrong code
 * is not final: the link stays, and the screen asks again (a code checked
 * counts toward the limits that end it, `too_many_tries`). Nor is a wrong
 * name (the LMS login's email or name, which the screen shows). Every other
 * refusal leaves nothing to retry on that screen and ends the link: the
 * state, its link sessions and its cookie (the learner opens the class from
 * Canvas again). A request naming a state its cookie doesn't hold ends
 * nothing, and clears the cookie only when the cookie's own state is gone.
 */
async function linkRefused(
  ctx: Ctx,
  refused: ltiLink.LinkRefusal,
  link: { stateId: string; nonce: string } | null
) {
  const message = ltiLink.LINK_REFUSAL_MESSAGES[refused];
  if ((refused === 'wrong_code' || refused === 'wrong_name') && link)
    return ctx.json({ refused, message, final: false });
  if (link) {
    await ltiLink.endLink(link.stateId, link.nonce);
    setLinkCookie(ctx, null);
  } else {
    const own = linkCookieOf(ctx);
    if (!own || !(await ltiLink.readLink(own.stateId, own.nonce))) setLinkCookie(ctx, null);
  }
  return ctx.json({ refused, message, final: true });
}

/**
 * A link endpoint's request under View as: refused, and the link it names
 * (when this browser holds it) ends. Null when the browser is not viewing as
 * anyone.
 */
async function refuseViewingAs(ctx: Ctx, stateId: string) {
  if (!(await requestViewingAs(ctx.headers, ctx.context.secret))) return null;
  return linkRefused(ctx, 'viewing_as', await linkRequest(ctx, stateId));
}

/**
 * A link's confirm went through: the link session ended with the state; its
 * cookies and the link cookie go too, and so does any other session the
 * browser holds (a launch session through `endLaunchSessions`), as every open
 * replaces it. A staff user signs in as usual and lands on the launched item
 * as their role (only their own sign-in lands); anyone else gets the confined
 * session and the item. `classesWith`: what opens the classes of the account
 * the proven address was on, said once on the screen.
 */
async function linkOpened(
  ctx: Ctx,
  opened: ltiLaunch.OpenedSession,
  token: string,
  { claims, linkId }: { claims: LaunchClaims; linkId: string },
  classesWith?: ltiLink.LinkState['classesWith']
) {
  setLinkCookie(ctx, null);
  await endReplacedSession(ctx, await browserSession(ctx));
  const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
  if (opened.staff) {
    expireCookie(ctx, sessionToken);
    expireCookie(ctx, sessionData);
    expireCookie(ctx, dontRememberToken);
    const redirect = await staffSignIn(
      {
        classroomId: opened.classroomId,
        classroomSlug: opened.staff.classroomSlug,
        custom: claims.custom,
        userId: opened.userId,
        // The confirm paired the key with this account here.
        linked: { linkId, claims, paired: true },
      },
      newBinding(ctx, claims)
    );
    return ctx.json({ redirect });
  }
  await setConfinedSessionCookies(ctx, token);
  return ctx.json({
    redirect: landingAllowed(opened.path) ? opened.path : '/',
    ...(classesWith ? { classesWith } : {}),
  });
}

/**
 * A Join screen's "This isn't my account" (a learner's Join, and a staff
 * account's when the key does not pair with it here already): the key's link
 * to that account goes (`disownLinkedAccount`), then the launch's branches
 * run again and must lead to the link screen, which starts for this browser.
 * A platform edited since the launch was verified changes nothing.
 */
async function disownAndRelink(
  ctx: Ctx,
  data: ltiLink.JoinState,
  outcome: { userKey: string; classroomId: string }
): Promise<string> {
  const disowned = await ltiLink.disownLinkedAccount({
    userKey: outcome.userKey,
    userId: data.userId,
    classroomId: outcome.classroomId,
    claims: data.claims,
  });
  if (disowned === 'expired') return notice('expired');
  // The key now pairs with no one: the link screen.
  const next = await ltiLaunch.decideLaunch(data.claims, {
    userId: null,
    confined: false,
    viewingAs: false,
  });
  if (next.kind !== 'link') return notice(next.kind === 'notice' ? next.reason : 'expired');
  const started = await ltiLink.startLink(data.claims, next);
  setLinkCookie(ctx, ltiLink.linkCookieValue(started.stateId, started.nonce));
  return `${LTI_LINK_SCREEN_PATH}?state=${encodeURIComponent(started.stateId)}`;
}

/**
 * The Join screen's choice for a linked account with staff powers elsewhere
 * (`linkedStaffLanding`): only in that account's own full session. The
 * launch must still lead to it, holding no role in the classroom. Join adds
 * the STUDENT row as a learner's Join does (`openLaunch` with `staffJoin`:
 * the same audit row, no session) and lands in that role (`staffLanding`);
 * "This isn't my account" removes the key's link to it, as a learner's does,
 * when the key does not pair with it here already.
 */
async function staffJoin(
  ctx: Ctx & { body: { choice: 'join' | 'decline' | 'not_mine' } },
  data: ltiLink.JoinState,
  current: BrowserSession | null
): Promise<string> {
  const full = fullSessionUser(current);
  if (!full) return notice('expired');
  if (full !== data.userId) return notice('signed_in_as_other');
  if (ctx.body.choice === 'decline') return notice('not_joined');
  const outcome = await ltiLaunch.decideLaunch(data.claims, {
    userId: null,
    confined: false,
    viewingAs: false,
  });
  if (
    outcome.kind !== 'staff_powers' ||
    outcome.linkId !== data.linkId ||
    outcome.userId !== data.userId
  ) {
    return notice(outcome.kind === 'notice' ? outcome.reason : 'expired');
  }
  const offer = await ltiLaunch.staffJoinOffer(outcome.classroomId, data.userId);
  if (ctx.body.choice === 'not_mine') {
    if (outcome.paired || data.staff?.paired) return notice('expired');
    return disownAndRelink(ctx, data, outcome);
  }
  // It holds a role there now (joined meanwhile, or invited): it lands as that role.
  if (offer === null) return staffLanding(outcome, data.claims, data.userId);
  if (offer === 'closed') return notice('class_not_open');
  const opened = await ltiLaunch.openLaunch(data.claims, {
    linkId: data.linkId,
    test: false,
    token: generateId(32),
    ip: ctx.headers ? clientIp(ctx.headers) : null,
    userAgent: ctx.headers?.get('user-agent') ?? null,
    joined: true,
    staffJoin: true,
    expectUser: data.userId,
  });
  if ('refused' in opened) {
    console.info(`[lti] staff join refused: ${opened.refused}`);
    return notice(noticeOfRefusal(opened.refused));
  }
  return staffLanding(outcome, data.claims, data.userId);
}

const linkBody = z.object({ state: z.string().max(100) });
/** What was typed for the link's ask (`linkAskFor`). */
const linkAnswer = z.object({
  email: z.string().max(400).optional(),
  name: z.string().max(400).optional(),
});

/**
 * The "Continue as" screen's state: the launch's claims, its LMS address left
 * out (the screen and the open need none), when it comes from the Join
 * screen, the Join it continues, `asked`, whose sign-in the screen asks about
 * (the only one continuing may end), and `own` when that is the learner's own
 * (`ownSessionOpens`).
 */
interface ContinueAsState extends Record<string, unknown> {
  claims: LaunchClaims;
  asked: string;
  join?: { linkId: string; userId: string };
  own?: boolean;
}

/** `addressProof`: who holds an address the create path's code proves (../addressProof.ts). */
export const lti = ({ addressProof }: { addressProof?: ltiLink.LinkAddressProof } = {}) =>
  ({
    id: 'classmoji-lti',
    endpoints: {
      ltiContinue: createAuthEndpoint(
        LTI_CONTINUE_PATH,
        { method: 'GET', query: z.object({ ticket: z.string().max(100).optional() }) },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const binding = bindingOf(ctx, ctx.query.ticket);
          const refused = await stepRefusal(ctx, LTI_CONTINUE_PATH, ctx.query.ticket);
          if (refused) {
            // The frame shows a notice only from the launch's own platform.
            const held =
              refused === 'busy' && isFramedRequest(ctx.headers)
                ? await ltiLaunch.readState<{ claims: LaunchClaims }>(
                    'ticket',
                    ctx.query.ticket,
                    binding,
                    { consume: false }
                  )
                : null;
            if (held) return noticeInFrame(ctx, refused, held.claims);
            throw ctx.redirect(notice(refused));
          }
          const data = await ltiLaunch.readState<{
            claims: LaunchClaims;
            studentView?: StudentViewCause;
          }>('ticket', ctx.query.ticket, binding, { consume: true });
          if (!data || !binding) throw ctx.redirect(notice('expired'));
          const { claims } = data;
          const framed = isFramedRequest(ctx.headers);
          // The first request of an unframed launch that sees the browser's
          // other ticket cookies (its post was cross-site, and they are Lax).
          appendSetCookies(
            ctx as never,
            staleTicketCookies(
              ctx.headers,
              { person: ticketPerson(claims), stateId: ctx.query.ticket },
              { framed }
            )
          );
          const current = await browserSession(ctx);
          const outcome = await ltiLaunch.decideLaunch(claims, {
            userId: current?.userId ?? null,
            confined: current?.confined ?? false,
            viewingAs: current?.viewingAs ?? false,
          });
          // Inside the LMS page's frame, the learner's own launch opens there
          // (a partitioned launch session), and so does a notice no session
          // of the browser could change (`noticeShowsInFrame`). Every other
          // outcome is a screen a frame may not show, or one the browser's
          // own session decides, which the frame cannot see: the frame offers
          // a new tab, which reruns this launch first party.
          if (framed && outcome.kind !== 'open' && !ltiLaunch.noticeShowsInFrame(outcome)) {
            // Student View leaves the test student's launch session in the
            // frame: a staff launch ends it there before the new tab. A
            // framed request reads only the frame's session, so no
            // first-party session is ended here.
            if (
              (outcome.kind === 'staff' || outcome.kind === 'staff_powers') &&
              current?.confined
            ) {
              await endBrowserSession(ctx, current, { clearCookies: true });
            }
            // A Student View's notice the browser's own session could change
            // (an instructor signed in there lands as their staff) names its
            // cause on that landing.
            const studentView =
              claims.roles.testUser && outcome.kind === 'notice'
                ? studentViewCauseOf(outcome.reason)
                : null;
            return openInNewTab(
              { to: 'continue', claims, ...(studentView ? { studentView } : {}) },
              claims
            );
          }
          switch (outcome.kind) {
            case 'notice':
              // A signed-in browser whose own user the class's status refused
              // (the notice names the classroom only then) gets its one row;
              // a confined one is refused by its own read.
              if (outcome.classroomId && current && !current.confined) {
                await recordViewerRefusal(
                  ctx,
                  current,
                  outcome.classroomId,
                  'lti:launch',
                  'class_not_open'
                );
              }
              // `proven` is the notice of a proof that succeeded, not a refusal.
              if (outcome.reason !== 'proven') {
                console.info(`[lti] launch refused: ${outcome.reason}`);
              }
              if (framed) return noticeInFrame(ctx, outcome.reason, claims);
              throw ctx.redirect(notice(outcome.reason));
            case 'bind': {
              const platform = await ltiLaunch.findPlatformById(claims.platformId);
              if (!platform) throw ctx.redirect(notice('not_set_up'));
              const offered = await ltiLaunch.bindOffers(
                outcome.classrooms.map(c => c.id),
                platform.kind
              );
              const state = await ltiLaunch.storeState(
                'bind',
                {
                  issuedTo: current?.userId ?? '',
                  claims,
                  installId: outcome.installId,
                  tenant: outcome.tenant,
                  offered,
                } satisfies ltiLaunch.BindState,
                binding,
                ltiLaunch.STATE_TTL_MS
              );
              throw ctx.redirect(`${LTI_BIND_SCREEN_PATH}?state=${encodeURIComponent(state)}`);
            }
            case 'staff': {
              // Student View leaves the test student's confined session: a
              // staff launch ends every one the browser carries.
              if (current?.confined) await endBrowserSession(ctx, current, { clearCookies: true });
              else await endRequestConfinedSessions(ctx);
              if (current && !current.confined) {
                const landing = await staffLanding(outcome, claims, current.userId);
                // Student View the LMS page's frame could not open lands on
                // the instructor's own page, which says why (the cause the
                // frame's handoff names): a page of this site (a deck's viewer
                // is not), so a deck's launch lands as one naming no deck.
                if (data.studentView && claims.roles.testUser) {
                  const page = ltiLaunch.isDeckLanding(landing)
                    ? await staffLanding(
                        outcome,
                        { custom: { ...claims.custom, deck: null } },
                        current.userId
                      )
                    : landing;
                  throw ctx.redirect(withStudentViewNote(page, data.studentView));
                }
                throw ctx.redirect(landing);
              }
              // Signed out, the role is known only after sign-in: the browser
              // signs in and comes back to the landing endpoint, which applies
              // the same rule.
              throw ctx.redirect(
                await staffSignIn(
                  {
                    classroomId: outcome.classroomId,
                    classroomSlug: outcome.classroomSlug,
                    custom: claims.custom,
                    userId: null,
                  },
                  binding
                )
              );
            }
            case 'continue_as': {
              // The screen and the open need no LMS address: it is not kept.
              const state = await ltiLaunch.storeState(
                'continue-as',
                {
                  claims: { ...claims, email: null },
                  asked: current?.userId ?? '',
                  ...(outcome.own ? { own: true } : {}),
                } satisfies ContinueAsState,
                binding,
                ltiLaunch.STATE_TTL_MS
              );
              throw ctx.redirect(
                `${LTI_CONTINUE_AS_SCREEN_PATH}?state=${encodeURIComponent(state)}`
              );
            }
            case 'open': {
              const opened = await openLaunchForBrowser(ctx, claims, outcome, current, {
                framed,
                refresh: true,
              });
              // Inside the frame, the next request checks the frame session
              // cookie came back before the item opens (`handleLtiFrameCheck`).
              if ('path' in opened && framed && opened.session) {
                return frameCheck({
                  kind: 'session',
                  sessionId: opened.session.id,
                  userId: opened.session.userId,
                  classroomId: opened.session.classroomId,
                  next: opened.path,
                  claims,
                });
              }
              if ('path' in opened) throw ctx.redirect(opened.path);
              if (framed) return noticeInFrame(ctx, opened.notice, claims);
              throw ctx.redirect(notice(opened.notice));
            }
            case 'link': {
              // No account pairs with this LMS user here: the link screen,
              // with its own state and nonce cookie (30 minutes).
              const started = await ltiLink.startLink(claims, outcome);
              setLinkCookie(ctx, ltiLink.linkCookieValue(started.stateId, started.nonce));
              throw ctx.redirect(
                `${LTI_LINK_SCREEN_PATH}?state=${encodeURIComponent(started.stateId)}`
              );
            }
            case 'join': {
              const state = await ltiLaunch.storeState(
                'join',
                { claims, linkId: outcome.linkId, userId: outcome.userId },
                binding,
                ltiLaunch.STATE_TTL_MS
              );
              throw ctx.redirect(`${LTI_JOIN_SCREEN_PATH}?state=${encodeURIComponent(state)}`);
            }
            case 'staff_powers': {
              // Staff never get a launch session: the class opens on the
              // launched item, as their role there, in a full session of the
              // linked user, else after a normal sign-in as that user.
              const full = fullSessionUser(current);
              if (full && full !== outcome.userId) {
                throw ctx.redirect(notice('signed_in_as_other'));
              }
              if (current?.confined) await endBrowserSession(ctx, current, { clearCookies: true });
              else await endRequestConfinedSessions(ctx);
              // Holding no role in the classroom, it is offered the Join screen
              // in that full session (`linkedStaffLanding`).
              const linked: LinkedLanding = {
                linkId: outcome.linkId,
                claims,
                paired: outcome.paired,
              };
              if (full) {
                throw ctx.redirect(
                  await linkedStaffLanding(outcome, linked, outcome.userId, binding)
                );
              }
              throw ctx.redirect(
                await staffSignIn(
                  {
                    classroomId: outcome.classroomId,
                    classroomSlug: outcome.classroomSlug,
                    custom: claims.custom,
                    userId: outcome.userId,
                    linked,
                  },
                  binding
                )
              );
            }
          }
        }
      ),

      ltiStaffLanding: createAuthEndpoint(
        LTI_STAFF_LANDING_PATH,
        { method: 'GET', query: z.object({ state: z.string().max(100).optional() }) },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const refused = await stepRefusal(ctx, LTI_STAFF_LANDING_PATH, ctx.query.state);
          if (refused) throw ctx.redirect(notice(refused));
          const binding = bindingOf(ctx, ctx.query.state);
          const data = await ltiLaunch.readState<StaffLandingState>(
            'staff-landing',
            ctx.query.state,
            binding,
            { consume: true }
          );
          if (!data || !binding) throw ctx.redirect(notice('expired'));
          const current = await browserSession(ctx);
          const userId = current && !current.confined ? current.userId : null;
          // A launch that named its linked account lands only for that account.
          if (data.userId && userId && userId !== data.userId) {
            throw ctx.redirect(notice('signed_in_as_other'));
          }
          // A staff-powered linked account, signed in as itself (not viewed as).
          if (data.linked && data.userId && fullSessionUser(current) === data.userId) {
            throw ctx.redirect(
              await linkedStaffLanding(
                { classroomId: data.classroomId, classroomSlug: data.classroomSlug },
                data.linked,
                data.userId,
                binding
              )
            );
          }
          throw ctx.redirect(
            await staffLanding(
              { classroomId: data.classroomId, classroomSlug: data.classroomSlug },
              { custom: data.custom },
              userId
            )
          );
        }
      ),

      ltiLinkName: createAuthEndpoint(
        LTI_LINK_NAME_PATH,
        {
          method: 'POST',
          body: z.object({
            state: z.string().max(100),
            email: z.string().max(320),
            // The answer, once the link asked (`linkAskFor`).
            typed: linkAnswer.optional(),
          }),
        },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const viewing = await refuseViewingAs(ctx, ctx.body.state);
          if (viewing) return viewing;
          const link = await linkRequest(ctx, ctx.body.state);
          if (!link) return linkRefused(ctx, 'expired', null);
          const result = await ltiLink.confirmIdentity({
            ...link,
            address: ctx.body.email,
            typed: ctx.body.typed,
          });
          if ('refused' in result) return linkRefused(ctx, result.refused, link);
          return ctx.json(result);
        }
      ),

      ltiLinkSend: createAuthEndpoint(
        LTI_LINK_SEND_PATH,
        { method: 'POST', body: linkBody },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const viewing = await refuseViewingAs(ctx, ctx.body.state);
          if (viewing) return viewing;
          const link = await linkRequest(ctx, ctx.body.state);
          if (!link) return linkRefused(ctx, 'expired', null);
          // The sign-in path takes its link session; with none, the create
          // path takes the address the link screen's sign-up typed.
          const result = link.userId
            ? await ltiLink.sendLinkCode({ ...link, userId: link.userId })
            : link.state.typedAddress
              ? await ltiLink.sendCreateCode({ ...link, addressProof })
              : ({ refused: 'not_signed_in' } as const);
          if ('refused' in result) return linkRefused(ctx, result.refused, link);
          return ctx.json({ sent: true as const, maskedAddress: result.maskedAddress });
        }
      ),

      ltiLinkVerify: createAuthEndpoint(
        LTI_LINK_VERIFY_PATH,
        {
          method: 'POST',
          body: z.object({ state: z.string().max(100), code: z.string().max(20) }),
        },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const viewing = await refuseViewingAs(ctx, ctx.body.state);
          if (viewing) return viewing;
          const link = await linkRequest(ctx, ctx.body.state);
          if (!link) return linkRefused(ctx, 'expired', null);
          const ip = ctx.headers ? clientIp(ctx.headers) : null;
          if (!link.userId) {
            if (!link.state.typedAddress) return linkRefused(ctx, 'not_signed_in', link);
            // The create path: the code verifies, finishes and confirms in one step.
            const token = generateId(32);
            const opened = await ltiLink.verifyCreateCode({
              ...link,
              code: ctx.body.code,
              ip,
              token,
              userAgent: ctx.headers?.get('user-agent') ?? null,
              addressProof,
            });
            if ('refused' in opened) return linkRefused(ctx, opened.refused, link);
            return linkOpened(ctx, opened, token, link.state, opened.classesWith);
          }
          const result = await ltiLink.verifyLinkCode({
            ...link,
            userId: link.userId,
            code: ctx.body.code,
            ip,
          });
          if ('refused' in result) return linkRefused(ctx, result.refused, link);
          return ctx.json({ verified: true as const });
        }
      ),

      ltiLinkConfirm: createAuthEndpoint(
        LTI_LINK_CONFIRM_PATH,
        {
          method: 'POST',
          // `typed`: the LMS login's email and name, when the link asks (`linkAskFor`).
          body: linkBody.extend({ typed: linkAnswer.optional() }),
        },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const viewing = await refuseViewingAs(ctx, ctx.body.state);
          if (viewing) return viewing;
          const link = await linkRequest(ctx, ctx.body.state);
          if (!link) return linkRefused(ctx, 'expired', null);
          if (!link.userId) return linkRefused(ctx, 'not_signed_in', link);
          const token = generateId(32);
          const opened = await ltiLink.confirmLink({
            ...link,
            userId: link.userId,
            typed: ctx.body.typed,
            token,
            ip: ctx.headers ? clientIp(ctx.headers) : null,
            userAgent: ctx.headers?.get('user-agent') ?? null,
          });
          if ('refused' in opened) return linkRefused(ctx, opened.refused, link);
          return linkOpened(ctx, opened, token, link.state);
        }
      ),

      // "This isn't me" on the link screen: the link ends as on a final refusal.
      ltiLinkCancel: createAuthEndpoint(
        LTI_LINK_CANCEL_PATH,
        { method: 'POST', body: linkBody },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const viewing = await refuseViewingAs(ctx, ctx.body.state);
          if (viewing) return viewing;
          const link = await linkRequest(ctx, ctx.body.state);
          if (!link) return linkRefused(ctx, 'expired', null);
          await ltiLink.endLink(link.stateId, link.nonce);
          setLinkCookie(ctx, null);
          return ctx.json({ cancelled: true as const });
        }
      ),

      ltiJoin: createAuthEndpoint(
        LTI_JOIN_PATH,
        {
          method: 'POST',
          body: z.object({
            state: z.string().max(100),
            choice: z.enum(['join', 'decline', 'not_mine']),
          }),
        },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const refused = await stepRefusal(ctx, LTI_JOIN_PATH, ctx.body.state);
          if (refused) return ctx.json({ redirect: notice(refused) });
          const binding = bindingOf(ctx, ctx.body.state);
          const data = await ltiLaunch.readState<ltiLink.JoinState>(
            'join',
            ctx.body.state,
            binding,
            { consume: true }
          );
          if (!data || !binding) return ctx.json({ redirect: notice('expired') });
          // A browser any of whose sessions is View as, under either cookie name.
          if (await requestViewingAs(ctx.headers, ctx.context.secret)) {
            return ctx.json({ redirect: notice('viewing_as') });
          }
          // (`requestViewingAs` reads every session cookie `browserSession` can.)
          const current = await browserSession(ctx);
          if (data.staff) return ctx.json({ redirect: await staffJoin(ctx, data, current) });
          if (ctx.body.choice === 'decline') return ctx.json({ redirect: notice('not_joined') });
          // The launch's branches run again: it must still lead to this Join screen.
          const outcome = await ltiLaunch.decideLaunch(data.claims, {
            userId: null,
            confined: false,
            viewingAs: false,
          });
          if (
            outcome.kind !== 'join' ||
            outcome.linkId !== data.linkId ||
            outcome.userId !== data.userId
          ) {
            return ctx.json({
              redirect: notice(outcome.kind === 'notice' ? outcome.reason : 'expired'),
            });
          }
          if (ctx.body.choice === 'not_mine') {
            return ctx.json({ redirect: await disownAndRelink(ctx, data, outcome) });
          }
          // Never a silent swap of a person's own sign-in: a browser with
          // anyone else's full session is asked first, on the "Continue as"
          // screen, which ends it and then joins; so is one holding this
          // account's own when it does not open the class. Another learner's
          // launch session is replaced, as the launch replaces it.
          const own = current?.userId === data.userId;
          if (
            current &&
            !current.confined &&
            (!own || !(await ltiLaunch.ownSessionOpens(outcome.classroomId, data.userId)))
          ) {
            const state = await ltiLaunch.storeState(
              'continue-as',
              {
                claims: { ...data.claims, email: null },
                asked: current.userId,
                join: { linkId: data.linkId, userId: data.userId },
                ...(own ? { own } : {}),
              } satisfies ContinueAsState,
              binding,
              ltiLaunch.STATE_TTL_MS
            );
            return ctx.json({
              redirect: `${LTI_CONTINUE_AS_SCREEN_PATH}?state=${encodeURIComponent(state)}`,
            });
          }
          return ctx.json({
            redirect: await openForBrowser(
              ctx,
              data.claims,
              { linkId: data.linkId, test: false },
              current,
              { joined: true, expectUser: data.userId }
            ),
          });
        }
      ),

      ltiContinueAs: createAuthEndpoint(
        LTI_CONTINUE_AS_PATH,
        { method: 'POST', body: z.object({ state: z.string().max(100) }) },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const refused = await stepRefusal(ctx, LTI_CONTINUE_AS_PATH, ctx.body.state);
          if (refused) return ctx.json({ redirect: notice(refused) });
          const binding = bindingOf(ctx, ctx.body.state);
          const data = await ltiLaunch.readState<ContinueAsState>(
            'continue-as',
            ctx.body.state,
            binding,
            { consume: true }
          );
          if (!data) return ctx.json({ redirect: notice('expired') });
          // A browser any of whose sessions is View as, under either cookie name.
          if (await requestViewingAs(ctx.headers, ctx.context.secret)) {
            return ctx.json({ redirect: notice('viewing_as') });
          }
          // (`requestViewingAs` reads every session cookie `browserSession` can.)
          const current = await browserSession(ctx);
          const full = current && !current.confined ? current : null;
          // Someone else is signed in here than the screen asked about: nobody
          // agreed to end that sign-in.
          if (full && full.userId !== data.asked) return ctx.json({ redirect: notice('expired') });
          // The launch is decided first, so a refusal signs nobody out. `replace`:
          // the sign-in asked about does not open the class, and ends once the
          // launch has opened.
          const signedOut = { userId: null, confined: false, viewingAs: false };
          // From the Join screen: the launch must still lead to that Join.
          if (data.join) {
            const outcome = await ltiLaunch.decideLaunch(data.claims, signedOut);
            if (
              outcome.kind !== 'join' ||
              outcome.linkId !== data.join.linkId ||
              outcome.userId !== data.join.userId
            ) {
              return ctx.json({
                redirect: notice(outcome.kind === 'notice' ? outcome.reason : 'expired'),
              });
            }
            const replace =
              full !== null &&
              (full.userId !== data.join.userId ||
                !(await ltiLaunch.ownSessionOpens(outcome.classroomId, full.userId)));
            return ctx.json({
              redirect: await openForBrowser(
                ctx,
                data.claims,
                { linkId: data.join.linkId, test: false },
                current,
                { joined: true, expectUser: data.join.userId, replace }
              ),
            });
          }
          let outcome = await ltiLaunch.decideLaunch(
            data.claims,
            full ? { userId: full.userId, confined: false, viewingAs: false } : signedOut
          );
          const replace = outcome.kind === 'continue_as';
          if (replace) outcome = await ltiLaunch.decideLaunch(data.claims, signedOut);
          if (outcome.kind === 'open') {
            return ctx.json({
              redirect: await openForBrowser(ctx, data.claims, outcome, current, { replace }),
            });
          }
          if (outcome.kind === 'notice') return ctx.json({ redirect: notice(outcome.reason) });
          return ctx.json({ redirect: notice('expired') });
        }
      ),

      ltiBind: createAuthEndpoint(
        LTI_BIND_PATH,
        {
          method: 'POST',
          body: z.object({
            state: z.string().max(100),
            classroomId: z.string().max(100),
            mode: z.string().max(20),
          }),
        },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const binding = bindingOf(ctx, ctx.body.state);
          const current = await browserSession(ctx);
          // Full sessions only: never a confined session or View as.
          if (!current || current.confined) {
            throw new APIError('UNAUTHORIZED', { message: 'Sign in to Classmoji first.' });
          }
          if (current.viewingAs) {
            throw new APIError('FORBIDDEN', {
              message: "This can't be done while viewing as someone.",
            });
          }
          const state = await ltiLaunch.readState<ltiLaunch.BindState>(
            'bind',
            ctx.body.state,
            binding,
            { consume: false }
          );
          // A screen is its issuer's: anyone else gets it as expired.
          if (!state || !binding || state.issuedTo !== current.userId) {
            return ctx.json({ refused: 'expired' as const });
          }
          const result = await ltiLaunch.bindCourse({
            state,
            classroomId: ctx.body.classroomId,
            mode: ctx.body.mode,
            userId: current.userId,
          });
          if ('refused' in result) {
            if (isRecordedBindRefusal(result.refused)) {
              await recordBindRefusal(ctx, current, state, ctx.body.classroomId, result.refused);
            }
            if (result.refused === 'mode_changed') {
              // The screen is shown again with the mode now in force.
              const platform = await ltiLaunch.findPlatformById(state.claims.platformId);
              const offered = platform
                ? await ltiLaunch.bindOffers(Object.keys(state.offered), platform.kind)
                : {};
              await ltiLaunch.dropState('bind', ctx.body.state);
              const next = await ltiLaunch.storeState(
                'bind',
                { ...state, offered },
                binding,
                ltiLaunch.STATE_TTL_MS
              );
              return ctx.json({ refused: result.refused, state: next });
            }
            return ctx.json({ refused: result.refused });
          }
          await ltiLaunch.dropState('bind', ctx.body.state);
          return ctx.json({ ok: true as const });
        }
      ),
    },
  }) satisfies BetterAuthPlugin;
