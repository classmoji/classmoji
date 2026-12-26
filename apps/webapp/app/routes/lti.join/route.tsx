import { useState } from 'react';
import { redirect, useLoaderData } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { browserViewingAs, ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiLink from '@classmoji/services/lti-link';
import { quietLink } from '~/routes/_index/signInStyles';
import type { Route } from './+types/route';

/**
 * GET /lti/join?state= — a learner's launch into a "Classmoji accounts" class
 * whose LMS account is already linked to a Classmoji account that is not in
 * the class yet: "Join <class> as <account>?". Join, Don't join, or "This
 * isn't my account" (which removes that link and shows the link screen) each
 * post the choice to /api/auth/lti/join, which runs the launch's checks
 * again and answers where to go.
 *
 * The same screen serves a linked account with staff powers in another class
 * and no role in this one, in its own full session (`staff` in the state):
 * Join enrols it as a STUDENT and it goes on in that session, never a launch
 * session. When the key already pairs with it here (the link screen's
 * confirm), there is no "This isn't my account". Never under View as.
 *
 * INTENTIONALLY NOT GATED BY A CLASSROOM ROLE: the state is the launch's own,
 * bound to this browser's ticket cookie; without it the visitor gets the
 * expired notice. The page shows only the class name, the account masked and
 * what the class's staff would see.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
});

export const meta = () => [{ title: 'Join the class | Classmoji' }];

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const stateId = url.searchParams.get('state');
  const state = await ltiLaunch.readState<ltiLink.JoinState>(
    'join',
    stateId,
    ticketBinding(request, stateId),
    { consume: false }
  );
  if (!state || !stateId) throw redirect('/lti/notice?reason=expired');
  // Never under View as (a browser any of whose sessions is).
  if (await browserViewingAs(request)) throw redirect('/lti/notice?reason=viewing_as');
  const view = await ltiLink.joinView(state);
  return {
    stateId,
    classroomName: view.classroomName,
    account: view.account,
    staffSee: view.staffSee,
    // A staff-powered account the key pairs with here already has no other
    // account's link to remove.
    canDisown: !state.staff?.paired,
  };
};

type Choice = 'join' | 'decline' | 'not_mine';

const Join = () => {
  const { stateId, classroomName, account, staffSee, canDisown } = useLoaderData<typeof loader>();
  const [busy, setBusy] = useState<Choice | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const choose = async (choice: Choice) => {
    setBusy(choice);
    setFailed(false);
    try {
      const response = await fetch('/api/auth/lti/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: stateId, choice }),
      });
      const body = (await response.json()) as { redirect?: unknown };
      // Only a path on this site.
      if (response.ok && typeof body.redirect === 'string' && /^\/(?![/\\])/.test(body.redirect)) {
        setLeaving(true);
        window.location.assign(body.redirect);
        return;
      }
      setFailed(true);
    } catch {
      setFailed(true);
    }
    setBusy(null);
  };

  const locked = busy !== null || leaving;

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-sm p-8 text-center">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        <h1 className="text-lg font-semibold text-ink-0">
          Join {classroomName} as <span className="break-words">{account}</span>?
        </h1>
        <p className="mt-2 text-sm text-ink-2">Its staff will see {staffSee}.</p>
        {failed && (
          <p className="mt-3 text-sm text-rose-ink" role="alert">
            That didn&rsquo;t work. Open the class from Canvas again.
          </p>
        )}
        <div className="mt-6 flex flex-col gap-2">
          <Button
            variant="primary"
            className="w-full justify-center"
            onClick={() => choose('join')}
            disabled={locked}
          >
            {busy === 'join' ? 'Joining…' : 'Join'}
          </Button>
          <Button
            className="w-full justify-center"
            onClick={() => choose('decline')}
            disabled={locked}
          >
            Don&rsquo;t join
          </Button>
        </div>
        {canDisown && (
          <div className="mt-4">
            <button
              type="button"
              className={quietLink}
              onClick={() => choose('not_mine')}
              disabled={locked}
            >
              This isn&rsquo;t my account
            </button>
          </div>
        )}
      </Panel>
    </main>
  );
};

export default Join;
