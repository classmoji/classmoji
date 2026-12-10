import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { TermCardBody } from './TermCard.tsx';
import { TERM_CLASS, TERM_DEFINED_ATTR } from './termRender.ts';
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
 * - Keyboard: focusing a term opens its card, and the term is described by it
 *   (`aria-describedby`, on the open term only); Enter or Space moves focus
 *   into the card; Tab past its last control (or Shift-Tab before its first)
 *   and Escape close it and return focus to the term.
 * - Escape closes any open card, wherever focus is.
 * - Coarse pointer (`pointer: coarse`): a tap opens the bottom sheet over a
 *   scrim; a tap on the scrim or Escape closes it.
 * - A term over a link: the link is the control. The span gives up its button
 *   role and its tab stop (a button may not hold a link), and the link is
 *   what focus opens the card from and returns to. On a fine pointer the link
 *   keeps its click and its Enter, and Tab from it goes into its open card
 *   (focus handed back to the link does not reopen the card, so the next Tab
 *   moves on); on a coarse pointer a tap opens the sheet, which offers the
 *   link as "Open link".
 *
 * The term's DOM is ProseMirror's, in a view that is not editable, so its
 * DOM changes are never read back into the document. This touches only
 * attributes there (the open term's `aria-describedby`, a linked term's
 * role); open state lives on the card, and the hover look is CSS.
 */

type OpenHow = 'hover' | 'focus' | 'pin';

/** A link as the sheet's "Open link" repeats it. */
interface LinkCopy {
  href: string;
  target: string | null;
  rel: string | null;
}

interface OpenCard {
  anchor: HTMLElement;
  /** The link inside the term the card was opened from (focus or tap), if any. */
  link: HTMLAnchorElement | null;
  /** The term the card shows ("See also" swaps it; the anchor stays). */
  termId: string;
  how: OpenHow;
  sheet: boolean;
  /** The sheet's "Open link", for the term it was opened on (not a "See also" one). */
  openLink: LinkCopy | null;
}

const HIDE_DELAY_MS = 220;
const EDGE = 12;
const GAP = 8;

const FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
}

const LINK = 'a[href]';

/** Marks a term whose control is its link (`settleLinkedTerms`). */
const LINKED_ATTR = 'data-lx-linked';

/** The link `target` is in, when that link is part of `term`. */
function linkAt(target: EventTarget | null, term: HTMLElement): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest<HTMLAnchorElement>(LINK);
  return link && (term.contains(link) || link.contains(term)) ? link : null;
}

/**
 * A term over a link is not a button (a button's content is presentational,
 * so the link would go unannounced) and not a tab stop of its own: its link
 * is both. Idempotent, so it can run on every change to the reader's DOM.
 */
function settleLinkedTerms(root: ParentNode): void {
  for (const term of root.querySelectorAll<HTMLElement>(`.${TERM_CLASS}[${TERM_DEFINED_ATTR}]`)) {
    if (!term.querySelector(LINK)) continue;
    for (const name of ['role', 'tabindex', 'aria-haspopup']) {
      if (term.hasAttribute(name)) term.removeAttribute(name);
    }
    if (!term.hasAttribute(LINKED_ATTR)) term.setAttribute(LINKED_ATTR, '');
  }
}

/** Where focus returns to, and what the open card describes, for a card on `anchor`. */
function focusTargetOf(anchor: HTMLElement, link: HTMLAnchorElement | null): HTMLElement {
  if (link?.isConnected) return link;
  if (!anchor.hasAttribute(LINKED_ATTR)) return anchor;
  return anchor.querySelector<HTMLElement>(LINK) ?? anchor;
}

function linkCopy(link: HTMLAnchorElement | null): LinkCopy | null {
  const href = link?.getAttribute('href');
  if (!link || !href) return null;
  return { href, target: link.getAttribute('target'), rel: link.getAttribute('rel') };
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
  /**
   * A term's entry on the class's Lexicon page, for a reader who may open it
   * (`TermCardBody`'s `lexiconHref`); null for everyone else.
   */
  lexiconHref?: ((termId: string) => string | null) | null;
}

