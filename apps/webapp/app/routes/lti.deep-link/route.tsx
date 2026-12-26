import { useState } from 'react';
import { data as withHeaders, redirect, useLoaderData } from 'react-router';

import { Logo, Panel } from '@classmoji/ui-components';
import {
  expiredPickerStateCookie,
  pickerStateCookie,
  pickerStateCookieName,
  readCookie,
  staleTicketCookies,
  ticketBinding,
} from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import type { Route } from './+types/route';
import { DEEP_LINK_REFUSAL_TEXT, deepLinkGate } from './gate.server';
import { SignOutThenSignIn } from './SignOutThenSignIn';

/**
 * GET /lti/deep-link?state= — an instructor adding Classmoji items to their
 * LMS course (LTI Deep Linking): pick pages, slide decks, quizzes and file upload
 * assignments of the class the course is linked to. The picks post to /lti/deep-link-response,
 * which checks everything again and answers the LMS (or, for a request made
 * inside the LMS page's frame, hands the picks back to the frame's "Finish").
 *
 * The state is the request's (bound to this browser's ticket cookie). Only
 * the class's accepted OWNER or TEACHER, with a full session of their own,
 * in a class open to their changes, gets the list (`deepLinkGate`); anyone
 * else is told why. A signed-out visitor is asked to sign in and comes back
 * here: the state id waits in a cookie (`pickerStateCookie`), so the sign-in's
 * return address is the bare picker. A learner's launch session in this
 * browser counts as signed out here; the sign-in page would send it to that
 * learner's class, so its "Sign in" signs that session out first. Opening the
 * picker ends the tickets and screens another person's launch left open in
 * this browser (`staleTicketCookies`). An account with registration left to do
 * goes there and comes back the same way. Both roles may see drafts, so drafts
 * are listed, marked.
 */

/** The sign-in page and registration, coming back to the bare picker. */
const SIGN_IN_HREF = `/?redirect=${encodeURIComponent('/lti/deep-link')}`;
const REGISTER_HREF = `/registration?next=${encodeURIComponent('/lti/deep-link')}`;

export const headers = ({ loaderHeaders }: Route.HeadersArgs) => {
  const out = new Headers({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    // `same-origin`, not `no-referrer`: the picks form's post keeps its Origin.
    'Referrer-Policy': 'same-origin',
  });
  for (const cookie of loaderHeaders.getSetCookie()) out.append('Set-Cookie', cookie);
  return out;
};

export const meta = () => [{ title: 'Add to your LMS course | Classmoji' }];

const ERRORS: Record<string, string> = {
  none_picked: 'Pick at least one item.',
  too_many: 'Your LMS takes one item here. Pick one.',
  unknown_item: 'One of those items is gone. Pick again.',
};

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const waiting = readCookie(request.headers, pickerStateCookieName());
  const stateId = url.searchParams.get('state') ?? waiting;
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>(
    'deep-link',
    stateId,
    ticketBinding(request, stateId),
    { consume: false }
  );
  if (!state || !stateId) throw redirect('/lti/notice?reason=expired');
  // The first request of an unframed deep linking launch that sees the
  // browser's other ticket cookies (its post was cross-site, and they are Lax).
  const headers = new Headers();
  for (const cookie of staleTicketCookies(request.headers, { person: state.person, stateId })) {
    headers.append('Set-Cookie', cookie);
  }
  const course = state.claims.contextTitle;
  const gate = await deepLinkGate(request, state.classroomId);
  if (!gate.ok && gate.reason === 'signed_out') {
    headers.append('Set-Cookie', pickerStateCookie(stateId));
    return withHeaders(
      { view: 'signed_out' as const, course, confined: gate.confined },
      { headers }
    );
  }
  // Registration first, coming back the same way.
  if (!gate.ok && gate.reason === 'unconfirmed') {
    headers.append('Set-Cookie', pickerStateCookie(stateId));
    throw redirect(REGISTER_HREF, { headers });
  }
  // The waiting state id has done its job.
  if (waiting) headers.append('Set-Cookie', expiredPickerStateCookie());
  if (!gate.ok) {
    return withHeaders(
      {
        view: 'refused' as const,
        course,
        text: DEEP_LINK_REFUSAL_TEXT[gate.reason],
      },
      { headers }
    );
  }
  const items = await ltiDeepLink.deepLinkItems(state.classroomId);
  return withHeaders(
    {
      view: 'pick' as const,
      stateId,
      course,
      error: ERRORS[url.searchParams.get('error') ?? ''] ?? null,
      multiple: state.claims.acceptMultiple,
      framed: Boolean(state.frameStateId),
      items,
      listMax: ltiDeepLink.DEEP_LINK_LIST_MAX,
    },
    { headers }
  );
};

