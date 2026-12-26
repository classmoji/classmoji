/**
 * POST /lti/deep-link-response — the picker's picks (/lti/deep-link).
 *
 * Taken only from a post this site's own page made (checked by hand: React
 * Router's origin check skips resource routes), for the request's state bound
 * to this browser's ticket cookie, from the bound class's accepted OWNER or
 * TEACHER with a full session of their own (`deepLinkGate`, checked again
 * here), while the request's course link still leads to that class. The
 * picks are looked up in that class only; the state is then used up.
 *
 * A request made in a top-level window is answered at once: the signed
 * response, posted to the request's own return URL, and one audit row
 * (`respond`). A request made inside the LMS page's frame stores the picks
 * for the frame's own state, and the frame's "Finish" posts them
 * (/lti/deep-link-finish), since the LMS reads the response only inside its
 * own frame.
 */

import { redirect, type ActionFunctionArgs } from 'react-router';
import { noticePage, sameOriginPost, ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { DEEP_LINK_REFUSAL_TEXT, deepLinkGate } from '../lti.deep-link/gate.server';
import { pickIds, readPicks, respond } from '../lti.deep-link/respond.server';

/** A notice in this (top-level) window. */
const say = (notice: { reason: string } | { text: string }) =>
  noticePage({ ...notice, frameSources: [] });

export const loader = () => redirect('/lti/notice?reason=expired');

export const action = async ({ request }: ActionFunctionArgs) => {
  if (!sameOriginPost(request)) return say({ reason: 'deep_link_refused' });
  const form = await request.formData();
  const stateId = form.get('state');
  if (typeof stateId !== 'string') return say({ reason: 'expired' });
  const binding = ticketBinding(request, stateId);
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>(
    'deep-link',
    stateId,
    binding,
    {
      consume: false,
    }
  );
  if (!state) return say({ reason: 'expired' });

  const gate = await deepLinkGate(request, state.classroomId);
  if (!gate.ok) return say({ text: DEEP_LINK_REFUSAL_TEXT[gate.reason] });
  const target = await ltiDeepLink.deepLinkTarget(state.claims);
  if ('refused' in target) {
    return say({ reason: ltiDeepLink.DEEP_LINK_TARGET_NOTICES[target.refused] });
  }
  // The course's link changed since the request: checked again from the LMS.
  if (target.linkId !== state.linkId) return say({ reason: 'deep_link_refused' });

  const picked = await ltiDeepLink.resolvePicks(
    state.classroomId,
    readPicks(form),
    state.claims.acceptMultiple
  );
  if ('refused' in picked) {
    return redirect(`/lti/deep-link?state=${encodeURIComponent(stateId)}&error=${picked.refused}`);
  }
  // Used once from here.
  if (
    !(await ltiLaunch.readState('deep-link', stateId, binding, {
      consume: true,
    }))
  ) {
    return say({ reason: 'expired' });
  }

  if (state.frameStateId) {
    const picks: ltiDeepLink.DeepLinkPicks = {
      ...pickIds(picked),
      userId: gate.userId,
      role: gate.role,
    };
    // Keyed by the frame's state id, which only that frame's bound state names.
    await ltiLaunch.storeStateAt(
      'deep-link-picks',
      state.frameStateId,
      picks,
      state.frameStateId,
      ltiLaunch.STATE_TTL_MS
    );
    return say({ text: 'Done. Go back to your LMS and choose Finish.' });
  }
  return respond(request, { state, picked, gate, frameSources: [] });
};
