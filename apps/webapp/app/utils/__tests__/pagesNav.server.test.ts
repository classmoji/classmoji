/**
 * `loadPagesNav`'s site map: every public, non-draft page of a live site gets
 * its site path segment (the slug, or the id when the slug is null or one of
 * the site's own paths, `RESERVED_PAGE_SLUGS`); a private page gets none, and
 * no live site means no origin and an empty map.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), getSiteForClassroom: vi.fn() }));

vi.mock('@classmoji/database', () => ({
  default: () => ({ page: { findMany: (...a: unknown[]) => mocks.findMany(...a) } }),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    site: { getSiteForClassroom: (...a: unknown[]) => mocks.getSiteForClassroom(...a) },
  },
}));

const { loadPagesNav } = await import('../pagesNav.server.ts');

const SITE = { subdomain: 'cs52', is_enabled: true, home_page_id: 'p-home' };

const page = (id: string, slug: string | null, is_public = true) => ({ id, slug, is_public });

beforeEach(() => {
  vi.stubEnv('SITE_BASE_DOMAIN', 'classmoji.test');
  vi.stubEnv('PAGES_URL', 'http://localhost:7140');
  vi.stubEnv('NODE_ENV', 'development');
  mocks.findMany.mockReset();
  mocks.getSiteForClassroom.mockReset();
  mocks.getSiteForClassroom.mockResolvedValue(SITE);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('loadPagesNav', () => {
  it('reads only the classroom’s non-draft pages', async () => {
    mocks.findMany.mockResolvedValue([]);
    await loadPagesNav('class-1');
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { classroom_id: 'class-1', is_draft: false } })
    );
    expect(mocks.getSiteForClassroom).toHaveBeenCalledWith('class-1');
  });

  it('maps a public page with a slug to its slug', async () => {
    mocks.findMany.mockResolvedValue([page('p-1', 'week-1')]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteOrigin).toBe('http://cs52.classmoji.test:7140');
    expect(nav.siteSlugByPageId).toEqual({ 'p-1': 'week-1' });
    expect(nav.hasPages).toBe(true);
    expect(nav.homePageId).toBe('p-home');
  });

  it('gives a public page with no slug no entry, so it opens in the app', async () => {
    mocks.findMany.mockResolvedValue([page('p-2', null)]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteSlugByPageId).toEqual({});
  });

  it('gives a public page with an id-shaped slug no entry, so it opens in the app', async () => {
    const uuid = '0b6f3c2a-5d1e-4f7a-9c2b-8e4d1a7f3b90';
    mocks.findMany.mockResolvedValue([page('p-7', uuid), page('p-8', `${uuid}-2`)]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteSlugByPageId).toEqual({ 'p-8': `${uuid}-2` });
  });

  it.each(['health', 'assets', 'Schedule'])(
    'gives a public page whose slug is the reserved %s no entry, so it opens in the app',
    async slug => {
      mocks.findMany.mockResolvedValue([page('p-3', slug)]);
      const nav = await loadPagesNav('class-1');
      expect(nav.siteSlugByPageId).toEqual({});
    }
  );

  it('gives a private page no entry', async () => {
    mocks.findMany.mockResolvedValue([
      page('p-4', 'notes', false),
      page('p-5', null, false),
      page('p-6', 'open'),
    ]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteSlugByPageId).toEqual({ 'p-6': 'open' });
    expect(nav.hasPages).toBe(true);
  });

  it('has no origin and an empty map when the site is switched off', async () => {
    mocks.getSiteForClassroom.mockResolvedValue({ ...SITE, is_enabled: false });
    mocks.findMany.mockResolvedValue([page('p-1', 'week-1'), page('p-2', null)]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteOrigin).toBeNull();
    expect(nav.siteSlugByPageId).toEqual({});
    // The front page is chosen apart from publishing the site.
    expect(nav.homePageId).toBe('p-home');
  });

  it('has no origin and an empty map when the classroom has no site', async () => {
    mocks.getSiteForClassroom.mockResolvedValue(null);
    mocks.findMany.mockResolvedValue([page('p-1', 'week-1')]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteOrigin).toBeNull();
    expect(nav.siteSlugByPageId).toEqual({});
    expect(nav.homePageId).toBeNull();
  });

  it('has no origin and an empty map when SITE_BASE_DOMAIN is unset', async () => {
    vi.stubEnv('SITE_BASE_DOMAIN', '');
    mocks.findMany.mockResolvedValue([page('p-1', 'week-1')]);
    const nav = await loadPagesNav('class-1');
    expect(nav.siteOrigin).toBeNull();
    expect(nav.siteSlugByPageId).toEqual({});
  });
});
