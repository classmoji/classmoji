// @vitest-environment jsdom
/**
 * The reader panel's "Open this page in a new tab", MOUNTED in jsdom:
 *  - a `page-no-session` from the frame (the pages app read no session for
 *    it) puts the link in place of the placeholder, or, in a session whose
 *    links stay in the LMS's frame, shown inside the LMS page, "Open this
 *    item again from your course." with no link (the same session in its own
 *    tab keeps the link); one from another origin, another window or another
 *    classroom changes nothing, and a reader that loads later replaces it;
 *    the reply shows in view: an auto-height frame drops the last document's
 *    height and the panel reports a navigation once;
 *  - a placeholder shown for READER_FALLBACK_MS gets the link beside it (by
 *    the same rule inside the LMS page: the course line, no link), the frame
 *    stays mounted, and a reader that loads later replaces both.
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
import { READER_FALLBACK_MS } from '../pageLinks';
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
const KEEP_IN_FRAME = ['https://app.test', PAGES_URL];

/**
 * Puts this window inside the LMS page: framed (`self` is not `top`), in a
 * browser that lists no ancestors (jsdom), which `insideLmsPage` counts as
 * inside. Its own rule is pinned in `@classmoji/utils`' ltiKeepInFrame.test.ts.
 */
const realSelf = Object.getOwnPropertyDescriptor(window, 'self');
const insideLmsPage = () =>
  Object.defineProperty(window, 'self', { value: {}, configurable: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  rootData.value = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  if (realSelf) Object.defineProperty(window, 'self', realSelf);
});

const mount = (props: { autoHeight?: boolean; roleCeiling?: 'STUDENT' } = {}) =>
  act(() =>
    root.render(
      <PageViewPanel
        variant="docked"
        pagesUrl={PAGES_URL}
        classSlug="cs52"
        pageRef="p-home"
        title="Intro"
        homeRef="p-home"
        homeTitle="Intro"
        {...props}
      />
    )
  );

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
const newTabLink = () =>
  [...container.querySelectorAll('a')].find(a => a.textContent === 'Open this page in a new tab');

const NO_SESSION = { type: 'classmoji:page-no-session', classroomSlug: 'cs52' };

