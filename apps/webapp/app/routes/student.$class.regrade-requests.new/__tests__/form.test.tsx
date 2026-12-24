// @vitest-environment jsdom
/**
 * The regrade form closes as its request is sent; the global fetcher reports
 * the answer. A refused request opens the form again with what was typed, and
 * one that is in goes on to the list. Opened again before the answer, it sends
 * nothing until that answer comes.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  submit: vi.fn(),
  data: undefined as unknown,
  sending: false,
  key: 'first',
  visible: false,
}));

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => mocks.navigate,
  useParams: () => ({ class: 'cs1' }),
  useLocation: () => ({ key: mocks.key, state: { assignment: { id: 'gra-1' } } }),
}));
vi.mock('~/hooks', async () => {
  const real = await import('~/hooks/useDisclosure');
  return {
    useDisclosure: () => {
      const modal = real.useDisclosure();
      mocks.visible = modal.visible;
      return modal;
    },
    useGlobalFetcher: () => ({
      fetcher: {
        data: mocks.data,
        submit: mocks.submit,
        state: mocks.sending ? 'submitting' : 'idle',
        formAction: mocks.sending ? '/student/cs1/regrade-requests/new' : undefined,
      },
    }),
  };
});
vi.mock('@trigger.dev/sdk', () => ({ tasks: {} }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('~/utils/helpers', () => ({}));
vi.mock('~/utils/auditActor.server', () => ({}));
vi.mock('@classmoji/auth/refusal-audit', () => ({}));

const { default: Form } = await import('../route');

let root: Root;
let container: HTMLElement;
const loaderData = { studentAssignments: [{ id: 'gra-1', assignment: { title: 'Lab 1' } }] };
const render = () =>
  act(async () => root.render(createElement(Form as never, { loaderData } as never)));
const answer = (data: unknown) => {
  Object.assign(mocks, { data, sending: false });
  return render();
};
const comment = () => document.querySelector<HTMLTextAreaElement>('textarea')!;
const button = (text: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent === text)!;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= (() => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  })) as never;
  vi.clearAllMocks();
  Object.assign(mocks, { data: { error: 'an earlier answer' }, key: 'first', sending: false });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await render();
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    set.call(comment(), 'Please look at part 2');
    comment().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(mocks.visible).toBe(true);
  mocks.submit.mockImplementation(() => void (mocks.sending = true));
  await act(async () => button('Request regrade/resubmit').click());
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('the regrade form', () => {
  it('closes as the request is sent, and goes to the list once it is in', async () => {
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      { student_comment: 'Please look at part 2', git_repo_assignment_id: 'gra-1' },
      expect.objectContaining({ method: 'POST' })
    );
    expect(mocks.visible).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    await answer({ success: 'Regrade/resubmit request submitted' });
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/student/cs1/regrade-requests');
  });

  it('opens again with what was typed when the request is refused, its Cancel working', async () => {
    await answer({ ok: false, error: 'Your session has ended.' });
    expect(mocks.visible).toBe(true);
    expect(comment().value).toBe('Please look at part 2');
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => button('Cancel').click());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(-1);
  });

  it('opened again before the answer: sends nothing until it comes, then clears the text', async () => {
    mocks.key = 'second';
    await render();
    expect(mocks.visible).toBe(true);
    const send = button('Request regrade/resubmit') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await act(async () => send.click());
    expect(mocks.submit).toHaveBeenCalledOnce();
    await answer({ success: 'Regrade/resubmit request submitted' });
    expect(comment().value).toBe('');
    expect(send.disabled).toBe(true);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('opened again before a refusal: keeps the text and can be sent again', async () => {
    mocks.key = 'second';
    await render();
    await answer({ error: 'Your session has ended.' });
    expect(comment().value).toBe('Please look at part 2');
    await act(async () => button('Request regrade/resubmit').click());
    expect(mocks.submit).toHaveBeenCalledTimes(2);
  });
});
