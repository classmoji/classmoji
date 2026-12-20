// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RecentlyEditedItem, RecentlyViewedItem } from '@classmoji/services';
import RecentContentCard from '../RecentContentCard';

const editedItem = (overrides: Partial<RecentlyEditedItem> = {}): RecentlyEditedItem => ({
  kind: 'page',
  id: 'page-1',
  title: 'Syllabus',
  href: '/admin/cs31/pages/page-1?from=dashboard',
  external: false,
  editedAt: new Date('2026-12-01T12:00:00'),
  ...overrides,
});

const viewedItem = (overrides: Partial<RecentlyViewedItem> = {}): RecentlyViewedItem => ({
  kind: 'assignment',
  id: 'a1',
  title: 'Problem Set 4',
  href: '/admin/cs31/assignments/a1?from=dashboard',
  external: false,
  viewedAt: new Date('2026-12-01T12:00:00'),
  assignmentType: 'REPO',
  ...overrides,
});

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

const render = (props: Partial<React.ComponentProps<typeof RecentContentCard>> = {}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <RecentContentCard edited={[]} viewed={[]} {...props} />
      </MemoryRouter>
    );
  });
};

describe('RecentContentCard', () => {
  it('opens on the Recently edited tab by default', () => {
    render({ edited: [editedItem()] });
    expect(container.textContent).toContain('Syllabus');
    expect(container.textContent).toContain("Content you've changed recently");
  });

  it('shows its own empty state when nothing has been edited yet', () => {
    render({ edited: [] });
    expect(container.textContent).toContain('Nothing edited yet');
  });

  it('switches to the Recently viewed tab and shows its own items and empty state', () => {
    render({ edited: [editedItem()], viewed: [] });
    const tab = [...container.querySelectorAll('button')].find(el =>
      el.textContent?.includes('Recently viewed')
    );
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('Nothing viewed yet');
    expect(container.textContent).not.toContain('Syllabus');
  });

  it('shows a viewed item once switched to that tab', () => {
    render({ viewed: [viewedItem()] });
    const tab = [...container.querySelectorAll('button')].find(el =>
      el.textContent?.includes('Recently viewed')
    );
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('Problem Set 4');
  });

  it('links an item\'s own title to its own href', () => {
    render({ edited: [editedItem({ href: '/admin/cs31/pages/page-9?from=dashboard' })] });
    const link = [...container.querySelectorAll('a')].find(a => a.textContent?.includes('Syllabus'));
    expect(link?.getAttribute('href')).toBe('/admin/cs31/pages/page-9?from=dashboard');
  });
});
