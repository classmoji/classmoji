/**
 * What the page editor's audit rows record about a cover change
 * (`app/utils/pageEditAudit.ts`): the new cover and its position, or that it
 * was removed; the prior one; the new content sha. A cover of the class's own
 * (a plain relative repository path, or a `media://` reference) is named by
 * its stored reference; anything else only as outside. No
 * row's data when the cover and its position are what they were.
 */
import { test, expect } from '@playwright/test';

import {
  COVER_REF_MAX,
  coverChangeData,
  coverRefData,
  isOwnCoverRef,
} from '../../app/utils/pageEditAudit.ts';

test.describe('page editor cover rows', () => {
  test('a new cover over an old one: both, with their positions and the new sha', () => {
    expect(
      coverChangeData(
        { url: 'pages/syllabus/assets/hero.png', position: 50 },
        { url: 'media://11111111-1111-4111-8111-111111111111', position: 30 },
        'sha-2'
      )
    ).toEqual({
      url: 'pages/syllabus/assets/hero.png',
      position: 50,
      prior_url: 'media://11111111-1111-4111-8111-111111111111',
      prior_position: 30,
      new_sha: 'sha-2',
    });
  });

  test('a removed cover says so; a first cover has no prior', () => {
    expect(coverChangeData(null, { url: 'pages/a/assets/x.png', position: 50 }, 's')).toEqual({
      removed: true,
      prior_url: 'pages/a/assets/x.png',
      prior_position: 50,
      new_sha: 's',
    });
    expect(coverChangeData({ url: 'pages/a/assets/x.png', position: 10 }, null, 's')).toEqual({
      url: 'pages/a/assets/x.png',
      position: 10,
      new_sha: 's',
    });
  });

  test('the same cover at the same position changed nothing', () => {
    const cover = { url: 'pages/a/assets/x.png', position: 50 };
    expect(coverChangeData(cover, { ...cover }, 's')).toBeNull();
    expect(coverChangeData(null, null, 's')).toBeNull();
    expect(coverChangeData({ ...cover, position: 51 }, cover, 's')).not.toBeNull();
  });

  test('an outside address is recorded only as outside, never with its query', () => {
    const outside = 'https://images.example/photo.jpg?token=secret';
    expect(coverRefData(outside, 'url')).toEqual({ external: true });
    expect(coverRefData(outside, 'prior_url')).toEqual({ prior_external: true });
    const data = coverChangeData({ url: outside, position: 50 }, null, 's');
    expect(JSON.stringify(data)).not.toContain('secret');
    expect(coverRefData('media://abc', 'url')).toEqual({ external: true });
  });
});

test.describe('which cover references a row names', () => {
  test('a plain relative repository path and a media reference are named', () => {
    for (const ref of [
      'pages/syllabus/assets/1700000000000-hero.png',
      'media://11111111-1111-4111-8111-111111111111',
      'media://AAAAAAAA-1111-4111-8111-11111111111A',
      'hero.png',
      'pages/week 1/assets/my cover.png',
      'pages/week 1/assets/cover (1).png',
      'pages/a/assets/photo_2024-01-01 (copy).JPG',
      'pages/café/assets/обложка.png',
      'pages/週/assets/表紙.png',
      '.github/cover.png',
    ]) {
      expect(isOwnCoverRef(ref), ref).toBe(true);
      expect(coverRefData(ref, 'url')).toEqual({ url: ref });
      expect(coverRefData(ref, 'prior_url')).toEqual({ prior_url: ref });
    }
  });

  test('anything else is outside, the prior cover too', () => {
    for (const ref of [
      'https://images.example/photo.jpg',
      'http://images.example/photo.jpg',
      '//images.example/photo.jpg?token=secret',
      'data:image/png;base64,iVBORw0KGgo=',
      'javascript:alert(1)',
      'blob:https://pages.example/1234',
      '/content/org/repo/pages/x.png',
      'pages//x.png',
      'pages/x.png?sig=abc',
      'pages/x.png#frag',
      'pages\\x.png',
      'pages/x.png\nnext',
      'media://11111111-1111-4111-8111-111111111111?sig=abc',
      `pages/${'a'.repeat(COVER_REF_MAX)}.png`,
      // A scheme, percent-encoded or not, and an address without one.
      'https%3A%2F%2Fimages.example%2Fx.png',
      'https%3a//images.example/x.png',
      'pages/x%2Epng',
      'x.com/a&token=1',
      'x.com/a=1',
      'pages/x.png:alt',
      // Format and separator characters that change how a value reads.
      'pages/\u202Egnp.x',
      'pages/x.png\u2028next',
      '\uFEFFpages/x.png',
      'pages/x\u200B.png',
      'pages/x.png\tnext',
      // Escaping the repository, or not quite a path.
      '../secrets/x.png',
      'pages/../../x.png',
      'pages/a/..',
      '..',
      'pages/',
      '',
      'media://abc',
      'media://11111111-1111-4111-8111-111111111111/x.png',
    ]) {
      expect(isOwnCoverRef(ref), ref).toBe(false);
      expect(coverRefData(ref, 'url'), ref).toEqual({ external: true });
      expect(coverRefData(ref, 'prior_url'), ref).toEqual({ prior_external: true });
    }
  });

  test('an outside cover replacing an own one: only the own one is named', () => {
    expect(
      coverChangeData(
        { url: 'data:image/png;base64,AAAA', position: 50 },
        { url: '//cdn.example/x.png', position: 40 },
        's'
      )
    ).toEqual({
      external: true,
      position: 50,
      prior_external: true,
      prior_position: 40,
      new_sha: 's',
    });
  });
});
