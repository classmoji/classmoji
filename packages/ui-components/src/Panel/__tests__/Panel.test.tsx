// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Panel } from '../Panel.tsx';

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

function renderPanel(element: React.ReactElement) {
  act(() => root.render(element));
  return container.firstElementChild as HTMLElement;
}

describe('Panel', () => {
  it('renders the resting-surface classes plus any className', () => {
    const div = renderPanel(<Panel className="p-5 sm:p-6">content</Panel>);
    expect(div.className).toContain('rounded-2xl');
    expect(div.className).toContain('bg-[var(--panel)]');
    expect(div.className).toContain('ring-[var(--line)]');
    expect(div.className).toContain('p-5 sm:p-6');
  });

  it('adds the shadow token only when elevated', () => {
    const div = renderPanel(<Panel elevated>content</Panel>);
    expect(div.className).toContain('shadow-[var(--shadow-card)]');
  });

  it('omits the shadow class by default', () => {
    const div = renderPanel(<Panel>content</Panel>);
    expect(div.className).not.toContain('shadow-');
  });

  it('applies a padding override via inline style', () => {
    const div = renderPanel(<Panel padding={12}>content</Panel>);
    expect(div.style.padding).toBe('12px');
  });

  it('renders as a div by default', () => {
    const el = renderPanel(<Panel>content</Panel>);
    expect(el.tagName).toBe('DIV');
  });

  it('renders as a section when asked', () => {
    const el = renderPanel(<Panel as="section">content</Panel>);
    expect(el.tagName).toBe('SECTION');
  });

  it('renders as an aside when asked', () => {
    const el = renderPanel(<Panel as="aside">content</Panel>);
    expect(el.tagName).toBe('ASIDE');
  });

  it('forwards a ref to the rendered element', () => {
    const ref = createRef<HTMLElement>();
    renderPanel(<Panel ref={ref}>content</Panel>);
    expect(ref.current?.tagName).toBe('DIV');
  });
});
