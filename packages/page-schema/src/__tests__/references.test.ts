/**
 * `remapPageReferences`: every page / URL reference in stored page blocks,
 * rewritten through the caller's two mappers. Fixtures mirror the stored
 * `content.json` shapes (pageLink props, navGrid's JSON-string entries, inline
 * links, table cells, nested children); all names and ids are synthetic.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { remapPageReferences, type PageReferenceMappers } from '../references.ts';

const PAGE_A = '11111111-1111-4111-8111-111111111111';
const PAGE_B = '22222222-2222-4222-8222-222222222222';
const PAGE_C = '33333333-3333-4333-8333-333333333333';
const NEW_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const NEW_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const NEW_C = 'cccccccc-0000-4000-8000-00000000000c';

const PAGES = new Map([
  [PAGE_A, NEW_A],
  [PAGE_B, NEW_B],
  [PAGE_C, NEW_C],
]);

/** A stand-in for the services' URL mapper: only `/source-class/pages/<id>`. */
const mappers: PageReferenceMappers = {
  pageId: id => PAGES.get(id) ?? null,
  url: href => {
    const match = /^\/source-class\/pages\/([0-9a-f-]{36})$/.exec(href);
    const next = match ? PAGES.get(match[1]) : undefined;
    return next ? `/target-class/pages/${next}` : null;
  },
};

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const link = (href: string, t = 'the lab') => ({ type: 'link', href, content: [text(t)] });
const paragraph = (id: string, content: unknown[], children: unknown[] = []) => ({
  id,
  type: 'paragraph',
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
  content,
  children,
});

