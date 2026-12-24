/**
 * The deck viewer's ties to the frame around it, mounted (jsdom stands in for
 * the browser). Inside the webapp's page reader its back arrow asks the
 * reader for the page back (`classmoji:deck-back`, posted to the frame's
 * parent at the webapp's origin) and follows its link only when nothing
 * answered; anywhere else the link stands. A browser without
 * `ancestorOrigins` counts the reader as the parent only for a deck the
 * reader's frame loaded (its reader mark). An LMS launch's own deck shows no
 * arrow, and keeps showing none once the viewer rewrites its address. Inside
 * the reader the viewer names its deck (`classmoji:deck-nav`). A Canvas
 * launch's own deck fits Canvas's frame to its window. The rule
 * (`deckBackParent`) is pinned in `@classmoji/utils`' deckBack.test.ts.
 *
 * Runs in the Playwright runner WITHOUT a browser.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { expect, test } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://slides.test/' });
const g = globalThis as Record<string, unknown>;
g.window ??= dom.window;
g.document ??= dom.window.document;
g.navigator ??= dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

const {
  DECK_BACK_FALLBACK_MS,
  FRAME_FIT_ATTR,
  deckBackClick,
  useDeckFrameFit,
  useDeckMark,
  useDeckNav,
} = await import('../../app/utils/deckBack.ts');

const { MIN_FRAME_HEIGHT } = await import('@classmoji/utils/lti-frame-resize');

const WEBAPP = 'https://app.classmoji.test';
const CANVAS = 'https://school.instructure.com';
const BACK = `${WEBAPP}/student/course-x/pages/p1`;
const DECK = '7d0c3c8e-2b8b-4c55-9a4e-0d8f3f1c2a11';
const OTHER_DECK = '1f0c3c8e-2b8b-4c55-9a4e-0d8f3f1c2a22';

/**
 * A window framed by `ancestor` (top level for null; a browser that lists no
 * ancestors for 'unlisted'), whose parent records what it is sent, with its
 * own timers and page events.
 */
