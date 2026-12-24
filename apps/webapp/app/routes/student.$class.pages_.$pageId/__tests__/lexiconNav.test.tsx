// @vitest-environment jsdom
/**
 * The student views around the docked reader while its frame shows the class's
 * Lexicon page, MOUNTED in jsdom:
 *  - the page view's own breadcrumb names the Lexicon, and Ask Moji is told of
 *    no page; the next `page-nav` gives back the page's title and entry;
 *  - the Pages view (docked front page) tells Ask Moji of no page either.
 * A `lexicon-nav` of another classroom changes nothing. The same while the
 * frame shows a deck opened from a page (`deck-nav`, from the slides app): the
 * breadcrumb names the deck, Ask Moji is told of no page, and the next page
 * (a `page-nav`, the deck's back arrow, or another page opened here) gives
 * them back.
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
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

const SLIDES = 'https://slides.test';
/** The root loader's data: it names the slides app (`askMoji.slidesUrl`). */
const ROOT_DATA = { askMoji: { slidesUrl: `${SLIDES}/` } };

const mount = async (path: string, element: React.ReactElement) => {
  const router = createMemoryRouter(
    [{ id: 'root', element: <Outlet />, loader: () => ROOT_DATA, children: [{ path, element }] }],
    { initialEntries: [path], hydrationData: { loaderData: { root: ROOT_DATA } } }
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
const send = (data: unknown, origin = PAGES_URL) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data, origin, source: frame().contentWindow })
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

const DECK_NAV = { type: 'classmoji:deck-nav', id: 'deck-1', title: 'Week 1 slides' };
const DECK_AS_VIEWING = { kind: 'deck', id: 'deck-1', title: 'Week 1 slides' };
const DECK_BACK = { type: 'classmoji:deck-back' };

describe('the student page view on a deck opened from the page', () => {
  /** The route, re-rendered with another page's loader data by `open`. */
  let open: (page: { id: string; title: string }) => void = () => {};
  const Routed = () => {
    const [page, setPage] = useState({ id: 'p-1', title: 'Syllabus' });
    open = next => setPage(next);
    return (
      <StudentPage
        loaderData={
          {
            page,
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
  };
  const mountPage = () => mount('/student/cs52/pages/p-1', <Routed />);

  // MUTATION: leave the deck out of the breadcrumb, or keep telling Ask Moji
  // of the page while the deck shows → this fails.
  it('names the deck in the breadcrumb and tells Ask Moji of the deck, until a page again', async () => {
    await mountPage();
    send(DECK_NAV, SLIDES);
    expect(crumb()).toBe('Week 1 slides');
    expect(lastViewing()).toEqual(DECK_AS_VIEWING);

    send(pageNav('p-2', 'Week 2'));
    expect(crumb()).toBe('Week 2');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-2', title: 'Week 2' });
  });

  // MUTATION: keep the deck's title past its back arrow → this fails.
  it('gives the page back on the deck’s back arrow', async () => {
    await mountPage();
    send(DECK_NAV, SLIDES);
    send(DECK_BACK, SLIDES);
    expect(crumb()).toBe('Syllabus');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
  });

  // MUTATION: drop the reset on another page → the deck's title stays; this fails.
  it('forgets the deck when another page opens here', async () => {
    await mountPage();
    send(DECK_NAV, SLIDES);
    act(() => open({ id: 'p-3', title: 'Week 3' }));
    expect(crumb()).not.toBe('Week 1 slides');
    expect(lastViewing()).not.toBeNull();
  });

  // MUTATION: keep the deck when the Lexicon opens → the breadcrumb names the deck; this fails.
  it('names the Lexicon, not the deck, when the frame moves on to it', async () => {
    await mountPage();
    send(DECK_NAV, SLIDES);
    send(LEXICON_NAV);
    expect(crumb()).toBe('Lexicon');
    expect(lastViewing()).toBeNull();
  });

  // MUTATION: publish a deck with no id, or the page while it shows → this fails.
  it('tells Ask Moji of nothing for a deck that named no id', async () => {
    await mountPage();
    send({ type: 'classmoji:deck-nav', title: 'Week 1 slides' }, SLIDES);
    expect(crumb()).toBe('Week 1 slides');
    expect(lastViewing()).toBeNull();
  });

  it('ignores a deck title from another origin', async () => {
    await mountPage();
    send(DECK_NAV, 'https://evil.test');
    expect(crumb()).toBe('Syllabus');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
  });
});

describe('the Pages view (docked front page) on a deck opened from a page', () => {
  // MUTATION: keep telling Ask Moji of the page while a deck shows → this fails.
  it('tells Ask Moji of the deck while it shows, and of the page after', async () => {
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
          } as never
        }
        params={{ class: 'cs52' } as never}
        matches={[] as never}
      />
    );
    send(DECK_NAV, SLIDES);
    expect(lastViewing()).toEqual(DECK_AS_VIEWING);
    send(DECK_BACK, SLIDES);
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-home', title: 'Home' });
    send({ type: 'classmoji:deck-nav', title: 'Untitled' }, SLIDES);
    expect(lastViewing()).toBeNull();
    send(pageNav('p-home', 'Home'));
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-home', title: 'Home' });
  });
});
