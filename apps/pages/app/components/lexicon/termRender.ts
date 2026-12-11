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
 * The span's rendered attributes depend only on the mode and on whether its
 * id is in `terms`, never on reader state (open card, "Know it"). What does
 * depend on the reader is set on the live DOM by `ReaderTerms`, in the
 * read-only viewer only (ProseMirror reads no DOM changes from a view that is
 * not editable): the open term's `aria-describedby`, and a term over a link
 * handing its control to the link.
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
 *   definition card (`ReaderTerms` takes both off a term that holds a link).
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
  }
  return props;
}
