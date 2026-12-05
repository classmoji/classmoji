/**
 * What a heading's stored `props.level` means, and what a write may store.
 *
 * Reading (`headingLevelValue`): one rule for the heading's element, sections,
 * steps and the text extractor, so every surface agrees on any stored value
 * without the content being changed. Writing (`validatePageBlocks`): only a
 * number from 1 to 6, or no level.
 */
import { describe, expect, it } from 'vitest';

import { headingLevelValue } from '../sections.ts';
import { validatePageBlocks } from '../validateContent.ts';

const text = (t: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text: t,
  styles,
});
const heading = (id: string, props: Record<string, unknown>, t = 'Setup') => ({
  id,
  type: 'heading',
  props,
  content: [text(t)],
  children: [],
});

describe('headingLevelValue', () => {
  it('a whole number from 1 to 6, as a number or a string with spaces or zeros around it', () => {
    for (const level of [1, 2, 3, 4, 5, 6]) expect(headingLevelValue(level)).toBe(level);
    const read: Array<[unknown, number]> = [
      [2.0, 2],
      ['2', 2],
      ['2 ', 2],
      [' 2', 2],
      ['\t6\n', 6],
      ['02', 2],
      ['2.0', 2],
      [' 2 ', 2],
    ];
    for (const [level, value] of read)
      expect(headingLevelValue(level), JSON.stringify(level)).toBe(value);
  });

  it('missing, or anything else, is 1: the level the heading is drawn at', () => {
    expect(headingLevelValue(undefined)).toBe(1);
    for (const level of [
      0,
      -1,
      -1e9,
      1.5,
      7,
      1e9,
      'x',
      '',
      ' ',
      '1.5',
      '7',
      '2 x',
      '+2',
      '-2',
      '2e0',
      '0x2',
      '2.',
      '.2e1',
      null,
      true,
      false,
      NaN,
      Infinity,
      -Infinity,
      [2],
      ['2'],
      { level: 2 },
    ])
      expect(headingLevelValue(level), JSON.stringify(level) ?? String(level)).toBe(1);
  });

  it('costs nothing for a long string', () => {
    const long = `${' '.repeat(1_000_000)}2`;
    const start = performance.now();
    for (let i = 0; i < 1000; i++) headingLevelValue(long);
    expect(performance.now() - start).toBeLessThan(50);
    expect(headingLevelValue(long)).toBe(1);
  });
});

describe('validatePageBlocks: what a write may store', () => {
  const NOT_STORABLE: unknown[] = ['2 ', ' 2', '02', '2', 7, 'x', 0, -1, 1.5, null, true, [2], {}];

  it.each(NOT_STORABLE)('refuses a heading whose level is %j, naming the block', level => {
    expect(validatePageBlocks([heading('h1', { level })])).toEqual([
      {
        blockId: 'h1',
        blockType: 'heading',
        problem: `heading level must be 1, 2, 3, 4, 5 or 6 (it is ${JSON.stringify(level)})`,
        text: 'Setup',
      },
    ]);
  });

  it.each([1, 2, 3, 4, 5, 6, 2.0])('takes a heading whose level is %j', level => {
    expect(validatePageBlocks([heading('h1', { level })])).toEqual([]);
  });

  it('takes a heading with no level (an H1) and no props at all', () => {
    expect(validatePageBlocks([heading('h1', {})])).toEqual([]);
    const { props: _props, ...bare } = heading('h2', {});
    expect(validatePageBlocks([bare])).toEqual([]);
  });

  it('a heading at any depth, in document order with the other problems', () => {
    const blocks = [
      {
        id: 'p1',
        type: 'paragraph',
        props: {},
        content: [text('Body')],
        children: [heading('deep', { level: 9 }, 'Deep')],
      },
      {
        id: 'bold-code',
        type: 'paragraph',
        props: {},
        content: [text('useFetcher', { bold: true, code: true })],
        children: [],
      },
      heading('last', { level: 'x' }),
    ];
    expect(validatePageBlocks(blocks).map(p => [p.blockId, p.problem])).toEqual([
      ['deep', 'heading level must be 1, 2, 3, 4, 5 or 6 (it is 9)'],
      ['bold-code', "inline code can't also be bold"],
      ['last', 'heading level must be 1, 2, 3, 4, 5 or 6 (it is "x")'],
    ]);
  });

  it("does not stop the whole document's check: a problem only it finds is still named", () => {
    // A column outside a column list builds on its own; only the document
    // check finds it out of place.
    const column = {
      id: 'col',
      type: 'column',
      props: {},
      children: [{ id: 'cp', type: 'paragraph', props: {}, content: [text('x')], children: [] }],
    };
    const misplaced = expect.objectContaining({
      blockId: null,
      problem: expect.stringContaining('Invalid content for node blockGroup'),
    });
    expect(validatePageBlocks([column])).toEqual([misplaced]);
    expect(validatePageBlocks([heading('h', { level: '2 ' }), column])).toEqual([
      expect.objectContaining({ blockId: 'h' }),
      misplaced,
    ]);
  });
});
