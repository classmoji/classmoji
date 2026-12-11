import { describe, it, expect } from 'vitest';
import {
  addedTermMarks,
  blocksOpsBringIn,
  hasTermStyles,
  isTermId,
  LEXICON_LIMITS,
  lexiconViewerFromSection,
  termIdsInBlocks,
} from '../lexicon.ts';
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

describe('isTermId', () => {
  it('takes a uuid, whatever its case, and nothing else', () => {
    expect(isTermId(A)).toBe(true);
    expect(isTermId('ABCDEF12-3456-4789-8ABC-DEF123456789')).toBe(true);
    for (const bad of ['', 'x', `${A} `, 42, null, undefined, { id: A }]) {
      expect(isTermId(bad)).toBe(false);
    }
  });
});

describe('addedTermMarks against a held document', () => {
  const doc = (...items: unknown[]) => [{ type: 'paragraph', content: items }];

  it('is empty when the incoming blocks carry no term style', () => {
    expect(addedTermMarks(doc({ type: 'text', text: 'x', styles: {} }), [])).toEqual([]);
    expect(addedTermMarks([], doc(term('x', A)))).toEqual([]);
  });

  it('is empty when every incoming mark is one the held document carries', () => {
    const held = [
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [{ type: 'tableCell', content: [term('t', A)] }] }],
        },
      },
      { type: 'paragraph', content: [term('x', 'garbage')] },
    ];
    expect(addedTermMarks(doc(term('a', A), term('b', A), term('c', 'garbage')), held)).toEqual([]);
  });

  it('names a term id the held document does not mark', () => {
    expect(addedTermMarks(doc(term('a', A), term('b', B)), doc(term('a', A)))).not.toEqual([]);
    expect(addedTermMarks(doc(term('a', A)), null)).not.toEqual([]);
  });

  it('names a malformed value the held document does not carry', () => {
    expect(addedTermMarks(doc(term('a', 'garbage')), doc(term('a', A)))).not.toEqual([]);
    expect(addedTermMarks(doc(term('a', true)), doc(term('a', 'true')))).not.toEqual([]);
    // Exactly as written: a term id in another case is another value.
    const lettered = 'abcdef12-3456-4789-8abc-def123456789';
    expect(
      addedTermMarks(doc(term('a', lettered.toUpperCase())), doc(term('a', lettered)))
    ).toEqual([lettered.toUpperCase()]);
  });
});

describe('addedTermMarks', () => {
  const doc = (...items: unknown[]) => [{ type: 'paragraph', content: items }];

  it('lists each value the held document does not carry, once, in order', () => {
    expect(
      addedTermMarks(
        doc(term('a', B), term('b', A), term('c', B), term('d', 'garbage'), term('e', C)),
        doc(term('x', A))
      )
    ).toEqual([B, 'garbage', C]);
  });

  it('is empty with no term style, or when every mark is held (whatever it names)', () => {
    expect(addedTermMarks(doc({ type: 'text', text: 'x', styles: {} }), null)).toEqual([]);
    expect(
      addedTermMarks(
        doc(term('a', 'garbage'), term('b', A)),
        doc(term('x', 'garbage'), term('y', A))
      )
    ).toEqual([]);
  });

  it('compares values as written: another type or case is another value', () => {
    expect(addedTermMarks(doc(term('a', 7)), doc(term('a', '7')))).toEqual([7]);
    const lettered = 'abcdef12-3456-4789-8abc-def123456789';
    expect(
      addedTermMarks(doc(term('a', lettered.toUpperCase())), doc(term('a', lettered)))
    ).toEqual([lettered.toUpperCase()]);
  });
});

describe('lexiconViewerFromSection', () => {
  const section = (over: Partial<Parameters<typeof lexiconViewerFromSection>[0]>) => ({
    role: null,
    acceptedRole: null,
    teachingTeam: false,
    canViewDrafts: false,
    ...over,
  });

  it('reads every member; writes for the accepted teaching team; ticks for the accepted', () => {
    expect(lexiconViewerFromSection(section({}))).toEqual({
      role: null,
      acceptedRole: null,
      canRead: false,
      canWrite: false,
      canKnow: false,
      seesDrafts: false,
    });
    expect(
      lexiconViewerFromSection(
        section({ role: 'TEACHER', acceptedRole: null, canViewDrafts: true })
      )
    ).toMatchObject({
      canRead: true,
      canWrite: false,
      canKnow: false,
      seesDrafts: true,
    });
    expect(
      lexiconViewerFromSection(section({ role: 'STUDENT', acceptedRole: 'STUDENT' }))
    ).toMatchObject({
      canRead: true,
      canWrite: false,
      canKnow: true,
      seesDrafts: false,
    });
    expect(
      lexiconViewerFromSection(
        section({
          role: 'OWNER',
          acceptedRole: 'OWNER',
          teachingTeam: true,
          canViewDrafts: true,
        })
      )
    ).toMatchObject({
      canRead: true,
      canWrite: true,
      canKnow: true,
      seesDrafts: true,
    });
  });
});

describe('blocksOpsBringIn', () => {
  it("collects updates' block and inserts' and replace_alls' blocks, in order", () => {
    const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(
      blocksOpsBringIn([
        { op: 'update', id: 'a', block: a },
        { op: 'move', id: 'x', position: { at: 'end' } },
        { op: 'delete', id: 'y' },
        { op: 'insert', blocks: [b], position: { at: 'end' } },
        { op: 'replace_all', blocks: [c] },
      ])
    ).toEqual([a, b, c]);
  });

  it('brings nothing for malformed input', () => {
    expect(blocksOpsBringIn(null)).toEqual([]);
    expect(blocksOpsBringIn({ op: 'update', block: {} })).toEqual([]);
    expect(blocksOpsBringIn([null, 7, 'x', { op: 'insert', blocks: 'no' }])).toEqual([]);
  });
});

describe('exports', () => {
  it('are reachable from the barrel', () => {
    expect(barrel.termIdsInBlocks).toBe(termIdsInBlocks);
    expect(barrel.hasTermStyles).toBe(hasTermStyles);
    expect(barrel.addedTermMarks).toBe(addedTermMarks);
    expect(barrel.lexiconViewerFromSection).toBe(lexiconViewerFromSection);
    expect(barrel.blocksOpsBringIn).toBe(blocksOpsBringIn);
    expect(barrel.isTermId).toBe(isTermId);
    expect(barrel.LEXICON_LIMITS).toBe(LEXICON_LIMITS);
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
