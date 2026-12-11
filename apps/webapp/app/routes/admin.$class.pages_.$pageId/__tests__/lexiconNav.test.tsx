// @vitest-environment jsdom
/**
 * The page editor window while its frame shows the class's Lexicon page,
 * MOUNTED in jsdom: a `lexicon-nav` from the frame names the Lexicon in the
 * breadcrumb and drops the page's own controls (status tag, the meta line with
 * Status, Copy link and Student menu, the page's recent readers) and its Ask
 * Moji viewing entry; the next `page-nav` gives them back. A `lexicon-nav` of
 * another classroom changes nothing.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewing = vi.hoisted(() => vi.fn());

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components', async () => {
  const { createElement } = await import('react');
  return { RecentViewers: () => createElement('div', { 'data-recent-viewers': '' }) };
});
vi.mock('~/components/layout/navigation/CommonLayout', async () => {
  const { createContext } = await import('react');
  // Two readers of the page: enough for the avatars to show.
  return {
    RecentViewersContext: createContext({
      viewers: [{ id: 'u1' }, { id: 'u2' }],
      groupByRole: false,
    }),
  };
});
vi.mock('~/components/features/ask-moji/viewing', () => ({
  useAskMojiViewing: (input: unknown) => viewing(input),
}));
vi.mock('~/utils/helpers', () => ({ assertClassroomAccess: vi.fn() }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show: vi.fn() }),
}));

import PageEditorWindow from '../route';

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
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const PAGES_URL = 'https://pages.test';
const LOADER_DATA = {
  page: {
    id: 'p-1',
    title: 'Syllabus',
    status: 'public' as const,
    shareUrl: 'https://cs52.site.test/syllabus',
    showInStudentMenu: true,
    createdBy: null,
    updatedAt: new Date('2026-12-01T12:00:00Z').toISOString(),
    linkedTo: [],
  },
  pagesUrl: PAGES_URL,
  module: null,
  assignment: null,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  viewing.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async () => {
  const router = createMemoryRouter(
    [
      {
        path: '/admin/:class/pages/:pageId',
        element: (
          <PageEditorWindow
            loaderData={LOADER_DATA as never}
            params={{ class: 'cs52' } as never}
            matches={[] as never}
          />
        ),
      },
    ],
    { initialEntries: ['/admin/cs52/pages/p-1'] }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
};

const frame = () => {
  const el = container.querySelector('iframe');
  if (!el) throw new Error('no frame');
  return el;
};
const send = (data: unknown) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data, origin: PAGES_URL, source: frame().contentWindow })
    );
  });
const crumb = () =>
  container.querySelector('nav[aria-label="Breadcrumb"] .font-semibold')?.textContent;
const statusSelect = () => container.querySelector('[aria-label="Page status"]');
const menuSwitch = () => container.querySelector('[aria-label="Show in the student menu"]');
const copyLink = () =>
  [...container.querySelectorAll('button')].find(b => b.textContent === 'Copy link') ?? null;
const lastViewing = () => viewing.mock.calls.at(-1)?.[0];
const avatars = () => container.querySelector('[data-recent-viewers]');

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };

describe('the page editor window on the Lexicon page', () => {
  it("names the Lexicon and drops the page's controls until the frame is on a page again", async () => {
    await mount();
    expect(crumb()).toBe('Syllabus');
    expect(statusSelect()).not.toBeNull();
    expect(menuSwitch()).not.toBeNull();
    expect(container.textContent).toContain('Public');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
    expect(avatars()).not.toBeNull();

    expect(copyLink()).not.toBeNull();

    send(LEXICON_NAV);
    expect(crumb()).toBe('Lexicon');
    expect(statusSelect()).toBeNull();
    expect(menuSwitch()).toBeNull();
    expect(copyLink()).toBeNull();
    expect(container.textContent).not.toContain('Public');
    expect(frame().getAttribute('title')).toBe('Lexicon');
    expect(lastViewing()).toBeNull();
    // The page's readers are not the Lexicon's.
    expect(avatars()).toBeNull();

    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-1',
      pageSlug: null,
      title: 'Syllabus',
    });
    expect(crumb()).toBe('Syllabus');
    expect(statusSelect()).not.toBeNull();
    expect(menuSwitch()).not.toBeNull();
    expect(frame().getAttribute('title')).toBe('Syllabus');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
    expect(avatars()).not.toBeNull();
  });

  it('hides Copy link while the frame is on another page this loader has not caught up with', async () => {
    await mount();
    expect(copyLink()).not.toBeNull();
    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-2',
      pageSlug: null,
      title: 'Week 2',
    });
    expect(crumb()).toBe('Week 2');
    // The loader data still names p-1: its link is not Week 2's.
    expect(copyLink()).toBeNull();
  });

  it("ignores another classroom's Lexicon nav", async () => {
    await mount();
    send({ ...LEXICON_NAV, classroomSlug: 'cs99' });
    expect(crumb()).toBe('Syllabus');
    expect(statusSelect()).not.toBeNull();
  });
});
