/**
 * `resolveEmbedItem`: where a plugin item sends a launch session of its
 * course link. The page or deck its slug names, published, looked up in the
 * session's own classroom only; else that classroom's home. A deck lands on
 * its viewer on the slides app (`deckLandingUrl`, `isDeckLanding`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deckLandingUrl,
  embedClassName,
  isDeckLanding,
  resolveEmbedItem,
} from '../ltiLaunch.service.ts';

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('SLIDES_URL', 'https://slides.classmoji.test/');
});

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
const HOME = '/student/course-x';

describe('resolveEmbedItem', () => {
  it('sends a page slug to its page in the session’s classroom', async () => {
    const db = fakeDb();
    expect(await resolveEmbedItem(CONFINED, { page: 'intro', deck: null }, asDb(db))).toBe(
      '/student/course-x/pages/page-x'
    );
    expect(db.page.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { classroom_id: 'class-x', is_draft: false, slug: 'intro' },
      })
    );
  });

  it('sends a deck slug to its deck in the session’s classroom', async () => {
    const db = fakeDb();
    expect(await resolveEmbedItem(CONFINED, { page: null, deck: 'week-1' }, asDb(db))).toBe(
      'https://slides.classmoji.test/slide-x?lti_item=deck'
    );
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
    expect(await resolveEmbedItem(CONFINED, item, asDb(fakeDb()))).toBe(HOME);
  });
});

describe('isDeckLanding', () => {
  const ID = '3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f';
  // MUTATION: accept a viewer with no launch marker → the bare address passes; this fails.
  it('takes a deck viewer on the slides app, marked as the launch’s own item, only', () => {
    expect(deckLandingUrl(ID)).toMatch(/\?lti_item=deck$/);
    expect(isDeckLanding(deckLandingUrl(ID))).toBe(true);
    const bare = deckLandingUrl(ID).replace(/\?.*$/, '');
    for (const value of [
      bare,
      `${bare}?lti_item=page`,
      `${bare}?lti_item=deck&x=1`,
      `https://slides.classmoji.test/${ID}/present`,
      `https://slides.classmoji.test/${ID}?x=1`,
      `https://slides.classmoji.test/${ID}#x`,
      `https://evil.test/${ID}`,
      `https://user@slides.classmoji.test/${ID}`,
      `/${ID}`,
      'https://slides.classmoji.test/not-an-id',
    ]) {
      expect(isDeckLanding(value)).toBe(false);
    }
  });
});

describe('embedClassName', () => {
  const LINK = '5d0f6c2e-8a3b-4c1d-9e2f-0a1b2c3d4e5f';
  const linkDb = (row: { classroom: { name: string } } | null) => {
    const findFirst = vi.fn(async (_: unknown) => row);
    return {
      db: { ltiCourseLink: { findFirst } } as unknown as Parameters<typeof embedClassName>[1],
      findFirst,
    };
  };

  it('names the class of an approved, enabled course link', async () => {
    const { db, findFirst } = linkDb({ classroom: { name: 'Web Dev' } });
    expect(await embedClassName(LINK, db)).toBe('Web Dev');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: LINK,
        approved_at: { not: null },
        disabled_at: null,
        install: { approved_at: { not: null }, disabled_at: null },
        platform: { disabled_at: null },
      },
      select: { classroom: { select: { name: true } } },
    });
  });

  it('is null for a link that names none, and reads nothing for a malformed id', async () => {
    expect(await embedClassName(LINK, linkDb(null).db)).toBeNull();
    const { db, findFirst } = linkDb({ classroom: { name: 'Web Dev' } });
    for (const id of [null, '', 'link-x', `${LINK}x`]) {
      expect(await embedClassName(id, db)).toBeNull();
    }
    expect(findFirst).not.toHaveBeenCalled();
  });
});
