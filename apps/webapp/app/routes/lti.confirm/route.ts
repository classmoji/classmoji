/**
 * POST /lti/confirm — the answer to "Continue as …?", which an LMS launch
 * whose login was taken unconfirmed asks before anything opens
 * (@classmoji/auth/lti `handleLtiConfirm`): Continue, or "Not me".
 *
 * INTENTIONALLY PUBLIC — the launch's `confirm` state is the proof: a row
 * holding a launch already verified, bound to this browser's ticket cookie,
 * answered once (a later post of it goes where the first answer went), and
 * only from a post this site's own page made (checked by
 * hand: React Router's origin check skips resource routes). A GET answers the
 * "expired" notice.
 */

import { handleLtiConfirm } from '@classmoji/auth/lti';
import { redirect, type ActionFunctionArgs } from 'react-router';

export const loader = () => redirect('/lti/notice?reason=expired');
export const action = ({ request }: ActionFunctionArgs) => handleLtiConfirm(request);
