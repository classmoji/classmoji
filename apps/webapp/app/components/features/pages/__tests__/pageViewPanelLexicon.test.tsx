// @vitest-environment jsdom
/**
 * The reader panel while its frame shows the class's Lexicon page, MOUNTED in
 * jsdom: a `lexicon-nav` from the frame names the Lexicon in the header and
 * hides ↗ (a page's link), and the next `page-nav` gives both back. A
 * `lexicon-nav` from another origin, another window or another classroom
 * changes nothing. A drawer opened on the Lexicon page takes its first
 * `lexicon-nav` as that opening, not a navigation (no refit, no scroll), and
 * its close button names the Lexicon while it shows.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
// The root's data: no launch session whose links stay in the LMS's frame.
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => undefined,
}));

import PageViewPanel from '../PageViewPanel';
import { LEXICON_PAGE_REF } from '../pageLinks';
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
const SITE = { url: 'https://cs52.site.test/intro', isSite: true };

let container: HTMLDivElement;
let root: Root;
const onNav = vi.fn();
const onLexicon = vi.fn();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onNav.mockReset();
  onLexicon.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = () =>
  act(() =>
    root.render(
      <PageViewPanel
        variant="docked"
        pagesUrl={PAGES_URL}
        classSlug="cs52"
        pageRef="p-home"
        title="Intro"
        openTarget={SITE}
        onNav={onNav}
        onLexicon={onLexicon}
        homeRef="p-home"
        homeTitle="Intro"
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
const heading = () =>
  container.querySelector('[data-cm-page-panel] h2, [aria-current="page"]')?.textContent;
const openLink = () => container.querySelector('a[aria-label="Open on the course website"]');

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };

describe('PageViewPanel on the Lexicon page', () => {
  it('names the Lexicon and hides ↗ until the frame is on a page again', () => {
    mount();
    expect(heading()).toBe('Intro');
    expect(openLink()).not.toBeNull();

    send(LEXICON_NAV);
    expect(heading()).toBe('Lexicon');
    expect(openLink()).toBeNull();
    expect(frame().getAttribute('title')).toBe('Lexicon');
    // No page was followed: the container hears of the Lexicon, not a page.
    expect(onNav).not.toHaveBeenCalled();
    expect(onLexicon).toHaveBeenCalledWith(LEXICON_NAV);

    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-home',
      pageSlug: null,
      title: 'Intro',
    });
    expect(onNav).toHaveBeenCalledTimes(1);
    expect(heading()).toBe('Intro');
    expect(openLink()).not.toBeNull();
    expect(frame().getAttribute('title')).toBe('Intro');
  });

  it('ignores a Lexicon nav from another origin, another window or another classroom', () => {
    mount();
    send(LEXICON_NAV, { origin: 'https://evil.test' });
    send(LEXICON_NAV, { source: window });
    send({ ...LEXICON_NAV, classroomSlug: 'cs99' });
    expect(heading()).toBe('Intro');
    expect(openLink()).not.toBeNull();
    expect(onLexicon).not.toHaveBeenCalled();
  });
});

describe('PageViewPanel opened on the Lexicon page', () => {
  const closeButton = () =>
    container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Lexicon"], button[aria-label="Close page preview"]'
    );

  // MUTATION: track the drawer's 'lexicon' ref as a page id → its first
  // lexicon-nav counts as a navigation (a refit and a scroll in the LMS
  // page), and this fails; or label the close button off the page alone →
  // "Close page preview" over the Lexicon, and this fails.
  it('takes the first Lexicon nav as the opening, and names the Lexicon on its close button', () => {
    const navigated = vi.fn();
    act(() =>
      root.render(
        <ReaderNavigatedContext.Provider value={navigated}>
          <PageViewPanel
            variant="drawer"
            pagesUrl={PAGES_URL}
            classSlug="cs52"
            pageRef={LEXICON_PAGE_REF}
            title="Lexicon"
            onClose={() => {}}
            autoHeight
          />
        </ReaderNavigatedContext.Provider>
      )
    );
    expect(closeButton()?.getAttribute('aria-label')).toBe('Close Lexicon');
    act(() => {
      frame().dispatchEvent(new Event('load'));
    });
    send(LEXICON_NAV);
    expect(navigated).not.toHaveBeenCalled();
    expect(closeButton()?.getAttribute('aria-label')).toBe('Close Lexicon');

    // A page followed from the Lexicon is a navigation, and the button is a page's again.
    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-2',
      pageSlug: null,
      title: 'Two',
    });
    expect(navigated).toHaveBeenCalledTimes(1);
    expect(closeButton()?.getAttribute('aria-label')).toBe('Close page preview');
    // And the way back to the Lexicon is one too.
    send(LEXICON_NAV);
    expect(navigated).toHaveBeenCalledTimes(2);
    expect(closeButton()?.getAttribute('aria-label')).toBe('Close Lexicon');
  });
});
