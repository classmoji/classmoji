import { useState } from 'react';
import { redirect, useLoaderData } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { getAuthSession } from '@classmoji/auth/server';
import { ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import getPrisma from '@classmoji/database';
import type { Route } from './+types/route';

/**
 * GET /lti/bind?state= — an instructor's launch from an LMS course no
 * Classmoji class is linked to yet: pick one of the classes you own to link
 * it to. Posting goes to /api/auth/lti/bind, which checks again that you own
 * the class (OWNER, full session, not View as) and leaves the link waiting for
 * Classmoji approval.
 *
 * The state is the launch's (bound to this browser's ticket cookie) and lists
 * the classes its screen offers; a signed-out visitor is asked to sign in and
 * comes back here. Every link is "LMS only": each learner gets an account for
 * this class, opened from the LMS.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

export const meta = () => [{ title: 'Link your LMS course | Classmoji' }];

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const stateId = url.searchParams.get('state');
  const state = await ltiLaunch.readState<ltiLaunch.BindState>(
    'bind',
    stateId,
    ticketBinding(request),
    { consume: false }
  );
  if (!state || !stateId) throw redirect('/lti/notice?reason=expired');
  const lms = {
    name: state.claims.name,
    email: state.claims.email,
    course: state.claims.contextTitle,
  };
  // A full session only (default deny: a confined launch session reads as signed out).
  const session = await getAuthSession(request);
  if (!session) {
    return { signedIn: false as const, stateId, lms, classrooms: [] };
  }
  // The classes this screen offered that the session still owns.
  const owned = await ltiLaunch.bindableClassrooms(session.userId);
  const offeredIds = new Set(Object.keys(state.offered));
  const classrooms = owned.filter(c => offeredIds.has(c.id));
  const modes = await getPrisma().classroom.findMany({
    where: { id: { in: classrooms.map(c => c.id) } },
    select: { id: true, lti_learner_accounts: true },
  });
  const modeSet = new Map(modes.map(m => [m.id, m.lti_learner_accounts]));
  return {
    signedIn: true as const,
    stateId,
    lms,
    classrooms: classrooms.map(c => ({
      id: c.id,
      name: c.name,
      mode: state.offered[c.id]?.[0] ?? 'lms_only',
      modeSet: modeSet.get(c.id) != null,
    })),
  };
};

const REFUSALS: Record<string, string> = {
  expired: 'This screen expired. Open the course from your LMS again.',
  not_owner: 'Only the owner of a class can link a course to it.',
  class_not_open: "That class isn't open.",
  course_bound: 'This course is already linked to a class.',
  mode_changed: 'That class now uses a different learner-account mode. Check it and try again.',
  mode_not_offered: "That mode isn't available for this class.",
  not_set_up: "This connection isn't set up.",
};

const Bind = () => {
  const data = useLoaderData<typeof loader>();
  const [stateId, setStateId] = useState(data.stateId);
  const [chosen, setChosen] = useState<string | null>(data.classrooms[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const selected = data.classrooms.find(c => c.id === chosen);

  const bind = async () => {
    if (!selected) return;
    setBusy(true);
    setRefusal(null);
    try {
      const response = await fetch('/api/auth/lti/bind', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: stateId, classroomId: selected.id, mode: selected.mode }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        refused?: string;
        state?: string;
      };
      if (response.ok && body.ok) setDone(true);
      else {
        if (body.state) setStateId(body.state);
        setRefusal(REFUSALS[body.refused ?? ''] ?? REFUSALS.expired!);
      }
    } catch {
      setRefusal(REFUSALS.expired!);
    }
    setBusy(false);
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-md p-8">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        {done ? (
          <div className="text-center">
            <h1 className="text-lg font-semibold text-ink-0">Waiting for approval</h1>
            <p className="mt-2 text-sm text-ink-2" role="status">
              {data.lms.course ? <>&ldquo;{data.lms.course}&rdquo; is</> : 'This course is'} linked
              to {selected?.name}. Learners can open it once Classmoji approves the link.
            </p>
          </div>
        ) : (
          <>
            <h1 className="text-center text-lg font-semibold text-ink-0">Link your LMS course</h1>
            <p className="mt-2 text-center text-sm text-ink-2">
              {data.lms.course ? <>&ldquo;{data.lms.course}&rdquo;</> : 'This course'}
              {data.lms.name || data.lms.email ? (
                <>
                  , opened by {data.lms.name ?? ''}
                  {data.lms.email ? <> ({data.lms.email})</> : null}
                </>
              ) : null}
              .
            </p>
            {!data.signedIn ? (
              <div className="mt-6">
                <a
                  href={`/?redirect=${encodeURIComponent(`/lti/bind?state=${stateId}`)}`}
                  className="btn btn-primary w-full justify-center"
                >
                  Sign in to Classmoji
                </a>
              </div>
            ) : data.classrooms.length === 0 ? (
              <p className="mt-6 text-center text-sm text-ink-2" role="status">
                You don&rsquo;t own a class this course can be linked to.
              </p>
            ) : (
              <>
                <fieldset className="mt-6 space-y-2">
                  <legend className="mb-2 text-sm font-medium text-ink-1">Link it to</legend>
                  {data.classrooms.map(c => (
                    <label
                      key={c.id}
                      className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ring-1 ring-line hover:bg-panel"
                    >
                      <input
                        type="radio"
                        name="classroom"
                        value={c.id}
                        checked={chosen === c.id}
                        onChange={() => setChosen(c.id)}
                      />
                      <span className="text-sm text-ink-0">{c.name}</span>
                    </label>
                  ))}
                </fieldset>
                {selected && (
                  <p className="mt-4 text-sm text-ink-2">
                    <span className="font-medium text-ink-1">LMS only:</span> each learner gets an
                    account for this class, opened from the LMS.
                    {selected.modeSet
                      ? ' This class already uses it.'
                      : " This can't be changed later; a course that wants another mode needs a new Classmoji class."}
                  </p>
                )}
                {refusal && (
                  <p className="mt-3 text-sm text-rose-ink" role="alert">
                    {refusal}
                  </p>
                )}
                <div className="mt-6">
                  <Button
                    variant="primary"
                    className="w-full justify-center"
                    onClick={bind}
                    disabled={busy || !selected}
                  >
                    {busy ? 'Linking…' : 'Link course'}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      </Panel>
    </main>
  );
};

export default Bind;
