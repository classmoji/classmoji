import { redirect } from 'react-router';

import { auth, getAuthSession } from '@classmoji/auth/server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import * as ltiPairing from '@classmoji/services/lti-pairing';
import {
  escapeHtml,
  framedPage,
  isFramedRequest,
  noticePage,
  sameOriginPost,
} from '@classmoji/auth/lti';
import { reportTokenValid } from '@classmoji/auth/lti-report';
import { originOf, ownHostOrigins } from '@classmoji/utils/lti-frame';
import {
  REPORT_CONFIRM_PATTERN,
  REPORT_CONFIRM_WORD,
  reportConfirmed,
} from '@classmoji/utils/lti-notices';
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
 * session's row is gone; its cookies are expired here) and shown the notice:
 * inside the LMS page's frame (the account line and menu post there, so the
 * frame's partitioned session cookie rides along), the notice page framed by
 * the session's own platform; in a tab of its own, the notice screen.
 *
 * Bound to this browser: a POST from this site only (its `Origin`, or
 * `Sec-Fetch-Site: same-origin`), so another site cannot report for a learner
 * whose launch cookie it would carry (`sameOriginPost`). The post carries the
 * confirm word the person typed (`reportConfirmed`), on the webapp's dialog
 * and on the page below alike. Never under View as.
 *
 * GET /lti/report is the same question as a page of its own, for a surface
 * with no dialog of the webapp's (the slides app's account line on a deck):
 * the masked account and a form that posts here, framed as the answer is.
 * It opens only from a link made for this launch session (`t`,
 * `reportTokenValid`), so a page that frames it on its own gets a refusal. It
 * changes nothing. Its "Keep this account" goes back to `return` when that is
 * an address on one of this deployment's own hosts.
 */

const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
};

export const headers = () => HEADERS;

const refused = (status: number, message: string) =>
  new Response(message, { status, headers: { ...HEADERS, 'Content-Type': 'text/plain' } });

/** `value` when it is an address on one of this deployment's own hosts, else null. */
const ownHostReturn = (value: string | null): string | null => {
  const origin = originOf(value);
  return origin && ownHostOrigins().includes(origin) ? new URL(value!).toString() : null;
};

/**
 * The launch session that may report: a confined session whose user is a
 * regular account (not one an LMS launch made), never under View as; else
 * the refusal to answer.
 */
async function reporter(request: Request) {
  const session = await getAuthSession(request, { allowConfined: true });
  const confined = session?.confined;
  if (!session || !confined || !confined.userKey) {
    return { refusal: refused(403, 'Open this class from your LMS first.') };
  }
  if (await requestImpersonator(request)) return { refusal: refused(403, 'Forbidden') };
  // The live session's own reading of its account (the service refuses a
  // launch-only account again).
  if (confined.launchOnly) return { refusal: refused(403, 'Forbidden') };
  return { confined: { ...confined, userKey: confined.userKey } };
}

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const who = await reporter(request);
  if (who.refusal) return who.refusal;
  const { confined } = who;
  if (!reportTokenValid(confined.launchId, url.searchParams.get('t'))) {
    return refused(403, 'Open this from your course again.');
  }

  const { masked } = await ltiPairing.launchAccountView(confined.userId);
  const back = ownHostReturn(url.searchParams.get('return'));
  // framedPage's own headers: never cached or indexed, and its `same-origin`
  // referrer policy keeps the form post's Origin. The browser holds the
  // button until the word is typed; the action checks it again.
  return framedPage(
    `<p class="title">This isn't your account?</p>
<p>Your LMS opened this class as ${escapeHtml(masked ?? 'a Classmoji account')}. If that is not you, Classmoji unlinks it from your LMS account and signs you out. The class's owners are told. Next time you open the class from your LMS, you choose the right account.</p>
<form method="post" action="/lti/report">
<p><label>To confirm, type <code>${REPORT_CONFIRM_WORD}</code><br><input name="confirm" required autocomplete="off" title="Type ${REPORT_CONFIRM_WORD} to confirm" pattern="${REPORT_CONFIRM_PATTERN}"></label></p>
<p><button type="submit">Unlink and sign out</button></p>
</form>${back ? `\n<p><a href="${escapeHtml(back)}">Keep this account</a></p>` : ''}`,
    { frameSources: isFramedRequest(request.headers) ? confined.frameOrigins : [] }
  );
};

export const action = async ({ request }: Route.ActionArgs) => {
  if (request.method !== 'POST') return refused(405, 'Method not allowed');
  if (!sameOriginPost(request)) return refused(403, 'Forbidden');

  const who = await reporter(request);
  if (who.refusal) return who.refusal;
  const { confined } = who;
  const form = await request.formData().catch(() => null);
  if (!reportConfirmed(form?.get('confirm'))) {
    return refused(400, `Type ${REPORT_CONFIRM_WORD} to confirm.`);
  }

  // Read before the report ends the session.
  const frameSources = isFramedRequest(request.headers) ? confined.frameOrigins : null;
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
  if (frameSources) {
    const page = noticePage({ reason: 'reported', frameSources });
    for (const cookie of out.getSetCookie()) page.headers.append('Set-Cookie', cookie);
    return page;
  }
  return redirect('/lti/notice?reason=reported', { headers: out });
};
