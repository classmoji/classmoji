import { useState } from 'react';
import { redirect, useLoaderData, useNavigate } from 'react-router';

import { Button, Logo, Panel } from '@classmoji/ui-components';
import { getAuthSession } from '@classmoji/auth/server';
import { ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import getPrisma from '@classmoji/database';
import { needsRegistration, studentsWithoutGit } from '@classmoji/utils';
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
 * comes back here, and so does an account with registration left to do (linking
 * a course needs a confirmed address). No git account is asked for.
 *
 * Each class comes with the learner-account modes the screen offered for it
 * (`state.offered`): "LMS only" (each learner gets an account for this class,
 * opened from the LMS) and, where available, "Classmoji accounts" (learners
 * link their own Classmoji account). A class offering one mode (its mode is
 * already in force, or it is the only one available) shows it fixed; a class
 * offering both asks which. The mode can't be changed later. When the mode in
 * force changed since the screen was made, the endpoint answers
 * `mode_changed` with a new state, and the screen loads again from it.
 *
 * A class whose link to this course waits for approval is shown so, and picked
 * first: whoever asked for it may choose another, which takes its place
 * (`bindCourse`).
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
});

export const meta = () => [{ title: 'Link your LMS course | Classmoji' }];

type Mode = 'lms_only' | 'classmoji';

/** The modes offered for a class, LMS only first; LMS only when the state names none. */
export function offeredModes(offered: readonly string[] | undefined): Mode[] {
  const modes = (['lms_only', 'classmoji'] as const).filter(m => offered?.includes(m));
  return modes.length > 0 ? modes : ['lms_only'];
}

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const stateId = url.searchParams.get('state');
  const state = await ltiLaunch.readState<ltiLaunch.BindState>(
    'bind',
    stateId,
    ticketBinding(request, stateId),
    { consume: false }
  );
  if (!state || !stateId) throw redirect('/lti/notice?reason=expired');
  // A full session only (default deny: a confined launch session reads as signed out).
  const session = await getAuthSession(request);
  // A screen is its issuer's: anyone else signed in here gets it as expired,
  // and sees none of the launch (the bind's post refuses them the same way).
  if (session && session.userId !== state.issuedTo) {
    throw redirect('/lti/notice?reason=expired');
  }
  const lms = {
    name: state.claims.name,
    email: state.claims.email,
    course: state.claims.contextTitle,
  };
  if (!session) {
    return { signedIn: false as const, stateId, lms, classrooms: [] };
  }
  const user = await getPrisma().user.findUnique({
    where: { id: session.userId },
    select: { email: true, emailVerified: true, name: true },
  });
  if (!user || needsRegistration(user)) {
    throw redirect(
      `/registration?next=${encodeURIComponent(`/lti/bind?state=${encodeURIComponent(stateId)}`)}`
    );
  }
  // The classes this screen offered that the session still owns.
  const owned = await ltiLaunch.bindableClassrooms(session.userId);
  const offeredIds = new Set(Object.keys(state.offered));
  const classrooms = owned.filter(c => offeredIds.has(c.id));
  const modes = await getPrisma().classroom.findMany({
    where: { id: { in: classrooms.map(c => c.id) } },
    select: { id: true, lti_learner_accounts: true, students_use_git: true },
  });
  const modeSet = new Map(modes.map(m => [m.id, m.lti_learner_accounts]));
  const noGit = new Set(modes.filter(studentsWithoutGit).map(m => m.id));
  const waiting = await ltiLaunch.waitingClassrooms(state);
  return {
    signedIn: true as const,
    stateId,
    lms,
    classrooms: classrooms.map(c => ({
      id: c.id,
      name: c.name,
      modes: offeredModes(state.offered[c.id]),
      modeSet: modeSet.get(c.id) != null,
      noGit: noGit.has(c.id),
      waiting: waiting.has(c.id),
      waitingMine: waiting.get(c.id) === true,
    })),
  };
};

const MODE_COPY: Record<Mode, { label: string; body: string }> = {
  lms_only: {
    label: 'LMS only',
    body: 'each learner gets an account for this class, opened from the LMS',
  },
  classmoji: {
    label: 'Classmoji accounts',
    body: 'each learner links their own Classmoji account (Github, Gitlab or email)',
  },
};

