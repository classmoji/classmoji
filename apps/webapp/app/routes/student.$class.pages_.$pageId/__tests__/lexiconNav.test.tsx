// @vitest-environment jsdom
/**
 * The student views around the docked reader while its frame shows the class's
 * Lexicon page, MOUNTED in jsdom:
 *  - the page view's own breadcrumb names the Lexicon, and Ask Moji is told of
 *    no page; the next `page-nav` gives back the page's title and entry;
 *  - the Pages view (docked front page) tells Ask Moji of no page either.
 * A `lexicon-nav` of another classroom changes nothing.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewing = vi.hoisted(() => vi.fn());

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components/features/ask-moji/viewing', () => ({
  useAskMojiViewing: (input: unknown) => viewing(input),
}));
vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('~/utils/routeAuth.server', () => ({ requireClassroomMember: vi.fn() }));
vi.mock('~/utils/pagesNav.server', () => ({ loadPagesNav: vi.fn() }));

import StudentPage from '../route';
import StudentPages from '../../student.$class.pages/route';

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

const PAGES_URL = 'https://pages.test';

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

const mount = async (path: string, element: React.ReactElement) => {
  const router = createMemoryRouter([{ path, element }], { initialEntries: [path] });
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
  container.querySelector('nav[aria-label="Breadcrumb"] span.font-semibold')?.textContent;
const lastViewing = () => viewing.mock.calls.at(-1)?.[0];

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };
const pageNav = (pageId: string, title: string) => ({
  type: 'classmoji:page-nav',
  classroomSlug: 'cs52',
  pageId,
  pageSlug: null,
  title,
});

describe('the student page view on the Lexicon page', () => {
  const mountPage = () =>
    mount(
      '/student/cs52/pages/p-1',
      <StudentPage
        loaderData={
          {
            page: { id: 'p-1', title: 'Syllabus' },
            pagesUrl: PAGES_URL,
            siteOrigin: null,
            siteSlugByPageId: {},
            module: null,
            assignment: null,
          } as never
        }
        params={{ class: 'cs52' } as never}
        matches={[] as never}
      />
    );

  it('names the Lexicon in the breadcrumb and tells Ask Moji of no page, until a page again', async () => {
    await mountPage();
    expect(crumb()).toBe('Syllabus');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });

    send(LEXICON_NAV);
    expect(crumb()).toBe('Lexicon');
    expect(lastViewing()).toBeNull();

    send(pageNav('p-2', 'Week 2'));
    expect(crumb()).toBe('Week 2');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-2', title: 'Week 2' });
  });

  it("ignores another classroom's Lexicon nav", async () => {
    await mountPage();
    send({ ...LEXICON_NAV, classroomSlug: 'cs99' });
    expect(crumb()).toBe('Syllabus');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
  });
});

describe('the Pages view (docked front page) on the Lexicon page', () => {
  it('tells Ask Moji of no page while the Lexicon shows, and of the page after', async () => {
    await mount(
      '/student/cs52/pages',
      <StudentPages
        loaderData={
          {
            homePage: { id: 'p-home', title: 'Home', slug: 'home' },
            pages: [],
            pagesUrl: PAGES_URL,
            siteOrigin: null,
            siteSlugByPageId: {},
            hasLexicon: true,
            rolePath: '/student',
          } as never
        }
        params={{ class: 'cs52' } as never}
        matches={[] as never}
      />
    );
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-home', title: 'Home' });

    send(LEXICON_NAV);
    expect(lastViewing()).toBeNull();

    send(pageNav('p-home', 'Home'));
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-home', title: 'Home' });
  });
});
