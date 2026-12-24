/**
 * POST /lti/launch — the platform's form post of an LTI 1.3 launch's id_token
 * (@classmoji/auth/lti `handleLtiLaunch`). A resource route: React Router's
 * origin check does not run here (the platform posts cross-site), and
 * better-auth's router would refuse a form post carrying a cookie.
 *
 * INTENTIONALLY PUBLIC — the id_token is the proof: verified against the
 * platform's keys and this browser's login state before anything is stored.
 * A GET answers the "expired" notice.
 */

import { handleLtiLaunch } from '@classmoji/auth/lti';
import { redirect, type ActionFunctionArgs } from 'react-router';

export const loader = () => redirect('/lti/notice?reason=expired');
export const action = ({ request }: ActionFunctionArgs) => handleLtiLaunch(request);
