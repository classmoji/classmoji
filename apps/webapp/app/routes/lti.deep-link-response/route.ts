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
 * response, posted to the request's own return URL, and one audit row (a
 * change: `LTI_CONNECTION` on the course link, ids and counts). A request made
 * inside the LMS page's frame stores the picks for the frame's own state, and
 * the frame's "Finish" posts them (/lti/deep-link-finish), since the LMS reads
 * the response only inside its own frame.
 */

import { redirect, type ActionFunctionArgs } from 'react-router';
import {
  deepLinkResponsePage,
  noticePage,
  sameOriginPost,
  ticketBinding,
} from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { addClassroomAuditLog } from '~/utils/helpers';
import { deepLinkGate } from '../lti.deep-link/gate.server';
import { readPicks, responseAuditData, signResponse } from '../lti.deep-link/respond.server';

const notice = (reason: 'expired' | 'refused' | 'not_set_up') =>
  redirect(`/lti/notice?reason=${reason}`);

export const loader = () => notice('expired');

export const action = async ({ request }: ActionFunctionArgs) => {
  if (!sameOriginPost(request)) return notice('refused');
  const form = await request.formData();
  const stateId = form.get('state');
  if (typeof stateId !== 'string') return notice('expired');
  const binding = ticketBinding(request);
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>('deep-link', stateId, binding, {
    consume: false,
  });
  if (!state) return notice('expired');

  const gate = await deepLinkGate(request, state.classroomId);
  if (!gate.ok) return notice(gate.reason === 'signed_out' ? 'expired' : 'refused');
  const target = await ltiDeepLink.deepLinkTarget(state.claims);
  if (!target || target.linkId !== state.linkId) return notice('not_set_up');

  const picked = await ltiDeepLink.resolvePicks(
    state.classroomId,
    readPicks(form),
    state.claims.acceptMultiple
  );
  if ('refused' in picked) {
    return redirect(
      `/lti/deep-link?state=${encodeURIComponent(stateId)}&error=${picked.refused}`
    );
  }
  // Used once from here.
  if (!(await ltiLaunch.readState('deep-link', stateId, binding, { consume: true }))) {
    return notice('expired');
  }

  if (state.frameStateId) {
    const picks: ltiDeepLink.DeepLinkPicks = {
      pageIds: picked.pages.map(page => page.id),
      quizIds: picked.quizzes.map(quiz => quiz.id),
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
    return noticePage({
      text: 'Done. Go back to your LMS and choose Finish.',
      frameSources: [],
    });
  }

  const jwt = await signResponse(state, picked);
  if (!jwt) return notice('not_set_up');
  await addClassroomAuditLog({
    request,
    classroomId: state.classroomId,
    userId: gate.userId,
    role: gate.role,
    action: 'CREATE',
    resourceType: 'LTI_CONNECTION',
    resourceId: state.linkId,
    metadata: { tool: 'web:lti.deep_link', ...responseAuditData(picked) },
  });
  return deepLinkResponsePage({ jwt, returnUrl: state.claims.returnUrl, frameSources: [] });
};
