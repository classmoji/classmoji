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
import type { LaunchClaims } from '@classmoji/services/lti-claims';
import { findClassroomRole } from '../classroomRole.ts';
import { clientIp } from '../clientIp.ts';
import { recordMemberOrNonMemberRefusal, type WebRefusalReason } from '../refusalAudit.ts';
import { isSafeRelativePath } from '../siteReturnToken.ts';
import * as ltiLink from '@classmoji/services/lti-link';
import { reportError } from '@classmoji/utils/error-report';
import { requestViewingAs } from './confinedHooks.ts';
import { openInNewTab } from './handoff.ts';
import {
  isFramedRequest,
  LTI_TICKET_COOKIE_TTL_S,
  ticketCookieName,
  readCookie,
  LTI_BINDING_RE,
  LTI_LINK_COOKIE_TTL_S,
  linkCookieAttributes,
  linkCookieName,
} from './cookies.ts';

export const LTI_CONTINUE_PATH = '/lti/continue';
export const LTI_CONTINUE_AS_PATH = '/lti/continue-as';
export const LTI_BIND_PATH = '/lti/bind';
/** Where a signed-out staff launch comes back to after sign-in. */
export const LTI_STAFF_LANDING_PATH = '/lti/staff-landing';
export const LTI_LINK_SEND_PATH = '/lti/link/code/send';
export const LTI_LINK_VERIFY_PATH = '/lti/link/code/verify';
export const LTI_LINK_CONFIRM_PATH = '/lti/link/confirm';
export const LTI_JOIN_PATH = '/lti/join';
/**
 * The LTI endpoints: a confined session, and a link session, may reach them
 * (BEFORE_HOOK_RULES); each checks the session it takes itself.
 */
export const LTI_ENDPOINT_PATHS: ReadonlySet<string> = new Set([
  LTI_CONTINUE_PATH,
  LTI_CONTINUE_AS_PATH,
  LTI_BIND_PATH,
  LTI_LINK_SEND_PATH,
  LTI_LINK_VERIFY_PATH,
  LTI_LINK_CONFIRM_PATH,
  LTI_JOIN_PATH,
]);

/** The webapp's screens these endpoints send the browser to. */
export const LTI_NOTICE_PATH = '/lti/notice';
export const LTI_BIND_SCREEN_PATH = '/lti/bind';
export const LTI_CONTINUE_AS_SCREEN_PATH = '/lti/continue-as';
export const LTI_LINK_SCREEN_PATH = '/lti/link';
export const LTI_JOIN_SCREEN_PATH = '/lti/join';

type Ctx = GenericEndpointContext;

const notice = (reason: ltiLaunch.NoticeReason) =>
  `${LTI_NOTICE_PATH}?reason=${encodeURIComponent(reason)}`;

/** The browser's ticket cookie value (the binding every LTI state is tied to). */
function bindingOf(ctx: Ctx): string | null {
  const value = readCookie(ctx.headers, ticketCookieName());
  return value && LTI_BINDING_RE.test(value) ? value : null;
}

interface BrowserSession {
  id: string;
  token: string;
  userId: string;
  confined: boolean;
  viewingAs: boolean;
  /** The platform admin viewing as the user, or null. */
  impersonatedBy: string | null;
}

/** The session row the browser's token cookie names (live, unexpired), read from the database. */
async function browserSession(ctx: Ctx): Promise<BrowserSession | null> {
  const token = await ctx.getSignedCookie(
    ctx.context.authCookies.sessionToken.name,
    ctx.context.secret
  );
  if (!token) return null;
  const row = await getPrisma().session.findUnique({
    where: { token },
    select: {
      id: true,
      user_id: true,
      expires_at: true,
      impersonatedBy: true,
      lti_classroom_id: true,
      lti_link_nonce: true,
    },
  });
  if (!row || row.expires_at <= new Date()) return null;
  // A link session left from an earlier link screen: a new launch ends it.
  if (row.lti_link_nonce) {
    await ltiLaunch.endSessionRow(row.id);
    return null;
  }
  return {
    id: row.id,
    token,
    userId: row.user_id,
    confined: row.lti_classroom_id !== null,
    viewingAs: Boolean(row.impersonatedBy),
    impersonatedBy: row.impersonatedBy ?? null,
  };
}

/**
 * A launch session's cookie attributes, from better-auth's own (its
 * cross-subdomain Domain kept): no Max-Age, and `SameSite=None` whenever they
 * are Secure, so the session reaches Classmoji framed inside the LMS page. A
 * plain-http local webapp keeps better-auth's Lax: browsers refuse
 * `SameSite=None` without Secure. A launch inside the LMS page's frame
 * (`partitioned`) adds `Partitioned`, so the session lives only under the
 * LMS's site; a new-tab launch's is unpartitioned. Every other session keeps
 * better-auth's attributes as they are.
 */
