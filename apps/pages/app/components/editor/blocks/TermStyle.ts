import React from 'react';
import { createReactStyleSpec } from '@blocknote/react';
import { pageStyleSpecs, termStyleConfig, withTermMark } from '@classmoji/page-schema';

/**
 * The lexicon's term style for the app's schemas: the shared config and mark
 * (`withTermMark`: annotation group, not inclusive, no HTML parse rule) with
 * the app's render. For now a plain span naming the term, with no underline
 * and no behaviour.
 *
 * No JSX: Playwright's test transform rewrites JSX in app files, and the unit
 * suite imports this module.
 */
export const TermStyle = withTermMark(
  createReactStyleSpec(termStyleConfig, {
    render: ({ value, contentRef }) =>
      React.createElement('span', {
        className: 'lx-term',
        'data-term-id': value,
        ref: contentRef,
      }),
  })
);

/**
 * The style specs every app schema (editor, editing, reader) is built with:
 * the term first, then BlockNote's defaults, as `createPageSchema()` orders
 * them on the server.
 */
export const appStyleSpecs = pageStyleSpecs(TermStyle);
