import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { EditorView } from 'prosemirror-view';
import { COPY_BUTTON_CLASS, COPY_TOGGLE_CLASS } from '@classmoji/page-schema';

import type { CommentsBridge } from './commentsBridge.ts';
import {
  blockContentText,
  commentResolution,
  offsetForPos,
  setCommentDecorations,
  subscribeCommentResolution,
  type CommentsEditor,
} from './commentsPlugin.ts';
import { occurrenceAt, quoteForSelection } from './quoteAnchor.ts';
import { QUOTE_MAX, type NewThreadDraft } from './types.ts';
import { bridgeTarget, buildScrollMessage } from '../../routes/$classroomSlug/embedBridge.ts';
import { TERM_CLASS, TERM_DEFINED_ATTR } from '../lexicon/termRender.ts';

import './comments.css';

/**
 * The comment UI that lives ON the page, in either host (the read-only
 * viewer or the editor): it feeds the decorations plugin from the bridge,
 * reports back where each thread was found, and draws three things over the
 * document without touching it:
 *
 * - "Comment" under a text selection that stays inside one block;
 * - a small comment button beside the block under the mouse, or the block a
 *   touch or a pen tapped (a block-level thread);
 * - a flash over a block the panel asked to show.
 *
 * Clicks on the plugin's bubbles and highlights are caught here too
 * (delegated from the container), and handed to the route.
 */
interface CommentsHostProps {
  editor: CommentsEditor & {
    isEditable: boolean;
    prosemirrorView?: EditorView;
    onMount: (fn: () => void) => () => void;
  };
  bridge: CommentsBridge;
  /**
   * The host's root element: pointer and selection events are read on it.
   * Render this component as its FIRST child: the overlays are positioned
   * from a zero-height anchor at its top-left corner, so the root needs no
   * positioning of its own.
   */
  container: HTMLElement | null;
  /**
   * Same values `$classroomSlug/route.tsx` hands every embedded descendant
   * via outlet context — passed down as plain props here, never read with
   * `useOutletContext` directly: this component (reachable from `PageReader`,
   * and so from the reader island and the class site, none of them a React
   * Router app) must stay router-free. Omitted/false: the click-to-focus
   * scroll below is a no-op, same as before this existed.
   */
  classroomSlug?: string;
  embedParentOrigin?: string | null;
  viewportTracking?: boolean;
}

const BLOCK_OUTER = '.bn-block-outer[data-id]';
/**
 * What a tap is for already: no block comment button after one. Besides
 * links and controls: a video or audio player, a callout's emoji (the
 * editor's emoji picker), a lexicon term (opens its card) and a comment
 * highlight (opens its thread in the reader; in the editor a tap there
 * places the caret, and draws no button either, as on any other highlight's
 * text, to keep one rule for both).
 */
const TAP_CONTROLS =
  'a[href], button, input, select, textarea, label, summary, video, audio, .callout-emoji, ' +
  `[role="button"], [role="checkbox"], [data-comment-thread], .${TERM_CLASS}[${TERM_DEFINED_ATTR}]`;
/**
 * A control in a block's own top-right corner (a code block's Copy), where
 * the button goes in the corner layout: a tap there shows no button, so the
 * next tap meant for the control reaches it. A reader still comments on the
 * block by selecting its text.
 */
const CORNER_CONTROLS = `:scope > .bn-block > .bn-block-content :is(.${COPY_BUTTON_CLASS}, .${COPY_TOGGLE_CLASS})`;
/** How long after a tap shows the button a scroll leaves it (the editor's focus scroll). */
const TAP_SCROLL_GRACE_MS = 400;

interface SelectionTarget {
  draft: NewThreadDraft;
  /** Position relative to `anchorRef`'s top-left — see `hover`'s same math. */
  x: number;
  y: number;
}

interface HoverTarget {
  blockId: string;
  top: number;
  left: number;
  /** Shown by a tap (it stays until the next tap or a scroll), not by a mouse. */
  tapped: boolean;
}

