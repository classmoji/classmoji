// @vitest-environment jsdom
/**
 * A repository's actions menu from the keyboard: Delete chosen with Enter opens
 * its confirm, and that Enter does not go on to press the confirm's focused
 * Delete button, so nothing is deleted until the person confirms.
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

const submit = vi.hoisted(() => vi.fn());
vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({ fetcher: { submit, state: 'idle' }, notify: vi.fn() }),
  useProportionalTable: ({ weights }: { weights: Record<string, number> }) => ({
    columnWidths: Object.fromEntries(Object.keys(weights).map(key => [key, '10%'])),
    containerProps: { ref: { current: null }, className: '', style: {} },
    overlayProps: { className: '', 'aria-hidden': true },
  }),
}));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({
  default: () => null,
}));
vi.mock('~/components/features/repositories/RepositoryFormDrawer', () => ({
  default: () => null,
}));

const { default: RepositoriesTable } = await import('../RepositoriesTable');

const REPO = {
  id: 'repo-1',
  title: 'Lab 1',
  slug: 'lab-1',
  type: 'INDIVIDUAL',
  is_published: true,
  assignments: [],
};

let container: HTMLDivElement;
let root: Root;
// rc-menu moves focus only among items it finds laid out (an offsetParent);
// jsdom lays nothing out, so every element here sits in its parent.
const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
  submit.mockClear();
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
  vi.useRealTimers();
});

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });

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

describe('RepositoriesTable actions menu, from the keyboard', () => {
  it('opens the delete confirm on Enter and deletes nothing', async () => {
    act(() =>
      root.render(
        <App>
          <MemoryRouter initialEntries={['/admin/cs52-26f/repos']}>
            <Routes>
              <Route
                path="/:role/:class/repos"
                element={<RepositoriesTable repositories={[REPO]} />}
              />
            </Routes>
          </MemoryRouter>
        </App>
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]'
    )!;
    trigger.focus();
    // Enter on a button is a click, after the key.
    key(trigger, { key: 'Enter', keyCode: 13 });
    act(() => trigger.click());
    await settle();

    const menu = document.querySelector<HTMLElement>('.ant-dropdown-menu')!;
    // Opened, the menu focuses its first item (Autograde); Delete is two down.
    expect(document.activeElement?.textContent).toBe('Autograde');
    const item = [...menu.querySelectorAll<HTMLElement>('.ant-dropdown-menu-item')].find(
      el => el.textContent === 'Delete'
    )!;
    for (let step = 0; step < 2; step++) {
      key(document.activeElement!, { key: 'ArrowDown', keyCode: 40 });
      await settle();
    }
    expect(document.activeElement).toBe(item);

    const enter = key(item, { key: 'Enter', keyCode: 13 });
    await settle();

    // jsdom runs no default action, so the key being spent is what this checks;
    // a browser would go on to press the button the confirm focuses.
    expect(enter.defaultPrevented).toBe(true);
    const confirm = document.querySelector('.ant-modal-confirm');
    expect(confirm?.querySelector('.ant-modal-confirm-title')?.textContent).toMatch(/^Delete /);
    // The confirm is open with its Cancel button focused, and nothing was sent.
    expect(document.activeElement?.textContent).toBe('Cancel');
    expect(confirm?.contains(document.activeElement)).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    // Mounting antd's table in jsdom is slow when the suite runs beside others.
  }, 30_000);
});
