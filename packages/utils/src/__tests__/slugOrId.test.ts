import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isSlugOrId, titleToIdentifier } from '../index.ts';

describe('isSlugOrId', () => {
  it.each(['a', '1', 'week-1', 'cs52-26f', 'dartmouth-cs52-26f-2', 'a--b', 'a'.repeat(2000)])(
    'accepts %s',
    slug => {
      expect(isSlugOrId(slug)).toBe(true);
    }
  );

  it('accepts every id, and what titleToIdentifier makes of any title', () => {
    expect(isSlugOrId(randomUUID())).toBe(true);
    for (const title of [
      'Week 1: Hello!',
      'Café & Crème',
      '日本語 101',
      ' -- HTML/CSS -- ',
      'a_b.c',
    ]) {
      expect(isSlugOrId(titleToIdentifier(title)), title).toBe(true);
    }
    // A title with no usable character makes no slug.
    expect(isSlugOrId(titleToIdentifier('🎉'))).toBe(false);
  });

  it.each([
    ['nothing', ''],
    ['a null character', '\0'],
    ['a null character after a slug', 'week-1\0'],
    ['a line break after a slug', 'week-1\n'],
    ['a line break inside', 'week\n1'],
    ['a tab', 'week\t1'],
    ['a delete character', 'week-1\x7f'],
    ['a next-line character', 'week-1\u0085'],
    ['a capital', 'Week-1'],
    ['a space', 'week 1'],
    ['an underscore', 'week_1'],
    ['a dot', 'robots.txt'],
    ['a slash', 'week/1'],
    ['a percent sign', '%00'],
    ['an accent', 'café'],
    ['another script', '第一週'],
    ['more than 2000 characters', 'a'.repeat(2001)],
  ])('refuses %s', (_label, segment) => {
    expect(isSlugOrId(segment)).toBe(false);
  });

  it('refuses a missing segment', () => {
    expect(isSlugOrId(null)).toBe(false);
    expect(isSlugOrId(undefined)).toBe(false);
  });
});
