// @vitest-environment jsdom
/**
 * The page editor window while its frame shows the class's Lexicon page,
 * MOUNTED in jsdom: a `lexicon-nav` from the frame names the Lexicon in the
 * breadcrumb and drops the page's own controls (status tag, the meta line with
 * Status and Copy link, the page's recent readers) and its Ask
 * Moji viewing entry; the next `page-nav` gives them back. A `lexicon-nav` of
 * another classroom changes nothing. A deck's back arrow in the frame
 * (`classmoji:deck-back` from this frame's window, on the slides app's
 * origin) loads the frame anew on this route's page; from any other window or
 * origin it changes nothing. A Lexicon term's jump (`page-scroll`) out of
 * reach that brings the Lexicon page in, or lies below the frame, lands at the
 * frame's next height report, unless the frame has shown another document
 * since, and is let go at that report whatever its height; a page's own jump,
 * and one inside the Lexicon the frame shows, is never taken again. Every way
 * the Lexicon page leaves the frame (a page, a deck's back arrow, the route on
 * another page) makes the next Lexicon jump its arrival again.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, Outlet, RouterProvider, useParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewing = vi.hoisted(() => vi.fn());

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components', async () => {
  const { createElement } = await import('react');
  return {
    RecentViewers: () => createElement('div', { 'data-recent-viewers': '' }),
    BreadcrumbTrail: (await import('~/components/ui/links/BreadcrumbTrail')).default,
  };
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

/** The root loader's data: it names the slides app (`askMoji.slidesUrl`). */
let rootLoaderData: unknown = { askMoji: { slidesUrl: 'https://slides.test/' } };

/** The editor with the loader's page as the address names it (p-1 is LOADER_DATA's). */
const RoutedEditor = () => {
  const { pageId = 'p-1' } = useParams();
  const page =
    pageId === 'p-1' ? LOADER_DATA.page : { ...LOADER_DATA.page, id: pageId, title: pageId };
  return (
    <PageEditorWindow
      loaderData={{ ...LOADER_DATA, page } as never}
      params={{ class: 'cs52' } as never}
      matches={[] as never}
    />
  );
};

/**
 * The editor window. `routed`: its loader's page follows the address (the
 * route's loader run again); otherwise the loader's data stays p-1's, as a
 * loader that has not caught up.
 */
const mount = async ({ routed = false }: { routed?: boolean } = {}) => {
  const router = createMemoryRouter(
    [
      {
        id: 'root',
        element: <Outlet />,
        loader: () => rootLoaderData,
        children: [
          {
            path: '/admin/:class/pages/:pageId',
            element: routed ? (
              <RoutedEditor />
            ) : (
              <PageEditorWindow
                loaderData={LOADER_DATA as never}
                params={{ class: 'cs52' } as never}
                matches={[] as never}
              />
            ),
          },
        ],
      },
    ],
    {
      initialEntries: ['/admin/cs52/pages/p-1'],
      hydrationData: { loaderData: { root: rootLoaderData } },
    }
  );
  await act(async () => {
    root.render(<RouterProvider router={router} />);
  });
  return router;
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
const copyLink = () =>
  [...container.querySelectorAll('button')].find(b => b.textContent === 'Copy link') ?? null;
const lastViewing = () => viewing.mock.calls.at(-1)?.[0];
const avatars = () => container.querySelector('[data-recent-viewers]');

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };

it('lets the page, and a deck opened in its frame, go full screen', async () => {
  await mount();
  expect(frame().getAttribute('allow')).toBe(
    `clipboard-write; fullscreen ${PAGES_URL} https://slides.test`
  );
});

// MUTATION: no height on the window's card, or take every report → this fails.
it('keeps its height while the frame has the whole screen', async () => {
  await mount();
  const report = (height: number) =>
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height });
  const heights = () => [frame().parentElement?.style.minHeight, frame().style.height];
  report(5000);
  expect(heights()).toEqual(['5000px', '5000px']);
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: frame() });
  try {
    report(4000);
    expect(heights()).toEqual(['5000px', '5000px']);
  } finally {
    Reflect.deleteProperty(document, 'fullscreenElement');
  }
  report(300);
  expect(heights()).toEqual(['420px', '300px']);
});

