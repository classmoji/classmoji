/**
 * The page outline's model (`components/outline/outline.ts`): which headings the
 * menu lists, and which one is "current". Pure, so no browser.
 */
import { expect, test } from '@playwright/test';
import { activeIndex, sameOutline, toOutline } from '../../app/components/outline/outline.ts';

const h = (id: string | null, levelAttr: string | null, text: string) => ({ id, levelAttr, text });

test.describe('toOutline', () => {
  test('keeps H1, H2 and H3 in order; BlockNote omits data-level for level 1', () => {
    const items = toOutline([
      h('a', null, 'One'),
      h('b', '2', 'Two'),
      h('c', '3', 'Three'),
      h('d', '1', 'Also one'),
    ]);
    expect(items.map(i => [i.id, i.level, i.text])).toEqual([
      ['a', 1, 'One'],
      ['b', 2, 'Two'],
      ['c', 3, 'Three'],
      ['d', 1, 'Also one'],
    ]);
  });

  test('leaves out H4 and deeper, empty headings and headings with no block id', () => {
    const items = toOutline([
      h('a', '4', 'Four'),
      h('b', '6', 'Six'),
      h('c', '2', '   '),
      h(null, '1', 'No id'),
      h('d', '2', 'Kept'),
    ]);
    expect(items.map(i => i.id)).toEqual(['d']);
  });

  test('trims and collapses whitespace in the text, and remembers where each heading was', () => {
    const [, item] = toOutline([h('x', null, 'x'), h('a', '2', '  Spaced \n  out  ')]);
    expect(item).toEqual({ index: 1, id: 'a', level: 2, text: 'Spaced out' });
  });
});

test.describe('sameOutline', () => {
  const a = toOutline([h('a', null, 'One'), h('b', '2', 'Two')]);
  test('is true for the same headings and false for a change in text, level or length', () => {
    expect(sameOutline(a, toOutline([h('a', null, 'One'), h('b', '2', 'Two')]))).toBe(true);
    expect(sameOutline(a, toOutline([h('a', null, 'One'), h('b', '2', 'Two!')]))).toBe(false);
    expect(sameOutline(a, toOutline([h('a', null, 'One'), h('b', null, 'Two')]))).toBe(false);
    expect(sameOutline(a, toOutline([h('a', null, 'One')]))).toBe(false);
  });
});

test.describe('activeIndex', () => {
  test('is the last heading at or above the line, else the first', () => {
    expect(activeIndex([300, 700, 1200], 96)).toBe(0);
    expect(activeIndex([-500, 80, 700], 96)).toBe(1);
    expect(activeIndex([-900, -300, -10], 96)).toBe(2);
    expect(activeIndex([], 96)).toBe(0);
  });

  test('at the very bottom it is the last heading, however far down that heading still is', () => {
    expect(activeIndex([-900, -300, 520], 96, true)).toBe(2);
    expect(activeIndex([-900, -300, 520], 96, false)).toBe(1);
    expect(activeIndex([], 96, true)).toBe(0);
  });
});
