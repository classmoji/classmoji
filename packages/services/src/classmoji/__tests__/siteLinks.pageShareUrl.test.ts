/**
 * `pageShareUrlFor`: the address staff copy for a page (the editor's "Copy
 * link", the MCP's `share_url`). The class site's page address when the site
 * serves the classroom and the page has a slug the site answers with the page;
 * the pages app's canonical address otherwise; null for a draft.
 *
 * The site and subscription reads are faked; the origin rules run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSiteForClassroom = vi.fn();
const getProStateForClassroomId = vi.fn();

vi.mock('../site.service.ts', () => ({
  getSiteForClassroom: (...a: unknown[]) => getSiteForClassroom(...a),
}));
vi.mock('../subscription.service.ts', () => ({
  getProStateForClassroomId: (...a: unknown[]) => getProStateForClassroomId(...a),
}));

const { pageShareUrlFor } = await import('../siteLinks.ts');

const CLASSROOM = { id: 'class-1', status: 'ACTIVE', is_archived: false };
const FALLBACK = 'https://pages.example.test';
const SITE = {
  subdomain: 'cs52',
  classroom_id: 'class-1',
  is_enabled: true,
  custom_domain: null,
  custom_domain_verified_at: null,
};
const page = (over: Partial<{ id: string; slug: string | null; is_draft: boolean }> = {}) => ({
  id: 'page-1',
  slug: 'week-1',
  is_draft: false,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PAGES_URL', 'https://pages.example.test');
  vi.stubEnv('SITE_BASE_DOMAIN', 'classmoji.test');
  getSiteForClassroom.mockResolvedValue(SITE);
  getProStateForClassroomId.mockResolvedValue({ isPro: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('pageShareUrlFor', () => {
  it("names the site's page address when the site serves and the page has a slug", async () => {
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page())).toBe('https://cs52.classmoji.test/week-1');
    expect(getSiteForClassroom).toHaveBeenCalledWith('class-1');
  });

  it('names a verified custom domain on Pro, as forms do', async () => {
    getSiteForClassroom.mockResolvedValue({
      ...SITE,
      custom_domain: 'cs52.school.test',
      custom_domain_verified_at: new Date(),
    });
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page())).toBe('https://cs52.school.test/week-1');
  });

  it('falls back to the pages app address for a page with no slug', async () => {
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page({ slug: null }))).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('falls back for a slug the site answers with one of its own routes', async () => {
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page({ slug: 'Schedule' }))).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('falls back when the classroom has no site', async () => {
    getSiteForClassroom.mockResolvedValue(null);
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('falls back when the site is turned off', async () => {
    getSiteForClassroom.mockResolvedValue({ ...SITE, is_enabled: false });
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it.each([
    ['archived', { ...CLASSROOM, is_archived: true }],
    ['unpublished', { ...CLASSROOM, status: 'UNPUBLISHED' }],
  ])('falls back for an %s classroom, without reading its site', async (_label, classroom) => {
    const build = await pageShareUrlFor(classroom, FALLBACK, 'cs52-26f');
    expect(build(page())).toBe('https://pages.example.test/cs52-26f/page-1');
    expect(getSiteForClassroom).not.toHaveBeenCalled();
  });

  it('is null for a draft, with or without a site', async () => {
    const withSite = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(withSite(page({ is_draft: true }))).toBeNull();
    getSiteForClassroom.mockResolvedValue(null);
    const withoutSite = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    expect(withoutSite(page({ is_draft: true, slug: null }))).toBeNull();
  });

  it('encodes the slug and drops a trailing slash off the fallback origin', async () => {
    const build = await pageShareUrlFor(CLASSROOM, `${FALLBACK}/`, 'cs52-26f');
    expect(build(page({ slug: 'a b' }))).toBe('https://cs52.classmoji.test/a%20b');
    expect(build(page({ slug: null }))).toBe('https://pages.example.test/cs52-26f/page-1');
  });

  it('reads the site once for the classroom, however many pages are mapped', async () => {
    const build = await pageShareUrlFor(CLASSROOM, FALLBACK, 'cs52-26f');
    build(page({ id: 'a' }));
    build(page({ id: 'b' }));
    expect(getSiteForClassroom).toHaveBeenCalledTimes(1);
  });
});
