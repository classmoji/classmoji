import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

/**
 * One duration and curve for every row that fades out of a filtered table
 * instead of vanishing the instant its data no longer matches the active
 * filter (a status resolving, a grade landing, anything that drops a row
 * out from under the viewer mid-visit) — the same values everywhere this
 * hook is used keep the feel identical from one table to the next.
 */
export const FADE_LINGER_MS = 1000;
export const FADE_DURATION_MS = 800;

/** `onRow`'s `style`, or undefined for a row that isn't fading. */
export function fadeRowStyle(fading: boolean): CSSProperties | undefined {
  return fading
    ? {
        opacity: 0,
        transition: `opacity ${FADE_DURATION_MS}ms ease`,
        transitionDelay: `${FADE_LINGER_MS}ms`,
      }
    : undefined;
}

/**
 * Tracks which rows the active filter just dropped so a caller can keep
 * rendering them, fading out, instead of having them vanish the instant the
 * data refetches.
 *
 * `allRows` is the pre-filter list, in its own stable order — a fading row
 * keeps its original index in `displayedRows`, since moving it would remount
 * its DOM node and kill the CSS transition. `visibleRows` is `allRows`
 * narrowed by whatever filter(s) are active. `filterContext` identifies the
 * filter itself (a tab key, a composite of several filters as one string);
 * when it changes between renders, the baseline resets instead of fading —
 * switching filters is a deliberate choice, not a row disappearing out from
 * under the viewer.
 */
export function useFadingRows<T>(
  allRows: T[],
  visibleRows: T[],
  filterContext: string | number | boolean,
  getId: (row: T) => string
): { displayedRows: T[]; fadingIds: Set<string> } {
  const [fadingIds, setFadingIds] = useState<Set<string>>(new Set());
  const prevVisibleRef = useRef<T[] | null>(null);
  const prevVisibleIdsRef = useRef<Set<string> | null>(null);
  const prevContextRef = useRef<typeof filterContext | null>(null);
  const fadeTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(
    () => () => {
      for (const t of fadeTimeoutsRef.current.values()) clearTimeout(t);
    },
    []
  );

  // Marks a dropped row as fading synchronously during render, not in an
  // effect — an effect commits one frame too late and the row flashes gone
  // first.
  if (prevVisibleRef.current !== visibleRows) {
    prevVisibleRef.current = visibleRows;
    const currentIds = new Set(visibleRows.map(getId));
    const contextChanged = prevContextRef.current !== filterContext;
    prevContextRef.current = filterContext;

    if (contextChanged) {
      for (const t of fadeTimeoutsRef.current.values()) clearTimeout(t);
      fadeTimeoutsRef.current.clear();
      if (fadingIds.size > 0) setFadingIds(new Set());
      prevVisibleIdsRef.current = currentIds;
    } else {
      const prevIds = prevVisibleIdsRef.current;
      if (prevIds) {
        const dropped = [...prevIds].filter(
          id => !currentIds.has(id) && !fadeTimeoutsRef.current.has(id)
        );
        if (dropped.length > 0) {
          setFadingIds(prev => {
            const next = new Set(prev);
            for (const id of dropped) next.add(id);
            return next;
          });
        }
      }
      // Keeps still-fading ids too, or a completed fade would look "dropped"
      // again and fade a second time.
      prevVisibleIdsRef.current = new Set([...currentIds, ...fadeTimeoutsRef.current.keys()]);
    }
  }

  useEffect(() => {
    for (const id of fadingIds) {
      if (fadeTimeoutsRef.current.has(id)) continue;
      const timeout = setTimeout(() => {
        setFadingIds(prev => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        fadeTimeoutsRef.current.delete(id);
        prevVisibleIdsRef.current?.delete(id);
      }, FADE_LINGER_MS + FADE_DURATION_MS);
      fadeTimeoutsRef.current.set(id, timeout);
    }
  }, [fadingIds]);

  // From `allRows`, not appended after `visibleRows`, so a fading row keeps
  // its original index.
  const displayedRows = useMemo(() => {
    if (fadingIds.size === 0) return visibleRows;
    const visibleIds = new Set(visibleRows.map(getId));
    return allRows.filter(r => visibleIds.has(getId(r)) || fadingIds.has(getId(r)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows, visibleRows, fadingIds]);

  return { displayedRows, fadingIds };
}
