import { createContext } from 'react';

/**
 * How a lexicon term mark draws, decided by where it is drawn.
 *
 * The term style's render (`editor/blocks/TermStyle.ts`) reads this context.
 * BlockNote renders a React style inside the editor's own React tree (its
 * mark views and `elementRenderer`), so a provider above the view reaches
 * every mark: `PageReader` provides the reader's cards, `PageEditor` the
 * class's terms. Anywhere else (the pre-sync viewer, a preview) the default
 * draws the plain span with no underline.
 *
 * The span's attributes depend only on the mode and on whether its id is in
 * `terms`, never on reader state (open card, "Know it"), so nothing about the
 * mark's DOM changes while someone reads.
 */
export type TermRenderMode = 'plain' | 'reader' | 'editor';

export interface TermRenderValue {
  mode: TermRenderMode;
  /** The ids that resolve (the reader's cards, the editor's terms). */
  terms: Readonly<Record<string, unknown>>;
}

export const PLAIN_TERM_RENDER: TermRenderValue = Object.freeze({
  mode: 'plain',
  terms: Object.freeze({}),
}) as TermRenderValue;

export const TermRenderContext = createContext<TermRenderValue>(PLAIN_TERM_RENDER);

/** The id of the reader's one definition card (a resolved term names it). */
export const TERM_CARD_ID = 'lx-term-card';

/** The class every term span carries (resolved or not). */
export const TERM_CLASS = 'lx-term';

/** Present on a term whose id resolves: what the underline keys on. */
export const TERM_DEFINED_ATTR = 'data-lx-defined';

export type TermSpanProps = Record<string, string | number>;

/**
 * The attributes of a term's span.
 *
 * - Always `lx-term` and the id (`data-term-id`), as the server schema draws it.
 * - An id that resolves gets `data-lx-defined` (the dotted underline).
 * - In the reader it is also a control: focusable, a button that opens the
 *   definition card, described by that card while it is open.
 * - An id that does not resolve is plain text: no underline, no card.
 */
export function termSpanProps(id: string | undefined, render: TermRenderValue): TermSpanProps {
  const props: TermSpanProps = { className: TERM_CLASS };
  if (!id) return props;
  props['data-term-id'] = id;
  if (render.mode === 'plain' || !Object.prototype.hasOwnProperty.call(render.terms, id)) {
    return props;
  }
  props[TERM_DEFINED_ATTR] = '';
  if (render.mode === 'reader') {
    props.tabIndex = 0;
    props.role = 'button';
    props['aria-haspopup'] = 'dialog';
    props['aria-describedby'] = TERM_CARD_ID;
  }
  return props;
}
