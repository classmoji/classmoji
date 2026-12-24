// @vitest-environment jsdom
/**
 * The peek drawer opened from an item of an actions menu (the assignment
 * page's "Linked pages"), MOUNTED with antd's real Dropdown and
 * `MenuDropdown`: when the drawer closes, focus goes back to the menu's
 * trigger, not to the item, which sits in a popup that is gone by then.
 * Opened from a plain button, focus goes back to that button.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => undefined,
}));

import PagePeekProvider, { usePagePeek } from '../PagePeekProvider';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

let container: HTMLDivElement;
let root: Root;
// rc-menu moves focus only among items it finds laid out (an offsetParent);
// jsdom lays nothing out, so every element here sits in its parent.
const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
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

const key = (target: Element, name: string, which: number) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  // jsdom's KeyboardEvent drops keyCode and which from the init; rc-menu reads `which`.
  Object.defineProperty(event, 'keyCode', { value: which });
  Object.defineProperty(event, 'which', { value: which });
  act(() => {
    target.dispatchEvent(event);
  });
};

function LinkedPages() {
  const peek = usePagePeek();
  return (
    <>
      <MenuDropdown
        trigger={['click']}
        menu={{
          items: [{ key: 'p-1', label: 'Lab 1' }],
          onClick: spendMenuKey(() => peek?.openPeek({ pageId: 'p-1', title: 'Lab 1' })),
        }}
      >
        <button type="button">Linked pages</button>
      </MenuDropdown>
      <button type="button" onClick={() => peek?.openPeek({ pageId: 'p-2', title: 'Lab 2' })}>
        Lab 2
      </button>
    </>
  );
}

const mount = () =>
  act(() =>
    root.render(
      <PagePeekProvider classSlug="cs52" rolePath="/student" pagesUrl="https://pages.test">
        <LinkedPages />
      </PagePeekProvider>
    )
  );

const button = (name: string) =>
  [...container.querySelectorAll('button')].find(b => b.textContent === name)!;
const drawer = () => document.querySelector('[data-cm-page-peek] [role="dialog"]');
const closeDrawer = async () => {
  act(() =>
    document
      .querySelector<HTMLButtonElement>(
        '[data-cm-page-peek] button[aria-label="Close page preview"]'
      )!
      .click()
  );
  await settle();
};

describe('the peek drawer opened from an actions menu', () => {
  // MUTATION: put focus back on the element that had it at open (the menu
  // item) → focus drops to <body> once the popup is gone; this fails.
  it('gives focus back to the menu’s trigger on close', async () => {
    mount();
    button('Linked pages').focus();
    key(button('Linked pages'), 'Enter', 13);
    act(() => button('Linked pages').click());
    await settle();
    const item = document.activeElement!;
    expect(item.closest('.ant-dropdown')).not.toBeNull();
    key(item, 'Enter', 13);
    await settle();
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');
    await closeDrawer();
    expect(drawer()).toBeNull();
    expect(document.activeElement).toBe(button('Linked pages'));
  }, 30_000);

  it('gives focus back to a plain button on close', async () => {
    mount();
    button('Lab 2').focus();
    act(() => button('Lab 2').click());
    await settle();
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 2');
    await closeDrawer();
    expect(document.activeElement).toBe(button('Lab 2'));
  }, 30_000);
});
