/**
 * POST /lti/deep-link-finish — "Finish" in the LMS page's frame, for a deep
 * linking request made there: the LMS reads the response only inside its own
 * frame, so the picks made in the new tab (/lti/deep-link-response) are
 * posted from here.
 *
 * Taken only from a post this site's own page made (checked by hand: React
 * Router's origin check skips resource routes), for the frame's state bound to
 * the frame's own (partitioned) ticket cookie, and the picks stored for that
 * state alone. The frame has no session: the picks carry who made them, and
 * that person is checked again (`deepLinkGate`: still the class's accepted
 * OWNER or TEACHER, the class still open to them), as are the course link and
 * every picked item. Then both rows are used up and the signed response is
 * posted to the request's own return URL inside the frame, with one audit row
 * for the person who picked (`respond`). Every answer after the state is read
 * is a page the request's platform may frame, and so is the answer to a
 * framed Finish with no ticket cookie (`deepLinkFinishWithoutTicket`: the
 * browser keeps no cookie of ours in the LMS's frame, and cannot finish there)
 * and to a framed Finish whose state is gone (`deepLinkFinishExpired`, framed
 * by the request the form's signed frame claims name).
 */

import { redirect, type ActionFunctionArgs } from 'react-router';
import {
  deepLinkFinishExpired,
  deepLinkFinishWithoutTicket,
  deepLinkFrameOrigins,
  noticePage,
  sameOriginPost,
  ticketBinding,
} from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { DEEP_LINK_REFUSAL_TEXT, deepLinkGate } from '../lti.deep-link/gate.server';
import { respond } from '../lti.deep-link/respond.server';

export const loader = () => redirect('/lti/notice?reason=expired');

export const action = async ({ request }: ActionFunctionArgs) => {
  if (!sameOriginPost(request)) return redirect('/lti/notice?reason=deep_link_refused');
  const form = await request.formData();
  const stateId = form.get('state');
  if (typeof stateId !== 'string') return redirect('/lti/notice?reason=expired');
  const binding = ticketBinding(request, stateId);
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>(
    'deep-link',
    stateId,
    binding,
    {
      consume: false,
    }
  );
  if (!state) {
    // A browser that kept no cookie of ours in the LMS's frame: said in the frame.
    const noTicket = await deepLinkFinishWithoutTicket(request, stateId);
    if (noTicket) return noTicket;
    // Its ten minutes over, or another frame's ticket: said in the frame.
    const frame = form.get('frame');
    const expired = await deepLinkFinishExpired(request, typeof frame === 'string' ? frame : null);
    return expired ?? redirect('/lti/notice?reason=expired');
  }

  const frameSources = await deepLinkFrameOrigins(state.claims);
  const say = (notice: { reason: string } | { text: string }) =>
    noticePage({ ...notice, frameSources });
  const picks = await ltiLaunch.readState<ltiDeepLink.DeepLinkPicks>(
    'deep-link-picks',
    stateId,
    stateId,
    { consume: false }
  );
  if (!picks)
    return say({
      text: 'Pick what to add in the new tab first, then choose Finish again.',
    });

  const gate = await deepLinkGate(request, state.classroomId, {
    userId: picks.userId,
  });
  if (!gate.ok) return say({ text: DEEP_LINK_REFUSAL_TEXT[gate.reason] });
  const target = await ltiDeepLink.deepLinkTarget(state.claims);
  if ('refused' in target) {
    return say({ reason: ltiDeepLink.DEEP_LINK_TARGET_NOTICES[target.refused] });
  }
  // The course's link changed since the request: checked again from the LMS.
  if (target.linkId !== state.linkId) return say({ reason: 'deep_link_refused' });
  const picked = await ltiDeepLink.resolvePicks(
    state.classroomId,
    {
      pageIds: picks.pageIds,
      deckIds: picks.deckIds,
      quizIds: picks.quizIds,
      handInIds: picks.handInIds,
    },
    state.claims.acceptMultiple
  );
  if ('refused' in picked)
    return say({
      text: 'One of those items is gone. Add the items again from your LMS.',
    });

  // Used once from here.
  if (
    !(await ltiLaunch.readState('deep-link', stateId, binding, {
      consume: true,
    }))
  ) {
    return say({ reason: 'expired' });
  }
  await ltiLaunch.dropState('deep-link-picks', stateId);
  await ltiLaunch.dropState('deep-link-frame', stateId);
  return respond(request, { state, picked, gate, frameSources });
};
