import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { TermCardBody } from './TermCard.tsx';
import { TERM_CARD_ID, TERM_CLASS, TERM_DEFINED_ATTR } from './termRender.ts';
import type { LexiconCards } from './types.ts';
import type { LexiconKnown } from './useLexiconKnown.ts';

/**
 * The reader's definition card: ONE card (or, on a touch screen, one bottom
 * sheet) for the whole page, driven by events delegated from the reader's
 * root to its resolved term spans (`span.lx-term[data-lx-defined]`, drawn by
 * the term style with `TermRenderContext`).
 *
 * - Fine pointer: hovering a term opens its card under it, leaving it (and the
 *   card) closes it after a moment; a click pins it open until a click
 *   elsewhere or Escape.
 * - Keyboard: focusing a term opens its card (the term is described by it);
 *   Enter or Space moves focus into the card; Escape closes it and returns
 *   focus to the term.
 * - Coarse pointer (`pointer: coarse`): a tap opens the bottom sheet over a
 *   scrim; a tap on the scrim or Escape closes it.
 * - A term over a link: the link keeps its click (and its Enter); the card
 *   still opens on hover and focus.
 *
 * Nothing here changes the marks' DOM (the editor owns it): open state lives
 * on the card, and the hover look is CSS.
 */

type OpenHow = 'hover' | 'focus' | 'pin';

interface OpenCard {
  anchor: HTMLElement;
  /** The term the card shows ("See also" swaps it; the anchor stays). */
  termId: string;
  how: OpenHow;
  sheet: boolean;
}

const HIDE_DELAY_MS = 220;
const EDGE = 12;
const GAP = 8;

const FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
}

function insideLink(target: EventTarget | null, term: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const link = target.closest('a[href]');
  return Boolean(link && (term.contains(link) || link.contains(term)));
}

/** Where a card of `width` × `height` goes for `anchor`, in viewport pixels. */
export function placeCard(
  anchor: { left: number; top: number; bottom: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number }
): { left: number; top: number } {
  const maxLeft = Math.max(EDGE, viewport.width - card.width - EDGE);
  const left = Math.min(Math.max(anchor.left, EDGE), maxLeft);
  let top = anchor.bottom + GAP;
  if (top + card.height > viewport.height - GAP && anchor.top - card.height - GAP >= GAP) {
    top = anchor.top - card.height - GAP;
  }
  return { left, top: Math.max(GAP, top) };
}

export interface ReaderTermsProps {
  /** The reader's root: terms inside it open cards. */
  container: HTMLElement | null;
  cards: LexiconCards;
  known: LexiconKnown;
}

