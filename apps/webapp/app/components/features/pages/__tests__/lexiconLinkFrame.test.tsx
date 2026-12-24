// @vitest-environment jsdom
/**
 * The Lexicon link inside the LMS page, in a launch session whose links stay
 * in its frame (a Canvas launch session), MOUNTED in jsdom with the root's
 * link rule (`keepOwnLinksInFrame`) installed: it opens the Lexicon in the
 * peek drawer, so the class stays around it, and the frame is not sent to a
 * bare Lexicon page. Outside the LMS page it stays the new-tab link.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepOwnLinksInFrame } from '@classmoji/utils/lti-keep-in-frame';

const PAGES_URL = 'https://pages.test';
const rootData = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => rootData.value,
}));

import PagePeekProvider from '../PagePeekProvider';
import LexiconLink from '../LexiconLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

let container: HTMLDivElement;
let root: Root;
let undoKeep: () => void = () => {};
const assign = vi.fn();
const realTop = Object.getOwnPropertyDescriptor(window, 'top');

/**
 * This window framed under the LMS page (jsdom lists no ancestor origins, which
 * `insideLmsPage` counts as inside), with the root's rule installed on it.
 */
function inLmsFrame() {
  const lmsTop = {} as Window;
  Object.defineProperty(window, 'top', { configurable: true, get: () => lmsTop });
  rootData.value = { keepInFrame: [PAGES_URL] };
  const win = {
    self: window,
    top: lmsTop,
    location: { origin: window.location.origin, href: window.location.href, assign },
    document,
    open: window.open,
  } as unknown as Window;
  undoKeep = keepOwnLinksInFrame(win, [PAGES_URL]);
}

beforeEach(() => {
  assign.mockClear();
  rootData.value = {};
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  undoKeep();
  undoKeep = () => {};
  if (realTop) Object.defineProperty(window, 'top', realTop);
});

const mount = () =>
  act(() =>
    root.render(
      <PagePeekProvider classSlug="cs52" rolePath="/student" pagesUrl={PAGES_URL}>
        <LexiconLink pagesUrl={PAGES_URL} classSlug="cs52" roleCeiling="STUDENT" />
      </PagePeekProvider>
    )
  );

const link = () => container.querySelector<HTMLElement>('[data-cm-lexicon-link]')!;
const drawer = () => document.querySelector('[data-cm-page-peek] [role="dialog"]');

describe('the Lexicon link inside the LMS page', () => {
  // MUTATION: keep the new-tab anchor inside the LMS page → the root's rule
  // sends the frame to the bare Lexicon page, and this fails.
  it('opens the Lexicon in the peek drawer, clamped to the view, and never moves the frame', () => {
    inLmsFrame();
    mount();
    act(() => link().click());
    expect(assign).not.toHaveBeenCalled();
    expect(link().tagName).toBe('BUTTON');
    expect(drawer()?.getAttribute('aria-label')).toBe('Lexicon');
    // Both close buttons, the scrim and the header's, name the Lexicon.
    expect(
      [...document.querySelectorAll('[data-cm-page-peek] button[aria-label^="Close "]')].map(b =>
        b.getAttribute('aria-label')
      )
    ).toEqual(['Close Lexicon', 'Close Lexicon']);
    const src = new URL(
      document.querySelector<HTMLIFrameElement>('[data-cm-page-peek] iframe')!.src
    );
    expect(`${src.origin}${src.pathname}`).toBe('https://pages.test/cs52/lexicon');
    expect(src.searchParams.get('embed')).toBe('true');
    expect(src.searchParams.get('roleCeiling')).toBe('STUDENT');
    // No page is current: no ↗ to a page's full view.
    expect(document.querySelector('[data-cm-page-peek] a[target="_blank"]')).toBeNull();
  });

  it('stays the new-tab link outside the LMS page', () => {
    mount();
    expect(link().tagName).toBe('A');
    expect(link().getAttribute('href')).toBe('https://pages.test/cs52/lexicon?roleCeiling=STUDENT');
    expect(link().getAttribute('target')).toBe('_blank');
  });

  it('stays the new-tab link in a framed window of a session whose links do not stay in it', () => {
    inLmsFrame();
    rootData.value = {};
    mount();
    expect(link().tagName).toBe('A');
  });
});
