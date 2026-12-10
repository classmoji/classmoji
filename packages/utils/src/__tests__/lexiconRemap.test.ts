import { describe, it, expect } from 'vitest';
import { hasTermStyles, remapTermMarks, termIdsInBlocks } from '../lexicon.ts';
import * as barrel from '../index.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const A2 = 'aaaaaaaa-1111-4111-8111-111111111111';
const B2 = 'bbbbbbbb-2222-4222-8222-222222222222';

const term = (text: string, id: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'text',
  text,
  styles: { ...extra, term: id },
});

/** Every place a mark can sit: inline, a link's runs, both cell shapes, children, a code block. */
const doc = () => [
  {
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [
      { type: 'text', text: 'A ', styles: {} },
      term('closure', A, { bold: true }),
      {
        type: 'link',
        href: '/x',
        content: [term('hoisting', B)],
      },
    ],
    children: [
      {
        id: 'p2',
        type: 'paragraph',
        props: {},
        content: [term('scope', C)],
        children: [],
      },
    ],
  },
  {
    id: 't1',
    type: 'table',
    props: {},
    content: {
      type: 'tableContent',
      rows: [
        { cells: [[term('a', A)], { type: 'tableCell', content: [term('b', B)] }] },
        { cells: [[{ type: 'text', text: 'plain', styles: {} }]] },
      ],
    },
    children: [],
  },
  {
    id: 'c1',
    type: 'codeBlock',
    props: { language: 'js' },
    content: [term('code', A)],
    children: [],
  },
];

const textOf = (blocks: unknown): string[] => {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (typeof obj.text === 'string') out.push(obj.text);
    for (const key of ['content', 'children', 'rows', 'cells']) if (key in obj) walk(obj[key]);
  };
  walk(blocks);
  return out;
};

describe('remapTermMarks', () => {
  it('repoints every mark the map knows and drops the rest, keeping the text', () => {
    const map = new Map([
      [A, A2],
      [B, B2],
    ]);
    const input = doc();
    const { blocks, changed } = remapTermMarks(input, raw =>
      typeof raw === 'string' ? (map.get(raw) ?? null) : null
    );
    expect(changed).toBe(true);
    // Only the map's values remain, in every position the readers walk.
    expect(termIdsInBlocks(blocks)).toEqual([A2, B2]);
    expect(new Set(termIdsInBlocks(blocks)).size).toBeLessThanOrEqual(map.size);
    for (const id of termIdsInBlocks(blocks)) expect([...map.values()]).toContain(id);
    // The mark of C (not copied) is gone, its text kept.
    expect(textOf(blocks)).toEqual(textOf(input));
    // Other styles on a remapped run stay.
    type Walked = Array<{ content: unknown[]; children: Array<{ content: unknown[] }> }>;
    const first = (blocks as Walked)[0].content[1] as { styles: Record<string, unknown> };
    expect(first.styles).toEqual({ bold: true, term: A2 });
    const dropped = (blocks as Walked)[0].children[0].content[0] as {
      styles: Record<string, unknown>;
    };
    expect(dropped.styles).toEqual({});
    // The input is never mutated.
    expect(termIdsInBlocks(input)).toEqual([A, B, C]);
  });

  it('drops every mark with an empty map (pages copied without the lexicon)', () => {
    const input = doc();
    const { blocks, changed } = remapTermMarks(input, () => null);
    expect(changed).toBe(true);
    expect(hasTermStyles(blocks)).toBe(false);
    expect(textOf(blocks)).toEqual(textOf(input));
  });

  it('drops a malformed value whatever the map holds', () => {
    const input = [
      { type: 'paragraph', content: [term('x', 42), term('y', 'not-a-uuid'), term('z', A)] },
    ];
    const { blocks } = remapTermMarks(input, raw =>
      typeof raw === 'string' && raw === A ? A2 : null
    );
    expect(termIdsInBlocks(blocks)).toEqual([A2]);
    expect(hasTermStyles((blocks as typeof input)[0].content.slice(0, 2))).toBe(false);
  });

  it('keeps identity and reports no change for a document without marks', () => {
    const input = [
      { type: 'paragraph', content: [{ type: 'text', text: 'hi', styles: { bold: true } }] },
    ];
    const result = remapTermMarks(input, () => null);
    expect(result.changed).toBe(false);
    expect(result.blocks).toBe(input);
  });

  it('keeps identity when every mark maps to itself', () => {
    const input = [{ type: 'paragraph', content: [term('x', A)] }];
    const result = remapTermMarks(input, raw => raw as string);
    expect(result.changed).toBe(false);
    expect(result.blocks).toBe(input);
  });

  it('is exported from the package barrel', () => {
    expect(barrel.remapTermMarks).toBe(remapTermMarks);
  });
});
