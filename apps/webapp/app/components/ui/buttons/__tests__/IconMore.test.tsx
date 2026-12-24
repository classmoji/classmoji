// @vitest-environment jsdom
/**
 * The kebab trigger keeps a row's own Enter/Space toggle from firing, and lets
 * every other key reach `window`, where antd's Dropdown reads Tab (into the
 * menu) and Escape (close, focus back on the trigger).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: IconMore } = await import('../IconMore');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function press(target: Element, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

describe('IconMore', () => {
  it('stops Enter and Space at the trigger, and lets Tab and Escape reach the row and window', () => {
    const rowKeys: string[] = [];
    const ownKeys: string[] = [];
    act(() =>
      root.render(
        <div role="button" tabIndex={0} onKeyDown={e => rowKeys.push(e.key)}>
          <IconMore label="More actions" onKeyDown={e => ownKeys.push(e.key)} />
        </div>
      )
    );
    const windowKeys: string[] = [];
    const onWindow = (e: KeyboardEvent) => windowKeys.push(e.key);
    window.addEventListener('keydown', onWindow);
    try {
      const trigger = container.querySelector('button[aria-label="More actions"]')!;
      for (const key of ['Enter', ' ', 'Tab', 'Escape', 'ArrowDown']) press(trigger, key);
      // The Dropdown's own handler (cloned onto the trigger) sees every key.
      expect(ownKeys).toEqual(['Enter', ' ', 'Tab', 'Escape', 'ArrowDown']);
      expect(rowKeys).toEqual(['Tab', 'Escape', 'ArrowDown']);
      expect(windowKeys).toEqual(['Tab', 'Escape', 'ArrowDown']);
    } finally {
      window.removeEventListener('keydown', onWindow);
    }
  });

  it('stops a click at the trigger', () => {
    const rowClick = vi.fn();
    const ownClick = vi.fn();
    act(() =>
      root.render(
        <div onClick={rowClick}>
          <IconMore label="More actions" onClick={ownClick} />
        </div>
      )
    );
    act(() => (container.querySelector('button') as HTMLButtonElement).click());
    expect(ownClick).toHaveBeenCalledTimes(1);
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('draws its icon in a theme ink, which switches with dark mode', () => {
    act(() => root.render(<IconMore label="More actions" />));
    const cls = container.querySelector('button')!.className;
    expect(cls).toContain('text-ink-3');
    expect(cls).not.toMatch(/gray-|neutral-|dark:/);
  });
});
