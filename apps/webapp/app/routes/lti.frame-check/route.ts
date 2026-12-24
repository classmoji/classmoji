/**
 * POST /lti/frame-check — the request after a launch step inside the LMS
 * page's frame set a partitioned cookie (@classmoji/auth/lti
 * `handleLtiFrameCheck`): on to the step's next address when the cookie came
 * back, else "Open in a new tab" inside the frame.
 *
 * INTENTIONALLY PUBLIC — the check is the proof: a single-use row naming a
 * launch already verified, bound to a value only the frame's own page holds,
 * taken only from a post this site's own page made (checked by hand: React
 * Router's origin check skips resource routes). A GET answers the "expired"
 * notice.
 */

import { handleLtiFrameCheck } from '@classmoji/auth/lti';
import { frameSessionIdOf } from '@classmoji/auth/server';
import { redirect, type ActionFunctionArgs } from 'react-router';

export const loader = () => redirect('/lti/notice?reason=expired');
export const action = ({ request }: ActionFunctionArgs) =>
  handleLtiFrameCheck(request, frameSessionIdOf);