export function ReaderTerms({ container, cards, known, lexiconHref = null }: ReaderTermsProps) {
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
  const cardId = `${useId()}-card`;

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
          focusTargetOf(current.anchor, current.link).focus({ preventScroll: true });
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
    (anchor: HTMLElement, how: OpenHow, sheet: boolean, link: HTMLAnchorElement | null = null) => {
      cancelHide();
      const termId = anchor.dataset.termId;
      if (!termId || !cardsRef.current[termId]) return;
      const current = openRef.current;
      // Hover never demotes a card the reader pinned or tabbed to on this term.
      if (current && current.anchor === anchor && how === 'hover') return;
      const openLink = sheet
        ? linkCopy(link ?? anchor.querySelector<HTMLAnchorElement>(LINK))
        : null;
      const next: OpenCard = { anchor, link, termId, how, sheet, openLink };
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

  // A term over a link hands its control to the link, on every (re)draw of
  // the document: the viewer mounts late, an unlock inserts a body, and an
  // asset retry rebuilds it.
  useEffect(() => {
    if (!container) return;
    settleLinkedTerms(container);
    const observer = new MutationObserver(() => settleLinkedTerms(container));
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'tabindex'],
    });
    return () => observer.disconnect();
  }, [container]);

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
      show(term, 'focus', false, linkAt(event.target, term));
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
      if (!term) return;
      const link = linkAt(event.target, term);
      if (isCoarsePointer()) {
        // A tap on a linked term opens the sheet, which offers the link.
        event.preventDefault();
        show(term, 'pin', true, link);
        return;
      }
      if (link) return;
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
      const link = linkAt(event.target, term);
      if (link && event.key === 'Tab' && !event.shiftKey) {
        // The link's Enter is the link's, so Tab is the way into its card:
        // to the first control, or (a card with none) on through the page.
        const current = openRef.current;
        if (!current || current.anchor !== term || current.sheet) return;
        const first = cardRef.current?.querySelector<HTMLElement>(FOCUSABLE);
        if (first) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        } else {
          close();
        }
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (link) return;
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

  // Escape closes the card wherever focus is. Focus goes back to the term
  // only from the card or the term; anywhere else it stays where it is, and
  // the key goes on to whatever else listens for it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const active = document.activeElement;
      const ours =
        open.sheet ||
        (active instanceof Node &&
          (Boolean(cardRef.current?.contains(active)) || open.anchor.contains(active)));
      if (ours) {
        event.preventDefault();
        event.stopPropagation();
      }
      close(ours);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, close]);

  // The open term (its link, for a term over one) is described by the card,
  // and only while it is open.
  const described = open ? focusTargetOf(open.anchor, open.link) : null;
  useEffect(() => {
    if (!described) return;
    const before = described.getAttribute('aria-describedby');
    described.setAttribute('aria-describedby', cardId);
    return () => {
      if (before === null) described.removeAttribute('aria-describedby');
      else described.setAttribute('aria-describedby', before);
    };
  }, [described, cardId]);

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
    const next: OpenCard = {
      ...current,
      termId,
      how: current.how === 'hover' ? 'pin' : current.how,
      openLink: null,
    };
    openRef.current = next;
    setOpen(next);
  };

  const body = (
    <TermCardBody
      card={card}
      cards={cards}
      titleId={titleId}
      onSeeAlso={seeAlso}
      lexiconHref={lexiconHref}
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
    if (event.key !== 'Tab') return;
    const box = cardRef.current;
    if (!box) return;
    const focusable = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    const atStart = !first || active === first || active === box;
    const atEnd = !last || active === last;
    if (event.shiftKey ? !atStart : !atEnd) return;
    event.preventDefault();
    if (!open.sheet) {
      // The card is portalled out of the page: past either end, focus goes
      // back to the term (and on from there), not to the end of the page.
      close(true);
      return;
    }
    // The sheet is modal: Tab stays inside it.
    if (!first || !last) return;
    (event.shiftKey ? last : first).focus();
  };

  if (open.sheet) {
    return createPortal(
      <div className="lx-sheet-layer">
        <div className="lx-scrim" aria-hidden="true" onClick={() => close(true)} />
        <div
          ref={cardRef}
          id={cardId}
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
          {open.openLink ? (
            <a
              className="lx-sheet-link"
              href={open.openLink.href}
              target={open.openLink.target ?? undefined}
              rel={open.openLink.rel ?? undefined}
            >
              Open link
            </a>
          ) : null}
        </div>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      ref={cardRef}
      id={cardId}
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
        if (
          next instanceof Node &&
          (cardRef.current?.contains(next) || current.anchor.contains(next))
        )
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
