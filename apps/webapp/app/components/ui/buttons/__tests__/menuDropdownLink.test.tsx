// @vitest-environment jsdom
/**
 * An actions menu with a link item (a download or a page of its own), MOUNTED
 * with antd's real Dropdown, `MenuDropdown` and `spendMenuKey`: the arrow keys
 * focus the link inside the item, and Enter on it is left to the browser, so
 * the link is followed. Enter on a plain item is still spent, and the
 * repeats of an Enter held on the trigger choose nothing.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import IconMore from '../IconMore';
import MenuDropdown from '../MenuDropdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
})) as unknown as typeof window.matchMedia;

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
  // Let Enter go: held on, its repeats stay spent into the next test.
  document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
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

/** Ends a closing popup's leave motion, as the browser's animation end does (jsdom runs none). */
const endMotion = async () => {
  // Let the leave motion start first: an end before it only ends the opening one.
  await settle();
  for (const popup of document.querySelectorAll('.ant-dropdown')) {
    act(() => {
      popup.dispatchEvent(new Event('animationend'));
      popup.dispatchEvent(new Event('transitionend'));
    });
  }
  await settle();
};

const KEY_CODES: Record<string, number> = { Enter: 13, ArrowDown: 40, Escape: 27 };
const key = (target: Element, name: string, repeat = false) => {
  const event = new KeyboardEvent('keydown', {
    key: name,
    repeat,
    bubbles: true,
    cancelable: true,
  });
  // jsdom's KeyboardEvent drops keyCode and which from the init; rc-menu reads `which`.
  Object.defineProperty(event, 'keyCode', { value: KEY_CODES[name] });
  Object.defineProperty(event, 'which', { value: KEY_CODES[name] });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

const chosen = vi.fn();
const mount = () =>
  act(() =>
    root.render(
      <MenuDropdown
        trigger={['click']}
        menu={{
          items: [
            { key: 'calculate', label: 'Calculate' },
            {
              key: 'export',
              label: (
                <a href="https://app.test/export.csv" download>
                  Export (CSV)
                </a>
              ),
            },
          ],
          onClick: spendMenuKey(({ key }) => chosen(key)),
        }}
      >
        <IconMore label="More actions" />
      </MenuDropdown>
    )
  );

const trigger = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;

async function openFromKeyboard() {
  trigger().focus();
  key(trigger(), 'Enter');
  act(() => trigger().click());
  await settle();
}

/** A mouse open: a pointer press, then a click that a pointer made (`detail` 1). */
async function openWithMouse() {
  act(() => {
    trigger().dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
  act(() => {
    trigger().dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    );
  });
  await settle();
}

const menu = () =>
  document.querySelector<HTMLElement>('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu');
const activeItems = () =>
  [...document.querySelectorAll('.ant-dropdown-menu-item-active')].map(e => e.textContent);

/** Enter on the focused link, then the click the browser sends it, as a browser does. */
function enterOnLink() {
  const link = document.activeElement as HTMLAnchorElement;
  const enter = key(link, 'Enter');
  if (!enter.defaultPrevented) {
    act(() => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
    });
  }
  return enter;
}

describe('a link item in an actions menu, from the keyboard', () => {
  beforeEach(() => chosen.mockClear());

  // MUTATION: spend Enter on a link too (no `a[href]` check) → the link is
  // cancelled and nothing downloads; this fails.
  it('leaves Enter on the link to the browser', async () => {
    mount();
    await openFromKeyboard();
    key(document.activeElement!, 'ArrowDown');
    // rc-menu focuses the link inside the item, on the next frame.
    await settle();
    expect(document.activeElement?.tagName).toBe('A');
    expect(document.activeElement?.textContent).toBe('Export (CSV)');
    const enter = enterOnLink();
    expect(enter.defaultPrevented).toBe(false);
    // MUTATION: choose the item on the keydown as well as on the browser's
    // click → onClick runs twice; this fails.
    expect(chosen.mock.calls).toEqual([['export']]);
  }, 30_000);

  // MUTATION: keep the menu mounted between opens → the second keyboard open
  // lands on the remembered item's <li>, Enter there is spent, and nothing
  // downloads; this fails.
  it('can follow the link twice in a row from the keyboard', async () => {
    mount();
    for (let round = 0; round < 2; round++) {
      await openFromKeyboard();
      expect(document.activeElement?.textContent).toBe('Calculate');
      key(document.activeElement!, 'ArrowDown');
      await settle();
      expect(document.activeElement?.tagName).toBe('A');
      expect(enterOnLink().defaultPrevented).toBe(false);
      await endMotion();
      expect(document.querySelector('.ant-dropdown-menu')).toBeNull();
    }
    expect(chosen.mock.calls).toEqual([['export'], ['export']]);
  }, 30_000);

  // MUTATION: keep the menu mounted between opens → the item focused on the
  // keyboard visit is drawn active on the mouse open; this fails.
  it('draws no item active on a mouse open after a keyboard visit', async () => {
    mount();
    await openFromKeyboard();
    key(document.activeElement!, 'ArrowDown');
    await settle();
    key(document.activeElement!, 'Escape');
    await endMotion();
    expect(document.querySelector('.ant-dropdown-menu')).toBeNull();
    await openWithMouse();
    expect(menu()).not.toBeNull();
    expect(activeItems()).toEqual([]);
    expect(menu()!.contains(document.activeElement)).toBe(false);
  }, 30_000);

  // MUTATION: drop the `detail` 0 click from keyboardOpen → a screen reader's
  // activation after a pointer press opens a menu that takes no focus; this fails.
  it('moves focus into a menu opened by a click with no pointer behind it', async () => {
    mount();
    // The last real input was a pointer, elsewhere on the page.
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    act(() => {
      trigger().dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 })
      );
    });
    await settle();
    expect(menu()?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe('Calculate');
  }, 30_000);

  it('still spends Enter on a plain item', async () => {
    mount();
    await openFromKeyboard();
    expect(document.activeElement?.textContent).toBe('Calculate');
    const enter = key(document.activeElement!, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(chosen).toHaveBeenCalledWith('calculate');
  }, 30_000);

  // MUTATION: leave the menu's onClick unwrapped → each repeat chooses the
  // focused first item (on the grading page, Autograde); this fails.
  it('chooses nothing on the repeats of an Enter held on the trigger', async () => {
    mount();
    await openFromKeyboard();
    for (let i = 0; i < 4; i++) {
      key(document.activeElement ?? document.body, 'Enter', true);
      await settle();
    }
    expect(chosen).not.toHaveBeenCalled();
  }, 30_000);

  // MUTATION: spend only the repeat that reached the item → the next presses
  // the button, focused again as the menu closed, and it opens and closes for
  // as long as Enter is held; this fails.
  it('does not reopen on the repeats of an Enter held on the trigger', async () => {
    mount();
    await openFromKeyboard();
    let opened = 0;
    const count = () => opened++;
    trigger().addEventListener('click', count);
    for (let i = 0; i < 4; i++) {
      const target = document.activeElement ?? document.body;
      const repeat = key(target, 'Enter', true);
      // What a browser does with a keydown on a button that nothing spent.
      if (target === trigger() && !repeat.defaultPrevented) act(() => trigger().click());
      await settle();
    }
    expect(opened).toBe(0);
  }, 30_000);
});