interface Flash {
  key: number;
  blockId: string;
  top: number;
  left: number;
  width: number;
  height: number;
}

type PMDoc = EditorView['state']['doc'];

/** The innermost blockContainer around a resolved position: its start and node. */
function blockAround(doc: PMDoc, pos: number) {
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'blockContainer') return { pos: $pos.before(depth), node };
  }
  return null;
}

/**
 * Room, in px, right of the editor before something cuts it off: the window
 * (less its scrollbar), any ancestor that clips its overflow (the pages
 * app's scroll pane), or the comments panel when it sits beside the page.
 */
export function roomOnTheRight(element: HTMLElement): number {
  const doc = element.ownerDocument;
  const html = doc.documentElement;
  let clip = html.clientWidth;
  for (let node = element.parentElement; node && node !== html; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowX;
    if (!overflow || overflow === 'visible') continue;
    clip = Math.min(clip, node.getBoundingClientRect().left + node.clientLeft + node.clientWidth);
  }
  const panel = doc.getElementById('page-comments-panel');
  if (panel && html.dataset.commentsPanel === 'open') {
    const rect = panel.getBoundingClientRect();
    // Beside the page (not the full-width bottom sheet).
    if (rect.left > 0) clip = Math.min(clip, rect.left);
  }
  return clip - element.getBoundingClientRect().right;
}

/** The bubble goes in the right margin only with this much room (gap + a two-digit pill + slack). */
const BUBBLE_GUTTER = 52;
/** The bubble's width inside the block's top-right corner, for the hover button. */
const INSIDE_BUTTON = 24;

/** The selection as a new thread on one block, or null when it is not one. */
export function selectionDraft(view: EditorView, range: Range): NewThreadDraft | null {
  let from: number;
  let to: number;
  try {
    from = view.posAtDOM(range.startContainer, range.startOffset);
    to = view.posAtDOM(range.endContainer, range.endOffset);
  } catch {
    return null;
  }
  if (to < from) [from, to] = [to, from];
  const doc = view.state.doc;
  const start = blockAround(doc, from);
  const end = blockAround(doc, to);
  if (!start || !end || start.pos !== end.pos) return null;
  const content = start.node.firstChild;
  const blockId = start.node.attrs.id as string | undefined;
  if (!content || !blockId) return null;
  const contentStart = start.pos + 2;
  const contentEnd = contentStart + content.content.size;
  // Both ends inside the block's own content (not in its nested children).
  if (from < contentStart || to > contentEnd) return null;
  const text = blockContentText(content);
  const picked = quoteForSelection(
    text,
    offsetForPos(content, contentStart, from),
    offsetForPos(content, contentStart, to),
    QUOTE_MAX
  );
  if (!picked) return null;
  return {
    blockId,
    quote: picked.quote,
    quoteOccurrence: occurrenceAt(text, picked.quote, picked.start),
  };
}