function frame(ancestor: string | null | 'unlisted') {
  const sent: [unknown, string][] = [];
  const assigned: string[] = [];
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  const listeners = new Map<string, Set<() => void>>();
  let nextTimer = 1;
  const win = {
    document: new JSDOM('<!DOCTYPE html><html><body></body></html>').window.document,
    location: {
      ancestorOrigins:
        ancestor === 'unlisted' ? undefined : ancestor ? { length: 1, 0: ancestor } : { length: 0 },
      assign: (href: string) => assigned.push(href),
    },
    postMessage: (message: unknown, origin: string) => sent.push([message, origin]),
    setTimeout: (run: () => void, delay: number) => {
      delays.push(delay);
      timers.set(nextTimer, run);
      return nextTimer++;
    },
    clearTimeout: (id: number) => timers.delete(id),
    addEventListener: (type: string, run: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(run);
    },
    removeEventListener: (type: string, run: () => void) => listeners.get(type)?.delete(run),
  } as Record<string, unknown>;
  win.self = win;
  win.top = ancestor ? {} : win;
  win.parent = ancestor
    ? { postMessage: (message: unknown, origin: string) => sent.push([message, origin]) }
    : win;
  return {
    win: win as unknown as Window,
    sent,
    assigned,
    /** The delay each timer was set with. */
    delays,
    /** Runs every timer still set. */
    runTimers: () => {
      for (const [id, run] of [...timers]) {
        timers.delete(id);
        run();
      }
    },
    fire: (type: string, data?: unknown) =>
      [...(listeners.get(type) ?? [])].forEach(run =>
        (run as (event: unknown) => void)({ type, data, origin: CANVAS, source: win.parent })
      ),
    listening: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

let root: Root;
let container: HTMLElement;
test.beforeEach(() => {
  container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  root = createRoot(container);
});
test.afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** The viewer's arrow as the route draws it: shown unless the deck is the launch's own item. */
const Arrow = ({
  deckId,
  launchItem,
  inReader,
  win,
}: {
  deckId: string;
  launchItem: boolean;
  inReader: boolean;
  win: Window;
}) => {
  const readerDeck = useDeckMark(deckId, inReader);
  return useDeckMark(deckId, launchItem)
    ? null
    : createElement('a', {
        href: BACK,
        onClick: deckBackClick(WEBAPP, { href: BACK, inReader: readerDeck }, win),
      });
};

const arrow = (props: {
  deckId?: string;
  launchItem?: boolean;
  inReader?: boolean;
  win?: Window;
}) =>
  act(() =>
    root.render(
      createElement(Arrow, {
        deckId: props.deckId ?? DECK,
        launchItem: props.launchItem ?? false,
        inReader: props.inReader ?? false,
        win: props.win ?? frame(null).win,
      })
    )
  );
const link = () => container.querySelector('a');
const click = () => {
  const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  act(() => {
    link()!.dispatchEvent(event);
  });
  return event;
};

test('inside the reader the arrow asks for the page, and does not follow its link', () => {
  const reader = frame(WEBAPP);
  arrow({ win: reader.win });
  expect(click().defaultPrevented).toBe(true);
  expect(reader.sent).toEqual([[{ type: 'classmoji:deck-back' }, WEBAPP]]);
  // The reader loads its page in this frame: this page goes, and the link is never followed.
  reader.fire('pagehide');
  reader.runTimers();
  expect(reader.assigned).toEqual([]);
});

// MUTATION: drop the fallback, wait another time for it, or let the page
// going leave it set → this fails.
test('when nothing answers the arrow, it follows its link 800 ms after all', () => {
  expect(DECK_BACK_FALLBACK_MS).toBe(800);
  const reader = frame(WEBAPP);
  arrow({ win: reader.win });
  click();
  expect(reader.delays).toEqual([800]);
  expect(reader.assigned).toEqual([]);
  reader.runTimers();
  expect(reader.assigned).toEqual([BACK]);
  expect(reader.listening('pagehide')).toBe(0);
});

// MUTATION: post whatever frames the deck, or post at '*' → this fails.
test('anywhere else the arrow keeps its link and posts nothing', () => {
  for (const ancestor of [null, 'https://evil.test', 'unlisted'] as const) {
    const elsewhere = frame(ancestor);
    arrow({ win: elsewhere.win });
    // jsdom does not navigate; the default is left to the browser.
    expect(click().defaultPrevented).toBe(false);
    expect(elsewhere.sent).toEqual([]);
    elsewhere.runTimers();
    expect(elsewhere.assigned).toEqual([]);
  }
});

// MUTATION: ignore the reader mark, or post it elsewhere than the webapp → this fails.
test('without ancestorOrigins, a deck the reader loaded asks the webapp for the page', () => {
  const unlisted = frame('unlisted');
  arrow({ inReader: true, win: unlisted.win });
  expect(click().defaultPrevented).toBe(true);
  expect(unlisted.sent).toEqual([[{ type: 'classmoji:deck-back' }, WEBAPP]]);
  // A mark held over the address rewrite: the next loader run reads none.
  arrow({ inReader: false, win: unlisted.win });
  click();
  expect(unlisted.sent).toHaveLength(2);
});

// MUTATION: read the launch marker afresh on every render → the arrow comes
// back after the address rewrite; this fails.
test('an LMS launch’s own deck shows no arrow, and none after the viewer rewrites its address', () => {
  arrow({ launchItem: true });
  expect(link()).toBeNull();
  // Reveal's slide hash rewrote the address; the next loader run no longer
  // sees the launch's query.
  arrow({ launchItem: false });
  expect(link()).toBeNull();
  // Another deck in the same viewer is decided afresh.
  arrow({ deckId: OTHER_DECK, launchItem: false });
  expect(link()).not.toBeNull();
});

// MUTATION: take a mark only on the deck's first render → this fails.
test('a mark that arrives later for the same deck is taken and held', () => {
  arrow({ launchItem: false });
  expect(link()).not.toBeNull();
  arrow({ launchItem: true });
  expect(link()).toBeNull();
  arrow({ launchItem: false });
  expect(link()).toBeNull();
});

const Named = ({
  title,
  liveTitle,
  inReader,
  win,
}: {
  title: string;
  liveTitle?: string | null;
  inReader?: boolean;
  win: Window;
}) => {
  useDeckNav('deck-1', { title, liveTitle }, WEBAPP, { inReader }, win);
  return null;
};

// MUTATION: post the title to a window the webapp does not frame, or at '*' → this fails.
test('inside the reader the viewer names its deck, to the webapp only', () => {
  const inReader = frame(WEBAPP);
  act(() => root.render(createElement(Named, { title: 'Week 1', win: inReader.win })));
  expect(inReader.sent).toEqual([
    [{ type: 'classmoji:deck-nav', id: 'deck-1', title: 'Week 1' }, WEBAPP],
  ]);
  act(() => root.render(createElement(Named, { title: 'Week 2', win: inReader.win })));
  expect(inReader.sent.at(-1)).toEqual([
    { type: 'classmoji:deck-nav', id: 'deck-1', title: 'Week 2' },
    WEBAPP,
  ]);

  for (const ancestor of [null, 'https://evil.test', 'unlisted'] as const) {
    const elsewhere = frame(ancestor);
    act(() => root.render(createElement(Named, { title: 'Week 1', win: elsewhere.win })));
    expect(elsewhere.sent).toEqual([]);
  }
});

// MUTATION: name the saved title while a live one is there (or post no
// change of the live title) → a rename in live editing never reaches the
// reader; this fails.
test('inside the reader the viewer names its live title, again on a live rename', () => {
  const inReader = frame(WEBAPP);
  act(() =>
    root.render(createElement(Named, { title: 'Week 1', liveTitle: null, win: inReader.win }))
  );
  expect(inReader.sent.at(-1)?.[0]).toEqual({
    type: 'classmoji:deck-nav',
    id: 'deck-1',
    title: 'Week 1',
  });
  act(() =>
    root.render(
      createElement(Named, { title: 'Week 1', liveTitle: 'Week 1: arrays', win: inReader.win })
    )
  );
  expect(inReader.sent.at(-1)?.[0]).toEqual({
    type: 'classmoji:deck-nav',
    id: 'deck-1',
    title: 'Week 1: arrays',
  });
  act(() =>
    root.render(
      createElement(Named, { title: 'Week 1', liveTitle: 'Week 1: lists', win: inReader.win })
    )
  );
  expect(inReader.sent.map(([message]) => (message as { title: string }).title)).toEqual([
    'Week 1',
    'Week 1: arrays',
    'Week 1: lists',
  ]);
});

// MUTATION: drop the reader mark from the title's message → this fails.
test('without ancestorOrigins, a deck the reader loaded names itself to the webapp', () => {
  const unlisted = frame('unlisted');
  act(() =>
    root.render(createElement(Named, { title: 'Week 1', inReader: true, win: unlisted.win }))
  );
  expect(unlisted.sent).toEqual([
    [{ type: 'classmoji:deck-nav', id: 'deck-1', title: 'Week 1' }, WEBAPP],
  ]);
});

const Fitted = ({
  deckId,
  frameResize,
  win,
}: {
  deckId: string;
  frameResize: string[] | null;
  win: Window;
}) => {
  useDeckFrameFit(deckId, frameResize, win);
  return null;
};
const fitted = (props: { deckId?: string; frameResize: string[] | null; win: Window }) =>
  act(() => root.render(createElement(Fitted, { deckId: DECK, ...props })));
const subjects = (sent: [unknown, string][]) =>
  sent.map(([message, origin]) => [(message as { subject?: string }).subject, origin]);

const fitMarked = (win: Window) => win.document.documentElement.hasAttribute(FRAME_FIT_ATTR);

// MUTATION: fit without the server's origins, in a top-level window, or under
// another parent, forget the origins at the address rewrite, or leave the
// root's fit mark unset while fitting or set after → this fails.
test('a Canvas launch’s own deck fits Canvas’s frame, at the trusted origin only', () => {
  const canvas = frame(CANVAS);
  fitted({ frameResize: [CANVAS], win: canvas.win });
  expect(subjects(canvas.sent)).toEqual([['lti.fetchWindowSize', CANVAS]]);
  expect(fitMarked(canvas.win)).toBe(true);
  canvas.fire('message', {
    subject: 'lti.fetchWindowSize.response',
    height: 804,
    footer: 0,
    offset: { top: 72 },
    scrollY: 0,
  });
  expect(canvas.sent.at(-1)).toEqual([{ subject: 'lti.frameResize', height: 732 }, CANVAS]);
  // The address rewrite: the next loader run hands out no origins; the fit stays on.
  fitted({ frameResize: null, win: canvas.win });
  expect(canvas.listening('message')).toBe(1);
  expect(fitMarked(canvas.win)).toBe(true);
  // Another deck in the same viewer is decided afresh.
  fitted({ deckId: OTHER_DECK, frameResize: null, win: canvas.win });
  expect(canvas.listening('message')).toBe(0);
  expect(fitMarked(canvas.win)).toBe(false);

  for (const [win, frameResize] of [
    [frame(CANVAS), null],
    [frame(null), [CANVAS]],
    [frame('https://evil.test'), [CANVAS]],
  ] as const) {
    fitted({ frameResize: frameResize as string[] | null, win: win.win });
    expect(win.sent).toEqual([]);
    expect(fitMarked(win.win)).toBe(false);
  }
});

// MUTATION: fit a short window, leave a fit on in it, send nothing at a
// start in it, or not fit upright again (in startCanvasFrameFit) → this fails.
test('in a window too short to fit, the deck gives the frame Canvas’s own height', () => {
  const canvas = frame(CANVAS);
  const heights = () =>
    canvas.sent
      .filter(([message]) => (message as { subject?: string }).subject === 'lti.frameResize')
      .map(([message]) => (message as { height: number }).height);
  const answer = (height: number) =>
    canvas.fire('message', {
      subject: 'lti.fetchWindowSize.response',
      height,
      footer: 0,
      assignment_footer: 66,
      offset: { top: 135 },
      scrollY: 0,
    });
  fitted({ frameResize: [CANVAS], win: canvas.win });
  // A phone turned sideways from the start: 292 px of window under the
  // frame's 135 px offset. The frame gets Canvas's own height (a height an
  // earlier document of this frame sent outlives it), and Canvas's page
  // scrolls.
  answer(292);
  expect(heights()).toEqual([450]);
  // Upright the frame fills the window; sideways again it gets Canvas's own
  // height back (Canvas sizes a frame no more once sent one); upright again.
  answer(804);
  answer(292);
  answer(804);
  expect(heights()).toEqual([450, 603, 450, 603]);
  expect(subjects(canvas.sent).map(([subject]) => subject)).not.toContain('lti.scrollToTop');
});

const GLOBAL_CSS = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/styles/global.css'),
  'utf8'
);

// jsdom applies no media queries or touch-action: the rule is pinned as written.
// MUTATION: drop the rule, its user-select or the carve-out for what a reader
// types into, key it on another attribute, or move the media query's bound
// off MIN_FRAME_HEIGHT (480 px) → this fails.
test('in a frame shorter than Classmoji fits, a vertical pan on the fitting deck scrolls Canvas', () => {
  const rule = new RegExp(
    `@media \\(height < ${MIN_FRAME_HEIGHT}px\\) \\{\\s*html\\[${FRAME_FIT_ATTR}\\] \\.reveal \\{\\s*touch-action: pan-y;\\s*-webkit-user-select: none;\\s*user-select: none;\\s*\\}`
  );
  expect(GLOBAL_CSS).toMatch(rule);
  // What a reader types into stays selectable.
  expect(GLOBAL_CSS).toMatch(
    /user-select: none;\s*\}\s*html\[data-lms-frame-fit\] \.reveal :is\(input, textarea, \[contenteditable\]:not\(\[contenteditable='false'\]\)\) \{\s*-webkit-user-select: text;\s*user-select: text;\s*\}\s*\}/
  );
  expect(FRAME_FIT_ATTR).toBe('data-lms-frame-fit');
  expect(GLOBAL_CSS.match(/touch-action/g)).toHaveLength(1);
});