export function launchSessionCookieAttributes(
  attributes: Record<string, unknown>,
  { partitioned = false }: { partitioned?: boolean } = {}
): Record<string, unknown> {
  const { maxAge: _maxAge, partitioned: _partitioned, ...rest } = attributes;
  if (!rest.secure) return rest;
  return { ...rest, sameSite: 'none', ...(partitioned ? { partitioned: true } : {}) };
}

/**
 * Sets a confined session's cookies (`launchSessionCookieAttributes`): the
 * token cookie and `dont_remember`, with better-auth's Domain (so the pages
 * and slides hosts see them), partitioned for a launch inside the LMS page's
 * frame; every `session_data` chunk expired.
 */
export async function setConfinedSessionCookies(
  ctx: Ctx,
  token: string,
  mode: { partitioned?: boolean } = {}
): Promise<void> {
  const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
  await ctx.setSignedCookie(
    sessionToken.name,
    token,
    ctx.context.secret,
    launchSessionCookieAttributes(sessionToken.attributes as Record<string, unknown>, mode) as never
  );
  await ctx.setSignedCookie(
    dontRememberToken.name,
    'true',
    ctx.context.secret,
    launchSessionCookieAttributes(
      dontRememberToken.attributes as Record<string, unknown>,
      mode
    ) as never
  );
  expireCookie(ctx, sessionData);
  const store = createSessionStore(sessionData.name, sessionData.attributes, ctx);
  store.setCookies(store.clean());
}

/** Signs the browser's session out: its row (through better-auth, so its hooks run) and its cookies. */
async function endBrowserSession(
  ctx: Ctx,
  session: BrowserSession,
  { clearCookies }: { clearCookies: boolean }
) {
  // A confined session ends as every launch session does (`endLaunchSessions`:
  // its row deleted and its user's session epoch moved); any other through
  // better-auth, so its hooks run.
  if (session.confined) await ltiLaunch.endSessionByToken(session.token);
  else await ctx.context.internalAdapter.deleteSession(session.token);
  if (clearCookies) {
    const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
    expireCookie(ctx, sessionToken);
    expireCookie(ctx, sessionData);
    expireCookie(ctx, dontRememberToken);
  }
}

/**
 * Ends the session the browser holds before a new one replaces it (its
 * cookies are overwritten next). A failure is reported and the open goes on.
 */
