/**
 * Opening a deck link with a slide hash (`#/34/0`, `#/slide-id`) on a phone
 * (#763). Below reveal's `scrollActivationWidth` the deck switches to reveal's
 * scroll view: every slide becomes a page the viewport scrolls through.
 * reveal turns the hash into a scroll position in proportion to the slide
 * count, read at init, before our layout settles, and off by a page whenever a
 * page before the target is taller than the screen. So the viewer scrolls the
 * target slide's own page to the top itself, once the layout has settled and
 * on each hash change.
 */

/**
 * The slide a reveal hash names, under `root`, or null. Same reading as
 * reveal's: a name starting with a digit is `h[/v]` (indices from 0), anything
 * else is a slide id.
 */
export function slideForHash(hash: string, root: ParentNode): Element | null {
  const name = hash.replace(/^#\/?/, '');
  if (!name) return null;

  const indices = /^(\d+)(?:\/(\d+))?/.exec(name);
  if (!indices) {
    let id: string;
    try {
      id = decodeURIComponent(name.split('/')[0]);
    } catch {
      return null;
    }
    // Compared, not built into a selector: an id can hold any character.
    return Array.from(root.querySelectorAll('section')).find(section => section.id === id) ?? null;
  }

  return slideAt(root, Number(indices[1]), Number(indices[2] ?? 0));
}

/**
 * The scroll view's slide at reveal's indices `h`/`v` (it marks each slide
 * with them), else the first of stack `h`, under `root`, or null.
 *
 * Self-contained (no module bindings): the browser tests run its source.
 */
export function slideAt(root: ParentNode, h: number, v: number): Element | null {
  return (
    root.querySelector(`section[data-index-h="${h}"][data-index-v="${v}"]`) ??
    root.querySelector(`section[data-index-h="${h}"]`)
  );
}

/**
 * Scroll `viewport` so the page holding `slide` starts at its top, below
 * `offset` px of fixed chrome (the navbar). Returns whether it scrolled.
 */
export function scrollToSlidePage(viewport: Element, slide: Element, offset = 0): boolean {
  const page = slide.closest('.scroll-page') ?? slide;
  const top =
    page.getBoundingClientRect().top -
    viewport.getBoundingClientRect().top +
    viewport.scrollTop -
    offset;
  if (!Number.isFinite(top)) return false;
  viewport.scrollTop = Math.max(0, Math.round(top));
  return true;
}

/**
 * The hash reveal would write for a slide (it doesn't while scrolling in its
 * scroll view): `#/<id>` for a slide with an id, else `#/h` or `#/h/v`.
 */
export function hashForSlide(slide: Element | null, h: number, v: number): string {
  if (slide?.id) return `#/${encodeURIComponent(slide.id)}`;
  return v > 0 ? `#/${h}/${v}` : `#/${h}`;
}

/**
 * Forget the scroll view position reveal stored in this tab
 * (`reveal-scroll-top` and its address, written as the scroll view scrolls).
 * reveal puts it back whenever its scroll view starts, so a deck opened again
 * in the same tab (in the reader's frame, from a link) would open at the
 * slide it was last scrolled to, part of the slide before it above, instead
 * of at its start or the slide its address names. A reload keeps its slide
 * through the address (the viewer keeps the hash on the current slide).
 *
 * Self-contained (no module bindings): the browser tests run its source.
 * Storage that cannot be read (blocked in a frame) has nothing to forget.
 */
export function forgetRevealScrollPosition(): void {
  try {
    window.sessionStorage.removeItem('reveal-scroll-top');
    window.sessionStorage.removeItem('reveal-scroll-origin');
  } catch {
    // Nothing reveal could read back either.
  }
}

/**
 * Call `onStart` with the slide view's last slide (reveal's indices) each
 * time reveal's scroll view starts after its slide view (a phone turned
 * upright again), once reveal has laid it out and before the browser scrolls
 * or paints it.
 *
 * As its scroll view starts, reveal scrolls to the slide view's slide, then
 * puts back the scroll position it last stored in this tab; the scroll event
 * that follows marks current the slide at the top of that position. So the
 * slide view's slide is the one this keeps (from its slide changes, and the
 * scroll view's slide as the slide view starts), never reveal's current slide
 * as the scroll view starts.
 *
 * Watches the viewport's classes (reveal marks the scroll view
 * `reveal-scroll`), so it sees the scroll view start whatever laid the deck
 * out. Returns the stop.
 *
 * Self-contained (no module bindings): the browser tests run its source.
 */
export function onScrollViewStart(
  deck: {
    isScrollView?(): boolean;
    getViewportElement?(): HTMLElement | null;
    getIndices(): { h: number; v?: number };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- reveal's event API
    on(event: string, callback: Function): void;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- reveal's event API
    off(event: string, callback: Function): void;
  },
  onStart: (shown: { h: number; v: number }) => void
): () => void {
  const viewport = deck.getViewportElement?.();
  if (!viewport || typeof MutationObserver === 'undefined') return () => {};
  const indices = () => {
    const { h, v } = deck.getIndices();
    return { h, v: v ?? 0 };
  };
  let scrollView = Boolean(deck.isScrollView?.());
  let shown = indices();
  const onSlideChanged = () => {
    if (!deck.isScrollView?.()) shown = indices();
  };
  const observer = new MutationObserver(() => {
    const now = Boolean(deck.isScrollView?.());
    if (now && !scrollView) onStart(shown);
    // The slide view starts on the scroll view's slide.
    if (!now && scrollView) shown = indices();
    scrollView = now;
  });
  deck.on('slidechanged', onSlideChanged);
  observer.observe(viewport, { attributes: true, attributeFilter: ['class'] });
  return () => {
    observer.disconnect();
    deck.off('slidechanged', onSlideChanged);
  };
}

/** What of reveal the scroll view helpers below read. */
type ScrollViewDeck = Parameters<typeof onScrollViewStart>[0] & {
  getSlidesElement(): Element | null;
};

/**
 * In reveal's scroll view (phones), scroll `slide`'s page to the top. The
 * fixed navbar's height (the padding atop `.reveal-container`) comes off, so
 * the slide starts below it. Calls `scrollToSlidePage`.
 */
export function showSlideInScrollView(deck: ScrollViewDeck, slide: Element | null): void {
  if (!deck.isScrollView?.() || !slide) return;
  const viewport = deck.getViewportElement?.() ?? document.body;
  const container = viewport.querySelector('.reveal-container');
  const navbar = container ? parseFloat(getComputedStyle(container).paddingTop) || 0 : 0;
  scrollToSlidePage(viewport, slide, navbar);
}

/**
 * A phone turned upright again shows the slide the slide view was on, not
 * the position reveal stored (`onScrollViewStart`): scrolled to as the scroll
 * view starts, and once more two frames on, once the layout has settled,
 * unless the reader has scrolled (a wheel or a touch move) in between. Nothing
 * while `live()` is false (the viewer's deck was replaced). Returns the stop.
 *
 * Calls `onScrollViewStart`, `slideAt` and `showSlideInScrollView`: the
 * browser tests run their sources together.
 */
export function carrySlideIntoScrollView(deck: ScrollViewDeck, live: () => boolean): () => void {
  return onScrollViewStart(deck, ({ h, v }) => {
    if (!live()) return;
    const root = deck.getSlidesElement();
    const slide = root ? slideAt(root, h, v) : null;
    showSlideInScrollView(deck, slide);
    let moved = false;
    const markMoved = () => {
      moved = true;
    };
    window.addEventListener('wheel', markMoved, { passive: true, once: true });
    window.addEventListener('touchmove', markMoved, { passive: true, once: true });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.removeEventListener('wheel', markMoved);
        window.removeEventListener('touchmove', markMoved);
        if (!moved && live()) showSlideInScrollView(deck, slide);
      });
    });
  });
}
