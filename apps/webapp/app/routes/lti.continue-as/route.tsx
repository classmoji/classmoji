import { useState } from 'react';
import { redirect, useLoaderData } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { getAuthSession } from '@classmoji/auth/server';
import { browserViewingAs, ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiLink from '@classmoji/services/lti-link';
import type { LaunchClaims } from '@classmoji/services/lti-claims';
import type { Route } from './+types/route';

/**
 * GET /lti/continue-as?state= — an LMS launch for learner B in a browser
 * signed in as A: "You're signed in as A. Continue as B?". Continuing posts
 * the state to /api/auth/lti/continue-as, which opens the launch as B and
 * signs A out; never a silent swap, and nobody is signed out when the launch
 * is refused or someone other than A is signed in by then.
 *
 * `own`: the sign-in is this learner's own, which does not open a class whose
 * students need Github or Gitlab (`ownSessionOpens`); continuing ends it and
 * opens the launch's session.
 *
 * The state is the launch's own (bound to this browser's ticket cookie); the
 * page shows only B and A's name. B is the launch's LMS name, or, when the
 * Join screen led here, the Classmoji account it joins, masked as the Join
 * screen shows it. A is a full session: a launch only replaces another
 * learner's launch session, never asks. The page reads the session with
 * `allowConfined`, as the LTI screens do, so a launch session the browser
 * sends beside A still gives a name.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
});

export const meta = () => [{ title: 'Continue | Classmoji' }];

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const state = url.searchParams.get('state');
  const data = await ltiLaunch.readState<{
    claims: LaunchClaims;
    join?: { linkId: string; userId: string };
    own?: boolean;
  }>('continue-as', state, ticketBinding(request, state), { consume: false });
  if (!data || !state) throw redirect('/lti/notice?reason=expired');
  // Never under View as (a browser any of whose sessions is).
  if (await browserViewingAs(request)) throw redirect('/lti/notice?reason=viewing_as');
  const session = await getAuthSession(request, { allowConfined: true });
  const current = (session?.session as { user?: { name?: string | null } } | undefined)?.user;
  const targetName = data.join
    ? (await ltiLink.joinView({ claims: data.claims, ...data.join })).account
    : data.claims.roles.testUser
      ? ltiLaunch.TEST_STUDENT_NAME
      : (data.claims.name ?? 'this learner');
  return { state, currentName: current?.name ?? null, targetName, own: data.own === true };
};

const ContinueAs = () => {
  const { state, currentName, targetName, own } = useLoaderData<typeof loader>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const continueAs = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch('/api/auth/lti/continue-as', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state }),
      });
      const body = (await response.json()) as { redirect?: unknown };
      // Only a path on this site.
      if (response.ok && typeof body.redirect === 'string' && /^\/(?![/\\])/.test(body.redirect)) {
        window.location.assign(body.redirect);
        return;
      }
      setFailed(true);
    } catch {
      setFailed(true);
    }
    setBusy(false);
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-sm p-8 text-center">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        <h1 className="text-lg font-semibold text-ink-0">
          {own ? 'Open this class from your LMS?' : <>Continue as {targetName}?</>}
        </h1>
        <p className="mt-2 text-sm text-ink-2">
          {currentName ? (
            <>
              You&rsquo;re signed in as{' '}
              <span className="font-medium text-ink-0">{currentName}</span>.
            </>
          ) : own ? (
            <>You&rsquo;re signed in to Classmoji.</>
          ) : (
            <>You&rsquo;re signed in as someone else.</>
          )}{' '}
          {own
            ? 'This class needs a Github or Gitlab account unless you open it from your LMS. Continuing signs you out of Classmoji in this browser.'
            : 'Continuing signs you out.'}
        </p>
        {failed && (
          <p className="mt-3 text-sm text-rose-ink" role="alert">
            That didn&rsquo;t work. Open the course from your LMS again.
          </p>
        )}
        <div className="mt-6 flex flex-col gap-2">
          <Button
            variant="primary"
            className="w-full justify-center"
            onClick={continueAs}
            disabled={busy}
          >
            {busy ? 'Continuing…' : own ? 'Continue' : `Continue as ${targetName}`}
          </Button>
          <a href="/" className="btn w-full justify-center">
            Stay signed in
          </a>
        </div>
      </Panel>
    </main>
  );
};

export default ContinueAs;