/** A mode's line; a class whose students need no git account names none. */
const modeBody = (mode: Mode, noGit: boolean) =>
  mode === 'classmoji' && noGit
    ? 'each learner links their own Classmoji account'
    : MODE_COPY[mode].body;

/** The line under a mode: it holds for good. */
const FOR_GOOD =
  "This can't be changed later; a course that wants the other needs a new Classmoji class.";

const REFUSALS: Record<string, string> = {
  expired: 'This screen expired. Open the course from your LMS again.',
  not_owner: 'Only the owner of a class can link a course to it.',
  unconfirmed: 'Confirm your email address first, then link the course again.',
  class_not_open: "That class isn't open.",
  course_bound: 'This course is already linked to a class.',
  mode_changed: 'That class now uses a different learner-account mode. Check it and try again.',
  mode_not_offered: "That mode isn't available for this class.",
  not_set_up: "This connection isn't set up.",
};

const Bind = () => {
  const data = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const waiting = data.classrooms.find(c => c.waitingMine) ?? data.classrooms.find(c => c.waiting);
  const [chosen, setChosen] = useState<string | null>((waiting ?? data.classrooms[0])?.id ?? null);
  // The mode picked for each class that offers more than one.
  const [picked, setPicked] = useState<Record<string, Mode>>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const selected = data.classrooms.find(c => c.id === chosen);
  const selectedMode: Mode | null = !selected
    ? null
    : selected.modes.length === 1
      ? (selected.modes[0] ?? null)
      : (picked[selected.id] ?? null);

  const bind = async () => {
    if (!selected || !selectedMode) return;
    setBusy(true);
    setRefusal(null);
    try {
      const response = await fetch('/api/auth/lti/bind', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: data.stateId, classroomId: selected.id, mode: selectedMode }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        refused?: string;
        state?: string;
      };
      if (response.ok && body.ok) setDone(true);
      else {
        setRefusal(REFUSALS[body.refused ?? ''] ?? REFUSALS.expired!);
        if (body.state) {
          // The screen again, from the new state with the modes in force now.
          setPicked({});
          await navigate(`/lti/bind?state=${encodeURIComponent(body.state)}`, { replace: true });
        }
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
                  href={`/?redirect=${encodeURIComponent(`/lti/bind?state=${data.stateId}`)}`}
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
                {waiting && (
                  <p className="mt-6 text-sm text-ink-2">
                    The link to {waiting.name} is waiting for approval.
                    {waiting.waitingMine && data.classrooms.length > 1
                      ? ' You can choose another class.'
                      : ''}
                  </p>
                )}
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
                {selected && selected.modes.length > 1 && (
                  <fieldset className="mt-5 space-y-2">
                    <legend className="mb-2 text-sm font-medium text-ink-1">
                      How will learners use Classmoji in {selected.name}?
                    </legend>
                    {selected.modes.map(mode => (
                      <label
                        key={mode}
                        className="flex cursor-pointer items-start gap-3 rounded-lg px-3 py-2 ring-1 ring-line hover:bg-panel"
                      >
                        <input
                          type="radio"
                          name="mode"
                          value={mode}
                          className="mt-1"
                          checked={picked[selected.id] === mode}
                          onChange={() => setPicked(p => ({ ...p, [selected.id]: mode }))}
                        />
                        <span className="text-sm text-ink-2">
                          <span className="font-medium text-ink-0">{MODE_COPY[mode].label}</span>{' '}
                          &mdash; {modeBody(mode, selected.noGit)}
                        </span>
                      </label>
                    ))}
                    <p className="pt-1 text-sm text-ink-2">{FOR_GOOD}</p>
                  </fieldset>
                )}
                {selected && selected.modes.length === 1 && selectedMode && (
                  <p className="mt-4 text-sm text-ink-2">
                    <span className="font-medium text-ink-1">{MODE_COPY[selectedMode].label}:</span>{' '}
                    {modeBody(selectedMode, selected.noGit)}.
                    {selected.modeSet ? ' This class already uses it.' : ` ${FOR_GOOD}`}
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
                    disabled={busy || !selected || !selectedMode}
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
