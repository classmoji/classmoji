// @vitest-environment jsdom
/**
 * The peek drawer while its frame shows the class's Lexicon page, MOUNTED in
 * jsdom: a `lexicon-nav` from the frame names the drawer (its accessible name)
 * after the Lexicon, and the next `page-nav` names it after that page. A
 * `lexicon-nav` of another classroom changes nothing.
 */

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));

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
const send = (data: unknown) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data, origin: PAGES_URL, source: frame().contentWindow })
    );
  });

const LEXICON_NAV = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };

describe('the peek drawer on the Lexicon page', () => {
  it('is named after the Lexicon until the frame is on a page again', () => {
    mount();
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');

    send(LEXICON_NAV);
    expect(drawer()?.getAttribute('aria-label')).toBe('Lexicon');

    send({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p-2',
      pageSlug: null,
      title: 'Resources',
    });
    expect(drawer()?.getAttribute('aria-label')).toBe('Resources');
  });

  it("ignores another classroom's Lexicon nav", () => {
    mount();
    send({ ...LEXICON_NAV, classroomSlug: 'cs99' });
    expect(drawer()?.getAttribute('aria-label')).toBe('Lab 1');
  });
});
