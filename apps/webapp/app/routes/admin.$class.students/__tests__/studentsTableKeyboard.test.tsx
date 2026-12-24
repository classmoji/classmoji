// @vitest-environment jsdom
/**
 * The LMS link actions menu from the keyboard: opened, it takes focus (so the
 * arrow keys move through its items), and an item chosen with Enter opens its
 * confirm without that Enter going on to press the button the confirm focuses.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { App } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no matchMedia; antd's breakpoint hook reads it.
window.matchMedia ??= (() => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
})) as unknown as typeof window.matchMedia;

vi.mock('~/components', async () => ({
  TableActionButtons: (await import('../../../components/ui/buttons/TableActionButtons')).default,
  UserThumbnailView: (await import('../../../components/features/profile/UserThumbnailView'))
    .default,
}));
const submit = vi.hoisted(() => vi.fn());
vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({ fetcher: { submit }, notify: vi.fn() }),
  useProportionalTable: ({ weights }: { weights: Record<string, number> }) => ({
    columnWidths: Object.fromEntries(Object.keys(weights).map(key => [key, '10%'])),
    containerProps: { ref: { current: null }, className: '', style: {} },
    overlayProps: { className: '', 'aria-hidden': true },
  }),
}));
vi.mock('~/constants', () => ({ ActionTypes: { REMOVE_USER: 'remove-user' } }));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => ({ show: vi.fn() }) };
});
vi.mock('@classmoji/auth/client', () => ({
  authClient: { admin: { impersonateUser: vi.fn() } },
}));
vi.mock('~/utils/impersonationReturn', () => ({ rememberImpersonationReturn: vi.fn() }));

const { default: StudentsTable } = await import('../StudentsTable');

const ROW = {
  id: 'student-1',
  name: 'Ada Lovelace',
  login: 'ada',
  email: 'ada@school.test',
  image: null,
  avatar_url: null,
  is_grader: false,
  has_accepted_invite: true,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
  submit.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });

describe('StudentsTable LMS link actions, from the keyboard', () => {
  it('focuses the open menu, and Enter on an item opens its confirm and keeps it open', async () => {
    act(() =>
      root.render(
        <App>
          <MemoryRouter initialEntries={['/admin/cs52-26f/students']}>
            <Routes>
              <Route
                path="/:role/:class/students"
                element={
                  <StudentsTable
                    students={[ROW]}
                    classroom={{ id: 'class-1' }}
                    query=""
                    isOwner
                    canManage
                    undoableLinks={[ROW.id]}
                  />
                }
              />
            </Routes>
          </MemoryRouter>
        </App>
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="LMS link actions"]'
    )!;
    trigger.focus();
    // Enter on a button is a click, after the key (the menu sees a keyboard open).
    act(() => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    act(() => trigger.click());
    await settle();

    const menu = document.querySelector<HTMLElement>('.ant-dropdown-menu')!;
    expect(menu).toBeTruthy();
    expect(menu.contains(document.activeElement)).toBe(true);

    const item = [...menu.querySelectorAll<HTMLElement>('.ant-dropdown-menu-item')].find(
      el => el.textContent === 'Undo LMS link'
    )!;
    // The arrow keys move focus onto an item (rc-menu, on the next frame).
    const key = (target: Element, init: KeyboardEventInit & { keyCode: number }) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      // jsdom's KeyboardEvent drops keyCode and which from the init; rc-menu reads `which`.
      Object.defineProperty(event, 'keyCode', { value: init.keyCode });
      Object.defineProperty(event, 'which', { value: init.keyCode });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    };
    key(document.activeElement!, { key: 'ArrowDown', keyCode: 40 });
    await settle();
    expect(document.activeElement).toBe(item);

    // Enter on the item: its confirm opens, and the key is spent there.
    const enter = key(item, { key: 'Enter', keyCode: 13 });
    await settle();

    expect(enter.defaultPrevented).toBe(true);
    expect(document.querySelector('.ant-modal-confirm-title')?.textContent).toBe('Undo LMS link');
    // A consequential confirm focuses Cancel.
    expect(document.activeElement?.textContent).toBe('Cancel');
    expect(submit).not.toHaveBeenCalled();
    // Mounting antd's table in jsdom is slow when the suite runs beside others.
  }, 30_000);
});
