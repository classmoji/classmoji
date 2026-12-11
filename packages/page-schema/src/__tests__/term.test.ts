/**
 * The lexicon's term mark (`styles.term`, the term id) in the page schema:
 * what the ProseMirror mark allows, and that a term survives every path
 * page content takes (Y.Doc round trip, cleaning, validation) where it may
 * appear, and is dropped where it may not (code blocks).
 */
import { BlockNoteEditor } from '@blocknote/core';
import { describe, expect, it } from 'vitest';
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from 'y-prosemirror';

import { cleanPageBlocks } from '../cleanContent.ts';
import { FRAGMENT, TERM_STYLE_TYPE } from '../constants.ts';
import { getPageEditor } from '../editor.ts';
import { createPageSchema } from '../schema.ts';
import { blockText } from '../sections.ts';
import { blocksToYDoc, validatePageBlocks, yDocToBlocks } from '../server.ts';

const TERM = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const OTHER = '7c9e1f20-5a4b-4c3d-8e2f-1a0b9c8d7e6f';

const text = (t: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text: t,
  styles,
});
const para = (id: string, content: unknown[], children: unknown[] = []) => ({
  id,
  type: 'paragraph',
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
  content,
  children,
});

/** Blocks holding terms in every place inline text can be, as BlockNote writes them. */
function termBlocks() {
  return [
    para('plain', [text('A '), text('closure', { term: TERM }), text(' keeps its scope.')]),
    para('bold', [text('A '), text('hook', { term: TERM, bold: true, italic: true })]),
    para('link', [
      text('See '),
      {
        type: 'link',
        href: 'https://react.dev/reference/react/useState',
        content: [text('useState', { term: OTHER })],
      },
      text('.'),
    ]),
    para('code', [text('useEffect', { term: TERM, code: true })]),
    {
      id: 'table',
      type: 'table',
      props: { textColor: 'default' },
      content: {
        type: 'tableContent',
        columnWidths: [undefined, undefined],
        headerRows: undefined,
        headerCols: undefined,
        rows: [
          {
            cells: [
              {
                type: 'tableCell',
                content: [text('state', { term: TERM })],
                props: {
                  backgroundColor: 'default',
                  colspan: 1,
                  rowspan: 1,
                  textAlignment: 'left',
                  textColor: 'default',
                },
              },
              {
                type: 'tableCell',
                content: [text('plain')],
                props: {
                  backgroundColor: 'default',
                  colspan: 1,
                  rowspan: 1,
                  textAlignment: 'left',
                  textColor: 'default',
                },
              },
            ],
          },
        ],
      },
      children: [],
    },
  ];
}

describe('the term mark', () => {
  const pm = getPageEditor().pmSchema;
  const term = pm.marks[TERM_STYLE_TYPE];

  it('is a string style of the page schema', () => {
    expect(createPageSchema().styleSchema[TERM_STYLE_TYPE]).toEqual({
      type: 'term',
      propSchema: 'string',
    });
  });

  it('is first among the marks, so it wraps bold, italic and link text as one element', () => {
    const order = Object.keys(pm.marks);
    expect(order[0]).toBe(TERM_STYLE_TYPE);
    expect(order.indexOf(TERM_STYLE_TYPE)).toBeLessThan(order.indexOf('link'));
    // Built from marks, a term over a bold run comes out first (outermost).
    const marks = term.create({ stringValue: 'x' }).addToSet([pm.marks.bold.create()]);
    expect(marks.map(mark => mark.type.name)).toEqual([TERM_STYLE_TYPE, 'bold']);
  });

  it('is in the annotation group and not inclusive', () => {
    expect(term.spec.group).toBe('annotation');
    expect(term.spec.inclusive).toBe(false);
  });

  it('shares text with inline code and links (nothing excludes it but itself)', () => {
    const excluders = Object.values(pm.marks)
      .filter(mark => mark.excludes(term) || term.excludes(mark))
      .map(mark => mark.name);
    expect(excluders).toEqual([TERM_STYLE_TYPE]);
  });

  it('has no HTML parse rule: nothing pasted or imported becomes a term', () => {
    expect(term.spec.parseDOM).toEqual([]);
  });
});

describe('a term in page content', () => {
  it('survives a Y.Doc round trip unchanged (plain, bold, link, inline code, table cell)', () => {
    const blocks = termBlocks();
    expect(yDocToBlocks(blocksToYDoc(blocks))).toEqual(blocks);
  });

  it('is kept by cleanPageBlocks, beside inline code', () => {
    const blocks = termBlocks();
    const cleaned = cleanPageBlocks(blocks);
    expect(cleaned.changes).toEqual([]);
    expect(cleaned.blocks).toBe(blocks);
  });

  it('still lets cleanPageBlocks drop what inline code excludes, keeping the term', () => {
    const { blocks, changes } = cleanPageBlocks([
      para('p', [text('x', { term: TERM, code: true, bold: true })]),
    ]);
    expect(changes).toHaveLength(1);
    expect((blocks[0] as { content: unknown[] }).content).toEqual([
      text('x', { term: TERM, code: true }),
    ]);
  });

  it('is accepted by validatePageBlocks', () => {
    expect(validatePageBlocks(termBlocks())).toEqual([]);
  });

  it('opens as initialContent, a term on inline code included', () => {
    // BlockNote checks initialContent against a schema built with no editor,
    // where its own code mark would exclude every mark (the term too); the
    // page schema writes code's exclusions out so both schemas agree.
    expect(() =>
      BlockNoteEditor.create({ schema: createPageSchema(), initialContent: termBlocks() as never })
    ).not.toThrow();
    expect(() =>
      BlockNoteEditor.create({
        schema: createPageSchema(),
        initialContent: [para('p', [text('x', { code: true, bold: true })])] as never,
      })
    ).toThrow();
  });

  it('adds nothing to the block text comments and search match on', () => {
    const [plain, bold, link, , table] = termBlocks();
    expect(blockText(plain)).toBe('A closure keeps its scope.');
    expect(blockText(bold)).toBe('A hook');
    expect(blockText(link)).toBe('See useState.');
    expect(blockText(table)).toBe('state plain');
  });

  it('is dropped from a code block by normalization (the text stays)', () => {
    const code = {
      id: 'c',
      type: 'codeBlock',
      props: { language: 'javascript' },
      content: [text('const a = 1;', { term: TERM })],
      children: [],
    };
    expect(validatePageBlocks([code])).toEqual([]);
    const [back] = yDocToBlocks(blocksToYDoc([code])) as Array<{ content: unknown }>;
    expect(back.content).toEqual([text('const a = 1;')]);
  });

  it('read from a Y.Doc whose code block carries the mark, comes back as plain text', () => {
    // ProseMirror allows annotation marks in a code block, so an editor could
    // hold one there; reading the block drops it.
    const pm = getPageEditor().pmSchema;
    const seeded = yDocToProsemirrorJSON(
      blocksToYDoc([
        { id: 'c', type: 'codeBlock', props: {}, content: [text('let x;')], children: [] },
      ]),
      FRAGMENT
    );
    const marked = JSON.parse(
      JSON.stringify(seeded).replace(
        '"text":"let x;"',
        `"text":"let x;","marks":[{"type":"term","attrs":{"stringValue":"${TERM}"}}]`
      )
    );
    expect(JSON.stringify(marked)).toContain('"type":"term"');
    const [back] = yDocToBlocks(prosemirrorJSONToYDoc(pm, marked, FRAGMENT)) as Array<{
      content: unknown;
    }>;
    expect(back.content).toEqual([text('let x;')]);
  });
});
