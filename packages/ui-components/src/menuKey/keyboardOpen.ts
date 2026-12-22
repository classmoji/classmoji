import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Whether the last thing the person did was press a key (true) or point
 * (false): a menu opened right after a key was opened from the keyboard.
 * A click with no pointer behind it (`detail` 0: Enter or Space on a button,
 * or a screen reader's activation, which sends no key to the page) counts as
 * a key. Read on the document in the capture phase, so a trigger that stops
 * its own keys (`IconMore`) is still heard, and before the trigger's own
 * click opens the menu.
 */
let fromKeyboard = false;
let lastKey: string | null = null;
let listeners = 0;
const onKey = (event: KeyboardEvent) => {
  lastKey = event.key;
  if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) fromKeyboard = true;
};
const onPointer = () => {
  fromKeyboard = false;
};
const onClick = (event: MouseEvent) => {
  if (event.detail === 0) fromKeyboard = true;
};

function listen() {
  if (listeners++ === 0) {
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('click', onClick, true);
  }
  return () => {
    if (--listeners === 0) {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('click', onClick, true);
    }
  };
}

/**
 * Gives focus back to the menu's button as the menu closes. antd leaves it on
 * the item, which goes with the menu: focus then falls to the page, and a
 * dialog the item opened has nothing to return it to. Done as the menu closes,
 * before that dialog mounts. Focus already outside the menu stays where it is
 * (a click elsewhere closed it), and so does focus on a link chosen with
 * Enter: the browser follows the link only while it has focus.
 */
function returnFocus(opener: HTMLElement | null) {
  const active = document.activeElement;
  if (!opener?.isConnected || !active?.closest('[role="menu"]')) return;
  if (lastKey === 'Enter' && active.closest('a[href]')) return;
  opener.focus({ preventScroll: true });
}

/**
 * Props for a Dropdown that moves focus into its menu only when it was opened
 * from the keyboard, so the arrow keys move through the items at once. Opened
 * with the mouse, focus stays on the trigger and no item is drawn active.
 * Every open mounts a fresh menu (`destroyOnHidden`): a menu kept between
 * opens remembers the item last focused, draws it active on a mouse open and
 * lands on it (not on the first item, nor inside its link) on a keyboard one.
 * Closed with focus inside the menu, the button that opened it gets it back.
 * Spread them on the Dropdown: `<Dropdown {...useKeyboardOpenFocus()} …>`.
 */
export function useKeyboardOpenFocus(): {
  autoFocus: boolean;
  destroyOnHidden: true;
  onOpenChange: (open: boolean) => void;
} {
  const [autoFocus, setAutoFocus] = useState(false);
  useEffect(listen, []);
  // Set with the open itself: the Dropdown reads `autoFocus` as it opens.
  const opener = useRef<HTMLElement | null>(null);
  const onOpenChange = useCallback((open: boolean) => {
    if (open) {
      opener.current = document.activeElement as HTMLElement | null;
      setAutoFocus(fromKeyboard);
    } else {
      returnFocus(opener.current);
      opener.current = null;
    }
  }, []);
  return { autoFocus, destroyOnHidden: true, onOpenChange };
}
