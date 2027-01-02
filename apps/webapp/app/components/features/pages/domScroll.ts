/**
 * The nearest ancestor of `el` that actually scrolls — a card's own
 * `overflow-y-auto` content column, normally — or the real document when
 * none does (`el` not scrolled by anything narrower than the window).
 *
 * Shared by every host that embeds an `autoHeight` page and needs to turn a
 * `classmoji:page-scroll` message (a click inside the frame asking to be
 * scrolled to) into a real scroll of ITS OWN container.
 */
export function nearestScroller(el: HTMLElement): HTMLElement {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

/**
 * The height an `autoHeight` frame takes at a `classmoji:page-height` report.
 * While something in the frame has the screen (a Code exercise, a video, a
 * deck), the frame is as wide as the screen and its page may be shorter for
 * it. It keeps its height then, so the scroll box around it stays tall enough
 * for where the reader was; the page reports again when it is back.
 */
export function nextFrameHeight(
  frame: HTMLIFrameElement | null,
  current: number | null,
  reported: number
): number {
  const fullScreen = frame !== null && document.fullscreenElement === frame;
  return fullScreen ? Math.max(current ?? 0, reported) : reported;
}
