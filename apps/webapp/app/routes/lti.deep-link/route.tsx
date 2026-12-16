import { useState } from 'react';
import { redirect, useLoaderData } from 'react-router';

import { Logo, Panel } from '@classmoji/ui-components';
import { ticketBinding } from '@classmoji/auth/lti';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import type { Route } from './+types/route';
import { deepLinkGate } from './gate.server';

/**
 * GET /lti/deep-link?state= — an instructor adding Classmoji items to their
 * LMS course (LTI Deep Linking): pick pages and quizzes of the class the
 * course is linked to. The picks post to /lti/deep-link-response, which
 * checks everything again and answers the LMS (or, for a request made inside
 * the LMS page's frame, hands the picks back to the frame's "Finish").
 *
 * The state is the request's (bound to this browser's ticket cookie). Only
 * the class's accepted OWNER or TEACHER, with a full session of their own,
 * gets the list (`deepLinkGate`); a signed-out visitor is asked to sign in and
 * comes back here. Both roles may see drafts, so drafts are listed, marked.
 */

export const headers = () => ({
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  // `same-origin`, not `no-referrer`: the picks form's post keeps its Origin.
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

export const meta = () => [{ title: 'Add to your LMS course | Classmoji' }];

const ERRORS: Record<string, string> = {
  none_picked: 'Pick at least one item.',
  too_many: 'Your LMS takes one item here. Pick one.',
  unknown_item: 'One of those items is gone. Pick again.',
};

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const stateId = url.searchParams.get('state');
  const state = await ltiLaunch.readState<ltiDeepLink.DeepLinkState>(
    'deep-link',
    stateId,
    ticketBinding(request),
    { consume: false }
  );
  if (!state || !stateId) throw redirect('/lti/notice?reason=expired');
  const course = state.claims.contextTitle;
  const error = ERRORS[url.searchParams.get('error') ?? ''] ?? null;
  const gate = await deepLinkGate(request, state.classroomId);
  if (!gate.ok) {
    if (gate.reason === 'signed_out') {
      return { view: 'signed_out' as const, stateId, course, error: null };
    }
    return { view: 'refused' as const, stateId, course, error: null };
  }
  const items = await ltiDeepLink.deepLinkItems(state.classroomId);
  return {
    view: 'pick' as const,
    stateId,
    course,
    error,
    multiple: state.claims.acceptMultiple,
    framed: Boolean(state.frameStateId),
    items,
  };
};

const Item = ({
  name,
  item,
  multiple,
  checked,
  onChange,
}: {
  name: 'page' | 'quiz';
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
            <a
              href={`/?redirect=${encodeURIComponent(`/lti/deep-link?state=${data.stateId}`)}`}
              className="btn btn-primary w-full justify-center"
            >
              Sign in to Classmoji
            </a>
          </div>
        ) : data.view === 'refused' ? (
          <p className="mt-6 text-center text-sm text-ink-2" role="status">
            Only the class&rsquo;s owners and teachers can add its items to the LMS.
          </p>
        ) : data.items.pages.length === 0 && data.items.quizzes.length === 0 ? (
          <div className="py-12 text-center">
            <p className="font-medium text-ink-1">Nothing to add yet</p>
            <p className="text-sm text-ink-2">This class has no pages or quizzes.</p>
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
            {(
              [
                ['Pages', 'page', data.items.pages],
                ['Quizzes', 'quiz', data.items.quizzes],
              ] as const
            ).map(([heading, name, list]) =>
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