describe('remapPageReferences', () => {
  it('rewrites a pageLink and keeps its other props', () => {
    const blocks = [
      {
        id: 'b0123456789',
        type: 'pageLink',
        props: { pageId: PAGE_A, pageTitle: 'Example page' },
        children: [],
      },
    ];
    const { blocks: out, changed } = remapPageReferences(blocks, mappers);
    expect(changed).toBe(true);
    expect(out[0]).toEqual({
      id: 'b0123456789',
      type: 'pageLink',
      props: { pageId: NEW_A, pageTitle: 'Example page' },
      children: [],
    });
    // The input is not mutated.
    expect(blocks[0].props.pageId).toBe(PAGE_A);
  });

  it('rewrites inline links in nested children, columns, list items and locked sections', () => {
    const blocks = [
      {
        id: 'cols',
        type: 'columnList',
        props: {},
        children: [
          {
            id: 'col-1',
            type: 'column',
            props: { width: 1 },
            children: [paragraph('p1', [text('See '), link(`/source-class/pages/${PAGE_A}`)])],
          },
          {
            id: 'col-2',
            type: 'column',
            props: { width: 1 },
            children: [
              {
                id: 'li',
                type: 'bulletListItem',
                props: {},
                content: [text('item')],
                children: [paragraph('p2', [link(`/source-class/pages/${PAGE_B}`)])],
              },
            ],
          },
        ],
      },
      {
        id: 'locked',
        type: 'lockedSection',
        props: { title: 'Solutions' },
        children: [paragraph('p3', [link(`/source-class/pages/${PAGE_C}`, 'answer')])],
      },
    ];
    const { blocks: out, changed } = remapPageReferences(blocks, mappers);
    expect(changed).toBe(true);
    const json = JSON.stringify(out);
    expect(json).toContain(`/target-class/pages/${NEW_A}`);
    expect(json).toContain(`/target-class/pages/${NEW_B}`);
    expect(json).toContain(`/target-class/pages/${NEW_C}`);
    expect(json).not.toContain(PAGE_A);
    // Styles and surrounding runs survive.
    expect((out[0] as any).children[0].children[0].content[0]).toEqual(text('See '));
    expect((out[1] as any).props).toEqual({ title: 'Solutions' });
  });

  it('rewrites a link inside a table cell (object and legacy array cells)', () => {
    const cellProps = {
      colspan: 1,
      rowspan: 1,
      backgroundColor: 'default',
      textColor: 'default',
      textAlignment: 'left',
    };
    const blocks = [
      {
        id: 't1',
        type: 'table',
        props: { textColor: 'default' },
        content: {
          type: 'tableContent',
          columnWidths: [null, null],
          headerRows: 1,
          rows: [
            {
              cells: [
                { type: 'tableCell', content: [text('Example')], props: cellProps },
                {
                  type: 'tableCell',
                  content: [link(`/source-class/pages/${PAGE_C}`, 'see the lab')],
                  props: cellProps,
                },
                [link(`/source-class/pages/${PAGE_A}`)],
              ],
            },
          ],
        },
        children: [],
      },
    ];
    const { blocks: out, changed } = remapPageReferences(blocks, mappers);
    expect(changed).toBe(true);
    const rows = (out[0] as any).content.rows;
    expect(rows[0].cells[0]).toBe(blocks[0].content.rows[0].cells[0]);
    expect(rows[0].cells[1].content[0].href).toBe(`/target-class/pages/${NEW_C}`);
    expect(rows[0].cells[1].props).toEqual(cellProps);
    expect(rows[0].cells[2][0].href).toBe(`/target-class/pages/${NEW_A}`);
    expect((out[0] as any).content.headerRows).toBe(1);
  });

  it('rewrites nav grid page entries (pageId and legacy page_id), keeps unknown kinds and keys', () => {
    const entries = [
      { kind: 'page', pageId: PAGE_A, title: 'Example page', emoji: '🚀' },
      { kind: 'page', page_id: PAGE_B, title: 'Another page' },
      { kind: 'schedule' },
      { kind: 'external', url: `/source-class/pages/${PAGE_C}`, label: 'Lab' },
      { kind: 'external', url: 'https://example.com/', label: 'Elsewhere' },
      { kind: 'mystery', pageId: PAGE_A, extra: 1 },
    ];
    const blocks = [
      {
        id: 'nav',
        type: 'navGrid',
        props: { entries: JSON.stringify(entries), columns: 2 },
        children: [],
      },
    ];
    const { blocks: out, changed } = remapPageReferences(blocks, mappers);
    expect(changed).toBe(true);
    const props = (out[0] as any).props;
    expect(typeof props.entries).toBe('string');
    expect(props.columns).toBe(2);
    expect(JSON.parse(props.entries)).toEqual([
      { kind: 'page', pageId: NEW_A, title: 'Example page', emoji: '🚀' },
      { kind: 'page', page_id: NEW_B, title: 'Another page' },
      { kind: 'schedule' },
      { kind: 'external', url: `/target-class/pages/${NEW_C}`, label: 'Lab' },
      { kind: 'external', url: 'https://example.com/', label: 'Elsewhere' },
      // Not a page entry: left alone, unknown key kept.
      { kind: 'mystery', pageId: PAGE_A, extra: 1 },
    ]);
  });

  it('leaves an unparseable or untouched nav grid string byte for byte', () => {
    const broken = '[{"kind":"page","pageId":"' + PAGE_A + '"'; // truncated
    const untouched = '[ {"kind":"schedule"} ]';
    const blocks = [
      { id: 'n1', type: 'navGrid', props: { entries: broken, columns: 2 }, children: [] },
      { id: 'n2', type: 'navGrid', props: { entries: untouched, columns: 1 }, children: [] },
      {
        id: 'n3',
        type: 'navGrid',
        props: { entries: '{"kind":"page"}', columns: 1 },
        children: [],
      },
    ];
    const result = remapPageReferences(blocks, mappers);
    expect(result.changed).toBe(false);
    expect(result.blocks).toBe(blocks);
  });

  it('rewrites a url prop (embed-like blocks), not other blocks’ unrelated props', () => {
    const blocks = [
      { id: 'e', type: 'embed', props: { url: `/source-class/pages/${PAGE_A}`, type: '' } },
      {
        id: 'i',
        type: 'image',
        props: { url: 'pages/example-page/assets/example.png', name: 'x' },
      },
      { id: 'v', type: 'video', props: { url: 'media://eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' } },
    ];
    const { blocks: out, changed } = remapPageReferences(blocks, mappers);
    expect(changed).toBe(true);
    expect((out[0] as any).props.url).toBe(`/target-class/pages/${NEW_A}`);
    expect(out[1]).toBe(blocks[1]);
    expect(out[2]).toBe(blocks[2]);
  });

  it('never touches code blocks or terminals, even when their text looks like a link', () => {
    const blocks = [
      {
        id: 'code',
        type: 'codeBlock',
        props: { language: 'html' },
        content: [link(`/source-class/pages/${PAGE_A}`)],
        children: [paragraph('inner', [link(`/source-class/pages/${PAGE_B}`)])],
      },
      {
        id: 'term',
        type: 'terminal',
        props: { code: `curl /source-class/pages/${PAGE_A}`, url: `/source-class/pages/${PAGE_A}` },
      },
      {
        id: 'exercise',
        type: 'codeExercise',
        props: { exercise: `{"title":"/source-class/pages/${PAGE_A}"}` },
      },
    ];
    const result = remapPageReferences(blocks, mappers);
    expect(result.changed).toBe(false);
    expect(result.blocks).toBe(blocks);
  });

  it('returns the same array, unchanged, when nothing maps', () => {
    const blocks = [
      paragraph('p', [text('plain '), link('https://classmoji.io/'), link('/other-class/pages/x')]),
      { id: 'pl', type: 'pageLink', props: { pageId: 'not-in-the-map', pageTitle: 'Gone' } },
      { id: 'weird', type: 'paragraph', content: 'not an array', children: 'nope' },
      null,
      42,
    ];
    const result = remapPageReferences(blocks, mappers);
    expect(result.changed).toBe(false);
    expect(result.blocks).toBe(blocks);
    expect(remapPageReferences({ not: 'an array' }, mappers)).toEqual({
      blocks: { not: 'an array' },
      changed: false,
    });
  });

  it('is idempotent: a second run changes nothing', () => {
    const blocks = [
      { id: 'pl', type: 'pageLink', props: { pageId: PAGE_A, pageTitle: 'Example page' } },
      paragraph('p', [link(`/source-class/pages/${PAGE_B}`)]),
      {
        id: 'nav',
        type: 'navGrid',
        props: { entries: JSON.stringify([{ kind: 'page', pageId: PAGE_C, title: 'C' }]) },
      },
    ];
    const once = remapPageReferences(blocks, mappers);
    expect(once.changed).toBe(true);
    const twice = remapPageReferences(once.blocks, mappers);
    expect(twice.changed).toBe(false);
    expect(twice.blocks).toBe(once.blocks);
  });

  it('is import-free, like ./sections (no BlockNote, no DOM)', () => {
    const source = readFileSync(new URL('../references.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\(/);
  });
});
