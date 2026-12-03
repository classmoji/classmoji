import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { IconMessageCircle, IconMessagePlus, IconX } from '@tabler/icons-react';

import { ConfirmDialog } from '~/components/forms/ConfirmDialog.tsx';
import { Composer } from './Composer.tsx';
import { ThreadAnchor, ThreadCard } from './ThreadCard.tsx';
import type { CommentsTab, PageCommentsController } from './usePageCommentsController.ts';
import type { CommentThread, PageComment } from './types.ts';

import './comments.css';

/** How long a thread lingers, fading out, after it is resolved. */
const THREAD_RESOLVE_FADE_MS = 450;

/**
 * How long the panel takes to slide open/closed on a wide screen — kept to
 * one constant so the exit (`closeTimer` above, which keeps the panel
 * mounted exactly this long) and the `duration-[…]` arbitrary value on both
 * the panel's own transform (below) and `comments.css`'s `<body>`
 * padding-right transition never drift apart. A mismatch there is exactly
 * what used to make the open slide read as "too fast" or missing: the
 * content's own reveal/retreat was tuned to 200ms while the panel question
 * had no transform of its own at all, so only the content's motion — easy to
 * miss — ever actually moved.
 */
export const PANEL_SLIDE_MS = 260;

/**
 * The comments panel: right side of the page, a bottom sheet on narrow
 * screens. Open / Resolved tabs, threads in the server's order (document
 * order, page-level and orphaned last), a composer for a new thread on top.
 * Escape closes it (focus back on the button that opened it).
 */
interface CommentsPanelProps {
  controller: PageCommentsController;
  /** The page is in an iframe with no header: the panel starts at the top. */
  embedded?: boolean;
  /**
   * An embedded, auto-height document's `fixed` anchors to this (very tall)
   * document's own box, not the real browser viewport the host scrolls — the
   * same problem `EmbeddedFloatingToolbar` and `PageOutline` solve
   * (route.tsx, embedViewport.ts). Without it, opening the panel while
   * scrolled down into a long page puts it where the document's top is, well
   * above the slice the user is actually looking at. True sizes the panel
   * between the live `--embed-viewport-top`/`-bottom` variables instead of
   * anchoring to one edge with a fixed height.
   */
  viewportTracking?: boolean;
}

export function CommentsButton({
  controller,
  floating = false,
  toolbar = false,
  viewportTracking = false,
}: {
  controller: PageCommentsController;
  /** No header (embedded, reader): a floating button top-right, fixed. */
  floating?: boolean;
  /**
   * The embedded editor's floating toolbar (`$classroomSlug.$pageId/route.tsx`'s
   * `EmbeddedFloatingToolbar`): the same pill look and markup as `floating`
   * (icon, then the open count as plain text), but as a flex child of that
   * toolbar's own positioned container, not fixed itself.
   */
  toolbar?: boolean;
  /**
   * Only with `floating`: true inside an auto-height embed, where `fixed`
   * anchors to this (very tall) document's own box, not the real browser
   * viewport the host scrolls — the same problem `EmbeddedFloatingToolbar`
   * and `CommentsPanel` solve the same way, with the same
   * `--embed-viewport-top` variable. Without it (a full page, the class
   * site, a non-tracking embed, MCP render) the button stays `fixed` to the
   * real viewport, offset by `--reader-comments-button-top` where a host
   * sets one (the class site's own top bar).
   */
  viewportTracking?: boolean;
}) {
  const count = controller.openCount;
  const label = `Comments${count > 0 ? ` (${count} open)` : ''}`;
  const pill =
    'bg-white/95 text-gray-700 shadow-md ring-1 ring-stone-200 backdrop-blur hover:bg-gray-50 dark:bg-neutral-900/95 dark:text-gray-200 dark:ring-neutral-700 dark:hover:bg-neutral-800';
  return (
    <button
      type="button"
      data-comments-toggle=""
      onClick={controller.togglePanel}
      aria-label={label}
      aria-expanded={controller.panelOpen}
      aria-controls="page-comments-panel"
      title="Comments"
      className={
        floating
          ? `${viewportTracking ? 'absolute' : 'fixed top-[var(--reader-comments-button-top,0.75rem)]'} right-3 z-40 flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-sm ${pill}`
          : toolbar
            ? `flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-sm ${pill}`
            : `flex cursor-pointer items-center gap-1 rounded p-1.5 text-sm hover:bg-gray-100 dark:hover:bg-gray-800 ${
                controller.panelOpen
                  ? 'text-gray-900 dark:text-white'
                  : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
              }`
      }
      style={
        floating && viewportTracking
          ? { top: 'calc(var(--embed-viewport-top, 0px) + 1rem)' }
          : undefined
      }
    >
      <IconMessageCircle size={18} />
      {count > 0 && <span className="text-xs font-semibold tabular-nums">{count}</span>}
    </button>
  );
}