const ROUTE = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/routes/$slideId/route.tsx'),
  'utf8'
);

// The route itself (Reveal, the loader's database and Github reads) is not
// mountable here: its wiring of the hooks above is pinned as written.
test('the viewer uses them: the loader’s marks, the arrow, the deck’s title and the fit', () => {
  // The marks come from the address the server's launch landing
  // (`deckLandingUrl`) or a kept link from the reader built.
  expect(ROUTE).toMatch(/const launchItem = isLaunchItemDeck\(url\);/);
  expect(ROUTE).toMatch(/const inReader = isInReaderDeck\(url\);/);
  // MUTATION: fit only the launch's own deck → a deck the webapp kept in
  // Canvas's frame (from the class's navigation) keeps the frame's last
  // height; or hide the arrow on that mark too → the way back to the class
  // is gone; this fails.
  expect(ROUTE).toMatch(/const lmsFrame = isLmsFrameDeck\(url\);/);
  expect(ROUTE).toMatch(
    /frameResize: launchItem \|\| lmsFrame \? \(frameResizeOrigins \?\? null\) : null,/
  );
  expect(ROUTE).toMatch(/const launchItemDeck = useDeckMark\(slide\.id, launchItem\);/);
  expect(ROUTE).toMatch(/const inReaderDeck = useDeckMark\(slide\.id, inReader\);/);
  const at = ROUTE.indexOf('href={backUrl}');
  const before = ROUTE.slice(ROUTE.lastIndexOf('{', ROUTE.lastIndexOf('<a', at)), at);
  expect(before).toMatch(/^\{!launchItemDeck && \(\s*<a\s*$/);
  expect(ROUTE.slice(at, ROUTE.indexOf('className=', at))).toMatch(
    /onClick=\{deckBackClick\(webappUrl, \{ href: backUrl, inReader: inReaderDeck \}\)\}/
  );
  // The live title comes from the collab session (the hook's rule is pinned above).
  expect(ROUTE).toMatch(
    /useDeckNav\(\s*slide\.id,\s*\{ title: slide\.title, liveTitle: collabState\.liveTitle \},\s*webappUrl,\s*\{\s*inReader: inReaderDeck,?\s*\}\s*\);/
  );
  expect(ROUTE).toMatch(/useDeckFrameFit\(slide\.id, frameResize\);/);
});
