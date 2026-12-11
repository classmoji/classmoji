import React, { useContext } from 'react';
import { createReactStyleSpec } from '@blocknote/react';
import { pageStyleSpecs, termStyleConfig, withTermMark } from '@classmoji/page-schema';

import { TermRenderContext, termSpanProps } from '~/components/lexicon/termRender.ts';

/**
 * The span around a term's text. What it carries depends on where it is
 * drawn (`TermRenderContext`): in the reader a term whose id resolves is a
 * focusable control with the dotted underline (the card itself is the
 * reader's, `ReaderTerms`); in the editor it has the underline only; an id
 * that resolves nowhere, and every term outside those two, is a plain span.
 */
function TermSpan({
  value,
  contentRef,
}: {
  value: string | undefined;
  contentRef: (el: HTMLElement | null) => void;
}) {
  const render = useContext(TermRenderContext);
  return React.createElement('span', { ...termSpanProps(value, render), ref: contentRef });
}

/**
 * The lexicon's term style for the app's schemas: the shared config and mark
 * (`withTermMark`: annotation group, not inclusive, no HTML parse rule) with
 * the app's render (`TermSpan`).
 *
 * No JSX: Playwright's test transform rewrites JSX in app files, and the unit
 * suite imports this module.
 */
export const TermStyle = withTermMark(
  createReactStyleSpec(termStyleConfig, {
    render: TermSpan,
  })
);

/**
 * The style specs the app's shared and reader schemas are built with: the
 * term first, then BlockNote's defaults, as `createPageSchema()` orders them
 * on the server. No HTML becomes a term in them.
 */
export const appStyleSpecs = pageStyleSpecs(TermStyle);

/** The editor's paste rule: the span every term renders as. */
export const TERM_PASTE_SELECTOR = 'span.lx-term[data-term-id]';

/**
 * The term as the EDITOR runs it (`editingSchema.ts`, the git and the live
 * editor alike): `TermStyle` plus one HTML parse rule, so a term copied from
 * a page pastes as the term. Which ids may stay is the editor's paste filter
 * (`termPasteExtension`: the class's loaded terms and any id this editor's
 * document has held this session); the server's save
 * check refuses another classroom's id on a git save.
 */
export const EditorTermStyle = {
  ...TermStyle,
  implementation: {
    ...TermStyle.implementation,
    mark: TermStyle.implementation.mark.extend({
      parseHTML: () => [
        {
          tag: TERM_PASTE_SELECTOR,
          getAttrs: (element: HTMLElement | string) => {
            const id = typeof element === 'string' ? null : element.getAttribute('data-term-id');
            return id ? { stringValue: id } : false;
          },
        },
      ],
    }),
  },
} as typeof TermStyle;

/** The editing schema's style specs: `appStyleSpecs` with `EditorTermStyle`. */
export const editorStyleSpecs = pageStyleSpecs(EditorTermStyle);