export function CommentsHost({
  editor,
  bridge,
  container,
  classroomSlug,
  embedParentOrigin = null,
  viewportTracking = false,
}: CommentsHostProps) {
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const { input, canWrite } = snapshot;

  // Route → plugin. Again after every (re)mount of the view, to be safe.
  const inputRef = useRef(input);
  inputRef.current = input;
  useEffect(() => {
    setCommentDecorations(editor, input);
    bridge.actions.setResolution(commentResolution(editor));
  }, [editor, bridge, input]);
  useEffect(() => editor.onMount(() => setCommentDecorations(editor, inputRef.current)), [editor]);

  // Plugin → route: where each thread was found.
  useEffect(() => {
    return subscribeCommentResolution(editor, resolution =>
      bridge.actions.setResolution(resolution)
    );
  }, [editor, bridge]);

  // Bubbles and highlights → the panel.
  useEffect(() => {
    if (!container) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const bubble = target?.closest?.('[data-comment-block]');
      if (bubble && container.contains(bubble)) {
        event.preventDefault();
        bridge.actions.openBlock((bubble as HTMLElement).dataset.commentBlock ?? '');
        return;
      }
      const highlight = target?.closest?.('[data-comment-thread]');
      if (highlight && container.contains(highlight)) {
        // A click, not the end of a drag that selected text; and not in the
        // editor, where a click in a highlight is placing the caret.
        if (window.getSelection()?.isCollapsed === false) return;
        if (editor.isEditable) return;
        bridge.actions.openThread((highlight as HTMLElement).dataset.commentThread ?? '');
      }
    };
    container.addEventListener('click', onClick);
    return () => container.removeEventListener('click', onClick);
  }, [container, bridge, editor]);

  // Overlays are placed relative to this (zero-height, at the container's top-left)
  // — DOCUMENT coordinates, not viewport ones: in the autoHeight embed (the webapp's
  // own card, or the owner/teacher editor window) nothing inside this iframe actually
  // scrolls — the HOST scrolls the whole (tall) iframe instead — so `position: fixed`
  // plus `getBoundingClientRect()`/`window.innerWidth` math pins an overlay to
  // wherever that spot happens to sit in the iframe's own (never-moving) box, which
  // is usually off whatever slice of it the host currently has on screen. Anchor-
  // relative `position: absolute` has no such assumption: it just stays where the
  // content is, in both this mode and the peek drawer's genuinely-scrolling one.
  const anchorRef = useRef<HTMLDivElement | null>(null);

  // "Comment" under a selection inside one block.
  const [selection, setSelection] = useState<SelectionTarget | null>(null);
  useEffect(() => {
    if (!container || !canWrite) {
      setSelection(null);
      return;
    }
    let frame = 0;
    const read = () => {
      frame = 0;
      const selected = window.getSelection();
      const view = editor.prosemirrorView;
      if (!selected || selected.isCollapsed || selected.rangeCount === 0 || !view) {
        setSelection(null);
        return;
      }
      const range = selected.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        setSelection(null);
        return;
      }
      const draft = selectionDraft(view, range);
      const rect = range.getBoundingClientRect();
      if (!draft || (rect.width === 0 && rect.height === 0)) {
        setSelection(null);
        return;
      }
      const box = (anchorRef.current ?? container).getBoundingClientRect();
      setSelection({
        draft,
        x: rect.left + rect.width / 2 - box.left,
        y: rect.bottom + 8 - box.top,
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    const hide = () => setSelection(null);
    document.addEventListener('selectionchange', schedule);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('selectionchange', schedule);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [container, canWrite, editor]);

  // Bubbles and the block button in the right margin (room for them) or in
  // the block's top-right corner (phones, full-width pages): see `relayout`.
  const outsideRef = useRef(false);

  // The block under a mouse, or the block a touch or a pen tapped, for its
  // comment button.
  const [hover, setHover] = useState<HoverTarget | null>(null);
  // When a tap last showed the button (`TAP_SCROLL_GRACE_MS`).
  const tappedAt = useRef(0);
  // Where a block's button goes, from where the block is now. Null: no such
  // block on the page, or one with a bubble, which is its button already.
  const placeFor = useCallback(
    (outer: HTMLElement | null): { top: number; left: number } | null => {
      if (!container || !outer || !outer.isConnected || !container.contains(outer)) return null;
      if (outer.classList.contains('pg-comment-block')) return null;
      const block = outer.querySelector(':scope > .bn-block') as HTMLElement | null;
      // A toggle block's content sits in its frame (BlockNote's toggle frame).
      const content = block?.querySelector(
        ':scope > .bn-block-content, :scope > .bn-toggle-frame > .bn-toggle-slot > .bn-block-content'
      ) as HTMLElement | null;
      if (!block || !content) return null;
      const box = (anchorRef.current ?? container).getBoundingClientRect();
      const top = content.getBoundingClientRect().top - box.top;
      const right = block.getBoundingClientRect().right - box.left;
      return { top, left: outsideRef.current ? right + 10 : right - INSIDE_BUTTON };
    },
    [container]
  );
  const outerFor = useCallback(
    (blockId: string) =>
      (container?.querySelector(`.bn-block-outer[data-id="${CSS.escape(blockId)}"]`) ??
        null) as HTMLElement | null,
    [container]
  );
  useEffect(() => {
    if (!container || !canWrite) {
      setHover(null);
      return;
    }
    const showFor = (target: Element | null, tapped: boolean) => {
      if (target?.closest?.('.pg-comment-block-button')) return;
      const outer = target?.closest?.(BLOCK_OUTER) as HTMLElement | null;
      if (!outer || !container.contains(outer)) return;
      const blockId = outer.dataset.id;
      if (!blockId || !outer.querySelector(':scope > .bn-block')) return;
      const place = placeFor(outer);
      if (!place || (tapped && !outsideRef.current && outer.querySelector(CORNER_CONTROLS))) {
        setHover(null);
        return;
      }
      setHover(previous =>
        previous &&
        previous.blockId === blockId &&
        previous.top === place.top &&
        previous.left === place.left &&
        previous.tapped === tapped
          ? previous
          : { blockId, ...place, tapped }
      );
      if (tapped) tappedAt.current = performance.now();
    };
    // A mouse only. A tap on iOS sends a mousemove before its click, and
    // Safari drops the click when that mousemove changes the page: a link
    // would take two taps, the first only showing this button.
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') showFor(event.target as Element | null, false);
    };
    // A touch or a pen has no hover: a tap on a block shows its button once
    // the tap's click has been handled, so it never stands in for the click.
    // A tap on a link or a control does what it is for, and a tap there or
    // off every block hides the button.
    // The last pointer down (cleared when a scroll or a long press cancels
    // it), else the click's own pointer type: iOS Safari reports a tap's
    // click as "mouse", so the click's own type cannot be trusted first.
    let lastPointer = '';
    const onDown = (event: PointerEvent) => {
      lastPointer = event.pointerType;
    };
    const onCancel = () => {
      lastPointer = '';
    };
    const onTap = (event: MouseEvent) => {
      const own = 'pointerType' in event ? (event as PointerEvent).pointerType : '';
      const pointer = lastPointer || own;
      lastPointer = '';
      if (pointer !== 'touch' && pointer !== 'pen') return;
      const target = event.target as Element | null;
      if (target?.closest?.('.pg-comment-block-button')) return;
      if (target?.closest?.(TAP_CONTROLS) || !target?.closest?.(BLOCK_OUTER)) {
        setHover(null);
        return;
      }
      showFor(target, true);
    };
    // The mouse leaving, not a tap's own boundary events (a touch pointer
    // leaves as it lifts, and a browser may put its mouse back after a tap).
    const onLeave = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') setHover(null);
    };
    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerdown', onDown);
    container.addEventListener('pointercancel', onCancel);
    // In the capture phase: a control that stops its click (a section's
    // check box) still hides the button.
    container.addEventListener('click', onTap, true);
    container.addEventListener('pointerleave', onLeave);
    return () => {
      container.removeEventListener('pointermove', onMove);
      container.removeEventListener('pointerdown', onDown);
      container.removeEventListener('pointercancel', onCancel);
      container.removeEventListener('click', onTap, true);
      container.removeEventListener('pointerleave', onLeave);
    };
  }, [container, canWrite, placeFor]);

  // The shown button follows its block: placed again when the block or the
  // document's blocks change size (a block above growing moves it; the host
  // itself may not grow, having a minimum height), and gone with the block or
  // once the block gets a bubble (a thread arriving), which is its button.
  const hoverBlockId = hover?.blockId ?? null;
  useEffect(() => {
    if (!container || !hoverBlockId) return;
    const outer = outerFor(hoverBlockId);
    if (!outer) {
      setHover(null);
      return;
    }
    const replace = () => {
      const place = placeFor(outerFor(hoverBlockId));
      setHover(previous => {
        if (!previous || previous.blockId !== hoverBlockId) return previous;
        if (!place) return null;
        return previous.top === place.top && previous.left === place.left
          ? previous
          : { ...previous, ...place };
      });
    };
    const resize = new ResizeObserver(replace);
    resize.observe(container);
    const blocks = container.querySelector('.bn-editor > .bn-block-group');
    if (blocks) resize.observe(blocks);
    resize.observe(outer);
    const bubble = new MutationObserver(replace);
    bubble.observe(outer, { attributes: true, attributeFilter: ['class'] });
    return () => {
      resize.disconnect();
      bubble.disconnect();
    };
  }, [container, hoverBlockId, outerFor, placeFor]);

  // A tap-shown button goes when the page scrolls (the window or any scrolling
  // box: scroll events do not bubble, so in the capture phase). The button is
  // placed in the page and scrolls with it, so it would stay right; hiding it
  // is a choice, as a reader who scrolls on has moved past it. Not for a
  // short moment after the tap (the editor scrolls its caret into view on
  // focus). A mouse's button stays as it is.
  const tapShown = hover?.tapped ?? false;
  useEffect(() => {
    if (!tapShown) return;
    const onScroll = () => {
      if (performance.now() - tappedAt.current < TAP_SCROLL_GRACE_MS) return;
      setHover(previous => (previous?.tapped ? null : previous));
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', onScroll, { capture: true });
  }, [tapShown]);

  // The panel asks: show this block.
  const [flash, setFlash] = useState<Flash | null>(null);
  const flashTimer = useRef(0);
  const blockContentEl = useCallback(
    (blockId: string) =>
      (container
        ?.querySelector(`.bn-block-outer[data-id="${CSS.escape(blockId)}"]`)
        ?.querySelector('.bn-block-content') ?? null) as HTMLElement | null,
    [container]
  );
  const flashBox = useCallback(
    (content: HTMLElement) => {
      const box = (anchorRef.current ?? container)?.getBoundingClientRect();
      const rect = content.getBoundingClientRect();
      return {
        top: rect.top - (box?.top ?? 0),
        left: rect.left - (box?.left ?? 0),
        width: rect.width,
        height: rect.height,
      };
    },
    [container]
  );
  const focusBlock = useCallback(
    (blockId: string) => {
      const content = blockContentEl(blockId);
      if (!content) return false;
      // A no-op in the auto-height embed (nothing in here scrolls; the host
      // does — below), useful everywhere else: the canonical editor, the
      // reader, a non-tracking embed with its own internal scrollbar.
      content.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // `scrollIntoView` cannot reach across the cross-origin frame boundary
      // into the host's own scroll container, which is what actually needs
      // to move once the host owns scrolling (`viewportTracking`) — without
      // this, only a thread whose block already happened to be on screen
      // (typically the first one, read top to bottom) visibly jumps to.
      // `content`'s own top, in this document's pixel coordinates, is
      // exactly what nothing here has moved out from under it in that case.
      const target = viewportTracking ? bridgeTarget(embedParentOrigin) : null;
      if (target && classroomSlug && window.parent !== window) {
        window.parent.postMessage(
          buildScrollMessage({
            classroomSlug,
            top: content.getBoundingClientRect().top,
            align: 'center',
          }),
          target
        );
      }
      setFlash(previous => ({
        key: (previous?.key ?? 0) + 1,
        blockId,
        ...flashBox(content),
      }));
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlash(null), 1800);
      return true;
    },
    [blockContentEl, flashBox, viewportTracking, embedParentOrigin, classroomSlug]
  );
  useEffect(() => bridge.attachHost({ focusBlock }), [bridge, focusBlock]);

  // Where the bubbles go, and the page changing width or place (the comments
  // panel opening makes room for itself, a window resize, the sidebar): the
  // margin when there is room for a bubble in it, else the block's top-right
  // corner, so nothing ever runs past the window (`data-comment-bubbles` on
  // the host root, comments.css). Overlays placed from the old layout are
  // re-placed (the flash) or dropped until the next pointer move or
  // selection (the block and selection buttons).
  useEffect(() => {
    if (!container) return;
    let last = container.getBoundingClientRect();
    let frame = 0;
    const relayout = () => {
      frame = 0;
      const editorElement =
        (container.querySelector('.bn-editor') as HTMLElement | null) ?? container;
      const outside = roomOnTheRight(editorElement) >= BUBBLE_GUTTER;
      outsideRef.current = outside;
      const placement = outside ? 'outside' : 'inside';
      if (container.dataset.commentBubbles !== placement)
        container.dataset.commentBubbles = placement;
      const next = container.getBoundingClientRect();
      if (next.width === last.width && next.left === last.left) return;
      last = next;
      setHover(null);
      setSelection(null);
      setFlash(previous => {
        if (!previous) return previous;
        const content = blockContentEl(previous.blockId);
        return content ? { ...previous, ...flashBox(content) } : null;
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(relayout);
    };
    relayout();
    // The host and every ancestor (a centered column moves without resizing).
    const resize = new ResizeObserver(schedule);
    for (let node: Element | null = container; node; node = node.parentElement) {
      resize.observe(node);
    }
    window.addEventListener('resize', schedule);
    const panel = new MutationObserver(schedule);
    panel.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-comments-panel'],
    });
    // The page's padding transitions when the panel opens: again at its end.
    const settled = (event: TransitionEvent) => {
      if (event.target === document.body) schedule();
    };
    document.body.addEventListener('transitionend', settled);
    return () => {
      resize.disconnect();
      panel.disconnect();
      window.removeEventListener('resize', schedule);
      document.body.removeEventListener('transitionend', settled);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [container, blockContentEl, flashBox]);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);

  const startFromSelection = () => {
    if (!selection) return;
    bridge.actions.startThread(selection.draft);
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  return (
    <div ref={anchorRef} className="pg-comments-anchor">
      {flash && (
        <div
          key={flash.key}
          aria-hidden="true"
          className="pg-comment-flash"
          style={{ top: flash.top, left: flash.left, width: flash.width, height: flash.height }}
        />
      )}
      {hover && (
        <button
          type="button"
          className="pg-comment-block-button"
          style={{ top: hover.top, left: hover.left }}
          aria-label="Comment on this block"
          title="Comment on this block"
          onClick={() => {
            bridge.actions.startThread({ blockId: hover.blockId, quote: null, quoteOccurrence: 0 });
            setHover(null);
          }}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 20l1.3 -3.9a9 8 0 1 1 3.4 2.9l-4.7 1" />
            <path d="M12 9v4M10 11h4" />
          </svg>
        </button>
      )}
      {selection && (
        <button
          type="button"
          // Keep the selection while the button is pressed.
          onMouseDown={event => event.preventDefault()}
          onClick={startFromSelection}
          // Over the page's own sticky chrome (z-30 to z-[45]), which would
          // cover it when a selection sits near it. That is also over
          // BlockNote's block menu, which portals into the side menu's own
          // z-index 20 wrapper, so the button goes away while that menu is open.
          className="[body:has(.bn-drag-handle-menu)_&]:hidden absolute z-50 -translate-x-1/2 flex items-center gap-1.5 rounded-full bg-gray-900 px-3 py-1.5 text-xs font-medium text-white shadow-lg ring-1 ring-black/10 hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-white dark:text-gray-900 dark:ring-white/20 dark:hover:bg-gray-200"
          style={{ left: selection.x, top: selection.y }}
          aria-label="Comment on the selected text"
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 20l1.3 -3.9a9 8 0 1 1 3.4 2.9l-4.7 1" />
          </svg>
          Comment
        </button>
      )}
    </div>
  );
}
