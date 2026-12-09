import { describe, it, expect } from 'vitest';
import { hasTermStyles, LEXICON_LIMITS, TERM_STYLE, termIdsInBlocks } from '../lexicon.ts';
import * as barrel from '../index.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const E = '55555555-5555-4555-8555-555555555555';

const term = (text: string, id: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'text',
  text,
  styles: { ...extra, term: id },
});

describe('termIdsInBlocks', () => {
  it('finds marks in inline content, links, tables (both cell shapes) and children, in order', () => {
    const doc = [
      {
        id: 'p1',
        type: 'paragraph',
        content: [{ type: 'text', text: 'plain', styles: {} }, term('closure', A)],
      },
      {
        id: 'p2',
        type: 'paragraph',
        content: [
          { type: 'link', href: 'https://x.test', content: [term('scope', B, { bold: true })] },
        ],
      },
      {
        id: 't1',
        type: 'table',
        content: {
          type: 'tableContent',
          columnWidths: [undefined],
          rows: [
            { cells: [[term('hoisting', C)]] },
            { cells: [{ type: 'tableCell', props: {}, content: [term('again', A)] }] },
          ],
        },
      },
      {
        id: 'cl',
        type: 'columnList',
        children: [
          {
            id: 'c1',
            type: 'column',
            children: [{ id: 'p3', type: 'paragraph', content: [term('x', D)] }],
          },
        ],
      },
      { id: 'p4', type: 'paragraph', content: [term('nested', E)], children: [] },
    ];
    expect(termIdsInBlocks(doc)).toEqual([A, B, C, D, E]);
  });

  it('dedupes and ignores values that are not uuids', () => {
    const doc = [
      {
        type: 'paragraph',
        content: [
          term('a', A),
          term('b', A),
          term('c', 'not-a-uuid'),
          term('d', 42),
          term('e', null),
        ],
      },
    ];
    expect(termIdsInBlocks(doc)).toEqual([A]);
  });

  it('survives junk input', () => {
    expect(termIdsInBlocks(null)).toEqual([]);
    expect(termIdsInBlocks('text')).toEqual([]);
    expect(
      termIdsInBlocks([{ content: 'plain code' }, 1, null, { content: { rows: 'x' } }])
    ).toEqual([]);
  });
});

describe('hasTermStyles', () => {
  it('is false for a document without term styles', () => {
    expect(
      hasTermStyles([
        { type: 'paragraph', content: [{ type: 'text', text: 'x', styles: { bold: true } }] },
      ])
    ).toBe(false);
  });

  it('is true for any term style, whatever its value, at any depth', () => {
    expect(hasTermStyles([{ type: 'paragraph', content: [term('x', 'garbage')] }])).toBe(true);
    expect(hasTermStyles([{ type: 'paragraph', content: [term('x', true)] }])).toBe(true);
    expect(
      hasTermStyles([
        {
          type: 'table',
          content: {
            type: 'tableContent',
            rows: [{ cells: [{ type: 'tableCell', content: [term('t', A)] }] }],
          },
        },
      ])
    ).toBe(true);
    expect(
      hasTermStyles([
        {
          type: 'paragraph',
          content: [],
          children: [{ type: 'paragraph', content: [term('t', A)] }],
        },
      ])
    ).toBe(true);
  });
});

describe('exports', () => {
  it('are reachable from the barrel', () => {
    expect(barrel.termIdsInBlocks).toBe(termIdsInBlocks);
    expect(barrel.hasTermStyles).toBe(hasTermStyles);
    expect(barrel.LEXICON_LIMITS).toBe(LEXICON_LIMITS);
    expect(TERM_STYLE).toBe('term');
  });

  it('pins the limits', () => {
    expect(LEXICON_LIMITS).toEqual({
      termMaxChars: 80,
      maxAliases: 10,
      aliasMaxChars: 80,
      definitionMaxChars: 600,
      exampleMaxChars: 400,
      maxRelated: 6,
      maxTermsPerClassroom: 500,
    });
  });
});
