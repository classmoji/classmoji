import { redirect } from 'react-router';

import { auth, getAuthSession } from '@classmoji/auth/server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import getPrisma from '@classmoji/database';
import * as ltiPairing from '@classmoji/services/lti-pairing';
import { expectedOrigins } from '~/utils/originCheck.server';
import type { Route } from './+types/route';

/**
 * POST /lti/report — the learner's "This isn't my account" from the account
 * menu of a launch into a regular account (a Classmoji-accounts class).
 *
 * Only a confined launch session whose user is a regular account (not one an
 * LMS launch made) may report, and only its own pairing: the classroom, the
 * LMS user key and the session are the session's, never the request's. The
 * pairing service unlinks that classroom's pairing at once (as the OWNER's
 * undo does), deletes the key's linked Account when it names this user, tells
 * the classroom's OWNERs and records it. The browser is then signed out (the
 * session's row is gone; its cookies are expired here) and sent to the
 * notice.
 *
 * Bound to this browser: a POST from this site only (its `Origin`, or
 * `Sec-Fetch-Site: same-origin`), so another site cannot report for a learner
 * whose launch cookie it would carry. Never framed, never under View as. A
 * GET does nothing.
 */

const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

export const headers = () => HEADERS;

const refused = (status: number, message: string) =>
  new Response(message, { status, headers: { ...HEADERS, 'Content-Type': 'text/plain' } });

/** Whether the POST came from a page of this site (not another site's form or script). */
export function fromThisSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (!origin) return site === 'same-origin';
  // The configured WEBAPP_URL origin or the request's own (originCheck.server.ts).
  return expectedOrigins(request).has(origin);
}

export const loader = () => refused(405, 'Method not allowed');

export const action = async ({ request }: Route.ActionArgs) => {
  if (request.method !== 'POST') return refused(405, 'Method not allowed');
  if (!fromThisSite(request)) return refused(403, 'Forbidden');

  const session = await getAuthSession(request, { allowConfined: true });
  const confined = session?.confined;
  if (!session || !confined || !confined.userKey) {
    return refused(403, 'Open this class from your LMS first.');
  }
  if (await requestImpersonator(request)) return refused(403, 'Forbidden');
  const user = await getPrisma().user.findUnique({
    where: { id: confined.userId },
    select: { lti_created_at: true },
  });
  if (!user || user.lti_created_at) return refused(403, 'Forbidden');

  try {
    await ltiPairing.reportPairing({
      classroomId: confined.classroomId,
      userId: confined.userId,
      userKey: confined.userKey,
      sessionId: confined.sessionId,
    });
  } catch (error) {
    if (error instanceof ltiPairing.LtiPairingRefusal) return refused(403, error.message);
    throw error;
  }

  // The report ended this session (its row is gone and the user's epoch
  // moved); signing out expires its cookies in this browser too.
  const out = new Headers(HEADERS);
  try {
    const signOut = await auth.api.signOut({ headers: request.headers, returnHeaders: true });
    for (const cookie of signOut.headers.getSetCookie()) out.append('Set-Cookie', cookie);
  } catch (error) {
    console.error('[lti] report: signing the browser out failed:', error);
  }
  return redirect('/lti/notice?reason=reported', { headers: out });
};
