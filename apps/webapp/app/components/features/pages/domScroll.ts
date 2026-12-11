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
