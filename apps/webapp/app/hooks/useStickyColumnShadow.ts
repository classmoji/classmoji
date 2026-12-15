import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Toggles `is-scrolled` on `ref`'s element whenever it's scrolled away from
 * its left edge, and keeps its `--table-height` custom property in sync with
 * the real antd table's own rendered height (not the pagination footer below
 * it) — both for `.cm-proportional-table-shadow`, the continuous overlay
 * that gives the pinned column its "there's more, scrolled under me" cue
 * (see `.cm-proportional-table` in `app/styles/global.css`): height needs to
 * be real, not `100%`, since `100%` inside the CSS-grid stack the overlay
 * shares with the antd `Table` would stretch to match the TALLER of the two
 * (table + pagination together), spilling the shadow down into the
 * pagination row. A plain scroll listener toggling the class, and a
 * `ResizeObserver` setting the custom property and re-checking the class (a
 * resize can change whether there's anything left to scroll to without
 * `scrollLeft` itself changing, and so without a native `scroll` event) —
 * not React state: all of this can fire on every scroll pixel or layout
 * change, and none of it needs a re-render to take visible effect.
 */
export function useStickyColumnShadow(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const updateScrolled = () => {
      el.classList.toggle('is-scrolled', el.scrollLeft > 0);
    };
    updateScrolled();
    el.addEventListener('scroll', updateScrolled, { passive: true });

    const table = el.querySelector<HTMLElement>('.ant-table-container');
    let resizeObserver: ResizeObserver | undefined;
    if (table) {
      resizeObserver = new ResizeObserver(() => {
        el.style.setProperty('--table-height', `${table.offsetHeight}px`);
        updateScrolled();
      });
      resizeObserver.observe(table);
    }

    return () => {
      el.removeEventListener('scroll', updateScrolled);
      resizeObserver?.disconnect();
    };
  }, [ref]);
}
