/**
 * POST /lti/resume — the new tab's half of an LMS launch reached inside the
 * LMS page's frame that needs a screen a frame may not show
 * (@classmoji/auth/lti `handleLtiResume`). The frame's "Open in a new tab"
 * posts its single-use handoff here, in the form body.
 *
 * INTENTIONALLY PUBLIC — the handoff is the proof: a row holding a launch
 * already verified, taken once, and only from a post this site's own page
 * made (checked by hand: React Router's origin check skips resource routes).
 * A GET answers the "expired" notice.
 */

import { handleLtiResume } from '@classmoji/auth/lti';
import { redirect, type ActionFunctionArgs } from 'react-router';

export const loader = () => redirect('/lti/notice?reason=expired');
export const action = ({ request }: ActionFunctionArgs) => handleLtiResume(request);
