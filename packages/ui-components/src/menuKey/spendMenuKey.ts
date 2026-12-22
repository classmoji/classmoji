/** What a menu's `onClick` gets (antd's `MenuInfo`): the event that chose the item. */
interface MenuChoice {
  domEvent: { type: string; preventDefault(): void };
}

/**
 * Spends the repeats of a held key until it is let go (or the window loses
 * focus): a held Enter repeats its keydown, and each repeat would press
 * whatever has focus by then.
 */
function spendRepeats(key: string) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === key && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const stop = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== key) return;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', stop, true);
    window.removeEventListener('blur', stop);
  };
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', stop, true);
  window.addEventListener('blur', stop);
}

/**
 * A Dropdown menu's `onClick`, for a menu whose items open a dialog, a confirm
 * or a drawer. An item chosen with Enter fires `onClick` during that keydown;
 * a dialog it opens takes focus at once, and the same keypress then presses
 * the dialog's focused button (its Close, Cancel or OK), shutting it or
 * confirming it. This spends the key first, and the repeats of a held key
 * after it, and a repeat never chooses an item (nor reaches an ancestor's key
 * handler). The repeats after that one are spent too: the menu closes and gives
 * its button focus back, and they would open it again and again. A mouse click
 * is left alone, and so is Enter on a link in an item (the arrow keys focus the
 * link itself), which follows the link: the browser then clicks the link, and
 * that click chooses the item, so the keydown does not choose it too (it would
 * run `onClick` twice). A button in an item, or in a confirm it opened, is
 * pressed the same way.
 */
export function spendMenuKey<T extends MenuChoice>(onClick: (info: T) => void): (info: T) => void {
  return info => {
    const event = info.domEvent as T['domEvent'] &
      Partial<Pick<KeyboardEvent, 'key' | 'repeat' | 'target' | 'stopPropagation'>>;
    if (event.type === 'keydown') {
      if (onControl(event.target)) return;
      event.preventDefault();
      if (event.key) spendRepeats(event.key);
      if (event.repeat) {
        event.stopPropagation?.();
        return;
      }
    }
    onClick(info);
  };
}

const onControl = (target: EventTarget | null | undefined) =>
  typeof Element !== 'undefined' &&
  target instanceof Element &&
  target.closest('a[href], button') !== null;