describe('PageViewPanel when the reader gets no session', () => {
  // MUTATION: ignore page-no-session in the panel → no link; this fails.
  it('offers the page in a new tab, with its role ceiling, in place of the placeholder', () => {
    mount({ roleCeiling: 'STUDENT' });
    expect(newTabLink()).toBeUndefined();
    send(NO_SESSION);
    const link = newTabLink();
    expect(link?.getAttribute('href')).toBe(`${PAGES_URL}/cs52/p-home?roleCeiling=STUDENT`);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('This page can’t open here.');
    // The frame stays: nothing is unmounted.
    expect(frame()).toBeTruthy();
  });

  // MUTATION: keep the link in a session whose links stay in the frame → this fails.
  it('inside the LMS page in a Canvas launch session (links kept in the frame), sends the reader back to the course, with no link', () => {
    rootData.value = { keepInFrame: KEEP_IN_FRAME };
    insideLmsPage();
    mount();
    send(NO_SESSION);
    expect(container.textContent).toContain('This page can’t open here.');
    expect(container.textContent).toContain('Open this item again from your course.');
    expect(newTabLink()).toBeUndefined();
    expect(container.querySelectorAll('a[target="_blank"]')).toHaveLength(0);
  });

  it('a session whose links may leave the frame keeps the link', () => {
    rootData.value = { keepInFrame: null };
    insideLmsPage();
    mount();
    send(NO_SESSION);
    expect(newTabLink()).toBeTruthy();
    expect(container.textContent).not.toContain('Open this item again from your course.');
  });

  // MUTATION: read the course line off `keepInFrame` alone (not whether this
  // window is inside the LMS page) → a Canvas new-tab launch loses a link
  // that would keep its session; this fails.
  it('a Canvas launch session in its own tab (not inside the LMS page) keeps the link', () => {
    rootData.value = { keepInFrame: KEEP_IN_FRAME };
    mount();
    send(NO_SESSION);
    expect(newTabLink()).toBeTruthy();
    expect(container.textContent).not.toContain('Open this item again from your course.');
  });

  // MUTATION: leave no-session on a later reader message → the link stays; this fails.
  it('a reader that loads later replaces it', () => {
    for (const later of [
      { type: 'classmoji:page-height', classroomSlug: 'cs52', height: 900 },
      { type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p-2', title: 'Two' },
      { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' },
    ]) {
      mount({ autoHeight: true });
      send(NO_SESSION);
      expect(newTabLink()).toBeTruthy();
      act(() => {
        frame().dispatchEvent(new Event('load'));
      });
      send(later);
      expect(newTabLink()).toBeUndefined();
      expect(container.textContent).not.toContain('This page can’t open here.');
      expect(frame()).toBeTruthy();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  // MUTATION: keep the page's height on the frame → the reply sits in the
  // middle of a page-tall card, out of view; or drop the navigation → the
  // reader's top stays scrolled away; this fails.
  it('shows the reply in view: the card drops the page’s height and the reader’s top comes into view', () => {
    const navigated = vi.fn();
    act(() =>
      root.render(
        <ReaderNavigatedContext.Provider value={navigated}>
          <PageViewPanel
            variant="docked"
            pagesUrl={PAGES_URL}
            classSlug="cs52"
            pageRef="p-home"
            title="Intro"
            autoHeight
          />
        </ReaderNavigatedContext.Provider>
      )
    );
    act(() => {
      frame().dispatchEvent(new Event('load'));
    });
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 3000 });
    expect(frame().style.height).toBe('3000px');
    expect(navigated).not.toHaveBeenCalled();
    send(NO_SESSION);
    expect(frame().style.height).toBe('420px');
    expect(navigated).toHaveBeenCalledTimes(1);
    expect(navigated).toHaveBeenCalledWith(container.querySelector('[data-cm-page-panel]'));
    expect(container.textContent).toContain('This page can’t open here.');
    // A second report of no session is no new navigation.
    send(NO_SESSION);
    expect(navigated).toHaveBeenCalledTimes(1);
  });

  it('ignores it from another origin, another window or another classroom', () => {
    mount();
    send(NO_SESSION, { origin: 'https://evil.test' });
    send(NO_SESSION, { source: window });
    send({ ...NO_SESSION, classroomSlug: 'cs99' });
    expect(newTabLink()).toBeUndefined();
  });
});

describe('PageViewPanel when the reader is slow', () => {
  // MUTATION: drop the placeholder timer → no link; or unmount the frame on
  // it → the frame is gone; this fails.
  it('adds the link after READER_FALLBACK_MS, keeps the frame, and a later load replaces both', () => {
    vi.useFakeTimers();
    mount({ autoHeight: true });
    act(() => vi.advanceTimersByTime(READER_FALLBACK_MS - 1));
    expect(newTabLink()).toBeUndefined();
    act(() => vi.advanceTimersByTime(1));
    expect(newTabLink()?.getAttribute('href')).toBe(`${PAGES_URL}/cs52/p-home`);
    expect(frame()).toBeTruthy();

    // The reader loads after all and reports its height.
    act(() => {
      frame().dispatchEvent(new Event('load'));
    });
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 900 });
    expect(newTabLink()).toBeUndefined();
    expect(frame()).toBeTruthy();
  });

  // MUTATION: give the slow link no Canvas branch → inside the LMS page it
  // offers a new tab, which the root keeps in this window, replacing the
  // whole class with the bare page; this fails.
  it('inside the LMS page in a Canvas launch session, shows the course line beside the placeholder, with no link', () => {
    vi.useFakeTimers();
    rootData.value = { keepInFrame: KEEP_IN_FRAME };
    insideLmsPage();
    mount({ autoHeight: true });
    act(() => vi.advanceTimersByTime(READER_FALLBACK_MS));
    // MUTATION: drop the lead line → the student gets an instruction with no why; this fails.
    expect(container.textContent).toContain(
      'This page is taking a while to load.Open this item again from your course.'
    );
    expect(newTabLink()).toBeUndefined();
    expect(container.querySelectorAll('a[target="_blank"]')).toHaveLength(0);
    expect(frame()).toBeTruthy();

    act(() => {
      frame().dispatchEvent(new Event('load'));
    });
    send({ type: 'classmoji:page-height', classroomSlug: 'cs52', height: 900 });
    expect(container.textContent).not.toContain('Open this item again from your course.');
  });

  it('the same session in its own tab keeps the slow link', () => {
    vi.useFakeTimers();
    rootData.value = { keepInFrame: KEEP_IN_FRAME };
    mount({ autoHeight: true });
    act(() => vi.advanceTimersByTime(READER_FALLBACK_MS));
    expect(newTabLink()?.getAttribute('href')).toBe(`${PAGES_URL}/cs52/p-home`);
    expect(container.textContent).not.toContain('Open this item again from your course.');
    expect(container.textContent).not.toContain('This page is taking a while to load.');
  });
});