export function ReaderTerms({ container, cards, known }: ReaderTermsProps) {
  const [open, setOpen] = useState<OpenCard | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const hideTimer = useRef<number | null>(null);
  const focusCardOnOpen = useRef(false);
  // Set while focus goes back to a term whose card just closed, so the
  // return does not open it again.
  const returningFocus = useRef(false);
  const titleId = useId();

  const cancelHide = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);

  const close = useCallback(
    (restoreFocus = false) => {
      cancelHide();
      const current = openRef.current;
      if (!current) return;
      openRef.current = null;
      setOpen(null);
      if (restoreFocus && current.anchor.isConnected) {
        returningFocus.current = true;
        try {
          current.anchor.focus({ preventScroll: true });
        } finally {
          returningFocus.current = false;
        }
      }
    },
    [cancelHide]
  );

  const hideSoon = useCallback(() => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      const current = openRef.current;
      if (!current || current.how !== 'hover') return;
      const card = cardRef.current;
      if (card && card.matches(':hover')) return;
      close();
    }, HIDE_DELAY_MS);
  }, [cancelHide, close]);

  const show = useCallback(
    (anchor: HTMLElement, how: OpenHow, sheet: boolean) => {
      cancelHide();
      const termId = anchor.dataset.termId;
      if (!termId || !cardsRef.current[termId]) return;
      const current = openRef.current;
      // Hover never demotes a card the reader pinned or tabbed to on this term.
      if (current && current.anchor === anchor && how === 'hover') return;
      const next = { anchor, termId, how, sheet };
      openRef.current = next;
      setOpen(next);
    },
    [cancelHide]
  );

  // A new payload or a rebuilt viewer: a card for a term no longer on the page closes.
  useEffect(() => {
    const current = openRef.current;
    if (current && (!cards[current.termId] || !current.anchor.isConnected)) close();
  }, [cards, close]);

  useEffect(() => cancelHide, [cancelHide]);

  // Delegated events on the reader's root.
  useEffect(() => {
    if (!container) return;
    const termOf = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof Element)) return null;
      const term = target.closest<HTMLElement>(`.${TERM_CLASS}[${TERM_DEFINED_ATTR}]`);
      if (!term || !container.contains(term)) return null;
      const id = term.dataset.termId;
      return id && cardsRef.current[id] ? term : null;
    };
    const inCard = (node: EventTarget | null) =>
      node instanceof Node && Boolean(cardRef.current?.contains(node));

    const onMouseOver = (event: MouseEvent) => {
      if (isCoarsePointer()) return;
      const term = termOf(event.target);
      if (term) show(term, 'hover', false);
    };
    const onMouseOut = (event: MouseEvent) => {
      if (isCoarsePointer()) return;
      const term = termOf(event.target);
      if (!term) return;
      const next = event.relatedTarget;
      if ((next instanceof Node && term.contains(next)) || inCard(next)) return;
      if (openRef.current?.how === 'hover') hideSoon();
    };
    const onFocusIn = (event: FocusEvent) => {
      const term = termOf(event.target);
      if (!term || isCoarsePointer() || returningFocus.current) return;
      const current = openRef.current;
      if (current && current.anchor === term && current.how === 'pin') return;
      show(term, 'focus', false);
    };
    const onFocusOut = (event: FocusEvent) => {
      const term = termOf(event.target);
      const current = openRef.current;
      if (!term || !current || current.anchor !== term || current.sheet) return;
      const next = event.relatedTarget;
      if (inCard(next) || (next instanceof Node && term.contains(next))) return;
      if (current.how !== 'hover') close();
    };
    const onClick = (event: MouseEvent) => {
      const term = termOf(event.target);
      if (!term || insideLink(event.target, term)) return;
      if (isCoarsePointer()) {
        event.preventDefault();
        show(term, 'pin', true);
        return;
      }
      const current = openRef.current;
      if (current && current.anchor === term && current.how === 'pin') {
        close();
        return;
      }
      show(term, 'pin', false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const term = termOf(event.target);
      if (!term) return;
      if (event.key === 'Escape' && openRef.current) {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (insideLink(event.target, term)) return;
      event.preventDefault();
      focusCardOnOpen.current = true;
      show(term, 'pin', isCoarsePointer());
    };

    container.addEventListener('mouseover', onMouseOver);
    container.addEventListener('mouseout', onMouseOut);
    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('focusout', onFocusOut);
    container.addEventListener('click', onClick);
    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('mouseover', onMouseOver);
      container.removeEventListener('mouseout', onMouseOut);
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
      container.removeEventListener('click', onClick);
      container.removeEventListener('keydown', onKeyDown);
    };
  }, [container, show, hideSoon, close]);

  // A pinned or focused card closes on a press anywhere but the card and its term.
  useEffect(() => {
    if (!open || open.how === 'hover' || open.sheet) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (cardRef.current?.contains(target) || open.anchor.contains(target)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, close]);

  // Place the card under (or over) its term, and keep it there as the page scrolls.
  const place = useCallback(() => {
    const current = openRef.current;
    const card = cardRef.current;
    if (!current || current.sheet || !card) return;
    if (!current.anchor.isConnected) {
      close();
      return;
    }
    const rects = current.anchor.getClientRects();
    const rect = rects.length > 0 ? rects[0] : current.anchor.getBoundingClientRect();
    const { left, top } = placeCard(
      rect,
      { width: card.offsetWidth, height: card.offsetHeight },
      { width: document.documentElement.clientWidth, height: window.innerHeight }
    );
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }, [close]);

  useLayoutEffect(() => {
    if (!open || open.sheet) return;
    place();
  }, [open, place, known]);

  useEffect(() => {
    if (!open || open.sheet) return;
    let frame = 0;
    const onMove = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, place]);

  // Enter/Space on a term (or a tap, for the sheet) moves focus into it.
  useEffect(() => {
    if (!open) return;
    const card = cardRef.current;
    if (!card) return;
    if (focusCardOnOpen.current || open.sheet) {
      focusCardOnOpen.current = false;
      const first = card.querySelector<HTMLElement>(FOCUSABLE);
      (open.sheet ? card : (first ?? card)).focus({ preventScroll: true });
    }
  }, [open]);

  if (!open || typeof document === 'undefined') return null;
  const card = cards[open.termId];
  if (!card) return null;

  const seeAlso = (termId: string) => {
    // Focus stays in the card while its content changes under it.
    cardRef.current?.focus({ preventScroll: true });
    const current = openRef.current;
    if (!current || !cardsRef.current[termId]) return;
    const next = { ...current, termId, how: current.how === 'hover' ? 'pin' : current.how };
    openRef.current = next;
    setOpen(next);
  };

  const body = (
    <TermCardBody
      card={card}
      cards={cards}
      titleId={titleId}
      onSeeAlso={seeAlso}
      know={
        // A reader who may tick it; or, under View as, the viewed reader's
        // tick, drawn inert. Nobody else has one (`known` is absent).
        known.canKnow || typeof card.known === 'boolean'
          ? {
              known: known.isKnown(card.id),
              error: known.errors[card.id] ?? null,
              onToggle: () => known.toggle(card.id),
              disabled: !known.canKnow,
            }
          : null
      }
    />
  );

  const onCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!open.sheet || event.key !== 'Tab') return;
    // The sheet is modal: Tab stays inside it.
    const sheet = cardRef.current;
    if (!sheet) return;
    const focusable = Array.from(sheet.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === sheet)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (open.sheet) {
    return createPortal(
      <div className="lx-sheet-layer">
        <div className="lx-scrim" aria-hidden="true" onClick={() => close(true)} />
        <div
          ref={cardRef}
          id={TERM_CARD_ID}
          className="lx-sheet"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          onKeyDown={onCardKeyDown}
        >
          <div className="lx-sheet-grab" aria-hidden="true" />
          <button
            type="button"
            className="lx-sheet-close"
            aria-label="Close"
            onClick={() => close(true)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          {body}
        </div>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      ref={cardRef}
      id={TERM_CARD_ID}
      className="lx-card"
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={onCardKeyDown}
      onMouseEnter={cancelHide}
      onMouseLeave={() => {
        if (openRef.current?.how === 'hover') hideSoon();
      }}
      onBlur={event => {
        const next = event.relatedTarget;
        const current = openRef.current;
        if (!current) return;
        if (next instanceof Node && (cardRef.current?.contains(next) || current.anchor.contains(next)))
          return;
        // Focus left for somewhere else on the page: a keyboard reader moved on.
        if (next) close();
      }}
    >
      {body}
    </div>,
    document.body
  );
}
