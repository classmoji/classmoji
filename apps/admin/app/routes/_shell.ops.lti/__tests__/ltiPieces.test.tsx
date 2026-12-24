/** @vitest-environment jsdom */
/**
 * The pieces the Ops → LTI cards share: the one switch asks before it turns
 * anything off and names the sessions that end; a question takes focus, and
 * gives it back on Cancel, which also takes away an earlier refusal; an
 * action whose button goes leaves focus on its card.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { ConfirmSubmit, LaunchSwitch, StopPill, turnOffQuestion } from '~/components/lti';
import { useFetcher } from 'react-router';

let root: Root;
let box: HTMLElement;
let answer: { ok?: boolean; error?: string };
let posted: Record<string, string>[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  box = document.createElement('div');
  document.body.append(box);
  root = createRoot(box);
  answer = { ok: true };
  posted = [];
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

const settle = () => act(async () => void (await new Promise(done => setTimeout(done, 40))));
const button = (label: string) =>
  [...box.querySelectorAll('button')].find(b => b.textContent === label);
const press = async (label: string) => {
  const at = button(label)!;
  at.focus();
  await act(async () => at.click());
  await settle();
};

async function show(Page: () => React.ReactNode) {
  const router = createMemoryRouter([
    {
      path: '/',
      Component: Page,
      action: async ({ request }) => {
        posted.push(Object.fromEntries(await request.formData()) as Record<string, string>);
        return answer;
      },
    },
  ]);
  await act(async () => root.render(<RouterProvider router={router} />));
  await settle();
}

describe('turnOffQuestion', () => {
  it('names how many sessions end', () => {
    expect(turnOffQuestion(0)).toBe('Its launches stop. No learner session is open.');
    expect(turnOffQuestion(1)).toBe('Its launches stop, and 1 open learner session ends.');
    expect(turnOffQuestion(1200)).toBe('Its launches stop, and 1,200 open learner sessions end.');
  });
});

describe('LaunchSwitch', () => {
  const Card = ({ off }: { off: boolean }) => (
    <div id="card" tabIndex={-1}>
      <LaunchSwitch fields={{ installId: 'i1' }} off={off} openSessions={2} homeId="card" />
    </div>
  );

  it('asks before turning off, focused on the question, and posts only once confirmed', async () => {
    await show(() => <Card off={false} />);
    await press('Turn off');
    expect(posted).toEqual([]);
    expect(document.activeElement?.getAttribute('role')).toBe('group');
    expect(document.activeElement?.textContent).toContain('2 open learner sessions end');
    await press('Turn off');
    expect(posted).toEqual([{ installId: 'i1', intent: 'disable', disabled: 'true' }]);
    expect(document.activeElement).toBe(button('Turn off'));
  });

  it('turns on without a question', async () => {
    await show(() => <Card off />);
    await press('Turn on');
    expect(posted).toEqual([{ installId: 'i1', intent: 'disable', disabled: 'false' }]);
  });

  it('gives focus back on Cancel, and takes an earlier refusal away', async () => {
    answer = { error: 'That is not possible.' };
    await show(() => <Card off={false} />);
    await press('Turn off');
    await press('Turn off');
    expect(box.querySelector('[role=alert]')?.textContent).toBe('That is not possible.');
    await press('Cancel');
    expect(box.querySelector('[role=alert]')).toBeNull();
    expect(document.activeElement).toBe(button('Turn off'));
  });
});

it('leaves focus on the card when the action takes its button away', async () => {
  const Page = () => {
    const fetcher = useFetcher<{ ok?: boolean }>();
    const [gone, setGone] = useState(false);
    if (fetcher.data?.ok && !gone) setGone(true);
    return (
      <div id="card" tabIndex={-1}>
        {gone ? 'Approved' : null}
        {gone ? null : (
          <ConfirmSubmit
            fetcher={fetcher}
            fields={{ intent: 'approve' }}
            label="Approve"
            confirmLabel="Approve link"
            question="Sure?"
            homeId="card"
          />
        )}
      </div>
    );
  };
  await show(Page);
  await press('Approve');
  await press('Approve link');
  expect(box.textContent).toContain('Approved');
  expect(document.activeElement?.id).toBe('card');
});

describe('StopPill', () => {
  const platform = { id: 'p1', name: 'Canvas' };
  it.each([
    ['platform_off', 'Canvas is turned off', '/ops/lti#platform-p1'],
    ['install_off', 'Install turned off', '/ops/lti/installs#install-i1'],
    [
      'install_not_approved',
      'Its install waits for you to approve',
      '/ops/lti/installs#install-i1',
    ],
  ] as const)('%s: says so, linked to where it is changed', async (stop, words, href) => {
    await show(() => <StopPill stop={stop} platform={platform} installId="i1" />);
    expect(box.querySelector('a')?.textContent).toBe(words);
    expect(box.querySelector('a')?.getAttribute('href')).toBe(href);
  });
});
