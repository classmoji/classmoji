import { Link } from 'react-router';

import { termAnchorId } from '~/routes/$classroomSlug/embedBridge.ts';
import type { LexiconPageAccess, LexiconPageTerm } from './types.ts';

import { PenIcon, TrashIcon } from './icons.tsx';
import { groupByLetter } from './lexiconView.ts';

export interface TermControls {
  access: LexiconPageAccess;
  /** Why the term controls are inert (shown as their title), or null when they work. */
  defineBlocked: string | null;
  /** Why "Know it" is inert, or null when it works. */
  knowBlocked: string | null;
  known: (termId: string) => boolean;
  knowPending: (termId: string) => boolean;
  onToggleKnown: (termId: string) => void;
  onEdit: (term: LexiconPageTerm) => void;
  onDelete: (term: LexiconPageTerm) => void;
  /** Jump to a term's entry on this page ("See also"). */
  onJump: (termId: string) => void;
  /** This page at a term's entry. */
  termHref: (termId: string) => string;
  /** A page of the class, keeping the embed context. */
  pageHref: (pageId: string) => string;
}

/** The "Know it" tick (theirs only), drawn for a reader who keeps one. */
function KnowButton({ term, controls }: { term: LexiconPageTerm; controls: TermControls }) {
  const known = controls.known(term.id);
  const inert = controls.knowBlocked !== null || controls.knowPending(term.id);
  return (
    <button
      type="button"
      className="lx-know"
      aria-pressed={known}
      aria-label={`Know it: ${term.term}`}
      disabled={inert}
      title={controls.knowBlocked ?? undefined}
      onClick={() => controls.onToggleKnown(term.id)}
    >
      <span className="lx-know-box" aria-hidden="true">
        {known ? '✓' : ''}
      </span>
      Know it
    </button>
  );
}

function StaffButtons({ term, controls }: { term: LexiconPageTerm; controls: TermControls }) {
  const blocked = controls.defineBlocked;
  return (
    <div className="lxp-staff-buttons">
      <button
        type="button"
        className="lxp-icon-button"
        aria-label={`Edit ${term.term}`}
        title={blocked ?? 'Edit'}
        disabled={blocked !== null}
        onClick={() => controls.onEdit(term)}
      >
        <PenIcon />
      </button>
      <button
        type="button"
        className="lxp-icon-button lxp-icon-danger"
        aria-label={`Delete ${term.term}`}
        title={blocked ?? 'Delete'}
        disabled={blocked !== null}
        onClick={() => controls.onDelete(term)}
      >
        <TrashIcon />
      </button>
    </div>
  );
}

function AppearsOn({ term, controls }: { term: LexiconPageTerm; controls: TermControls }) {
  if (term.pages.length === 0) {
    return controls.access.staff ? <span className="lxp-unused">Not on any page yet</span> : null;
  }
  return (
    <>
      Appears on{' '}
      {term.pages.map((page, index) => (
        <span key={page.id}>
          {index > 0 ? ', ' : ''}
          <Link to={controls.pageHref(page.id)}>{page.title || 'Untitled'}</Link>
        </span>
      ))}
    </>
  );
}

function SeeAlso({ term, controls }: { term: LexiconPageTerm; controls: TermControls }) {
  if (term.related.length === 0) return null;
  return (
    <div className="lxp-see" role="group" aria-label={`See also, for ${term.term}`}>
      <span className="lxp-see-label">See also</span>
      {term.related.map(related => (
        <a
          key={related.id}
          className="lx-chip"
          href={controls.termHref(related.id)}
          onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            controls.onJump(related.id);
          }}
        >
          {related.term}
        </a>
      ))}
    </div>
  );
}

/** The List view: A–Z groups, each term in full. */
export function TermListView({
  terms,
  controls,
  highlightId,
}: {
  terms: LexiconPageTerm[];
  controls: TermControls;
  highlightId: string | null;
}) {
  return (
    <div className="lxp-list">
      {groupByLetter(terms).map(group => (
        <section key={group.letter} aria-label={group.letter === '#' ? 'Other' : group.letter}>
          <h2 className="lxp-letter">{group.letter}</h2>
          {group.terms.map(term => (
            <article
              key={term.id}
              id={termAnchorId(term.id)}
              className={`lxp-entry${highlightId === term.id ? ' is-target' : ''}`}
              tabIndex={-1}
              aria-labelledby={`${termAnchorId(term.id)}-name`}
            >
              <div className="lxp-entry-main">
                <h3 className="lxp-entry-term" id={`${termAnchorId(term.id)}-name`}>
                  {term.term}
                  {term.aliases.length > 0 ? <small>{term.aliases.join(', ')}</small> : null}
                </h3>
                {term.module ? <div className="lxp-entry-module">{term.module.title}</div> : null}
                <p className="lxp-entry-def">{term.definition}</p>
                {term.example ? (
                  <pre className="lxp-entry-example">
                    <code>{term.example}</code>
                  </pre>
                ) : null}
                <SeeAlso term={term} controls={controls} />
                <div className="lxp-entry-on">
                  <AppearsOn term={term} controls={controls} />
                </div>
              </div>
              <div className="lxp-entry-side">
                {controls.access.showKnown ? <KnowButton term={term} controls={controls} /> : null}
                {controls.access.staff ? <StaffButtons term={term} controls={controls} /> : null}
              </div>
            </article>
          ))}
        </section>
      ))}
    </div>
  );
}

/** The Cards view: a grid of short cards. */
export function TermCardsView({
  terms,
  controls,
}: {
  terms: LexiconPageTerm[];
  controls: TermControls;
}) {
  return (
    <ul className="lxp-cards">
      {terms.map(term => (
        <li key={term.id} className="lxp-tile">
          <a
            className="lxp-tile-term"
            href={controls.termHref(term.id)}
            onClick={event => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              controls.onJump(term.id);
            }}
          >
            {term.term}
          </a>
          <p className="lxp-tile-def">{term.definition}</p>
          {controls.access.showKnown || (controls.access.staff && term.pages.length === 0) ? (
            <div className="lxp-tile-foot">
              {controls.access.showKnown ? <KnowButton term={term} controls={controls} /> : null}
              {controls.access.staff && term.pages.length === 0 ? (
                <span className="lxp-unused">Not on any page yet</span>
              ) : null}
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
