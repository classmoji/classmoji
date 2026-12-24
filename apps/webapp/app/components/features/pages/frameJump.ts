import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { nearestScroller } from './domScroll';
import type { PageScrollMessage } from './pageLinks';

/**
 * Where the frame's scroll box (the window when the page scrolls as a whole)
 * goes for the spot a `page-scroll` names (`top` within the frame), and
 * whether it can get there: false when the spot sits too near the end of
 * what the box holds, or below a frame not yet grown to the document that
 * asked.
 */
function frameSpot(frame: HTMLElement, message: PageScrollMessage) {
  const scroller = nearestScroller(frame);
  const usesWindow = scroller === document.documentElement || scroller === document.body;
  const scrollerTop = usesWindow ? 0 : scroller.getBoundingClientRect().top;
  const frameOffsetInScroller =
    scroller.scrollTop + (frame.getBoundingClientRect().top - scrollerTop);
  const viewportSize = usesWindow ? window.innerHeight : scroller.clientHeight;
  const target = Math.max(
    0,
    frameOffsetInScroller +
      message.top -
      (message.align === 'center' ? viewportSize / 2 : message.offset)
  );
  const room =
    (usesWindow ? document.documentElement.scrollHeight : scroller.scrollHeight) - viewportSize;
  return { scroller, target, reachable: target <= room + 1 };
}

/**
 * Scrolls the frame's scroll box so the spot a `page-scroll` names sits where
 * it asks, as far as the box scrolls. False when the box cannot scroll that
 * far (`frameSpot`).
 */
export function scrollToFrameSpot(frame: HTMLElement, message: PageScrollMessage): boolean {
  const { scroller, target, reachable } = frameSpot(frame, message);
  scroller.scrollTo({ top: target, behavior: 'smooth' });
  return reachable;
}

/** Keys that scroll the page they are pressed on. */
const SCROLL_KEYS = new Set([' ', 'ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp']);

/**
 * The host's side of a `page-scroll` from an `autoHeight` frame. `jump`
 * scrolls to the spot. A Lexicon jump (`lexicon`) out of reach is held when
 * the frame may be sized to the page it left: the jump that brings the
 * Lexicon page into the frame (`arrival`, which the host tells from the
 * messages it has had), or one whose spot lies below the frame's current
 * bottom. Any other jump out of reach (a term near the end of the Lexicon
 * the frame already shows, a page's own outline heading or comment) goes as
 * far as the box scrolls and is not held.
 *
 * A held jump lasts until the frame's next height report, whatever its
 * value (the host calls `heightReported` on every `page-height`, beside
 * setting the frame's height): once that height is on the frame, the jump
 * is taken again, as far as the box scrolls at that height (a term near the
 * end of the Lexicon comes into view, not to the top), and let go, so it
 * never lands on a later change of the frame's height.
 *
 * `drop` lets the held jump go; the host calls it when the frame shows
 * another document (a page, a deck) or is pointed elsewhere. A person
 * scrolling this window (wheel, touch, a scroll key) drops it too, and so
 * does any press of theirs in this window (a scroll bar dragged, middle-click
 * autoscroll, which no scroll event tells from the jump's own scrolling);
 * their input inside the frame never reaches this window.
 */
export function useFrameJump(frameRef: RefObject<HTMLIFrameElement | null>) {
  const heldRef = useRef<PageScrollMessage | null>(null);
  // Bumped by a height report while a jump is held: the effect below runs
  // once that report's height is on the frame, even when it is unchanged.
  const [report, setReport] = useState(0);

  useLayoutEffect(() => {
    const held = heldRef.current;
    heldRef.current = null;
    const frame = frameRef.current;
    if (!held || !frame) return;
    scrollToFrameSpot(frame, held);
  }, [frameRef, report]);

  useEffect(() => {
    const onInput = (event: Event) => {
      if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) return;
      heldRef.current = null;
    };
    const types = ['wheel', 'touchmove', 'keydown', 'mousedown'] as const;
    for (const type of types) {
      window.addEventListener(type, onInput, { capture: true, passive: true });
    }
    return () => {
      for (const type of types) window.removeEventListener(type, onInput, { capture: true });
    };
  }, []);

  const jump = useCallback(
    (message: PageScrollMessage, { arrival }: { arrival: boolean }) => {
      const frame = frameRef.current;
      if (!frame) return;
      const reached = scrollToFrameSpot(frame, message);
      const belowFrame = message.top > frame.getBoundingClientRect().height;
      heldRef.current = message.lexicon && !reached && (arrival || belowFrame) ? message : null;
    },
    [frameRef]
  );

  const heightReported = useCallback(() => {
    if (heldRef.current) setReport(n => n + 1);
  }, []);

  const drop = useCallback(() => {
    heldRef.current = null;
  }, []);

  return { jump, drop, heightReported };
}
