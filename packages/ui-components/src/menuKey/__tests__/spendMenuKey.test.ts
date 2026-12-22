// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spendMenuKey } from '../spendMenuKey.ts';

type Info = Parameters<ReturnType<typeof spendMenuKey>>[0];

const info = (
  type: string,
  init: { key?: string; repeat?: boolean; target?: EventTarget | null } = {}
) => {
  const domEvent = {
    type,
    key: init.key ?? 'Enter',
    repeat: init.repeat ?? false,
    target: init.target ?? null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  return { key: 'delete', keyPath: ['delete'], item: {}, domEvent } as never as Info & {
    domEvent: {
      preventDefault: ReturnType<typeof vi.fn>;
      stopPropagation: ReturnType<typeof vi.fn>;
    };
  };
};

/** A keydown reaching the window, as a held key's repeat does. */
const keydown = (key: string, repeat: boolean) => {
  const event = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event;
};
const keyup = (key: string) =>
  document.body.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));

afterEach(() => keyup('Enter'));

describe('spendMenuKey', () => {
  it('spends the key of an item chosen from the keyboard, then runs the handler', () => {
    const onClick = vi.fn();
    const chosen = info('keydown');
    spendMenuKey(onClick)(chosen);
    expect(chosen.domEvent.preventDefault).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledWith(chosen);
  });

  it('leaves a mouse click alone', () => {
    const onClick = vi.fn();
    const clicked = info('click');
    spendMenuKey(onClick)(clicked);
    expect(clicked.domEvent.preventDefault).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledWith(clicked);
  });

  it('never chooses an item on the repeat of a held key, nor lets it reach an ancestor', () => {
    const onClick = vi.fn();
    const repeat = info('keydown', { repeat: true });
    spendMenuKey(onClick)(repeat);
    expect(repeat.domEvent.preventDefault).toHaveBeenCalledOnce();
    expect(repeat.domEvent.stopPropagation).toHaveBeenCalledOnce();
    expect(onClick).not.toHaveBeenCalled();
    // MUTATION: leave the later repeats alone → each would press the menu's
    // button, focused again as the menu closed, and reopen it; this fails.
    expect(keydown('Enter', true).defaultPrevented).toBe(true);
    keyup('Enter');
    expect(keydown('Enter', true).defaultPrevented).toBe(false);
  });

  it('leaves Enter on a button in an item, or in a confirm it opened, to that button', () => {
    const button = document.createElement('button');
    const icon = document.createElement('span');
    button.append(icon);
    const onClick = vi.fn();
    for (const target of [button, icon]) {
      const pressed = info('keydown', { target });
      spendMenuKey(onClick)(pressed);
      expect(pressed.domEvent.preventDefault).not.toHaveBeenCalled();
    }
    expect(onClick).not.toHaveBeenCalled();
  });

  it('leaves Enter on a link in an item alone, so the link is followed', () => {
    const link = document.createElement('a');
    link.href = 'https://app.test/export.csv';
    const label = document.createElement('span');
    link.append(label);
    const onClick = vi.fn();
    for (const target of [link, label]) {
      const chosen = info('keydown', { target });
      spendMenuKey(onClick)(chosen);
      expect(chosen.domEvent.preventDefault).not.toHaveBeenCalled();
    }
    // MUTATION: choose the item on the keydown too → the browser's click on the
    // link chooses it again, and onClick runs twice; this fails.
    expect(onClick).not.toHaveBeenCalled();
    spendMenuKey(onClick)(info('click', { target: link }));
    expect(onClick).toHaveBeenCalledOnce();
    // Nor are its repeats spent afterwards.
    expect(keydown('Enter', true).defaultPrevented).toBe(false);
    // An anchor with no address is no link: the key is spent as usual.
    const chosen = info('keydown', { target: document.createElement('a') });
    spendMenuKey(onClick)(chosen);
    expect(chosen.domEvent.preventDefault).toHaveBeenCalledOnce();
  });

  it('spends the repeats of the key that chose an item until it is let go', () => {
    spendMenuKey(vi.fn())(info('keydown'));
    // Held: each repeat would press the button the opened dialog focuses.
    expect(keydown('Enter', true).defaultPrevented).toBe(true);
    expect(keydown('Enter', true).defaultPrevented).toBe(true);
    // Another key, and a fresh press of the same key, go through.
    expect(keydown('Tab', true).defaultPrevented).toBe(false);
    expect(keydown('Enter', false).defaultPrevented).toBe(false);
    keyup('Enter');
    expect(keydown('Enter', true).defaultPrevented).toBe(false);
  });
});
