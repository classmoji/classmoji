/**
 * The new-tab rerun of a launch reached inside the LMS page's frame that needs
 * a screen a frame may not show (sign-in, bind, "Continue as", linking, Join,
 * deep linking), or a notice the browser's own session could change
 * (`noticeShowsInFrame`). Any other notice shows inside the frame.
 *
 * The frame's cookies are partitioned under the LMS's site, so a new tab sees
 * none of them. The frame is answered with `openTabPage`: a form whose body
 * holds a single-use handoff (`<id>.<binding>`, a state row holding the
 * verified launch, 10 minutes), posted to `/lti/resume` in a new top-level
 * tab. The handoff is never put in a URL. `/lti/resume` takes it only from a
 * page of this site (a same-origin post, or one whose Origin is this site's:
 * Safari sends the new tab a framed page opens as cross-site), so another site
 * cannot make a browser redeem its own handoff (a login CSRF); it stores a new ticket or
 * deep-link state bound to a fresh first-party ticket cookie and goes on as
 * a launch opened in a tab would.
 */

import * as ltiLaunch from '@classmoji/services/lti-launch';
import type { LaunchClaims } from '@classmoji/services/lti-claims';
import type { DeepLinkState } from '@classmoji/services/lti-deep-link';
import { platformFrameOrigins } from '@classmoji/utils/lti-frame';
import type { StudentViewCause } from '@classmoji/utils/lti-notices';
import { LTI_BINDING_RE, ticketPerson } from './cookies.ts';
import { frameCheckPage, openTabPage } from './framePages.ts';

/**
 * What a handoff reruns: a launch's continue step, or the deep-linking picker.
 * A Student View's continue step carries why it left the frame
 * (`studentView`), which the instructor's own landing in the tab names.
 */
export type HandoffData =
  | { to: 'continue'; claims: LaunchClaims; studentView?: StudentViewCause }
  | { to: 'deep-link'; state: DeepLinkState };

/** Whose launch a handoff reruns (`ticketPerson`). */
export const handoffPerson = (data: HandoffData): string =>
  data.to === 'continue' ? ticketPerson(data.claims) : data.state.person;

/** A handoff as the open-tab page carries it. */
export const HANDOFF_RE = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/;

/** Stores a handoff and answers its bearer value (`<id>.<binding>`). */
export async function mintHandoff(data: HandoffData): Promise<string> {
  const binding = ltiLaunch.randomToken(32);
  const id = await ltiLaunch.storeState('handoff', data, binding, ltiLaunch.STATE_TTL_MS);
  return `${id}.${binding}`;
}

/** Consumes a handoff (single use), or null. */
export async function takeHandoff(value: string | null): Promise<HandoffData | null> {
  if (!value || !HANDOFF_RE.test(value)) return null;
  const [id, binding] = value.split('.') as [string, string];
  if (!LTI_BINDING_RE.test(binding)) return null;
  const data = await ltiLaunch.readState<HandoffData>('handoff', id, binding, { consume: true });
  if (!data || (data.to !== 'continue' && data.to !== 'deep-link')) return null;
  return data;
}

/** What the open-tab page's frame list is read from: a verified launch's own claims. */
export type FrameClaims = Pick<
  LaunchClaims,
  'platformId' | 'clientId' | 'deploymentId' | 'returnHost'
>;

/**
 * The origins that may frame the open-tab page of a verified launch: its own
 * platform's (`platformFrameOrigins`). On Canvas, the origin its proven
 * install pins; for an install not proven yet, the host of the launch's
 * signed return URL. A platform or proven install that is switched off frames
 * nothing.
 */
export async function verifiedLaunchFrameOrigins(claims: FrameClaims): Promise<string[]> {
  const platform = await ltiLaunch.findPlatformById(claims.platformId);
  if (!platform || platform.disabled_at) return [];
  const { proven } = await ltiLaunch.installsFor(claims);
  if (proven) return proven.disabled_at ? [] : platformFrameOrigins(platform, proven);
  return platformFrameOrigins(platform, { api_origin: null, tenant: claims.returnHost });
}

/**
 * The frame's answer for a launch that continues in a new tab; `finish` (a
 * deep linking request's frame state id) adds the frame's "Finish".
 */
export async function openInNewTab(
  data: HandoffData,
  claims: FrameClaims,
  { finish }: { finish?: string } = {}
): Promise<Response> {
  const [handoff, frameSources] = await Promise.all([
    mintHandoff(data),
    verifiedLaunchFrameOrigins(claims),
  ]);
  return openTabPage({
    handoff,
    frameSources,
    ...(finish ? { finish, finishFrame: signFrameClaims(claims) } : {}),
  });
}