describe('the page editor window on the Lexicon page', () => {
  it("names the Lexicon and drops the page's controls until the frame is on a page again", async () => {
    await mount();
    expect(crumb()).toBe('Syllabus');
    expect(statusSelect()).not.toBeNull();
    expect(container.textContent).toContain('Public');
    expect(lastViewing()).toEqual({ kind: 'page', id: 'p-1', title: 'Syllabus' });
    expect(avatars()).not.toBeNull();

    expect(copyLink()).not.toBeNull();

    send(LEXICON_NAV);
    expect(crumb()).toBe('Lexicon');
    expect(statusSelect()).toBeNull();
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

describe("the page editor window and a deck's back arrow", () => {
  const BACK = { type: 'classmoji:deck-back' };
  const sendFrom = (source: MessageEventSource | null, origin = 'https://slides.test') =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: BACK, origin, source }));
    });

  // MUTATION: drop the deck-back branch → the frame stays as it was; this fails.
  it("loads the frame anew on the route's page, the Lexicon's title gone", async () => {
    await mount();
    send(LEXICON_NAV);
    const before = frame();
    sendFrom(before.contentWindow);
    expect(frame()).not.toBe(before);
    expect(frame().getAttribute('src')).toContain('/cs52/p-1?');
    expect(crumb()).toBe('Syllabus');
  });

  it('ignores it from another window', async () => {
    await mount();
    const before = frame();
    sendFrom(window);
    expect(frame()).toBe(before);
  });

  // MUTATION: drop the slides origin check → the frame is loaded anew; this fails.
  it('ignores it from another origin in the frame, and with no slides app', async () => {
    await mount();
    const before = frame();
    sendFrom(before.contentWindow, 'https://evil.test');
    expect(frame()).toBe(before);
    act(() => root.unmount());
    root = createRoot(container);
    rootLoaderData = {};
    try {
      await mount();
      const again = frame();
      sendFrom(again.contentWindow);
      expect(frame()).toBe(again);
    } finally {
      rootLoaderData = { askMoji: { slidesUrl: 'https://slides.test/' } };
    }
  });
});

