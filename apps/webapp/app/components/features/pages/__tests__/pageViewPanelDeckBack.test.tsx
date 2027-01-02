// @vitest-environment jsdom
/**
 * The reader panel and a deck opened in its frame, MOUNTED in jsdom: the
 * deck's back arrow (`classmoji:deck-back` from the panel's own frame) puts
 * the frame back on the page the reader last showed (the page the deck was
 * opened from), as a new frame; from the Lexicon page, on the page the panel
 * was pointed at. The deck's title (`classmoji:deck-nav`) names the deck in
 * the header and to the container until the frame is on a page again, and
 * an `autoHeight` card gives the deck the visible height. Either message from
 * any other window, or from another origin than the slides app's (a link
 * slide's site in that frame), changes nothing. A `page-scroll` out of the
 * scroll box's reach is held for the frame's next height report only when
 * it is the Lexicon's and either brings the Lexicon page in or lies below the
 * frame, is taken at that report as far as the box then scrolls and let go,
 * whatever its height, and with that document.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rootData = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => rootData.value,
}));

import PageViewPanel from '../PageViewPanel';
import { ReaderNavigatedContext } from '~/components/layout/navigation/readerNavigation';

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

const SLIDES = 'https://slides.test';

beforeEach(() => {
  // The root loader names the slides app (`askMoji.slidesUrl`).
  rootData.value = { askMoji: { slidesUrl: `${SLIDES}/` } };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const mount = (
  props: {
    autoHeight?: boolean;
    roleCeiling?: 'STUDENT';
    onDeck?: (title: string | null, id?: string | null) => void;
    navigated?: (top: HTMLElement | null) => void;
    pageRef?: string;
  } = {}
) => {
  const { navigated = () => {}, pageRef = 'p-home', ...panel } = props;
  act(() =>
    root.render(
      <ReaderNavigatedContext.Provider value={navigated}>
        <PageViewPanel
          variant="docked"
          pagesUrl={PAGES_URL}
          classSlug="cs52"
          pageRef={pageRef}
          title="Intro"
          homeRef="p-home"
          homeTitle="Intro"
          {...panel}
        />
      </ReaderNavigatedContext.Provider>
    )
  );
};

const frame = () => {
  const el = container.querySelector('iframe');
  if (!el) throw new Error('no frame');
  return el;
};
const send = (
  data: unknown,
  { origin = PAGES_URL, source }: { origin?: string; source?: Window | null } = {}
) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data,
        origin,
        source: source === undefined ? frame().contentWindow : source,
      })
    );
  });

const BACK = { type: 'classmoji:deck-back' };
const src = () => frame().getAttribute('src') ?? '';

it('lets the page, and a deck opened in its frame, go full screen', () => {
  mount();
  expect(frame().getAttribute('allow')).toBe(`clipboard-write; fullscreen ${PAGES_URL} ${SLIDES}`);
});

// A full-screen frame is out of the flow, and the page in it may be shorter at
// the screen's width. MUTATION: no height on the box, or take every report → this fails.
it('keeps its height while the frame has the whole screen', () => {
  mount({ autoHeight: true });
  const report = (height: number) =>
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height });
  const heights = () => [frame().parentElement?.style.minHeight, frame().style.height];
  report(5000);
  expect(heights()).toEqual(['5000px', '5000px']);
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: frame() });
  try {
    report(4000);
    expect(heights()).toEqual(['5000px', '5000px']);
    report(5200);
    expect(heights()).toEqual(['5200px', '5200px']);
  } finally {
    Reflect.deleteProperty(document, 'fullscreenElement');
  }
  report(4000);
  expect(heights()).toEqual(['4000px', '4000px']);
});

describe('PageViewPanel and a deck’s back arrow', () => {
  // MUTATION: drop the deck-back branch → the frame stays on the deck; this fails.
  it('shows again, in a new frame, the page the deck was opened from', () => {
    mount();
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-2', title: 'Two' });
    const before = frame();
    expect(src()).toContain('/cs52/p-home?');
    send(BACK, { origin: SLIDES });
    expect(frame()).not.toBe(before);
    expect(src()).toContain('/cs52/p-2?');
  });

  // MUTATION: reload at currentRef alone → it points at the Lexicon marker; this fails.
  it('from the Lexicon page, shows the page the panel was pointed at', () => {
    mount();
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    const before = frame();
    send(BACK, { origin: SLIDES });
    expect(frame()).not.toBe(before);
    expect(src()).toContain('/cs52/p-home?');
    expect(container.textContent).not.toContain('Lexicon');
  });

  // MUTATION: accept deck-back from any window → the frame is replaced; this fails.
  it('ignores the message from another window', () => {
    mount();
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-2', title: 'Two' });
    const before = frame();
    send(BACK, { origin: SLIDES, source: window });
    send(BACK, { origin: SLIDES, source: null });
    expect(frame()).toBe(before);
    expect(src()).toContain('/cs52/p-home?');
  });

  // MUTATION: drop the slides origin check → the frame is replaced; this fails.
  it('ignores the message from another origin in the frame, and with no slides app', () => {
    mount();
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-2', title: 'Two' });
    const before = frame();
    send(BACK, { origin: 'https://evil.test' });
    send(BACK, { origin: PAGES_URL });
    expect(frame()).toBe(before);
    rootData.value = {};
    mount();
    send(BACK, { origin: SLIDES });
    expect(frame()).toBe(before);
  });
});

describe('PageViewPanel and a deck’s title', () => {
  const NAV = { type: 'classmoji:deck-nav', id: 'deck-1', title: 'Week 1 slides' };
  const header = () => container.textContent ?? '';

  // MUTATION: drop the deck-nav branch → the header keeps the page's title; this fails.
  it('names the deck in the header and to the container, until a page shows again', () => {
    const onDeck = vi.fn();
    mount({ onDeck });
    send(NAV, { origin: SLIDES });
    expect(onDeck).toHaveBeenCalledWith('Week 1 slides', 'deck-1');
    expect(header()).toContain('Week 1 slides');
    send({ type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-home', title: 'Intro' });
    expect(header()).not.toContain('Week 1 slides');
    send(NAV, { origin: SLIDES });
    send(BACK, { origin: SLIDES });
    expect(header()).not.toContain('Week 1 slides');
    // The container hears the deck is gone too.
    expect(onDeck).toHaveBeenLastCalledWith(null);
  });

  // MUTATION: read deck-nav from any window → the header names it; this fails.
  it('ignores the title from another window', () => {
    const onDeck = vi.fn();
    mount({ onDeck });
    send(NAV, { origin: SLIDES, source: window });
    send(NAV, { origin: SLIDES, source: null });
    expect(onDeck).not.toHaveBeenCalled();
    expect(header()).not.toContain('Week 1 slides');
  });

  // MUTATION: drop the slides origin check → the header names it; this fails.
  it('ignores the title from another origin in the frame', () => {
    const onDeck = vi.fn();
    mount({ onDeck });
    send(NAV, { origin: 'https://evil.test' });
    expect(onDeck).not.toHaveBeenCalled();
    expect(header()).not.toContain('Week 1 slides');
  });

  // MUTATION: keep the height the page reported → the deck gets the page's height; this fails.
  it('gives the deck the visible height in an autoHeight card, not the page’s', () => {
    mount({ autoHeight: true });
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 5000 });
    expect(frame().style.height).toBe('5000px');
    send(NAV, { origin: SLIDES });
    // jsdom's window is 768 px tall and nothing here scrolls but the window.
    expect(frame().style.height).toBe(`${Math.max(420, window.innerHeight)}px`);
    expect(frame().style.height).not.toBe('5000px');
  });

  // MUTATION: size the deck to the whole box → its foot (Reveal's arrows and
  // progress) sits below the fold by the room above the frame; this fails.
  it('gives the deck only what the box shows below the frame’s top', () => {
    mount({ autoHeight: true });
    const rect = (top: number) => () =>
      ({
        top,
        bottom: top,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    // The reader's top brought into view 64 px down (its breadcrumb's room).
    frame().getBoundingClientRect = rect(64);
    send(NAV, { origin: SLIDES });
    expect(frame().style.height).toBe(`${window.innerHeight - 64}px`);
    // A frame scrolled past counts at the box's top; a deck is never shorter than 420 px.
    frame().getBoundingClientRect = rect(-300);
    send({ ...NAV, title: 'Week 1 (v2)' }, { origin: SLIDES });
    expect(frame().style.height).toBe(`${window.innerHeight}px`);
    frame().getBoundingClientRect = rect(700);
    send({ ...NAV, title: 'Week 1 (v3)' }, { origin: SLIDES });
    expect(frame().style.height).toBe('420px');
  });
});

describe('PageViewPanel and the layout, on a navigation inside its frame', () => {
  const pageNav = (pageId: string) => ({
    type: 'classmoji:page-nav',
    classroomSlug: 'cs52',
    pageId,
    title: pageId,
  });

  // MUTATION: tell the layout of every message, or of none → this fails.
  it('tells the layout each time the frame shows something else, with the reader’s top', () => {
    const navigated = vi.fn();
    mount({ navigated });
    const panel = container.querySelector('[data-cm-page-panel]');
    // The page the panel was pointed at loading is no navigation.
    send(pageNav('p-home'));
    expect(navigated).not.toHaveBeenCalled();
    send(pageNav('p-2'));
    expect(navigated).toHaveBeenCalledTimes(1);
    expect(navigated).toHaveBeenLastCalledWith(panel);
    send(pageNav('p-2'));
    expect(navigated).toHaveBeenCalledTimes(1);
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    expect(navigated).toHaveBeenCalledTimes(2);
    send({ type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1' }, { origin: SLIDES });
    expect(navigated).toHaveBeenCalledTimes(3);
    // The deck renamed while it shows is the same deck.
    send({ type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1 (v2)' }, { origin: SLIDES });
    expect(navigated).toHaveBeenCalledTimes(3);
    // Its back arrow puts a page back; that page's own load is no second navigation.
    send(BACK, { origin: SLIDES });
    expect(navigated).toHaveBeenCalledTimes(4);
    send(pageNav('p-home'));
    expect(navigated).toHaveBeenCalledTimes(4);
  });

  // MUTATION: keep the frame's last page when the container points the panel
  // at another → this fails.
  it('tells it nothing when the container points the panel at another page and it loads', () => {
    const navigated = vi.fn();
    mount({ navigated });
    send(pageNav('p-home'));
    mount({ navigated, pageRef: 'p-3' });
    send(pageNav('p-3'));
    expect(navigated).not.toHaveBeenCalled();
    send(pageNav('p-4'));
    expect(navigated).toHaveBeenCalledTimes(1);
  });

  // MUTATION: drop the page-scroll's Lexicon branch → the Lexicon page's nav,
  // which comes after its jump, scrolls the reader's top back over it; this fails.
  it('answers the Lexicon page at its jump to a term, before the jump, and not at its nav', () => {
    const log: string[] = [];
    const navigated = vi.fn(() => log.push('navigated'));
    const scroller = (document.scrollingElement ?? document.documentElement) as HTMLElement;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: () => log.push('jump'),
    });
    try {
      mount({ navigated, autoHeight: true });
      send(pageNav('p-home'));
      const jump = {
        type: 'classmoji:page-scroll',
        classroomSlug: 'cs52',
        top: 900,
        align: 'start',
        offset: 80,
      };
      // A page's own jump (a comment, an outline heading) is no navigation.
      send(jump);
      expect(log).toEqual(['jump']);
      log.length = 0;
      // The Lexicon page posts its jump, then its nav.
      send({ ...jump, lexicon: true });
      send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
      expect(log).toEqual(['navigated', 'jump']);
      expect(container.textContent).toContain('Lexicon');
      // Another jump on the Lexicon page it shows is no navigation either.
      log.length = 0;
      send({ ...jump, lexicon: true });
      expect(log).toEqual(['jump']);
    } finally {
      delete (scroller as { scrollTo?: unknown }).scrollTo;
    }
  });

  // MUTATION: drop the retry at the next height → the jump stays where the
  // short frame stopped it, the term below the screen; this fails.
  it('takes a jump the frame is too short for again, once, at its next height', () => {
    const tops: number[] = [];
    const scroller = (document.scrollingElement ?? document.documentElement) as HTMLElement;
    let documentHeight = 1000;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: ({ top }: ScrollToOptions) => tops.push(top ?? -1),
    });
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      get: () => documentHeight,
    });
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    const height = (value: number) => {
      documentHeight = value;
      send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: value });
    };
    const drawn = (value: number) => {
      frame().getBoundingClientRect = () =>
        ({
          top: 0,
          bottom: value,
          left: 0,
          right: 0,
          width: 0,
          height: value,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
    };
    try {
      mount({ autoHeight: true });
      send(pageNav('p-home'));
      height(1000);
      drawn(1000);
      const jump = {
        type: 'classmoji:page-scroll',
        classroomSlug: 'cs52',
        top: 3000,
        align: 'start',
        offset: 80,
        lexicon: true,
      };
      // The Lexicon page jumps, then names itself, then reports its height:
      // 2920 is past what a 1000px document scrolls in a 600px window.
      send(jump);
      expect(tops).toEqual([2920]);
      send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
      height(4000);
      drawn(4000);
      expect(tops).toEqual([2920, 2920]);
      height(4100);
      expect(tops).toEqual([2920, 2920]);
      // A jump the frame is tall enough for is not taken again.
      send({ ...jump, top: 500 });
      height(4200);
      expect(tops).toEqual([2920, 2920, 420]);
    } finally {
      delete (scroller as { scrollTo?: unknown }).scrollTo;
      delete (document.documentElement as { scrollHeight?: unknown }).scrollHeight;
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('tells it nothing for a message from another window or origin', () => {
    const navigated = vi.fn();
    mount({ navigated });
    send(pageNav('p-2'), { source: window });
    send(
      { type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1' },
      { origin: 'https://evil.test' }
    );
    send(BACK, { origin: 'https://evil.test' });
    expect(navigated).not.toHaveBeenCalled();
  });
});

describe('PageViewPanel and a jump its scroll box cannot reach', () => {
  const pageNav = (pageId: string) => ({
    type: 'classmoji:page-nav',
    classroomSlug: 'cs52',
    pageId,
    title: pageId,
  });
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
  /** The page on screen, 1000 px tall in a 600 px window, then a jump to 3000. */
  const holdJump = () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    height(1000);
    frameDrawn(1000);
    send(JUMP);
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

  // MUTATION: hold every jump out of reach, not only the Lexicon's → this fails.
  it('never takes a page’s own jump (an outline heading, a comment) again', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    height(1000);
    frameDrawn(1000);
    const { lexicon: _lexicon, ...ownJump } = JUMP;
    send(ownJump);
    height(4000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: hold a Lexicon jump whatever the frame's height, or count
  // every Lexicon jump as its arrival → this fails.
  it('never holds a jump to a term inside the Lexicon it shows, near the end of the list', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    height(4000);
    frameDrawn(4000);
    // 3820 is past what a 4000 px document scrolls in a 600 px window, but
    // the term is in the frame: the end of the list can come no higher.
    send({ ...JUMP, top: 3900 });
    expect(tops).toEqual([3820]);
    height(4100);
    expect(tops).toEqual([3820]);
  });

  // MUTATION: hold the Lexicon's arrival jump only below the frame → it
  // stops at the end of the frame sized to the page it left, the term at the
  // screen's bottom edge; this fails. MUTATION: drop a held jump on
  // `lexicon-nav` → this fails.
  it('takes the Lexicon’s arrival jump again at the next height, the term within the old frame', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    // A 3000 px page drawn in a 600 px window: it scrolls to 2400 at most.
    height(3000);
    frameDrawn(3000);
    // The Lexicon page's term at 2950 of its 6000 px: inside the old frame,
    // but out of its reach.
    send({ ...JUMP, top: 2950 });
    expect(tops).toEqual([2870]);
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    height(6000);
    frameDrawn(6000);
    expect(tops).toEqual([2870, 2870]);
    height(6100);
    expect(tops).toEqual([2870, 2870]);
  });

  // MUTATION: take a held jump again only when the frame's height changes
  // (keyed to the height, not to its report) → an equal report leaves it
  // held, and a later change of height lands it; this fails.
  it('a height report of the height the frame has takes the held jump, then lets it go', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    height(3000);
    frameDrawn(3000);
    send({ ...JUMP, top: 2950 });
    expect(tops).toEqual([2870]);
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    // The Lexicon's report, the height the frame already has; the window's
    // page has grown meanwhile, so the box reaches the term now.
    documentHeight = 6000;
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 3000 });
    expect(tops).toEqual([2870, 2870]);
    height(9000);
    expect(tops).toEqual([2870, 2870]);
  });

  // MUTATION: keep a held jump past a report whose height does not reach it
  // (retry at every report until it lands) → it lands on the later change; this fails.
  it('the Lexicon’s height reported before its jump: the next report takes it as far as the box scrolls and lets it go; a later height never takes it', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    height(1000);
    frameDrawn(1000);
    // The Lexicon's report comes first: the frame is its 6000 px already.
    height(6000);
    frameDrawn(6000);
    // Its term at 5950 is out of the box's reach (5400 at most): held, as
    // the jump that brings the Lexicon page in.
    send({ ...JUMP, top: 5950 });
    expect(tops).toEqual([5870]);
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    // The next report (the entry's highlight redraws it), the same height:
    // as far as the box scrolls, where it already is.
    height(6000);
    expect(tops).toEqual([5870, 5870]);
    // Later: the Cards view, a toast, an image. The jump is gone.
    height(9000);
    frameDrawn(9000);
    expect(tops).toEqual([5870, 5870]);
  });

  // MUTATION: take a held jump at the report only when the box reaches its
  // spot → the Lexicon stays at its top, the term below the screen; this fails.
  it('the Lexicon’s arrival jump to a term near its end: at the next height it goes as far as the box scrolls, once', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    // A 300 px page in a 600 px window: nothing to scroll.
    height(300);
    frameDrawn(300);
    // The Lexicon's last term, at 3140 of its 3300 px: even in a frame of
    // that height the box scrolls to 2700 at most, short of 3060.
    send({ ...JUMP, top: 3140 });
    expect(tops).toEqual([3060]);
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
    height(3300);
    frameDrawn(3300);
    expect(tops).toEqual([3060, 3060]);
    height(3400);
    expect(tops).toEqual([3060, 3060]);
  });

  // MUTATION: hold only the Lexicon's arrival jump → a term below a frame not
  // grown yet to the Lexicon it shows stays below the screen; this fails.
  it('takes a jump inside the Lexicon it shows again, once, when its spot lies below the frame', () => {
    mount({ autoHeight: true });
    send(pageNav('p-home'));
    send({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' });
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

  // MUTATION: drop the page-nav's drop → the Lexicon's jump lands on the next page; this fails.
  it('lets a held jump go when the frame shows a page', () => {
    holdJump();
    send(pageNav('p-2'));
    height(5000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop the deck-nav's drop → the deck's height takes the jump; this fails.
  it('lets a held jump go when the frame shows a deck', () => {
    holdJump();
    send({ type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1' }, { origin: SLIDES });
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop the deck-back's drop → the page put back takes the jump; this fails.
  it('lets a held jump go on a deck’s back arrow', () => {
    holdJump();
    send(BACK, { origin: SLIDES });
    height(5000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop the drop on a new pageRef → the new page takes the jump; this fails.
  it('lets a held jump go when the panel is pointed at another page', () => {
    holdJump();
    mount({ autoHeight: true, pageRef: 'p-3' });
    height(5000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop goHome's drop → the home page takes the jump; this fails.
  it('lets a held jump go when Home loads the front page again', () => {
    mount({ autoHeight: true });
    send(pageNav('p-2'));
    height(1000);
    frameDrawn(1000);
    send(JUMP);
    const home = [...container.querySelectorAll('button')].find(b => b.textContent === 'Home');
    if (!home) throw new Error('no Home');
    act(() => home.click());
    height(5000);
    expect(tops).toEqual([2920]);
  });

  // MUTATION: drop the listeners' removal (or remove them without `capture`)
  // → they outlive the panel; this fails.
  it('removes its input listeners when the panel goes', () => {
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    try {
      mount({ autoHeight: true });
      const types = ['wheel', 'touchmove', 'keydown', 'mousedown'];
      const listeners = added.mock.calls.filter(([type]) => types.includes(type as string));
      expect(listeners.map(([type]) => type)).toEqual(types);
      act(() => root.unmount());
      root = createRoot(container);
      for (const [type, listener] of listeners) {
        expect(removed).toHaveBeenCalledWith(type, listener, { capture: true });
      }
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });

  // MUTATION: drop the input listeners (or the press: a scroll bar dragged,
  // middle-click autoscroll) → the jump comes back after the person
  // scrolled; this fails.
  it('lets a held jump go when the person scrolls this window, not on another key', () => {
    holdJump();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    });
    height(4000);
    expect(tops).toEqual([2920, 2920]);
    for (const input of [
      () => new WheelEvent('wheel', { deltaY: 40 }),
      () => new Event('touchmove'),
      () => new KeyboardEvent('keydown', { key: 'PageDown' }),
      // A press on a scroll bar (dragging it), or middle-click autoscroll.
      () => new MouseEvent('mousedown', { button: 0 }),
      () => new MouseEvent('mousedown', { button: 1 }),
    ]) {
      act(() => root.unmount());
      root = createRoot(container);
      tops = [];
      holdJump();
      act(() => {
        window.dispatchEvent(input());
      });
      height(4000);
      expect(tops).toEqual([2920]);
    }
  });
});

describe('PageViewPanel’s close button over a deck', () => {
  const closeLabel = () =>
    container
      .querySelector('button[aria-label="Close Lexicon"], button[aria-label="Close page preview"]')
      ?.getAttribute('aria-label');
  const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };
  const DECK_NAV = { type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1' };

  // MUTATION: read the Lexicon without the deck → "Close Lexicon" under the
  // deck's title, while the drawer's scrim reads "Close page preview"; this fails.
  it('names the deck’s preview, not the Lexicon, while a deck is over the Lexicon', () => {
    for (const lexiconFirst of [false, true]) {
      act(() =>
        root.render(
          <PageViewPanel
            variant="drawer"
            pagesUrl={PAGES_URL}
            classSlug="cs52"
            pageRef="lexicon"
            title="Lexicon"
            onClose={() => {}}
          />
        )
      );
      expect(closeLabel()).toBe('Close Lexicon');
      if (lexiconFirst) send(LEXICON_NAV);
      send(DECK_NAV, { origin: SLIDES });
      expect(closeLabel()).toBe('Close page preview');
      send(BACK, { origin: SLIDES });
      expect(closeLabel()).toBe('Close Lexicon');
      act(() => root.unmount());
      root = createRoot(container);
    }
  });
});