describe('closing an actions menu', () => {
  beforeEach(() => chosen.mockClear());

  // MUTATION: leave the focus where the menu was → it is gone with the menu
  // and the next Tab starts from the top of the page; these fail.
  it('returns focus to the button on Escape', async () => {
    mount();
    await openFromKeyboard();
    expect(menu()!.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, 'Escape');
    expect(document.activeElement).toBe(trigger());
    await endMotion();
    expect(document.activeElement).toBe(trigger());
  }, 30_000);

  it('returns focus to the button on Escape from a link in an item', async () => {
    mount();
    await openFromKeyboard();
    key(document.activeElement!, 'ArrowDown');
    await settle();
    expect(document.activeElement?.tagName).toBe('A');
    key(document.activeElement!, 'Escape');
    expect(document.activeElement).toBe(trigger());
  }, 30_000);

  it('has the button focused as an item is chosen, so a dialog gives focus back to it', async () => {
    mount();
    await openFromKeyboard();
    key(document.activeElement!, 'Enter');
    expect(chosen).toHaveBeenCalledWith('calculate');
    expect(document.activeElement).toBe(trigger());
  }, 30_000);

  it('leaves focus that is already elsewhere on the page alone', async () => {
    mount();
    await openFromKeyboard();
    const other = document.createElement('button');
    document.body.appendChild(other);
    other.focus();
    key(other, 'Escape');
    expect(document.activeElement).toBe(other);
  }, 30_000);
});