describe('the page editor window and a jump to a spot in its frame', () => {
  const JUMP = {
    type: 'classmoji:page-scroll',
    classroomSlug: 'cs52',
    top: 3000,
    align: 'start',
    offset: 80,
    lexicon: true,
  };
  let tops: number[];
  let documentHeight: number;
  let innerHeight: number;
  const scroller = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  const height = (value: number) => {
    documentHeight = value;
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: value });
  };
  /** The frame as drawn: jsdom lays nothing out, so its height is set here. */
  const frameDrawn = (drawn: number) => {
    frame().getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: drawn,
        left: 0,
        right: 0,
        width: 0,
        height: drawn,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  };
  /** The page 1000 px tall in a 600 px window, then a jump to 3000. */
  const jumpPastFrame = async (jump: object = JUMP) => {
    await mount();
    height(1000);
    frameDrawn(1000);
    send(jump);
    expect(tops).toEqual([2920]);
  };

  beforeEach(() => {
    tops = [];
    documentHeight = 1000;
    innerHeight = window.innerHeight;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: ({ top }: ScrollToOptions) => tops.push(top ?? -1),
    });
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      get: () => documentHeight,
    });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
  });
  afterEach(() => {
    delete (scroller as { scrollTo?: unknown }).scrollTo;
    delete (document.documentElement as { scrollHeight?: unknown }).scrollHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
  });

  // MUTATION: scroll once and hold nothing (the window's own copy of the
  // maths) → the term stays below the screen; this fails.
  it('lands a Lexicon term below a short frame at the frame’s next height, once', async () => {
    await jumpPastFrame();
    send(LEXICON_NAV);
    height(4000);
    expect(tops).toEqual([2920, 2920]);
    height(4100);
    expect(tops).toEqual([2920, 2920]);
  });

  // MUTATION: hold the Lexicon's arrival jump only below the frame → it stops
  // at the end of the frame sized to the page it left; this fails. MUTATION:
  // drop a held jump on `lexicon-nav` → this fails.
  it('lands the Lexicon’s arrival jump at the next height, the term within the old frame', async () => {
    await mount();
    // A 3000 px page drawn in a 600 px window: it scrolls to 2400 at most.
    height(3000);
    frameDrawn(3000);
    send({ ...JUMP, top: 2950 });
    expect(tops).toEqual([2870]);
    send(LEXICON_NAV);
    height(6000);
    frameDrawn(6000);
    expect(tops).toEqual([2870, 2870]);
    height(6100);
    expect(tops).toEqual([2870, 2870]);
  });

  // MUTATION: hold only the Lexicon's arrival jump → a term below a frame not
  // grown yet to the Lexicon it shows stays below the screen; this fails.
  it('lands a jump inside the Lexicon it shows at the next height, once, when its spot lies below the frame', async () => {
    await mount();
    send(LEXICON_NAV);
    height(1000);
    frameDrawn(1000);
    send(JUMP);
    expect(tops).toEqual([2920]);
    height(4000);
    frameDrawn(4000);
    expect(tops).toEqual([2920, 2920]);
    height(4100);
    expect(tops).toEqual([2920, 2920]);
  });

  // MUTATION: count every Lexicon jump as its arrival → this fails.
  it('never holds a jump to a term inside the Lexicon it shows, near the end of the list', async () => {
    await mount();
    send(LEXICON_NAV);
    height(4000);
    frameDrawn(4000);
    send({ ...JUMP, top: 3900 });
    expect(tops).toEqual([3820]);
    height(4100);
    expect(tops).toEqual([3820]);
  });

  // MUTATION: hold every jump out of reach, not only the Lexicon's → this fails.
  it('never takes a page’s own jump (an outline heading, a comment) again', async () => {
    const { lexicon: _lexicon, ...ownJump } = JUMP;
    await jumpPastFrame(ownJump);
    height(4000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: take a held jump again only when the frame's height changes →
  // an equal report leaves it held, and a later change lands it; this fails.
  it('a height report of the height the frame has takes the held jump, then lets it go', async () => {
    await mount();
    height(3000);
    frameDrawn(3000);
    send({ ...JUMP, top: 2950 });
    expect(tops).toEqual([2870]);
    send(LEXICON_NAV);
    documentHeight = 6000;
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 3000 });
    expect(tops).toEqual([2870, 2870]);
    height(9000);
    expect(tops).toEqual([2870, 2870]);
  });

  // MUTATION: keep a held jump past a report that does not reach it → it
  // lands on a later change of height; this fails.
  it('the Lexicon’s height reported before its jump: the next report takes it as far as the box scrolls and lets it go; a later height never takes it', async () => {
    await mount();
    height(1000);
    frameDrawn(1000);
    height(6000);
    frameDrawn(6000);
    send({ ...JUMP, top: 5950 });
    expect(tops).toEqual([5870]);
    send(LEXICON_NAV);
    height(6000);
    expect(tops).toEqual([5870, 5870]);
    height(9000);
    frameDrawn(9000);
    expect(tops).toEqual([5870, 5870]);
  });

  /**
   * After the Lexicon page left the frame, the jump that brings it in again
   * is its arrival: a term inside the frame (sized to the page it left) but
   * out of the box's reach is held and lands at the next height. Each way
   * the Lexicon page leaves resets it (`showLexicon(null)`, never
   * `setLexiconTitle(null)` alone).
   */
  const arrivesAgain = () => {
    height(3000);
    frameDrawn(3000);
    send({ ...JUMP, top: 2950 });
    expect(tops).toEqual([2870]);
    send(LEXICON_NAV);
    height(6000);
    frameDrawn(6000);
    expect(tops).toEqual([2870, 2870]);
  };

  // MUTATION: setLexiconTitle(null) for showLexicon(null) on page-nav → the
  // second arrival is read as a jump inside the Lexicon shown; this fails.
  it('Lexicon → its link back to the route’s own page → Lexicon: the second arrival is held again', async () => {
    await mount();
    send(LEXICON_NAV);
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-1', title: 'Syllabus' });
    arrivesAgain();
  });

  // MUTATION: setLexiconTitle(null) for showLexicon(null) on page-nav → this
  // fails (another page, before this route's loader has caught up with it).
  it('Lexicon → another page → Lexicon: the second arrival is held again', async () => {
    await mount();
    send(LEXICON_NAV);
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-2', title: 'Week 2' });
    arrivesAgain();
  });

  // MUTATION: setLexiconTitle(null) for showLexicon(null) on the deck's back
  // arrow → this fails.
  it('Lexicon → a deck’s back arrow → Lexicon: the second arrival is held again', async () => {
    await mount();
    send(LEXICON_NAV);
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'classmoji:deck-back' },
          origin: 'https://slides.test',
          source: frame().contentWindow,
        })
      );
    });
    arrivesAgain();
  });

  // MUTATION: setLexiconTitle(null) for showLexicon(null) in the effect on
  // the route's page (the breadcrumb, the browser's back) → this fails.
  it('Lexicon → the route moved to another page without a nav from the frame → Lexicon: held again', async () => {
    const router = await mount({ routed: true });
    send(LEXICON_NAV);
    await act(async () => {
      await router.navigate('/admin/cs52/pages/p-2');
    });
    expect(crumb()).toBe('p-2');
    arrivesAgain();
  });

  // MUTATION: drop the page-nav's drop → the Lexicon's jump lands on the page; this fails.
  it('lets a held jump go when the frame shows a page', async () => {
    await jumpPastFrame();
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-1', title: 'Syllabus' });
    height(4000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop the drop on a frame loaded anew → the page put back takes the jump; this fails.
  it('lets a held jump go on a deck’s back arrow', async () => {
    await jumpPastFrame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'classmoji:deck-back' },
          origin: 'https://slides.test',
          source: frame().contentWindow,
        })
      );
    });
    height(4000);
    expect(tops).toEqual([2920]);
  });
});
