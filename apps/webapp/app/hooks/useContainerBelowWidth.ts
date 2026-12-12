import { useEffect, useState } from 'react';
import type { RefObject } from 'react';

/**
 * Whether `ref`'s element is currently narrower than `thresholdPx` — for a
 * layout choice CSS itself can't make, because it depends on comparing a
 * container's real width against a number computed elsewhere (not a plain
 * literal a `@container`/`@media` condition could name). Unlike measuring a
 * table's own column content, this reads only the container's own width via
 * `ResizeObserver`, so there's no content pass, no remeasure timing, nothing
 * to get stale.
 *
 * Starts `false` (assumes wide enough) until the observer's first
 * callback — a table's proportional-but-generous column still renders
 * something reasonable server-side; the client then settles to the real
 * answer on mount and on every resize after.
 */
export function useContainerBelowWidth(
  ref: RefObject<HTMLElement | null>,
  thresholdPx: number
): boolean {
  const [below, setBelow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      setBelow(entry.contentRect.width < thresholdPx);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, thresholdPx]);

  return below;
}
