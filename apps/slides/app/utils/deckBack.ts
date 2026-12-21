/**
 * The deck viewer's ties to the frame around it: the webapp's page reader
 * that may frame it (`@classmoji/utils/deck-back`: its back arrow, which there
 * asks the reader for its page back, and the deck's title, which the reader
 * shows in place of the page's), and Canvas's frame when the deck is a Canvas
 * launch's own item (`@classmoji/utils/lti-frame-resize`: the frame fitted to
 * Canvas's window).
 */
import { useEffect, useState } from 'react';
import { DECK_BACK_MESSAGE, DECK_NAV_MESSAGE, deckBackParent } from '@classmoji/utils/deck-back';
import { frameResizeTarget, startCanvasFrameFit } from '@classmoji/utils/lti-frame-resize';

const browserWindow = (): Window | undefined =>
  typeof window === 'undefined' ? undefined : window;

/**
 * How long the back arrow waits, after asking the reader for its page, for
 * the reader to load it in this frame before it follows its link after all.
 */
export const DECK_BACK_FALLBACK_MS = 800;

/**
 * `value` held for as long as the same deck shows: set once (anything but
 * `empty`), it stays set until another deck shows. The loader reads the marks
 * a deck's address carries; once the viewer rewrites its address (Reveal's
 * slide hash) a revalidation's loader no longer sees them.
 */
function useHeldForDeck<T>(deckId: string, value: T, empty: T): T {
  const [held, setHeld] = useState({ deckId, value });
  if (held.deckId !== deckId) {
    setHeld({ deckId, value });
    return value;
  }
  if (value !== empty && held.value === empty) {
    setHeld({ deckId, value });
    return value;
  }
  return held.value !== empty ? held.value : value;
}

/**
 * A mark of the deck's address the loader read (an LMS launch's own item,
 * `isLaunchItemDeck`; a deck the reader's frame loaded, `isInReaderDeck`),
 * held for as long as the same deck shows.
 */
export function useDeckMark(deckId: string, mark: boolean): boolean {
  return useHeldForDeck(deckId, mark, false);
}

/**
 * The attribute set on the document's root element while the deck fits
 * Canvas's frame; in a frame shorter than Classmoji fits (`MIN_FRAME_HEIGHT`),
 * where the frame keeps Canvas's own height and Canvas's page scrolls, a
 * vertical pan on the deck is left to the browser (global.css).
 */
export const FRAME_FIT_ATTR = 'data-lms-frame-fit';

/**
 * Fits Canvas's frame to its window (`startCanvasFrameFit`) while this deck,
 * a Canvas launch's own item, is the top of that frame: `frameResize` is the
 * origins the server trusts for the launch (null for any other deck), held
 * for as long as the same deck shows, and nothing is sent unless the window
 * is framed by one of them. Meanwhile the root element carries
 * `FRAME_FIT_ATTR`.
 */
export function useDeckFrameFit(
  deckId: string,
  frameResize: readonly string[] | null,
  win: Window | undefined = browserWindow()
): void {
  const key = useHeldForDeck(deckId, frameResize?.join(' ') ?? '', '');
  useEffect(() => {
    if (!win || !key) return;
    const target = frameResizeTarget(win, key.split(' '));
    if (!target) return;
    const root = win.document.documentElement;
    root.setAttribute(FRAME_FIT_ATTR, '');
    const fit = startCanvasFrameFit(win, target);
    return () => {
      fit.stop();
      root.removeAttribute(FRAME_FIT_ATTR);
    };
  }, [key, win]);
}

/**
 * Inside the webapp's page reader, names this deck to it (`DECK_NAV_MESSAGE`,
 * at the webapp's origin only), so the reader shows the deck's title in place
 * of the page it opened from and tells Ask Moji the deck is open: its live
 * title (live editing's) when there is one, else the saved one, again
 * whenever that changes. `inReader` is the deck's reader mark
 * (`useDeckMark`), for a browser that cannot name the frame's parent.
 */
export function useDeckNav(
  deckId: string,
  { title: savedTitle, liveTitle = null }: { title: string; liveTitle?: string | null },
  webappUrl: string | null | undefined,
  { inReader = false }: { inReader?: boolean } = {},
  win: Window | undefined = browserWindow()
): void {
  // A rename in live editing reaches the reader as it reaches the header.
  const title = liveTitle ?? savedTitle;
  useEffect(() => {
    if (!win) return;
    const reader = deckBackParent(win, webappUrl, { inReader });
    if (!reader) return;
    win.parent.postMessage({ type: DECK_NAV_MESSAGE, id: deckId, title }, reader);
  }, [deckId, title, webappUrl, inReader, win]);
}

/**
 * The back arrow's click: inside the webapp's page reader it asks the reader
 * for its page back (`DECK_BACK_MESSAGE`) instead of following the link,
 * which would load the webapp inside its own frame; anywhere else the link
 * stands. The reader answers by loading its page in this frame; when nothing
 * has unloaded this page `fallbackMs` after asking (the reader took no
 * message), the arrow follows its link (`href`) after all.
 */
export function deckBackClick(
  webappUrl: string | null | undefined,
  { href, inReader = false }: { href: string; inReader?: boolean },
  win: Window | undefined = browserWindow(),
  fallbackMs: number = DECK_BACK_FALLBACK_MS
) {
  return (event: { preventDefault(): void }) => {
    if (!win) return;
    const reader = deckBackParent(win, webappUrl, { inReader });
    if (!reader) return;
    event.preventDefault();
    win.parent.postMessage({ type: DECK_BACK_MESSAGE }, reader);
    const timer = win.setTimeout(() => {
      win.removeEventListener('pagehide', cancel);
      win.location.assign(href);
    }, fallbackMs);
    function cancel() {
      win?.clearTimeout(timer);
    }
    win.addEventListener('pagehide', cancel, { once: true });
  };
}
