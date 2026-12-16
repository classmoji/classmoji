/**
 * `resolveEmbedItem`: where a plugin item sends a launch session of its
 * course link. The page or deck its slug names, published, looked up in the
 * session's own classroom only; else that classroom's home.
 */
import { describe, expect, it, vi } from 'vitest';

import { resolveEmbedItem } from '../ltiLaunch.service.ts';

type Where = Record<string, unknown>;
const ROWS = {
  page: [
    { id: 'page-x', classroom_id: 'class-x', slug: 'intro', is_draft: false },
    { id: 'page-draft', classroom_id: 'class-x', slug: 'draft', is_draft: true },
    { id: 'page-y', classroom_id: 'class-y', slug: 'only-y', is_draft: false },
  ],
  slide: [
    { id: 'slide-x', classroom_id: 'class-x', slug: 'week-1', is_draft: false },
    { id: 'slide-draft', classroom_id: 'class-x', slug: 'week-2', is_draft: true },
    { id: 'slide-y', classroom_id: 'class-y', slug: 'only-y', is_draft: false },
  ],
};
const finder = (rows: Array<Record<string, unknown>>) =>
  vi.fn(async ({ where }: { where: Where }) => {
    const row = rows.find(r => Object.entries(where).every(([k, v]) => r[k] === v));
    return row ? { id: row.id } : null;
  });
const fakeDb = () => ({
  page: { findFirst: finder(ROWS.page) },
  slide: { findFirst: finder(ROWS.slide) },
});
type EmbedDb = Parameters<typeof resolveEmbedItem>[2];
const asDb = (db: ReturnType<typeof fakeDb>) => db as unknown as EmbedDb;

const CONFINED = { classroomId: 'class-x', classroomSlug: 'course-x' };
const HOME = { path: '/student/course-x' };

describe('resolveEmbedItem', () => {
  it('sends a page slug to its page in the session’s classroom', async () => {
    const db = fakeDb();
    expect(await resolveEmbedItem(CONFINED, { page: 'intro', deck: null }, asDb(db))).toEqual({
      path: '/student/course-x/pages/page-x',
    });
    expect(db.page.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { classroom_id: 'class-x', is_draft: false, slug: 'intro' },
      })
    );
  });

  it('sends a deck slug to its deck in the session’s classroom', async () => {
    const db = fakeDb();
    expect(await resolveEmbedItem(CONFINED, { page: null, deck: 'week-1' }, asDb(db))).toEqual({
      slideId: 'slide-x',
    });
    expect(db.slide.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { classroom_id: 'class-x', slug: 'week-1', is_draft: false },
      })
    );
  });

  it.each([
    ['a draft page', { page: 'draft', deck: null }],
    ['another classroom’s page', { page: 'only-y', deck: null }],
    ['a draft deck', { page: null, deck: 'week-2' }],
    ['another classroom’s deck', { page: null, deck: 'only-y' }],
    ['nothing named', { page: null, deck: null }],
  ])('sends %s to the class home', async (_name, item) => {
    expect(await resolveEmbedItem(CONFINED, item, asDb(fakeDb()))).toEqual(HOME);
  });
});