/** The picker's sections: heading, form name, list. */
const SECTIONS = [
  ['Pages', 'page', 'pages'],
  ['Slides', 'deck', 'decks'],
  ['Quizzes', 'quiz', 'quizzes'],
  ['File uploads', 'handin', 'handIns'],
] as const;

const Item = ({
  name,
  item,
  multiple,
  checked,
  onChange,
}: {
  name: (typeof SECTIONS)[number][1];
  item: ltiDeepLink.DeepLinkItem;
  multiple: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) => (
  <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 hover:bg-paper">
    <input
      type={multiple ? 'checkbox' : 'radio'}
      name={multiple ? name : 'pick'}
      value={multiple ? item.id : `${name}:${item.id}`}
      checked={checked}
      onChange={event => onChange(event.target.checked)}
    />
    <span className="min-w-0 flex-1 truncate text-sm text-ink-1">{item.title}</span>
    {item.draft ? <span className="pill text-xs">Draft</span> : null}
  </label>
);

const DeepLink = () => {
  const data = useLoaderData<typeof loader>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (key: string, on: boolean, multiple: boolean) =>
    setPicked(current => {
      const next = new Set(multiple ? current : []);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper p-4">
      <Panel elevated className="w-full max-w-md p-8">
        <div className="mb-5 flex justify-center">
          <Logo size={40} />
        </div>
        <h1 className="text-center text-lg font-semibold text-ink-0">Add to your LMS course</h1>
        <p className="mt-2 text-center text-sm text-ink-2">
          {data.course ? <>&ldquo;{data.course}&rdquo;</> : 'Your course'}
        </p>
        {data.view === 'signed_out' ? (
          <div className="mt-6">
            {data.confined ? (
              <SignOutThenSignIn href={SIGN_IN_HREF} />
            ) : (
              <a href={SIGN_IN_HREF} className="btn btn-primary w-full justify-center">
                Sign in to Classmoji
              </a>
            )}
          </div>
        ) : data.view === 'refused' ? (
          <p className="mt-6 text-center text-sm text-ink-2" role="status">
            {data.text}
          </p>
        ) : SECTIONS.every(([, , key]) => data.items[key].length === 0) ? (
          <div className="py-12 text-center">
            <p className="font-medium text-ink-1">Nothing to add yet</p>
            <p className="text-sm text-ink-2">
              This class has no pages, slides, quizzes or file uploads.
            </p>
          </div>
        ) : (
          // A document post: the answer is a form the LMS reads, not a page here.
          <form method="post" action="/lti/deep-link-response" className="mt-6">
            <input type="hidden" name="state" value={data.stateId} />
            {data.error ? (
              <p className="mb-3 text-sm text-rose-ink" role="alert">
                {data.error}
              </p>
            ) : null}
            {SECTIONS.map(
              ([heading, name, key]) => [heading, name, key, data.items[key]] as const
            ).map(([heading, name, key, list]) =>
              list.length === 0 ? null : (
                <fieldset key={name} className="mb-4">
                  <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-3">
                    {heading}
                  </legend>
                  <div className="max-h-56 overflow-y-auto">
                    {list.map(item => (
                      <Item
                        key={item.id}
                        name={name}
                        item={item}
                        multiple={data.multiple}
                        checked={picked.has(`${name}:${item.id}`)}
                        onChange={on => toggle(`${name}:${item.id}`, on, data.multiple)}
                      />
                    ))}
                  </div>
                  {data.items.capped.includes(key) ? (
                    <p data-list-capped className="mt-1 text-xs text-ink-3">
                      Showing the first {data.listMax} {heading.toLowerCase()}, by title.
                    </p>
                  ) : null}
                </fieldset>
              )
            )}
            <p className="mb-4 text-xs text-ink-3">
              A draft opens for learners once it&rsquo;s published.
            </p>
            <button
              type="submit"
              className="btn btn-primary w-full justify-center"
              disabled={picked.size === 0}
            >
              {data.framed ? 'Done' : 'Add to course'}
            </button>
          </form>
        )}
      </Panel>
    </main>
  );
};

export default DeepLink;