export function CommentsPanel({
  controller,
  embedded = false,
  viewportTracking = false,
}: CommentsPanelProps) {
  const {
    panelOpen,
    closePanel,
    threads,
    tab,
    setTab,
    focusBlockId,
    setFocusBlockId,
    draft,
    startThread,
    cancelDraft,
    submitDraft,
    canWrite,
    canResolve,
    frozen,
    act,
    activeThreadId,
    selectThread,
    resolution,
    flash,
    data,
  } = controller;

  const panelRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    comment: PageComment;
    thread: CommentThread;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Desktop slide: in the DOM (`mounted`) for the whole open→close round
  // trip, including the closing animation, which an instant unmount (the
  // old `if (!panelOpen) return null` on its own) would cut off before it
  // could play. `entered` is the resting (open) transform; it starts false
  // even when `panelOpen` is already true on mount so the panel paints
  // off-screen for one frame first — flip it to true before that paint and
  // the browser has nothing to transition FROM, so it just snaps to rest.
  const [mounted, setMounted] = useState(panelOpen);
  const [entered, setEntered] = useState(false);
  const closeTimer = useRef<number | null>(null);
  useEffect(() => {
    if (panelOpen) {
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
      setMounted(true);
      return;
    }
    setEntered(false);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setMounted(false);
    }, PANEL_SLIDE_MS);
    return () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    };
  }, [panelOpen]);

  // Separate from the effect above on purpose: that one fires the instant
  // `panelOpen` flips true, which commits `mounted` but — effects run before
  // the browser has necessarily PAINTED that commit — racing a
  // `requestAnimationFrame` scheduled there against React's own paint for
  // `mounted` let the browser coalesce the off-screen and resting frames
  // into one with nothing to transition from (measured live: the panel's
  // `translate-x-full` never painted at all, entered within ~2 frames of the
  // click). Depending on `mounted` itself means this only runs after a
  // render WITH `mounted` true has committed; the double `requestAnimationFrame`
  // (wait a frame, then wait one more) is the standard way to be sure that
  // commit has actually been painted before flipping to the resting
  // transform, so there is a real off-screen frame to animate away from.
  useEffect(() => {
    if (!mounted || !panelOpen) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [mounted, panelOpen]);

  // Wide screens: the page makes room for the panel instead of sliding under
  // it (comments.css pads <body> by the panel's width while this is set), so
  // no bubble, highlight or button ends up beneath it. Narrow screens keep
  // the bottom sheet as an overlay (the rule only applies from `md`).
  //
  // Keyed on `entered`, not `panelOpen`: `panelOpen` flips the instant the
  // toggle is clicked, but the panel's own slide-in (`entered`, above) is
  // deliberately held back two frames so there is a real off-screen frame to
  // animate away from. Padding on `panelOpen` would start retreating the
  // content (and anything full-width in it, like a page's cover photo)
  // immediately — two frames before the panel's own transform transition
  // even begins — so the room is already partly reserved while the panel is
  // still off-screen, a briefly visible gap between them. Tying both to the
  // same `entered` flip starts them on the same frame; on close `entered`
  // already flips in the same tick as `panelOpen`, so that direction is
  // unaffected.
  useEffect(() => {
    if (!entered) return;
    const root = document.documentElement;
    root.dataset.commentsPanel = 'open';
    return () => {
      delete root.dataset.commentsPanel;
    };
  }, [entered]);

  // On open: focus into the panel; on close: back to the toggle button.
  useEffect(() => {
    if (!panelOpen) return;
    const before = document.activeElement as HTMLElement | null;
    if (!draft) closeRef.current?.focus();
    return () => {
      // Only when the panel took the focus with it (Escape, Close). Closed by
      // anything else (a navigation, a click elsewhere), focus stays put.
      const active = document.activeElement;
      if (active && active !== document.body) return;
      const toggle = document.querySelector<HTMLElement>('[data-comments-toggle]');
      (toggle ?? before)?.focus?.();
    };
    // Only on open/close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen]);

  // The active thread's card, scrolled into the panel's view.
  useEffect(() => {
    if (!panelOpen || !activeThreadId) return;
    const card = panelRef.current?.querySelector(
      `[data-thread-id="${CSS.escape(activeThreadId)}"]`
    );
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [panelOpen, activeThreadId, threads]);

  // A thread shown from the page (`focusThread`): its card scrolled to and
  // flashed once the list is in. One attempt per request: a thread not in
  // the list then (resolved, deleted meanwhile) is not flashed later.
  const flashed = useRef(0);
  useEffect(() => {
    if (!panelOpen || !flash || flashed.current === flash.nonce || threads === null) return;
    flashed.current = flash.nonce;
    const card = panelRef.current?.querySelector<HTMLElement>(
      `[data-thread-id="${CSS.escape(flash.threadId)}"]`
    );
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    card.classList.remove('pg-thread-flash');
    // Restart the animation when the same card is flashed again.
    void card.offsetWidth;
    card.classList.add('pg-thread-flash');
    const done = () => card.classList.remove('pg-thread-flash');
    card.addEventListener('animationend', done, { once: true });
  }, [panelOpen, flash, threads, tab]);

  // A thread resolved just now, while this panel had it in view: kept in the
  // Open list (and out of Resolved, so it isn't briefly in both) for one
  // fade, instead of vanishing the instant the server confirms it. Keyed by
  // thread id so several resolved in quick succession each run their own
  // timer; `threads` (not a click handler) is what we actually watch, since
  // `act` only resolves optimistically — the real transition a reader sees
  // is this prop's `resolvedAt` flipping from null to set.
  //
  // Detected DURING RENDER, not in a `useEffect`: an effect runs only after
  // this render has already committed and painted, so the render that first
  // sees the new `resolvedAt` would compute `open`/`resolved` with
  // `justResolved` still empty — excluding the card from `open` for exactly
  // one frame before the effect caught up and added it back. React reuses a
  // DOM node by `key` only across renders where it keeps appearing; a frame
  // where it's absent unmounts it, so the "fade out" that followed was a
  // brand new node born at opacity 0, never actually transitioning from
  // opacity 1 (confirmed live: the card's `data-thread-id` wrapper vanished
  // for one frame, then reappeared already at `opacity-0`). Comparing here,
  // in the render body, against a ref snapshot and calling `setState`
  // immediately when they differ is the documented pattern for this
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes):
  // it re-renders with the corrected state before the browser ever paints
  // the stale one, so the card never disappears at all.
  const [justResolved, setJustResolved] = useState<Record<string, true>>({});
  const fadeTimers = useRef<Record<string, number>>({});
  const prevThreadsRef = useRef<CommentThread[] | null>(null);
  if (threads !== prevThreadsRef.current) {
    const prev = prevThreadsRef.current;
    prevThreadsRef.current = threads;
    if (prev && threads) {
      const prevById = new Map(prev.map(thread => [thread.id, thread]));
      const additions: Record<string, true> = {};
      let changed = false;
      for (const thread of threads) {
        const before = prevById.get(thread.id);
        if (!before || before.resolvedAt !== null || thread.resolvedAt === null) continue;
        if (justResolved[thread.id]) continue;
        additions[thread.id] = true;
        changed = true;
      }
      if (changed) {
        setJustResolved(current => ({ ...current, ...additions }));
      }
    }
  }
  // The timer that later drops each addition (once its fade has played) IS a
  // real side effect (a timeout), so that part stays in a `useEffect` —
  // nothing about ITS one-render lag matters, since by the time it fires the
  // card has long since finished fading and this only removes it from the
  // DOM, already invisible.
  useEffect(() => {
    for (const id of Object.keys(justResolved)) {
      if (fadeTimers.current[id] !== undefined) continue;
      fadeTimers.current[id] = window.setTimeout(() => {
        delete fadeTimers.current[id];
        setJustResolved(current => {
          if (!(id in current)) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
      }, THREAD_RESOLVE_FADE_MS);
    }
  }, [justResolved]);
  useEffect(
    () => () => {
      for (const id of Object.values(fadeTimers.current)) window.clearTimeout(id);
    },
    []
  );

  const { open, resolved } = useMemo(() => {
    const all = threads ?? [];
    const inScope = focusBlockId ? all.filter(thread => thread.blockId === focusBlockId) : all;
    return {
      open: inScope.filter(thread => thread.resolvedAt === null || justResolved[thread.id]),
      resolved: inScope.filter(thread => thread.resolvedAt !== null && !justResolved[thread.id]),
    };
  }, [threads, focusBlockId, justResolved]);
  const shown = tab === 'open' ? open : resolved;

  if (!mounted) return null;

  // Tabs: arrow keys, Home and End move between them (roving tabindex).
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const order: CommentsTab[] = ['open', 'resolved'];
    const index = order.indexOf(tab);
    let next: CommentsTab | null = null;
    if (event.key === 'ArrowRight') next = order[(index + 1) % order.length];
    else if (event.key === 'ArrowLeft') next = order[(index + order.length - 1) % order.length];
    else if (event.key === 'Home') next = order[0];
    else if (event.key === 'End') next = order[order.length - 1];
    if (!next) return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`page-comments-tab-${next}`)?.focus();
  };

  const tabClass = (selected: boolean) =>
    `rounded-md px-2.5 py-1 text-sm font-medium transition-colors ${
      selected
        ? 'bg-stone-100 text-gray-900 dark:bg-neutral-800 dark:text-white'
        : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'
    }`;

  return (
    <>
      <aside
        id="page-comments-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby="page-comments-title"
        aria-hidden={!panelOpen}
        tabIndex={-1}
        onKeyDown={event => {
          if (event.key === 'Escape' && !pendingDelete) {
            event.preventDefault();
            closePanel();
          }
        }}
        className={`fixed z-[45] flex flex-col overflow-hidden bg-gray-100 dark:bg-[#141414] max-md:inset-x-0 max-md:bottom-0 max-md:h-[72dvh] max-md:rounded-t-2xl max-md:shadow-xl max-md:ring-1 max-md:ring-stone-200 dark:max-md:ring-neutral-800 md:right-0 md:w-[min(380px,100vw)] md:border-l md:border-stone-200 dark:md:border-neutral-800 md:transition-transform md:duration-[260ms] md:ease-out ${
          // The panel's own slide, desktop only: off-screen (translated by
          // its own width, whatever that resolves to) until `entered`, which
          // a `requestAnimationFrame` flips true one paint after mount so
          // the browser has a FROM state to animate away from — flipping it
          // true in the same commit that mounts the panel would let the
          // browser collapse both into one frame, and it would just snap to
          // rest with nothing to see (exactly the "too fast" symptom this
          // replaces). Not entered (including the whole exit window, since
          // `mounted` outlives `panelOpen` by PANEL_SLIDE_MS) = off-screen;
          // pointer-events off then too, so a mid-slide click can't land on
          // a control that is about to disappear.
          entered ? 'md:translate-x-0' : 'md:translate-x-full md:pointer-events-none'
        } ${
          // Desktop: flush to the real window's right, top and bottom edges —
          // no margin, no rounding, no outer shadow — so the page reads as
          // sliding left (comments.css pads <body>, which transitions) to
          // reveal a panel that was already sitting there, not a card
          // floating above the page. Only a left border marks the seam.
          // Below `md` the panel is still the original floating bottom
          // sheet (its own shadow/ring above), untouched.
          //
          // Embedded, auto-height document: `fixed` anchors to this (very
          // tall) document's own box, not the real browser viewport the host
          // scrolls — the same problem `EmbeddedFloatingToolbar` and
          // `PageOutline` solve (route.tsx, embedViewport.ts). `md:absolute`
          // plus sizing the panel between the live `--embed-viewport-top`/
          // `-bottom` variables, instead of anchoring to one fixed edge, keeps
          // it over whatever slice of the page the host currently has
          // scrolled into view — not the real viewport's edges here, since an
          // `absolute` box is positioned against this (tall) document.
          // `max-md:`'s bottom-sheet layout above is untouched: it only
          // applies below `md`, where this document is never the tall,
          // auto-height one (the narrow embed keeps its own scrollbar).
          viewportTracking
            ? 'md:absolute md:top-[var(--embed-viewport-top,0px)] md:h-[calc(var(--embed-viewport-bottom,100vh)-var(--embed-viewport-top,0px))]'
            : // Embedded (no header above) vs. full page (below the top bar
              // and the page header, so the header's buttons, the comments
              // toggle among them, stay reachable — a host with another top
              // bar sets `--reader-comments-panel-top`, the class site,
              // site/styles.ts). Either way flush to the window's bottom.
              embedded
                ? 'md:top-0 md:bottom-0'
                : 'md:top-[var(--reader-comments-panel-top,6.5rem)] md:bottom-0'
        }`}
      >
        <div className="flex items-center gap-2 border-b border-stone-200 px-4 py-2.5 dark:border-neutral-800">
          <h2
            id="page-comments-title"
            className="text-sm font-semibold text-gray-900 dark:text-white"
          >
            Comments
          </h2>
          <div role="tablist" aria-label="Comment threads" className="ml-2 flex gap-1">
            {(['open', 'resolved'] as const).map(id => (
              <button
                key={id}
                id={`page-comments-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={tab === id}
                aria-controls="page-comments-tabpanel"
                tabIndex={tab === id ? 0 : -1}
                onClick={() => setTab(id)}
                onKeyDown={onTabKey}
                className={tabClass(tab === id)}
              >
                {id === 'open' ? 'Open' : 'Resolved'}{' '}
                <span className="tabular-nums text-gray-400 dark:text-gray-500">
                  {id === 'open' ? open.length : resolved.length}
                </span>
              </button>
            ))}
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={closePanel}
            aria-label="Close comments"
            title="Close (Esc)"
            className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-gray-500 hover:bg-stone-200/60 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-neutral-800 dark:hover:text-gray-100"
          >
            <IconX size={16} />
          </button>
        </div>

        {(focusBlockId || (canWrite && !draft)) && (
          <div className="flex flex-wrap items-center gap-2 border-b border-stone-200 px-4 py-2 text-xs dark:border-neutral-800">
            {focusBlockId && (
              <>
                <span className="text-gray-600 dark:text-gray-300">Comments on one block</span>
                <button
                  type="button"
                  onClick={() => setFocusBlockId(null)}
                  className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Show all
                </button>
              </>
            )}
            {canWrite && !draft && (
              <button
                type="button"
                onClick={() =>
                  startThread({ blockId: focusBlockId, quote: null, quoteOccurrence: 0 })
                }
                className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 font-medium text-gray-700 ring-1 ring-stone-200 hover:bg-white dark:text-gray-200 dark:ring-neutral-700 dark:hover:bg-neutral-800"
              >
                <IconMessagePlus size={14} />
                {focusBlockId ? 'Comment on this block' : 'Comment on page'}
              </button>
            )}
          </div>
        )}

        {frozen && (
          <p className="border-b border-stone-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-neutral-800 dark:bg-amber-950/40 dark:text-amber-200">
            This classroom is locked. Comments are read-only.
          </p>
        )}

        <div
          id="page-comments-tabpanel"
          role="tabpanel"
          aria-labelledby={`page-comments-tab-${tab}`}
          className="flex-1 space-y-3 overflow-y-auto p-3"
        >
          {draft && canWrite && (
            <div className="rounded-xl bg-white p-3 ring-2 ring-blue-400/70 dark:bg-neutral-900 dark:ring-blue-500/60">
              <div className="mb-2">
                <ThreadAnchor
                  blockId={draft.blockId}
                  quote={draft.quote}
                  resolution={
                    draft.blockId && !draft.quote ? undefined : { status: 'found', excerpt: '' }
                  }
                />
              </div>
              <Composer
                label="New comment"
                placeholder={draft.blockId ? 'Add a comment…' : 'Add a comment on the page…'}
                submitLabel="Post comment"
                autoFocus
                cancelLabel="Cancel"
                onCancel={() => {
                  cancelDraft();
                  // The composer goes away: keep focus in the panel (Escape closes it).
                  closeRef.current?.focus();
                }}
                onSubmit={submitDraft}
              />
            </div>
          )}

          {threads === null ? (
            <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
              {data.loading ? 'Loading comments…' : 'Comments could not be loaded.'}
            </div>
          ) : shown.length === 0 ? (
            !draft && (
              <div className="py-12 text-center text-gray-500 dark:text-gray-400">
                <div className="font-medium">
                  {tab === 'open' ? 'No open comments' : 'No resolved comments'}
                </div>
                <div className="text-sm">
                  {tab === 'open' && canWrite
                    ? 'Select text on the page, or comment on the page as a whole.'
                    : ''}
                </div>
              </div>
            )
          ) : (
            shown.map(thread => (
              <div
                key={thread.id}
                data-thread-id={thread.id}
                className={`transition-opacity ease-out ${
                  justResolved[thread.id]
                    ? 'pointer-events-none opacity-0 duration-[450ms]'
                    : 'opacity-100 duration-150'
                }`}
              >
                <ThreadCard
                  thread={thread}
                  resolution={resolution[thread.id]}
                  active={thread.id === activeThreadId}
                  canWrite={canWrite}
                  canResolve={canResolve}
                  frozen={frozen}
                  act={act}
                  onSelect={selectThread}
                  onRequestDelete={(comment, owner) => setPendingDelete({ comment, thread: owner })}
                  freezeAsOpen={Boolean(justResolved[thread.id])}
                />
              </div>
            ))
          )}
        </div>
      </aside>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this comment?"
        body={
          pendingDelete && pendingDelete.thread.comments.length === 1
            ? [
                'It is removed for everyone.',
                'It is the only comment in its thread, so the thread goes too.',
              ]
            : 'It is removed for everyone.'
        }
        confirmLabel="Delete"
        variant="danger"
        busy={deleting}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          if (!pendingDelete) return;
          setDeleting(true);
          await act({ intent: 'delete', commentId: pendingDelete.comment.id });
          setDeleting(false);
          setPendingDelete(null);
        }}
      />
    </>
  );
}