/**
 * A frame check (`frameCheckPage`): what a launch step inside the LMS page's
 * frame goes on to once the cookie it has just set comes back (`next`), and
 * the launch to offer in a new tab when it does not.
 *  - `ticket`: the launch's ticket cookie (`ticketId` the ticket it binds);
 *  - `session`: the frame session cookie, naming the launch session
 *    `sessionId` (ended when it does not come back) or another launch session
 *    of the same user in the same class (`userId`, `classroomId`), with the
 *    same person acting in a Student View, which a launch of theirs at the
 *    same moment set.
 */
export type FrameCheck = { next: string; claims: LaunchClaims } & (
  | { kind: 'ticket'; ticketId: string }
  | { kind: 'session'; sessionId: string; userId?: string; classroomId?: string }
);

/** A check (`<id>.<binding>`) as the frame check page carries it. */
export const FRAME_CHECK_RE = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/;

/**
 * A frame check already taken: where its first use went on to (`next`, when
 * the cookie came back, else null). A later post of the check (a click on the
 * page's button while it posts itself) is answered from it.
 */
export type UsedFrameCheck = { used: true; next: string | null };

/**
 * The launch's frame claims, signed (`signValue`), for the frame check form
 * to carry beside the check: a post of a check that is used or gone is
 * answered inside that launch's frame (`readFrameClaims`).
 */
export function signFrameClaims(claims: FrameClaims): string {
  return ltiLaunch.signValue({
    kind: 'frame-claims',
    platformId: claims.platformId,
    clientId: claims.clientId,
    deploymentId: claims.deploymentId,
    returnHost: claims.returnHost,
  });
}

/** The frame claims `signFrameClaims` signed, or null. */
export function readFrameClaims(value: string | null): FrameClaims | null {
  const payload = ltiLaunch.readSignedValue(value);
  if (!payload || payload.kind !== 'frame-claims') return null;
  const { platformId, clientId, deploymentId, returnHost } = payload;
  if (typeof platformId !== 'string' || typeof clientId !== 'string') return null;
  if (typeof deploymentId !== 'string') return null;
  if (returnHost !== null && typeof returnHost !== 'string') return null;
  return { platformId, clientId, deploymentId, returnHost };
}

/**
 * The `form-action` of the frame check page going on to `next`: this site,
 * and for a deck's viewer (`isDeckLanding`) the slides app too, since the
 * check answers a redirect there and browsers hold a form's redirects to it.
 */
export function frameCheckFormAction(next: string): string {
  return ltiLaunch.isDeckLanding(next) ? `'self' ${new URL(next).origin}` : "'self'";
}

/**
 * The frame's answer for a launch step that has just set a partitioned cookie
 * there: the frame check page, framed by the verified launch's platform,
 * carrying a single-use check (a state row, two minutes, bound to a random
 * value the page body holds, never a URL).
 */
export async function frameCheck(data: FrameCheck): Promise<Response> {
  const binding = ltiLaunch.randomToken(32);
  const [id, frameSources] = await Promise.all([
    ltiLaunch.storeState('frame-check', data, binding, ltiLaunch.TICKET_TTL_MS),
    verifiedLaunchFrameOrigins(data.claims),
  ]);
  return frameCheckPage({
    check: `${id}.${binding}`,
    frame: signFrameClaims(data.claims),
    frameSources,
    formAction: frameCheckFormAction(data.next),
  });
}

/** A frame check not used yet, with what claims its first use (`claimFrameCheck`). */
export type TakenFrameCheck = { check: FrameCheck; id: string; binding: string };

/**
 * Reads a frame check (not consuming it): one not used yet (`check`), or the
 * mark its first use left (`used`). Null for anything else (unknown, past its
 * two minutes, another browser's).
 */
export async function readFrameCheck(
  value: string | null
): Promise<TakenFrameCheck | { used: UsedFrameCheck } | null> {
  if (!value || !FRAME_CHECK_RE.test(value)) return null;
  const [id, binding] = value.split('.') as [string, string];
  const data = await ltiLaunch.readState<FrameCheck | UsedFrameCheck>('frame-check', id, binding, {
    consume: false,
  });
  if (!data) return null;
  if ('used' in data) {
    if (data.used !== true) return null;
    return { used: { used: true, next: typeof data.next === 'string' ? data.next : null } };
  }
  if (typeof data.next !== 'string') return null;
  if (data.kind !== 'ticket' && data.kind !== 'session') return null;
  return { check: data, id, binding };
}

/**
 * The check's first use: replaces it with its mark (`next`, where it went
 * on to), keeping its expiry. False when another post of it was first.
 */
export function claimFrameCheck(
  { check, id, binding }: TakenFrameCheck,
  next: string | null
): Promise<boolean> {
  return ltiLaunch.replaceState('frame-check', id, binding, check, {
    used: true,
    next,
  } satisfies UsedFrameCheck);
}
