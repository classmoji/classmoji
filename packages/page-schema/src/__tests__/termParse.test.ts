// @vitest-environment jsdom
/**
 * Nothing parsed from HTML becomes a term: the term mark has no parse rule,
 * so pasting into the editor or importing a page (`@classmoji/page-html`
 * parses with this schema) never writes one. BlockNote's style specs come
 * with a `[data-style-type]` rule, which `withTermMark` takes away.
 */
import { BlockNoteEditor } from '@blocknote/core';
import { describe, expect, it } from 'vitest';

import { createPageSchema } from '../schema.ts';
import { createTermStyleSpec } from '../term.ts';

const ID = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';

describe('the term mark and HTML', () => {
  it('parses no term from HTML, even in the shape BlockNote renders one', () => {
    const editor = BlockNoteEditor.create({ schema: createPageSchema() });
    const html =
      `<p>A <span data-style-type="term" data-value="${ID}" class="lx-term" ` +
      `data-term-id="${ID}">closure</span> keeps its scope.</p>`;
    const blocks = editor.tryParseHTMLToBlocks(html);
    expect(JSON.stringify(blocks)).not.toContain('"term"');
    expect(JSON.stringify(blocks)).toContain('closure');
  });

  it('renders a span naming the term around the text', () => {
    const { dom, contentDOM } = createTermStyleSpec().implementation.render(ID, undefined as never);
    expect(dom).toBe(contentDOM);
    expect(dom.tagName).toBe('SPAN');
    expect((dom as HTMLElement).className).toBe('lx-term');
    expect(dom.getAttribute('data-term-id')).toBe(ID);
    // BlockNote's own style attributes, added by the spec.
    expect(dom.getAttribute('data-style-type')).toBe('term');
  });
});