async function endReplacedSession(ctx: Ctx, session: BrowserSession) {
  await endBrowserSession(ctx, session, { clearCookies: false }).catch(error =>
    reportError(error, {
      surface: 'lti.session_end',
      tags: { session_id: session.id, confined: session.confined },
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
 * (a mode the screen did not offer) record nothing. View as never reaches a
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
 * Opens a learner launch: enrols them and replaces any session the browser
 * holds with a confined one (`openLaunch`), then sends the browser to the item.
 * In a Classmoji-accounts classroom a full session the browser already holds
 * for the same user is kept as it is.
 */
async function openForBrowser(
  ctx: Ctx,
  claims: LaunchClaims,
  outcome: { linkId: string; test: boolean },
  current: BrowserSession | null,
  extra: { joined?: boolean; partitioned?: boolean } = {}
): Promise<string> {
  const token = generateId(32);
  const opened = await ltiLaunch.openLaunch(claims, {
    linkId: outcome.linkId,
    test: outcome.test,
    token,
    ip: ctx.headers ? clientIp(ctx.headers) : null,
    userAgent: ctx.headers?.get('user-agent') ?? null,
    joined: extra.joined,
    keepSessionOf: fullSessionUser(current),
  });
  if ('refused' in opened) {
    console.info(`[lti] open refused: ${opened.refused}`);
    return notice(noticeOfRefusal(opened.refused));
  }
  const path = landingAllowed(opened.path) ? opened.path : '/';
  if (opened.sessionId === null) return path;
  // Replaces the browser's session (a launch session through
  // `endLaunchSessions`).
  if (current) await endReplacedSession(ctx, current);
  await setConfinedSessionCookies(ctx, token, { partitioned: extra.partitioned });
  return path;
}

/** The staff landing state: what the launch named, read again once the role is known. */
interface StaffLandingState extends Record<string, unknown> {
  classroomId: string;
  classroomSlug: string;
  custom: LaunchClaims['custom'];
  /** The linked account the launch names (Classmoji accounts): only its sign-in lands. */
  userId: string | null;
}

/**
 * The address a signed-out staff launch signs in through: the sign-in page,
 * then the landing endpoint, which reads the role once the user is known.
 * Its address carries an opaque state, never an item's id. The state is bound
 * to the browser's ticket cookie; a browser holding none (the link screen
 * outlives it) gets a new binding.
 */
async function staffSignIn(ctx: Ctx, landing: StaffLandingState): Promise<string> {
  let binding = bindingOf(ctx);
  if (!binding) {
    binding = ltiLaunch.randomToken(32);
    // The ticket cookie's own attributes (Lax, no Domain), as the launch sets it.
    ctx.setCookie(ticketCookieName(), binding, linkCookieAttributes(LTI_TICKET_COOKIE_TTL_S));
  }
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
 * counts toward the limits that end it, `too_many_tries`). Every other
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
  if (refused === 'wrong_code' && link) return ctx.json({ refused, message, final: false });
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
 * session and the item.
 */
async function linkOpened(
  ctx: Ctx,
  opened: ltiLaunch.OpenedSession,
  token: string,
  claims: Pick<LaunchClaims, 'custom'>
) {
  setLinkCookie(ctx, null);
  const current = await browserSession(ctx);
  if (current) await endReplacedSession(ctx, current);
  const { sessionToken, sessionData, dontRememberToken } = ctx.context.authCookies;
  if (opened.staff) {
    expireCookie(ctx, sessionToken);
    expireCookie(ctx, sessionData);
    expireCookie(ctx, dontRememberToken);
    const redirect = await staffSignIn(ctx, {
      classroomId: opened.classroomId,
      classroomSlug: opened.staff.classroomSlug,
      custom: claims.custom,
      userId: opened.userId,
    });
    return ctx.json({ redirect });
  }
  await setConfinedSessionCookies(ctx, token);
  return ctx.json({
    redirect: landingAllowed(opened.path) ? opened.path : '/',
  });
}

const linkBody = z.object({ state: z.string().max(100) });

/**
 * The "Continue as" screen's state: the launch's claims, its LMS address left
 * out (the screen and the open need none), and, when it comes from the Join
 * screen, the Join it continues.
 */
interface ContinueAsState extends Record<string, unknown> {
  claims: LaunchClaims;
  join?: { linkId: string; userId: string };
}

export const lti = () =>
  ({
    id: 'classmoji-lti',
    endpoints: {
      ltiContinue: createAuthEndpoint(
        LTI_CONTINUE_PATH,
        { method: 'GET', query: z.object({ ticket: z.string().max(100).optional() }) },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const binding = bindingOf(ctx);
          const data = await ltiLaunch.readState<{ claims: LaunchClaims }>(
            'ticket',
            ctx.query.ticket,
            binding,
            { consume: true }
          );
          if (!data || !binding) throw ctx.redirect(notice('expired'));
          const { claims } = data;
          const current = await browserSession(ctx);
          const outcome = await ltiLaunch.decideLaunch(claims, {
            userId: current?.userId ?? null,
            confined: current?.confined ?? false,
            viewingAs: current?.viewingAs ?? false,
          });
          // Inside the LMS page's frame only the learner's own launch opens
          // (a partitioned launch session). Every other outcome is a screen
          // a frame may not show, or a sign-in the frame cannot see: the
          // frame offers a new tab, which reruns this launch first party.
          const framed = isFramedRequest(ctx.headers);
          if (framed && outcome.kind !== 'open') {
            return openInNewTab({ to: 'continue', claims }, claims);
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
              // Student View leaves the test student's confined session: a staff launch ends it.
              if (current?.confined) await endBrowserSession(ctx, current, { clearCookies: true });
              if (current && !current.confined) {
                throw ctx.redirect(await staffLanding(outcome, claims, current.userId));
              }
              // Signed out, the role is known only after sign-in: the browser
              // signs in and comes back to the landing endpoint, which applies
              // the same rule.
              throw ctx.redirect(
                await staffSignIn(ctx, {
                  classroomId: outcome.classroomId,
                  classroomSlug: outcome.classroomSlug,
                  custom: claims.custom,
                  userId: null,
                })
              );
            }
            case 'continue_as': {
              // The screen and the open need no LMS address: it is not kept.
              const state = await ltiLaunch.storeState(
                'continue-as',
                { claims: { ...claims, email: null } } satisfies ContinueAsState,
                binding,
                ltiLaunch.STATE_TTL_MS
              );
              throw ctx.redirect(
                `${LTI_CONTINUE_AS_SCREEN_PATH}?state=${encodeURIComponent(state)}`
              );
            }
            case 'open':
              throw ctx.redirect(
                await openForBrowser(ctx, claims, outcome, current, { partitioned: framed })
              );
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
              if (full === outcome.userId) {
                throw ctx.redirect(await staffLanding(outcome, claims, outcome.userId));
              }
              if (full) throw ctx.redirect(notice('signed_in_as_other'));
              if (current?.confined) await endBrowserSession(ctx, current, { clearCookies: true });
              throw ctx.redirect(
                await staffSignIn(ctx, {
                  classroomId: outcome.classroomId,
                  classroomSlug: outcome.classroomSlug,
                  custom: claims.custom,
                  userId: outcome.userId,
                })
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
          const data = await ltiLaunch.readState<StaffLandingState>(
            'staff-landing',
            ctx.query.state,
            bindingOf(ctx),
            { consume: true }
          );
          if (!data) throw ctx.redirect(notice('expired'));
          const current = await browserSession(ctx);
          const userId = current && !current.confined ? current.userId : null;
          // A launch that named its linked account lands only for that account.
          if (data.userId && userId && userId !== data.userId) {
            throw ctx.redirect(notice('signed_in_as_other'));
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
              ? await ltiLink.sendCreateCode(link)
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
            });
            if ('refused' in opened) return linkRefused(ctx, opened.refused, link);
            return linkOpened(ctx, opened, token, link.state.claims);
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
        { method: 'POST', body: linkBody },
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
            token,
            ip: ctx.headers ? clientIp(ctx.headers) : null,
            userAgent: ctx.headers?.get('user-agent') ?? null,
          });
          if ('refused' in opened) return linkRefused(ctx, opened.refused, link);
          return linkOpened(ctx, opened, token, link.state.claims);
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
          const binding = bindingOf(ctx);
          const data = await ltiLaunch.readState<ltiLink.JoinState>(
            'join',
            ctx.body.state,
            binding,
            { consume: true }
          );
          if (!data || !binding) return ctx.json({ redirect: notice('expired') });
          const current = await browserSession(ctx);
          if (current?.viewingAs) return ctx.json({ redirect: notice('viewing_as') });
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
            const disowned = await ltiLink.disownLinkedAccount({
              userKey: outcome.userKey,
              userId: data.userId,
              classroomId: outcome.classroomId,
              claims: data.claims,
            });
            // The platform was edited since the launch was verified: nothing changed.
            if (disowned === 'expired') return ctx.json({ redirect: notice('expired') });
            // The key now pairs with no one: the link screen.
            const next = await ltiLaunch.decideLaunch(data.claims, {
              userId: null,
              confined: false,
              viewingAs: false,
            });
            if (next.kind !== 'link') {
              return ctx.json({
                redirect: notice(next.kind === 'notice' ? next.reason : 'expired'),
              });
            }
            const started = await ltiLink.startLink(data.claims, next);
            setLinkCookie(ctx, ltiLink.linkCookieValue(started.stateId, started.nonce));
            return ctx.json({
              redirect: `${LTI_LINK_SCREEN_PATH}?state=${encodeURIComponent(started.stateId)}`,
            });
          }
          // Never a silent swap: a browser holding anyone else's session (a
          // full one or another learner's launch session) is asked first, on
          // the "Continue as" screen, which ends it and then joins.
          if (current && current.userId !== data.userId) {
            const state = await ltiLaunch.storeState(
              'continue-as',
              {
                claims: { ...data.claims, email: null },
                join: { linkId: data.linkId, userId: data.userId },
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
              { joined: true }
            ),
          });
        }
      ),

      ltiContinueAs: createAuthEndpoint(
        LTI_CONTINUE_AS_PATH,
        { method: 'POST', body: z.object({ state: z.string().max(100) }) },
        async ctx => {
          ctx.setHeader('cache-control', 'no-store');
          const binding = bindingOf(ctx);
          const data = await ltiLaunch.readState<ContinueAsState>(
            'continue-as',
            ctx.body.state,
            binding,
            { consume: true }
          );
          if (!data) return ctx.json({ redirect: notice('expired') });
          const current = await browserSession(ctx);
          if (current?.viewingAs) return ctx.json({ redirect: notice('viewing_as') });
          // Continuing signs the current session out, then follows the launch signed out.
          if (current) await endBrowserSession(ctx, current, { clearCookies: true });
          const outcome = await ltiLaunch.decideLaunch(data.claims, {
            userId: null,
            confined: false,
            viewingAs: false,
          });
          // From the Join screen: the launch must still lead to that Join.
          if (data.join) {
            if (
              outcome.kind !== 'join' ||
              outcome.linkId !== data.join.linkId ||
              outcome.userId !== data.join.userId
            ) {
              return ctx.json({
                redirect: notice(outcome.kind === 'notice' ? outcome.reason : 'expired'),
              });
            }
            return ctx.json({
              redirect: await openForBrowser(
                ctx,
                data.claims,
                { linkId: data.join.linkId, test: false },
                null,
                { joined: true }
              ),
            });
          }
          if (outcome.kind === 'open') {
            return ctx.json({ redirect: await openForBrowser(ctx, data.claims, outcome, null) });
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
          const binding = bindingOf(ctx);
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
              const offered = await ltiLaunch.bindOffers(
                Object.keys(state.offered),
                platform?.kind ?? 'other'
              );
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
