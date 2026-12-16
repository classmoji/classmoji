/**
 * POST /lti/deep-link-finish — "Finish" in the LMS page's frame, for a deep
 * linking request made there: the LMS reads the response only inside its own
 * frame, so the picks made in the new tab (/lti/deep-link-response) are
 * posted from here.
 *
 * Taken only from a post this site's own page made (checked by hand: React
 * Router's origin check skips resource routes), for the frame's state bound to
 * the frame's own (partitioned) ticket cookie. The frame has no session: the
 * picks carry who made them, and that person is checked again
 * (`deepLinkGate`: still the class's accepted OWNER or TEACHER, the class
 * still open to them), as are the course link and every picked item. Then
 * both rows are used up, the response is signed and posted to the request's
 * own return URL inside the frame, and one audit row is written for the
 * person who picked (a change: `LTI_CONNECTION` on the course link, ids and
 * counts).
 */

import { redirect, type ActionFunctionArgs } from 'react-router';
import {
  deepLinkFrameOrigins,
  deepLinkResponsePage,
  noticePage,
  sameOriginPost,
  ticketBinding,
} from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { addClassroomAuditLog } from '~/utils/helpers';
import { deepLinkGate } from '../lti.deep-link/gate.server';
import { responseAuditData, signResponse } from '../lti.deep-link/respond.server';

export const loader = () => redirect('/lti/notice?reason=expired');

export const action = async ({ request }: ActionFunctionArgs) => {
  if (!sameOriginPost(request)) return redirect('/lti/notice?reason=refused');
  const form = await request.formData();
  const stateId = form.get('state');
  if (typeof stateId !== 'string') return redirect('/lti/notice?reason=expired');
  const binding = ticketBinding(request);
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>('deep-link', stateId, binding, {
    consume: false,
  });
  if (!state) return redirect('/lti/notice?reason=expired');

  const frameSources = await deepLinkFrameOrigins(state.claims);
  const say = (text: string) => noticePage({ text, frameSources });
  const picks = await ltiLaunch.readState<ltiDeepLink.DeepLinkPicks>(
    'deep-link-picks',
    stateId,
    stateId,
    { consume: false }
  );
  if (!picks) return say('Pick what to add in the new tab first, then choose Finish again.');

  const gate = await deepLinkGate(request, state.classroomId, { userId: picks.userId });
  if (!gate.ok) return say('Only the class’s owners and teachers can add its items to the LMS.');
  const target = await ltiDeepLink.deepLinkTarget(state.claims);
  if (!target || target.linkId !== state.linkId) return say("This connection isn't set up.");
  const picked = await ltiDeepLink.resolvePicks(
    state.classroomId,
    { pageIds: picks.pageIds, quizIds: picks.quizIds },
    state.claims.acceptMultiple
  );
  if ('refused' in picked) return say('One of those items is gone. Start again from your LMS.');

  // Used once from here.
  if (!(await ltiLaunch.readState('deep-link', stateId, binding, { consume: true }))) {
    return say('This step expired. Start again from your LMS.');
  }
  await ltiLaunch.dropState('deep-link-picks', stateId);

  const jwt = await signResponse(state, picked);
  if (!jwt) return say("This connection isn't set up.");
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
  return deepLinkResponsePage({ jwt, returnUrl: state.claims.returnUrl, frameSources });
};
