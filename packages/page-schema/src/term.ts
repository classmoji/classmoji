import {
  NON_FORMATTING_MARK_GROUP,
  createStyleSpec,
  defaultStyleSpecs,
  type StyleSpec,
} from '@blocknote/core';

import { TERM_STYLE_TYPE } from './constants.ts';

/**
 * The lexicon's term mark: a custom STYLE whose string value is the term's id
 * (`{ type: 'text', text, styles: { term: '<uuid>' } }`). Every page schema
 * (the server's `createPageSchema()` and the pages app's three) carries it,
 * built from the pieces here, so they make the same ProseMirror mark.
 *
 * A reader whose schema lacks the style empties the whole block when it reads
 * a Y.Doc holding a term, so no term may be written until every service that
 * converts page Y.Docs runs a schema that has it (`SCHEMA_VERSION` 8).
 */

/** The style's config: a string value, the term id. */
export const termStyleConfig = { type: TERM_STYLE_TYPE, propSchema: 'string' } as const;

type TermStyleSpec = StyleSpec<typeof termStyleConfig>;

/**
 * `spec` (a term style spec built by `createStyleSpec` or the React
 * `createReactStyleSpec`) with the ProseMirror mark every schema needs:
 *
 * - in BlockNote's `annotation` group, so inline code and a term can share
 *   text (the code mark excludes every mark outside that group; without it,
 *   making a term's text code would delete the term);
 * - not inclusive, so typing at a term's end does not extend it;
 * - no HTML parse rule: nothing imported or converted on the server becomes a
 *   term (the pages editor adds its own rule for paste).
 */
export function withTermMark<T extends TermStyleSpec>(spec: T): T {
  const mark = spec.implementation.mark;
  return {
    ...spec,
    implementation: {
      ...spec.implementation,
      mark: mark.extend({
        group: NON_FORMATTING_MARK_GROUP,
        inclusive: false,
        parseHTML: () => [],
      }),
    },
  };
}

/** The term's DOM: a span naming the term, around the text. */
function renderTermSpan(id: string | undefined): {
  dom: HTMLElement;
  contentDOM: HTMLElement;
} {
  const dom = globalThis.document.createElement('span');
  dom.className = 'lx-term';
  if (id) dom.dataset.termId = id;
  return { dom, contentDOM: dom };
}

/**
 * The term style with no React: a plain span (`renderTermSpan`). The server
 * schema's (`createPageSchema`); nothing on the server mounts it (Y.Doc
 * conversion needs only the mark), but HTML rendering (`@classmoji/page-html`)
 * draws it.
 */
export function createTermStyleSpec() {
  return withTermMark(createStyleSpec(termStyleConfig, { render: renderTermSpan }));
}

/**
 * The marks BlockNote's inline code excludes: every default style (itself
 * included) and the link. Not the term, nor any other annotation mark.
 */
const CODE_EXCLUDES = [...Object.keys(defaultStyleSpecs), 'link'].join(' ');

/**
 * BlockNote's inline code style with its exclusions written out.
 *
 * BlockNote computes them from the editor (`marksExcludingNonFormattingMarks`:
 * every mark outside the annotation group), and with no editor at hand they
 * fall back to ALL marks. `initialContent` is checked against a schema built
 * that way, so a stored run that is code and a term would make the editor
 * and the reader throw while opening the page, though the editor itself
 * lets an author make one. Written out, the exclusions are the same with or
 * without an editor: the ones the editor has (pinned by the parity and
 * content-rules tests).
 */
function pageCodeStyleSpec(): typeof defaultStyleSpecs.code {
  const code = defaultStyleSpecs.code;
  return {
    ...code,
    implementation: {
      ...code.implementation,
      mark: code.implementation.mark.extend({ excludes: CODE_EXCLUDES }),
    },
  };
}

/**
 * Every page schema's style specs, in this order: the term FIRST, then
 * BlockNote's defaults (inline code with its exclusions written out,
 * `pageCodeStyleSpec`). ProseMirror nests marks in schema order, so a term
 * over bold, italic or linked text draws as one element around them rather
 * than one per run. Every schema builds its styles from this, with its own
 * term spec (the pages app's has a React render).
 */
export function pageStyleSpecs<T extends TermStyleSpec>(term: T) {
  return {
    [TERM_STYLE_TYPE]: term,
    ...defaultStyleSpecs,
    code: pageCodeStyleSpec(),
  } as {
    term: T;
  } & typeof defaultStyleSpecs;
}
