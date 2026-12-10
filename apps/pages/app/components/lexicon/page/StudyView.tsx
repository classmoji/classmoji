import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { LexiconPageTerm } from './types.ts';
import { studyDeck } from './lexiconView.ts';

export interface StudyViewProps {
  /** Every term (A to Z); the deck is drawn from them. */
  terms: LexiconPageTerm[];
  moduleId: string | null;
  /** The reader keeps "Know it": the deck is the terms not yet known. */
  showKnown: boolean;
  known: (termId: string) => boolean;
  /** Why "Know it" is inert, or null when it works. */
  knowBlocked: string | null;
  onKnow: (termId: string) => void;
  /** A dialog is open over the page: keys are not the deck's. */
  paused: boolean;
}

/** The keys the deck takes, wherever focus is (LexiconPage reads them too). */
export const STUDY_KEYS: readonly string[] = [' ', 'Spacebar', 'ArrowLeft', 'ArrowRight'];

/** The card a move shows slides this far in from the side it travels from. */
const SLIDE_PX = 16;

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/**
 * Flashcards. The deck is the terms not yet known (every term for a reader
 * who keeps no ticks); the card shows the term, and Space (or a click) flips
 * it to the definition; ← and → move. "Know it" ticks the term (it leaves
 * the deck); "Still learning" moves on. When the deck is empty, "Study them
 * all again" goes through every term once more without unticking any.
 *
 * Going through them all, ← and → stay on the cards (→ on the last card does
 * nothing); only the buttons end the round, and ← from "All done" goes back
 * to the last card.
 *
 * A move slides the next card in from the side it travels from (from the
 * right going forward, from the left going back), except under reduced
 * motion or while an arrow key is held down; a flip only fades the face in.
 */
