// @vitest-environment jsdom
/**
 * The peek drawer while its frame shows the class's Lexicon page, MOUNTED in
 * jsdom: a `lexicon-nav` from the frame names the drawer (its accessible name)
 * after the Lexicon, and the next `page-nav` names it after that page. A
 * `lexicon-nav` of another classroom changes nothing. A deck opened from a
 * page in its frame (`deck-nav`, from the slides app) names it alike, until
 * the deck's back arrow or a page.
 */

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
// The root's data: the slides app's origin (`askMoji.slidesUrl`), and no
// launch session whose links stay in the LMS's frame.
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useRouteLoaderData: () => ({ askMoji: { slidesUrl: 'https://slides.test/' } }),
}));

import PagePeekProvider, { usePagePeek } from '../PagePeekProvider';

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
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** Opens the drawer on "Lab 1" as it mounts. */
function Opener() {
  const peek = usePagePeek();
  useEffect(() => {
    peek?.openPeek({ pageId: 'p-1', title: 'Lab 1' });
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

const mount = () =>
  act(() =>
    root.render(
      <PagePeekProvider classSlug="cs52" rolePath="/student" pagesUrl={PAGES_URL}>
        <Opener />
      </PagePeekProvider>
    )
  );

const drawer = () => document.querySelector('[data-cm-page-peek] [role="dialog"]');
const frame = () => {
  const el = document.querySelector('[data-cm-page-peek] iframe');
  if (!el) throw new Error('no frame');
  return el as HTMLIFrameElement;
};
const send = (data: unknown, origin = PAGES_URL) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data, origin, source: frame().contentWindow })
    );
  });

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };
/** The drawer's two close buttons, the scrim and the header's ✕, by name. */
const closeNames = () =>
  [...document.querySelectorAll('[data-cm-page-peek] button[aria-label^="Close "]')].map(b =>
    b.getAttribute('aria-label')
  );

describe('the peek drawer on the Lexicon page', () => {
  it('is named after the Lexicon until the frame is on a page again', () => {
    mount();
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');

    expect(closeNames()).toEqual(['Close page preview', 'Close page preview']);
    send(LEXICON_NAV);
    expect(drawer()?.getAttribute('aria-label')).toBe('Lexicon');
    // MUTATION: name the close buttons after a page alone → this fails.
    expect(closeNames()).toEqual(['Close Lexicon', 'Close Lexicon']);

    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-2',
      pageSlug: null,
      title: 'Resources',
    });
    expect(drawer()?.getAttribute('aria-label')).toBe('Resources');
    expect(closeNames()).toEqual(['Close page preview', 'Close page preview']);
  });

  it("ignores another classroom's Lexicon nav", () => {
    mount();
    send({ ...LEXICON_NAV, classroomSlug: 'cs99' });
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');
  });
});

describe('the peek drawer on a deck opened from a page', () => {
  const SLIDES = 'https://slides.test';
  const DECK_NAV = { type: 'classmoji:deck-nav', id: 'd-1', title: 'Week 1 slides' };

  // MUTATION: leave the drawer named after the page while a deck shows, or
  // after the deck once it is gone → this fails.
  it('is named after the deck until its back arrow, or a page', () => {
    mount();
    send(DECK_NAV, SLIDES);
    expect(drawer()?.getAttribute('aria-label')).toBe('Week 1 slides');
    send({ type: 'classmoji:deck-back' }, SLIDES);
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');

    send(DECK_NAV, SLIDES);
    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-2',
      pageSlug: null,
      title: 'Resources',
    });
    expect(drawer()?.getAttribute('aria-label')).toBe('Resources');
    send(DECK_NAV, SLIDES);
    send(LEXICON_NAV);
    expect(drawer()?.getAttribute('aria-label')).toBe('Lexicon');
  });

  // MUTATION: name the header's ✕ after the Lexicon under a deck → the two
  // close buttons disagree; this fails.
  it('names both close buttons after the page preview while a deck is over the Lexicon', () => {
    mount();
    send(LEXICON_NAV);
    expect(closeNames()).toEqual(['Close Lexicon', 'Close Lexicon']);
    send(DECK_NAV, SLIDES);
    expect(drawer()?.getAttribute('aria-label')).toBe('Week 1 slides');
    expect(closeNames()).toEqual(['Close page preview', 'Close page preview']);
  });

  it('ignores a deck title from another origin', () => {
    mount();
    send(DECK_NAV, 'https://evil.test');
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');
  });
});
