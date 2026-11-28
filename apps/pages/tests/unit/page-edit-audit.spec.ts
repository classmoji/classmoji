/**
 * What the page editor's audit rows record about a cover change
 * (`app/utils/pageEditAudit.ts`): the new cover and its position, or that it
 * was removed; the prior one; the new content sha. A cover of the class's own
 * is named by its stored reference, an outside address only as outside. No
 * row's data when the cover and its position are what they were.
 */
import { test, expect } from '@playwright/test';

import { coverChangeData, coverRefData } from '../../app/utils/pageEditAudit.ts';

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
    expect(coverRefData('media://abc', 'url')).toEqual({ url: 'media://abc' });
  });
});
