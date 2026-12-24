/**
 * POST /lti/login — an LMS's OIDC login initiation for an LTI 1.3 launch (a
 * GET is refused with the generic notice).
 * `handleLtiLogin` in @classmoji/auth/lti. A resource route: React Router's
 * origin check does not run here (the platform posts cross-site).
 *
 * INTENTIONALLY PUBLIC — the platform's own request starts a launch; it writes
 * nothing and sends the browser to the platform's auth URL with a signed
 * state cookie. The query (login hints) is never logged (apps/webapp
 * server.ts drops the query of LTI paths).
 */

import { handleLtiLogin } from '@classmoji/auth/lti';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';

export const loader = ({ request }: LoaderFunctionArgs) => handleLtiLogin(request);
export const action = ({ request }: ActionFunctionArgs) => handleLtiLogin(request);