export function StudyView({
  terms,
  moduleId,
  showKnown,
  known,
  knowBlocked,
  onKnow,
  paused,
}: StudyViewProps) {
  const [again, setAgain] = useState(!showKnown);
  const [position, setPosition] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const cardRef = useRef<HTMLButtonElement | null>(null);
  // The way the next card change travels (1 forward, -1 back), set only by a
  // move that changes the card; any other change (the module, a refused
  // tick) shows the card without a slide, and so does a held arrow key's
  // repeats (a slide restarted every few frames would keep the card faded).
  const travel = useRef<1 | -1 | null>(null);
  const slide = useRef<Animation | null>(null);

  const deck = studyDeck(terms, moduleId, known, again);
  // Going through them all (again, or no ticks kept) ends after the last
  // card; the deck of unknown terms comes round again until each is known.
  // `position` counts every move, so Previous works after it wraps.
  const index = again ? position : deck.length > 0 ? position % deck.length : 0;
  const done = deck.length === 0 || (again && position >= deck.length);
  const current = done ? null : deck[index];

  // Every term of the module (known or not), for the progress line.
  const scope = studyDeck(terms, moduleId, known, true);
  const knownCount = scope.filter(term => known(term.id)).length;

  // What the card shows: every move changes it (the deck of unknown terms
  // coming round to the same term included), and "All done" shows none.
  const shown = current ? `${position}:${current.id}` : null;
  const shownBefore = useRef(shown);
  useLayoutEffect(() => {
    const step = travel.current;
    travel.current = null;
    if (shown === shownBefore.current) return;
    shownBefore.current = shown;
    // From "All done" the card is a new element; otherwise this cancels the
    // last slide, so holding → does not stack them.
    slide.current?.cancel();
    slide.current = null;
    const card = cardRef.current;
    if (!step || !card || typeof card.animate !== 'function') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    slide.current = card.animate(
      [
        { opacity: 0, transform: `translateX(${step * SLIDE_PX}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { id: 'lxp-slide', duration: 200, easing: 'ease-out' }
    );
  });

  const move = (step: 1 | -1, glide = true) => {
    setFlipped(false);
    if (glide && position + step >= 0) travel.current = step;
    setPosition(p => Math.max(0, p + step));
  };
  // A new round comes in going forward.
  const restart = () => {
    setAgain(true);
    setPosition(0);
    setFlipped(false);
    travel.current = 1;
  };

  // A module change starts the deck over.
  useEffect(() => {
    setPosition(0);
    setFlipped(false);
  }, [moduleId]);

  // ← and →: the deck of unknown terms comes round again; going through
  // them all stays on the cards (from "All done", ← goes back to the last).
  const arrow = (step: 1 | -1, glide: boolean) => {
    if (!again) {
      move(step, glide);
      return;
    }
    if (deck.length === 0) return;
    const last = deck.length - 1;
    const next = done ? (step < 0 ? last : position) : Math.min(last, Math.max(0, position + step));
    if (next === position) return;
    setFlipped(false);
    if (glide) travel.current = next > position ? 1 : -1;
    setPosition(next);
  };

  const keys = useRef({ arrow, flip: () => setFlipped(f => !f), done, again, paused });
  keys.current = { arrow, flip: () => setFlipped(f => !f), done, again, paused };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { arrow: go, flip, done: over, again: round, paused: off } = keys.current;
      // "All done" takes ← only, after going through them all.
      const blocked = over && !(round && event.key === 'ArrowLeft');
      if (off || blocked || event.defaultPrevented || isTyping(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === ' ' || event.key === 'Spacebar') {
        // Space on another button presses that button; on the view
        // switcher's Study button (where focus stays after choosing Study,
        // and pressing it again does nothing) it flips the card.
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (
          target?.closest('button, a') &&
          target !== cardRef.current &&
          !target.closest('.lxp-seg [aria-pressed="true"]')
        ) {
          return;
        }
        event.preventDefault();
        flip();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        go(1, !event.repeat);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        go(-1, !event.repeat);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const progress = showKnown ? (
    <div className="lxp-progress">
      <span>
        {knownCount} of {scope.length} known
      </span>
      <div
        className="lxp-bar"
        role="progressbar"
        aria-label="Terms known"
        aria-valuemin={0}
        aria-valuemax={scope.length}
        aria-valuenow={knownCount}
      >
        <i
          style={{ width: `${scope.length ? Math.round((knownCount / scope.length) * 100) : 0}%` }}
        />
      </div>
    </div>
  ) : null;

  if (!current) {
    return (
      <div className="lxp-study">
        {progress}
        <div className="lxp-flash lxp-flash-done">
          <div>
            <div className="lxp-face-term">All done</div>
            <div className="lxp-face-hint">
              {showKnown && !again
                ? 'You marked every term here as known.'
                : 'You went through every term here.'}
            </div>
          </div>
        </div>
        <div className="lxp-study-buttons">
          <button type="button" className="lx-btn lx-btn-ghost" onClick={restart}>
            {showKnown && !again ? 'Study them all again' : 'Start again'}
          </button>
        </div>
      </div>
    );
  }

  const canTick = showKnown && knowBlocked === null && !known(current.id);
  return (
    <div className="lxp-study">
      {progress}
      <button
        ref={cardRef}
        type="button"
        className="lxp-flash"
        data-side={flipped ? 'definition' : 'term'}
        aria-label={
          flipped
            ? `Definition of ${current.term}. Show the term`
            : `${current.term}. Show the definition`
        }
        onClick={() => setFlipped(f => !f)}
      >
        <span className="lxp-flash-top">
          {current.module ? (
            <span className="lxp-flash-module" title={current.module.title}>
              {current.module.title}
            </span>
          ) : null}
          <span className="lxp-flash-count">
            {index + 1} / {deck.length}
          </span>
        </span>
        {/* Keyed by side, so the face fades in whenever it mounts: with the
            card, on a flip, and on a move off the definition (inside the
            card's slide). A move from the term side keeps the face, and only
            the card slides. */}
        {flipped ? (
          <span key="definition" className="lxp-face lxp-face-def">
            {current.definition}
          </span>
        ) : (
          <span key="term" className="lxp-face">
            <span className="lxp-face-term">{current.term}</span>
            <span className="lxp-face-hint">Click or press Space to see the definition</span>
          </span>
        )}
        {/* The label says which side shows; the button's name says it already. */}
        <span className="lxp-flash-side" aria-hidden="true">
          {flipped ? 'Definition' : 'Term'}
        </span>
      </button>
      {/* One live region that stays mounted, so a screen reader reads the
          definition each time the card turns to it (a region mounted already
          filled is often not read). */}
      <span className="lxp-sr" aria-live="polite">
        {flipped ? current.definition : ''}
      </span>
      <div className="lxp-study-buttons">
        <button
          type="button"
          className="lx-btn lx-btn-ghost"
          onClick={() => move(-1)}
          disabled={position === 0}
        >
          Previous
        </button>
        <button type="button" className="lx-btn lx-btn-ghost" onClick={() => move(1)}>
          {showKnown ? 'Still learning' : 'Next'}
        </button>
        {showKnown ? (
          <button
            type="button"
            className="lx-btn lx-btn-primary"
            disabled={showKnown && knowBlocked !== null}
            title={knowBlocked ?? undefined}
            onClick={() => {
              setFlipped(false);
              travel.current = 1;
              if (canTick) {
                onKnow(current.id);
                // The term leaves the deck; the next one takes its place.
                if (again) setPosition(p => p + 1);
              } else {
                setPosition(p => p + 1);
              }
            }}
          >
            Know it
          </button>
        ) : null}
      </div>
      <p className="lxp-study-keys">Space flips the card. ← and → move.</p>
    </div>
  );
}
