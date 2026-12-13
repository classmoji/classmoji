// @vitest-environment jsdom
/**
 * ListRow: the shared compact list row (icon/avatar + title/caption + one
 * trailing action), extracted so dashboard, modules and assignments list
 * rows share one hover/rounding/bleed-padding treatment instead of each
 * hand-rolling it again.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ListRow from '../ListRow';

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

const render = (ui: React.ReactElement) => {
  act(() => {
    root.render(<ul>{ui}</ul>);
  });
  return container;
};

describe('ListRow', () => {
  it('renders a title, caption and action', () => {
    const el = render(
      <ListRow title="Problem Set 3" caption="Due tomorrow" action={<span>View</span>} />
    );
    expect(el.textContent).toContain('Problem Set 3');
    expect(el.textContent).toContain('Due tomorrow');
    expect(el.textContent).toContain('View');
  });

  it('omits the caption line and the action when neither is given', () => {
    const el = render(<ListRow title="Lab 1" />);
    expect(el.querySelector('li')!.children.length).toBe(1); // just the title block
  });

  it('renders the leading visual before the title', () => {
    const el = render(<ListRow leading={<span data-testid="icon">I</span>} title="Lab 1" />);
    const li = el.querySelector('li')!;
    expect(li.firstElementChild?.getAttribute('data-testid')).toBe('icon');
  });

  it('centers the row by default (items-center), not top-aligned', () => {
    const el = render(<ListRow title="Lab 1" />);
    expect(el.querySelector('li')!.className).toContain('items-center');
    expect(el.querySelector('li')!.className).not.toContain('items-start');
  });

  it('top-aligns a two-line row (items-start) and self-centers its action', () => {
    const el = render(
      <ListRow twoLine title="Lab 1" caption="Graded" action={<span>View</span>} />
    );
    const li = el.querySelector('li')!;
    expect(li.className).toContain('items-start');
    // The action is wrapped so it stays centered against the two-line text
    // block, unlike the leading visual, which top-aligns to the title.
    const actionWrapper = [...li.children].find(c => c.textContent === 'View');
    expect(actionWrapper?.className).toContain('self-center');
  });

  it('carries the shared hover fill and rounding', () => {
    const el = render(<ListRow title="Lab 1" />);
    const cls = el.querySelector('li')!.className;
    expect(cls).toContain('rounded-lg');
    expect(cls).toContain('hover:bg-stone-50');
    expect(cls).toContain('dark:hover:bg-neutral-800');
  });
});
