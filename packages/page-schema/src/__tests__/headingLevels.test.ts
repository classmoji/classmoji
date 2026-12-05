/**
 * A heading always has a real level, 1 to 6 (`headingLevelValue`).
 *
 * BlockNote builds a heading with any stored `level` and draws it as the tag
 * `h${level}`: `"2 "` is no tag name (the page shows nothing), 7, `"x"`, 0 or
 * null draw an element that is no heading. Such a value can come only from
 * raw content (an MCP write, a push to the content repository). Writes are
 * refused (`validatePageBlocks`), readers get it cleaned (`cleanPageBlocks`),
 * and a live document is seeded with a real level (`blocksToYDoc`).
 */
import { describe, expect, it } from 'vitest';

import { cleanHeadingLevels, cleanPageBlocks } from '../cleanContent.ts';
import { pageContentToYDoc, yDocToBlocks } from '../server.ts';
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
const para = (id: string, children: unknown[] = []) => ({
  id,
  type: 'paragraph',
  props: {},
  content: [text('Body')],
  children,
});

const NOT_LEVELS: unknown[] = ['2 ', ' 2', 7, 'x', 0, -1, 1.5, '02', null, true];
const LEVELS: unknown[] = [1, 2, 3, 4, 5, 6, '1', '6'];

describe('validatePageBlocks', () => {
  it.each(NOT_LEVELS)('reports a heading whose level is %j, naming the block', level => {
    expect(validatePageBlocks([heading('h1', { level })])).toEqual([
      {
        blockId: 'h1',
        blockType: 'heading',
        problem: `heading level must be 1, 2, 3, 4, 5 or 6 (it is ${JSON.stringify(level)})`,
        text: 'Setup',
      },
    ]);
  });

  it.each(LEVELS)('passes a heading whose level is %j', level => {
    expect(validatePageBlocks([heading('h1', { level })])).toEqual([]);
  });

  it('passes a heading with no level: BlockNote draws it as an H1', () => {
    expect(validatePageBlocks([heading('h1', {})])).toEqual([]);
  });

  it('reports a heading at any depth, in document order with the other problems', () => {
    const blocks = [
      para('p1', [heading('deep', { level: 9 }, 'Deep')]),
      {
        id: 'cols',
        type: 'columnList',
        props: {},
        content: undefined,
        children: [
          { id: 'c1', type: 'column', props: {}, children: [para('p2')] },
          { id: 'c2', type: 'column', props: {}, children: [heading('col', { level: 'x' })] },
        ],
      },
      {
        id: 'bold-code',
        type: 'paragraph',
        props: {},
        content: [text('useFetcher', { bold: true, code: true })],
        children: [],
      },
    ];
    expect(validatePageBlocks(blocks).map(p => [p.blockId, p.problem])).toEqual([
      ['deep', 'heading level must be 1, 2, 3, 4, 5 or 6 (it is 9)'],
      ['col', 'heading level must be 1, 2, 3, 4, 5 or 6 (it is "x")'],
      ['bold-code', "inline code can't also be bold"],
    ]);
  });
});

describe('cleanPageBlocks', () => {
  it.each(NOT_LEVELS)('sets a heading level of %j to 1 and says so', level => {
    const blocks = [heading('h1', { level, textColor: 'red', isToggleable: true })];
    const { blocks: cleaned, changes } = cleanPageBlocks(blocks);
    expect(cleaned).toEqual([heading('h1', { level: 1, textColor: 'red', isToggleable: true })]);
    expect(changes).toEqual([
      {
        blockId: 'h1',
        blockType: 'heading',
        change: 'set a heading level that is not 1 to 6 to 1',
        text: 'Setup',
      },
    ]);
    expect(validatePageBlocks(cleaned)).toEqual([]);
    // Once is enough.
    expect(cleanPageBlocks(cleaned).blocks).toBe(cleaned);
  });

  it('leaves real levels and a missing level alone: the same array', () => {
    const blocks = [...LEVELS.map((level, i) => heading(`h${i}`, { level })), heading('none', {})];
    const { blocks: cleaned, changes } = cleanPageBlocks(blocks);
    expect(cleaned).toBe(blocks);
    expect(changes).toEqual([]);
  });

  it('cleans a nested heading and the runs of the same heading together', () => {
    const bad = {
      ...heading('h', { level: '3 ' }),
      content: [text('npm i', { code: true, italic: true })],
    };
    const { blocks: cleaned, changes } = cleanPageBlocks([para('p', [bad])]);
    expect((cleaned[0] as { children: unknown[] }).children[0]).toEqual({
      ...bad,
      props: { level: 1 },
      content: [text('npm i', { code: true })],
    });
    expect(changes.map(c => c.change)).toEqual([
      'set a heading level that is not 1 to 6 to 1',
      'dropped italic from inline code (the code stays)',
    ]);
  });
});

describe('cleanHeadingLevels', () => {
  it('sets the level and leaves every text run as it is', () => {
    const bad = {
      ...heading('h', { level: 7 }),
      content: [text('npm i', { code: true, bold: true })],
    };
    expect(cleanHeadingLevels([bad])).toEqual([{ ...bad, props: { level: 1 } }]);
  });

  it('returns the same array when every level is real', () => {
    const blocks = [heading('h', { level: 2 }), para('p')];
    expect(cleanHeadingLevels(blocks)).toBe(blocks);
  });
});

describe('a live document', () => {
  it.each(NOT_LEVELS)('is seeded with level 1 for a heading stored with %j', level => {
    const doc = pageContentToYDoc({ blocks: [heading('h1', { level })] } as never);
    const [block] = yDocToBlocks(doc) as Array<{ props: { level: unknown } }>;
    doc.destroy();
    expect(block.props.level).toBe(1);
  });

  it('keeps a real level', () => {
    const doc = pageContentToYDoc({ blocks: [heading('h1', { level: 3 })] } as never);
    const [block] = yDocToBlocks(doc) as Array<{ props: { level: unknown } }>;
    doc.destroy();
    expect(block.props.level).toBe(3);
  });
});
