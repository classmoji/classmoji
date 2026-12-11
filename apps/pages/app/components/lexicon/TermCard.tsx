import type { LexiconCard, LexiconCards } from './types.ts';

/** The book glyph of the card's label and the editor's Define button. */
export function BookIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 19.5V5a2 2 0 0 1 2-2h13v16H6.5A2.5 2.5 0 0 0 4 21.5" />
      <path d="M8 7h7" />
    </svg>
  );
}

/**
 * The "Know it" tick: a toggle button with its box, in the reader's card and
 * sheet and on the Lexicon page. `label` names the term where several ticks
 * share a screen; `title` says why it is inert.
 */
export function KnowToggle({
  known,
  onToggle,
  disabled = false,
  label,
  title,
}: {
  known: boolean;
  onToggle: () => void;
  disabled?: boolean;
  label?: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      className="lx-know"
      aria-pressed={known}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="lx-know-box" aria-hidden="true">
        {known ? '✓' : ''}
      </span>
      Know it
    </button>
  );
}

export interface TermCardBodyProps {
  card: LexiconCard;
  /**
   * The page's cards: a "See also" term among them is a chip that opens it;
   * any other links to its entry on the Lexicon page when `lexiconHref` is
   * given, and is plain text otherwise.
   */
  cards: LexiconCards;
  /** Id of the term's name, for the dialog's label. */
  titleId: string;
  onSeeAlso: (termId: string) => void;
  /** Present only for a reader who may tick "Know it". */
  know?: {
    known: boolean;
    error: string | null;
    onToggle: () => void;
    /** Drawn but inert (View as: the viewed reader's tick, which no one may change). */
    disabled?: boolean;
  } | null;
  /**
   * A term's entry on the class's Lexicon page, for a reader who may open it
   * (a member, in the app): the card's "Open in lexicon" and the links of
   * "See also" terms not on this page. Absent: neither is drawn.
   */
  lexiconHref?: ((termId: string) => string | null) | null;
}

/**
 * What a definition card says, in the reader's hover card and in the phone's
 * sheet alike: the lexicon label (with the module), the term, its other
 * names, the definition, the example, "See also", and "Know it".
 */
export function TermCardBody({
  card,
  cards,
  titleId,
  onSeeAlso,
  know = null,
  lexiconHref = null,
}: TermCardBodyProps) {
  const openHref = lexiconHref ? lexiconHref(card.id) : null;
  return (
    <>
      <div className="lx-card-label">
        <BookIcon />
        <span>{card.moduleTitle ? `Lexicon · ${card.moduleTitle}` : 'Lexicon'}</span>
      </div>
      <div className="lx-card-term" id={titleId}>
        {card.term}
      </div>
      {card.aliases.length > 0 ? (
        <div className="lx-card-aka">Also: {card.aliases.join(', ')}</div>
      ) : null}
      <p className="lx-card-def">{card.definition}</p>
      {card.example ? (
        <pre className="lx-card-example">
          <code>{card.example}</code>
        </pre>
      ) : null}
      {card.related.length > 0 ? (
        <div className="lx-card-chips" role="group" aria-label="See also">
          <span className="lx-card-see">See also</span>
          {card.related.map(related => {
            if (cards[related.id]) {
              return (
                <button
                  key={related.id}
                  type="button"
                  className="lx-chip"
                  onClick={() => onSeeAlso(related.id)}
                >
                  {related.term}
                </button>
              );
            }
            const href = lexiconHref ? lexiconHref(related.id) : null;
            return href ? (
              <a key={related.id} className="lx-chip lx-chip-link" href={href}>
                {related.term}
              </a>
            ) : (
              <span key={related.id} className="lx-see-label">
                {related.term}
              </span>
            );
          })}
        </div>
      ) : null}
      {know || openHref ? (
        <div className="lx-card-foot">
          {know ? (
            <KnowToggle known={know.known} disabled={know.disabled} onToggle={know.onToggle} />
          ) : null}
          {openHref ? (
            <a className="lx-card-open" href={openHref}>
              Open in lexicon
            </a>
          ) : null}
          {know?.error ? (
            <span className="lx-card-error" role="alert">
              {know.error}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
