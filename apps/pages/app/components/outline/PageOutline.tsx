import { useCallback, useEffect, useRef, useState } from 'react';
import {
  activeIndex,
  sameOutline,
  toOutline,
  type OutlineItem,
  type RawHeading,
} from './outline.ts';

/**
 * A Notion-style outline on the right edge of a page: a column of small gray bars
 * (longest for an H1, shorter for an H2 and H3) that opens, on hover or keyboard focus, into
 * a menu of the page's H1, H2 and H3 headings (indented by level). Clicking one scrolls to it.
 *
 * It reads the headings off the rendered document, so it serves the editor, the
 * reader and a live-edited page alike, and follows edits as they are made.
 */

const HEADING = '.bn-editor [data-content-type="heading"]';
/** Where a heading lands below the top of the viewport when jumped to. */
const JUMP_OFFSET = 72;
const MAX_BARS = 24;

/** The nearest ancestor that scrolls (the page itself when none does). */
function scroller(el: HTMLElement | undefined): HTMLElement {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

function scrolledToBottom(el: HTMLElement | undefined): boolean {
  const box = scroller(el);
  return (
    box.scrollHeight > box.clientHeight + 1 &&
    box.scrollTop + box.clientHeight >= box.scrollHeight - 2
  );
}

function readHeadings(): { raw: RawHeading[]; els: HTMLElement[] } {
  const raw: RawHeading[] = [];
  const els: HTMLElement[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(HEADING)) {
    // A heading inside a closed toggle has no box to scroll to.
    if (el.getClientRects().length === 0) continue;
    raw.push({
      id: el.closest('[data-id]')?.getAttribute('data-id') ?? null,
      levelAttr: el.getAttribute('data-level'),
      text: el.textContent ?? '',
    });
    els.push(el);
  }
  return { raw, els };
}

export default function PageOutline() {
  const [items, setItems] = useState<OutlineItem[]>([]);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const elsRef = useRef<HTMLElement[]>([]);
  const closeTimer = useRef<number | null>(null);
  // The heading just jumped to, kept current until the reader scrolls by hand: a heading
  // near the end of the page can't reach the top, and would otherwise lose to the last one.
  const pinned = useRef<number | null>(null);

  // Re-read the headings when the document changes (typing, a peer's edit, a toggle).
  useEffect(() => {
    let frame = 0;
    const refresh = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const { raw, els } = readHeadings();
        const next = toOutline(raw);
        elsRef.current = next.map(item => els[item.index]);
        setItems(previous => (sameOutline(previous, next) ? previous : next));
        updateActive();
      });
    };
    const updateActive = () => {
      if (pinned.current !== null) {
        setActive(pinned.current);
        return;
      }
      const tops = elsRef.current.map(el => el.getBoundingClientRect().top);
      const last = elsRef.current[elsRef.current.length - 1];
      setActive(activeIndex(tops, JUMP_OFFSET + 24, scrolledToBottom(last)));
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', refresh);
    // Capture: the page may scroll inside a container, not the window.
    window.addEventListener('scroll', updateActive, { capture: true, passive: true });
    // The reader takes over: follow the scroll position again.
    const release = () => {
      pinned.current = null;
    };
    for (const type of ['wheel', 'touchmove', 'keydown', 'mousedown'] as const) {
      window.addEventListener(type, release, { passive: true });
    }
    return () => {
      for (const type of ['wheel', 'touchmove', 'keydown', 'mousedown'] as const) {
        window.removeEventListener(type, release);
      }
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', updateActive, { capture: true });
    };
  }, []);

  const openMenu = useCallback(() => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
    setOpen(true);
  }, []);
  const closeMenu = useCallback(() => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), 160);
  }, []);

  const jumpTo = (index: number) => {
    const el = elsRef.current[index];
    if (!el) return;
    // The heading itself lands JUMP_OFFSET below the top (its block carries a gap above it).
    el.style.scrollMarginTop = `${JUMP_OFFSET}px`;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    pinned.current = index;
    setActive(index);
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };

  if (items.length < 2) return null;

  // Very long pages: the bars thin out, every heading is still in the menu.
  const stride = Math.max(1, Math.ceil(items.length / MAX_BARS));
  const bars = items
    .map((item, index) => ({ item, index }))
    .filter(({ index }) => index % stride === 0);

  return (
    <nav
      aria-label="Page outline"
      data-no-burst=""
      className="fixed right-5 top-1/2 z-30 hidden -translate-y-1/2 min-[900px]:block print:hidden"
      onMouseEnter={openMenu}
      onMouseLeave={closeMenu}
      onFocus={openMenu}
      onBlur={closeMenu}
    >
      {/* The bars. They fade out as the menu takes their place. */}
      <button
        type="button"
        aria-label="Show page outline"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className={`flex cursor-pointer flex-col items-end gap-[16px] rounded-md px-2 py-3 transition-opacity duration-200 ${
          open ? 'opacity-0' : 'opacity-100'
        }`}
      >
        {bars.map(({ item, index }) => {
          const isActive = index >= active && index < active + stride;
          return (
            <span
              key={item.id}
              className={`block h-[3px] rounded-full transition-colors ${
                item.level === 1 ? 'w-5' : item.level === 2 ? 'w-3.5' : 'w-2.5'
              } ${
                // The gray of the scrollbar thumb (tailwind.css, `data-embedded`); the current
                // heading's bar is a darker step of the same ink.
                isActive
                  ? 'bg-[rgba(10,10,10,0.22)] dark:bg-[rgba(255,255,255,0.38)]'
                  : 'bg-[rgba(10,10,10,0.08)] dark:bg-[rgba(255,255,255,0.14)]'
              }`}
            />
          );
        })}
      </button>

      {/* The menu, in the bars' place: fades in and slides left. Always mounted so it can
          animate out too; `invisible` takes it out of the tab order when closed. */}
      <div
        role="menu"
        aria-label="Headings on this page"
        className={`absolute right-0 top-1/2 max-h-[calc(100vh-6rem)] w-64 -translate-y-1/2 overflow-y-auto rounded-xl bg-white p-2.5 shadow-lg ring-1 ring-black/10 transition-[opacity,transform,translate,visibility] duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)] dark:bg-neutral-800 dark:ring-white/10 ${
          open
            ? 'visible translate-x-0 opacity-100'
            : 'pointer-events-none invisible translate-x-4 opacity-0'
        }`}
      >
        {items.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            onClick={() => jumpTo(index)}
            className={`block w-full truncate rounded-md py-2 pr-3 text-left text-sm transition-colors hover:bg-gray-100 dark:hover:bg-neutral-700 ${
              item.level === 1 ? 'pl-3' : item.level === 2 ? 'pl-7' : 'pl-11'
            } ${
              index === active
                ? '!font-semibold text-gray-900 dark:text-white'
                : 'text-gray-600 dark:text-gray-300'
            }`}
          >
            {item.text}
          </button>
        ))}
      </div>
    </nav>
  );
}
