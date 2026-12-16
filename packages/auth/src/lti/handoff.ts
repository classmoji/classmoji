/**
 * The new-tab rerun of a launch reached inside the LMS page's frame that needs
 * a screen a frame may not show (sign-in, bind, "Continue as", linking, Join,
 * deep linking, a notice).
 *
 * The frame's cookies are partitioned under the LMS's site, so a new tab sees
 * none of them. The frame is answered with `openTabPage`: a form whose body
 * holds a single-use handoff (`<id>.<binding>`, a state row holding the
 * verified launch, 10 minutes), posted to `/lti/resume` in a new top-level
 * tab. The handoff is never put in a URL. `/lti/resume` takes it only from a
 * same-origin post (a page of this site), so another site cannot make a
 * browser redeem its own handoff (a login CSRF); it stores a new ticket or
 * deep-link state bound to a fresh first-party ticket cookie and goes on as
 * a launch opened in a tab would.
 */

import * as ltiLaunch from '@classmoji/services/lti-launch';
import type { LaunchClaims } from '@classmoji/services/lti-claims';
import { platformFrameOrigins } from '@classmoji/utils/lti-frame';
import { LTI_BINDING_RE } from './cookies.ts';
import { openTabPage } from './framePages.ts';

/** What a handoff reruns: a launch's continue step, or the deep-linking picker. */
export type HandoffData =
  | { to: 'continue'; claims: LaunchClaims }
  | { to: 'deep-link'; state: Record<string, unknown> };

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
 * signed return URL.
 */
export async function verifiedLaunchFrameOrigins(claims: FrameClaims): Promise<string[]> {
  const platform = await ltiLaunch.findPlatformById(claims.platformId);
  if (!platform) return [];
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
  return openTabPage({ handoff, frameSources, ...(finish ? { finish } : {}) });
}
